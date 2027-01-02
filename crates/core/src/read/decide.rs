//! Picking an answer to a question about a text.
//!
//! A decision model is a language model trained to be given a text, a question
//! and a closed set of answers, and to say how likely each answer is, without
//! writing anything. It is a [`Reader`] asked one thing: how likely each
//! answer's label is where the answer goes. What differs between such models is
//! how that is put to them, which is a [`DecisionFormat`] in the catalogue.

use std::sync::Arc;

use tokio_util::sync::CancellationToken;

use super::engines::dispatch;
use super::{JudgedText, Reader, ReaderIdentity};

/// How a model is asked. The strings are its authors' own format.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct DecisionFormat {
    /// Before the text.
    pub opening: &'static str,
    /// After the text, up to the question.
    pub before_question: &'static str,
    /// Between the question and the first answer.
    pub before_answers: &'static str,
    /// After the last answer, up to where the model says its choice.
    pub closing: &'static str,
    /// What stands for each answer, in order, as many as may be offered.
    pub labels: &'static [&'static str],
}

/// A question about a text.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Asked {
    pub text: String,
    pub question: String,
}

impl DecisionFormat {
    /// `asked` with `answers` shown in the order `shown` puts them in.
    fn lay_out(&self, asked: &Asked, answers: &[String], shown: &[usize]) -> JudgedText {
        let mut text = [self.opening, &asked.text, self.before_question].concat();
        let after_text = text.chars().count();
        text.push_str(&asked.question);
        text.push_str(self.before_answers);
        let after_question = text.chars().count();
        let lines: Vec<String> = shown
            .iter()
            .zip(self.labels)
            .map(|(&answer, label)| format!("{label}. {}", answers[answer]))
            .collect();
        text.push_str(&lines.join("\n"));
        text.push_str(self.closing);
        JudgedText {
            places: vec![text.chars().count()],
            text,
            // The next question about this text, and this one with its answers
            // in another order.
            shared: vec![after_text, after_question],
        }
    }
}

/// A reader with the format it decides in.
#[derive(Clone)]
pub struct Decider {
    reader: Arc<dyn Reader>,
    format: &'static DecisionFormat,
}

impl Decider {
    pub fn of(reader: Arc<dyn Reader>) -> anyhow::Result<Self> {
        let format = dispatch::decision_format(reader.model_id()).ok_or_else(|| {
            anyhow::anyhow!("'{}' is not a model that decides", reader.model_id())
        })?;
        Ok(Self { reader, format })
    }

    pub fn reader(&self) -> &dyn Reader {
        self.reader.as_ref()
    }

    pub fn identity(&self) -> ReaderIdentity {
        self.reader.identity()
    }

    /// How many answers one question may have.
    pub fn most_answers(&self) -> usize {
        self.format.labels.len()
    }

    /// How likely each of `answers` is, for each of `asked`. Every question is
    /// put twice, the second time with the answers turned by half, so that none
    /// gains from where it stands.
    pub fn decide(
        &self,
        asked: &[Asked],
        answers: &[String],
        cancel: &CancellationToken,
    ) -> anyhow::Result<Vec<Vec<f64>>> {
        let count = answers.len();
        anyhow::ensure!(
            (2..=self.format.labels.len()).contains(&count),
            "A question needs 2 to {} answers, and has {count}",
            self.format.labels.len()
        );
        let orders: [Vec<usize>; 2] =
            [0, count / 2].map(|by| (0..count).map(|i| (i + by) % count).collect());
        let items = asked
            .iter()
            .flat_map(|asked| {
                orders
                    .each_ref()
                    .map(|shown| self.format.lay_out(asked, answers, shown))
            })
            .collect();
        // The label follows a space, which is part of its token.
        let labels = self.format.labels[..count]
            .iter()
            .map(|label| format!(" {label}"))
            .collect();
        let judged = self.reader.judgements(items, labels, cancel)?;
        Ok(judged
            .chunks(orders.len())
            .map(|twice| {
                let mut chances = vec![0.0; count];
                for (places, shown) in twice.iter().zip(&orders) {
                    for (&answer, chance) in shown.iter().zip(&places[0]) {
                        chances[answer] += chance.exp() / orders.len() as f64;
                    }
                }
                chances
            })
            .collect())
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use super::*;
    use crate::models::progress::ProgressTx;
    use crate::read::{ReadOperation, ReadResult, ReaderEngine, ReaderReport};

    const FORMAT: DecisionFormat = DecisionFormat {
        opening: "<",
        before_question: ">\nQ: ",
        before_answers: "\nPick:\n",
        closing: "\nA:",
        labels: &["A", "B", "C"],
    };

    /// Always takes the first label, with a lean to the answer "yes".
    struct FirstLabel(Mutex<Vec<JudgedText>>);

    impl Reader for FirstLabel {
        fn perform_reporting(
            &self,
            operation: ReadOperation,
            _: Option<&ProgressTx>,
            _: &CancellationToken,
        ) -> anyhow::Result<ReadResult> {
            let ReadOperation::Judgements { items, answers } = operation else {
                anyhow::bail!("only decides");
            };
            assert_eq!(answers, [" A", " B"]);
            self.0.lock().unwrap().extend(items.clone());
            let weigh = |item: &JudgedText| {
                let first: f64 = if item.text.contains("A. yes") { 0.9 } else { 0.7 };
                vec![vec![first.ln(), (1.0 - first).ln()]]
            };
            Ok(ReadResult::Judgements {
                items: items.iter().map(weigh).collect(),
            })
        }

        fn model_id(&self) -> &str {
            "first-label"
        }

        fn report(&self) -> &ReaderReport {
            unreachable!("a decision does not go by the report")
        }

        fn identity(&self) -> ReaderIdentity {
            ReaderIdentity::of(ReaderEngine::Mlx, "first-label", self.report())
        }
    }

    fn asked() -> Asked {
        Asked {
            text: "Één.".into(),
            question: "Is it?".into(),
        }
    }

    #[test]
    fn a_question_is_put_in_both_orders_and_no_answer_gains_from_its_place() {
        let reader = Arc::new(FirstLabel(Mutex::default()));
        let decider = Decider {
            reader: Arc::clone(&reader) as Arc<dyn Reader>,
            format: &FORMAT,
        };
        let answers = ["yes".to_string(), "no".to_string()];
        let chances = decider
            .decide(&[asked()], &answers, &CancellationToken::new())
            .unwrap();
        // 0.9 where it stood first, and 0.3 where "no" did.
        assert!((chances[0][0] - 0.6).abs() < 1e-9, "{chances:?}");
        assert!((chances[0].iter().sum::<f64>() - 1.0).abs() < 1e-9);
        let items = reader.0.lock().unwrap();
        assert_eq!(items[0].text, "<Één.>\nQ: Is it?\nPick:\nA. yes\nB. no\nA:");
        assert_eq!(items[1].text, "<Één.>\nQ: Is it?\nPick:\nA. no\nB. yes\nA:");
        let up_to = |i: usize| items[0].text.chars().take(items[0].shared[i]).collect::<String>();
        assert_eq!(up_to(0), "<Één.>\nQ: ");
        assert_eq!(up_to(1), "<Één.>\nQ: Is it?\nPick:\n");
    }

    #[test]
    fn a_question_with_too_few_or_too_many_answers_is_refused() {
        let decider = Decider {
            reader: Arc::new(FirstLabel(Mutex::default())),
            format: &FORMAT,
        };
        for count in [1, 4] {
            let answers = vec!["x".to_string(); count];
            assert!(decider
                .decide(&[asked()], &answers, &CancellationToken::new())
                .is_err());
        }
    }
}
