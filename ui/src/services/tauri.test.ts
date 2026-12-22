import { describe, it, expect, vi, beforeEach } from "vitest";
import { TauriSearchApi, TauriSourceApi } from "./tauri";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { save } from "@tauri-apps/plugin-dialog";
import type { Brief, Decision } from "../lib/lovm";

const BRIEF: Brief = { thesis: "T", audience: "A", tone: "", outline: ["One"], notes: [], terms: [] };
const DECISION: Decision = {
  id: "mine", name: "Mine", about: "sentence", enabled: true,
  questions: [{ ask: "Is it?", answers: [{ name: "Yes", meaning: "", marks: true }, { name: "No", meaning: "", marks: false }] }],
};

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
  convertFileSrc: vi.fn((path) => `asset://${path}`),
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(),
}));

vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({ label: "main" }),
}));

const { currentWindow } = vi.hoisted(() => ({
  currentWindow: { isFullscreen: vi.fn(), onResized: vi.fn() },
}));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => currentWindow }));

describe("TauriSearchApi", () => {
  let api: TauriSearchApi;

  beforeEach(() => {
    vi.clearAllMocks();
    api = new TauriSearchApi();
  });

  describe("watching the window's controls", () => {
    const controls = { width: 86, height: 40 };
    let resize: () => void;
    const stop = vi.fn();

    beforeEach(() => {
      currentWindow.isFullscreen.mockResolvedValue(false);
      currentWindow.onResized.mockImplementation(async (handler: () => void) => {
        resize = handler;
        return stop;
      });
      (invoke as any).mockResolvedValue(controls);
    });

    it("says where they are, and only speaks again as the window enters and leaves full screen", async () => {
      const handler = vi.fn();
      const unwatch = await api.watchWindowControls(handler);
      expect(handler.mock.calls).toEqual([[controls]]);

      resize();
      resize();
      await vi.waitFor(() => expect(currentWindow.isFullscreen).toHaveBeenCalledTimes(3));
      currentWindow.isFullscreen.mockResolvedValue(true);
      resize();
      await vi.waitFor(() => expect(handler.mock.calls).toEqual([[controls], [null]]));
      currentWindow.isFullscreen.mockResolvedValue(false);
      resize();
      await vi.waitFor(() => expect(handler.mock.calls).toEqual([[controls], [null], [controls]]));
      expect(invoke).toHaveBeenCalledTimes(1);

      unwatch();
      expect(stop).toHaveBeenCalledOnce();
    });

    it("asks where they are once a window that opened in full screen leaves it", async () => {
      currentWindow.isFullscreen.mockResolvedValue(true);
      const handler = vi.fn();
      await api.watchWindowControls(handler);
      expect(handler.mock.calls).toEqual([[null]]);
      expect(invoke).not.toHaveBeenCalled();

      currentWindow.isFullscreen.mockResolvedValue(false);
      resize();
      await vi.waitFor(() => expect(handler.mock.calls).toEqual([[null], [controls]]));
    });

    it("stops listening where the window has a title bar of its own", async () => {
      (invoke as any).mockResolvedValue(null);
      const handler = vi.fn();
      await api.watchWindowControls(handler);
      expect(handler.mock.calls).toEqual([[null]]);
      expect(currentWindow.onResized).not.toHaveBeenCalled();
    });
  });

  it("opens and closes the browser pane one change at a time, in order", async () => {
    const answers: Array<() => void> = [];
    (invoke as any).mockImplementation(
      (command: string) =>
        new Promise<void>((resolve, reject) =>
          answers.push(command === "browser_pane_close" ? () => reject(new Error("no pane")) : resolve),
        ),
    );
    const bounds = { x: 0, y: 0, width: 100, height: 100 };
    // React's development mount, unmount and mount of a new pane.
    const first = api.browserPaneShow("user", "https://example.org/", bounds, [0, 0, 0]);
    const close = api.browserPaneClose("user");
    const second = api.browserPaneShow("user", "https://example.org/", bounds, [0, 0, 0]);
    await Promise.resolve();
    expect(invoke).toHaveBeenCalledTimes(1);

    answers[0]();
    await first;
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(2));
    expect(invoke).toHaveBeenLastCalledWith("browser_pane_close", { kind: "user" });

    // A change that fails still lets the next one through, and its caller hears it.
    answers[1]();
    await expect(close).rejects.toThrow("no pane");
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(3));
    answers[2]();
    await second;
    expect(invoke).toHaveBeenLastCalledWith("browser_pane_show", expect.objectContaining({ kind: "user", url: "https://example.org/" }));
  });

  it("resolves a PDF font to an id and that font's file", async () => {
    const file = new Uint8Array([0, 1, 0, 0]).buffer;
    (invoke as any).mockImplementation((command: string) =>
      Promise.resolve(command === "resolve_pdf_font" ? "Georgia" : file),
    );
    const request = { name: "Georgia", bold: false, italic: false, generic: "serif" as const };
    await expect(api.resolvePdfFont(request)).resolves.toEqual({ id: "Georgia", data: file });
    expect(invoke).toHaveBeenCalledWith("resolve_pdf_font", { request });
    expect(invoke).toHaveBeenCalledWith("pdf_font_bytes", { id: "Georgia" });
  });

  it("saves an edited PDF where the user chose, offering a name beside the original", async () => {
    (save as any).mockResolvedValue("/docs/paper (edited).pdf");
    (invoke as any).mockResolvedValue(undefined);
    const edits = { pages: [] };
    await expect(api.savePdfEdits("/docs/paper.pdf", edits)).resolves.toBe("/docs/paper (edited).pdf");
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({ defaultPath: "/docs/paper (edited).pdf" }),
    );
    expect(invoke).toHaveBeenCalledWith("save_pdf_edits", {
      source: "/docs/paper.pdf",
      destination: "/docs/paper (edited).pdf",
      export: edits,
    });
  });

  it("writes nothing when the user chooses nowhere to save an edited PDF", async () => {
    (save as any).mockResolvedValue(null);
    await expect(api.savePdfEdits("/docs/paper.pdf", { pages: [] })).resolves.toBeNull();
    expect(invoke).not.toHaveBeenCalled();
  });

  it("reads generic startup status before the app runtime is used", async () => {
    (invoke as any).mockResolvedValue({ blockers: [] });
    await expect(api.getStartupStatus()).resolves.toEqual({ blockers: [] });
    expect(invoke).toHaveBeenCalledWith("get_startup_status");
  });

  it("bridges the standalone document window without workspace commands", async () => {
    (invoke as any).mockResolvedValueOnce({ theme: "Dark" });
    await api.getGlobalSettings();
    expect(invoke).toHaveBeenLastCalledWith("get_global_settings");

    const matchRef = {
      path: "/outside/paper.pdf",
      origin: { PdfPage: { page: 1, bbox: null } },
    } as const;
    (invoke as any).mockResolvedValueOnce({ Pdf: { page: 1, highlight_bbox: null } });
    await api.previewStandalone(matchRef);
    expect(invoke).toHaveBeenLastCalledWith("preview_standalone", { matchRef });

    (invoke as any).mockResolvedValueOnce({ title: "Outside" });
    await api.getStandaloneFileMetadata(matchRef.path);
    expect(invoke).toHaveBeenLastCalledWith("get_standalone_file_metadata", {
      path: matchRef.path,
    });

    const queued = {
      paths: [matchRef.path],
      errors: [],
      workspace: null,
      origin: null,
    };
    (invoke as any).mockResolvedValueOnce([queued]);
    await api.nativeOpenReady();
    expect(invoke).toHaveBeenLastCalledWith("native_open_ready");

    const handler = vi.fn();
    (listen as any).mockResolvedValue(() => {});
    await api.onNativeOpen(handler);
    // Addressed to this window: another window's open request is not this
    // one's to show.
    expect(listen).toHaveBeenCalledWith("native-open", expect.any(Function), { target: "main" });
    const eventHandler = (listen as any).mock.calls.at(-1)[1];
    eventHandler({ payload: queued });
    expect(handler).toHaveBeenCalledWith(queued);
  });

  it("should call invoke for getSettings", async () => {
    (invoke as any).mockResolvedValue({ theme: "Dark" });
    const settings = await api.getSettings();
    expect(invoke).toHaveBeenCalledWith("get_settings");
    expect(settings).toEqual({ theme: "Dark" });
  });

  it("should call invoke for updateSettings", async () => {
    const patch = { theme: "Light" as const };
    (invoke as any).mockResolvedValue({ theme: "Light" });
    await api.updateSettings(patch);
    expect(invoke).toHaveBeenCalledWith("update_settings", { patch });
  });

  it("requests the custom integration authoring prompt", async () => {
    vi.mocked(invoke).mockResolvedValueOnce("GENERATE A MANIFEST");

    await expect(api.customIntegrationAuthoringPrompt()).resolves.toBe(
      "GENERATE A MANIFEST",
    );
    expect(invoke).toHaveBeenCalledWith(
      "custom_integration_authoring_prompt",
    );
  });

  it("sends the selected query when probing a custom integration", async () => {
    const report = { ok: true };
    vi.mocked(invoke).mockResolvedValueOnce(report);

    await expect(
      api.customIntegrationProbe(
        'id = "example"',
        { token: "secret" },
        "protein folding",
      ),
    ).resolves.toEqual(report);
    expect(invoke).toHaveBeenCalledWith("custom_integration_probe", {
      manifest: 'id = "example"',
      secrets: { token: "secret" },
      query: "protein folding",
    });
  });

  it("manages workspaces through dedicated commands", async () => {
    (invoke as any).mockResolvedValue({ active_workspace_id: "a", workspaces: [], open_elsewhere: [] });
    await api.listWorkspaces();
    expect(invoke).toHaveBeenLastCalledWith("list_workspaces");

    await api.createWorkspace("Second");
    expect(invoke).toHaveBeenLastCalledWith("create_workspace", { name: "Second" });

    await api.renameWorkspace("b", "Renamed");
    expect(invoke).toHaveBeenLastCalledWith("rename_workspace", {
      workspaceId: "b",
      name: "Renamed",
    });

    await api.switchWorkspace("b");
    expect(invoke).toHaveBeenLastCalledWith("switch_workspace", { workspaceId: "b" });

    await api.deleteWorkspace("b");
    expect(invoke).toHaveBeenLastCalledWith("delete_workspace", { workspaceId: "b" });
  });

  it("should configure the external MCP endpoint", async () => {
    (invoke as any).mockResolvedValue({ enabled: true, running: true, port: 39217 });
    await api.configureExternalMcp(true, false, "192.168.1.20", 39217);
    expect(invoke).toHaveBeenCalledWith("configure_external_mcp", {
      enabled: true,
      requireToken: false,
      bindAddress: "192.168.1.20",
      port: 39217,
    });
  });

  it("should get and rotate external MCP credentials", async () => {
    (invoke as any).mockResolvedValue({ enabled: true, running: true, port: 39217 });
    await api.getExternalMcpStatus();
    expect(invoke).toHaveBeenCalledWith("get_external_mcp_status");
    await api.rotateExternalMcpToken();
    expect(invoke).toHaveBeenCalledWith("rotate_external_mcp_token");
  });

  it("should update the active document exposed by external MCP", async () => {
    await api.setActiveDocument("/docs/paper.pdf", 3);
    expect(invoke).toHaveBeenCalledWith("set_active_document", {
      path: "/docs/paper.pdf",
      page: 3,
    });

    await api.setActiveDocument(null);
    expect(invoke).toHaveBeenLastCalledWith("set_active_document", {
      path: null,
      page: null,
    });
  });

  it("should call invoke for updateBookmarkNote", async () => {
    (invoke as any).mockResolvedValue({ id: "b1", note: "hi" });
    await api.updateBookmarkNote("b1", "hi");
    expect(invoke).toHaveBeenCalledWith("update_bookmark_note", { id: "b1", note: "hi" });
  });

  it("should call invoke for clusterBookmarks", async () => {
    (invoke as any).mockResolvedValue({ clusters: [], unclustered_bookmark_ids: [] });
    const query = { bookmark_ids: ["b1", "b2", "b3"], granularity: "more" as const };
    await api.clusterBookmarks(query);
    expect(invoke).toHaveBeenCalledWith("cluster_bookmarks", { query });
  });

  it("should call invoke for chunkTopics", async () => {
    (invoke as any).mockResolvedValue({ topics: [] });
    const query = { root: "/library", granularity: "much_fewer" as const };
    await api.chunkTopics("topics-1", query);
    expect(invoke).toHaveBeenCalledWith("chunk_topics", {
      requestId: "topics-1",
      query,
    });
  });

  it("should call invoke for cancelChunkTopics", async () => {
    await api.cancelChunkTopics("topics-1");
    expect(invoke).toHaveBeenCalledWith("cancel_chunk_topics", {
      requestId: "topics-1",
    });
  });

  it("should call invoke for listFiles", async () => {
    (invoke as any).mockResolvedValue({ files: [], omitted: [] });
    await api.listFiles("/some/root");
    expect(invoke).toHaveBeenCalledWith("list_files", { root: "/some/root" });
  });

  it("should call rename_file", async () => {
    (invoke as any).mockResolvedValue("/some/new.txt");
    const path = await api.renameFile("/some/old.txt", "new.txt");
    expect(invoke).toHaveBeenCalledWith("rename_file", {
      path: "/some/old.txt",
      newName: "new.txt",
    });
    expect(path).toBe("/some/new.txt");
  });

  it("should import filesystem paths", async () => {
    const source = new TauriSourceApi();
    (invoke as any).mockResolvedValue(["/root/file.pdf"]);
    const paths = await source.importFiles(["/external/file.pdf"], "/root", "copy");
    expect(invoke).toHaveBeenCalledWith("import_files", {
      paths: ["/external/file.pdf"],
      root: "/root",
      mode: "copy",
    });
    expect(paths).toEqual(["/root/file.pdf"]);
  });

  it("should read copied filesystem paths", async () => {
    vi.mocked(invoke).mockResolvedValueOnce(["/external/file.pdf"]);
    const source = new TauriSourceApi();

    await expect(source.readClipboardFiles()).resolves.toEqual(["/external/file.pdf"]);
    expect(invoke).toHaveBeenCalledWith("read_clipboard_files");
  });

  it("should call trash_file through the shared deleteFile abstraction", async () => {
    const source = new TauriSourceApi();
    (invoke as any).mockResolvedValue(undefined);
    await source.deleteFile("/root/file.pdf");
    expect(source.deletionKind).toBe("trash");
    expect(invoke).toHaveBeenCalledWith("trash_file", { path: "/root/file.pdf" });
  });

  it("should perform a search with listeners", async () => {
    const mockQuery = { pattern: "test" } as any;
    const onResult = vi.fn();
    const onComplete = vi.fn();

    (listen as any).mockResolvedValue(vi.fn()); // mock unlisten function
    (invoke as any).mockResolvedValue(undefined);

    const searchId = await api.search(mockQuery, onResult, onComplete);

    expect(searchId).toBeDefined();
    expect(listen).toHaveBeenCalledWith(`search-result-${searchId}`, expect.any(Function), { target: "main" });
    expect(listen).toHaveBeenCalledWith(`search-complete-${searchId}`, expect.any(Function), { target: "main" });
    expect(invoke).toHaveBeenCalledWith("search", { query: mockQuery, searchId });
  });

  it("should resolve pdf url", () => {
    const url = api.resolveAssetUrl("/path/to/file.pdf");
    expect(url).toContain("/path/to/file.pdf");
  });

  it("should call file_cover and take its bytes as they arrive", async () => {
    const bytes = new ArrayBuffer(4);
    (invoke as any).mockResolvedValue(bytes);

    await expect(api.fileCover("/path/to/file.pdf", 96, new AbortController().signal))
      .resolves.toBe(bytes);

    expect(invoke).toHaveBeenCalledWith("file_cover", { path: "/path/to/file.pdf", maxEdge: 96 });
  });

  it("should not ask for a cover nobody is waiting for", async () => {
    (invoke as any).mockClear();
    const controller = new AbortController();
    controller.abort();

    await expect(api.fileCover("/path/to/file.pdf", 96, controller.signal)).rejects.toBeDefined();

    expect(invoke).not.toHaveBeenCalled();
  });

  it("should call get_logs", async () => {
    (invoke as any).mockResolvedValue(["log1"]);
    const logs = await api.getLogs();
    expect(invoke).toHaveBeenCalledWith("get_logs");
    expect(logs).toEqual(["log1"]);
  });

  it("should call clear_logs", async () => {
    (invoke as any).mockResolvedValue(undefined);
    await api.clearLogs();
    expect(invoke).toHaveBeenCalledWith("clear_logs");
  });

  it("should call build_index", async () => {
    (invoke as any).mockResolvedValue(undefined);
    await api.buildIndex("/root", { model: "model", engine: "SBERT", dimension: 384 });
    expect(invoke).toHaveBeenCalledWith("build_index", {
      root: "/root",
      selected: { model: "model", engine: "SBERT", dimension: 384 },
    });
  });

  it("should call index_activity, continue_index_job and retry_failed_documents", async () => {
    const selected = { model: "model", engine: "SBERT", dimension: 384 } as any;
    (invoke as any).mockResolvedValue({ root: "/root", job: null, documents: [], history: [] });
    await api.indexActivity("/root");
    expect(invoke).toHaveBeenCalledWith("index_activity", { root: "/root" });

    await api.continueIndexJob("/root", selected);
    expect(invoke).toHaveBeenCalledWith("continue_index_job", { root: "/root", selected });

    // Two commands, because continuing and retrying are two decisions.
    await api.retryFailedDocuments("/root", selected);
    expect(invoke).toHaveBeenCalledWith("retry_failed_documents", { root: "/root", selected });
  });

  it("should call get_index_status", async () => {
    (invoke as any).mockResolvedValue({ engine: "SBERT" });
    const status = await api.getIndexStatus();
    expect(invoke).toHaveBeenCalledWith("get_index_status", { root: null });
    expect(status).toEqual({ engine: "SBERT" });
  });

  it("should call index_coverage", async () => {
    const rows = [{ root: "/root", indexable: 3, covered: 3, complete: true }];
    (invoke as any).mockResolvedValue(rows);
    const coverage = await api.indexCoverage(["/root"]);
    expect(invoke).toHaveBeenCalledWith("index_coverage", { roots: ["/root"] });
    expect(coverage).toEqual(rows);
  });

  it("should call download_model", async () => {
    (invoke as any).mockResolvedValue(undefined);
    await api.downloadModel({ model: "model", engine: "SBERT", dimension: 384 });
    expect(invoke).toHaveBeenCalledWith("download_model", {
      selected: { model: "model", engine: "SBERT", dimension: 384 },
    });
  });

  it("should call delete_index", async () => {
    (invoke as any).mockResolvedValue(undefined);
    await api.deleteIndex();
    expect(invoke).toHaveBeenCalledWith("delete_index", { root: null });
  });

  it("should call get_worker_status", async () => {
    (invoke as any).mockResolvedValue({ active: true });
    const status = await api.getWorkerStatus();
    expect(invoke).toHaveBeenCalledWith("get_worker_status");
    expect(status).toEqual({ active: true });
  });

  it("should call kill_worker", async () => {
    (invoke as any).mockResolvedValue(undefined);
    await api.killWorker();
    expect(invoke).toHaveBeenCalledWith("kill_worker");
  });

  it("should call set_worker_timeout", async () => {
    (invoke as any).mockResolvedValue(undefined);
    await api.setWorkerTimeout(100);
    expect(invoke).toHaveBeenCalledWith("set_worker_timeout", { secs: 100 });
  });

  it("should call open_file", async () => {
    (invoke as any).mockResolvedValue({ Text: { content: "test" } });
    const result = await api.openFile("/path/to/file");
    expect(invoke).toHaveBeenCalledWith("open_file", { path: "/path/to/file" });
    expect(result).toEqual({ Text: { content: "test" } });
  });

  it("should call get_file_metadata", async () => {
    (invoke as any).mockResolvedValue({ title: "Test Title", author: "Test Author", doi: null, created_at: "2025-04" });
    const result = await api.getFileMetadata("/path/to/file.pdf");
    expect(invoke).toHaveBeenCalledWith("get_file_metadata", { path: "/path/to/file.pdf" });
    expect(result).toEqual({ title: "Test Title", author: "Test Author", doi: null, created_at: "2025-04" });
  });

  it("should call refresh_file_metadata without a path", async () => {
    (invoke as any).mockResolvedValue(undefined);
    await api.refreshFileMetadata();
    expect(invoke).toHaveBeenCalledWith("refresh_file_metadata", { path: undefined });
  });

  it("should call refresh_file_metadata with a path", async () => {
    (invoke as any).mockResolvedValue(undefined);
    await api.refreshFileMetadata("/path/to/file.pdf");
    expect(invoke).toHaveBeenCalledWith("refresh_file_metadata", { path: "/path/to/file.pdf" });
  });

  it("should call get_data_paths", async () => {
    (invoke as any).mockResolvedValue({ app_data: "/app", workspace: "/app/workspaces/w1" });
    const result = await api.getDataPaths();
    expect(invoke).toHaveBeenCalledWith("get_data_paths");
    expect(result).toEqual({ app_data: "/app", workspace: "/app/workspaces/w1" });
  });

  it("should call open_path", async () => {
    (invoke as any).mockResolvedValue(undefined);
    await api.openPath("/some/path");
    expect(invoke).toHaveBeenCalledWith("open_path", { path: "/some/path" });
  });

  it("should call reveal_path", async () => {
    (invoke as any).mockResolvedValue(undefined);
    await api.revealPath("/some/path");
    expect(invoke).toHaveBeenCalledWith("reveal_path", { path: "/some/path" });
  });

  it("should call get_python_envs", async () => {
    const inventory = { envs: [], total_bytes: 0 };
    (invoke as any).mockResolvedValue(inventory);
    expect(await api.getPythonEnvs()).toBe(inventory);
    expect(invoke).toHaveBeenCalledWith("get_python_envs");
  });

  it("should call remove_python_envs", async () => {
    (invoke as any).mockResolvedValue(undefined);
    await api.removePythonEnvs(["abc"]);
    expect(invoke).toHaveBeenCalledWith("remove_python_envs", { ids: ["abc"] });
  });

  it("should call search_custom_models", async () => {
    (invoke as any).mockResolvedValue([]);
    await api.searchCustomModels("SBERT", "bge");
    expect(invoke).toHaveBeenCalledWith("search_custom_models", { engine: "SBERT", query: "bge" });
  });

  it("should call remove_custom_model", async () => {
    (invoke as any).mockResolvedValue(undefined);
    await api.removeCustomModel("SBERT", "org/model");
    expect(invoke).toHaveBeenCalledWith("remove_custom_model", { engine: "SBERT", modelId: "org/model" });
  });

  it("should call cancel_search", async () => {
    (invoke as any).mockResolvedValue(undefined);
    await api.cancelSearch("id");
    expect(invoke).toHaveBeenCalledWith("cancel_search", { searchId: "id" });
  });

  it("should call cancel_embed", async () => {
    (invoke as any).mockResolvedValue(undefined);
    await api.cancelEmbed();
    expect(invoke).toHaveBeenCalledWith("cancel_embed");
  });

  it("should subscribe to embed progress", async () => {
    const handler = vi.fn();
    const unlisten = vi.fn();
    (listen as any).mockResolvedValue(unlisten);

    const result = await api.onEmbedProgress(handler);
    expect(listen).toHaveBeenCalledWith("embed-progress", expect.any(Function), { target: "main" });
    
    // Call the handler
    const eventHandler = (listen as any).mock.calls.find((call: any) => call[0] === "embed-progress")[1];
    eventHandler({ payload: { Build: { files_processed: 5, total_files: 10 } } });
    expect(handler).toHaveBeenCalledWith({ Build: { files_processed: 5, total_files: 10 } });

    result(); // call unlisten
    expect(unlisten).toHaveBeenCalled();
  });

  it("should subscribe to embed done", async () => {
    const handler = vi.fn();
    (listen as any).mockResolvedValue(vi.fn());
    await api.onEmbedDone(handler);
    expect(listen).toHaveBeenCalledWith("embed-done", expect.any(Function), { target: "main" });
  });

  it("should subscribe to embed error", async () => {
    const handler = vi.fn();
    (listen as any).mockResolvedValue(vi.fn());
    await api.onEmbedError(handler);
    expect(listen).toHaveBeenCalledWith("embed-error", expect.any(Function), { target: "main" });
  });

  it("starts generation tasks and subscribes to their shared stream", async () => {
    (invoke as any).mockResolvedValue(undefined);
    await api.explainRelatedDocument("relation-1", "/docs/a.pdf", "/docs/b.pdf");
    expect(invoke).toHaveBeenLastCalledWith("explain_related_document", {
      requestId: "relation-1",
      anchorPath: "/docs/a.pdf",
      path: "/docs/b.pdf",
    });
    await api.summarizeDocument("summary-1", "/docs/a.pdf");
    expect(invoke).toHaveBeenLastCalledWith("summarize_document", {
      requestId: "summary-1",
      path: "/docs/a.pdf",
    });
    const resultsInput = {
      query: "cache",
      sources: [{ title: "a.pdf", path: "/docs/a.pdf" }],
      passages: [{ text: "Caching reduces repeated work.", source_index: 0 }],
    };
    await api.summarizeSearchResults("results-1", resultsInput);
    expect(invoke).toHaveBeenLastCalledWith("summarize_search_results", {
      requestId: "results-1",
      input: resultsInput,
    });

    const handler = vi.fn();
    (listen as any).mockResolvedValue(vi.fn());
    await api.onGenerationStream(handler);
    expect(listen).toHaveBeenLastCalledWith(
      "generation-stream",
      expect.any(Function),
      { target: "main" },
    );
    const listener = (listen as any).mock.calls.at(-1)[1];
    const event = {
      phase: "completed",
      request_id: "summary-1",
      task: "document_summary",
      text: "Done",
    };
    listener({ payload: event });
    expect(handler).toHaveBeenCalledWith(event);
  });

  it.each<[string, (api: TauriSearchApi) => Promise<unknown>, Record<string, unknown>]>([
    ["status", (api) => api.lovmStatus(), {}],
    ["open", (api) => api.lovmOpen("/a.md", "Text"), { path: "/a.md", text: "Text" }],
    ["edit", (api) => api.lovmEdit("/a.md", "Text", 2, 3), { path: "/a.md", text: "Text", cursor: 2, revision: 3 }],
    ["close", (api) => api.lovmClose("/a.md"), { path: "/a.md" }],
    ["run_idle", (api) => api.lovmRunIdle("/a.md"), { path: "/a.md" }],
    ["lens", (api) => api.lovmLens("/a.md", { kind: "tone", axis: "warmth" }), { path: "/a.md", lens: { kind: "tone", axis: "warmth" } }],
    ["state_at", (api) => api.lovmStateAt("/a.md", 4), { path: "/a.md", offset: 4 }],
    ["set_brief", (api) => api.lovmSetBrief("/a.md", BRIEF), { path: "/a.md", brief: BRIEF }],
    ["dismiss", (api) => api.lovmDismiss("/a.md", 5, "filler", null, "Meant"), { path: "/a.md", sentence: 5, badge: "filler", decision: null, reason: "Meant" }],
    ["restore", (api) => api.lovmRestore("/a.md", 5, "decision", "mine"), { path: "/a.md", sentence: 5, badge: "decision", decision: "mine" }],
    ["save_draft", (api) => api.lovmSaveDraft("/a.md", "First"), { path: "/a.md", name: "First" }],
    ["delete_draft", (api) => api.lovmDeleteDraft("/a.md", "d1"), { path: "/a.md", draftId: "d1" }],
    ["compare_draft", (api) => api.lovmCompareDraft("/a.md", "d1"), { path: "/a.md", draftId: "d1" }],
    ["explain", (api) => api.lovmExplain("r1", "/a.md", "e1"), { requestId: "r1", path: "/a.md", eventId: "e1" }],
    ["remark", (api) => api.lovmRemark("r1", "/a.md", 5), { requestId: "r1", path: "/a.md", sentence: 5 }],
    ["retry", (api) => api.lovmRetry("r1", "/a.md", 5), { requestId: "r1", path: "/a.md", sentence: 5 }],
    ["decisions", (api) => api.lovmDecisions(), {}],
    ["check_decision", (api) => api.lovmCheckDecision(DECISION), { decision: DECISION }],
    ["try_decision", (api) => api.lovmTryDecision("/a.md", DECISION), { path: "/a.md", decision: DECISION }],
    ["cancel_try", (api) => api.lovmCancelTry(), {}],
    ["signals", (api) => api.lovmSignals(), {}],
    ["validate", (api) => api.lovmValidate(), {}],
    ["cancel_validation", (api) => api.lovmCancelValidation(), {}],
    ["dictionaries", (api) => api.lovmDictionaries(), {}],
    ["install_dictionary", (api) => api.lovmInstallDictionary("dict"), { id: "dict" }],
  ])("invokes lovm_%s with its arguments in camel case", async (command, call, args) => {
    (invoke as any).mockResolvedValue("answer");
    await call(api);
    if (Object.keys(args).length === 0) expect(invoke).toHaveBeenCalledWith(`lovm_${command}`);
    else expect(invoke).toHaveBeenCalledWith(`lovm_${command}`, args);
  });

  it("asks for the reader as it does for the generator", async () => {
    (invoke as any).mockResolvedValue(true);
    await expect(api.isReaderReady()).resolves.toBe(true);
    await api.getReaderCatalogue();
    await api.getReaderModelSize("org/reader");
    await api.loadReaderModel();
    expect((invoke as any).mock.calls).toEqual([
      ["is_reader_ready"],
      ["get_reader_catalogue"],
      ["get_reader_model_size", { modelId: "org/reader" }],
      ["load_reader_model"],
    ]);
  });

  it.each([
    ["reader-progress", "onReaderProgress"],
    ["reader-done", "onReaderDone"],
    ["reader-error", "onReaderError"],
    ["lovm-analysis", "onLovmAnalysis"],
    ["lovm-validation", "onLovmValidation"],
  ] as const)("hears %s", async (event, subscribe) => {
    const handler = vi.fn();
    const unlisten = vi.fn();
    (listen as any).mockResolvedValue(unlisten);
    await expect(api[subscribe](handler)).resolves.toBe(unlisten);
    expect(listen).toHaveBeenCalledWith(event, expect.any(Function), { target: "main" });
    (listen as any).mock.calls.at(-1)[1]({ payload: { revision: 1 } });
    expect(handler).toHaveBeenCalledWith({ revision: 1 });
  });
});

describe("TauriSourceApi", () => {
  let source: TauriSourceApi;

  beforeEach(() => {
    vi.clearAllMocks();
    source = new TauriSourceApi();
  });

  it("should call pick_directory", async () => {
    (invoke as any).mockResolvedValue("/picked/path");
    const result = await source.pickDirectory();
    expect(invoke).toHaveBeenCalledWith("pick_directory");
    expect(result).toBe("/picked/path");
  });
});
