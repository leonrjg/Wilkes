//! From scores to events: what happened to the reader, and on whose word.

use std::collections::{BTreeMap, HashMap, HashSet};

use super::reference::Axis;
use super::segment::{content_key, Document};
use super::signals::{registry, Scored, Signal, Source, Unit};
use super::types::{Brief, EventKind, ReaderEvent, SignalFailure, Span, Support, Tier};

/// What validation settled about one signal on one configuration.
#[derive(Clone, Copy, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct Calibration {
    pub tier: Tier,
    /// The score sound text stays under, but for one unit in fifty.
    pub threshold: f64,
    /// Mean and spread on the writer's own documents, when there are any.
    pub baseline: Option<(f64, f64)>,
}

/// Tiers and thresholds by signal id.
pub type Calibrations = HashMap<String, Calibration>;

/// How much unusual for the writer a score has to be, in standard deviations,
/// when there is a baseline to say so. Someone who always hedges is not told so
/// at every sentence.
const UNUSUAL: f64 = 1.0;

/// What one witness adds, by tier. Independent witnesses combine as chances of
/// being wrong do.
fn weight(tier: Tier) -> f64 {
    match tier {
        Tier::Established => 0.8,
        Tier::Tentative => 0.5,
        Tier::Corroborating => 0.2,
        Tier::Uninformative => 0.0,
    }
}

/// The share of a document's scores that lie below each, ties in the middle.
pub fn ranks(scores: &[f64]) -> Vec<f64> {
    if scores.len() < 2 {
        return vec![0.5; scores.len()];
    }
    scores
        .iter()
        .map(|score| {
            let below = scores.iter().filter(|other| *other < score).count() as f64;
            let equal = scores.iter().filter(|other| *other == score).count() as f64 - 1.0;
            (below + equal / 2.0) / (scores.len() - 1) as f64
        })
        .collect()
}

/// A score with its place among the others of its signal.
struct Placed<'a> {
    signal: &'static Signal,
    calibration: Calibration,
    scored: &'a Scored,
    rank: f64,
    deviation: Option<f64>,
}

impl Placed<'_> {
    /// Over the line sound text stays under, and unusual for this writer.
    fn fires(&self) -> bool {
        self.scored.score > self.calibration.threshold
            && self.deviation.is_none_or(|d| d >= UNUSUAL)
    }

    fn support(&self) -> Support {
        Support {
            signal: self.signal.id.to_string(),
            source: self.signal.source,
            agrees: self.fires(),
            tier: self.calibration.tier,
            score: self.scored.score,
            rank: self.rank,
            baseline: self.deviation,
        }
    }
}

/// Where a unit sits, as an event reports it.
pub(super) struct Place {
    pub span: Span,
    pub sentence: Option<u64>,
    pub paragraph: Option<u64>,
}

pub(super) fn place(document: &Document, unit: Unit, within: Option<Span>) -> Option<Place> {
    match unit {
        Unit::Sentence(index) => document.sentences.get(index).map(|s| Place {
            span: within.unwrap_or(s.span),
            sentence: Some(s.id),
            paragraph: Some(document.paragraphs[s.paragraph].id),
        }),
        Unit::Paragraph(index) => document.paragraphs.get(index).map(|p| Place {
            span: within.unwrap_or(p.span),
            sentence: None,
            paragraph: Some(p.id),
        }),
        // A note or outline point has no place in the draft. Its event stands
        // at the end, where something could still be written about it.
        Unit::Note(_) | Unit::Outline(_) | Unit::Document => Some(Place {
            span: Span::new(document.len(), document.len()),
            sentence: None,
            paragraph: None,
        }),
    }
}

/// Stable across passes: the same thing at the same place is one event, revised
/// rather than withdrawn and raised again.
fn event_id(kind: EventKind, place: &Place, detail: &str) -> String {
    let at = place
        .sentence
        .map(|id| format!("s{id}"))
        .or_else(|| place.paragraph.map(|id| format!("p{id}")))
        .unwrap_or_else(|| "d".to_string());
    let kind = serde_json::to_value(kind)
        .ok()
        .and_then(|v| v.as_str().map(str::to_string))
        .unwrap_or_default();
    if detail.is_empty() {
        format!("{kind}:{at}")
    } else {
        format!("{kind}:{at}:{}", content_key(detail))
    }
}

/// Whether text still to come can undo an event of this kind.
fn is_provisional(kind: EventKind) -> bool {
    matches!(
        kind,
        EventKind::PromiseOpened
            | EventKind::UnusedParagraph
            | EventKind::DependedOn
            | EventKind::UnusedNote
            | EventKind::MissedOutline
            | EventKind::EndingOffTopic
            | EventKind::EndingDisagrees
    )
}

/// Kinds of which one unit can have several, told apart by what they name.
fn is_per_detail(kind: EventKind) -> bool {
    matches!(
        kind,
        EventKind::UnfamiliarTerm
            | EventKind::AmbiguousReference
            | EventKind::UnusedNote
            | EventKind::MissedOutline
            | EventKind::ToneMismatch
    )
}

/// The results of every signal that ran, by signal id.
pub type Results = BTreeMap<&'static str, Vec<Scored>>;

/// Raise the events the results support.
///
/// An established or a tentative signal raises one on its own; a corroborating
/// one only makes one stronger or weaker. Two signals of one source agreeing
/// count once: they share whatever is wrong with it.
pub fn raise(
    document: &Document,
    results: &Results,
    calibrations: &Calibrations,
    complete: bool,
) -> Vec<ReaderEvent> {
    raise_with_brief(document, results, calibrations, &Brief::default(), complete)
}

/// As [`raise`], also checking measured tone axes against `brief.tone`.
pub fn raise_with_brief(
    document: &Document,
    results: &Results,
    calibrations: &Calibrations,
    brief: &Brief,
    complete: bool,
) -> Vec<ReaderEvent> {
    let tone_targets = Axis::targets(&brief.tone);
    let wants_hedged = tone_targets
        .iter()
        .any(|&(axis, want_high)| axis == Axis::Hedging && want_high);
    let mut groups: BTreeMap<(EventKind, Unit, String), Vec<Placed<'_>>> = BTreeMap::new();
    for signal in registry() {
        let (Some(kind), Some(scores), Some(calibration)) = (
            signal.event,
            results.get(signal.id),
            calibrations.get(signal.id),
        ) else {
            continue;
        };
        if calibration.tier == Tier::Uninformative {
            continue;
        }
        // If the brief explicitly asks for a hedged/cautious tone, do not raise
        // default Hedged warnings (the target-tone check below flags overly
        // direct sentences instead).
        if kind == EventKind::Hedged && wants_hedged {
            continue;
        }
        let ranked = ranks(&scores.iter().map(|s| s.score).collect::<Vec<_>>());
        for (scored, rank) in scores.iter().zip(ranked) {
            let detail = if is_per_detail(kind) {
                scored.detail.clone().unwrap_or_default()
            } else {
                String::new()
            };
            groups
                .entry((kind, scored.unit, detail))
                .or_default()
                .push(Placed {
                    signal,
                    calibration: *calibration,
                    scored,
                    rank,
                    deviation: calibration
                        .baseline
                        .filter(|(_, spread)| *spread > 0.0)
                        .map(|(mean, spread)| (scored.score - mean) / spread),
                });
        }
    }

    let mut events = Vec::new();
    for ((kind, _, detail), witnesses) in groups {
        let raised = witnesses
            .iter()
            .filter(|w| w.calibration.tier >= Tier::Tentative && w.fires())
            .max_by(|a, b| {
                (a.calibration.tier, a.rank)
                    .partial_cmp(&(b.calibration.tier, b.rank))
                    .unwrap_or(std::cmp::Ordering::Equal)
            });
        let Some(lead) = raised else {
            continue;
        };
        let Some(place) = place(document, lead.scored.unit, lead.scored.span) else {
            continue;
        };
        let mut best: HashMap<Source, f64> = HashMap::new();
        let mut against = 0.0f64;
        for witness in &witnesses {
            let says = weight(witness.calibration.tier);
            if witness.fires() {
                let held = best.entry(witness.signal.source).or_default();
                *held = held.max(says);
            } else if witness.calibration.tier == Tier::Corroborating && witness.rank < 0.5 {
                // A corroborator that ranks it among the document's least is
                // evidence against.
                against = against.max(says);
            }
        }
        let doubt: f64 = best.values().map(|w| 1.0 - w).product();
        events.push(ReaderEvent {
            id: event_id(kind, &place, &detail),
            kind,
            span: place.span,
            sentence: place.sentence,
            paragraph: place.paragraph,
            tentative: !witnesses
                .iter()
                .any(|w| w.calibration.tier == Tier::Established && w.fires()),
            provisional: !complete && is_provisional(kind),
            strength: ((1.0 - doubt) * (1.0 - against)).clamp(0.0, 1.0),
            support: witnesses.iter().map(Placed::support).collect(),
            related: lead.scored.related,
            detail: lead.scored.detail.clone(),
        });
    }
    raise_tone_mismatches(document, results, calibrations, &tone_targets, &mut events);
    events.sort_by(|a, b| (a.span.start, a.kind).cmp(&(b.span.start, b.kind)));
    events
}

/// Compare already-calibrated tone axis measurements against the target poles
/// requested in `Brief.tone`.
fn raise_tone_mismatches(
    document: &Document,
    results: &Results,
    calibrations: &Calibrations,
    targets: &[(Axis, bool)],
    events: &mut Vec<ReaderEvent>,
) {
    for &(axis, want_high) in targets {
        // When the brief asks for directness (`Hedging`, false), the standard
        // `EventKind::Hedged` event already reports hedged sentences.
        if axis == Axis::Hedging && !want_high {
            continue;
        }
        let (high_pole, low_pole) = axis.poles();
        let (actual, wanted) = if want_high {
            (low_pole, high_pole)
        } else {
            (high_pole, low_pole)
        };
        let detail = format!("reads {actual}; brief asks for {wanted}");
        let prefix = format!("tone.{}.", axis.id());
        let mut by_unit: BTreeMap<Unit, Vec<(&'static Signal, Calibration, f64, f64, bool, Option<f64>)>> =
            BTreeMap::new();
        for signal in registry().filter(|s| s.id.starts_with(&prefix)) {
            let (Some(scores), Some(calibration)) =
                (results.get(signal.id), calibrations.get(signal.id))
            else {
                continue;
            };
            if calibration.tier == Tier::Uninformative {
                continue;
            }
            // Transform into a "pulling away from wanted pole" score so higher
            // always means more off-tone.
            let sign = if want_high { -1.0 } else { 1.0 };
            let cutoff = if want_high {
                calibration.threshold.abs().max(0.5)
            } else {
                calibration.threshold
            };
            let transformed: Vec<f64> = scores.iter().map(|s| sign * s.score).collect();
            let ranked = ranks(&transformed);
            for ((scored, value), rank) in scores.iter().zip(transformed).zip(ranked) {
                let deviation = calibration
                    .baseline
                    .filter(|(_, spread)| *spread > 0.0)
                    .map(|(mean, spread)| (value - sign * mean) / spread);
                let fires = value > cutoff && deviation.is_none_or(|d| d >= UNUSUAL);
                by_unit
                    .entry(scored.unit)
                    .or_default()
                    .push((signal, *calibration, value, rank, fires, deviation));
            }
        }
        for (unit, witnesses) in by_unit {
            let Some(lead) = witnesses
                .iter()
                .filter(|(_, cal, _, _, fires, _)| cal.tier >= Tier::Tentative && *fires)
                .max_by(|a, b| {
                    (a.1.tier, a.3)
                        .partial_cmp(&(b.1.tier, b.3))
                        .unwrap_or(std::cmp::Ordering::Equal)
                })
            else {
                continue;
            };
            let Some(place) = place(document, unit, None) else {
                continue;
            };
            let _ = lead;
            let mut best: HashMap<Source, f64> = HashMap::new();
            let mut against = 0.0f64;
            for (signal, cal, _, rank, fires, _) in &witnesses {
                let says = weight(cal.tier);
                if *fires {
                    let held = best.entry(signal.source).or_default();
                    *held = held.max(says);
                } else if cal.tier == Tier::Corroborating && *rank < 0.5 {
                    against = against.max(says);
                }
            }
            let doubt: f64 = best.values().map(|w| 1.0 - w).product();
            events.push(ReaderEvent {
                id: event_id(EventKind::ToneMismatch, &place, &detail),
                kind: EventKind::ToneMismatch,
                span: place.span,
                sentence: place.sentence,
                paragraph: place.paragraph,
                tentative: !witnesses
                    .iter()
                    .any(|(_, cal, _, _, fires, _)| cal.tier == Tier::Established && *fires),
                provisional: false,
                strength: ((1.0 - doubt) * (1.0 - against)).clamp(0.0, 1.0),
                support: witnesses
                    .iter()
                    .map(|(signal, cal, score, rank, fires, baseline)| Support {
                        signal: signal.id.to_string(),
                        source: signal.source,
                        agrees: *fires,
                        tier: cal.tier,
                        score: *score,
                        rank: *rank,
                        baseline: *baseline,
                    })
                    .collect(),
                related: None,
                detail: Some(detail.clone()),
            });
        }
    }
}

/// Which events are new, changed or gone between two passes.
pub fn changes(
    before: &[ReaderEvent],
    after: &[ReaderEvent],
) -> (Vec<String>, Vec<String>, Vec<String>) {
    let old: HashMap<&str, &ReaderEvent> = before.iter().map(|e| (e.id.as_str(), e)).collect();
    let new: HashSet<&str> = after.iter().map(|e| e.id.as_str()).collect();
    let mut established = Vec::new();
    let mut revised = Vec::new();
    for event in after {
        match old.get(event.id.as_str()) {
            None => established.push(event.id.clone()),
            Some(previous)
                if (previous.tentative, previous.provisional, &previous.detail)
                    != (event.tentative, event.provisional, &event.detail)
                    || (previous.strength - event.strength).abs() > 0.05 =>
            {
                revised.push(event.id.clone())
            }
            Some(_) => {}
        }
    }
    let withdrawn = before
        .iter()
        .filter(|e| !new.contains(e.id.as_str()))
        .map(|e| e.id.clone())
        .collect();
    (established, revised, withdrawn)
}

pub fn failure(signal: &Signal, error: &anyhow::Error) -> SignalFailure {
    SignalFailure {
        signal: signal.id.to_string(),
        message: format!("{error:#}"),
    }
}

#[cfg(test)]
mod tests {
    use super::super::segment::IdSource;
    use super::*;

    fn document() -> Document {
        Document::parse(
            "One thing is here. Another follows it.\n\nA second paragraph stands.\n\nA third one ends.",
            None,
            &mut IdSource::default(),
        )
    }

    fn calibrated(pairs: &[(&str, Tier)]) -> Calibrations {
        pairs
            .iter()
            .map(|(id, tier)| {
                (
                    id.to_string(),
                    Calibration {
                        tier: *tier,
                        threshold: 0.5,
                        baseline: None,
                    },
                )
            })
            .collect()
    }

    fn scores(values: &[f64]) -> Vec<Scored> {
        values
            .iter()
            .enumerate()
            .map(|(i, v)| Scored::new(Unit::Paragraph(i), *v))
            .collect()
    }

    #[test]
    fn ranks_run_from_nought_to_one_and_ties_share() {
        assert_eq!(ranks(&[3.0, 1.0, 2.0]), [1.0, 0.0, 0.5]);
        assert_eq!(ranks(&[1.0, 1.0]), [0.5, 0.5]);
        assert_eq!(ranks(&[4.0]), [0.5]);
    }

    #[test]
    fn a_tier_decides_who_may_raise_an_event() {
        let document = document();
        let results: Results = [("flow", scores(&[0.1, 0.9, 0.2]))].into();
        for (tier, raised, tentative) in [
            (Tier::Established, 1, false),
            (Tier::Tentative, 1, true),
            (Tier::Corroborating, 0, false),
            (Tier::Uninformative, 0, false),
        ] {
            let events = raise(&document, &results, &calibrated(&[("flow", tier)]), true);
            assert_eq!(events.len(), raised, "{tier:?}");
            if let Some(event) = events.first() {
                assert_eq!(event.kind, EventKind::FlowBreak);
                assert_eq!(event.paragraph, Some(document.paragraphs[1].id));
                assert_eq!(event.tentative, tentative);
            }
        }
        // Never validated on this configuration: nothing is claimed.
        assert!(raise(&document, &results, &Calibrations::new(), true).is_empty());
    }

    #[test]
    fn what_is_usual_for_the_writer_is_not_an_event() {
        let document = document();
        let results: Results = [("flow", scores(&[0.1, 0.9, 0.2]))].into();
        let mut calibrations = calibrated(&[("flow", Tier::Established)]);
        calibrations.get_mut("flow").unwrap().baseline = Some((0.85, 0.2));
        assert!(raise(&document, &results, &calibrations, true).is_empty());
        calibrations.get_mut("flow").unwrap().baseline = Some((0.2, 0.2));
        let events = raise(&document, &results, &calibrations, true);
        assert!((events[0].support[0].baseline.unwrap() - 3.5).abs() < 1e-9);
    }

    #[test]
    fn an_event_keeps_its_id_and_changes_are_told_apart() {
        let document = document();
        let calibrations = calibrated(&[("flow", Tier::Established)]);
        let first = raise(
            &document,
            &[("flow", scores(&[0.1, 0.9, 0.2]))].into(),
            &calibrations,
            true,
        );
        let second = raise(
            &document,
            &[("flow", scores(&[0.1, 0.9, 0.8]))].into(),
            &calibrations,
            true,
        );
        let (established, revised, withdrawn) = changes(&first, &second);
        assert_eq!(established, [second[1].id.clone()]);
        assert!(revised.is_empty() && withdrawn.is_empty());
        let (_, _, withdrawn) = changes(&second, &[]);
        assert_eq!(withdrawn.len(), 2);
    }

    #[test]
    fn brief_tone_raises_mismatches_and_honours_intentional_hedging() {
        let document = document();
        let brief = Brief {
            tone: "concrete, informal, cautious".into(),
            ..Brief::default()
        };
        let results: Results = [
            (
                "tone.concreteness.readout",
                vec![
                    Scored::new(Unit::Sentence(0), 0.9),
                    Scored::new(Unit::Sentence(1), -1.1),
                ],
            ),
            (
                "tone.formality.readout",
                vec![
                    Scored::new(Unit::Sentence(0), 1.2),
                    Scored::new(Unit::Sentence(1), -0.4),
                ],
            ),
            (
                "tone.hedging.readout",
                vec![
                    Scored::new(Unit::Sentence(0), 1.1),
                    Scored::new(Unit::Sentence(1), -0.1),
                ],
            ),
        ]
        .into();
        let calibrations = calibrated(&[
            ("tone.concreteness.readout", Tier::Established),
            ("tone.formality.readout", Tier::Established),
            ("tone.hedging.readout", Tier::Established),
        ]);
        let events = raise_with_brief(&document, &results, &calibrations, &brief, true);
        // Hedged is suppressed because the brief asked for a cautious tone.
        assert!(!events.iter().any(|e| e.kind == EventKind::Hedged));
        // Sentence 0 is too formal; sentence 1 is too abstract.
        assert!(events.iter().any(|e| {
            e.kind == EventKind::ToneMismatch
                && e.sentence == Some(document.sentences[0].id)
                && e.detail.as_deref() == Some("reads formal; brief asks for informal")
        }));
        assert!(events.iter().any(|e| {
            e.kind == EventKind::ToneMismatch
                && e.sentence == Some(document.sentences[1].id)
                && e.detail.as_deref() == Some("reads abstract; brief asks for concrete")
        }));
    }
}
