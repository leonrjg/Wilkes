//! One open draft: its segmentation, what has been measured of it, and the
//! analysis that comes of both.
//!
//! The session itself runs nothing. A host takes a [`Snapshot`], runs a cadence
//! over it off the main thread with [`run`], and commits what came back. A
//! result is only ever committed against the text it was measured on, and is
//! carried to later text for as long as its unit reads the same.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::PathBuf;
use std::sync::Arc;

use tokio_util::sync::CancellationToken;

use super::decisions::{self, About, Decided, Decision};
use super::events::{changes, failure, raise_with_brief, ranks, Calibrations, Results};
use super::reference::Axis;
use super::segment::{Document, IdSource};
use super::signals::{
    registry, signal, summaries_at, Cache, Dependencies, Pass, Scored, Signal, Unit, AUDIENCE,
    CONTEXT_GAIN, PREDICTABLE, STANCE, THESIS,
};
use super::types::{
    Analysis, Badge, Brief, Cadence, Draft, DraftComparison, Expected, Lens, LensAvailability,
    LensSpan, Lenses, ReaderEvent, ReaderState, SavedDismissal, SignalFailure, Span, Tier, Verdict,
    VerdictChange,
};
use super::verdicts::{line, state_at, verdicts, Dismissals, Progress};
use super::windows::budget_characters;
use crate::read::{is_cancelled, ReaderOperation};

/// Tokens of the expected continuation shown at the caret.
const EXPECTED_TOKENS: usize = 6;

/// One version of the draft, as a pass reads it.
#[derive(Clone)]
pub struct Snapshot {
    pub revision: u64,
    pub document: Arc<Document>,
    pub brief: Arc<Brief>,
    pub cursor: usize,
    /// Names the reading the passes over this draft extend.
    pub reading: String,
}

/// What one signal found on one snapshot.
pub enum Finding {
    Scored(&'static str, Vec<Scored>),
    Failed(SignalFailure),
    Expected(Option<Expected>),
    /// The decisions now in use: what is held of any other is out of date.
    InUse(Vec<Decision>),
    Decided(Decision, Vec<Decided>),
    /// Reader-inferred one-sentence takeaways by paragraph index.
    Summaries(Vec<(usize, String)>),
}

pub struct Session {
    path: PathBuf,
    ids: IdSource,
    document: Arc<Document>,
    brief: Arc<Brief>,
    revision: u64,
    cursor: usize,
    dismissals: Dismissals,
    results: Results,
    decided: Vec<(Decision, Vec<Decided>)>,
    /// Reader-inferred takeaway at each paragraph's end, keyed by paragraph id.
    summaries: HashMap<u64, String>,
    expected: Option<Expected>,
    failures: HashMap<String, SignalFailure>,
    running: BTreeSet<Cadence>,
    sent: Vec<ReaderEvent>,
}

impl Session {
    pub fn new(path: PathBuf, text: &str, brief: Brief, saved: &[SavedDismissal]) -> Self {
        let mut ids = IdSource::default();
        let document = Document::parse(text, None, &mut ids);
        let dismissals = saved
            .iter()
            .filter_map(|dismissal| {
                let sentence = document.sentences.iter().find(|s| s.text == dismissal.text)?;
                let mark = (sentence.id, dismissal.badge, dismissal.decision.clone());
                Some((mark, dismissal.reason.clone()))
            })
            .collect();
        Self {
            path,
            ids,
            cursor: document.len(),
            document: Arc::new(document),
            brief: Arc::new(brief),
            revision: 0,
            dismissals,
            results: Results::new(),
            decided: Vec::new(),
            summaries: HashMap::new(),
            expected: None,
            failures: HashMap::new(),
            running: BTreeSet::new(),
            sent: Vec::new(),
        }
    }

    pub fn document(&self) -> &Arc<Document> {
        &self.document
    }

    pub fn brief(&self) -> &Brief {
        &self.brief
    }

    pub fn snapshot(&self) -> Snapshot {
        Snapshot {
            revision: self.revision,
            document: Arc::clone(&self.document),
            brief: Arc::clone(&self.brief),
            cursor: self.cursor,
            reading: self.path.to_string_lossy().into_owned(),
        }
    }

    /// Take a new version of the text. An older one than the session holds is
    /// refused: edits can overtake each other on their way here.
    pub fn edit(&mut self, text: &str, cursor: usize, revision: u64) -> bool {
        if revision <= self.revision {
            return false;
        }
        let document = Document::parse(text, Some(&self.document), &mut self.ids);
        for scores in self.results.values_mut() {
            *scores = scores
                .drain(..)
                .filter_map(|scored| carry(&self.document, &document, scored))
                .collect();
        }
        for (_, decided) in &mut self.decided {
            *decided = decided
                .drain(..)
                .filter_map(|decided| {
                    let (unit, ..) = moved(&self.document, &document, decided.unit)?;
                    Some(Decided { unit, ..decided })
                })
                .collect();
        }
        // A running summary up to paragraph `i` depends on every paragraph
        // before it, so keep only the unchanged leading prefix.
        let unchanged_prefix = self
            .document
            .paragraphs
            .iter()
            .zip(&document.paragraphs)
            .take_while(|(before, after)| before.id == after.id && before.key == after.key)
            .map(|(_, after)| after.id)
            .collect::<std::collections::HashSet<_>>();
        self.summaries.retain(|id, _| unchanged_prefix.contains(id));
        self.revision = revision;
        self.cursor = cursor.min(document.len());
        self.document = Arc::new(document);
        // It was expected at another caret, after other words.
        self.expected = None;
        self.running.clear();
        true
    }

    /// Change the brief. What was measured against the old one is dropped.
    pub fn set_brief(&mut self, brief: Brief) {
        self.brief = Arc::new(brief);
        self.results.retain(|id, _| {
            signal(id).is_some_and(|s| !s.needs.iter().any(|need| need.is_from_the_writer()))
        });
        self.decided.retain(|(decision, _)| !decision.reads_brief());
    }

    /// `decision` is the one a [`Badge::Decision`] was given for.
    pub fn dismiss(
        &mut self,
        sentence: u64,
        badge: Badge,
        decision: Option<String>,
        reason: String,
    ) {
        self.dismissals.insert((sentence, badge, decision), reason);
    }

    pub fn restore(&mut self, sentence: u64, badge: Badge, decision: Option<String>) {
        self.dismissals.remove(&(sentence, badge, decision));
    }

    /// The dismissals of sentences still in the draft, to be kept with it.
    pub fn saved_dismissals(&self) -> Vec<SavedDismissal> {
        let mut saved: Vec<(usize, SavedDismissal)> = self
            .dismissals
            .iter()
            .filter_map(|((id, badge, decision), reason)| {
                let index = self.document.sentence_index(*id)?;
                Some((
                    index,
                    SavedDismissal {
                        text: self.document.sentences[index].text.clone(),
                        badge: *badge,
                        decision: decision.clone(),
                        reason: reason.clone(),
                    },
                ))
            })
            .collect();
        saved.sort_by(|(a, one), (b, other)| {
            (a, one.badge, &one.decision).cmp(&(b, other.badge, &other.decision))
        });
        saved.into_iter().map(|(_, saved)| saved).collect()
    }

    pub fn started(&mut self, cadence: Cadence) {
        self.running.insert(cadence);
    }

    pub fn finished(&mut self, revision: u64, cadence: Cadence) {
        if revision == self.revision {
            self.running.remove(&cadence);
        }
    }

    /// Take what a pass found, unless the text has moved on since.
    pub fn commit(&mut self, revision: u64, finding: Finding) -> bool {
        if revision != self.revision {
            return false;
        }
        match finding {
            Finding::Scored(id, scores) => {
                self.failures.remove(id);
                self.results.insert(id, scores);
            }
            Finding::Failed(failure) => {
                // Results of the last good pass would pass for this text's.
                self.results.retain(|id, _| *id != failure.signal);
                self.failures.insert(failure.signal.clone(), failure);
            }
            Finding::Expected(expected) => self.expected = expected,
            Finding::InUse(decisions) => {
                self.decided.retain(|(held, _)| decisions.contains(held));
                self.failures.retain(|failed, _| {
                    !failed.starts_with(DECISION_FAILED)
                        || decisions.iter().any(|d| failure_id(d) == *failed)
                });
            }
            Finding::Decided(decision, decided) => {
                self.failures.remove(&failure_id(&decision));
                self.decided.retain(|(held, _)| held.id != decision.id);
                self.decided.push((decision, decided));
            }
            Finding::Summaries(items) => {
                for (index, summary) in items {
                    if let Some(paragraph) = self.document.paragraphs.get(index) {
                        self.summaries.insert(paragraph.id, summary);
                    }
                }
            }
        }
        true
    }

    /// Whether the draft is finished, as far as anyone can tell: the idle pass
    /// has been over this version of it.
    fn complete(&self) -> bool {
        self.running.is_empty() && self.document.paragraphs.len() >= 3
    }

    fn progress(&self) -> Progress {
        let mut progress = Progress::default();
        for scored in self.results.get(THESIS).into_iter().flatten() {
            if let Unit::Paragraph(index) = scored.unit {
                progress.thesis.insert(index, scored.score);
            }
        }
        for scored in self.results.get(AUDIENCE).into_iter().flatten() {
            if let (Unit::Paragraph(index), Some(audience)) = (scored.unit, &scored.detail) {
                progress.audience.insert(index, audience.clone());
            }
        }
        for (index, paragraph) in self.document.paragraphs.iter().enumerate() {
            if let Some(summary) = self.summaries.get(&paragraph.id) {
                progress.summaries.insert(index, summary.clone());
            }
        }
        // Perceived tone per paragraph from already-scored tone axes.
        const TONE_CLARITY: f64 = 0.25;
        let axis_scores: Vec<(Axis, HashMap<usize, f64>)> = Axis::ALL
            .into_iter()
            .filter_map(|axis| {
                let readout = format!("tone.{}.readout", axis.id());
                let features = format!("tone.{}.features", axis.id());
                let scores = self
                    .results
                    .get(readout.as_str())
                    .or_else(|| self.results.get(features.as_str()))?;
                let by_sentence: HashMap<usize, f64> = scores
                    .iter()
                    .filter_map(|s| match s.unit {
                        Unit::Sentence(i) => Some((i, s.score)),
                        _ => None,
                    })
                    .collect();
                (!by_sentence.is_empty()).then_some((axis, by_sentence))
            })
            .collect();
        if !axis_scores.is_empty() {
            for (p_index, paragraph) in self.document.paragraphs.iter().enumerate() {
                let mut labels: Vec<&str> = Vec::new();
                for (axis, by_sentence) in &axis_scores {
                    let values: Vec<f64> = paragraph
                        .sentences
                        .clone()
                        .filter_map(|s| by_sentence.get(&s).copied())
                        .collect();
                    if values.is_empty() {
                        continue;
                    }
                    let mean = values.iter().sum::<f64>() / values.len() as f64;
                    let (high, low) = axis.poles();
                    if mean >= TONE_CLARITY {
                        labels.push(high);
                    } else if mean <= -TONE_CLARITY {
                        labels.push(low);
                    }
                }
                if !labels.is_empty() {
                    progress.tone.insert(p_index, labels.join(", "));
                }
            }
        }
        progress
    }

    /// Real continuous signal profiles over the draft, keyed by profile id.
    fn profiles(&self) -> BTreeMap<String, Vec<super::types::LinePoint>> {
        let mut profiles = BTreeMap::new();
        let by_paragraph = |scores: &[Scored], map: fn(f64) -> f64| -> Vec<super::types::LinePoint> {
            let mut per_paragraph: HashMap<usize, f64> = HashMap::new();
            for scored in scores {
                if let Unit::Paragraph(index) = scored.unit {
                    per_paragraph.insert(index, map(scored.score));
                }
            }
            self.document
                .sentences
                .iter()
                .map(|sentence| super::types::LinePoint {
                    sentence: sentence.id,
                    value: per_paragraph.get(&sentence.paragraph).copied().unwrap_or(0.0),
                })
                .collect()
        };
        if let Some(scores) = self.results.get(CONTEXT_GAIN).filter(|s| !s.is_empty()) {
            // `score = alone - here`; negate so positive means well-prepared.
            profiles.insert(
                "preparation".to_string(),
                by_paragraph(scores, |score| (-score * 2.0).tanh()),
            );
        }
        if let Some(scores) = self.results.get(STANCE).filter(|s| !s.is_empty()) {
            // `score = opposition`; negate so positive means supports the thesis.
            profiles.insert(
                "stance".to_string(),
                by_paragraph(scores, |score| (-score * 2.0).tanh()),
            );
        }
        if let Some(scores) = self.results.get(PREDICTABLE).filter(|s| !s.is_empty()) {
            let mean = scores.iter().map(|s| s.score).sum::<f64>() / scores.len() as f64;
            let mut per_sentence: HashMap<usize, f64> = HashMap::new();
            for scored in scores {
                if let Unit::Sentence(index) = scored.unit {
                    // Lower logprob than average = more surprising (positive).
                    per_sentence.insert(index, (mean - scored.score).tanh());
                }
            }
            profiles.insert(
                "surprise".to_string(),
                self.document
                    .sentences
                    .iter()
                    .enumerate()
                    .map(|(index, sentence)| super::types::LinePoint {
                        sentence: sentence.id,
                        value: per_sentence.get(&index).copied().unwrap_or(0.0),
                    })
                    .collect(),
            );
        }
        profiles
    }

    /// Each sentence's rank by how surprising it read.
    fn surprise(&self) -> HashMap<usize, f64> {
        let Some(scores) = self.results.get(PREDICTABLE) else {
            return HashMap::new();
        };
        let ranked = ranks(&scores.iter().map(|s| -s.score).collect::<Vec<_>>());
        scores
            .iter()
            .zip(ranked)
            .filter_map(|(scored, rank)| match scored.unit {
                Unit::Sentence(index) => Some((index, rank)),
                _ => None,
            })
            .collect()
    }

    fn events(&self, calibrations: &Calibrations) -> Vec<ReaderEvent> {
        let complete = self.complete();
        let mut events = raise_with_brief(
            &self.document,
            &self.results,
            calibrations,
            &self.brief,
            complete,
        );
        for (decision, decided) in &self.decided {
            events.extend(decisions::raise(&self.document, decision, decided, complete));
        }
        events.sort_by_key(|event| (event.span.start, event.kind));
        events
    }

    /// Everything known about this version, and how it differs from the last
    /// analysis made.
    pub fn analysis(
        &mut self,
        calibrations: &Calibrations,
        dependencies: &Dependencies,
    ) -> Analysis {
        let events = self.events(calibrations);
        let progress = self.progress();
        let (established, revised, withdrawn) = changes(&self.sent, &events);
        let states = self
            .document
            .paragraphs
            .iter()
            .filter_map(|p| state_at(&self.document, &events, &progress, p.span.end))
            .collect();
        let mut failures: Vec<SignalFailure> = self.failures.values().cloned().collect();
        failures.sort_by(|a, b| a.signal.cmp(&b.signal));
        let analysis = Analysis {
            path: self.path.clone(),
            revision: self.revision,
            paragraphs: self.document.paragraph_units(),
            sentences: self.document.sentence_units(),
            verdicts: verdicts(
                &self.document,
                &events,
                &self.surprise(),
                &self.dismissals,
            ),
            states,
            line: line(&self.document, &events, &progress),
            profiles: self.profiles(),
            inferred_thesis: self
                .document
                .paragraphs
                .last()
                .and_then(|p| self.summaries.get(&p.id))
                .cloned(),
            expected: self.expected.clone(),
            established,
            revised,
            withdrawn,
            running: self.running.iter().copied().collect(),
            failures,
            lenses: lenses(dependencies),
            events: events.clone(),
        };
        self.sent = events;
        analysis
    }

    /// What the reader holds at any position, not only at a paragraph's end.
    pub fn state_at(&self, calibrations: &Calibrations, position: usize) -> Option<ReaderState> {
        state_at(
            &self.document,
            &self.events(calibrations),
            &self.progress(),
            position,
        )
    }

    /// A lens that shows what a signal measured: the best graded of the signals
    /// behind it. `None` while the reading that measures them is still to come.
    /// What a sentence rests on is asked of the reader: see [`dependency_lens`].
    pub fn lens(
        &self,
        lens: &Lens,
        calibrations: &Calibrations,
        dependencies: &Dependencies,
    ) -> anyhow::Result<Option<Vec<LensSpan>>> {
        if self.document.is_empty() {
            return Ok(Some(Vec::new()));
        }
        let able: Vec<&Signal> = lens_signals(lens)?
            .into_iter()
            .filter(|signal| signal.applies(dependencies, &self.brief))
            .collect();
        let measured = able
            .iter()
            .filter_map(|signal| Some((signal.id, self.results.get(signal.id)?)))
            .max_by_key(|(id, _)| {
                calibrations
                    .get(*id)
                    .map_or(Tier::Uninformative, |c| c.tier)
            });
        if let Some((_, scores)) = measured {
            return Ok(Some(tint(&self.document, scores)));
        }
        let failures: Vec<&SignalFailure> = able
            .iter()
            .filter_map(|signal| self.failures.get(signal.id))
            .collect();
        if let Some(failure) = failures.first().filter(|_| failures.len() == able.len()) {
            anyhow::bail!("{} failed: {}", failure.signal, failure.message);
        }
        Ok(None)
    }
}

/// What a failed decision is reported as: by its name, which is what the writer
/// knows it by.
fn failure_id(decision: &Decision) -> String {
    format!("{DECISION_FAILED}{}", decision.name.trim())
}

const DECISION_FAILED: &str = "Decision: ";

/// The signals whose scores a lens can show.
fn lens_signals(lens: &Lens) -> anyhow::Result<Vec<&'static Signal>> {
    match lens {
        Lens::Predictability => Ok(signal(PREDICTABLE).into_iter().collect()),
        Lens::Tone { axis } => {
            let axis = Axis::parse(axis).ok_or_else(|| anyhow::anyhow!("No tone axis '{axis}'"))?;
            Ok(tone_signals(axis))
        }
        Lens::Dependency { .. } => anyhow::bail!("What a sentence rests on is not a signal"),
    }
}

fn tone_signals(axis: Axis) -> Vec<&'static Signal> {
    let prefix = format!("tone.{}.", axis.id());
    registry().filter(|s| s.id.starts_with(&prefix)).collect()
}

/// What each lens can do with these models.
pub fn lenses(dependencies: &Dependencies) -> Lenses {
    let of = |signals: Vec<&'static Signal>| {
        let each: Vec<_> = signals
            .iter()
            .map(|s| s.availability(dependencies))
            .collect();
        [LensAvailability::Ready, LensAvailability::Unmeasured]
            .into_iter()
            .find(|availability| each.contains(availability))
            .unwrap_or(LensAvailability::Unsupported)
    };
    let attends = dependencies
        .reader
        .as_ref()
        .is_some_and(|reader| reader.supports(ReaderOperation::Attention));
    Lenses {
        predictability: of(signal(PREDICTABLE).into_iter().collect()),
        tone: Axis::ALL
            .into_iter()
            .map(|axis| (axis.id().to_string(), of(tone_signals(axis))))
            .collect(),
        dependency: if attends {
            LensAvailability::Ready
        } else {
            LensAvailability::Unsupported
        },
    }
}

/// Refuse a lens these models cannot show, saying what would make it work.
pub fn check_lens(lens: &Lens, dependencies: &Dependencies) -> anyhow::Result<()> {
    let lenses = lenses(dependencies);
    let availability = match lens {
        Lens::Predictability => lenses.predictability,
        Lens::Tone { axis } => *lenses
            .tone
            .get(axis)
            .ok_or_else(|| anyhow::anyhow!("No tone axis '{axis}'"))?,
        Lens::Dependency { .. } => lenses.dependency,
    };
    match availability {
        LensAvailability::Ready => Ok(()),
        LensAvailability::Unmeasured => anyhow::bail!(
            "The signals have not been measured on this reader yet. Measure them in Settings › LOVM"
        ),
        LensAvailability::Unsupported => {
            anyhow::bail!("The reader in use does not provide what this lens shows")
        }
    }
}

fn tint(document: &Document, scores: &[Scored]) -> Vec<LensSpan> {
    let ranked = ranks(&scores.iter().map(|s| s.score).collect::<Vec<_>>());
    scores
        .iter()
        .zip(ranked)
        .filter_map(|(scored, value)| {
            let span = match scored.unit {
                Unit::Sentence(i) => document.sentences.get(i)?.span,
                Unit::Paragraph(i) => document.paragraphs.get(i)?.span,
                Unit::Note(_) | Unit::Outline(_) | Unit::Term(_) | Unit::Document => return None,
            };
            Some(LensSpan { span, value })
        })
        .collect()
}

/// A unit in the next version of the text, and where it was and is when it has a
/// place in it. `None` when it is gone or reads differently.
fn moved(before: &Document, after: &Document, unit: Unit) -> Option<(Unit, Option<(Span, Span)>)> {
    match unit {
        Unit::Sentence(index) => {
            let old = before.sentences.get(index)?;
            let new = after.sentence_index(old.id)?;
            (after.sentences[new].key == old.key)
                .then(|| (Unit::Sentence(new), Some((old.span, after.sentences[new].span))))
        }
        Unit::Paragraph(index) => {
            let old = before.paragraphs.get(index)?;
            let new = after.paragraph_index(old.id)?;
            (after.paragraphs[new].key == old.key)
                .then(|| (Unit::Paragraph(new), Some((old.span, after.paragraphs[new].span))))
        }
        // About the whole draft, which has just changed.
        Unit::Document => None,
        Unit::Note(_) | Unit::Outline(_) | Unit::Term(_) => Some((unit, None)),
    }
}

/// A result moved to the next version of the text, or `None` when its unit is
/// gone or reads differently.
fn carry(before: &Document, after: &Document, mut scored: Scored) -> Option<Scored> {
    let shift = |span: Span, from: Span, to: Span| {
        Span::new(
            span.start - from.start + to.start,
            span.end - from.start + to.start,
        )
    };
    let (unit, spans) = moved(before, after, scored.unit)?;
    let Some((from, to)) = spans else {
        return Some(scored);
    };
    scored.unit = unit;
    scored.span = scored.span.map(|span| shift(span, from, to));
    if let Some(related) = scored.related {
        let old = before
            .sentences
            .iter()
            .map(|s| (s.id, &s.key, s.span))
            .find(|(_, _, span)| *span == related)
            .and_then(|(id, key, _)| {
                let new = &after.sentences[after.sentence_index(id)?];
                (new.key == *key).then_some(new.span)
            })
            .or_else(|| {
                let old = before.paragraphs.iter().find(|p| p.span == related)?;
                let new = &after.paragraphs[after.paragraph_index(old.id)?];
                (new.key == old.key).then_some(new.span)
            });
        // It says this repeats, or answers, something that is no longer there.
        scored.related = Some(old?);
    }
    Some(scored)
}

/// Run every signal of one cadence over a snapshot, handing over each result as
/// it is ready. Stops, without reporting a failure, once withdrawn.
pub fn run(
    snapshot: &Snapshot,
    cadence: Cadence,
    dependencies: &Dependencies,
    cache: &Cache,
    cancel: &CancellationToken,
    found: &mut dyn FnMut(Finding),
) {
    if snapshot.document.is_empty() {
        return;
    }
    if cadence == Cadence::Keystroke {
        match expected(snapshot, dependencies, cancel) {
            Ok(expected) => found(Finding::Expected(expected)),
            Err(error) if is_cancelled(&error) => return,
            Err(error) => found(Finding::Failed(SignalFailure {
                signal: "expected".to_string(),
                message: format!("{error:#}"),
            })),
        }
    }
    let pass = Pass {
        document: &snapshot.document,
        brief: &snapshot.brief,
        dependencies,
        cache,
        cancel,
        reading: Some(&snapshot.reading),
    };
    let in_use: Vec<Decision> = dependencies
        .decisions
        .iter()
        .filter(|d| dependencies.decider.is_some() && d.applies(dependencies, &snapshot.brief))
        .cloned()
        .collect();
    found(Finding::InUse(in_use.clone()));
    for signal in registry()
        .filter(|s| s.cadence == cadence && s.applies(dependencies, &snapshot.brief))
    {
        if cancel.is_cancelled() {
            return;
        }
        match (signal.compute)(&pass) {
            Ok(scores) => found(Finding::Scored(signal.id, scores)),
            Err(error) if is_cancelled(&error) => return,
            Err(error) => {
                tracing::warn!("LOVM signal {} failed: {error:#}", signal.id);
                found(Finding::Failed(failure(signal, &error)));
            }
        }
    }
    // Those that read a page for every sentence take longest, so they come last.
    let (slow, quick): (Vec<_>, Vec<_>) = in_use
        .into_iter()
        .filter(|_| cadence == Cadence::Idle)
        .partition(|decision| decision.about == About::Library);
    for decision in quick.into_iter().chain(slow) {
        if cancel.is_cancelled() {
            return;
        }
        match decisions::decide(&pass, &decision, None) {
            Ok(decided) => found(Finding::Decided(decision, decided)),
            Err(error) if is_cancelled(&error) => return,
            Err(error) => {
                tracing::warn!("LOVM decision {} failed: {error:#}", decision.id);
                found(Finding::Failed(SignalFailure {
                    signal: failure_id(&decision),
                    message: format!("{error:#}"),
                }));
            }
        }
    }
    // Reader-inferred takeaways: whole-draft takeaway on pause (one fast call),
    // and paragraph-by-paragraph evolution on idle (reusing the cached end).
    if matches!(cadence, Cadence::Pause | Cadence::Idle)
        && !cancel.is_cancelled()
        && dependencies
            .reader
            .as_deref()
            .is_some_and(|r| r.supports(ReaderOperation::TokenLogprobs))
        && !snapshot.document.paragraphs.is_empty()
    {
        let targets: Vec<usize> = match cadence {
            Cadence::Pause => vec![snapshot.document.paragraphs.len() - 1],
            Cadence::Idle => (0..snapshot.document.paragraphs.len()).collect(),
            Cadence::Keystroke => Vec::new(),
        };
        match summaries_at(&pass, &targets) {
            Ok(items) => {
                let pairs: Vec<(usize, String)> = targets
                    .into_iter()
                    .zip(items)
                    .filter_map(|(i, text)| text.map(|t| (i, t)))
                    .collect();
                if !pairs.is_empty() {
                    found(Finding::Summaries(pairs));
                }
            }
            Err(error) if is_cancelled(&error) => return,
            Err(error) => {
                tracing::warn!("LOVM reader summary failed: {error:#}");
            }
        }
    }
}

/// What the reader expects next at the caret, when the caret is where text
/// would be added: not in the middle of a word or of a line.
fn expected(
    snapshot: &Snapshot,
    dependencies: &Dependencies,
    cancel: &CancellationToken,
) -> anyhow::Result<Option<Expected>> {
    let Some(reader) = dependencies
        .reader
        .as_deref()
        .filter(|r| r.supports(ReaderOperation::TokenLogprobs))
    else {
        return Ok(None);
    };
    let document = &snapshot.document;
    let after = document.slice(Span::new(snapshot.cursor, snapshot.cursor + 1));
    if !matches!(after.chars().next(), None | Some('\n')) {
        return Ok(None);
    }
    let budget = budget_characters(reader.report());
    let from = snapshot.cursor.saturating_sub(budget);
    let before = document.slice(Span::new(from, snapshot.cursor));
    if before.trim().is_empty() {
        return Ok(None);
    }
    let read = reader.token_logprobs(
        "",
        before,
        1,
        EXPECTED_TOKENS,
        // The same reading the whole draft is read into next, which then starts
        // at the caret. A caret too far in for one window has its own.
        (from == 0).then_some(snapshot.reading.as_str()),
        cancel,
    )?;
    Ok(read
        .expected
        .filter(|e| !e.text.trim().is_empty())
        .map(|e| Expected {
            position: snapshot.cursor,
            text: e.text,
        }))
}

/// What a sentence depends on: where the reader looks back to from it.
pub fn dependency_lens(
    snapshot: &Snapshot,
    dependencies: &Dependencies,
    sentence: u64,
    cancel: &CancellationToken,
) -> anyhow::Result<Vec<LensSpan>> {
    let reader = dependencies
        .reader
        .as_deref()
        .ok_or_else(|| anyhow::anyhow!("No reader is attached"))?;
    let document = &snapshot.document;
    let index = document
        .sentence_index(sentence)
        .ok_or_else(|| anyhow::anyhow!("The sentence is no longer in the draft"))?;
    let end = document.sentences[index].span.end;
    let budget = budget_characters(reader.report());
    let first = document
        .sentences
        .iter()
        .position(|s| end - s.span.start <= budget)
        .unwrap_or(index);
    if first >= index {
        return Ok(Vec::new());
    }
    let from = document.sentences[first].span.start;
    let local = |span: Span| (span.start - from, span.end - from);
    let earlier = &document.sentences[first..index];
    let weights = reader.attention(
        document.slice(Span::new(from, end)),
        vec![local(document.sentences[index].span)],
        earlier.iter().map(|s| local(s.span)).collect(),
        cancel,
    )?;
    // Per character: a long sentence draws more attention by being long.
    let density: Vec<f64> = weights[0]
        .iter()
        .zip(earlier)
        .map(|(weight, s)| weight / s.span.len().max(1) as f64)
        .collect();
    Ok(earlier
        .iter()
        .zip(ranks(&density))
        .map(|(s, value)| LensSpan {
            span: s.span,
            value,
        })
        .collect())
}

/// A draft put aside: its sentences and the badge each one had.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct SavedDraft {
    pub draft: Draft,
    pub sentences: Vec<SavedSentence>,
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct SavedSentence {
    pub id: u64,
    pub text: String,
    pub badge: Option<Badge>,
}

/// Badges as the writer sees them: a dismissed one is not there.
fn badges(verdicts: &[Verdict]) -> HashMap<u64, Badge> {
    verdicts
        .iter()
        .filter(|v| v.dismissed.is_none())
        .map(|v| (v.sentence, v.badge))
        .collect()
}

pub fn save_draft(draft: Draft, document: &Document, verdicts: &[Verdict]) -> SavedDraft {
    let badges = badges(verdicts);
    SavedDraft {
        draft,
        sentences: document
            .sentences
            .iter()
            .map(|s| SavedSentence {
                id: s.id,
                text: s.text.clone(),
                badge: badges.get(&s.id).copied(),
            })
            .collect(),
    }
}

/// What changed for the reader since `saved`. Sentences are matched by their
/// text: ids belong to one session, and a draft outlives it.
pub fn compare_draft(
    saved: &SavedDraft,
    document: &Document,
    verdicts: &[Verdict],
) -> DraftComparison {
    let now = badges(verdicts);
    let text = saved
        .sentences
        .iter()
        .map(|s| s.text.as_str())
        .collect::<Vec<_>>()
        // Sentences as paragraphs, so that segmenting again gives them back.
        .join("\n\n");
    let mut ids = IdSource::default();
    let old = Document::parse(&text, None, &mut ids);
    let new = Document::parse(&document.text, Some(&old), &mut ids);
    let before: HashMap<u64, Option<Badge>> = old
        .sentences
        .iter()
        .map(|s| {
            let badge = saved
                .sentences
                .iter()
                .find(|kept| kept.text == s.text)
                .and_then(|kept| kept.badge);
            (s.id, badge)
        })
        .collect();
    let mut comparison = DraftComparison {
        draft: saved.draft.clone(),
        appeared: Vec::new(),
        cleared: Vec::new(),
        changed: Vec::new(),
    };
    let mut place = |change: VerdictChange| match (change.before, change.after) {
        (None, Some(_)) => comparison.appeared.push(change),
        (Some(_), None) => comparison.cleared.push(change),
        (Some(a), Some(b)) if a != b => comparison.changed.push(change),
        _ => {}
    };
    for (matched, sentence) in new.sentences.iter().zip(&document.sentences) {
        place(VerdictChange {
            sentence: sentence.id,
            span: Some(sentence.span),
            text: sentence.text.clone(),
            before: before.get(&matched.id).copied().flatten(),
            after: now.get(&sentence.id).copied(),
        });
    }
    for gone in old
        .sentences
        .iter()
        .filter(|s| new.sentence_index(s.id).is_none())
    {
        place(VerdictChange {
            sentence: gone.id,
            span: None,
            text: gone.text.clone(),
            before: before.get(&gone.id).copied().flatten(),
            after: None,
        });
    }
    comparison
}

#[cfg(test)]
mod tests {
    use super::super::events::Calibration;
    use super::super::signals::Concept;
    use super::*;
    use crate::models::progress::ProgressTx;
    use crate::read::{
        LinearReadout, ReadOperation, ReadResult, Reader, ReaderEngine, ReaderIdentity,
        ReaderReport,
    };

    /// Says what it provides, and is asked for none of it.
    struct Silent(ReaderReport);

    impl Reader for Silent {
        fn perform_reporting(
            &self,
            operation: ReadOperation,
            _: Option<&ProgressTx>,
            _: &CancellationToken,
        ) -> anyhow::Result<ReadResult> {
            anyhow::bail!("not asked here: {operation:?}")
        }
        fn model_id(&self) -> &str {
            "silent"
        }
        fn report(&self) -> &ReaderReport {
            &self.0
        }
        fn identity(&self) -> ReaderIdentity {
            ReaderIdentity::of(ReaderEngine::Mlx, "silent", &self.0)
        }
    }

    fn report(operations: Vec<ReaderOperation>) -> ReaderReport {
        ReaderReport {
            operations,
            layers: 1,
            attention_layers: vec![],
            hidden_size: 1,
            context_length: 4096,
            precision: "4-bit".into(),
            revision: "r1".into(),
            tokenizer: "T".into(),
            device: "cpu".into(),
            resident_bytes: 1,
            bytes_per_token: 1,
            available_bytes: 1 << 30,
        }
    }

    const TEXT: &str =
        "The ferry stops in January. Nobody minds.\n\nThe library opens on Sundays.\n\nThe end is near.";

    fn session() -> Session {
        Session::new("/library/draft.md".into(), TEXT, Brief::default(), &[])
    }

    fn flagged(signal: &str) -> Calibrations {
        [(
            signal.to_string(),
            Calibration {
                tier: Tier::Established,
                threshold: 0.5,
                baseline: None,
            },
        )]
        .into()
    }

    fn filler(sentence: usize, related: Span) -> Finding {
        Finding::Scored(
            "filler",
            vec![Scored::new(Unit::Sentence(sentence), 0.9).related(related)],
        )
    }

    #[test]
    fn results_follow_their_sentence_and_die_with_it() {
        let mut session = session();
        let calibrations = flagged("filler");
        let first = session.document().sentences[0].span;
        assert!(session.commit(0, filler(1, first)));
        let before = session.analysis(&calibrations, &Dependencies::default());
        assert_eq!(before.events.len(), 1);
        assert_eq!(before.established, [before.events[0].id.clone()]);

        assert!(session.edit(&format!("A new opening.\n\n{TEXT}"), 0, 1));
        let moved = session.analysis(&calibrations, &Dependencies::default());
        assert_eq!(moved.events[0].id, before.events[0].id);
        assert_eq!(moved.events[0].span, before.events[0].span.shifted(16));
        assert_eq!(moved.events[0].related, Some(first.shifted(16)));
        assert!(moved.established.is_empty() && moved.withdrawn.is_empty());

        assert!(session.edit(&TEXT.replace("Nobody minds", "Everybody minds"), 0, 2));
        let after = session.analysis(&calibrations, &Dependencies::default());
        assert!(after.events.is_empty());
        assert_eq!(after.withdrawn, [before.events[0].id.clone()]);
    }

    #[test]
    fn what_was_found_on_an_older_text_is_not_taken() {
        let mut session = session();
        let first = session.document().sentences[0].span;
        session.edit("Other text.", 0, 3);
        assert!(!session.commit(0, filler(1, first)));
        assert!(!session.edit("Older still.", 0, 2));
        assert_eq!(session.document().text, "Other text.");
    }

    #[test]
    fn a_signal_that_fails_takes_its_old_results_with_it() {
        let mut session = session();
        let first = session.document().sentences[0].span;
        session.commit(0, filler(1, first));
        session.commit(
            0,
            Finding::Failed(SignalFailure {
                signal: "filler".into(),
                message: "out of memory".into(),
            }),
        );
        let analysis = session.analysis(&flagged("filler"), &Dependencies::default());
        assert!(analysis.events.is_empty());
        assert_eq!(analysis.failures[0].message, "out of memory");
    }

    #[test]
    fn dismissals_come_back_with_the_document() {
        let mut first = session();
        let id = first.document().sentences[1].id;
        first.dismiss(id, Badge::Filler, None, "a refrain".into());
        first.dismiss(id, Badge::Decision, Some("source".into()), "my own data".into());
        let saved = first.saved_dismissals();
        let again = Session::new("/d.md".into(), TEXT, Brief::default(), &saved);
        assert_eq!(again.saved_dismissals(), saved);
        let mut gone = session();
        gone.dismiss(id, Badge::Filler, None, "a refrain".into());
        gone.edit("Nothing of it is left.", 0, 1);
        assert!(gone.saved_dismissals().is_empty());
    }

    #[test]
    fn a_draft_is_compared_by_what_its_sentences_say() {
        let mut session = session();
        let calibrations = flagged("filler");
        let first = session.document().sentences[0].span;
        session.commit(0, filler(1, first));
        let analysis = session.analysis(&calibrations, &Dependencies::default());
        let draft = Draft {
            id: "1".into(),
            name: "first".into(),
            saved_at: "now".into(),
        };
        let saved = save_draft(draft, session.document(), &analysis.verdicts);
        let same = compare_draft(&saved, session.document(), &analysis.verdicts);
        assert!(same.appeared.is_empty() && same.cleared.is_empty() && same.changed.is_empty());

        session.edit(&TEXT.replace(" Nobody minds.", ""), 0, 1);
        let analysis = session.analysis(&calibrations, &Dependencies::default());
        let after = compare_draft(&saved, session.document(), &analysis.verdicts);
        assert_eq!(after.cleared.len(), 1);
        assert_eq!(after.cleared[0].text, "Nobody minds.");
        assert_eq!(after.cleared[0].span, None);
    }

    fn tone(score: f64) -> Finding {
        Finding::Scored("tone.warmth.readout", vec![Scored::new(Unit::Sentence(0), score)])
    }

    #[test]
    fn a_lens_waits_for_its_reading_and_says_when_that_failed() {
        let warmth = Lens::Tone {
            axis: "warmth".into(),
        };
        let none = Calibrations::new();
        let mut dependencies = Dependencies {
            reader: Some(Arc::new(Silent(report(vec![
                ReaderOperation::TokenLogprobs,
                ReaderOperation::HiddenStates,
            ])))),
            ..Dependencies::default()
        };
        let before = lenses(&dependencies);
        assert_eq!(before.predictability, LensAvailability::Ready);
        assert_eq!(before.tone["warmth"], LensAvailability::Unmeasured);
        assert_eq!(before.dependency, LensAvailability::Unsupported);
        let refused = check_lens(&warmth, &dependencies).unwrap_err().to_string();
        assert!(refused.contains("Settings › LOVM"), "{refused}");
        assert!(check_lens(&Lens::Dependency { sentence: 0 }, &dependencies).is_err());

        dependencies.fitted.readouts.insert(
            Concept::Tone(Axis::Warmth),
            LinearReadout {
                layer: 0,
                weights: vec![1.0],
                bias: 0.0,
            },
        );
        assert_eq!(lenses(&dependencies).tone["warmth"], LensAvailability::Ready);
        assert_eq!(lenses(&dependencies).tone["hedging"], LensAvailability::Unmeasured);
        check_lens(&warmth, &dependencies).unwrap();

        let mut session = session();
        assert_eq!(session.lens(&warmth, &none, &dependencies).unwrap(), None);
        session.commit(0, tone(0.4));
        let spans = session.lens(&warmth, &none, &dependencies).unwrap().unwrap();
        assert_eq!(spans[0].span, session.document().sentences[0].span);
        session.commit(
            0,
            Finding::Failed(SignalFailure {
                signal: "tone.warmth.readout".into(),
                message: "out of memory".into(),
            }),
        );
        let failed = session.lens(&warmth, &none, &dependencies).unwrap_err();
        assert!(failed.to_string().contains("out of memory"));
    }

    #[test]
    fn summaries_and_signal_profiles_surface_in_analysis_and_drop_past_an_edit() {
        let mut session = session();
        let none = Calibrations::new();
        let deps = Dependencies::default();
        assert!(session.commit(
            0,
            Finding::Summaries(vec![
                (0, "Ferries pause in winter.".into()),
                (1, "Libraries stay open on Sundays.".into()),
                (2, "Winter schedules shift city routines.".into()),
            ])
        ));
        assert!(session.commit(
            0,
            Finding::Scored(
                CONTEXT_GAIN,
                vec![
                    Scored::new(Unit::Paragraph(1), -0.4), // well prepared
                    Scored::new(Unit::Paragraph(2), 0.5),  // unprepared jump
                ],
            )
        ));
        let analysis = session.analysis(&none, &deps);
        assert_eq!(
            analysis.inferred_thesis.as_deref(),
            Some("Winter schedules shift city routines.")
        );
        assert_eq!(
            analysis.states[0].summary.as_deref(),
            Some("Ferries pause in winter.")
        );
        let prep = &analysis.profiles["preparation"];
        assert_eq!(prep.len(), analysis.sentences.len());
        assert!(prep[2].value > 0.3 && prep[3].value < -0.3);

        // Editing paragraph 1 keeps paragraph 0's summary and drops paragraphs 1 and 2.
        assert!(session.edit(&TEXT.replace("Sundays", "Mondays"), 0, 1));
        let after = session.analysis(&none, &deps);
        assert_eq!(
            after.states[0].summary.as_deref(),
            Some("Ferries pause in winter.")
        );
        assert_eq!(after.states[1].summary, None);
        assert_eq!(after.inferred_thesis, None);
    }
}
