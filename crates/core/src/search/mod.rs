pub mod grep;
pub mod hybrid;
pub(crate) mod pdf_projection;
pub mod semantic;

use crate::extract::ExtractorRegistry;
use crate::types::{
    FileMatches, Match, SearchCapabilities, SearchDocument, SearchField, SearchFieldMatch,
    SearchMode, SearchQuery,
};
use grep_matcher::Matcher;
use grep_regex::{RegexMatcher, RegexMatcherBuilder};
use tokio::sync::mpsc;

pub type SearchResultTx = mpsc::Sender<FileMatches>;

/// Non-streaming information produced by a search provider. File matches still
/// travel over `SearchResultTx`; this outcome carries terminal diagnostics and
/// the exact query-expansion text that affected ranking.
#[derive(Debug, Default)]
pub struct SearchOutcome {
    pub errors: Vec<String>,
    pub hyde_documents: Vec<String>,
    /// Number of supported files whose contents were actually searched. `None`
    /// lets providers without file-scan semantics retain the stream-derived
    /// fallback used before this field existed.
    pub files_scanned: Option<usize>,
    /// PDFs whose extracted text was read from the semantic index during an
    /// exact search. Zero for semantic searches and plain-text documents.
    pub indexed_pdf_reads: usize,
    /// PDFs that an exact search extracted from disk because index-backed text
    /// was disabled or unavailable for that document.
    pub live_pdf_fallbacks: usize,
    /// Live fallbacks specifically caused by an enabled exact-search index
    /// handle whose resident index was unavailable. A non-zero value indicates
    /// a lifecycle/load problem rather than ordinary per-document fallback.
    pub index_unavailable_fallbacks: usize,
    /// Whether hits remain past the page that was sent.
    pub has_more: bool,
}

impl From<Vec<String>> for SearchOutcome {
    fn from(errors: Vec<String>) -> Self {
        Self {
            errors,
            ..Self::default()
        }
    }
}

pub trait SearchProvider: Send + Sync {
    /// Begin searching. Results are sent to `tx` as they are discovered.
    /// Returns when the search is complete or cancelled (`tx.is_closed()`).
    /// The returned outcome contains non-fatal per-file errors (e.g. failed PDF
    /// extraction) and any query-expansion text that actually affected ranking.
    fn search(
        &self,
        query: &SearchQuery,
        extractors: &ExtractorRegistry,
        tx: SearchResultTx,
        documents: &[SearchDocument],
    ) -> anyhow::Result<SearchOutcome>;

    fn capabilities(&self) -> SearchCapabilities;
}

pub(crate) fn exact_matcher(query: &SearchQuery) -> anyhow::Result<RegexMatcher> {
    let pattern = if query.is_regex {
        query.pattern.clone()
    } else {
        let escaped = regex::escape(&query.pattern);
        escaped.replace(' ', r"\s+")
    };
    Ok(RegexMatcherBuilder::new()
        .case_insensitive(!query.case_sensitive)
        .build(&pattern)?)
}

pub(crate) fn field_matcher(query: &SearchQuery) -> anyhow::Result<RegexMatcher> {
    if query.mode == SearchMode::Grep {
        return exact_matcher(query);
    }
    Ok(RegexMatcherBuilder::new()
        .case_insensitive(true)
        .build(&regex::escape(&query.pattern))?)
}

/// Match filename and cached title/author without inventing a document-content
/// position. One hit per field is enough to admit the file and avoids a short
/// query consuming the global result budget repeatedly within one title.
pub(crate) fn document_field_matches(
    matcher: &RegexMatcher,
    document: &SearchDocument,
) -> anyhow::Result<Vec<SearchFieldMatch>> {
    let mut matches = Vec::with_capacity(3);
    if let Some(file_name) = document.path.file_name() {
        let filename = file_name.to_string_lossy();
        if let Some(found) = matcher.find(filename.as_bytes())? {
            matches.push(field_match(
                SearchField::Filename,
                &filename,
                found.start(),
                found.end(),
            ));
        }
    }
    for (field, value) in [
        (SearchField::Title, document.title.as_deref()),
        (SearchField::Author, document.author.as_deref()),
    ] {
        let Some(value) = value.filter(|value| !value.trim().is_empty()) else {
            continue;
        };
        if let Some(found) = matcher.find(value.as_bytes())? {
            matches.push(field_match(field, value, found.start(), found.end()));
        }
    }
    Ok(matches)
}

fn field_match(field: SearchField, value: &str, start: usize, end: usize) -> SearchFieldMatch {
    let bytes = value.as_bytes();
    SearchFieldMatch {
        field,
        matched_text: String::from_utf8_lossy(&bytes[start..end]).into_owned(),
        context_before: String::from_utf8_lossy(&bytes[..start]).into_owned(),
        context_after: String::from_utf8_lossy(&bytes[end..]).into_owned(),
    }
}

/// One hit, and the document it is in by its position in the search catalog.
pub(crate) struct Hit {
    pub document: usize,
    pub found: Found,
}

pub(crate) enum Found {
    /// The query occurs in the document's filename, title or author.
    Field(SearchFieldMatch),
    /// The query matched inside the document.
    Content(Match),
}

/// The leading hits of one provider's ranking, and what finding them reported.
///
/// A ranking is a fixed order for a given query and library, and asking for
/// more of it only ever extends it. That is what makes a page a plain cut.
pub(crate) struct RankedHits {
    pub hits: Vec<Hit>,
    pub outcome: SearchOutcome,
}

/// The stretch of a ranking one page shows.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Page {
    start: usize,
    end: usize,
}

impl Page {
    pub(crate) fn of(query: &SearchQuery) -> anyhow::Result<Self> {
        anyhow::ensure!(query.page > 0, "Search pages are counted from 1");
        if query.max_results == 0 {
            anyhow::ensure!(
                query.page == 1,
                "A search without a page size has one page; page {} was asked for",
                query.page
            );
            return Ok(Self {
                start: 0,
                end: usize::MAX,
            });
        }
        let start = (query.page - 1).saturating_mul(query.max_results);
        Ok(Self {
            start,
            end: start.saturating_add(query.max_results),
        })
    }

    /// How many leading hits settle this page: its own, those before it, and
    /// one more to know whether another page follows.
    pub(crate) fn wanted(self) -> usize {
        self.end.saturating_add(1)
    }

    /// The hits on this page, and whether any follow it.
    pub(crate) fn cut<T>(self, ranking: Vec<T>) -> (Vec<T>, bool) {
        let has_more = ranking.len() > self.end;
        let hits = ranking
            .into_iter()
            .skip(self.start)
            .take(self.end - self.start)
            .collect();
        (hits, has_more)
    }
}

/// Gather hits under their documents, one entry each, in the order the ranking
/// first reaches them.
pub(crate) fn group_by_document(
    hits: impl IntoIterator<Item = Hit>,
    documents: &[SearchDocument],
) -> Vec<FileMatches> {
    let mut grouped: Vec<FileMatches> = Vec::new();
    let mut position = std::collections::HashMap::new();
    for hit in hits {
        let at = *position.entry(hit.document).or_insert_with(|| {
            let document = &documents[hit.document];
            grouped.push(FileMatches {
                path: document.path.clone(),
                file_type: document.file_type.clone(),
                title: document.title.clone(),
                field_matches: Vec::new(),
                matches: Vec::new(),
                evidence: Vec::new(),
            });
            grouped.len() - 1
        });
        match hit.found {
            Found::Field(found) => grouped[at].field_matches.push(found),
            Found::Content(found) => grouped[at].matches.push(found),
        }
    }
    grouped
}

/// Every filename, title and author hit, in catalog order. They lead a ranking:
/// a document named for the query outranks one that mentions it.
pub(crate) fn field_hits(
    matcher: &RegexMatcher,
    documents: &[SearchDocument],
) -> anyhow::Result<Vec<Hit>> {
    let mut hits = Vec::new();
    for (at, document) in documents.iter().enumerate() {
        hits.extend(
            document_field_matches(matcher, document)?
                .into_iter()
                .map(|found| Hit {
                    document: at,
                    found: Found::Field(found),
                }),
        );
    }
    Ok(hits)
}

pub(crate) fn send_results(tx: &SearchResultTx, results: Vec<FileMatches>) {
    for result in results {
        if tx.is_closed() || tx.blocking_send(result).is_err() {
            break;
        }
    }
}

/// Send the page `query` asks for out of one provider's ranking.
pub(crate) fn send_page(
    query: &SearchQuery,
    page: Page,
    ranked: RankedHits,
    tx: &SearchResultTx,
    documents: &[SearchDocument],
) -> SearchOutcome {
    let (hits, has_more) = page.cut(ranked.hits);
    tracing::debug!(
        "[search] page {} of {} hit(s), more follow: {has_more}",
        query.page,
        hits.len()
    );
    send_results(tx, group_by_document(hits, documents));
    SearchOutcome {
        has_more,
        ..ranked.outcome
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::FileType;

    #[test]
    fn a_page_is_a_cut_of_the_ranking_and_says_whether_more_follow() {
        let mut query = query("x", false);
        query.max_results = 3;
        let read = |page: usize, total: usize| {
            let query = SearchQuery {
                page,
                ..query.clone()
            };
            let page = Page::of(&query).unwrap();
            page.cut((0..total.min(page.wanted())).collect::<Vec<_>>())
        };
        assert_eq!(read(1, 7), (vec![0, 1, 2], true));
        assert_eq!(read(2, 7), (vec![3, 4, 5], true));
        assert_eq!(read(3, 7), (vec![6], false));
        assert_eq!(read(4, 7), (vec![], false));
        // A page that is exactly the end has nothing after it.
        assert_eq!(read(2, 6), (vec![3, 4, 5], false));
    }

    #[test]
    fn a_search_without_a_page_size_has_one_page() {
        let mut query = query("x", false);
        query.max_results = 0;
        let page = Page::of(&query).unwrap();
        assert_eq!(page.cut((0..200).collect::<Vec<_>>()).0.len(), 200);
        query.page = 2;
        assert!(Page::of(&query).is_err());
        query.max_results = 5;
        query.page = 0;
        assert!(Page::of(&query).is_err());
    }

    fn query(pattern: &str, case_sensitive: bool) -> SearchQuery {
        SearchQuery {
            pattern: pattern.into(),
            is_regex: true,
            case_sensitive,
            root: std::path::PathBuf::from("/library"),
            max_results: 10,
            page: 1,
            respect_gitignore: true,
            max_file_size: 0,
            context_lines: 0,
            mode: SearchMode::Grep,
            scope: Default::default(),
            supported_extensions: vec!["txt".into()],
            collection_id: None,
            tag_ids: Vec::new(),
        }
    }

    #[test]
    fn field_matching_honors_regex_case_and_unicode_boundaries() {
        let document = SearchDocument {
            path: std::path::PathBuf::from("/library/Résumé Paper.txt"),
            file_type: FileType::PlainText,
            title: None,
            author: None,
        };
        let insensitive = field_matcher(&query(r"^résumé\s", false)).unwrap();
        let matched = document_field_matches(&insensitive, &document).unwrap();
        assert_eq!(matched.len(), 1);
        assert_eq!(matched[0].matched_text, "Résumé ");

        let sensitive = field_matcher(&query(r"^résumé\s", true)).unwrap();
        assert!(document_field_matches(&sensitive, &document)
            .unwrap()
            .is_empty());
    }

    #[test]
    fn field_matching_admits_cached_author_alongside_title() {
        let document = SearchDocument {
            path: std::path::PathBuf::from("/library/paper.txt"),
            file_type: FileType::PlainText,
            title: Some("Lattice Dynamics".into()),
            author: Some("Ada Lovelace; Grace Hopper".into()),
        };
        let matcher = field_matcher(&query("lovelace", false)).unwrap();
        let matched = document_field_matches(&matcher, &document).unwrap();
        assert_eq!(matched.len(), 1);
        assert_eq!(matched[0].field, SearchField::Author);
        assert_eq!(matched[0].matched_text, "Lovelace");
        assert_eq!(matched[0].context_before, "Ada ");
        assert_eq!(matched[0].context_after, "; Grace Hopper");

        let blank = SearchDocument {
            author: Some("   ".into()),
            ..document
        };
        assert!(document_field_matches(&matcher, &blank).unwrap().is_empty());
    }
}
