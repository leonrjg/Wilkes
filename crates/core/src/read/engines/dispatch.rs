//! Engine dispatch for reading: the one attachment and catalogue boundary, so
//! callers never learn which engine serves a model. A reader runs on this
//! machine or on another Wilkes, which [`ReadingLocation`] says.

use std::path::Path;
use std::sync::Arc;

use crate::models::progress::ProgressTx;
use crate::read::decide::DecisionFormat;
use crate::read::dictionaries::DICTIONARIES;
use crate::read::explain::ReviewFormat;
use crate::read::verify::StepFormat;
use crate::read::{Reader, ReaderCapability, ReaderCatalogue, ReaderEngine};
use crate::remote::{RemoteHost, RemoteSeal};
use crate::worker::manager::{WorkerManager, WorkerPaths};

use super::remote::{ReaderAddress, RemoteReader};

/// Where a reader runs, and what that place needs to run it.
#[derive(Clone)]
pub enum ReadingLocation {
    /// This machine, in `manager`'s worker on `device`.
    Local {
        manager: Box<WorkerManager>,
        device: String,
    },
    /// Another Wilkes instance. The device is its own.
    Remote {
        host: Arc<RemoteHost>,
        seal: Arc<RemoteSeal>,
    },
}

/// Everything that can be read with at `location`, described without loading
/// any of it.
pub async fn catalogue(location: &ReadingLocation) -> anyhow::Result<ReaderCatalogue> {
    match location {
        ReadingLocation::Remote { host, .. } => host.reader_catalogue().await,
        ReadingLocation::Local { manager, .. } => {
            let paths = manager.paths().clone();
            tokio::task::spawn_blocking(move || local_catalogue(&paths)).await?
        }
    }
}

fn local_catalogue(paths: &WorkerPaths) -> anyhow::Result<ReaderCatalogue> {
    let engines = ReaderEngine::supported();
    let listed = |list: fn(ReaderEngine, &WorkerPaths) -> anyhow::Result<Vec<ReaderCapability>>| {
        let of_each: Vec<Vec<ReaderCapability>> = engines
            .iter()
            .map(|engine| list(*engine, paths))
            .collect::<anyhow::Result<_>>()?;
        anyhow::Ok(of_each.into_iter().flatten().collect())
    };
    let models = listed(super::python::list_models)?;
    let verifiers = listed(super::python::list_verifiers)?;
    let explainers = listed(super::python::list_explainers)?;
    let deciders = listed(super::python::list_deciders)?;
    Ok(ReaderCatalogue {
        engines,
        memory_bytes: crate::memory::total_bytes()?,
        models,
        verifiers,
        explainers,
        deciders,
        dictionaries: DICTIONARIES
            .iter()
            .filter(|dictionary| dictionary.is_installed(paths))
            .map(|dictionary| dictionary.id.to_string())
            .collect(),
    })
}

/// Install the model if it is not at `location`, measure it, and attach it.
pub async fn attach_reader(
    location: &ReadingLocation,
    address: ReaderAddress,
    progress: ProgressTx,
) -> anyhow::Result<Arc<dyn Reader>> {
    match location {
        ReadingLocation::Remote { host, seal } => Ok(Arc::new(
            RemoteReader::attach(Arc::clone(host), Arc::clone(seal), address, progress).await?,
        )),
        ReadingLocation::Local { manager, device } => {
            super::python::attach(
                address.engine,
                &address.model,
                *manager.clone(),
                device.clone(),
                progress,
            )
            .await
        }
    }
}

pub fn fetch_model_size(engine: ReaderEngine, model_id: &str) -> anyhow::Result<u64> {
    match engine {
        ReaderEngine::Transformers | ReaderEngine::Mlx => {
            crate::models::hf_hub::fetch_model_size(model_id)
        }
    }
}

/// Remove a model's weights and everything recorded about it here.
pub fn uninstall(engine: ReaderEngine, model_id: &str, paths: &WorkerPaths) -> anyhow::Result<()> {
    match engine {
        ReaderEngine::Transformers | ReaderEngine::Mlx => super::python::uninstall(model_id, paths),
    }
}

/// The full-precision model `model_id` is a quantised copy of, or itself: what
/// a dictionary names when it says which reader it was trained on.
pub fn full_precision(model_id: &str) -> &str {
    super::python::full_precision(model_id)
}

/// How `model_id` is asked to judge the steps of a text, if it can be.
pub fn step_format(model_id: &str) -> Option<&'static StepFormat> {
    super::python::step_format(model_id)
}

/// How `model_id` is asked to say why a step of a text does not hold, if it
/// can be.
pub fn review_format(model_id: &str) -> Option<&'static ReviewFormat> {
    super::python::review_format(model_id)
}

/// How `model_id` is asked to pick an answer to a question about a text, if it
/// can be.
pub fn decision_format(model_id: &str) -> Option<&'static DecisionFormat> {
    super::python::decision_format(model_id)
}

/// Where per-reader records live, under the installation's data directory.
pub fn readers_dir(data_dir: &Path) -> std::path::PathBuf {
    data_dir.join("readers")
}
