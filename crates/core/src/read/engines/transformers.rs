//! Hugging Face causal language models, read in the Python worker.

use std::path::PathBuf;
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use tokio_util::sync::CancellationToken;

use super::dispatch::readers_dir;
use crate::models::hf_hub::is_model_cached;
use crate::models::progress::ProgressTx;
use crate::read::worker::{submit, ReadTarget, WorkerReader};
use crate::read::{
    unexpected, ReadOperation, ReadResult, Reader, ReaderCapability, ReaderEngine, ReaderOperation,
    ReaderReport,
};
use crate::worker::manager::{WorkerManager, WorkerPaths};
use crate::worker::model_env::settle_model_env;
use crate::worker::{forget_model_env, EnvNeeds};

pub(super) const DEFAULT_MODEL: &str = "Qwen/Qwen3.5-2B-Base";

/// Which layers of a model have attention weights to read.
enum Attention {
    Every,
    /// Every n-th layer, the others being linear attention.
    OneIn(usize),
}

struct ModelInfo {
    model_id: &'static str,
    display_name: &'static str,
    description: &'static str,
    layers: usize,
    attention: Attention,
    context_length: usize,
    size_bytes: u64,
    is_recommended: bool,
}

/// Base models rather than chat ones: a chat model has been taught to expect
/// its own register, and finds a writer's surprising.
const MODELS: &[ModelInfo] = &[
    ModelInfo {
        model_id: DEFAULT_MODEL,
        display_name: "Qwen3.5 2B Base",
        description: "Balanced; has feature dictionaries",
        layers: 24,
        attention: Attention::OneIn(4),
        context_length: 262_144,
        size_bytes: 4_571_206_192,
        is_recommended: true,
    },
    ModelInfo {
        model_id: "Qwen/Qwen3.5-0.8B-Base",
        display_name: "Qwen3.5 0.8B Base",
        description: "Fastest; misses more",
        layers: 24,
        attention: Attention::OneIn(4),
        context_length: 262_144,
        size_bytes: 1_769_913_749,
        is_recommended: false,
    },
    ModelInfo {
        model_id: "Qwen/Qwen3.5-4B-Base",
        display_name: "Qwen3.5 4B Base",
        description: "Slower; needs 16 GB of memory or more",
        layers: 32,
        attention: Attention::OneIn(4),
        context_length: 262_144,
        size_bytes: 9_342_824_751,
        is_recommended: false,
    },
    ModelInfo {
        model_id: "Qwen/Qwen3-1.7B-Base",
        display_name: "Qwen3 1.7B Base",
        description: "Attention in every layer; has feature dictionaries",
        layers: 28,
        attention: Attention::Every,
        context_length: 32_768,
        size_bytes: 3_452_692_285,
        is_recommended: false,
    },
    ModelInfo {
        model_id: "Qwen/Qwen3-0.6B-Base",
        display_name: "Qwen3 0.6B Base",
        description: "Small, with attention in every layer",
        layers: 28,
        attention: Attention::Every,
        context_length: 32_768,
        size_bytes: 1_203_641_805,
        is_recommended: false,
    },
];

impl ModelInfo {
    fn attention_layers(&self) -> Vec<usize> {
        match self.attention {
            Attention::Every => (0..self.layers).collect(),
            Attention::OneIn(n) => (n - 1..self.layers).step_by(n).collect(),
        }
    }
}

/// What installing a model found out, kept so that attaching it again does not
/// load it. Valid for one revision on one requested device.
#[derive(Debug, Serialize, Deserialize)]
struct Installed {
    model_id: String,
    requested_device: String,
    report: ReaderReport,
    needs: Option<EnvNeeds>,
}

fn record_path(paths: &WorkerPaths, model_id: &str) -> PathBuf {
    readers_dir(&paths.data_dir).join(format!("{}.json", model_id.replace('/', "--")))
}

fn recorded(paths: &WorkerPaths, model_id: &str) -> anyhow::Result<Option<Installed>> {
    crate::read::store::read_json(&record_path(paths, model_id))
}

/// The commit a load of `model_id` would use, if the cache has one.
fn cached_revision(paths: &WorkerPaths, model_id: &str) -> Option<String> {
    hf_hub::Cache::new(paths.hub_cache())
        .repo(hf_hub::Repo::model(model_id.to_string()))
        .get("config.json")?
        .parent()?
        .file_name()?
        .to_str()
        .map(str::to_string)
}

pub(super) fn list_models(paths: &WorkerPaths) -> anyhow::Result<Vec<ReaderCapability>> {
    let cache = paths.hub_cache();
    Ok(MODELS
        .iter()
        .map(|info| ReaderCapability {
            engine: ReaderEngine::Transformers,
            model_id: info.model_id.to_string(),
            display_name: info.display_name.to_string(),
            description: info.description.to_string(),
            operations: vec![
                ReaderOperation::TokenLogprobs,
                ReaderOperation::Continuations,
                ReaderOperation::HiddenStates,
                ReaderOperation::Attention,
                ReaderOperation::Attribution,
                ReaderOperation::PrefixReuse,
            ],
            layers: info.layers,
            attention_layers: info.attention_layers(),
            context_length: info.context_length,
            is_cached: is_model_cached(&cache, info.model_id),
            is_default: info.model_id == DEFAULT_MODEL,
            is_recommended: info.is_recommended,
            size_bytes: Some(info.size_bytes),
        })
        .collect())
}

pub(super) async fn attach(
    model_id: &str,
    manager: WorkerManager,
    device: String,
    progress: ProgressTx,
) -> anyhow::Result<Arc<dyn Reader>> {
    let paths = manager.paths().clone();
    let current = cached_revision(&paths, model_id);
    let known = recorded(&paths, model_id)?.filter(|record| {
        record.requested_device == device && current.as_deref() == Some(&record.report.revision)
    });
    let installed = match known {
        Some(record) => record,
        None => install(model_id, &manager, &device, &progress).await?,
    };
    Ok(Arc::new(WorkerReader::new(
        manager,
        ReadTarget {
            engine: ReaderEngine::Transformers,
            model_id: model_id.to_string(),
            device,
            python_env: installed.needs,
        },
        installed.report,
    )))
}

async fn install(
    model_id: &str,
    manager: &WorkerManager,
    device: &str,
    progress: &ProgressTx,
) -> anyhow::Result<Installed> {
    let probe = |python_env: Option<EnvNeeds>| async move {
        let target = ReadTarget {
            engine: ReaderEngine::Transformers,
            model_id: model_id.to_string(),
            device: device.to_string(),
            python_env,
        };
        // Nothing withdraws an install: what ends one early is the worker
        // being killed, which the read reports.
        let never = CancellationToken::new();
        match submit(manager, &target, ReadOperation::Capability, Some(progress), &never).await? {
            ReadResult::Capability(report) => Ok(report),
            other => Err(unexpected(&other)),
        }
    };
    let (report, needs) = settle_model_env(manager, model_id, probe).await?;
    let installed = Installed {
        model_id: model_id.to_string(),
        requested_device: device.to_string(),
        report,
        needs,
    };
    let path = record_path(manager.paths(), model_id);
    crate::read::store::write_json(&path, &installed)?;
    Ok(installed)
}

pub(super) fn uninstall(model_id: &str, paths: &WorkerPaths) -> anyhow::Result<()> {
    let repo = paths
        .hub_cache()
        .join(format!("models--{}", model_id.replace('/', "--")));
    match std::fs::remove_dir_all(&repo) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => anyhow::bail!("Cannot remove {}: {e}", repo.display()),
    }
    let record = record_path(paths, model_id);
    match std::fs::remove_file(&record) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => anyhow::bail!("Cannot remove {}: {e}", record.display()),
    }
    forget_model_env(paths, model_id).map_err(|e| anyhow::anyhow!(e))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn paths(dir: &std::path::Path) -> WorkerPaths {
        WorkerPaths {
            python_override: None,
            python_package_dir: dir.to_path_buf(),
            requirements_path: dir.join("requirements.txt"),
            uv_bin: dir.join("uv"),
            worker_bin: dir.join("unused"),
            data_dir: dir.to_path_buf(),
        }
    }

    #[test]
    fn one_model_is_the_default_and_hybrid_models_list_their_attention_layers() {
        let dir = tempdir().unwrap();
        let models = list_models(&paths(dir.path())).unwrap();
        assert_eq!(models.iter().filter(|m| m.is_default).count(), 1);
        let hybrid = models.iter().find(|m| m.model_id == DEFAULT_MODEL).unwrap();
        assert_eq!(hybrid.attention_layers, vec![3, 7, 11, 15, 19, 23]);
        assert!(models
            .iter()
            .all(|m| m.attention_layers.iter().all(|l| *l < m.layers)));
    }

    /// A stand-in `uv` whose Python answers reads the way the worker does, and
    /// counts how often it was asked what the model is.
    #[cfg(unix)]
    fn fake_worker(dir: &std::path::Path, answers: &str) -> WorkerPaths {
        use std::os::unix::fs::PermissionsExt;
        let script = format!(
            r#"#!/bin/sh
case "$1 $2" in
    "pip compile")
        while [ $# -gt 0 ]; do
            if [ "$1" = "--output-file" ]; then printf 'transformers==5.22.1\n' > "$2"; fi
            shift
        done
        ;;
    venv*)
        mkdir -p "$2/bin"
        cat > "$2/bin/python3" <<'EOF'
#!/bin/sh
[ "$2" = "wilkes_python_worker" ] || exit 0
while read -r request; do
    case "$request" in
{answers}
    esac
done
EOF
        chmod +x "$2/bin/python3"
        ;;
esac
"#
        );
        let paths = paths(dir);
        std::fs::write(&paths.uv_bin, script).unwrap();
        std::fs::set_permissions(&paths.uv_bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::fs::write(&paths.requirements_path, "transformers==5.22.1\n").unwrap();
        let snapshot = paths
            .hub_cache()
            .join("models--org--reader/snapshots/c0ffee");
        std::fs::create_dir_all(&snapshot).unwrap();
        std::fs::write(snapshot.join("config.json"), "{}").unwrap();
        let refs = paths.hub_cache().join("models--org--reader/refs");
        std::fs::create_dir_all(&refs).unwrap();
        std::fs::write(refs.join("main"), "c0ffee").unwrap();
        paths
    }

    #[cfg(unix)]
    const CAPABILITY: &str = r#"        *'"op":"capability"'*)
            echo asked >> "$HOME/asked"
            echo '{"Read":{"kind":"capability","operations":["token_logprobs"],"layers":2,"attention_layers":[1],"hidden_size":4,"context_length":2048,"precision":"bfloat16","revision":"c0ffee","tokenizer":"T","device":"cpu","bytes_per_token":1000,"available_bytes":100000000}}'
            echo '{"Done":null}' ;;"#;

    #[cfg(unix)]
    #[tokio::test]
    async fn a_model_is_measured_once_and_attached_from_its_record_after() {
        let dir = tempdir().unwrap();
        let paths = fake_worker(dir.path(), CAPABILITY);
        let (manager, _events, run) =
            WorkerManager::new(paths, crate::worker::ipc::WorkerKind::Read);
        tokio::spawn(run);
        for _ in 0..2 {
            let (tx, _rx) = tokio::sync::mpsc::channel(8);
            let reader = attach("org/reader", manager.clone(), "cpu".into(), tx)
                .await
                .unwrap();
            assert_eq!(reader.report().layers, 2);
            assert!(reader.identity().id().starts_with("reader-"));
        }
        let asked = std::fs::read_to_string(dir.path().join("asked")).unwrap();
        assert_eq!(asked.lines().count(), 1);
        // Another device is another measurement.
        let (tx, _rx) = tokio::sync::mpsc::channel(8);
        attach("org/reader", manager, "mps".into(), tx).await.unwrap();
        let asked = std::fs::read_to_string(dir.path().join("asked")).unwrap();
        assert_eq!(asked.lines().count(), 2);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_withdrawn_read_returns_at_once_and_the_worker_serves_the_next() {
        let dir = tempdir().unwrap();
        // The first read never answers until it is told to stop.
        let answers = format!(
            "{CAPABILITY}\n{}",
            r#"        *'"text":"slow"'*)
            echo started > "$HOME/started"
            read -r signal
            echo "$signal" > "$HOME/signal"
            echo '{"Cancelled":null}' ;;
        *'"op":"token_logprobs"'*)
            echo '{"Read":{"kind":"token_logprobs","tokens":[],"expected":null}}'
            echo '{"Done":null}' ;;"#
        );
        let paths = fake_worker(dir.path(), &answers);
        let (manager, _events, run) =
            WorkerManager::new(paths, crate::worker::ipc::WorkerKind::Read);
        tokio::spawn(run);
        let (tx, _rx) = tokio::sync::mpsc::channel(8);
        let reader = attach("org/reader", manager, "cpu".into(), tx).await.unwrap();

        let cancel = CancellationToken::new();
        let (slow, token) = (Arc::clone(&reader), cancel.clone());
        let read = tokio::task::spawn_blocking(move || {
            slow.token_logprobs("", "slow", 1, 0, None, &token)
        });
        while !dir.path().join("started").exists() {
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
        let began = std::time::Instant::now();
        cancel.cancel();
        let error = read.await.unwrap().unwrap_err();
        assert!(crate::read::is_cancelled(&error));
        assert!(began.elapsed() < std::time::Duration::from_secs(3));

        let next = tokio::task::spawn_blocking(move || {
            reader.token_logprobs("", "next", 1, 0, None, &CancellationToken::new())
        })
        .await
        .unwrap()
        .unwrap();
        assert!(next.tokens.is_empty());
        let signal = std::fs::read_to_string(dir.path().join("signal")).unwrap();
        assert!(signal.contains(r#""request":"#), "{signal}");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn an_operation_the_model_lacks_is_refused_before_it_is_sent() {
        let dir = tempdir().unwrap();
        let paths = fake_worker(dir.path(), CAPABILITY);
        let (manager, _events, run) =
            WorkerManager::new(paths, crate::worker::ipc::WorkerKind::Read);
        tokio::spawn(run);
        let (tx, _rx) = tokio::sync::mpsc::channel(8);
        let reader = attach("org/reader", manager, "cpu".into(), tx).await.unwrap();
        let error = tokio::task::spawn_blocking(move || {
            reader.attention("a b", vec![(0, 1)], vec![(2, 3)], &CancellationToken::new())
        })
        .await
        .unwrap()
        .unwrap_err();
        assert!(error.to_string().contains("attention weights"), "{error}");
    }
}
