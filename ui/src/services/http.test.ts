import { describe, it, expect, vi, beforeEach } from "vitest";
import { HttpSearchApi, HttpSourceApi } from "./http";
import type { Brief, Decision } from "../lib/lovm";

const BRIEF: Brief = { thesis: "T", audience: "A", tone: "", outline: ["One"], notes: [], terms: [] };
const DECISION: Decision = {
  id: "mine", name: "Mine", about: "sentence", enabled: true,
  questions: [{ ask: "Is it?", answers: [{ name: "Yes", meaning: "", marks: true }, { name: "No", meaning: "", marks: false }] }],
};

describe("HttpSearchApi", () => {
  let api: HttpSearchApi;

  beforeEach(() => {
    api = new HttpSearchApi();
    vi.stubGlobal("fetch", vi.fn());
    vi.stubGlobal("open", vi.fn());
    vi.stubGlobal("EventSource", vi.fn(() => ({
      addEventListener: vi.fn(),
      close: vi.fn(),
    })));
  });

  it("is startup-ready once the HTTP application is reachable", async () => {
    await expect(api.getStartupStatus()).resolves.toEqual({ blockers: [] });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("resolves a PDF font to an id and that font's file", async () => {
    const file = new Uint8Array([0, 1, 0, 0]).buffer;
    (fetch as any)
      .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ id: "Georgia" }) })
      .mockResolvedValueOnce({ ok: true, arrayBuffer: () => Promise.resolve(file) });
    const request = { name: "Georgia", bold: false, italic: false, generic: "serif" as const };
    await expect(api.resolvePdfFont(request)).resolves.toEqual({ id: "Georgia", data: file });
    expect(fetch).toHaveBeenLastCalledWith("/api/pdf-edit/font-bytes?id=Georgia");
  });

  it("hands an edited PDF to the browser as a download", async () => {
    const createObjectURL = vi.fn(() => "blob:edited");
    const revokeObjectURL = vi.fn();
    vi.stubGlobal("URL", { ...URL, createObjectURL, revokeObjectURL });
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    (fetch as any).mockResolvedValue({ ok: true, blob: () => Promise.resolve(new Blob(["%PDF"])) });

    const edits = { pages: [] };
    await expect(api.savePdfEdits("/docs/paper.pdf", edits)).resolves.toBe("paper (edited).pdf");
    expect(fetch).toHaveBeenCalledWith(
      "/api/pdf-edit/export",
      expect.objectContaining({ body: JSON.stringify({ source: "/docs/paper.pdf", export: edits }) }),
    );
    expect(click).toHaveBeenCalled();
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:edited");
    click.mockRestore();
  });

  it("getSettings calls fetch and returns settings", async () => {
    const mockSettings = { semantic: { enabled: true } };
    (fetch as any).mockResolvedValue({
      ok: true,
      json: () => Promise.resolve(mockSettings),
    });

    const settings = await api.getSettings();
    expect(fetch).toHaveBeenCalledWith("/api/settings");
    expect(settings).toEqual(mockSettings);
  });

  it("updateSettings sends patch request", async () => {
    const patch = { semantic: { enabled: false } };
    (fetch as any).mockResolvedValue({
      ok: true,
      json: () => Promise.resolve(patch),
    });

    await api.updateSettings(patch);
    expect(fetch).toHaveBeenCalledWith("/api/settings", expect.objectContaining({
      method: "PATCH",
      body: JSON.stringify(patch),
    }));
  });

  it("fetches the custom integration authoring prompt as text", async () => {
    (fetch as any).mockResolvedValue({
      ok: true,
      text: () => Promise.resolve("GENERATE A MANIFEST"),
    });

    await expect(api.customIntegrationAuthoringPrompt()).resolves.toBe(
      "GENERATE A MANIFEST",
    );
    expect(fetch).toHaveBeenCalledWith(
      "/api/integrations/custom/authoring-prompt",
    );
  });

  it("sends the selected query when probing a custom integration", async () => {
    const report = { ok: true };
    (fetch as any).mockResolvedValue({
      ok: true,
      json: () => Promise.resolve(report),
    });

    await expect(
      api.customIntegrationProbe(
        'id = "example"',
        { token: "secret" },
        "protein folding",
      ),
    ).resolves.toEqual(report);
    expect(fetch).toHaveBeenCalledWith(
      "/api/integrations/custom/probe",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          manifest: 'id = "example"',
          secrets: { token: "secret" },
          query: "protein folding",
        }),
      }),
    );
  });

  it("uses workspace registry endpoints", async () => {
    (fetch as any).mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ active_workspace_id: "a", workspaces: [], open_elsewhere: [] }),
    });

    await api.listWorkspaces();
    expect(fetch).toHaveBeenLastCalledWith("/api/workspaces");
    await api.createWorkspace("Second");
    expect(fetch).toHaveBeenLastCalledWith(
      "/api/workspaces",
      expect.objectContaining({ method: "POST", body: JSON.stringify({ name: "Second" }) }),
    );
    await api.renameWorkspace("b", "Renamed");
    expect(fetch).toHaveBeenLastCalledWith(
      "/api/workspaces/b",
      expect.objectContaining({ method: "PATCH", body: JSON.stringify({ name: "Renamed" }) }),
    );
    await api.switchWorkspace("b");
    expect(fetch).toHaveBeenLastCalledWith(
      "/api/workspaces/b/activate",
      expect.objectContaining({ method: "POST" }),
    );
    await api.deleteWorkspace("b");
    expect(fetch).toHaveBeenLastCalledWith(
      "/api/workspaces/b",
      expect.objectContaining({ method: "DELETE" }),
    );
  });

  it("updateBookmarkNote sends a PATCH with the note body", async () => {
    (fetch as any).mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ id: "b1", note: "hi" }),
    });

    await api.updateBookmarkNote("b1", "hi");
    expect(fetch).toHaveBeenCalledWith(
      "/api/bookmarks/b1",
      expect.objectContaining({ method: "PATCH", body: JSON.stringify({ note: "hi" }) }),
    );
  });

  it("clusterBookmarks posts bookmark IDs", async () => {
    const result = { clusters: [], unclustered_bookmark_ids: ["b1", "b2", "b3"] };
    (fetch as any).mockResolvedValue({
      ok: true,
      json: () => Promise.resolve(result),
    });
    const query = { bookmark_ids: ["b1", "b2", "b3"], granularity: "more" as const };

    await expect(api.clusterBookmarks(query)).resolves.toEqual(result);
    expect(fetch).toHaveBeenCalledWith(
      "/api/bookmarks/clusters",
      expect.objectContaining({ method: "POST", body: JSON.stringify(query) }),
    );
  });

  it("chunkTopics posts the root and granularity", async () => {
    const result = { topics: [], sampled_chunk_count: 0 };
    (fetch as any).mockResolvedValue({
      ok: true,
      json: () => Promise.resolve(result),
    });
    const query = { root: "/library", granularity: "much_fewer" as const };

    await expect(api.chunkTopics("topics-1", query)).resolves.toEqual(result);
    expect(fetch).toHaveBeenCalledWith(
      "/api/topics/chunks",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ request_id: "topics-1", query }),
      }),
    );
  });

  it("cancelChunkTopics deletes the correlated operation", async () => {
    (fetch as any).mockResolvedValue({ ok: true });

    await api.cancelChunkTopics("topics/1");

    expect(fetch).toHaveBeenCalledWith("/api/topics/chunks/topics%2F1", {
      method: "DELETE",
    });
  });

  it("search streams results", async () => {
    const mockFileMatches = { path: "test.txt", matches: [] };
    const mockStats = { total_files: 1, total_matches: 0, duration_ms: 10 };

    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode("event: result\ndata: " + JSON.stringify(mockFileMatches) + "\n\n"));
        controller.enqueue(encoder.encode("event: complete\ndata: " + JSON.stringify(mockStats) + "\n\n"));
        controller.close();
      },
    });

    (fetch as any).mockResolvedValue({
      ok: true,
      body: stream,
    });

    const onResult = vi.fn();
    const onComplete = vi.fn();

    await api.search({ pattern: "test" } as any, onResult, onComplete);

    // Wait for stream to process
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(onResult).toHaveBeenCalledWith(mockFileMatches);
    expect(onComplete).toHaveBeenCalledWith(mockStats);
  });

  it("handles search failure", async () => {
    (fetch as any).mockResolvedValue({
      ok: false,
      status: 500,
    });

    const onResult = vi.fn();
    const onComplete = vi.fn();

    // We don't await search directly because it returns a searchId and runs streamSearch in background
    // but we can check console.error or the background promise if we had access to it.
    // streamSearch is private, so we can't test it directly easily without exposing it.
  });

  it("cancelSearch aborts the controller", async () => {
    const controller = { abort: vi.fn() };
    vi.stubGlobal("AbortController", vi.fn(function() { return controller; }));

    const searchId = await api.search({ pattern: "test" } as any, vi.fn(), vi.fn());
    await api.cancelSearch(searchId);

    expect(controller.abort).toHaveBeenCalled();
  });

  it("onEmbedProgress sets up EventSource and calls handler", async () => {
    const handler = vi.fn();
    const mockEventSource = {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      close: vi.fn(),
    };
    vi.stubGlobal("EventSource", vi.fn(function() { return mockEventSource; }));

    const close = await api.onEmbedProgress(handler);
    expect(EventSource).toHaveBeenCalledWith("/api/events");
    expect(mockEventSource.addEventListener).toHaveBeenCalledWith("embed-progress", expect.any(Function));

    const listener = mockEventSource.addEventListener.mock.calls[0][1];
    listener({ data: JSON.stringify({ progress: 0.5 }) });
    expect(handler).toHaveBeenCalledWith({ progress: 0.5 });

    close();
    expect(mockEventSource.close).toHaveBeenCalled();
  });

  it("shares one EventSource across all app event subscriptions", async () => {
    const mockEventSource = {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      close: vi.fn(),
    };
    vi.stubGlobal("EventSource", vi.fn(function() { return mockEventSource; }));

    const c1 = await api.onEmbedProgress(vi.fn());
    const c2 = await api.onEmbedDone(vi.fn());
    const c3 = await api.onEmbedError(vi.fn());
    const c4 = await api.onManagerEvent(vi.fn());
    const c5 = await api.onReindexProgress(vi.fn());

    // Only one EventSource should have been created
    expect(EventSource).toHaveBeenCalledTimes(1);

    // Closing all but the last should not close the connection
    c1(); c2(); c3(); c4();
    expect(mockEventSource.close).not.toHaveBeenCalled();

    // Closing the last one should close it
    c5();
    expect(mockEventSource.close).toHaveBeenCalledTimes(1);
  });

  it("preview calls fetch and returns PreviewData", async () => {
    const mockData = { content: "test", language: "text", line: 1 };
    (fetch as any).mockResolvedValue({
      ok: true,
      json: () => Promise.resolve(mockData),
    });

    const res = await api.preview({ path: "test.txt", line: 1, column: 1 });
    expect(fetch).toHaveBeenCalledWith("/api/preview", expect.objectContaining({
      method: "POST",
      body: JSON.stringify({ path: "test.txt", line: 1, column: 1 }),
    }));
    expect(res).toEqual(mockData);
  });

  it("listFiles calls fetch and returns file list response", async () => {
    const mockFiles = { files: [{ path: "test.txt", size_bytes: 10, file_type: "PlainText", extension: "txt" }], omitted: [] };
    (fetch as any).mockResolvedValue({
      ok: true,
      json: () => Promise.resolve(mockFiles),
    });

    const res = await api.listFiles("/root");
    expect(fetch).toHaveBeenCalledWith("/api/files?root=%2Froot");
    expect(res).toEqual(mockFiles);
  });

  it("openFile calls fetch and returns PreviewData", async () => {
    const mockData = { content: "test", language: "text", line: 1 };
    (fetch as any).mockResolvedValue({
      ok: true,
      json: () => Promise.resolve(mockData),
    });

    const res = await api.openFile("test.txt");
    expect(fetch).toHaveBeenCalledWith("/api/file", expect.objectContaining({
      method: "POST",
      body: JSON.stringify({ path: "test.txt" }),
    }));
    expect(res).toEqual(mockData);
  });

  it("renameFile calls fetch and returns the new path", async () => {
    (fetch as any).mockResolvedValue({
      ok: true,
      json: () => Promise.resolve("/root/new.txt"),
    });

    const res = await api.renameFile("/root/old.txt", "new.txt");
    expect(fetch).toHaveBeenCalledWith("/api/file/rename", expect.objectContaining({
      method: "POST",
      body: JSON.stringify({ path: "/root/old.txt", new_name: "new.txt" }),
    }));
    expect(res).toBe("/root/new.txt");
  });

  it("getFileMetadata calls fetch and returns document metadata", async () => {
    const mockData = { title: "Test Title", author: "Test Author", doi: null, created_at: "2025-04" };
    (fetch as any).mockResolvedValue({
      ok: true,
      json: () => Promise.resolve(mockData),
    });

    const res = await api.getFileMetadata("test.pdf");
    expect(fetch).toHaveBeenCalledWith("/api/file/metadata", expect.objectContaining({
      method: "POST",
      body: JSON.stringify({ path: "test.pdf" }),
    }));
    expect(res).toEqual(mockData);
  });

  it("refreshFileMetadata refreshes all metadata without a body", async () => {
    (fetch as any).mockResolvedValue({ ok: true });

    await api.refreshFileMetadata();

    expect(fetch).toHaveBeenCalledWith("/api/file/metadata/refresh", { method: "POST" });
  });

  it("refreshFileMetadata sends a path for single-file refresh", async () => {
    (fetch as any).mockResolvedValue({ ok: true });

    await api.refreshFileMetadata("/root/paper.pdf");

    expect(fetch).toHaveBeenCalledWith("/api/file/metadata/refresh", expect.objectContaining({
      method: "POST",
      body: JSON.stringify({ path: "/root/paper.pdf" }),
    }));
  });

  it("resolveAssetUrl returns correctly formatted URL", () => {
    const url = api.resolveAssetUrl("/path/to/test.pdf");
    expect(url).toBe("/asset?path=%2Fpath%2Fto%2Ftest.pdf");
  });

  it("fileCover asks for the picture at its size and passes the signal on", async () => {
    const bytes = new ArrayBuffer(4);
    (fetch as any).mockResolvedValue({ ok: true, arrayBuffer: () => Promise.resolve(bytes) });
    const { signal } = new AbortController();

    await expect(api.fileCover("/path/to/test.pdf", 96, signal)).resolves.toBe(bytes);

    expect(fetch).toHaveBeenCalledWith(
      "/api/file/cover?path=%2Fpath%2Fto%2Ftest.pdf&max_edge=96",
      { signal },
    );
  });

  it("fileCover reports a refused cover", async () => {
    (fetch as any).mockResolvedValue({ ok: false, status: 403 });

    await expect(api.fileCover("/outside.pdf", 96, new AbortController().signal))
      .rejects.toThrow("fileCover failed: 403");
  });

  it("isSemanticReady calls fetch and returns boolean", async () => {
    (fetch as any).mockResolvedValue({
      ok: true,
      json: () => Promise.resolve(true),
    });

    const res = await api.isSemanticReady();
    expect(fetch).toHaveBeenCalledWith("/api/embed/ready");
    expect(res).toBe(true);
  });

  it("getLogs calls fetch and returns string[]", async () => {
    const mockLogs = ["log1", "log2"];
    (fetch as any).mockResolvedValue({
      ok: true,
      json: () => Promise.resolve(mockLogs),
    });

    const res = await api.getLogs();
    expect(fetch).toHaveBeenCalledWith("/api/logs");
    expect(res).toEqual(mockLogs);
  });

  it("clearLogs calls fetch with DELETE", async () => {
    (fetch as any).mockResolvedValue({ ok: true });
    await api.clearLogs();
    expect(fetch).toHaveBeenCalledWith("/api/logs", { method: "DELETE" });
  });

  it("getPythonEnvs calls fetch and returns the inventory", async () => {
    const inventory = { envs: [], total_bytes: 0 };
    (fetch as any).mockResolvedValue({ ok: true, json: () => Promise.resolve(inventory) });

    const res = await api.getPythonEnvs();
    expect(fetch).toHaveBeenCalledWith("/api/worker/python-envs");
    expect(res).toBe(inventory);
  });

  it("removePythonEnvs posts the ids", async () => {
    (fetch as any).mockResolvedValue({ ok: true });

    await api.removePythonEnvs(["abc"]);
    expect(fetch).toHaveBeenCalledWith("/api/worker/python-envs/remove", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ids: ["abc"] }),
    });
  });

  it("removeCustomModel posts the engine and model", async () => {
    (fetch as any).mockResolvedValue({ ok: true });

    await api.removeCustomModel("SBERT", "org/model");
    expect(fetch).toHaveBeenCalledWith("/api/models/custom/remove", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ engine: "SBERT", model_id: "org/model" }),
    });
  });

  it("getDataPaths calls fetch and returns data paths", async () => {
    const mockData = { paths: ["/path1"] };
    (fetch as any).mockResolvedValue({
      ok: true,
      json: () => Promise.resolve(mockData),
    });

    const res = await api.getDataPaths();
    expect(fetch).toHaveBeenCalledWith("/api/data/paths");
    expect(res).toEqual(mockData);
  });

  it("openPath opens web URLs in browser mode", async () => {
    await api.openPath("https://doi.org/10.1000/xyz123");
    expect(window.open).toHaveBeenCalledWith(
      "https://doi.org/10.1000/xyz123",
      "_blank",
      "noopener,noreferrer",
    );
  });

  it("openPath does nothing for local paths in browser mode", async () => {
    await api.openPath("/some/path");
    // Just verifying it doesn't throw and coverage is recorded
    expect(window.open).not.toHaveBeenCalled();
  });

  it("getWorkerStatus calls fetch and returns WorkerStatus", async () => {
    const mockStatus = { status: "running" };
    (fetch as any).mockResolvedValue({
      ok: true,
      json: () => Promise.resolve(mockStatus),
    });

    const res = await api.getWorkerStatus();
    expect(fetch).toHaveBeenCalledWith("/api/worker/status");
    expect(res).toEqual(mockStatus);
  });

  it("killWorker calls fetch with POST", async () => {
    (fetch as any).mockResolvedValue({ ok: true });
    await api.killWorker();
    expect(fetch).toHaveBeenCalledWith("/api/worker/kill", { method: "POST" });
  });

  it("setWorkerTimeout calls fetch with PATCH", async () => {
    (fetch as any).mockResolvedValue({ ok: true });
    await api.setWorkerTimeout(60);
    expect(fetch).toHaveBeenCalledWith("/api/worker/timeout", expect.objectContaining({
      method: "PATCH",
      body: JSON.stringify({ secs: 60 }),
    }));
  });

  it("getEmbedderCapabilities calls fetch and returns the manifest", async () => {
    const manifest = {
      engines: ["SBERT"],
      roles: ["query", "passage"],
      models: [{ engine: "SBERT", model_id: "model1", size_bytes: 100 }],
    };
    (fetch as any).mockResolvedValue({
      ok: true,
      json: () => Promise.resolve(manifest),
    });

    const res = await api.getEmbedderCapabilities();
    expect(fetch).toHaveBeenCalledWith("/api/embed/capabilities");
    expect(res).toEqual(manifest);
  });

  it("getModelSize calls fetch and returns number", async () => {
    (fetch as any).mockResolvedValue({
      ok: true,
      json: () => Promise.resolve(1024),
    });

    const res = await api.getModelSize("SBERT" as any, "model1");
    expect(fetch).toHaveBeenCalledWith("/api/embed/model-size?engine=SBERT&model_id=model1");
    expect(res).toBe(1024);
  });

  it("searchCustomModels encodes its query and returns the hits", async () => {
    const hits = [{ model_id: "org/model", model_type: "bert", downloads: 5 }];
    (fetch as any).mockResolvedValue({ ok: true, json: () => Promise.resolve(hits) });

    const res = await api.searchCustomModels("SBERT", "org/a b");
    expect(fetch).toHaveBeenCalledWith("/api/embed/model-search?engine=SBERT&query=org%2Fa%20b");
    expect(res).toEqual(hits);
  });

  it("downloadModel calls fetch with POST", async () => {
    (fetch as any).mockResolvedValue({ ok: true, status: 202 });
    const selected = { model: "m1", engine: "SBERT", dimension: 384 };
    await api.downloadModel(selected as any);
    expect(fetch).toHaveBeenCalledWith("/api/embed/download", expect.objectContaining({
      method: "POST",
      body: JSON.stringify({ selected }),
    }));
  });

  it("buildIndex calls fetch with POST", async () => {
    (fetch as any).mockResolvedValue({ ok: true, status: 202 });
    const selected = { model: "m1", engine: "SBERT", dimension: 384 };
    await api.buildIndex("/root", selected as any);
    expect(fetch).toHaveBeenCalledWith("/api/embed/build", expect.objectContaining({
      method: "POST",
      body: JSON.stringify({ root: "/root", selected }),
    }));
  });

  it("indexActivity, continueIndexJob and retryFailedDocuments hit their own routes", async () => {
    const selected = { model: "m1", engine: "SBERT", dimension: 384 } as any;
    (fetch as any).mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ root: "/root", job: null, documents: [], history: [] }),
    });
    await api.indexActivity("/a b");
    expect(fetch).toHaveBeenCalledWith("/api/embed/activity?root=%2Fa%20b");

    (fetch as any).mockResolvedValue({ ok: true, status: 202 });
    await api.continueIndexJob("/root", selected);
    expect(fetch).toHaveBeenCalledWith("/api/embed/continue", expect.objectContaining({
      method: "POST",
      body: JSON.stringify({ root: "/root", selected }),
    }));

    await api.retryFailedDocuments("/root", selected);
    expect(fetch).toHaveBeenCalledWith("/api/embed/retry-failed", expect.objectContaining({
      method: "POST",
      body: JSON.stringify({ root: "/root", selected }),
    }));
  });

  it("cancelEmbed calls fetch with DELETE", async () => {
    (fetch as any).mockResolvedValue({ ok: true, status: 204 });
    await api.cancelEmbed();
    expect(fetch).toHaveBeenCalledWith("/api/embed/cancel", { method: "DELETE" });
  });

  it("getIndexStatus calls fetch and returns IndexStatus", async () => {
    const mockStatus = { status: "ready" };
    (fetch as any).mockResolvedValue({
      ok: true,
      json: () => Promise.resolve(mockStatus),
    });

    const res = await api.getIndexStatus();
    expect(fetch).toHaveBeenCalledWith("/api/embed/status");
    expect(res).toEqual(mockStatus);
  });

  it("indexCoverage posts the roots it wants covered", async () => {
    const rows = [{ root: "/root", indexable: 3, covered: 1, complete: false }];
    (fetch as any).mockResolvedValue({ ok: true, json: () => Promise.resolve(rows) });

    const res = await api.indexCoverage(["/root"]);
    expect(fetch).toHaveBeenCalledWith("/api/embed/coverage", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ roots: ["/root"] }),
    });
    expect(res).toEqual(rows);
  });

  it("deleteIndex calls fetch with DELETE", async () => {
    (fetch as any).mockResolvedValue({ ok: true, status: 204 });
    await api.deleteIndex();
    expect(fetch).toHaveBeenCalledWith("/api/embed/index", { method: "DELETE" });
  });

  it("starts generation tasks with request ids and receives their shared stream", async () => {
    (fetch as any).mockResolvedValue({ ok: true, status: 204 });
    await api.explainRelatedDocument("relation-1", "/docs/a.pdf", "/docs/b.pdf");
    expect(fetch).toHaveBeenLastCalledWith(
      "/api/generation/explain-related",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          request_id: "relation-1",
          anchor_path: "/docs/a.pdf",
          path: "/docs/b.pdf",
        }),
      }),
    );
    await api.summarizeDocument("summary-1", "/docs/a.pdf");
    expect(fetch).toHaveBeenLastCalledWith(
      "/api/generation/summarize",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          request_id: "summary-1",
          path: "/docs/a.pdf",
        }),
      }),
    );
    const resultsInput = {
      query: "cache",
      sources: [{ title: "a.pdf", path: "/docs/a.pdf" }],
      passages: [{ text: "Caching reduces repeated work.", source_index: 0 }],
    };
    await api.summarizeSearchResults("results-1", resultsInput);
    expect(fetch).toHaveBeenLastCalledWith(
      "/api/generation/summarize-results",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          request_id: "results-1",
          input: resultsInput,
        }),
      }),
    );

    const handler = vi.fn();
    const eventSource = {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      close: vi.fn(),
    };
    vi.stubGlobal("EventSource", vi.fn(function() { return eventSource; }));
    const close = await api.onGenerationStream(handler);
    expect(eventSource.addEventListener).toHaveBeenCalledWith(
      "generation-stream",
      expect.any(Function),
    );
    const listener = eventSource.addEventListener.mock.calls[0][1];
    listener({
      data: JSON.stringify({
        phase: "delta",
        request_id: "summary-1",
        task: "document_summary",
        delta: "Text",
      }),
    });
    expect(handler).toHaveBeenCalledWith({
      phase: "delta",
      request_id: "summary-1",
      task: "document_summary",
      delta: "Text",
    });
    close();
    expect(eventSource.close).toHaveBeenCalledOnce();
  });

  it("throws error when fetch fails", async () => {
    (fetch as any).mockResolvedValue({
      ok: false,
      status: 500,
    });

    await expect(api.getSettings()).rejects.toThrow("getSettings failed: 500");
    await expect(api.updateSettings({})).rejects.toThrow("updateSettings failed: 500");
    await expect(api.preview({} as any)).rejects.toThrow("Preview failed: 500");
    await expect(api.listFiles("/")).rejects.toThrow("listFiles failed: 500");
    await expect(api.openFile("test")).rejects.toThrow("openFile failed: 500");
    await expect(api.isSemanticReady()).rejects.toThrow("isSemanticReady failed: 500");
    await expect(api.getLogs()).rejects.toThrow("getLogs failed: 500");
    await expect(api.clearLogs()).rejects.toThrow("clearLogs failed: 500");
    await expect(api.getPythonEnvs()).rejects.toThrow("getPythonEnvs failed: 500");
    await expect(api.removePythonEnvs([])).rejects.toThrow("removePythonEnvs failed: 500");
    await expect(api.removeCustomModel("SBERT", "m")).rejects.toThrow("removeCustomModel failed: 500");
    await expect(api.getDataPaths()).rejects.toThrow("getDataPaths failed: 500");
    await expect(api.getWorkerStatus()).rejects.toThrow("getWorkerStatus failed: 500");
    await expect(api.killWorker()).rejects.toThrow("killWorker failed: 500");
    await expect(api.setWorkerTimeout(1)).rejects.toThrow("setWorkerTimeout failed: 500");
    await expect(api.getEmbedderCapabilities()).rejects.toThrow(
      "getEmbedderCapabilities failed: 500",
    );
    await expect(api.getModelSize("SBERT" as any, "m")).rejects.toThrow("getModelSize failed: 500");
    await expect(api.downloadModel({} as any)).rejects.toThrow("downloadModel failed: 500");
    await expect(api.buildIndex("/", {} as any)).rejects.toThrow("buildIndex failed: 500");
    await expect(api.cancelEmbed()).rejects.toThrow("cancelEmbed failed: 500");
    await expect(api.getIndexStatus()).rejects.toThrow("getIndexStatus failed: 500");
    await expect(api.deleteIndex()).rejects.toThrow("deleteIndex failed: 500");
    await expect(api.indexActivity("/")).rejects.toThrow("indexActivity failed: 500");
    await expect(api.continueIndexJob("/", {} as any)).rejects.toThrow(
      "continueIndexJob failed: 500",
    );
    await expect(api.retryFailedDocuments("/", {} as any)).rejects.toThrow(
      "retryFailedDocuments failed: 500",
    );
  });

  it.each<[string, (api: HttpSearchApi) => Promise<unknown>, Record<string, unknown>, boolean]>([
    ["status", (api) => api.lovmStatus(), {}, true],
    ["open", (api) => api.lovmOpen("/a.md", "Text"), { path: "/a.md", text: "Text" }, true],
    ["edit", (api) => api.lovmEdit("/a.md", "Text", 2, 3), { path: "/a.md", text: "Text", cursor: 2, revision: 3 }, false],
    ["close", (api) => api.lovmClose("/a.md"), { path: "/a.md" }, false],
    ["run_idle", (api) => api.lovmRunIdle("/a.md"), { path: "/a.md" }, false],
    ["lens", (api) => api.lovmLens("/a.md", { kind: "tone", axis: "warmth" }), { path: "/a.md", lens: { kind: "tone", axis: "warmth" } }, true],
    ["state_at", (api) => api.lovmStateAt("/a.md", 4), { path: "/a.md", offset: 4 }, true],
    ["set_brief", (api) => api.lovmSetBrief("/a.md", BRIEF), { path: "/a.md", brief: BRIEF }, false],
    ["dismiss", (api) => api.lovmDismiss("/a.md", 5, "filler", null, "Meant"), { path: "/a.md", sentence: 5, badge: "filler", decision: null, reason: "Meant" }, false],
    ["restore", (api) => api.lovmRestore("/a.md", 5, "decision", "mine"), { path: "/a.md", sentence: 5, badge: "decision", decision: "mine" }, false],
    ["save_draft", (api) => api.lovmSaveDraft("/a.md", "First"), { path: "/a.md", name: "First" }, true],
    ["delete_draft", (api) => api.lovmDeleteDraft("/a.md", "d1"), { path: "/a.md", draft_id: "d1" }, false],
    ["compare_draft", (api) => api.lovmCompareDraft("/a.md", "d1"), { path: "/a.md", draft_id: "d1" }, true],
    ["explain", (api) => api.lovmExplain("r1", "/a.md", "e1"), { request_id: "r1", path: "/a.md", event_id: "e1" }, false],
    ["remark", (api) => api.lovmRemark("r1", "/a.md", 5), { request_id: "r1", path: "/a.md", sentence: 5 }, false],
    ["retry", (api) => api.lovmRetry("r1", "/a.md", 5), { request_id: "r1", path: "/a.md", sentence: 5 }, false],
    ["decisions", (api) => api.lovmDecisions(), {}, true],
    ["check_decision", (api) => api.lovmCheckDecision(DECISION), { decision: DECISION }, false],
    ["try_decision", (api) => api.lovmTryDecision("/a.md", DECISION), { path: "/a.md", decision: DECISION }, true],
    ["cancel_try", (api) => api.lovmCancelTry(), {}, false],
    ["signals", (api) => api.lovmSignals(), {}, true],
    ["validate", (api) => api.lovmValidate(), {}, false],
    ["cancel_validation", (api) => api.lovmCancelValidation(), {}, false],
    ["dictionaries", (api) => api.lovmDictionaries(), {}, true],
    ["install_dictionary", (api) => api.lovmInstallDictionary("dict"), { id: "dict" }, false],
  ])("posts lovm %s with its arguments in snake case", async (command, call, body, answers) => {
    const json = vi.fn().mockResolvedValue({ from: "server" });
    (fetch as any).mockResolvedValue(answers ? { ok: true, status: 200, json } : { ok: true, status: 204 });
    await expect(call(api)).resolves.toEqual(answers ? { from: "server" } : undefined);
    expect(fetch).toHaveBeenCalledWith(`/api/lovm/${command}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  });

  it("says what the server said when a lovm command fails", async () => {
    (fetch as any).mockResolvedValue({ ok: false, status: 409, json: async () => ({ error: "no session" }) });
    await expect(api.lovmClose("/a.md")).rejects.toThrow("lovm close failed: no session");
  });

  it("asks for the reader as it does for the generator", async () => {
    (fetch as any).mockResolvedValue({ ok: true, status: 200, json: async () => true });
    await expect(api.isReaderReady()).resolves.toBe(true);
    await api.getReaderCatalogue();
    await api.getReaderModelSize("org/reader");
    await api.loadReaderModel();
    expect((fetch as any).mock.calls).toEqual([
      ["/api/reader/ready"],
      ["/api/reader/catalogue"],
      ["/api/reader/models/size?model_id=org%2Freader"],
      ["/api/reader/load", { method: "POST" }],
    ]);
    (fetch as any).mockResolvedValue({ ok: false, status: 500 });
    await expect(api.loadReaderModel()).rejects.toThrow("loadReaderModel failed: 500");
  });

  it.each([
    ["reader-progress", "onReaderProgress"],
    ["reader-done", "onReaderDone"],
    ["reader-error", "onReaderError"],
    ["lovm-analysis", "onLovmAnalysis"],
    ["lovm-validation", "onLovmValidation"],
  ] as const)("hears %s, and lets the stream go after", async (event, subscribe) => {
    const source = { addEventListener: vi.fn(), removeEventListener: vi.fn(), close: vi.fn() };
    vi.stubGlobal("EventSource", vi.fn(function() { return source; }));
    const handler = vi.fn();
    const stop = await api[subscribe](handler);
    expect(source.addEventListener).toHaveBeenCalledWith(event, expect.any(Function));
    source.addEventListener.mock.calls[0][1]({ data: JSON.stringify({ revision: 1 }) });
    expect(handler).toHaveBeenCalledWith({ revision: 1 });
    stop();
    expect(source.close).toHaveBeenCalledOnce();
  });
});

describe("HttpSourceApi", () => {
  let api: HttpSourceApi;

  beforeEach(() => {
    api = new HttpSourceApi();
    vi.stubGlobal("fetch", vi.fn());
  });

  it("uploadFiles sends FormData", async () => {
    (fetch as any).mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ root: "/test" }),
    });

    const file = new File(["test"], "test.txt");
    const root = await api.uploadFiles([file]);

    expect(fetch).toHaveBeenCalledWith("/api/upload", expect.objectContaining({
      method: "POST",
      body: expect.any(FormData),
    }));
    expect(root).toBe("/test");
  });

  it("deleteFile sends DELETE request", async () => {
    (fetch as any).mockResolvedValue({ ok: true, status: 204 });
    await api.deleteFile("test.txt");
    expect(fetch).toHaveBeenCalledWith("/api/upload?path=test.txt", { method: "DELETE" });
    expect(api.deletionKind).toBe("permanent");
  });

  it("deleteAll sends DELETE request", async () => {
    (fetch as any).mockResolvedValue({ ok: true, status: 204 });
    await api.deleteAll();
    expect(fetch).toHaveBeenCalledWith("/api/upload/all", { method: "DELETE" });
  });

  it("throws error when fetch fails", async () => {
    (fetch as any).mockResolvedValue({ ok: false, status: 500 });
    await expect(api.uploadFiles([])).rejects.toThrow("Upload failed: 500");
    await expect(api.deleteFile("test")).rejects.toThrow("Delete failed: 500");
    await expect(api.deleteAll()).rejects.toThrow("Delete all failed: 500");
  });
});
