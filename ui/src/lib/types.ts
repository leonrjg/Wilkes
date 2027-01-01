import type { LovmSettings, ReaderSettings } from "./lovm";

// Document coordinates are owned by the readers -- they are that package's
// vocabulary, and it must be usable by a host that has none of the types
// below. Re-exported here so the rest of Wilkes still has one import site.
import type {
  BoundingBox,
  ByteRange,
  SourceOrigin,
} from "@leonrjg/wilkes-reader";

export type { BoundingBox, ByteRange, SourceOrigin };

/** What a `Theme` resolves to once "System" has been asked of the OS. Defined
 *  by the readers, since it is what their host contract asks for. */
export type { ColorScheme } from "@leonrjg/wilkes-reader";

// Auto-generated from Rust types (manually maintained until tauri-specta is wired up).
// Keep in sync with crates/core/src/types.rs.

/** `crypto.randomUUID` is only available in secure contexts (HTTPS/localhost).
 *  Falls back to a Math.random-based UUID for plain-HTTP deployments. */
export function randomId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === "x" ? r : (r & 0x3) | 0x8).toString(16);
  });
}

export interface WorkspaceSummary {
  id: string;
  name: string;
  roots: string[];
  active_root: string | null;
  /**
   * True when another application owns the workspace and Wilkes may only read
   * it. Such a workspace is listed and searchable like any other; every write
   * to its documents, roots or index is refused by the backend.
   */
  read_only: boolean;
  /**
   * The owning application's name, so the user knows whose corpus they are
   * looking at. Null for an ordinary workspace.
   */
  managed_by: string | null;
}

export interface WorkspaceState {
  /** The workspace this window shows. */
  active_workspace_id: string;
  workspaces: WorkspaceSummary[];
  /** Workspaces other windows show: choosing one brings that window forward. */
  open_elsewhere: string[];
}

export interface StartupAction {
  label: string;
  description: string;
  command?: string;
}

export interface StartupBlocker {
  id: string;
  feature: string;
  title: string;
  message: string;
  actions: StartupAction[];
}

export interface StartupStatus {
  blockers: StartupBlocker[];
}

/** A request to show a document that came from outside the application: a
 * file the operating system handed over, or a `wilkes://` link clicked in
 * another one. Invalid operands remain visible so a multi-file request is
 * never partially discarded without explanation.
 *
 * The host decides which window receives one, and `workspace` is the same
 * fact read from the other side: a request that names no workspace is a
 * document and nothing else, and reaches the standalone reader. */
export interface NativeOpenRequest {
  paths: string[];
  errors: string[];
  /** The workspace a link named, by id or by name. */
  workspace: string | null;
  /** Where in `paths[0]` to land. Only ever set for a single-path request;
   *  `null` opens the document wherever a plain file open would. */
  origin: SourceOrigin | null;
}

/** "Hybrid" is the combined mode: the exact lane and the semantic lane run
 *  over the same catalog and their rankings are fused. */
export type SearchMode = "Grep" | "Semantic" | "Hybrid";
export type SearchScope =
  | { type: "corpus" }
  | { type: "all" }
  | { type: "file"; path: string };

export interface SearchQuery {
  pattern: string;
  is_regex: boolean;
  case_sensitive: boolean;
  root: string;
  /** Hits on one page. 0 puts every hit on a single page. */
  max_results: number;
  /** Which page to return, from 1. Defaults to 1. */
  page?: number;
  respect_gitignore: boolean;
  /** 0 = unlimited */
  max_file_size: number;
  context_lines: number;
  /** Defaults to "Grep" */
  mode: SearchMode;
  scope: SearchScope;
  supported_extensions: string[];
  collection_id?: string | null;
  tag_ids?: string[];
}

export type FileType = "PlainText" | "Pdf";

export interface Match {
  /** null for PDF chunks — highlight position is carried by origin.bbox. */
  text_range: ByteRange | null;
  matched_text: string;
  context_before: string;
  context_after: string;
  origin: SourceOrigin;
  /** Cosine similarity score for semantic matches; absent for grep matches. */
  score?: number;
}

/** Why a document is in the result set. `exact_phrase` means the query text
 *  occurs in it as written; `related_passage` means one of its passages is a
 *  nearest neighbour of the query in embedding space. Both can apply. */
export type MatchEvidence = "exact_phrase" | "related_passage";

export interface FileMatches {
  path: string;
  file_type: FileType;
  /** Composed cached document title, when metadata is available. */
  title?: string | null;
  /** Direct identity-field hits, which have no document line/page position. */
  field_matches?: SearchFieldMatch[];
  matches: Match[];
  /** Populated only by the combined mode; a single-lane search leaves it empty
   *  because the mode already answers the question. */
  evidence?: MatchEvidence[];
}

export type SearchField = "filename" | "title" | "author";

export interface SearchFieldMatch {
  field: SearchField;
  matched_text: string;
  context_before: string;
  context_after: string;
}

export interface RelatedDocumentsQuery {
  root: string;
  path: string;
  scope?: SearchScope;
  limit?: number | null;
  collection_id?: string | null;
}

export interface Tag { id: string; name: string; color: string | null }
export interface NewTag { name: string; color?: string | null }
export interface DocumentTagUpdate {
  paths: string[];
  add_tag_ids: string[];
  remove_tag_ids: string[];
}
export interface SmartCollection {
  id: string;
  name: string;
  expression: string;
  filter_schema_version: number;
  revision: number;
  created_at_ms: number;
  updated_at_ms: number;
}
export interface NewSmartCollection { name: string; expression: string }
export interface CollectionValidation { valid: boolean; error?: string | null }
export type SearchLogStatus = "running" | "completed" | "cancelled" | "failed";
export interface SearchLogEntry {
  id: string;
  query: SearchQuery;
  collection_name?: string | null;
  collection_revision?: number | null;
  initiated_by: string;
  started_at_ms: number;
  completed_at_ms?: number | null;
  result_count: number;
  duration_ms?: number | null;
  status: SearchLogStatus;
  error_message?: string | null;
}

export interface RelatedDocument extends FileEntry {
  score: number;
}

/** Suggested homes for the documents directly inside one library folder. */
export interface TidyPlan {
  folder: string;
  /** Every folder a document could go to, in path order. */
  destinations: TidyDestination[];
  /** One per document the semantic index holds, in path order. */
  suggestions: TidySuggestion[];
  /** Documents the semantic index does not hold; they get no suggestion. */
  unindexed: FileEntry[];
}

export interface TidyDestination {
  path: string;
  documents: number;
  /** Only these say what the folder is used for; with none it is judged by its name. */
  indexed_documents: number;
}

export interface TidySuggestion {
  entry: FileEntry;
  /** The best few destinations, best first. Never empty. */
  ranking: TidyPlacement[];
  /** The best destination barely leads the next. */
  close_call: boolean;
}

export interface TidyPlacement {
  destination: string;
  score: number;
}

export interface CitationLinksQuery {
  root: string;
  path: string;
}

/** A cited work as the citation provider resolved it. Every field but the
 *  DOI is null when the provider did not report it. */
export interface CitationReference {
  doi: string;
  title: string | null;
  /** Display names, comma-separated, as the provider lists them. */
  authors: string | null;
  year: number | null;
  venue: string | null;
}

/** Citation neighbours resolved by DOI. The two document lists contain only
 *  library files; `all_references` contains every known outgoing work. */
export interface CitationLinks {
  references: FileEntry[];
  cited_by: FileEntry[];
  all_references: CitationReference[];
}

/** Which folder to put in reading order, and optionally a theme (one to four
 *  words) to rank its documents by instead. */
export interface ReadingOrderQuery {
  root: string;
  theme: string | null;
}

/** Where a document stands among the others of its folder. The last two are
 *  not placed, and say why. */
export type ReadingPlacement =
  | "foundation"
  | "bridge"
  | "specialised"
  | "standalone"
  | "no_subject"
  | "no_text";

export type ReadingOrderReason =
  | { kind: "names"; subjects: string[] }
  | { kind: "level" }
  | { kind: "volume" }
  | { kind: "narrower" }
  | { kind: "cites" };

export interface ReadingOrderLink {
  path: string;
  reasons: ReadingOrderReason[];
}

export interface ReadingOrderDocument {
  path: string;
  placement: ReadingPlacement;
  subjects: string[];
  /** The documents it builds on, earliest in the order first. */
  after: ReadingOrderLink[];
  needed_by: number;
  /** Share of its passages that use the theme; null without a theme or text. */
  theme_share: number | null;
}

export interface ReadingOrderSubject {
  name: string;
  documents: number;
}

/** A folder's documents: first to last, then the ones to read at any time,
 *  then the ones that could not be placed. */
export interface ReadingOrder {
  root: string;
  documents: ReadingOrderDocument[];
  subjects: ReadingOrderSubject[];
  theme: string | null;
}

/** Where a citation graph reaches: one root, or the whole library when
 *  `root` is null. */
export interface CitationGraphQuery {
  root: string | null;
  /** Outside works are listed only when at least this many documents in the
   *  scope cite them. */
  min_external_citations: number;
}

export interface CitationGraphDocument {
  doi: string;
  /** Every file in the scope with this DOI; never empty. */
  entries: FileEntry[];
  /** Indices into `documents` of the documents in the scope citing it. */
  cited_by: number[];
  /** False means its outgoing citations are unknown, not that it has none. */
  references_fetched: boolean;
}

export interface ExternalCitedWork {
  reference: CitationReference;
  cited_by: number[];
  /** The file, when the work is in the library outside this scope. */
  library_entry: FileEntry | null;
}

export interface CitationCoverage {
  files: number;
  pending_metadata: number;
  metadata_unavailable: number;
  with_doi: number;
  references_fetched: number;
  references_provider: boolean;
}

/** The citation graph of a root or the library, joined by DOI. */
export interface CitationGraph {
  documents: CitationGraphDocument[];
  /** `source` cites `target`; both index `documents`. */
  edges: { source: number; target: number }[];
  external: ExternalCitedWork[];
  external_total: number;
  without_doi: FileEntry[];
  coverage: CitationCoverage;
}

export interface MatchRef {
  path: string;
  origin: SourceOrigin;
  text_range?: ByteRange;
}

export interface Bookmark {
  id: string;
  path: string;
  origin: SourceOrigin;
  text_range?: ByteRange;
  quote: string;
  created_at: string;
  note?: string | null;
  /** Per-line rectangles (page coordinates) covering exactly the selected text.
   *  Empty for text bookmarks. */
  rects: BoundingBox[];
}

/** A literature result kept for later: a work found but not yet held. Carries
 *  the result as it was when saved, since its provider may not answer, or may
 *  have re-numbered it, when the user comes back to it. */
export interface SavedWork {
  id: string;
  provider: string;
  work: LiteratureSearchResult;
  note?: string | null;
  saved_at: string;
  /** Where the work landed once it was added to the library. A saved work
   *  stays saved after it is acquired, marked by this. */
  acquired?: SavedWorkAcquisition | null;
}

export interface SavedWorkAcquisition {
  path: string;
  acquired_at: string;
}

export interface NewSavedWork {
  provider: string;
  work: LiteratureSearchResult;
  note?: string | null;
}

export type BookmarkClusterGranularity =
  | "much_fewer"
  | "fewer"
  | "balanced"
  | "more"
  | "much_more";

export interface BookmarkClustersQuery {
  bookmark_ids: string[];
  granularity?: BookmarkClusterGranularity;
}

export interface BookmarkCluster {
  /** Content-derived identity (sha256 over sorted member id:input_hash pairs).
   *  The only stable handle for patching a late-arriving label: clusters are
   *  recomputed on every call and `representative_bookmark_id` moves when
   *  granularity changes. */
  cluster_key: string;
  bookmark_ids: string[];
  representative_bookmark_id: string;
  cohesion: number;
  /** Absent until generated, or forever when generation is off. */
  label?: string | null;
}

export interface BookmarkClustersResult {
  clusters: BookmarkCluster[];
  unclustered_bookmark_ids: string[];
}

export interface ChunkTopicsQuery {
  root: string;
  path?: string | null;
  granularity?: BookmarkClusterGranularity;
}

export interface ChunkTopicMember {
  chunk_id: number;
  file_path: string;
  chunk_text: string;
  extraction_byte_range: ByteRange;
  origin: SourceOrigin;
}

export interface ChunkTopic {
  cluster_key: string;
  chunks: ChunkTopicMember[];
  representative_chunk_id: number;
  chunk_count: number;
  distinct_document_count: number;
  cohesion: number;
  /** Reach across every configured indexed library root for document-scoped
   *  topics. The source document is excluded from both counts. */
  library_coverage?: TopicLibraryCoverage | null;
  label?: string | null;
}

export interface TopicLibraryCoverage {
  related_document_count: number;
  eligible_document_count: number;
  /** Highest-similarity qualifying passages retained per related document. */
  chunks: ChunkTopicMember[];
}

export interface ChunkTopicsResult {
  topics: ChunkTopic[];
  total_chunk_count: number;
  sampled_chunk_count: number;
  total_document_count: number;
  sampled_document_count: number;
  input_cap: number;
}

export interface NewBookmark {
  path: string;
  origin: SourceOrigin;
  text_range?: ByteRange;
  quote: string;
  note?: string | null;
  rects: BoundingBox[];
}

/** One entry of a book's table of contents, anchored to a page of the
 *  rendering Wilkes made. It names a page directly because the destination was
 *  resolved by the backend against the document it laid out. */
export interface SurrogateOutline {
  title: string;
  page: number | null;
  offset_y?: number | null;
  url?: string | null;
  items: SurrogateOutline[];
}

/** The links on one page of a book's rendering. */
export interface SurrogatePageLinks {
  page: number;
  links: SurrogateLink[];
}

export interface SurrogateLink {
  bbox: BoundingBox;
  page?: number | null;
  offset_y?: number | null;
  url?: string | null;
}

export type PreviewData =
  | { Comic: { page: number; highlight_bbox: BoundingBox | null; page_count: number } }
  | {
      Text: {
        content: string;
        language: string | null;
        highlight_line: number;
        highlight_range: ByteRange;
      };
    }
  | {
      /** A book: paginated by Wilkes, not by the file. The pages are fetched
       *  separately (`api.surrogateBytes`) because they are megabytes; what
       *  travels here is what a rendering cannot carry -- the outline and the
       *  links -- plus where to open. */
      Book: {
        page: number;
        highlight_bbox: BoundingBox | null;
        outline: SurrogateOutline[];
        links: SurrogatePageLinks[];
      };
    }
  | {
      Pdf: {
        page: number;
        highlight_bbox: BoundingBox | null;
        /** The page areas whose text this document's reading owns rather than
         *  its glyphs — what a recognizer read where the page typeset a
         *  formula or a table, and whose flattened glyph run the reading
         *  dropped. Empty for a document the index has never read. */
        superseded: SupersededArea[];
      };
    };

/** A page area whose text the reading owns, ready to stand in place of what
 *  the page draws there. Mirrors `wilkes_core::types::SupersededArea`. */
export interface SupersededArea {
  page: number;
  bbox: BoundingBox;
  text: string;
}

export interface DocumentMetadata {
  title: string | null;
  author: string | null;
  doi: string | null;
  created_at: string | null;
  /** What each enabled literature provider's lookup said about this document,
   *  keyed by provider id (`openalex`, `custom:crossref`). Provider-neutral:
   *  the id is the key, never a field, so a provider added tomorrow appears
   *  here with no change to this type. */
  providers?: Record<string, ProviderWork>;
}

export type IntegrationState =
  | "disabled"
  | "zotero_down"
  | "local_api_disabled"
  | "remote_api_down"
  | "rate_limited"
  | "ready";

export interface IntegrationStatus {
  id: string;
  enabled: boolean;
  state: IntegrationState;
  message: string;
  version: string | null;
}

export type AddOutcome =
  | { status: "added"; item_key: string | null }
  | { status: "already_present"; item_key: string }
  | { status: "possible_duplicate"; item_key: string; message: string };

export interface CitationResult {
  /** In-text citation (HTML from Zotero), e.g. "(Smith 2020)". */
  citation: string | null;
  /** Full bibliography entry (HTML from Zotero). */
  bibliography: string | null;
  /** True when resolved by a weak signal (filename/title); may be the wrong work. */
  low_confidence: boolean;
}

/** One work as a literature provider's lookup describes it. Mirrors
 *  `wilkes_core::types::ProviderWork`. */
export interface ProviderWork {
  doi: string;
  /** The provider's own identifier for the work. */
  work_id: string;
  title: string | null;
  year: number | null;
  publication_date: string | null;
  venue: string | null;
  /** Null when the provider reported none, which is not a count of zero. */
  citation_count: number | null;
  external_ids: Record<string, unknown>;
  cached_at_ms: number;
}

export type ViewerMetadataStatus = "idle" | "loading" | "ready" | "failed";

export interface FileEntry {
  path: string;
  size_bytes: number;
  file_type: FileType;
  extension: string;
  created_at_ms?: number | null;
  modified_at_ms?: number | null;
  /** Document title from cached extracted metadata. Absent until metadata has
   * processed this file. */
  title?: string | null;
  /** Document author from cached extracted metadata. */
  author?: string | null;
  /** Normalized document DOI from cached extracted metadata. */
  doi?: string | null;
  /** Document publication date ("YYYY-MM") from cached extracted metadata.
   *  Absent until the metadata cache has processed this file. */
  publication_date?: string | null;
  /** Citation count from cached provider metadata, taken from the first provider
   *  that reported one. */
  citation_count?: number | null;
  metadata_conflicts?: Record<string, MetadataConflictValue[]>;
  tags?: Tag[];
}

export interface MetadataConflictValue {
  source: MetadataSourcePreference;
  value: string;
}

export const MetadataField = {
  Title: "title",
  Author: "author",
  Doi: "doi",
  PublicationDate: "publication_date",
  PaperId: "paper_id",
  Year: "year",
  Venue: "venue",
  CitationCount: "citation_count",
  ExternalIdsJson: "external_ids_json",
  CachedAtMs: "cached_at_ms",
  ExtractedAtMs: "extracted_at_ms",
} as const;

export type MetadataField = (typeof MetadataField)[keyof typeof MetadataField];

/** Payload entry of the `file-metadata-updated` event: cached document metadata
 *  filled in for a file after its background extraction completes. */
export interface FileMetadataUpdate {
  path: string;
  title?: string | null;
  author?: string | null;
  doi?: string | null;
  publication_date: string | null;
  citation_count?: number | null;
  metadata_conflicts?: Record<string, MetadataConflictValue[]>;
}

export interface FileListChanged {
  root: string;
}

export interface FileListResponse {
  files: FileEntry[];
  omitted: OmittedFileEntry[];
  directories?: string[];
}

export interface OmittedFileEntry extends FileEntry {
  reason: OmittedFileReason;
}

export type OmittedFileReason = "TooLarge" | "UnsupportedExtension";
export type FileSortKey =
  | "filename"
  | "title"
  | "author"
  | "created"
  | "modified"
  | "size"
  | "publication"
  | "citations"
  /** The order the backend reads off the listed folder's text; not a field of
   *  a file. */
  | "reading_order"
  /** The groups the backend finds by the documents' stored vectors. */
  | "clusters";
/** Optional document-metadata field that can be shown as a column in the file
 *  list. Extend alongside FILE_DISPLAY_FIELDS as FileEntry gains more fields. */
export type FileDisplayField =
  | "title"
  | "author"
  | "created"
  | "modified"
  | "size"
  | "publication"
  | "citations";
export type FileSortDirection = "asc" | "desc";

/** HuggingFace model code, e.g. "BAAI/bge-base-en-v1.5". */
export type EmbedderModel = string;

export type EmbeddingEngine = "SBERT" | "Candle" | "Fastembed";
export const ALL_ENGINES: EmbeddingEngine[] = ["SBERT", "Candle", "Fastembed"];

/** Where a model's retrieval prefixes came from, and whether that is known. */
export type PrefixSource = "discovered" | "curated" | "not_documented" | "undetermined";

/** Everything Wilkes says about one embedding model without loading it. */
export interface EmbedderCapability {
  engine: EmbeddingEngine;
  model_id: string;
  display_name: string;
  description: string;
  repository_id: string | null;
  /** Null for a model added by hand, whose width only a first load reveals.
   *  A picker must never fill this in. */
  dimension: number | null;
  supported_dimensions: number[];
  query_prefix: string | null;
  passage_prefix: string | null;
  prefix_source: PrefixSource;
  max_input_tokens: number | null;
  /** Whether the artifacts are on this machine already. */
  locally_available: boolean;
  /** Total bytes of all model files. Null for uncached models until fetched. */
  size_bytes: number | null;
  preferred_batch_size: number | null;
  /** False for a model the user added by hand. */
  catalogued: boolean;
  is_default: boolean;
  is_recommended: boolean;
}

/** What this Wilkes can embed with, as one answer. */
export interface EmbedderCapabilityManifest {
  engines: EmbeddingEngine[];
  roles: string[];
  models: EmbedderCapability[];
}
export interface CustomModel {
  engine: EmbeddingEngine;
  model_id: string;
}

/** A Hugging Face repository a search found that could be added as a custom model. */
export interface ModelSearchHit {
  model_id: string;
  /** The architecture its config.json names, when the hub reports one. */
  model_type: string | null;
  /** Downloads over the last 30 days, the hub's own figure. */
  downloads: number;
}

export interface SelectedEmbedder {
  engine: EmbeddingEngine;
  model: EmbedderModel;
  dimension: number;
}

export interface SemanticSettings {
  enabled: boolean;
  selected: SelectedEmbedder;
  /** Per-engine device overrides. Missing entries use the engine's built-in default. */
  engine_devices: Partial<Record<EmbeddingEngine, string>>;
  index_path: string | null;
  custom_models: CustomModel[];
  chunk_size: number;
  chunk_overlap: number;
  topic_cloud_input_cap: number;
  worker_timeout_secs: number;
  /** Texts the embedding worker puts through the model in one forward pass. */
  embed_batch_size: number;
}

export type GenerationTask =
  | "cluster_label"
  | "relation_explanation"
  | "document_summary"
  | "search_results_summary"
  | "hypothetical_continuation"
  | "grounded_completion"
  | "event_explanation"
  | "margin_remark"
  | "sentence_retry";

export type CompletionMode = "append" | "bridge";
export type CompletionScopeMode = "library" | "prefer" | "only";
export type CompletionFeedback = "accepted" | "partial" | "dismissed" | "typed_through";

export interface CompletionScope {
  mode: CompletionScopeMode;
  pinned: string[];
  excluded: string[];
}

export interface CompletionRequest {
  path: string;
  text: string;
  /** Unicode scalar offset; services translate from CodeMirror's UTF-16 position. */
  cursor: number;
  scope: CompletionScope;
  /** Candidates already shown at this document position. */
  avoid_suggestions: string[];
}

export interface CompletionSource {
  path: string;
  title: string;
  page: number | null;
  chunkIds: string[];
  score: number;
  pinned: boolean;
}

export type DocumentCoverage =
  | { kind: "full" }
  | { kind: "elided"; head_tokens: number; tail_tokens: number };

export interface ContextComposition {
  windowTokens: number;
  usedTokens: number;
  docCoverage: DocumentCoverage;
  retrievalTokens: number;
  docTokens: number;
  scopeMode: CompletionScopeMode;
}

export type CompletionEvent =
  | { kind: "retrieval"; sources: CompletionSource[]; hyde_query: string }
  | { kind: "context"; composition: ContextComposition }
  | { kind: "shown"; text: string; mode: CompletionMode }
  | { kind: "suppressed"; reason: string }
  | { kind: "error"; message: string };

export interface SteeringContribution {
  path: string;
  weight: number;
}

export interface SuppressionEntry {
  reason: string;
  candidate: string;
  hydeQuery: string;
}

export interface SessionSteering {
  documents: SteeringContribution[];
  suppressions: SuppressionEntry[];
}

export interface SearchResultsSummarySource {
  title: string;
  /** Anchor for citation links; the backend ignores unknown fields and uses
   * source positions only. */
  path: string;
}

export interface SearchResultsSummaryPassage {
  /** A cleaned source passage in authoritative search-result order. */
  text: string;
  /** Zero-based index into `sources`. */
  source_index: number;
}

export interface SearchResultsSummaryInput {
  query: string;
  sources: SearchResultsSummarySource[];
  passages: SearchResultsSummaryPassage[];
}

export interface GenerationSampling {
  temperature: number;
  top_p?: number | null;
  top_k?: number | null;
  repeat_penalty?: [number, number] | null;
  seed: number;
}

export type GenerationEngine = "candle" | "ollama";
export const ALL_GENERATION_ENGINES: GenerationEngine[] = ["candle", "ollama"];

export interface GenerationSettings {
  enabled: boolean;
  engine: GenerationEngine;
  model: string | null;
  device: string | null;
  ollama_url: string;
  /** Null/absent uses the maximum reported by the selected Ollama model. */
  context_tokens?: number | null;
  sampling_overrides: Partial<Record<GenerationTask, GenerationSampling>>;
}

/** Enrichment of the pictures inside a document: text transcribed out of
 *  them, and optionally a description of what they show. Off by default —
 *  turning it on installs a recognizer and re-reads every document that has a
 *  picture in it. */
/** Which of a document's pictures a recognizer is spent on.
 *
 *  `typeset_only` reads the formulas and ruled tables the page draws with
 *  fonts and paths and leaves the embedded rasters alone; `typeset_and_embedded`
 *  reads both. Snake case because that is what the backend enum serializes to. */
export type ImageScope = "typeset_only" | "typeset_and_embedded";

export interface ImageAnalysisSettings {
  enabled: boolean;
  /** Which recognizer reads the pictures. */
  engine: RecognitionEngine;
  /** The recognizer's model id. Null takes the engine's default. */
  model: string | null;
  /** Formula reader id. Absent uses the catalogue role default. */
  formula_model?: string | null;
  /** "auto" | "cpu" | "metal". Null takes the recognizer's default. */
  device: string | null;
  /** The Ollama tag figures are described with; empty means transcription
   *  only. The server is `generation.ollama_url`. */
  describer_model: string;
  /** Which of the document's pictures are read. Defaults to `typeset_only`. */
  scope: ImageScope;
  /** The role readers switched off: installed, and deliberately not spent.
   *
   *  Installing a reader used to be the whole of choosing it, so the only way
   *  to stop reading formulas with one was to delete its weights. A role in
   *  here stays downloaded and is not attached, and the areas the detector
   *  marks out for it go to the page reader instead — the same reading, and
   *  the same recipe, as an installation that never downloaded it.
   *
   *  `page` is a member like the other two, and the only one whose areas have
   *  nowhere to fall through to: with it switched off, what no specialist
   *  claims — charts, embedded rasters, a kind whose own reader is missing —
   *  is not read at all. Whether the pictures are looked at in the first place
   *  is `enabled`, a different question. The backend refuses only the empty
   *  case: every role off and nothing left attached. */
  disabled_roles: RecognizerRole[];
}

/** The recognizers Wilkes knows how to address.
 *
 *  Capitalised because that is what the backend enum serializes to; it accepts
 *  the lowercase spelling on the way in as well, and the two must not be
 *  allowed to drift into two different answers here. */
export type RecognitionEngine = "Onnx" | "Candle" | "Vision";
export const ALL_RECOGNITION_ENGINES: RecognitionEngine[] = ["Onnx", "Candle", "Vision"];

/** What one recognizer is, and what choosing it would mean: what it costs to
 *  install, what confidence it admits a region at, and which kinds of region
 *  it produces under the task configuration Wilkes drives it with. */
export type RecognizerRole = "page" | "formula" | "table";

export interface RecognizerDescriptor {
  engine: RecognitionEngine;
  model_id: string;
  /** Which of the three reading jobs this model does. A page reader
   *  transcribes a whole page or picture; a formula reader reads one cropped
   *  expression back as LaTeX; a table reader answers the *grid* of one cropped
   *  table and transcribes nothing at all, its cells being filled from the
   *  page's own glyphs. The last two are spent only on the areas the detector
   *  marks out for them. The engine picker offers `page` models only — the
   *  roles are not interchangeable, and choosing one for another's job would
   *  read every page of the library as a single failed expression or an empty
   *  grid. */
  role: RecognizerRole;
  display_name: string;
  description: string;
  /** The recognizer a fresh install reads with — one across the catalogue. */
  is_default: boolean;
  /** The recognizer this engine reads with unless told otherwise: what a
   *  picker selects when the engine is switched, and what an absent
   *  `image_analysis.model` resolves to. */
  is_engine_default: boolean;
  /** Used when the role has no explicit model selection. */
  is_role_default: boolean;
  is_cached: boolean;
  footprint_bytes: number;
  admission_threshold: number;
  emits: string[];
}

/** What this Wilkes can recognize with, as one answer. The engines come from
 *  the build, so an engine missing from `engines` is one this build cannot
 *  read with at all — distinct from an engine that simply has no models.
 *
 *  `models` holds every recognizer, page readers and the formula reader alike,
 *  each carrying its `role`. The formula reader used to be a field of its own
 *  here, which made a second model of the same kind a second field rather than
 *  a second row. */
export interface RecognizerCatalogue {
  engines: RecognitionEngine[];
  models: RecognizerDescriptor[];
  /** The layout detector — not a recognizer, but the other half of reading a
   *  document: it decides which areas a recognizer is spent on. Null when
   *  this build has none compiled in. */
  detector: InstallableModelStatus | null;
}

/** One model a picker can offer: what it is, and whether it is
 *  here. Without it no formula or table a page typesets is marked out. */
export interface InstallableModelStatus {
  inventory: RecognizerInventory;
  is_installed: boolean;
}

/** One file of the recognizer, as the inventory names it. */
export interface InventoriedArtifact {
  filename: string;
  size_bytes: number;
  sha256: string;
}

/** What the recognizer is, where it came from, and under what terms.
 *
 *  Wilkes fetches these files at the user's request rather than shipping them
 *  inside the application, so this is what the download is disclosed by: the
 *  licence, the pinned revision, and every file that will be written, each
 *  with the digest it is verified against. */
export interface RecognizerInventory {
  name: string;
  repo: string;
  revision: string;
  license: string;
  license_url: string;
  /** The works the weights are made of, upstream of the repository they are
   *  fetched from. */
  derived_from: string[];
  artifacts: InventoriedArtifact[];
  footprint_bytes: number;
}

/** HyDE: search with the embedding of an LLM-generated hypothetical answer,
 *  which sits in document space rather than terse-question space. Requires
 *  generation to be enabled and ready. */
export interface HydeSettings {
  enabled: boolean;
  /** Hypothetical passages generated and averaged together. */
  hypotheticals: number;
  /** Keep the original query vector in the average. */
  include_query: boolean;
}

/** Pseudo-relevance feedback (Rocchio): fold the centroid of the top initial
 *  hits back into the query vector and retrieve a second time. */
export interface PrfSettings {
  enabled: boolean;
  /** Top initial hits treated as pseudo-relevant feedback. */
  feedback_docs: number;
  /** Weight on the original query vector. */
  alpha: number;
  /** Weight on the feedback centroid. */
  beta: number;
}

/** Query-vector enhancement for semantic search. Both techniques reshape the
 *  vector before the nearest-neighbour lookup; neither re-ranks afterwards. */
export interface RetrievalSettings {
  hyde: HydeSettings;
  pseudo_relevance_feedback: PrfSettings;
}

/** Backend-neutral catalog entry for a generation model. */
export interface GeneratorDescriptor {
  engine: GenerationEngine;
  model_id: string;
  display_name: string;
  description: string;
  context_tokens: number;
  is_cached: boolean;
  is_default: boolean;
  is_recommended: boolean;
  size_bytes: number | null;
}

/** Emitted per cluster as its label finishes generating. */
export interface BookmarkClusterLabelled {
  cluster_key: string;
  label: string;
}

export interface DocumentCluster {
  cluster_key: string;
  paths: string[];
  /** The document nearest to all the others. */
  representative: string;
  cohesion: number;
  label: string | null;
}

/** How far the decision model is with putting clusters in order, the ones to
 *  study first at the front. */
export type DocumentClusterSort =
  | { state: "off" }
  | { state: "waiting" }
  | { state: "too_many" }
  | { state: "running"; done: number; total: number }
  | { state: "done"; order: string[] }
  | { state: "failed"; message: string };

/** Every document of a folder: in a cluster, in none, or not indexed. */
export interface DocumentClusters {
  root: string;
  /** Identity of this grouping, which a later sort event names. */
  partition: string;
  /** Largest first; `sort` may hold another order. */
  clusters: DocumentCluster[];
  unclustered: string[];
  not_indexed: string[];
  sort: DocumentClusterSort;
}

export interface DocumentClusterSortEvent {
  partition: string;
  sort: DocumentClusterSort;
}

export interface ChunkTopicLabelled {
  request_id: string;
  cluster_key: string;
  label: string;
}

/** The shared lifecycle for every user-facing generation stream. */
export type GenerationStreamEvent =
  | {
      phase: "delta";
      request_id: string;
      task: GenerationTask;
      delta: string;
    }
  | {
      phase: "completed";
      request_id: string;
      task: GenerationTask;
      text: string;
    }
  | {
      phase: "failed";
      request_id: string;
      task: GenerationTask;
      error: string;
    };

export interface ZoteroSettings {
  enabled: boolean;
  base_url: string;
  citation_style: string;
}

/** This installation's part of a provider shipped with Wilkes. The manifest
 *  itself ships with the build and is not stored: what is stored is the user's
 *  own choices about it. */
export interface BuiltinProviderState {
  enabled: boolean;
  /** A mirror or proxy to use instead of the manifest's own origin. Absent
   *  means the manifest's. */
  base_url?: string;
  /** Values for the secrets the manifest names (an email address, an API
   *  key), by the name the manifest gives them. */
  secrets?: Record<string, string>;
}

/** One provider the user described rather than one Wilkes shipped.
 *  The manifest is kept as written — it is the document the user edits and
 *  exports; everything else about the provider is derived from parsing it. */
export interface CustomIntegrationConfig {
  id: string;
  /** What this installation calls the provider, when the user has renamed it.
   *  Absent means the manifest's own `name` stands. Held beside the manifest
   *  rather than inside it: the manifest describes the service and is the
   *  thing that gets copied and shared, while this names one copy of it — and
   *  rewriting a manifest to change a label would mean re-reading and
   *  re-probing it. */
  name?: string;
  enabled: boolean;
  /** TOML or JSON manifest source. */
  manifest: string;
  /** Values for the secrets the manifest names. Held beside the manifest and
   *  never inside it, so exporting cannot leak a credential. */
  secrets: Record<string, string>;
}

export interface IntegrationsSettings {
  zotero: ZoteroSettings;
  /** The user's part of each provider shipped with Wilkes, by provider id. A
   *  provider with no entry is off and uses its manifest's own origin. */
  builtin?: Record<string, BuiltinProviderState>;
  custom?: CustomIntegrationConfig[];
  /** Programs a manifest may run, by the exact name it gives them. Never set
   *  by importing a manifest: the user allows each one. */
  allowed_programs?: string[];
}

/** What a draft manifest declares, shown before anything is saved: importing
 *  one is an egress decision, so every origin it may contact is named up front. */
export interface ManifestSummary {
  id: string;
  name: string;
  origins: string[];
  /** Every program the manifest may run to fetch a file, and whether this
   *  installation allows it. Shown beside the origins: importing a manifest
   *  that names one is a decision about what may run here. */
  programs?: { program: string; allowed: boolean }[];
  /** Whether a program may be allowed here, or the host fixed the list. */
  programs_editable?: boolean;
  capabilities: string[];
  /** Secrets the user must supply before the manifest can send a request. */
  required_secrets: string[];
  /** Secrets that improve a request but are not needed to send it. */
  optional_secrets: string[];
  /** Every secret, once, as a form needs to render it. */
  secrets: SecretSlot[];
  /** The provider this manifest extends, and the capabilities it takes from
   *  it. That provider's secrets are not in `secrets`: they are set on it. */
  extends?: { provider: string; name: string; capabilities: string[] } | null;
  /** The result fields the manifest's search fills: what a download step can
   *  count on finding in a result. */
  result_fields?: string[];
  /** Empty when valid. Every problem at once, never just the first. */
  problems: string[];
  /** When the manifest was written before version 2, the same manifest as
   *  version 2. Nothing has been saved or changed: it is what the editor
   *  offers to replace the text with. */
  upgraded?: string | null;
  /** The manifest as read, absent when it could not be: what the
   *  integration maker opens a manifest it wrote from. Only the parts the
   *  maker reads are typed; the rest is compared as it is. */
  manifest?: ReadManifest | null;
}

/** A field's specification as a manifest reads it: a selector, or a table. */
export type ReadFieldSpec =
  | string
  | { path?: string; attribute?: string | null; all?: boolean; then?: string | null; [key: string]: unknown };

/** The parts of a read manifest the integration maker writes. */
export interface ReadManifest {
  id: string;
  name: string;
  http?: { base_url?: string; [key: string]: unknown } | null;
  capabilities?: {
    search?: {
      path?: string;
      items?: string;
      page_size?: number | null;
      fields?: Record<string, ReadFieldSpec>;
      [key: string]: unknown;
    } | null;
    [key: string]: unknown;
  };
  feed?: { read_all_pages_on_first_use?: boolean };
  maker?: { listing_url: string; search_term?: string } | null;
  [key: string]: unknown;
}

/** One field of one record a manifest could not map. */
export interface ProjectionIssue {
  record: number;
  field: string;
  selector: string;
  problem: string;
}

/** What one run of a capability produced.
 *
 *  Evidence, not a gate. A probe is the only way to learn whether a selector
 *  is right about a response that has actually arrived, so it is worth running
 *  — but a service that is down, rate-limiting, or simply returning nothing
 *  for the example query says nothing about whether the manifest is worth
 *  keeping, and saving is not blocked on it. */
export interface ProbeReport {
  id: string;
  capability: string;
  /** The URL requested, with secret parameter values replaced. */
  request_url: string;
  raw_response: string;
  results: LiteratureSearchResult[];
  issues: ProjectionIssue[];
  /** Fields the manifest reads that no result had: evidence, not a fault. */
  unfound?: string[];
  ok: boolean;
  error: string | null;
}

/** Provider-neutral result of an external literature search. */
export interface LiteratureSearchResult {
  id: string;
  doi: string | null;
  title: string | null;
  year: number | null;
  publication_date: string | null;
  venue: string | null;
  /** Null when the provider reported none, which is not a count of zero. */
  citation_count: number | null;
  is_open_access: boolean;
  pdf_url: string | null;
  landing_page_url: string | null;
  /** Optional image supplied by the provider. */
  image_url: string | null;
  open_access_status: string | null;
  license: string | null;
  authors: string | null;
  publisher: string | null;
  language: string | null;
  file_format: string | null;
  file_size: string | null;
  /** What the work says it is about, in its publisher's words. A textbook is
   *  chosen by this; a bibliographic index rarely returns one. */
  summary: string | null;
  subject: string | null;
  /** What kind of thing the result is, where the source says: a learning
   *  catalogue's grain. Null for a source that indexes every kind of work. */
  kind: string | null;
  pages: number | null;
  /** How well the result matched, larger being better, for a source answered
   *  from the catalogue mirror. Comparable between such sources and no others. */
  recall_score: number | null;
  /** `course` is many files and a generated syllabus, fetched from the
   *  result's landing page rather than from one URL. */
  acquisition: "none" | "direct" | "provider" | "course";
}

/** What acquiring one provider result put in a root, however its files were
 *  made: here, Wilkes's staging area on the way to an import. */
export interface AcquiredFiles {
  /** The folder under the root the files are in, when several came back
   *  together, and the folder they keep in the library; null for one file. */
  folder: string | null;
  /** Each file as a download reports it, in path order. */
  files: CatalogueDownload[];
}

/** What one literature provider answered to a search of every enabled
 *  provider. Exactly one of `results` and `error` is set: an empty `results`
 *  means the provider holds nothing on the query, which is not the same as an
 *  error that stopped it from saying. */
export interface LiteratureProviderAnswer {
  provider: string;
  name: string;
  results: LiteratureSearchResult[] | null;
  error: string | null;
  /** How many records match in all, for a listing whose provider says. */
  total?: number | null;
}

/** A value a provider asks the user for. */
export interface SecretSlot {
  name: string;
  label: string;
  kind: "text" | "email" | "password";
  optional: boolean;
}

export interface ControlOption {
  value: string;
  label: string;
}

/** Which control sets a filter's value. `result` has none of its own: its
 *  value only ever comes from a row. */
export type FilterInput =
  | "toggle"
  | "options"
  | "integer"
  | "number"
  | "date"
  | "text"
  | "suggest"
  | "result";

/** One filter a provider's listing offers: a label, and where its value comes
 *  from. There are no kinds of filter; a range is two filters sharing a
 *  `group`. */
export interface FilterControl {
  equivalent_to?: string | null;
  equivalent_values?: Record<string, string>;
  name: string;
  label: string;
  /** Filters sharing a group are drawn together under its name. */
  group: string | null;
  input: FilterInput;
  options: ControlOption[];
  /** The modes several values may be combined by, the first being the
   *  default. Empty means the filter takes one value. */
  modes: string[];
  /** The result field a row offers this filter with, if any. */
  from_result: string | null;
}

/** One entry a provider suggested for a filter, as the user typed. */
export interface FilterSuggestion {
  value: string;
  label: string;
  hint: string | null;
}

/** What a provider's browse capability offers, declared by its manifest. The
 *  interface renders its filter panel from this and knows nothing about which
 *  service it is talking to. */
export interface BrowseControls {
  /** Whether the listing takes a keyword beside the filters. */
  keyword: boolean;
  /** Whether the listing cannot be asked without one. */
  keyword_required: boolean;
  /** Whether a listing says how many records match in all. */
  total: boolean;
  /** Whether a listing can be read past its first page. One that cannot
   *  answers its first page with every record it has. */
  paged: boolean;
  sort: {
    equivalent_to?: Record<string, string>;
    default: string;
    /** Used instead of `default` when a keyword is given. */
    keyword_default: string | null;
    options: ControlOption[];
  } | null;
  /** The ways several values of one filter combine ("Any of", "None of"), in
   *  the order they are offered. */
  modes: ControlOption[];
  filters: FilterControl[];
}

export interface ProviderCapabilities {
  /** Keyword search can be read past its first page. Without it a second page
   *  would repeat the first. */
  paged_search: boolean;
  browse: BrowseControls | null;
  lookup: boolean;
  references: boolean;
  resolve_download: boolean;
  /** Answered from a copy held on this machine: asking it sends nothing over
   *  the network, and it holds nothing until it has been fetched. */
  mirrored: boolean;
  /** Records on a page of its search, for a service that sizes its own. */
  search_page_size?: number | null;
  /** Records on a page of its listing, for a service that sizes its own. */
  browse_page_size?: number | null;
  /** A feed's first refresh reads every page and inboxes all of it. */
  feed_reads_all_pages_first?: boolean;
  /** Read, and its files downloaded, through the desktop app's browser. */
  through_browser?: boolean;
}

/** What a request in words came to for one provider: the filters and the sort
 *  to set on it, in the shape the filter panel holds them. A provider that
 *  unable to apply it carries `error` and notes explaining omitted parts. */
export interface ComposedListing {
  provider: string;
  name: string;
  /** Filter name → its values. Each has passed the provider's own check. */
  filters: Record<string, string[]>;
  /** Filter name → value → what the value is called, where it cannot be read:
   *  the author an identifier names. */
  labels: Record<string, Record<string, string>>;
  sort: string | null;
  /** What was asked for and left out, each in a sentence. */
  notes: string[];
  error: string | null;
}

export interface LiteratureComposition {
  /** The request as it was composed from. */
  text: string;
  /** The words to search for beside the filters, or null when the request
   *  named no subject. */
  keyword: string | null;
  providers: ComposedListing[];
}

/** What the catalogue mirror holds for a provider answered from it. */
export interface MirrorStatus {
  /** What kind of source it is; every record it supplies is of this kind. */
  grain: CatalogueGrain;
  records: number;
  /** Null when it has never been fetched, which is also why it is not on. */
  synced_at_ms: number | null;
}

/** A request to list a provider's works by filter and sort. A filter's values
 *  are a list; an on/off filter's is `["true"]`. `modes` names how a filter's
 *  values are combined, where it is not the filter's first mode. */
export interface BrowseRequest {
  query?: string | null;
  filters?: Record<string, string[]>;
  modes?: Record<string, string>;
  sort?: string | null;
  /** 1-based. */
  page?: number | null;
  limit?: number | null;
}

/** One literature provider this installation knows, as the registry names it.
 *  Disabled ones are listed too: a stored provider filter naming one must read
 *  as "switched off in Settings", not as "gone".
 *
 *  Everything the interface needs to render a provider — what it is called,
 *  what it can do, which values it asks the user for — comes from its
 *  manifest through here, so the interface holds nothing about any particular
 *  provider. */
export interface LiteratureProviderInfo {
  provider: string;
  name: string;
  enabled: boolean;
  /** Shipped with Wilkes rather than written by the user. */
  builtin: boolean;
  /** The origin requests go to now. */
  base_url: string;
  /** The origin the shipped manifest declares, for a built-in. A base URL
   *  equal to it is no override. */
  default_base_url: string | null;
  capabilities: ProviderCapabilities;
  secrets: SecretSlot[];
  /** Null for a provider asked over the network. For a mirrored one, `enabled`
   *  follows from it: it is on once it has been fetched. */
  mirror: MirrorStatus | null;
  /** The capabilities a manifest may take from this provider by extending it.
   *  Empty for one that cannot be extended. */
  extendable?: string[];
}

export interface LiteratureSearchResponse {
  query: string;
  /** One entry per enabled provider, in a stable order. Empty means no
   *  provider is enabled — a setting to change, not "nothing found". */
  providers: LiteratureProviderAnswer[];
}

/** Which source wins when several know a document's title, author, DOI or
 *  date: `"file"`, `"zotero"`, or the id of a literature provider
 *  (`"openalex"`, `"custom:crossref"`). */
export type MetadataSourcePreference = string;

/** One built Python environment. See `python_env.rs`. */
export interface PythonEnvInfo {
  id: string;
  is_base: boolean;
  transformers: string;
  python: string;
  /** Packages it holds beyond the usual, because a model's code imports them. */
  packages: string[];
  size_bytes: number;
  models: string[];
  last_used_at: string | null;
}

export interface PythonEnvInventory {
  envs: PythonEnvInfo[];
  /** Everything the environments occupy, shared files counted once. */
  total_bytes: number;
}

export interface WorkerStatus {
  active: boolean;
  /** "embed" or "generate". A sibling of `engine`, not a replacement. */
  role?: string | null;
  engine: string | null;
  model: string | null;
  device: string | null;
  request_mode: string | null;
  pid: number | null;
  timeout_secs: number;
  generation?: {
    requested_device: string;
    fallback_reason?: string | null;
    model_load_micros?: number | null;
    timings?: {
      prompt_micros: number;
      decode_micros: number;
      constraint_micros: number;
    } | null;
  } | null;
}

export interface Settings {
  max_download_bytes: number;
  /** Hours between feed refreshes, for every feed. */
  feeds_refresh_hours?: number;
  favorites: string[];
  recent_dirs: string[];
  last_directory: string | null;
  respect_gitignore: boolean;
  max_file_size: number;
  theme: Theme;
  /** Document canvas inversion in dark mode, as a percentage (0–100). */
  dark_mode_inversion?: number;
  /** How document pages are darkened in dark mode. */
  dark_mode_reading?: DarkModeReading;
  /** Brightness taken away from a dimmed page, as a percentage (0–100). */
  dark_mode_dimming?: number;
  search_prefer_semantic: boolean;
  grep_use_index: boolean;
  semantic: SemanticSettings;
  generation: GenerationSettings;
  /** The model that reads drafts, rather than writing. */
  reader: ReaderSettings;
  /** The look-over-my-shoulder editor assistant (docs/lovm.md). */
  lovm: LovmSettings;
  /** Query-vector enhancement for semantic search (HyDE, pseudo-relevance
   *  feedback). Off by default. */
  retrieval: RetrievalSettings;
  integrations: IntegrationsSettings;
  primary_metadata_source?: MetadataSourcePreference;
  supported_extensions: string[];
  /** 0 = unlimited */
  max_results: number;
  file_sort_key?: FileSortKey;
  file_sort_direction?: FileSortDirection;
  file_display_fields?: FileDisplayField[];
  /** Group the recursive file listing into collapsible filesystem folders. */
  file_tree_enabled?: boolean;
  /** Desired CSS-pixel body-text height used when PDFs are auto-zoomed. */
  pdf_auto_zoom_target_px: number;
  /** Desktop only: web links open in the docked browser pane. */
  open_links_in_app: boolean;
  /** Show the line-number gutter in the document editor. */
  editor_line_numbers: boolean;
  /** Persisted default agent for the chat pane (`SettingsModal`). The in-pane
   *  selector and header split-button dropdown may switch a session to a
   *  different backend transiently without touching this field. */
  chat_backend?: AgentBackend;
  /** Per-backend chat config defaults (model, thought level, mode). Written by
   *  the backend when a config option changes in the chat pane and applied to
   *  new sessions; the UI does not edit this directly. */
  chat_config?: ChatBackendConfig[];
  /** User-authored instructions applied to every chat turn. */
  chat_custom_instructions?: string;
  /** Optional MCP endpoint for regular Claude Code and Codex clients. */
  external_mcp?: ExternalMcpSettings;
  /** Optional HTTP API, served over the workspace this app already has open. */
  http_api?: HttpApiSettings;
  /** Sending files to other Wilkes instances on the local network. */
  lan_sharing?: LanSharingSettings;
  /** Running embeddings on another Wilkes instance instead of this one. */
  remote_embedding?: RemoteHostSettings;
  /** Running text generation on another Wilkes instance instead of this one. */
  remote_generation?: RemoteHostSettings;
  /** Running the reader on another Wilkes instance instead of this one. */
  remote_reading?: RemoteHostSettings;
  /** Transcription and description of the pictures inside documents. */
  image_analysis?: ImageAnalysisSettings;
}

export interface ExternalMcpSettings {
  enabled: boolean;
  require_token: boolean;
  bind_address: string;
  port: number;
}

export interface ExternalMcpStatus extends ExternalMcpSettings {
  running: boolean;
  url: string | null;
  token: string | null;
  error: string | null;
}

export interface HttpApiSettings {
  enabled: boolean;
  /** Ask every request for a bearer token. Off by default: the API is
   *  unauthenticated unless this is on. */
  require_token: boolean;
  bind_address: string;
  port: number;
}

export interface HttpApiStatus extends HttpApiSettings {
  running: boolean;
  url: string | null;
  /** The token the running listener requires, for copying to its clients. */
  token: string | null;
  error: string | null;
}

/** What can be run on another Wilkes instance. */
export type RemoteTask = "embedding" | "generation" | "reading";

/** Where a task runs: this machine, or the Wilkes HTTP API at `address`. */
export interface RemoteHostSettings {
  enabled: boolean;
  address: string;
}

export interface RemoteHostStatus extends RemoteHostSettings {
  /** Whether a token for the host is stored; the token itself is never sent back. */
  has_token: boolean;
  /** What went wrong asking the host for its models, when it was asked. */
  error: string | null;
}

export interface LanSharingSettings {
  enabled: boolean;
}

export interface LanSharingStatus extends LanSharingSettings {
  running: boolean;
  /** What other instances list this one as. */
  device_name: string;
  error: string | null;
}

/** Another Wilkes instance found on the local network. */
export interface LanPeer {
  id: string;
  name: string;
}

/** A file another instance sent, already in the current root. */
export interface LanFileReceived {
  name: string;
  from: string;
  path: string;
}


export type Theme = "System" | "Light" | "Dark";

/** Inverting turns a white page dark; dimming keeps its colours and lowers its
 *  brightness. */
export type DarkModeReading = "Invert" | "Dim";

export interface SearchCapabilities {
  supports_regex: boolean;
  supports_case_sensitivity: boolean;
  is_indexed: boolean;
  supported_file_types: string[];
  requires_index: boolean;
  semantic_index_built: boolean;
}

export interface SearchStats {
  files_scanned: number;
  /** Hits on the page that was returned. */
  total_matches: number;
  /** Whether a page follows the one that was returned. */
  has_more?: boolean;
  /** Time spent enumerating/filtering the file catalog before worker execution. */
  catalog_elapsed_ms?: number;
  elapsed_ms: number;
  /** PDFs whose stored text was read from the semantic index. */
  indexed_pdf_reads?: number;
  /** PDFs extracted from disk because indexed text was disabled or unavailable. */
  live_pdf_fallbacks?: number;
  /** Live PDF fallbacks caused by an enabled but non-resident index. */
  index_unavailable_fallbacks?: number;
  errors: string[];
  /** Exact generated passages whose embeddings affected semantic ranking. */
  hyde_documents?: string[];
}

export interface IndexStatus {
  indexed_files: number;
  total_chunks: number;
  built_at: number | null;
  build_duration_ms: number | null;
  engine: EmbeddingEngine;
  model_id: string;
  dimension: number;
  root_path: string | null;
  db_size_bytes: number | null;
}

/**
 * How much of one root the semantic index covers.
 *
 * `IndexStatus` counts what the index holds; this counts what it is missing,
 * which is what tells a root apart from one that has never been read. `covered`
 * includes documents a job read and found no text in: they have no index row
 * and never will, so counting them as missing would leave a fully-read root
 * permanently reported as incomplete.
 */
export interface RootCoverage {
  root: string;
  indexable: number;
  covered: number;
  complete: boolean;
}
export interface DownloadProgress {
  bytes_received: number;
  total_bytes: number;
  done: boolean;
}

/** Where a document is in the reading, while a job is still working on it. */
export type DocumentStage =
  | "queued"
  | "checking"
  | "reading_figures"
  | "extracting"
  | "embedding";

/** What became of a document. Everything but `pending` is terminal. */
export type DocumentOutcome = "pending" | "reused" | "indexed" | "empty" | "failed";

/** What became of a job. */
export type JobState = "running" | "completed" | "cancelled" | "failed" | "interrupted";

/**
 * One document's worth of movement in a build.
 *
 * A notification carrying a copy: the durable answer to what happened to a
 * document is the journal row the backend wrote before sending this, so a
 * dropped event costs nothing but latency.
 */
export interface IndexBuildProgress {
  files_processed: number;
  total_files: number;
  job_id: number | null;
  document: string | null;
  stage: DocumentStage | null;
  outcome: DocumentOutcome | null;
  done: boolean;
}

export interface JobCounts {
  pending: number;
  reused: number;
  indexed: number;
  empty: number;
  failed: number;
}

export interface JobSummary {
  id: number;
  root: string;
  started_at_ms: number;
  ended_at_ms: number | null;
  state: JobState;
  detail: string | null;
  total_documents: number;
  counts: JobCounts;
}

export interface JobDocument {
  path: string;
  stage: DocumentStage;
  outcome: DocumentOutcome;
  /** Kept verbatim. Only ever set on a `failed` document. */
  error: string | null;
  chunks: number | null;
  updated_at_ms: number;
}

/** One root's indexing activity: what is happening, and what happened before. */
export interface IndexActivity {
  root: string;
  job: JobSummary | null;
  /** Failures and unfinished documents first, bounded by `document_limit`. */
  documents: JobDocument[];
  document_limit: number;
  history: JobSummary[];
}

/**
 * How far the index is through being rewritten, by a build or by the watcher
 * re-reading changed files. Units of work, not files: only the ratio means
 * anything.
 */
export interface ReindexProgress {
  done: number;
  total: number;
}

export type EmbedProgress =
  | { Download: DownloadProgress }
  | { Build: IndexBuildProgress }
  | { Setup: string };

export type EmbedOperation = "Download" | "Build";

export interface EmbedDone {
  operation: EmbedOperation;
}

export interface EmbedError {
  operation: EmbedOperation;
  message: string;
}

// ── Generation model install ─────────────────────────────────────────────────
// Deliberately separate from the embed events: the embed stream drives the
// global "indexing" state, which a generation download has no business
// entering. Same progress shape, different lifecycle.

export interface GenerationDone {
  model: string;
}

export interface GenerationError {
  message: string;
}

// ── Chat (ACP) ───────────────────────────────────────────────────────────────
// Every shape the chat puts on the wire is `@leonrjg/wilkes-chat`'s, mirrored
// there from the Rust crate that ships beside it. They used to be declared
// again here, next to a Rust file that declared them again too, and whether a
// tool chip kept its raw input came down to whether all three had spelled
// `raw_input` the same way that week.
//
// Re-exported rather than only imported at the point of use because Settings
// below names two of them, and `Settings` is this file's.
import type {
  AgentBackend,
  ChatBackendConfig,
  ChatConfigValue,
} from "@leonrjg/wilkes-chat";

export type { AgentBackend, ChatBackendConfig, ChatConfigValue };

// ── Catalogue ────────────────────────────────────────────────────────────────

/** What a learning catalogue's records can answer. A catalogue serves exactly
 *  one grain — a documentation set is never a textbook — so it describes the
 *  source, and reaches a result as its `kind`. */
export type CatalogueGrain = "textbook" | "course" | "reference";

/** What one provider's sync did. `records` absent with `error` set is that
 *  provider failing while the others in the same request did not. */
export interface CatalogueSyncOutcome {
  provider: string;
  grain: CatalogueGrain;
  records: number | null;
  offered: number | null;
  duplicates: number | null;
  unusable: number | null;
  error: string | null;
}

export interface CatalogueSyncResponse {
  providers: CatalogueSyncOutcome[];
  total_records: number;
}

/** What removing one catalogue from the mirror took with it. */
export interface CatalogueRemoveResponse {
  provider: string;
  removed: number;
  total_records: number;
}

/** How far one provider's fetch has got. `records` rather than a percentage:
 *  no catalogue says how much it holds before it has been walked, and the one
 *  that publishes a total is wrong by about 1,700 books. */
export interface CatalogueFetchProgress {
  provider: string;
  pages: number;
  records: number;
}

/** How far one document download has got. `total_bytes` is absent whenever the
 *  server declared no length, which is ordinary for a chunked response — a bar
 *  that assumed a total would never fill for exactly the slowest downloads.
 *  `url` is the URL as it was requested, so a caller can match its own request
 *  against the reports without guessing at normalization. */
export interface CatalogueDownloadProgress {
  url: string;
  filename: string;
  received_bytes: number;
  total_bytes: number | null;
  done: boolean;
}

/** Which half of a course acquisition a report belongs to. Reading the
 *  manifest is dozens of small JSON requests before a single byte of any
 *  document is fetched, so a UI showing only the document counter would have
 *  nothing to show for the first half of the wait. */
export type CatalogueCourseStage = "manifest" | "documents";

/** How far acquiring one course has got. `total` is absent only until
 *  `content_map.json` lands, since the number of entries is that file's
 *  answer and not something that can be assumed ahead of it. */
export interface CatalogueCourseProgress {
  course_url: string;
  stage: CatalogueCourseStage;
  done: number;
  total: number | null;
  current: string | null;
}

/** One document of a course that was fetched. */
export interface CourseDocument {
  filename: string;
  path: string;
  bytes: number;
  already_present: boolean;
}

/** One document that was wanted and not got. Kept apart from `skipped`: a skip
 *  is this build declining a resource it understands, a failure is one it
 *  asked for and did not receive. */
export interface CourseFailure {
  filename: string;
  url: string;
  error: string;
}

/** One resource this build declined, with the reason — `audiovisual`,
 *  `not a PDF (...)`, or metadata too incomplete to classify. */
export interface CourseSkip {
  title: string;
  reason: string;
}

/** What acquiring one course produced. `document` is the generated Markdown
 *  file carrying the syllabus, calendar and reading list, which OCW publishes
 *  only as web pages and which is the only place a course's ordering lives. */
export interface CatalogueCourse {
  course_url: string;
  title: string;
  /** What the course's folder is called — `1.77 Water Quality Control (Spring
   *  2006)` — under uploads now and under the library root once imported. */
  folder: string;
  directory: string;
  document: string;
  documents: CourseDocument[];
  failures: CourseFailure[];
  skipped: CourseSkip[];
}

/** Where a fetched candidate landed. `already_present` means the exact bytes
 *  were in the uploads directory under some other name and nothing was written. */
export interface CatalogueDownload {
  path: string;
  bytes: number;
  already_present: boolean;
}

/** Latest directly initiated HTTP calls, held only by the running app. */
export interface HttpCall {
  id: string;
  started_at: string;
  source: string;
  method: string;
  url: string;
  status: number | null;
  duration_ms: number | null;
  error: string | null;
  /** What came back after the headers, as far as its reader has read it. */
  response: HttpResponseRecord | null;
}

export interface HttpResponseRecord {
  content_type: string | null;
  bytes_read: number;
  /** The start of the body as text; null when the body is not text. */
  body: string | null;
  body_truncated: boolean;
  /** The reader reached the end of the body. */
  finished: boolean;
}

// ── Feeds ────────────────────────────────────────────────────────────────────

/** What a feed watches: a syndication feed, or a provider's listing (a page
 *  of links, through a custom manifest, is one too). */
export type FeedSource =
  | { kind: "syndication"; url: string }
  | { kind: "listing"; provider: string; request: BrowseRequest };

export interface Feed {
  id: string;
  name: string;
  source: FeedSource;
  root: string;
  /** Under `root`, `/`-separated. */
  folder: string;
  auto_import: boolean;
  created_at_ms: number;
  last_attempt_at_ms: number | null;
  last_success_at_ms: number | null;
  last_error: string | null;
  /** The source asked to be left alone until then. */
  retry_after_ms: number | null;
  /** Every item the last refresh returned was new: older ones may have gone
   *  by unseen. */
  may_have_missed: boolean;
  inbox_count: number;
}

/** A feed an address offers, as its own document describes it. */
export interface OfferedFeed {
  url: string;
  title: string | null;
  /** How many items it lists now. */
  entries: number;
}

export interface NewFeed {
  source: FeedSource;
  name?: string | null;
  root: string;
  folder?: string | null;
  auto_import?: boolean;
}

export interface FeedUpdate {
  name?: string;
  /** Where items imported from now on go; earlier imports stay put. */
  root?: string;
  folder?: string;
  auto_import?: boolean;
}

export type FeedItemStatus = "inbox" | "imported" | "dismissed" | "seen";

export interface FeedItem {
  id: string;
  feed_id: string;
  link_key: string;
  link: string;
  doi: string | null;
  arxiv_id: string | null;
  /** RFC 3339; null when the source gave no real date. */
  published: string | null;
  first_seen_at_ms: number;
  status: FeedItemStatus;
  /** The page shows only the start of a paid post. */
  preview_only: boolean;
  work: LiteratureSearchResult;
  imported_path: string | null;
  last_error: string | null;
  /** The library holds this work already, by DOI or arXiv id. */
  held: boolean;
}

export interface FeedItemsQuery {
  status?: FeedItemStatus | null;
  feed_id?: string | null;
  offset?: number;
  limit?: number;
}

export interface FeedItemsPage {
  items: FeedItem[];
  inbox_total: number;
}

export type FeedItemAction =
  | { action: "import"; allow_missing_images?: boolean }
  | { action: "dismiss" };

export interface FeedsChanged {
  feed_ids: string[];
  inbox: number;
}
