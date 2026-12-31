use async_trait::async_trait;
use std::path::Path;
use std::sync::Arc;

use super::super::Embedder;
use super::aux_config;
use crate::embed::installer::EmbedderInstaller;
use crate::models::progress::{EmbedProgress, ProgressTx};
use crate::types::{EmbedderModel, EmbeddingEngine, ModelDescriptor};
use crate::worker::embedder::{WorkerEmbedder, WorkerEmbedderConfig};
use crate::worker::ipc::{WorkerEvent, WorkerRequest, WorkerRole};
use crate::worker::manager::{ManagerCommand, WorkerManager};
use crate::worker::model_env::settle_model_env;
use crate::worker::{forget_model_env, EnvNeeds};

// ── Static model catalog ──────────────────────────────────────────────────────

struct ModelInfo {
    model_id: &'static str,
    display_name: &'static str,
    description: &'static str,
    dimension: usize,
    is_recommended: bool,
    /// Load through Transformers' own implementation, though the repository
    /// points at code of its own.
    ///
    /// Set for a model whose code no longer runs on the base environment's
    /// Transformers, where the built-in one gives the same vectors. Stated per
    /// model, not inferred from Transformers knowing its type: ReasonIR calls
    /// itself a plain `llama`, and would load as one.
    ignore_repo_code: bool,
}

const PREEXISTING_MODELS: &[ModelInfo] = &[
    ModelInfo {
        model_id: "intfloat/e5-small-v2",
        display_name: "e5-small-v2",
        description: "Speed: high, accuracy: medium-high (English only)",
        dimension: 384,
        is_recommended: false,
        ignore_repo_code: false,
    },
    ModelInfo {
        model_id: "nomic-ai/nomic-embed-text-v1",
        display_name: "nomic-embed-text-v1",
        description: "Speed: high, accuracy: medium-high (English only)",
        dimension: 768,
        is_recommended: false,
        ignore_repo_code: true,
    },
    ModelInfo {
        model_id: "nomic-ai/nomic-embed-text-v1.5",
        display_name: "nomic-embed-text-v1.5",
        description: "Speed: medium, accuracy: medium-high (English only)",
        dimension: 768,
        is_recommended: false,
        ignore_repo_code: true,
    },
    ModelInfo {
        model_id: "sentence-transformers/all-MiniLM-L12-v2",
        display_name: "all-MiniLM-L12-v2",
        description: "Speed: high, accuracy: medium (English)",
        dimension: 384,
        is_recommended: false,
        ignore_repo_code: false,
    },
    ModelInfo {
        model_id: "jinaai/jina-embeddings-v5-text-small",
        display_name: "jina-embeddings-v5-text-small",
        description: "Speed: slow, accuracy: high (English only)",
        dimension: 1024,
        is_recommended: false,
        ignore_repo_code: false,
    },
    ModelInfo {
        model_id: "jinaai/jina-embeddings-v5-text-nano",
        display_name: "jina-embeddings-v5-text-nano",
        description: "Speed: slow, accuracy: medium (English only)",
        dimension: 768,
        is_recommended: false,
        ignore_repo_code: false,
    },
    ModelInfo {
        model_id: "sentence-transformers/all-mpnet-base-v2",
        display_name: "all-mpnet-base-v2",
        description: "Speed: medium, accuracy: medium (English only)",
        dimension: 768,
        is_recommended: false,
        ignore_repo_code: false,
    },
    ModelInfo {
        model_id: "minishlab/potion-multilingual-128M",
        display_name: "potion-multilingual-128M",
        description: "Speed: highest, accuracy: low",
        dimension: 256,
        is_recommended: false,
        ignore_repo_code: false,
    },
    ModelInfo {
        model_id: "thenlper/gte-small",
        display_name: "gte-small",
        description: "Speed: medium, accuracy: low (English only)",
        dimension: 384,
        is_recommended: false,
        ignore_repo_code: false,
    },
];

fn built_in(model_id: &str) -> Option<&'static ModelInfo> {
    PREEXISTING_MODELS.iter().find(|m| m.model_id == model_id)
}

/// Whether the worker must leave the code in a model's repository alone. A
/// model outside the catalogue is always loaded the way it asks to be.
fn ignores_repo_code(model_id: &str) -> bool {
    built_in(model_id).is_some_and(|m| m.ignore_repo_code)
}

/// Check if a model has been downloaded into `data_dir` by looking for the
/// HF cache snapshot directory (`models--org--repo/snapshots/<hash>/`).
fn is_sbert_model_cached(data_dir: &Path, model_id: &str) -> bool {
    let folder = format!("models--{}", model_id.replace('/', "--"));
    let snapshots = data_dir.join(folder).join("snapshots");
    snapshots.is_dir()
        && std::fs::read_dir(&snapshots)
            .map(|mut d| d.next().is_some())
            .unwrap_or(false)
}

pub fn list_supported_models(data_dir: &Path) -> Vec<ModelDescriptor> {
    PREEXISTING_MODELS
        .iter()
        .map(|info| ModelDescriptor {
            model_id: info.model_id.to_string(),
            display_name: info.display_name.to_string(),
            description: info.description.to_string(),
            dimension: info.dimension,
            is_cached: is_sbert_model_cached(data_dir, info.model_id),
            is_default: false,
            is_recommended: info.is_recommended,
            size_bytes: None,
            preferred_batch_size: Some(32),
        })
        .collect()
}

/// Wait for the worker's answer to a probe, however long the answer takes.
///
/// There is no deadline here, on purpose. Probing a model that is not cached
/// yet is its whole download and load, which depends on the size of the model
/// and the speed of the connection and says nothing about whether anything is
/// wrong. A deadline also never stopped that work: the worker carried on with
/// nobody waiting for it. A probe ends in the worker's answer, its error or its
/// death, and a user's cancel is one of those, because it kills the worker.
async fn await_probe(
    mut reply_rx: tokio::sync::mpsc::Receiver<WorkerEvent>,
    progress_tx: &ProgressTx,
    model_id: &str,
) -> anyhow::Result<usize> {
    while let Some(event) = reply_rx.recv().await {
        match event {
            WorkerEvent::Info { dimension, .. } => return Ok(dimension),
            // Only the download and the environment: a probe is not an index
            // build, and the worker's other progress would tell the interface
            // one had begun. `try_send` because progress is a notification and
            // the next one supersedes it; some callers probe with a channel
            // nobody reads, and waiting on one of those would hang the probe.
            WorkerEvent::Progress(
                progress @ (EmbedProgress::Download(_) | EmbedProgress::Setup(_)),
            ) => {
                if let Err(e) = progress_tx.try_send(progress) {
                    tracing::trace!("dropping probe progress for '{model_id}': {e}");
                }
            }
            WorkerEvent::Unmet(needs) => return Err(anyhow::Error::new(needs)),
            WorkerEvent::Error(err) => {
                return Err(anyhow::anyhow!("Worker error probing model: {}", err))
            }
            WorkerEvent::Gone(detail) => {
                return Err(crate::worker::fault::WorkerFault::gone(detail))
            }
            WorkerEvent::Done => break,
            _ => {}
        }
    }
    Err(anyhow::anyhow!(
        "Worker finished without returning model info for {}",
        model_id
    ))
}

// ── SBERTInstaller ───────────────────────────────────────────────────────────

pub struct SBERTInstaller {
    pub model: EmbedderModel,
    pub manager: WorkerManager,
    pub device: String,
    /// Texts one forward pass may hold. Travels with the device because it is
    /// the same kind of fact: what the machine this runs on can afford.
    pub batch_size: usize,
    pub dimension: std::sync::Mutex<Option<usize>>,
    /// The Python environment found by `install()`, for the same reason
    /// `dimension` is kept: `build()` has to hand on what the probe learned.
    /// Stays `None` for a built-in model, which the base environment is
    /// curated to run whatever its metadata declares.
    python_env: std::sync::Mutex<Option<EnvNeeds>>,
}

impl SBERTInstaller {
    pub fn new(
        model: EmbedderModel,
        manager: WorkerManager,
        device: String,
        batch_size: usize,
    ) -> Self {
        Self {
            model,
            manager,
            device,
            batch_size,
            dimension: std::sync::Mutex::new(None),
            python_env: std::sync::Mutex::new(None),
        }
    }

    /// The model's prefixes, from the cache the worker downloads into, which
    /// is not the `data_dir` every installer is handed.
    fn prefixes(&self) -> aux_config::EmbedderConfig {
        aux_config::load_prefixes(&self.manager.paths().hub_cache(), self.model.model_id())
    }

    /// Ask a worker in `python_env` for the model's width.
    async fn probe(
        &self,
        python_env: Option<EnvNeeds>,
        progress_tx: &ProgressTx,
    ) -> anyhow::Result<usize> {
        let model_id = self.model.model_id();
        let request = WorkerRequest {
            batch_size: crate::worker::ipc::default_embed_batch_size(),
            mode: "info".to_string(),
            role: WorkerRole::Embed(EmbeddingEngine::SBERT),
            model: model_id.to_string(),
            model_dir: std::path::PathBuf::new(),
            device: self.device.clone(),
            texts: None,
            generate: None,
            recognize: None,
            layout: None,
            table: None,
            read: None,
            python_env,
            ignore_repo_code: ignores_repo_code(model_id),
        };

        let (reply_tx, reply_rx) = tokio::sync::mpsc::channel(32);
        let cmd = ManagerCommand::Submit {
            req: Box::new(request),
            reply: reply_tx,
        };

        self.manager
            .send(cmd)
            .await
            .map_err(|e| anyhow::anyhow!("Failed to send info command to manager: {e}"))?;

        await_probe(reply_rx, progress_tx, model_id).await
    }
}

#[async_trait]
impl EmbedderInstaller for SBERTInstaller {
    fn is_available(&self, _data_dir: &Path) -> bool {
        // We consider it available if we have already probed the dimension
        // or if it's in our built-in list.
        let model_id = self.model.model_id();
        if built_in(model_id).is_some() {
            return true;
        }
        self.dimension.lock().unwrap().is_some()
    }

    async fn install(&self, _data_dir: &Path, progress_tx: ProgressTx) -> anyhow::Result<()> {
        let model_id = self.model.model_id();

        // A built-in model's dimension is known without asking, but its files
        // may still be missing, and an install that ends without them has not
        // installed anything: another Wilkes that asked for the model here is
        // refused it on its next request. The probe is the download.
        if let Some(m) = built_in(model_id) {
            if !is_sbert_model_cached(&self.manager.paths().hub_cache(), model_id) {
                let dimension = self.probe(None, &progress_tx).await?;
                anyhow::ensure!(
                    dimension == m.dimension,
                    "{model_id} embeds into {dimension} dimensions where its catalogue entry \
                     says {}",
                    m.dimension
                );
            }
            *self.dimension.lock().unwrap() = Some(m.dimension);
            return Ok(());
        }

        // Otherwise, perform the Live Probe asynchronously, in the environment
        // the model needs.
        let (dimension, python_env) =
            settle_model_env(&self.manager, model_id, &[], |env| self.probe(env, &progress_tx))
                .await?;
        *self.python_env.lock().unwrap() = python_env;
        *self.dimension.lock().unwrap() = Some(dimension);
        Ok(())
    }

    /// Everything of a model's own: its weights and the record of what it
    /// needs. Its environment stays, since other models may share it, and is
    /// then the user's to remove.
    fn uninstall(&self, _data_dir: &Path) -> anyhow::Result<()> {
        let model_id = self.model.model_id();
        let paths = self.manager.paths();
        let repo = paths
            .hub_cache()
            .join(format!("models--{}", model_id.replace('/', "--")));
        match std::fs::remove_dir_all(&repo) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => anyhow::bail!("Cannot remove {}: {e}", repo.display()),
        }
        forget_model_env(paths, model_id).map_err(|e| anyhow::anyhow!(e))
    }

    fn build(&self, _data_dir: &Path) -> anyhow::Result<Arc<dyn Embedder>> {
        let model_id = self.model.model_id();

        // Use the dimension discovered during install() or from the built-in list.
        let dimension = self
            .dimension
            .lock()
            .unwrap()
            .or_else(|| built_in(model_id).map(|m| m.dimension))
            .ok_or_else(|| {
                anyhow::anyhow!(
                    "Dimension unknown for model '{}'. install() must be called before build().",
                    model_id
                )
            })?;

        let prefixes = self.prefixes();
        let artifact_revision =
            crate::embed::identity::artifact_revision_for_cache(_data_dir, model_id)?;
        let embedding_space_identity = crate::embed::EmbeddingSpaceIdentity::with_artifact_revision(
            EmbeddingEngine::SBERT,
            model_id,
            dimension,
            artifact_revision,
        );

        Ok(Arc::new(WorkerEmbedder::new(
            self.manager.clone(),
            WorkerEmbedderConfig {
                model_id: model_id.to_string(),
                dimension,
                device: self.device.clone(),
                engine: EmbeddingEngine::SBERT,
                data_dir: _data_dir.to_path_buf(),
                query_prefix: prefixes.query_prefix,
                passage_prefix: prefixes.passage_prefix,
                embedding_space_identity,
                batch_size: self.batch_size,
                python_env: self.python_env.lock().unwrap().clone(),
                ignore_repo_code: ignores_repo_code(model_id),
            },
        )))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::worker::ipc::UnmetNeeds;
    use crate::worker::{record_model_env, recorded_model_env, ModelEnv, TransformersSeries};
    use std::fs;
    use tempfile::tempdir;

    #[test]
    fn test_list_supported_models() {
        let dir = tempdir().unwrap();
        let models = list_supported_models(dir.path());
        assert!(!models.is_empty());
        let default_id = crate::types::EmbeddingEngine::SBERT.default_model();
        assert!(
            models.iter().any(|m| m.model_id == default_id),
            "Default model '{default_id}' must exist in the SBERT catalog"
        );
    }

    /// 768 is `hidden_size` in both models' config.json. Nothing checks a
    /// built-in model's width when it is installed, so a wrong number here is
    /// only met once the model embeds.
    #[test]
    fn both_nomic_models_are_listed_at_the_width_of_their_vectors() {
        let dir = tempdir().unwrap();
        let models = list_supported_models(dir.path());
        for model_id in [
            "nomic-ai/nomic-embed-text-v1",
            "nomic-ai/nomic-embed-text-v1.5",
        ] {
            let listed = models
                .iter()
                .find(|m| m.model_id == model_id)
                .unwrap_or_else(|| panic!("'{model_id}' is not in the SBERT catalog"));
            assert_eq!(listed.dimension, 768, "{model_id}");
        }
    }

    /// A running worker manager whose Python is `python`, a shell script, in
    /// the environment a stand-in `uv` makes for it.
    #[cfg(unix)]
    fn manager_running(dir: &Path, python: &str) -> WorkerManager {
        use std::os::unix::fs::PermissionsExt;

        fs::write(dir.join("python3"), python).unwrap();
        fs::set_permissions(dir.join("python3"), fs::Permissions::from_mode(0o755)).unwrap();
        let uv = dir.join("uv");
        fs::write(
            &uv,
            r#"#!/bin/sh
case "$1 $2" in
    "pip compile")
        while [ $# -gt 0 ]; do
            if [ "$1" = "--output-file" ]; then
                printf 'transformers==5.22.1\n' > "$2"
            fi
            shift
        done
        ;;
    venv*)
        mkdir -p "$2/bin"
        cp "$(dirname "$0")/python3" "$2/bin/python3"
        ;;
esac
"#,
        )
        .unwrap();
        fs::set_permissions(&uv, fs::Permissions::from_mode(0o755)).unwrap();
        let requirements_path = dir.join("requirements.txt");
        fs::write(&requirements_path, "torch\n").unwrap();

        let (manager, _events, run) = crate::worker::manager::WorkerManager::new(
            crate::worker::manager::WorkerPaths {
                python_override: None,
                python_package_dir: dir.to_path_buf(),
                requirements_path,
                uv_bin: uv,
                worker_bin: dir.join("unused"),
                data_dir: dir.to_path_buf(),
            },
            crate::worker::ipc::WorkerKind::Embed,
        );
        tokio::spawn(run);
        manager
    }

    /// What a download leaves of `model_id` where the worker downloads to.
    fn cache_model(manager: &WorkerManager, model_id: &str) {
        let folder = format!("models--{}", model_id.replace('/', "--"));
        let snapshot = manager.paths().hub_cache().join(folder);
        fs::create_dir_all(snapshot.join("snapshots").join("abc")).unwrap();
    }

    /// A host that ends an install without the model refuses the next request
    /// for it, so the install has to be what fetches it: once, since the
    /// stand-in worker fails a second request.
    #[cfg(unix)]
    #[tokio::test]
    async fn installing_a_built_in_model_downloads_it_once() {
        let dir = tempdir().unwrap();
        let model_id = "intfloat/e5-small-v2";
        let snapshot = "huggingface/hub/models--intfloat--e5-small-v2/snapshots/abc";
        let python = format!(
            r#"#!/bin/sh
[ "$2" = "wilkes_python_worker" ] || exit 0
while read -r request; do
    if [ -d "{root}/{snapshot}" ]; then
        echo '{{"Error":"asked twice"}}'
    else
        mkdir -p "{root}/{snapshot}"
        echo '{{"Progress":{{"Download":{{"bytes_received":5,"total_bytes":9,"done":false}}}}}}'
        echo '{{"Info":{{"dimension":384,"max_seq_length":512}}}}'
    fi
    echo '"Done"'
done
"#,
            root = dir.path().display()
        );
        let manager = manager_running(dir.path(), &python);
        let listed =
            |manager: &WorkerManager| is_sbert_model_cached(&manager.paths().hub_cache(), model_id);
        assert!(!listed(&manager));

        // The second installer finds the model there and asks for nothing.
        let (tx, mut rx) = tokio::sync::mpsc::channel(64);
        for _ in 0..2 {
            SBERTInstaller::new(
                EmbedderModel(model_id.to_string()),
                manager.clone(),
                "cpu".to_string(),
                16,
            )
            .install(dir.path(), tx.clone())
            .await
            .unwrap();
            assert!(listed(&manager));
        }

        drop(tx);
        let mut downloads = 0;
        while let Some(progress) = rx.recv().await {
            if matches!(progress, EmbedProgress::Download(_)) {
                downloads += 1;
            }
        }
        assert_eq!(downloads, 1);
    }

    /// From the catalogue to the line the worker reads: a Python that answers
    /// with what it was asked stands in for the real one.
    #[cfg(unix)]
    #[tokio::test]
    async fn the_worker_is_told_which_models_to_load_without_their_own_code() {
        let dir = tempdir().unwrap();
        let manager = manager_running(
            dir.path(),
            r#"#!/bin/sh
[ "$2" = "wilkes_python_worker" ] || exit 0
while read -r request; do
    case "$request" in
        *'"ignore_repo_code":true'*) echo '{"Embeddings":[[1.0]]}' ;;
        *'"ignore_repo_code":false'*) echo '{"Embeddings":[[0.0]]}' ;;
        *) echo '{"Error":"the request does not say"}' ;;
    esac
    echo '"Done"'
done
"#,
        );

        for (model_id, ignored) in [
            ("nomic-ai/nomic-embed-text-v1", true),
            ("nomic-ai/nomic-embed-text-v1.5", true),
            ("intfloat/e5-small-v2", false),
        ] {
            let installer = SBERTInstaller::new(
                EmbedderModel(model_id.to_string()),
                manager.clone(),
                "cpu".to_string(),
                16,
            );
            let embedder = installer.build(dir.path()).unwrap();
            let answer = tokio::task::spawn_blocking(move || embedder.embed(&["x"]))
                .await
                .unwrap()
                .unwrap();
            let expected = if ignored { 1.0 } else { 0.0 };
            assert_eq!(answer, vec![vec![expected]], "{model_id}");
        }
    }

    /// A custom model is never asked to do without its code, however much it
    /// resembles a built-in one.
    #[test]
    fn a_model_outside_the_catalogue_keeps_its_own_code() {
        assert!(!ignores_repo_code("nomic-ai/nomic-embed-text-v2-moe"));
        assert!(!ignores_repo_code("reasonir/ReasonIR-8B"));
    }

    #[test]
    fn test_is_sbert_model_cached() {
        let dir = tempdir().unwrap();
        let model_id = "org/model";
        assert!(!is_sbert_model_cached(dir.path(), model_id));

        let folder = format!("models--{}", model_id.replace('/', "--"));
        let snapshots = dir.path().join(folder).join("snapshots");
        fs::create_dir_all(&snapshots).unwrap();
        assert!(!is_sbert_model_cached(dir.path(), model_id));

        fs::create_dir_all(snapshots.join("hash")).unwrap();
        assert!(is_sbert_model_cached(dir.path(), model_id));
    }

    #[test]
    fn test_sbert_installer_new() {
        let dir = tempdir().unwrap();
        let (manager, _, _) = crate::worker::manager::WorkerManager::new(
            crate::worker::manager::WorkerPaths::resolve(dir.path()),
            crate::worker::ipc::WorkerKind::Embed,
        );
        let installer = SBERTInstaller::new(
            EmbedderModel("m".to_string()),
            manager,
            "cpu".to_string(),
            16,
        );
        assert_eq!(installer.model.model_id(), "m");
        assert_eq!(installer.device, "cpu");
    }

    #[tokio::test]
    async fn test_sbert_installer_install_builtin() {
        let dir = tempdir().unwrap();
        let (manager, _, _) = crate::worker::manager::WorkerManager::new(
            crate::worker::manager::WorkerPaths::resolve(dir.path()),
            crate::worker::ipc::WorkerKind::Embed,
        );
        cache_model(&manager, "intfloat/e5-small-v2");
        let installer = SBERTInstaller::new(
            EmbedderModel("intfloat/e5-small-v2".to_string()),
            manager,
            "cpu".to_string(),
            16,
        );
        let (tx, _) = tokio::sync::mpsc::channel(1);
        installer.install(dir.path(), tx).await.unwrap();
        assert_eq!(*installer.dimension.lock().unwrap(), Some(384));
    }

    #[test]
    fn test_sbert_installer_is_available() {
        let dir = tempdir().unwrap();
        let (manager, _, _) = crate::worker::manager::WorkerManager::new(
            crate::worker::manager::WorkerPaths::resolve(dir.path()),
            crate::worker::ipc::WorkerKind::Embed,
        );
        let installer = SBERTInstaller::new(
            EmbedderModel("m".to_string()),
            manager,
            "cpu".to_string(),
            16,
        );
        assert!(!installer.is_available(dir.path()));

        *installer.dimension.lock().unwrap() = Some(128);
        assert!(installer.is_available(dir.path()));

        let builtin = SBERTInstaller::new(
            EmbedderModel("intfloat/e5-small-v2".to_string()),
            crate::worker::manager::WorkerManager::new(
                crate::worker::manager::WorkerPaths::resolve(dir.path()),
                crate::worker::ipc::WorkerKind::Embed,
            )
            .0,
            "cpu".to_string(),
            16,
        );
        assert!(builtin.is_available(dir.path()));
    }

    #[tokio::test]
    async fn test_sbert_installer_build() {
        let dir = tempdir().unwrap();
        let (manager, _, _) = crate::worker::manager::WorkerManager::new(
            crate::worker::manager::WorkerPaths::resolve(dir.path()),
            crate::worker::ipc::WorkerKind::Embed,
        );
        let installer = SBERTInstaller::new(
            EmbedderModel("intfloat/e5-small-v2".to_string()),
            manager,
            "cpu".to_string(),
            16,
        );

        // Build should succeed for built-in models
        let embedder = installer.build(dir.path()).unwrap();
        assert_eq!(embedder.model_id(), "intfloat/e5-small-v2");
        assert_eq!(embedder.dimension(), 384);
        assert_eq!(embedder.engine(), EmbeddingEngine::SBERT);
    }

    #[test]
    fn test_sbert_installer_build_without_dimension_errors() {
        let dir = tempdir().unwrap();
        let (manager, _, _) = crate::worker::manager::WorkerManager::new(
            crate::worker::manager::WorkerPaths::resolve(dir.path()),
            crate::worker::ipc::WorkerKind::Embed,
        );
        let installer = SBERTInstaller::new(
            EmbedderModel("custom/model".to_string()),
            manager,
            "cpu".to_string(),
            16,
        );

        match installer.build(dir.path()) {
            Ok(_) => panic!("expected build to fail without a probed dimension"),
            Err(err) => assert!(err.to_string().contains("Dimension unknown")),
        }
    }

    /// The clock is paused, so the hours pass instantly: a probe still has to
    /// be waiting for its answer on the far side of them.
    #[tokio::test(start_paused = true)]
    async fn a_probe_waits_for_as_long_as_the_download_and_load_take() {
        let (reply_tx, reply_rx) = tokio::sync::mpsc::channel(32);
        let (progress_tx, _progress_rx) = tokio::sync::mpsc::channel(1);
        tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_secs(6 * 60 * 60)).await;
            reply_tx
                .send(WorkerEvent::Info {
                    dimension: 4096,
                    max_seq_length: 131072,
                })
                .await
                .unwrap();
        });

        let dimension = await_probe(reply_rx, &progress_tx, "org/large").await;

        assert_eq!(dimension.unwrap(), 4096);
    }

    #[tokio::test]
    async fn a_probe_passes_on_the_download_and_nothing_else() {
        let (reply_tx, reply_rx) = tokio::sync::mpsc::channel(32);
        let (progress_tx, mut progress_rx) = tokio::sync::mpsc::channel(8);
        let build = crate::models::progress::IndexBuildProgress {
            files_processed: 0,
            total_files: 0,
            job_id: None,
            document: None,
            stage: None,
            outcome: None,
            done: false,
        };
        let download = crate::models::progress::DownloadProgress {
            bytes_received: 5,
            total_bytes: 10,
            done: false,
        };
        reply_tx
            .send(WorkerEvent::Progress(EmbedProgress::Build(build)))
            .await
            .unwrap();
        reply_tx
            .send(WorkerEvent::Progress(EmbedProgress::Download(download)))
            .await
            .unwrap();
        reply_tx
            .send(WorkerEvent::Info {
                dimension: 8,
                max_seq_length: 512,
            })
            .await
            .unwrap();

        await_probe(reply_rx, &progress_tx, "org/model")
            .await
            .unwrap();

        match progress_rx.try_recv() {
            Ok(EmbedProgress::Download(progress)) => assert_eq!(progress.bytes_received, 5),
            other => panic!("expected the download's progress, got {other:?}"),
        }
        assert!(progress_rx.try_recv().is_err());
    }

    /// `prepare_embedder` probes with a channel of one that nothing reads, so
    /// a probe that waited for room to report progress would never finish.
    #[tokio::test]
    async fn a_probe_is_not_held_up_by_progress_nobody_reads() {
        let (reply_tx, reply_rx) = tokio::sync::mpsc::channel(32);
        let (progress_tx, _unread) = tokio::sync::mpsc::channel(1);
        for bytes_received in 0..3 {
            let progress = crate::models::progress::DownloadProgress {
                bytes_received,
                total_bytes: 3,
                done: false,
            };
            reply_tx
                .send(WorkerEvent::Progress(EmbedProgress::Download(progress)))
                .await
                .unwrap();
        }
        reply_tx
            .send(WorkerEvent::Info {
                dimension: 8,
                max_seq_length: 512,
            })
            .await
            .unwrap();

        let dimension = await_probe(reply_rx, &progress_tx, "org/model").await;

        assert_eq!(dimension.unwrap(), 8);
    }

    /// What a user's cancel looks like from here: the worker is killed and the
    /// probe ends at once, which is what keeps a download cancellable now that
    /// no deadline would have ended it.
    #[tokio::test]
    async fn a_probe_ends_when_its_worker_is_gone() {
        let (reply_tx, reply_rx) = tokio::sync::mpsc::channel(32);
        let (progress_tx, _progress_rx) = tokio::sync::mpsc::channel(1);
        reply_tx
            .send(WorkerEvent::Gone("the user cancelled".to_string()))
            .await
            .unwrap();

        let err = await_probe(reply_rx, &progress_tx, "org/model")
            .await
            .unwrap_err();

        assert!(format!("{err:#}").contains("the user cancelled"));
    }

    #[tokio::test]
    async fn a_probe_that_wants_for_something_says_what() {
        let (reply_tx, reply_rx) = tokio::sync::mpsc::channel(32);
        let (progress_tx, _progress_rx) = tokio::sync::mpsc::channel(1);
        reply_tx
            .send(WorkerEvent::Unmet(UnmetNeeds {
                packages: vec!["timm".to_string()],
                architecture: false,
                detail: "failed".to_string(),
            }))
            .await
            .unwrap();

        let err = await_probe(reply_rx, &progress_tx, "org/model")
            .await
            .unwrap_err();

        assert_eq!(err.downcast_ref::<UnmetNeeds>().unwrap().packages, ["timm"]);
    }

    #[tokio::test]
    async fn a_probe_passes_on_what_the_environment_setup_is_doing() {
        let (reply_tx, reply_rx) = tokio::sync::mpsc::channel(32);
        let (progress_tx, mut progress_rx) = tokio::sync::mpsc::channel(8);
        reply_tx
            .send(WorkerEvent::Progress(EmbedProgress::Setup(
                "Installing Python 3.13".to_string(),
            )))
            .await
            .unwrap();
        reply_tx
            .send(WorkerEvent::Info {
                dimension: 8,
                max_seq_length: 512,
            })
            .await
            .unwrap();

        await_probe(reply_rx, &progress_tx, "org/model")
            .await
            .unwrap();

        assert!(matches!(
            progress_rx.try_recv(),
            Ok(EmbedProgress::Setup(message)) if message == "Installing Python 3.13"
        ));
    }

    #[test]
    fn uninstalling_removes_the_weights_and_the_record() {
        let dir = tempdir().unwrap();
        let requirements_path = dir.path().join("requirements.txt");
        fs::write(&requirements_path, "transformers==5.22.1\n").unwrap();
        let paths = crate::worker::manager::WorkerPaths {
            python_override: None,
            python_package_dir: dir.path().to_path_buf(),
            requirements_path,
            uv_bin: dir.path().join("uv"),
            worker_bin: dir.path().join("worker"),
            data_dir: dir.path().to_path_buf(),
        };
        let repo = paths.hub_cache().join("models--org--old-code");
        fs::create_dir_all(repo.join("snapshots")).unwrap();
        let series = TransformersSeries::parse("4.47").unwrap();
        let record = ModelEnv {
            declared: Some(series),
            needs: Some(EnvNeeds {
                transformers: Some(series),
                ..EnvNeeds::default()
            }),
        };
        record_model_env(&paths, "org/old-code", record).unwrap();
        let (manager, _, _) = crate::worker::manager::WorkerManager::new(
            paths.clone(),
            crate::worker::ipc::WorkerKind::Embed,
        );
        let installer = SBERTInstaller::new(
            EmbedderModel("org/old-code".to_string()),
            manager,
            "cpu".to_string(),
            16,
        );

        installer.uninstall(dir.path()).unwrap();

        assert!(!repo.exists());
        assert!(recorded_model_env(&paths, "org/old-code")
            .unwrap()
            .is_none());
    }

    #[test]
    fn prefixes_are_read_from_where_the_worker_downloads_to() {
        let dir = tempdir().unwrap();
        let paths = crate::worker::manager::WorkerPaths::resolve(dir.path());
        let repo = paths.hub_cache().join("models--org--prompted");
        let snapshot = repo.join("snapshots").join("abc");
        fs::create_dir_all(&snapshot).unwrap();
        fs::create_dir_all(repo.join("refs")).unwrap();
        fs::write(repo.join("refs").join("main"), "abc").unwrap();
        fs::write(
            snapshot.join("config_sentence_transformers.json"),
            r#"{"prompts": {"query": "ask: ", "passage": "text: "}}"#,
        )
        .unwrap();
        let (manager, _, _) = crate::worker::manager::WorkerManager::new(
            paths,
            crate::worker::ipc::WorkerKind::Embed,
        );
        let installer = SBERTInstaller::new(
            EmbedderModel("org/prompted".to_string()),
            manager,
            "cpu".to_string(),
            16,
        );

        let prefixes = installer.prefixes();

        assert_eq!(prefixes.query_prefix, "ask: ");
        assert_eq!(prefixes.passage_prefix, "text: ");
    }

    #[tokio::test]
    async fn a_built_in_model_stays_in_the_base_environment() {
        let dir = tempdir().unwrap();
        let (manager, _, _) = crate::worker::manager::WorkerManager::new(
            crate::worker::manager::WorkerPaths::resolve(dir.path()),
            crate::worker::ipc::WorkerKind::Embed,
        );
        cache_model(&manager, "nomic-ai/nomic-embed-text-v1");
        let installer = SBERTInstaller::new(
            EmbedderModel("nomic-ai/nomic-embed-text-v1".to_string()),
            manager,
            "cpu".to_string(),
            16,
        );
        let (tx, _) = tokio::sync::mpsc::channel(1);

        installer.install(dir.path(), tx).await.unwrap();

        assert_eq!(*installer.python_env.lock().unwrap(), None);
    }

    #[test]
    fn test_list_supported_models_missing_cache() {
        let dir = tempdir().unwrap();
        let missing = dir.path().join("missing");
        let models = list_supported_models(&missing);
        assert!(!models.is_empty());
        assert!(models.iter().all(|m| !m.is_cached));
    }
}
