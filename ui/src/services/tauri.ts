import type { Defined, DefinitionProgress, DefinitionsDone, ListedDefinitions, TermPlace } from "../lib/definitions";
import { decodeComicPage } from "../lib/comicPage";
import type { ImagePage } from "@leonrjg/wilkes-reader";
import { invoke } from "@tauri-apps/api/core";
import { save as saveDialog } from "@tauri-apps/plugin-dialog";
import type { PdfEditExport, PdfFontRequest, ResolvedPdfFont } from "@leonrjg/wilkes-reader";
import { editedCopyPath } from "../lib/editedCopy";
import { listen as listenToAnyWindow, type EventCallback, type Options } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { convertFileSrc } from "@tauri-apps/api/core";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import type {
  HttpCall,
  CatalogueCourse,
  CatalogueCourseProgress,
  CatalogueDownloadProgress,
  CatalogueFetchProgress,
  CatalogueRemoveResponse,
  CatalogueSyncResponse,
  BrowseRequest,
  FilterSuggestion,
  LiteratureComposition,
  LiteratureProviderAnswer,
  LiteratureProviderInfo,
  ProviderWork,
  LiteratureSearchResponse,
  LiteratureSearchResult,
  AcquiredFiles,
  EmbedDone,
  EmbedError,
  EmbedProgress,
  ReindexProgress,
  EmbeddingEngine,
  Bookmark,
  BookmarkClustersQuery,
  BookmarkClustersResult,
  ChunkTopicsQuery,
  ChunkTopicsResult,
  FileListChanged,
  FileListResponse,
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
  NewBookmark,
  NewSavedWork,
  SavedWork,
  PreviewData,
  CitationGraph,
  CitationGraphQuery,
  DocumentClusters,
  DocumentClusterSortEvent,
  ReadingOrder,
  ReadingOrderQuery,
  CitationLinks,
  CitationLinksQuery,
  RelatedDocument,
  RelatedDocumentsQuery,
  TidyPlan,
  SelectedEmbedder,
  SearchQuery,
  SearchStats,
  SearchResultsSummaryInput,
  Settings,
  Tag,
  NewTag,
  DocumentTagUpdate,
  SmartCollection,
  NewSmartCollection,
  CollectionValidation,
  SearchLogEntry,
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
  Feed,
  FeedItem,
  FeedItemAction,
  FeedItemsPage,
  FeedItemsQuery,
  FeedsChanged,
  FeedUpdate,
  NewFeed,
  OfferedFeed,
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
import { randomId } from "../lib/types";
import type {
  SearchApi,
  DesktopSourceApi,
  DataPaths,
  PathKind,
  PaneBounds,
  BrowserFound,
  RgbColor,
  BrowserStep,
  BrowserPageEvent,
  BrowserPaneKind,
  MakerPickState,
  MakerPreview,
  MakerPreviewField,
  MakerRole,
  CookieSourceInfo,
  WindowControls,
} from "./api";

/** The browser pane is opened and closed in the order the page asks, each
 *  change after the last has landed. Sent all at once they could land in any
 *  order -- React, in development, mounts a new pane, unmounts it and mounts
 *  it again, a show, a close and a show -- and two shows in flight together
 *  would both find no pane and both try to make one, the second failing with
 *  its label taken. */
let paneChanges: Promise<unknown> = Promise.resolve();

function inTurn<T>(change: () => Promise<T>): Promise<T> {
  const landed = paneChanges.then(change, change);
  // The next change waits for this one either way; its caller hears how it went.
  paneChanges = landed.catch(() => undefined);
  return landed;
}

/**
 * Listens for an event addressed to this window, or to every window.
 *
 * The host sends one workspace's events only to the windows showing that
 * workspace. A listener given no target hears events addressed to any window,
 * so without one each window would also report the other workspaces'
 * progress as its own.
 */
function listen<T>(event: string, handler: EventCallback<T>, options?: Options) {
  return listenToAnyWindow<T>(event, handler, options ?? { target: getCurrentWebview().label });
}

export class TauriSearchApi implements SearchApi {
  async getStartupStatus(): Promise<StartupStatus> {
    return invoke<StartupStatus>("get_startup_status");
  }

  async getGlobalSettings(): Promise<Settings> {
    return invoke<Settings>("get_global_settings");
  }

  async previewStandalone(matchRef: MatchRef): Promise<PreviewData> {
    return invoke<PreviewData>("preview_standalone", { matchRef });
  }

  async getStandaloneFileMetadata(path: string): Promise<DocumentMetadata> {
    return invoke<DocumentMetadata>("get_standalone_file_metadata", { path });
  }

  async nativeOpenReady(): Promise<NativeOpenRequest[]> {
    return invoke<NativeOpenRequest[]>("native_open_ready");
  }

  async onNativeOpen(handler: (request: NativeOpenRequest) => void): Promise<() => void> {
    return listen<NativeOpenRequest>("native-open", (event) => handler(event.payload));
  }

  async search(
    query: SearchQuery,
    onResult: (fm: FileMatches) => void,
    onComplete: (stats: SearchStats) => void,
  ): Promise<string> {
    // Generate the ID here so we can register listeners before the backend
    // starts emitting, eliminating the race where search-complete fires before
    // the listener exists.
    const searchId = randomId();

    const unlistenResult = await listen<FileMatches>(
      `search-result-${searchId}`,
      (event) => onResult(event.payload),
    );

    const unlistenComplete = await listen<SearchStats>(
      `search-complete-${searchId}`,
      (event) => {
        unlistenResult();
        unlistenComplete();
        onComplete(event.payload);
      },
    );

    await invoke("search", { query, searchId });
    return searchId;
  }

  async cancelSearch(searchId: string): Promise<void> {
    await invoke("cancel_search", { searchId });
  }

  async relatedDocuments(query: RelatedDocumentsQuery): Promise<RelatedDocument[]> {
    return invoke<RelatedDocument[]>("related_documents", { query });
  }

  async citationLinks(query: CitationLinksQuery): Promise<CitationLinks> {
    return invoke<CitationLinks>("citation_links", { query });
  }

  async citationGraph(query: CitationGraphQuery): Promise<CitationGraph> {
    return invoke<CitationGraph>("citation_graph", { query });
  }

  async readingOrder(query: ReadingOrderQuery): Promise<ReadingOrder> {
    return invoke<ReadingOrder>("reading_order", { query });
  }

  async documentClusters(query: { root: string }): Promise<DocumentClusters> {
    return invoke<DocumentClusters>("document_clusters", { query });
  }

  async fetchMissingCitations(query: CitationGraphQuery): Promise<number> {
    return invoke<number>("fetch_missing_citations", { query });
  }

  async preview(matchRef: MatchRef): Promise<PreviewData> {
    return invoke<PreviewData>("preview", { matchRef });
  }

  async getSettings(): Promise<Settings> {
    return invoke<Settings>("get_settings");
  }

  async updateSettings(patch: Partial<Settings>): Promise<Settings> {
    return invoke<Settings>("update_settings", { patch });
  }

  async listWorkspaces(): Promise<WorkspaceState> {
    return invoke<WorkspaceState>("list_workspaces");
  }

  async createWorkspace(name: string): Promise<WorkspaceSummary> {
    return invoke<WorkspaceSummary>("create_workspace", { name });
  }

  async renameWorkspace(workspaceId: string, name: string): Promise<WorkspaceSummary> {
    return invoke<WorkspaceSummary>("rename_workspace", { workspaceId, name });
  }

  async switchWorkspace(workspaceId: string): Promise<WorkspaceState> {
    return invoke<WorkspaceState>("switch_workspace", { workspaceId });
  }

  async deleteWorkspace(workspaceId: string): Promise<WorkspaceState> {
    return invoke<WorkspaceState>("delete_workspace", { workspaceId });
  }

  async openWorkspaceWindow(workspaceId: string): Promise<void> {
    await invoke("open_workspace_window", { workspaceId });
  }

  async onMenuCommand(handler: (id: string) => void): Promise<() => void> {
    return listen<string>("menu-command", ({ payload }) => handler(payload));
  }

  async setMenuCommands(commands: string[]): Promise<void> {
    await invoke("set_menu_commands", { commands });
  }

  async getExternalMcpStatus(): Promise<ExternalMcpStatus> {
    return invoke<ExternalMcpStatus>("get_external_mcp_status");
  }

  async setActiveDocument(path: string | null, page?: number | null): Promise<void> {
    return invoke("set_active_document", { path, page: page ?? null });
  }

  async configureExternalMcp(
    enabled: boolean,
    requireToken: boolean,
    bindAddress: string,
    port: number,
  ): Promise<ExternalMcpStatus> {
    return invoke<ExternalMcpStatus>("configure_external_mcp", {
      enabled,
      requireToken,
      bindAddress,
      port,
    });
  }

  async rotateExternalMcpToken(): Promise<ExternalMcpStatus> {
    return invoke<ExternalMcpStatus>("rotate_external_mcp_token");
  }

  async getHttpApiStatus(): Promise<HttpApiStatus> {
    return invoke<HttpApiStatus>("get_http_api_status");
  }

  async configureHttpApi(
    enabled: boolean,
    requireToken: boolean,
    bindAddress: string,
    port: number,
  ): Promise<HttpApiStatus> {
    return invoke<HttpApiStatus>("configure_http_api", {
      enabled,
      requireToken,
      bindAddress,
      port,
    });
  }

  async rotateHttpApiToken(): Promise<HttpApiStatus> {
    return invoke<HttpApiStatus>("rotate_http_api_token");
  }

  async getRemoteHostStatus(task: RemoteTask): Promise<RemoteHostStatus> {
    return invoke<RemoteHostStatus>("get_remote_host_status", { task });
  }

  async configureRemoteHost(
    task: RemoteTask,
    enabled: boolean,
    address: string,
    token: string | null,
  ): Promise<RemoteHostStatus> {
    return invoke<RemoteHostStatus>("configure_remote_host", {
      task,
      enabled,
      address,
      token,
    });
  }

  async getLanSharingStatus(): Promise<LanSharingStatus> {
    return invoke<LanSharingStatus>("get_lan_sharing_status");
  }

  async configureLanSharing(enabled: boolean): Promise<LanSharingStatus> {
    return invoke<LanSharingStatus>("configure_lan_sharing", { enabled });
  }

  async listLanPeers(): Promise<LanPeer[]> {
    return invoke<LanPeer[]>("list_lan_peers");
  }

  async sendFilesToLanPeer(peerId: string, paths: string[]): Promise<void> {
    return invoke<void>("send_files_to_lan_peer", { peerId, paths });
  }

  async onLanPeersChanged(handler: (peers: LanPeer[]) => void): Promise<() => void> {
    return listen<LanPeer[]>("lan-peers-changed", (e) => handler(e.payload));
  }

  async onLanFileReceived(
    handler: (event: LanFileReceived) => void,
  ): Promise<() => void> {
    return listen<LanFileReceived>("lan-file-received", (e) => handler(e.payload));
  }

  async listBookmarks(): Promise<Bookmark[]> {
    return invoke<Bookmark[]>("list_bookmarks");
  }

  async addBookmark(bookmark: NewBookmark): Promise<Bookmark> {
    return invoke<Bookmark>("add_bookmark", { bookmark });
  }

  async removeBookmark(id: string): Promise<void> {
    return invoke("remove_bookmark", { id });
  }

  async updateBookmarkNote(id: string, note: string | null): Promise<Bookmark> {
    return invoke<Bookmark>("update_bookmark_note", { id, note });
  }

  async listSavedWorks(): Promise<SavedWork[]> {
    return invoke<SavedWork[]>("list_saved_works");
  }

  async saveWork(work: NewSavedWork): Promise<SavedWork> {
    return invoke<SavedWork>("save_work", { work });
  }

  async removeSavedWork(id: string): Promise<void> {
    return invoke("remove_saved_work", { id });
  }

  async updateSavedWorkNote(id: string, note: string | null): Promise<SavedWork> {
    return invoke<SavedWork>("update_saved_work_note", { id, note });
  }

  async markSavedWorkAcquired(
    provider: string,
    work: LiteratureSearchResult,
    path: string,
  ): Promise<SavedWork | null> {
    return invoke<SavedWork | null>("mark_saved_work_acquired", { provider, work, path });
  }

  async clusterBookmarks(query: BookmarkClustersQuery): Promise<BookmarkClustersResult> {
    return invoke<BookmarkClustersResult>("cluster_bookmarks", { query });
  }

  async chunkTopics(requestId: string, query: ChunkTopicsQuery): Promise<ChunkTopicsResult> {
    return invoke<ChunkTopicsResult>("chunk_topics", { requestId, query });
  }

  async cancelChunkTopics(requestId: string): Promise<void> {
    return invoke("cancel_chunk_topics", { requestId });
  }

  async listFiles(root: string, collectionId?: string | null, tagIds: string[] = [], collectionExpression?: string | null): Promise<FileListResponse> {
    return invoke<FileListResponse>("list_files", {
      root,
      ...(collectionId ? { collectionId } : {}),
      ...(tagIds.length ? { tagIds } : {}),
      ...(collectionExpression ? { collectionExpression } : {}),
    });
  }

  async listTags(): Promise<Tag[]> { return invoke<Tag[]>("list_tags"); }
  async createTag(tag: NewTag): Promise<Tag> { return invoke<Tag>("create_tag", { tag }); }
  async updateTag(id: string, tag: NewTag): Promise<Tag> { return invoke<Tag>("update_tag", { id, tag }); }
  async deleteTag(id: string): Promise<void> { await invoke("delete_tag", { id }); }
  async updateDocumentTags(update: DocumentTagUpdate): Promise<void> { await invoke("update_document_tags", { update }); }
  async listSmartCollections(): Promise<SmartCollection[]> { return invoke<SmartCollection[]>("list_smart_collections"); }
  async createSmartCollection(collection: NewSmartCollection): Promise<SmartCollection> { return invoke<SmartCollection>("create_smart_collection", { collection }); }
  async updateSmartCollection(id: string, collection: NewSmartCollection): Promise<SmartCollection> { return invoke<SmartCollection>("update_smart_collection", { id, collection }); }
  async deleteSmartCollection(id: string): Promise<void> { await invoke("delete_smart_collection", { id }); }
  async validateSmartCollection(expression: string): Promise<CollectionValidation> { return invoke<CollectionValidation>("validate_smart_collection", { expression }); }
  async listSearchLog(limit = 100): Promise<SearchLogEntry[]> { return invoke<SearchLogEntry[]>("list_search_log", { limit }); }
  async deleteSearchLog(id: string): Promise<void> { await invoke("delete_search_log", { id }); }
  async clearSearchLog(): Promise<void> { await invoke("clear_search_log"); }

  async openFile(path: string): Promise<PreviewData> {
    return invoke<PreviewData>("open_file", { path });
  }

  async renameFile(path: string, newName: string): Promise<string> {
    return invoke<string>("rename_file", { path, newName });
  }

  async getFileMetadata(path: string): Promise<DocumentMetadata> {
    return invoke<DocumentMetadata>("get_file_metadata", { path });
  }

  async resolveFileMetadata(path: string): Promise<DocumentMetadata> {
    return invoke<DocumentMetadata>("resolve_file_metadata", { path });
  }

  async refreshFileMetadata(path?: string): Promise<void> {
    await invoke("refresh_file_metadata", { path });
  }

  async zoteroStatus(): Promise<IntegrationStatus> {
    return invoke<IntegrationStatus>("zotero_status");
  }

  async zoteroAddItem(path: string): Promise<AddOutcome> {
    return invoke<AddOutcome>("zotero_add_item", { path });
  }

  async zoteroGenerateCitation(path: string): Promise<CitationResult> {
    return invoke<CitationResult>("zotero_generate_citation", { path });
  }

  async customIntegrationSummary(manifest: string): Promise<ManifestSummary> {
    return invoke<ManifestSummary>("custom_integration_summary", { manifest });
  }

  async customIntegrationAuthoringPrompt(): Promise<string> {
    return invoke<string>("custom_integration_authoring_prompt");
  }

  async customIntegrationProbe(
    manifest: string,
    secrets: Record<string, string>,
    query: string,
  ): Promise<ProbeReport> {
    return invoke<ProbeReport>("custom_integration_probe", {
      manifest,
      secrets,
      query,
    });
  }

  resolveAssetUrl(path: string): string {
    return convertFileSrc(path);
  }

  async comicPage(path: string, page: number, signal: AbortSignal): Promise<ImagePage> {
    signal.throwIfAborted();
    const bytes = await invoke<ArrayBuffer | number[]>("comic_page", { path, page });
    signal.throwIfAborted();
    return decodeComicPage(bytes instanceof ArrayBuffer ? bytes : new Uint8Array(bytes).buffer);
  }

  async fileCover(path: string, maxEdge: number, signal: AbortSignal): Promise<ArrayBuffer> {
    signal.throwIfAborted();
    const bytes = await invoke<ArrayBuffer | number[]>("file_cover", { path, maxEdge });
    signal.throwIfAborted();
    return bytes instanceof ArrayBuffer ? bytes : new Uint8Array(bytes).buffer;
  }

  async resolvePdfFont(font: PdfFontRequest): Promise<ResolvedPdfFont> {
    const id = await invoke<string>("resolve_pdf_font", { request: font });
    const bytes = await invoke<ArrayBuffer | number[]>("pdf_font_bytes", { id });
    return { id, data: bytes instanceof ArrayBuffer ? bytes : new Uint8Array(bytes).buffer };
  }

  async savePdfEdits(source: string, edits: PdfEditExport): Promise<string | null> {
    const destination = await saveDialog({
      defaultPath: editedCopyPath(source),
      filters: [{ name: "PDF", extensions: ["pdf"] }],
    });
    if (!destination) return null;
    await invoke("save_pdf_edits", { source, destination, export: edits });
    return destination;
  }

  async surrogateBytes(path: string): Promise<ArrayBuffer> {
    // The command answers with `tauri::ipc::Response`, which arrives as raw
    // bytes rather than base64 -- a 6 MB book stays 6 MB on the way over.
    const bytes = await invoke<ArrayBuffer | number[]>("surrogate_bytes", { path });
    return bytes instanceof ArrayBuffer ? bytes : new Uint8Array(bytes).buffer;
  }

  async getHttpCalls(): Promise<HttpCall[]> {
    return invoke<HttpCall[]>("get_http_calls");
  }

  async clearHttpCalls(): Promise<void> {
    return invoke("clear_http_calls");
  }

  async getLogs(): Promise<string[]> {
    return invoke<string[]>("get_logs");
  }

  async clearLogs(): Promise<void> {
    return invoke("clear_logs");
  }

  async getPythonEnvs(): Promise<import("../lib/types").PythonEnvInventory> {
    return invoke<import("../lib/types").PythonEnvInventory>("get_python_envs");
  }

  async removePythonEnvs(ids: string[]): Promise<void> {
    return invoke("remove_python_envs", { ids });
  }

  async removeCustomModel(engine: import("../lib/types").EmbeddingEngine, modelId: string): Promise<void> {
    return invoke("remove_custom_model", { engine, modelId });
  }

  async getDataPaths(): Promise<DataPaths> {
    return invoke<DataPaths>("get_data_paths");
  }

  async openPath(path: string): Promise<void> {
    return invoke("open_path", { path });
  }

  async revealPath(path: string): Promise<void> {
    return invoke("reveal_path", { path });
  }

  async setWindowAppearance(theme: "light" | "dark" | null, background: string): Promise<void> {
    const window = getCurrentWindow();
    await window.setTheme(theme);
    await window.setBackgroundColor(background);
  }

  async watchWindowControls(handler: (controls: WindowControls | null) => void): Promise<() => void> {
    const window = getCurrentWindow();
    // Measured once: outside full screen the shell keeps the controls in one
    // place from the window's top-left, however it is sized.
    let measured: WindowControls | null = null;
    let reported: WindowControls | null | undefined;
    const update = async () => {
      const fullscreen = await window.isFullscreen();
      if (!fullscreen) measured ??= await invoke<WindowControls | null>("window_controls");
      const controls = fullscreen ? null : measured;
      if (controls !== reported) handler(controls);
      reported = controls;
      return fullscreen || controls !== null;
    };
    // Out of full screen and still none: this window has a title bar of its
    // own, and always will.
    if (!(await update())) return () => {};
    // One at a time, so the last answer reported is the last one asked for.
    let updates: Promise<unknown> = Promise.resolve();
    return window.onResized(() => {
      updates = updates
        .then(update)
        .catch((error) => console.error("Could not follow the window's controls:", error));
    });
  }

  async browserPaneShow(kind: BrowserPaneKind, url: string | null, bounds: PaneBounds, background: RgbColor): Promise<void> {
    return inTurn(() => invoke("browser_pane_show", { kind, url, bounds, background }));
  }

  async browserPaneSetBounds(kind: BrowserPaneKind, bounds: PaneBounds): Promise<void> {
    return invoke("browser_pane_set_bounds", { kind, bounds });
  }

  async browserPaneSetVisible(kind: BrowserPaneKind, visible: boolean): Promise<void> {
    return invoke("browser_pane_set_visible", { kind, visible });
  }

  async browserPaneSetDarkFilter(kind: BrowserPaneKind, filter: string | null): Promise<void> {
    return invoke("browser_pane_set_dark_filter", { kind, filter });
  }

  async browserPaneSetZoom(kind: BrowserPaneKind, factor: number): Promise<void> {
    return invoke("browser_pane_set_zoom", { kind, factor });
  }

  async browserPaneStep(kind: BrowserPaneKind, step: BrowserStep): Promise<void> {
    return invoke("browser_pane_step", { kind, step });
  }

  async browserPaneClearData(kind: BrowserPaneKind): Promise<void> {
    return invoke("browser_pane_clear_data", { kind });
  }

  async browserPaneSavePage(kind: BrowserPaneKind): Promise<void> {
    return invoke("browser_pane_save_page", { kind });
  }

  async browserPaneFind(kind: BrowserPaneKind, query: string, backwards: boolean): Promise<BrowserFound> {
    return invoke("browser_pane_find", { kind, query, backwards });
  }

  async browserPaneEndFind(kind: BrowserPaneKind): Promise<void> {
    return invoke("browser_pane_end_find", { kind });
  }

  async browserCookieSources(): Promise<CookieSourceInfo[]> {
    return invoke<CookieSourceInfo[]>("browser_cookie_sources");
  }

  async browserPaneImportCookies(kind: BrowserPaneKind, source: string, site: string): Promise<number> {
    return invoke<number>("browser_pane_import_cookies", { kind, source, site });
  }

  async browserPaneClose(kind: BrowserPaneKind): Promise<void> {
    return inTurn(() => invoke("browser_pane_close", { kind }));
  }

  async onBrowserPanePage(kind: BrowserPaneKind, handler: (event: BrowserPageEvent) => void): Promise<() => void> {
    // Addressed to this window only: each window has its own pane.
    const event =
      kind === "agent" ? "browser-agent:page" : kind === "maker" ? "browser-maker:page" : "browser-pane:page";
    return listen<BrowserPageEvent>(event, (event) => handler(event.payload), {
      target: getCurrentWebview().label,
    });
  }

  async integrationMakerPick(role: MakerRole, label: string, items: string | null): Promise<void> {
    return invoke("integration_maker_pick", { role, label, items });
  }

  async integrationMakerTakePick(): Promise<MakerPickState> {
    return invoke<MakerPickState>("integration_maker_take_pick");
  }

  async integrationMakerCancelPick(): Promise<void> {
    return invoke("integration_maker_cancel_pick");
  }

  async integrationMakerPreview(items: string | null, fields: MakerPreviewField[]): Promise<MakerPreview> {
    return invoke<MakerPreview>("integration_maker_preview", { items, fields });
  }

  async integrationMakerClearPreview(): Promise<void> {
    return invoke("integration_maker_clear_preview");
  }

  async writeClipboard(text: string): Promise<void> {
    return writeText(text);
  }

  // ── Worker Management ────────────────────────────────────────────────────────

  async getWorkerStatus(): Promise<import("../lib/types").WorkerStatus> {
    return invoke<import("../lib/types").WorkerStatus>("get_worker_status");
  }

  async getWorkerStatuses(): Promise<import("../lib/types").WorkerStatus[]> {
    return invoke<import("../lib/types").WorkerStatus[]>("get_worker_statuses");
  }

  async killWorker(): Promise<void> {
    return invoke("kill_worker");
  }

  async setWorkerTimeout(secs: number): Promise<void> {
    return invoke("set_worker_timeout", { secs });
  }

  // ── Semantic / embed commands ──────────────────────────────────────────────

  async getEmbedderCapabilities(): Promise<EmbedderCapabilityManifest> {
    return invoke<EmbedderCapabilityManifest>("embedder_capabilities");
  }

  async getModelSize(engine: EmbeddingEngine, modelId: string): Promise<number> {
    return invoke<number>("get_model_size", { engine, modelId });
  }

  async searchCustomModels(engine: EmbeddingEngine, query: string): Promise<import("../lib/types").ModelSearchHit[]> {
    return invoke<import("../lib/types").ModelSearchHit[]>("search_custom_models", { engine, query });
  }

  async downloadModel(selected: SelectedEmbedder): Promise<void> {
    return invoke("download_model", { selected });
  }

  async buildIndex(root: string, selected: SelectedEmbedder): Promise<void> {
    return invoke("build_index", { root, selected });
  }

  async indexActivity(root: string): Promise<import("../lib/types").IndexActivity> {
    return invoke("index_activity", { root });
  }

  async continueIndexJob(root: string, selected: SelectedEmbedder): Promise<void> {
    return invoke("continue_index_job", { root, selected });
  }

  async retryFailedDocuments(root: string, selected: SelectedEmbedder): Promise<void> {
    return invoke("retry_failed_documents", { root, selected });
  }

  async indexMissingDocuments(root: string, selected: SelectedEmbedder): Promise<void> {
    return invoke("index_missing_documents", { root, selected });
  }

  async cancelEmbed(): Promise<void> {
    return invoke("cancel_embed");
  }

  async getIndexStatus(root?: string): Promise<IndexStatus | null> {
    return invoke<IndexStatus | null>("get_index_status", { root: root ?? null });
  }

  async indexCoverage(roots: string[]): Promise<RootCoverage[]> {
    return invoke<RootCoverage[]>("index_coverage", { roots });
  }

  async isSemanticReady(): Promise<boolean> {
    return invoke<boolean>("is_semantic_ready");
  }

  async deleteIndex(root?: string): Promise<void> {
    return invoke("delete_index", { root: root ?? null });
  }

  // ── Generation commands ────────────────────────────────────────────────────

  async isGenerationReady(): Promise<boolean> {
    return invoke<boolean>("is_generation_ready");
  }

  async listGenerationModels(): Promise<GeneratorDescriptor[]> {
    return invoke<GeneratorDescriptor[]>("list_generation_models");
  }

  async getGenerationModelSize(modelId: string): Promise<number> {
    return invoke<number>("get_generation_model_size", { modelId });
  }

  async loadGenerationModel(): Promise<boolean> {
    return invoke<boolean>("load_generation_model");
  }

  // ── Reader commands ────────────────────────────────────────────────────────

  async isReaderReady(): Promise<boolean> {
    return invoke<boolean>("is_reader_ready");
  }

  async getReaderCatalogue(): Promise<ReaderCatalogue> {
    return invoke<ReaderCatalogue>("get_reader_catalogue");
  }

  async getReaderModelSize(modelId: string): Promise<number> {
    return invoke<number>("get_reader_model_size", { modelId });
  }

  async loadReaderModel(): Promise<boolean> {
    return invoke<boolean>("load_reader_model");
  }

  async onReaderProgress(handler: (progress: EmbedProgress) => void): Promise<() => void> {
    return listen<EmbedProgress>("reader-progress", (e) => handler(e.payload));
  }

  async onReaderDone(handler: (done: GenerationDone) => void): Promise<() => void> {
    return listen<GenerationDone>("reader-done", (e) => handler(e.payload));
  }

  async onReaderError(handler: (err: GenerationError) => void): Promise<() => void> {
    return listen<GenerationError>("reader-error", (e) => handler(e.payload));
  }

  // ── LOVM commands ──────────────────────────────────────────────────────────

  async lovmStatus(): Promise<LovmStatus> {
    return invoke<LovmStatus>("lovm_status");
  }

  async lovmOpen(path: string, text: string): Promise<OpenedSession> {
    return invoke<OpenedSession>("lovm_open", { path, text });
  }

  async lovmEdit(path: string, text: string, cursor: number, revision: number): Promise<void> {
    await invoke("lovm_edit", { path, text, cursor, revision });
  }

  async lovmClose(path: string): Promise<void> {
    await invoke("lovm_close", { path });
  }

  async lovmRunIdle(path: string): Promise<void> {
    await invoke("lovm_run_idle", { path });
  }

  async lovmLens(path: string, lens: Lens): Promise<LensSpan[] | null> {
    return invoke<LensSpan[] | null>("lovm_lens", { path, lens });
  }

  async lovmSetBrief(path: string, brief: Brief): Promise<void> {
    await invoke("lovm_set_brief", { path, brief });
  }

  async lovmDismiss(path: string, sentence: number, badge: Badge, decision: string | null, reason: string): Promise<void> {
    await invoke("lovm_dismiss", { path, sentence, badge, decision, reason });
  }

  async lovmRestore(path: string, sentence: number, badge: Badge, decision: string | null): Promise<void> {
    await invoke("lovm_restore", { path, sentence, badge, decision });
  }

  async lovmSaveDraft(path: string, name: string): Promise<Draft> {
    return invoke<Draft>("lovm_save_draft", { path, name });
  }

  async lovmDeleteDraft(path: string, draftId: string): Promise<void> {
    await invoke("lovm_delete_draft", { path, draftId });
  }

  async lovmCompareDraft(path: string, draftId: string): Promise<DraftComparison> {
    return invoke<DraftComparison>("lovm_compare_draft", { path, draftId });
  }

  async lovmExplain(requestId: string, path: string, eventId: string): Promise<void> {
    await invoke("lovm_explain", { requestId, path, eventId });
  }

  async lovmRemark(requestId: string, path: string, sentence: number): Promise<void> {
    await invoke("lovm_remark", { requestId, path, sentence });
  }

  async lovmRetry(requestId: string, path: string, sentence: number): Promise<void> {
    await invoke("lovm_retry", { requestId, path, sentence });
  }

  async lovmDecisions(): Promise<ListedDecision[]> {
    return invoke<ListedDecision[]>("lovm_decisions");
  }

  async lovmCheckDecision(decision: Decision): Promise<void> {
    await invoke("lovm_check_decision", { decision });
  }

  async lovmTryDecision(path: string, decision: Decision): Promise<TriedDecision[]> {
    return invoke<TriedDecision[]>("lovm_try_decision", { path, decision });
  }

  async lovmCancelTry(): Promise<void> {
    await invoke("lovm_cancel_try");
  }

  async lovmSignals(): Promise<SignalReport> {
    return invoke<SignalReport>("lovm_signals");
  }

  async lovmValidate(): Promise<void> {
    await invoke("lovm_validate");
  }

  async lovmCancelValidation(): Promise<void> {
    await invoke("lovm_cancel_validation");
  }

  async onLovmAnalysis(handler: (analysis: Analysis) => void): Promise<() => void> {
    return listen<Analysis>("lovm-analysis", (e) => handler(e.payload));
  }

  async onLovmValidation(handler: (progress: ValidationProgress) => void): Promise<() => void> {
    return listen<ValidationProgress>("lovm-validation", (e) => handler(e.payload));
  }

  async literatureProviders(): Promise<LiteratureProviderInfo[]> {
    return invoke<LiteratureProviderInfo[]>("literature_providers");
  }

  async literatureSearch(
    query: string,
    limit?: number,
    providers?: string[],
    page?: number,
  ): Promise<LiteratureSearchResponse> {
    return invoke<LiteratureSearchResponse>("literature_search", {
      query,
      limit,
      providers,
      page,
    });
  }

  async literatureBrowse(
    provider: string,
    request: BrowseRequest,
  ): Promise<LiteratureProviderAnswer> {
    return invoke<LiteratureProviderAnswer>("literature_browse", { provider, request });
  }

  async feedsList(): Promise<Feed[]> {
    return invoke<Feed[]>("feeds_list");
  }

  async feedDiscover(address: string): Promise<OfferedFeed[]> {
    return invoke<OfferedFeed[]>("feed_discover", { address });
  }

  async feedAdd(feed: NewFeed): Promise<Feed> {
    return invoke<Feed>("feed_add", { feed });
  }

  async feedUpdate(id: string, update: FeedUpdate): Promise<Feed> {
    return invoke<Feed>("feed_update", { id, update });
  }

  async feedRemove(id: string, deleteFiles: boolean): Promise<void> {
    return invoke("feed_remove", { id, deleteFiles });
  }

  async feedsRefresh(): Promise<void> {
    return invoke("feeds_refresh");
  }

  async feedsRefreshCancel(): Promise<void> {
    return invoke("feeds_refresh_cancel");
  }

  async feedItems(query: FeedItemsQuery): Promise<FeedItemsPage> {
    return invoke<FeedItemsPage>("feed_items", { query });
  }

  async feedItemSetStatus(id: string, action: FeedItemAction): Promise<Omit<FeedItem, "held">> {
    return invoke<Omit<FeedItem, "held">>("feed_item_set_status", { id, action });
  }

  async onFeedsChanged(handler: (change: FeedsChanged) => void): Promise<() => void> {
    return listen<FeedsChanged>("feeds-changed", (e) => handler(e.payload));
  }

  async literatureFilterSuggest(
    provider: string,
    filter: string,
    text: string,
  ): Promise<FilterSuggestion[]> {
    return invoke<FilterSuggestion[]>("literature_filter_suggest", { provider, filter, text });
  }

  async literatureCompose(
    requestId: string,
    text: string,
    providers: string[],
  ): Promise<LiteratureComposition> {
    return invoke<LiteratureComposition>("literature_compose", { requestId, text, providers });
  }

  async literatureComposeCancel(requestId: string): Promise<void> {
    await invoke("literature_compose_cancel", { requestId });
  }

  async literatureProviderStatus(provider: string): Promise<IntegrationStatus> {
    return invoke<IntegrationStatus>("literature_provider_status", { provider });
  }

  async literatureProviderLookup(provider: string, doi: string): Promise<ProviderWork> {
    return invoke<ProviderWork>("literature_provider_lookup", { provider, doi });
  }

  async literatureAcquire(
    provider: string,
    result: LiteratureSearchResult,
  ): Promise<AcquiredFiles> {
    return invoke<AcquiredFiles>("literature_acquire", { provider, result });
  }

  async catalogueSync(providers?: string[]): Promise<CatalogueSyncResponse> {
    return invoke<CatalogueSyncResponse>("catalogue_sync", { providers });
  }

  async catalogueRemove(provider: string): Promise<CatalogueRemoveResponse> {
    return invoke<CatalogueRemoveResponse>("catalogue_remove", { provider });
  }

  async definitionsStatus(): Promise<ListedDefinitions[]> {
    return invoke<ListedDefinitions[]>("definitions_status");
  }

  async definitionsFetch(source: string): Promise<void> {
    return invoke("definitions_fetch", { source });
  }

  async definitionsCancel(source: string): Promise<void> {
    return invoke("definitions_cancel", { source });
  }

  async definitionsRemove(source: string): Promise<void> {
    return invoke("definitions_remove", { source });
  }

  async onDefinitionsProgress(handler: (progress: DefinitionProgress) => void): Promise<() => void> {
    return listen<DefinitionProgress>("definitions-progress", (e) => handler(e.payload));
  }

  async onDefinitionsDone(handler: (done: DefinitionsDone) => void): Promise<() => void> {
    return listen<DefinitionsDone>("definitions-done", (e) => handler(e.payload));
  }

  async definitionsOf(term: string): Promise<Defined> {
    return invoke<Defined>("definitions_of", { term });
  }

  async define(term: string, place: TermPlace): Promise<Defined> {
    return invoke<Defined>("define", { term, place });
  }

  async defineCancel(): Promise<void> {
    return invoke("define_cancel");
  }

  async onCatalogueSyncProgress(
    handler: (progress: CatalogueFetchProgress) => void,
  ): Promise<() => void> {
    return listen<CatalogueFetchProgress>("catalogue-sync-progress", (e) =>
      handler(e.payload),
    );
  }

  async onCatalogueDownloadProgress(
    handler: (progress: CatalogueDownloadProgress) => void,
  ): Promise<() => void> {
    return listen<CatalogueDownloadProgress>("catalogue-download-progress", (e) =>
      handler(e.payload),
    );
  }

  async catalogueAcquireCourse(courseUrl: string): Promise<CatalogueCourse> {
    return invoke<CatalogueCourse>("catalogue_acquire_course", { courseUrl });
  }

  async onCatalogueCourseProgress(
    handler: (progress: CatalogueCourseProgress) => void,
  ): Promise<() => void> {
    return listen<CatalogueCourseProgress>("catalogue-course-progress", (e) =>
      handler(e.payload),
    );
  }

  async imageRecognizerCatalogue(): Promise<RecognizerCatalogue> {
    return invoke<RecognizerCatalogue>("image_recognizer_catalogue");
  }

  async imageRecognizerInventory(
    engine: RecognitionEngine,
    modelId: string,
  ): Promise<RecognizerInventory> {
    return invoke<RecognizerInventory>("image_recognizer_inventory", {
      engine,
      modelId,
    });
  }

  async installLayoutDetector(): Promise<void> {
    return invoke("install_layout_detector");
  }


  async installImageRecognizer(
    engine: RecognitionEngine,
    modelId: string,
  ): Promise<void> {
    return invoke("install_image_recognizer", { engine, modelId });
  }

  async explainRelatedDocument(
    requestId: string,
    anchorPath: string,
    path: string,
  ): Promise<void> {
    return invoke("explain_related_document", { requestId, anchorPath, path });
  }

  async summarizeDocument(requestId: string, path: string): Promise<void> {
    return invoke("summarize_document", { requestId, path });
  }

  async summarizeSearchResults(
    requestId: string,
    input: SearchResultsSummaryInput,
  ): Promise<void> {
    return invoke("summarize_search_results", { requestId, input });
  }

  async requestCompletion(completionId: string, request: CompletionRequest): Promise<void> {
    await invoke("request_completion", { completionId, request });
  }

  async cancelGenerationStream(requestId: string): Promise<void> {
    await invoke("cancel_generation_stream", { requestId });
  }

  async cancelCompletion(completionId: string): Promise<void> {
    await invoke("cancel_completion", { completionId });
  }

  async completionFeedback(
    completionId: string,
    feedback: CompletionFeedback,
  ): Promise<void> {
    await invoke("completion_feedback", { completionId, feedback });
  }

  async getSessionSteering(): Promise<SessionSteering> {
    return invoke<SessionSteering>("get_session_steering");
  }

  async resetSessionSteering(): Promise<void> {
    await invoke("reset_session_steering");
  }

  async saveDocument(path: string, text: string): Promise<void> {
    await invoke("save_document", { path, text });
  }

  async onCompletion(
    completionId: string,
    handler: (event: CompletionEvent) => void,
  ): Promise<() => void> {
    return listen<CompletionEvent>(`completion://${completionId}`, (event) => handler(event.payload));
  }

  async onBookmarkClusterLabelled(
    handler: (event: BookmarkClusterLabelled) => void,
  ): Promise<() => void> {
    return listen<BookmarkClusterLabelled>("bookmark-cluster-labelled", (e) =>
      handler(e.payload),
    );
  }

  async onDocumentClusterLabelled(
    handler: (event: BookmarkClusterLabelled) => void,
  ): Promise<() => void> {
    return listen<BookmarkClusterLabelled>("document-cluster-labelled", (event) =>
      handler(event.payload),
    );
  }

  async onDocumentClustersSort(
    handler: (event: DocumentClusterSortEvent) => void,
  ): Promise<() => void> {
    return listen<DocumentClusterSortEvent>("document-clusters-sort", (event) =>
      handler(event.payload),
    );
  }

  async onChunkTopicLabelled(
    handler: (event: ChunkTopicLabelled) => void,
  ): Promise<() => void> {
    return listen<ChunkTopicLabelled>("chunk-topic-labelled", (event) =>
      handler(event.payload),
    );
  }

  async onGenerationStream(
    handler: (event: GenerationStreamEvent) => void,
  ): Promise<() => void> {
    return listen<GenerationStreamEvent>("generation-stream", (e) => handler(e.payload));
  }

  async onGenerationProgress(
    handler: (progress: EmbedProgress) => void,
  ): Promise<() => void> {
    return listen<EmbedProgress>("generation-progress", (e) => handler(e.payload));
  }

  async onGenerationDone(handler: (done: GenerationDone) => void): Promise<() => void> {
    return listen<GenerationDone>("generation-done", (e) => handler(e.payload));
  }

  async onGenerationError(handler: (err: GenerationError) => void): Promise<() => void> {
    return listen<GenerationError>("generation-error", (e) => handler(e.payload));
  }

  async onImageAnalysisProgress(
    handler: (progress: EmbedProgress) => void,
  ): Promise<() => void> {
    return listen<EmbedProgress>("image-analysis-progress", (e) => handler(e.payload));
  }

  async onImageAnalysisDone(handler: () => void): Promise<() => void> {
    return listen("image-analysis-done", () => handler());
  }

  async onImageAnalysisError(handler: (err: GenerationError) => void): Promise<() => void> {
    return listen<GenerationError>("image-analysis-error", (e) => handler(e.payload));
  }

  async onEmbedProgress(
    handler: (progress: EmbedProgress) => void,
  ): Promise<() => void> {
    return listen<EmbedProgress>("embed-progress", (e) => handler(e.payload));
  }

  async onEmbedDone(handler: (done: EmbedDone) => void): Promise<() => void> {
    return listen<EmbedDone>("embed-done", (e) => handler(e.payload));
  }

  async onEmbedError(
    handler: (err: EmbedError) => void,
  ): Promise<() => void> {
    return listen<EmbedError>("embed-error", (e) => handler(e.payload));
  }

  async onManagerEvent(handler: (event: string) => void): Promise<() => void> {
    return listen<string>("manager-event", (e) => handler(e.payload));
  }

  async onReindexProgress(
    handler: (progress: ReindexProgress) => void,
  ): Promise<() => void> {
    return listen<ReindexProgress>("reindex-progress", (e) => handler(e.payload));
  }

  async onFileListChanged(
    handler: (event: FileListChanged) => void,
  ): Promise<() => void> {
    return listen<FileListChanged>("file-list-changed", (e) => handler(e.payload));
  }

  async onResearchStateUpdated(handler: () => void): Promise<() => void> {
    return listen("research-state-updated", () => handler());
  }

  async onIntegrationsUpdated(handler: () => void): Promise<() => void> {
    return listen("integrations-updated", () => handler());
  }

  async onRootsRelocated(handler: () => void): Promise<() => void> {
    return listen("roots-relocated", () => handler());
  }

  async onFileMetadataUpdated(
    handler: (updates: FileMetadataUpdate[]) => void,
  ): Promise<() => void> {
    return listen<FileMetadataUpdate[]>("file-metadata-updated", (e) => handler(e.payload));
  }
}

export class TauriSourceApi implements DesktopSourceApi {
  type = "desktop" as const;
  deletionKind = "trash" as const;

  async pickDirectory(): Promise<string | null> {
    return invoke<string | null>("pick_directory");
  }

  async importFiles(
    paths: string[],
    root: string,
    mode: "move" | "copy",
    folder?: string,
  ): Promise<string[]> {
    return invoke<string[]>("import_files", { paths, root, mode, folder });
  }

  async readClipboardFiles(): Promise<string[]> {
    return invoke<string[]>("read_clipboard_files");
  }

  async moveFile(path: string, targetRoot: string): Promise<string> {
    return invoke<string>("move_file", { path, targetRoot });
  }

  async tidyFolder(folder: string): Promise<TidyPlan> {
    return invoke<TidyPlan>("tidy_folder", { folder });
  }

  async listDirectories(path: string): Promise<string[]> {
    return invoke<string[]>("list_directories", { path });
  }

  async pathKinds(paths: string[]): Promise<PathKind[]> {
    return invoke<PathKind[]>("path_kinds", { paths });
  }

  async createDirectory(parent: string, name: string): Promise<string> {
    return invoke<string>("create_directory", { parent, name });
  }

  async deleteFile(path: string): Promise<void> {
    return invoke("trash_file", { path });
  }
}
