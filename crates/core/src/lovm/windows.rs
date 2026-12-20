//! Reading a draft longer than the reader can hold.
//!
//! Local signals read overlapping windows aligned to paragraphs, each behind
//! the thesis and the opening paragraph. Document-level signals read one packed
//! window: the opening, the conclusion and the paragraphs in question.

use super::segment::Document;
use super::types::{Brief, Span};
use crate::read::ReaderReport;

/// Characters a token stands for at worst, in the prose this is used on. Low
/// on purpose: a window that overflows is refused by the worker.
const CHARACTERS_PER_TOKEN: usize = 3;

/// Paragraphs of the previous window a window starts with, so that nothing is
/// read without what comes just before it.
const OVERLAP: usize = 1;

/// One stretch of a draft as the reader is given it.
#[derive(Clone, Debug, PartialEq)]
pub struct Window {
    /// What is read first and not scored.
    pub context: String,
    /// The part of the document that is.
    pub span: Span,
    /// The paragraphs this window is the one to score: those of the overlap
    /// belong to the window before.
    pub scored: std::ops::Range<usize>,
}

pub fn budget_characters(report: &ReaderReport) -> usize {
    report.window_tokens() * CHARACTERS_PER_TOKEN
}

/// What stands in front of every window but the first.
fn preamble(document: &Document, brief: &Brief, budget: usize) -> String {
    let mut preamble = String::new();
    if !brief.thesis.trim().is_empty() {
        preamble.push_str(brief.thesis.trim());
        preamble.push_str("\n\n");
    }
    if let Some(opening) = document.paragraphs.first() {
        // Never more than a third of the window: an opening that filled it
        // would leave nothing to read.
        preamble.push_str(crate::generate::truncate_chars(&opening.text, budget / 3));
        preamble.push_str("\n\n");
    }
    preamble
}

/// The windows local signals read. A draft that fits is one window with no
/// preamble, which is also the one a saved reading can be extended for.
pub fn local_windows(document: &Document, brief: &Brief, budget: usize) -> Vec<Window> {
    let paragraphs = &document.paragraphs;
    let Some(last) = paragraphs.last() else {
        return Vec::new();
    };
    if last.span.end <= budget {
        return vec![Window {
            context: String::new(),
            span: Span::new(0, last.span.end),
            scored: 0..paragraphs.len(),
        }];
    }
    let preamble = preamble(document, brief, budget);
    let room = budget.saturating_sub(preamble.chars().count()).max(1);
    let mut windows = Vec::new();
    let mut next = 0;
    while next < paragraphs.len() {
        let start = if next == 0 { 0 } else { next - OVERLAP.min(next) };
        let from = paragraphs[start].span.start;
        // At least one new paragraph, however long.
        let mut end = next + 1;
        while end < paragraphs.len() && paragraphs[end].span.end - from <= room {
            end += 1;
        }
        windows.push(Window {
            context: if next == 0 {
                String::new()
            } else {
                preamble.clone()
            },
            span: Span::new(if next == 0 { 0 } else { from }, paragraphs[end - 1].span.end),
            scored: next..end,
        });
        next = end;
    }
    windows
}

/// Chosen paragraphs read as one text, with where each one landed.
#[derive(Clone, Debug, PartialEq)]
pub struct Packed {
    pub text: String,
    /// Paragraph index and its place in `text`, in document order.
    pub placed: Vec<(usize, Span)>,
}

impl Packed {
    pub fn span_of(&self, paragraph: usize) -> Option<Span> {
        self.placed
            .iter()
            .find(|(index, _)| *index == paragraph)
            .map(|(_, span)| *span)
    }
}

/// The opening, the conclusion and `candidates`, in document order.
pub fn pack(document: &Document, candidates: &[usize]) -> Packed {
    let mut chosen: Vec<usize> = candidates.to_vec();
    if !document.paragraphs.is_empty() {
        chosen.extend([0, document.paragraphs.len() - 1]);
    }
    chosen.sort_unstable();
    chosen.dedup();
    let mut text = String::new();
    let mut length = 0;
    let mut placed = Vec::with_capacity(chosen.len());
    for index in chosen {
        if length > 0 {
            text.push_str("\n\n");
            length += 2;
        }
        let paragraph = &document.paragraphs[index].text;
        let characters = paragraph.chars().count();
        placed.push((index, Span::new(length, length + characters)));
        text.push_str(paragraph);
        length += characters;
    }
    Packed { text, placed }
}

/// Runs of neighbouring paragraphs that, read with the opening and the
/// conclusion, each fit in `budget`. One run when the whole draft fits.
pub fn sections(document: &Document, budget: usize) -> Vec<Vec<usize>> {
    let count = document.paragraphs.len();
    if count < 3 {
        return Vec::new();
    }
    let length = |index: usize| document.paragraphs[index].span.len() + 2;
    let frame = length(0) + length(count - 1);
    let room = budget.saturating_sub(frame).max(1);
    let mut sections: Vec<Vec<usize>> = vec![Vec::new()];
    let mut used = 0;
    for index in 1..count - 1 {
        let current = sections.last_mut().expect("starts with one section");
        if !current.is_empty() && used + length(index) > room {
            sections.push(vec![index]);
            used = length(index);
        } else {
            current.push(index);
            used += length(index);
        }
    }
    sections
}

#[cfg(test)]
mod tests {
    use super::super::segment::IdSource;
    use super::*;

    fn document(paragraphs: usize) -> Document {
        let text = (0..paragraphs)
            .map(|i| format!("Paragraph number {i} says one thing. Then it says another."))
            .collect::<Vec<_>>()
            .join("\n\n");
        Document::parse(&text, None, &mut IdSource::default())
    }

    #[test]
    fn a_draft_that_fits_is_one_window_without_a_preamble() {
        let document = document(3);
        let windows = local_windows(&document, &Brief::default(), 10_000);
        assert_eq!(windows.len(), 1);
        assert!(windows[0].context.is_empty());
        assert_eq!(windows[0].scored, 0..3);
    }

    #[test]
    fn every_paragraph_is_scored_once_and_windows_overlap() {
        let document = document(12);
        let brief = Brief {
            thesis: "The thesis.".into(),
            ..Brief::default()
        };
        let windows = local_windows(&document, &brief, 260);
        assert!(windows.len() > 2);
        let scored: Vec<usize> = windows.iter().flat_map(|w| w.scored.clone()).collect();
        assert_eq!(scored, (0..12).collect::<Vec<_>>());
        for window in &windows[1..] {
            assert!(window.context.starts_with("The thesis."));
            assert!(window.context.contains("Paragraph number 0"));
            assert!(window.span.start < document.paragraphs[window.scored.start].span.start);
        }
    }

    #[test]
    fn a_packed_window_knows_where_its_paragraphs_landed() {
        let document = document(6);
        let packed = pack(&document, &[3, 2]);
        assert_eq!(
            packed.placed.iter().map(|(i, _)| *i).collect::<Vec<_>>(),
            [0, 2, 3, 5]
        );
        let characters: Vec<char> = packed.text.chars().collect();
        for (index, span) in &packed.placed {
            let found: String = characters[span.start..span.end].iter().collect();
            assert_eq!(found, document.paragraphs[*index].text);
        }
    }

    #[test]
    fn sections_cover_the_body_once() {
        let document = document(9);
        let parts = sections(&document, 300);
        assert!(parts.len() > 1);
        assert_eq!(parts.concat(), (1..8).collect::<Vec<_>>());
        assert_eq!(sections(&document, 1 << 20).len(), 1);
    }
}
