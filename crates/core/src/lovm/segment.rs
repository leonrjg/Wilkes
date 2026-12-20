//! A draft as paragraphs, sentences and words, with ids that survive edits.
//!
//! Only prose is segmented. A heading, a fenced block, a table or a rule is not
//! a sentence anyone reads on from, and scoring one would put a badge on it.
//! Offsets are Unicode code points, which is what the interface sends and what
//! the Python worker counts in.

use std::collections::HashSet;

use sha2::{Digest, Sha256};

use super::types::{ParagraphUnit, SentenceUnit, Span};
use crate::generate::tasks::prose::first_sentence_boundary;

/// How much of two sentences' words must be shared for an edited one to keep
/// its id.
const SAME_UNIT_OVERLAP: f64 = 0.5;

#[derive(Clone, Debug, PartialEq)]
pub struct Sentence {
    pub id: u64,
    /// Index into [`Document::paragraphs`].
    pub paragraph: usize,
    pub span: Span,
    pub text: String,
    pub key: String,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Paragraph {
    pub id: u64,
    pub span: Span,
    pub text: String,
    pub key: String,
    /// Indices into [`Document::sentences`].
    pub sentences: std::ops::Range<usize>,
}

/// A word and where it sits in the document.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Word<'a> {
    pub span: Span,
    pub text: &'a str,
}

/// Shorter words are not terms anyone has to know.
const MIN_TERM_CHARS: usize = 5;

impl Word<'_> {
    /// Whether a reader is asked if they know it. The words the question is
    /// fitted on are chosen by this too: a probe says nothing of a kind of word
    /// it was never shown.
    pub fn may_be_term(&self) -> bool {
        self.text.chars().count() >= MIN_TERM_CHARS && self.text.chars().any(char::is_alphabetic)
    }
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Document {
    pub text: String,
    pub paragraphs: Vec<Paragraph>,
    pub sentences: Vec<Sentence>,
    /// Byte offset of every code point, and the length at the end.
    bytes: Vec<usize>,
}

/// Hands out unit ids for one session.
#[derive(Debug)]
pub struct IdSource(u64);

impl Default for IdSource {
    fn default() -> Self {
        Self(1)
    }
}

impl IdSource {
    fn next(&mut self) -> u64 {
        let id = self.0;
        self.0 += 1;
        id
    }
}

pub fn content_key(text: &str) -> String {
    let digest = Sha256::digest(text.as_bytes());
    digest.iter().take(12).map(|b| format!("{b:02x}")).collect()
}

impl Document {
    /// Segment `text`, keeping the ids `previous` gave to what is still here.
    pub fn parse(text: &str, previous: Option<&Document>, ids: &mut IdSource) -> Self {
        let mut document = Self::segment(text);
        let old_paragraphs = previous.map_or(&[][..], |p| &p.paragraphs);
        let old_sentences = previous.map_or(&[][..], |p| &p.sentences);
        let kept = match_units(
            &old_paragraphs.iter().map(|p| p.text.as_str()).collect::<Vec<_>>(),
            &document.paragraphs.iter().map(|p| p.text.as_str()).collect::<Vec<_>>(),
        );
        for (paragraph, old) in document.paragraphs.iter_mut().zip(kept) {
            paragraph.id = old.map_or_else(|| ids.next(), |i| old_paragraphs[i].id);
        }
        let kept = match_units(
            &old_sentences.iter().map(|s| s.text.as_str()).collect::<Vec<_>>(),
            &document.sentences.iter().map(|s| s.text.as_str()).collect::<Vec<_>>(),
        );
        for (sentence, old) in document.sentences.iter_mut().zip(kept) {
            sentence.id = old.map_or_else(|| ids.next(), |i| old_sentences[i].id);
        }
        document
    }

    fn segment(text: &str) -> Self {
        let mut bytes: Vec<usize> = text.char_indices().map(|(at, _)| at).collect();
        bytes.push(text.len());
        let mut document = Self {
            text: text.to_string(),
            bytes,
            ..Self::default()
        };
        for (start, block) in prose_blocks(text) {
            let first = document.sentences.len();
            let index = document.paragraphs.len();
            let mut at = 0;
            while at < block.len() {
                let rest = &block[at..];
                let length = first_sentence_boundary(rest).unwrap_or(rest.len());
                let sentence = &rest[..length];
                let lead = sentence.len() - sentence.trim_start().len();
                let trimmed = sentence.trim();
                // Punctuation on its own is the tail of the sentence before.
                if trimmed.chars().any(char::is_alphanumeric) {
                    document.sentences.push(Sentence {
                        id: 0,
                        paragraph: index,
                        span: document.span_of_bytes(
                            start + at + lead,
                            start + at + lead + trimmed.len(),
                        ),
                        text: trimmed.to_string(),
                        key: content_key(trimmed),
                    });
                }
                at += length;
            }
            let sentences = first..document.sentences.len();
            if sentences.is_empty() {
                continue;
            }
            document.paragraphs.push(Paragraph {
                id: 0,
                span: document.span_of_bytes(start, start + block.len()),
                text: block.to_string(),
                key: content_key(block),
                sentences,
            });
        }
        document
    }

    /// Both bytes must be character boundaries, as every offset taken from
    /// `char_indices`, `lines` and `trim` is.
    fn span_of_bytes(&self, start: usize, end: usize) -> Span {
        let position = |byte: usize| {
            self.bytes
                .binary_search(&byte)
                .expect("segment offsets fall on character boundaries")
        };
        Span::new(position(start), position(end))
    }

    /// Length in code points.
    pub fn len(&self) -> usize {
        self.bytes.len().saturating_sub(1)
    }

    pub fn is_empty(&self) -> bool {
        self.sentences.is_empty()
    }

    /// The text of `span`, clipped to the document.
    pub fn slice(&self, span: Span) -> &str {
        if self.bytes.is_empty() {
            return "";
        }
        let end = span.end.min(self.len());
        let start = span.start.min(end);
        &self.text[self.bytes[start]..self.bytes[end]]
    }

    /// The words inside `span`: runs of letters, digits, and the apostrophes
    /// and hyphens between them.
    pub fn words(&self, span: Span) -> Vec<Word<'_>> {
        let mut words = Vec::new();
        let mut start = None;
        let end = span.end.min(self.len());
        let characters: Vec<char> = self.slice(span).chars().collect();
        for offset in 0..=characters.len() {
            let inside = characters.get(offset).is_some_and(|c| {
                c.is_alphanumeric()
                    || (matches!(c, '\'' | '\u{2019}' | '-')
                        && start.is_some()
                        && characters
                            .get(offset + 1)
                            .is_some_and(|next| next.is_alphanumeric()))
            });
            match (inside, start) {
                (true, None) => start = Some(offset),
                (false, Some(from)) => {
                    let found = Span::new(span.start + from, (span.start + offset).min(end));
                    words.push(Word {
                        span: found,
                        text: self.slice(found),
                    });
                    start = None;
                }
                _ => {}
            }
        }
        words
    }

    pub fn sentence_index(&self, id: u64) -> Option<usize> {
        self.sentences.iter().position(|s| s.id == id)
    }

    pub fn paragraph_index(&self, id: u64) -> Option<usize> {
        self.paragraphs.iter().position(|p| p.id == id)
    }

    /// The sentence holding `position`, or the last one that starts before it.
    pub fn sentence_at(&self, position: usize) -> Option<usize> {
        self.sentences
            .partition_point(|s| s.span.start <= position)
            .checked_sub(1)
    }

    pub fn sentence_units(&self) -> Vec<SentenceUnit> {
        self.sentences
            .iter()
            .map(|s| SentenceUnit {
                id: s.id,
                paragraph: self.paragraphs[s.paragraph].id,
                span: s.span,
            })
            .collect()
    }

    pub fn paragraph_units(&self) -> Vec<ParagraphUnit> {
        self.paragraphs
            .iter()
            .map(|p| ParagraphUnit {
                id: p.id,
                span: p.span,
            })
            .collect()
    }

    /// Whether `paragraph` is where the piece ends: the last one, once there
    /// are enough for an ending to be told from an opening.
    pub fn is_conclusion(&self, paragraph: usize) -> bool {
        self.paragraphs.len() >= 3 && paragraph + 1 == self.paragraphs.len()
    }
}

/// The prose blocks of a Markdown or plain text, as byte offsets and slices.
fn prose_blocks(text: &str) -> Vec<(usize, &str)> {
    // The open block, as byte offsets.
    let mut open: Option<(usize, usize)> = None;
    let mut fence: Option<&str> = None;
    let mut front_matter = false;
    let mut at = 0;
    let mut spans: Vec<(usize, usize)> = Vec::new();
    let finish = |open: &mut Option<(usize, usize)>, spans: &mut Vec<(usize, usize)>| {
        spans.extend(open.take());
    };
    for (number, line) in text.split_inclusive('\n').enumerate() {
        let start = at;
        at += line.len();
        let body = line.trim_end();
        let trimmed = body.trim_start();
        if number == 0 && trimmed == "---" {
            front_matter = true;
            continue;
        }
        if front_matter {
            front_matter = trimmed != "---";
            continue;
        }
        if let Some(mark) = fence {
            if trimmed.starts_with(mark) {
                fence = None;
            }
            continue;
        }
        if let Some(mark) = ["```", "~~~", "$$"].into_iter().find(|m| trimmed.starts_with(m)) {
            finish(&mut open, &mut spans);
            // A formula can open and close on one line.
            if mark != "$$" || trimmed.len() == 2 || !trimmed.ends_with("$$") {
                fence = Some(mark);
            }
            continue;
        }
        let quoted = strip_quote(trimmed);
        let (content, is_item) = strip_item(quoted);
        if content.is_empty() || !is_prose(quoted) {
            finish(&mut open, &mut spans);
            continue;
        }
        let from = start + (line.len() - line.trim_start().len()) + (trimmed.len() - content.len());
        let to = start + body.len();
        match open {
            Some((first, _)) if !is_item => open = Some((first, to)),
            _ => {
                finish(&mut open, &mut spans);
                open = Some((from, to));
            }
        }
    }
    finish(&mut open, &mut spans);
    spans
        .into_iter()
        .map(|(from, to)| (from, &text[from..to]))
        .collect()
}

fn strip_quote(line: &str) -> &str {
    let mut rest = line;
    while let Some(inner) = rest.strip_prefix('>') {
        rest = inner.trim_start();
    }
    rest
}

/// The text of a list item, and whether the line was one.
fn strip_item(line: &str) -> (&str, bool) {
    for mark in ["- ", "* ", "+ "] {
        if let Some(rest) = line.strip_prefix(mark) {
            let rest = rest.trim_start();
            let rest = ["[ ] ", "[x] ", "[X] "]
                .into_iter()
                .find_map(|task| rest.strip_prefix(task))
                .unwrap_or(rest);
            return (rest, true);
        }
    }
    let digits = line.chars().take_while(char::is_ascii_digit).count();
    if (1..=3).contains(&digits) {
        // ASCII digits, so characters are bytes here.
        let after = &line[digits..];
        if let Some(rest) = after.strip_prefix(". ").or_else(|| after.strip_prefix(") ")) {
            return (rest.trim_start(), true);
        }
    }
    (line, false)
}

fn is_prose(line: &str) -> bool {
    let heading = line.trim_start_matches('#');
    if heading.len() < line.len() && (heading.is_empty() || heading.starts_with(' ')) {
        return false;
    }
    if line.starts_with('|') || line.starts_with('<') || line.starts_with("![") {
        return false;
    }
    // A thematic break or a setext underline.
    line.chars().any(|c| !matches!(c, '-' | '*' | '_' | '=' | ' '))
}

fn word_set(text: &str) -> HashSet<String> {
    text.split(|c: char| !c.is_alphanumeric())
        .filter(|w| !w.is_empty())
        .map(str::to_lowercase)
        .collect()
}

fn overlap(left: &HashSet<String>, right: &HashSet<String>) -> f64 {
    let shared = left.intersection(right).count() as f64;
    let total = left.union(right).count() as f64;
    if total == 0.0 {
        0.0
    } else {
        shared / total
    }
}

/// For every new unit, the old one it is: first by equal text in order, then,
/// between those, by position and shared words.
fn match_units(old: &[&str], new: &[&str]) -> Vec<Option<usize>> {
    let mut matched: Vec<Option<usize>> = vec![None; new.len()];
    let prefix = old.iter().zip(new).take_while(|(a, b)| a == b).count();
    let suffix = old[prefix..]
        .iter()
        .rev()
        .zip(new[prefix..].iter().rev())
        .take_while(|(a, b)| a == b)
        .count();
    for (i, slot) in matched.iter_mut().enumerate().take(prefix) {
        *slot = Some(i);
    }
    for i in 0..suffix {
        matched[new.len() - 1 - i] = Some(old.len() - 1 - i);
    }
    let (old_end, new_end) = (old.len() - suffix, new.len() - suffix);

    // Longest common subsequence of what is left, which an edit keeps small.
    let (rows, columns) = (old_end - prefix, new_end - prefix);
    let mut lengths = vec![0u32; (rows + 1) * (columns + 1)];
    let at = |r: usize, c: usize| r * (columns + 1) + c;
    for r in (0..rows).rev() {
        for c in (0..columns).rev() {
            lengths[at(r, c)] = if old[prefix + r] == new[prefix + c] {
                lengths[at(r + 1, c + 1)] + 1
            } else {
                lengths[at(r + 1, c)].max(lengths[at(r, c + 1)])
            };
        }
    }
    let (mut r, mut c) = (0, 0);
    while r < rows && c < columns {
        if old[prefix + r] == new[prefix + c] {
            matched[prefix + c] = Some(prefix + r);
            r += 1;
            c += 1;
        } else if lengths[at(r + 1, c)] >= lengths[at(r, c + 1)] {
            r += 1;
        } else {
            c += 1;
        }
    }

    // An edited unit is the old one nearest to it between the same neighbours.
    let mut next_old = 0;
    for index in 0..new.len() {
        if let Some(found) = matched[index] {
            next_old = found + 1;
            continue;
        }
        let limit = matched[index..]
            .iter()
            .flatten()
            .next()
            .copied()
            .unwrap_or(old.len());
        let words = word_set(new[index]);
        let best = (next_old..limit)
            .map(|candidate| (overlap(&word_set(old[candidate]), &words), candidate))
            .filter(|(shared, _)| *shared >= SAME_UNIT_OVERLAP)
            .max_by(|a, b| a.0.total_cmp(&b.0).then(b.1.cmp(&a.1)));
        if let Some((_, candidate)) = best {
            matched[index] = Some(candidate);
            next_old = candidate + 1;
        }
    }
    matched
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(text: &str) -> Document {
        Document::parse(text, None, &mut IdSource::default())
    }

    fn sentences(document: &Document) -> Vec<&str> {
        document
            .sentences
            .iter()
            .map(|s| document.slice(s.span))
            .collect()
    }

    #[test]
    fn prose_is_segmented_and_markup_is_not() {
        let text = "---\ntitle: x\n---\n# A heading\n\nFirst one. Second, by Dr. Wu!\nStill the same paragraph.\n\n```rust\nlet a = 1. ;\n```\n\n- An item. With two.\n- Another item\n\n> Quoted words.\n\n| a | b |\n|---|---|\n\n$$\nx. y.\n$$\n\n***\n\n1. Numbered.\n";
        let document = parse(text);
        assert_eq!(
            sentences(&document),
            [
                "First one.",
                "Second, by Dr. Wu!",
                "Still the same paragraph.",
                "An item.",
                "With two.",
                "Another item",
                "Quoted words.",
                "Numbered.",
            ]
        );
        assert_eq!(document.paragraphs.len(), 5);
        for sentence in &document.sentences {
            assert_eq!(document.slice(sentence.span), sentence.text);
        }
    }

    #[test]
    fn offsets_count_code_points() {
        let document = parse("Café 😀 opens. Señor Ñu left.");
        assert_eq!(document.sentences[0].span, Span::new(0, 13));
        assert_eq!(document.sentences[1].span, Span::new(14, 28));
        assert_eq!(document.slice(Span::new(5, 6)), "😀");
        let words: Vec<_> = document.words(document.sentences[1].span);
        assert_eq!(words[1].text, "Ñu");
        assert_eq!(document.slice(words[1].span), "Ñu");
    }

    #[test]
    fn words_keep_their_inner_apostrophes_and_hyphens() {
        let document = parse("The well-known writer's 'trick' didn't work.");
        let words: Vec<_> = document
            .words(document.sentences[0].span)
            .iter()
            .map(|w| w.text)
            .collect();
        assert_eq!(
            words,
            ["The", "well-known", "writer's", "trick", "didn't", "work"]
        );
    }

    #[test]
    fn ids_survive_an_edit_elsewhere_and_a_small_edit_in_place() {
        let mut ids = IdSource::default();
        let before = Document::parse(
            "The ferry stops in January. Nobody minds.\n\nThe library opens on Sundays.\n\nThe end is near.",
            None,
            &mut ids,
        );
        let after = Document::parse(
            "A new opening line.\n\nThe ferry always stops in January. Nobody minds.\n\nThe library opens on Sundays.\n\nThe end is near.",
            Some(&before),
            &mut ids,
        );
        let id = |d: &Document, text: &str| {
            d.sentences.iter().find(|s| s.text == text).unwrap().id
        };
        for text in ["Nobody minds.", "The library opens on Sundays.", "The end is near."] {
            assert_eq!(id(&before, text), id(&after, text), "{text}");
        }
        assert_eq!(
            id(&before, "The ferry stops in January."),
            id(&after, "The ferry always stops in January.")
        );
        let fresh = id(&after, "A new opening line.");
        assert!(before.sentences.iter().all(|s| s.id != fresh));
        assert_eq!(before.paragraphs[1].id, after.paragraphs[2].id);
        let unique: HashSet<u64> = after.sentences.iter().map(|s| s.id).collect();
        assert_eq!(unique.len(), after.sentences.len());
    }

    #[test]
    fn a_replaced_sentence_is_a_new_one() {
        let mut ids = IdSource::default();
        let before = Document::parse("One thing here. Two things there.", None, &mut ids);
        let after = Document::parse(
            "One thing here. Completely unrelated words now.",
            Some(&before),
            &mut ids,
        );
        assert_eq!(before.sentences[0].id, after.sentences[0].id);
        assert_ne!(before.sentences[1].id, after.sentences[1].id);
    }

    #[test]
    fn an_empty_text_has_no_units() {
        let document = parse("");
        assert!(document.is_empty());
        assert_eq!(document.len(), 0);
        assert_eq!(document.slice(Span::new(0, 4)), "");
        assert_eq!(document.sentence_at(0), None);
    }
}
