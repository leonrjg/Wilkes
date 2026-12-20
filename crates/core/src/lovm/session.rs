//! One open draft: its segmentation, what has been measured of it, and the
//! analysis that comes of both.
//!
//! The session itself runs nothing. A host takes a [`Snapshot`], runs a cadence
//! over it off the main thread with [`run`], and commits what came back. A
//! result is only ever committed against the text it was measured on, and is
//! carried to later text for as long as its unit reads the same.

use std::collections::{BTreeSet, HashMap};
use std::path::PathBuf;
use std::sync::Arc;

use tokio_util::sync::CancellationToken;

use super::events::{changes, failure, raise, ranks, Calibrations, Results};
use super::reference::Axis;
use super::segment::{Document, IdSource};
use super::signals::{
    registry, signal, Cache, Dependencies, Pass, Scored, Unit, AUDIENCE, PREDICTABLE, THESIS,
};
use super::types::{
    Analysis, Badge, Brief, Cadence, Draft, DraftComparison, Expected, Lens, LensSpan, ReaderEvent,
    ReaderState, SavedDismissal, SignalFailure, Span, Tier, Verdict, VerdictChange,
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
                Some(((sentence.id, dismissal.badge), dismissal.reason.clone()))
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
    }

    pub fn dismiss(&mut self, sentence: u64, badge: Badge, reason: String) {
        self.dismissals.insert((sentence, badge), reason);
    }

    pub fn restore(&mut self, sentence: u64, badge: Badge) {
        self.dismissals.remove(&(sentence, badge));
    }

    /// The dismissals of sentences still in the draft, to be kept with it.
    pub fn saved_dismissals(&self) -> Vec<SavedDismissal> {
        let mut saved: Vec<(usize, SavedDismissal)> = self
            .dismissals
            .iter()
            .filter_map(|((id, badge), reason)| {
                let index = self.document.sentence_index(*id)?;
                Some((
                    index,
                    SavedDismissal {
                        text: self.document.sentences[index].text.clone(),
                        badge: *badge,
                        reason: reason.clone(),
                    },
                ))
            })
            .collect();
        saved.sort_by_key(|(index, saved)| (*index, saved.badge));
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
        progress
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
        raise(&self.document, &self.results, calibrations, self.complete())
    }

    /// Everything known about this version, and how it differs from the last
    /// analysis made.
    pub fn analysis(&mut self, calibrations: &Calibrations) -> Analysis {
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
            expected: self.expected.clone(),
            established,
            revised,
            withdrawn,
            running: self.running.iter().copied().collect(),
            failures,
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

    /// The tone signal to tint by: the best graded of those measured.
    fn tone_scores(&self, axis: Axis, calibrations: &Calibrations) -> Option<&Vec<Scored>> {
        let prefix = format!("tone.{}.", axis.id());
        self.results
            .iter()
            .filter(|(id, _)| id.starts_with(&prefix))
            .max_by_key(|(id, _)| {
                calibrations
                    .get(**id)
                    .map_or(Tier::Uninformative, |c| c.tier)
            })
            .map(|(_, scores)| scores)
    }

    /// The lenses that only need what has been measured already. `None` for the
    /// one that asks the reader again: see [`dependency_lens`].
    pub fn lens(
        &self,
        lens: &Lens,
        calibrations: &Calibrations,
    ) -> anyhow::Result<Option<Vec<LensSpan>>> {
        let scores = match lens {
            Lens::Predictability => self.results.get(PREDICTABLE),
            Lens::Tone { axis } => {
                let axis =
                    Axis::parse(axis).ok_or_else(|| anyhow::anyhow!("No tone axis '{axis}'"))?;
                self.tone_scores(axis, calibrations)
            }
            Lens::Dependency { .. } => return Ok(None),
        };
        let scores = scores.ok_or_else(|| {
            anyhow::anyhow!("The draft has not been read for this yet, or the reader cannot")
        })?;
        Ok(Some(tint(&self.document, scores)))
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
                Unit::Note(_) | Unit::Document => return None,
            };
            Some(LensSpan { span, value })
        })
        .collect()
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
    let (unit, from, to) = match scored.unit {
        Unit::Sentence(index) => {
            let old = before.sentences.get(index)?;
            let new = after.sentence_index(old.id)?;
            (after.sentences[new].key == old.key)
                .then(|| (Unit::Sentence(new), old.span, after.sentences[new].span))?
        }
        Unit::Paragraph(index) => {
            let old = before.paragraphs.get(index)?;
            let new = after.paragraph_index(old.id)?;
            (after.paragraphs[new].key == old.key)
                .then(|| (Unit::Paragraph(new), old.span, after.paragraphs[new].span))?
        }
        // About the whole draft, which has just changed.
        Unit::Document => return None,
        Unit::Note(_) => return Some(scored),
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
    use super::*;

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
        let before = session.analysis(&calibrations);
        assert_eq!(before.events.len(), 1);
        assert_eq!(before.established, [before.events[0].id.clone()]);

        assert!(session.edit(&format!("A new opening.\n\n{TEXT}"), 0, 1));
        let moved = session.analysis(&calibrations);
        assert_eq!(moved.events[0].id, before.events[0].id);
        assert_eq!(moved.events[0].span, before.events[0].span.shifted(16));
        assert_eq!(moved.events[0].related, Some(first.shifted(16)));
        assert!(moved.established.is_empty() && moved.withdrawn.is_empty());

        assert!(session.edit(&TEXT.replace("Nobody minds", "Everybody minds"), 0, 2));
        let after = session.analysis(&calibrations);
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
        let analysis = session.analysis(&flagged("filler"));
        assert!(analysis.events.is_empty());
        assert_eq!(analysis.failures[0].message, "out of memory");
    }

    #[test]
    fn dismissals_come_back_with_the_document() {
        let mut first = session();
        let id = first.document().sentences[1].id;
        first.dismiss(id, Badge::Filler, "a refrain".into());
        let saved = first.saved_dismissals();
        let again = Session::new("/d.md".into(), TEXT, Brief::default(), &saved);
        assert_eq!(again.saved_dismissals(), saved);
        let mut gone = session();
        gone.dismiss(id, Badge::Filler, "a refrain".into());
        gone.edit("Nothing of it is left.", 0, 1);
        assert!(gone.saved_dismissals().is_empty());
    }

    #[test]
    fn a_draft_is_compared_by_what_its_sentences_say() {
        let mut session = session();
        let calibrations = flagged("filler");
        let first = session.document().sentences[0].span;
        session.commit(0, filler(1, first));
        let analysis = session.analysis(&calibrations);
        let draft = Draft {
            id: "1".into(),
            name: "first".into(),
            saved_at: "now".into(),
        };
        let saved = save_draft(draft, session.document(), &analysis.verdicts);
        let same = compare_draft(&saved, session.document(), &analysis.verdicts);
        assert!(same.appeared.is_empty() && same.cleared.is_empty() && same.changed.is_empty());

        session.edit(&TEXT.replace(" Nobody minds.", ""), 0, 1);
        let analysis = session.analysis(&calibrations);
        let after = compare_draft(&saved, session.document(), &analysis.verdicts);
        assert_eq!(after.cleared.len(), 1);
        assert_eq!(after.cleared[0].text, "Nobody minds.");
        assert_eq!(after.cleared[0].span, None);
    }
}
