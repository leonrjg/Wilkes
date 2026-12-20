//! Signals from what the reader's layers hold, read out by a fitted direction
//! or probe, or by the dictionary features bound to the concept; and the two
//! judgements a generator is asked for.

use super::super::planters::Plant;
use super::super::reference::{Axis, LabelledSet, StatementKind};
use super::super::segment::content_key;
use super::super::types::{Cadence, EventKind, SignalUnit};
use super::{Concept, Need, Pass, Scored, Signal, Source, Trial, Unit, ALWAYS};
use crate::generate::tasks::draft_review::{check_claim, check_stance, Stance, Support};
use crate::read::{ReaderOperation, SpannedText};

const STATES: Need = Need::Reader(ReaderOperation::HiddenStates);

macro_rules! tone {
    ($axis:ident, $name:literal, $claim:literal, $event:expr) => {
        [
            Signal {
                id: concat!("tone.", $name, ".readout"),
                claim: $claim,
                unit: SignalUnit::Sentence,
                cadence: Cadence::Pause,
                needs: &[STATES, Need::Readout(Concept::Tone(Axis::$axis))],
                source: Source::States,
                event: $event,
                floor: ALWAYS,
                trial: Trial::HeldOut(Concept::Tone(Axis::$axis)),
                compute: |pass| sentences(pass, Concept::Tone(Axis::$axis), Means::Readout),
            },
            Signal {
                id: concat!("tone.", $name, ".features"),
                claim: $claim,
                unit: SignalUnit::Sentence,
                cadence: Cadence::Pause,
                needs: &[STATES, Need::Binding(Concept::Tone(Axis::$axis))],
                source: Source::Features,
                event: $event,
                floor: ALWAYS,
                trial: Trial::HeldOut(Concept::Tone(Axis::$axis)),
                compute: |pass| sentences(pass, Concept::Tone(Axis::$axis), Means::Features),
            },
        ]
    };
}

const HEDGING: [Signal; 2] = tone!(
    Hedging,
    "hedging",
    "This sentence is hedged",
    Some(EventKind::Hedged)
);
const CONCRETENESS: [Signal; 2] = tone!(
    Concreteness,
    "concreteness",
    "This sentence is concrete",
    None
);
const FORMALITY: [Signal; 2] = tone!(Formality, "formality", "This sentence is formal", None);
const WARMTH: [Signal; 2] = tone!(Warmth, "warmth", "This sentence is warm", None);

pub(super) const SIGNALS: &[Signal] = &[
    HEDGING[0],
    HEDGING[1],
    CONCRETENESS[0],
    CONCRETENESS[1],
    FORMALITY[0],
    FORMALITY[1],
    WARMTH[0],
    WARMTH[1],
    Signal {
        id: "doubt.entity",
        claim: "The reader doubts this claim about something named",
        unit: SignalUnit::Sentence,
        cadence: Cadence::Pause,
        needs: &[STATES, Need::Readout(Concept::Doubt)],
        source: Source::States,
        event: Some(EventKind::Doubt),
        floor: ALWAYS,
        trial: Trial::HeldOutStatements(StatementKind::Entity),
        compute: |pass| doubted(pass, Some(StatementKind::Entity)),
    },
    Signal {
        id: "doubt.numeric",
        claim: "The reader doubts this number or comparison",
        unit: SignalUnit::Sentence,
        cadence: Cadence::Pause,
        needs: &[STATES, Need::Readout(Concept::Doubt)],
        source: Source::States,
        event: Some(EventKind::Doubt),
        floor: ALWAYS,
        trial: Trial::HeldOutStatements(StatementKind::Numeric),
        compute: |pass| doubted(pass, Some(StatementKind::Numeric)),
    },
    Signal {
        id: "doubt.general",
        claim: "The reader doubts this general claim",
        unit: SignalUnit::Sentence,
        cadence: Cadence::Pause,
        needs: &[STATES, Need::Readout(Concept::Doubt)],
        source: Source::States,
        event: Some(EventKind::Doubt),
        floor: ALWAYS,
        trial: Trial::HeldOutStatements(StatementKind::General),
        compute: |pass| doubted(pass, Some(StatementKind::General)),
    },
    Signal {
        id: "claim.check",
        claim: "The passages nearest to this claim do not support it",
        unit: SignalUnit::Sentence,
        cadence: Cadence::Idle,
        needs: &[
            Need::Generator,
            Need::Embedder,
            Need::Library,
            STATES,
            Need::Readout(Concept::Doubt),
        ],
        source: Source::Generator,
        event: Some(EventKind::UncoveredClaim),
        floor: 0.5,
        trial: Trial::Labelled(LabelledSet::Claims),
        compute: unsupported,
    },
    Signal {
        id: "ending.stance",
        claim: "The conclusion does not stand by the thesis",
        unit: SignalUnit::Document,
        cadence: Cadence::Idle,
        needs: &[Need::Generator, Need::Thesis],
        source: Source::Generator,
        event: Some(EventKind::EndingDisagrees),
        floor: 0.5,
        trial: Trial::Contrast(Plant::OppositeEnding),
        compute: stance,
    },
];

/// How a concept is read off the states.
#[derive(Clone, Copy)]
enum Means {
    Readout,
    Features,
}

/// What `means` can read off this reader, in an order of its own: fitted on it,
/// each is one more number from the same pass over a text.
fn probes(pass: &Pass<'_>, means: Means) -> Vec<Concept> {
    let fitted = &pass.dependencies.fitted;
    Concept::ALL
        .into_iter()
        .filter(|concept| match means {
            Means::Readout => fitted.readouts.contains_key(concept),
            Means::Features => fitted.bindings.contains_key(concept),
        })
        .collect()
}

/// For every span of every item, a number for each of `concepts`.
fn measure(
    pass: &Pass<'_>,
    concepts: &[Concept],
    means: Means,
    items: Vec<SpannedText>,
) -> anyhow::Result<Vec<Vec<Vec<f64>>>> {
    pass.check()?;
    let fitted = &pass.dependencies.fitted;
    let (readouts, bindings) = match means {
        Means::Readout => (
            concepts
                .iter()
                .map(|c| fitted.readouts[c].clone())
                .collect(),
            Vec::new(),
        ),
        Means::Features => (
            Vec::new(),
            concepts
                .iter()
                .map(|c| fitted.bindings[c].clone())
                .collect(),
        ),
    };
    pass.reader()?
        .measure(items, readouts, bindings, pass.cancel)
}

fn sentences(pass: &Pass<'_>, concept: Concept, means: Means) -> anyhow::Result<Vec<Scored>> {
    sentences_where(pass, concept, means, |_| true)
}

/// How far the reader doubts each claim of one kind, or of any. One probe
/// serves them all; what differs is how far it is to be trusted.
fn doubted(pass: &Pass<'_>, kind: Option<StatementKind>) -> anyhow::Result<Vec<Scored>> {
    sentences_where(pass, Concept::Doubt, Means::Readout, |text| {
        // A question asserts nothing that could be doubted.
        !text.trim_end().ends_with('?') && kind.is_none_or(|k| StatementKind::of(text) == k)
    })
}

/// Each sentence `wanted`, read on its own as the items the concept was fitted
/// on are. Only those not measured before are sent.
fn sentences_where(
    pass: &Pass<'_>,
    concept: Concept,
    means: Means,
    wanted: impl Fn(&str) -> bool,
) -> anyhow::Result<Vec<Scored>> {
    let document = pass.document;
    let asked: Vec<usize> = (0..document.sentences.len())
        .filter(|&i| wanted(&document.sentences[i].text))
        .collect();
    let model = pass.reader()?.identity().id();
    let how = match means {
        Means::Readout => "readout",
        Means::Features => "features",
    };
    let keys: Vec<_> = asked
        .iter()
        .map(|&i| content_key(&document.sentences[i].text))
        .collect();
    let key = |probe: Concept, i: usize| format!("{how}:{}:{model}:{}", probe.id(), keys[i]);
    let mut scores: Vec<_> = (0..asked.len())
        .map(|i| pass.known(&key(concept, i)))
        .collect();
    let missing: Vec<_> = (0..asked.len()).filter(|&i| scores[i].is_none()).collect();
    if !missing.is_empty() {
        let probes = probes(pass, means);
        let own = probes
            .iter()
            .position(|probe| *probe == concept)
            .ok_or_else(|| anyhow::anyhow!("{} is not fitted on this reader", concept.id()))?;
        // Each fitted probe shares the same single span over the sentence.
        let items = missing
            .iter()
            .map(|&i| {
                let text = document.sentences[asked[i]].text.clone();
                let spans = vec![(0, text.chars().count())];
                SpannedText { text, spans }
            })
            .collect();
        for (i, spans) in missing
            .into_iter()
            .zip(measure(pass, &probes, means, items)?)
        {
            let sentence = &spans[0];
            for (probe, score) in probes.iter().zip(sentence) {
                pass.keep(key(*probe, i), *score);
            }
            scores[i] = Some(sentence[own]);
        }
    }
    asked
        .into_iter()
        .zip(scores)
        .map(|(i, score)| {
            Ok(Scored::new(
                Unit::Sentence(i),
                score.ok_or_else(|| anyhow::anyhow!("Sentence {i} was not measured"))?,
            ))
        })
        .collect()
}

/// Claims put to the generator in one pass: the ones doubted most.
const CHECKED_CLAIMS: usize = 5;

fn unsupported(pass: &Pass<'_>) -> anyhow::Result<Vec<Scored>> {
    let dependencies = pass.dependencies;
    let (Some(generator), Some(library)) = (
        dependencies.generator.as_deref(),
        dependencies.library.as_deref(),
    ) else {
        anyhow::bail!("Checking a claim needs a generator and a library");
    };
    let mut claims = doubted(pass, None)?;
    claims.sort_by(|a, b| b.score.total_cmp(&a.score));
    claims.truncate(CHECKED_CLAIMS);
    let indices: Vec<usize> = claims
        .iter()
        .filter_map(|scored| match scored.unit {
            Unit::Sentence(i) => Some(i),
            _ => None,
        })
        .collect();
    let texts: Vec<&str> = indices
        .iter()
        .map(|i| pass.document.sentences[*i].text.as_str())
        .collect();
    let vectors = pass.embed_with_main(&texts)?;
    let passages = library.nearest(&vectors)?;
    let mut scores = Vec::new();
    for ((index, text), near) in indices.iter().zip(&texts).zip(passages) {
        let mut sources: Vec<String> = near.into_iter().map(|n| n.text).collect();
        sources.extend(
            pass.brief
                .notes
                .iter()
                .filter(|n| !n.trim().is_empty())
                .cloned(),
        );
        if sources.is_empty() {
            continue;
        }
        let key = format!(
            "claim:{}:{}:{}",
            generator.model_id(),
            content_key(text),
            content_key(&sources.join("\n"))
        );
        let score = pass.number(key, || {
            Ok(match check_claim(generator, text, &sources)? {
                Support::Supported => 0.0,
                Support::Contradicted | Support::NotCovered => 1.0,
            })
        })?;
        scores.push(Scored::new(Unit::Sentence(*index), score));
    }
    Ok(scores)
}

fn stance(pass: &Pass<'_>) -> anyhow::Result<Vec<Scored>> {
    let last = pass.document.paragraphs.len().saturating_sub(1);
    if !pass.document.is_conclusion(last) {
        return Ok(Vec::new());
    }
    let generator = pass
        .dependencies
        .generator
        .as_deref()
        .ok_or_else(|| anyhow::anyhow!("No generator is attached"))?;
    let conclusion = &pass.document.paragraphs[last];
    let thesis = pass.brief.thesis.trim();
    let key = format!(
        "stance:{}:{}:{}",
        generator.model_id(),
        content_key(thesis),
        conclusion.key
    );
    let score = pass.number(key, || {
        Ok(match check_stance(generator, thesis, &conclusion.text)? {
            Stance::Disagrees => 1.0,
            Stance::Agrees | Stance::Unrelated => 0.0,
        })
    })?;
    Ok(vec![Scored::new(Unit::Paragraph(last), score)])
}

#[cfg(all(test, feature = "test-utils"))]
mod probe_tests {
    use std::sync::{Arc, Mutex};

    use tokio_util::sync::CancellationToken;

    use super::super::super::segment::{Document, IdSource};
    use super::super::super::types::Brief;
    use super::super::{Cache, Dependencies};
    use super::*;
    use crate::models::progress::ProgressTx;
    use crate::read::{
        CharSpan, LinearReadout, ReadOperation, ReadResult, Reader, ReaderEngine, ReaderIdentity,
        ReaderReport,
    };

    /// Scores a span by its length and the probe by its bias, and keeps the
    /// texts of each request.
    struct Lengths(ReaderReport, Mutex<Vec<Vec<String>>>);

    impl Reader for Lengths {
        fn perform_reporting(
            &self,
            operation: ReadOperation,
            _: Option<&ProgressTx>,
            _: &CancellationToken,
        ) -> anyhow::Result<ReadResult> {
            let ReadOperation::Measure {
                items, readouts, ..
            } = operation
            else {
                anyhow::bail!("only measured here");
            };
            assert!(items
                .iter()
                .all(|item| item.spans == [(0, item.text.chars().count())]));
            let texts = items.iter().map(|item| item.text.clone()).collect();
            self.1.lock().unwrap().push(texts);
            let score = |(start, end): CharSpan| {
                let length = (end - start) as f64;
                readouts.iter().map(|r| length + r.bias).collect()
            };
            Ok(ReadResult::Measure {
                items: items
                    .iter()
                    .map(|item| item.spans.iter().map(|span| score(*span)).collect())
                    .collect(),
            })
        }
        fn model_id(&self) -> &str {
            "lengths"
        }
        fn report(&self) -> &ReaderReport {
            &self.0
        }
        fn identity(&self) -> ReaderIdentity {
            ReaderIdentity::of(ReaderEngine::Mlx, "lengths", &self.0)
        }
    }

    #[test]
    fn a_sentence_is_read_once_for_every_probe_and_each_gets_its_own_score() {
        let reader = Arc::new(Lengths(
            ReaderReport {
                operations: vec![ReaderOperation::HiddenStates],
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
            Mutex::default(),
        ));
        let mut dependencies = Dependencies {
            reader: Some(reader.clone()),
            ..Dependencies::default()
        };
        let bias = |concept: Concept| {
            let at = Concept::ALL.iter().position(|c| *c == concept).unwrap();
            1000.0 * (at + 1) as f64
        };
        for concept in Concept::ALL {
            dependencies.fitted.readouts.insert(
                concept,
                LinearReadout {
                    layer: 0,
                    weights: Vec::new(),
                    bias: bias(concept),
                },
            );
        }
        let document = Document::parse(
            "The tokamak hums. It is so. Does the divertor glow?",
            None,
            &mut IdSource::default(),
        );
        let (cache, cancel, brief) = (Cache::default(), CancellationToken::new(), Brief::default());
        let pass = Pass {
            document: &document,
            brief: &brief,
            dependencies: &dependencies,
            cache: &cache,
            cancel: &cancel,
            reading: None,
        };
        for axis in [
            Axis::Hedging,
            Axis::Concreteness,
            Axis::Formality,
            Axis::Warmth,
        ] {
            let concept = Concept::Tone(axis);
            let found = sentences(&pass, concept, Means::Readout).unwrap();
            let scores: Vec<f64> = found.iter().map(|s| s.score - bias(concept)).collect();
            assert_eq!(scores, [17.0, 9.0, 23.0]);
        }
        let doubted = doubted(&pass, None).unwrap();
        assert_eq!(doubted.len(), 2);
        assert_eq!(doubted[0].score, 17.0 + bias(Concept::Doubt));
        let asked = reader.1.lock().unwrap();
        assert_eq!(asked.len(), 1);
        assert_eq!(asked[0].len(), 3);
    }
}
