//! Signals from reading the draft: how expected its words are, and how likely
//! the reader finds one continuation against another.

use super::super::planters::Plant;
use super::super::reference::LabelledSet;
use super::super::segment::{content_key, Document};
use super::super::types::{Cadence, EventKind, SignalUnit, Span};
use super::super::wording::{self, fill, Choice};
use super::{
    cosine, Need, Pass, Scored, Signal, Source, Trial, Unit, ALWAYS, PREDICTABLE,
};
use crate::generate::tasks::draft_review::rival_thesis;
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
        // Feeds the Predictability lens and the Surprise profile rather than
        // emitting noisy inline `Book` badges.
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
    // Two ways of putting "this paragraph leads away from the thesis" to a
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
];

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

// ── Paragraph breaks ─────────────────────────────────────────────────────────

/// Asked in document order, so that the reader can reuse prefixes.
fn missing_break(pass: &Pass<'_>) -> anyhow::Result<Vec<Scored>> {
    let (units, ends): (Vec<_>, Vec<_>) = pass
        .document
        .sentences
        .windows(2)
        .enumerate()
        .filter(|(_, pair)| pair[0].paragraph == pair[1].paragraph)
        .map(|(i, pair)| (Unit::Sentence(i + 1), pair[0].span.end))
        .unzip();
    Ok(units
        .into_iter()
        .zip(choices_at(pass, &wording::PARAGRAPH_BREAK, &ends)?)
        .map(|(unit, p)| Scored::new(unit, p))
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

fn chances(pass: &Pass<'_>, choice: &Choice, contexts: Vec<String>) -> anyhow::Result<Vec<f64>> {
    let reader = pass.reader()?;
    let model = reader.identity().id();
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
                _ => None,
            });
            Ok(match operation {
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

    /// Expects every word alike, but for one with nothing before it.
    struct Opening(ReaderReport);

    impl Reader for Opening {
        fn perform_reporting(
            &self,
            operation: ReadOperation,
            _: Option<&ProgressTx>,
            _: &CancellationToken,
        ) -> anyhow::Result<ReadResult> {
            let ReadOperation::TokenLogprobs { context, text, .. } = operation else {
                anyhow::bail!("only read here")
            };
            // Five characters a token, over the spaces as a tokenizer goes.
            let length = text.chars().count();
            let tokens = (0..length.div_ceil(5))
                .map(|i| TokenLogprob {
                    start: i * 5,
                    end: (i * 5 + 5).min(length),
                    logprob: if i == 0 && context.is_empty() { -30.0 } else { -2.0 },
                    alternatives: Vec::new(),
                })
                .collect();
            Ok(ReadResult::TokenLogprobs(crate::read::TokenLogprobs {
                tokens,
                expected: None,
            }))
        }
        fn model_id(&self) -> &str {
            "opening"
        }
        fn report(&self) -> &ReaderReport {
            &self.0
        }
        fn identity(&self) -> ReaderIdentity {
            ReaderIdentity::of(ReaderEngine::Mlx, "opening", &self.0)
        }
    }

    #[test]
    fn the_first_word_of_a_draft_is_no_surprise_whether_or_not_it_fits_one_window() {
        let paragraphs = |count: usize| {
            let text = vec!["Trams run late here. Nobody seems to mind."; count].join("\n\n");
            Document::parse(&text, None, &mut IdSource::default())
        };
        for (document, several) in [(paragraphs(2), false), (paragraphs(400), true)] {
            let report = echo().0.clone();
            let windows = super::super::super::windows::local_windows(
                &document,
                &Brief::default(),
                super::super::super::windows::budget_characters(&report),
            );
            assert_eq!(windows.len() > 1, several);
            let dependencies = Dependencies {
                reader: Some(Arc::new(Opening(report))),
                ..Dependencies::default()
            };
            let pass = Pass {
                document: &document,
                brief: &Brief::default(),
                dependencies: &dependencies,
                cache: &Cache::default(),
                cancel: &CancellationToken::new(),
                reading: None,
            };
            assert_eq!(pass.tokens().unwrap()[0].start, 5);
            let scores = spikes(&pass).unwrap();
            assert_eq!(scores.len(), document.sentences.len());
            assert!(scores.iter().all(|scored| scored.score == 2.0));
        }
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
        likelihood_batch(&pass, vec![(context, candidate)]).unwrap();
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
        assert_eq!(variants.len(), 2);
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
        // Five boundaries with all four candidates.
        assert_eq!(
            of("continuations").collect::<Vec<_>>(),
            [5 * (1 + RIVALS)]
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
