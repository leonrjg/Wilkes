use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, RwLock};

use tokio::sync::mpsc;

use crate::generate::{GenerationRuntime, GenerationTimings};

use super::ipc::{WorkerEvent, WorkerKind, WorkerRequest};
use super::process::Stop;
use super::runtime::{supervised_manager_loop, until_sealed, ActiveProcessSlot};
use super::DEFAULT_IDLE_TIMEOUT_SECS;

#[derive(Clone, serde::Serialize, serde::Deserialize)]
pub struct WorkerStatus {
    pub active: bool,
    /// "embed", "generate", "recognize" or "read". A sibling of `engine`, not a
    /// replacement: the UI reads `engine`, and overloading it would break that.
    ///
    /// Set from the manager's `WorkerKind` at construction and never cleared:
    /// the role names *which manager this is*, so an idle worker that reported
    /// no role left the UI guessing, and it guessed "embed" for all three.
    /// Optional only because older builds serialised statuses without it.
    #[serde(default)]
    pub role: Option<String>,
    pub engine: Option<String>,
    pub model: Option<String>,
    pub device: Option<String>,
    pub request_mode: Option<String>,
    pub pid: Option<u32>,
    pub timeout_secs: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub generation: Option<GenerationWorkerStatus>,
}

#[derive(Clone, Default, serde::Serialize, serde::Deserialize)]
pub struct GenerationWorkerStatus {
    pub requested_device: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fallback_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_load_micros: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timings: Option<GenerationTimings>,
}

#[derive(Clone)]
pub struct WorkerPaths {
    /// The interpreter to build environments on, instead of choosing one.
    pub python_override: Option<PathBuf>,
    pub python_package_dir: PathBuf,
    pub requirements_path: PathBuf,
    pub uv_bin: PathBuf,
    pub worker_bin: PathBuf,
    pub data_dir: PathBuf,
}

impl WorkerPaths {
    /// Attempt to resolve all paths automatically.
    pub fn resolve(data_dir: &Path) -> Self {
        use crate::path::{python_override, resolve_python_package_dir, resolve_uv};

        let python_package_dir = resolve_python_package_dir().unwrap_or_default();
        let requirements_path = if python_package_dir.exists() {
            python_package_dir.join("requirements.txt")
        } else {
            PathBuf::new()
        };
        let uv_bin = resolve_uv().unwrap_or_default();
        let worker_bin = std::env::current_exe()
            .unwrap_or_default()
            .with_file_name("wilkes-rust-worker");

        Self {
            python_override: python_override(),
            python_package_dir,
            requirements_path,
            uv_bin,
            worker_bin,
            data_dir: data_dir.to_path_buf(),
        }
    }

    /// Where everything `uv` builds lives: environments, interpreters and the
    /// package cache they share.
    pub fn python_root(&self) -> PathBuf {
        self.data_dir.join("python")
    }

    /// Where the Python worker's model downloads land.
    pub fn hub_cache(&self) -> PathBuf {
        self.data_dir.join("huggingface").join("hub")
    }
}

pub enum ManagerCommand {
    Submit {
        req: Box<WorkerRequest>,
        reply: mpsc::Sender<WorkerEvent>,
    },
    ShutdownWorker,
    SetTimeout(u64),
    /// Stop the request the worker is currently serving, without killing it.
    /// Killing would cost a full model reload and throw away the KV cache,
    /// making cancel more expensive than letting the generation finish.
    CancelActiveRequest,
    /// Withdraw one read, by the id it carries. Harmless when it has already
    /// finished; one still queued is dropped when its turn comes, because its
    /// caller is gone.
    CancelRead(u64),
}

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
pub enum ManagerEvent {
    WorkerStarting,
    ReindexingDone,
}

type SenderSlot = Arc<std::sync::Mutex<mpsc::Sender<ManagerCommand>>>;

#[derive(Clone)]
pub struct WorkerManager {
    paths: WorkerPaths,
    sender: SenderSlot,
    active_pid: Arc<AtomicU32>,
    active_process: ActiveProcessSlot,
    /// Status snapshot updated by the manager loop; readable without going through the loop.
    status: Arc<RwLock<WorkerStatus>>,
    /// Raised by [`Self::seal`] and read by the loop before it starts a
    /// process. Shared with the loop rather than sent to it as a command: a
    /// seal has to be in force the instant the user's cancel is handled, and a
    /// command queued behind an in-flight request would not be.
    sealed: Arc<AtomicBool>,
}

impl WorkerManager {
    /// `kind` is what this manager supervises, for its whole life. A manager
    /// holds one worker and a worker serves one role, so the role is the
    /// manager's own identity rather than something read off the process that
    /// happens to be running.
    pub fn new(
        paths: WorkerPaths,
        kind: WorkerKind,
    ) -> (
        Self,
        mpsc::Receiver<ManagerEvent>,
        impl std::future::Future<Output = ()> + Send,
    ) {
        let (tx, rx) = mpsc::channel(32);
        let (event_tx, event_rx) = mpsc::channel(32);
        let active_pid = Arc::new(AtomicU32::new(0));
        let active_process: ActiveProcessSlot = Arc::new(std::sync::Mutex::new(None));
        let status = Arc::new(RwLock::new(WorkerStatus {
            active: false,
            role: Some(kind.as_str().to_string()),
            engine: None,
            model: None,
            device: None,
            request_mode: None,
            pid: None,
            timeout_secs: DEFAULT_IDLE_TIMEOUT_SECS,
            generation: None,
        }));
        let sender: SenderSlot = Arc::new(std::sync::Mutex::new(tx));
        let sealed = Arc::new(AtomicBool::new(false));
        let fut = supervised_manager_loop(
            paths.clone(),
            kind,
            rx,
            event_tx,
            Arc::clone(&active_pid),
            Arc::clone(&active_process),
            Arc::downgrade(&sender),
            Arc::clone(&status),
            Arc::clone(&sealed),
        );
        (
            Self {
                paths,
                sender,
                active_pid,
                active_process,
                status,
                sealed,
            },
            event_rx,
            fut,
        )
    }

    pub fn status(&self) -> WorkerStatus {
        self.status.read().unwrap().clone()
    }

    pub fn paths(&self) -> &WorkerPaths {
        &self.paths
    }

    pub fn record_generation_runtime(&self, runtime: GenerationRuntime) {
        if let Ok(mut status) = self.status.write() {
            let timings = status
                .generation
                .as_ref()
                .and_then(|generation| generation.timings.clone());
            status.device = Some(runtime.device);
            status.generation = Some(GenerationWorkerStatus {
                requested_device: runtime.requested_device,
                fallback_reason: runtime.fallback_reason,
                model_load_micros: Some(runtime.model_load_micros),
                timings,
            });
        }
    }

    pub fn record_generation_timings(&self, timings: GenerationTimings) {
        if let Ok(mut status) = self.status.write() {
            if let Some(generation) = status.generation.as_mut() {
                generation.timings = Some(timings);
            }
        }
    }

    pub async fn send(
        &self,
        cmd: ManagerCommand,
    ) -> Result<(), mpsc::error::SendError<ManagerCommand>> {
        let sender = self.sender.lock().unwrap().clone();
        sender.send(cmd).await
    }

    pub fn try_send(
        &self,
        cmd: ManagerCommand,
    ) -> Result<(), mpsc::error::TrySendError<ManagerCommand>> {
        self.sender.lock().unwrap().try_send(cmd)
    }

    pub fn blocking_send(
        &self,
        cmd: ManagerCommand,
    ) -> Result<(), mpsc::error::SendError<ManagerCommand>> {
        self.sender.lock().unwrap().blocking_send(cmd)
    }

    /// Ask the worker to abandon its in-flight request. Best effort: with no
    /// active worker this is a no-op.
    pub fn cancel_active_request(&self) {
        let _ = self.try_send(ManagerCommand::CancelActiveRequest);
    }

    /// Ask the worker to abandon read `id`, if it is still at it.
    pub fn cancel_read(&self, id: u64) {
        if let Err(e) = self.try_send(ManagerCommand::CancelRead(id)) {
            tracing::warn!("WorkerManager: could not withdraw read {id}: {e}");
        }
    }

    /// Stop the worker between requests, giving it the roof knock.
    ///
    /// What a caller uses when it is *done* with the worker — the end of a
    /// recognition pass, a model it no longer needs resident. The worker is
    /// not mid-inference, so it notices the closed stdin and exits.
    pub fn request_shutdown(&self) {
        self.stop(Stop::RoofKnock);
    }

    /// Kill the worker now, and let nothing start another until
    /// [`Self::unseal`].
    ///
    /// What a user's cancel takes. Both halves are the cancel: a worker
    /// mid-inference is not reading the stdin a knock arrives on, so the three
    /// seconds of grace are three seconds of the cancellation budget spent
    /// before the kill begins; and a kill the next submit undoes by starting a
    /// replacement is not a kill at all. The seal is what makes the kill
    /// final — it is read at the one place a process is born, so a loop that
    /// was already mid-document when the user pressed cancel is answered with
    /// [`WorkerEvent::Gone`] instead of a fresh model load.
    pub fn seal(&self) {
        self.sealed.store(true, Ordering::Release);
        self.stop(Stop::Now);
    }

    /// Admit starts again. The end of the cancellation, not the start of the
    /// next job: whoever sealed lifts it when the work it cancelled has
    /// actually stopped.
    pub fn unseal(&self) {
        self.sealed.store(false, Ordering::Release);
    }

    /// Whether starts are sealed. What a host-side loop asks before it does
    /// more work for a request it would then submit — rendering a book's pages
    /// is minutes of work in this process, and a cancel that only killed the
    /// worker would leave it running.
    pub fn is_sealed(&self) -> bool {
        self.sealed.load(Ordering::Acquire)
    }

    /// Resolves once starts are sealed. For a caller about to wait on something
    /// a kill cannot reach, which the seal has to be able to abandon.
    pub async fn until_sealed(&self) {
        until_sealed(&self.sealed).await;
    }

    /// The process this manager believes is alive, if any. Zeroed by the
    /// shutdown that reaps it, so a non-zero pid after a kill is a kill that
    /// has not landed.
    pub fn live_pid(&self) -> Option<u32> {
        match self.active_pid.load(Ordering::Relaxed) {
            0 => None,
            pid => Some(pid),
        }
    }

    fn stop(&self, stop: Stop) {
        if let Some(proc) = self.active_process.lock().unwrap().take() {
            let active_pid = Arc::clone(&self.active_pid);
            tokio::spawn(async move {
                proc.shutdown(&active_pid, stop).await;
            });
        }
        let _ = self.try_send(ManagerCommand::ShutdownWorker);
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use super::*;
    use crate::types::EmbeddingEngine;
    use crate::worker::ipc::WorkerRole;
    use tempfile::tempdir;

    #[tokio::test]
    async fn test_worker_manager_status_inactive() {
        let paths = WorkerPaths {
            python_override: None,
            python_package_dir: PathBuf::from("pkg"),
            requirements_path: PathBuf::from("reqs.txt"),
            uv_bin: PathBuf::from("venv"),
            worker_bin: PathBuf::from("worker"),
            data_dir: PathBuf::from("data"),
        };

        let (manager, _event_rx, loop_fut) = WorkerManager::new(paths, WorkerKind::Embed);
        let _loop_handle = tokio::spawn(loop_fut);

        let status = manager.status();
        assert!(!status.active);
        assert_eq!(status.timeout_secs, 300);
    }

    /// An idle manager still names its role. It used to report `None`, and the
    /// UI — which has nothing else to go on — labelled all three workers
    /// "Embedding worker".
    #[tokio::test]
    async fn an_idle_manager_reports_the_role_it_supervises() {
        let paths = WorkerPaths {
            python_override: None,
            python_package_dir: PathBuf::from("pkg"),
            requirements_path: PathBuf::from("reqs.txt"),
            uv_bin: PathBuf::from("venv"),
            worker_bin: PathBuf::from("worker"),
            data_dir: PathBuf::from("data"),
        };

        for (kind, expected) in [
            (WorkerKind::Embed, "embed"),
            (WorkerKind::Generate, "generate"),
            (WorkerKind::Recognize, "recognize"),
            (WorkerKind::Read, "read"),
        ] {
            let (manager, _event_rx, loop_fut) = WorkerManager::new(paths.clone(), kind);
            let _loop_handle = tokio::spawn(loop_fut);

            let status = manager.status();
            assert!(!status.active);
            assert_eq!(status.role.as_deref(), Some(expected));
            // The engine belongs to the request, and there is none yet.
            assert!(status.engine.is_none());
        }
    }

    #[tokio::test]
    async fn generation_runtime_records_realized_device_and_timings() {
        let paths = WorkerPaths {
            python_override: None,
            python_package_dir: PathBuf::from("pkg"),
            requirements_path: PathBuf::from("reqs"),
            uv_bin: PathBuf::from("venv"),
            worker_bin: PathBuf::from("worker"),
            data_dir: PathBuf::from("data"),
        };
        let (manager, _event_rx, loop_fut) = WorkerManager::new(paths, WorkerKind::Generate);
        let _loop_handle = tokio::spawn(loop_fut);

        manager.record_generation_runtime(GenerationRuntime {
            requested_device: "auto".to_string(),
            device: "cpu".to_string(),
            fallback_reason: Some("Metal unavailable".to_string()),
            model_load_micros: 42,
        });
        manager.record_generation_timings(GenerationTimings {
            prompt_micros: 10,
            decode_micros: 20,
            constraint_micros: 5,
        });

        let status = manager.status();
        assert_eq!(status.device.as_deref(), Some("cpu"));
        let generation = status.generation.unwrap();
        assert_eq!(generation.requested_device, "auto");
        assert_eq!(generation.model_load_micros, Some(42));
        assert_eq!(generation.timings.unwrap().constraint_micros, 5);
        assert!(generation.fallback_reason.is_some());
    }

    #[tokio::test]
    async fn test_worker_paths_resolve_shapes_paths() {
        let dir = tempdir().unwrap();
        let paths = WorkerPaths::resolve(dir.path());

        assert_eq!(paths.data_dir, dir.path());
        assert_eq!(paths.python_root(), dir.path().join("python"));
        assert_eq!(
            paths.worker_bin.file_name().and_then(|s| s.to_str()),
            Some("wilkes-rust-worker")
        );
    }

    #[tokio::test]
    async fn test_worker_manager_try_send_and_blocking_send() {
        let paths = WorkerPaths {
            python_override: None,
            python_package_dir: PathBuf::from("pkg"),
            requirements_path: PathBuf::from("r"),
            uv_bin: PathBuf::from("v"),
            worker_bin: PathBuf::from("w"),
            data_dir: PathBuf::from("data"),
        };
        let (manager, _event_rx, loop_fut) = WorkerManager::new(paths, WorkerKind::Embed);
        let _loop_handle = tokio::spawn(loop_fut);

        manager.try_send(ManagerCommand::SetTimeout(55)).unwrap();
        let manager_for_blocking = manager.clone();
        tokio::task::spawn_blocking(move || {
            manager_for_blocking
                .blocking_send(ManagerCommand::SetTimeout(77))
                .unwrap();
        })
        .await
        .unwrap();
        tokio::time::sleep(tokio::time::Duration::from_millis(100)).await;

        let status = manager.status();
        assert_eq!(status.timeout_secs, 77);
    }

    #[tokio::test]
    async fn test_worker_manager_lifecycle_no_process() {
        let paths = WorkerPaths {
            python_override: None,
            python_package_dir: PathBuf::from("pkg"),
            requirements_path: PathBuf::from("r"),
            uv_bin: PathBuf::from("v"),
            worker_bin: PathBuf::from("w"),
            data_dir: PathBuf::from("data"),
        };
        let (manager, _event_rx, loop_fut) = WorkerManager::new(paths, WorkerKind::Embed);
        let _loop_handle = tokio::spawn(loop_fut);

        manager.request_shutdown();
    }

    #[tokio::test]
    async fn test_worker_manager_commands() {
        let paths = WorkerPaths {
            python_override: None,
            python_package_dir: PathBuf::from("pkg"),
            requirements_path: PathBuf::from("r"),
            uv_bin: PathBuf::from("v"),
            worker_bin: PathBuf::from("w"),
            data_dir: PathBuf::from("data"),
        };
        let (manager, _event_rx, loop_fut) = WorkerManager::new(paths, WorkerKind::Embed);
        let _loop_handle = tokio::spawn(loop_fut);

        manager.send(ManagerCommand::SetTimeout(100)).await.unwrap();
        manager.send(ManagerCommand::ShutdownWorker).await.unwrap();

        tokio::time::sleep(tokio::time::Duration::from_millis(100)).await;

        let status = manager.status();
        assert_eq!(status.timeout_secs, 100);
    }

    #[tokio::test]
    async fn test_worker_manager_submit() {
        let dir = tempfile::tempdir().unwrap();
        let worker_bin = dir.path().join("fake_worker");
        std::fs::write(&worker_bin, "").unwrap();

        let paths = WorkerPaths {
            python_override: None,
            python_package_dir: PathBuf::from("pkg"),
            requirements_path: PathBuf::from("r"),
            uv_bin: PathBuf::from("v"),
            worker_bin,
            data_dir: PathBuf::from("data"),
        };
        let (manager, _event_rx, loop_fut) = WorkerManager::new(paths, WorkerKind::Embed);
        let _loop_handle = tokio::spawn(loop_fut);

        let (reply_tx, mut reply_rx) = tokio::sync::mpsc::channel(1);
        let req = Box::new(WorkerRequest {
            batch_size: crate::worker::ipc::default_embed_batch_size(),
            mode: "test".to_string(),
            role: WorkerRole::Embed(EmbeddingEngine::Fastembed),
            model: "test_model".to_string(),
            model_dir: PathBuf::from("data"),
            device: "cpu".to_string(),
            texts: None,
            generate: None,
            recognize: None,
            layout: None,
            table: None,
            read: None,
            python_env: None,
            ignore_repo_code: false,
        });

        manager
            .send(ManagerCommand::Submit {
                req,
                reply: reply_tx,
            })
            .await
            .unwrap();

        let _ = reply_rx.recv().await;
    }

    #[tokio::test]
    async fn test_worker_manager_idle_timeout() {
        let paths = WorkerPaths {
            python_override: None,
            python_package_dir: PathBuf::from("pkg"),
            requirements_path: PathBuf::from("r"),
            uv_bin: PathBuf::from("v"),
            worker_bin: PathBuf::from("w"),
            data_dir: PathBuf::from("data"),
        };
        let (manager, _event_rx, loop_fut) = WorkerManager::new(paths, WorkerKind::Embed);
        let _loop_handle = tokio::spawn(loop_fut);

        manager.send(ManagerCommand::SetTimeout(1)).await.unwrap();

        tokio::time::sleep(tokio::time::Duration::from_millis(1500)).await;

        let status = manager.status();
        assert!(!status.active);
    }

    #[tokio::test]
    async fn test_worker_manager_spawn_fail() {
        let dir = tempdir().unwrap();
        let worker_bin = dir.path().join("this_does_not_exist");

        let paths = WorkerPaths {
            python_override: None,
            python_package_dir: PathBuf::from("pkg"),
            requirements_path: PathBuf::from("r"),
            uv_bin: PathBuf::from("v"),
            worker_bin,
            data_dir: PathBuf::from("data"),
        };
        let (manager, _event_rx, loop_fut) = WorkerManager::new(paths, WorkerKind::Embed);
        let _loop_handle = tokio::spawn(loop_fut);

        let (reply_tx, mut reply_rx) = tokio::sync::mpsc::channel(1);
        let req = Box::new(WorkerRequest {
            batch_size: crate::worker::ipc::default_embed_batch_size(),
            mode: "test".to_string(),
            role: WorkerRole::Embed(EmbeddingEngine::Candle),
            model: "m".to_string(),
            model_dir: PathBuf::from("data"),
            device: "cpu".to_string(),
            texts: None,
            generate: None,
            recognize: None,
            layout: None,
            table: None,
            read: None,
            python_env: None,
            ignore_repo_code: false,
        });

        manager
            .send(ManagerCommand::Submit {
                req,
                reply: reply_tx,
            })
            .await
            .unwrap();

        match reply_rx.recv().await {
            Some(WorkerEvent::Error(e)) => assert!(e.contains("Failed to spawn worker")),
            _ => panic!("Expected spawn error"),
        }
    }

    #[tokio::test]
    async fn test_request_shutdown_is_non_blocking() {
        let paths = WorkerPaths {
            python_override: None,
            python_package_dir: PathBuf::from("pkg"),
            requirements_path: PathBuf::from("r"),
            uv_bin: PathBuf::from("v"),
            worker_bin: PathBuf::from("w"),
            data_dir: PathBuf::from("data"),
        };
        let (manager, _event_rx, loop_fut) = WorkerManager::new(paths, WorkerKind::Embed);
        let _loop_handle = tokio::spawn(loop_fut);

        manager.request_shutdown();
    }

    /// A manager's loop ends when the last handle to the manager is dropped.
    ///
    /// It used to hold a sender to its own channel, so the channel could never
    /// close and the loop never ended — and with it the event channel, and
    /// every task reading that. Each workspace switch left three such loops
    /// behind, and the context they reported to with them.
    #[tokio::test]
    async fn dropping_the_last_manager_handle_ends_its_loop() {
        let paths = WorkerPaths {
            python_override: None,
            python_package_dir: PathBuf::from("pkg"),
            requirements_path: PathBuf::from("reqs.txt"),
            uv_bin: PathBuf::from("venv"),
            worker_bin: PathBuf::from("worker"),
            data_dir: PathBuf::from("data"),
        };
        let (manager, mut event_rx, loop_fut) = WorkerManager::new(paths, WorkerKind::Embed);
        let loop_handle = tokio::spawn(loop_fut);
        let clone = manager.clone();
        drop(manager);
        drop(clone);

        tokio::time::timeout(std::time::Duration::from_secs(2), loop_handle)
            .await
            .expect("the manager loop outlived every handle to it")
            .unwrap();
        assert!(
            event_rx.recv().await.is_none(),
            "the event channel stays open after its loop has ended"
        );
    }
}
