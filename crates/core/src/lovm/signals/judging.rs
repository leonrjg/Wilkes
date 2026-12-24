//! What a model trained to check reasoning makes of the draft, sentence by
//! sentence: see [`crate::read::verify`].

use super::super::segment::{content_key, Document};
use super::super::types::{Cadence, EventKind, SignalUnit};
use super::super::windows::{budget_characters, local_windows};
use super::{Need, Pass, Scored, Signal, Source, Trial, Unit, ALWAYS};
use crate::read::explain::StepInText;

/// Characters of a draft the verifier is given around one sentence it writes
/// about. It reads them for every such sentence, so this is most of the wait
/// before it starts to write.
const EXPLAINED_CHARS: usize = 6_000;

pub(super) const SIGNALS: &[Signal] = &[Signal {
    id: "step.unsound",
    claim: "This does not seem to hold, or to follow from what comes before it",
    unit: SignalUnit::Sentence,
    cadence: Cadence::Idle,
    needs: &[Need::Verifier],
    source: Source::Verifier,
    event: Some(EventKind::Unsound),
    floor: ALWAYS,
    trial: Trial::Given,
    compute: unsound,
}];

/// How likelier each sentence is to fail than to hold.
fn unsound(pass: &Pass<'_>) -> anyhow::Result<Vec<Scored>> {
    if pass.verifier()?.judges_in_writing() {
        reviewed(pass)
    } else {
        judged(pass)
    }
}

/// By a review of each, which reads what comes after it too: an edit has every
/// sentence near it reviewed again. Each is kept as it is done, so a pass that
/// is withdrawn is gone on with by the next.
fn reviewed(pass: &Pass<'_>) -> anyhow::Result<Vec<Scored>> {
    (0..pass.document.sentences.len())
        .map(|index| {
            pass.check()?;
            let review = pass.review(&step_in_text(pass.document, index), &mut |_| {})?;
            let doubt = review
                .doubt
                .ok_or_else(|| anyhow::anyhow!("The verifier wrote a review without a verdict"))?;
            Ok(Scored::new(Unit::Sentence(index), doubt))
        })
        .collect()
}

/// What the verifier finds wrong with a sentence it doubts. `show` is given it
/// piece by piece, as it is written.
pub fn why(
    pass: &Pass<'_>,
    sentence: usize,
    show: &mut dyn FnMut(&str),
) -> anyhow::Result<String> {
    let review = pass.review(&step_in_text(pass.document, sentence), show)?;
    anyhow::ensure!(!review.explanation.is_empty(), "The model explained nothing");
    Ok(review.explanation)
}

/// The sentences the verifier doubts, the first `limit` of them, each with what
/// it says is wrong.
pub(in crate::lovm) fn corrections(
    pass: &Pass<'_>,
    limit: usize,
) -> anyhow::Result<Vec<(usize, String)>> {
    let above = pass.verifier()?.doubted_above();
    unsound(pass)?
        .into_iter()
        .filter(|scored| scored.score > above)
        .filter_map(|scored| match scored.unit {
            Unit::Sentence(index) => Some(index),
            _ => None,
        })
        .take(limit)
        .map(|index| {
            pass.check()?;
            Ok((index, why(pass, index, &mut |_| {})?))
        })
        .collect()
}

/// A sentence among those nearest to it.
fn step_in_text(document: &Document, index: usize) -> StepInText {
    let length = |i: usize| document.sentences[i].text.chars().count();
    let (mut first, mut last) = (index, index);
    let mut taken = length(index);
    // Outwards from the sentence, so that what is left out is what is furthest
    // from it.
    loop {
        let before = first.checked_sub(1);
        let after = Some(last + 1).filter(|&i| i < document.sentences.len());
        let next = match (before, after) {
            (Some(before), Some(after)) if index - before <= after - index => before,
            (_, Some(after)) => after,
            (Some(before), None) => before,
            (None, None) => break,
        };
        taken += length(next);
        if taken > EXPLAINED_CHARS {
            break;
        }
        first = first.min(next);
        last = last.max(next);
    }
    StepInText {
        steps: document.sentences[first..=last]
            .iter()
            .map(|sentence| sentence.on_one_line())
            .collect(),
        index: index - first,
        skipped: first,
    }
}

/// In one reading of the text, each sentence given those before it.
///
/// What a sentence is given depends only on the text up to its end, so after an
/// edit only those from there on are judged again.
fn judged(pass: &Pass<'_>) -> anyhow::Result<Vec<Scored>> {
    let verifier = pass.verifier()?;
    let document = pass.document;
    let model = verifier.identity().id();
    // A third is left for what the format puts around every sentence.
    let budget = budget_characters(verifier.reader().report()) * 2 / 3;
    let mut scores = Vec::new();
    for window in local_windows(document, pass.brief, budget) {
        pass.check()?;
        let read: Vec<usize> = (0..document.sentences.len())
            .filter(|&i| {
                let span = document.sentences[i].span;
                window.span.start <= span.start && span.end <= window.span.end
            })
            .collect();
        let steps: Vec<String> = read
            .iter()
            .map(|&i| document.sentences[i].on_one_line())
            .collect();
        let mut so_far = model.clone();
        let keys: Vec<String> = steps
            .iter()
            .map(|step| {
                so_far = content_key(&format!("{so_far}\n{step}"));
                format!("step:{so_far}")
            })
            .collect();
        let judged: Vec<usize> = (0..read.len())
            .filter(|&step| {
                window
                    .scored
                    .contains(&document.sentences[read[step]].paragraph)
            })
            .collect();
        let asked: Vec<String> = judged.iter().map(|&step| keys[step].clone()).collect();
        let found = pass.numbers(&asked, |missing| {
            let wanted: Vec<usize> = missing.iter().map(|&i| judged[i]).collect();
            verifier.judge(&steps, &wanted, pass.cancel)
        })?;
        scores.extend(
            judged
                .iter()
                .zip(found)
                .map(|(&step, score)| Scored::new(Unit::Sentence(read[step]), score)),
        );
    }
    Ok(scores)
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex};

    use tokio_util::sync::CancellationToken;

    use super::super::super::segment::{Document, IdSource};
    use super::super::super::types::Brief;
    use super::super::{Cache, Dependencies};
    use super::*;
    use crate::models::progress::ProgressTx;
    use crate::read::verify::Verifier;
    use crate::read::{
        ExpectedText, ReadOperation, ReadResult, Reader, ReaderEngine, ReaderIdentity, ReaderOperation,
        ReaderReport,
    };

    const MODEL: &str = "ryokamoi/Qwen-2.5-7B-FoVer-PRM-2026";

    /// Scores each place by its number in the text, and keeps what it was asked.
    struct Counting(ReaderReport, Mutex<Vec<(String, usize)>>);

    impl Reader for Counting {
        fn perform_reporting(
            &self,
            operation: ReadOperation,
            _: Option<&ProgressTx>,
            _: &CancellationToken,
        ) -> anyhow::Result<ReadResult> {
            let ReadOperation::Judgements { mut items, answers } = operation else {
                anyhow::bail!("only judges here");
            };
            assert_eq!(answers, ["incorrect", "correct"]);
            let item = items.remove(0);
            self.1.lock().unwrap().push((item.text, item.places.len()));
            Ok(ReadResult::Judgements {
                items: vec![item.places.iter().map(|&place| vec![place as f64, 0.0]).collect()],
            })
        }
        fn model_id(&self) -> &str {
            MODEL
        }
        fn report(&self) -> &ReaderReport {
            &self.0
        }
        fn identity(&self) -> ReaderIdentity {
            ReaderIdentity::of(ReaderEngine::Mlx, MODEL, &self.0)
        }
    }

    fn judging(available_bytes: u64) -> (Arc<Counting>, Dependencies) {
        let reader = Arc::new(Counting(
            ReaderReport {
                operations: vec![ReaderOperation::TokenLogprobs],
                layers: 1,
                context_length: 4096,
                precision: "8-bit".into(),
                revision: "1".into(),
                tokenizer: "T".into(),
                device: "cpu".into(),
                resident_bytes: 1,
                bytes_per_token: 1,
                available_bytes,
            },
            Mutex::default(),
        ));
        let dependencies = Dependencies {
            verifier: Some(Verifier::of(reader.clone()).unwrap()),
            ..Dependencies::default()
        };
        (reader, dependencies)
    }

    fn sentences(scores: &[Scored]) -> Vec<usize> {
        scores
            .iter()
            .map(|scored| match scored.unit {
                Unit::Sentence(i) => i,
                other => panic!("{other:?}"),
            })
            .collect()
    }

    #[test]
    fn only_what_an_edit_can_have_changed_is_judged_again() {
        let (reader, dependencies) = judging(1 << 30);
        let (cache, cancel, brief) =
            (Cache::default(), CancellationToken::new(), Brief::default());
        let run = |text: &str| {
            let document = Document::parse(text, None, &mut IdSource::default());
            let scores = unsound(&Pass {
                document: &document,
                brief: &brief,
                dependencies: &dependencies,
                cache: &cache,
                cancel: &cancel,
                reading: None,
            })
            .unwrap();
            sentences(&scores)
        };
        let asked = || std::mem::take(&mut *reader.1.lock().unwrap());

        assert_eq!(run("It rains. Does it?\n\nSo take a coat."), [0, 1, 2]);
        let first = asked();
        assert_eq!(first.len(), 1);
        assert_eq!(first[0].1, 3);
        assert!(!first[0].0.ends_with("correct<|im_end|>\n"));

        assert_eq!(run("It\nrains. Does it?\n\nSo take\na coat."), [0, 1, 2]);
        assert!(asked().is_empty());
        assert_eq!(run("It rains. Does it?\n\nSo take a hat."), [0, 1, 2]);
        assert_eq!(asked()[0].1, 1);
        assert_eq!(run("It snows. Does it?\n\nSo take a hat."), [0, 1, 2]);
        assert_eq!(asked()[0].1, 3);
    }

    #[test]
    fn a_draft_past_the_window_is_judged_in_parts_and_each_sentence_once() {
        // The least a window can be.
        let (reader, dependencies) = judging(1);
        // No two alike, or a window would be answered from another's.
        let paragraph = |year: usize| {
            format!("The ferry stopped in {year} because of the ice. ").repeat(6)
        };
        let text = (1900..1912).map(paragraph).collect::<Vec<_>>().join("\n\n");
        let document = Document::parse(&text, None, &mut IdSource::default());
        let scores = unsound(&Pass {
            document: &document,
            brief: &Brief::default(),
            dependencies: &dependencies,
            cache: &Cache::default(),
            cancel: &CancellationToken::new(),
            reading: None,
        })
        .unwrap();
        assert_eq!(
            sentences(&scores),
            (0..document.sentences.len()).collect::<Vec<_>>()
        );
        assert!(reader.1.lock().unwrap().len() > 1);
    }

    #[test]
    fn a_sentence_is_written_about_among_those_nearest_to_it() {
        // Wrapped, as a draft may be, and longer than what is read again.
        let text: String = (0..200)
            .map(|i| format!("Sentence {i} goes on\nfor a while about nothing in particular. "))
            .collect();
        let document = Document::parse(&text, None, &mut IdSource::default());
        for index in [0, 100, 199] {
            let found = step_in_text(&document, index);
            let start = format!("Sentence {index} goes on for a while");
            assert!(found.steps[found.index].starts_with(&start), "{index}");
            assert_eq!(found.skipped + found.index, index);
            let taken: usize = found.steps.iter().map(|step| step.chars().count()).sum();
            assert!((5_000..=6_000).contains(&taken), "{index}: {taken}");
        }
        let middle = step_in_text(&document, 100);
        let after = middle.steps.len() - 1 - middle.index;
        assert!(middle.index.abs_diff(after) <= 1, "as much before it as after");
    }

    /// Writes the same of every step, and doubts those with "coat" in them, or
    /// the last when it judges a text in one reading.
    /// Withdraws the pass on being asked for its `stop`th line.
    struct Writing {
        model: &'static str,
        report: ReaderReport,
        lines: Mutex<Vec<String>>,
        stop: Option<(usize, CancellationToken)>,
    }

    impl Reader for Writing {
        fn perform_reporting(
            &self,
            operation: ReadOperation,
            _: Option<&ProgressTx>,
            cancel: &CancellationToken,
        ) -> anyhow::Result<ReadResult> {
            Ok(match operation {
                ReadOperation::Expectations { mut contexts, .. } => {
                    let mut lines = self.lines.lock().unwrap();
                    lines.push(contexts.remove(0));
                    if let Some((at, stop)) = &self.stop {
                        if lines.len() == *at {
                            stop.cancel();
                        }
                    }
                    if cancel.is_cancelled() {
                        return Err(crate::read::ReadCancelled.into());
                    }
                    ReadResult::Expectations {
                        items: vec![Some(ExpectedText {
                            text: " Coats do not follow.".into(),
                            logprob: 0.0,
                            tokens: 5,
                        })],
                    }
                }
                ReadOperation::Judgements { items, .. } => {
                    let score = |doubted: bool| vec![if doubted { 2.0 } else { -2.0 }, 0.0];
                    let places = items[0].places.len();
                    let scores = match items[0].text.split_once("Current step:\n") {
                        Some((_, rest)) => {
                            vec![score(rest.lines().next().unwrap().contains("coat"))]
                        }
                        None => (1..=places).map(|place| score(place == places)).collect(),
                    };
                    ReadResult::Judgements { items: vec![scores] }
                }
                other => anyhow::bail!("not asked here: {other:?}"),
            })
        }
        fn model_id(&self) -> &str {
            self.model
        }
        fn report(&self) -> &ReaderReport {
            &self.report
        }
        fn identity(&self) -> ReaderIdentity {
            ReaderIdentity::of(ReaderEngine::Mlx, self.model, &self.report)
        }
    }

    fn writing(
        model: &'static str,
        stop: Option<(usize, CancellationToken)>,
    ) -> (Arc<Writing>, Dependencies) {
        let reader = Arc::new(Writing {
            model,
            report: judging(1 << 30).0 .0.clone(),
            lines: Mutex::default(),
            stop,
        });
        let dependencies = Dependencies {
            verifier: Some(Verifier::of(reader.clone()).unwrap()),
            ..Dependencies::default()
        };
        (reader, dependencies)
    }

    const TEXT: &str = "It rains. Does it?\n\nSo take a coat.";

    #[test]
    fn one_that_judges_in_writing_goes_on_where_it_was_stopped_and_has_the_reason_ready() {
        const REVIEWER: &str = "skylenage-ai/GPRM-4B";
        let document = Document::parse(TEXT, None, &mut IdSource::default());
        let (cache, brief) = (Cache::default(), Brief::default());
        let run = |dependencies: &Dependencies, cancel: &CancellationToken| {
            let pass = Pass {
                document: &document,
                brief: &brief,
                dependencies,
                cache: &cache,
                cancel,
                reading: None,
            };
            unsound(&pass)
        };
        // Three lines for each sentence, so this is in the third.
        let cancel = CancellationToken::new();
        let (_, stopped) = writing(REVIEWER, Some((8, cancel.clone())));
        assert!(crate::read::is_cancelled(&run(&stopped, &cancel).unwrap_err()));

        let (reader, dependencies) = writing(REVIEWER, None);
        let cancel = CancellationToken::new();
        let scores = run(&dependencies, &cancel).unwrap();
        assert_eq!(reader.lines.lock().unwrap().len(), 3);
        let above = dependencies.verifier.as_ref().unwrap().doubted_above();
        let doubted: Vec<bool> = scores.iter().map(|scored| scored.score > above).collect();
        assert_eq!(doubted, [false, false, true]);

        let mut shown = String::new();
        let pass = Pass {
            document: &document,
            brief: &brief,
            dependencies: &dependencies,
            cache: &cache,
            cancel: &cancel,
            reading: None,
        };
        let said = why(&pass, 2, &mut |piece| shown.push_str(piece)).unwrap();
        assert_eq!((said.as_str(), shown.as_str()), ("Coats do not follow.", "Coats do not follow."));
        assert_eq!(reader.lines.lock().unwrap().len(), 3);
    }

    #[test]
    fn what_is_wrong_is_written_only_of_what_is_doubted() {
        let document = Document::parse(TEXT, None, &mut IdSource::default());
        let (reader, dependencies) = writing(MODEL, None);
        let pass = Pass {
            document: &document,
            brief: &Brief::default(),
            dependencies: &dependencies,
            cache: &Cache::default(),
            cancel: &CancellationToken::new(),
            reading: None,
        };
        let written = corrections(&pass, usize::MAX).unwrap();
        assert_eq!(written, [(2, "Coats do not follow.".to_string())]);
        assert_eq!(reader.lines.lock().unwrap().len(), 1);
        assert!(corrections(&pass, 0).unwrap().is_empty());
    }

    #[test]
    fn one_that_judges_in_a_word_is_asked_for_its_reason_once() {
        let document = Document::parse(TEXT, None, &mut IdSource::default());
        let (reader, dependencies) = writing(MODEL, None);
        let pass = Pass {
            document: &document,
            brief: &Brief::default(),
            dependencies: &dependencies,
            cache: &Cache::default(),
            cancel: &CancellationToken::new(),
            reading: None,
        };
        for _ in 0..2 {
            assert_eq!(why(&pass, 1, &mut |_| {}).unwrap(), "Coats do not follow.");
        }
        let lines = reader.lines.lock().unwrap();
        assert_eq!(lines.len(), 1);
        // Asked behind its own answer, of the sentence and none after it.
        let (before, asked) = lines[0].rsplit_once("incorrect<|im_end|>").unwrap();
        assert!(before.contains("Does it?") && !lines[0].contains("coat"));
        assert!(asked.contains("What is the mistake"));
    }
}
