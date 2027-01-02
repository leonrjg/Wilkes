//! Which of the things a term can mean it means in a text.

use serde::{Deserialize, Serialize};
use tokio_util::sync::CancellationToken;

use super::Sense;
use crate::read::decide::{Asked, Decider};

/// What the model is told of a sense that has no description: this much of
/// what it says first.
const SAID_OF_IT: usize = 200;

const NONE_OF_THESE: &str = "None of these";

/// Where a term was met.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Passage {
    /// What the text it is in is called, or is about.
    pub document: Option<String>,
    /// The words around it.
    pub text: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", tag = "kind")]
pub enum Choice {
    /// The sense at `index`, and how likely the model thought it.
    Sense { index: usize, chance: f64 },
    /// It does not seem to be any of them. `nearest` is the one that came out
    /// before the others and was not what the term means when asked about alone.
    Neither { nearest: Option<usize> },
}

fn answer(sense: &Sense) -> String {
    let what = match (&sense.section, &sense.description) {
        // By its name: what a section is called is often only its address.
        (Some(_), Some(description)) => {
            format!("{}, in {} ({description})", sense.name, sense.title)
        }
        (Some(_), None) => format!("{}, in {}", sense.name, sense.title),
        (None, Some(description)) => format!("{}: {description}", sense.title),
        (None, None) => {
            let said: String = sense.text.chars().take(SAID_OF_IT).collect();
            format!("{}: {said}", sense.title)
        }
    };
    what.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Asks the model which of `senses` `term` has in `passage`. None of them is
/// always an answer, a single sense included: that a work has one entry of a
/// name does not make it the one the text means.
///
/// A model takes only so many answers, so many senses are asked about in
/// groups, and those that come out of their group are asked about again.
///
/// The one that is left is then asked about alone. Next to others, the nearest
/// of them is often taken over none when the right one is not there: a sense
/// from baseball for a word about football.
pub fn choose(
    decider: &Decider,
    term: &str,
    senses: &[Sense],
    passage: &Passage,
    cancel: &CancellationToken,
) -> anyhow::Result<Choice> {
    anyhow::ensure!(!senses.is_empty(), "There is nothing to choose from");
    let text = match &passage.document {
        Some(document) => format!("From \"{document}\":\n\n{}", passage.text),
        None => passage.text.clone(),
    };
    let asked = [Asked {
        text: text.clone(),
        question: format!("What does \"{term}\" mean in this text?"),
    }];
    let at_once = decider.most_answers() - 1;
    let mut open: Vec<usize> = (0..senses.len()).collect();
    loop {
        let last = open.len() <= at_once;
        let mut through = Vec::new();
        for group in open.chunks(at_once) {
            anyhow::ensure!(!cancel.is_cancelled(), "Choosing a meaning was cancelled");
            let answers: Vec<String> = group
                .iter()
                .map(|&i| answer(&senses[i]))
                .chain([NONE_OF_THESE.to_string()])
                .collect();
            let chances = decider
                .decide(&asked, &answers, cancel)?
                .pop()
                .filter(|chances| chances.len() == answers.len())
                .ok_or_else(|| anyhow::anyhow!("The meaning was not decided"))?;
            let (best, chance) = chances
                .iter()
                .copied()
                .enumerate()
                .max_by(|a, b| a.1.total_cmp(&b.1))
                .ok_or_else(|| anyhow::anyhow!("The meaning was not decided"))?;
            if let Some(&index) = group.get(best) {
                through.push((index, chance));
            }
        }
        match through.as_slice() {
            [] => return Ok(Choice::Neither { nearest: None }),
            &[(index, chance)] => {
                let meant = is_meant(decider, term, &senses[index], &text, cancel)?;
                return Ok(match meant > 0.5 {
                    true => Choice::Sense {
                        index,
                        chance: chance.min(meant),
                    },
                    false => Choice::Neither {
                        nearest: Some(index),
                    },
                });
            }
            _ => {
                debug_assert!(!last, "one group lets one through");
                open = through.into_iter().map(|(index, _)| index).collect();
            }
        }
    }
}

/// How likely `term` has this sense in `text`, with no other to compare it to.
fn is_meant(
    decider: &Decider,
    term: &str,
    sense: &Sense,
    text: &str,
    cancel: &CancellationToken,
) -> anyhow::Result<f64> {
    let asked = [Asked {
        text: text.to_string(),
        question: format!(
            "Is this what \"{term}\" means in this text?\n{}",
            answer(sense)
        ),
    }];
    decider
        .decide(&asked, &["Yes".to_string(), "No".to_string()], cancel)?
        .pop()
        .and_then(|chances| chances.first().copied())
        .ok_or_else(|| anyhow::anyhow!("The meaning was not decided"))
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex};

    use super::*;
    use crate::models::progress::ProgressTx;
    use crate::read::{
        JudgedText, ReadOperation, ReadResult, Reader, ReaderEngine, ReaderIdentity, ReaderReport,
    };

    const MODEL: &str = "PelaAI/KnowLine-4B-Gen5.5";

    /// Takes the answer that holds the first text, and none of them where there
    /// is no such answer. Asked about one alone, says no to one that holds the
    /// second. Keeps what it was asked.
    struct Wanting(&'static str, Mutex<Vec<String>>, &'static str);

    impl Reader for Wanting {
        fn perform_reporting(
            &self,
            operation: ReadOperation,
            _: Option<&ProgressTx>,
            _: &CancellationToken,
        ) -> anyhow::Result<ReadResult> {
            let ReadOperation::Judgements { items, answers } = operation else {
                anyhow::bail!("only decides");
            };
            let weigh = |item: &JudgedText| {
                let line = |with: &str| {
                    item.text
                        .lines()
                        .find(|line| line.chars().nth(1) == Some('.') && line.contains(with))
                };
                let taken = match item.text.contains("Is this what") {
                    true if item.text.contains(self.2) => line("No"),
                    true => line("Yes"),
                    false => line(self.0).or_else(|| line(NONE_OF_THESE)),
                }
                .unwrap();
                let label = taken.chars().next().unwrap();
                let chances = answers
                    .iter()
                    .map(|a| {
                        if a.trim().starts_with(label) {
                            0.9f64.ln()
                        } else {
                            0.01f64.ln()
                        }
                    })
                    .collect();
                vec![chances]
            };
            self.1
                .lock()
                .unwrap()
                .extend(items.iter().map(|i| i.text.clone()));
            Ok(ReadResult::Judgements {
                items: items.iter().map(weigh).collect(),
            })
        }

        fn model_id(&self) -> &str {
            MODEL
        }

        fn report(&self) -> &ReaderReport {
            unreachable!("a meaning does not go by the report")
        }

        fn identity(&self) -> ReaderIdentity {
            unreachable!("nor by {:?}", ReaderEngine::Mlx)
        }
    }

    fn senses(count: usize) -> Vec<Sense> {
        (0..count)
            .map(|i| Sense {
                source: "s".into(),
                source_name: "S".into(),
                license: "L".into(),
                license_url: "l".into(),
                name: "recall".into(),
                title: format!("Recall <{i}>"),
                description: (i % 2 == 0).then(|| format!("Sense {i}")),
                text: "Said\nfirst".into(),
                section: None,
                url: "u".into(),
            })
            .collect()
    }

    fn pick(wanted: &'static str, count: usize) -> (Choice, Vec<String>) {
        pick_unless(wanted, "nothing", count)
    }

    fn pick_unless(
        wanted: &'static str,
        refused: &'static str,
        count: usize,
    ) -> (Choice, Vec<String>) {
        let reader = Arc::new(Wanting(wanted, Mutex::default(), refused));
        let decider = Decider::of(Arc::clone(&reader) as Arc<dyn Reader>).unwrap();
        let passage = Passage {
            document: Some("Search engines".into()),
            text: "Recall was 0.8.".into(),
        };
        let choice = choose(
            &decider,
            "recall",
            &senses(count),
            &passage,
            &CancellationToken::new(),
        )
        .unwrap();
        let asked = reader.1.lock().unwrap().clone();
        (choice, asked)
    }

    #[test]
    fn a_sense_is_found_among_more_than_one_question_takes() {
        let (choice, asked) = pick("<17>", 40);
        assert!(matches!(choice, Choice::Sense { index: 17, .. }));
        assert!(asked[0].contains("From \"Search engines\":\n\nRecall was 0.8."));
        assert!(asked[0].contains("What does \"recall\" mean in this text?"));
        assert!(asked[0].contains("Recall <1>: Said first"), "{}", asked[0]);
        // Six groups of up to seven, put in two orders; the one that comes
        // through is asked about alone, in two orders too.
        assert_eq!(asked.len(), 14);
    }

    #[test]
    fn a_lone_sense_can_be_the_wrong_one() {
        let (choice, _) = pick("<0>", 1);
        assert!(matches!(choice, Choice::Sense { index: 0, .. }));
        let (choice, _) = pick("something else", 1);
        assert!(matches!(choice, Choice::Neither { .. }));
        // Taken as the nearest there is, and not when it is asked about alone.
        let (choice, _) = pick_unless("<3>", "<3>", 5);
        assert_eq!(choice, Choice::Neither { nearest: Some(3) });
    }

    #[test]
    fn those_that_come_through_are_asked_about_again() {
        // Three groups each let one through, and a fourth question settles it.
        let (choice, asked) = pick("Sense", 20);
        assert!(matches!(choice, Choice::Sense { index, .. } if index % 2 == 0));
        assert_eq!(asked.len(), 10);
    }
}
