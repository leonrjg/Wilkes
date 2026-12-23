use std::path::Path;
use std::time::Duration;

use super::ipc::{WorkerEvent, WorkerProcessKind, WorkerRequest};
use super::manager::WorkerPaths;
use super::python_env::ensure_env;

#[cfg(unix)]
mod unix;
#[cfg(windows)]
mod windows;

#[cfg(unix)]
pub(crate) use unix::WorkerProcess;
#[cfg(windows)]
pub(crate) use windows::WorkerProcess;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum ProcessCommandPlan {
    WorkerBin {
        worker_bin: std::path::PathBuf,
    },
    Sbert {
        python: std::path::PathBuf,
        package_dir: std::path::PathBuf,
        data_dir: std::path::PathBuf,
        cache_root: std::path::PathBuf,
        xdg_cache_root: std::path::PathBuf,
    },
}

#[derive(Debug)]
pub(super) enum ProtocolReadOutcome {
    Emit(WorkerEvent),
    IgnoreNonProtocolLine,
    ClosedStdout,
    ReadError(String),
}

pub(super) const ROOF_KNOCK_TIMEOUT: Duration = Duration::from_secs(3);

/// How much politeness a stop is owed.
///
/// [`Stop::RoofKnock`] closes stdin and gives the worker [`ROOF_KNOCK_TIMEOUT`]
/// to notice and exit: right when the worker is between requests, which is
/// where the idle timeout, a role change and the end of a pass all stop it.
///
/// [`Stop::Now`] kills without the knock, for a caller that knows the worker
/// will not answer one. A worker in the middle of inference is not reading its
/// stdin, so the knock is three seconds it was never going to use — which is
/// the whole cancellation budget, spent before the kill begins. This is the
/// path a user's cancel takes, through
/// [`WorkerManager::seal`](crate::worker::manager::WorkerManager::seal).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Stop {
    RoofKnock,
    Now,
}

impl Stop {
    pub(super) fn grace(self) -> Option<Duration> {
        match self {
            Stop::RoofKnock => Some(ROOF_KNOCK_TIMEOUT),
            Stop::Now => None,
        }
    }
}

#[cfg_attr(not(windows), allow(dead_code))]
#[cfg(any(test, windows))]
pub(super) const CREATE_NO_WINDOW: u32 = 0x0800_0000;

pub(super) async fn build_command_plan(
    paths: &WorkerPaths,
    req: &WorkerRequest,
    reply: &tokio::sync::mpsc::Sender<WorkerEvent>,
) -> Result<ProcessCommandPlan, String> {
    // Which process, asked once. `WorkerRole::process_kind` is the answer, and
    // it is the same answer the manager used to decide whether the worker it
    // already has can serve this request — a second table here is how a
    // manager comes to reuse a process that cannot run the request it kept it
    // for.
    Ok(match req.role.process_kind() {
        WorkerProcessKind::Sidecar => {
            let python = ensure_env(paths, req.python_env.as_ref(), reply).await?;
            let cache_root = paths.data_dir.join("huggingface");
            let xdg_cache_root = paths.data_dir.join(".cache");
            std::fs::create_dir_all(&cache_root).map_err(|e| {
                format!(
                    "Failed to create Hugging Face cache directory {}: {e}",
                    cache_root.display()
                )
            })?;
            std::fs::create_dir_all(&xdg_cache_root).map_err(|e| {
                format!(
                    "Failed to create XDG cache directory {}: {e}",
                    xdg_cache_root.display()
                )
            })?;
            ProcessCommandPlan::Sbert {
                python,
                package_dir: paths.python_package_dir.clone(),
                data_dir: paths.data_dir.clone(),
                cache_root,
                xdg_cache_root,
            }
        }
        WorkerProcessKind::WorkerBin => ProcessCommandPlan::WorkerBin {
            worker_bin: paths.worker_bin.clone(),
        },
    })
}

#[cfg(not(windows))]
pub(super) type ProcessCommand = tokio::process::Command;
#[cfg(windows)]
pub(super) type ProcessCommand = std::process::Command;

pub(super) fn apply_command_plan(plan: &ProcessCommandPlan) -> ProcessCommand {
    let mut command = match plan {
        ProcessCommandPlan::WorkerBin { worker_bin } => {
            let mut command = ProcessCommand::new(worker_bin);
            // fastembed prefers it to the folder each request names, which is
            // where the model was installed.
            command.env_remove("HF_HOME");
            command
        }
        ProcessCommandPlan::Sbert {
            python,
            package_dir,
            data_dir,
            cache_root,
            xdg_cache_root,
        } => {
            let mut command = ProcessCommand::new(python);
            command.env("PYTORCH_ENABLE_MPS_FALLBACK", "1");
            command.env("PYTHONPATH", package_dir);
            command.env("HOME", data_dir);
            command.env("XDG_CACHE_HOME", xdg_cache_root);
            command.env("HF_HOME", cache_root);
            command.env("HF_HUB_CACHE", cache_root.join("hub"));
            command.env("HF_ASSETS_CACHE", cache_root.join("assets"));
            command.env("HF_XET_CACHE", cache_root.join("xet"));
            command.env("HF_HUB_DISABLE_XET", "1");
            command.arg("-m");
            command.arg("wilkes_python_worker");
            command
        }
    };
    suppress_windows_console(&mut command);
    command
}

#[cfg(windows)]
fn suppress_windows_console(command: &mut ProcessCommand) {
    use std::os::windows::process::CommandExt;

    command.creation_flags(CREATE_NO_WINDOW);
}

#[cfg(not(windows))]
fn suppress_windows_console(_command: &mut ProcessCommand) {}

pub(super) fn parse_worker_stdout_line(line: &str) -> ProtocolReadOutcome {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return ProtocolReadOutcome::IgnoreNonProtocolLine;
    }

    match serde_json::from_str::<WorkerEvent>(trimmed) {
        Ok(event) => ProtocolReadOutcome::Emit(event),
        Err(e) => ProtocolReadOutcome::ReadError(format!(
            "Ignoring non-protocol worker stdout line: {e}, raw line: {trimmed}"
        )),
    }
}

#[allow(dead_code)]
fn _assert_path(_: &Path) {}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use crate::types::EmbeddingEngine;
    use crate::worker::ipc::WorkerRole;
    use std::os::unix::fs::PermissionsExt;
    use std::sync::atomic::AtomicU32;
    use tempfile::tempdir;

    #[test]
    fn the_rust_worker_does_not_inherit_a_hugging_face_home() {
        let command = apply_command_plan(&ProcessCommandPlan::WorkerBin {
            worker_bin: "worker".into(),
        });
        #[cfg(not(windows))]
        let command = command.as_std();
        assert!(command
            .get_envs()
            .any(|(name, value)| name == "HF_HOME" && value.is_none()));
    }

    fn write_executable(path: &Path, content: &str) {
        std::fs::write(path, content).unwrap();
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
    }

    fn write_candle_worker_script(path: &Path, output_protocol: bool) {
        let body = if output_protocol {
            r#"#!/bin/sh
read req
echo noise-line
echo '{"Embeddings":[[1.0,2.0]]}'
echo '"Done"'
exit 0
"#
        } else {
            r#"#!/bin/sh
read req
exit 0
"#
        };
        write_executable(path, body);
    }

    /// A reply channel nobody reads, for the setup progress a spawn reports.
    fn unread_reply() -> tokio::sync::mpsc::Sender<WorkerEvent> {
        tokio::sync::mpsc::channel(8).0
    }

    /// A `uv` whose environments hold a Python that answers as the worker does.
    fn write_fake_uv(path: &Path) {
        let script = r#"#!/bin/sh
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
        cat > "$2/bin/python3" <<'EOF'
#!/bin/sh
if [ "$1" = "-m" ] && [ "$2" = "wilkes_python_worker" ]; then
  read req
  echo noise-line
  echo '{"Embeddings":[[1.0,2.0]]}'
  echo '"Done"'
  exit 0
fi
exit 0
EOF
        chmod +x "$2/bin/python3"
        ;;
esac
exit 0
"#;
        write_executable(path, script);
    }

    #[tokio::test]
    async fn test_worker_process_send_request_protocol() {
        let dir = tempdir().unwrap();
        let worker_bin = dir.path().join("worker.sh");
        write_candle_worker_script(&worker_bin, true);

        let paths = WorkerPaths {
            python_override: None,
            python_package_dir: dir.path().to_path_buf(),
            requirements_path: dir.path().join("requirements.txt"),
            uv_bin: dir.path().join("uv"),
            worker_bin: worker_bin.clone(),
            data_dir: dir.path().to_path_buf(),
        };
        std::fs::write(&paths.requirements_path, "torch\n").unwrap();

        let req = WorkerRequest {
            batch_size: crate::worker::ipc::default_embed_batch_size(),
            mode: "embed".to_string(),
            role: WorkerRole::Embed(EmbeddingEngine::Candle),
            model: "m".to_string(),
            model_dir: dir.path().to_path_buf(),
            device: "cpu".to_string(),
            texts: Some(vec!["hello".to_string()]),
            generate: None,
            recognize: None,
            layout: None,
            table: None,
            read: None,
            python_env: None,
            ignore_repo_code: false,
        };

        let active_pid = AtomicU32::new(0);
        let proc = WorkerProcess::spawn(&paths, &req, &active_pid, &unread_reply())
            .await
            .unwrap();
        let (reply_tx, mut reply_rx) = tokio::sync::mpsc::channel(8);
        let req_json = serde_json::to_string(&req).unwrap();
        proc.send_request(&req_json, &reply_tx).await.unwrap();

        match reply_rx.recv().await.unwrap() {
            WorkerEvent::Embeddings(v) => assert_eq!(v, vec![vec![1.0, 2.0]]),
            other => panic!("expected embeddings, got {other:?}"),
        }
        assert!(matches!(reply_rx.recv().await.unwrap(), WorkerEvent::Done));

        proc.shutdown(&active_pid, Stop::RoofKnock).await;
        assert_eq!(active_pid.load(std::sync::atomic::Ordering::Relaxed), 0);
    }

    /// Regression test for a latent cross-request corruption window.
    ///
    /// Dropping the reply receiver used to return immediately, leaving the
    /// worker's remaining output in the pipe for the *next* request to read as
    /// its own. For an embed request that residue was two lines; for a
    /// cancelled generation it is hundreds. `send_request` owns the invariant
    /// "on return, the pipe is at a request boundary".
    #[cfg(unix)]
    #[tokio::test]
    async fn abandoning_a_request_drains_to_the_next_request_boundary() {
        let dir = tempdir().unwrap();
        let worker_bin = dir.path().join("worker.sh");
        write_executable(
            &worker_bin,
            r#"#!/bin/sh
read first
echo '{"Token":{"text":"a"}}'
echo '{"Token":{"text":"b"}}'
echo '{"Token":{"text":"c"}}'
echo '{"Completion":{"tokens":3,"stop":"Eos"}}'
read second
echo '{"Embeddings":[[9.0]]}'
echo '"Done"'
"#,
        );

        let paths = WorkerPaths {
            python_override: None,
            python_package_dir: dir.path().to_path_buf(),
            requirements_path: dir.path().join("requirements.txt"),
            uv_bin: dir.path().join("uv"),
            worker_bin,
            data_dir: dir.path().to_path_buf(),
        };
        let req = WorkerRequest {
            batch_size: crate::worker::ipc::default_embed_batch_size(),
            mode: "generate".to_string(),
            role: WorkerRole::Embed(EmbeddingEngine::Candle),
            model: "m".to_string(),
            model_dir: dir.path().to_path_buf(),
            device: "cpu".to_string(),
            texts: None,
            generate: None,
            recognize: None,
            layout: None,
            table: None,
            read: None,
            python_env: None,
            ignore_repo_code: false,
        };
        let req_json = serde_json::to_string(&req).unwrap();

        let active_pid = AtomicU32::new(0);
        let proc = WorkerProcess::spawn(&paths, &req, &active_pid, &unread_reply())
            .await
            .unwrap();

        // A one-slot channel whose receiver is dropped after the first token:
        // the remaining tokens and the Completion have nowhere to go.
        let (reply_tx, mut reply_rx) = tokio::sync::mpsc::channel(1);
        let abandon = async {
            let first = reply_rx.recv().await;
            assert!(matches!(first, Some(WorkerEvent::Token { .. })));
            drop(reply_rx);
        };
        let (send_result, ()) = tokio::join!(proc.send_request(&req_json, &reply_tx), abandon);
        assert!(send_result.is_ok());
        drop(reply_tx);

        // The next request must read its own reply, not the residue of the
        // first one.
        let (second_tx, mut second_rx) = tokio::sync::mpsc::channel(8);
        proc.send_request(&req_json, &second_tx).await.unwrap();
        match second_rx.recv().await.unwrap() {
            WorkerEvent::Embeddings(v) => assert_eq!(v, vec![vec![9.0]]),
            other => panic!("read the previous request's residue: {other:?}"),
        }

        proc.shutdown(&active_pid, Stop::RoofKnock).await;
    }

    #[tokio::test]
    async fn test_worker_process_send_request_closed_stdout() {
        let dir = tempdir().unwrap();
        let worker_bin = dir.path().join("worker.sh");
        write_candle_worker_script(&worker_bin, false);

        let paths = WorkerPaths {
            python_override: None,
            python_package_dir: dir.path().to_path_buf(),
            requirements_path: dir.path().join("requirements.txt"),
            uv_bin: dir.path().join("uv"),
            worker_bin: worker_bin.clone(),
            data_dir: dir.path().to_path_buf(),
        };
        std::fs::write(&paths.requirements_path, "torch\n").unwrap();

        let req = WorkerRequest {
            batch_size: crate::worker::ipc::default_embed_batch_size(),
            mode: "embed".to_string(),
            role: WorkerRole::Embed(EmbeddingEngine::Candle),
            model: "m".to_string(),
            model_dir: dir.path().to_path_buf(),
            device: "cpu".to_string(),
            texts: Some(vec!["hello".to_string()]),
            generate: None,
            recognize: None,
            layout: None,
            table: None,
            read: None,
            python_env: None,
            ignore_repo_code: false,
        };

        let active_pid = AtomicU32::new(0);
        let proc = WorkerProcess::spawn(&paths, &req, &active_pid, &unread_reply())
            .await
            .unwrap();
        let (reply_tx, mut reply_rx) = tokio::sync::mpsc::channel(8);
        let req_json = serde_json::to_string(&req).unwrap();
        let res = proc.send_request(&req_json, &reply_tx).await;
        assert!(res.is_err());
        // `Gone`, not `Error`: the process ended, and the callers that
        // submit in a loop have to tell that from a failure the worker
        // reported while still alive. See the loop invariant in AGENTS.md.
        match reply_rx.recv().await.unwrap() {
            WorkerEvent::Gone(msg) => assert!(msg.contains("closed stdout")),
            other => panic!("expected a gone worker, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn test_worker_process_send_request_write_failure() {
        let dir = tempdir().unwrap();
        let worker_bin = dir.path().join("worker.sh");
        write_executable(&worker_bin, "#!/bin/sh\nexit 0\n");

        let paths = WorkerPaths {
            python_override: None,
            python_package_dir: dir.path().to_path_buf(),
            requirements_path: dir.path().join("requirements.txt"),
            uv_bin: dir.path().join("uv"),
            worker_bin: worker_bin.clone(),
            data_dir: dir.path().to_path_buf(),
        };
        std::fs::write(&paths.requirements_path, "torch\n").unwrap();

        let req = WorkerRequest {
            batch_size: crate::worker::ipc::default_embed_batch_size(),
            mode: "embed".to_string(),
            role: WorkerRole::Embed(EmbeddingEngine::Candle),
            model: "m".to_string(),
            model_dir: dir.path().to_path_buf(),
            device: "cpu".to_string(),
            texts: Some(vec!["hello".to_string()]),
            generate: None,
            recognize: None,
            layout: None,
            table: None,
            read: None,
            python_env: None,
            ignore_repo_code: false,
        };

        let active_pid = AtomicU32::new(0);
        let proc = WorkerProcess::spawn(&paths, &req, &active_pid, &unread_reply())
            .await
            .unwrap();
        let (reply_tx, mut reply_rx) = tokio::sync::mpsc::channel(8);
        let req_json = serde_json::to_string(&req).unwrap();
        let res = proc.send_request(&req_json, &reply_tx).await;
        assert!(res.is_err());
        // A worker whose stdin will not take the request is a worker that is
        // not going to serve the next one either.
        assert!(matches!(
            reply_rx.recv().await.unwrap(),
            WorkerEvent::Gone(_)
        ));
    }

    #[tokio::test]
    async fn test_worker_process_send_request_read_error() {
        let dir = tempdir().unwrap();
        let worker_bin = dir.path().join("worker.sh");
        write_executable(
            &worker_bin,
            r#"#!/bin/sh
read req
printf '\377\n'
exit 0
"#,
        );

        let paths = WorkerPaths {
            python_override: None,
            python_package_dir: dir.path().to_path_buf(),
            requirements_path: dir.path().join("requirements.txt"),
            uv_bin: dir.path().join("uv"),
            worker_bin: worker_bin.clone(),
            data_dir: dir.path().to_path_buf(),
        };
        std::fs::write(&paths.requirements_path, "torch\n").unwrap();

        let req = WorkerRequest {
            batch_size: crate::worker::ipc::default_embed_batch_size(),
            mode: "embed".to_string(),
            role: WorkerRole::Embed(EmbeddingEngine::Candle),
            model: "m".to_string(),
            model_dir: dir.path().to_path_buf(),
            device: "cpu".to_string(),
            texts: Some(vec!["hello".to_string()]),
            generate: None,
            recognize: None,
            layout: None,
            table: None,
            read: None,
            python_env: None,
            ignore_repo_code: false,
        };

        let active_pid = AtomicU32::new(0);
        let proc = WorkerProcess::spawn(&paths, &req, &active_pid, &unread_reply())
            .await
            .unwrap();
        let (reply_tx, mut reply_rx) = tokio::sync::mpsc::channel(8);
        let req_json = serde_json::to_string(&req).unwrap();
        let res = proc.send_request(&req_json, &reply_tx).await;
        assert!(res.is_err());
        match reply_rx.recv().await.unwrap() {
            WorkerEvent::Gone(msg) => assert!(msg.contains("failed to read")),
            other => panic!("expected a gone worker, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn test_worker_process_shutdown_kills_hung_process() {
        let dir = tempdir().unwrap();
        let worker_bin = dir.path().join("worker.sh");
        write_executable(&worker_bin, "#!/bin/sh\nsleep 5\nexit 0\n");

        let paths = WorkerPaths {
            python_override: None,
            python_package_dir: dir.path().to_path_buf(),
            requirements_path: dir.path().join("requirements.txt"),
            uv_bin: dir.path().join("uv"),
            worker_bin: worker_bin.clone(),
            data_dir: dir.path().to_path_buf(),
        };
        std::fs::write(&paths.requirements_path, "torch\n").unwrap();

        let req = WorkerRequest {
            batch_size: crate::worker::ipc::default_embed_batch_size(),
            mode: "embed".to_string(),
            role: WorkerRole::Embed(EmbeddingEngine::Candle),
            model: "m".to_string(),
            model_dir: dir.path().to_path_buf(),
            device: "cpu".to_string(),
            texts: Some(vec!["hello".to_string()]),
            generate: None,
            recognize: None,
            layout: None,
            table: None,
            read: None,
            python_env: None,
            ignore_repo_code: false,
        };

        let active_pid = AtomicU32::new(0);
        let proc = WorkerProcess::spawn(&paths, &req, &active_pid, &unread_reply())
            .await
            .unwrap();
        proc.shutdown(&active_pid, Stop::RoofKnock).await;
        assert_eq!(active_pid.load(std::sync::atomic::Ordering::Relaxed), 0);
    }

    /// What a user's cancel costs: no grace period, and no waiting for a
    /// worker that is not listening. The worker here ignores its stdin
    /// entirely, which is what one in the middle of inference does — under a
    /// roof knock it would cost the full [`ROOF_KNOCK_TIMEOUT`], which is the
    /// whole cancellation budget.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_kill_without_a_grace_period_does_not_wait_for_the_worker() {
        let dir = tempdir().unwrap();
        let worker_bin = dir.path().join("worker.sh");
        // Ignores EOF on stdin and outlives any deadline this test has.
        write_executable(&worker_bin, "#!/bin/sh\nsleep 300\nexit 0\n");

        let paths = WorkerPaths {
            python_override: None,
            python_package_dir: dir.path().to_path_buf(),
            requirements_path: dir.path().join("requirements.txt"),
            uv_bin: dir.path().join("uv"),
            worker_bin: worker_bin.clone(),
            data_dir: dir.path().to_path_buf(),
        };
        std::fs::write(&paths.requirements_path, "torch\n").unwrap();

        let req = WorkerRequest {
            batch_size: crate::worker::ipc::default_embed_batch_size(),
            mode: "embed".to_string(),
            role: WorkerRole::Embed(EmbeddingEngine::Candle),
            model: "m".to_string(),
            model_dir: dir.path().to_path_buf(),
            device: "cpu".to_string(),
            texts: Some(vec!["hello".to_string()]),
            generate: None,
            recognize: None,
            layout: None,
            table: None,
            read: None,
            python_env: None,
            ignore_repo_code: false,
        };

        let active_pid = AtomicU32::new(0);
        let proc = WorkerProcess::spawn(&paths, &req, &active_pid, &unread_reply())
            .await
            .unwrap();
        let started = std::time::Instant::now();
        proc.shutdown(&active_pid, Stop::Now).await;
        let took = started.elapsed();

        assert_eq!(active_pid.load(std::sync::atomic::Ordering::Relaxed), 0);
        assert!(
            took < ROOF_KNOCK_TIMEOUT,
            "a kill without a grace period took {took:?}, which is the grace period it was \
             supposed to skip"
        );
    }

    #[tokio::test]
    async fn test_worker_process_spawn_sbert_build_command() {
        let dir = tempdir().unwrap();
        let uv_bin = dir.path().join("uv");
        write_fake_uv(&uv_bin);

        let requirements_path = dir.path().join("requirements.txt");
        std::fs::write(&requirements_path, "torch\n").unwrap();

        let paths = WorkerPaths {
            python_override: None,
            python_package_dir: dir.path().to_path_buf(),
            requirements_path,
            uv_bin,
            worker_bin: dir.path().join("unused-worker"),
            data_dir: dir.path().to_path_buf(),
        };

        let req = WorkerRequest {
            batch_size: crate::worker::ipc::default_embed_batch_size(),
            mode: "embed".to_string(),
            role: WorkerRole::Embed(EmbeddingEngine::SBERT),
            model: "intfloat/e5-small-v2".to_string(),
            model_dir: dir.path().to_path_buf(),
            device: "cpu".to_string(),
            texts: Some(vec!["hello".to_string()]),
            generate: None,
            recognize: None,
            layout: None,
            table: None,
            read: None,
            python_env: None,
            ignore_repo_code: false,
        };

        let active_pid = AtomicU32::new(0);
        let proc = WorkerProcess::spawn(&paths, &req, &active_pid, &unread_reply())
            .await
            .unwrap();
        let (reply_tx, mut reply_rx) = tokio::sync::mpsc::channel(8);
        let req_json = serde_json::to_string(&req).unwrap();
        proc.send_request(&req_json, &reply_tx).await.unwrap();

        match reply_rx.recv().await.unwrap() {
            WorkerEvent::Embeddings(v) => assert_eq!(v, vec![vec![1.0, 2.0]]),
            other => panic!("expected embeddings, got {other:?}"),
        }
        assert!(matches!(reply_rx.recv().await.unwrap(), WorkerEvent::Done));
    }

    #[test]
    fn test_parse_worker_stdout_line_variants() {
        match parse_worker_stdout_line("") {
            ProtocolReadOutcome::IgnoreNonProtocolLine => {}
            other => panic!("expected ignore, got {other:?}"),
        }

        match parse_worker_stdout_line(r#"{"Done":null}"#) {
            ProtocolReadOutcome::Emit(WorkerEvent::Done) => {}
            other => panic!("expected done event, got {other:?}"),
        }

        match parse_worker_stdout_line("not json") {
            ProtocolReadOutcome::ReadError(message) => {
                assert!(message.contains("Ignoring non-protocol worker stdout line"));
            }
            other => panic!("expected read error, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn test_worker_process_send_request_read_error_variant() {
        let dir = tempdir().unwrap();
        let worker_bin = dir.path().join("worker.sh");

        write_executable(
            &worker_bin,
            r#"#!/bin/sh
read req
echo 'not json'
echo '"Done"'
exit 0
"#,
        );

        let paths = WorkerPaths {
            python_override: None,
            python_package_dir: dir.path().to_path_buf(),
            requirements_path: dir.path().join("requirements.txt"),
            uv_bin: dir.path().join("uv"),
            worker_bin: worker_bin.clone(),
            data_dir: dir.path().to_path_buf(),
        };
        std::fs::write(&paths.requirements_path, "torch\n").unwrap();

        let req = WorkerRequest {
            batch_size: crate::worker::ipc::default_embed_batch_size(),
            mode: "embed".to_string(),
            role: WorkerRole::Embed(EmbeddingEngine::Candle),
            model: "m".to_string(),
            model_dir: dir.path().to_path_buf(),
            device: "cpu".to_string(),
            texts: Some(vec!["hello".to_string()]),
            generate: None,
            recognize: None,
            layout: None,
            table: None,
            read: None,
            python_env: None,
            ignore_repo_code: false,
        };

        let active_pid = AtomicU32::new(0);
        let proc = WorkerProcess::spawn(&paths, &req, &active_pid, &unread_reply())
            .await
            .unwrap();
        let (reply_tx, mut reply_rx) = tokio::sync::mpsc::channel(8);
        let req_json = serde_json::to_string(&req).unwrap();
        proc.send_request(&req_json, &reply_tx).await.unwrap();

        assert!(matches!(reply_rx.recv().await.unwrap(), WorkerEvent::Done));
    }
}
