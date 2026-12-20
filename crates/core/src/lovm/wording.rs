//! Every phrase put to the reader, in one place.
//!
//! A base model is not asked questions; it is given a text to go on with, and
//! what is measured is which of two continuations it finds likelier. How well
//! that works depends on the words, so they are kept apart from the signals:
//! trying others means changing this file and bumping [`VERSION`].

/// Part of what a tier is measured on. Bump it with any change below, and every
/// configuration is validated again.
pub const VERSION: u32 = 2;

/// Two continuations of one frame. The measure is the probability of `first`
/// against `second`.
pub struct Choice {
    /// Solved examples, read before the case. Empty when the frame needs none.
    pub examples: &'static str,
    /// The case. `{text}` is the draft so far; the others are named by use.
    pub frame: &'static str,
    pub first: &'static str,
    pub second: &'static str,
}

/// Whether something promised is still to come. `{promise}` is the sentence
/// that promised it.
pub const PROMISE: Choice = Choice {
    examples: "Text: The museum closed for two reasons. The roof leaked.\nPromise: The museum \
               closed for two reasons.\nStatus: unfinished\n\nText: She asked me three things. She \
               asked where I was born. She asked what my father did. She asked why I had \
               come.\nPromise: She asked me three things.\nStatus: finished\n\n",
    frame: "Text: {text}\nPromise: {promise}\nStatus:",
    first: " unfinished",
    second: " finished",
};

/// Who the text so far reads as written for.
pub const AUDIENCE: Choice = Choice {
    examples: "",
    frame: "{text}\n\nThis was written for readers who are",
    first: " experts",
    second: " beginners",
};

/// What the two answers of [`AUDIENCE`] are called where a person reads them.
pub const AUDIENCE_LABELS: (&str, &str) = ("experts", "beginners");

/// Ahead of a candidate antecedent. `{pronoun}` is as it stands in the text.
pub const REFERENCE: &str = "{text}\n\nIn the last sentence, \"{pronoun}\" refers to";

/// Ahead of the thesis, for how well the reader could have stated it.
pub const THESIS: &str = "{text}\n\nThe point of this piece is that";

/// Ahead of the reader's own summary, which is whatever it goes on with to the
/// end of the line.
pub const SUMMARY: &str = "{text}\n\nIn one sentence, the point of this piece is that";

/// Fill a frame. Done in one pass, so that a draft with braces of its own is
/// not taken for part of the frame.
pub fn fill(frame: &str, values: &[(&str, &str)]) -> String {
    let mut filled = String::new();
    let mut rest = frame;
    while let Some((before, after)) = rest.split_once('{') {
        filled.push_str(before);
        match after.split_once('}') {
            Some((name, tail)) => {
                let value = values.iter().find(|(key, _)| *key == name);
                debug_assert!(value.is_some(), "no value for {{{name}}}");
                filled.push_str(value.map_or("", |(_, value)| value));
                rest = tail;
            }
            None => {
                filled.push('{');
                rest = after;
            }
        }
    }
    filled.push_str(rest);
    filled
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_frame_is_filled_once_whatever_the_draft_holds() {
        assert_eq!(
            fill(
                "A {text} b {promise}.",
                &[("text", "{promise}"), ("promise", "x")]
            ),
            "A {promise} b x."
        );
    }
}
