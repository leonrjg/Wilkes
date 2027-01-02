//! The words around a term, which say what it means there.

use std::path::Path;

use crate::extract::{document, html, native_text_registry};
use crate::types::{ByteRange, SourceOrigin};

/// How much of a text without pages is taken from either side of a term.
pub const AROUND: usize = 1_500;

/// The page a selection is on, or as much around it in a text without pages.
pub fn text_around(
    path: &Path,
    origin: &SourceOrigin,
    range: Option<&ByteRange>,
) -> anyhow::Result<String> {
    let line = match origin {
        SourceOrigin::PdfPage { page, .. } => {
            return document::mupdf::page_text(path, *page);
        }
        SourceOrigin::TextFile { line, .. } => *line as usize,
    };
    let text = if html::is_html(path) {
        let registry = native_text_registry();
        registry
            .find(path, None)
            .ok_or_else(|| anyhow::anyhow!("No extractor reads {}", path.display()))?
            .extract(path)?
            .text
    } else {
        std::fs::read_to_string(path)?
    };
    Ok(
        match range.and_then(|range| Some((text.get(..range.start)?, text.get(range.start..)?))) {
            Some((before, from)) => {
                let skipped = before.chars().count().saturating_sub(AROUND);
                before
                    .chars()
                    .skip(skipped)
                    .chain(from.chars().take(AROUND))
                    .collect()
            }
            // A reader that does not say which bytes says which line.
            None => {
                let before: usize = text
                    .split_inclusive('\n')
                    .take(line.saturating_sub(1))
                    .map(|line| line.chars().count())
                    .sum();
                text.chars()
                    .skip(before.saturating_sub(AROUND))
                    .take(2 * AROUND)
                    .collect()
            }
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(line: u32) -> SourceOrigin {
        SourceOrigin::TextFile { line, col: 0 }
    }

    #[test]
    fn a_text_is_cut_around_the_selection_on_whole_characters() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("note.md");
        let text = format!("{}recall{}", "é".repeat(4_000), "ü".repeat(4_000));
        std::fs::write(&path, &text).unwrap();
        let start = text.find("recall").unwrap();
        let range = ByteRange {
            start,
            end: start + 6,
        };
        let cut = text_around(&path, &at(1), Some(&range)).unwrap();
        assert_eq!(cut.chars().count(), 2 * AROUND);
        assert!(cut.contains("érecallü"));
    }

    #[test]
    fn a_text_without_a_range_is_cut_around_the_line() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("note.txt");
        let lines: Vec<String> = (1..=2_000).map(|i| format!("line {i}")).collect();
        std::fs::write(&path, lines.join("\n")).unwrap();
        let cut = text_around(&path, &at(1_000), None).unwrap();
        assert!(cut.contains("line 1000\n") && !cut.contains("line 1\n"));
    }
}
