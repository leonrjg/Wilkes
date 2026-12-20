//! Procedures that plant one known flaw in a host text and record where.

use std::ops::ControlFlow;

use serde::{Deserialize, Serialize};

use super::reference::Essay;
use super::segment::{Document, IdSource};
use super::signals::Unit;
use super::types::Brief;
use crate::generate::tasks::prose::generate_to_sentence_boundary;
use crate::generate::{Constraint, GenerationRequest, Generator, Sampling};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Plant {
    /// A paragraph of another essay.
    Unrelated,
    /// A paragraph on the same subject that does nothing for the argument.
    Tangent,
    /// Two neighbouring words swapped.
    SwappedWords,
    /// A sentence replaced by its hedged version.
    Hedged,
    /// A promise of several things, of which only the first is delivered.
    TruncatedEnumeration,
    /// The last paragraph replaced by one of another essay.
    UnrelatedEnding,
    /// An earlier paragraph again, in other words.
    Paraphrase,
    /// A sentence followed by one that says the same.
    Restatement,
    /// A paragraph rewritten in another register.
    Register,
    /// A conclusion that argues the opposite.
    OppositeEnding,
    /// Two consecutive body paragraphs merged without a break.
    MergedParagraphs,
    /// A body paragraph split in the middle into two.
    SplitParagraph,
}

impl Plant {
    pub const ALL: [Plant; 12] = [
        Plant::Unrelated,
        Plant::Tangent,
        Plant::SwappedWords,
        Plant::Hedged,
        Plant::TruncatedEnumeration,
        Plant::UnrelatedEnding,
        Plant::Paraphrase,
        Plant::Restatement,
        Plant::Register,
        Plant::OppositeEnding,
        Plant::MergedParagraphs,
        Plant::SplitParagraph,
    ];

    pub fn needs_generator(&self) -> bool {
        matches!(
            self,
            Plant::Paraphrase | Plant::Restatement | Plant::Register | Plant::OppositeEnding
        )
    }
}

/// A host text with one flaw, and the unit that holds it.
#[derive(Clone, Debug)]
pub struct Planted {
    pub host: String,
    pub document: Document,
    pub brief: Brief,
    pub unit: Unit,
}

/// Documents a plant makes of one host, at different places. Over the bundled
/// essays it has to make enough of them for a signal that never misses to be
/// established, which takes 35.
pub const PER_HOST: usize = 3;

/// Everything the planters may draw on.
pub struct Soil<'a> {
    pub essays: &'a [Essay],
    /// What rewrites, for the planters that do.
    pub generator: Option<&'a dyn Generator>,
}

pub fn brief_of(essay: &Essay) -> Brief {
    Brief {
        thesis: essay.thesis.clone(),
        audience: essay.audience.clone(),
        tone: essay.tone.clone(),
        ..Brief::default()
    }
}

fn parse(paragraphs: &[String]) -> Document {
    Document::parse(&paragraphs.join("\n\n"), None, &mut IdSource::default())
}

/// The `variant`-th body paragraph, spread over the text and never its opening,
/// its thesis or its conclusion.
fn body_position(essay: &Essay, variant: usize) -> Option<usize> {
    let body: Vec<usize> = (1..essay.paragraphs.len().checked_sub(1)?)
        .filter(|&i| i != essay.thesis_paragraph)
        .collect();
    let step = body.len() as f64 / PER_HOST as f64;
    body.get((step * (variant as f64 + 0.5)) as usize).copied()
}

impl Plant {
    /// Plant this flaw in host `index`, the `variant`-th way. `None` when the
    /// host has nothing to plant it with, as a writer's own document has no
    /// tangents.
    pub fn sow(
        &self,
        soil: &Soil<'_>,
        index: usize,
        variant: usize,
    ) -> anyhow::Result<Option<Planted>> {
        let essay = &soil.essays[index];
        let Some(at) = body_position(essay, variant) else {
            return Ok(None);
        };
        let mut paragraphs = essay.paragraphs.clone();
        let last = paragraphs.len() - 1;
        let stranger = || {
            let other = &soil.essays[(index + variant + 1) % soil.essays.len()];
            (other.id != essay.id).then_some(other)
        };
        let unit = match self {
            Plant::Unrelated => {
                let Some(other) = stranger() else {
                    return Ok(None);
                };
                let Some(from) = body_position(other, (variant + 1) % PER_HOST) else {
                    return Ok(None);
                };
                paragraphs.insert(at, other.paragraphs[from].clone());
                Unit::Paragraph(at)
            }
            Plant::Tangent => {
                let Some(tangent) = essay.tangents.get(variant) else {
                    return Ok(None);
                };
                paragraphs.insert(at, tangent.clone());
                Unit::Paragraph(at)
            }
            Plant::UnrelatedEnding => {
                let Some(other) = stranger() else {
                    return Ok(None);
                };
                paragraphs[last] = other.paragraphs[other.paragraphs.len() - 1].clone();
                Unit::Paragraph(last)
            }
            Plant::Hedged => {
                let Some(pair) = essay.hedges.get(variant) else {
                    return Ok(None);
                };
                let holder = paragraphs
                    .iter()
                    .position(|p| p.contains(&pair.direct))
                    .ok_or_else(|| {
                        anyhow::anyhow!("{} does not hold {:?}", essay.id, pair.direct)
                    })?;
                paragraphs[holder] = paragraphs[holder].replacen(&pair.direct, &pair.hedged, 1);
                return located(essay, paragraphs, holder, &pair.hedged);
            }
            Plant::TruncatedEnumeration => {
                let Some(enumeration) = essay.enumerations.get(variant) else {
                    return Ok(None);
                };
                let Some(first) = enumeration.items.first() else {
                    return Ok(None);
                };
                // Early, so that there is room after it for the rest to come.
                let at = 1 + variant % 2;
                paragraphs.insert(at, format!("{} {first}", enumeration.promise));
                return located(essay, paragraphs, at, &enumeration.promise);
            }
            Plant::SwappedWords => {
                let Some((paragraph, sentence)) = swap_words(&paragraphs[at], variant) else {
                    return Ok(None);
                };
                paragraphs[at] = paragraph;
                return located(essay, paragraphs, at, &sentence);
            }
            Plant::Restatement => {
                let generator = writer(soil)?;
                let document = parse(&paragraphs);
                let sentences = &document.paragraphs[at].sentences;
                let chosen = &document.sentences[sentences.start + variant % sentences.len()];
                let Some(restated) = rewrite(generator, RESTATE, &chosen.text)? else {
                    return Ok(None);
                };
                paragraphs[at] = paragraphs[at].replacen(
                    &chosen.text,
                    &format!("{} {restated}", chosen.text),
                    1,
                );
                return located(essay, paragraphs, at, &restated);
            }
            Plant::Paraphrase => {
                let generator = writer(soil)?;
                // Far enough below the original not to read as its sequel.
                let target = last.min(at + 3).max(at + 2);
                if target > last {
                    return Ok(None);
                }
                let Some(again) = rewrite_paragraph(generator, PARAPHRASE, &paragraphs[at])? else {
                    return Ok(None);
                };
                paragraphs.insert(target, again);
                Unit::Paragraph(target)
            }
            Plant::Register => {
                let Some(other) =
                    rewrite_paragraph(writer(soil)?, REGISTERS[variant % 2], &paragraphs[at])?
                else {
                    return Ok(None);
                };
                paragraphs[at] = other;
                Unit::Paragraph(at)
            }
            Plant::OppositeEnding => {
                if essay.thesis.is_empty() {
                    return Ok(None);
                }
                let request = format!(
                    "Write the closing paragraph of an essay that argues against this claim and \
                     rejects it outright. Use three sentences.\n\nClaim: {}\n\nClosing paragraph:",
                    essay.thesis
                );
                let Some(ending) = generate_paragraph(writer(soil)?, request)? else {
                    return Ok(None);
                };
                paragraphs[last] = ending;
                Unit::Paragraph(last)
            }
            Plant::MergedParagraphs => {
                // Merge paragraph `at` with the one after it; never swallow the
                // conclusion, so step back if `at` is the last body paragraph.
                let merge_at = if at + 1 < last { at } else { at.saturating_sub(1) };
                if merge_at == 0 || merge_at + 1 >= last {
                    return Ok(None);
                }
                let second = paragraphs.remove(merge_at + 1);
                let first_sentence = parse(std::slice::from_ref(&second))
                    .sentences
                    .into_iter()
                    .next()
                    .map(|s| s.text);
                let Some(first_sentence) = first_sentence else {
                    return Ok(None);
                };
                paragraphs[merge_at] = format!("{} {second}", paragraphs[merge_at]);
                return located(essay, paragraphs, merge_at, &first_sentence);
            }
            Plant::SplitParagraph => {
                let parsed = parse(std::slice::from_ref(&paragraphs[at]));
                if parsed.sentences.len() < 2 {
                    return Ok(None);
                }
                let mid = parsed.sentences.len() / 2;
                let left = parsed.sentences[..mid]
                    .iter()
                    .map(|s| s.text.as_str())
                    .collect::<Vec<_>>()
                    .join(" ");
                let right = parsed.sentences[mid..]
                    .iter()
                    .map(|s| s.text.as_str())
                    .collect::<Vec<_>>()
                    .join(" ");
                paragraphs[at] = left;
                paragraphs.insert(at + 1, right);
                Unit::Paragraph(at + 1)
            }
        };
        Ok(Some(Planted {
            host: essay.id.clone(),
            document: parse(&paragraphs),
            brief: brief_of(essay),
            unit,
        }))
    }
}

/// A planted document whose flaw is the sentence starting with `text` in
/// paragraph `at`.
fn located(
    essay: &Essay,
    paragraphs: Vec<String>,
    at: usize,
    text: &str,
) -> anyhow::Result<Option<Planted>> {
    let document = parse(&paragraphs);
    let range = document
        .paragraphs
        .get(at)
        .ok_or_else(|| anyhow::anyhow!("The planted paragraph was not segmented"))?
        .sentences
        .clone();
    let found = range
        .into_iter()
        .find(|&i| text.trim().starts_with(document.sentences[i].text.as_str()));
    Ok(found.map(|sentence| Planted {
        host: essay.id.clone(),
        document,
        brief: brief_of(essay),
        unit: Unit::Sentence(sentence),
    }))
}

/// `paragraph` with two neighbouring words of one sentence swapped, and that
/// sentence as it now reads.
fn swap_words(paragraph: &str, variant: usize) -> Option<(String, String)> {
    let document = parse(&[paragraph.to_string()]);
    let count = document.sentences.len();
    (0..count).find_map(|offset| {
        let sentence = &document.sentences[(variant + offset) % count];
        let words: Vec<&str> = sentence.text.split(' ').collect();
        let plain = |w: &str| w.chars().count() > 2 && w.chars().all(char::is_alphabetic);
        let pairs: Vec<usize> = (1..words.len().saturating_sub(2))
            .filter(|&i| {
                plain(words[i])
                    && plain(words[i + 1])
                    && !words[i].eq_ignore_ascii_case(words[i + 1])
            })
            .collect();
        let at = *pairs.get(variant % pairs.len().max(1))?;
        let mut swapped = words;
        swapped.swap(at, at + 1);
        let swapped = swapped.join(" ");
        Some((paragraph.replacen(&sentence.text, &swapped, 1), swapped))
    })
}

fn writer<'a>(soil: &Soil<'a>) -> anyhow::Result<&'a dyn Generator> {
    soil.generator
        .ok_or_else(|| anyhow::anyhow!("This flaw is planted by rewriting, which needs a generator"))
}

const RESTATE: &str = "Say exactly the same thing as this sentence in different words. Add \
                       nothing. Answer with one sentence.";
const PARAPHRASE: &str = "Rewrite this paragraph in different words and a different order. Keep \
                          every point and add none. Answer with one paragraph.";
const REGISTERS: [&str; 2] = [
    "Rewrite this paragraph as breezy, slangy chat to a friend. Keep its points. Answer with one \
     paragraph.",
    "Rewrite this paragraph as stiff legal and bureaucratic prose. Keep its points. Answer with \
     one paragraph.",
];

const MAX_REWRITE_TOKENS: usize = 320;

fn request(prompt: String) -> GenerationRequest {
    GenerationRequest {
        system: None,
        prompt,
        max_tokens: Some(MAX_REWRITE_TOKENS),
        constraint: Constraint::Text {
            stop: vec!["\n\n".to_string()],
        },
        sampling: Sampling::default(),
    }
}

/// `None` when the model gave back what it was given, or nothing: a flaw that
/// was not planted must not be scored as one the signal missed.
fn usable(original: &str, rewritten: &str) -> Option<String> {
    let rewritten = rewritten.trim().trim_matches('"').trim().to_string();
    (!rewritten.is_empty() && !rewritten.eq_ignore_ascii_case(original.trim())).then_some(rewritten)
}

fn rewrite(
    generator: &dyn Generator,
    instruction: &str,
    sentence: &str,
) -> anyhow::Result<Option<String>> {
    let generated = generate_to_sentence_boundary(
        generator,
        request(format!("{instruction}\n\nSentence: {sentence}\n\nRewritten:")),
        &mut |_| ControlFlow::Continue(()),
    )?;
    Ok(generated
        .is_complete()
        .then(|| usable(sentence, &generated.text))
        .flatten())
}

fn generate_paragraph(
    generator: &dyn Generator,
    prompt: String,
) -> anyhow::Result<Option<String>> {
    let generated = generator.generate(request(prompt))?;
    let text = generated.text.split_whitespace().collect::<Vec<_>>().join(" ");
    Ok(generated.is_complete().then(|| usable("", &text)).flatten())
}

fn rewrite_paragraph(
    generator: &dyn Generator,
    instruction: &str,
    paragraph: &str,
) -> anyhow::Result<Option<String>> {
    let found = generate_paragraph(
        generator,
        format!("{instruction}\n\nParagraph: {paragraph}\n\nRewritten:"),
    )?;
    Ok(found.and_then(|text| usable(paragraph, &text)))
}

#[cfg(test)]
mod tests {
    use super::super::reference::sets;
    use super::super::statistics::{share, tier};
    use super::super::types::{Metric, Tier};
    use super::*;

    fn soil() -> Soil<'static> {
        Soil {
            essays: &sets().essays,
            generator: None,
        }
    }

    #[test]
    fn every_plant_that_moves_text_yields_enough_documents_to_grade_a_signal() {
        let soil = soil();
        for plant in Plant::ALL.into_iter().filter(|p| !p.needs_generator()) {
            let mut documents = 0;
            for host in 0..soil.essays.len() {
                for variant in 0..PER_HOST {
                    let Some(planted) = plant.sow(&soil, host, variant).unwrap() else {
                        continue;
                    };
                    documents += 1;
                    let count = match planted.unit {
                        Unit::Paragraph(_) => planted.document.paragraphs.len(),
                        Unit::Sentence(_) => planted.document.sentences.len(),
                        _ => unreachable!("plants mark a sentence or a paragraph"),
                    };
                    let (Unit::Paragraph(at) | Unit::Sentence(at)) = planted.unit else {
                        unreachable!()
                    };
                    assert!(at < count, "{plant:?}");
                }
            }
            let flawless = share(documents, documents).unwrap().lower;
            assert_eq!(
                tier(Metric::RankedFirst, flawless, 0.1, documents),
                Tier::Established,
                "{plant:?} made {documents}"
            );
        }
    }

    #[test]
    fn the_marked_unit_is_the_flaw() {
        let soil = soil();
        let essay = &soil.essays[0];
        let planted = Plant::Tangent.sow(&soil, 0, 1).unwrap().unwrap();
        let Unit::Paragraph(at) = planted.unit else {
            panic!()
        };
        assert_eq!(planted.document.paragraphs[at].text, essay.tangents[1]);
        assert_eq!(
            planted.document.paragraphs.len(),
            essay.paragraphs.len() + 1
        );

        let planted = Plant::SwappedWords.sow(&soil, 0, 2).unwrap().unwrap();
        let Unit::Sentence(at) = planted.unit else {
            panic!()
        };
        let swapped = &planted.document.sentences[at].text;
        assert!(!essay.text().contains(swapped.as_str()));
        let sorted = |text: &str| {
            let mut words: Vec<String> = text.split(' ').map(str::to_string).collect();
            words.sort();
            words
        };
        let original = parse(&essay.paragraphs);
        assert!(original
            .sentences
            .iter()
            .any(|s| sorted(&s.text) == sorted(swapped)));
    }

    #[test]
    fn a_plant_that_rewrites_refuses_without_a_generator() {
        let error = Plant::Register.sow(&soil(), 0, 0).unwrap_err();
        assert!(error.to_string().contains("generator"));
    }

    #[cfg(feature = "test-utils")]
    #[test]
    fn a_rewrite_that_changed_nothing_plants_nothing() {
        use crate::generate::mock::MockGenerator;
        let essay = &sets().essays[0];
        let at = body_position(essay, 0).unwrap();
        let echo = MockGenerator::scripted([essay.paragraphs[at].clone()]);
        let soil = Soil {
            essays: &sets().essays,
            generator: Some(&echo),
        };
        assert!(Plant::Register.sow(&soil, 0, 0).unwrap().is_none());

        let other = MockGenerator::scripted(["So yeah, the whole thing is a mess, mate."]);
        let soil = Soil {
            essays: &sets().essays,
            generator: Some(&other),
        };
        let planted = Plant::Register.sow(&soil, 0, 0).unwrap().unwrap();
        assert_eq!(planted.unit, Unit::Paragraph(at));
        assert!(planted.document.paragraphs[at].text.starts_with("So yeah"));
    }
}
