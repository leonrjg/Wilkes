use std::sync::{Arc, Mutex};

use crate::research::SearchLogTracker;
use tokio::sync::mpsc;
use tokio::task::JoinHandle;
use tracing::{error, warn};
use wilkes_core::embed::index::SemanticIndex;
use wilkes_core::embed::Embedder;
use wilkes_core::generate::Generator;
use wilkes_core::metadata::cache::{FileIdentity, MetadataCache, MetadataSource};
use wilkes_core::search::grep::{GrepSearchProvider, LiveMatches, StoredText};
use wilkes_core::search::hybrid::HybridSearchProvider;
use wilkes_core::search::semantic::SemanticSearchProvider;
use wilkes_core::search::{SearchOutcome, SearchProvider};
use wilkes_core::types::{
    FileMatches, IndexingConfig, RetrievalSettings, SearchDocument, SearchLogStatus, SearchMode,
    SearchQuery, SearchStats,
};

/// How long a stopped search's worker is waited for before its diagnostics are
/// given up. Long enough for a document already being read to finish, short
/// enough that the caller whose budget just ran out is not made to wait again.
const STOPPED_SEARCH_GRACE: std::time::Duration = std::time::Duration::from_secs(2);

/// Handle to a running search. Dropping the handle cancels the search.
pub struct SearchHandle {
    pub rx: mpsc::Receiver<FileMatches>,
    worker: JoinHandle<SearchOutcome>,
    log: Option<SearchLogTracker>,
    metadata: Option<SearchMetadata>,
    catalog_elapsed_ms: u64,
}

struct SearchMetadata {
    cache: Arc<Mutex<MetadataCache>>,
    primary_source: MetadataSource,
}

impl SearchHandle {
    pub fn with_metadata(
        mut self,
        cache: Option<Arc<Mutex<MetadataCache>>>,
        primary_source: MetadataSource,
    ) -> Self {
        self.metadata = cache.map(|cache| SearchMetadata {
            cache,
            primary_source,
        });
        self
    }

    pub fn with_catalog_elapsed_ms(mut self, catalog_elapsed_ms: u64) -> Self {
        self.catalog_elapsed_ms = catalog_elapsed_ms;
        self
    }

    pub async fn next(&mut self) -> Option<FileMatches> {
        let mut result = self.rx.recv().await?;
        if let (Some(metadata), Some(identity)) =
            (&self.metadata, FileIdentity::for_path(&result.path))
        {
            result.title = metadata
                .cache
                .lock()
                .ok()
                .and_then(|cache| {
                    cache
                        .get_valid_with_primary(
                            &result.path,
                            identity,
                            metadata.primary_source.clone(),
                        )
                        .ok()
                })
                .flatten()
                .and_then(|cached| cached.metadata.title)
                .or(result.title);
        }
        Some(result)
    }

    /// Wait for the worker to finish and return any non-fatal errors it collected.
    /// Must only be called after `next()` has returned `None`.
    pub async fn finish(mut self) -> Vec<String> {
        let outcome = self.worker.await.unwrap_or_else(|e| {
            error!("search worker panicked: {e}");
            vec![format!("search worker panicked: {e}")].into()
        });
        if let Some(log) = &mut self.log {
            log.finish(
                SearchLogStatus::Completed,
                0,
                0,
                outcome.errors.first().cloned(),
            );
        }
        outcome.errors
    }

    /// Consumes the search stream, executing `on_result` for each match.
    /// Returns the final SearchStats once the search is complete.
    pub async fn run<F, Fut>(self, on_result: F) -> SearchStats
    where
        F: FnMut(FileMatches) -> Fut,
        Fut: std::future::Future<Output = bool> + Send, // Return false to abort early
    {
        self.run_within(None, on_result).await.0
    }

    /// Consumes the search stream like [`run`](Self::run), but stops waiting
    /// once `budget` has passed and reports whether the search got to finish.
    ///
    /// A caller that cannot stream is a caller with a deadline: an MCP client
    /// holds one open HTTP request per tool call and gives up on it, and a
    /// search that answers after that is a search whose answer is discarded.
    /// Unindexed exact matching over a corpus of PDFs is minutes — the
    /// interface spends them showing results as they arrive, which a single
    /// request cannot do. So the budget bounds the wait and the caller is told
    /// the scan was cut short, rather than the results being silently passed
    /// off as the whole corpus's.
    ///
    /// Stopping is the same act a cancelled search performs: the receiver is
    /// closed, and the lanes learn from their sender that nobody is waiting.
    pub async fn run_within<F, Fut>(
        mut self,
        budget: Option<std::time::Duration>,
        mut on_result: F,
    ) -> (SearchStats, bool)
    where
        F: FnMut(FileMatches) -> Fut,
        Fut: std::future::Future<Output = bool> + Send, // Return false to abort early
    {
        let started = std::time::Instant::now();
        let deadline = budget.map(|budget| tokio::time::Instant::now() + budget);
        let mut total_matches = 0;
        let mut files_with_matches = 0;
        let mut within_budget = true;

        loop {
            let next = match deadline {
                Some(deadline) => tokio::select! {
                    next = self.next() => next,
                    _ = tokio::time::sleep_until(deadline) => {
                        within_budget = false;
                        None
                    }
                },
                None => self.next().await,
            };
            let Some(fm) = next else { break };
            total_matches += fm.total_match_count();
            files_with_matches += 1;
            if let Some(log) = &mut self.log {
                log.observe(fm.total_match_count());
            }
            if !on_result(fm).await {
                self.rx.close();
                break;
            }
        }

        // Closing the receiver is what tells the lanes to stop; the worker then
        // ends at its next document. Waiting for it is what collects the
        // diagnostics it gathered, but a document already inside a model or a
        // slow extraction is not something this caller can wait out, so the
        // wait itself is bounded and the counters are given up rather than the
        // results.
        let outcome = if within_budget {
            self.worker.await
        } else {
            self.rx.close();
            warn!(
                "search stopped after {:?}: the caller's budget ran out before the scan finished",
                started.elapsed()
            );
            match tokio::time::timeout(STOPPED_SEARCH_GRACE, self.worker).await {
                Ok(outcome) => outcome,
                Err(_) => Ok(Vec::new().into()),
            }
        }
        .unwrap_or_else(|e| {
            error!("search worker panicked: {e}");
            vec![format!("search worker panicked: {e}")].into()
        });
        let elapsed_ms = started.elapsed().as_millis() as u64;
        if let Some(log) = &mut self.log {
            let status = if !within_budget {
                SearchLogStatus::Cancelled
            } else if outcome.errors.iter().any(|error| {
                error.starts_with("search failed:") || error.contains("worker panicked")
            }) {
                SearchLogStatus::Failed
            } else {
                SearchLogStatus::Completed
            };
            log.finish(
                status,
                total_matches,
                elapsed_ms,
                outcome.errors.first().cloned(),
            );
        }
        (
            SearchStats {
                files_scanned: outcome.files_scanned.unwrap_or(files_with_matches),
                total_matches,
                has_more: outcome.has_more,
                catalog_elapsed_ms: self.catalog_elapsed_ms,
                elapsed_ms,
                indexed_pdf_reads: outcome.indexed_pdf_reads,
                live_pdf_fallbacks: outcome.live_pdf_fallbacks,
                index_unavailable_fallbacks: outcome.index_unavailable_fallbacks,
                errors: outcome.errors,
                hyde_documents: outcome.hyde_documents,
            },
            within_budget,
        )
    }
}

/// Spawn a search and return a `SearchHandle` whose `rx` streams `FileMatches`.
///
/// For `SearchMode::Grep`: `embedder` and `index` are ignored. `stored_text`
/// supplies paged documents' text from the document text index, and files it
/// cannot serve are read live for the glyphs they typeset — see
/// [`wilkes_core::extract::native_text_registry`] for why a search's own read
/// never enriches.
/// For `SearchMode::Semantic`: both must be `Some`, otherwise the search returns
/// an immediate error. The desktop validates presence before calling.
#[allow(clippy::too_many_arguments)]
pub fn start_search(
    query: SearchQuery,
    documents: Vec<SearchDocument>,
    catalog_errors: Vec<String>,
    embedder: Option<Arc<dyn Embedder>>,
    index: Option<Arc<Mutex<Option<SemanticIndex>>>>,
    indexing: Option<IndexingConfig>,
    log: Option<SearchLogTracker>,
    retrieval: RetrievalSettings,
    generator: Option<Arc<dyn Generator>>,
    stored_text: StoredText,
    live_matches: Arc<LiveMatches>,
) -> SearchHandle {
    let (tx, rx) = mpsc::channel::<FileMatches>(64);

    let worker = tokio::task::spawn_blocking(move || {
        // Glyphs only, and deliberately not the process's configured analyzer:
        // a search reads renditions, it does not produce them. The semantic
        // provider ignores this registry entirely, so what is built here is
        // exactly the exact-search live read of a PDF the index cannot serve —
        // once per document, from inside a loop over the corpus, which is why
        // it must not be a read that reaches a model.
        let registry = wilkes_core::extract::native_text_registry();

        // The exact lane reads paged documents' text from the document text
        // index where it can, instead of re-extracting each file.
        let exact_lane = || {
            GrepSearchProvider::new()
                .with_stored_text(stored_text.clone())
                .with_live_matches(Arc::clone(&live_matches))
        };
        let semantic_lane = |embedder: Option<Arc<dyn Embedder>>| {
            let (embedder, idx) = (embedder?, index.clone()?);
            Some(
                SemanticSearchProvider::new(
                    embedder,
                    idx,
                    indexing.unwrap_or_else(|| IndexingConfig {
                        chunk_size: 1000,
                        chunk_overlap: 200,
                        supported_extensions: query.supported_extensions.clone(),
                    }),
                )
                .with_retrieval(retrieval, generator),
            )
        };

        let provider: Box<dyn SearchProvider> = match query.mode {
            SearchMode::Semantic => match semantic_lane(embedder) {
                Some(semantic) => Box::new(semantic),
                None => {
                    return vec![
                        "Semantic search requires a loaded embedder and built index".into()
                    ]
                    .into();
                }
            },
            SearchMode::Grep => Box::new(exact_lane()),
            // The exact lane is unconditional; the semantic one exists only if
            // the host resolved an embedder and an index for this search, and
            // the host is what says why when it did not.
            SearchMode::Hybrid => Box::new(HybridSearchProvider::new(
                exact_lane(),
                semantic_lane(embedder),
            )),
        };

        let mut outcome = provider
            .search(&query, &registry, tx, &documents)
            .unwrap_or_else(|e| vec![format!("search failed: {e:#}")].into());
        if !catalog_errors.is_empty() {
            let mut errors = catalog_errors;
            errors.append(&mut outcome.errors);
            outcome.errors = errors;
        }
        outcome
    });

    SearchHandle {
        rx,
        worker,
        log,
        metadata: None,
        catalog_elapsed_ms: 0,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::tempdir;
    use wilkes_core::types::{DocumentMetadata, FileType};

    fn text_document(path: std::path::PathBuf) -> SearchDocument {
        SearchDocument {
            path,
            file_type: FileType::PlainText,
            title: None,
            author: None,
        }
    }

    #[tokio::test]
    async fn search_handle_enriches_cached_titles_and_preserves_missing_titles() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("paper.txt");
        let uncached_path = dir.path().join("untitled.txt");
        fs::write(&path, "searchable text").unwrap();
        fs::write(&uncached_path, "other searchable text").unwrap();
        let identity = FileIdentity::for_path(&path).unwrap();
        let cache = Arc::new(Mutex::new(MetadataCache::open(dir.path()).unwrap()));
        cache
            .lock()
            .unwrap()
            .upsert(
                &path,
                identity,
                &DocumentMetadata {
                    title: Some("Composed title".into()),
                    ..DocumentMetadata::default()
                },
                MetadataSource::File,
            )
            .unwrap();

        let (tx, rx) = mpsc::channel(2);
        tx.send(FileMatches {
            path: path.clone(),
            file_type: FileType::PlainText,
            title: None,
            field_matches: Vec::new(),
            matches: Vec::new(),
            evidence: Vec::new(),
        })
        .await
        .unwrap();
        tx.send(FileMatches {
            path: uncached_path,
            file_type: FileType::PlainText,
            title: None,
            field_matches: Vec::new(),
            matches: Vec::new(),
            evidence: Vec::new(),
        })
        .await
        .unwrap();
        drop(tx);
        let worker = tokio::spawn(async { SearchOutcome::default() });
        let mut handle = SearchHandle {
            rx,
            worker,
            log: None,
            metadata: None,
            catalog_elapsed_ms: 0,
        }
        .with_metadata(Some(cache), MetadataSource::File);

        let result = handle.next().await.unwrap();
        let uncached_result = handle.next().await.unwrap();

        assert_eq!(result.title.as_deref(), Some("Composed title"));
        assert_eq!(uncached_result.title, None);
    }

    #[tokio::test]
    async fn test_start_search_grep() {
        let dir = tempdir().unwrap();
        let root = dir.path().to_path_buf();
        fs::write(root.join("test.txt"), "hello world").unwrap();

        let query = SearchQuery {
            pattern: "hello".to_string(),
            is_regex: false,
            case_sensitive: false,
            root: root.clone(),
            max_results: 10,
            page: 1,
            respect_gitignore: true,
            max_file_size: 1024 * 1024,
            context_lines: 0,
            mode: SearchMode::Grep,
            scope: Default::default(),
            supported_extensions: vec!["txt".to_string()],
            collection_id: None,
            tag_ids: Vec::new(),
        };

        let mut handle = start_search(
            query,
            vec![text_document(root.join("test.txt"))],
            Vec::new(),
            None,
            None,
            None,
            None,
            RetrievalSettings::default(),
            None,
            StoredText::Disabled,
            Arc::default(),
        );
        let mut matches = Vec::new();
        while let Some(m) = handle.rx.recv().await {
            matches.push(m);
        }

        assert!(!matches.is_empty());
        assert_eq!(matches[0].path.file_name().unwrap(), "test.txt");
        assert_eq!(matches[0].matches.len(), 1);
        assert!(matches[0].matches[0].matched_text.contains("hello"));

        let errs = handle.finish().await;
        assert!(errs.is_empty());
    }

    #[tokio::test]
    async fn test_start_search_semantic_missing() {
        let dir = tempdir().unwrap();
        let query = SearchQuery {
            pattern: "test".to_string(),
            is_regex: false,
            case_sensitive: false,
            root: dir.path().to_path_buf(),
            max_results: 10,
            page: 1,
            respect_gitignore: true,
            max_file_size: 1024 * 1024,
            context_lines: 0,
            mode: SearchMode::Semantic,
            scope: Default::default(),
            supported_extensions: vec![],
            collection_id: None,
            tag_ids: Vec::new(),
        };

        let handle = start_search(
            query,
            Vec::new(),
            Vec::new(),
            None,
            None,
            None,
            None,
            RetrievalSettings::default(),
            None,
            StoredText::Disabled,
            Arc::default(),
        );
        let errors = handle.finish().await;
        assert_eq!(errors.len(), 1);
        assert!(errors[0].contains("Semantic search requires"));
    }

    /// The combined mode's exact lane needs no index, so a hybrid search whose
    /// semantic lane could not be resolved still returns exact matches instead
    /// of failing. The host records *why* the lane is missing; what is asserted
    /// here is that the search runs and labels what it found.
    #[tokio::test]
    async fn test_start_search_hybrid_without_semantic_lane_returns_exact_matches() {
        use wilkes_core::types::MatchEvidence;

        let dir = tempdir().unwrap();
        let root = dir.path().to_path_buf();
        fs::write(root.join("iv.txt"), "weak identification of the instrument").unwrap();

        let query = SearchQuery {
            pattern: "weak identification".to_string(),
            is_regex: false,
            case_sensitive: false,
            root: root.clone(),
            max_results: 10,
            page: 1,
            respect_gitignore: true,
            max_file_size: 1024 * 1024,
            context_lines: 0,
            mode: SearchMode::Hybrid,
            scope: Default::default(),
            supported_extensions: vec!["txt".to_string()],
            collection_id: None,
            tag_ids: Vec::new(),
        };

        let mut handle = start_search(
            query,
            vec![text_document(root.join("iv.txt"))],
            Vec::new(),
            None,
            None,
            None,
            None,
            RetrievalSettings::default(),
            None,
            StoredText::Disabled,
            Arc::default(),
        );
        let mut matches = Vec::new();
        while let Some(m) = handle.rx.recv().await {
            matches.push(m);
        }

        assert_eq!(matches.len(), 1);
        assert_eq!(matches[0].evidence, vec![MatchEvidence::ExactPhrase]);
        assert!(matches[0].matches[0]
            .matched_text
            .contains("weak identification"));
        assert!(handle.finish().await.is_empty());
    }

    #[tokio::test]
    async fn test_search_handle_run() {
        let dir = tempdir().unwrap();
        let root = dir.path().to_path_buf();
        fs::write(root.join("test1.txt"), "hello first").unwrap();
        fs::write(root.join("test2.txt"), "hello second").unwrap();

        let query = SearchQuery {
            pattern: "hello".to_string(),
            is_regex: false,
            case_sensitive: false,
            root: root.clone(),
            max_results: 10,
            page: 1,
            respect_gitignore: true,
            max_file_size: 1024 * 1024,
            context_lines: 0,
            mode: SearchMode::Grep,
            scope: Default::default(),
            supported_extensions: vec!["txt".to_string()],
            collection_id: None,
            tag_ids: Vec::new(),
        };

        let handle = start_search(
            query,
            vec![
                text_document(root.join("test1.txt")),
                text_document(root.join("test2.txt")),
            ],
            Vec::new(),
            None,
            None,
            None,
            None,
            RetrievalSettings::default(),
            None,
            StoredText::Disabled,
            Arc::default(),
        );

        let stats = handle
            .run(|fm| async move {
                assert!(!fm.matches.is_empty());
                true
            })
            .await;

        assert_eq!(stats.files_scanned, 2);
        assert_eq!(stats.total_matches, 2);
        assert!(stats.errors.is_empty());
        assert!(stats.hyde_documents.is_empty());
    }

    /// A caller that cannot stream gives the search a budget, and what it gets
    /// back when the budget runs out is the matches found so far plus the fact
    /// that the scan did not finish — never a silent short list, and never a
    /// wait the caller has already given up on.
    #[tokio::test]
    async fn run_within_stops_at_the_budget_and_says_the_scan_is_unfinished() {
        let dir = tempdir().unwrap();
        let root = dir.path().to_path_buf();
        // A named pipe with no writer blocks the extractor exactly the way a
        // slow document does, without needing one.
        let blocking = root.join("blocking.txt");
        assert!(std::process::Command::new("mkfifo")
            .arg(&blocking)
            .status()
            .expect("mkfifo")
            .success());
        // Unblock it once the budget has been asserted, so the worker thread
        // ends with the test rather than outliving it.
        let writer = std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(600));
            let _ = fs::write(&blocking, "hello");
        });

        let query = SearchQuery {
            pattern: "hello".to_string(),
            is_regex: false,
            case_sensitive: false,
            root: root.clone(),
            max_results: 10,
            page: 1,
            respect_gitignore: true,
            max_file_size: 1024 * 1024,
            context_lines: 0,
            mode: SearchMode::Grep,
            scope: Default::default(),
            supported_extensions: vec!["txt".to_string()],
            collection_id: None,
            tag_ids: Vec::new(),
        };

        let handle = start_search(
            query,
            vec![text_document(root.join("blocking.txt"))],
            Vec::new(),
            None,
            None,
            None,
            None,
            RetrievalSettings::default(),
            None,
            StoredText::Disabled,
            Arc::default(),
        );

        let (stats, complete) = handle
            .run_within(Some(std::time::Duration::from_millis(100)), |_| async {
                true
            })
            .await;

        assert!(!complete, "the scan cannot have finished");
        assert_eq!(stats.total_matches, 0);
        writer.join().unwrap();
    }

    #[tokio::test]
    async fn run_within_a_budget_it_does_not_exhaust_completes_normally() {
        let dir = tempdir().unwrap();
        let root = dir.path().to_path_buf();
        fs::write(root.join("test.txt"), "hello there").unwrap();

        let query = SearchQuery {
            pattern: "hello".to_string(),
            is_regex: false,
            case_sensitive: false,
            root: root.clone(),
            max_results: 10,
            page: 1,
            respect_gitignore: true,
            max_file_size: 1024 * 1024,
            context_lines: 0,
            mode: SearchMode::Grep,
            scope: Default::default(),
            supported_extensions: vec!["txt".to_string()],
            collection_id: None,
            tag_ids: Vec::new(),
        };

        let handle = start_search(
            query,
            vec![text_document(root.join("test.txt"))],
            Vec::new(),
            None,
            None,
            None,
            None,
            RetrievalSettings::default(),
            None,
            StoredText::Disabled,
            Arc::default(),
        );

        let (stats, complete) = handle
            .run_within(Some(std::time::Duration::from_secs(30)), |_| async { true })
            .await;

        assert!(complete);
        assert_eq!(stats.total_matches, 1);
    }

    #[tokio::test]
    async fn search_handle_counts_files_that_have_no_matches() {
        let dir = tempdir().unwrap();
        let root = dir.path().to_path_buf();
        fs::write(root.join("test.txt"), "haystack").unwrap();

        let query = SearchQuery {
            pattern: "needle".to_string(),
            is_regex: false,
            case_sensitive: false,
            root,
            max_results: 10,
            page: 1,
            respect_gitignore: true,
            max_file_size: 1024 * 1024,
            context_lines: 0,
            mode: SearchMode::Grep,
            scope: Default::default(),
            supported_extensions: vec!["txt".to_string()],
            collection_id: None,
            tag_ids: Vec::new(),
        };

        let handle = start_search(
            query,
            vec![text_document(dir.path().join("test.txt"))],
            Vec::new(),
            None,
            None,
            None,
            None,
            RetrievalSettings::default(),
            None,
            StoredText::Disabled,
            Arc::default(),
        );

        let stats = handle.run(|_| async { true }).await;

        assert_eq!(stats.files_scanned, 1);
        assert_eq!(stats.total_matches, 0);
        assert!(stats.errors.is_empty());
    }

    #[tokio::test]
    async fn search_handle_reports_provider_outcome_diagnostics() {
        let (tx, rx) = mpsc::channel(1);
        drop(tx);
        let worker = tokio::spawn(async {
            SearchOutcome {
                errors: Vec::new(),
                hyde_documents: vec!["The exact generated passage.".to_string()],
                files_scanned: None,
                indexed_pdf_reads: 2,
                live_pdf_fallbacks: 3,
                index_unavailable_fallbacks: 1,
                has_more: false,
            }
        });
        let handle = SearchHandle {
            rx,
            worker,
            log: None,
            metadata: None,
            catalog_elapsed_ms: 0,
        }
        .with_catalog_elapsed_ms(7);

        let stats = handle.run(|_| async { true }).await;

        assert_eq!(stats.hyde_documents, vec!["The exact generated passage."]);
        assert_eq!(stats.catalog_elapsed_ms, 7);
        assert_eq!(stats.indexed_pdf_reads, 2);
        assert_eq!(stats.live_pdf_fallbacks, 3);
        assert_eq!(stats.index_unavailable_fallbacks, 1);
    }

    #[tokio::test]
    async fn test_search_handle_run_abort() {
        let dir = tempdir().unwrap();
        let root = dir.path().to_path_buf();
        fs::write(root.join("test1.txt"), "hello first").unwrap();
        fs::write(root.join("test2.txt"), "hello second").unwrap();

        let query = SearchQuery {
            pattern: "hello".to_string(),
            is_regex: false,
            case_sensitive: false,
            root: root.clone(),
            max_results: 10,
            page: 1,
            respect_gitignore: true,
            max_file_size: 1024 * 1024,
            context_lines: 0,
            mode: SearchMode::Grep,
            scope: Default::default(),
            supported_extensions: vec!["txt".to_string()],
            collection_id: None,
            tag_ids: Vec::new(),
        };

        let handle = start_search(
            query,
            vec![
                text_document(root.join("test1.txt")),
                text_document(root.join("test2.txt")),
            ],
            Vec::new(),
            None,
            None,
            None,
            None,
            RetrievalSettings::default(),
            None,
            StoredText::Disabled,
            Arc::default(),
        );

        let stats = handle
            .run(|_fm| async move {
                false // Abort immediately
            })
            .await;

        assert!((1..=2).contains(&stats.files_scanned));
        assert!(stats.total_matches >= 1);
    }

    #[tokio::test]
    async fn test_start_search_provider_error() {
        let dir = tempdir().unwrap();
        let root = dir.path().to_path_buf();

        // Invalid regex will cause GrepSearchProvider to fail
        let query = SearchQuery {
            pattern: "[".to_string(),
            is_regex: true,
            case_sensitive: false,
            root: root.clone(),
            max_results: 10,
            page: 1,
            respect_gitignore: true,
            max_file_size: 1024 * 1024,
            context_lines: 0,
            mode: SearchMode::Grep,
            scope: Default::default(),
            supported_extensions: vec!["txt".to_string()],
            collection_id: None,
            tag_ids: Vec::new(),
        };

        let handle = start_search(
            query,
            Vec::new(),
            Vec::new(),
            None,
            None,
            None,
            None,
            RetrievalSettings::default(),
            None,
            StoredText::Disabled,
            Arc::default(),
        );
        let errors = handle.finish().await;
        assert_eq!(errors.len(), 1);
        assert!(errors[0].contains("search failed"));
    }

    #[tokio::test]
    async fn test_search_handle_worker_panic() {
        let (_tx, rx) = mpsc::channel(1);
        let worker = tokio::task::spawn_blocking(|| {
            panic!("test panic");
        });
        let handle = SearchHandle {
            rx,
            worker,
            log: None,
            metadata: None,
            catalog_elapsed_ms: 0,
        };
        let errors = handle.finish().await;
        assert!(!errors.is_empty());
        assert!(errors[0].contains("search worker panicked"));
    }
}
