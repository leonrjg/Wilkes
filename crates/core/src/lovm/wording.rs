//! Every phrase put to the reader, in one place.
//!
//! A base model is not asked questions; it is given a text to go on with, and
//! what is measured is which of two continuations it finds likelier. How well
//! that works depends on the words, so they are kept apart from the signals:
//! trying others means changing this file and bumping [`VERSION`].

/// Part of what a tier is measured on. Bump it with any change below, and every
/// configuration is validated again.
pub const VERSION: u32 = 3;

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

/// Whether a paragraph break follows a sentence end rather than continuing on.
pub const PARAGRAPH_BREAK: Choice = Choice {
    examples: "",
    frame: "{text}",
    first: "\n\n",
    second: " ",
};

/// Connective stance frames: how well the thesis follows a passage after
/// "Therefore," against "However,", and how well the passage follows the thesis
/// after "This is right." against "This is wrong.".
pub const STANCE_THEREFORE: &str = "{text}\nTherefore,";
pub const STANCE_HOWEVER: &str = "{text}\nHowever,";
pub const STANCE_RIGHT: &str = "{thesis}\nThis is right.";
pub const STANCE_WRONG: &str = "{thesis}\nThis is wrong.";

/// Discourse relations scored between consecutive sentences.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Relation {
    Contrast,
    Consequence,
    Example,
    Addition,
}

impl Relation {
    pub const ALL: [Relation; 4] = [
        Relation::Contrast,
        Relation::Consequence,
        Relation::Example,
        Relation::Addition,
    ];

    /// The canonical connective placed between two sentences when scoring.
    pub fn connective(self) -> &'static str {
        match self {
            Relation::Contrast => "However,",
            Relation::Consequence => "Therefore,",
            Relation::Example => "For example,",
            Relation::Addition => "Moreover,",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Relation::Contrast => "contrast",
            Relation::Consequence => "consequence",
            Relation::Example => "example",
            Relation::Addition => "addition",
        }
    }

    /// Recognised sentence-initial markers for each relation, longest first so
    /// multi-word phrases match before single words.
    fn markers(self) -> &'static [&'static str] {
        match self {
            Relation::Contrast => &[
                "on the other hand",
                "in contrast",
                "nevertheless",
                "nonetheless",
                "conversely",
                "even so",
                "however",
                "instead",
                "still",
                "yet",
                "but",
            ],
            Relation::Consequence => &[
                "as a result",
                "consequently",
                "accordingly",
                "therefore",
                "hence",
                "thus",
                "so",
            ],
            Relation::Example => &["for example", "for instance", "specifically"],
            Relation::Addition => &[
                "in addition",
                "additionally",
                "furthermore",
                "moreover",
                "besides",
                "also",
            ],
        }
    }
}

/// If `sentence` opens with a discourse connective, return its relation, the
/// written marker as it appears in the sentence, and the remainder of the
/// sentence stripped of the connective and any following comma/whitespace.
pub fn strip_leading_connective(sentence: &str) -> Option<(Relation, &str, &str)> {
    let trimmed = sentence.trim_start();
    let lower = trimmed.to_lowercase();
    for relation in Relation::ALL {
        for &marker in relation.markers() {
            let Some(after_lower) = lower.strip_prefix(marker) else {
                continue;
            };
            let next_char = after_lower.chars().next();
            // Must end at a comma or whitespace so "Also," or "But " matches,
            // while "Stillness" or "Software" does not.
            let boundary = match next_char {
                Some(',') => true,
                Some(c) if c.is_whitespace() => {
                    // Single-word "So ..." / "Still ..." / "Yet ..." / "But ..."
                    // require either a comma or a following clause.
                    true
                }
                _ => false,
            };
            if !boundary {
                continue;
            }
            let marker_chars = marker.chars().count();
            let marker_end = trimmed
                .char_indices()
                .nth(marker_chars)
                .map(|(byte, _)| byte)
                .unwrap_or(trimmed.len());
            let written = &trimmed[..marker_end];
            let mut rest = &trimmed[marker_end..];
            if let Some(after_comma) = rest.strip_prefix(',') {
                rest = after_comma;
            }
            let rest = rest.trim_start();
            if !rest.is_empty() {
                return Some((relation, written, rest));
            }
        }
    }
    None
}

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

    #[test]
    fn leading_connectives_are_recognised_without_false_prefix_matches() {
        assert_eq!(
            strip_leading_connective("However, the harbor froze."),
            Some((Relation::Contrast, "However", "the harbor froze."))
        );
        assert_eq!(
            strip_leading_connective("On the other hand, ferries are cheap."),
            Some((Relation::Contrast, "On the other hand", "ferries are cheap."))
        );
        assert_eq!(
            strip_leading_connective("Therefore, we stayed home."),
            Some((Relation::Consequence, "Therefore", "we stayed home."))
        );
        assert_eq!(
            strip_leading_connective("For example, trams wait in Zurich."),
            Some((Relation::Example, "For example", "trams wait in Zurich."))
        );
        assert_eq!(
            strip_leading_connective("Moreover, bikes ride free."),
            Some((Relation::Addition, "Moreover", "bikes ride free."))
        );
        // Must not strip words that merely start with a connective prefix.
        assert_eq!(strip_leading_connective("Stillness fell over the dock."), None);
        assert_eq!(strip_leading_connective("Software fails silently."), None);
        assert_eq!(strip_leading_connective("The ferry runs daily."), None);
    }
}
