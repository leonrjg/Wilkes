//! Combined retrieval: wording and meaning in one search.
//!
//! A query like "instrumental variables weak identification" names a precise
//! piece of terminology *and* a problem that a great many papers discuss
//! without ever writing that phrase. Asking the user to pick which of the two
//! they meant, before they have seen either, is asking them to guess. This
//! provider does not ask: it runs the exact lane and the semantic lane over the
//! same catalog and fuses their rankings, and every admitted document says
//! which lane(s) admitted it.
//!
//! **The lanes are the existing providers, unmodified.** Nothing here
//! re-implements matching or nearest-neighbour retrieval; this is composition
//! and ranking only. Each lane is handed the query with its own mode set, so
//! the exact lane matches exactly (honouring `is_regex` and `case_sensitive`)
//! and the semantic lane behaves as it does under [`SearchMode::Semantic`] —
//! there is no third set of matching rules to keep in step with the other two.
//!
//! **Rank fusion, not score fusion.** A grep hit has no score and a cosine
//! similarity is not a probability, so there is no arithmetic that could
//! combine them without inventing a scale. What the two lanes agree on is an
//! *ordering*, so the fusion is over ranks: reciprocal rank fusion, which needs
//! no per-lane weight and rewards a document both lanes ranked well without
//! letting either lane's absolute numbers matter.
//!
//! **Pages take from both lanes in turn.** Nearly every passage of a library is
//! a hit of the semantic lane, at some distance, and a common word can be a hit
//! on every page of the exact one, so whichever lane went first would keep the
//! other off the page. The combined ranking is instead one exact hit, one
//! passage, and so on until a lane runs out. The documents of a page are then
//! ordered by the fusion above.

use std::collections::HashMap;
use std::path::PathBuf;

use tracing::warn;

use crate::extract::ExtractorRegistry;
use crate::types::{
    FileMatches, MatchEvidence, SearchCapabilities, SearchDocument, SearchMode, SearchQuery,
};

use super::grep::GrepSearchProvider;
use super::semantic::SemanticSearchProvider;
use super::{
    group_by_document, send_results, Hit, Page, SearchOutcome, SearchProvider, SearchResultTx,
};

/// The `k` of reciprocal rank fusion. The constant's job is to stop rank 0 from
/// dwarfing every other rank, so that a document both lanes ranked reasonably
/// can outrank one lane's single best hit. 60 is the value the technique was
/// published with and there is nothing corpus-specific to tune it against here.
const RRF_K: f32 = 60.0;

pub struct HybridSearchProvider {
    exact: GrepSearchProvider,
    /// `None` when the host could not supply an embedder and a built index. The
    /// combined mode then reports its own reduction (see [`Self::search`])
    /// instead of pretending a lane ran.
    semantic: Option<SemanticSearchProvider>,
}

impl HybridSearchProvider {
    pub fn new(exact: GrepSearchProvider, semantic: Option<SemanticSearchProvider>) -> Self {
        Self { exact, semantic }
    }
}

impl SearchProvider for HybridSearchProvider {
    fn search(
        &self,
        query: &SearchQuery,
        extractors: &ExtractorRegistry,
        tx: SearchResultTx,
        documents: &[SearchDocument],
    ) -> anyhow::Result<SearchOutcome> {
        // Each lane searches under its own mode. Anything that reads
        // `query.mode` — the identity-field matcher most of all — must see the
        // mode whose rules it is about to apply, not the composition's.
        let exact_query = SearchQuery {
            mode: SearchMode::Grep,
            ..query.clone()
        };
        let page = Page::of(query)?;
        let exact = self
            .exact
            .rank(&exact_query, extractors, &tx, documents, page.wanted())?;
        let mut outcome = exact.outcome;
        if tx.is_closed() {
            return Ok(outcome);
        }

        let passages = match &self.semantic {
            Some(semantic) => {
                let semantic_query = SearchQuery {
                    mode: SearchMode::Semantic,
                    // Nearest-neighbour retrieval has no notion of either, and
                    // leaving them set would only misdescribe the lane.
                    is_regex: false,
                    case_sensitive: false,
                    ..query.clone()
                };
                // Filename, title and author hits are the exact lane's: they
                // are occurrences of the query, and it has found them already.
                let ranked = semantic.rank(
                    &semantic_query,
                    extractors,
                    documents,
                    Vec::new(),
                    page.wanted(),
                )?;
                outcome.errors.extend(ranked.outcome.errors);
                outcome.hyde_documents = ranked.outcome.hyde_documents;
                ranked.hits
            }
            None => {
                // Not a failure to recover from here: the host decides which
                // lanes exist and has already recorded why this one does not.
                // Saying it again in the log keeps a reduced combined search
                // from looking like a complete one.
                warn!(
                    "[hybrid] no semantic lane for this search; combined results carry exact matches only"
                );
                Vec::new()
            }
        };

        let (hits, has_more) = page.cut(alternate(exact.hits, passages));
        outcome.has_more = has_more;
        let (exact, passages): (Vec<_>, Vec<_>) =
            hits.into_iter().partition(|(lane, _)| *lane == Lane::Exact);
        let by_document = |hits: Vec<(Lane, Hit)>| {
            group_by_document(hits.into_iter().map(|(_, hit)| hit), documents)
        };
        send_results(&tx, fuse(by_document(exact), by_document(passages)));

        Ok(outcome)
    }

    fn capabilities(&self) -> SearchCapabilities {
        // The exact lane is always present and owns the literal-matching
        // capabilities; the semantic lane owns whatever the index reports.
        let mut capabilities = self.exact.capabilities();
        if let Some(semantic) = &self.semantic {
            let semantic_capabilities = semantic.capabilities();
            capabilities.is_indexed = true;
            capabilities.semantic_index_built = semantic_capabilities.semantic_index_built;
            capabilities.supported_file_types = semantic_capabilities.supported_file_types;
        }
        capabilities
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Lane {
    Exact,
    Semantic,
}

/// One ranking out of two: a hit from each lane in turn, exact first, and the
/// rest of the longer one once the other has run out. Longer lanes only extend
/// it, so its pages stay put however far each lane was asked to go.
fn alternate<T>(exact: Vec<T>, semantic: Vec<T>) -> Vec<(Lane, T)> {
    let mut ranking = Vec::with_capacity(exact.len() + semantic.len());
    let mut exact = exact.into_iter();
    let mut semantic = semantic.into_iter();
    loop {
        let before = ranking.len();
        ranking.extend(exact.next().map(|hit| (Lane::Exact, hit)));
        ranking.extend(semantic.next().map(|hit| (Lane::Semantic, hit)));
        if ranking.len() == before {
            return ranking;
        }
    }
}

/// Fuse two ranked lists into one, by reciprocal rank fusion over documents.
///
/// A document's fused score is the sum of `1 / (k + rank)` over the lanes that
/// returned it, so appearing in both lanes beats appearing high in one. Within
/// a document, the exact lane's matches come first: they carry a position the
/// reader can be taken to, and a chunk is context around a subject rather than
/// a place in the text.
fn fuse(exact: Vec<FileMatches>, semantic: Vec<FileMatches>) -> Vec<FileMatches> {
    let mut order: Vec<PathBuf> = Vec::with_capacity(exact.len() + semantic.len());
    let mut fused: HashMap<PathBuf, FileMatches> = HashMap::new();
    let mut scores: HashMap<PathBuf, f32> = HashMap::new();

    for (rank, mut result) in exact.into_iter().enumerate() {
        *scores.entry(result.path.clone()).or_insert(0.0) += reciprocal_rank(rank);
        result.evidence = vec![MatchEvidence::ExactPhrase];
        order.push(result.path.clone());
        fused.insert(result.path.clone(), result);
    }

    for (rank, result) in semantic.into_iter().enumerate() {
        *scores.entry(result.path.clone()).or_insert(0.0) += reciprocal_rank(rank);
        match fused.get_mut(&result.path) {
            Some(existing) => {
                existing.matches.extend(result.matches);
                existing.evidence.push(MatchEvidence::RelatedPassage);
            }
            None => {
                let mut result = result;
                result.evidence = vec![MatchEvidence::RelatedPassage];
                order.push(result.path.clone());
                fused.insert(result.path.clone(), result);
            }
        }
    }

    // Sort by fused score, keeping first-seen order as the tie-break so equal
    // scores stay in the exact lane's catalog order rather than a hash order.
    let mut ranked: Vec<(usize, PathBuf)> = order.into_iter().enumerate().collect();
    ranked.sort_by(|(left_seen, left_path), (right_seen, right_path)| {
        let left = scores.get(left_path).copied().unwrap_or(0.0);
        let right = scores.get(right_path).copied().unwrap_or(0.0);
        right
            .partial_cmp(&left)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then(left_seen.cmp(right_seen))
    });

    ranked
        .into_iter()
        .filter_map(|(_, path)| fused.remove(&path))
        .collect()
}

fn reciprocal_rank(rank: usize) -> f32 {
    1.0 / (RRF_K + rank as f32)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::{ByteRange, FileType, Match, SourceOrigin};
    use tokio::sync::mpsc;

    fn path(name: &str) -> PathBuf {
        PathBuf::from(format!("/library/{name}"))
    }

    fn content_match(text: &str, score: Option<f32>) -> Match {
        Match {
            text_range: Some(ByteRange { start: 0, end: 1 }),
            matched_text: text.into(),
            context_before: String::new(),
            context_after: String::new(),
            origin: SourceOrigin::TextFile { line: 1, col: 0 },
            score,
        }
    }

    fn file(name: &str, matches: Vec<Match>) -> FileMatches {
        FileMatches {
            path: path(name),
            file_type: FileType::PlainText,
            title: None,
            field_matches: Vec::new(),
            matches,
            evidence: Vec::new(),
        }
    }

    fn hybrid_query(root: PathBuf) -> SearchQuery {
        SearchQuery {
            pattern: "weak identification".into(),
            is_regex: false,
            case_sensitive: false,
            root,
            max_results: 10,
            page: 1,
            respect_gitignore: true,
            max_file_size: 0,
            context_lines: 0,
            mode: SearchMode::Hybrid,
            scope: Default::default(),
            supported_extensions: vec!["txt".into()],
            collection_id: None,
            tag_ids: Vec::new(),
        }
    }

    #[test]
    fn lanes_take_turns_and_the_longer_one_finishes() {
        use Lane::{Exact, Semantic};
        assert_eq!(
            alternate(vec![1, 2, 3, 4], vec![10, 20]),
            vec![
                (Exact, 1),
                (Semantic, 10),
                (Exact, 2),
                (Semantic, 20),
                (Exact, 3),
                (Exact, 4),
            ]
        );
        assert_eq!(
            alternate(vec![], vec![10, 20]),
            vec![(Semantic, 10), (Semantic, 20)]
        );
    }

    /// A page asks each lane for no more hits than it could need. Were the
    /// ranking to depend on how many that was, pages would repeat and skip.
    #[test]
    fn a_page_is_the_same_however_far_the_lanes_were_read() {
        let (exact, semantic) = (0..13, 100..140);
        let whole = alternate(exact.clone().collect(), semantic.clone().collect());
        for size in [1, 4, 7, 50] {
            let mut read = Vec::new();
            for number in 1.. {
                let mut query = hybrid_query(PathBuf::from("/library"));
                query.max_results = size;
                query.page = number;
                let page = Page::of(&query).unwrap();
                let (hits, has_more) = page.cut(alternate(
                    exact.clone().take(page.wanted()).collect(),
                    semantic.clone().take(page.wanted()).collect(),
                ));
                read.extend(hits);
                if !has_more {
                    break;
                }
            }
            assert_eq!(read, whole, "page size {size}");
        }
    }

    #[test]
    fn a_document_both_lanes_returned_carries_both_explanations_and_all_matches() {
        let exact = vec![file(
            "a.txt",
            vec![content_match("weak identification", None)],
        )];
        let semantic = vec![file(
            "a.txt",
            vec![content_match(
                "the instruments are only weakly correlated",
                Some(0.8),
            )],
        )];

        let fused = fuse(exact, semantic);

        assert_eq!(fused.len(), 1);
        assert_eq!(
            fused[0].evidence,
            vec![MatchEvidence::ExactPhrase, MatchEvidence::RelatedPassage]
        );
        assert_eq!(fused[0].matches.len(), 2);
        // The exact lane's positioned match stays first.
        assert_eq!(fused[0].matches[0].matched_text, "weak identification");
        assert!(fused[0].matches[0].score.is_none());
        assert_eq!(fused[0].matches[1].score, Some(0.8));
    }

    #[test]
    fn single_lane_documents_carry_only_that_lane_explanation() {
        let exact = vec![file("exact.txt", vec![content_match("phrase", None)])];
        let semantic = vec![file(
            "related.txt",
            vec![content_match("passage", Some(0.5))],
        )];

        let fused = fuse(exact, semantic);

        let by_path = |name: &str| {
            fused
                .iter()
                .find(|result| result.path == path(name))
                .expect("document present")
        };
        assert_eq!(
            by_path("exact.txt").evidence,
            vec![MatchEvidence::ExactPhrase]
        );
        assert_eq!(
            by_path("related.txt").evidence,
            vec![MatchEvidence::RelatedPassage]
        );
    }

    #[test]
    fn agreement_between_lanes_outranks_a_single_lane_top_hit() {
        // "both" is second in each lane; "exact_only" is first in one of them.
        let exact = vec![
            file("exact_only.txt", vec![content_match("phrase", None)]),
            file("both.txt", vec![content_match("phrase", None)]),
        ];
        let semantic = vec![
            file(
                "semantic_only.txt",
                vec![content_match("passage", Some(0.9))],
            ),
            file("both.txt", vec![content_match("passage", Some(0.7))]),
        ];

        let fused = fuse(exact, semantic);

        assert_eq!(fused[0].path, path("both.txt"));
        assert_eq!(fused.len(), 3);
    }

    #[test]
    fn equal_scores_keep_the_exact_lane_catalog_order() {
        let exact = vec![
            file("first.txt", vec![content_match("phrase", None)]),
            file("second.txt", vec![content_match("phrase", None)]),
            file("third.txt", vec![content_match("phrase", None)]),
        ];

        let fused = fuse(exact, Vec::new());

        let order: Vec<_> = fused.iter().map(|result| result.path.clone()).collect();
        assert_eq!(
            order,
            vec![path("first.txt"), path("second.txt"), path("third.txt")]
        );
    }

    #[test]
    fn a_search_with_no_semantic_lane_still_returns_the_exact_lane() {
        use crate::extract::native_text_registry;
        use std::fs;

        let dir = tempfile::tempdir().unwrap();
        let file_path = dir.path().join("note.txt");
        fs::write(&file_path, "weak identification is the problem here").unwrap();

        let provider = HybridSearchProvider::new(GrepSearchProvider::new(), None);
        let query = hybrid_query(dir.path().to_path_buf());
        let documents = vec![SearchDocument {
            path: file_path.clone(),
            file_type: FileType::PlainText,
            title: None,
            author: None,
        }];

        let (tx, mut rx) = mpsc::channel::<FileMatches>(8);
        let outcome = std::thread::scope(|scope| {
            let collector = scope.spawn(move || {
                let mut collected = Vec::new();
                while let Some(result) = rx.blocking_recv() {
                    collected.push(result);
                }
                collected
            });
            let outcome = provider
                .search(&query, &native_text_registry(), tx, &documents)
                .unwrap();
            (collector.join().unwrap(), outcome)
        });

        let (results, outcome) = outcome;
        assert!(outcome.errors.is_empty());
        assert_eq!(results.len(), 1);
        assert_eq!(results[0].path, file_path);
        assert_eq!(results[0].evidence, vec![MatchEvidence::ExactPhrase]);
    }
}
