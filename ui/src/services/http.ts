import type { Defined, DefinitionProgress, DefinitionsDone, ListedDefinitions, TermPlace } from "../lib/definitions";
import { decodeComicPage } from "../lib/comicPage";
import type { PdfEditExport, PdfFontRequest, ResolvedPdfFont } from "@leonrjg/wilkes-reader";
import { editedCopyPath, fileNameOf } from "../lib/editedCopy";
import type { ImagePage } from "@leonrjg/wilkes-reader";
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
  CitationGraph,
  CitationGraphQuery,
  DocumentClusters,
  DocumentClusterSortEvent,
  ReadingOrder,
  ReadingOrderQuery,
  CitationLinks,
  CitationLinksQuery,
  NewBookmark,
  NewSavedWork,
  SavedWork,
  PreviewData,
  RelatedDocument,
  RelatedDocumentsQuery,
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
  BookmarkClusterLabelled,
  ChunkTopicLabelled,
  GeneratorDescriptor,
  GenerationStreamEvent,
  CompletionEvent,
  CompletionFeedback,
  CompletionRequest,
  SessionSteering,
  RecognitionEngine,
  RecognizerCatalogue,
  RecognizerInventory,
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
import type { SearchApi, WebSourceApi } from "./api";

async function responseError(response: Response, operation: string): Promise<Error> {
  let detail = "";
  try {
    const body = await response.json() as { error?: string };
    detail = body.error ?? "";
  } catch {
    // The status remains useful when a proxy returns a non-JSON error page.
  }
  return new Error(
    detail
      ? `${operation} failed: ${detail}`
      : `${operation} failed: ${response.status}`,
  );
}

export class HttpSearchApi implements SearchApi {
  private controllers = new Map<string, AbortController>();

  async getStartupStatus(): Promise<import("../lib/types").StartupStatus> {
    // Reaching the web application means the server completed startup. The
    // desktop shell has a distinct pre-runtime phase and supplies blockers
    // through its native command.
    return { blockers: [] };
  }

  async search(
    query: SearchQuery,
    onResult: (fm: FileMatches) => void,
    onComplete: (stats: SearchStats) => void,
  ): Promise<string> {
    const searchId = randomId();
    const controller = new AbortController();
    this.controllers.set(searchId, controller);

    this.streamSearch(controller.signal, query, onResult, onComplete)
      .catch((err) => {
        if (err.name !== "AbortError") console.error("Search stream error:", err);
      })
      .finally(() => this.controllers.delete(searchId));

    return searchId;
  }

  private async streamSearch(
    signal: AbortSignal,
    query: SearchQuery,
    onResult: (fm: FileMatches) => void,
    onComplete: (stats: SearchStats) => void,
  ): Promise<void> {
    const response = await fetch("/api/search", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(query),
      signal,
    });

    if (!response.ok || !response.body) {
      throw new Error(`Search request failed: ${response.status}`);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    let currentEvent = "";
    let currentData = "";

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";

      for (const line of lines) {
        if (line.startsWith("event: ")) {
          currentEvent = line.slice(7).trim();
        } else if (line.startsWith("data: ")) {
          currentData = line.slice(6).trim();
        } else if (line === "") {
          if (currentEvent === "result" && currentData) {
            onResult(JSON.parse(currentData) as FileMatches);
          } else if (currentEvent === "complete" && currentData) {
            onComplete(JSON.parse(currentData) as SearchStats);
          }
          currentEvent = "";
          currentData = "";
        }
      }
    }
  }

  async cancelSearch(searchId: string): Promise<void> {
    this.controllers.get(searchId)?.abort();
    this.controllers.delete(searchId);
  }

  async relatedDocuments(query: RelatedDocumentsQuery): Promise<RelatedDocument[]> {
    const res = await fetch("/api/related-documents", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(query),
    });
    if (!res.ok) throw new Error(`relatedDocuments failed: ${res.status}`);
    return res.json() as Promise<RelatedDocument[]>;
  }

  async citationLinks(query: CitationLinksQuery): Promise<CitationLinks> {
    const res = await fetch("/api/citation-links", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(query),
    });
    if (!res.ok) throw new Error(`citationLinks failed: ${res.status}`);
    return res.json() as Promise<CitationLinks>;
  }

  async citationGraph(query: CitationGraphQuery): Promise<CitationGraph> {
    const res = await fetch("/api/citation-graph", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(query),
    });
    if (!res.ok) throw await responseError(res, "citationGraph");
    return res.json() as Promise<CitationGraph>;
  }

  async readingOrder(query: ReadingOrderQuery): Promise<ReadingOrder> {
    const res = await fetch("/api/reading-order", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(query),
    });
    if (!res.ok) throw await responseError(res, "readingOrder");
    return res.json() as Promise<ReadingOrder>;
  }

  async documentClusters(query: { root: string }): Promise<DocumentClusters> {
    const res = await fetch("/api/document-clusters", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(query),
    });
    if (!res.ok) throw await responseError(res, "documentClusters");
    return res.json() as Promise<DocumentClusters>;
  }

  async fetchMissingCitations(query: CitationGraphQuery): Promise<number> {
    const res = await fetch("/api/citation-graph/fetch-missing", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(query),
    });
    if (!res.ok) throw await responseError(res, "fetchMissingCitations");
    const body = (await res.json()) as { queued: number };
    return body.queued;
  }

  async clusterBookmarks(query: BookmarkClustersQuery): Promise<BookmarkClustersResult> {
    const res = await fetch("/api/bookmarks/clusters", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(query),
    });
    if (!res.ok) throw new Error(`clusterBookmarks failed: ${res.status}`);
    return res.json() as Promise<BookmarkClustersResult>;
  }

  async chunkTopics(requestId: string, query: ChunkTopicsQuery): Promise<ChunkTopicsResult> {
    const controller = new AbortController();
    this.controllers.set(requestId, controller);
    try {
      const res = await fetch("/api/topics/chunks", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ request_id: requestId, query }),
        signal: controller.signal,
      });
      if (!res.ok) throw new Error(`chunkTopics failed: ${res.status}`);
      return res.json() as Promise<ChunkTopicsResult>;
    } finally {
      this.controllers.delete(requestId);
    }
  }

  async cancelChunkTopics(requestId: string): Promise<void> {
    this.controllers.get(requestId)?.abort();
    this.controllers.delete(requestId);
    const res = await fetch(`/api/topics/chunks/${encodeURIComponent(requestId)}`, {
      method: "DELETE",
    });
    if (!res.ok) throw new Error(`cancelChunkTopics failed: ${res.status}`);
  }

  async preview(matchRef: MatchRef): Promise<PreviewData> {
    const res = await fetch("/api/preview", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(matchRef),
    });
    if (!res.ok) throw new Error(`Preview failed: ${res.status}`);
    return res.json() as Promise<PreviewData>;
  }

  async getSettings(): Promise<Settings> {
    const res = await fetch("/api/settings");
    if (!res.ok) throw new Error(`getSettings failed: ${res.status}`);
    return res.json() as Promise<Settings>;
  }

  async updateSettings(patch: Partial<Settings>): Promise<Settings> {
    const res = await fetch("/api/settings", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    });
    if (!res.ok) throw new Error(`updateSettings failed: ${res.status}`);
    return res.json() as Promise<Settings>;
  }

  async listWorkspaces(): Promise<import("../lib/types").WorkspaceState> {
    const res = await fetch("/api/workspaces");
    if (!res.ok) throw new Error(`listWorkspaces failed: ${res.status}`);
    return res.json();
  }

  async createWorkspace(name: string): Promise<import("../lib/types").WorkspaceSummary> {
    const res = await fetch("/api/workspaces", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
    });
    if (!res.ok) throw new Error(`createWorkspace failed: ${res.status}`);
    return res.json();
  }

  async renameWorkspace(workspaceId: string, name: string): Promise<import("../lib/types").WorkspaceSummary> {
    const res = await fetch(`/api/workspaces/${encodeURIComponent(workspaceId)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
    });
    if (!res.ok) throw new Error(`renameWorkspace failed: ${res.status}`);
    return res.json();
  }

  async switchWorkspace(workspaceId: string): Promise<import("../lib/types").WorkspaceState> {
    const res = await fetch(`/api/workspaces/${encodeURIComponent(workspaceId)}/activate`, {
      method: "POST",
    });
    if (!res.ok) throw new Error(`switchWorkspace failed: ${res.status}`);
    return res.json();
  }

  async deleteWorkspace(workspaceId: string): Promise<import("../lib/types").WorkspaceState> {
    const res = await fetch(`/api/workspaces/${encodeURIComponent(workspaceId)}`, {
      method: "DELETE",
    });
    if (!res.ok) throw new Error(`deleteWorkspace failed: ${res.status}`);
    return res.json();
  }

  async listBookmarks(): Promise<Bookmark[]> {
    const res = await fetch("/api/bookmarks");
    if (!res.ok) throw new Error(`listBookmarks failed: ${res.status}`);
    return res.json() as Promise<Bookmark[]>;
  }

  async addBookmark(bookmark: NewBookmark): Promise<Bookmark> {
    const res = await fetch("/api/bookmarks", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(bookmark),
    });
    if (!res.ok) throw new Error(`addBookmark failed: ${res.status}`);
    return res.json() as Promise<Bookmark>;
  }

  async removeBookmark(id: string): Promise<void> {
    const res = await fetch(`/api/bookmarks/${encodeURIComponent(id)}`, { method: "DELETE" });
    if (!res.ok && res.status !== 204) throw new Error(`removeBookmark failed: ${res.status}`);
  }

  async updateBookmarkNote(id: string, note: string | null): Promise<Bookmark> {
    const res = await fetch(`/api/bookmarks/${encodeURIComponent(id)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ note }),
    });
    if (!res.ok) throw new Error(`updateBookmarkNote failed: ${res.status}`);
    return res.json() as Promise<Bookmark>;
  }

  async listSavedWorks(): Promise<SavedWork[]> {
    const res = await fetch("/api/saved-works");
    if (!res.ok) throw new Error(`listSavedWorks failed: ${res.status}`);
    return res.json() as Promise<SavedWork[]>;
  }

  async saveWork(work: NewSavedWork): Promise<SavedWork> {
    const res = await fetch("/api/saved-works", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(work),
    });
    if (!res.ok) throw new Error(`saveWork failed: ${res.status}`);
    return res.json() as Promise<SavedWork>;
  }

  async removeSavedWork(id: string): Promise<void> {
    const res = await fetch(`/api/saved-works/${encodeURIComponent(id)}`, { method: "DELETE" });
    if (!res.ok && res.status !== 204) throw new Error(`removeSavedWork failed: ${res.status}`);
  }

  async updateSavedWorkNote(id: string, note: string | null): Promise<SavedWork> {
    const res = await fetch(`/api/saved-works/${encodeURIComponent(id)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ note }),
    });
    if (!res.ok) throw new Error(`updateSavedWorkNote failed: ${res.status}`);
    return res.json() as Promise<SavedWork>;
  }

  async markSavedWorkAcquired(
    provider: string,
    work: LiteratureSearchResult,
    path: string,
  ): Promise<SavedWork | null> {
    const res = await fetch("/api/saved-works/acquired", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ provider, work, path }),
    });
    if (!res.ok) throw new Error(`markSavedWorkAcquired failed: ${res.status}`);
    return res.json() as Promise<SavedWork | null>;
  }

  async listFiles(root: string, collectionId?: string | null, tagIds: string[] = [], collectionExpression?: string | null): Promise<FileListResponse> {
    const query = new URLSearchParams({ root });
    if (collectionId) query.set("collection_id", collectionId);
    if (tagIds.length) query.set("tag_ids", tagIds.join(","));
    if (collectionExpression) query.set("collection_expression", collectionExpression);
    const res = await fetch(`/api/files?${query.toString()}`);
    if (!res.ok) throw new Error(`listFiles failed: ${res.status}`);
    return res.json() as Promise<FileListResponse>;
  }

  async listTags(): Promise<Tag[]> { return this.json<Tag[]>("/api/tags"); }
  async createTag(tag: NewTag): Promise<Tag> { return this.json<Tag>("/api/tags", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(tag) }); }
  async updateTag(id: string, tag: NewTag): Promise<Tag> { return this.json<Tag>(`/api/tags/${encodeURIComponent(id)}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(tag) }); }
  async deleteTag(id: string): Promise<void> { await this.ok(`/api/tags/${encodeURIComponent(id)}`, { method: "DELETE" }); }
  async updateDocumentTags(update: DocumentTagUpdate): Promise<void> { await this.ok("/api/documents/tags", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(update) }); }
  async listSmartCollections(): Promise<SmartCollection[]> { return this.json<SmartCollection[]>("/api/smart-collections"); }
  async createSmartCollection(collection: NewSmartCollection): Promise<SmartCollection> { return this.json<SmartCollection>("/api/smart-collections", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(collection) }); }
  async updateSmartCollection(id: string, collection: NewSmartCollection): Promise<SmartCollection> { return this.json<SmartCollection>(`/api/smart-collections/${encodeURIComponent(id)}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(collection) }); }
  async deleteSmartCollection(id: string): Promise<void> { await this.ok(`/api/smart-collections/${encodeURIComponent(id)}`, { method: "DELETE" }); }
  async validateSmartCollection(expression: string): Promise<CollectionValidation> { return this.json<CollectionValidation>("/api/smart-collections/validate", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ expression }) }); }
  async listSearchLog(limit = 100): Promise<SearchLogEntry[]> { return this.json<SearchLogEntry[]>(`/api/search-log?limit=${limit}`); }
  async deleteSearchLog(id: string): Promise<void> { await this.ok(`/api/search-log/${encodeURIComponent(id)}`, { method: "DELETE" }); }
  async clearSearchLog(): Promise<void> { await this.ok("/api/search-log", { method: "DELETE" }); }

  private async json<T>(url: string, init?: RequestInit): Promise<T> {
    const response = await fetch(url, init);
    if (!response.ok) throw new Error(`${url} failed: ${response.status}`);
    return response.json() as Promise<T>;
  }

  private async ok(url: string, init?: RequestInit): Promise<void> {
    const response = await fetch(url, init);
    if (!response.ok) throw new Error(`${url} failed: ${response.status}`);
  }

  async openFile(path: string): Promise<PreviewData> {
    const res = await fetch("/api/file", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path }),
    });
    if (!res.ok) throw new Error(`openFile failed: ${res.status}`);
    return res.json() as Promise<PreviewData>;
  }

  async renameFile(path: string, newName: string): Promise<string> {
    const res = await fetch("/api/file/rename", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path, new_name: newName }),
    });
    if (!res.ok) throw new Error(`renameFile failed: ${res.status}`);
    return res.json() as Promise<string>;
  }

  async getFileMetadata(path: string): Promise<DocumentMetadata> {
    const res = await fetch("/api/file/metadata", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path }),
    });
    if (!res.ok) throw new Error(`getFileMetadata failed: ${res.status}`);
    return res.json() as Promise<DocumentMetadata>;
  }

  async resolveFileMetadata(path: string): Promise<DocumentMetadata> {
    const res = await fetch("/api/file/metadata/resolve", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path }),
    });
    if (!res.ok) throw new Error(`resolveFileMetadata failed: ${res.status}`);
    return res.json() as Promise<DocumentMetadata>;
  }

  async refreshFileMetadata(path?: string): Promise<void> {
    const init: RequestInit = path
      ? {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ path }),
        }
      : { method: "POST" };
    const res = await fetch("/api/file/metadata/refresh", init);
    if (!res.ok) throw new Error(`refreshFileMetadata failed: ${res.status}`);
  }

  async zoteroStatus(): Promise<IntegrationStatus> {
    const res = await fetch("/api/integrations/zotero/status");
    if (!res.ok) throw new Error(`zoteroStatus failed: ${res.status}`);
    return res.json() as Promise<IntegrationStatus>;
  }

  async zoteroAddItem(path: string): Promise<AddOutcome> {
    const res = await fetch("/api/integrations/zotero/add", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path }),
    });
    if (!res.ok) throw new Error(`zoteroAddItem failed: ${res.status}`);
    return res.json() as Promise<AddOutcome>;
  }

  async zoteroGenerateCitation(path: string): Promise<CitationResult> {
    const res = await fetch("/api/integrations/zotero/citation", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path }),
    });
    if (!res.ok) throw new Error(`zoteroGenerateCitation failed: ${res.status}`);
    return res.json() as Promise<CitationResult>;
  }

  async customIntegrationSummary(manifest: string): Promise<ManifestSummary> {
    const res = await fetch("/api/integrations/custom/summary", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ manifest }),
    });
    if (!res.ok) throw new Error(`customIntegrationSummary failed: ${res.status}`);
    return res.json() as Promise<ManifestSummary>;
  }

  async customIntegrationAuthoringPrompt(): Promise<string> {
    const res = await fetch("/api/integrations/custom/authoring-prompt");
    if (!res.ok) {
      throw new Error(`customIntegrationAuthoringPrompt failed: ${res.status}`);
    }
    return res.text();
  }

  async customIntegrationProbe(
    manifest: string,
    secrets: Record<string, string>,
    query: string,
  ): Promise<ProbeReport> {
    const res = await fetch("/api/integrations/custom/probe", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ manifest, secrets, query }),
    });
    if (!res.ok) throw new Error(`customIntegrationProbe failed: ${res.status}`);
    return res.json() as Promise<ProbeReport>;
  }

  resolveAssetUrl(path: string): string {
    return `/asset?path=${encodeURIComponent(path)}`;
  }

  async comicPage(path: string, page: number, signal: AbortSignal): Promise<ImagePage> {
    const res = await fetch(`/api/comic/page?path=${encodeURIComponent(path)}&page=${page}`, { signal });
    if (!res.ok) throw new Error(`Could not load comic page: ${res.status}`);
    return decodeComicPage(await res.arrayBuffer());
  }

  async fileCover(path: string, maxEdge: number, signal: AbortSignal): Promise<ArrayBuffer> {
    const res = await fetch(`/api/file/cover?path=${encodeURIComponent(path)}&max_edge=${maxEdge}`, { signal });
    if (!res.ok) throw new Error(`fileCover failed: ${res.status}`);
    return res.arrayBuffer();
  }

  async resolvePdfFont(font: PdfFontRequest): Promise<ResolvedPdfFont> {
    const res = await fetch("/api/pdf-edit/font", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(font),
    });
    if (!res.ok) throw new Error(`resolvePdfFont failed: ${res.status}`);
    const { id } = (await res.json()) as { id: string };
    const bytes = await fetch(`/api/pdf-edit/font-bytes?id=${encodeURIComponent(id)}`);
    if (!bytes.ok) throw new Error(`resolvePdfFont failed: ${bytes.status}`);
    return { id, data: await bytes.arrayBuffer() };
  }

  async savePdfEdits(source: string, edits: PdfEditExport): Promise<string | null> {
    const res = await fetch("/api/pdf-edit/export", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ source, export: edits }),
    });
    if (!res.ok) throw await responseError(res, "savePdfEdits");
    // A browser has no path on the server to save to: the copy is handed to
    // it as a download, and where that lands is the browser's business.
    const name = fileNameOf(editedCopyPath(source));
    const url = URL.createObjectURL(await res.blob());
    const link = document.createElement("a");
    link.href = url;
    link.download = name;
    link.click();
    URL.revokeObjectURL(url);
    return name;
  }

  async surrogateBytes(path: string): Promise<ArrayBuffer> {
    const res = await fetch(`/api/surrogate?path=${encodeURIComponent(path)}`);
    if (!res.ok) throw new Error(`surrogateBytes failed: ${res.status}`);
    return res.arrayBuffer();
  }

  async isSemanticReady(): Promise<boolean> {
    const res = await fetch("/api/embed/ready");
    if (!res.ok) throw new Error(`isSemanticReady failed: ${res.status}`);
    return res.json() as Promise<boolean>;
  }

  async getHttpCalls(): Promise<HttpCall[]> {
    const res = await fetch("/api/http-requests");
    if (!res.ok) throw new Error(`getHttpCalls failed: ${res.status}`);
    return res.json();
  }

  async clearHttpCalls(): Promise<void> {
    const res = await fetch("/api/http-requests", { method: "DELETE" });
    if (!res.ok) throw new Error(`clearHttpCalls failed: ${res.status}`);
  }

  async getLogs(): Promise<string[]> {
    const res = await fetch("/api/logs");
    if (!res.ok) throw new Error(`getLogs failed: ${res.status}`);
    return res.json() as Promise<string[]>;
  }

  async clearLogs(): Promise<void> {
    const res = await fetch("/api/logs", { method: "DELETE" });
    if (!res.ok && res.status !== 204) throw new Error(`clearLogs failed: ${res.status}`);
  }

  async getPythonEnvs(): Promise<import("../lib/types").PythonEnvInventory> {
    const res = await fetch("/api/worker/python-envs");
    if (!res.ok) throw await responseError(res, "getPythonEnvs");
    return res.json() as Promise<import("../lib/types").PythonEnvInventory>;
  }

  async removePythonEnvs(ids: string[]): Promise<void> {
    const res = await fetch("/api/worker/python-envs/remove", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ids }),
    });
    if (!res.ok) throw await responseError(res, "removePythonEnvs");
  }

  async removeCustomModel(engine: import("../lib/types").EmbeddingEngine, modelId: string): Promise<void> {
    const res = await fetch("/api/models/custom/remove", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ engine, model_id: modelId }),
    });
    if (!res.ok) throw await responseError(res, "removeCustomModel");
  }

  async getDataPaths(): Promise<any> {
    const res = await fetch("/api/data/paths");
    if (!res.ok) throw new Error(`getDataPaths failed: ${res.status}`);
    return res.json();
  }

  async openPath(path: string): Promise<void> {
    if (path.startsWith("http://") || path.startsWith("https://")) {
      window.open(path, "_blank", "noopener,noreferrer");
    }
    // Opening local filesystem paths in the OS's file manager is not possible in browser mode.
    // No endpoint exists for this in the server, so we just return.
    return;
  }

  async revealPath(_path: string): Promise<void> {
    // Revealing local filesystem paths in the OS's file manager is not possible in browser mode.
    return;
  }

  async writeClipboard(text: string): Promise<void> {
    if (!navigator.clipboard?.writeText) {
      throw new Error("Clipboard API unavailable");
    }
    await navigator.clipboard.writeText(text);
  }

  // ── Worker Management ────────────────────────────────────────────────────────

  async getWorkerStatus(): Promise<import("../lib/types").WorkerStatus> {
    const res = await fetch("/api/worker/status");
    if (!res.ok) throw new Error(`getWorkerStatus failed: ${res.status}`);
    return res.json() as Promise<import("../lib/types").WorkerStatus>;
  }

  async getWorkerStatuses(): Promise<import("../lib/types").WorkerStatus[]> {
    const res = await fetch("/api/worker/statuses");
    if (!res.ok) throw new Error(`getWorkerStatuses failed: ${res.status}`);
    return res.json() as Promise<import("../lib/types").WorkerStatus[]>;
  }

  async killWorker(): Promise<void> {
    const res = await fetch("/api/worker/kill", { method: "POST" });
    if (!res.ok && res.status !== 204) throw new Error(`killWorker failed: ${res.status}`);
  }

  async setWorkerTimeout(secs: number): Promise<void> {
    const res = await fetch("/api/worker/timeout", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ secs }),
    });
    if (!res.ok && res.status !== 204) throw new Error(`setWorkerTimeout failed: ${res.status}`);
  }

  // ── Semantic / embed commands ──────────────────────────────────────────────

  async getEmbedderCapabilities(): Promise<EmbedderCapabilityManifest> {
    const res = await fetch("/api/embed/capabilities");
    if (!res.ok) throw new Error(`getEmbedderCapabilities failed: ${res.status}`);
    return res.json() as Promise<EmbedderCapabilityManifest>;
  }

  async getModelSize(engine: EmbeddingEngine, modelId: string): Promise<number> {
    const res = await fetch(`/api/embed/model-size?engine=${encodeURIComponent(engine)}&model_id=${encodeURIComponent(modelId)}`);
    if (!res.ok) throw new Error(`getModelSize failed: ${res.status}`);
    return res.json() as Promise<number>;
  }

  async searchCustomModels(engine: EmbeddingEngine, query: string): Promise<import("../lib/types").ModelSearchHit[]> {
    const res = await fetch(`/api/embed/model-search?engine=${encodeURIComponent(engine)}&query=${encodeURIComponent(query)}`);
    if (!res.ok) throw await responseError(res, "searchCustomModels");
    return res.json() as Promise<import("../lib/types").ModelSearchHit[]>;
  }

  async downloadModel(selected: SelectedEmbedder): Promise<void> {
    const res = await fetch("/api/embed/download", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ selected }),
    });
    if (!res.ok && res.status !== 202) throw new Error(`downloadModel failed: ${res.status}`);
  }

  async buildIndex(root: string, selected: SelectedEmbedder): Promise<void> {
    const res = await fetch("/api/embed/build", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ root, selected }),
    });
    if (!res.ok && res.status !== 202) throw new Error(`buildIndex failed: ${res.status}`);
  }

  async indexActivity(root: string): Promise<import("../lib/types").IndexActivity> {
    const res = await fetch(`/api/embed/activity?root=${encodeURIComponent(root)}`);
    if (!res.ok) throw new Error(`indexActivity failed: ${res.status}`);
    return res.json();
  }

  async continueIndexJob(root: string, selected: SelectedEmbedder): Promise<void> {
    const res = await fetch("/api/embed/continue", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ root, selected }),
    });
    if (!res.ok && res.status !== 202) throw new Error(`continueIndexJob failed: ${res.status}`);
  }

  async retryFailedDocuments(root: string, selected: SelectedEmbedder): Promise<void> {
    const res = await fetch("/api/embed/retry-failed", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ root, selected }),
    });
    if (!res.ok && res.status !== 202)
      throw new Error(`retryFailedDocuments failed: ${res.status}`);
  }

  async indexMissingDocuments(root: string, selected: SelectedEmbedder): Promise<void> {
    const res = await fetch("/api/embed/index-missing", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ root, selected }),
    });
    if (!res.ok && res.status !== 202)
      throw new Error(`indexMissingDocuments failed: ${res.status}`);
  }

  async cancelEmbed(): Promise<void> {
    const res = await fetch("/api/embed/cancel", { method: "DELETE" });
    if (!res.ok && res.status !== 204) throw new Error(`cancelEmbed failed: ${res.status}`);
  }

  async getIndexStatus(root?: string): Promise<IndexStatus | null> {
    const query = root ? `?root=${encodeURIComponent(root)}` : "";
    const res = await fetch(`/api/embed/status${query}`);
    if (!res.ok) throw new Error(`getIndexStatus failed: ${res.status}`);
    return res.json() as Promise<IndexStatus | null>;
  }

  async indexCoverage(roots: string[]): Promise<RootCoverage[]> {
    const res = await fetch("/api/embed/coverage", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ roots }),
    });
    if (!res.ok) throw new Error(`indexCoverage failed: ${res.status}`);
    return res.json() as Promise<RootCoverage[]>;
  }

  async deleteIndex(root?: string): Promise<void> {
    const query = root ? `?root=${encodeURIComponent(root)}` : "";
    const res = await fetch(`/api/embed/index${query}`, { method: "DELETE" });
    if (!res.ok && res.status !== 204) throw new Error(`deleteIndex failed: ${res.status}`);
  }

  // Every server-pushed app event shares one EventSource. A refcount opens the
  // connection for the first subscriber and closes it after the last.
  private eventSource: EventSource | null = null;
  private eventSourceRefs = 0;

  private acquireEventSource(): EventSource {
    if (!this.eventSource) {
      this.eventSource = new EventSource("/api/events");
    }
    this.eventSourceRefs++;
    return this.eventSource;
  }

  private releaseEventSource(eventName: string, listener: (e: any) => void): void {
    if (this.eventSource) {
      this.eventSource.removeEventListener(eventName, listener);
    }
    this.eventSourceRefs--;
    if (this.eventSourceRefs <= 0) {
      this.eventSource?.close();
      this.eventSource = null;
      this.eventSourceRefs = 0;
    }
  }

  async onGenerationProgress(handler: (p: EmbedProgress) => void): Promise<() => void> {
    const es = this.acquireEventSource();
    const listener = (e: any) => handler(JSON.parse(e.data));
    es.addEventListener("generation-progress", listener);
    return () => this.releaseEventSource("generation-progress", listener);
  }

  async onGenerationDone(handler: (d: GenerationDone) => void): Promise<() => void> {
    const es = this.acquireEventSource();
    const listener = (e: any) => handler(JSON.parse(e.data));
    es.addEventListener("generation-done", listener);
    return () => this.releaseEventSource("generation-done", listener);
  }

  async onGenerationError(handler: (e: GenerationError) => void): Promise<() => void> {
    const es = this.acquireEventSource();
    const listener = (e: any) => handler(JSON.parse(e.data));
    es.addEventListener("generation-error", listener);
    return () => this.releaseEventSource("generation-error", listener);
  }

  async onImageAnalysisProgress(handler: (p: EmbedProgress) => void): Promise<() => void> {
    const es = this.acquireEventSource();
    const listener = (e: any) => handler(JSON.parse(e.data));
    es.addEventListener("image-analysis-progress", listener);
    return () => this.releaseEventSource("image-analysis-progress", listener);
  }

  async onImageAnalysisDone(handler: () => void): Promise<() => void> {
    const es = this.acquireEventSource();
    const listener = () => handler();
    es.addEventListener("image-analysis-done", listener);
    return () => this.releaseEventSource("image-analysis-done", listener);
  }

  async onImageAnalysisError(handler: (e: GenerationError) => void): Promise<() => void> {
    const es = this.acquireEventSource();
    const listener = (e: any) => handler(JSON.parse(e.data));
    es.addEventListener("image-analysis-error", listener);
    return () => this.releaseEventSource("image-analysis-error", listener);
  }

  async onEmbedProgress(handler: (p: EmbedProgress) => void): Promise<() => void> {
    const es = this.acquireEventSource();
    const listener = (e: any) => handler(JSON.parse(e.data));
    es.addEventListener("embed-progress", listener);
    return () => this.releaseEventSource("embed-progress", listener);
  }

  async onEmbedDone(handler: (d: EmbedDone) => void): Promise<() => void> {
    const es = this.acquireEventSource();
    const listener = (e: any) => handler(JSON.parse(e.data));
    es.addEventListener("embed-done", listener);
    return () => this.releaseEventSource("embed-done", listener);
  }

  async onEmbedError(handler: (e: EmbedError) => void): Promise<() => void> {
    const es = this.acquireEventSource();
    const listener = (e: any) => handler(JSON.parse(e.data));
    es.addEventListener("embed-error", listener);
    return () => this.releaseEventSource("embed-error", listener);
  }

  async onManagerEvent(handler: (event: string) => void): Promise<() => void> {
    const es = this.acquireEventSource();
    const listener = (e: any) => handler(JSON.parse(e.data));
    es.addEventListener("manager-event", listener);
    return () => this.releaseEventSource("manager-event", listener);
  }

  async onReindexProgress(handler: (p: ReindexProgress) => void): Promise<() => void> {
    const es = this.acquireEventSource();
    const listener = (e: any) => handler(JSON.parse(e.data));
    es.addEventListener("reindex-progress", listener);
    return () => this.releaseEventSource("reindex-progress", listener);
  }

  async onFileListChanged(
    handler: (event: FileListChanged) => void,
  ): Promise<() => void> {
    const es = this.acquireEventSource();
    const listener = (e: any) => handler(JSON.parse(e.data));
    es.addEventListener("file-list-changed", listener);
    return () => this.releaseEventSource("file-list-changed", listener);
  }

  async onResearchStateUpdated(handler: () => void): Promise<() => void> {
    const es = this.acquireEventSource();
    const listener = () => handler();
    es.addEventListener("research-state-updated", listener);
    return () => this.releaseEventSource("research-state-updated", listener);
  }

  async onIntegrationsUpdated(handler: () => void): Promise<() => void> {
    const es = this.acquireEventSource();
    const listener = () => handler();
    es.addEventListener("integrations-updated", listener);
    return () => this.releaseEventSource("integrations-updated", listener);
  }

  async onRootsRelocated(handler: () => void): Promise<() => void> {
    const es = this.acquireEventSource();
    const listener = () => handler();
    es.addEventListener("roots-relocated", listener);
    return () => this.releaseEventSource("roots-relocated", listener);
  }

  async onFileMetadataUpdated(
    handler: (updates: FileMetadataUpdate[]) => void,
  ): Promise<() => void> {
    const es = this.acquireEventSource();
    const listener = (e: any) => handler(JSON.parse(e.data));
    es.addEventListener("file-metadata-updated", listener);
    return () => this.releaseEventSource("file-metadata-updated", listener);
  }

  // ── Generation commands ────────────────────────────────────────────────────

  async isGenerationReady(): Promise<boolean> {
    const res = await fetch("/api/generation/ready");
    if (!res.ok) throw new Error(`isGenerationReady failed: ${res.status}`);
    return res.json() as Promise<boolean>;
  }

  async listGenerationModels(): Promise<GeneratorDescriptor[]> {
    const res = await fetch("/api/generation/models");
    if (!res.ok) throw await responseError(res, "listGenerationModels");
    return res.json() as Promise<GeneratorDescriptor[]>;
  }

  async getGenerationModelSize(modelId: string): Promise<number> {
    const res = await fetch(
      `/api/generation/models/size?model_id=${encodeURIComponent(modelId)}`,
    );
    if (!res.ok) throw await responseError(res, "getGenerationModelSize");
    return res.json() as Promise<number>;
  }

  async loadGenerationModel(): Promise<boolean> {
    const res = await fetch("/api/generation/load", { method: "POST" });
    if (!res.ok) throw await responseError(res, "loadGenerationModel");
    return res.json() as Promise<boolean>;
  }

  // ── Reader commands ────────────────────────────────────────────────────────

  async isReaderReady(): Promise<boolean> {
    const res = await fetch("/api/reader/ready");
    if (!res.ok) throw await responseError(res, "isReaderReady");
    return res.json() as Promise<boolean>;
  }

  async getReaderCatalogue(): Promise<ReaderCatalogue> {
    const res = await fetch("/api/reader/catalogue");
    if (!res.ok) throw await responseError(res, "getReaderCatalogue");
    return res.json() as Promise<ReaderCatalogue>;
  }

  async getReaderModelSize(modelId: string): Promise<number> {
    const res = await fetch(
      `/api/reader/models/size?model_id=${encodeURIComponent(modelId)}`,
    );
    if (!res.ok) throw await responseError(res, "getReaderModelSize");
    return res.json() as Promise<number>;
  }

  async loadReaderModel(): Promise<boolean> {
    const res = await fetch("/api/reader/load", { method: "POST" });
    if (!res.ok) throw await responseError(res, "loadReaderModel");
    return res.json() as Promise<boolean>;
  }

  async onReaderProgress(handler: (event: EmbedProgress) => void): Promise<() => void> {
    const es = this.acquireEventSource();
    const listener = (e: any) => handler(JSON.parse(e.data));
    es.addEventListener("reader-progress", listener);
    return () => this.releaseEventSource("reader-progress", listener);
  }

  async onReaderDone(handler: (event: GenerationDone) => void): Promise<() => void> {
    const es = this.acquireEventSource();
    const listener = (e: any) => handler(JSON.parse(e.data));
    es.addEventListener("reader-done", listener);
    return () => this.releaseEventSource("reader-done", listener);
  }

  async onReaderError(handler: (event: GenerationError) => void): Promise<() => void> {
    const es = this.acquireEventSource();
    const listener = (e: any) => handler(JSON.parse(e.data));
    es.addEventListener("reader-error", listener);
    return () => this.releaseEventSource("reader-error", listener);
  }

  // ── LOVM commands ──────────────────────────────────────────────────────────

  /** Every LOVM command is a POST of its arguments, answered with JSON or,
   *  when there is nothing to say, 204. */
  private async lovm(command: string, body: Record<string, unknown> = {}): Promise<Response> {
    const res = await fetch(`/api/lovm/${command}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw await responseError(res, `lovm ${command}`);
    return res;
  }

  async lovmStatus(): Promise<LovmStatus> {
    const res = await this.lovm("status");
    return res.json() as Promise<LovmStatus>;
  }

  async lovmOpen(path: string, text: string): Promise<OpenedSession> {
    const res = await this.lovm("open", { path, text });
    return res.json() as Promise<OpenedSession>;
  }

  async lovmEdit(path: string, text: string, cursor: number, revision: number): Promise<void> {
    await this.lovm("edit", { path, text, cursor, revision });
  }

  async lovmClose(path: string): Promise<void> {
    await this.lovm("close", { path });
  }

  async lovmRunIdle(path: string): Promise<void> {
    await this.lovm("run_idle", { path });
  }

  async lovmLens(path: string, lens: Lens): Promise<LensSpan[] | null> {
    const res = await this.lovm("lens", { path, lens });
    return res.json() as Promise<LensSpan[] | null>;
  }

  async lovmSetBrief(path: string, brief: Brief): Promise<void> {
    await this.lovm("set_brief", { path, brief });
  }

  async lovmDismiss(path: string, sentence: number, badge: Badge, decision: string | null, reason: string): Promise<void> {
    await this.lovm("dismiss", { path, sentence, badge, decision, reason });
  }

  async lovmRestore(path: string, sentence: number, badge: Badge, decision: string | null): Promise<void> {
    await this.lovm("restore", { path, sentence, badge, decision });
  }

  async lovmSaveDraft(path: string, name: string): Promise<Draft> {
    const res = await this.lovm("save_draft", { path, name });
    return res.json() as Promise<Draft>;
  }

  async lovmDeleteDraft(path: string, draftId: string): Promise<void> {
    await this.lovm("delete_draft", { path, draft_id: draftId });
  }

  async lovmCompareDraft(path: string, draftId: string): Promise<DraftComparison> {
    const res = await this.lovm("compare_draft", { path, draft_id: draftId });
    return res.json() as Promise<DraftComparison>;
  }

  async lovmExplain(requestId: string, path: string, eventId: string): Promise<void> {
    await this.lovm("explain", { request_id: requestId, path, event_id: eventId });
  }

  async lovmRemark(requestId: string, path: string, sentence: number): Promise<void> {
    await this.lovm("remark", { request_id: requestId, path, sentence });
  }

  async lovmRetry(requestId: string, path: string, sentence: number): Promise<void> {
    await this.lovm("retry", { request_id: requestId, path, sentence });
  }

  async lovmDecisions(): Promise<ListedDecision[]> {
    const res = await this.lovm("decisions");
    return res.json() as Promise<ListedDecision[]>;
  }

  async lovmCheckDecision(decision: Decision): Promise<void> {
    await this.lovm("check_decision", { decision });
  }

  async lovmTryDecision(path: string, decision: Decision): Promise<TriedDecision[]> {
    const res = await this.lovm("try_decision", { path, decision });
    return res.json() as Promise<TriedDecision[]>;
  }

  async lovmCancelTry(): Promise<void> {
    await this.lovm("cancel_try");
  }

  async lovmSignals(): Promise<SignalReport> {
    const res = await this.lovm("signals");
    return res.json() as Promise<SignalReport>;
  }

  async lovmValidate(): Promise<void> {
    await this.lovm("validate");
  }

  async lovmCancelValidation(): Promise<void> {
    await this.lovm("cancel_validation");
  }

  async onLovmAnalysis(handler: (event: Analysis) => void): Promise<() => void> {
    const es = this.acquireEventSource();
    const listener = (e: any) => handler(JSON.parse(e.data));
    es.addEventListener("lovm-analysis", listener);
    return () => this.releaseEventSource("lovm-analysis", listener);
  }

  async onLovmValidation(handler: (event: ValidationProgress) => void): Promise<() => void> {
    const es = this.acquireEventSource();
    const listener = (e: any) => handler(JSON.parse(e.data));
    es.addEventListener("lovm-validation", listener);
    return () => this.releaseEventSource("lovm-validation", listener);
  }

  async literatureProviders(): Promise<LiteratureProviderInfo[]> {
    const res = await fetch("/api/literature/providers");
    if (!res.ok) throw await responseError(res, "literatureProviders");
    return res.json() as Promise<LiteratureProviderInfo[]>;
  }

  async literatureSearch(
    query: string,
    limit?: number,
    providers?: string[],
    page?: number,
  ): Promise<LiteratureSearchResponse> {
    // The route refuses unknown fields, so an absent filter is omitted rather
    // than sent as null.
    const body: Record<string, unknown> = { query };
    if (limit !== undefined) body.limit = limit;
    if (providers !== undefined) body.providers = providers;
    if (page !== undefined) body.page = page;
    const res = await fetch("/api/literature/search", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw await responseError(res, "literatureSearch");
    return res.json() as Promise<LiteratureSearchResponse>;
  }

  async literatureBrowse(
    provider: string,
    request: BrowseRequest,
  ): Promise<LiteratureProviderAnswer> {
    const res = await fetch("/api/literature/browse", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ provider, request }),
    });
    if (!res.ok) throw await responseError(res, "literatureBrowse");
    return res.json() as Promise<LiteratureProviderAnswer>;
  }

  async feedsList(): Promise<Feed[]> {
    const res = await fetch("/api/feeds");
    if (!res.ok) throw await responseError(res, "feedsList");
    return res.json() as Promise<Feed[]>;
  }

  async feedDiscover(address: string): Promise<OfferedFeed[]> {
    const res = await fetch("/api/feeds/discover", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ address }),
    });
    if (!res.ok) throw await responseError(res, "feedDiscover");
    return res.json() as Promise<OfferedFeed[]>;
  }

  async feedAdd(feed: NewFeed): Promise<Feed> {
    const res = await fetch("/api/feeds", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(feed),
    });
    if (!res.ok) throw await responseError(res, "feedAdd");
    return res.json() as Promise<Feed>;
  }

  async feedUpdate(id: string, update: FeedUpdate): Promise<Feed> {
    const res = await fetch(`/api/feeds/${encodeURIComponent(id)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(update),
    });
    if (!res.ok) throw await responseError(res, "feedUpdate");
    return res.json() as Promise<Feed>;
  }

  async feedRemove(id: string, deleteFiles: boolean): Promise<void> {
    const res = await fetch(
      `/api/feeds/${encodeURIComponent(id)}?delete_files=${deleteFiles}`,
      { method: "DELETE" },
    );
    if (!res.ok) throw await responseError(res, "feedRemove");
  }

  async feedsRefresh(): Promise<void> {
    const res = await fetch("/api/feeds/refresh", { method: "POST" });
    if (!res.ok) throw await responseError(res, "feedsRefresh");
  }

  async feedsRefreshCancel(): Promise<void> {
    const res = await fetch("/api/feeds/refresh/cancel", { method: "POST" });
    if (!res.ok) throw await responseError(res, "feedsRefreshCancel");
  }

  async feedItems(query: FeedItemsQuery): Promise<FeedItemsPage> {
    const params = new URLSearchParams();
    if (query.status) params.set("status", query.status);
    if (query.feed_id) params.set("feed_id", query.feed_id);
    if (query.offset !== undefined) params.set("offset", String(query.offset));
    if (query.limit !== undefined) params.set("limit", String(query.limit));
    const res = await fetch(`/api/feeds/items?${params}`);
    if (!res.ok) throw await responseError(res, "feedItems");
    return res.json() as Promise<FeedItemsPage>;
  }

  async feedItemSetStatus(id: string, action: FeedItemAction): Promise<Omit<FeedItem, "held">> {
    const res = await fetch(`/api/feeds/items/${encodeURIComponent(id)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(action),
    });
    if (!res.ok) throw await responseError(res, "feedItemSetStatus");
    return res.json() as Promise<Omit<FeedItem, "held">>;
  }

  async onFeedsChanged(handler: (change: FeedsChanged) => void): Promise<() => void> {
    const es = this.acquireEventSource();
    const listener = (e: any) => handler(JSON.parse(e.data));
    es.addEventListener("feeds-changed", listener);
    return () => this.releaseEventSource("feeds-changed", listener);
  }

  async literatureFilterSuggest(
    provider: string,
    filter: string,
    text: string,
  ): Promise<FilterSuggestion[]> {
    const res = await fetch("/api/literature/suggest", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ provider, filter, text }),
    });
    if (!res.ok) throw await responseError(res, "literatureFilterSuggest");
    return res.json() as Promise<FilterSuggestion[]>;
  }

  async literatureCompose(
    requestId: string,
    text: string,
    providers: string[],
  ): Promise<LiteratureComposition> {
    const res = await fetch("/api/literature/compose", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ request_id: requestId, text, providers }),
    });
    if (!res.ok) throw await responseError(res, "literatureCompose");
    return res.json() as Promise<LiteratureComposition>;
  }

  async literatureComposeCancel(requestId: string): Promise<void> {
    const res = await fetch("/api/literature/compose/cancel", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ request_id: requestId }),
    });
    if (!res.ok) throw await responseError(res, "literatureComposeCancel");
  }

  async literatureProviderStatus(provider: string): Promise<IntegrationStatus> {
    const res = await fetch("/api/literature/status", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ provider }),
    });
    if (!res.ok) throw await responseError(res, "literatureProviderStatus");
    return res.json() as Promise<IntegrationStatus>;
  }

  async literatureProviderLookup(provider: string, doi: string): Promise<ProviderWork> {
    const res = await fetch("/api/literature/lookup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ provider, doi }),
    });
    if (!res.ok) throw await responseError(res, "literatureProviderLookup");
    return res.json() as Promise<ProviderWork>;
  }

  async literatureAcquire(
    provider: string,
    result: LiteratureSearchResult,
  ): Promise<AcquiredFiles> {
    const res = await fetch("/api/literature/acquire", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ provider, result }),
    });
    if (!res.ok) throw await responseError(res, "literatureAcquire");
    return res.json() as Promise<AcquiredFiles>;
  }

  async catalogueSync(providers?: string[]): Promise<CatalogueSyncResponse> {
    const res = await fetch("/api/catalogue/sync", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(providers === undefined ? {} : { providers }),
    });
    if (!res.ok) throw await responseError(res, "catalogueSync");
    return res.json() as Promise<CatalogueSyncResponse>;
  }

  async catalogueRemove(provider: string): Promise<CatalogueRemoveResponse> {
    const res = await fetch("/api/catalogue/remove", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ provider }),
    });
    if (!res.ok) throw await responseError(res, "catalogueRemove");
    return res.json() as Promise<CatalogueRemoveResponse>;
  }

  async definitionsStatus(): Promise<ListedDefinitions[]> {
    const res = await fetch("/api/definitions");
    if (!res.ok) throw await responseError(res, "definitionsStatus");
    return res.json() as Promise<ListedDefinitions[]>;
  }

  async definitionsFetch(source: string): Promise<void> {
    const res = await fetch(`/api/definitions/sources/${encodeURIComponent(source)}`, { method: "POST" });
    if (!res.ok) throw await responseError(res, "definitionsFetch");
  }

  async definitionsCancel(source: string): Promise<void> {
    const res = await fetch(`/api/definitions/sources/${encodeURIComponent(source)}/cancel`, { method: "POST" });
    if (!res.ok) throw await responseError(res, "definitionsCancel");
  }

  async definitionsRemove(source: string): Promise<void> {
    const res = await fetch(`/api/definitions/sources/${encodeURIComponent(source)}`, { method: "DELETE" });
    if (!res.ok) throw await responseError(res, "definitionsRemove");
  }

  async onDefinitionsProgress(handler: (progress: DefinitionProgress) => void): Promise<() => void> {
    const es = this.acquireEventSource();
    const listener = (e: any) => handler(JSON.parse(e.data));
    es.addEventListener("definitions-progress", listener);
    return () => this.releaseEventSource("definitions-progress", listener);
  }

  async onDefinitionsDone(handler: (done: DefinitionsDone) => void): Promise<() => void> {
    const es = this.acquireEventSource();
    const listener = (e: any) => handler(JSON.parse(e.data));
    es.addEventListener("definitions-done", listener);
    return () => this.releaseEventSource("definitions-done", listener);
  }

  async definitionsOf(term: string): Promise<Defined> {
    const res = await fetch("/api/definitions/senses", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ term }),
    });
    if (!res.ok) throw await responseError(res, "definitionsOf");
    return res.json() as Promise<Defined>;
  }

  async define(term: string, place: TermPlace): Promise<Defined> {
    const res = await fetch("/api/definitions/lookup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ term, place }),
    });
    if (!res.ok) throw await responseError(res, "define");
    return res.json() as Promise<Defined>;
  }

  async defineCancel(): Promise<void> {
    const res = await fetch("/api/definitions/lookup/cancel", { method: "POST" });
    if (!res.ok) throw await responseError(res, "defineCancel");
  }

  async onCatalogueSyncProgress(
    handler: (progress: CatalogueFetchProgress) => void,
  ): Promise<() => void> {
    const es = this.acquireEventSource();
    const listener = (e: any) => handler(JSON.parse(e.data));
    es.addEventListener("catalogue-sync-progress", listener);
    return () => this.releaseEventSource("catalogue-sync-progress", listener);
  }

  async onCatalogueDownloadProgress(
    handler: (progress: CatalogueDownloadProgress) => void,
  ): Promise<() => void> {
    const es = this.acquireEventSource();
    const listener = (e: any) => handler(JSON.parse(e.data));
    es.addEventListener("catalogue-download-progress", listener);
    return () => this.releaseEventSource("catalogue-download-progress", listener);
  }

  async catalogueAcquireCourse(courseUrl: string): Promise<CatalogueCourse> {
    const res = await fetch("/api/catalogue/acquire-course", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ course_url: courseUrl }),
    });
    if (!res.ok) throw await responseError(res, "catalogueAcquireCourse");
    return res.json() as Promise<CatalogueCourse>;
  }

  async onCatalogueCourseProgress(
    handler: (progress: CatalogueCourseProgress) => void,
  ): Promise<() => void> {
    const es = this.acquireEventSource();
    const listener = (e: any) => handler(JSON.parse(e.data));
    es.addEventListener("catalogue-course-progress", listener);
    return () => this.releaseEventSource("catalogue-course-progress", listener);
  }

  async imageRecognizerCatalogue(): Promise<RecognizerCatalogue> {
    const res = await fetch("/api/image-analysis/catalogue");
    if (!res.ok) throw await responseError(res, "imageRecognizerCatalogue");
    return res.json() as Promise<RecognizerCatalogue>;
  }

  async imageRecognizerInventory(
    engine: RecognitionEngine,
    modelId: string,
  ): Promise<RecognizerInventory> {
    const query = new URLSearchParams({ engine, model_id: modelId });
    const res = await fetch(`/api/image-analysis/inventory?${query}`);
    if (!res.ok) throw await responseError(res, "imageRecognizerInventory");
    return res.json() as Promise<RecognizerInventory>;
  }

  async installLayoutDetector(): Promise<void> {
    const res = await fetch("/api/image-analysis/install-detector", {
      method: "POST",
    });
    if (!res.ok) throw await responseError(res, "installLayoutDetector");
  }


  async installImageRecognizer(
    engine: RecognitionEngine,
    modelId: string,
  ): Promise<void> {
    const res = await fetch("/api/image-analysis/install", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ engine, model_id: modelId }),
    });
    if (!res.ok) throw await responseError(res, "installImageRecognizer");
  }

  async explainRelatedDocument(
    requestId: string,
    anchorPath: string,
    path: string,
  ): Promise<void> {
    const res = await fetch("/api/generation/explain-related", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ request_id: requestId, anchor_path: anchorPath, path }),
    });
    if (!res.ok) throw new Error(`explainRelatedDocument failed: ${res.status}`);
  }

  async summarizeDocument(requestId: string, path: string): Promise<void> {
    const res = await fetch("/api/generation/summarize", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ request_id: requestId, path }),
    });
    if (!res.ok) throw new Error(`summarizeDocument failed: ${res.status}`);
  }

  async summarizeSearchResults(
    requestId: string,
    input: SearchResultsSummaryInput,
  ): Promise<void> {
    const res = await fetch("/api/generation/summarize-results", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ request_id: requestId, input }),
    });
    if (!res.ok) throw new Error(`summarizeSearchResults failed: ${res.status}`);
  }

  async requestCompletion(completionId: string, request: CompletionRequest): Promise<void> {
    const res = await fetch(`/api/completion/${encodeURIComponent(completionId)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(request),
    });
    if (!res.ok) throw await responseError(res, "requestCompletion");
  }

  async cancelGenerationStream(requestId: string): Promise<void> {
    const res = await fetch(`/api/generation/stream/${encodeURIComponent(requestId)}`, {
      method: "DELETE",
    });
    if (!res.ok) throw await responseError(res, "cancelGenerationStream");
  }

  async cancelCompletion(completionId: string): Promise<void> {
    const res = await fetch(`/api/completion/${encodeURIComponent(completionId)}`, {
      method: "DELETE",
    });
    if (!res.ok) throw await responseError(res, "cancelCompletion");
  }

  async completionFeedback(
    completionId: string,
    feedback: CompletionFeedback,
  ): Promise<void> {
    const res = await fetch(`/api/completion/${encodeURIComponent(completionId)}/feedback`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ feedback }),
    });
    if (!res.ok) throw await responseError(res, "completionFeedback");
  }

  async getSessionSteering(): Promise<SessionSteering> {
    const res = await fetch("/api/completion/session");
    if (!res.ok) throw await responseError(res, "getSessionSteering");
    return res.json() as Promise<SessionSteering>;
  }

  async resetSessionSteering(): Promise<void> {
    const res = await fetch("/api/completion/session", { method: "DELETE" });
    if (!res.ok) throw await responseError(res, "resetSessionSteering");
  }

  async saveDocument(path: string, text: string): Promise<void> {
    const res = await fetch("/api/document/save", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path, text }),
    });
    if (!res.ok) throw await responseError(res, "saveDocument");
  }

  async onCompletion(
    completionId: string,
    handler: (event: CompletionEvent) => void,
  ): Promise<() => void> {
    const eventName = `completion://${completionId}`;
    const es = this.acquireEventSource();
    const listener = (event: Event) => handler(JSON.parse((event as MessageEvent).data));
    es.addEventListener(eventName, listener);
    return () => this.releaseEventSource(eventName, listener);
  }

  async onBookmarkClusterLabelled(
    handler: (event: BookmarkClusterLabelled) => void,
  ): Promise<() => void> {
    const es = this.acquireEventSource();
    const listener = (e: any) => handler(JSON.parse(e.data));
    es.addEventListener("bookmark-cluster-labelled", listener);
    return () => this.releaseEventSource("bookmark-cluster-labelled", listener);
  }

  async onDocumentClusterLabelled(
    handler: (event: BookmarkClusterLabelled) => void,
  ): Promise<() => void> {
    const es = this.acquireEventSource();
    const listener = (event: MessageEvent) => handler(JSON.parse(event.data));
    es.addEventListener("document-cluster-labelled", listener);
    return () => this.releaseEventSource("document-cluster-labelled", listener);
  }

  async onDocumentClustersSort(
    handler: (event: DocumentClusterSortEvent) => void,
  ): Promise<() => void> {
    const es = this.acquireEventSource();
    const listener = (event: MessageEvent) => handler(JSON.parse(event.data));
    es.addEventListener("document-clusters-sort", listener);
    return () => this.releaseEventSource("document-clusters-sort", listener);
  }

  async onChunkTopicLabelled(
    handler: (event: ChunkTopicLabelled) => void,
  ): Promise<() => void> {
    const es = this.acquireEventSource();
    const listener = (event: MessageEvent) => handler(JSON.parse(event.data));
    es.addEventListener("chunk-topic-labelled", listener);
    return () => this.releaseEventSource("chunk-topic-labelled", listener);
  }

  async onGenerationStream(
    handler: (event: GenerationStreamEvent) => void,
  ): Promise<() => void> {
    const es = this.acquireEventSource();
    const listener = (e: any) => handler(JSON.parse(e.data));
    es.addEventListener("generation-stream", listener);
    return () => this.releaseEventSource("generation-stream", listener);
  }
}

export class HttpSourceApi implements WebSourceApi {
  type = "web" as const;
  deletionKind = "permanent" as const;

  async uploadFiles(files: File[]): Promise<string> {
    const formData = new FormData();
    for (const file of files) {
      const name = (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;
      formData.append("files", file, name);
    }
    const res = await fetch("/api/upload", { method: "POST", body: formData });
    if (!res.ok) throw new Error(`Upload failed: ${res.status}`);
    const body = await res.json() as { root: string };
    return body.root;
  }

  async deleteFile(path: string): Promise<void> {
    const res = await fetch(`/api/upload?path=${encodeURIComponent(path)}`, { method: "DELETE" });
    if (!res.ok && res.status !== 204) throw new Error(`Delete failed: ${res.status}`);
  }

  async deleteAll(): Promise<void> {
    const res = await fetch("/api/upload/all", { method: "DELETE" });
    if (!res.ok && res.status !== 204) throw new Error(`Delete all failed: ${res.status}`);
  }
}

/**
 * Whether this browser may call the server: true unless the server requires a
 * token this browser has not presented. A server with `WILKES_API_TOKEN` set
 * requires one; it is exchanged once for a cookie the browser then sends with
 * every request, including the ones a page cannot add a header to.
 */
export async function checkApiSession(): Promise<boolean> {
  const res = await fetch("/api/session");
  if (res.status === 401) return false;
  if (!res.ok) throw await responseError(res, "Check the session");
  return true;
}

/** Present the server's token, which it answers by setting the session cookie. */
export async function loginToApi(token: string): Promise<void> {
  const res = await fetch("/api/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token }),
  });
  if (!res.ok) throw await responseError(res, "Sign in");
}
