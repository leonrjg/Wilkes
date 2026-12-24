//! What a model that checks reasoning has to say of a step of a text.
//!
//! Some judge by writing: they read the step against the ones around it, say
//! what they make of the step itself, and give their verdict after that, which
//! means nothing without. How such a model is asked is a [`ReviewFormat`] in
//! the catalogue. Asked for its view of the step alone it is wrong more often,
//! so it writes all of it, and the last part is what is shown.
//!
//! The others judge in one word, and are asked for a reason afterwards. See
//! [`super::verify`] for both.

use tokio_util::sync::CancellationToken;

use super::{JudgedText, Reader};

/// Tokens of each part that is not shown. They are cut off there: what they
/// are for is in what comes first.
const UNSHOWN_TOKENS: usize = 110;

/// Tokens of the shown part between one showing of it and the next.
const SHOWN_AT_ONCE: usize = 24;

/// Tokens past which the shown part is not going to end, and is cut off.
const SHOWN_TOKENS: usize = 480;

/// How a model is asked to review a step. The strings are the model's own
/// format, as far as its authors have said what that is.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ReviewFormat {
    /// Everything before the steps that come before the one asked about.
    pub opening: &'static str,
    /// After each of those. Every one is taken to hold.
    pub after_earlier: &'static str,
    pub before_current: &'static str,
    pub before_later: &'static str,
    /// In place of earlier or later steps where there are none.
    pub none: &'static str,
    /// After the last step, up to where the model starts to write.
    pub closing: &'static str,
    /// The headings of the parts it writes, in order. The last is the one on
    /// the step itself.
    pub parts: &'static [&'static str],
    /// After the parts, up to its verdict.
    pub before_verdict: &'static str,
    pub holds: &'static str,
    pub fails: &'static str,
}

/// A sentence as it is put to the reviewer: the text it stands in, one step
/// per sentence, and which of them is asked about.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StepInText {
    pub steps: Vec<String>,
    pub index: usize,
    /// How many sentences the text has before these. The model names a step by
    /// its number, which is that of the sentence in the whole text.
    pub skipped: usize,
}

#[derive(Clone, Debug, PartialEq)]
pub struct StepReview {
    /// What the model makes of the sentence itself.
    pub explanation: String,
    /// How much likelier it finds the sentence to fail than to hold, in
    /// log-odds, where writing this is how it judges.
    pub doubt: Option<f64>,
}

impl ReviewFormat {
    fn lay_out(&self, text: &StepInText) -> anyhow::Result<String> {
        let step = |i: usize| format!("Step {}: {}", text.skipped + i + 1, text.steps[i]);
        let lines = |range: std::ops::Range<usize>, after: &str| {
            if range.is_empty() {
                return self.none.to_string();
            }
            let lines: Vec<String> = range.map(|i| step(i) + after).collect();
            lines.join("\n")
        };
        anyhow::ensure!(
            text.index < text.steps.len(),
            "There is no sentence {} to review",
            text.index + 1
        );
        Ok([
            self.opening,
            &lines(0..text.index, self.after_earlier),
            self.before_current,
            &step(text.index),
            self.before_later,
            &lines(text.index + 1..text.steps.len(), ""),
            self.closing,
        ]
        .concat())
    }
}

/// How the model goes on with `written` to the end of the line or `tokens` of
/// them, and whether it got to the end of the line.
fn go_on(
    reader: &dyn Reader,
    written: &str,
    tokens: usize,
    cancel: &CancellationToken,
) -> anyhow::Result<(String, bool)> {
    let mut items = reader.expectations(vec![written.to_string()], tokens, cancel)?;
    Ok(match items.remove(0) {
        // Cut in the middle of a character, which it then writes again.
        Some(part) if part.tokens >= tokens => {
            (part.text.trim_end_matches('\u{FFFD}').to_string(), false)
        }
        Some(part) => (part.text, true),
        None => (String::new(), true),
    })
}

/// Have the model write one line after `written`, which it is added to. `show`
/// is given it piece by piece, as it comes.
pub(super) fn write_line(
    reader: &dyn Reader,
    written: &mut String,
    show: &mut dyn FnMut(&str),
    cancel: &CancellationToken,
) -> anyhow::Result<String> {
    let mut line = String::new();
    for _ in 0..SHOWN_TOKENS / SHOWN_AT_ONCE {
        let (piece, end) = go_on(reader, written, SHOWN_AT_ONCE, cancel)?;
        show(if line.is_empty() { piece.trim_start() } else { &piece });
        written.push_str(&piece);
        line.push_str(&piece);
        if end {
            return Ok(line.trim().to_string());
        }
    }
    show("…");
    Ok(format!("{}…", line.trim()))
}

/// Have a model that judges by writing review one sentence of a text. `show` is
/// given what it makes of the sentence itself, as it is written.
pub(super) fn review(
    reader: &dyn Reader,
    format: &ReviewFormat,
    text: &StepInText,
    show: &mut dyn FnMut(&str),
    cancel: &CancellationToken,
) -> anyhow::Result<StepReview> {
    let mut written = format.lay_out(text)?;
    let (shown, unshown) = format
        .parts
        .split_last()
        .ok_or_else(|| anyhow::anyhow!("The format has no parts"))?;
    for heading in unshown {
        written.push_str(heading);
        let (part, _) = go_on(reader, &written, UNSHOWN_TOKENS, cancel)?;
        written.push_str(part.trim_end());
        written.push_str("\n\n");
    }
    written.push_str(shown);
    let explanation = write_line(reader, &mut written, show, cancel)?;
    written.push_str(format.before_verdict);
    let item = JudgedText {
        places: vec![written.chars().count()],
        text: written,
        shared: Vec::new(),
    };
    let odds = reader.odds(vec![item], format.fails, format.holds, cancel)?;
    let doubt = odds
        .first()
        .and_then(|places| places.first())
        .ok_or_else(|| anyhow::anyhow!("The model gave no verdict"))?;
    Ok(StepReview {
        explanation,
        doubt: Some(*doubt),
    })
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use super::*;
    use crate::models::progress::ProgressTx;
    use crate::read::{
        ExpectedText, ReadOperation, ReadResult, ReaderEngine, ReaderIdentity, ReaderReport,
    };

    const FORMAT: ReviewFormat = ReviewFormat {
        opening: "Before:\n",
        after_earlier: " ok",
        before_current: "\nNow:\n",
        before_later: "\nAfter:\n",
        none: "-",
        closing: "\n>",
        parts: &["[a]", "[b]"],
        before_verdict: "\n\nSo: [",
        holds: "YES",
        fails: "NO",
    };

    fn text(index: usize) -> StepInText {
        StepInText {
            steps: ["Één.", "Two.", "Three."].map(String::from).to_vec(),
            index,
            skipped: 0,
        }
    }

    /// Goes on with what it was given to say, and keeps what it was asked.
    struct Scripted {
        says: Mutex<Vec<(&'static str, bool)>>,
        odds: f64,
        asked: Mutex<Vec<String>>,
    }

    impl Reader for Scripted {
        fn perform_reporting(
            &self,
            operation: ReadOperation,
            _: Option<&ProgressTx>,
            _: &CancellationToken,
        ) -> anyhow::Result<ReadResult> {
            Ok(match operation {
                ReadOperation::Expectations { contexts, tokens } => {
                    self.asked.lock().unwrap().push(contexts[0].clone());
                    let (said, cut) = self.says.lock().unwrap().remove(0);
                    let tokens = if cut { tokens } else { 1 };
                    ReadResult::Expectations {
                        items: vec![(!said.is_empty()).then(|| ExpectedText {
                            text: said.to_string(),
                            logprob: 0.0,
                            tokens,
                        })],
                    }
                }
                ReadOperation::Judgements { items, answers } => {
                    assert_eq!(answers, ["NO", "YES"]);
                    assert_eq!(items[0].places, [items[0].text.chars().count()]);
                    self.asked.lock().unwrap().push(items[0].text.clone());
                    ReadResult::Judgements {
                        items: vec![vec![vec![self.odds, 0.0]]],
                    }
                }
                other => anyhow::bail!("not asked here: {other:?}"),
            })
        }

        fn model_id(&self) -> &str {
            "scripted"
        }

        fn report(&self) -> &ReaderReport {
            unreachable!("an explanation does not go by the report")
        }

        fn identity(&self) -> ReaderIdentity {
            ReaderIdentity::of(ReaderEngine::Mlx, "scripted", self.report())
        }
    }

    fn reviewed(
        says: Vec<(&'static str, bool)>,
        odds: f64,
    ) -> (StepReview, Vec<String>, Vec<String>) {
        let reader = Scripted {
            says: Mutex::new(says),
            odds,
            asked: Mutex::default(),
        };
        let mut shown = Vec::new();
        let review = review(
            &reader,
            &FORMAT,
            &text(1),
            &mut |piece| shown.push(piece.to_string()),
            &CancellationToken::new(),
        );
        (review.unwrap(), shown, reader.asked.into_inner().unwrap())
    }

    #[test]
    fn a_step_is_laid_out_among_those_around_it() {
        assert_eq!(
            FORMAT.lay_out(&text(1)).unwrap(),
            "Before:\nStep 1: Één. ok\nNow:\nStep 2: Two.\nAfter:\nStep 3: Three.\n>"
        );
        assert!(FORMAT.lay_out(&text(0)).unwrap().starts_with("Before:\n-\nNow:"));
        assert!(FORMAT.lay_out(&text(2)).unwrap().ends_with("\nAfter:\n-\n>"));
        assert!(FORMAT.lay_out(&text(3)).is_err());
        let further_on = StepInText {
            skipped: 40,
            ..text(1)
        };
        assert!(FORMAT.lay_out(&further_on).unwrap().contains("Now:\nStep 42: Two."));
    }

    #[test]
    fn it_writes_every_part_and_shows_the_last_as_it_comes() {
        let (review, shown, asked) =
            reviewed(vec![(" fits ", true), (" It is \u{FFFD}", true), ("≈ wrong.", false)], 2.0);
        assert_eq!(
            review,
            StepReview {
                explanation: "It is ≈ wrong.".into(),
                doubt: Some(2.0)
            }
        );
        assert_eq!(shown, ["It is ", "≈ wrong."]);
        assert!(asked[1].ends_with("\n>[a] fits\n\n[b]"));
        assert!(asked[2].ends_with("[b] It is "));
        assert!(asked[3].ends_with("[b] It is ≈ wrong.\n\nSo: ["));
    }

    #[test]
    fn a_review_that_does_not_end_is_cut_off_and_still_has_a_verdict() {
        let endless = std::iter::repeat_n(("on ", true), 1 + SHOWN_TOKENS / SHOWN_AT_ONCE);
        let (review, shown, _) = reviewed(endless.collect(), -1.0);
        assert!(review.explanation.ends_with("on on…"), "{}", review.explanation);
        assert_eq!(shown.last().unwrap(), "…");
        assert_eq!(review.doubt, Some(-1.0));
    }
}
