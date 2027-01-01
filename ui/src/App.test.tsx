import { render, screen, fireEvent, act, waitFor } from "@testing-library/react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import App from "./App";
import { useSettingsStore } from "./stores/useSettingsStore";
import { useSearchStore } from "./stores/useSearchStore";
import { useSemanticStore } from "./stores/useSemanticStore";
import { useChatStore } from "./stores/useChatStore";
import { useCatalogueStore } from "./stores/useCatalogueStore";
import { useBookmarksStore } from "./stores/useBookmarksStore";
import { useViewerStore } from "./stores/useViewerStore";
import { useWorkspaceStore } from "./stores/useWorkspaceStore";
import { useAgentBrowserStore } from "./stores/useBrowserStore";
import { useWindowControlsStore } from "./stores/useWindowControlsStore";
import { ToastProvider } from "./components/Toast";
import { api, source } from "./services";
import { capturePointer, pointerEvent } from "./test/pointerDrag";

// Mock services and hooks at top level
vi.mock("./services", () => ({
  api: {
    onMenuCommand: vi.fn(async (_handler: (id: string) => void) => vi.fn()),
    setMenuCommands: vi.fn(async () => {}),
    listSavedWorks: vi.fn(() => Promise.resolve([])),
    saveWork: vi.fn(),
    removeSavedWork: vi.fn(() => Promise.resolve()),
    markSavedWorkAcquired: vi.fn(() => Promise.resolve(null)),
    onEmbedProgress: vi.fn(() => Promise.resolve(() => {})),
    onEmbedDone: vi.fn(() => Promise.resolve(() => {})),
    onEmbedError: vi.fn(() => Promise.resolve(() => {})),
    onManagerEvent: vi.fn(() => Promise.resolve(() => {})),
    onReindexProgress: vi.fn(() => Promise.resolve(() => {})),
    onFileMetadataUpdated: vi.fn(() => Promise.resolve(() => {})),
    onFileListChanged: vi.fn(() => Promise.resolve(() => {})),
    onResearchStateUpdated: vi.fn(() => Promise.resolve(() => {})),
    onIntegrationsUpdated: vi.fn(() => Promise.resolve(() => {})),
    onRootsRelocated: vi.fn(() => Promise.resolve(() => {})),
    onBookmarkClusterLabelled: vi.fn(() => Promise.resolve(() => {})),
    onChunkTopicLabelled: vi.fn(() => Promise.resolve(() => {})),
    onCatalogueDownloadProgress: vi.fn(() => Promise.resolve(() => {})),
    onCatalogueCourseProgress: vi.fn(() => Promise.resolve(() => {})),
    onCatalogueSyncProgress: vi.fn(() => Promise.resolve(() => {})),
    listWorkspaces: vi.fn(() => Promise.resolve({
      active_workspace_id: "workspace-1",
      workspaces: [{ id: "workspace-1", name: "Default", roots: [], active_root: "/test/dir" }],
      open_elsewhere: [],
    })),
    onNativeOpen: vi.fn(() => Promise.resolve(() => {})),
    nativeOpenReady: vi.fn(() => Promise.resolve([])),
    listTags: vi.fn(() => Promise.resolve([])),
    listSmartCollections: vi.fn(() => Promise.resolve([])),
    isGenerationReady: vi.fn(() => Promise.resolve(false)),
    getSettings: vi.fn(() => Promise.resolve({
      favorites: [],
      recent_dirs: [],
      last_directory: "/test/dir",
      respect_gitignore: true,
      max_file_size: 1024,
      theme: "Dark",
      search_prefer_semantic: false,
      semantic: { enabled: true, index_path: null, worker_timeout_secs: 300, embed_batch_size: 16 },
      generation: {
        enabled: false,
        engine: "candle",
        model: null,
        device: null,
        ollama_url: "http://127.0.0.1:11434",
        sampling_overrides: {},
      },
      supported_extensions: ["ts"],
    })),
    getLogs: vi.fn(() => Promise.resolve([])),
    getEmbedderCapabilities: vi.fn(() =>
      Promise.resolve({ engines: ["SBERT"], roles: ["query", "passage"], models: [] }),
    ),
    getIndexStatus: vi.fn(() => Promise.resolve(null)),
    isSemanticReady: vi.fn(() => Promise.resolve(true)),
    getDataPaths: vi.fn(() => Promise.resolve({ app_data: "", workspace: "" })),
    listFiles: vi.fn(() => Promise.resolve({ files: [], omitted: [] })),
  },
  source: {
    type: "desktop",
    pickDirectory: vi.fn(),
    importFiles: vi.fn(() => Promise.resolve([])),
    pathKinds: vi.fn(() => Promise.resolve([])),
    readClipboardFiles: vi.fn(() => Promise.resolve([])),
  },
  isTauri: true,
}));

type DropPayload = { type: string; paths?: string[]; position?: { x: number; y: number } };
const dropHandlers: ((event: { payload: DropPayload }) => unknown)[] = [];

const setWindowTitle = vi.fn((_title: string) => Promise.resolve());
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: vi.fn(() => ({
    setTitle: setWindowTitle,
    // Drops are heard on the window: a window holding a browser pane does not
    // report them to its webview.
    onDragDropEvent: vi.fn((handler) => {
      dropHandlers.push(handler);
      return Promise.resolve(() => {});
    }),
  })),
}));

/** Deliver a native drop to the handler App registered, at the window position
 *  the shell reports it under — physical pixels, as Tauri sends them. */
async function drop(paths: string[], position = { x: 0, y: 0 }) {
  const handler = dropHandlers[dropHandlers.length - 1];
  expect(handler).toBeDefined();
  await act(async () => {
    await handler({ payload: { type: "drop", paths, position } });
  });
}

/** Deliver the shell's report that a drag is over the window. */
async function dragOver(position: { x: number; y: number }) {
  const handler = dropHandlers[dropHandlers.length - 1];
  expect(handler).toBeDefined();
  await act(async () => {
    await handler({ payload: { type: "over", position } });
  });
}

vi.mock("./hooks/useTauriEvents", () => ({ useTauriEvents: vi.fn() }));
vi.mock("@leonrjg/wilkes-reader", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  CodeViewer: () => <div data-testid="code-viewer">CodeViewer</div>,
  PdfViewer: () => <div data-testid="pdf-viewer">PdfViewer</div>,
}));
vi.mock("./components/SettingsModal", () => ({
  default: ({ isOpen, initialTab }: any) =>
    isOpen ? (
      <div data-testid="settings-modal" data-initial-tab={initialTab ?? ""}>
        Settings Modal
      </div>
    ) : null,
}));
vi.mock("./components/ChatPane", () => ({
  default: ({ pane }: any) => <div data-testid="chat-pane">{pane.id}</div>,
}));
vi.mock("./components/CataloguePane", () => ({
  default: ({ pane }: any) => <div data-testid="catalogue-pane">{pane.id}</div>,
}));

const bookmarkPaneActions = {
  openPane: useBookmarksStore.getState().openPane,
  closePane: useBookmarksStore.getState().closePane,
};
const viewerSessionActions = {
  restoreSession: useViewerStore.getState().restoreSession,
};

/** A pane entry as App reads it; the pane itself is stubbed above. */
function chatPane(id: string) {
  return { id, session: null, opening: false, contextFiles: [], activeDoc: null } as any;
}

/** The docked panes, left to right as the layout places them. */
function dockedPanes() {
  return Array.from(document.querySelectorAll<HTMLElement>("[data-dock] [data-docked-pane]"))
    .sort((a, b) => Number(a.style.order) - Number(b.style.order))
    .map((element) => element.dataset.dockedPane);
}

/** jsdom lays nothing out: each docked pane is given a 300px column, placed
 *  by its flex order from x = 1000. */
function layOutDockedPanes() {
  for (const element of document.querySelectorAll<HTMLElement>("[data-docked-pane]")) {
    element.getBoundingClientRect = () => {
      const left = 1000 + Number(element.style.order) * 300;
      return { left, right: left + 300, width: 300, top: 40, bottom: 840, height: 800, x: left, y: 40 } as DOMRect;
    };
  }
}

describe("App", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dropHandlers.length = 0;
    localStorage.clear();
    useSettingsStore.setState({
      load: vi.fn().mockResolvedValue(undefined),
      directory: "/test/dir",
      favorites: [],
      recentDirs: [],
      setDirectory: vi.fn(),
      addFavorite: vi.fn(),
      removeFavorite: vi.fn(),
      applySettingsPatch: vi.fn(),
      setIndexing: vi.fn(),
    });
    useSemanticStore.setState({
      refreshCurrentRootStatus: vi.fn().mockResolvedValue(false),
      handleIndexUpdated: vi.fn().mockResolvedValue(undefined),
      readyForCurrentRoot: false,
      status: "idle",
      buildRoot: null,
      indexStatus: null,
      error: null,
    } as any);
    useSearchStore.setState({
      results: [],
      stats: null,
      searching: false,
      hasQuery: false,
    });
    useChatStore.setState({
      panesVisible: false,
      panes: [],
      focusedPane: null,
      showPanes: vi.fn().mockResolvedValue(undefined),
      hidePanes: vi.fn(),
      newPane: vi.fn().mockResolvedValue(undefined),
      loadBackends: vi.fn().mockResolvedValue(undefined),
      backends: [],
    });
    useCatalogueStore.setState({
      panesVisible: false,
      panes: [],
      focusedPane: null,
    });
    useBookmarksStore.setState({
      ...bookmarkPaneActions,
      bookmarks: [],
      filterText: "",
      scope: "all",
      paneOpen: false,
      load: vi.fn().mockResolvedValue(undefined),
    });
    useViewerStore.setState({
      panes: [], focusedPaneId: null,
      tabs: [],
      sessionHydrated: false,
      restoreSession: viewerSessionActions.restoreSession,
    });
  });

  it("renders correctly", async () => {
    await act(async () => {
      render(
        <ToastProvider>
          <App />
        </ToastProvider>
      );
    });
    expect(screen.getByPlaceholderText("Search…")).toBeInTheDocument();
    expect(screen.getByText("Open")).toBeInTheDocument();
  });

  it("titles the window after the workspace, root and active document", async () => {
    await act(async () => {
      render(
        <ToastProvider>
          <App />
        </ToastProvider>
      );
    });
    await waitFor(() => expect(document.title).toBe("dir — Default — Wilkes"));

    const match = {
      path: "/test/dir/notes.txt",
      origin: { TextFile: { line: 1, col: 0 } },
    } as const;
    act(() => {
      useViewerStore.setState({
        panes: [{ id: "pane", activeTabId: "tab-1" }],
        focusedPaneId: "pane",
        tabs: [{
          id: "tab-1",
          paneId: "pane",
          path: match.path,
          match,
          history: [match],
          historyIndex: 0,
          previewData: {
            Text: {
              content: "Notes",
              language: "text",
              highlight_line: 1,
              highlight_range: { start: 0, end: 0 },
            },
          },
          previewLoading: false,
          previewError: null,
          pdfLoadAttempt: 0,
          visit: 0,
          metadata: null,
          metadataStatus: "idle",
          requestId: 1,
        }],
      });
    });

    expect(document.title).toBe("notes.txt — dir — Default — Wilkes");
    expect(setWindowTitle).toHaveBeenLastCalledWith("notes.txt — dir — Default — Wilkes");
  });

  it("loads settings on mount", async () => {
    const loadMock = vi.fn().mockResolvedValue(undefined);
    useSettingsStore.setState({ load: loadMock });

    await act(async () => {
      render(
        <ToastProvider>
          <App />
        </ToastProvider>
      );
    });

    expect(loadMock).toHaveBeenCalled();
  });

  it("restores the viewer session after settings are ready", async () => {
    let finishSettings: (() => void) | undefined;
    const loadSettings = vi.fn(
      () => new Promise<void>((resolve) => {
        finishSettings = resolve;
      }),
    );
    const restoreSession = vi.fn().mockResolvedValue(undefined);
    useSettingsStore.setState({ load: loadSettings });
    useViewerStore.setState({ restoreSession });

    render(
      <ToastProvider>
        <App />
      </ToastProvider>,
    );

    await waitFor(() => expect(loadSettings).toHaveBeenCalledTimes(1));
    expect(restoreSession).not.toHaveBeenCalled();

    await act(async () => finishSettings?.());

    expect(restoreSession).toHaveBeenCalledTimes(1);
  });

  it("opens settings modal when clicked", async () => {
    await act(async () => {
      render(
        <ToastProvider>
          <App />
        </ToastProvider>
      );
    });

    const settingsButton = screen.getByRole("button", { name: "Settings" });
    fireEvent.click(settingsButton);

    expect(screen.getByTestId("settings-modal")).toBeInTheDocument();
  });

  it("toggles the chat panes from the navbar button", async () => {
    const showPanes = vi.fn().mockResolvedValue(undefined);
    const hidePanes = vi.fn();
    useChatStore.setState({ panesVisible: false, showPanes, hidePanes });

    render(
      <ToastProvider>
        <App />
      </ToastProvider>
    );

    fireEvent.click(screen.getByRole("button", { name: "Ask the documents" }));
    expect(showPanes).toHaveBeenCalledTimes(1);
    expect(hidePanes).not.toHaveBeenCalled();

    act(() => {
      useChatStore.setState({ panesVisible: true, panes: [chatPane("chat-1")] });
    });

    fireEvent.click(screen.getByRole("button", { name: "Ask the documents" }));
    expect(hidePanes).toHaveBeenCalledTimes(1);
    expect(showPanes).toHaveBeenCalledTimes(1);
  });

  it("opens another chat pane, on a chosen agent, from the agent menu", async () => {
    const newPane = vi.fn().mockResolvedValue(undefined);
    useChatStore.setState({
      panesVisible: true,
      panes: [chatPane("chat-1"), chatPane("chat-2")],
      newPane,
      backends: [
        {
          backend: "Codex",
          label: "Codex",
          available: true,
          unavailable_reason: null,
          auth_note: "",
        } as any,
      ],
    });

    render(
      <ToastProvider>
        <App />
      </ToastProvider>
    );
    expect(screen.getAllByTestId("chat-pane").map((pane) => pane.textContent)).toEqual([
      "chat-1",
      "chat-2",
    ]);

    fireEvent.click(screen.getByRole("button", { name: "Choose chat agent" }));
    fireEvent.click(await screen.findByText("New chat pane"));
    expect(newPane).toHaveBeenLastCalledWith(undefined);
    await waitFor(() => expect(screen.queryByText("New chat pane")).not.toBeInTheDocument());

    fireEvent.click(screen.getByRole("button", { name: "Choose chat agent" }));
    fireEvent.click(await screen.findByText("● Codex"));
    expect(newPane).toHaveBeenLastCalledWith("Codex");
  });

  it("opens another literature pane from its menu, beside the ones open", async () => {
    useCatalogueStore.setState({
      panesVisible: true,
      panes: [{ id: "catalogue-a" } as any, { id: "catalogue-b" } as any],
    });
    const newPane = vi.spyOn(useCatalogueStore.getState(), "newPane");
    useCatalogueStore.setState({ newPane });

    render(
      <ToastProvider>
        <App />
      </ToastProvider>
    );
    expect(screen.getAllByTestId("catalogue-pane").map((pane) => pane.textContent)).toEqual([
      "catalogue-a",
      "catalogue-b",
    ]);
    expect(screen.getByRole("button", { name: "Catalogues and literature" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    fireEvent.click(screen.getByRole("button", { name: "Literature pane options" }));
    fireEvent.click(await screen.findByText("New literature pane"));
    expect(newPane).toHaveBeenCalledTimes(1);
    expect(useCatalogueStore.getState().panes.map((pane) => pane.id)).toHaveLength(3);
  });

  it("offers the agent's browser only once an agent has used it, and marks the icon while it browses", async () => {
    useAgentBrowserStore.setState({ url: null, busy: false, paneOpen: false });
    render(
      <ToastProvider>
        <App />
      </ToastProvider>
    );
    expect(screen.getByRole("button", { name: "Browser pane" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Browser pane options" })).toBeNull();
    expect(screen.queryByLabelText("An agent is browsing")).toBeNull();

    act(() => {
      useAgentBrowserStore.getState().applyPageEvent({ kind: "busy", busy: true });
    });
    expect(screen.getByLabelText("An agent is browsing")).toBeInTheDocument();

    act(() => {
      useAgentBrowserStore.getState().applyPageEvent({ kind: "loaded", url: "https://dl.acm.org/doi/pdf/1" });
      useAgentBrowserStore.getState().applyPageEvent({ kind: "busy", busy: false });
    });
    expect(screen.queryByLabelText("An agent is browsing")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Browser pane options" }));
    fireEvent.click(await screen.findByText("Agent browser"));
    expect(useAgentBrowserStore.getState().paneOpen).toBe(true);
    act(() => {
      useAgentBrowserStore.setState({ url: null, busy: false, paneOpen: false });
    });
  });

  it("opens bookmarks in This file scope when a document was opened while the pane was closed", () => {
    const match = {
      path: "/tmp/current.txt",
      origin: { TextFile: { line: 1, col: 0 } },
    } as const;
    useViewerStore.setState({
      panes: [{ id: "pane", activeTabId: "current-tab" }],
      focusedPaneId: "pane",
      tabs: [{
        id: "current-tab",
        paneId: "pane",
        path: match.path,
        match,
        history: [match],
        historyIndex: 0,
        previewData: {
          Text: {
            content: "Current document",
            language: "text",
            highlight_line: 1,
            highlight_range: { start: 0, end: 0 },
          },
        },
        previewLoading: false,
        previewError: null,
        pdfLoadAttempt: 0,
        visit: 0,
        metadata: null,
        metadataStatus: "idle",
        requestId: 1,
      }],
    });

    render(
      <ToastProvider>
        <App />
      </ToastProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Bookmarks" }));

    expect(useBookmarksStore.getState()).toMatchObject({
      paneOpen: true,
      scope: "current",
    });
  });

  it("handles sidebar resizing", async () => {
    await act(async () => {
      render(
        <ToastProvider>
          <App />
        </ToastProvider>
      );
    });

    const resizer = document.querySelector(".cursor-col-resize");
    expect(resizer).toBeInTheDocument();

    if (resizer) {
      fireEvent.mouseDown(resizer);
      fireEvent.mouseMove(window, { clientX: 400 });
      fireEvent.mouseUp(window);
    }
  });

  it("folds the search header away and back, keeping what was typed", async () => {
    await act(async () => {
      render(
        <ToastProvider>
          <App />
        </ToastProvider>
      );
    });

    const input = screen.getByPlaceholderText("Search…");
    fireEvent.change(input, { target: { value: "entropy" } });
    const header = document.getElementById("search-header");

    fireEvent.click(screen.getByRole("button", { name: "Hide search bar" }));
    expect(header).toHaveClass("hidden");
    const show = screen.getByRole("button", { name: "Show search bar" });
    expect(show).toHaveAttribute("aria-expanded", "false");

    fireEvent.click(show);
    expect(header).not.toHaveClass("hidden");
    expect(screen.getByPlaceholderText("Search…")).toHaveValue("entropy");
  });

  it("keeps the title row, and with it the search, where the window's controls are in it", async () => {
    useWindowControlsStore.setState({ controls: { width: 86, height: 40 } });
    try {
      await act(async () => {
        render(
          <ToastProvider>
            <App />
          </ToastProvider>
        );
      });

      fireEvent.click(screen.getByRole("button", { name: "Hide workspace bar" }));
      expect(document.getElementById("search-header")).not.toHaveClass("hidden");
      expect(document.getElementById("source-row")).toHaveClass("hidden");

      // Reaching for the search leaves the row under it folded.
      fireEvent.keyDown(window, { key: "k", metaKey: true });
      expect(screen.getByPlaceholderText("Search…")).toHaveFocus();
      expect(document.getElementById("source-row")).toHaveClass("hidden");

      // In full screen the controls are gone, and the whole header folds.
      act(() => useWindowControlsStore.setState({ controls: null }));
      expect(document.getElementById("search-header")).toHaveClass("hidden");
      fireEvent.click(screen.getByRole("button", { name: "Show search bar" }));
      expect(document.getElementById("search-header")).not.toHaveClass("hidden");
      expect(document.getElementById("source-row")).not.toHaveClass("hidden");
    } finally {
      act(() => useWindowControlsStore.setState({ controls: null }));
    }
  });

  it("hides and shows the sidebar from the title row", async () => {
    await act(async () => {
      render(
        <ToastProvider>
          <App />
        </ToastProvider>
      );
    });

    fireEvent.click(screen.getByRole("button", { name: "Hide sidebar" }));
    expect(document.getElementById("file-sidebar")).toHaveClass("hidden");
    fireEvent.click(screen.getByRole("button", { name: "Show sidebar" }));
    expect(document.getElementById("file-sidebar")).not.toHaveClass("hidden");
  });

  it("shows DirectoryPicker for desktop source", async () => {
    await act(async () => {
      render(
        <ToastProvider>
          <App />
        </ToastProvider>
      );
    });
    expect(screen.getByText("Open")).toBeInTheDocument();
  });

  it("imports files copied to the native clipboard on paste", async () => {
    const refreshFileList = vi.fn();
    useSettingsStore.setState({ refreshFileList });
    vi.mocked(source.readClipboardFiles).mockResolvedValueOnce(["/external/paper.pdf"]);
    vi.mocked(source.importFiles).mockResolvedValueOnce(["/test/dir/paper.pdf"]);

    render(
      <ToastProvider>
        <App />
      </ToastProvider>
    );

    fireEvent.paste(window);

    await vi.waitFor(() => {
      expect(source.importFiles).toHaveBeenCalledWith(
        ["/external/paper.pdf"],
        "/test/dir",
        "copy",
      );
      expect(refreshFileList).toHaveBeenCalledTimes(1);
    });
  });

  it("adds a dropped folder as a root instead of importing it", async () => {
    const addRoots = vi.fn();
    useSettingsStore.setState({ addRoots });
    vi.mocked(source.pathKinds).mockResolvedValueOnce(["directory"]);

    render(
      <ToastProvider>
        <App />
      </ToastProvider>
    );

    await drop(["/external/library"]);

    expect(addRoots).toHaveBeenCalledWith(["/external/library"]);
    expect(source.importFiles).not.toHaveBeenCalled();
  });

  it("adds a dropped folder as a root when no directory is open yet", async () => {
    const addRoots = vi.fn();
    useSettingsStore.setState({ addRoots, directory: "" });
    vi.mocked(source.pathKinds).mockResolvedValueOnce(["directory"]);

    render(
      <ToastProvider>
        <App />
      </ToastProvider>
    );

    await drop(["/external/library"]);

    expect(addRoots).toHaveBeenCalledWith(["/external/library"]);
  });

  it("imports dropped files into the previously active root before adding dropped folders", async () => {
    const addRoots = vi.fn();
    const refreshFileList = vi.fn();
    useSettingsStore.setState({ addRoots, refreshFileList });
    vi.mocked(source.pathKinds).mockResolvedValueOnce(["file", "directory"]);
    vi.mocked(source.importFiles).mockResolvedValueOnce(["/test/dir/paper.pdf"]);

    render(
      <ToastProvider>
        <App />
      </ToastProvider>
    );

    await drop(["/external/paper.pdf", "/external/library"]);

    expect(source.importFiles).toHaveBeenCalledWith(
      ["/external/paper.pdf"],
      "/test/dir",
      "move",
      undefined,
    );
    expect(addRoots).toHaveBeenCalledWith(["/external/library"]);
    expect(vi.mocked(source.importFiles).mock.invocationCallOrder[0]).toBeLessThan(
      addRoots.mock.invocationCallOrder[0],
    );
    expect(refreshFileList).toHaveBeenCalled();
  });

  /** The sidebar's folders are drop targets for a drag that started in the
   *  file manager, exactly as they are for one that started on a row. */
  it("imports a dropped file into the sidebar folder it was dropped on", async () => {
    const refreshFileList = vi.fn();
    vi.mocked(source.pathKinds).mockResolvedValueOnce(["file"]);
    vi.mocked(source.importFiles).mockResolvedValueOnce(["/test/dir/Papers/paper.pdf"]);

    await act(async () => {
      render(
        <ToastProvider>
          <App />
        </ToastProvider>
      );
    });
    await act(async () => {
      useSettingsStore.setState({
        refreshFileList,
        fileTreeEnabled: true,
        directoryList: ["/test/dir/Papers"],
      });
    });

    const folder = await screen.findByRole("button", { name: "Collapse folder Papers" });
    Object.defineProperty(document, "elementFromPoint", {
      configurable: true,
      value: vi.fn(() => folder),
    });

    await dragOver({ x: 80, y: 80 });
    expect(screen.getByText("Drop here").closest("button")).toBe(folder);

    await drop(["/external/paper.pdf"], { x: 80, y: 80 });

    expect(source.importFiles).toHaveBeenCalledWith(
      ["/external/paper.pdf"],
      "/test/dir",
      "move",
      "Papers",
    );
    expect(screen.queryByText("Drop here")).not.toBeInTheDocument();
    Reflect.deleteProperty(document, "elementFromPoint");
  });

  it("refuses a drop into a read-only workspace", async () => {
    const addRoots = vi.fn();
    useSettingsStore.setState({ addRoots });
    vi.mocked(api.listWorkspaces).mockResolvedValueOnce({
      active_workspace_id: "workspace-1",
      workspaces: [
        {
          id: "workspace-1",
          name: "Default",
          roots: [],
          active_root: "/test/dir",
          read_only: true,
        },
      ],
      open_elsewhere: [],
    } as any);

    await act(async () => {
      render(
        <ToastProvider>
          <App />
        </ToastProvider>
      );
    });
    await waitFor(() => expect(useWorkspaceStore.getState().workspaces).toHaveLength(1));

    await drop(["/external/library"]);

    expect(source.pathKinds).not.toHaveBeenCalled();
    expect(addRoots).not.toHaveBeenCalled();
    expect(source.importFiles).not.toHaveBeenCalled();
  });

  it("leaves ordinary text paste alone", async () => {
    vi.mocked(source.readClipboardFiles).mockResolvedValueOnce([]);

    render(
      <ToastProvider>
        <App />
      </ToastProvider>
    );

    fireEvent.paste(window);

    await vi.waitFor(() => expect(source.readClipboardFiles).toHaveBeenCalledTimes(1));
    expect(source.importFiles).not.toHaveBeenCalled();
  });
  describe("docked pane arrangement", () => {
    beforeEach(() => {
      useChatStore.setState({ panesVisible: true, panes: [chatPane("chat-1"), chatPane("chat-2")] });
      useCatalogueStore.setState({ panesVisible: true, panes: [{ id: "cat-1" } as any] });
    });

    it("lays the panes out in their default order", () => {
      render(<ToastProvider><App /></ToastProvider>);
      expect(dockedPanes()).toEqual(["catalogue:cat-1", "chat:chat-1", "chat:chat-2"]);
    });

    it("opens each pane at its minimum width, and widens only the one resized", () => {
      render(<ToastProvider><App /></ToastProvider>);
      const group = (key: string) => document.querySelector<HTMLElement>(`[data-docked-pane="${key}"]`)!;
      const [handle, column] = Array.from(group("chat:chat-1").children) as HTMLElement[];
      expect(column.style.width).toBe("320px");
      expect((group("catalogue:cat-1").children[1] as HTMLElement).style.width).toBe("300px");

      fireEvent.mouseDown(handle, { clientX: 1000 });
      fireEvent.mouseMove(document, { clientX: 900 });
      fireEvent.mouseUp(document);

      expect(column.style.width).toBe("420px");
      expect((group("chat:chat-2").children[1] as HTMLElement).style.width).toBe("320px");
    });

    it("opens bookmarks wider than the narrowest it can be made", () => {
      useBookmarksStore.setState({ paneOpen: true });
      render(<ToastProvider><App /></ToastProvider>);
      const column = document.querySelector<HTMLElement>('[data-docked-pane="bookmarks"]')!.children[1] as HTMLElement;
      expect(column.style.width).toBe("300px");
      expect(column.style.minWidth).toBe("240px");
    });

    it("moves a pane with the arrow keys on its grip", () => {
      render(<ToastProvider><App /></ToastProvider>);
      const [grip] = screen.getAllByRole("button", { name: "Move literature pane" });
      fireEvent.keyDown(grip, { key: "ArrowRight" });
      expect(dockedPanes()).toEqual(["chat:chat-1", "catalogue:cat-1", "chat:chat-2"]);
      fireEvent.keyDown(grip, { key: "ArrowRight" });
      expect(dockedPanes()).toEqual(["chat:chat-1", "chat:chat-2", "catalogue:cat-1"]);
      fireEvent.keyDown(grip, { key: "ArrowRight" });
      expect(dockedPanes()).toEqual(["chat:chat-1", "chat:chat-2", "catalogue:cat-1"]);
    });

    it("moves a pane dragged by its grip to where the line showed it would land", () => {
      render(<ToastProvider><App /></ToastProvider>);
      layOutDockedPanes();
      const grip = screen.getAllByRole("button", { name: "Move chat pane" })[1];
      capturePointer(grip);

      pointerEvent(grip, "pointerdown", { clientX: 1750, clientY: 45 });
      pointerEvent(window, "pointermove", { clientX: 1100, clientY: 45 });
      const line = screen.getByTestId("pane-drop-line");
      expect(line.style.left).toBe("1000px");
      expect(document.querySelector('[data-docked-pane="chat:chat-2"]')).toHaveClass("opacity-50");
      pointerEvent(window, "pointerup", { clientX: 1100, clientY: 45, buttons: 0 });

      expect(dockedPanes()).toEqual(["chat:chat-2", "catalogue:cat-1", "chat:chat-1"]);
      expect(screen.queryByTestId("pane-drop-line")).not.toBeInTheDocument();
      expect(document.querySelector('[data-docked-pane="chat:chat-2"]')).not.toHaveClass("opacity-50");
    });

    it("shows no line and moves nothing for a drag that stays in the pane's own place", () => {
      render(<ToastProvider><App /></ToastProvider>);
      layOutDockedPanes();
      const [grip] = screen.getAllByRole("button", { name: "Move literature pane" });
      capturePointer(grip);

      pointerEvent(grip, "pointerdown", { clientX: 1150, clientY: 45 });
      pointerEvent(window, "pointermove", { clientX: 1250, clientY: 45 });
      expect(screen.queryByTestId("pane-drop-line")).not.toBeInTheDocument();
      pointerEvent(window, "pointerup", { clientX: 1250, clientY: 45, buttons: 0 });

      expect(dockedPanes()).toEqual(["catalogue:cat-1", "chat:chat-1", "chat:chat-2"]);
    });

    it("cancels a drag on Escape", () => {
      render(<ToastProvider><App /></ToastProvider>);
      layOutDockedPanes();
      const [grip] = screen.getAllByRole("button", { name: "Move literature pane" });
      capturePointer(grip);

      pointerEvent(grip, "pointerdown", { clientX: 1150, clientY: 45 });
      pointerEvent(window, "pointermove", { clientX: 1800, clientY: 45 });
      expect(screen.getByTestId("pane-drop-line")).toBeInTheDocument();
      fireEvent.keyDown(window, { key: "Escape" });
      pointerEvent(window, "pointerup", { clientX: 1800, clientY: 45, buttons: 0 });

      expect(screen.queryByTestId("pane-drop-line")).not.toBeInTheDocument();
      expect(dockedPanes()).toEqual(["catalogue:cat-1", "chat:chat-1", "chat:chat-2"]);
    });

    it("opens a new chat beside the other chats after the user arranged the panes", () => {
      render(<ToastProvider><App /></ToastProvider>);
      const [grip] = screen.getAllByRole("button", { name: "Move literature pane" });
      fireEvent.keyDown(grip, { key: "ArrowRight" });
      fireEvent.keyDown(grip, { key: "ArrowRight" });

      act(() => {
        useChatStore.setState({ panes: [chatPane("chat-1"), chatPane("chat-2"), chatPane("chat-3")] });
      });
      expect(dockedPanes()).toEqual(["chat:chat-1", "chat:chat-2", "chat:chat-3", "catalogue:cat-1"]);
    });

    it("docks bookmarks with the other panes, and keeps the arrangement when it closes", () => {
      useBookmarksStore.setState({ paneOpen: true });
      render(<ToastProvider><App /></ToastProvider>);
      expect(dockedPanes()).toEqual(["bookmarks", "catalogue:cat-1", "chat:chat-1", "chat:chat-2"]);
      fireEvent.keyDown(screen.getAllByRole("button", { name: "Move literature pane" })[0], { key: "ArrowRight" });
      act(() => {
        useBookmarksStore.setState({ paneOpen: false });
      });
      expect(dockedPanes()).toEqual(["chat:chat-1", "catalogue:cat-1", "chat:chat-2"]);
    });
  });

  describe("wilkes:// links that name a workspace", () => {
    const CORPUS = {
      id: "workspace-2",
      name: "Corpus",
      roots: ["/corpus"],
      active_root: "/corpus",
      read_only: false,
      managed_by: null,
    };
    const DEFAULT_WORKSPACE = {
      id: "workspace-1",
      name: "Default",
      roots: ["/test/dir"],
      active_root: "/test/dir",
      read_only: false,
      managed_by: null,
    };

    /** Render with both libraries registered and one link already queued for
     *  this window, which is how a link that launched the app arrives. */
    async function openLink(request: Record<string, unknown>) {
      vi.mocked(api.listWorkspaces).mockResolvedValue({
        active_workspace_id: "workspace-1",
        workspaces: [DEFAULT_WORKSPACE, CORPUS],
        open_elsewhere: [],
      } as never);
      vi.mocked(api.nativeOpenReady!).mockResolvedValue([request as never]);
      const switchTo = vi.fn().mockResolvedValue(undefined);
      const openFile = vi.fn();
      useWorkspaceStore.setState({ switchTo });
      useViewerStore.setState({ openFile });

      render(
        <ToastProvider>
          <App />
        </ToastProvider>,
      );
      await waitFor(() => expect(api.nativeOpenReady).toHaveBeenCalled());
      return { switchTo, openFile, setDirectory: useSettingsStore.getState().setDirectory };
    }

    it("switches to that library, shows its root and opens the page named", async () => {
      const origin = { PdfPage: { page: 7, bbox: null } };
      const { switchTo, openFile, setDirectory } = await openLink({
        paths: ["/corpus/book.pdf"],
        errors: [],
        workspace: "Corpus",
        origin,
      });

      await waitFor(() => expect(switchTo).toHaveBeenCalledWith("workspace-2"));
      await waitFor(() => expect(openFile).toHaveBeenCalledWith("/corpus/book.pdf", origin));
      expect(setDirectory).toHaveBeenCalledWith("/corpus");
    });

    /** A document outside every root of the library the link named is not one
     *  this window can show coherently: the file list would not contain it. */
    it("refuses a document the named library does not serve", async () => {
      const { switchTo, openFile } = await openLink({
        paths: ["/elsewhere/book.pdf"],
        errors: [],
        workspace: "workspace-2",
        origin: null,
      });

      expect(await screen.findByText(/is not in the "Corpus" library/)).toBeInTheDocument();
      expect(switchTo).not.toHaveBeenCalled();
      expect(openFile).not.toHaveBeenCalled();
    });

    it("says so when no library here answers to the name the link used", async () => {
      const { openFile } = await openLink({
        paths: ["/corpus/book.pdf"],
        errors: [],
        workspace: "Someone else's",
        origin: null,
      });

      expect(await screen.findByText(/No library here is called/)).toBeInTheDocument();
      expect(openFile).not.toHaveBeenCalled();
    });
  });

  it("routes menu commands to current actions, including after a modal opens", async () => {
    const { unmount } = render(<ToastProvider><App /></ToastProvider>);
    await waitFor(() => expect(api.setMenuCommands).toHaveBeenCalledWith(
      expect.arrayContaining(["open-folder", "settings", "search", "bookmarks"]),
    ));
    const dispatch = vi.mocked(api.onMenuCommand!).mock.calls.at(-1)![0];
    act(() => dispatch("bookmarks"));
    expect(screen.getByRole("button", { name: "Bookmarks" })).toHaveAttribute("aria-pressed", "true");
    act(() => dispatch("logs"));
    expect(screen.getByTestId("settings-modal")).toHaveAttribute("data-initial-tab", "logs");
    expect(api.setMenuCommands).toHaveBeenLastCalledWith(["settings"]);
    act(() => dispatch("sidebar"));
    expect(document.getElementById("file-sidebar")).not.toHaveClass("hidden");
    act(() => dispatch("settings"));
    act(() => dispatch("sidebar"));
    expect(document.getElementById("file-sidebar")).toHaveClass("hidden");
    unmount();
    act(() => dispatch("open-folder"));
    expect(source.pickDirectory).not.toHaveBeenCalled();
  });

  describe("global keyboard shortcuts", () => {
    it("focuses and uncollapses search on Cmd/Ctrl+K and /", async () => {
      await act(async () => {
        render(
          <ToastProvider>
            <App />
          </ToastProvider>,
        );
      });

      const input = screen.getByPlaceholderText("Search…");
      fireEvent.click(screen.getByRole("button", { name: "Hide search bar" }));
      expect(document.getElementById("search-header")).toHaveClass("hidden");

      const raf = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
        cb(0);
        return 0;
      });
      fireEvent.keyDown(window, { key: "k", metaKey: true });
      expect(document.getElementById("search-header")).not.toHaveClass("hidden");
      expect(input).toHaveFocus();

      (input as HTMLElement).blur();
      fireEvent.keyDown(document.body, { key: "/" });
      expect(input).toHaveFocus();
      raf.mockRestore();
    });

    it("toggles the sidebar on Cmd/Ctrl+B and settings on Cmd/Ctrl+,", async () => {
      await act(async () => {
        render(
          <ToastProvider>
            <App />
          </ToastProvider>,
        );
      });

      (document.activeElement as HTMLElement | null)?.blur();
      expect(document.getElementById("file-sidebar")).not.toHaveClass("hidden");
      fireEvent.keyDown(document.body, { key: "b", ctrlKey: true });
      expect(document.getElementById("file-sidebar")).toHaveClass("hidden");
      fireEvent.keyDown(document.body, { key: "b", ctrlKey: true });
      expect(document.getElementById("file-sidebar")).not.toHaveClass("hidden");

      expect(screen.queryByTestId("settings-modal")).not.toBeInTheDocument();
      fireEvent.keyDown(document.body, { key: ",", metaKey: true });
      expect(screen.getByTestId("settings-modal")).toBeInTheDocument();

      // Workspace shortcuts do not fire while settings is open.
      fireEvent.keyDown(document.body, { key: "b", ctrlKey: true });
      expect(document.getElementById("file-sidebar")).not.toHaveClass("hidden");

      fireEvent.keyDown(document.body, { key: ",", metaKey: true });
      expect(screen.queryByTestId("settings-modal")).not.toBeInTheDocument();
    });

    it("switches tabs on Cmd/Ctrl+1..9 and Ctrl+Tab, and closes the active tab on Cmd/Ctrl+W", async () => {
      const activateTab = vi.fn();
      const closeTab = vi.fn();

      await act(async () => {
        render(
          <ToastProvider>
            <App />
          </ToastProvider>,
        );
      });

      act(() => {
        useViewerStore.setState({
          panes: [{ id: "pane-1", activeTabId: "tab-1" }],
          focusedPaneId: "pane-1",
          tabs: [
            { id: "tab-1", paneId: "pane-1", path: "/test/a.txt", history: [], historyIndex: 0 },
            { id: "tab-2", paneId: "pane-1", path: "/test/b.txt", history: [], historyIndex: 0 },
            { id: "tab-3", paneId: "pane-1", path: "/test/c.txt", history: [], historyIndex: 0 },
          ] as any,
          activateTab,
          closeTab,
        });
      });

      fireEvent.keyDown(document.body, { key: "2", metaKey: true });
      expect(activateTab).toHaveBeenLastCalledWith("tab-2");

      fireEvent.keyDown(document.body, { key: "9", metaKey: true });
      expect(activateTab).toHaveBeenLastCalledWith("tab-3");

      fireEvent.keyDown(document.body, { key: "Tab", ctrlKey: true });
      expect(activateTab).toHaveBeenLastCalledWith("tab-2");

      fireEvent.keyDown(document.body, { key: "w", metaKey: true });
      expect(closeTab).toHaveBeenCalledWith("tab-1");
    });

    it("reflects open state on the Bookmarks toggle button with aria-pressed", async () => {
      await act(async () => {
        render(
          <ToastProvider>
            <App />
          </ToastProvider>,
        );
      });

      const bookmarksButton = screen.getByRole("button", { name: "Bookmarks" });
      expect(bookmarksButton).toHaveAttribute("aria-pressed", "false");
      fireEvent.click(bookmarksButton);
      expect(bookmarksButton).toHaveAttribute("aria-pressed", "true");
    });

    it("opens settings on the semantic-models tab from the empty preview onboarding link", async () => {
      await act(async () => {
        render(
          <ToastProvider>
            <App />
          </ToastProvider>,
        );
      });

      fireEvent.click(await screen.findByRole("button", { name: "Set up semantic search" }));

      const modal = screen.getByTestId("settings-modal");
      expect(modal).toBeInTheDocument();
      expect(modal).toHaveAttribute("data-initial-tab", "semantic-models");
    });

    it("opens the native folder picker from the empty-state Open folder button when no root is set", async () => {
      const setDirectory = vi.fn();
      useSettingsStore.setState({ directory: "", setDirectory });
      vi.mocked(source.pickDirectory).mockResolvedValueOnce("/picked/library");

      await act(async () => {
        render(
          <ToastProvider>
            <App />
          </ToastProvider>,
        );
      });

      const openFolderButtons = screen.getAllByRole("button", { name: "Open folder" });
      expect(openFolderButtons.length).toBeGreaterThanOrEqual(2);
      fireEvent.click(openFolderButtons[0]);

      await waitFor(() => expect(source.pickDirectory).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(setDirectory).toHaveBeenCalledWith("/picked/library"));
    });
  });
});
