//! What a term means where it was met: fetching the reference works that say,
//! and looking a term up in them.

use super::*;
use serde::{Deserialize, Serialize};
use wilkes_core::definitions::{
    self, Choice, DefinitionProgress, DefinitionReporter, DefinitionSourceStatus, Passage, Sense,
};
use wilkes_core::types::{ByteRange, SourceOrigin};

/// Every step of a fetch.
const PROGRESS_EVENT: &str = "definitions-progress";
/// A fetch came to its end, whichever it was.
const DONE_EVENT: &str = "definitions-done";

/// Reports that may wait for a listener before further ones are dropped.
const PROGRESS_QUEUE: usize = 64;

/// The fetches under way in this process, by the directory and the source.
/// Every workspace keeps its definitions in the one place.
static FETCHING: PLMutex<Vec<Fetching>> = PLMutex::new(Vec::new());

struct Fetching {
    dir: PathBuf,
    source: String,
    cancel: CancellationToken,
    progress: Option<DefinitionProgress>,
}

impl Fetching {
    fn is(&self, dir: &Path, source: &str) -> bool {
        self.dir == dir && self.source == source
    }
}

/// A source, and the fetch of it that is under way.
#[derive(Clone, Debug, Serialize)]
pub struct ListedDefinitions {
    #[serde(flatten)]
    pub status: DefinitionSourceStatus,
    pub fetching: bool,
    pub progress: Option<DefinitionProgress>,
}

#[derive(Clone, Debug, Serialize)]
struct FetchDone {
    source: String,
    /// None when it was fetched whole.
    error: Option<String>,
    /// It ended because it was asked to, so the error is no failure.
    cancelled: bool,
}

/// Where a term was met.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "snake_case", tag = "kind")]
pub enum TermPlace {
    /// Selected in a document that is open for reading.
    Document {
        path: PathBuf,
        origin: SourceOrigin,
        #[serde(default)]
        text_range: Option<ByteRange>,
    },
    /// A term the brief of an open draft names.
    Draft { path: PathBuf },
}

impl TermPlace {
    pub fn path(&self) -> &Path {
        match self {
            TermPlace::Document { path, .. } | TermPlace::Draft { path } => path,
        }
    }

    pub fn set_path(&mut self, to: PathBuf) {
        match self {
            TermPlace::Document { path, .. } | TermPlace::Draft { path } => *path = to,
        }
    }
}

/// Why no sense was picked, though there are some.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case", tag = "kind")]
pub enum Undecided {
    /// No decision model is chosen.
    NoModel,
    /// It is chosen, and has not loaded.
    ModelLoading,
    Failed {
        error: String,
    },
}

#[derive(Clone, Debug, Serialize)]
pub struct Defined {
    /// Whether there is anything to look a term up in.
    pub held: bool,
    pub senses: Vec<Sense>,
    /// None when there are no senses, or `undecided` says why.
    pub choice: Option<Choice>,
    pub undecided: Option<Undecided>,
}

/// The lookup whose sense is being chosen: one at a time, the last one asked.
#[derive(Default)]
pub struct DefinitionsRuntime {
    choosing: PLMutex<Option<CancellationToken>>,
}

impl AppContext {
    /// Shared by every workspace, as what it holds is nobody's in particular.
    fn definitions_dir(&self) -> PathBuf {
        self.shared_data_dir.join("definitions")
    }

    pub async fn definitions_status(&self) -> anyhow::Result<Vec<ListedDefinitions>> {
        let dir = self.definitions_dir();
        let of = dir.clone();
        let listed = tokio::task::spawn_blocking(move || definitions::status(&of)).await??;
        let fetching = FETCHING.lock();
        Ok(listed
            .into_iter()
            .map(|status| {
                let under_way = fetching.iter().find(|f| f.is(&dir, &status.source));
                ListedDefinitions {
                    fetching: under_way.is_some(),
                    progress: under_way.and_then(|f| f.progress.clone()),
                    status,
                }
            })
            .collect())
    }

    /// Starts fetching a source, and returns. It goes on when the settings it
    /// was started from are closed: `definitions-progress` says how far it is
    /// and `definitions-done` how it ended.
    pub fn definitions_fetch(self: &Arc<Self>, source: String) -> Result<(), String> {
        let found = definitions::sources()
            .into_iter()
            .find(|known| known.id() == source)
            .ok_or_else(|| format!("There are no definitions called {source:?}"))?;
        let dir = self.definitions_dir();
        let cancel = CancellationToken::new();
        {
            let mut fetching = FETCHING.lock();
            if fetching.iter().any(|f| f.is(&dir, &source)) {
                return Err(format!("{} is already being downloaded", found.name()));
            }
            fetching.push(Fetching {
                dir: dir.clone(),
                source: source.clone(),
                cancel: cancel.clone(),
                progress: None,
            });
        }
        let (tx, mut reports) = mpsc::channel::<DefinitionProgress>(PROGRESS_QUEUE);
        let (events, at) = (self.emitter(), dir.clone());
        let forwarding = tokio::spawn(async move {
            while let Some(progress) = reports.recv().await {
                if let Some(held) = FETCHING
                    .lock()
                    .iter_mut()
                    .find(|f| f.is(&at, &progress.source))
                {
                    held.progress = Some(progress.clone());
                }
                emit(events.as_ref(), PROGRESS_EVENT, &progress);
            }
        });
        let events = self.emitter();
        tokio::spawn(async move {
            let (at, token) = (dir.clone(), cancel.clone());
            // Of its own, so that one that panics is over as well.
            let fetched = tokio::spawn(async move {
                let reporter = DefinitionReporter::new(found.id(), Some(tx));
                let started = std::time::Instant::now();
                let written = definitions::fetch(&at, found.as_ref(), &reporter, &token).await?;
                info!(source = found.id(), ?written, elapsed = ?started.elapsed(), "Definitions fetched");
                anyhow::Ok(())
            })
            .await
            .unwrap_or_else(|error| Err(anyhow::anyhow!("Fetching definitions panicked: {error}")));
            if let Err(error) = forwarding.await {
                error!("Reporting on the definitions panicked: {error}");
            }
            let cancelled = cancel.is_cancelled();
            let error = fetched.err().map(|error| format!("{error:#}"));
            if let Some(error) = &error {
                match cancelled {
                    true => info!(source, "{error}"),
                    false => error!(source, "Fetching definitions failed: {error}"),
                }
            }
            FETCHING.lock().retain(|f| !f.is(&dir, &source));
            emit(
                events.as_ref(),
                DONE_EVENT,
                &FetchDone {
                    source,
                    cancelled: cancelled && error.is_some(),
                    error,
                },
            );
        });
        Ok(())
    }

    /// Asks the fetch of a source to stop. It says when it has.
    pub fn definitions_cancel_fetch(&self, source: &str) {
        let dir = self.definitions_dir();
        if let Some(fetch) = FETCHING.lock().iter().find(|f| f.is(&dir, source)) {
            fetch.cancel.cancel();
        }
    }

    pub async fn definitions_remove(&self, source: String) -> Result<(), String> {
        let dir = self.definitions_dir();
        if FETCHING.lock().iter().any(|f| f.is(&dir, &source)) {
            return Err("It is being downloaded. Stop that first.".to_string());
        }
        tokio::task::spawn_blocking(move || definitions::remove(&dir, &source))
            .await
            .map_err(|error| format!("Removing definitions panicked: {error}"))?
            .map_err(|error| format!("{error:#}"))
    }

    /// What `term` can mean, with nothing said of which it is. Answers at once,
    /// where [`Self::define`] can take a model a while: a common word has
    /// scores of meanings.
    pub async fn definitions_of(&self, term: String) -> Result<Defined, String> {
        let dir = self.definitions_dir();
        let (held, senses) = tokio::task::spawn_blocking(move || {
            anyhow::Ok((
                definitions::any_held(&dir)?,
                definitions::senses(&dir, &term)?,
            ))
        })
        .await
        .map_err(|error| format!("Looking the term up panicked: {error}"))?
        .map_err(|error| format!("{error:#}"))?;
        Ok(Defined {
            held,
            senses,
            choice: None,
            undecided: None,
        })
    }

    /// What `term` can mean, and which of that it means where it was met.
    /// Another lookup made meanwhile withdraws this one.
    pub async fn define(&self, term: String, place: TermPlace) -> Result<Defined, String> {
        let cancel = CancellationToken::new();
        if let Some(earlier) = self.definitions.choosing.lock().replace(cancel.clone()) {
            earlier.cancel();
        }
        let mut defined = self.definitions_of(term.clone()).await?;
        if defined.senses.is_empty() {
            return Ok(defined);
        }
        if super::reading::DECIDER
            .chosen(&self.settings().await)
            .is_none()
        {
            defined.undecided = Some(Undecided::NoModel);
            return Ok(defined);
        }
        let Some(decider) = self.decider.get() else {
            defined.undecided = Some(Undecided::ModelLoading);
            return Ok(defined);
        };
        let passage = match self.passage_of(&term, place).await {
            Ok(passage) => passage,
            Err(error) => {
                error!("The text around a term could not be read: {error:#}");
                defined.undecided = Some(Undecided::Failed {
                    error: format!("{error:#}"),
                });
                return Ok(defined);
            }
        };
        let senses = defined.senses.clone();
        let token = cancel.clone();
        let chosen = tokio::task::spawn_blocking(move || {
            definitions::choose(&decider, &term, &senses, &passage, &token)
        })
        .await
        .unwrap_or_else(|error| Err(anyhow::anyhow!("Choosing a meaning panicked: {error}")));
        match chosen {
            Ok(choice) => defined.choice = Some(choice),
            Err(error) if cancel.is_cancelled() => return Err(format!("{error:#}")),
            Err(error) => {
                error!("The meaning of a term could not be chosen: {error:#}");
                defined.undecided = Some(Undecided::Failed {
                    error: format!("{error:#}"),
                });
            }
        }
        Ok(defined)
    }

    pub fn define_cancel(&self) {
        if let Some(choosing) = self.definitions.choosing.lock().take() {
            choosing.cancel();
        }
    }

    async fn passage_of(&self, term: &str, place: TermPlace) -> anyhow::Result<Passage> {
        match place {
            TermPlace::Draft { path } => {
                let (document, brief) = self.lovm_draft(&path).map_err(anyhow::Error::msg)?;
                // Where the draft uses it, or failing that what the draft is
                // about: a term still to be explained may not be in it yet.
                let wanted = term.trim().to_lowercase();
                let used: Vec<&str> = document
                    .paragraphs
                    .iter()
                    .map(|paragraph| paragraph.text.as_str())
                    .filter(|text| text.to_lowercase().contains(&wanted))
                    .collect();
                let thesis = brief.thesis.trim();
                Ok(Passage {
                    document: (!thesis.is_empty()).then(|| thesis.to_string()),
                    text: match used.first() {
                        Some(text) => text.to_string(),
                        None => document
                            .text
                            .chars()
                            .take(2 * definitions::AROUND)
                            .collect(),
                    },
                })
            }
            TermPlace::Document {
                path,
                origin,
                text_range,
            } => {
                let title = self.cached_title(&path).await?;
                let document = title.or_else(|| {
                    path.file_stem()
                        .map(|stem| stem.to_string_lossy().into_owned())
                });
                let text = tokio::task::spawn_blocking(move || {
                    definitions::text_around(&path, &origin, text_range.as_ref())
                })
                .await??;
                Ok(Passage { document, text })
            }
        }
    }

    /// A document's title as the file list has it. None for a document not
    /// looked at yet, or that has no title: reading it now could mean asking a
    /// service for it, and a selection is waiting.
    async fn cached_title(&self, path: &Path) -> anyhow::Result<Option<String>> {
        let (Some(cache), Some(identity)) = (self.metadata_cache(), FileIdentity::for_path(path))
        else {
            return Ok(None);
        };
        let primary = metadata_source_preference(&self.settings().await.primary_metadata_source);
        let cached = cache
            .lock()
            .map_err(|_| anyhow::anyhow!("metadata cache lock poisoned"))?
            .get_valid_with_primary(path, identity, primary)?;
        Ok(cached
            .and_then(|cached| cached.metadata.title)
            .filter(|title| !title.trim().is_empty()))
    }
}

fn emit(events: &dyn EventEmitter, name: &str, payload: &impl Serialize) {
    match serde_json::to_value(payload) {
        Ok(payload) => events.emit(name, payload),
        Err(error) => error!("{name} does not serialize: {error}"),
    }
}
