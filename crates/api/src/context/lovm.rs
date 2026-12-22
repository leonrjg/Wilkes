//! LOVM in a workspace: the open drafts, the passes over them, and the
//! validation that says which signals to believe.

use super::*;

use wilkes_core::generate::tasks::draft_review::{
    explain_event, margin_remark, retry_sentence, EventEvidence,
};
use wilkes_core::lovm::decisions::{self, Decided, Decision, ListedDecision};
use wilkes_core::lovm::events::Calibrations;
use wilkes_core::lovm::reference::{self, Essay};
use wilkes_core::lovm::segment::{Document, IdSource};
use wilkes_core::lovm::session::{
    self, check_lens, compare_draft, dependency_lens, save_draft, Finding, Session,
};
use wilkes_core::lovm::signals::{
    registry, Cache, Concept, Dependencies, Fitted, Library, Near, Pass, Unit,
};
use wilkes_core::lovm::types::{
    Analysis, Badge, Brief, Cadence, DictionaryStatus, Draft, DraftComparison, EventKind, Lens,
    LensSpan, LovmStatus, OpenedSession, ReaderEvent, ReaderState, SignalReport, Span,
    ValidationPhase, ValidationProgress,
};
use wilkes_core::lovm::validation::{
    self, baseline_key, Configuration, Evidences, Measured, PlantedTexts, Validation, Validator,
};
use wilkes_core::lovm::fitting;
use wilkes_core::read::dictionaries::{dictionary, Dictionary, DICTIONARIES};
use wilkes_core::read::{is_cancelled, ReaderOperation};
use wilkes_core::read::explain::StepInText;
use wilkes_core::types::SourceOrigin;

/// How long the writer has to stop for the pause signals to run.
const PAUSE: std::time::Duration = std::time::Duration::from_millis(900);

/// And for the ones that take the reader seconds each.
const IDLE: std::time::Duration = std::time::Duration::from_secs(5);

/// Nearest passages looked at for each claim.
const NEAREST: usize = 3;

/// Sentences, or whatever else it is about, that a decision is tried on before
/// it is kept.
const TRIED: usize = 12;

/// Paragraphs a document of the writer's needs to say anything about how they
/// write.
const MIN_BASELINE_PARAGRAPHS: usize = 4;

/// Characters of a draft the explainer is given around the sentence it is asked
/// about. It reads them again for every question, so this is most of the wait
/// before it starts to write.
const EXPLAINED_CHARS: usize = 6_000;

/// One open draft.
pub(super) struct OpenDraft {
    session: PLMutex<Session>,
    cache: Cache,
    /// Of the passes running over the current revision.
    cancel: PLMutex<CancellationToken>,
}

/// What every pass reads the same of: the models' fitted parts and the tiers.
struct Configured {
    configuration: Configuration,
    /// Not part of what was measured: the tiers of the other signals hold
    /// whichever verifier is attached.
    verifier: Option<String>,
    fitted: Fitted,
    calibrations: Calibrations,
}

#[derive(Default)]
pub struct LovmRuntime {
    drafts: PLMutex<HashMap<PathBuf, Arc<OpenDraft>>>,
    /// Read from disk once per configuration.
    configured: PLMutex<Option<Arc<Configured>>>,
    validation: PLMutex<Option<CancellationToken>>,
    /// Dictionary downloads and fits: one at a time, and cancelled together.
    installing: PLMutex<Option<CancellationToken>>,
    /// A decision being tried: one at a time, the last one asked for.
    pub(super) trying: PLMutex<Option<CancellationToken>>,
}

/// What a decision came to about one thing of a draft it was tried on.
#[derive(Clone, Debug, PartialEq, serde::Serialize)]
pub struct TriedDecision {
    /// The words it was made about. None for the draft as a whole.
    pub text: Option<String>,
    pub decided: Decided,
}

/// The open index, less the draft itself: a draft in the library would
/// otherwise cover its own claims.
struct IndexLibrary {
    index: Arc<Mutex<Option<SemanticIndex>>>,
    draft: HashSet<PathBuf>,
}

impl Library for IndexLibrary {
    fn nearest(&self, vectors: &[Vec<f32>]) -> anyhow::Result<Vec<Vec<Near>>> {
        let guard = self.index.lock().unwrap_or_else(|p| p.into_inner());
        let index = guard
            .as_ref()
            .ok_or_else(|| anyhow::anyhow!("The semantic index was closed"))?;
        vectors
            .iter()
            .map(|vector| {
                Ok(index
                    .query_scoped_filtered(
                        vector,
                        NEAREST,
                        wilkes_core::embed::index::db::SemanticQueryScope::Corpus,
                        None,
                        Some(&self.draft),
                    )?
                    .into_iter()
                    .map(|chunk| Near {
                        similarity: chunk.score,
                        text: chunk.chunk_text,
                        path: chunk.file_path,
                        page: match chunk.origin {
                            SourceOrigin::PdfPage { page, .. } => Some(page),
                            SourceOrigin::TextFile { .. } => None,
                        },
                    })
                    .collect())
            })
            .collect()
    }
}

fn describe(kind: EventKind) -> &'static str {
    match kind {
        EventKind::PredictableRun => "this reads as what anyone would have written",
        EventKind::SurprisalSpike => "the words here were not the ones expected, and it read as a stumble",
        EventKind::AmbiguousReference => "it was unclear who or what a pronoun stood for",
        EventKind::PromiseOpened => "this promises something the reader now waits for",
        EventKind::PromiseDelivered => "this delivers something promised earlier",
        EventKind::PromiseDangling => "something promised here never comes",
        EventKind::ThesisDrift => "this paragraph is far from the thesis",
        EventKind::FlowBreak => "the step from the paragraph before is rough",
        EventKind::UnusedParagraph => "nothing later rests on this paragraph",
        EventKind::UnpreparedParagraph => "the text before this paragraph does not prepare the reader for it",
        EventKind::MissingBreak => "the reader expected a paragraph break before this sentence",
        EventKind::UnexpectedBreak => "this paragraph break comes earlier than the reader expected",
        EventKind::WrongLink => "the transition word here pulls against how these sentences relate",
        EventKind::MissingLink => "this shifts direction without a transition word",
        EventKind::AgainstThesis => "this paragraph reads as arguing against the thesis",
        EventKind::Redundancy => "this repeats an earlier paragraph",
        EventKind::Filler => "this restates the sentence before it",
        EventKind::Hedged => "this is hedged",
        EventKind::ToneMismatch => "the tone here pulls away from the tone in the brief",
        EventKind::VoiceShift => "this does not sound like the rest",
        EventKind::Doubt => "the reader doubts this claim",
        EventKind::Unsound => "this does not seem to hold, or to follow from what comes before it",
        EventKind::UncoveredClaim => "nothing in the notes or the library backs this claim",
        EventKind::UnusedNote => "a note is not used anywhere",
        EventKind::DependedOn => "much of what follows rests on this",
        EventKind::ThesisJump => "here the point of the piece becomes clear",
        EventKind::EndingOffTopic => "the ending does not come back to the opening",
        EventKind::EndingDisagrees => "the ending does not agree with the thesis",
        EventKind::Decided => "a question the writer has asked of the draft came out against it",
    }
}

impl AppContext {
    fn lovm_dir(&self) -> PathBuf {
        self.shared_data_dir.join("lovm")
    }

    pub async fn lovm_status(&self) -> Result<LovmStatus, String> {
        // Awaited before a lock is taken: in one expression the guards would be
        // held across the second wait.
        let reader = self.is_reader_ready().await;
        let generator = self.is_generation_ready().await;
        Ok(LovmStatus {
            reader,
            embedder: self.embedder.lock().is_some(),
            style_embedder: self.style_embedder.lock().is_some(),
            generator,
            verifier: self.verifier.is_attached(),
            decider: self.decider.is_attached(),
            open_drafts: self.lovm.drafts.lock().keys().cloned().collect(),
        })
    }

    /// The dictionary in use, when it describes the attached reader.
    fn selected_dictionary(
        settings: &Settings,
        reader: Option<&Arc<dyn wilkes_core::read::Reader>>,
    ) -> Option<&'static Dictionary> {
        let chosen = dictionary(settings.lovm.dictionary.as_deref()?)?;
        reader
            .is_some_and(|reader| chosen.describes(reader.model_id()))
            .then_some(chosen)
    }

    /// Everything a pass over `draft` can draw on, with nothing fitted yet.
    async fn lovm_models(&self, draft: Option<&Path>) -> (Dependencies, Settings) {
        let settings = self.settings().await;
        let reader = self
            .reader
            .lock()
            .clone()
            .filter(|_| settings.reader.enabled);
        let generator = self.generator.lock().clone().filter(|_| {
            settings.generation.enabled && settings.generation.model.is_some()
        });
        let library = self.is_semantic_ready().then(|| {
            Arc::new(IndexLibrary {
                index: self.index.lock().clone(),
                draft: draft.map(Path::to_path_buf).into_iter().collect(),
            }) as Arc<dyn Library>
        });
        let dependencies = Dependencies {
            embedder: self.embedder.lock().clone(),
            style: self.style_embedder.lock().clone(),
            reader,
            generator,
            verifier: self.verifier.get(),
            decider: self.decider.get(),
            decisions: decisions::in_use(&settings.lovm.decisions),
            library,
            fitted: Fitted::default(),
        };
        (dependencies, settings)
    }

    /// What was fitted and settled for these models, read from disk the first
    /// time and after every change of configuration.
    async fn lovm_configured(
        &self,
        dependencies: &Dependencies,
        settings: &Settings,
    ) -> anyhow::Result<Arc<Configured>> {
        let chosen = Self::selected_dictionary(settings, dependencies.reader.as_ref());
        let configuration = Configuration::of(dependencies, chosen.map(|d| d.id));
        let verifier = dependencies.verifier.as_ref().map(|v| v.identity().id());
        let given = dependencies.given();
        if let Some(held) = self.lovm.configured.lock().as_ref() {
            if held.configuration == configuration && held.verifier == verifier {
                return Ok(Arc::clone(held));
            }
        }
        let paths = self.read_manager.paths().clone();
        let reader = dependencies.reader.as_ref().map(|r| r.identity());
        let dir = self.lovm_dir();
        let hosts = settings.lovm.baseline.clone();
        let held = configuration.clone();
        let configured = tokio::task::spawn_blocking(move || -> anyhow::Result<Configured> {
            let version = reference::sets().version;
            let fitted = match &reader {
                Some(reader) => {
                    let readouts = fitting::load_readouts(&paths, reader, version)?;
                    let bindings = chosen
                        .map(|d| fitting::load_bindings(&paths, reader, d.id, version))
                        .transpose()?;
                    fitting::fitted(&readouts, chosen.zip(bindings.as_ref()))
                }
                None => Fitted::default(),
            };
            let validation = validation::load(&dir, &held)?
                .filter(|v| v.reference_version == version);
            let mut calibrations = match &validation {
                Some(validation) => {
                    let writer = writer_hosts(&hosts)?;
                    let baseline =
                        validation::load_baseline(&dir, &baseline_key(&held, &writer))?;
                    validation::calibrations(validation, baseline.as_ref())
                }
                None => Calibrations::new(),
            };
            calibrations.extend(given);
            Ok(Configured {
                configuration: held,
                verifier,
                fitted,
                calibrations,
            })
        })
        .await??;
        let configured = Arc::new(configured);
        *self.lovm.configured.lock() = Some(Arc::clone(&configured));
        Ok(configured)
    }

    async fn lovm_pass_inputs(
        &self,
        draft: &Path,
    ) -> anyhow::Result<(Dependencies, Arc<Configured>)> {
        let (mut dependencies, settings) = self.lovm_models(Some(draft)).await;
        let configured = self.lovm_configured(&dependencies, &settings).await?;
        dependencies.fitted = configured.fitted.clone();
        Ok((dependencies, configured))
    }

    /// Models, dictionary or tiers changed: forget what was read for the old
    /// ones and read the open drafts again.
    pub(super) fn lovm_configuration_changed(self: &Arc<Self>) {
        *self.lovm.configured.lock() = None;
        let paths: Vec<PathBuf> = self.lovm.drafts.lock().keys().cloned().collect();
        for path in paths {
            self.start_lovm_passes(path, false);
        }
    }

    /// Stop everything LOVM is doing. What a detached reader, a closed
    /// workspace and the quitting application have in common.
    pub(super) fn cancel_lovm_work(&self) {
        for draft in self.lovm.drafts.lock().values() {
            draft.cancel.lock().cancel();
        }
        if let Some(validation) = self.lovm.validation.lock().as_ref() {
            validation.cancel();
        }
        if let Some(install) = self.lovm.installing.lock().as_ref() {
            install.cancel();
        }
        self.lovm_cancel_try();
    }

    fn open_draft(&self, path: &Path) -> Result<Arc<OpenDraft>, String> {
        self.lovm
            .drafts
            .lock()
            .get(path)
            .cloned()
            .ok_or_else(|| format!("{} is not open", path.display()))
    }

    pub(super) fn lovm_record(&self, path: &Path) -> anyhow::Result<crate::research::LovmDocument> {
        self.research_store()?
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .lovm_document(path)
    }

    fn update_lovm_record(
        &self,
        path: &Path,
        change: impl FnOnce(&mut crate::research::LovmDocument),
    ) -> Result<(), String> {
        self.ensure_writable().map_err(|error| error.to_string())?;
        let store = self.research_store().map_err(|e| format!("{e:#}"))?;
        let mut store = store.lock().unwrap_or_else(|p| p.into_inner());
        let mut record = store.lovm_document(path).map_err(|e| format!("{e:#}"))?;
        change(&mut record);
        store
            .save_lovm_document(path, &record)
            .map_err(|e| format!("{e:#}"))
    }

    pub async fn lovm_open(
        self: &Arc<Self>,
        path: PathBuf,
        text: String,
    ) -> Result<OpenedSession, String> {
        let settings = self.settings().await;
        let (roots, _) = library_roots(&settings);
        // Checked as the file it is, as saving it is, and kept under the name
        // the editor knows it by.
        let resolved = std::fs::canonicalize(&path)
            .map_err(|error| format!("Cannot read {}: {error}", path.display()))?;
        Self::ensure_path_in_library(&resolved, &roots, "Draft")?;
        let record = self.lovm_record(&path).map_err(|e| format!("{e:#}"))?;
        let opened = OpenedSession {
            brief: record.brief.clone(),
            drafts: record.drafts.iter().map(|d| d.draft.clone()).collect(),
            analysis: None,
        };
        let draft = Arc::new(OpenDraft {
            session: PLMutex::new(Session::new(
                path.clone(),
                &text,
                record.brief,
                &record.dismissals,
            )),
            cache: Cache::default(),
            cancel: PLMutex::new(CancellationToken::new()),
        });
        // Opened twice — in both halves of a split view, say — it is one
        // session with the later text.
        if let Some(previous) = self.lovm.drafts.lock().insert(path.clone(), draft) {
            previous.cancel.lock().cancel();
        }
        self.start_lovm_passes(path, false);
        Ok(opened)
    }

    pub fn lovm_edit(
        self: &Arc<Self>,
        path: PathBuf,
        text: String,
        cursor: usize,
        revision: u64,
    ) -> Result<(), String> {
        let draft = self.open_draft(&path)?;
        if draft.session.lock().edit(&text, cursor, revision) {
            self.start_lovm_passes(path, false);
        }
        Ok(())
    }

    pub fn lovm_close(&self, path: &Path) {
        if let Some(draft) = self.lovm.drafts.lock().remove(path) {
            draft.cancel.lock().cancel();
        }
    }

    /// Run the slow signals now instead of when the writer has gone quiet.
    pub fn lovm_run_idle(self: &Arc<Self>, path: PathBuf) -> Result<(), String> {
        self.open_draft(&path)?;
        self.start_lovm_passes(path, true);
        Ok(())
    }

    /// Start the three cadences over the draft as it stands, cancelling those
    /// over any earlier version of it.
    fn start_lovm_passes(self: &Arc<Self>, path: PathBuf, at_once: bool) {
        let Ok(draft) = self.open_draft(&path) else {
            return;
        };
        let cancel = CancellationToken::new();
        std::mem::replace(&mut *draft.cancel.lock(), cancel.clone()).cancel();
        let ctx = Arc::clone(self);
        tokio::spawn(async move {
            let passes = async {
                if !ctx.settings().await.lovm.enabled {
                    return Ok(());
                }
                for (cadence, wait) in [
                    (Cadence::Keystroke, None),
                    (Cadence::Pause, Some(PAUSE)),
                    (Cadence::Idle, Some(IDLE)),
                ] {
                    if let Some(wait) = wait.filter(|_| !at_once) {
                        tokio::time::sleep(wait).await;
                    }
                    ctx.lovm_pass(&path, &draft, cadence, &cancel).await?;
                }
                anyhow::Ok(())
            };
            let outcome = tokio::select! {
                biased;
                () = cancel.cancelled() => return,
                outcome = passes => outcome,
            };
            if let Err(error) = outcome {
                error!(path = %path.display(), "LOVM pass failed: {error:#}");
            }
        });
    }

    async fn lovm_pass(
        self: &Arc<Self>,
        path: &Path,
        draft: &Arc<OpenDraft>,
        cadence: Cadence,
        cancel: &CancellationToken,
    ) -> anyhow::Result<()> {
        let (dependencies, configured) = self.lovm_pass_inputs(path).await?;
        let snapshot = {
            let mut session = draft.session.lock();
            session.started(cadence);
            session.snapshot()
        };
        let (held, token, events) = (Arc::clone(draft), cancel.clone(), Arc::clone(&self.events));
        let calibrations = Arc::clone(&configured);
        tokio::task::spawn_blocking(move || {
            let emit = |analysis: &Analysis| match serde_json::to_value(analysis) {
                Ok(payload) => events.emit("lovm-analysis", payload),
                Err(error) => error!("An analysis does not serialize: {error}"),
            };
            // A slow pass is announced, or what the quick one found would look
            // like all there is until it ends.
            if cadence != Cadence::Keystroke && !token.is_cancelled() {
                let mut session = held.session.lock();
                let analysis = session.analysis(&calibrations.calibrations, &dependencies);
                drop(session);
                emit(&analysis);
            }
            session::run(
                &snapshot,
                cadence,
                &dependencies,
                &held.cache,
                &token,
                &mut |finding: Finding| {
                    let mut session = held.session.lock();
                    let current = session.commit(snapshot.revision, finding);
                    // The slow signals report one by one; the others are over
                    // before a partial answer would be read.
                    if current && cadence == Cadence::Idle {
                        let analysis = session.analysis(&calibrations.calibrations, &dependencies);
                        drop(session);
                        emit(&analysis);
                    }
                },
            );
            if token.is_cancelled() {
                return;
            }
            let analysis = {
                let mut session = held.session.lock();
                session.finished(snapshot.revision, cadence);
                session.analysis(&calibrations.calibrations, &dependencies)
            };
            emit(&analysis);
        })
        .await?;
        Ok(())
    }

    /// `None` while the reading the lens shows is still to come: the analysis
    /// that brings it is the time to ask again.
    pub async fn lovm_lens(
        &self,
        path: PathBuf,
        lens: Lens,
    ) -> Result<Option<Vec<LensSpan>>, String> {
        let draft = self.open_draft(&path)?;
        let (dependencies, configured) = self
            .lovm_pass_inputs(&path)
            .await
            .map_err(|e| format!("{e:#}"))?;
        check_lens(&lens, &dependencies).map_err(|e| format!("{e:#}"))?;
        let Lens::Dependency { sentence } = lens else {
            return draft
                .session
                .lock()
                .lens(&lens, &configured.calibrations, &dependencies)
                .map_err(|e| format!("{e:#}"));
        };
        let snapshot = draft.session.lock().snapshot();
        // Withdrawn with the passes: an edit makes it stale too.
        let cancel = draft.cancel.lock().clone();
        tokio::task::spawn_blocking(move || {
            dependency_lens(&snapshot, &dependencies, sentence, &cancel)
        })
        .await
        .map_err(|e| format!("The lens task panicked: {e}"))?
        .map(Some)
        .map_err(|e| format!("{e:#}"))
    }

    pub async fn lovm_state_at(&self, path: PathBuf, offset: usize) -> Result<ReaderState, String> {
        let draft = self.open_draft(&path)?;
        let (_, configured) = self
            .lovm_pass_inputs(&path)
            .await
            .map_err(|e| format!("{e:#}"))?;
        let state = draft
            .session
            .lock()
            .state_at(&configured.calibrations, offset);
        state.ok_or_else(|| "There is nothing to have read before this position".to_string())
    }

    pub fn lovm_set_brief(self: &Arc<Self>, path: PathBuf, brief: Brief) -> Result<(), String> {
        let draft = self.open_draft(&path)?;
        self.update_lovm_record(&path, |record| record.brief = brief.clone())?;
        draft.session.lock().set_brief(brief);
        self.start_lovm_passes(path, false);
        Ok(())
    }

    /// Dismiss a badge, or bring it back with `reason` absent. `decision` is the
    /// one a decision's badge was given for.
    pub async fn lovm_dismiss(
        &self,
        path: PathBuf,
        sentence: u64,
        badge: Badge,
        decision: Option<String>,
        reason: Option<String>,
    ) -> Result<(), String> {
        let draft = self.open_draft(&path)?;
        let saved = {
            let mut session = draft.session.lock();
            match reason {
                Some(reason) => session.dismiss(sentence, badge, decision, reason),
                None => session.restore(sentence, badge, decision),
            }
            session.saved_dismissals()
        };
        self.update_lovm_record(&path, |record| record.dismissals = saved)?;
        let analysis = self.lovm_analysis(&path, &draft).await?;
        self.emit_lovm_analysis(&analysis);
        Ok(())
    }

    async fn lovm_analysis(
        &self,
        path: &Path,
        draft: &OpenDraft,
    ) -> Result<Analysis, String> {
        let (dependencies, configured) = self
            .lovm_pass_inputs(path)
            .await
            .map_err(|e| format!("{e:#}"))?;
        let analysis = draft
            .session
            .lock()
            .analysis(&configured.calibrations, &dependencies);
        Ok(analysis)
    }

    fn emit_lovm_analysis(&self, analysis: &Analysis) {
        match serde_json::to_value(analysis) {
            Ok(payload) => self.events.emit("lovm-analysis", payload),
            Err(error) => error!("An analysis does not serialize: {error}"),
        }
    }

    pub async fn lovm_save_draft(&self, path: PathBuf, name: String) -> Result<Draft, String> {
        let draft = self.open_draft(&path)?;
        let analysis = self.lovm_analysis(&path, &draft).await?;
        let saved = save_draft(
            Draft {
                id: uuid::Uuid::new_v4().to_string(),
                name,
                saved_at: chrono::Utc::now().to_rfc3339(),
            },
            draft.session.lock().document(),
            &analysis.verdicts,
        );
        let described = saved.draft.clone();
        self.update_lovm_record(&path, |record| record.drafts.push(saved))?;
        Ok(described)
    }

    pub fn lovm_delete_draft(&self, path: &Path, draft_id: &str) -> Result<(), String> {
        self.update_lovm_record(path, |record| record.drafts.retain(|d| d.draft.id != draft_id))
    }

    pub async fn lovm_compare_draft(
        &self,
        path: PathBuf,
        draft_id: String,
    ) -> Result<DraftComparison, String> {
        let draft = self.open_draft(&path)?;
        let record = self.lovm_record(&path).map_err(|e| format!("{e:#}"))?;
        let saved = record
            .drafts
            .iter()
            .find(|d| d.draft.id == draft_id)
            .ok_or_else(|| "That draft is no longer kept".to_string())?;
        let analysis = self.lovm_analysis(&path, &draft).await?;
        let session = draft.session.lock();
        Ok(compare_draft(saved, session.document(), &analysis.verdicts))
    }

    /// The evidence for one event, as a generator is told it.
    fn event_evidence(document: &Document, event: &ReaderEvent) -> EventEvidence {
        let around = document
            .sentence_at(event.span.start)
            .map(|index| {
                let first = &document.sentences[index.saturating_sub(3)];
                let last = &document.sentences[(index + 2).min(document.sentences.len() - 1)];
                Span::new(first.span.start, last.span.end.max(event.span.end))
            })
            .unwrap_or(event.span);
        let mut evidence: Vec<String> = event
            .support
            .iter()
            .filter(|support| support.agrees)
            .filter_map(|support| wilkes_core::lovm::signals::signal(&support.signal))
            .map(|signal| signal.claim.to_string())
            .collect();
        if let Some(detail) = &event.detail {
            evidence.push(format!("It concerns: {detail}"));
        }
        if let Some(related) = event.related {
            evidence.push(format!("Compare: {}", document.slice(related)));
        }
        let mut what = describe(event.kind).to_string();
        if let Some(decision) = &event.decision {
            what = decision.title.clone();
            for answered in &decision.answered {
                let answer = answered
                    .chances
                    .iter()
                    .max_by(|a, b| a.1.total_cmp(&b.1))
                    .map_or("", |(name, _)| name.as_str());
                evidence.push(format!("Asked: {} Answered: {answer}", answered.ask));
            }
            if let Some(page) = &decision.page {
                evidence.push(format!("The page says: {}", page.text));
            }
        }
        EventEvidence {
            what,
            passage: document.slice(event.span).to_string(),
            context: document.slice(around).to_string(),
            evidence,
        }
    }

    /// The badge's own event of a sentence, widened to the whole sentence.
    async fn sentence_evidence(
        &self,
        path: &Path,
        sentence: u64,
    ) -> Result<EventEvidence, String> {
        let draft = self.open_draft(path)?;
        let analysis = self.lovm_analysis(path, &draft).await?;
        let verdict = analysis
            .verdicts
            .iter()
            .find(|v| v.sentence == sentence)
            .ok_or_else(|| "That sentence has no badge any more".to_string())?;
        let event = verdict
            .events
            .first()
            .and_then(|id| analysis.events.iter().find(|e| e.id == *id))
            .ok_or_else(|| "The badge has no event behind it".to_string())?;
        let session = draft.session.lock();
        let document = session.document();
        let mut evidence = Self::event_evidence(document, event);
        if let Some(index) = document.sentence_index(sentence) {
            evidence.passage = document.sentences[index].text.clone();
        }
        Ok(evidence)
    }

    pub async fn lovm_explain(
        self: Arc<Self>,
        request_id: String,
        path: PathBuf,
        event_id: String,
    ) -> Result<(), String> {
        let draft = self.open_draft(&path)?;
        let analysis = self.lovm_analysis(&path, &draft).await?;
        let event = analysis
            .events
            .iter()
            .find(|e| e.id == event_id)
            .ok_or_else(|| "That event has been withdrawn".to_string())?;
        if event.kind == EventKind::Unsound {
            let settings = self.settings().await;
            if Self::chosen_explainer(&settings).is_some() {
                let text = Self::step_in_text(draft.session.lock().document(), event)?;
                return self.explain_unsound(request_id, text).await;
            }
        }
        let evidence = Self::event_evidence(draft.session.lock().document(), event);
        self.run_generation_stream(
            request_id,
            GenerationTask::EventExplanation,
            move |_, generator, sink| explain_event(generator.as_ref(), &evidence, sink),
        )
        .await
    }

    /// The sentence an event is about, among those nearest to it.
    pub(super) fn step_in_text(
        document: &Document,
        event: &ReaderEvent,
    ) -> Result<StepInText, String> {
        let index = event
            .sentence
            .and_then(|id| document.sentence_index(id))
            .ok_or_else(|| "That sentence is no longer in the draft".to_string())?;
        let length = |i: usize| document.sentences[i].text.chars().count();
        let (mut first, mut last) = (index, index);
        let mut taken = length(index);
        // Outwards from the sentence, so that what is left out is what is
        // furthest from it.
        loop {
            let before = first.checked_sub(1);
            let after = Some(last + 1).filter(|&i| i < document.sentences.len());
            let next = match (before, after) {
                (Some(before), Some(after)) if index - before <= after - index => before,
                (_, Some(after)) => after,
                (Some(before), None) => before,
                (None, None) => break,
            };
            taken += length(next);
            if taken > EXPLAINED_CHARS {
                break;
            }
            first = first.min(next);
            last = last.max(next);
        }
        Ok(StepInText {
            steps: document.sentences[first..=last]
                .iter()
                .map(|sentence| sentence.on_one_line())
                .collect(),
            index: index - first,
            skipped: first,
        })
    }

    /// Have the explainer say why a doubted sentence does not hold, or that it
    /// does. It is not told of the doubt, so its verdict is a second opinion,
    /// and is given when it differs.
    async fn explain_unsound(
        self: Arc<Self>,
        request_id: String,
        text: StepInText,
    ) -> Result<(), String> {
        let ctx = Arc::clone(&self);
        let explainer = async move { ctx.explainer().await.map_err(|e| format!("{e:#}")) };
        self.stream_text(
            request_id,
            GenerationTask::EventExplanation,
            explainer,
            move |explainer, say, cancel| {
                let review = explainer.explain(&text, say, cancel)?;
                let mut said = review.explanation;
                if review.holds {
                    said.push_str(
                        "\n\nThis second model finds that the sentence holds, so the mark may be \
                         wrong.",
                    );
                }
                Ok(said)
            },
        )
        .await
    }

    pub async fn lovm_remark(
        self: Arc<Self>,
        request_id: String,
        path: PathBuf,
        sentence: u64,
    ) -> Result<(), String> {
        let evidence = self.sentence_evidence(&path, sentence).await?;
        self.run_generation_stream(
            request_id,
            GenerationTask::MarginRemark,
            move |_, generator, sink| margin_remark(generator.as_ref(), &evidence, sink),
        )
        .await
    }

    pub async fn lovm_retry(
        self: Arc<Self>,
        request_id: String,
        path: PathBuf,
        sentence: u64,
    ) -> Result<(), String> {
        let evidence = self.sentence_evidence(&path, sentence).await?;
        self.run_generation_stream(
            request_id,
            GenerationTask::SentenceRetry,
            move |_, generator, sink| retry_sentence(generator.as_ref(), &evidence, sink),
        )
        .await
    }

    /// The decisions there are, as the settings list them.
    pub async fn lovm_decisions(&self) -> Vec<ListedDecision> {
        decisions::listed(&self.settings().await.lovm.decisions)
    }

    /// Whether a decision can be asked at all, before it is kept.
    pub fn lovm_check_decision(decision: &Decision) -> Result<(), String> {
        decision.check().map_err(|e| format!("{e:#}"))
    }

    /// Make a decision about the start of an open draft, whether or not it is
    /// one the draft is put to. Another one tried meanwhile withdraws this.
    pub async fn lovm_try_decision(
        &self,
        path: PathBuf,
        decision: Decision,
    ) -> Result<Vec<TriedDecision>, String> {
        Self::lovm_check_decision(&decision)?;
        let draft = self.open_draft(&path)?;
        let (dependencies, _) = self.lovm_models(Some(&path)).await;
        if dependencies.decider.is_none() {
            return Err("The decision model is not ready".to_string());
        }
        let snapshot = draft.session.lock().snapshot();
        if !decision.applies(&dependencies, &snapshot.brief) {
            return Err(decision.waits_for().to_string());
        }
        let cancel = CancellationToken::new();
        if let Some(earlier) = self.lovm.trying.lock().replace(cancel.clone()) {
            earlier.cancel();
        }
        tokio::task::spawn_blocking(move || {
            let document = &snapshot.document;
            let pass = Pass {
                document,
                brief: &snapshot.brief,
                dependencies: &dependencies,
                cache: &draft.cache,
                cancel: &cancel,
                reading: None,
            };
            let decided = decisions::decide(&pass, &decision, Some(TRIED))?;
            Ok(decided
                .into_iter()
                .map(|decided| TriedDecision {
                    text: match decided.unit {
                        Unit::Sentence(i) => Some(document.sentences[i].on_one_line()),
                        Unit::Paragraph(i) => Some(document.paragraphs[i].text.clone()),
                        _ => decided.subject.clone(),
                    },
                    decided,
                })
                .collect())
        })
        .await
        .map_err(|e| format!("Trying the decision panicked: {e}"))?
        .map_err(|e: anyhow::Error| format!("{e:#}"))
    }

    pub fn lovm_cancel_try(&self) {
        if let Some(trying) = self.lovm.trying.lock().take() {
            trying.cancel();
        }
    }

    pub async fn lovm_signals(&self) -> anyhow::Result<SignalReport> {
        let (mut dependencies, settings) = self.lovm_models(None).await;
        let configured = self.lovm_configured(&dependencies, &settings).await?;
        dependencies.fitted = configured.fitted.clone();
        let dir = self.lovm_dir();
        let configuration = configured.configuration.clone();
        tokio::task::spawn_blocking(move || {
            let validation = validation::load(&dir, &configuration)?;
            Ok(validation::report(
                &dependencies,
                &configuration,
                validation.as_ref(),
                reference::sets().version,
            ))
        })
        .await?
    }

    pub async fn lovm_dictionaries(&self) -> anyhow::Result<Vec<DictionaryStatus>> {
        // Their files are where the reader runs; how well they fit is kept here.
        let there = self.reader_catalogue().await?.dictionaries;
        let paths = self.read_manager.paths().clone();
        let reader = self.reader.lock().clone();
        tokio::task::spawn_blocking(move || {
            DICTIONARIES
                .iter()
                .map(|d| {
                    let fit = match reader.as_ref().filter(|r| d.describes(r.model_id())) {
                        Some(reader) => d.fit(&paths, &reader.identity())?,
                        None => None,
                    };
                    Ok(DictionaryStatus {
                        id: d.id.to_string(),
                        display_name: d.display_name.to_string(),
                        reader: d.reader.to_string(),
                        repository: d.repository.to_string(),
                        license: d.license.to_string(),
                        width: d.width,
                        sparsity: d.sparsity,
                        layers_covered: (0..d.layers_covered).collect(),
                        layers: d.layers.to_vec(),
                        size_bytes: d.size_bytes(),
                        installed: there.iter().any(|id| id == d.id),
                        fit,
                    })
                })
                .collect()
        })
        .await?
    }

    /// Download a dictionary and measure how well it fits the reader in use.
    /// Reports on the reader's own events.
    pub async fn lovm_install_dictionary(self: &Arc<Self>, id: &str) -> Result<(), String> {
        let chosen = dictionary(id).ok_or_else(|| format!("There is no dictionary '{id}'"))?;
        let reader = self
            .reader
            .lock()
            .clone()
            .ok_or_else(|| "Attach a reader first: a dictionary describes one".to_string())?;
        if !chosen.describes(reader.model_id()) {
            return Err(format!(
                "{} was made for {}, and the reader is {}",
                chosen.display_name,
                chosen.reader,
                reader.model_id()
            ));
        }
        let cancel = CancellationToken::new();
        {
            let mut installing = self.lovm.installing.lock();
            if installing.is_some() {
                return Err("A dictionary is already being installed".to_string());
            }
            *installing = Some(cancel.clone());
        }
        let ctx = Arc::clone(self);
        tokio::spawn(async move {
            let (progress_tx, progress_rx) = mpsc::channel::<EmbedProgress>(64);
            let forward = tokio::spawn(Self::forward_reader_progress(
                Arc::clone(&ctx.events),
                progress_rx,
            ));
            let paths = ctx.read_manager.paths().clone();
            let sample: Vec<String> =
                reference::sets().essays.iter().map(Essay::text).collect();
            let outcome = tokio::task::spawn_blocking(move || {
                chosen.install(reader.as_ref(), &paths, sample, progress_tx, &cancel)
            })
            .await;
            if let Err(error) = forward.await {
                warn!("dictionary progress forwarding failed: {error}");
            }
            *ctx.lovm.installing.lock() = None;
            match outcome {
                Ok(Ok(fit)) => {
                    info!(dictionary = chosen.id, fit, "feature dictionary installed");
                    ctx.emit_reader_done(chosen.id);
                }
                Ok(Err(error)) if is_cancelled(&error) => ctx.emit_reader_done(chosen.id),
                Ok(Err(error)) => ctx.emit_reader_error(format!("{error:#}")),
                Err(error) => ctx.emit_reader_error(format!("The install panicked: {error}")),
            }
        });
        Ok(())
    }

    pub fn lovm_cancel_validation(&self) {
        if let Some(cancel) = self.lovm.validation.lock().as_ref() {
            cancel.cancel();
        }
    }

    /// Fit what is missing and grade every available signal on the models in
    /// use. Returns once it has started; progress and the end arrive as
    /// `lovm-validation`.
    pub async fn lovm_validate(self: &Arc<Self>) -> Result<(), String> {
        let (dependencies, settings) = self.lovm_models(None).await;
        if dependencies.reader.is_none() && dependencies.embedder.is_none() {
            return Err("There is no model to validate signals on".to_string());
        }
        let dictionary = Self::selected_dictionary(&settings, dependencies.reader.as_ref());
        let dictionary_installed = match dictionary {
            Some(chosen) => self
                .reader_catalogue()
                .await
                .map_err(|error| format!("{error:#}"))?
                .dictionaries
                .iter()
                .any(|id| id == chosen.id),
            None => false,
        };
        let cancel = CancellationToken::new();
        {
            let mut running = self.lovm.validation.lock();
            if running.is_some() {
                return Err("Validation is already running".to_string());
            }
            *running = Some(cancel.clone());
        }
        let ctx = Arc::clone(self);
        tokio::spawn(async move {
            let run = ValidationRun {
                paths: ctx.read_manager.paths().clone(),
                dir: ctx.lovm_dir(),
                events: Arc::clone(&ctx.events),
                dictionary,
                dictionary_installed,
                baseline: settings.lovm.baseline.clone(),
                dependencies,
                cancel: cancel.clone(),
            };
            let progress = run.reporter();
            let outcome = tokio::task::spawn_blocking(move || run.run()).await;
            *ctx.lovm.validation.lock() = None;
            // Before the last event, so that whoever asks for the tiers on it
            // is answered with these.
            ctx.lovm_configuration_changed();
            match outcome {
                Ok(Ok(())) => progress(ValidationPhase::Done, None, 1, 1, None),
                Ok(Err(error)) if is_cancelled(&error) => {
                    progress(ValidationPhase::Cancelled, None, 0, 0, None)
                }
                Ok(Err(error)) => {
                    error!("LOVM validation failed: {error:#}");
                    progress(ValidationPhase::Failed, None, 0, 0, Some(format!("{error:#}")))
                }
                Err(error) => {
                    error!("LOVM validation panicked: {error}");
                    progress(ValidationPhase::Failed, None, 0, 0, Some(error.to_string()))
                }
            }
        });
        Ok(())
    }
}

/// The writer's earlier documents as host texts. One that cannot be read is an
/// error: a baseline quietly missing it would be someone else's usual.
fn writer_hosts(paths: &[PathBuf]) -> anyhow::Result<Vec<Essay>> {
    paths
        .iter()
        .map(|path| {
            let text = AppContext::read_document_text(path).map_err(anyhow::Error::msg)?;
            let document = Document::parse(&text, None, &mut IdSource::default());
            anyhow::ensure!(
                document.paragraphs.len() >= MIN_BASELINE_PARAGRAPHS,
                "{} has too little prose to be a baseline document",
                path.display()
            );
            Ok(Essay::from_writer(
                path.file_stem()
                    .map(|s| s.to_string_lossy().into_owned())
                    .unwrap_or_default(),
                document.paragraphs.into_iter().map(|p| p.text).collect(),
            ))
        })
        .collect()
}

struct ValidationRun {
    paths: WorkerPaths,
    dir: PathBuf,
    events: Arc<dyn EventEmitter>,
    dictionary: Option<&'static Dictionary>,
    /// Whether its files are where the reader runs.
    dictionary_installed: bool,
    baseline: Vec<PathBuf>,
    dependencies: Dependencies,
    cancel: CancellationToken,
}

type Reporter = Box<dyn Fn(ValidationPhase, Option<&str>, usize, usize, Option<String>) + Send>;

impl ValidationRun {
    fn reporter(&self) -> Reporter {
        let events = Arc::clone(&self.events);
        Box::new(move |phase, item, done, total, error| {
            match serde_json::to_value(ValidationProgress {
                phase,
                item: item.map(str::to_string),
                done,
                total,
                error,
            }) {
                Ok(payload) => events.emit("lovm-validation", payload),
                Err(error) => error!("Validation progress does not serialize: {error}"),
            }
        })
    }

    fn run(mut self) -> anyhow::Result<()> {
        let progress = self.reporter();
        let sets = reference::sets();
        let reads_states = self
            .dependencies
            .reader
            .clone()
            .filter(|r| r.supports(ReaderOperation::HiddenStates));
        let mut readouts = HashMap::new();
        let mut bindings = HashMap::new();
        if let Some(reader) = &reads_states {
            let identity = reader.identity();
            for (done, concept) in Concept::ALL.into_iter().enumerate() {
                progress(
                    ValidationPhase::Readouts,
                    Some(concept.id()),
                    done,
                    Concept::ALL.len(),
                    None,
                );
                let stored = fitting::load_readouts(&self.paths, &identity, sets.version)?;
                if !stored.readouts.contains_key(concept.id()) {
                    fitting::fit_readout(reader.as_ref(), &self.paths, sets, concept, &self.cancel)?;
                }
            }
            let dictionary = self.dictionary.filter(|_| self.dictionary_installed);
            if let Some(dictionary) = dictionary {
                for (done, concept) in Concept::ALL.into_iter().enumerate() {
                    progress(
                        ValidationPhase::Features,
                        Some(concept.id()),
                        done,
                        Concept::ALL.len(),
                        None,
                    );
                    let stored =
                        fitting::load_bindings(&self.paths, &identity, dictionary.id, sets.version)?;
                    if stored.bindings.contains_key(concept.id()) {
                        continue;
                    }
                    match fitting::fit_binding(
                        reader.as_ref(),
                        &self.paths,
                        sets,
                        dictionary,
                        concept,
                        &self.cancel,
                    ) {
                        Ok(()) => {}
                        Err(error) if is_cancelled(&error) => return Err(error),
                        // A dictionary without a feature for one concept still
                        // serves the others; its signal stays unavailable.
                        Err(error) => warn!(
                            "no features of {} bound to {}: {error:#}",
                            dictionary.id,
                            concept.id()
                        ),
                    }
                }
            }
            let stored = fitting::load_readouts(&self.paths, &identity, sets.version)?;
            let bound = dictionary
                .map(|d| fitting::load_bindings(&self.paths, &identity, d.id, sets.version))
                .transpose()?;
            self.dependencies.fitted = fitting::fitted(&stored, dictionary.zip(bound.as_ref()));
            for concept in Concept::ALL {
                if let Some(readout) = stored.readouts.get(concept.id()) {
                    readouts.insert(concept, readout.evidence.clone());
                }
                if let Some(binding) = bound.as_ref().and_then(|b| b.bindings.get(concept.id())) {
                    bindings.insert(concept, binding.evidence.clone());
                }
            }
        }

        let configuration = Configuration::of(&self.dependencies, self.dictionary.map(|d| d.id));
        let writer = writer_hosts(&self.baseline)?;
        let hosts: Vec<Essay> = sets.essays.iter().chain(&writer).cloned().collect();
        let cache = Cache::default();
        let validator = Validator {
            sets,
            hosts: &hosts,
            dependencies: &self.dependencies,
            evidences: Evidences {
                readouts: &readouts,
                bindings: &bindings,
            },
            cache: &cache,
            cancel: &self.cancel,
            measured: Measured::resume(&self.dir, &configuration, sets.version)?.into(),
        };
        if !writer.is_empty() {
            progress(ValidationPhase::Baseline, None, 0, writer.len(), None);
            let key = baseline_key(&configuration, &writer);
            let baseline = validator.baseline(&writer, key)?;
            validation::save_baseline(&self.dir, &baseline)?;
        }

        let mut validation = Validation {
            configuration,
            reference_version: sets.version,
            grades: Default::default(),
            ungraded: Default::default(),
            complete: false,
        };
        let mut planted = PlantedTexts::default();
        let available: Vec<_> = registry()
            .filter(|s| s.is_tried() && s.missing(&self.dependencies).is_empty())
            .collect();
        validator.measure(&available, &mut planted, &mut |host, done, total| {
            progress(ValidationPhase::Signals, Some(host), done, total, None)
        })?;
        for (done, signal) in available.iter().enumerate() {
            progress(
                ValidationPhase::Signals,
                Some(signal.id),
                done,
                available.len(),
                None,
            );
            match validator.grade(signal, &mut planted) {
                Ok(grade) => {
                    info!(
                        signal = signal.id,
                        score = grade.score,
                        lower = grade.lower_bound,
                        tier = ?grade.tier,
                        "signal graded"
                    );
                    validation.grades.insert(signal.id.to_string(), grade);
                }
                Err(error) if is_cancelled(&error) => return Err(error),
                Err(error) => {
                    warn!(signal = signal.id, "signal not graded: {error:#}");
                    validation
                        .ungraded
                        .insert(signal.id.to_string(), format!("{error:#}"));
                }
            }
        }
        validation.complete = true;
        validation::save(&self.dir, &validation)?;
        validator.measured.into_inner().discard()
    }
}
