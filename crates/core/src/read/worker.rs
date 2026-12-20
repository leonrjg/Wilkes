//! `Reader` over IPC. Mirrors `generate::worker::WorkerGenerator`.

use std::path::PathBuf;

use tokio_util::sync::CancellationToken;

use super::{
    ReadCancelled, ReadOperation, ReadRequest, ReadResult, Reader, ReaderEngine, ReaderIdentity,
    ReaderReport,
};
use crate::models::progress::ProgressTx;
use crate::worker::fault::WorkerFault;
use crate::worker::ipc::{WorkerEvent, WorkerRequest, WorkerRole};
use crate::worker::manager::{ManagerCommand, WorkerManager};
use crate::worker::EnvNeeds;

/// Which model a read runs on, and where.
#[derive(Clone)]
pub(crate) struct ReadTarget {
    pub(crate) engine: ReaderEngine,
    pub(crate) model_id: String,
    pub(crate) device: String,
    pub(crate) python_env: Option<EnvNeeds>,
}

impl ReadTarget {
    fn request(&self, read: ReadRequest) -> WorkerRequest {
        WorkerRequest {
            batch_size: crate::worker::ipc::default_embed_batch_size(),
            mode: "read".to_string(),
            role: WorkerRole::Read(self.engine),
            model: self.model_id.clone(),
            model_dir: PathBuf::new(),
            device: self.device.clone(),
            texts: None,
            generate: None,
            recognize: None,
            layout: None,
            table: None,
            read: Some(read),
            python_env: self.python_env.clone(),
            ignore_repo_code: false,
        }
    }
}

/// Send one read and wait for its answer, for as long as it takes or until
/// `cancel`. The wait ends at once on a cancel; the worker is told, and what it
/// still says is drained by the manager.
pub(crate) async fn submit(
    manager: &WorkerManager,
    target: &ReadTarget,
    operation: ReadOperation,
    progress: Option<&ProgressTx>,
    cancel: &CancellationToken,
) -> anyhow::Result<ReadResult> {
    if cancel.is_cancelled() {
        return Err(ReadCancelled.into());
    }
    let read = ReadRequest::new(operation);
    let id = read.id;
    let (reply, mut events) = tokio::sync::mpsc::channel(32);
    manager
        .send(ManagerCommand::Submit {
            req: Box::new(target.request(read)),
            reply,
        })
        .await
        .map_err(|e| WorkerFault::gone(format!("failed to send command to manager: {e}")))?;

    let mut result = None;
    loop {
        let event = tokio::select! {
            biased;
            () = cancel.cancelled() => {
                manager.cancel_read(id);
                return Err(ReadCancelled.into());
            }
            event = events.recv() => event,
        };
        match event {
            Some(WorkerEvent::Read(found)) => result = Some(found),
            Some(WorkerEvent::Done) => {
                return result.ok_or_else(|| {
                    WorkerFault::reported("the worker finished without an answer".to_string())
                })
            }
            Some(WorkerEvent::Cancelled) => return Err(ReadCancelled.into()),
            Some(WorkerEvent::Unmet(needs)) => return Err(anyhow::Error::new(needs)),
            Some(WorkerEvent::Error(error)) => return Err(WorkerFault::reported(error)),
            Some(WorkerEvent::Gone(detail)) => return Err(WorkerFault::gone(detail)),
            Some(WorkerEvent::Progress(step)) => {
                if let Some(progress) = progress {
                    // A notification the next one supersedes.
                    if let Err(e) = progress.try_send(step) {
                        tracing::trace!("dropping reader progress: {e}");
                    }
                }
            }
            Some(other) => tracing::warn!("ignoring unexpected event of a read: {other:?}"),
            None => {
                return Err(WorkerFault::gone(
                    "the worker finished without answering a read",
                ))
            }
        }
    }
}

pub struct WorkerReader {
    manager: WorkerManager,
    /// Captured at construction (always in an async context) so that `perform`
    /// can be called from non-Tokio threads.
    tokio_handle: tokio::runtime::Handle,
    target: ReadTarget,
    report: ReaderReport,
}

impl WorkerReader {
    pub(crate) fn new(manager: WorkerManager, target: ReadTarget, report: ReaderReport) -> Self {
        Self {
            manager,
            tokio_handle: tokio::runtime::Handle::current(),
            target,
            report,
        }
    }
}

impl Reader for WorkerReader {
    fn perform_reporting(
        &self,
        operation: ReadOperation,
        progress: Option<&ProgressTx>,
        cancel: &CancellationToken,
    ) -> anyhow::Result<ReadResult> {
        if let Some(needed) = operation.requires() {
            anyhow::ensure!(
                self.supports(needed),
                "'{}' does not provide {}",
                self.target.model_id,
                needed.describe()
            );
        }
        self.tokio_handle
            .block_on(submit(&self.manager, &self.target, operation, progress, cancel))
    }

    fn model_id(&self) -> &str {
        &self.target.model_id
    }

    fn report(&self) -> &ReaderReport {
        &self.report
    }

    fn identity(&self) -> ReaderIdentity {
        ReaderIdentity::of(self.target.engine, &self.target.model_id, &self.report)
    }
}
