//! What a generator adds to a reading of a draft: saying an event in words, the
//! reader's remark in the margin, a rewrite to try, and two judgements that are
//! answered from a closed set.

use std::ops::ControlFlow;

use serde::{Deserialize, Serialize};

use super::prose::generate_to_sentence_boundary;
use crate::generate::{
    truncate_chars, Constraint, Generated, GenerationRequest, Generator, Sampling, StopReason,
};

const MAX_PASSAGE_CHARS: usize = 900;
const MAX_CONTEXT_CHARS: usize = 1_800;
const MAX_SENTENCE_TOKENS: usize = 90;
const MAX_REMARK_TOKENS: usize = 40;

/// An event as it is put to the generator.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct EventEvidence {
    /// What happened to the reader, in plain words.
    pub what: String,
    pub passage: String,
    /// The text around the passage.
    pub context: String,
    /// One line per finding behind it.
    pub evidence: Vec<String>,
}

fn prose(prompt: String, max_tokens: usize) -> GenerationRequest {
    GenerationRequest {
        system: None,
        prompt,
        max_tokens: Some(max_tokens),
        constraint: Constraint::Text {
            stop: vec!["\n".to_string()],
        },
        sampling: Sampling::default(),
    }
}

fn complete(generated: Generated, what: &str) -> anyhow::Result<Generated> {
    anyhow::ensure!(
        generated.is_complete(),
        "{what} did not finish cleanly ({:?})",
        generated.stop
    );
    anyhow::ensure!(
        !generated.text.trim().is_empty(),
        "the generator returned an empty {what}"
    );
    Ok(generated)
}

/// One or two sentences on why the reader reacted as they did.
pub fn explain_event(
    generator: &dyn Generator,
    event: &EventEvidence,
    sink: &mut dyn FnMut(&str) -> ControlFlow<()>,
) -> anyhow::Result<Generated> {
    let prompt = format!(
        "A first-time reader is reading a draft. Explain to its writer, in one or two short \
         sentences, what happened at the marked passage and why. Speak of the text, not of \
         scores. Do not suggest a rewrite.\n\nText:\n{}\n\nMarked passage: {}\n\nWhat happened: \
         {}\nFindings:\n- {}\n\nExplanation:",
        truncate_chars(event.context.trim(), MAX_CONTEXT_CHARS),
        truncate_chars(event.passage.trim(), MAX_PASSAGE_CHARS),
        event.what,
        event.evidence.join("\n- "),
    );
    complete(
        generator.generate_stream(prose(prompt, MAX_SENTENCE_TOKENS), sink)?,
        "explanation",
    )
}

/// The reader's reaction in their own words, as they might pencil it.
pub fn margin_remark(
    generator: &dyn Generator,
    event: &EventEvidence,
    sink: &mut dyn FnMut(&str) -> ControlFlow<()>,
) -> anyhow::Result<Generated> {
    let prompt = format!(
        "You are reading this for the first time. At the marked sentence you react: {}. Write \
         what you would pencil in the margin, in the first person, in at most twelve words. Do \
         not give advice.\n\nText:\n{}\n\nMarked sentence: {}\n\nMargin:",
        event.what,
        truncate_chars(event.context.trim(), MAX_CONTEXT_CHARS),
        truncate_chars(event.passage.trim(), MAX_PASSAGE_CHARS),
    );
    complete(
        generate_to_sentence_boundary(generator, prose(prompt, MAX_REMARK_TOKENS), sink)?,
        "remark",
    )
}

/// The flagged sentence written again without what it was flagged for.
pub fn retry_sentence(
    generator: &dyn Generator,
    event: &EventEvidence,
    sink: &mut dyn FnMut(&str) -> ControlFlow<()>,
) -> anyhow::Result<Generated> {
    let prompt = format!(
        "Rewrite one sentence of a draft. The problem a reader had with it: {}. Keep its meaning, \
         its facts and the writer's voice, and make it fit where it stands. Answer with the \
         sentence only.\n\nText:\n{}\n\nSentence: {}\n\nRewritten sentence:",
        event.what,
        truncate_chars(event.context.trim(), MAX_CONTEXT_CHARS),
        truncate_chars(event.passage.trim(), MAX_PASSAGE_CHARS),
    );
    complete(
        generate_to_sentence_boundary(generator, prose(prompt, MAX_SENTENCE_TOKENS * 2), sink)?,
        "rewrite",
    )
}

/// Another thesis on the same subject, unlike those already there.
pub fn rival_thesis(
    generator: &dyn Generator,
    thesis: &str,
    others: &[String],
) -> anyhow::Result<String> {
    let known: String = others.iter().map(|other| format!("- {other}\n")).collect();
    let prompt = format!(
        "Several essays are written on one subject, each arguing something else about it. State \
         the thesis of another of them in one sentence of about the same length, on the same \
         subject, that none of these makes. Answer with the sentence only.\n\nTheses:\n- \
         {}\n{known}\nAnother thesis:",
        thesis.trim(),
    );
    let generated = complete(
        generate_to_sentence_boundary(generator, prose(prompt, MAX_SENTENCE_TOKENS), &mut |_| {
            ControlFlow::Continue(())
        })?,
        "rival thesis",
    )?;
    let rival = generated.text.trim().to_string();
    anyhow::ensure!(
        rival != thesis.trim() && !others.contains(&rival),
        "the generator repeated a thesis instead of stating another"
    );
    Ok(rival)
}

/// Whether a conclusion stands by the thesis.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Stance {
    Agrees,
    Disagrees,
    Unrelated,
}

/// Whether a claim is borne out by what the writer has.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Support {
    Supported,
    Contradicted,
    NotCovered,
}

/// Ask for one of `answers`. The decode cannot leave the set, so an answer
/// outside it is a broken generator and an error.
fn choose<T: Copy>(
    generator: &dyn Generator,
    prompt: String,
    answers: &[(&str, T)],
) -> anyhow::Result<T> {
    let generated = generator.generate(GenerationRequest {
        system: None,
        prompt,
        max_tokens: Some(8),
        constraint: Constraint::OneOf(answers.iter().map(|(a, _)| a.to_string()).collect()),
        sampling: Sampling::default(),
    })?;
    anyhow::ensure!(
        generated.stop != StopReason::Cancelled,
        "the judgement was cancelled"
    );
    let said = generated.text.trim();
    answers
        .iter()
        .find(|(answer, _)| *answer == said)
        .map(|(_, value)| *value)
        .ok_or_else(|| anyhow::anyhow!("The generator answered {said:?}, outside the choices"))
}

pub fn check_stance(
    generator: &dyn Generator,
    thesis: &str,
    conclusion: &str,
) -> anyhow::Result<Stance> {
    choose(
        generator,
        format!(
            "An essay sets out to argue a thesis. Does its conclusion agree with the thesis, \
             disagree with it, or say nothing about it?\n\nThesis: {}\n\nConclusion: {}\n\nAnswer \
             with agrees, disagrees or unrelated:",
            thesis.trim(),
            truncate_chars(conclusion.trim(), MAX_CONTEXT_CHARS),
        ),
        &[
            ("agrees", Stance::Agrees),
            ("disagrees", Stance::Disagrees),
            ("unrelated", Stance::Unrelated),
        ],
    )
}

pub fn check_claim(
    generator: &dyn Generator,
    claim: &str,
    passages: &[String],
) -> anyhow::Result<Support> {
    anyhow::ensure!(
        !passages.is_empty(),
        "no passage to check the claim against"
    );
    let sources = passages
        .iter()
        .map(|p| format!("- {}", truncate_chars(p.trim(), MAX_PASSAGE_CHARS)))
        .collect::<Vec<_>>()
        .join("\n");
    choose(
        generator,
        format!(
            "Judge a claim only by the sources given. Is it supported by them, contradicted by \
             them, or not covered?\n\nSources:\n{sources}\n\nClaim: {}\n\nAnswer with supported, \
             contradicted or uncovered:",
            claim.trim()
        ),
        &[
            ("supported", Support::Supported),
            ("contradicted", Support::Contradicted),
            ("uncovered", Support::NotCovered),
        ],
    )
}

#[cfg(all(test, feature = "test-utils"))]
mod tests {
    use super::*;
    use crate::generate::mock::MockGenerator;

    fn evidence() -> EventEvidence {
        EventEvidence {
            what: "the reader stumbled".into(),
            passage: "The frobnitz rose.".into(),
            context: "It was late. The frobnitz rose. Nobody spoke.".into(),
            evidence: vec!["an unfamiliar term: frobnitz".into()],
        }
    }

    #[test]
    fn an_explanation_streams_and_carries_the_evidence() {
        let generator = MockGenerator::scripted(["The word is never introduced."]);
        let mut streamed = String::new();
        let generated = explain_event(&generator, &evidence(), &mut |t| {
            streamed.push_str(t);
            ControlFlow::Continue(())
        })
        .unwrap();
        assert_eq!(streamed, generated.text);
        let prompt = &generator.requests()[0].prompt;
        assert!(prompt.contains("unfamiliar term: frobnitz"));
        assert!(prompt.contains("The frobnitz rose."));
    }

    #[test]
    fn a_rewrite_is_one_sentence() {
        let generator = MockGenerator::scripted(["The smoke rose. Here is why I changed it."]);
        let generated =
            retry_sentence(&generator, &evidence(), &mut |_| ControlFlow::Continue(())).unwrap();
        assert_eq!(generated.text, "The smoke rose.");
    }

    #[test]
    fn a_rival_thesis_is_not_one_already_there() {
        let generator = MockGenerator::scripted(["Trams cost too much.", "Trams pay."]);
        let others = vec!["Trams are slow.".to_string()];
        assert_eq!(
            rival_thesis(&generator, "Trams pay.", &others).unwrap(),
            "Trams cost too much."
        );
        assert!(generator.requests()[0].prompt.contains("- Trams are slow."));
        assert!(rival_thesis(&generator, "Trams pay.", &others).is_err());
    }

    #[test]
    fn judgements_come_from_the_closed_set() {
        let generator = MockGenerator::scripted(["disagrees", "uncovered", "perhaps"]);
        assert_eq!(
            check_stance(&generator, "Trams pay.", "Trams never pay.").unwrap(),
            Stance::Disagrees
        );
        let passages = vec!["Nothing on it.".to_string()];
        assert_eq!(
            check_claim(&generator, "Trams pay.", &passages).unwrap(),
            Support::NotCovered
        );
        assert!(check_stance(&generator, "a", "b").is_err());
        assert!(check_claim(&generator, "Trams pay.", &[]).is_err());
        assert!(matches!(
            &generator.requests()[0].constraint,
            Constraint::OneOf(answers) if answers.len() == 3
        ));
    }
}
