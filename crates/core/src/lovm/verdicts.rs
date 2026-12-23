//! From events to what the writer sees: one badge per sentence, what the
//! reader holds at each paragraph's end, and the line across the piece.

use std::collections::{HashMap, HashSet};

use super::segment::Document;
use super::types::{
    Badge, Dismissal, EventKind, LinePoint, ReaderEvent, ReaderState, Verdict,
};

/// Dismissed badges by sentence id, badge and, for one given for a decision,
/// which decision that is.
pub type Dismissals = HashMap<(u64, Badge, Option<String>), String>;

/// The badges a sentence may earn, worst news first. A sentence gets one: what
/// stopped the reader matters more than what they enjoyed on the way.
const PRECEDENCE: [Badge; 11] = [
    Badge::OffThesis,
    Badge::Tangent,
    Badge::SaidAlready,
    Badge::Stumble,
    Badge::Unsound,
    Badge::Decision,
    Badge::BreakHere,
    Badge::Filler,
    Badge::TurningPoint,
    Badge::VoiceShift,
    Badge::Book,
];

struct Earned<'a> {
    badge: Badge,
    events: Vec<&'a ReaderEvent>,
}

/// One for each decision: they have nothing to do with each other.
fn decision_badges<'a>(events: &[&'a ReaderEvent]) -> impl Iterator<Item = Earned<'a>> {
    let decided: Vec<&ReaderEvent> = events
        .iter()
        .copied()
        .filter(|e| e.kind == EventKind::Decided)
        .collect();
    decided.into_iter().map(|event| Earned {
        badge: Badge::Decision,
        events: vec![event],
    })
}

fn find<'a>(events: &[&'a ReaderEvent], kind: EventKind) -> Option<&'a ReaderEvent> {
    events.iter().copied().find(|e| e.kind == kind)
}

/// What a paragraph's events say of the paragraph as a whole. Reported on its
/// first sentence, which is where the reader meets it.
fn paragraph_badges<'a>(events: &[&'a ReaderEvent]) -> Vec<Earned<'a>> {
    let mut earned = Vec::new();
    // One sign alone is not shown: only both together say the piece wanders.
    if let (Some(drift), Some(rough)) = (
        find(events, EventKind::ThesisDrift),
        find(events, EventKind::FlowBreak),
    ) {
        earned.push(Earned {
            badge: Badge::Tangent,
            events: vec![drift, rough],
        });
    }
    for (kind, badge) in [
        (EventKind::Redundancy, Badge::SaidAlready),
        (EventKind::VoiceShift, Badge::VoiceShift),
        (EventKind::ThesisJump, Badge::TurningPoint),
        (EventKind::EndingOffTopic, Badge::OffThesis),
        (EventKind::EndingDisagrees, Badge::OffThesis),
    ] {
        if let Some(event) = find(events, kind) {
            earned.push(Earned {
                badge,
                events: vec![event],
            });
        }
    }
    earned.extend(decision_badges(events));
    earned
}

fn sentence_badges<'a>(events: &[&'a ReaderEvent]) -> Vec<Earned<'a>> {
    let mut earned = Vec::new();
    for (kind, badge) in [
        (EventKind::PredictableRun, Badge::Book),
        (EventKind::SurprisalSpike, Badge::Stumble),
        (EventKind::MissingBreak, Badge::BreakHere),
        (EventKind::Unsound, Badge::Unsound),
        (EventKind::Filler, Badge::Filler),
    ] {
        let found: Vec<&ReaderEvent> = events.iter().copied().filter(|e| e.kind == kind).collect();
        if !found.is_empty() {
            earned.push(Earned {
                badge,
                events: found,
            });
        }
    }
    earned.extend(decision_badges(events));
    earned
}

/// One badge for each sentence that earned any.
pub fn verdicts(
    document: &Document,
    events: &[ReaderEvent],
    dismissals: &Dismissals,
) -> Vec<Verdict> {
    let mut by_sentence: HashMap<u64, Vec<&ReaderEvent>> = HashMap::new();
    let mut by_paragraph: HashMap<u64, Vec<&ReaderEvent>> = HashMap::new();
    for event in events {
        match (event.sentence, event.paragraph) {
            (Some(sentence), _) => by_sentence.entry(sentence).or_default().push(event),
            (None, Some(paragraph)) => by_paragraph.entry(paragraph).or_default().push(event),
            (None, None) => {}
        }
    }
    let mut verdicts = Vec::new();
    for (index, sentence) in document.sentences.iter().enumerate() {
        let paragraph = &document.paragraphs[sentence.paragraph];
        let mut own: Vec<&ReaderEvent> = by_sentence.get(&sentence.id).cloned().unwrap_or_default();
        let mut earned = sentence_badges(&own);
        if paragraph.sentences.start == index {
            if let Some(shared) = by_paragraph.get(&paragraph.id) {
                earned.extend(paragraph_badges(shared));
                own.extend(shared);
            }
        }
        let mark = |earned: &Earned<'_>| {
            let decision = earned.events[0].decision.as_ref().map(|d| d.id.clone());
            (sentence.id, earned.badge, decision)
        };
        let Some(chosen) = earned.into_iter().min_by_key(|e| {
            let place = PRECEDENCE
                .iter()
                .position(|b| *b == e.badge)
                .unwrap_or(PRECEDENCE.len());
            // Of several decisions, one that was not dismissed.
            (place, dismissals.contains_key(&mark(e)))
        }) else {
            continue;
        };
        let mark = mark(&chosen);
        let first: HashSet<&str> = chosen.events.iter().map(|e| e.id.as_str()).collect();
        let rest = own.iter().map(|e| e.id.as_str()).filter(|id| !first.contains(id));
        verdicts.push(Verdict {
            sentence: sentence.id,
            badge: chosen.badge,
            decision: mark.2.clone(),
            tentative: chosen.events.iter().any(|e| e.tentative),
            provisional: chosen.events.iter().any(|e| e.provisional),
            events: chosen
                .events
                .iter()
                .map(|e| e.id.clone())
                .chain(rest.map(str::to_string))
                .collect(),
            dismissed: dismissals
                .get(&mark)
                .map(|reason| Dismissal {
                    badge: chosen.badge,
                    reason: reason.clone(),
                }),
        });
    }
    verdicts
}

/// What the reader holds at `position`. `summaries` is their one-line takeaway
/// up to each paragraph's end, by paragraph index.
pub fn state_at(
    document: &Document,
    summaries: &HashMap<usize, String>,
    position: usize,
) -> Option<ReaderState> {
    let index = document
        .paragraphs
        .partition_point(|p| p.span.start <= position)
        .checked_sub(1)?;
    Some(ReaderState {
        paragraph: document.paragraphs[index].id,
        position,
        summary: summaries.get(&index).cloned(),
    })
}

/// What moves the line, and by how much. The one place its weights are set.
pub mod line_weights {
    use super::EventKind;

    /// What an event does to the reader where it happens.
    pub const EVENTS: &[(EventKind, f64)] = &[
        (EventKind::SurprisalSpike, -0.5),
        (EventKind::FlowBreak, -0.4),
        (EventKind::ThesisDrift, -0.4),
        (EventKind::MissingBreak, -0.25),
        (EventKind::Redundancy, -0.4),
        (EventKind::Filler, -0.3),
        (EventKind::PredictableRun, -0.2),
        (EventKind::Unsound, -0.3),
        (EventKind::EndingOffTopic, -0.5),
        (EventKind::EndingDisagrees, -0.6),
        (EventKind::ThesisJump, 0.6),
    ];
    /// How much of the last sentence's mood is left at the next.
    pub const CARRY: f64 = 0.6;
}

/// The line: how the reader is doing at each sentence, from -1 to 1.
pub fn line(document: &Document, events: &[ReaderEvent]) -> Vec<LinePoint> {
    let effect: HashMap<EventKind, f64> = line_weights::EVENTS.iter().copied().collect();
    let mut mood = 0.0;
    document
        .sentences
        .iter()
        .enumerate()
        .map(|(index, sentence)| {
            let paragraph = &document.paragraphs[sentence.paragraph];
            let here = events.iter().filter(|event| match event.sentence {
                Some(id) => id == sentence.id,
                None => {
                    event.paragraph == Some(paragraph.id) && paragraph.sentences.start == index
                }
            });
            let jolt: f64 = here
                .filter_map(|e| effect.get(&e.kind).map(|weight| weight * e.strength))
                .sum();
            mood = mood * line_weights::CARRY + jolt;
            LinePoint {
                sentence: sentence.id,
                value: mood.tanh(),
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::super::segment::IdSource;
    use super::*;

    fn document() -> Document {
        Document::parse(
            "First sentence here. Second one follows.\n\nA new paragraph opens. It goes on.\n\nThe end arrives.",
            None,
            &mut IdSource::default(),
        )
    }

    fn event(document: &Document, kind: EventKind, sentence: Option<usize>, paragraph: usize) -> ReaderEvent {
        let span = sentence.map_or(document.paragraphs[paragraph].span, |s| document.sentences[s].span);
        ReaderEvent {
            id: format!("{kind:?}-{sentence:?}-{paragraph}"),
            kind,
            span,
            sentence: sentence.map(|s| document.sentences[s].id),
            paragraph: Some(document.paragraphs[paragraph].id),
            tentative: false,
            provisional: false,
            strength: 0.8,
            support: Vec::new(),
            related: None,
            detail: None,
            decision: None,
        }
    }

    fn badges(document: &Document, events: &[ReaderEvent]) -> Vec<(u64, Badge)> {
        verdicts(document, events, &Dismissals::new())
            .iter()
            .map(|v| (v.sentence, v.badge))
            .collect()
    }

    #[test]
    fn drifting_makes_a_tangent_only_with_a_rough_transition() {
        let document = document();
        let mut events = vec![event(&document, EventKind::ThesisDrift, None, 1)];
        assert!(badges(&document, &events).is_empty());
        events.push(event(&document, EventKind::FlowBreak, None, 1));
        let first = document.sentences[2].id;
        assert_eq!(badges(&document, &events), [(first, Badge::Tangent)]);
    }

    #[test]
    fn the_worst_news_is_the_badge_and_the_rest_stay_in_the_verdict() {
        let document = document();
        let events = [
            event(&document, EventKind::Filler, Some(0), 0),
            event(&document, EventKind::SurprisalSpike, Some(0), 0),
        ];
        let dismissals =
            Dismissals::from([((document.sentences[0].id, Badge::Stumble, None), "a name".into())]);
        let found = verdicts(&document, &events, &dismissals);
        assert_eq!(found[0].badge, Badge::Stumble);
        assert_eq!(found[0].events, [events[1].id.clone(), events[0].id.clone()]);
        assert_eq!(found[0].dismissed.as_ref().unwrap().reason, "a name");
    }

    #[test]
    fn the_reader_holds_what_the_paragraph_at_the_place_left_them_with() {
        let document = document();
        let summaries = HashMap::from([(0, "Ferries stop.".to_string())]);
        let at = |position| state_at(&document, &summaries, position).unwrap();
        let early = at(document.sentences[1].span.end);
        assert_eq!(early.summary.as_deref(), Some("Ferries stop."));
        let late = at(document.len());
        assert_eq!((late.paragraph, late.summary), (document.paragraphs[2].id, None));
    }

    #[test]
    fn trouble_lowers_the_line_and_it_recovers() {
        let document = document();
        let events = [event(&document, EventKind::SurprisalSpike, Some(1), 0)];
        let points = line(&document, &events);
        assert_eq!(points.len(), document.sentences.len());
        assert_eq!(points[0].value, 0.0);
        assert!(points[1].value < -0.3);
        assert!(points[2].value > points[1].value && points[3].value > points[2].value);
    }

    #[test]
    fn a_missing_break_and_a_turning_point_are_shown_on_their_own() {
        let document = document();
        let events = [
            event(&document, EventKind::MissingBreak, Some(3), 1),
            event(&document, EventKind::ThesisJump, None, 1),
        ];
        assert_eq!(
            badges(&document, &events),
            [
                (document.sentences[2].id, Badge::TurningPoint),
                (document.sentences[3].id, Badge::BreakHere),
            ]
        );
    }
}
