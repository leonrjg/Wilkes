use crate::extract::ExtractorRegistry;
use crate::metadata::cache::FileIdentity;
use crate::text_index::DocumentTextIndex;
use crate::types::{
    ByteRange, FileType, Match, SearchCapabilities, SearchDocument, SearchQuery, SourceMap,
    SourceOrigin,
};
use grep_matcher::Matcher;
use grep_regex::RegexMatcher;
use grep_searcher::{Searcher, SearcherBuilder, Sink, SinkMatch};
use rayon::prelude::*;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use super::{
    exact_matcher, field_hits, pdf_projection, send_page, Found, Hit, Page, RankedHits,
    SearchOutcome, SearchProvider, SearchResultTx,
};

/// Where exact search may read a paged document's text from instead of
/// extracting it.
#[derive(Clone, Default)]
pub enum StoredText {
    /// Every paged document is extracted live (the setting is off).
    #[default]
    Disabled,
    /// The setting is on but the document text index could not be opened, so
    /// every paged document is extracted live and counted as such.
    Unavailable,
    /// Read from the document text index; documents it cannot serve are
    /// extracted live.
    Available(Arc<DocumentTextIndex>),
}

/// What the last exact search found in the documents it had to extract.
///
/// Reading a PDF takes seconds, and every page of a search starts from the
/// first document. This is what makes turning a page cost only the documents
/// the pages before it did not read. It holds one search at a time: asking
/// something else replaces it.
#[derive(Default)]
pub struct LiveMatches(Mutex<FoundLive>);

#[derive(Default)]
struct FoundLive {
    question: Option<Question>,
    documents: HashMap<PathBuf, (FileIdentity, Vec<Match>)>,
}

/// What decides an extracted document's matches, besides its content.
#[derive(Clone, PartialEq, Eq)]
struct Question {
    pattern: String,
    is_regex: bool,
    case_sensitive: bool,
}

impl Question {
    fn of(query: &SearchQuery) -> Self {
        Self {
            pattern: query.pattern.clone(),
            is_regex: query.is_regex,
            case_sensitive: query.case_sensitive,
        }
    }
}

impl LiveMatches {
    fn recall(&self, query: &SearchQuery, path: &Path) -> Option<Vec<Match>> {
        let identity = FileIdentity::for_path(path)?;
        let held = self.0.lock().unwrap_or_else(|p| p.into_inner());
        if held.question.as_ref() != Some(&Question::of(query)) {
            return None;
        }
        held.documents
            .get(path)
            .filter(|(read, _)| *read == identity)
            .map(|(_, matches)| matches.clone())
    }

    /// `read` is the file as it was before it was extracted, so a change made
    /// meanwhile leaves an entry that no longer answers for it.
    fn remember(&self, query: &SearchQuery, path: &Path, read: FileIdentity, found: &[Match]) {
        let question = Question::of(query);
        let mut held = self.0.lock().unwrap_or_else(|p| p.into_inner());
        if held.question.as_ref() != Some(&question) {
            *held = FoundLive {
                question: Some(question),
                documents: HashMap::new(),
            };
        }
        held.documents
            .insert(path.to_path_buf(), (read, found.to_vec()));
    }
}

#[derive(Default)]
struct GrepDiagnostics {
    indexed_pdf_reads: AtomicUsize,
    live_pdf_fallbacks: AtomicUsize,
    index_unavailable_fallbacks: AtomicUsize,
}

pub struct GrepSearchProvider {
    /// Where paged documents' text is read from. Documents the store does not
    /// hold (or that changed on disk) are extracted live.
    stored_text: StoredText,
    /// What this search already found in documents it extracted live.
    live_matches: Arc<LiveMatches>,
}

impl GrepSearchProvider {
    pub fn new() -> Self {
        Self {
            stored_text: StoredText::Disabled,
            live_matches: Arc::default(),
        }
    }

    /// Share what was found in live-extracted documents with the searches that
    /// follow, so the next page does not extract them again.
    pub fn with_live_matches(mut self, live_matches: Arc<LiveMatches>) -> Self {
        self.live_matches = live_matches;
        self
    }

    /// Read paged documents' text from the document text index when it holds
    /// the file's current text, extracting live otherwise.
    pub fn with_stored_text(mut self, stored_text: StoredText) -> Self {
        self.stored_text = stored_text;
        self
    }

    fn build_matcher(query: &SearchQuery) -> anyhow::Result<RegexMatcher> {
        exact_matcher(query)
    }

    /// The first `wanted` hits in catalog order: filename, title and author
    /// hits, then the hits inside each document.
    ///
    /// Documents are read in parallel but handed out in order, and reading
    /// stops once an unbroken run of them from the start holds enough. Which
    /// hits come first is therefore a fact about the library, never about
    /// which document happened to be read fastest.
    pub(crate) fn rank(
        &self,
        query: &SearchQuery,
        extractors: &ExtractorRegistry,
        tx: &SearchResultTx,
        documents: &[SearchDocument],
        wanted: usize,
    ) -> anyhow::Result<RankedHits> {
        let matcher = Self::build_matcher(query)?;
        let has_pdf = documents
            .iter()
            .any(|document| document.file_type == FileType::Paged);
        let pdf_literal_matcher = (!query.is_regex && has_pdf)
            .then(|| pdf_projection::literal_matcher(&query.pattern, query.case_sensitive))
            .transpose()?;
        let errors = Mutex::new(Vec::new());
        let files_scanned = AtomicUsize::new(0);
        let diagnostics = GrepDiagnostics::default();
        let mut hits = field_hits(&matcher, documents)?;
        let scan = OrderedScan::new(documents.len(), wanted.saturating_sub(hits.len()));
        let mut contents: Vec<(usize, Vec<Match>)> = documents
            .iter()
            .enumerate()
            .par_bridge()
            .filter_map(|(at, document)| {
                if tx.is_closed() || !scan.needs(at) {
                    return None;
                }
                files_scanned.fetch_add(1, Ordering::Relaxed);
                let matches = search_document_content(
                    document,
                    query,
                    extractors,
                    &matcher,
                    pdf_literal_matcher.as_ref(),
                    &self.stored_text,
                    &self.live_matches,
                    &diagnostics,
                )
                .unwrap_or_else(|err| {
                    errors
                        .lock()
                        .unwrap()
                        .push(format!("{}: {err:#}", document.path.display()));
                    Vec::new()
                });
                scan.record(at, matches.len());
                (!matches.is_empty()).then_some((at, matches))
            })
            .collect();
        contents.sort_by_key(|(at, _)| *at);
        hits.extend(contents.into_iter().flat_map(|(at, matches)| {
            matches.into_iter().map(move |found| Hit {
                document: at,
                found: Found::Content(found),
            })
        }));
        hits.truncate(wanted);

        Ok(RankedHits {
            hits,
            outcome: SearchOutcome {
                errors: errors.into_inner().unwrap(),
                files_scanned: Some(files_scanned.load(Ordering::Relaxed)),
                indexed_pdf_reads: diagnostics.indexed_pdf_reads.load(Ordering::Relaxed),
                live_pdf_fallbacks: diagnostics.live_pdf_fallbacks.load(Ordering::Relaxed),
                index_unavailable_fallbacks: diagnostics
                    .index_unavailable_fallbacks
                    .load(Ordering::Relaxed),
                ..SearchOutcome::default()
            },
        })
    }
}

/// When a parallel read of the catalog may stop: once the documents read
/// without a gap from the first one hold `wanted` hits between them.
struct OrderedScan {
    wanted: usize,
    /// Documents from this position on are not needed.
    stop: AtomicUsize,
    progress: Mutex<ScanProgress>,
}

struct ScanProgress {
    counts: Vec<Option<usize>>,
    /// Every document before this position has been read.
    next: usize,
    found: usize,
}

impl OrderedScan {
    fn new(documents: usize, wanted: usize) -> Self {
        Self {
            wanted,
            stop: AtomicUsize::new(if wanted == 0 { 0 } else { usize::MAX }),
            progress: Mutex::new(ScanProgress {
                counts: vec![None; documents],
                next: 0,
                found: 0,
            }),
        }
    }

    fn needs(&self, at: usize) -> bool {
        at < self.stop.load(Ordering::Relaxed)
    }

    fn record(&self, at: usize, hits: usize) {
        let mut guard = self.progress.lock().unwrap();
        let progress = &mut *guard;
        progress.counts[at] = Some(hits);
        while progress.found < self.wanted {
            let Some(Some(count)) = progress.counts.get(progress.next) else {
                return;
            };
            progress.found = progress.found.saturating_add(*count);
            progress.next += 1;
        }
        self.stop.store(progress.next, Ordering::Relaxed);
    }
}

impl Default for GrepSearchProvider {
    fn default() -> Self {
        Self::new()
    }
}

impl SearchProvider for GrepSearchProvider {
    fn search(
        &self,
        query: &SearchQuery,
        extractors: &ExtractorRegistry,
        tx: SearchResultTx,
        documents: &[SearchDocument],
    ) -> anyhow::Result<SearchOutcome> {
        let page = Page::of(query)?;
        let ranked = self.rank(query, extractors, &tx, documents, page.wanted())?;
        Ok(send_page(query, page, ranked, &tx, documents))
    }

    fn capabilities(&self) -> SearchCapabilities {
        SearchCapabilities {
            supports_regex: true,
            supports_case_sensitivity: true,
            is_indexed: false,
            supported_file_types: vec![
                "txt".into(),
                "md".into(),
                "rs".into(),
                "py".into(),
                "js".into(),
                "ts".into(),
                "json".into(),
                "toml".into(),
                "yaml".into(),
            ],
            requires_index: false,
            semantic_index_built: false,
            supported_engines: crate::types::EmbeddingEngine::supported_engines(),
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn search_document_content(
    document: &SearchDocument,
    query: &SearchQuery,
    extractors: &ExtractorRegistry,
    matcher: &RegexMatcher,
    pdf_literal_matcher: Option<&RegexMatcher>,
    stored_text: &StoredText,
    live_matches: &LiveMatches,
    diagnostics: &GrepDiagnostics,
) -> anyhow::Result<Vec<Match>> {
    let path = document.path.as_path();
    match &document.file_type {
        // HTML is searched in the text the viewer shows, never in its markup,
        // and every match is mapped back to the bytes of the file.
        FileType::PlainText if crate::extract::html::is_html(path) => {
            search_html_file(path, matcher)
        }
        // Plain text is memory-mapped and already fast, with exact line/column
        // origins; the text index does not hold it.
        FileType::PlainText => search_text_file(path, matcher, query.context_lines as u64),
        FileType::Paged => {
            if let Some(found) = live_matches.recall(query, path) {
                return Ok(found);
            }
            let read_live = || {
                let read = FileIdentity::for_path(path);
                let found = live_pdf_matches(path, extractors, matcher, pdf_literal_matcher)?;
                if let Some(read) = read {
                    live_matches.remember(query, path, read, &found);
                }
                Ok(found)
            };
            let store = match stored_text {
                StoredText::Available(store) => store,
                StoredText::Unavailable => {
                    diagnostics
                        .live_pdf_fallbacks
                        .fetch_add(1, Ordering::Relaxed);
                    diagnostics
                        .index_unavailable_fallbacks
                        .fetch_add(1, Ordering::Relaxed);
                    return read_live();
                }
                StoredText::Disabled => {
                    diagnostics
                        .live_pdf_fallbacks
                        .fetch_add(1, Ordering::Relaxed);
                    return read_live();
                }
            };
            // A store fault is logged and demoted to live extraction rather
            // than failing the file; "not held / stale" is simply `None`.
            let stored = store.document_for_path(path).unwrap_or_else(|e| {
                tracing::warn!(
                    "stored text unreadable for {}, extracting live: {e:#}",
                    path.display()
                );
                None
            });
            match stored {
                Some(document) => {
                    diagnostics
                        .indexed_pdf_reads
                        .fetch_add(1, Ordering::Relaxed);
                    search_text_and_map(
                        &document.text,
                        &document.source_map,
                        matcher,
                        pdf_literal_matcher,
                    )
                }
                None => {
                    diagnostics
                        .live_pdf_fallbacks
                        .fetch_add(1, Ordering::Relaxed);
                    read_live()
                }
            }
        }
    }
}

// ── Text file search ──────────────────────────────────────────────────────────

type SinkError = Box<dyn std::error::Error>;

struct CollectSink<'m> {
    matcher: &'m RegexMatcher,
    matches: Vec<Match>,
}

impl<'m> Sink for CollectSink<'m> {
    type Error = SinkError;

    fn matched(&mut self, _searcher: &Searcher, mat: &SinkMatch<'_>) -> Result<bool, Self::Error> {
        let line = mat.bytes();
        let line_num = mat.line_number().unwrap_or(0) as u32;
        let base_offset = mat.absolute_byte_offset() as usize;

        // Collect all matches within this line without holding self borrow.
        let mut line_matches: Vec<Match> = Vec::new();

        self.matcher
            .find_iter(line, |m| {
                let start = m.start();
                let end = m.end();
                let matched_text = String::from_utf8_lossy(&line[start..end]).into_owned();
                let context_before = String::from_utf8_lossy(&line[..start]).into_owned();
                let context_after = String::from_utf8_lossy(&line[end..])
                    .trim_end_matches(['\n', '\r'])
                    .to_owned();

                line_matches.push(Match {
                    text_range: Some(ByteRange {
                        start: base_offset + start,
                        end: base_offset + end,
                    }),
                    matched_text,
                    context_before,
                    context_after,
                    origin: SourceOrigin::TextFile {
                        line: line_num,
                        col: start as u32,
                    },
                    score: None,
                });
                true
            })
            .map_err(|e| -> SinkError { Box::new(e) as SinkError })?;

        self.matches.extend(line_matches);
        Ok(true)
    }
}

fn search_text_file(
    path: &Path,
    matcher: &RegexMatcher,
    context_lines: u64,
) -> anyhow::Result<Vec<Match>> {
    let mut sink = CollectSink {
        matcher,
        matches: Vec::new(),
    };

    let mut searcher = SearcherBuilder::new()
        .line_number(true)
        .before_context(context_lines as usize)
        .after_context(context_lines as usize)
        .build();

    // Ignore per-file errors (permission denied, binary content, etc.)
    let _ = searcher.search_path(matcher, path, &mut sink);

    Ok(sink.matches)
}

// ── HTML search ───────────────────────────────────────────────────────────────

/// Search an HTML file's visible text. A match is reported at the file bytes
/// it was read from — the range the viewer highlights — on the line of the
/// file where it starts, with context taken from the visible text around it.
fn search_html_file(path: &Path, matcher: &RegexMatcher) -> anyhow::Result<Vec<Match>> {
    let source = match std::fs::read_to_string(path) {
        Ok(source) => source,
        Err(error) => {
            // The plain-text search skips a file it cannot read; so does this,
            // but says so.
            tracing::warn!("exact search could not read {}: {error}", path.display());
            return Ok(Vec::new());
        }
    };
    let (_, projection) = crate::extract::html::read(&source);
    let visible = projection.as_str();
    let mut matches = Vec::new();
    matcher
        .find_iter(projection.as_bytes(), |found| {
            if found.start() == found.end() {
                return true;
            }
            let projected = ByteRange {
                start: found.start(),
                end: found.end(),
            };
            let Some(raw) = projection.raw_range(projected.clone()) else {
                return true;
            };
            let line_start = source[..raw.start].rfind('\n').map_or(0, |at| at + 1);
            let line = source[..raw.start].matches('\n').count() as u32 + 1;
            matches.push(Match {
                text_range: Some(raw.clone()),
                matched_text: visible[projected.start..projected.end].to_string(),
                context_before: extract_context_before(visible, projected.start, 120)
                    .replace(['\n', '\r'], " "),
                context_after: extract_context_after(visible, projected.end, 120)
                    .replace(['\n', '\r'], " "),
                origin: SourceOrigin::TextFile {
                    line,
                    col: (raw.start - line_start) as u32,
                },
                score: None,
            });
            true
        })
        .map_err(anyhow::Error::from)?;
    Ok(matches)
}

// ── Extracted content search (PDF / future formats) ──────────────────────────

/// Extract a PDF live and search it. Used when stored text is disabled, or the
/// store does not hold this file's current text.
fn live_pdf_matches(
    path: &Path,
    extractors: &ExtractorRegistry,
    matcher: &RegexMatcher,
    pdf_literal_matcher: Option<&RegexMatcher>,
) -> anyhow::Result<Vec<Match>> {
    let extractor = extractors
        .find(path, None)
        .ok_or_else(|| anyhow::anyhow!("no extractor registered"))?;
    let content = extractor.extract(path)?;
    search_text_and_map(
        &content.text,
        &content.source_map,
        matcher,
        pdf_literal_matcher,
    )
}

/// Search already-extracted PDF text and resolve every result against the raw
/// extraction. Literal queries use an artifact-normalized projection; regex
/// queries retain their historical raw-text semantics. Shared by the live and
/// index-backed paths so both produce identical `Match` shapes.
fn search_text_and_map(
    full: &str,
    source_map: &SourceMap,
    matcher: &RegexMatcher,
    pdf_literal_matcher: Option<&RegexMatcher>,
) -> anyhow::Result<Vec<Match>> {
    if let Some(literal_matcher) = pdf_literal_matcher {
        let projection = crate::text_projection::TextProjection::pdf_search(full);
        return collect_pdf_matches(
            full,
            source_map,
            projection.as_bytes(),
            literal_matcher,
            |range| projection.raw_range(range),
        );
    }

    collect_pdf_matches(full, source_map, full.as_bytes(), matcher, Some)
}

fn collect_pdf_matches(
    full: &str,
    source_map: &SourceMap,
    searchable: &[u8],
    matcher: &RegexMatcher,
    map_range: impl Fn(ByteRange) -> Option<ByteRange>,
) -> anyhow::Result<Vec<Match>> {
    let raw = full.as_bytes();
    let mut matches = Vec::new();

    matcher
        .find_iter(searchable, |m| {
            let Some(raw_range) = map_range(ByteRange {
                start: m.start(),
                end: m.end(),
            }) else {
                return true;
            };
            let matched_text =
                String::from_utf8_lossy(&raw[raw_range.start..raw_range.end]).into_owned();
            let origin =
                source_map
                    .resolve_range(raw_range.clone())
                    .unwrap_or(SourceOrigin::PdfPage {
                        page: 1,
                        bbox: None,
                    });

            // Extract ~120-char context windows around the match using char
            // boundaries so we don't split UTF-8 sequences.
            // We replace newlines with spaces in the context so the result looks
            // clean in the UI list even if it spans a line break.
            let ctx_before =
                extract_context_before(full, raw_range.start, 120).replace(['\n', '\r'], " ");
            let ctx_after =
                extract_context_after(full, raw_range.end, 120).replace(['\n', '\r'], " ");

            matches.push(Match {
                text_range: Some(raw_range),
                matched_text,
                context_before: ctx_before,
                context_after: ctx_after,
                origin,
                score: None,
            });
            true
        })
        .map_err(anyhow::Error::from)?;

    Ok(matches)
}

/// Return up to `max_chars` characters immediately before `byte_pos`,
/// trimming leading whitespace.
fn extract_context_before(text: &str, byte_pos: usize, max_chars: usize) -> String {
    // Walk back to a valid char boundary.
    let end = (0..=byte_pos.min(text.len()))
        .rev()
        .find(|&i| text.is_char_boundary(i))
        .unwrap_or(0);
    let prefix = &text[..end];
    let chars: Vec<char> = prefix.chars().collect();
    let start = chars.len().saturating_sub(max_chars);
    chars[start..]
        .iter()
        .collect::<String>()
        .trim_start()
        .to_string()
}

/// Return up to `max_chars` characters immediately after `byte_pos`,
/// trimming trailing whitespace.
fn extract_context_after(text: &str, byte_pos: usize, max_chars: usize) -> String {
    // Walk forward to a valid char boundary.
    let clamped = byte_pos.min(text.len());
    let start = (clamped..=text.len())
        .find(|&i| text.is_char_boundary(i))
        .unwrap_or(text.len());
    let chars: Vec<char> = text[start..].chars().collect();
    let end = chars.len().min(max_chars);
    chars[..end]
        .iter()
        .collect::<String>()
        .trim_end()
        .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::extract::{ContentExtractor, ExtractorRegistry};
    use crate::types::{ExtractedContent, SearchScope};
    use std::fs;
    use tempfile::tempdir;

    fn test_document(path: std::path::PathBuf, query: &SearchQuery) -> SearchDocument {
        SearchDocument {
            file_type: FileType::detect(&path, &query.supported_extensions).unwrap(),
            path,
            title: None,
            author: None,
        }
    }

    fn test_documents(query: &SearchQuery) -> Vec<SearchDocument> {
        let paths: Vec<std::path::PathBuf> = match &query.scope {
            SearchScope::File { path } => vec![path.clone()],
            SearchScope::Corpus => ignore::WalkBuilder::new(&query.root)
                .build()
                .filter_map(Result::ok)
                .filter(|entry| entry.path().is_file())
                .map(|entry| entry.into_path())
                .collect(),
            SearchScope::All => Vec::new(),
        };
        paths
            .into_iter()
            .filter(|path| {
                query.max_file_size == 0
                    || path
                        .metadata()
                        .is_ok_and(|metadata| metadata.len() <= query.max_file_size)
            })
            .filter(|path| FileType::detect(path, &query.supported_extensions).is_some())
            .map(|path| test_document(path, query))
            .collect()
    }

    #[test]
    fn test_build_matcher() {
        let mut query = SearchQuery {
            pattern: "hello".to_string(),
            is_regex: false,
            case_sensitive: false,
            root: Path::new(".").to_path_buf(),
            max_results: 0,
            page: 1,
            respect_gitignore: true,
            max_file_size: 0,
            context_lines: 0,
            mode: crate::types::SearchMode::Grep,
            scope: Default::default(),
            supported_extensions: vec![],
            collection_id: None,
            tag_ids: Vec::new(),
        };

        let matcher = GrepSearchProvider::build_matcher(&query).unwrap();
        assert!(matcher.is_match("Hello".as_bytes()).unwrap());

        query.case_sensitive = true;
        let matcher = GrepSearchProvider::build_matcher(&query).unwrap();
        assert!(!matcher.is_match("Hello".as_bytes()).unwrap());
    }

    /// An HTML file is searched in what the viewer shows: a word split by an
    /// inline tag is one word, markup and pictures match nothing, and a match
    /// is reported at the file bytes and line the viewer highlights.
    #[test]
    fn html_is_searched_in_its_visible_text_and_reported_at_file_bytes() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("post.html");
        let source = "<html><head><title>class title</title></head>\n<body>\n<p class=\"lead\">An un<em>believ</em>able caf&eacute; story.</p>\n<img src=\"data:image/png;base64,dW5iZWxpZXZhYmxl\" alt=\"class\">\n</body></html>\n";
        fs::write(&path, source).unwrap();
        let matcher = |pattern: &str| {
            GrepSearchProvider::build_matcher(&SearchQuery {
                pattern: pattern.to_string(),
                is_regex: false,
                case_sensitive: false,
                root: dir.path().to_path_buf(),
                max_results: 0,
                page: 1,
                respect_gitignore: false,
                max_file_size: 0,
                context_lines: 0,
                mode: crate::types::SearchMode::Grep,
                scope: Default::default(),
                supported_extensions: vec!["html".into()],
                collection_id: None,
                tag_ids: Vec::new(),
            })
            .unwrap()
        };

        let found = search_html_file(&path, &matcher("unbelievable café")).unwrap();
        assert_eq!(found.len(), 1);
        let range = found[0].text_range.clone().unwrap();
        assert_eq!(
            &source[range.start..range.end],
            "un<em>believ</em>able caf&eacute;"
        );
        assert_eq!(found[0].matched_text, "unbelievable café");
        assert!(matches!(
            found[0].origin,
            SourceOrigin::TextFile { line: 3, .. }
        ));
        assert_eq!(found[0].context_after, " story.");

        // Attributes, the title and the picture's bytes are not text.
        for hidden in ["class", "lead", "base64", "title"] {
            assert!(
                search_html_file(&path, &matcher(hidden))
                    .unwrap()
                    .is_empty(),
                "{hidden}"
            );
        }
    }

    #[test]
    fn test_context_extraction() {
        let text = "The quick brown fox jumps over the lazy dog";
        // fox starts at index 16
        // "brown " is before "fox" (from index 10 to 16)
        assert_eq!(extract_context_before(text, 16, 6), "brown ");
        assert_eq!(extract_context_after(text, 19, 6), " jumps");
    }

    #[test]
    fn test_search_text_file() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("test.txt");
        fs::write(&path, "line 1\nmatch this\nline 3").unwrap();

        let query = SearchQuery {
            pattern: "match".to_string(),
            is_regex: false,
            case_sensitive: true,
            root: dir.path().to_path_buf(),
            max_results: 0,
            page: 1,
            respect_gitignore: true,
            max_file_size: 0,
            context_lines: 0,
            mode: crate::types::SearchMode::Grep,
            scope: Default::default(),
            supported_extensions: vec!["txt".to_string()],
            collection_id: None,
            tag_ids: Vec::new(),
        };

        let matcher = GrepSearchProvider::build_matcher(&query).unwrap();
        let matches = search_text_file(&path, &matcher, 0).unwrap();

        assert_eq!(matches.len(), 1);
        assert_eq!(matches[0].matched_text, "match");
        match matches[0].origin {
            SourceOrigin::TextFile { line, .. } => assert_eq!(line, 2),
            _ => panic!("Expected TextFile origin"),
        }
    }

    #[test]
    fn test_search_regex() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("test.txt");
        fs::write(&path, "user_123\nadmin_456\nguest").unwrap();

        let query = SearchQuery {
            pattern: r"\w+_\d+".to_string(),
            is_regex: true,
            case_sensitive: true,
            root: dir.path().to_path_buf(),
            max_results: 0,
            page: 1,
            respect_gitignore: true,
            max_file_size: 0,
            context_lines: 0,
            mode: crate::types::SearchMode::Grep,
            scope: Default::default(),
            supported_extensions: vec!["txt".to_string()],
            collection_id: None,
            tag_ids: Vec::new(),
        };

        let matcher = GrepSearchProvider::build_matcher(&query).unwrap();
        let matches = search_text_file(&path, &matcher, 0).unwrap();

        assert_eq!(matches.len(), 2);
        assert_eq!(matches[0].matched_text, "user_123");
        assert_eq!(matches[1].matched_text, "admin_456");
    }

    #[test]
    fn test_search_with_context() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("test.txt");
        fs::write(&path, "line 1\nline 2 (target)\nline 3").unwrap();

        let query = SearchQuery {
            pattern: "target".to_string(),
            is_regex: false,
            case_sensitive: true,
            root: dir.path().to_path_buf(),
            max_results: 0,
            page: 1,
            respect_gitignore: true,
            max_file_size: 0,
            context_lines: 1, // One line of context
            mode: crate::types::SearchMode::Grep,
            scope: Default::default(),
            supported_extensions: vec!["txt".to_string()],
            collection_id: None,
            tag_ids: Vec::new(),
        };

        let matcher = GrepSearchProvider::build_matcher(&query).unwrap();
        let matches = search_text_file(&path, &matcher, 1).unwrap();

        assert_eq!(matches.len(), 1);
        // Note: CollectSink currently only captures the matched line,
        // but it could be extended to capture context if needed.
        // Currently context_before/after in Match struct are from the SAME line.
        assert_eq!(matches[0].matched_text, "target");
        assert!(matches[0].context_before.contains("line 2 ("));
        assert!(matches[0].context_after.contains(")"));
    }

    #[test]
    fn test_search_extracted_content() {
        use crate::types::ExtractedContent;
        use crate::types::FileMetadata;
        use crate::types::SourceMap;
        use std::path::PathBuf;

        let content = ExtractedContent {
            text: "The quick brown fox jumps over the lazy dog".to_string(),
            source_map: SourceMap { segments: vec![] }, // Empty source map
            metadata: FileMetadata {
                path: PathBuf::from("test.pdf"),
                size_bytes: 0,
                mime: Some("application/pdf".to_string()),
                title: None,
                page_count: Some(1),
            },
            images: Vec::new(),
        };
        let query = SearchQuery {
            pattern: "fox".to_string(),
            is_regex: false,
            case_sensitive: true,
            root: Path::new(".").to_path_buf(),
            max_results: 0,
            page: 1,
            respect_gitignore: true,
            max_file_size: 0,
            context_lines: 0,
            mode: crate::types::SearchMode::Grep,
            scope: Default::default(),
            supported_extensions: vec![],
            collection_id: None,
            tag_ids: Vec::new(),
        };
        let matcher = GrepSearchProvider::build_matcher(&query).unwrap();
        let literal_matcher =
            pdf_projection::literal_matcher(&query.pattern, query.case_sensitive).unwrap();
        let matches = search_text_and_map(
            &content.text,
            &content.source_map,
            &matcher,
            Some(&literal_matcher),
        )
        .unwrap();

        assert_eq!(matches.len(), 1);
        assert_eq!(matches[0].matched_text, "fox");
        assert_eq!(matches[0].context_before, "The quick brown ");
        assert_eq!(matches[0].context_after, " jumps over the lazy dog");
    }

    /// The reading keeps the lines a page broke a sentence into, so a passage
    /// query still crosses them, and the match still resolves to every segment
    /// it covered — with their boxes merged, because a highlight is drawn over
    /// both lines.
    #[test]
    fn literal_pdf_match_maps_artifacts_back_to_raw_range_and_page() {
        use crate::types::{BoundingBox, SourceSegment};

        let raw = "prefix The topic should also be something\nthat interests you. suffix";
        let some_start = raw.find("something").unwrap();
        let some_end = some_start + "something".len();
        let thing_start = raw.find("that").unwrap();
        let thing_end = thing_start + "that".len();
        let source_map = SourceMap {
            segments: vec![
                SourceSegment {
                    text_range: ByteRange {
                        start: some_start,
                        end: some_end,
                    },
                    origin: SourceOrigin::PdfPage {
                        page: 4,
                        bbox: Some(BoundingBox {
                            x: 100.0,
                            y: 200.0,
                            width: 40.0,
                            height: 10.0,
                        }),
                    },
                    provenance: Default::default(),
                },
                SourceSegment {
                    text_range: ByteRange {
                        start: thing_start,
                        end: thing_end,
                    },
                    origin: SourceOrigin::PdfPage {
                        page: 4,
                        bbox: Some(BoundingBox {
                            x: 100.0,
                            y: 215.0,
                            width: 35.0,
                            height: 10.0,
                        }),
                    },
                    provenance: Default::default(),
                },
            ],
        };
        let query = "The topic should also be something that interests you.";
        let raw_matcher = RegexMatcher::new(&regex::escape(query)).unwrap();
        let literal_matcher = pdf_projection::literal_matcher(query, true).unwrap();

        let matches =
            search_text_and_map(raw, &source_map, &raw_matcher, Some(&literal_matcher)).unwrap();

        assert_eq!(matches.len(), 1);
        let found = &matches[0];
        let range = found.text_range.as_ref().unwrap();
        assert_eq!(
            &raw[range.start..range.end],
            "The topic should also be something\nthat interests you."
        );
        assert_eq!(found.matched_text, &raw[range.start..range.end]);
        match &found.origin {
            SourceOrigin::PdfPage { page, bbox } => {
                assert_eq!(*page, 4);
                let bbox = bbox.as_ref().unwrap();
                assert_eq!(bbox.x, 100.0);
                assert_eq!(bbox.y, 200.0);
                assert_eq!(bbox.width, 40.0);
                assert_eq!(bbox.height, 25.0);
            }
            other => panic!("expected PDF origin, got {other:?}"),
        }
    }

    #[test]
    fn regex_pdf_search_keeps_raw_extraction_semantics() {
        let raw = "some-\nthing";
        let source_map = SourceMap { segments: vec![] };
        let unhyphenated = RegexMatcher::new("something").unwrap();
        let raw_artifact = RegexMatcher::new("some-\\nthing").unwrap();

        assert!(search_text_and_map(raw, &source_map, &unhyphenated, None)
            .unwrap()
            .is_empty());
        let matches = search_text_and_map(raw, &source_map, &raw_artifact, None).unwrap();
        assert_eq!(matches.len(), 1);
        assert_eq!(matches[0].matched_text, raw);
    }

    #[test]
    fn test_search_provider_file_size_filter() {
        let dir = tempdir().unwrap();
        let path_small = dir.path().join("small.txt");
        let path_large = dir.path().join("large.txt");
        fs::write(&path_small, "match").unwrap();
        fs::write(&path_large, "match but too large").unwrap();

        let query = SearchQuery {
            pattern: "match".to_string(),
            is_regex: false,
            case_sensitive: true,
            root: dir.path().to_path_buf(),
            max_results: 0,
            page: 1,
            respect_gitignore: true,
            max_file_size: 10, // Max 10 bytes
            context_lines: 0,
            mode: crate::types::SearchMode::Grep,
            scope: Default::default(),
            supported_extensions: vec!["txt".to_string()],
            collection_id: None,
            tag_ids: Vec::new(),
        };

        let provider = GrepSearchProvider::new();
        let (tx, mut rx) = tokio::sync::mpsc::channel(10);
        let extractors = ExtractorRegistry::new();
        let outcome = provider
            .search(&query, &extractors, tx, &test_documents(&query))
            .unwrap();

        let mut results = Vec::new();
        while let Some(m) = rx.blocking_recv() {
            results.push(m);
        }

        assert_eq!(results.len(), 1);
        assert!(results[0].path.ends_with("small.txt"));
        assert_eq!(outcome.files_scanned, Some(1));
        assert!(outcome.errors.is_empty());
    }

    #[test]
    fn file_scoped_search_uses_catalog_size_exclusion() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("large.txt");
        fs::write(&path, "match but too large").unwrap();

        let query = SearchQuery {
            pattern: "match".to_string(),
            is_regex: false,
            case_sensitive: true,
            root: dir.path().to_path_buf(),
            max_results: 0,
            page: 1,
            respect_gitignore: true,
            max_file_size: 10,
            context_lines: 0,
            mode: crate::types::SearchMode::Grep,
            scope: SearchScope::File { path: path.clone() },
            supported_extensions: vec!["txt".to_string()],
            collection_id: None,
            tag_ids: Vec::new(),
        };

        let provider = GrepSearchProvider::new();
        let (tx, mut rx) = tokio::sync::mpsc::channel(1);
        let outcome = provider
            .search(
                &query,
                &ExtractorRegistry::new(),
                tx,
                &test_documents(&query),
            )
            .unwrap();

        assert!(rx.blocking_recv().is_none());
        assert_eq!(outcome.files_scanned, Some(0));
        assert!(outcome.errors.is_empty());
    }

    #[test]
    fn search_counts_supported_files_without_matches_as_scanned() {
        let dir = tempdir().unwrap();
        fs::write(dir.path().join("note.txt"), "haystack").unwrap();

        let query = SearchQuery {
            pattern: "needle".to_string(),
            is_regex: false,
            case_sensitive: true,
            root: dir.path().to_path_buf(),
            max_results: 0,
            page: 1,
            respect_gitignore: true,
            max_file_size: 0,
            context_lines: 0,
            mode: crate::types::SearchMode::Grep,
            scope: SearchScope::Corpus,
            supported_extensions: vec!["txt".to_string()],
            collection_id: None,
            tag_ids: Vec::new(),
        };

        let provider = GrepSearchProvider::new();
        let (tx, mut rx) = tokio::sync::mpsc::channel(1);
        let outcome = provider
            .search(
                &query,
                &ExtractorRegistry::new(),
                tx,
                &test_documents(&query),
            )
            .unwrap();

        assert!(rx.blocking_recv().is_none());
        assert_eq!(outcome.files_scanned, Some(1));
        assert!(outcome.errors.is_empty());
    }

    #[test]
    fn test_search_all_uses_multiple_roots_and_global_limit() {
        let dir = tempdir().unwrap();
        let first = dir.path().join("first");
        let second = dir.path().join("second");
        fs::create_dir_all(&first).unwrap();
        fs::create_dir_all(&second).unwrap();
        fs::write(first.join("a.txt"), "needle").unwrap();
        fs::write(second.join("b.txt"), "needle").unwrap();

        let query = SearchQuery {
            pattern: "needle".to_string(),
            is_regex: false,
            case_sensitive: true,
            root: Path::new("unused-for-all").to_path_buf(),
            max_results: 1,
            page: 1,
            respect_gitignore: true,
            max_file_size: 0,
            context_lines: 0,
            mode: crate::types::SearchMode::Grep,
            scope: SearchScope::All,
            supported_extensions: vec!["txt".to_string()],
            collection_id: None,
            tag_ids: Vec::new(),
        };

        let documents = vec![
            test_document(first.join("a.txt"), &query),
            test_document(second.join("b.txt"), &query),
        ];
        let provider = GrepSearchProvider::new();
        let (tx, mut rx) = tokio::sync::mpsc::channel(10);
        let extractors = ExtractorRegistry::new();
        std::thread::spawn(move || {
            provider
                .search(&query, &extractors, tx, &documents)
                .unwrap()
        });

        let mut results = Vec::new();
        while let Some(result) = rx.blocking_recv() {
            results.push(result);
        }
        assert_eq!(results.len(), 1);
        assert_eq!(results[0].matches.len(), 1);
    }

    #[test]
    fn test_search_file_scope_ignores_siblings() {
        let dir = tempdir().unwrap();
        let scoped = dir.path().join("scoped.txt");
        let sibling = dir.path().join("sibling.txt");
        fs::write(&scoped, "match here").unwrap();
        fs::write(&sibling, "match elsewhere").unwrap();

        let query = SearchQuery {
            pattern: "match".to_string(),
            is_regex: false,
            case_sensitive: true,
            root: dir.path().to_path_buf(),
            max_results: 0,
            page: 1,
            respect_gitignore: true,
            max_file_size: 0,
            context_lines: 0,
            mode: crate::types::SearchMode::Grep,
            scope: SearchScope::File {
                path: scoped.clone(),
            },
            supported_extensions: vec!["txt".to_string()],
            collection_id: None,
            tag_ids: Vec::new(),
        };

        let provider = GrepSearchProvider::new();
        let (tx, mut rx) = tokio::sync::mpsc::channel(10);
        let extractors = ExtractorRegistry::new();
        std::thread::spawn(move || {
            let documents = test_documents(&query);
            provider
                .search(&query, &extractors, tx, &documents)
                .unwrap();
        });

        let mut results = Vec::new();
        while let Some(m) = rx.blocking_recv() {
            results.push(m);
        }
        assert_eq!(results.len(), 1);
        assert_eq!(results[0].path, scoped);
        assert_eq!(results[0].matches.len(), 1);
    }

    #[test]
    fn stored_text_serves_matches_without_extraction() {
        use crate::metadata::cache::FileIdentity;
        use crate::text_index::{DocumentTextIndex, TextSource};
        use crate::types::{BoundingBox, SourceOrigin, SourceSegment, TextProvenance};
        use std::sync::Arc;

        let dir = tempdir().unwrap();
        let root = dir.path();
        let pdf = root.join("paper.pdf");
        // Real bytes so the file's on-disk identity matches what is stored; the
        // content is irrelevant because matches are served from the store.
        fs::write(&pdf, "%PDF-1.7 opaque bytes").unwrap();

        let store = DocumentTextIndex::open(&root.join("data")).unwrap();
        let word = |start: usize, end: usize, x: f32| SourceSegment {
            text_range: ByteRange { start, end },
            origin: SourceOrigin::PdfPage {
                page: 1,
                bbox: Some(BoundingBox {
                    x,
                    y: 700.0,
                    width: 30.0,
                    height: 12.0,
                }),
            },
            provenance: TextProvenance::Native,
        };
        store
            .write_text(
                &pdf,
                FileIdentity::for_path(&pdf).unwrap(),
                &TextSource::current_native(),
                "alpha something gamma",
                &crate::types::SourceMap {
                    segments: vec![word(0, 5, 72.0), word(6, 15, 110.0), word(16, 21, 150.0)],
                },
            )
            .unwrap();

        let query = SearchQuery {
            pattern: "something".to_string(),
            is_regex: false,
            case_sensitive: true,
            root: root.to_path_buf(),
            max_results: 0,
            page: 1,
            respect_gitignore: true,
            max_file_size: 0,
            context_lines: 0,
            mode: crate::types::SearchMode::Grep,
            scope: SearchScope::File { path: pdf.clone() },
            supported_extensions: vec!["pdf".to_string()],
            collection_id: None,
            tag_ids: Vec::new(),
        };

        // A failing extractor is the tripwire: if grep fell back to live
        // extraction instead of using the index, the search would error and
        // return no matches.
        let mut extractors = ExtractorRegistry::new();
        extractors.register(Box::new(FailingExtractor));

        let provider =
            GrepSearchProvider::new().with_stored_text(StoredText::Available(Arc::new(store)));
        let (tx, mut rx) = tokio::sync::mpsc::channel(10);
        let search = std::thread::spawn(move || {
            let documents = test_documents(&query);
            provider
                .search(&query, &extractors, tx, &documents)
                .unwrap()
        });

        let mut results = Vec::new();
        while let Some(m) = rx.blocking_recv() {
            results.push(m);
        }
        let outcome = search.join().unwrap();

        assert_eq!(results.len(), 1);
        assert_eq!(results[0].matches.len(), 1);
        assert_eq!(results[0].matches[0].matched_text, "something");
        let range = results[0].matches[0].text_range.as_ref().unwrap();
        assert_eq!((range.start, range.end), (6, 15));
        // The stored map is word-granular, so the match resolves to its word's
        // box, as a live read would.
        assert_eq!(
            results[0].matches[0].origin,
            SourceOrigin::PdfPage {
                page: 1,
                bbox: Some(BoundingBox {
                    x: 110.0,
                    y: 700.0,
                    width: 30.0,
                    height: 12.0,
                }),
            }
        );
        assert_eq!(outcome.indexed_pdf_reads, 1);
        assert_eq!(outcome.live_pdf_fallbacks, 0);
        assert_eq!(outcome.index_unavailable_fallbacks, 0);
    }

    struct FailingExtractor;

    impl ContentExtractor for FailingExtractor {
        fn can_handle(&self, path: &Path, _mime: Option<&str>) -> bool {
            path.extension().and_then(|e| e.to_str()) == Some("pdf")
        }

        fn extract(&self, path: &Path) -> anyhow::Result<ExtractedContent> {
            anyhow::bail!("failed to extract {}", path.display());
        }

        fn outline(&self, path: &Path) -> anyhow::Result<crate::types::DeclaredOutline> {
            anyhow::bail!("failed to read the outline of {}", path.display());
        }
    }

    #[test]
    fn test_search_provider_collects_pdf_extraction_errors() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("broken.pdf");
        fs::write(&path, "%PDF-1.7 fake").unwrap();

        let query = SearchQuery {
            pattern: "missing".to_string(),
            is_regex: false,
            case_sensitive: true,
            root: dir.path().to_path_buf(),
            max_results: 0,
            page: 1,
            respect_gitignore: true,
            max_file_size: 0,
            context_lines: 0,
            mode: crate::types::SearchMode::Grep,
            scope: Default::default(),
            supported_extensions: vec!["pdf".to_string()],
            collection_id: None,
            tag_ids: Vec::new(),
        };

        let provider = GrepSearchProvider::new();
        let mut extractors = ExtractorRegistry::new();
        extractors.register(Box::new(FailingExtractor));
        let (tx, mut rx) = tokio::sync::mpsc::channel(10);
        let query_clone = query.clone();

        let handle = std::thread::spawn(move || {
            let documents = test_documents(&query_clone);
            provider
                .search(&query_clone, &extractors, tx, &documents)
                .unwrap()
        });

        assert!(rx.blocking_recv().is_none());
        let errors = handle.join().unwrap().errors;

        assert_eq!(errors.len(), 1);
        assert!(errors[0].contains("broken.pdf"));
        assert!(errors[0].contains("failed to extract"));
    }

    #[test]
    fn test_build_matcher_with_spaces() {
        let query = SearchQuery {
            pattern: "hello world".to_string(),
            is_regex: false,
            case_sensitive: false,
            root: Path::new(".").to_path_buf(),
            max_results: 0,
            page: 1,
            respect_gitignore: true,
            max_file_size: 0,
            context_lines: 0,
            mode: crate::types::SearchMode::Grep,
            scope: Default::default(),
            supported_extensions: vec![],
            collection_id: None,
            tag_ids: Vec::new(),
        };

        let matcher = GrepSearchProvider::build_matcher(&query).unwrap();
        // Should match with varying whitespace
        assert!(matcher.is_match("hello   world".as_bytes()).unwrap());
        assert!(matcher.is_match("hello\nworld".as_bytes()).unwrap());
    }

    #[test]
    fn test_search_max_results() {
        let dir = tempdir().unwrap();
        // Use a single file with 3 matches to verify the global hit cap also
        // truncates within one file.
        fs::write(dir.path().join("test.txt"), "match 1\nmatch 2\nmatch 3").unwrap();

        let query = SearchQuery {
            pattern: "match".to_string(),
            is_regex: false,
            case_sensitive: true,
            root: dir.path().to_path_buf(),
            max_results: 1, // Limit to 1 match
            page: 1,
            respect_gitignore: true,
            max_file_size: 0,
            context_lines: 0,
            mode: crate::types::SearchMode::Grep,
            scope: Default::default(),
            supported_extensions: vec!["txt".to_string()],
            collection_id: None,
            tag_ids: Vec::new(),
        };

        let provider = GrepSearchProvider::new();
        let (tx, mut rx) = tokio::sync::mpsc::channel(10);
        let extractors = ExtractorRegistry::new();
        std::thread::spawn(move || {
            let documents = test_documents(&query);
            provider
                .search(&query, &extractors, tx, &documents)
                .unwrap();
        });

        let mut all_matches = Vec::new();
        while let Some(m) = rx.blocking_recv() {
            all_matches.extend(m.matches);
        }

        assert_eq!(all_matches.len(), 1);
    }

    /// Reading every page in turn gives the whole ranking once, in order,
    /// whatever order the documents finished in.
    #[test]
    fn pages_of_an_exact_search_cover_every_hit_once_in_catalog_order() {
        let dir = tempdir().unwrap();
        let mut query = SearchQuery {
            pattern: "needle".into(),
            is_regex: false,
            case_sensitive: true,
            root: dir.path().to_path_buf(),
            max_results: 7,
            page: 1,
            respect_gitignore: true,
            max_file_size: 0,
            context_lines: 0,
            mode: crate::types::SearchMode::Grep,
            scope: Default::default(),
            supported_extensions: vec!["txt".into()],
            collection_id: None,
            tag_ids: Vec::new(),
        };
        let mut expected = Vec::new();
        let mut documents = Vec::new();
        for file in 0..40 {
            let path = dir.path().join(format!("{file:02}.txt"));
            let hits = file % 4;
            let body: String = (0..hits).map(|_| "needle\n").collect();
            fs::write(&path, body).unwrap();
            expected.extend((0..hits).map(|line| (path.clone(), line as u32 + 1)));
            documents.push(test_document(path, &query));
        }
        // Named for the query, so it leads although it is last in the catalog.
        let named = dir.path().join("zz-needle.txt");
        fs::write(&named, "nothing").unwrap();
        documents.push(test_document(named.clone(), &query));

        let provider = GrepSearchProvider::new();
        let mut read = Vec::new();
        loop {
            let (tx, mut rx) = tokio::sync::mpsc::channel(100);
            let outcome = provider
                .search(&query, &ExtractorRegistry::new(), tx, &documents)
                .unwrap();
            let mut on_page = 0;
            while let Ok(file) = rx.try_recv() {
                on_page += file.total_match_count();
                read.extend(file.field_matches.iter().map(|_| (file.path.clone(), 0)));
                read.extend(file.matches.iter().map(|found| match found.origin {
                    SourceOrigin::TextFile { line, .. } => (file.path.clone(), line),
                    SourceOrigin::PdfPage { .. } => unreachable!(),
                }));
            }
            if !outcome.has_more {
                break;
            }
            assert_eq!(on_page, 7, "only the last page may be short");
            query.page += 1;
        }
        expected.insert(0, (named, 0));
        assert_eq!(read, expected);
        assert_eq!(query.page, 9);
    }

    /// Counts its reads; every document has one hit.
    struct CountingExtractor(Arc<AtomicUsize>);

    impl ContentExtractor for CountingExtractor {
        fn can_handle(&self, path: &Path, _mime: Option<&str>) -> bool {
            path.extension().is_some_and(|extension| extension == "pdf")
        }

        fn extract(&self, path: &Path) -> anyhow::Result<ExtractedContent> {
            self.0.fetch_add(1, Ordering::Relaxed);
            Ok(ExtractedContent {
                text: "a needle here".into(),
                source_map: SourceMap { segments: vec![] },
                metadata: crate::types::FileMetadata {
                    path: path.to_path_buf(),
                    size_bytes: 0,
                    mime: None,
                    title: None,
                    page_count: None,
                },
                images: Vec::new(),
            })
        }

        fn outline(&self, path: &Path) -> anyhow::Result<crate::types::DeclaredOutline> {
            anyhow::bail!("no outline of {}", path.display());
        }
    }

    #[test]
    fn turning_a_page_does_not_extract_a_document_again() {
        let dir = tempdir().unwrap();
        let mut query = SearchQuery {
            pattern: "needle".into(),
            is_regex: false,
            case_sensitive: false,
            root: dir.path().to_path_buf(),
            max_results: 2,
            page: 1,
            respect_gitignore: true,
            max_file_size: 0,
            context_lines: 0,
            mode: crate::types::SearchMode::Grep,
            scope: Default::default(),
            supported_extensions: vec!["pdf".into()],
            collection_id: None,
            tag_ids: Vec::new(),
        };
        let documents: Vec<_> = (0..4)
            .map(|at| {
                let path = dir.path().join(format!("{at}.pdf"));
                fs::write(&path, "pdf").unwrap();
                test_document(path, &query)
            })
            .collect();
        let reads = Arc::new(AtomicUsize::new(0));
        let mut extractors = ExtractorRegistry::new();
        extractors.register(Box::new(CountingExtractor(Arc::clone(&reads))));
        // Each search has a provider of its own; the memory is what they share.
        let memory = Arc::new(LiveMatches::default());
        let search = |query: &SearchQuery| {
            let (tx, mut rx) = tokio::sync::mpsc::channel(10);
            GrepSearchProvider::new()
                .with_live_matches(Arc::clone(&memory))
                .search(query, &extractors, tx, &documents)
                .unwrap();
            let mut paths = Vec::new();
            while let Ok(file) = rx.try_recv() {
                paths.push(file.path);
            }
            paths
        };
        let path = |at: usize| documents[at].path.clone();

        assert_eq!(search(&query), [path(0), path(1)]);
        query.page = 2;
        assert_eq!(search(&query), [path(2), path(3)]);
        assert_eq!(reads.load(Ordering::Relaxed), 4);

        // A file that changed is read again, and so is everything once the
        // question is another.
        fs::write(path(3), "a longer pdf").unwrap();
        search(&query);
        assert_eq!(reads.load(Ordering::Relaxed), 5);
        query.pattern = "here".into();
        search(&query);
        assert_eq!(reads.load(Ordering::Relaxed), 9);
    }

    #[test]
    fn an_exact_search_stops_reading_once_its_page_is_settled() {
        let scan = OrderedScan::new(5, 3);
        scan.record(2, 9);
        assert!(scan.needs(4), "documents 0 and 1 may still be empty");
        scan.record(0, 1);
        assert!(scan.needs(4));
        scan.record(1, 0);
        assert!(!scan.needs(3) && !scan.needs(4));
    }

    #[test]
    fn test_search_supported_extensions_allow_list() {
        let dir = tempdir().unwrap();
        let path_rs = dir.path().join("main.rs");
        let path_txt = dir.path().join("notes.txt");
        fs::write(&path_rs, "fn main() {}").unwrap();
        fs::write(&path_txt, "fn main() {}").unwrap();

        let query = SearchQuery {
            pattern: "main".to_string(),
            is_regex: false,
            case_sensitive: true,
            root: dir.path().to_path_buf(),
            max_results: 0,
            page: 1,
            respect_gitignore: true,
            max_file_size: 0,
            context_lines: 0,
            mode: crate::types::SearchMode::Grep,
            scope: Default::default(),
            supported_extensions: vec!["rs".to_string()],
            collection_id: None,
            tag_ids: Vec::new(),
        };

        let provider = GrepSearchProvider::new();
        let (tx, mut rx) = tokio::sync::mpsc::channel(10);
        let extractors = ExtractorRegistry::new();
        std::thread::spawn(move || {
            let documents = test_documents(&query);
            provider
                .search(&query, &extractors, tx, &documents)
                .unwrap();
        });

        let mut results = Vec::new();
        while let Some(m) = rx.blocking_recv() {
            results.push(m);
        }

        assert_eq!(results.len(), 1);
        assert!(results[0].path.ends_with("main.rs"));
    }

    #[test]
    fn test_context_extraction_edge_cases() {
        let text = "short";
        assert_eq!(extract_context_before(text, 0, 10), "");
        assert_eq!(extract_context_after(text, 5, 10), "");
        assert_eq!(extract_context_before(text, 5, 10), "short");
        assert_eq!(extract_context_after(text, 0, 10), "short");

        // Invalid byte positions (between char boundaries)
        let emoji = "🦀🦀";
        // 🦀 is 4 bytes. byte 1 is not a char boundary.
        // extract_context_before will find the boundary at 0.
        assert_eq!(extract_context_before(emoji, 1, 10), "");
        // extract_context_after will find the boundary at 4.
        assert_eq!(extract_context_after(emoji, 1, 10), "🦀");
    }

    #[test]
    fn test_grep_capabilities() {
        let provider = GrepSearchProvider::new();
        let caps = provider.capabilities();
        assert!(caps.supports_regex);
        assert!(!caps.is_indexed);
    }

    #[test]
    fn test_search_cancellation() {
        let dir = tempdir().unwrap();
        fs::write(dir.path().join("test.txt"), "content").unwrap();

        let query = SearchQuery {
            pattern: "content".to_string(),
            is_regex: false,
            case_sensitive: true,
            root: dir.path().to_path_buf(),
            max_results: 0,
            page: 1,
            respect_gitignore: true,
            max_file_size: 0,
            context_lines: 0,
            mode: crate::types::SearchMode::Grep,
            scope: Default::default(),
            supported_extensions: vec!["txt".to_string()],
            collection_id: None,
            tag_ids: Vec::new(),
        };

        let provider = GrepSearchProvider::new();
        let (tx, rx) = tokio::sync::mpsc::channel(10);
        drop(rx); // Close receiver immediately

        let extractors = ExtractorRegistry::new();
        let res = provider.search(&query, &extractors, tx, &test_documents(&query));
        assert!(res.is_ok());
    }

    #[test]
    fn test_search_pdf_mock() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("test.pdf");
        fs::write(&path, "pdf binary data").unwrap();

        let query = SearchQuery {
            pattern: "pdf".to_string(),
            is_regex: false,
            case_sensitive: true,
            root: dir.path().to_path_buf(),
            max_results: 0,
            page: 1,
            respect_gitignore: true,
            max_file_size: 0,
            context_lines: 0,
            mode: crate::types::SearchMode::Grep,
            scope: Default::default(),
            supported_extensions: vec!["pdf".to_string()],
            collection_id: None,
            tag_ids: Vec::new(),
        };

        use crate::extract::ContentExtractor;
        use crate::types::ExtractedContent;
        use crate::types::FileMetadata;
        use crate::types::SourceMap;

        struct MockPagedExtractor;
        impl ContentExtractor for MockPagedExtractor {
            fn can_handle(&self, _: &Path, _: Option<&str>) -> bool {
                true
            }
            fn extract(&self, path: &Path) -> anyhow::Result<ExtractedContent> {
                Ok(ExtractedContent {
                    text: "this is extracted pdf content".to_string(),
                    source_map: SourceMap { segments: vec![] },
                    metadata: FileMetadata {
                        path: path.to_path_buf(),
                        size_bytes: 0,
                        mime: None,
                        title: None,
                        page_count: None,
                    },
                    images: Vec::new(),
                })
            }
            fn outline(&self, _: &Path) -> anyhow::Result<crate::types::DeclaredOutline> {
                Ok(crate::types::DeclaredOutline::default())
            }
        }

        let mut registry = ExtractorRegistry::new();
        registry.register(Box::new(MockPagedExtractor));

        let provider = GrepSearchProvider::new();
        let (tx, mut rx) = tokio::sync::mpsc::channel(10);

        provider
            .search(&query, &registry, tx, &test_documents(&query))
            .unwrap();

        let mut results = Vec::new();
        while let Ok(m) = rx.try_recv() {
            results.push(m);
        }

        assert_eq!(results.len(), 1);
        assert_eq!(results[0].file_type, FileType::Paged);
    }

    #[test]
    fn test_search_skips_unsupported_extensions() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("test.png");
        fs::write(&path, "match").unwrap();

        let query = SearchQuery {
            pattern: "match".to_string(),
            is_regex: false,
            case_sensitive: true,
            root: dir.path().to_path_buf(),
            max_results: 0,
            page: 1,
            respect_gitignore: true,
            max_file_size: 0,
            context_lines: 0,
            mode: crate::types::SearchMode::Grep,
            scope: Default::default(),
            supported_extensions: vec![],
            collection_id: None,
            tag_ids: Vec::new(),
        };

        let provider = GrepSearchProvider::new();
        let (tx, mut rx) = tokio::sync::mpsc::channel(10);
        let extractors = ExtractorRegistry::new();
        provider
            .search(&query, &extractors, tx, &test_documents(&query))
            .unwrap();

        let mut results = Vec::new();
        while let Ok(m) = rx.try_recv() {
            results.push(m);
        }
        assert!(results.is_empty());
    }

    #[test]
    fn exact_search_returns_filename_and_title_only_hits() {
        let dir = tempdir().unwrap();
        let filename_path = dir.path().join("Quarterly Report.txt");
        let title_path = dir.path().join("notes.txt");
        fs::write(&filename_path, "unrelated body").unwrap();
        fs::write(&title_path, "another unrelated body").unwrap();
        let query = SearchQuery {
            pattern: "report".into(),
            is_regex: false,
            case_sensitive: false,
            root: dir.path().to_path_buf(),
            max_results: 10,
            page: 1,
            respect_gitignore: true,
            max_file_size: 0,
            context_lines: 0,
            mode: crate::types::SearchMode::Grep,
            scope: SearchScope::Corpus,
            supported_extensions: vec!["txt".into()],
            collection_id: None,
            tag_ids: Vec::new(),
        };
        let documents = vec![
            test_document(filename_path.clone(), &query),
            SearchDocument {
                path: title_path.clone(),
                file_type: FileType::PlainText,
                title: Some("Annual Research Report".into()),
                author: None,
            },
        ];
        let provider = GrepSearchProvider::new();
        let (tx, mut rx) = tokio::sync::mpsc::channel(4);

        provider
            .search(&query, &ExtractorRegistry::new(), tx, &documents)
            .unwrap();

        let mut results = Vec::new();
        while let Ok(result) = rx.try_recv() {
            results.push(result);
        }
        assert_eq!(results.len(), 2);
        assert!(results.iter().all(|result| result.matches.is_empty()));
        assert_eq!(
            results[0].field_matches[0].field,
            crate::types::SearchField::Filename
        );
        assert_eq!(
            results[1].field_matches[0].field,
            crate::types::SearchField::Title
        );
    }

    #[test]
    fn direct_field_hits_take_the_global_budget_before_content_hits() {
        let dir = tempdir().unwrap();
        let content_path = dir.path().join("a.txt");
        let filename_path = dir.path().join("needle-name.txt");
        fs::write(&content_path, "needle in content").unwrap();
        fs::write(&filename_path, "unrelated body").unwrap();
        let query = SearchQuery {
            pattern: "needle".into(),
            is_regex: false,
            case_sensitive: true,
            root: dir.path().to_path_buf(),
            max_results: 1,
            page: 1,
            respect_gitignore: true,
            max_file_size: 0,
            context_lines: 0,
            mode: crate::types::SearchMode::Grep,
            scope: SearchScope::Corpus,
            supported_extensions: vec!["txt".into()],
            collection_id: None,
            tag_ids: Vec::new(),
        };
        let documents = vec![
            test_document(content_path, &query),
            test_document(filename_path.clone(), &query),
        ];
        let provider = GrepSearchProvider::new();
        let (tx, mut rx) = tokio::sync::mpsc::channel(4);

        provider
            .search(&query, &ExtractorRegistry::new(), tx, &documents)
            .unwrap();

        let result = rx.blocking_recv().unwrap();
        assert_eq!(result.path, filename_path);
        assert_eq!(result.field_matches.len(), 1);
        assert!(result.matches.is_empty());
        assert!(rx.blocking_recv().is_none());
    }
}

#[cfg(test)]
mod eligibility_tests {
    use super::*;
    use crate::extract::ExtractorRegistry;
    use crate::types::{SearchQuery, SearchScope};
    use std::fs;
    use tempfile::tempdir;

    #[tokio::test]
    async fn collection_eligibility_is_applied_before_global_limit() {
        let dir = tempdir().unwrap();
        let excluded = dir.path().join("a.txt");
        let included = dir.path().join("b.txt");
        fs::write(&excluded, "needle").unwrap();
        fs::write(&included, "needle").unwrap();
        let query = SearchQuery {
            pattern: "needle".into(),
            is_regex: false,
            case_sensitive: true,
            root: dir.path().to_path_buf(),
            max_results: 1,
            page: 1,
            respect_gitignore: true,
            max_file_size: 0,
            context_lines: 0,
            mode: crate::types::SearchMode::Grep,
            scope: SearchScope::Corpus,
            supported_extensions: vec!["txt".into()],
            collection_id: Some("test".into()),
            tag_ids: Vec::new(),
        };
        let documents = vec![SearchDocument {
            path: included.clone(),
            file_type: FileType::PlainText,
            title: None,
            author: None,
        }];
        let provider = GrepSearchProvider::new();
        let (tx, mut rx) = tokio::sync::mpsc::channel(4);
        std::thread::spawn(move || {
            provider
                .search(&query, &ExtractorRegistry::new(), tx, &documents)
                .unwrap();
        });
        let result = rx.recv().await.expect("eligible result");
        assert_eq!(result.path, included);
        assert!(rx.recv().await.is_none());
    }
}
