import type { Defined, DefinitionProgress, DefinitionsDone, ListedDefinitions, TermPlace } from "../lib/definitions";
import type {
  ImagePage,
  PdfEditExport,
  PdfFontRequest,
  ResolvedPdfFont,
} from "@leonrjg/wilkes-reader";
import type {
  HttpCall,
  EmbedDone,
  EmbedError,
  EmbedProgress,
  ReindexProgress,
  EmbeddingEngine,
  ModelSearchHit,
  Bookmark,
  BookmarkClustersQuery,
  CatalogueCourse,
  CatalogueCourseProgress,
  CatalogueDownloadProgress,
  CatalogueFetchProgress,
  CatalogueRemoveResponse,
  CatalogueSyncResponse,
  LiteratureProviderInfo,
  LiteratureSearchResponse,
  AcquiredFiles,
  BookmarkClustersResult,
  ChunkTopicsQuery,
  ChunkTopicsResult,
  FileListResponse,
  FileListChanged,
  FileMatches,
  FileMetadataUpdate,
  GenerationDone,
  GenerationError,
  IndexStatus,
  RootCoverage,
  AddOutcome,
  CitationResult,
  IntegrationStatus,
  ManifestSummary,
  ProbeReport,
  MatchRef,
  DocumentMetadata,
  EmbedderCapabilityManifest,
  CitationGraph,
  CitationGraphQuery,
  DocumentClusters,
  DocumentClusterSortEvent,
  ReadingOrder,
  ReadingOrderQuery,
  CitationLinks,
  CitationLinksQuery,
  NewBookmark,
  LiteratureSearchResult,
  NewSavedWork,
  SavedWork,
  PreviewData,
  RelatedDocument,
  RelatedDocumentsQuery,
  TidyPlan,
  SelectedEmbedder,
  SearchQuery,
  SearchStats,
  Settings,
  Tag,
  NewTag,
  DocumentTagUpdate,
  SmartCollection,
  NewSmartCollection,
  CollectionValidation,
  SearchLogEntry,
  SearchResultsSummaryInput,
  ExternalMcpStatus,
  HttpApiStatus,
  RemoteHostStatus,
  RemoteTask,
  LanFileReceived,
  LanPeer,
  LanSharingStatus,
  BookmarkClusterLabelled,
  ChunkTopicLabelled,
  GeneratorDescriptor,
  GenerationStreamEvent,
  CompletionEvent,
  CompletionFeedback,
  CompletionRequest,
  SessionSteering,
  WorkspaceState,
  WorkspaceSummary,
  StartupStatus,
  RecognitionEngine,
  RecognizerCatalogue,
  RecognizerInventory,
  NativeOpenRequest,
} from "../lib/types";
import type {
  Analysis,
  Badge,
  Brief,
  Decision,
  Draft,
  DraftComparison,
  Lens,
  LensSpan,
  ListedDecision,
  LovmStatus,
  OpenedSession,
  ReaderCatalogue,
  SignalReport,
  TriedDecision,
  ValidationProgress,
} from "../lib/lovm";

export interface DataPaths {
  /** The installation's data directory: the one that contains `workspaces/`. */
  app_data: string;
  /** The active workspace's own directory, under `app_data/workspaces/<id>`. */
  workspace: string;
}

/** A page rectangle in CSS pixels, relative to the window's own webview. */
export interface PaneBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** The corner of the page the window's own controls -- macOS's traffic lights
 *  -- are drawn over, with as much room past them as before them: a row this
 *  tall has them in its middle, and what starts at this width clears them.
 *  In CSS pixels. */
export interface WindowControls {
  width: number;
  height: number;
}

/** An opaque colour as red, green and blue, each 0-255. */
export type RgbColor = [number, number, number];

export type BrowserStep = "back" | "forward" | "reload";

/** Whose browser pane: the user's own, the one the agent browses in, or the
 *  one a custom integration is made in. */
export type BrowserPaneKind = "user" | "agent" | "maker";

/** What the integration maker asks to be picked in its page. */
export type MakerRole =
  | "record"
  | "title"
  | "link"
  | "image"
  | "description"
  | "authors"
  | "date"
  | "download"
  | "next";

/** Where a pick in the integration maker's page stands. `idle` while a pick
 *  was expected means the page moved on and took the picker with it. */
export type MakerPickState =
  | { status: "idle" }
  | { status: "waiting"; role: MakerRole }
  | { status: "cancelled"; role: MakerRole }
  | { status: "failed"; role: MakerRole; error: string }
  | {
      status: "picked";
      role: MakerRole;
      /** The entries' selector over the whole page. */
      items?: string | null;
      /** The field's selector inside one entry; `:scope` is the entry. */
      path?: string | null;
      /** The attribute a link's or a picture's value is in. */
      attribute?: string | null;
      count?: number | null;
      found?: number | null;
      /** The next page's address, for the next-page link. */
      href?: string | null;
      sample?: string | null;
      /** The address of the page it was picked on, as the page has it: a tab
       *  switched to by script has one the pane never loaded. */
      page?: string | null;
    };

/** One field as the maker's preview reads the page by it. */
export interface MakerPreviewField {
  name: string;
  path: string;
  attribute: string | null;
}

/** What the maker's page holds by the selectors picked so far. */
export interface MakerPreview {
  records: number;
  fields: Record<string, { found: number; sample: string | null }>;
}

/** A browser whose cookies for a site can be brought into the browser pane. */
export interface CookieSourceInfo {
  id: string;
  name: string;
}

/** What the page in a window's browser pane is doing. */
export type BrowserPageEvent =
  | { kind: "loading"; url: string }
  | { kind: "loaded"; url: string }
  | { kind: "title"; title: string }
  | { kind: "download_started"; url: string; name: string }
  | { kind: "download_finished"; url: string; name: string; path: string; success: boolean }
  | { kind: "download_refused"; url: string; reason: string }
  | { kind: "find_requested" }
  | { kind: "hover"; url: string | null }
  /** The agent's pane only: whether an agent is fetching or reading in it. */
  | { kind: "busy"; busy: boolean };

/** What finding in the pane's page turned up. `matches` is how many there
 *  are, where the platform counts them. */
export interface BrowserFound {
  found: boolean;
  matches: number | null;
}

// Shared across desktop and web. All methods are identical.
export interface SearchApi {
  getStartupStatus(): Promise<StartupStatus>;
  /** Desktop external-open bridge. These are absent from the HTTP surface,
   * where the operating system cannot launch a local file into the page. */
  getGlobalSettings?(): Promise<Settings>;
  previewStandalone?(matchRef: MatchRef): Promise<PreviewData>;
  getStandaloneFileMetadata?(path: string): Promise<DocumentMetadata>;
  /** Announce that this window is listening, and take what arrived before it
   * was. Answered per window, so the standalone reader and the main window
   * each drain only what was addressed to them. */
  nativeOpenReady?(): Promise<NativeOpenRequest[]>;
  onNativeOpen?(handler: (request: NativeOpenRequest) => void): Promise<() => void>;
  search(
    query: SearchQuery,
    onResult: (fm: FileMatches) => void,
    onComplete: (stats: SearchStats) => void,
  ): Promise<string>;
  cancelSearch(searchId: string): Promise<void>;
  relatedDocuments(query: RelatedDocumentsQuery): Promise<RelatedDocument[]>;
  citationLinks(query: CitationLinksQuery): Promise<CitationLinks>;
  citationGraph(query: CitationGraphQuery): Promise<CitationGraph>;
  /** A folder's documents in the order they build on one another. */
  readingOrder(query: ReadingOrderQuery): Promise<ReadingOrder>;
  /** A folder's documents in groups, by their stored vectors. Labels and the
   *  order of the clusters can follow as events. */
  documentClusters(query: { root: string }): Promise<DocumentClusters>;
  /** Asks the providers again for references no provider has answered for in
   *  the scope; resolves to how many documents were queued. Progress arrives
   *  as file-metadata updates. */
  fetchMissingCitations(query: CitationGraphQuery): Promise<number>;
  preview(matchRef: MatchRef): Promise<PreviewData>;
  getSettings(): Promise<Settings>;
  updateSettings(patch: Partial<Settings>): Promise<Settings>;
  listWorkspaces(): Promise<WorkspaceState>;
  createWorkspace(name: string): Promise<WorkspaceSummary>;
  renameWorkspace(workspaceId: string, name: string): Promise<WorkspaceSummary>;
  switchWorkspace(workspaceId: string): Promise<WorkspaceState>;
  deleteWorkspace(workspaceId: string): Promise<WorkspaceState>;
  /** Desktop-only: brings forward the window showing the workspace, or opens
   *  a new window on it. */
  openWorkspaceWindow?(workspaceId: string): Promise<void>;
  /** Desktop-only commands for this workspace's native menu. */
  onMenuCommand?(handler: (id: string) => void): Promise<() => void>;
  setMenuCommands?(commands: string[]): Promise<void>;
  /** Desktop-only: the native window's appearance, which every webview in it
   *  follows (null follows the OS), and the colour it paints behind the page,
   *  as a `#rrggbb` hex. */
  setWindowAppearance?(theme: "light" | "dark" | null, background: string): Promise<void>;
  /** Desktop-only: calls `handler` with the corner this window's controls
   *  take of the page, and again whenever that changes -- null while they
   *  take none: in full screen, and always where the window has a title bar
   *  of its own. */
  watchWindowControls?(handler: (controls: WindowControls | null) => void): Promise<() => void>;
  /** Desktop-only docked browser: a native webview this window keeps over a
   *  page rectangle. Opens `url` in it, creating it at `bounds` if needed,
   *  in `background` until its first page is in. */
  /** Show `kind`'s pane at `bounds`, at `url` if given, creating it if the
   *  window has none. The agent's may exist already, made hidden by an agent. */
  browserPaneShow?(kind: BrowserPaneKind, url: string | null, bounds: PaneBounds, background: RgbColor): Promise<void>;
  browserPaneSetBounds?(kind: BrowserPaneKind, bounds: PaneBounds): Promise<void>;
  /** Native views take the pointer from the page; a drag in the page hides
   *  the pane until it ends. */
  browserPaneSetVisible?(kind: BrowserPaneKind, visible: boolean): Promise<void>;
  /** The CSS filter light pages in the pane are darkened with; null stops. */
  browserPaneSetDarkFilter?(kind: BrowserPaneKind, filter: string | null): Promise<void>;
  /** The zoom the pane shows pages at: 1 is a page's own size. Held for a
   *  pane yet to be made. */
  browserPaneSetZoom?(kind: BrowserPaneKind, factor: number): Promise<void>;
  browserPaneStep?(kind: BrowserPaneKind, step: BrowserStep): Promise<void>;
  browserPaneClearData?(kind: BrowserPaneKind): Promise<void>;
  /** Save what the pane is showing into the library root, as a download. */
  browserPaneSavePage?(kind: BrowserPaneKind): Promise<void>;
  /** Find in the pane's page with the platform's own find: the next match, or
   *  with `backwards` the one before. The same text again steps on. */
  browserPaneFind?(kind: BrowserPaneKind, query: string, backwards: boolean): Promise<BrowserFound>;
  /** Stop finding and give the keyboard back to the page. */
  browserPaneEndFind?(kind: BrowserPaneKind): Promise<void>;
  browserCookieSources?(): Promise<CookieSourceInfo[]>;
  /** Copy one site's cookies from the user's browser into the pane; returns
   *  how many were copied. */
  browserPaneImportCookies?(kind: BrowserPaneKind, source: string, site: string): Promise<number>;
  /** Close `kind`'s pane. The agent's is only hidden: an agent may be using it. */
  browserPaneClose?(kind: BrowserPaneKind): Promise<void>;
  onBrowserPanePage?(kind: BrowserPaneKind, handler: (event: BrowserPageEvent) => void): Promise<() => void>;
  /** Desktop-only integration maker: the next click in the maker's page picks
   *  `role` rather than acting; a field is picked inside the entries `items`
   *  selects, once they are known. */
  integrationMakerPick?(role: MakerRole, label: string, items: string | null): Promise<void>;
  /** How the last pick stands; one that ended is answered once. */
  integrationMakerTakePick?(): Promise<MakerPickState>;
  integrationMakerCancelPick?(): Promise<void>;
  /** Outline the entries and fields picked so far, and say what they hold. */
  integrationMakerPreview?(items: string | null, fields: MakerPreviewField[]): Promise<MakerPreview>;
  integrationMakerClearPreview?(): Promise<void>;
  /** Desktop-only lifecycle controls for the opt-in external MCP endpoint. */
  getExternalMcpStatus?(): Promise<ExternalMcpStatus>;
  /** Desktop-only live viewer context exposed by the external MCP endpoint. */
  setActiveDocument?(path: string | null, page?: number | null): Promise<void>;
  configureExternalMcp?(
    enabled: boolean,
    requireToken: boolean,
    bindAddress: string,
    port: number,
  ): Promise<ExternalMcpStatus>;
  rotateExternalMcpToken?(): Promise<ExternalMcpStatus>;
  /** Desktop-only lifecycle controls for the opt-in HTTP API. The web build is
   *  already served by a `wilkes-server`, which always exposes it. */
  getHttpApiStatus?(): Promise<HttpApiStatus>;
  configureHttpApi?(
    enabled: boolean,
    requireToken: boolean,
    bindAddress: string,
    port: number,
  ): Promise<HttpApiStatus>;
  /** Replace the token the HTTP API requires, when it requires one, revoking the old one. */
  rotateHttpApiToken?(): Promise<HttpApiStatus>;
  /** Desktop-only: run a task on another Wilkes instance. `token` replaces
   *  the stored one, `""` removes it, and `null` keeps it. */
  getRemoteHostStatus?(task: RemoteTask): Promise<RemoteHostStatus>;
  configureRemoteHost?(
    task: RemoteTask,
    enabled: boolean,
    address: string,
    token: string | null,
  ): Promise<RemoteHostStatus>;
  /** Desktop-only: sending files to other Wilkes instances on the local
   *  network. Off by default; the peer list is empty while it is off. */
  getLanSharingStatus?(): Promise<LanSharingStatus>;
  configureLanSharing?(enabled: boolean): Promise<LanSharingStatus>;
  listLanPeers?(): Promise<LanPeer[]>;
  sendFilesToLanPeer?(peerId: string, paths: string[]): Promise<void>;
  onLanPeersChanged?(handler: (peers: LanPeer[]) => void): Promise<() => void>;
  onLanFileReceived?(handler: (event: LanFileReceived) => void): Promise<() => void>;
  listBookmarks(): Promise<Bookmark[]>;
  addBookmark(bookmark: NewBookmark): Promise<Bookmark>;
  removeBookmark(id: string): Promise<void>;
  updateBookmarkNote(id: string, note: string | null): Promise<Bookmark>;
  listSavedWorks(): Promise<SavedWork[]>;
  /** Saving what is already saved — the same result, or the same DOI from
   *  another provider — returns the work held. */
  saveWork(work: NewSavedWork): Promise<SavedWork>;
  removeSavedWork(id: string): Promise<void>;
  updateSavedWorkNote(id: string, note: string | null): Promise<SavedWork>;
  /** Records where a result landed in the library, if it is saved; null when
   *  it was not. */
  markSavedWorkAcquired(
    provider: string,
    work: LiteratureSearchResult,
    path: string,
  ): Promise<SavedWork | null>;
  clusterBookmarks(query: BookmarkClustersQuery): Promise<BookmarkClustersResult>;
  chunkTopics(requestId: string, query: ChunkTopicsQuery): Promise<ChunkTopicsResult>;
  cancelChunkTopics(requestId: string): Promise<void>;
  listFiles(root: string, collectionId?: string | null, tagIds?: string[], collectionExpression?: string | null): Promise<FileListResponse>;
  listTags(): Promise<Tag[]>;
  createTag(tag: NewTag): Promise<Tag>;
  updateTag(id: string, tag: NewTag): Promise<Tag>;
  deleteTag(id: string): Promise<void>;
  updateDocumentTags(update: DocumentTagUpdate): Promise<void>;
  listSmartCollections(): Promise<SmartCollection[]>;
  createSmartCollection(collection: NewSmartCollection): Promise<SmartCollection>;
  updateSmartCollection(id: string, collection: NewSmartCollection): Promise<SmartCollection>;
  deleteSmartCollection(id: string): Promise<void>;
  validateSmartCollection(expression: string): Promise<CollectionValidation>;
  listSearchLog(limit?: number): Promise<SearchLogEntry[]>;
  deleteSearchLog(id: string): Promise<void>;
  clearSearchLog(): Promise<void>;
  openFile(path: string): Promise<PreviewData>;
  renameFile(path: string, newName: string): Promise<string>;
  /** File-based extraction only (fast; used for the viewer's first paint). */
  getFileMetadata(path: string): Promise<DocumentMetadata>;
  /** Authoritative metadata: file-based overridden by Zotero when it resolves. */
  resolveFileMetadata(path: string): Promise<DocumentMetadata>;
  /** Re-derive metadata for every cached file, or one file when `path` is provided. */
  refreshFileMetadata(path?: string): Promise<void>;
  zoteroStatus(): Promise<IntegrationStatus>;
  zoteroAddItem(path: string): Promise<AddOutcome>;
  zoteroGenerateCitation(path: string): Promise<CitationResult>;
  /** What a draft manifest declares, including the one host it will contact.
   *  Offline: nothing is requested and nothing is saved. */
  customIntegrationSummary(manifest: string): Promise<ManifestSummary>;
  /** Self-contained instructions and the current schema for asking a model to
   *  translate service documentation or source code into a manifest. */
  customIntegrationAuthoringPrompt(): Promise<string>;
  /** Run a draft manifest's search capability once against the real service
   *  and report what was mapped, what was not, and why. */
  customIntegrationProbe(
    manifest: string,
    secrets: Record<string, string>,
    query: string,
  ): Promise<ProbeReport>;
  /** A URL this application will serve a local file at, whatever the file is:
   *  the PDF a reader loads, and the pictures an HTML document sits beside. */
  /** The pages of a book, as a PDF the reader can draw.
   *
   *  A book has no pages in its own bytes -- Wilkes lays them out -- so there
   *  is nothing for `resolveAssetUrl` to point at, and the rendering comes
   *  across as bytes instead. */
  surrogateBytes(path: string): Promise<ArrayBuffer>;
  /** A whole, installed font for text typed into a PDF, standing in for one
   *  the document names. The id comes back when the document is saved, and
   *  names the same file: that is what keeps the saved lines the ones on
   *  screen. */
  resolvePdfFont(font: PdfFontRequest): Promise<ResolvedPdfFont>;
  /** Save a copy of a PDF with the reader's edits applied, wherever the user
   *  chooses. Resolves to where it went, or null if they chose nowhere. The
   *  document itself is never written. */
  savePdfEdits(source: string, edits: PdfEditExport): Promise<string | null>;
  comicPage(path: string, page: number, signal: AbortSignal): Promise<ImagePage>;
  /** A document's first page as PNG bytes, fitted inside `maxEdge` pixels. The
   *  host keeps what it draws, so asking again costs a read. */
  fileCover(path: string, maxEdge: number, signal: AbortSignal): Promise<ArrayBuffer>;

  resolveAssetUrl(path: string): string;
  getHttpCalls(): Promise<HttpCall[]>;
  clearHttpCalls(): Promise<void>;
  getLogs(): Promise<string[]>;
  clearLogs(): Promise<void>;
  getPythonEnvs(): Promise<import("../lib/types").PythonEnvInventory>;
  removePythonEnvs(ids: string[]): Promise<void>;
  removeCustomModel(engine: import("../lib/types").EmbeddingEngine, modelId: string): Promise<void>;
  getDataPaths(): Promise<DataPaths>;
  openPath(path: string): Promise<void>;
  revealPath(path: string): Promise<void>;
  /** Write text to the system clipboard. On desktop this goes through the
   *  native plugin, which (unlike `navigator.clipboard`) does not require the
   *  call to happen inside a transient user-activation window. */
  writeClipboard(text: string): Promise<void>;

  // ── Literature and catalogues ──────────────────────────────────────────────
  // A learning catalogue is a literature provider answered from a mirror kept
  // on this machine: it is listed, asked and filtered below like the others,
  // and has two operations of its own, to fetch it and to drop it.
  /** Every literature provider this installation knows, switched on or not,
   *  the learning catalogues among them with what the mirror holds for each.
   *  What a provider filter is offered from before anything has been asked. */
  literatureProviders(): Promise<LiteratureProviderInfo[]>;
  /** Every enabled literature provider asked at once, or only those named by
   *  `providers`. A provider that fails is reported in its own entry beside
   *  those that answered; only a query that could not be run at all — an empty
   *  query, an unknown provider, an empty filter — rejects. `limit` is per
   *  provider, and `page` (1-based, the first when absent) is of each. */
  literatureSearch(
    query: string,
    limit?: number,
    providers?: string[],
    page?: number,
  ): Promise<LiteratureSearchResponse>;
  /** One provider's listing by filter and sort, with a keyword optional. What
   *  may be asked is what the provider's `capabilities.browse` declares; a
   *  request it does not allow comes back in the answer's `error`, beside the
   *  provider's name, like a provider that is down. Only a provider that is
   *  off or does not exist rejects. */
  literatureBrowse(
    provider: string,
    request: import("../lib/types").BrowseRequest,
  ): Promise<import("../lib/types").LiteratureProviderAnswer>;
  /** Every feed, with its status and inbox count. */
  feedsList(): Promise<import("../lib/types").Feed[]>;
  /** The feeds an address offers: itself when it is a feed, or those its page
   *  advertises or links, each read to be sure it is one. */
  feedDiscover(address: string): Promise<import("../lib/types").OfferedFeed[]>;
  /** Adds a feed and refreshes it. A syndication source is a feed's own
   *  address, as `feedDiscover` gave it; a listing is followed newest first. */
  feedAdd(feed: import("../lib/types").NewFeed): Promise<import("../lib/types").Feed>;
  feedUpdate(id: string, update: import("../lib/types").FeedUpdate): Promise<import("../lib/types").Feed>;
  /** Removes a feed and its items; `deleteFiles` deletes what it imported. */
  feedRemove(id: string, deleteFiles: boolean): Promise<void>;
  /** Refreshes every feed now. */
  feedsRefresh(): Promise<void>;
  /** Stops the refresh in progress, and any import in flight. */
  feedsRefreshCancel(): Promise<void>;
  feedItems(query: import("../lib/types").FeedItemsQuery): Promise<import("../lib/types").FeedItemsPage>;
  /** Imports or dismisses one item; rejects with why an import failed. */
  feedItemSetStatus(
    id: string,
    action: import("../lib/types").FeedItemAction,
  ): Promise<Omit<import("../lib/types").FeedItem, "held">>;
  /** Which feeds changed, and how many items wait in the inbox. */
  onFeedsChanged(
    handler: (change: import("../lib/types").FeedsChanged) => void,
  ): Promise<() => void>;
  /** What a provider suggests for one of its filters as the user types. Only
   *  a filter whose control is `suggest` can be asked, and not for fewer than
   *  two characters; either rejects. */
  literatureFilterSuggest(
    provider: string,
    filter: string,
    text: string,
  ): Promise<import("../lib/types").FilterSuggestion[]>;
  /** Turns a request written in ordinary words into filters on each named
   *  provider, using the generation model. What comes back has been checked
   *  against each provider's own declaration, so it can be set as it is; a
   *  provider unable to apply the composition says so in its own entry. Rejects
   *  when the whole decode fails, no model is available, a provider is unknown, or
   *  `literatureComposeCancel` on the same `requestId`. */
  literatureCompose(
    requestId: string,
    text: string,
    providers: string[],
  ): Promise<import("../lib/types").LiteratureComposition>;
  /** Stops a composition in flight; its `literatureCompose` then rejects. */
  literatureComposeCancel(requestId: string): Promise<void>;
  /** Whether one literature provider — shipped or pasted in — is reachable and
   *  usable now. Answers whether or not it is enabled, so a form can check
   *  before switching it on. */
  literatureProviderStatus(provider: string): Promise<IntegrationStatus>;
  /** One provider's record of a work, from the metadata cache when it holds
   *  one and from the provider when it does not. */
  literatureProviderLookup(
    provider: string,
    doi: string,
  ): Promise<import("../lib/types").ProviderWork>;
  /** Fetch a selected provider result into Wilkes's staging area, however its
   *  provider says it is fetched: a URL, or a program its manifest names. The
   *  backend resolves and fetches in one call, so no program or argument ever
   *  passes through here. Importing the files is the caller's next step. */
  literatureAcquire(
    provider: string,
    result: import("../lib/types").LiteratureSearchResult,
  ): Promise<AcquiredFiles>;
  /** Refreshes the named providers, or every one of them when none is named.
   *  All four is a minutes-long call; name one at a time to show progress. */
  catalogueSync(providers?: string[]): Promise<CatalogueSyncResponse>;
  /** Drops one catalogue's records from the mirror, so it is no longer
   *  searched. Syncing it again is how it comes back. */
  catalogueRemove(provider: string): Promise<CatalogueRemoveResponse>;
  /** Each page of a provider's catalogue, as it lands. A whole-catalogue fetch
   *  is minutes long, and this is the only thing that happens in the middle. */
  onCatalogueSyncProgress(
    handler: (progress: CatalogueFetchProgress) => void,
  ): Promise<() => void>;
  /** The reference works terms can be looked up in, and which are held. */
  definitionsStatus(): Promise<ListedDefinitions[]>;
  /** Starts downloading one. It goes on after this has answered, and after
   *  whoever asked is gone. */
  definitionsFetch(source: string): Promise<void>;
  definitionsCancel(source: string): Promise<void>;
  definitionsRemove(source: string): Promise<void>;
  onDefinitionsProgress(handler: (progress: DefinitionProgress) => void): Promise<() => void>;
  onDefinitionsDone(handler: (done: DefinitionsDone) => void): Promise<() => void>;
  /** What a term can mean. Answers at once, where `define` may have a model
   *  to wait for. */
  definitionsOf(term: string): Promise<Defined>;
  /** What a term can mean, and which of that it means where it was met.
   *  Another call made meanwhile withdraws this one. */
  define(term: string, place: TermPlace): Promise<Defined>;
  defineCancel(): Promise<void>;
  /** Fetches a whole course — every PDF it publishes plus a generated Markdown
   *  document holding the syllabus, calendar and reading list — into a
   *  directory of its own under uploads. A course has no single `pdf_url`
   *  because a course is not a file, which is why this is its own call. */
  catalogueAcquireCourse(courseUrl: string): Promise<CatalogueCourse>;
  /** Bytes of a document being acquired, as they arrive. */
  onCatalogueDownloadProgress(
    handler: (progress: CatalogueDownloadProgress) => void,
  ): Promise<() => void>;
  /** How far a course acquisition has got: the manifest walk, then the
   *  documents. Separate from the byte stream above, which cannot say which
   *  of forty documents it is reporting. */
  onCatalogueCourseProgress(
    handler: (progress: CatalogueCourseProgress) => void,
  ): Promise<() => void>;

  // ── Worker Management ────────────────────────────────────────────────────────
  getWorkerStatus(): Promise<import("../lib/types").WorkerStatus>;
  /** Every worker, one entry per role. Two processes can die independently, so
   *  a single status would misreport a dead generation worker as healthy. */
  getWorkerStatuses(): Promise<import("../lib/types").WorkerStatus[]>;
  killWorker(): Promise<void>;
  setWorkerTimeout(secs: number): Promise<void>;

  // ── Semantic / embed commands ──────────────────────────────────────────────
  /** What this build can embed with: the engines, and every model under each
   *  — catalogued and hand-added alike. One call, because deciding what a
   *  model is by joining two replies is how a picker and a backend come to
   *  disagree about which models exist. */
  getEmbedderCapabilities(): Promise<EmbedderCapabilityManifest>;
  getModelSize(engine: EmbeddingEngine, modelId: string): Promise<number>;
  /** Hugging Face repositories `engine` could take as a custom model, most
   *  downloaded first. An empty query lists the most downloaded of them. */
  searchCustomModels(engine: EmbeddingEngine, query: string): Promise<ModelSearchHit[]>;
  downloadModel(selected: SelectedEmbedder): Promise<void>;
  buildIndex(root: string, selected: SelectedEmbedder): Promise<void>;
  /** What the most recent indexing job for `root` did, document by document. */
  indexActivity(root: string): Promise<import("../lib/types").IndexActivity>;
  /** Index the documents the last job for `root` never reached. */
  continueIndexJob(root: string, selected: SelectedEmbedder): Promise<void>;
  /** Re-attempt the documents the last job for `root` failed on. */
  retryFailedDocuments(root: string, selected: SelectedEmbedder): Promise<void>;
  /** Index the documents under `root` the index does not hold — the ones
   *  `indexCoverage` counts as missing — and nothing else. */
  indexMissingDocuments(root: string, selected: SelectedEmbedder): Promise<void>;
  cancelEmbed(): Promise<void>;
  /** Null when nothing has been indexed yet. */
  getIndexStatus(root?: string): Promise<IndexStatus | null>;
  /** How much of each root the index covers, so the interface can say which
   *  roots are indexed without starting a build to find out. */
  indexCoverage(roots: string[]): Promise<RootCoverage[]>;
  isSemanticReady(): Promise<boolean>;
  deleteIndex(root?: string): Promise<void>;

  // ── Generation commands ────────────────────────────────────────────────────
  /** The single gate. Every LLM-dependent affordance hangs off this, never off
   *  `settings.generation.enabled` directly — enabled but not installed is
   *  exactly the state that produces a spinner which never resolves. */
  isGenerationReady(): Promise<boolean>;
  listGenerationModels(): Promise<GeneratorDescriptor[]>;
  getGenerationModelSize(modelId: string): Promise<number>;
  /** Download if needed, then attach. Progress arrives on
   *  `onGenerationProgress`, terminated by `onGenerationDone`/`onGenerationError`. */
  loadGenerationModel(): Promise<boolean>;
  /** Every recognizer this build can read with, and the engines it compiled
   *  in — the recognition counterpart of `embedderCapabilities`. */
  imageRecognizerCatalogue(): Promise<RecognizerCatalogue>;
  /** What the named recognizer is, where it came from and under what licence.
   *  Static — it describes the recipe, not this machine — so it answers
   *  before the download it discloses, and for a recognizer that is merely
   *  being considered. */
  imageRecognizerInventory(
    engine: RecognitionEngine,
    modelId: string,
  ): Promise<RecognizerInventory>;
  /** Download and verify the named recognizer. Progress arrives on
   *  `onImageAnalysisProgress`, terminated by
   *  `onImageAnalysisDone`/`onImageAnalysisError`. Installing is not
   *  choosing: the analyzer is only re-attached when the settings already
   *  name this recognizer. */
  /** Download and verify the layout detector. Reports on the same stream as
   *  `installImageRecognizer`. No arguments: there is one detector and it is
   *  not chosen from a catalogue. */
  installLayoutDetector(): Promise<void>;
  installImageRecognizer(
    engine: RecognitionEngine,
    modelId: string,
  ): Promise<void>;
  /** Starts a related-document explanation. Its complete lifecycle arrives on
   *  `onGenerationStream`, correlated by `requestId`. */
  explainRelatedDocument(
    requestId: string,
    anchorPath: string,
    path: string,
  ): Promise<void>;
  /** Starts a summary of one viewer document. */
  summarizeDocument(requestId: string, path: string): Promise<void>;
  /** Starts cited synthesis over cleaned passages in search-result order. */
  summarizeSearchResults(
    requestId: string,
    input: SearchResultsSummaryInput,
  ): Promise<void>;
  requestCompletion(completionId: string, request: CompletionRequest): Promise<void>;
  cancelCompletion(completionId: string): Promise<void>;
  /** Stop a generation stream nobody is reading any more. */
  cancelGenerationStream(requestId: string): Promise<void>;
  completionFeedback(completionId: string, feedback: CompletionFeedback): Promise<void>;
  getSessionSteering(): Promise<SessionSteering>;
  resetSessionSteering(): Promise<void>;
  saveDocument(path: string, text: string): Promise<void>;

  onBookmarkClusterLabelled(
    handler: (event: BookmarkClusterLabelled) => void,
  ): Promise<() => void>;
  onDocumentClusterLabelled(
    handler: (event: BookmarkClusterLabelled) => void,
  ): Promise<() => void>;
  onDocumentClustersSort(
    handler: (event: DocumentClusterSortEvent) => void,
  ): Promise<() => void>;
  onChunkTopicLabelled(handler: (event: ChunkTopicLabelled) => void): Promise<() => void>;
  onGenerationStream(handler: (event: GenerationStreamEvent) => void): Promise<() => void>;
  onCompletion(
    completionId: string,
    handler: (event: CompletionEvent) => void,
  ): Promise<() => void>;

  onGenerationProgress(handler: (progress: EmbedProgress) => void): Promise<() => void>;
  onImageAnalysisProgress(handler: (progress: EmbedProgress) => void): Promise<() => void>;
  onImageAnalysisDone(handler: () => void): Promise<() => void>;
  onImageAnalysisError(handler: (err: GenerationError) => void): Promise<() => void>;
  onGenerationDone(handler: (done: GenerationDone) => void): Promise<() => void>;
  onGenerationError(handler: (err: GenerationError) => void): Promise<() => void>;

  // ── Reader commands ────────────────────────────────────────────────────────
  /** The single gate for what a reading model makes possible, as
   *  `isGenerationReady` is for what a writing one does. */
  isReaderReady(): Promise<boolean>;
  getReaderCatalogue(): Promise<ReaderCatalogue>;
  getReaderModelSize(modelId: string): Promise<number>;
  /** Download if needed, then attach. Progress arrives on `onReaderProgress`,
   *  terminated by `onReaderDone`/`onReaderError`. */
  loadReaderModel(): Promise<boolean>;
  onReaderProgress(handler: (progress: EmbedProgress) => void): Promise<() => void>;
  onReaderDone(handler: (done: GenerationDone) => void): Promise<() => void>;
  onReaderError(handler: (err: GenerationError) => void): Promise<() => void>;

  // ── LOVM commands ──────────────────────────────────────────────────────────
  // Offsets in both directions are Unicode code points into the text the
  // session was last given; `lib/lovm/offsets.ts` converts them.
  lovmStatus(): Promise<LovmStatus>;
  lovmOpen(path: string, text: string): Promise<OpenedSession>;
  lovmEdit(path: string, text: string, cursor: number, revision: number): Promise<void>;
  lovmClose(path: string): Promise<void>;
  /** Run the idle-cadence signals now. */
  lovmRunIdle(path: string): Promise<void>;
  /** Null while the reading the lens shows is still to come. */
  lovmLens(path: string, lens: Lens): Promise<LensSpan[] | null>;
  lovmSetBrief(path: string, brief: Brief): Promise<void>;
  /** `decision` is the one a "decision" badge was given for. */
  lovmDismiss(path: string, sentence: number, badge: Badge, decision: string | null, reason: string): Promise<void>;
  lovmRestore(path: string, sentence: number, badge: Badge, decision: string | null): Promise<void>;
  lovmSaveDraft(path: string, name: string): Promise<Draft>;
  lovmDeleteDraft(path: string, draftId: string): Promise<void>;
  lovmCompareDraft(path: string, draftId: string): Promise<DraftComparison>;
  /** These three answer on `onGenerationStream`, correlated by `requestId`. */
  lovmExplain(requestId: string, path: string, eventId: string): Promise<void>;
  lovmRemark(requestId: string, path: string, sentence: number): Promise<void>;
  lovmRetry(requestId: string, path: string, sentence: number): Promise<void>;
  lovmDecisions(): Promise<ListedDecision[]>;
  /** Rejects with what keeps a decision from being asked. */
  lovmCheckDecision(decision: Decision): Promise<void>;
  /** What it comes to about the start of an open draft. */
  lovmTryDecision(path: string, decision: Decision): Promise<TriedDecision[]>;
  lovmCancelTry(): Promise<void>;
  lovmSignals(): Promise<SignalReport>;
  /** Progress arrives on `onLovmValidation`. */
  lovmValidate(): Promise<void>;
  lovmCancelValidation(): Promise<void>;
  onLovmAnalysis(handler: (analysis: Analysis) => void): Promise<() => void>;
  onLovmValidation(handler: (progress: ValidationProgress) => void): Promise<() => void>;

  onEmbedProgress(handler: (progress: EmbedProgress) => void): Promise<() => void>;
  onEmbedDone(handler: (done: EmbedDone) => void): Promise<() => void>;
  onEmbedError(handler: (err: EmbedError) => void): Promise<() => void>;
  onManagerEvent(handler: (event: string) => void): Promise<() => void>;
  /** The count behind the indexing toast, for builds and watcher passes alike. */
  onReindexProgress(handler: (progress: ReindexProgress) => void): Promise<() => void>;
  onFileListChanged(handler: (event: FileListChanged) => void): Promise<() => void>;
  onResearchStateUpdated(handler: () => void): Promise<() => void>;
  /** Integration settings were changed by an agent, with no screen of ours
   *  having made the change. */
  onIntegrationsUpdated(handler: () => void): Promise<() => void>;
  /** Library roots were renamed or moved on disk and followed there: every
   *  path this window holds under them names where they used to be. */
  onRootsRelocated(handler: () => void): Promise<() => void>;
  onFileMetadataUpdated(
    handler: (updates: FileMetadataUpdate[]) => void,
  ): Promise<() => void>;
}

export type PathKind = "directory" | "file";

// Desktop: native directory picker.
// Web: file upload returning a server-side root path.
export interface SourceApi {
  type: "desktop" | "web";
  deletionKind: "trash" | "permanent";
  deleteFile(path: string): Promise<void>;
}

export interface DesktopSourceApi extends SourceApi {
  type: "desktop";
  pickDirectory(): Promise<string | null>;
  /** Imports into `root`, or into `folder` beneath it when given — a
   *  `/`-separated path, created if absent. The folder is for things that are
   *  not one file: a course is forty PDFs that belong together, and loose in
   *  the root they are neither attributable nor importable alongside a second
   *  course. It is also where a drop lands when the user dropped it onto a
   *  folder of the sidebar tree rather than onto the root. */
  importFiles(
    paths: string[],
    root: string,
    mode: "move" | "copy",
    folder?: string,
  ): Promise<string[]>;
  readClipboardFiles(): Promise<string[]>;
  moveFile(path: string, targetRoot: string): Promise<string>;
  /** Where each document directly inside `folder` would sit better among the
   *  library's other folders. Moves nothing; the moves are `moveFile`'s. */
  tidyFolder(folder: string): Promise<TidyPlan>;
  listDirectories(path: string): Promise<string[]>;
  /** Classify paths (in the order given) so a drop can route folders and files apart. */
  pathKinds(paths: string[]): Promise<PathKind[]>;
  createDirectory(parent: string, name: string): Promise<string>;
}

export interface WebSourceApi extends SourceApi {
  type: "web";
  uploadFiles(files: File[]): Promise<string>;
  deleteAll(): Promise<void>;
}
