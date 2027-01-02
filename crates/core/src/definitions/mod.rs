//! What terms mean: reference works kept on this machine, looked up by name.
//!
//! Beside [`crate::catalogue`] and not part of it. A catalogue holds works that
//! could be added to the library and is searched as a literature source; this
//! holds entries that say what a name means, and is asked for one name at a
//! time. What they share is that both are fetched before they can answer, and
//! that what was fetched can be dropped.
//!
//! A name often means several things, and a reference work files each under a
//! name of its own. [`DefinitionStore::senses`] returns all of them and ranks
//! none: which one a text means is a question about that text, put to a
//! decision model by [`choose::choose`]. Where there is no such model the
//! senses are what there is to show.

pub mod choose;
pub mod passage;
pub mod store;
pub mod wikipedia;

use std::path::{Path, PathBuf};

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

pub use choose::{choose, Choice, Passage};
pub use passage::{text_around, AROUND};
pub use store::{DefinitionStore, DefinitionWriter, Sense, Written};

/// How far fetching a source has got.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct DefinitionProgress {
    pub source: String,
    pub stage: DefinitionStage,
    /// Out of `total`, in whatever the stage counts.
    pub done: u64,
    pub total: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DefinitionStage {
    /// The entries themselves, in files.
    Entries,
    /// The other names entries are found by, in bytes.
    Names,
    /// Putting the names in order. It is not known how far that has got.
    Finishing,
}

/// Says how far a fetch has got, to whoever is listening. Lossy: a report
/// nobody has room for is dropped, and never holds the fetch up.
#[derive(Clone)]
pub struct DefinitionReporter {
    source: &'static str,
    tx: Option<mpsc::Sender<DefinitionProgress>>,
}

impl DefinitionReporter {
    pub fn new(source: &'static str, tx: Option<mpsc::Sender<DefinitionProgress>>) -> Self {
        Self { source, tx }
    }

    pub fn report(&self, stage: DefinitionStage, done: u64, total: u64) {
        if let Some(tx) = &self.tx {
            let _ = tx.try_send(DefinitionProgress {
                source: self.source.to_string(),
                stage,
                done,
                total,
            });
        }
    }
}

/// A reference work definitions are taken from.
#[async_trait]
pub trait DefinitionSource: Send + Sync {
    fn id(&self) -> &'static str;

    /// What it is called, wherever a person is told about it.
    fn name(&self) -> &'static str;

    /// The licence its text is used under, and where that can be read.
    fn license(&self) -> (&'static str, &'static str);

    /// About how much is downloaded to fetch it, and about how much is kept.
    fn sizes(&self) -> (u64, u64);

    /// Where the entry called `title` can be read whole.
    fn url(&self, title: &str) -> String;

    /// Writes the whole of it. The writer is finished by the caller, so a
    /// fetch that fails or is cancelled leaves what was held before.
    async fn fetch(
        &self,
        writer: DefinitionWriter,
        reporter: &DefinitionReporter,
        cancel: &CancellationToken,
    ) -> anyhow::Result<DefinitionWriter>;
}

/// Every source this build knows.
pub fn sources() -> Vec<Box<dyn DefinitionSource>> {
    vec![Box::new(wikipedia::Wikipedia::default())]
}

/// What is held of one source, for a list of them.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct DefinitionSourceStatus {
    pub source: String,
    pub name: String,
    pub license: String,
    pub license_url: String,
    pub download_bytes: u64,
    pub disk_bytes: u64,
    /// None when it has not been fetched.
    pub held: Option<Held>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Held {
    pub fetched_at_ms: i64,
    pub entries: u64,
    pub names: u64,
    pub bytes: u64,
}

/// The file a source is kept in. A source is held when its file is there, and
/// dropping it is deleting the file.
pub fn store_path(dir: &Path, source: &str) -> PathBuf {
    dir.join(format!("{source}.db"))
}

pub fn status(dir: &Path) -> anyhow::Result<Vec<DefinitionSourceStatus>> {
    sources()
        .iter()
        .map(|source| {
            let (license, license_url) = source.license();
            let (download_bytes, disk_bytes) = source.sizes();
            Ok(DefinitionSourceStatus {
                source: source.id().to_string(),
                name: source.name().to_string(),
                license: license.to_string(),
                license_url: license_url.to_string(),
                download_bytes,
                disk_bytes,
                held: DefinitionStore::open(&store_path(dir, source.id()))?
                    .map(|store| store.held())
                    .transpose()?,
            })
        })
        .collect()
}

/// Fetches one source, in place of what was held of it.
pub async fn fetch(
    dir: &Path,
    source: &dyn DefinitionSource,
    reporter: &DefinitionReporter,
    cancel: &CancellationToken,
) -> anyhow::Result<Written> {
    let path = store_path(dir, source.id());
    std::fs::create_dir_all(dir)?;
    let writer = DefinitionWriter::create(&path)?;
    let writer = source.fetch(writer, reporter, cancel).await?;
    reporter.report(DefinitionStage::Finishing, 0, 0);
    let cancel = cancel.clone();
    tokio::task::spawn_blocking(move || writer.finish(&cancel)).await?
}

/// Every sense `term` has, in every source held.
pub fn senses(dir: &Path, term: &str) -> anyhow::Result<Vec<Sense>> {
    let mut senses = Vec::new();
    for source in sources() {
        if let Some(store) = DefinitionStore::open(&store_path(dir, source.id()))? {
            senses.extend(store.senses(term, source.as_ref())?);
        }
    }
    Ok(senses)
}

/// Whether any source is held.
pub fn any_held(dir: &Path) -> anyhow::Result<bool> {
    for source in sources() {
        if DefinitionStore::open(&store_path(dir, source.id()))?.is_some() {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Drops what is held of a source, and anything a fetch of it that was killed
/// left behind.
pub fn remove(dir: &Path, source: &str) -> anyhow::Result<()> {
    anyhow::ensure!(
        sources().iter().any(|known| known.id() == source),
        "There are no definitions called {source:?}"
    );
    store::clear(&store_path(dir, source))
}
