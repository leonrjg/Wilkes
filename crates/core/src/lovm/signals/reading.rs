//! Signals from reading the draft: how expected its words are, and how likely
//! the reader finds one continuation against another.

use std::collections::HashMap;

use super::super::planters::Plant;
use super::super::reference::LabelledSet;
use super::super::segment::{content_key, Document};
use super::super::types::{Cadence, EventKind, SignalUnit, Span};
use super::super::windows::{pack, sections};
use super::super::wording::{self, fill, Choice};
use super::{
    Need, Pass, Scored, Signal, Source, Trial, Unit, ALWAYS, AUDIENCE, PREDICTABLE, THESIS,
};
use crate::read::{ContinuationItem, ReaderOperation, TokenLogprob};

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
        event: Some(EventKind::PredictableRun),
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
        id: "filler.probability",
        claim: "This sentence was already expected from the one before it",
        unit: SignalUnit::Sentence,
        cadence: Cadence::Pause,
        needs: &[READS],
        source: Source::Probabilities,
        event: Some(EventKind::Filler),
        floor: ALWAYS,
        trial: Trial::Planted(&[Plant::Restatement]),
        compute: predictable,
    },
    Signal {
        id: "redundancy.probability",
        claim: "What came before gives this paragraph away",
        unit: SignalUnit::Paragraph,
        cadence: Cadence::Idle,
        needs: &[READS],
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
            let tripped = worst.iter().min_by(|a, b| a.logprob.total_cmp(&b.logprob))?;
            let expected: Vec<&str> = tripped
                .alternatives
                .iter()
                .map(|a| a.text.trim())
                .filter(|text| !text.is_empty())
                .collect();
            let mut scored =
                Scored::new(Unit::Sentence(i), -mean_logprob(worst)?).at(span);
            if !expected.is_empty() {
                scored = scored.detail(format!("expected: {}", expected.join(", ")));
            }
            Some(scored)
        })
        .collect())
}

/// How much likelier each paragraph is after what precedes it than on its own.
fn given_away(pass: &Pass<'_>) -> anyhow::Result<Vec<Scored>> {
    let reader = pass.reader()?;
    let model = reader.identity().id();
    let tokens = pass.tokens()?;
    let mut scores = Vec::new();
    for (i, paragraph) in pass.document.paragraphs.iter().enumerate().skip(2) {
        let Some(here) = mean_logprob(tokens_in(&tokens, paragraph.span)) else {
            continue;
        };
        let alone = pass.number(format!("alone:{model}:{}", paragraph.key), || {
            let read = reader.token_logprobs("", &paragraph.text, 1, 0, None, pass.cancel)?;
            mean_logprob(&read.tokens)
                .ok_or_else(|| anyhow::anyhow!("A paragraph was read as no tokens"))
        })?;
        scores.push(Scored::new(Unit::Paragraph(i), here - alone));
    }
    Ok(scores)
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

/// The chance of `choice.first` against `choice.second`.
fn chance(pass: &Pass<'_>, choice: &Choice, values: &[(&str, &str)]) -> anyhow::Result<f64> {
    let context = format!("{}{}", choice.examples, fill(choice.frame, values));
    let reader = pass.reader()?;
    let key = format!(
        "choice:{}:{}:{}",
        reader.identity().id(),
        choice.first,
        content_key(&context)
    );
    pass.number(key, || {
        let scored = reader.continuations(
            vec![ContinuationItem {
                context,
                candidates: vec![choice.first.to_string(), choice.second.to_string()],
            }],
            None,
            pass.cancel,
        )?;
        Ok(1.0 / (1.0 + (scored[0][1].logprob - scored[0][0].logprob).exp()))
    })
}

/// Mean log-probability per token of `candidate` after `context`.
fn likelihood(pass: &Pass<'_>, context: String, candidate: &str) -> anyhow::Result<f64> {
    let reader = pass.reader()?;
    let key = format!(
        "likelihood:{}:{}:{}",
        reader.identity().id(),
        content_key(&context),
        content_key(candidate)
    );
    // Frames end where the draft goes on, so they extend a reading of their own
    // and leave the draft's as it is.
    let reading = pass.reading.map(|name| format!("{name}#frames"));
    pass.number(key, || {
        let scored = reader.continuations(
            vec![ContinuationItem {
                context,
                candidates: vec![candidate.to_string()],
            }],
            reading.as_deref(),
            pass.cancel,
        )?;
        Ok(scored[0][0].logprob / scored[0][0].tokens.max(1) as f64)
    })
}

/// Words that count what a sentence announces.
const COUNTS: &[&str] = &[
    "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "several", "2", "3",
    "4", "5", "6", "7", "8", "9", "10",
];

/// Whether a sentence announces a number of things: a count, then a plural
/// within a few words. Only these are put to the reader, which decides; a
/// sentence passed over here is never called a promise.
fn announces(document: &Document, sentence: usize) -> bool {
    let words = document.words(document.sentences[sentence].span);
    words.iter().enumerate().any(|(at, word)| {
        COUNTS.contains(&word.text.to_lowercase().as_str())
            && words[at + 1..]
                .iter()
                .take(3)
                .any(|next| next.text.chars().count() > 3 && next.text.ends_with('s'))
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

/// The chance that the promise is still open after sentence `until`.
fn openness(pass: &Pass<'_>, promise: usize, until: usize) -> anyhow::Result<f64> {
    let sentences = &pass.document.sentences;
    let from = sentences[promise].span.start;
    let budget = pass.budget()? / 2;
    let end = sentences[until].span.end.min(from + budget);
    chance(
        pass,
        &wording::PROMISE,
        &[
            ("text", pass.document.slice(Span::new(from, end))),
            ("promise", &sentences[promise].text),
        ],
    )
}

/// A score for every sentence: nought for one that announces nothing, so that
/// the promises stand out among the rest.
fn over_sentences(
    pass: &Pass<'_>,
    mut score: impl FnMut(usize) -> anyhow::Result<Option<f64>>,
) -> anyhow::Result<Vec<Scored>> {
    (0..pass.document.sentences.len())
        .map(|i| {
            let value = if announces(pass.document, i) {
                score(i)?.unwrap_or(0.0)
            } else {
                0.0
            };
            Ok(Scored::new(Unit::Sentence(i), value))
        })
        .collect()
}

fn opened(pass: &Pass<'_>) -> anyhow::Result<Vec<Scored>> {
    over_sentences(pass, |i| openness(pass, i, i).map(Some))
}

fn dangling(pass: &Pass<'_>) -> anyhow::Result<Vec<Scored>> {
    let last = pass.document.paragraphs.len().saturating_sub(1);
    if !pass.document.is_conclusion(last) {
        return Ok(Vec::new());
    }
    over_sentences(pass, |i| {
        checkpoints(pass.document, i)
            .last()
            .map(|until| openness(pass, i, *until))
            .transpose()
    })
}

fn delivered(pass: &Pass<'_>) -> anyhow::Result<Vec<Scored>> {
    let document = pass.document;
    let mut scores: HashMap<usize, Scored> = HashMap::new();
    for promise in (0..document.sentences.len()).filter(|&i| announces(document, i)) {
        if openness(pass, promise, promise)? <= LIKELIER {
            continue;
        }
        for place in checkpoints(document, promise) {
            let open = openness(pass, promise, place)?;
            if open < LIKELIER {
                scores.insert(
                    place,
                    Scored::new(Unit::Sentence(place), 1.0 - open)
                        .related(document.sentences[promise].span),
                );
                break;
            }
        }
    }
    Ok((0..document.sentences.len())
        .map(|i| {
            scores
                .remove(&i)
                .unwrap_or_else(|| Scored::new(Unit::Sentence(i), 0.0))
        })
        .collect())
}

fn audience(pass: &Pass<'_>) -> anyhow::Result<Vec<Scored>> {
    let (first, second) = wording::AUDIENCE_LABELS;
    pass.document
        .paragraphs
        .iter()
        .enumerate()
        .map(|(i, paragraph)| {
            let text = text_to(pass, paragraph.span.end)?;
            let score = chance(pass, &wording::AUDIENCE, &[("text", &text)])?;
            Ok(Scored::new(Unit::Paragraph(i), score)
                .detail(if score >= 0.5 { first } else { second }))
        })
        .collect()
}

/// The thesis after each paragraph, and before the first.
fn thesis_levels(pass: &Pass<'_>) -> anyhow::Result<Vec<f64>> {
    let thesis = format!(" {}", pass.brief.thesis.trim());
    let mut levels = vec![likelihood(
        pass,
        fill(wording::THESIS, &[("text", "")]).trim_start().to_string(),
        &thesis,
    )?];
    for paragraph in &pass.document.paragraphs {
        let text = text_to(pass, paragraph.span.end)?;
        levels.push(likelihood(
            pass,
            fill(wording::THESIS, &[("text", &text)]),
            &thesis,
        )?);
    }
    Ok(levels)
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

// ── References ───────────────────────────────────────────────────────────────

const PRONOUNS: &[&str] = &["he", "she", "it", "they", "him", "her", "them"];
const DETERMINERS: &[&str] = &[
    "the", "a", "an", "my", "his", "her", "their", "our", "its", "your", "this", "that", "these",
    "those",
];
/// Words that start a sentence without naming anything.
const OPENERS: &[&str] = &[
    "and", "but", "so", "then", "when", "while", "after", "before", "if", "because", "although",
    "in", "on", "at", "by", "for", "from", "with", "to", "of", "as", "there", "here", "now", "once",
    "not", "no", "every", "each", "some", "all", "most", "what", "who", "how", "why", "where", "i",
    "we", "you", "yet", "or", "nor", "one",
];

/// A pronoun and the things it could stand for, all placed in the document.
struct Pronoun {
    sentence: usize,
    span: Span,
    rivals: Vec<Span>,
}

/// The things named in `span` before `until`: names, and nouns behind a
/// determiner. A guess from the surface of the text, kept generous: the reader
/// is what says which of them are plausible.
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
            let noun = words.get(at + 1).copied();
            at += 1;
            noun.map(|noun| Span::new(word.span.start, noun.span.end))
        } else if capital
            && !PRONOUNS.contains(&lower.as_str())
            && !OPENERS.contains(&lower.as_str())
        {
            // A name of several words is one thing.
            let mut end = word.span.end;
            while let Some(next) = words.get(at + 1).filter(|next| {
                next.text.chars().next().is_some_and(char::is_uppercase)
                    && next.span.start == end + 1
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

/// The first pronoun of every sentence that could point at two things or more.
fn pronouns(document: &Document) -> Vec<Pronoun> {
    (0..document.sentences.len())
        .filter_map(|i| {
            let sentence = &document.sentences[i];
            let pronoun = document
                .words(sentence.span)
                .into_iter()
                .find(|w| PRONOUNS.contains(&w.text.to_lowercase().as_str()))?;
            let mut rivals = match i.checked_sub(1).map(|p| &document.sentences[p]) {
                Some(before) if before.paragraph == sentence.paragraph => {
                    named(document, before.span, pronoun.span.start)
                }
                _ => Vec::new(),
            };
            rivals.extend(named(document, sentence.span, pronoun.span.start));
            (rivals.len() >= 2).then_some(Pronoun {
                sentence: i,
                span: pronoun.span,
                rivals,
            })
        })
        .collect()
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
    for pronoun in pronouns(document) {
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
        let levels = pronoun
            .rivals
            .iter()
            .map(|rival| likelihood(pass, context.clone(), &format!(" {}", document.slice(*rival))))
            .collect::<anyhow::Result<Vec<f64>>>()?;
        let shares: Vec<f64> = levels.into_iter().map(f64::exp).collect();
        scores.extend(between(document, &pronoun, &shares));
    }
    Ok(scores)
}

fn divided_attention(pass: &Pass<'_>) -> anyhow::Result<Vec<Scored>> {
    let reader = pass.reader()?;
    let document = pass.document;
    let mut scores = Vec::new();
    for pronoun in pronouns(document) {
        pass.check()?;
        let from = pronoun
            .rivals
            .iter()
            .filter_map(|rival| document.sentence_at(rival.start))
            .map(|i| document.sentences[i].span.start)
            .min()
            .unwrap_or(pronoun.span.start);
        let end = document.sentences[pronoun.sentence].span.end;
        let local = |span: Span| (span.start - from, span.end - from);
        let weights = reader.attention(
            document.slice(Span::new(from, end)),
            vec![local(pronoun.span)],
            pronoun.rivals.iter().map(|r| local(*r)).collect(),
            pass.cancel,
        )?;
        scores.extend(between(document, &pronoun, &weights[0]));
    }
    Ok(scores)
}

// ── What the conclusion rests on ─────────────────────────────────────────────

/// Attention from the conclusion to each body paragraph, per character and
/// against the mean of its window: how many times its share each one gets.
fn attended(pass: &Pass<'_>) -> anyhow::Result<Vec<Scored>> {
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
        let keys = section
            .iter()
            .map(|p| place(*p))
            .collect::<anyhow::Result<Vec<_>>>()?;
        let weights = reader.attention(
            &packed.text,
            vec![place(document.paragraphs.len() - 1)?],
            keys.clone(),
            pass.cancel,
        )?;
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
        for paragraph in &section {
            let rest: Vec<usize> = section.iter().copied().filter(|p| p != paragraph).collect();
            let without = likelihood(pass, before(&rest), conclusion)?;
            scores.push(Scored::new(Unit::Paragraph(*paragraph), whole - without));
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
        scores.extend(section.iter().zip(given).zip(&sources).map(
            |((p, given), (start, end))| {
                Scored::new(Unit::Paragraph(*p), given / (end - start).max(1) as f64)
            },
        ));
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
            "There are three reasons for this. Two men left. Seven is prime. It took ten long winters.",
        );
        let found: Vec<bool> = (0..document.sentences.len())
            .map(|i| announces(&document, i))
            .collect();
        assert_eq!(found, [true, false, false, true]);
    }

    #[test]
    fn a_pronoun_is_weighed_between_the_things_named_before_it() {
        let document = parse("Peter sold the motorbike to Daniel Wu. He rarely talks about it.");
        let found = pronouns(&document);
        assert_eq!(found.len(), 1);
        let rivals: Vec<&str> = found[0].rivals.iter().map(|r| document.slice(*r)).collect();
        assert_eq!(rivals, ["Peter", "the motorbike", "Daniel Wu"]);
        assert_eq!(document.slice(found[0].span), "He");
        assert!(pronouns(&parse("Nobody came. It rained.")).is_empty());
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
