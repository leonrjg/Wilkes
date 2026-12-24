//! Judging a text step by step.
//!
//! A process reward model is a language model trained to say of each step of an
//! argument whether it holds, given the steps before it. It is a [`Reader`]
//! like the others. Some say it in one word after each step, read off as how
//! much likelier the word for "fails" is than the word for "holds"; others
//! write a review of one step at a time and say it after that. Which it is, and
//! how it is put to the model, is a [`CheckFormat`] in the catalogue. Either
//! kind says what is wrong with a step it doubts.

use std::sync::Arc;

use tokio_util::sync::CancellationToken;

use super::engines::dispatch;
use super::explain::{review, write_line, ReviewFormat, StepInText, StepReview};
use super::{JudgedText, Reader, ReaderIdentity};

/// How a model that judges is asked.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum CheckFormat {
    /// It answers for every step in one word, in one reading of the text.
    Word(StepFormat),
    /// It has to write about a step to judge it.
    Review(ReviewFormat),
}

/// How a model is asked about a text, and how sure it has to be to be heard.
/// The strings are the model's own format, as its authors trained it on.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct StepFormat {
    /// Everything before the first step: the question, and what else the model
    /// is told.
    pub opening: &'static str,
    /// Before every step but the first.
    pub before_step: &'static str,
    /// After every step. Its answer is read off right behind this.
    pub after_step: &'static str,
    /// What stands where the answer goes once the text goes on. Every step is
    /// taken to hold there: what the model says is only listened to.
    pub filled: &'static str,
    pub holds: &'static str,
    pub fails: &'static str,
    /// A step is doubted when the chance that it holds is below this.
    pub doubted_below: f64,
    /// Behind the answer that a step fails, up to where the model writes what is
    /// wrong with it.
    pub ask_why: &'static str,
}

impl StepFormat {
    /// `steps` as the model is given them, up to the last of `wanted`, and the
    /// place behind each of those. `wanted` is in order.
    fn lay_out(&self, steps: &[impl AsRef<str>], wanted: &[usize]) -> JudgedText {
        let mut text = self.opening.to_string();
        let mut places = Vec::with_capacity(wanted.len());
        for (index, step) in steps.iter().enumerate().take(wanted.last().map_or(0, |l| l + 1)) {
            if index > 0 {
                text.push_str(self.filled);
                text.push_str(self.before_step);
            }
            text.push_str(step.as_ref());
            text.push_str(self.after_step);
            if wanted.contains(&index) {
                places.push(text.chars().count());
            }
        }
        JudgedText {
            text,
            places,
            shared: Vec::new(),
        }
    }
}

/// A reader with the format it judges in.
#[derive(Clone)]
pub struct Verifier {
    reader: Arc<dyn Reader>,
    format: &'static CheckFormat,
}

impl Verifier {
    pub fn of(reader: Arc<dyn Reader>) -> anyhow::Result<Self> {
        let format = dispatch::check_format(reader.model_id()).ok_or_else(|| {
            anyhow::anyhow!("'{}' is not a model that judges steps", reader.model_id())
        })?;
        Ok(Self { reader, format })
    }

    pub fn reader(&self) -> &dyn Reader {
        self.reader.as_ref()
    }

    pub fn identity(&self) -> ReaderIdentity {
        self.reader.identity()
    }

    /// The log-odds of a step failing past which it is doubted. A model that
    /// writes is taken at its own verdict.
    pub fn doubted_above(&self) -> f64 {
        match self.format {
            CheckFormat::Word(format) => {
                let holds = format.doubted_below;
                ((1.0 - holds) / holds).ln()
            }
            CheckFormat::Review(_) => 0.0,
        }
    }

    /// Whether it can only judge by [`Self::explain`], one step at a time.
    pub fn judges_in_writing(&self) -> bool {
        matches!(self.format, CheckFormat::Review(_))
    }

    /// For each of `wanted`, positions in `steps` in order: how much likelier
    /// the step is to fail than to hold after those before it, in log-odds.
    pub fn judge(
        &self,
        steps: &[String],
        wanted: &[usize],
        cancel: &CancellationToken,
    ) -> anyhow::Result<Vec<f64>> {
        let CheckFormat::Word(format) = self.format else {
            anyhow::bail!("{} judges one step at a time, in writing", self.reader.model_id());
        };
        if wanted.is_empty() {
            return Ok(Vec::new());
        }
        let item = format.lay_out(steps, wanted);
        let mut items = self
            .reader
            .odds(vec![item], format.fails, format.holds, cancel)?;
        Ok(items.remove(0))
    }

    /// What the model has to say of one step. One that judges in a word is
    /// taken to doubt it, and asked why. `show` is given the explanation piece
    /// by piece, as it is written.
    pub fn explain(
        &self,
        text: &StepInText,
        show: &mut dyn FnMut(&str),
        cancel: &CancellationToken,
    ) -> anyhow::Result<StepReview> {
        match self.format {
            CheckFormat::Review(format) => review(self.reader(), format, text, show, cancel),
            CheckFormat::Word(format) => {
                let mut written = format.lay_out(&text.steps, &[text.index]).text;
                written.push_str(format.fails);
                written.push_str(format.ask_why);
                Ok(StepReview {
                    explanation: write_line(self.reader(), &mut written, show, cancel)?,
                    doubt: None,
                })
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const CHAT: StepFormat = StepFormat {
        opening: "Q? ",
        before_step: "[user]",
        after_step: "[judge]",
        filled: "yes.",
        holds: "yes",
        fails: "no",
        doubted_below: 0.2,
        ask_why: "[user]why?[judge]",
    };

    #[test]
    fn a_text_is_laid_out_up_to_the_last_step_asked_about() {
        let laid = CHAT.lay_out(&["Één.", "Two.", "Three."], &[0, 1]);
        assert_eq!(laid.text, "Q? Één.[judge]yes.[user]Two.[judge]");
        // Counted in characters, as the worker does.
        let behind = |place: usize| laid.text.chars().take(place).collect::<String>();
        assert_eq!(behind(laid.places[0]), "Q? Één.[judge]");
        assert_eq!(behind(laid.places[1]), laid.text);
    }

    /// The other common kind: the answer is read off a mark that ends each
    /// step, and nothing is put in its place.
    #[test]
    fn a_format_that_marks_the_steps_needs_nothing_filled_in() {
        let marked = StepFormat {
            before_step: "",
            after_step: " \n\n\n\n",
            filled: "",
            holds: "+",
            fails: "-",
            ..CHAT
        };
        let laid = marked.lay_out(&["One.", "Two."], &[1]);
        assert_eq!(laid.text, "Q? One. \n\n\n\nTwo. \n\n\n\n");
        assert_eq!(laid.places, [laid.text.chars().count()]);
    }
}
