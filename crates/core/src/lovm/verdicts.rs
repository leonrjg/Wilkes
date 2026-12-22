//! From events to what the writer sees: one badge per sentence, what the
//! reader holds at each paragraph's end, and the line across the piece.

use std::collections::{HashMap, HashSet};

use super::segment::Document;
use super::types::{
    Badge, Dismissal, EventKind, LinePoint, ReaderEvent, ReaderState, Span, Tier, Verdict,
};

/// Dismissed badges by sentence id, badge and, for one given for a decision,
/// which decision that is.
pub type Dismissals = HashMap<(u64, Badge, Option<String>), String>;

/// How surprising a sentence must be, as a share of the document's, for being
/// depended on to make it great.
const SURPRISING: f64 = 0.7;

/// The badges a sentence may earn, worst news first. A sentence gets one: what
/// stopped the reader matters more than what they enjoyed on the way.
const PRECEDENCE: [Badge; 24] = [
    Badge::Dangling,
    Badge::AgainstThesis,
    Badge::OffThesis,
    Badge::Tangent,
    Badge::Unprepared,
    Badge::WrongLink,
    Badge::SaidAlready,
    Badge::Stumble,
    Badge::Unsound,
    Badge::HangingClaim,
    Badge::Decision,
    Badge::MissingLink,
    Badge::BreakHere,
    Badge::EarlyBreak,
    Badge::Filler,
    Badge::TurningPoint,
    Badge::Brilliant,
    Badge::Great,
    Badge::PaysOff,
    Badge::SetsUp,
    Badge::VoiceShift,
    Badge::ToneMismatch,
    Badge::Hedged,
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
    let astray: Vec<&ReaderEvent> = [
        EventKind::ThesisDrift,
        EventKind::FlowBreak,
        EventKind::UnusedParagraph,
        EventKind::UnpreparedParagraph,
    ]
    .into_iter()
    .filter_map(|kind| find(events, kind))
    .collect();
    match astray.len() {
        3.. => earned.push(Earned {
            badge: Badge::OffThesis,
            events: astray,
        }),
        2 => earned.push(Earned {
            badge: Badge::Tangent,
            events: astray,
        }),
        1 if astray[0].kind == EventKind::UnpreparedParagraph => earned.push(Earned {
            badge: Badge::Unprepared,
            events: astray,
        }),
        _ => {}
    }
    for (kind, badge) in [
        (EventKind::AgainstThesis, Badge::AgainstThesis),
        (EventKind::UnexpectedBreak, Badge::EarlyBreak),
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

/// `depended` is the event saying the piece rests on this sentence's paragraph,
/// for the sentence it is put down to.
fn sentence_badges<'a>(
    events: &[&'a ReaderEvent],
    depended: Option<&'a ReaderEvent>,
    surprise: Option<f64>,
) -> Vec<Earned<'a>> {
    let mut earned = Vec::new();
    for (kind, badge) in [
        (EventKind::PredictableRun, Badge::Book),
        (EventKind::SurprisalSpike, Badge::Stumble),
        (EventKind::AmbiguousReference, Badge::Stumble),
        (EventKind::WrongLink, Badge::WrongLink),
        (EventKind::MissingLink, Badge::MissingLink),
        (EventKind::MissingBreak, Badge::BreakHere),
        (EventKind::Unsound, Badge::Unsound),
        (EventKind::PromiseOpened, Badge::SetsUp),
        (EventKind::PromiseDelivered, Badge::PaysOff),
        (EventKind::PromiseDangling, Badge::Dangling),
        (EventKind::Filler, Badge::Filler),
        (EventKind::ToneMismatch, Badge::ToneMismatch),
        (EventKind::Hedged, Badge::Hedged),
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
    // Doubt alone is the reader's; a claim only hangs when nothing the writer
    // has stands behind it.
    if let (Some(doubt), Some(uncovered)) = (
        find(events, EventKind::Doubt),
        find(events, EventKind::UncoveredClaim),
    ) {
        earned.push(Earned {
            badge: Badge::HangingClaim,
            events: vec![doubt, uncovered],
        });
    }
    if let (Some(depended), Some(surprise)) = (depended, surprise) {
        if surprise >= SURPRISING {
            let established = depended
                .support
                .iter()
                .filter(|s| s.agrees && s.tier == Tier::Established)
                .map(|s| s.source)
                .collect::<HashSet<_>>()
                .len();
            earned.push(Earned {
                // More than one established way of telling that the piece rests
                // on it.
                badge: if established > 1 {
                    Badge::Brilliant
                } else {
                    Badge::Great
                },
                events: vec![depended],
            });
        }
    }
    earned
}

/// One badge for each sentence that earned any.
///
/// `surprise` is each sentence's rank by how surprising it read, by sentence
/// index, where that was measured.
pub fn verdicts(
    document: &Document,
    events: &[ReaderEvent],
    surprise: &HashMap<usize, f64>,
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
        // What a paragraph is depended on for is put down to the sentence of it
        // the reader least saw coming.
        let striking = paragraph
            .sentences
            .clone()
            .filter(|s| surprise.contains_key(s))
            .max_by(|a, b| surprise[a].total_cmp(&surprise[b]));
        let depended = by_paragraph
            .get(&paragraph.id)
            .filter(|_| striking == Some(index))
            .and_then(|shared| find(shared, EventKind::DependedOn));
        if let Some(depended) = depended {
            own.push(depended);
        }
        let mut earned = sentence_badges(&own, depended, surprise.get(&index).copied());
        if paragraph.sentences.start == index {
            if let Some(shared) = by_paragraph.get(&paragraph.id) {
                earned.extend(paragraph_badges(shared));
                own.extend(shared.iter().filter(|e| depended.is_none_or(|d| d.id != e.id)));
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

/// Measures of the whole text at each paragraph's end.
#[derive(Clone, Debug, Default)]
pub struct Progress {
    /// By paragraph index: how well the reader could state the thesis, 0 to 1.
    pub thesis: HashMap<usize, f64>,
    /// By paragraph index: the reader's one-line takeaway up to here.
    pub summaries: HashMap<usize, String>,
    /// The audience the text so far reads as written for.
    pub audience: HashMap<usize, String>,
    /// The tone each paragraph reads as across fitted tone axes.
    pub tone: HashMap<usize, String>,
}

/// What the reader holds at `position`.
pub fn state_at(
    document: &Document,
    events: &[ReaderEvent],
    progress: &Progress,
    position: usize,
) -> Option<ReaderState> {
    let index = document
        .paragraphs
        .partition_point(|p| p.span.start <= position)
        .checked_sub(1)?;
    let met = |event: &&ReaderEvent| event.span.start <= position;
    let delivered: HashSet<Span> = events
        .iter()
        .filter(met)
        .filter(|e| e.kind == EventKind::PromiseDelivered)
        .filter_map(|e| e.related)
        .collect();
    let spans = |kind: EventKind| -> Vec<Span> {
        events
            .iter()
            .filter(met)
            .filter(|e| e.kind == kind)
            .map(|e| e.span)
            .collect()
    };
    let mut open = spans(EventKind::PromiseOpened);
    open.retain(|promise| !delivered.contains(promise));
    // The last measurement at or before this paragraph: it is what the reader
    // came here with.
    let latest =
        |values: &HashMap<usize, f64>| (0..=index).rev().find_map(|i| values.get(&i).copied());
    Some(ReaderState {
        paragraph: document.paragraphs[index].id,
        position,
        thesis: latest(&progress.thesis),
        summary: progress.summaries.get(&index).cloned(),
        open_promises: open,
        unresolved: spans(EventKind::AmbiguousReference),
        audience: (0..=index)
            .rev()
            .find_map(|i| progress.audience.get(&i).cloned()),
        tone: (0..=index)
            .rev()
            .find_map(|i| progress.tone.get(&i).cloned()),
    })
}

/// What moves the line, and by how much. The one place its weights are set.
pub mod line_weights {
    use super::EventKind;

    /// What an event does to the reader where it happens.
    pub const EVENTS: &[(EventKind, f64)] = &[
        (EventKind::SurprisalSpike, -0.5),
        (EventKind::AmbiguousReference, -0.5),
        (EventKind::FlowBreak, -0.4),
        (EventKind::ThesisDrift, -0.4),
        (EventKind::UnusedParagraph, -0.3),
        (EventKind::UnpreparedParagraph, -0.45),
        (EventKind::AgainstThesis, -0.55),
        (EventKind::WrongLink, -0.35),
        (EventKind::MissingLink, -0.25),
        (EventKind::MissingBreak, -0.25),
        (EventKind::UnexpectedBreak, -0.25),
        (EventKind::Redundancy, -0.4),
        (EventKind::Filler, -0.3),
        (EventKind::ToneMismatch, -0.2),
        (EventKind::PredictableRun, -0.2),
        (EventKind::Doubt, -0.3),
        (EventKind::Unsound, -0.3),
        (EventKind::PromiseDangling, -0.6),
        (EventKind::EndingOffTopic, -0.5),
        (EventKind::EndingDisagrees, -0.6),
        (EventKind::PromiseOpened, 0.2),
        (EventKind::PromiseDelivered, 0.4),
        (EventKind::ThesisJump, 0.6),
        (EventKind::DependedOn, 0.3),
    ];
    /// What each thing still unresolved costs, for as long as it is.
    pub const UNRESOLVED: f64 = -0.05;
    /// What knowing the thesis is worth.
    pub const THESIS: f64 = 0.4;
    /// How much of the last sentence's mood is left at the next.
    pub const CARRY: f64 = 0.6;
}

/// The line: how the reader is doing at each sentence, from -1 to 1.
pub fn line(document: &Document, events: &[ReaderEvent], progress: &Progress) -> Vec<LinePoint> {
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
            let held = state_at(document, events, progress, sentence.span.start);
            let standing = held.map_or(0.0, |state| {
                line_weights::UNRESOLVED * state.unresolved.len() as f64
                    + state.thesis.map_or(0.0, |t| line_weights::THESIS * t)
            });
            LinePoint {
                sentence: sentence.id,
                value: (mood + standing).tanh(),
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

    fn badges(document: &Document, events: &[ReaderEvent], surprise: &HashMap<usize, f64>) -> Vec<(u64, Badge)> {
        verdicts(document, events, surprise, &Dismissals::new())
            .iter()
            .map(|v| (v.sentence, v.badge))
            .collect()
    }

    #[test]
    fn two_of_three_signs_make_a_tangent_and_three_put_it_off_the_thesis() {
        let document = document();
        let none = HashMap::new();
        let mut events = vec![event(&document, EventKind::ThesisDrift, None, 1)];
        assert!(badges(&document, &events, &none).is_empty());
        events.push(event(&document, EventKind::FlowBreak, None, 1));
        let first = document.sentences[2].id;
        assert_eq!(badges(&document, &events, &none), [(first, Badge::Tangent)]);
        events.push(event(&document, EventKind::UnusedParagraph, None, 1));
        assert_eq!(badges(&document, &events, &none), [(first, Badge::OffThesis)]);
    }

    #[test]
    fn a_claim_hangs_only_when_doubted_and_uncovered() {
        let document = document();
        let none = HashMap::new();
        let doubt = event(&document, EventKind::Doubt, Some(1), 0);
        assert!(badges(&document, std::slice::from_ref(&doubt), &none).is_empty());
        let events = [doubt, event(&document, EventKind::UncoveredClaim, Some(1), 0)];
        assert_eq!(
            badges(&document, &events, &none),
            [(document.sentences[1].id, Badge::HangingClaim)]
        );
    }

    #[test]
    fn being_depended_on_is_great_only_when_it_was_also_surprising() {
        let document = document();
        let events = [event(&document, EventKind::DependedOn, None, 0)];
        assert!(badges(&document, &events, &HashMap::from([(0, 0.1), (1, 0.2)])).is_empty());
        assert_eq!(
            badges(&document, &events, &HashMap::from([(0, 0.8), (1, 0.9)])),
            [(document.sentences[1].id, Badge::Great)]
        );
    }

    #[test]
    fn the_worst_news_is_the_badge_and_the_rest_stay_in_the_verdict() {
        let document = document();
        let events = [
            event(&document, EventKind::Hedged, Some(0), 0),
            event(&document, EventKind::SurprisalSpike, Some(0), 0),
        ];
        let dismissals =
            Dismissals::from([((document.sentences[0].id, Badge::Stumble, None), "a name".into())]);
        let found = verdicts(&document, &events, &HashMap::new(), &dismissals);
        assert_eq!(found[0].badge, Badge::Stumble);
        assert_eq!(found[0].events, [events[1].id.clone(), events[0].id.clone()]);
        assert_eq!(found[0].dismissed.as_ref().unwrap().reason, "a name");
    }

    #[test]
    fn a_promise_is_held_until_it_is_delivered() {
        let document = document();
        let opened = event(&document, EventKind::PromiseOpened, Some(0), 0);
        let mut delivered = event(&document, EventKind::PromiseDelivered, Some(3), 1);
        delivered.related = Some(opened.span);
        let events = [opened.clone(), delivered];
        let progress = Progress {
            thesis: HashMap::from([(0, 0.25)]),
            ..Progress::default()
        };
        let early = state_at(&document, &events, &progress, document.sentences[1].span.end).unwrap();
        assert_eq!(early.open_promises, [opened.span]);
        assert_eq!(early.thesis, Some(0.25));
        let late = state_at(&document, &events, &progress, document.len()).unwrap();
        assert!(late.open_promises.is_empty());
        assert_eq!(late.paragraph, document.paragraphs[2].id);
    }

    #[test]
    fn trouble_lowers_the_line_and_it_recovers() {
        let document = document();
        let events = [event(&document, EventKind::SurprisalSpike, Some(1), 0)];
        let points = line(&document, &events, &Progress::default());
        assert_eq!(points.len(), document.sentences.len());
        assert_eq!(points[0].value, 0.0);
        assert!(points[1].value < -0.3);
        assert!(points[2].value > points[1].value && points[3].value > points[2].value);
    }

    #[test]
    fn addendum_2_events_surface_standalone_and_combine_with_drift() {
        let document = document();
        let none = HashMap::new();
        // Unprepared paragraph alone surfaces as Unprepared; combined with FlowBreak -> Tangent.
        let unprepared = event(&document, EventKind::UnpreparedParagraph, None, 1);
        assert_eq!(
            badges(&document, std::slice::from_ref(&unprepared), &none),
            [(document.sentences[2].id, Badge::Unprepared)]
        );
        let both = [unprepared, event(&document, EventKind::FlowBreak, None, 1)];
        assert_eq!(
            badges(&document, &both, &none),
            [(document.sentences[2].id, Badge::Tangent)]
        );
        // Stance, relation, and paragraph-break events surface directly.
        let events = [
            event(&document, EventKind::WrongLink, Some(1), 0),
            event(&document, EventKind::AgainstThesis, None, 1),
            event(&document, EventKind::MissingBreak, Some(3), 1),
            event(&document, EventKind::UnexpectedBreak, None, 2),
        ];
        assert_eq!(
            badges(&document, &events, &none),
            [
                (document.sentences[1].id, Badge::WrongLink),
                (document.sentences[2].id, Badge::AgainstThesis),
                (document.sentences[3].id, Badge::BreakHere),
                (document.sentences[4].id, Badge::EarlyBreak),
            ]
        );
    }
}
