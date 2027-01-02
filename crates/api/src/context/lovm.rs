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
    self, check_lens, compare_draft, save_draft, Finding, Session,
};
use wilkes_core::lovm::signals::{
    registry, why, Cache, Dependencies, Library, Near, Pass, Unit,
};
use wilkes_core::lovm::types::{
    Analysis, Badge, Brief, Cadence, Draft, DraftComparison, EventKind, Lens,
    LensSpan, LovmStatus, OpenedSession, ReaderEvent, SignalReport, Span,
    ValidationPhase, ValidationProgress,
};
use wilkes_core::lovm::validation::{
    self, baseline_key, Configuration, Measured, PlantedTexts, Validation, Validator,
};
use wilkes_core::read::is_cancelled;
use wilkes_core::types::SourceOrigin;

/// How long the writer has to stop for the pause signals to run.
const PAUSE: std::time::Duration = std::time::Duration::from_millis(900);

/// And for the ones that take the reader seconds each.
const IDLE: std::time::Duration = std::time::Duration::from_secs(5);

/// Sentences, or whatever else it is about, that a decision is tried on before
/// it is kept.
const TRIED: usize = 12;

/// Paragraphs a document of the writer's needs to say anything about how they
/// write.
const MIN_BASELINE_PARAGRAPHS: usize = 4;

/// One open draft.
pub(super) struct OpenDraft {
    session: PLMutex<Session>,
    cache: Cache,
    /// Of the passes running over the current revision.
    cancel: PLMutex<CancellationToken>,
}

/// What every pass reads the same of: the tiers.
struct Configured {
    configuration: Configuration,
    /// Not part of what was measured: the tiers of the other signals hold
    /// whichever verifier is attached.
    verifier: Option<String>,
    calibrations: Calibrations,
    /// Whether these models were measured to the end, on the test texts of
    /// this version.
    measured: bool,
}

/// A measurement under way.
struct Measuring {
    configuration: Configuration,
    cancel: CancellationToken,
}

/// The measurements under way in this process, by where they are kept and what
/// they measure. Workspaces share both, and two of them would write over each
/// other's scores.
static UNDER_WAY: PLMutex<Vec<(PathBuf, Configuration)>> = PLMutex::new(Vec::new());

/// A place in [`UNDER_WAY`], given up when dropped.
struct Claim(PathBuf, Configuration);

impl Claim {
    fn take(dir: PathBuf, configuration: Configuration) -> Option<Self> {
        let mut under_way = UNDER_WAY.lock();
        let claimed = (dir, configuration);
        if under_way.contains(&claimed) {
            return None;
        }
        under_way.push(claimed.clone());
        Some(Self(claimed.0, claimed.1))
    }
}

impl Drop for Claim {
    fn drop(&mut self) {
        UNDER_WAY
            .lock()
            .retain(|(dir, configuration)| *dir != self.0 || *configuration != self.1);
    }
}

#[derive(Default)]
pub struct LovmRuntime {
    drafts: PLMutex<HashMap<PathBuf, Arc<OpenDraft>>>,
    /// Read from disk once per configuration that has been measured.
    configured: PLMutex<Option<Arc<Configured>>>,
    validation: PLMutex<Option<Measuring>>,
    /// Models whose measurement the writer stopped, or that failed: not
    /// measured again until that is asked for.
    declined: PLMutex<Option<Configuration>>,
    /// Whether the workspace has loaded what it starts with. Until then the
    /// models attached are not yet the ones in use.
    pub(super) restored: AtomicBool,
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
    fn nearest(&self, vectors: &[Vec<f32>], count: usize) -> anyhow::Result<Vec<Vec<Near>>> {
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
                        count,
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
        EventKind::ThesisDrift => "this paragraph is far from the thesis",
        EventKind::FlowBreak => "the step from the paragraph before is rough",
        EventKind::MissingBreak => "the reader expected a paragraph break before this sentence",
        EventKind::Redundancy => "this repeats an earlier paragraph",
        EventKind::Filler => "this restates the sentence before it",
        EventKind::VoiceShift => "this does not sound like the rest",
        EventKind::Unsound => "this does not seem to hold, or to follow from what comes before it",
        EventKind::UnusedNote => "a note is not used anywhere",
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

    /// Everything a pass over `draft` can draw on.
    async fn lovm_models(&self, draft: Option<&Path>) -> (Dependencies, Settings) {
        let settings = self.settings().await;
        let reader = self
            .reader
            .lock()
            .clone()
            .filter(|_| settings.lovm.enabled);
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
        };
        (dependencies, settings)
    }

    /// What was settled for these models, read from disk the first
    /// time and after every change of configuration.
    async fn lovm_configured(
        &self,
        dependencies: &Dependencies,
        settings: &Settings,
    ) -> anyhow::Result<Arc<Configured>> {
        let configuration = Configuration::of(dependencies);
        let verifier = dependencies.verifier.as_ref().map(|v| v.identity().id());
        let given = dependencies.given();
        if let Some(held) = self.lovm.configured.lock().as_ref() {
            if held.configuration == configuration && held.verifier == verifier {
                return Ok(Arc::clone(held));
            }
        }
        let dir = self.lovm_dir();
        let hosts = settings.lovm.baseline.clone();
        let held = configuration.clone();
        let configured = tokio::task::spawn_blocking(move || -> anyhow::Result<Configured> {
            let version = reference::sets().version;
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
                calibrations,
                measured: validation.is_some_and(|v| v.complete),
            })
        })
        .await??;
        let configured = Arc::new(configured);
        // One that is not measured is looked for again: another workspace may
        // have measured it since.
        if configured.measured {
            *self.lovm.configured.lock() = Some(Arc::clone(&configured));
        }
        Ok(configured)
    }

    async fn lovm_pass_inputs(
        &self,
        draft: &Path,
    ) -> anyhow::Result<(Dependencies, Arc<Configured>)> {
        let (dependencies, settings) = self.lovm_models(Some(draft)).await;
        let configured = self.lovm_configured(&dependencies, &settings).await?;
        Ok((dependencies, configured))
    }

    /// Models or tiers changed: forget what was read for the old
    /// ones and read the open drafts again.
    pub(super) fn lovm_configuration_changed(self: &Arc<Self>) {
        *self.lovm.configured.lock() = None;
        let paths: Vec<PathBuf> = self.lovm.drafts.lock().keys().cloned().collect();
        for path in paths {
            self.start_lovm_passes(path, false);
        }
        let ctx = Arc::clone(self);
        tokio::spawn(async move { ctx.lovm_measure_if_due().await });
    }

    /// The workspace has loaded what it starts with.
    pub(super) fn lovm_restored(self: &Arc<Self>) {
        self.lovm.restored.store(true, Ordering::Release);
        self.lovm_configuration_changed();
    }

    /// Measure the signals when the models in use never were. Nothing is marked
    /// until that is done, so nobody should have to ask for it.
    async fn lovm_measure_if_due(self: &Arc<Self>) {
        match self.lovm_measurement_due().await {
            Ok(false) => {}
            Ok(true) => {
                if let Err(error) = self.lovm_validate().await {
                    info!("LOVM did not start measuring: {error}");
                }
            }
            Err(error) => error!("LOVM cannot say whether its models were measured: {error:#}"),
        }
    }

    pub(super) async fn lovm_measurement_due(&self) -> anyhow::Result<bool> {
        if !self.lovm.restored.load(Ordering::Acquire)
            || self.is_shutting_down()
            || self.lovm.validation.lock().is_some()
        {
            return Ok(false);
        }
        let (dependencies, settings) = self.lovm_models(None).await;
        if !self.lovm_models_settled(&dependencies, &settings) {
            return Ok(false);
        }
        let configured = self.lovm_configured(&dependencies, &settings).await?;
        Ok(!configured.measured
            && self.lovm.declined.lock().as_ref() != Some(&configured.configuration))
    }

    /// Whether every model the settings ask for is here. One that is missing is
    /// on its way or has failed, and what is measured without it would have to
    /// be measured again with it.
    fn lovm_models_settled(&self, dependencies: &Dependencies, settings: &Settings) -> bool {
        let generator_asked = settings.generation.enabled && settings.generation.model.is_some();
        let embedder_asked = settings.search_prefer_semantic
            && (self.is_index_loaded() || self.embedder_unavailable.lock().is_some());
        dependencies.reader.is_some()
            && (dependencies.generator.is_some() || !generator_asked)
            && (dependencies.style.is_some() || settings.lovm.style_embedder.is_none())
            && (dependencies.embedder.is_some() || !embedder_asked)
    }

    /// Stop everything LOVM is doing. What a detached reader, a closed
    /// workspace and the quitting application have in common.
    /// Everything that reads with the reading worker's models, the sorting of
    /// document clusters among it.
    pub(super) fn cancel_reading_work(&self) {
        self.document_clusters.stop_sorting();
        self.cancel_lovm_work();
    }

    fn cancel_lovm_work(&self) {
        for draft in self.lovm.drafts.lock().values() {
            draft.cancel.lock().cancel();
        }
        if let Some(validation) = self.lovm.validation.lock().as_ref() {
            validation.cancel.cancel();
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

    /// An open draft as it stands, and its brief.
    pub(super) fn lovm_draft(&self, path: &Path) -> Result<(Arc<Document>, Arc<Brief>), String> {
        let snapshot = self.open_draft(path)?.session.lock().snapshot();
        Ok((snapshot.document, snapshot.brief))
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
                // Models can have been attached since without a word to LOVM.
                ctx.lovm_measure_if_due().await;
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
        let (dependencies, _) = self.lovm_models(Some(&path)).await;
        check_lens(&lens, &dependencies).map_err(|e| format!("{e:#}"))?;
        let shown = draft.session.lock().lens(&lens);
        shown.map_err(|e| format!("{e:#}"))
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
            return self.explain_unsound(request_id, draft, event.sentence).await;
        }
        let evidence = Self::event_evidence(draft.session.lock().document(), event);
        self.run_generation_stream(
            request_id,
            GenerationTask::EventExplanation,
            move |_, generator, sink| explain_event(generator.as_ref(), &evidence, sink),
        )
        .await
    }

    /// Have the verifier say what is wrong with a sentence it doubts.
    async fn explain_unsound(
        self: Arc<Self>,
        request_id: String,
        draft: Arc<OpenDraft>,
        sentence: Option<u64>,
    ) -> Result<(), String> {
        let snapshot = draft.session.lock().snapshot();
        let index = sentence
            .and_then(|id| snapshot.document.sentence_index(id))
            .ok_or_else(|| "That sentence is no longer in the draft".to_string())?;
        let verifier = self.verifier.get();
        self.stream_text(
            request_id,
            GenerationTask::EventExplanation,
            async { verifier.ok_or_else(|| "The reasoning checker is not ready".to_string()) },
            move |verifier, say, cancel| {
                let dependencies = Dependencies {
                    verifier: Some(verifier),
                    ..Dependencies::default()
                };
                let pass = Pass {
                    document: &snapshot.document,
                    brief: &snapshot.brief,
                    dependencies: &dependencies,
                    cache: &draft.cache,
                    cancel,
                    reading: None,
                };
                why(&pass, index, say)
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
        let (dependencies, settings) = self.lovm_models(None).await;
        let configured = self.lovm_configured(&dependencies, &settings).await?;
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

    /// Stop measuring, at the writer's word: it is not taken up again unasked.
    pub fn lovm_cancel_validation(&self) {
        if let Some(measuring) = self.lovm.validation.lock().as_ref() {
            *self.lovm.declined.lock() = Some(measuring.configuration.clone());
            measuring.cancel.cancel();
        }
    }

    /// Grade every available signal on the models in
    /// use. Returns once it has started; progress and the end arrive as
    /// `lovm-validation`.
    pub async fn lovm_validate(self: &Arc<Self>) -> Result<(), String> {
        let (dependencies, settings) = self.lovm_models(None).await;
        if dependencies.reader.is_none() && dependencies.embedder.is_none() {
            return Err("There is no model to validate signals on".to_string());
        }
        let cancel = CancellationToken::new();
        let configuration = Configuration::of(&dependencies);
        let claim = {
            let mut running = self.lovm.validation.lock();
            if running.is_some() {
                return Err("Validation is already running".to_string());
            }
            let claim = Claim::take(self.lovm_dir(), configuration.clone())
                .ok_or("Another workspace is measuring these models")?;
            *running = Some(Measuring {
                configuration: configuration.clone(),
                cancel: cancel.clone(),
            });
            claim
        };
        *self.lovm.declined.lock() = None;
        let ctx = Arc::clone(self);
        tokio::spawn(async move {
            let run = ValidationRun {
                dir: ctx.lovm_dir(),
                events: Arc::clone(&ctx.events),
                baseline: settings.lovm.baseline.clone(),
                dependencies,
                cancel: cancel.clone(),
            };
            let progress = run.reporter();
            // Nobody may have asked for it, so it is announced before the first
            // text is read.
            progress(ValidationPhase::Signals, None, 0, 0, None);
            let outcome = tokio::task::spawn_blocking(move || run.run()).await;
            // One that was stopped along with its worker can end as a failure.
            if !matches!(outcome, Ok(Ok(()))) && !cancel.is_cancelled() {
                *ctx.lovm.declined.lock() = Some(configuration);
            }
            drop(claim);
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
    dir: PathBuf,
    events: Arc<dyn EventEmitter>,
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

    fn run(self) -> anyhow::Result<()> {
        let progress = self.reporter();
        let sets = reference::sets();
        let configuration = Configuration::of(&self.dependencies);
        let writer = writer_hosts(&self.baseline)?;
        let hosts: Vec<Essay> = sets.essays.iter().chain(&writer).cloned().collect();
        let cache = Cache::default();
        let validator = Validator {
            sets,
            hosts: &hosts,
            dependencies: &self.dependencies,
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
