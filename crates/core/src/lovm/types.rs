//! What LOVM says to the interface, and what the writer gives it. Mirrored by
//! `ui/src/lib/lovm.ts`; change both together.

use std::collections::BTreeMap;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};

use super::decisions::{Decision, DecisionMark};
use crate::read::engines::remote::ReaderAddress;
use crate::types::SelectedEmbedder;

/// `[start, end)` in Unicode code points into the text of one revision.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct Span {
    pub start: usize,
    pub end: usize,
}

impl Span {
    pub fn new(start: usize, end: usize) -> Self {
        Self { start, end }
    }

    pub fn len(&self) -> usize {
        self.end.saturating_sub(self.start)
    }

    pub fn is_empty(&self) -> bool {
        self.end <= self.start
    }

    pub fn contains(&self, position: usize) -> bool {
        (self.start..self.end).contains(&position)
    }

    pub fn shifted(&self, by: usize) -> Self {
        Self::new(self.start + by, self.end + by)
    }
}

/// What the writer says the piece is for. Every field is optional by design:
/// a signal that compares against one names it among its needs.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct Brief {
    pub thesis: String,
    pub audience: String,
    pub outline: Vec<String>,
    pub notes: Vec<String>,
    /// Terms the draft has to explain to whom it is for.
    pub terms: Vec<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct LovmSettings {
    /// Read drafts while they are edited.
    pub enabled: bool,
    /// Show events whose only support is tentative.
    pub show_tentative: bool,
    /// The second embedder slot: the model voice is measured with. Separate
    /// from the semantic index, which never sees its vectors.
    pub style_embedder: Option<SelectedEmbedder>,
    /// The second reader slot: the model that judges a draft step by step. It
    /// loads beside the reader, so it runs on the same engine.
    pub verifier: Option<ReaderAddress>,
    /// The model that says why a sentence the verifier doubts does not hold,
    /// beside the reader as well. Without one, the language model explains
    /// those marks as it does the others.
    pub explainer: Option<ReaderAddress>,
    /// The model that answers the decisions, beside the reader as well.
    pub decider: Option<ReaderAddress>,
    /// The writer's own decisions, and those LOVM comes with that the writer
    /// changed. See [`super::decisions::listed`].
    pub decisions: Vec<Decision>,
    /// The writer's earlier documents.
    pub baseline: Vec<PathBuf>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Cadence {
    Keystroke,
    Pause,
    Idle,
}

impl Cadence {
    pub const ALL: [Cadence; 3] = [Cadence::Keystroke, Cadence::Pause, Cadence::Idle];
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SignalUnit {
    Token,
    Sentence,
    Paragraph,
    Pair,
    Document,
}

/// How far a signal is trusted on one configuration, best last.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Tier {
    Uninformative,
    Corroborating,
    Tentative,
    Established,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EventKind {
    PredictableRun,
    SurprisalSpike,
    AmbiguousReference,
    PromiseOpened,
    PromiseDelivered,
    PromiseDangling,
    ThesisDrift,
    FlowBreak,
    UnusedParagraph,
    UnpreparedParagraph,
    MissingBreak,
    UnexpectedBreak,
    WrongLink,
    MissingLink,
    AgainstThesis,
    Redundancy,
    Filler,
    VoiceShift,
    Unsound,
    UnusedNote,
    DependedOn,
    ThesisJump,
    EndingOffTopic,
    EndingDisagrees,
    /// A decision came out as one of the answers that make a mark.
    Decided,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Badge {
    Book,
    Stumble,
    SetsUp,
    PaysOff,
    Dangling,
    OffThesis,
    Tangent,
    Unprepared,
    AgainstThesis,
    BreakHere,
    EarlyBreak,
    WrongLink,
    MissingLink,
    SaidAlready,
    Filler,
    VoiceShift,
    Unsound,
    Decision,
    Great,
    TurningPoint,
}

/// Badges sentences are no longer given, which what is kept with a document can
/// still name.
const RETIRED_BADGES: [&str; 4] = ["hedged", "tone_mismatch", "hanging_claim", "brilliant"];

fn is_retired(badge: &serde_json::Value) -> bool {
    badge
        .as_str()
        .is_some_and(|badge| RETIRED_BADGES.contains(&badge))
}

/// A kept badge, or none for a retired one.
pub fn kept_badge<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<Badge>, D::Error> {
    let kept = serde_json::Value::deserialize(deserializer)?;
    if is_retired(&kept) {
        return Ok(None);
    }
    serde_json::from_value(kept).map_err(serde::de::Error::custom)
}

/// Kept dismissals, without those of retired badges: there is no longer a mark
/// they keep away.
pub fn kept_dismissals<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Vec<SavedDismissal>, D::Error> {
    Vec::<serde_json::Value>::deserialize(deserializer)?
        .into_iter()
        .filter(|kept| !is_retired(&kept["badge"]))
        .map(|kept| serde_json::from_value(kept).map_err(serde::de::Error::custom))
        .collect()
}

/// How a measurement came about.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Source {
    Embedder,
    StyleEmbedder,
    Probabilities,
    Continuations,
    Generator,
    Verifier,
    Decider,
}

/// One signal's part in an event.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Support {
    pub signal: String,
    /// How it came about. Two signals of one source share whatever is wrong
    /// with it, so agreement is counted by source.
    pub source: Source,
    /// Whether it bears the event out. One that was consulted and does not is
    /// listed too.
    pub agrees: bool,
    pub tier: Tier,
    pub score: f64,
    /// 0 to 1: where the score falls among the document's own.
    pub rank: f64,
    /// Standard deviations from the writer's usual, when there is a baseline.
    pub baseline: Option<f64>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ReaderEvent {
    pub id: String,
    pub kind: EventKind,
    pub span: Span,
    pub sentence: Option<u64>,
    pub paragraph: Option<u64>,
    pub tentative: bool,
    /// Later text can still resolve it.
    pub provisional: bool,
    pub strength: f64,
    pub support: Vec<Support>,
    /// The other end of it: the passage repeated, the promise delivered.
    pub related: Option<Span>,
    pub detail: Option<String>,
    /// For [`EventKind::Decided`]: which decision, and how it was answered.
    #[serde(default)]
    pub decision: Option<DecisionMark>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SentenceUnit {
    pub id: u64,
    pub paragraph: u64,
    pub span: Span,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ParagraphUnit {
    pub id: u64,
    pub span: Span,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Dismissal {
    pub badge: Badge,
    pub reason: String,
}

/// A dismissal as it is kept with the document: by what the sentence says,
/// because ids belong to one session.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SavedDismissal {
    pub text: String,
    pub badge: Badge,
    /// Which one, of a sentence several decisions can mark.
    #[serde(default)]
    pub decision: Option<String>,
    pub reason: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Verdict {
    pub sentence: u64,
    pub badge: Badge,
    /// The decision the badge was given for, by id.
    #[serde(default)]
    pub decision: Option<String>,
    pub tentative: bool,
    pub provisional: bool,
    /// Every event of the sentence; the badge's own come first.
    pub events: Vec<String>,
    pub dismissed: Option<Dismissal>,
}

/// What the reader holds at the end of a paragraph.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ReaderState {
    pub paragraph: u64,
    pub position: usize,
    /// 0 to 1: how well the reader could state the thesis here.
    pub thesis: Option<f64>,
    /// What the reader thinks the point of the piece is by here, in one line.
    #[serde(default)]
    pub summary: Option<String>,
    pub open_promises: Vec<Span>,
    pub unresolved: Vec<Span>,
    pub audience: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct LinePoint {
    pub sentence: u64,
    /// -1 (lost) to 1 (following and interested).
    pub value: f64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Expected {
    pub position: usize,
    pub text: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SignalFailure {
    pub signal: String,
    pub message: String,
}

/// Everything the session knows about one version of the text.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Analysis {
    pub path: PathBuf,
    pub revision: u64,
    pub paragraphs: Vec<ParagraphUnit>,
    pub sentences: Vec<SentenceUnit>,
    pub events: Vec<ReaderEvent>,
    pub verdicts: Vec<Verdict>,
    pub states: Vec<ReaderState>,
    pub line: Vec<LinePoint>,
    /// Real continuous signal profiles over the draft, keyed by profile id
    /// (`"preparation"`, `"stance"`, `"surprise"`). Values lie in -1 to 1.
    #[serde(default)]
    pub profiles: BTreeMap<String, Vec<LinePoint>>,
    /// The reader's inferred one-sentence takeaway of the whole draft.
    #[serde(default)]
    pub inferred_thesis: Option<String>,
    pub expected: Option<Expected>,
    /// Event ids, against the analysis sent before this one.
    pub established: Vec<String>,
    pub revised: Vec<String>,
    pub withdrawn: Vec<String>,
    /// Cadences still working on this revision.
    pub running: Vec<Cadence>,
    pub failures: Vec<SignalFailure>,
    pub lenses: Lenses,
}

/// Whether a lens can be used with the models in use.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LensAvailability {
    Ready,
    /// A model is missing, or the reader does not provide what it takes.
    Unsupported,
}

/// What each lens can do on the models in use.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Lenses {
    pub predictability: LensAvailability,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Lens {
    Predictability,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct LensSpan {
    pub span: Span,
    /// 0 to 1, within the document.
    pub value: f64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Draft {
    pub id: String,
    pub name: String,
    pub saved_at: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct VerdictChange {
    pub sentence: u64,
    /// In the current text; `None` when the sentence is gone.
    pub span: Option<Span>,
    pub text: String,
    pub before: Option<Badge>,
    pub after: Option<Badge>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct DraftComparison {
    pub draft: Draft,
    pub appeared: Vec<VerdictChange>,
    pub cleared: Vec<VerdictChange>,
    pub changed: Vec<VerdictChange>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct OpenedSession {
    pub brief: Brief,
    pub drafts: Vec<Draft>,
    pub analysis: Option<Analysis>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct LovmStatus {
    pub reader: bool,
    pub embedder: bool,
    pub style_embedder: bool,
    pub generator: bool,
    pub verifier: bool,
    pub decider: bool,
    /// The drafts open in an editor, which a decision can be tried on.
    pub open_drafts: Vec<PathBuf>,
}

/// How a signal is scored in validation.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Metric {
    /// Share of documents whose planted unit came first.
    RankedFirst,
    Auc,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct SignalStatus {
    pub id: String,
    pub claim: String,
    pub unit: SignalUnit,
    pub cadence: Cadence,
    pub available: bool,
    /// What it needs and this configuration lacks, worded for a person.
    pub missing: Vec<String>,
    pub metric: Metric,
    /// `None` for one that was not measured, and for one that is not measured
    /// here because its model came with what it is worth: that has a tier.
    pub score: Option<f64>,
    pub lower_bound: Option<f64>,
    pub documents: usize,
    pub tier: Option<Tier>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct SignalReport {
    pub configuration: String,
    pub reference_version: u32,
    /// The tiers are for this configuration and reference-set version.
    pub current: bool,
    pub signals: Vec<SignalStatus>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ValidationPhase {
    Baseline,
    Signals,
    Done,
    Cancelled,
    Failed,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ValidationProgress {
    pub phase: ValidationPhase,
    pub item: Option<String>,
    pub done: usize,
    pub total: usize,
    pub error: Option<String>,
}
