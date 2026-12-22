//! What a model trained to check reasoning makes of the draft, sentence by
//! sentence: see [`crate::read::verify`].

use super::super::segment::content_key;
use super::super::types::{Cadence, EventKind, SignalUnit};
use super::super::windows::{budget_characters, local_windows};
use super::{Need, Pass, Scored, Signal, Source, Trial, Unit, ALWAYS};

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

/// How likelier each sentence is to fail than to hold, given those before it.
///
/// What a sentence is given depends only on the text up to its end, so after an
/// edit only those from there on are judged again.
fn unsound(pass: &Pass<'_>) -> anyhow::Result<Vec<Scored>> {
    let verifier = pass
        .dependencies
        .verifier
        .as_ref()
        .ok_or_else(|| anyhow::anyhow!("No verifier is attached"))?;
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
        // On one line each: where a draft is wrapped says nothing about it.
        let steps: Vec<String> = read
            .iter()
            .map(|&i| {
                let words = document.sentences[i].text.split_whitespace();
                words.collect::<Vec<_>>().join(" ")
            })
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
        ReadOperation, ReadResult, Reader, ReaderEngine, ReaderIdentity, ReaderOperation,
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
            assert_eq!(answers, ("incorrect".to_string(), "correct".to_string()));
            let item = items.remove(0);
            self.1.lock().unwrap().push((item.text, item.places.len()));
            Ok(ReadResult::Judgements {
                items: vec![item.places.iter().map(|&place| place as f64).collect()],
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
                attention_layers: Vec::new(),
                hidden_size: 1,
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
}
