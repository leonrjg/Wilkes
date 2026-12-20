//! Engine dispatch for reading: the one attachment and catalogue boundary, so
//! callers never learn which engine serves a model.

use std::path::Path;
use std::sync::Arc;

use crate::models::progress::ProgressTx;
use crate::read::{Reader, ReaderCapability, ReaderEngine};
use crate::worker::manager::{WorkerManager, WorkerPaths};

pub const DEFAULT_READER_MODEL: &str = super::transformers::DEFAULT_MODEL;

/// Every model this build can read with, described without loading one.
pub fn list_models(
    engine: ReaderEngine,
    paths: &WorkerPaths,
) -> anyhow::Result<Vec<ReaderCapability>> {
    match engine {
        ReaderEngine::Transformers => super::transformers::list_models(paths),
    }
}

/// Install the model if it is not here, measure it, and attach it.
pub async fn attach_reader(
    engine: ReaderEngine,
    model_id: &str,
    manager: WorkerManager,
    device: String,
    progress: ProgressTx,
) -> anyhow::Result<Arc<dyn Reader>> {
    match engine {
        ReaderEngine::Transformers => {
            super::transformers::attach(model_id, manager, device, progress).await
        }
    }
}

pub fn fetch_model_size(engine: ReaderEngine, model_id: &str) -> anyhow::Result<u64> {
    match engine {
        ReaderEngine::Transformers => crate::models::hf_hub::fetch_model_size(model_id),
    }
}

/// Remove a model's weights and everything recorded about it here.
pub fn uninstall(engine: ReaderEngine, model_id: &str, paths: &WorkerPaths) -> anyhow::Result<()> {
    match engine {
        ReaderEngine::Transformers => super::transformers::uninstall(model_id, paths),
    }
}

/// Where per-reader records live, under the installation's data directory.
pub fn readers_dir(data_dir: &Path) -> std::path::PathBuf {
    data_dir.join("readers")
}
