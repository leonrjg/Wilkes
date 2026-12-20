//! Signals from reading the draft: how expected its words are, and how likely
//! the reader finds one continuation against another.

use super::super::planters::Plant;
use super::super::reference::LabelledSet;
use super::super::segment::{content_key, Document};
use super::super::types::{Cadence, EventKind, SignalUnit, Span};
use super::super::windows::{pack, sections};
use super::super::wording::{self, fill, Choice};
use super::{
    cosine, Need, Pass, Scored, Signal, Source, Trial, Unit, ALWAYS, AUDIENCE, CONTEXT_GAIN,
    PREDICTABLE, STANCE, THESIS,
};
use crate::generate::tasks::draft_review::rival_thesis;
use crate::read::{AttentionItem, ContinuationItem, ReaderOperation, TokenLogprob};

const READS: Need = Need::Reader(ReaderOperation::TokenLogprobs);
const CONTINUES: Need = Need::Reader(ReaderOperation::Continuations);

/// A probability has to favour the claim before it says anything.
const LIKELIER: f64 = 0.5;

pub(super) const SIGNALS: &[Signal] = &[
    Signal {
        id: PREDICTABLE,
        claim: "This sentence is what anyone would write here",
        unit: SignalUnit::Sentence,
        cadence: Cadence::Keystroke,
        needs: &[READS],
        source: Source::Probabilities,
        // Feeds the Predictability lens, the Surprise profile, and Great/Brilliant
        // surprise ranking rather than emitting noisy inline `Book` badges.
        event: None,
        floor: ALWAYS,
        // A sentence that says again what was just said is the one thing
        // planted here that a reader sees coming.
        trial: Trial::Planted(&[Plant::Restatement]),
        compute: predictable,
    },
    Signal {
        id: "predictability.spike",
        claim: "These words trip the reader",
        unit: SignalUnit::Token,
        cadence: Cadence::Keystroke,
        needs: &[READS],
        source: Source::Probabilities,
        event: Some(EventKind::SurprisalSpike),
        floor: ALWAYS,
        trial: Trial::Planted(&[Plant::SwappedWords]),
        compute: spikes,
    },
    Signal {
        id: "predictability.confident_miss",
        claim: "The reader strongly expected another word here",
        unit: SignalUnit::Token,
        cadence: Cadence::Keystroke,
        needs: &[READS],
        source: Source::Probabilities,
        event: Some(EventKind::SurprisalSpike),
        floor: ALWAYS,
        trial: Trial::Planted(&[Plant::SwappedWords]),
        compute: confident_miss,
    },
    Signal {
        id: CONTEXT_GAIN,
        claim: "The text before this paragraph does not prepare the reader for it",
        unit: SignalUnit::Paragraph,
        cadence: Cadence::Pause,
        needs: &[READS, CONTINUES],
        source: Source::Probabilities,
        event: Some(EventKind::UnpreparedParagraph),
        floor: ALWAYS,
        trial: Trial::Planted(&[Plant::Unrelated, Plant::Tangent]),
        compute: context_gain,
    },
    Signal {
        id: "paragraph_break.missing",
        claim: "The reader expected a paragraph break before this sentence",
        unit: SignalUnit::Sentence,
        cadence: Cadence::Pause,
        needs: &[CONTINUES],
        source: Source::Continuations,
        event: Some(EventKind::MissingBreak),
        floor: LIKELIER,
        trial: Trial::Planted(&[Plant::MergedParagraphs]),
        compute: missing_break,
    },
    Signal {
        id: "paragraph_break.unexpected",
        claim: "This paragraph break arrives earlier than the reader expected",
        unit: SignalUnit::Paragraph,
        cadence: Cadence::Pause,
        needs: &[CONTINUES],
        source: Source::Continuations,
        event: Some(EventKind::UnexpectedBreak),
        floor: LIKELIER,
        trial: Trial::Planted(&[Plant::SplitParagraph]),
        compute: unexpected_break,
    },
    Signal {
        id: "relation.wrong_link",
        claim: "The connective here pulls against how these sentences relate",
        unit: SignalUnit::Sentence,
        cadence: Cadence::Pause,
        needs: &[CONTINUES],
        source: Source::Continuations,
        event: Some(EventKind::WrongLink),
        floor: 0.0,
        trial: Trial::Labelled(LabelledSet::RelationsWrong),
        compute: wrong_link,
    },
    Signal {
        id: "relation.missing_link",
        claim: "This sentence contrasts with the one before without a transition word",
        unit: SignalUnit::Sentence,
        cadence: Cadence::Pause,
        needs: &[CONTINUES],
        source: Source::Continuations,
        event: Some(EventKind::MissingLink),
        floor: 0.0,
        trial: Trial::Labelled(LabelledSet::RelationsMissing),
        compute: missing_link,
    },
    Signal {
        id: STANCE,
        claim: "This paragraph reads as arguing against the thesis",
        unit: SignalUnit::Paragraph,
        cadence: Cadence::Pause,
        needs: &[CONTINUES, Need::Thesis],
        source: Source::Continuations,
        event: Some(EventKind::AgainstThesis),
        floor: 0.0,
        trial: Trial::Labelled(LabelledSet::Stance),
        compute: stance_connective,
    },
    Signal {
        id: "redundancy.probability",
        claim: "What came before gives this paragraph away",
        unit: SignalUnit::Paragraph,
        cadence: Cadence::Idle,
        needs: &[READS, CONTINUES],
        source: Source::Probabilities,
        event: Some(EventKind::Redundancy),
        floor: ALWAYS,
        trial: Trial::Planted(&[Plant::Paraphrase]),
        compute: given_away,
    },
    Signal {
        id: "promise.opened",
        claim: "The reader is now waiting for something promised here",
        unit: SignalUnit::Sentence,
        cadence: Cadence::Pause,
        needs: &[CONTINUES],
        source: Source::Continuations,
        event: Some(EventKind::PromiseOpened),
        floor: LIKELIER,
        trial: Trial::Planted(&[Plant::TruncatedEnumeration]),
        compute: opened,
    },
    Signal {
        id: "promise.delivered",
        claim: "This sentence completes something promised earlier",
        unit: SignalUnit::Sentence,
        cadence: Cadence::Pause,
        needs: &[CONTINUES],
        source: Source::Continuations,
        event: Some(EventKind::PromiseDelivered),
        floor: LIKELIER,
        trial: Trial::Labelled(LabelledSet::Promises),
        compute: delivered,
    },
    Signal {
        id: "promise.dangling",
        claim: "What is promised here is still open when the conclusion starts",
        unit: SignalUnit::Sentence,
        cadence: Cadence::Pause,
        needs: &[CONTINUES],
        source: Source::Continuations,
        event: Some(EventKind::PromiseDangling),
        floor: LIKELIER,
        trial: Trial::Planted(&[Plant::TruncatedEnumeration]),
        compute: dangling,
    },
    Signal {
        id: "reference.continuation",
        claim: "This pronoun could stand for more than one thing",
        unit: SignalUnit::Sentence,
        cadence: Cadence::Pause,
        needs: &[CONTINUES],
        source: Source::Continuations,
        event: Some(EventKind::AmbiguousReference),
        floor: ALWAYS,
        trial: Trial::Labelled(LabelledSet::References),
        compute: ambiguous,
    },
    Signal {
        id: "reference.attention",
        claim: "The reader looks back to more than one thing from this pronoun",
        unit: SignalUnit::Sentence,
        cadence: Cadence::Idle,
        needs: &[Need::Reader(ReaderOperation::Attention)],
        source: Source::Attention,
        event: Some(EventKind::AmbiguousReference),
        floor: ALWAYS,
        trial: Trial::Labelled(LabelledSet::References),
        compute: divided_attention,
    },
    Signal {
        id: AUDIENCE,
        claim: "The text reads as written for experts",
        unit: SignalUnit::Paragraph,
        cadence: Cadence::Pause,
        needs: &[CONTINUES],
        source: Source::Continuations,
        event: None,
        floor: ALWAYS,
        trial: Trial::Labelled(LabelledSet::Audiences),
        compute: audience,
    },
    Signal {
        id: THESIS,
        claim: "The reader could state the thesis by here",
        unit: SignalUnit::Paragraph,
        cadence: Cadence::Pause,
        needs: &[CONTINUES, Need::Thesis],
        source: Source::Continuations,
        event: None,
        floor: ALWAYS,
        trial: Trial::Labelled(LabelledSet::ThesisStatements),
        compute: thesis_likelihood,
    },
    Signal {
        id: "thesis.jump",
        claim: "The thesis becomes clear in this paragraph",
        unit: SignalUnit::Paragraph,
        cadence: Cadence::Pause,
        needs: &[CONTINUES, Need::Thesis],
        source: Source::Continuations,
        event: Some(EventKind::ThesisJump),
        floor: 0.0,
        trial: Trial::Labelled(LabelledSet::ThesisStatements),
        compute: thesis_jump,
    },
    // Three ways of putting "this paragraph leads away from the thesis" to a
    // reader. Which of them works is for validation to say, reader by reader.
    Signal {
        id: "thesis.drop.rivals",
        claim: "After this paragraph other theses on the subject gain on this one",
        unit: SignalUnit::Paragraph,
        cadence: Cadence::Idle,
        needs: &[CONTINUES, Need::Generator, Need::Thesis],
        source: Source::Continuations,
        event: Some(EventKind::ThesisDrift),
        floor: 0.0,
        trial: Trial::Planted(&[Plant::Unrelated, Plant::Tangent]),
        compute: dropped_against_rivals,
    },
    Signal {
        id: "thesis.drop.sentences",
        claim: "Through this paragraph the thesis is harder to state",
        unit: SignalUnit::Paragraph,
        cadence: Cadence::Idle,
        needs: &[CONTINUES, Need::Thesis],
        source: Source::Continuations,
        event: Some(EventKind::ThesisDrift),
        floor: 0.0,
        trial: Trial::Planted(&[Plant::Unrelated, Plant::Tangent]),
        compute: dropped_by_sentence,
    },
    Signal {
        id: "thesis.drop.summary",
        claim: "After this paragraph the reader sums the piece up further from the thesis",
        unit: SignalUnit::Paragraph,
        cadence: Cadence::Idle,
        needs: &[READS, Need::Embedder, Need::Thesis],
        source: Source::Continuations,
        event: Some(EventKind::ThesisDrift),
        floor: 0.0,
        trial: Trial::Planted(&[Plant::Unrelated, Plant::Tangent]),
        compute: dropped_in_summary,
    },
    Signal {
        id: "unused.attention",
        claim: "The conclusion does not look back to this paragraph",
        unit: SignalUnit::Paragraph,
        cadence: Cadence::Idle,
        needs: &[Need::Reader(ReaderOperation::Attention)],
        source: Source::Attention,
        event: Some(EventKind::UnusedParagraph),
        floor: ALWAYS,
        trial: Trial::Planted(&[Plant::Unrelated, Plant::Tangent]),
        compute: |pass| Ok(negated(attended(pass)?)),
    },
    Signal {
        id: "unused.removal",
        claim: "The conclusion follows as well without this paragraph",
        unit: SignalUnit::Paragraph,
        cadence: Cadence::Idle,
        needs: &[CONTINUES],
        source: Source::Continuations,
        event: Some(EventKind::UnusedParagraph),
        floor: ALWAYS,
        trial: Trial::Planted(&[Plant::Unrelated, Plant::Tangent]),
        compute: |pass| Ok(negated(removed(pass)?)),
    },
    Signal {
        id: "dependency.attention",
        claim: "The conclusion looks back to this paragraph",
        unit: SignalUnit::Paragraph,
        cadence: Cadence::Idle,
        needs: &[Need::Reader(ReaderOperation::Attention)],
        source: Source::Attention,
        event: Some(EventKind::DependedOn),
        floor: ALWAYS,
        trial: Trial::Shuns(&[Plant::Unrelated, Plant::Tangent]),
        compute: attended,
    },
    Signal {
        id: "dependency.removal",
        claim: "The conclusion is harder to reach without this paragraph",
        unit: SignalUnit::Paragraph,
        cadence: Cadence::Idle,
        needs: &[CONTINUES],
        source: Source::Continuations,
        event: Some(EventKind::DependedOn),
        floor: 0.0,
        trial: Trial::Shuns(&[Plant::Unrelated, Plant::Tangent]),
        compute: removed,
    },
    Signal {
        id: "dependency.attribution",
        claim: "This paragraph makes the conclusion likelier",
        unit: SignalUnit::Paragraph,
        cadence: Cadence::Idle,
        needs: &[Need::Reader(ReaderOperation::Attribution)],
        source: Source::Attribution,
        event: Some(EventKind::DependedOn),
        floor: 0.0,
        trial: Trial::Shuns(&[Plant::Unrelated, Plant::Tangent]),
        compute: attributed,
    },
];

fn negated(scores: Vec<Scored>) -> Vec<Scored> {
    scores
        .into_iter()
        .map(|scored| Scored {
            score: -scored.score,
            ..scored
        })
        .collect()
}

// ── Token probabilities ──────────────────────────────────────────────────────

/// The tokens of each span, given both in document order.
fn tokens_in(tokens: &[TokenLogprob], span: Span) -> &[TokenLogprob] {
    let first = tokens.partition_point(|t| t.end <= span.start);
    let last = tokens.partition_point(|t| t.start < span.end);
    &tokens[first.min(last)..last]
}

fn mean_logprob(tokens: &[TokenLogprob]) -> Option<f64> {
    (!tokens.is_empty())
        .then(|| tokens.iter().map(|t| t.logprob).sum::<f64>() / tokens.len() as f64)
}

fn predictable(pass: &Pass<'_>) -> anyhow::Result<Vec<Scored>> {
    let tokens = pass.tokens()?;
    Ok(pass
        .document
        .sentences
        .iter()
        .enumerate()
        .filter_map(|(i, sentence)| {
            mean_logprob(tokens_in(&tokens, sentence.span))
                .map(|mean| Scored::new(Unit::Sentence(i), mean))
        })
        .collect())
}

/// Tokens a stumble is felt over. A rare name surprises for one token; a broken
/// construction goes on surprising.
const STUMBLE_TOKENS: usize = 3;

fn spikes(pass: &Pass<'_>) -> anyhow::Result<Vec<Scored>> {
    let tokens = pass.tokens()?;
    Ok(pass
        .document
        .sentences
        .iter()
        .enumerate()
        .filter_map(|(i, sentence)| {
            let own = tokens_in(&tokens, sentence.span);
            let worst = own
                .windows(STUMBLE_TOKENS.min(own.len()).max(1))
                .max_by(|a, b| {
                    let surprise = |w: &[TokenLogprob]| -w.iter().map(|t| t.logprob).sum::<f64>();
                    surprise(a).total_cmp(&surprise(b))
                })?;
            let span = Span::new(
                worst.first()?.start.max(sentence.span.start),
                worst.last()?.end.min(sentence.span.end),
            );
            let tripped = worst
                .iter()
                .min_by(|a, b| a.logprob.total_cmp(&b.logprob))?;
            let expected: Vec<&str> = tripped
                .alternatives
                .iter()
                .map(|a| a.text.trim())
                .filter(|text| !text.is_empty())
                .collect();
            let mut scored = Scored::new(Unit::Sentence(i), -mean_logprob(worst)?).at(span);
            if !expected.is_empty() {
                scored = scored.detail(format!("expected: {}", expected.join(", ")));
            }
            Some(scored)
        })
        .collect())
}

/// Surprisal weighted against entropy: high when the reader was confident of
/// another word (a slip or wrong word), low on rare names or numbers where the
/// distribution is wide.
fn confident_miss(pass: &Pass<'_>) -> anyhow::Result<Vec<Scored>> {
    let tokens = pass.tokens()?;
    if !tokens.iter().any(|t| t.entropy.is_some()) {
        return Ok(Vec::new());
    }
    Ok(pass
        .document
        .sentences
        .iter()
        .enumerate()
        .filter_map(|(i, sentence)| {
            let own = tokens_in(&tokens, sentence.span);
            let miss = |t: &TokenLogprob| {
                let entropy = t.entropy?;
                Some(-t.logprob / (entropy.max(0.0) + 0.5))
            };
            let (tripped, score) = own
                .iter()
                .filter_map(|t| Some((t, miss(t)?)))
                .max_by(|a, b| a.1.total_cmp(&b.1))?;
            let span = Span::new(
                tripped.start.max(sentence.span.start),
                tripped.end.min(sentence.span.end),
            );
            let expected: Vec<&str> = tripped
                .alternatives
                .iter()
                .map(|a| a.text.trim())
                .filter(|text| !text.is_empty())
                .collect();
            let mut scored = Scored::new(Unit::Sentence(i), score).at(span);
            if !expected.is_empty() {
                scored = scored.detail(format!("expected: {}", expected.join(", ")));
            }
            Some(scored)
        })
        .collect())
}

/// Compare the in-place token mean with the same paragraph as a continuation
/// of the empty context. The latter needs neither alternatives nor entropy.
fn paragraph_gain(pass: &Pass<'_>, skip: usize) -> anyhow::Result<Vec<Scored>> {
    let tokens = pass.tokens()?;
    let mut here = Vec::new();
    let mut questions = Vec::new();
    for (i, paragraph) in pass.document.paragraphs.iter().enumerate().skip(skip) {
        if let Some(mean) = mean_logprob(tokens_in(&tokens, paragraph.span)) {
            here.push((i, mean));
            questions.push((String::new(), paragraph.text.clone()));
        }
    }
    Ok(here
        .into_iter()
        .zip(likelihood_batch(pass, questions)?)
        .map(|((i, mean), alone)| Scored::new(Unit::Paragraph(i), mean - alone))
        .collect())
}

fn context_gain(pass: &Pass<'_>) -> anyhow::Result<Vec<Scored>> {
    Ok(negated(paragraph_gain(pass, 1)?))
}

fn given_away(pass: &Pass<'_>) -> anyhow::Result<Vec<Scored>> {
    paragraph_gain(pass, 2)
}

// ── Paragraph breaks ─────────────────────────────────────────────────────────

/// Ask at the selected boundaries in document order so the reader can reuse prefixes.
fn break_scores(
    pass: &Pass<'_>,
    boundaries: impl Iterator<Item = (Unit, usize)>,
) -> anyhow::Result<Vec<Scored>> {
    let (units, ends): (Vec<_>, Vec<_>) = boundaries.unzip();
    let probabilities = choices_at(pass, &wording::PARAGRAPH_BREAK, &ends)?;
    Ok(units
        .into_iter()
        .zip(probabilities)
        .map(|(unit, p)| {
            Scored::new(
                unit,
                if matches!(unit, Unit::Paragraph(_)) {
                    1.0 - p
                } else {
                    p
                },
            )
        })
        .collect())
}

fn missing_break(pass: &Pass<'_>) -> anyhow::Result<Vec<Scored>> {
    break_scores(
        pass,
        pass.document
            .sentences
            .windows(2)
            .enumerate()
            .filter_map(|(i, pair)| {
                (pair[0].paragraph == pair[1].paragraph)
                    .then_some((Unit::Sentence(i + 1), pair[0].span.end))
            }),
    )
}

fn unexpected_break(pass: &Pass<'_>) -> anyhow::Result<Vec<Scored>> {
    break_scores(
        pass,
        pass.document
            .paragraphs
            .windows(2)
            .enumerate()
            .map(|(i, pair)| (Unit::Paragraph(i + 1), pair[0].span.end)),
    )
}

// ── Discourse relations ──────────────────────────────────────────────────────

/// Connective log-likelihoods for one consecutive within-paragraph sentence pair.
struct ScoredPair {
    sentence: usize,
    written: Option<(wording::Relation, String)>,
    scores: [f64; 4],
}

/// Score each consecutive within-paragraph sentence pair under the four
/// canonical connectives, centring per connective across the document (or
/// subtracting connective-only priors when a document has fewer than four pairs).
fn relation_pairs(pass: &Pass<'_>) -> anyhow::Result<Vec<ScoredPair>> {
    let document = pass.document;
    let mut pairs = Vec::new();
    let mut questions = Vec::new();
    let mut candidates = Vec::new();
    for i in 1..document.sentences.len() {
        let prev = &document.sentences[i - 1];
        let curr = &document.sentences[i];
        if prev.paragraph != curr.paragraph {
            continue;
        }
        let (written, bare) = match wording::strip_leading_connective(&curr.text) {
            Some((rel, marker, rest)) => (Some((rel, marker.to_string())), rest.to_string()),
            None => (None, curr.text.clone()),
        };
        let candidate = format!(" {bare}");
        for relation in wording::Relation::ALL {
            questions.push((
                format!("{} {}", prev.text, relation.connective()),
                candidate.clone(),
            ));
        }
        candidates.push(candidate);
        pairs.push(ScoredPair {
            sentence: i,
            written,
            scores: [0.0; 4],
        });
    }
    // Short texts use connective-only priors in place of document means.
    if pairs.len() < 4 {
        for candidate in candidates {
            for relation in wording::Relation::ALL {
                questions.push((relation.connective().to_string(), candidate.clone()));
            }
        }
    }
    let values = likelihood_batch(pass, questions)?;
    let (raw, priors) = values.split_at(pairs.len() * 4);
    let mut means = [0.0; 4];
    if pairs.len() >= 4 {
        for row in raw.chunks_exact(4) {
            for c in 0..4 {
                means[c] += row[c] / pairs.len() as f64;
            }
        }
    }
    for (i, pair) in pairs.iter_mut().enumerate() {
        for c in 0..4 {
            let at = i * 4 + c;
            pair.scores[c] = raw[at]
                - if priors.is_empty() {
                    means[c]
                } else {
                    priors[at]
                };
        }
    }
    Ok(pairs)
}

fn wrong_link(pass: &Pass<'_>) -> anyhow::Result<Vec<Scored>> {
    let pairs = relation_pairs(pass)?;
    let mut scores = Vec::new();
    for pair in pairs {
        let Some((written, marker)) = pair.written else {
            continue;
        };
        let written_idx = wording::Relation::ALL
            .iter()
            .position(|&r| r == written)
            .unwrap_or(0);
        let written_score = pair.scores[written_idx];
        let Some((best_idx, best_score)) = pair
            .scores
            .iter()
            .enumerate()
            .filter(|&(idx, _)| idx != written_idx)
            .max_by(|a, b| a.1.total_cmp(b.1))
        else {
            continue;
        };
        let best = wording::Relation::ALL[best_idx];
        let sentence = &pass.document.sentences[pair.sentence];
        let marker_chars = marker.chars().count();
        let span = Span::new(
            sentence.span.start,
            (sentence.span.start + marker_chars).min(sentence.span.end),
        );
        scores.push(
            Scored::new(Unit::Sentence(pair.sentence), best_score - written_score)
                .at(span)
                .detail(format!(
                    "written \"{marker}\" ({}), reads more like {} (\"{}\")",
                    written.label(),
                    best.label(),
                    best.connective()
                )),
        );
    }
    Ok(scores)
}

fn missing_link(pass: &Pass<'_>) -> anyhow::Result<Vec<Scored>> {
    let pairs = relation_pairs(pass)?;
    let mut scores = Vec::new();
    for pair in pairs {
        if pair.written.is_some() {
            continue;
        }
        // Index 0 is `Relation::Contrast` ("However,").
        let contrast = pair.scores[0];
        let best_other = pair.scores[1..]
            .iter()
            .copied()
            .fold(f64::NEG_INFINITY, f64::max);
        scores.push(
            Scored::new(Unit::Sentence(pair.sentence), contrast - best_other)
                .detail("reads as a contrast (\"However,\")"),
        );
    }
    Ok(scores)
}

// ── Connective stance ────────────────────────────────────────────────────────

/// Combine forward and backward connective likelihoods. Positive means opposition.
fn stance_connective(pass: &Pass<'_>) -> anyhow::Result<Vec<Scored>> {
    let thesis = pass.brief.thesis.trim();
    let mut questions = Vec::new();
    for paragraph in &pass.document.paragraphs {
        let passage = paragraph.text.trim();
        for frame in [wording::STANCE_THEREFORE, wording::STANCE_HOWEVER] {
            questions.push((fill(frame, &[("text", passage)]), format!(" {thesis}")));
        }
        for frame in [wording::STANCE_RIGHT, wording::STANCE_WRONG] {
            questions.push((fill(frame, &[("thesis", thesis)]), format!(" {passage}")));
        }
    }
    Ok(likelihood_batch(pass, questions)?
        .chunks_exact(4)
        .enumerate()
        .map(|(i, row)| Scored::new(Unit::Paragraph(i), -((row[0] - row[1]) + (row[2] - row[3]))))
        .collect())
}

// ── Continuations ────────────────────────────────────────────────────────────

/// The draft up to `end`, as much of it as the reader holds beside a frame:
/// the opening and what comes last when it does not all fit.
fn text_to(pass: &Pass<'_>, end: usize) -> anyhow::Result<String> {
    /// Room left for the frame and its candidates.
    const FRAME: usize = 1_500;
    let budget = pass.budget()?.saturating_sub(FRAME).max(FRAME);
    let document = pass.document;
    if end <= budget {
        return Ok(document.slice(Span::new(0, end)).to_string());
    }
    let opening = document.paragraphs.first().map_or("", |p| p.text.as_str());
    let opening = crate::generate::truncate_chars(opening, budget / 3);
    let rest = budget - opening.chars().count();
    Ok(format!(
        "{opening}\n\n{}",
        document.slice(Span::new(end - rest, end))
    ))
}

/// Bound each request even for a long draft. The worker packs short contexts
/// by token count and reads long ones in order from its prefix checkpoints.
const CONTEXTS_PER_REQUEST: usize = 16;

fn choices_at(pass: &Pass<'_>, choice: &Choice, ends: &[usize]) -> anyhow::Result<Vec<f64>> {
    let mut scores = Vec::new();
    for batch in ends.chunks(CONTEXTS_PER_REQUEST) {
        pass.check()?;
        let contexts = batch
            .iter()
            .map(|&end| Ok(fill(choice.frame, &[("text", &text_to(pass, end)?)])))
            .collect::<anyhow::Result<Vec<_>>>()?;
        scores.extend(chances(pass, choice, contexts)?);
    }
    Ok(scores)
}

fn chances(pass: &Pass<'_>, choice: &Choice, frames: Vec<String>) -> anyhow::Result<Vec<f64>> {
    let reader = pass.reader()?;
    let model = reader.identity().id();
    let contexts: Vec<_> = frames
        .into_iter()
        .map(|frame| format!("{}{frame}", choice.examples))
        .collect();
    let keys: Vec<_> = contexts
        .iter()
        .map(|context| format!("choice:{model}:{}:{}", choice.first, content_key(context)))
        .collect();
    pass.numbers(&keys, |missing| {
        let items = missing
            .iter()
            .map(|&i| ContinuationItem {
                context: contexts[i].clone(),
                candidates: vec![choice.first.to_string(), choice.second.to_string()],
            })
            .collect();
        Ok(reader
            .continuations(items, pass.cancel)?
            .iter()
            .map(|row| 1.0 / (1.0 + (row[1].logprob - row[0].logprob).exp()))
            .collect())
    })
}

/// Mean log-probability per token, in question order. Adjacent candidates
/// sharing a context stay together even when some scores are already cached.
fn likelihood_batch(pass: &Pass<'_>, questions: Vec<(String, String)>) -> anyhow::Result<Vec<f64>> {
    if questions.is_empty() {
        return Ok(Vec::new());
    }
    let reader = pass.reader()?;
    let model = reader.identity().id();
    let keys: Vec<_> = questions
        .iter()
        .map(|(context, candidate)| {
            format!(
                "likelihood:{model}:{}:{}",
                content_key(context),
                content_key(candidate)
            )
        })
        .collect();
    pass.numbers(&keys, |missing| {
        let mut items: Vec<ContinuationItem> = Vec::new();
        for &i in missing {
            let (context, candidate) = &questions[i];
            if let Some(last) = items
                .last_mut()
                .filter(|item| !context.is_empty() && item.context == *context)
            {
                last.candidates.push(candidate.clone());
            } else {
                items.push(ContinuationItem {
                    context: context.clone(),
                    candidates: vec![candidate.clone()],
                });
            }
        }
        let mut scores = Vec::with_capacity(missing.len());
        for batch in items.chunks(CONTEXTS_PER_REQUEST) {
            pass.check()?;
            for scored in reader
                .continuations(batch.to_vec(), pass.cancel)?
                .into_iter()
                .flatten()
            {
                anyhow::ensure!(scored.tokens > 0, "The reader scored an empty continuation");
                scores.push(scored.logprob / scored.tokens as f64);
            }
        }
        Ok(scores)
    })
}

fn likelihood(pass: &Pass<'_>, context: String, candidate: &str) -> anyhow::Result<f64> {
    Ok(likelihood_batch(pass, vec![(context, candidate.to_string())])?[0])
}

/// Words that count what a sentence announces.
const COUNTS: &[&str] = &[
    "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "several", "both",
    "few", "multiple", "couple", "pair", "2", "3", "4", "5", "6", "7", "8", "9", "10",
];

/// Time, distance, weight, and currency plurals that look like counts ("ten
/// winters", "three weeks", "five miles") without announcing an enumeration.
const MEASURE_UNITS: &[&str] = &[
    "years",
    "months",
    "weeks",
    "days",
    "hours",
    "minutes",
    "seconds",
    "winters",
    "summers",
    "springs",
    "autumns",
    "decades",
    "centuries",
    "miles",
    "kilometers",
    "kilometres",
    "meters",
    "metres",
    "feet",
    "inches",
    "pounds",
    "kilograms",
    "tons",
    "dollars",
    "euros",
    "cents",
    "percent",
];

/// Single words that announce a multi-part setup without a separate count.
const FOLD_WORDS: &[&str] = &["twofold", "threefold", "fourfold", "following"];

/// Phrases that open a forward promise without counting items.
const SETUP_PHRASES: &[&str] = &[
    "here is why",
    "here are",
    "let us look",
    "let's look",
    "let's examine",
    "we will see",
    "we'll see",
    "i will show",
    "i'll show",
    "i will return",
    "i'll return",
    "this raises",
    "the question is",
];

/// Whether a sentence announces something the reader will wait for: a count
/// followed by a non-measure plural, a colon setup, a fold word ("twofold"),
/// or a forward-promise phrase. Only these are put to the reader, which
/// decides; a sentence passed over here is never called a promise.
fn announces(document: &Document, sentence: usize) -> bool {
    let text = document.sentences[sentence].text.trim();
    if text.ends_with(':') {
        return true;
    }
    let lower = text.to_lowercase();
    if SETUP_PHRASES.iter().any(|phrase| lower.contains(phrase)) {
        return true;
    }
    let words = document.words(document.sentences[sentence].span);
    if words
        .iter()
        .any(|w| FOLD_WORDS.contains(&w.text.to_lowercase().as_str()))
    {
        return true;
    }
    words.iter().enumerate().any(|(at, word)| {
        COUNTS.contains(&word.text.to_lowercase().as_str())
            && words[at + 1..].iter().take(3).any(|next| {
                let next_lower = next.text.to_lowercase();
                next.text.chars().count() > 3
                    && (next_lower.ends_with('s')
                        || matches!(next_lower.as_str(), "criteria" | "phenomena"))
                    && !MEASURE_UNITS.contains(&next_lower.as_str())
            })
    })
}

/// Places after a promise where the reader is asked whether it is kept: every
/// sentence of its paragraph and the next, then the end of each paragraph.
fn checkpoints(document: &Document, promise: usize) -> Vec<usize> {
    let home = document.sentences[promise].paragraph;
    let mut places = Vec::new();
    for (index, paragraph) in document.paragraphs.iter().enumerate().skip(home) {
        if document.is_conclusion(index) && index > home {
            break;
        }
        if index <= home + 1 {
            places.extend(paragraph.sentences.clone().filter(|s| *s > promise));
        } else {
            places.push(paragraph.sentences.end - 1);
        }
    }
    places
}

/// Query only the current checkpoint for each active promise.
fn openness(pass: &Pass<'_>, pairs: &[(usize, usize)]) -> anyhow::Result<Vec<f64>> {
    let sentences = &pass.document.sentences;
    let mut scores = Vec::with_capacity(pairs.len());
    for batch in pairs.chunks(CONTEXTS_PER_REQUEST) {
        pass.check()?;
        let budget = pass.budget()? / 2;
        let frames = batch
            .iter()
            .map(|&(promise, until)| {
                let from = sentences[promise].span.start;
                let end = sentences[until].span.end.min(from + budget);
                fill(
                    wording::PROMISE.frame,
                    &[
                        ("text", pass.document.slice(Span::new(from, end))),
                        ("promise", &sentences[promise].text),
                    ],
                )
            })
            .collect();
        scores.extend(chances(pass, &wording::PROMISE, frames)?);
    }
    Ok(scores)
}

fn promises(pass: &Pass<'_>, final_check: bool) -> anyhow::Result<Vec<Scored>> {
    let document = pass.document;
    // Sentences without an announcement or a later checkpoint do not fire.
    let mut scores: Vec<_> = (0..document.sentences.len())
        .map(|i| Scored::new(Unit::Sentence(i), 0.0))
        .collect();
    let pairs: Vec<_> = (0..scores.len())
        .filter(|&i| announces(document, i))
        .filter_map(|i| {
            let until = if final_check {
                *checkpoints(document, i).last()?
            } else {
                i
            };
            Some((i, until))
        })
        .collect();
    for (&(i, _), score) in pairs.iter().zip(openness(pass, &pairs)?) {
        scores[i].score = score;
    }
    Ok(scores)
}

fn opened(pass: &Pass<'_>) -> anyhow::Result<Vec<Scored>> {
    promises(pass, false)
}

fn dangling(pass: &Pass<'_>) -> anyhow::Result<Vec<Scored>> {
    let last = pass.document.paragraphs.len().saturating_sub(1);
    if !pass.document.is_conclusion(last) {
        return Ok(Vec::new());
    }
    promises(pass, true)
}

fn delivered(pass: &Pass<'_>) -> anyhow::Result<Vec<Scored>> {
    let document = pass.document;
    let mut active: Vec<_> = opened(pass)?
        .into_iter()
        .enumerate()
        .filter(|(_, score)| score.score > LIKELIER)
        .map(|(i, _)| (i, checkpoints(document, i).into_iter()))
        .collect();
    let mut found = Vec::new();
    while !active.is_empty() {
        let mut pairs = Vec::new();
        active.retain_mut(|(promise, places)| {
            if let Some(place) = places.next() {
                pairs.push((*promise, place));
                true
            } else {
                false
            }
        });
        let levels = openness(pass, &pairs)?;
        active = active
            .into_iter()
            .zip(pairs)
            .zip(levels)
            .filter_map(|((pending, (promise, place)), open)| {
                if open < LIKELIER {
                    found.push((promise, place, open));
                    None
                } else {
                    Some(pending)
                }
            })
            .collect();
    }
    // Preserve document order when two promises close at the same sentence.
    found.sort_by_key(|&(promise, _, _)| promise);
    let mut scores: Vec<_> = (0..document.sentences.len())
        .map(|i| Scored::new(Unit::Sentence(i), 0.0))
        .collect();
    for (promise, place, open) in found {
        scores[place] = Scored::new(Unit::Sentence(place), 1.0 - open)
            .related(document.sentences[promise].span);
    }
    Ok(scores)
}

fn audience(pass: &Pass<'_>) -> anyhow::Result<Vec<Scored>> {
    let (first, second) = wording::AUDIENCE_LABELS;
    let ends: Vec<_> = pass
        .document
        .paragraphs
        .iter()
        .map(|p| p.span.end)
        .collect();
    Ok(choices_at(pass, &wording::AUDIENCE, &ends)?
        .into_iter()
        .enumerate()
        .map(|(i, score)| {
            Scored::new(Unit::Paragraph(i), score).detail(if score >= 0.5 { first } else { second })
        })
        .collect())
}

/// One row of thesis scores per boundary, in order, including the prior at zero.
fn thesis_levels_at(pass: &Pass<'_>, ends: &[usize], theses: &[&str]) -> anyhow::Result<Vec<f64>> {
    let candidates: Vec<_> = theses.iter().map(|t| format!(" {}", t.trim())).collect();
    let mut levels = Vec::new();
    for batch in ends.chunks(CONTEXTS_PER_REQUEST) {
        pass.check()?;
        let mut questions = Vec::new();
        for &end in batch {
            let context = fill(wording::THESIS, &[("text", &text_to(pass, end)?)]);
            for candidate in &candidates {
                questions.push((context.trim_start().to_string(), candidate.clone()));
            }
        }
        levels.extend(likelihood_batch(pass, questions)?);
    }
    Ok(levels)
}

/// Before the first paragraph, and at the end of each.
fn paragraph_ends(document: &Document) -> Vec<usize> {
    std::iter::once(0)
        .chain(document.paragraphs.iter().map(|p| p.span.end))
        .collect()
}

/// The thesis after each paragraph, and before the first.
fn thesis_levels(pass: &Pass<'_>) -> anyhow::Result<Vec<f64>> {
    thesis_levels_at(pass, &paragraph_ends(pass.document), &[&pass.brief.thesis])
}

fn thesis_likelihood(pass: &Pass<'_>) -> anyhow::Result<Vec<Scored>> {
    Ok(thesis_levels(pass)?
        .into_iter()
        .skip(1)
        .enumerate()
        // The geometric mean of its tokens' probabilities, which is in 0 to 1.
        .map(|(i, level)| Scored::new(Unit::Paragraph(i), level.exp()))
        .collect())
}

fn thesis_jump(pass: &Pass<'_>) -> anyhow::Result<Vec<Scored>> {
    Ok(thesis_levels(pass)?
        .windows(2)
        .enumerate()
        .map(|(i, pair)| Scored::new(Unit::Paragraph(i), pair[1] - pair[0]))
        .collect())
}

/// Theses on the same subject the brief's is weighed against.
const RIVALS: usize = 3;

fn rival_theses(pass: &Pass<'_>) -> anyhow::Result<Vec<String>> {
    let generator = pass
        .dependencies
        .generator
        .as_deref()
        .ok_or_else(|| anyhow::anyhow!("No generator is attached"))?;
    let thesis = pass.brief.thesis.trim();
    let mut rivals: Vec<String> = Vec::new();
    for number in 0..RIVALS {
        let key = format!(
            "rival:{}:{}:{number}",
            generator.model_id(),
            content_key(thesis)
        );
        let rival = pass
            .text(key, || rival_thesis(generator, thesis, &rivals).map(Some))?
            .ok_or_else(|| anyhow::anyhow!("A rival thesis was kept empty"))?;
        rivals.push(rival);
    }
    Ok(rivals)
}

/// How much the thesis loses to its rivals over each paragraph. What makes any
/// statement on the subject likelier raises them all, and cancels out.
fn dropped_against_rivals(pass: &Pass<'_>) -> anyhow::Result<Vec<Scored>> {
    let rivals = rival_theses(pass)?;
    let mut theses = vec![pass.brief.thesis.as_str()];
    theses.extend(rivals.iter().map(String::as_str));
    let levels: Vec<_> = thesis_levels_at(pass, &paragraph_ends(pass.document), &theses)?
        .chunks_exact(theses.len())
        .map(|found| {
            let others = found[1..].iter().map(|level| level.exp()).sum::<f64>();
            found[0] - (others / rivals.len() as f64).ln()
        })
        .collect();
    Ok(levels
        .windows(2)
        .enumerate()
        .map(|(i, pair)| Scored::new(Unit::Paragraph(i), pair[0] - pair[1]))
        .collect())
}

/// How far the thesis stays, over a paragraph's sentences, below where it was
/// when the paragraph began. One sentence can undo another by its end.
fn dropped_by_sentence(pass: &Pass<'_>) -> anyhow::Result<Vec<Scored>> {
    let document = pass.document;
    let ends: Vec<_> = std::iter::once(0)
        .chain(document.sentences.iter().map(|s| s.span.end))
        .collect();
    let all = thesis_levels_at(pass, &ends, &[&pass.brief.thesis])?;
    let mut before = all[0];
    let mut scores = Vec::new();
    for (i, paragraph) in document.paragraphs.iter().enumerate() {
        let levels = &all[1..][paragraph.sentences.clone()];
        let Some(last) = levels.last() else {
            continue;
        };
        let mean = levels.iter().sum::<f64>() / levels.len() as f64;
        scores.push(Scored::new(Unit::Paragraph(i), before - mean));
        before = *last;
    }
    Ok(scores)
}

/// Tokens of a summary. One that goes on is cut there.
const SUMMARY_TOKENS: usize = 32;

/// The piece up to the end of each requested paragraph index, in one line of
/// the reader's own. `None` where it would rather end the text.
pub fn summaries_at(pass: &Pass<'_>, paragraphs: &[usize]) -> anyhow::Result<Vec<Option<String>>> {
    if paragraphs.is_empty() {
        return Ok(Vec::new());
    }
    let reader = pass.reader()?;
    let model = reader.identity().id();
    let contexts = paragraphs
        .iter()
        .map(|&index| {
            let p = &pass.document.paragraphs[index];
            Ok(fill(
                wording::SUMMARY,
                &[("text", &text_to(pass, p.span.end)?)],
            ))
        })
        .collect::<anyhow::Result<Vec<String>>>()?;
    let keys: Vec<String> = contexts
        .iter()
        .map(|context| format!("summary:{model}:{}", content_key(context)))
        .collect();
    pass.texts(&keys, |missing| {
        let contexts = missing.iter().map(|&i| contexts[i].clone()).collect();
        let found = reader.expectations(contexts, SUMMARY_TOKENS, pass.cancel)?;
        Ok(found
            .into_iter()
            .map(|expected| {
                expected
                    .map(|expected| expected.text.trim().to_string())
                    .filter(|text| !text.is_empty())
            })
            .collect())
    })
}

/// The piece up to the end of each paragraph in one line of the reader's own.
fn summaries(pass: &Pass<'_>) -> anyhow::Result<Vec<Option<String>>> {
    let all: Vec<usize> = (0..pass.document.paragraphs.len()).collect();
    summaries_at(pass, &all)
}

/// How much further from the thesis the reader's own summary is after each
/// paragraph than before it. The first has nothing before it to compare with.
fn dropped_in_summary(pass: &Pass<'_>) -> anyhow::Result<Vec<Scored>> {
    let summaries = summaries(pass)?;
    let mut texts = vec![pass.brief.thesis.trim()];
    texts.extend(summaries.iter().flatten().map(String::as_str));
    let vectors = pass.embed_with_main(&texts)?;
    let mut near = vectors[1..]
        .iter()
        .map(|vector| cosine(vector, &vectors[0]));
    let levels: Vec<Option<f64>> = summaries
        .iter()
        .map(|summary| summary.as_ref().and_then(|_| near.next()))
        .collect();
    Ok(levels
        .windows(2)
        .enumerate()
        .filter_map(|(i, pair)| {
            let scored = Scored::new(Unit::Paragraph(i + 1), pair[0]? - pair[1]?);
            Some(match &summaries[i + 1] {
                Some(text) => scored.detail(text.clone()),
                None => scored,
            })
        })
        .collect())
}

// ── References ───────────────────────────────────────────────────────────────

const PRONOUNS: &[&str] = &["he", "she", "it", "they", "him", "her", "them"];
const DETERMINERS: &[&str] = &[
    "the", "a", "an", "my", "his", "her", "their", "our", "its", "your", "this", "that", "these",
    "those",
];
/// Words that start a sentence without naming anything.
const OPENERS: &[&str] = &[
    "and", "but", "so", "then", "when", "while", "after", "before", "if", "because", "although",
    "in", "on", "at", "by", "for", "from", "with", "to", "of", "as", "there", "here", "now",
    "once", "not", "no", "every", "each", "some", "all", "most", "what", "who", "how", "why",
    "where", "i", "we", "you", "yet", "or", "nor", "one",
];
/// Closed-class words and common verbs that end a base noun phrase.
const NP_STOP: &[&str] = &[
    "and", "or", "nor", "but", "yet", "so", "that", "which", "who", "whom", "whose", "where",
    "when", "while", "if", "because", "although", "though", "than", "as", "in", "on", "at", "to",
    "for", "of", "with", "from", "by", "about", "into", "onto", "after", "before", "over", "under",
    "between", "through", "during", "without", "against", "across", "around", "behind", "beside",
    "opposite", "near", "until", "since", "above", "below", "past", "is", "are", "was", "were",
    "be", "been", "being", "am", "has", "have", "had", "do", "does", "did", "will", "would",
    "shall", "should", "can", "could", "may", "might", "must", "not", "never", "always", "often",
    "rarely", "still", "already", "just", "only", "also", "even", "very", "too", "here", "there",
    "now", "then", "once", "sold", "told", "said", "made", "gave", "took", "went", "came", "fell",
    "sat", "ran", "saw", "got", "left", "kept", "put", "set", "hit", "cut", "sent", "held", "met",
    "built", "spent", "wrote", "drove", "taught", "stands", "runs", "sits", "lies", "last",
];
/// Determiner phrases that do not refer to a concrete entity.
const NON_REFERENTIAL: &[&str] = &[
    "the same",
    "a lot",
    "a few",
    "the most",
    "the rest",
    "the other",
    "this way",
    "that way",
];
/// Maximum words in an extracted determiner noun phrase (e.g. "the electronic health record").
const MAX_NP_WORDS: usize = 4;

/// A pronoun and the things it could stand for, all placed in the document.
struct Pronoun {
    sentence: usize,
    span: Span,
    rivals: Vec<Span>,
}

/// Whether two consecutive words have only whitespace between them (no comma,
/// period, or clause break).
fn adjacent_words(document: &Document, left: Span, right: Span) -> bool {
    left.end < right.start
        && document
            .slice(Span::new(left.end, right.start))
            .chars()
            .all(char::is_whitespace)
}

/// Whether `word` at `index` in `words` is a dummy/expletive "it" ("It was
/// raining...", "It seems that...", "It turns out...").
fn is_expletive_it(words: &[super::super::segment::Word<'_>], index: usize) -> bool {
    if !words[index].text.eq_ignore_ascii_case("it") {
        return false;
    }
    let next = words.get(index + 1).map(|w| w.text.to_lowercase());
    let next2 = words.get(index + 2).map(|w| w.text.to_lowercase());
    match (next.as_deref(), next2.as_deref()) {
        (Some("rained" | "rains" | "snowed" | "snows"), _) => true,
        (Some("turns" | "turned"), Some("out")) => true,
        (
            Some("is" | "was" | "seems" | "seemed" | "appears" | "appeared"),
            Some(
                "raining" | "snowing" | "getting" | "past" | "that" | "clear" | "obvious"
                | "likely" | "possible" | "impossible" | "important" | "hard" | "easy" | "true",
            ),
        ) => true,
        _ => false,
    }
}

/// The things named in `span` before `until`: multi-word proper names and base
/// noun phrases behind a determiner. A guess from the surface of the text, kept
/// generous: the reader is what says which of them are plausible.
fn named(document: &Document, span: Span, until: usize) -> Vec<Span> {
    let words = document.words(span);
    let mut found: Vec<Span> = Vec::new();
    let mut texts: Vec<String> = Vec::new();
    let mut at = 0;
    while at < words.len() {
        let word = words[at];
        let lower = word.text.to_lowercase();
        let capital = word.text.chars().next().is_some_and(char::is_uppercase);
        let candidate = if DETERMINERS.contains(&lower.as_str()) {
            let mut end_idx = at;
            while end_idx + 1 < words.len() && end_idx - at + 1 < MAX_NP_WORDS {
                let prev = words[end_idx];
                let next = words[end_idx + 1];
                if !adjacent_words(document, prev.span, next.span) {
                    break;
                }
                let next_lower = next.text.to_lowercase();
                if DETERMINERS.contains(&next_lower.as_str())
                    || PRONOUNS.contains(&next_lower.as_str())
                    || NP_STOP.contains(&next_lower.as_str())
                {
                    break;
                }
                end_idx += 1;
            }
            // Trim a trailing past-tense verb or adverb ("the coach dropped",
            // "the museum finally") once we already have a head noun.
            while end_idx > at + 1 {
                let tail = words[end_idx].text.to_lowercase();
                if tail.ends_with("ed") || tail.ends_with("ly") {
                    end_idx -= 1;
                } else {
                    break;
                }
            }
            if end_idx > at {
                let span = Span::new(word.span.start, words[end_idx].span.end);
                at = end_idx;
                let phrase = document.slice(span).to_lowercase();
                (!NON_REFERENTIAL.contains(&phrase.as_str())).then_some(span)
            } else {
                None
            }
        } else if capital
            && !PRONOUNS.contains(&lower.as_str())
            && !OPENERS.contains(&lower.as_str())
        {
            // A name of several words is one thing.
            let mut end = word.span.end;
            while let Some(next) = words.get(at + 1).filter(|next| {
                next.text.chars().next().is_some_and(char::is_uppercase)
                    && adjacent_words(document, Span::new(word.span.start, end), next.span)
            }) {
                end = next.span.end;
                at += 1;
            }
            Some(Span::new(word.span.start, end))
        } else {
            None
        };
        if let Some(candidate) = candidate.filter(|c| c.end <= until) {
            let text = document.slice(candidate).to_lowercase();
            if !texts.contains(&text) {
                texts.push(text);
                found.push(candidate);
            }
        }
        at += 1;
    }
    found
}

/// Every eligible pronoun of every sentence that could point at two things or
/// more, skipping expletive "it" and possessive determiner "her <noun>".
fn pronouns(document: &Document) -> Vec<Pronoun> {
    let mut found = Vec::new();
    for (i, sentence) in document.sentences.iter().enumerate() {
        let words = document.words(sentence.span);
        for (idx, word) in words.iter().enumerate() {
            let lower = word.text.to_lowercase();
            if !PRONOUNS.contains(&lower.as_str()) || is_expletive_it(&words, idx) {
                continue;
            }
            // "her" followed directly by a noun/adjective is a possessive
            // determiner ("her mother"), not an object pronoun ("told her.").
            if lower == "her" {
                if let Some(next) = words.get(idx + 1) {
                    let next_lower = next.text.to_lowercase();
                    if adjacent_words(document, word.span, next.span)
                        && !NP_STOP.contains(&next_lower.as_str())
                        && !DETERMINERS.contains(&next_lower.as_str())
                        && !PRONOUNS.contains(&next_lower.as_str())
                    {
                        continue;
                    }
                }
            }
            let mut rivals = match i.checked_sub(1).map(|p| &document.sentences[p]) {
                Some(before) if before.paragraph == sentence.paragraph => {
                    named(document, before.span, word.span.start)
                }
                _ => Vec::new(),
            };
            rivals.extend(named(document, sentence.span, word.span.start));
            if rivals.len() >= 2 {
                found.push(Pronoun {
                    sentence: i,
                    span: word.span,
                    rivals,
                });
            }
        }
    }
    found
}

/// How evenly the two strongest of `shares` are matched: one when they tie,
/// nought when the first has it all.
fn evenness(shares: &[f64]) -> Option<(f64, usize, usize)> {
    let mut order: Vec<usize> = (0..shares.len()).collect();
    order.sort_by(|a, b| shares[*b].total_cmp(&shares[*a]));
    let (first, second) = (*order.first()?, *order.get(1)?);
    let total = shares[first] + shares[second];
    (total > 0.0).then(|| {
        (
            1.0 - (shares[first] - shares[second]) / total,
            first,
            second,
        )
    })
}

fn between(document: &Document, pronoun: &Pronoun, shares: &[f64]) -> Option<Scored> {
    let (score, first, second) = evenness(shares)?;
    Some(
        Scored::new(Unit::Sentence(pronoun.sentence), score)
            .at(pronoun.span)
            .detail(format!(
                "{}: {} or {}",
                document.slice(pronoun.span),
                document.slice(pronoun.rivals[first]),
                document.slice(pronoun.rivals[second])
            )),
    )
}

fn ambiguous(pass: &Pass<'_>) -> anyhow::Result<Vec<Scored>> {
    let document = pass.document;
    let mut scores = Vec::new();
    for batch in pronouns(document).chunks(CONTEXTS_PER_REQUEST) {
        pass.check()?;
        let mut questions = Vec::new();
        for pronoun in batch {
            let sentence = &document.sentences[pronoun.sentence];
            let from = pronoun
                .rivals
                .iter()
                .filter_map(|rival| document.sentence_at(rival.start))
                .map(|i| document.sentences[i].span.start)
                .min()
                .unwrap_or(sentence.span.start);
            let context = fill(
                wording::REFERENCE,
                &[
                    ("text", document.slice(Span::new(from, sentence.span.end))),
                    ("pronoun", document.slice(pronoun.span)),
                ],
            );
            questions.extend(
                pronoun
                    .rivals
                    .iter()
                    .map(|rival| (context.clone(), format!(" {}", document.slice(*rival)))),
            );
        }
        let mut levels = likelihood_batch(pass, questions)?.into_iter();
        for pronoun in batch {
            let shares: Vec<_> = levels
                .by_ref()
                .take(pronoun.rivals.len())
                .map(f64::exp)
                .collect();
            scores.extend(between(document, pronoun, &shares));
        }
    }
    Ok(scores)
}

fn divided_attention(pass: &Pass<'_>) -> anyhow::Result<Vec<Scored>> {
    let reader = pass.reader()?;
    let document = pass.document;
    let mut scores = Vec::new();
    for batch in pronouns(document).chunks(CONTEXTS_PER_REQUEST) {
        pass.check()?;
        let items = batch
            .iter()
            .map(|pronoun| {
                let from = pronoun
                    .rivals
                    .iter()
                    .filter_map(|rival| document.sentence_at(rival.start))
                    .map(|i| document.sentences[i].span.start)
                    .min()
                    .unwrap_or(pronoun.span.start);
                let end = document.sentences[pronoun.sentence].span.end;
                let local = |span: Span| (span.start - from, span.end - from);
                AttentionItem {
                    text: document.slice(Span::new(from, end)).to_owned(),
                    queries: vec![local(pronoun.span)],
                    keys: pronoun.rivals.iter().map(|r| local(*r)).collect(),
                }
            })
            .collect();
        for (pronoun, weights) in batch
            .iter()
            .zip(reader.attention_batch(items, pass.cancel)?)
        {
            scores.extend(between(document, pronoun, &weights[0]));
        }
    }
    Ok(scores)
}

/// Attention from the conclusion to each body paragraph, per character and
/// against the mean of its window: how many times its share each one gets.
fn attended(pass: &Pass<'_>) -> anyhow::Result<Vec<Scored>> {
    let reader = pass.reader()?;
    let document = pass.document;
    let mut scores = Vec::new();
    for batch in sections(document, pass.budget()?).chunks(CONTEXTS_PER_REQUEST) {
        pass.check()?;
        let mut items = Vec::new();
        let mut spans = Vec::new();
        for section in batch {
            let packed = pack(document, section);
            let place = |paragraph: usize| {
                packed
                    .span_of(paragraph)
                    .map(|span| (span.start, span.end))
                    .ok_or_else(|| anyhow::anyhow!("A packed paragraph has no place"))
            };
            let keys = section
                .iter()
                .map(|p| place(*p))
                .collect::<anyhow::Result<Vec<_>>>()?;
            spans.push(keys.clone());
            items.push(AttentionItem {
                queries: vec![place(document.paragraphs.len() - 1)?],
                keys,
                text: packed.text,
            });
        }
        for ((section, keys), weights) in batch
            .iter()
            .zip(spans)
            .zip(reader.attention_batch(items, pass.cancel)?)
        {
            let density: Vec<f64> = weights[0]
                .iter()
                .zip(&keys)
                .map(|(weight, (start, end))| weight / (end - start).max(1) as f64)
                .collect();
            let mean = density.iter().sum::<f64>() / density.len().max(1) as f64;
            if mean <= 0.0 {
                continue;
            }
            scores.extend(
                section
                    .iter()
                    .zip(density)
                    .map(|(p, d)| Scored::new(Unit::Paragraph(*p), d / mean)),
            );
        }
    }
    Ok(scores)
}

/// What the conclusion loses, per token, when each body paragraph is taken out.
///
/// Measured per section first: one the conclusion is no likelier for having
/// read has nothing in it that the conclusion rests on, and its paragraphs take
/// its measure without being tried one by one.
fn removed(pass: &Pass<'_>) -> anyhow::Result<Vec<Scored>> {
    let document = pass.document;
    let Some(conclusion) = document.paragraphs.last().map(|p| p.text.as_str()) else {
        return Ok(Vec::new());
    };
    // Everything but the conclusion, which is what is scored.
    let before = |paragraphs: &[usize]| {
        let mut chosen = vec![0];
        chosen.extend(paragraphs);
        let mut text = chosen
            .iter()
            .map(|p| document.paragraphs[*p].text.as_str())
            .collect::<Vec<_>>()
            .join("\n\n");
        text.push_str("\n\n");
        text
    };
    let parts = sections(document, pass.budget()?);
    let several = parts.len() > 1;
    let mut scores = Vec::new();
    for section in parts {
        let whole = likelihood(pass, before(&section), conclusion)?;
        if several {
            let worth = whole - likelihood(pass, before(&[]), conclusion)?;
            if worth <= 0.0 {
                let each = worth / section.len() as f64;
                scores.extend(
                    section
                        .iter()
                        .map(|p| Scored::new(Unit::Paragraph(*p), each)),
                );
                continue;
            }
        }
        for batch in section.chunks(CONTEXTS_PER_REQUEST) {
            let questions = batch
                .iter()
                .map(|paragraph| {
                    let rest: Vec<_> = section.iter().copied().filter(|p| p != paragraph).collect();
                    (before(&rest), conclusion.to_string())
                })
                .collect();
            for (&paragraph, without) in batch.iter().zip(likelihood_batch(pass, questions)?) {
                scores.push(Scored::new(Unit::Paragraph(paragraph), whole - without));
            }
        }
    }
    Ok(scores)
}

fn attributed(pass: &Pass<'_>) -> anyhow::Result<Vec<Scored>> {
    let reader = pass.reader()?;
    let document = pass.document;
    let mut scores = Vec::new();
    for section in sections(document, pass.budget()?) {
        pass.check()?;
        let packed = pack(document, &section);
        let place = |paragraph: usize| {
            packed
                .span_of(paragraph)
                .map(|span| (span.start, span.end))
                .ok_or_else(|| anyhow::anyhow!("A packed paragraph has no place"))
        };
        let sources = section
            .iter()
            .map(|p| place(*p))
            .collect::<anyhow::Result<Vec<_>>>()?;
        let given = reader.attribution(
            &packed.text,
            place(document.paragraphs.len() - 1)?,
            sources.clone(),
            pass.cancel,
        )?;
        scores.extend(
            section
                .iter()
                .zip(given)
                .zip(&sources)
                .map(|((p, given), (start, end))| {
                    Scored::new(Unit::Paragraph(*p), given / (end - start).max(1) as f64)
                }),
        );
    }
    Ok(scores)
}

#[cfg(test)]
mod tests {
    use super::super::super::segment::IdSource;
    use super::*;

    fn parse(text: &str) -> Document {
        Document::parse(text, None, &mut IdSource::default())
    }

    #[test]
    fn a_promise_is_a_count_of_things() {
        let document = parse(
            "There are three reasons for this. Two men left. Seven is prime. \
             It took ten long winters. The problem is twofold. Here is why it matters.",
        );
        let found: Vec<bool> = (0..document.sentences.len())
            .map(|i| announces(&document, i))
            .collect();
        assert_eq!(found, [true, false, false, false, true, true]);
    }

    #[test]
    fn a_pronoun_is_weighed_between_the_things_named_before_it() {
        let document =
            parse("Peter sold the red motorbike to Daniel Wu. He rarely talks about it.");
        let found = pronouns(&document);
        assert_eq!(found.len(), 2);
        let rivals: Vec<&str> = found[0].rivals.iter().map(|r| document.slice(*r)).collect();
        assert_eq!(rivals, ["Peter", "the red motorbike", "Daniel Wu"]);
        assert_eq!(document.slice(found[0].span), "He");
        assert_eq!(document.slice(found[1].span), "it");
        assert!(pronouns(&parse("Nobody came. It rained.")).is_empty());
        // Expletive "It was raining" is skipped while referential "It had been painted" is kept.
        let weather = parse(
            "It was raining when the truck hit the wall. It had been painted only a week earlier.",
        );
        let weather_pronouns = pronouns(&weather);
        assert_eq!(weather_pronouns.len(), 1);
        assert_eq!(weather_pronouns[0].sentence, 1);
        assert_eq!(
            weather_pronouns[0]
                .rivals
                .iter()
                .map(|r| weather.slice(*r))
                .collect::<Vec<_>>(),
            ["the truck", "the wall"]
        );
    }

    #[test]
    fn evenness_is_one_for_a_tie_and_falls_with_the_gap() {
        assert_eq!(evenness(&[0.2, 0.4, 0.4]), Some((1.0, 1, 2)));
        let (score, first, second) = evenness(&[0.1, 0.9]).unwrap();
        assert!((score - 0.2).abs() < 1e-9 && (first, second) == (1, 0));
        assert_eq!(evenness(&[0.5]), None);
    }

    #[test]
    fn a_promise_is_followed_to_the_conclusion_and_no_further() {
        let document = parse(
            "Intro here. There are two reasons for it. One is cost.\n\nNext paragraph. It goes on.\n\nThird one. And more.\n\nThe end. Goodbye.",
        );
        assert_eq!(checkpoints(&document, 1), [2, 3, 4, 6]);
    }
}

#[cfg(all(test, feature = "test-utils"))]
mod thesis_tests {
    use std::collections::HashSet;
    use std::sync::Arc;

    use tokio_util::sync::CancellationToken;

    use super::super::super::segment::IdSource;
    use super::super::super::types::Brief;
    use super::super::{Cache, Dependencies};
    use super::*;
    use crate::embed::{Embedder, EmbeddingSpaceIdentity};
    use crate::generate::mock::MockGenerator;
    use crate::models::progress::ProgressTx;
    use crate::read::{
        ExpectedText, ReadOperation, ReadResult, Reader, ReaderEngine, ReaderIdentity,
        ReaderReport, ScoredContinuation,
    };
    use crate::types::EmbeddingEngine;

    fn words(text: &str) -> HashSet<String> {
        text.split(|c: char| !c.is_alphanumeric())
            .filter(|word| !word.is_empty())
            .map(str::to_lowercase)
            .collect()
    }

    /// The paragraph a frame was put behind.
    fn latest(context: &str) -> &str {
        context.rsplit("\n\n").nth(1).unwrap_or("")
    }

    /// Finds likely what the last paragraph said, and sums up by repeating it.
    /// Keeps how many questions each request put.
    struct Echo(ReaderReport, std::sync::Mutex<Vec<(&'static str, usize)>>);

    impl Reader for Echo {
        fn perform_reporting(
            &self,
            operation: ReadOperation,
            _: Option<&ProgressTx>,
            _: &CancellationToken,
        ) -> anyhow::Result<ReadResult> {
            self.1.lock().unwrap().extend(match &operation {
                ReadOperation::Continuations { items } => Some((
                    "continuations",
                    items.iter().map(|item| item.candidates.len()).sum(),
                )),
                ReadOperation::Expectations { contexts, .. } => {
                    Some(("expectations", contexts.len()))
                }
                ReadOperation::AttentionBatch { items, .. } => Some(("attention", items.len())),
                _ => None,
            });
            Ok(match operation {
                ReadOperation::AttentionBatch { items, .. } => ReadResult::AttentionBatch {
                    items: items
                        .iter()
                        .map(|item| vec![vec![1.0; item.keys.len()]; item.queries.len()])
                        .collect(),
                },
                ReadOperation::Continuations { items } => ReadResult::Continuations {
                    items: items
                        .iter()
                        .map(|item| {
                            let met = words(latest(&item.context));
                            let likely = |candidate: &String| {
                                let own = words(candidate);
                                let share =
                                    own.intersection(&met).count() as f64 / own.len() as f64;
                                ScoredContinuation {
                                    logprob: (0.1 + 0.8 * share).ln(),
                                    tokens: 1,
                                }
                            };
                            item.candidates.iter().map(likely).collect()
                        })
                        .collect(),
                },
                ReadOperation::Expectations { contexts, .. } => ReadResult::Expectations {
                    items: contexts
                        .iter()
                        .map(|context| {
                            Some(ExpectedText {
                                text: format!(" {}", latest(context)),
                                logprob: -1.0,
                                tokens: 4,
                            })
                        })
                        .collect(),
                },
                other => anyhow::bail!("not asked of an echo: {other:?}"),
            })
        }
        fn model_id(&self) -> &str {
            "echo"
        }
        fn report(&self) -> &ReaderReport {
            &self.0
        }
        fn identity(&self) -> ReaderIdentity {
            ReaderIdentity::of(ReaderEngine::Mlx, "echo", &self.0)
        }
    }

    /// One dimension for each word of the thesis, and one for all others.
    struct OnThesis;

    impl Embedder for OnThesis {
        fn embed(&self, texts: &[&str]) -> anyhow::Result<Vec<Vec<f32>>> {
            Ok(texts
                .iter()
                .map(|text| {
                    let mut left = words(text);
                    let mut vector: Vec<f32> = ["trams", "pay", "for", "themselves"]
                        .iter()
                        .map(|word| f32::from(u8::from(left.remove(*word))))
                        .collect();
                    vector.push(left.len() as f32);
                    vector
                })
                .collect())
        }
        fn model_id(&self) -> &str {
            "thesis"
        }
        fn dimension(&self) -> usize {
            5
        }
        fn engine(&self) -> EmbeddingEngine {
            EmbeddingEngine::Candle
        }
        fn embedding_space_identity(&self) -> EmbeddingSpaceIdentity {
            EmbeddingSpaceIdentity::for_test(EmbeddingEngine::Candle, "thesis", 5)
        }
    }

    fn echo() -> Arc<Echo> {
        Arc::new(Echo(
            ReaderReport {
                operations: vec![
                    ReaderOperation::TokenLogprobs,
                    ReaderOperation::Continuations,
                ],
                layers: 1,
                attention_layers: Vec::new(),
                hidden_size: 1,
                context_length: 4096,
                precision: "4-bit".into(),
                revision: "1".into(),
                tokenizer: "T".into(),
                device: "cpu".into(),
                resident_bytes: 1,
                bytes_per_token: 1,
                available_bytes: 1 << 30,
            },
            Default::default(),
        ))
    }

    #[test]
    fn independent_promises_and_pronouns_share_requests() {
        let reader = echo();
        let dependencies = Dependencies {
            reader: Some(reader.clone()),
            ..Dependencies::default()
        };
        let pass = Pass {
            document: &Document::parse("Peter sold the red motorbike to Daniel Wu. He rarely talks about it. There are three reasons. The problem is twofold. More follows.", None, &mut IdSource::default()),
            brief: &Brief::default(),
            dependencies: &dependencies,
            cache: &Cache::default(),
            cancel: &CancellationToken::new(),
            reading: None,
        };
        let attention = divided_attention(&pass).unwrap();
        let reference = ambiguous(&pass).unwrap();
        assert_eq!(attention.len(), 2);
        assert_eq!(reference.len(), 2);
        let openings = opened(&pass).unwrap();
        assert_eq!(openings.iter().filter(|s| s.score > 0.0).count(), 2);
        let calls = reader.1.lock().unwrap();
        assert_eq!(calls.len(), 3);
        assert_eq!(calls[0], ("attention", 2));
        assert_eq!(calls[1].0, "continuations");
        assert_eq!(calls[2], ("continuations", 4));
    }

    #[test]
    fn batches_keep_order_across_hits_repeats_and_request_boundaries() {
        let reader = echo();
        let dependencies = Dependencies {
            reader: Some(reader.clone()),
            ..Dependencies::default()
        };
        let pass = Pass {
            document: &Document::parse("Trams.", None, &mut IdSource::default()),
            brief: &Brief::default(),
            dependencies: &dependencies,
            cache: &Cache::default(),
            cancel: &CancellationToken::new(),
            reading: None,
        };
        let mut questions: Vec<_> = (0..CONTEXTS_PER_REQUEST + 2)
            .map(|i| {
                (
                    format!("Trams {i}\n\nQuestion"),
                    if i % 2 == 0 {
                        " Trams".to_string()
                    } else {
                        " Buses".to_string()
                    },
                )
            })
            .collect();
        let (context, candidate) = questions[1].clone();
        likelihood(&pass, context, &candidate).unwrap();
        questions.push(questions[0].clone());
        for _ in 0..2 {
            let scores = likelihood_batch(&pass, questions.clone()).unwrap();
            assert_eq!(scores.len(), questions.len());
            for (score, (_, candidate)) in scores.iter().zip(&questions) {
                let expected = if candidate == " Trams" {
                    0.9_f64
                } else {
                    0.1_f64
                };
                assert!((score - expected.ln()).abs() < 1e-12);
            }
        }
        assert_eq!(
            *reader.1.lock().unwrap(),
            [
                ("continuations", 1),
                ("continuations", CONTEXTS_PER_REQUEST),
                ("continuations", 1),
            ]
        );
    }

    #[test]
    fn every_way_of_losing_the_thesis_points_at_the_stray_paragraph() {
        let generator = Arc::new(MockGenerator::scripted([
            "Buses cost less.",
            "Roads matter more.",
            "Nobody rides rails.",
        ]));
        let reader = echo();
        let dependencies = Dependencies {
            reader: Some(reader.clone()),
            embedder: Some(Arc::new(OnThesis)),
            generator: Some(generator.clone()),
            ..Dependencies::default()
        };
        let document = Document::parse(
            "Trams pay for themselves.\n\nTrams pay for cities. They pay.\n\nPigeons eat crumbs. \
             Pigeons nest.\n\nSo trams pay for themselves.",
            None,
            &mut IdSource::default(),
        );
        let brief = Brief {
            thesis: "Trams pay for themselves.".into(),
            ..Brief::default()
        };
        let (cache, cancel) = (Cache::default(), CancellationToken::new());
        let pass = Pass {
            document: &document,
            brief: &brief,
            dependencies: &dependencies,
            cache: &cache,
            cancel: &cancel,
            reading: None,
        };
        let variants: Vec<&Signal> = SIGNALS
            .iter()
            .filter(|s| s.id.starts_with("thesis.drop."))
            .collect();
        assert_eq!(variants.len(), 3);
        for _ in 0..2 {
            for signal in &variants {
                assert!(signal.applies(&dependencies, &brief), "{}", signal.id);
                let scores = (signal.compute)(&pass).unwrap();
                let worst = scores
                    .iter()
                    .max_by(|a, b| a.score.total_cmp(&b.score))
                    .unwrap();
                assert_eq!(worst.unit, Unit::Paragraph(2), "{}: {scores:?}", signal.id);
                assert!(worst.score > signal.floor, "{}", signal.id);
                let back = scores
                    .iter()
                    .find(|s| s.unit == Unit::Paragraph(3))
                    .unwrap();
                assert!(back.score < 0.0, "{}", signal.id);
            }
        }
        // The rivals are stated once, however often the draft is read.
        assert_eq!(generator.requests().len(), RIVALS);
        // The summaries in one request, and the thesis beside its rivals.
        let asked = reader.1.lock().unwrap();
        let of = |kind| {
            asked
                .iter()
                .filter(move |(k, _)| *k == kind)
                .map(|(_, count)| *count)
        };
        assert_eq!(of("expectations").collect::<Vec<_>>(), [4]);
        // Five boundaries with all four candidates, then only the two
        // sentence ends that weren't also paragraph ends.
        assert_eq!(
            of("continuations").collect::<Vec<_>>(),
            [5 * (1 + RIVALS), 2]
        );
    }

    #[test]
    fn a_withdrawn_pass_asks_for_no_rival() {
        let generator = Arc::new(MockGenerator::scripted(["Buses cost less."]));
        let dependencies = Dependencies {
            generator: Some(generator.clone()),
            ..Dependencies::default()
        };
        let document = Document::parse("One.\n\nTwo.", None, &mut IdSource::default());
        let brief = Brief {
            thesis: "Trams pay.".into(),
            ..Brief::default()
        };
        let (cache, cancel) = (Cache::default(), CancellationToken::new());
        cancel.cancel();
        let error = rival_theses(&Pass {
            document: &document,
            brief: &brief,
            dependencies: &dependencies,
            cache: &cache,
            cancel: &cancel,
            reading: None,
        })
        .unwrap_err();
        assert!(crate::read::is_cancelled(&error));
        assert!(generator.requests().is_empty());
    }
}
