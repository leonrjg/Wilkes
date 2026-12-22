//! Judging a text step by step.
//!
//! A process reward model is a language model trained to say of each step of an
//! argument whether it holds, given the steps before it. It is a [`Reader`]
//! asked one thing: after a step, how much likelier the word for "holds" is
//! than the word for "fails". What differs between such models is how that is
//! put to them, which is a [`StepFormat`] in the catalogue.

use std::sync::Arc;

use tokio_util::sync::CancellationToken;

use super::engines::dispatch;
use super::{JudgedText, Reader, ReaderIdentity};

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
    format: &'static StepFormat,
}

impl Verifier {
    pub fn of(reader: Arc<dyn Reader>) -> anyhow::Result<Self> {
        let format = dispatch::step_format(reader.model_id()).ok_or_else(|| {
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

    /// The score of [`Self::judge`] past which a step is doubted.
    pub fn doubted_above(&self) -> f64 {
        let holds = self.format.doubted_below;
        ((1.0 - holds) / holds).ln()
    }

    /// For each of `wanted`, positions in `steps` in order: how much likelier
    /// the step is to fail than to hold after those before it, in log-odds.
    pub fn judge(
        &self,
        steps: &[String],
        wanted: &[usize],
        cancel: &CancellationToken,
    ) -> anyhow::Result<Vec<f64>> {
        if wanted.is_empty() {
            return Ok(Vec::new());
        }
        let item = self.format.lay_out(steps, wanted);
        let (fails, holds) = (self.format.fails, self.format.holds);
        let mut items = self.reader.odds(vec![item], fails, holds, cancel)?;
        Ok(items.remove(0))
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
