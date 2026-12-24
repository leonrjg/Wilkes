import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../services";
import { useViewerStore } from "../stores/useViewerStore";
import { useEditorStore } from "../stores/useEditorStore";
import { editorSetup } from "../lib/editorSetup";
import { markdownLivePreview } from "../lib/markdownLivePreview";
import { useSettingsStore } from "../stores/useSettingsStore";
import type { Settings } from "../lib/types";
import DocumentEditor from "./DocumentEditor";

vi.mock("../services", () => ({
  api: {
    cancelCompletion: vi.fn().mockResolvedValue(undefined),
    completionFeedback: vi.fn().mockResolvedValue(undefined),
    getSessionSteering: vi.fn().mockResolvedValue({ documents: [], suppressions: [] }),
    onCompletion: vi.fn().mockResolvedValue(vi.fn()),
    requestCompletion: vi.fn().mockResolvedValue(undefined),
    resetSessionSteering: vi.fn().mockResolvedValue(undefined),
    saveDocument: vi.fn().mockResolvedValue(undefined),
    resolveAssetUrl: vi.fn((path: string) => `asset://${path}`),
  },
}));

// CodeMirror is stubbed for these tests; the live preview is exercised
// against the real one in its own suite.
vi.mock("../lib/markdownLivePreview", () => ({
  markdownLivePreview: vi.fn(() => []),
}));

const setLineNumbers = vi.fn();
vi.mock("../lib/editorSetup", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/editorSetup")>()),
  editorSetup: vi.fn(() => ({ extension: [], setLineNumbers })),
}));

describe("DocumentEditor grounded completion", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useEditorStore.setState({ buffers: {}, activeEditorPath: null });
  });

  it("offers Save only for the focused dirty editor and writes its current text", async () => {
    const path = "/library/draft.md";
    useViewerStore.setState({
      panes: [{ id: "p", activeTabId: "t" }], focusedPaneId: "p",
      tabs: [{ id: "t", paneId: "p", path, history: [], historyIndex: 0 }] as never,
    });
    useEditorStore.getState().ensureBuffer(path, "Original");
    useEditorStore.getState().updateBuffer(path, "Edited", 6);
    render(<DocumentEditor content="Original" language="markdown" documentPath={path} semanticReady generationReady />);
    expect(useEditorStore.getState().saveActive?.path).toBe(path);
    await act(async () => useEditorStore.getState().saveActive!.run());
    expect(api.saveDocument).toHaveBeenCalledWith(path, "Edited");
    expect(useEditorStore.getState().saveActive).toBeUndefined();
    act(() => useViewerStore.getState().clear());
  });

  it("regenerates with every suggestion already shown at the cursor", async () => {
    const path = "/library/draft.md";
    const store = useEditorStore.getState();
    store.ensureBuffer(path, "Existing claim.");
    store.beginCompletion(path, "first");
    store.applyCompletionEvent(path, "first", {
      kind: "shown",
      text: "A repetitive continuation.",
      mode: "append",
    });

    render(
      <DocumentEditor
        content="Existing claim."
        language="markdown"
        documentPath={path}
        semanticReady
        generationReady
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Regenerate completion" }));

    await waitFor(() => expect(api.requestCompletion).toHaveBeenCalledOnce());
    expect(api.requestCompletion).toHaveBeenCalledWith(
      expect.stringMatching(/^completion-/),
      expect.objectContaining({
        path,
        text: "Existing claim.",
        avoid_suggestions: ["A repetitive continuation."],
      }),
    );
  });

  it("shows estimated context-window usage in the inspector", async () => {
    const path = "/library/draft.md";
    const store = useEditorStore.getState();
    store.ensureBuffer(path, "Existing claim.");
    store.beginCompletion(path, "first");
    store.applyCompletionEvent(path, "first", {
      kind: "context",
      composition: {
        windowTokens: 32_768,
        usedTokens: 8_192,
        docCoverage: { kind: "full" },
        retrievalTokens: 4_000,
        docTokens: 3_500,
        scopeMode: "library",
      },
    });
    store.applyCompletionEvent(path, "first", {
      kind: "shown",
      text: "A grounded continuation.",
      mode: "append",
    });

    render(
      <DocumentEditor
        content="Existing claim."
        language="markdown"
        documentPath={path}
        semanticReady
        generationReady
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Inspect" }));

    expect(screen.getByText(/Estimated context use: 8,192 \/ 32,768 tokens \(25%\)/))
      .toBeInTheDocument();
    expect(screen.getByRole("progressbar", { name: "Estimated context window usage" }))
      .toHaveAttribute("aria-valuenow", "25");
  });

  it("excludes and restores an inspector source and regenerates with each scope change", async () => {
    const path = "/library/draft.md";
    const sourcePath = "/library/source.pdf";
    const store = useEditorStore.getState();
    store.ensureBuffer(path, "Existing claim.");
    store.beginCompletion(path, "first");
    store.applyCompletionEvent(path, "first", {
      kind: "retrieval",
      hyde_query: "Likely continuation",
      sources: [{
        path: sourcePath,
        title: "Source",
        page: 3,
        chunkIds: ["7"],
        score: 0.81,
        pinned: false,
      }],
    });
    store.applyCompletionEvent(path, "first", {
      kind: "shown",
      text: "A grounded continuation.",
      mode: "append",
    });

    render(
      <DocumentEditor
        content="Existing claim."
        language="markdown"
        documentPath={path}
        semanticReady
        generationReady
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Inspect" }));
    fireEvent.click(screen.getByRole("button", {
      name: "Remove Source from completion context",
    }));

    await waitFor(() => expect(api.requestCompletion).toHaveBeenCalledTimes(1));
    expect(useEditorStore.getState().buffers[path].scope.excluded).toEqual([sourcePath]);
    expect(api.requestCompletion).toHaveBeenLastCalledWith(
      expect.stringMatching(/^completion-/),
      expect.objectContaining({
        scope: { mode: "library", pinned: [], excluded: [sourcePath] },
      }),
    );

    fireEvent.click(screen.getByRole("button", {
      name: "Restore source.pdf to completion context",
    }));

    await waitFor(() => expect(api.requestCompletion).toHaveBeenCalledTimes(2));
    expect(useEditorStore.getState().buffers[path].scope.excluded).toEqual([]);
    expect(api.requestCompletion).toHaveBeenLastCalledWith(
      expect.stringMatching(/^completion-/),
      expect.objectContaining({
        scope: { mode: "library", pinned: [], excluded: [] },
      }),
    );
  });

  it("edits Markdown in live preview and other languages as plain source", () => {
    const store = useEditorStore.getState();
    store.ensureBuffer("/library/draft.md", "# Draft");
    store.ensureBuffer("/library/data.json", "{}");

    const { unmount } = render(
      <DocumentEditor content="# Draft" language="markdown" documentPath="/library/draft.md" semanticReady generationReady />,
    );
    expect(markdownLivePreview).toHaveBeenCalledWith(expect.objectContaining({
      documentPath: "/library/draft.md",
      dark: false,
    }));
    unmount();

    vi.mocked(markdownLivePreview).mockClear();
    render(
      <DocumentEditor content="{}" language="json" documentPath="/library/data.json" semanticReady generationReady />,
    );
    expect(markdownLivePreview).not.toHaveBeenCalled();
  });

  it("follows the line-number setting without remounting the editor", () => {
    useSettingsStore.setState({ settings: { editor_line_numbers: false } as Settings });
    useEditorStore.getState().ensureBuffer("/library/data.json", "{}");
    render(
      <DocumentEditor content="{}" language="json" documentPath="/library/data.json" semanticReady generationReady />,
    );
    expect(editorSetup).toHaveBeenCalledOnce();
    expect(editorSetup).toHaveBeenCalledWith({ lineNumbers: false, prose: false });

    act(() => {
      useSettingsStore.setState({ settings: { editor_line_numbers: true } as Settings });
    });
    expect(editorSetup).toHaveBeenCalledOnce();
    expect(setLineNumbers).toHaveBeenLastCalledWith(expect.anything(), true);
  });

  it("lays Markdown out as prose, with line numbers as set", () => {
    useSettingsStore.setState({ settings: { editor_line_numbers: true } as Settings });
    useEditorStore.getState().ensureBuffer("/library/draft.md", "# Draft");
    render(
      <DocumentEditor content="# Draft" language="markdown" documentPath="/library/draft.md" semanticReady generationReady />,
    );
    expect(editorSetup).toHaveBeenCalledWith({ lineNumbers: true, prose: true });
  });

  it("lays plain text out as prose too, without reading it as Markdown", () => {
    useEditorStore.getState().ensureBuffer("/library/draft.txt", "# not a heading");
    render(
      <DocumentEditor content="# not a heading" language={null} documentPath="/library/draft.txt" semanticReady generationReady />,
    );
    expect(editorSetup).toHaveBeenCalledWith(expect.objectContaining({ prose: true }));
    expect(markdownLivePreview).not.toHaveBeenCalled();
  });

  it("says what keeps completions from being offered where it would say it is ready", () => {
    useEditorStore.getState().ensureBuffer("/library/draft.txt", "notes");
    const { rerender } = render(
      <DocumentEditor content="notes" language={null} documentPath="/library/draft.txt" semanticReady generationReady />,
    );
    expect(screen.getByText("Ready")).toBeInTheDocument();
    rerender(
      <DocumentEditor
        content="notes"
        language={null}
        documentPath="/library/draft.txt"
        semanticReady={false}
        generationReady
        completionObstacle="No completions: semantic search is switched off"
      />,
    );
    expect(screen.queryByText("Ready")).not.toBeInTheDocument();
    expect(screen.getByText("No completions: semantic search is switched off")).toBeInTheDocument();
  });
});
