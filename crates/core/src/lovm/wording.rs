//! Every phrase put to the reader, in one place.
//!
//! A base model is not asked questions; it is given a text to go on with, and
//! what is measured is which of two continuations it finds likelier. How well
//! that works depends on the words, so they are kept apart from the signals:
//! trying others means changing this file and bumping [`VERSION`].

/// Part of what a tier is measured on. Bump it with any change below, and every
/// configuration is validated again. Taking a reference set away lowers the sum
/// this is part of, so bump it past what that set counted for as well.
pub const VERSION: u32 = 15;

/// Two continuations of one frame. The measure is the probability of `first`
/// against `second`.
pub struct Choice {
    /// `{text}` is the draft so far.
    pub frame: &'static str,
    pub first: &'static str,
    pub second: &'static str,
}

/// Ahead of the thesis, for how well the reader could have stated it.
pub const THESIS: &str = "{text}\n\nThe point of this piece is that";

/// Ahead of the reader's own summary, which is whatever it goes on with to the
/// end of the line.
pub const SUMMARY: &str = "{text}\n\nIn one sentence, the point of this piece is that";

/// Whether a paragraph break follows a sentence end rather than continuing on.
pub const PARAGRAPH_BREAK: Choice = Choice {
    frame: "{text}",
    first: "\n\n",
    second: " ",
};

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
