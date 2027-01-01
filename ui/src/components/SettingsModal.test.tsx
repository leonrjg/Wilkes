import { render, screen, fireEvent, act, within, waitFor } from "@testing-library/react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import SettingsModal from "./SettingsModal";
import { useGenerationStore } from "../stores/useGenerationStore";
import { useChatStore } from "../stores/useChatStore";

const integrationsPanel = vi.hoisted(() => ({
  props: null as { onSendToChat?: (message: string) => void } | null,
}));

const generationPanelMounted = vi.hoisted(() => vi.fn());
const lovmPanelMounted = vi.hoisted(() => vi.fn());

// Mock sub-components
vi.mock("./SemanticPanel", () => ({ default: () => <div data-testid="semantic-panel">SemanticPanel</div> }));
vi.mock("./GenerationPanel", async () => {
  const { useEffect } = await import("react");
  return {
    default: ({ settings }: { settings: { remote_generation?: { enabled: boolean } } }) => {
      useEffect(() => generationPanelMounted(), []);
      return (
        <div data-testid="generation-panel">
          {settings.remote_generation?.enabled ? "remote models" : "local models"}
        </div>
      );
    },
  };
});
vi.mock("./LovmSettingsPanel", async () => {
  const { useEffect } = await import("react");
  return {
    default: ({ visible }: { visible: boolean }) => {
      useEffect(() => lovmPanelMounted(), []);
      return <div data-testid="lovm-panel">{visible ? "shown" : "hidden"}</div>;
    },
  };
});
vi.mock("./ChunkingPanel", () => ({ default: () => <div data-testid="chunking-panel">ChunkingPanel</div> }));
vi.mock("./DataPanel", () => ({ default: () => <div data-testid="data-panel">DataPanel</div> }));
vi.mock("./ExtensionsPanel", () => ({ default: () => <div data-testid="extensions-panel">ExtensionsPanel</div> }));
vi.mock("./IntegrationsPanel", () => ({
  default: (props: { onSendToChat?: (message: string) => void }) => {
    integrationsPanel.props = props;
    return <div data-testid="integrations-panel">IntegrationsPanel</div>;
  },
}));
vi.mock("./LogsPanel", () => ({ default: () => <div data-testid="logs-panel">LogsPanel</div> }));
vi.mock("./WorkersPanel", () => ({ default: () => <div data-testid="workers-panel">WorkersPanel</div> }));

vi.mock("codemirror", () => ({ basicSetup: [] }));
vi.mock("@codemirror/lang-json", () => ({ json: vi.fn() }));
vi.mock("@codemirror/theme-one-dark", () => ({ oneDark: [] }));
vi.mock("@codemirror/commands", () => ({ indentWithTab: {} }));
vi.mock("../services", () => ({ isTauri: true }));

describe("SettingsModal", () => {
  const mockApi = {
    getSettings: vi.fn(),
    updateSettings: vi.fn(),
    onIntegrationsUpdated: vi.fn((_handler: () => void) => Promise.resolve(() => {})),
    literatureProviders: vi.fn(() => Promise.resolve([])),
    listGenerationModels: vi.fn(() => Promise.resolve([])),
    isGenerationReady: vi.fn(() => Promise.resolve(false)),
    loadGenerationModel: vi.fn(() => Promise.resolve(false)),
    onGenerationProgress: vi.fn(() => Promise.resolve(() => {})),
    onGenerationDone: vi.fn(() => Promise.resolve(() => {})),
    onGenerationError: vi.fn(() => Promise.resolve(() => {})),
    catalogueSync: vi.fn(() => Promise.resolve({ providers: [], total_records: 0 })),
    onCatalogueSyncProgress: vi.fn(() => Promise.resolve(() => {})),
    imageRecognizerCatalogue: vi.fn(() =>
      Promise.resolve({ engines: ["Onnx"], models: [] }),
    ),
    imageRecognizerInventory: vi.fn(() =>
      Promise.resolve({
        name: "paddleocr-vl-1.6",
        repo: "PaddlePaddle/PaddleOCR-VL-1.6",
        revision: "c5630abae1d940eafe0697512a0325494b02ab42",
        license: "Apache-2.0",
        license_url: "https://huggingface.co/PaddlePaddle/PaddleOCR-VL-1.6",
        derived_from: [],
        artifacts: [],
        footprint_bytes: 1_928_447_087,
      }),
    ),
    installImageRecognizer: vi.fn(() => Promise.resolve()),
    onImageAnalysisProgress: vi.fn(() => Promise.resolve(() => {})),
    onImageAnalysisDone: vi.fn(() => Promise.resolve(() => {})),
    onImageAnalysisError: vi.fn(() => Promise.resolve(() => {})),
    getExternalMcpStatus: vi.fn(),
    configureExternalMcp: vi.fn(),
    rotateExternalMcpToken: vi.fn(),
    getHttpApiStatus: vi.fn(),
    configureHttpApi: vi.fn(),
    rotateHttpApiToken: vi.fn(),
    getRemoteHostStatus: vi.fn(() =>
      Promise.resolve({ enabled: false, address: "", has_token: false, error: null }),
    ),
    configureRemoteHost: vi.fn(),
    writeClipboard: vi.fn(),
  } as any;

  const defaultProps = {
    api: mockApi,
    isOpen: true,
    onClose: vi.fn(),
    directory: "/test",
    refreshSemanticReady: vi.fn(),
  };

  const mockSettings = {
    favorites: [],
    recent_dirs: [],
    last_directory: "/test",
    respect_gitignore: true,
    max_file_size: 1024 * 1024,
    max_download_bytes: 1_000_000_000,
    theme: "System",
    pdf_auto_zoom_target_px: 15.5,
    open_links_in_app: true,
    editor_line_numbers: true,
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
    file_tree_enabled: false,
    external_mcp: {
      enabled: false,
      require_token: false,
      bind_address: "127.0.0.1",
      port: 39217,
    },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    useGenerationStore.setState({ ready: false });
    mockApi.getSettings.mockResolvedValue(mockSettings);
    mockApi.getExternalMcpStatus.mockResolvedValue({
      enabled: false,
      running: false,
      require_token: false,
      bind_address: "127.0.0.1",
      port: 39217,
      url: null,
      token: null,
      error: null,
    });
    mockApi.configureExternalMcp.mockResolvedValue({
      enabled: true,
      running: true,
      require_token: false,
      bind_address: "127.0.0.1",
      port: 39217,
      url: "http://127.0.0.1:39217/mcp",
      token: null,
      error: null,
    });
    mockApi.rotateExternalMcpToken.mockResolvedValue({
      enabled: true,
      running: true,
      require_token: true,
      bind_address: "127.0.0.1",
      port: 39217,
      url: "http://127.0.0.1:39217/mcp",
      token: "rotated-token",
      error: null,
    });
    mockApi.getHttpApiStatus.mockResolvedValue({
      enabled: false,
      running: false,
      require_token: false,
      bind_address: "127.0.0.1",
      port: 2020,
      url: null,
      token: null,
      error: null,
    });
    mockApi.writeClipboard.mockResolvedValue(undefined);
  });

  it("reads integrations again when an agent changes them while open", async () => {
    let handler!: () => void;
    const stop = vi.fn();
    mockApi.onIntegrationsUpdated.mockImplementation(async (h: () => void) => {
      handler = h;
      return stop;
    });
    let unmount!: () => void;
    await act(async () => {
      ({ unmount } = render(<SettingsModal {...defaultProps} />));
    });
    const settingsReads = mockApi.getSettings.mock.calls.length;
    const providerReads = mockApi.literatureProviders.mock.calls.length;
    await act(async () => { handler(); });
    expect(mockApi.getSettings).toHaveBeenCalledTimes(settingsReads + 1);
    expect(mockApi.literatureProviders).toHaveBeenCalledTimes(providerReads + 1);
    unmount();
    expect(stop).toHaveBeenCalledOnce();
  });

  it("closes to hand an integration to the chat, and offers no chat when there is none", async () => {
    const openPaneAndSend = vi.fn().mockResolvedValue(undefined);
    const onClose = vi.fn();
    const chat = useChatStore.getState();
    useChatStore.setState({ backendsLoaded: true, hasAvailableBackend: true, openPaneAndSend });
    try {
      await act(async () => {
        render(<SettingsModal {...defaultProps} onClose={onClose} />);
      });
      await waitFor(() => expect(integrationsPanel.props?.onSendToChat).toBeDefined());
      act(() => integrationsPanel.props!.onSendToChat!("change it"));
      expect(onClose).toHaveBeenCalledOnce();
      expect(openPaneAndSend).toHaveBeenCalledWith("change it", { newPane: undefined });
      act(() => integrationsPanel.props!.onSendToChat!("add one", { newSession: true }));
      expect(openPaneAndSend).toHaveBeenLastCalledWith("add one", { newPane: true });

      act(() => useChatStore.setState({ hasAvailableBackend: false }));
      expect(integrationsPanel.props?.onSendToChat).toBeUndefined();
    } finally {
      useChatStore.setState({
        backendsLoaded: chat.backendsLoaded,
        hasAvailableBackend: chat.hasAvailableBackend,
        openPaneAndSend: chat.openPaneAndSend,
      });
    }
  });

  it("renders when open", async () => {
    await act(async () => {
      render(<SettingsModal {...defaultProps} />);
    });
    expect(screen.getByText("Settings")).toBeInTheDocument();
    const dialog = screen.getByRole("dialog", { name: "Settings" });
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(screen.getByRole("button", { name: "Close settings" })).toBeInTheDocument();
  });

  it("remains mounted but hidden when isOpen is false", async () => {
    let testContainer;
    await act(async () => {
      const { container } = render(<SettingsModal {...defaultProps} isOpen={false} />);
      testContainer = container;
    });
    expect(testContainer.firstChild).toHaveClass("hidden");
    expect(screen.getByText("Settings")).toBeInTheDocument();
  });

  it("switches tabs", async () => {
    await act(async () => {
      render(<SettingsModal {...defaultProps} />);
    });
    fireEvent.click(screen.getByRole("button", { name: "Files and extensions" }));
    expect(screen.getByTestId("extensions-panel")).toBeInTheDocument();
  });

  it("files each former General setting under the page it belongs to", async () => {
    await act(async () => {
      render(<SettingsModal {...defaultProps} />);
    });
    expect(screen.queryByRole("button", { name: "General" })).not.toBeInTheDocument();

    // jsdom knows nothing of Tailwind, so ask which pane each control sits in.
    const paneOf = (el: HTMLElement) => el.closest("div.block, div.hidden");
    const pages: [string, HTMLElement[]][] = [
      ["Interface", [
        screen.getByRole("button", { name: "Dark" }),
        screen.getByRole("slider", { name: "Dark-mode color inversion" }),
        screen.getByLabelText("Show folders in file list"),
        screen.getByLabelText("PDF auto-zoom target (px)"),
        screen.getByLabelText("Open web links in Wilkes"),
      ]],
      ["Search", [
        screen.getByLabelText("Results per page"),
        screen.getByLabelText(/Use index for exact search/),
        screen.getByLabelText(/Pseudo-relevance feedback/),
      ]],
      ["Library", [
        screen.getByLabelText("Primary metadata source"),
        screen.getByLabelText("Maximum download size (MB)"),
      ]],
      ["Files and extensions", [
        screen.getByLabelText("Respect .gitignore files"),
        screen.getByLabelText("Max file size (MB)"),
        screen.getByTestId("extensions-panel"),
      ]],
    ];
    for (const [page, controls] of pages) {
      fireEvent.click(screen.getByRole("button", { name: page }));
      for (const control of controls) expect(paneOf(control)).toHaveClass("block");
    }
  });

  it("groups Chat and LLMs under Generation", async () => {
    await act(async () => {
      render(<SettingsModal {...defaultProps} />);
    });

    const generationSection = screen.getByText("Generation").parentElement;
    expect(generationSection).not.toBeNull();
    expect(within(generationSection!).getByRole("button", { name: "Chat" })).toBeInTheDocument();
    expect(
      within(generationSection!).getByRole("button", { name: "LLMs" }),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "LLMs" }));
    expect(screen.getByTestId("generation-panel")).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Models" }));
    expect(screen.getByTestId("semantic-panel")).toBeVisible();
  });

  it("has a page for the draft reader, which knows when it is on screen", async () => {
    const { rerender } = render(<SettingsModal {...defaultProps} />);
    await act(async () => {});
    expect(screen.getByTestId("lovm-panel")).toHaveTextContent("hidden");
    fireEvent.click(screen.getByRole("button", { name: "LOVM, the draft reader" }));
    expect(screen.getByTestId("lovm-panel")).toHaveTextContent("shown");
    rerender(<SettingsModal {...defaultProps} isOpen={false} />);
    expect(screen.getByTestId("lovm-panel")).toHaveTextContent("hidden");
  });

  it("updates respect_gitignore", async () => {
    await act(async () => {
      render(<SettingsModal {...defaultProps} />);
    });
    fireEvent.click(screen.getByLabelText("Respect .gitignore files"));
    expect(mockApi.updateSettings).toHaveBeenCalledWith({ respect_gitignore: false });
  });

  it("allows replacing the max file size without sending an empty value", async () => {
    mockApi.updateSettings.mockImplementation(async (patch: any) => ({ ...mockSettings, ...patch }));
    await act(async () => {
      render(<SettingsModal {...defaultProps} />);
    });

    const input = screen.getByLabelText("Max file size (MB)");
    fireEvent.change(input, { target: { value: "" } });
    expect(input).toHaveValue(null);
    expect(mockApi.updateSettings).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: "25" } });
    expect(mockApi.updateSettings).not.toHaveBeenCalled();
    fireEvent.blur(input);

    await waitFor(() => {
      expect(mockApi.updateSettings).toHaveBeenCalledWith({ max_file_size: 25 * 1024 * 1024 });
    });
  });

  it("saves the download size in decimal MB on blur", async () => {
    mockApi.updateSettings.mockImplementation(async (patch: any) => ({ ...mockSettings, ...patch }));
    await act(async () => { render(<SettingsModal {...defaultProps} />); });
    const input = screen.getByLabelText("Maximum download size (MB)");
    expect(input).toHaveValue(1000);
    fireEvent.change(input, { target: { value: "2500" } });
    expect(mockApi.updateSettings).not.toHaveBeenCalled();
    fireEvent.blur(input);
    await waitFor(() => {
      expect(mockApi.updateSettings).toHaveBeenCalledWith({ max_download_bytes: 2_500_000_000 });
    });
    expect(input).toHaveValue(2500);
  });

  it("preserves a newer download size draft while a save completes", async () => {
    let finish!: (settings: unknown) => void;
    mockApi.updateSettings.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    await act(async () => { render(<SettingsModal {...defaultProps} />); });
    const input = screen.getByLabelText("Maximum download size (MB)");
    fireEvent.change(input, { target: { value: "2000" } });
    fireEvent.blur(input);
    fireEvent.change(input, { target: { value: "3000" } });
    await act(async () => { finish({ ...mockSettings, max_download_bytes: 2_000_000_000 }); });
    expect(input).toHaveValue(3000);
  });

  it.each(["", "0", "-1"])("rejects invalid download size %s", async (value) => {
    await act(async () => { render(<SettingsModal {...defaultProps} />); });
    const input = screen.getByLabelText("Maximum download size (MB)");
    fireEvent.change(input, { target: { value } });
    fireEvent.blur(input);
    expect(mockApi.updateSettings).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent("greater than zero");
  });

  it.each(["", "-1", "2.5"])("explains why max file size %s is not saved", async (value) => {
    await act(async () => {
      render(<SettingsModal {...defaultProps} />);
    });

    const input = screen.getByLabelText("Max file size (MB)");
    fireEvent.change(input, { target: { value } });
    fireEvent.blur(input);

    expect(mockApi.updateSettings).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent("whole number of megabytes, or 0 for no limit");
    expect(input).toHaveAttribute("aria-invalid", "true");

    // Typing again clears the complaint, and a valid size is saved.
    mockApi.updateSettings.mockImplementation(async (patch: any) => ({ ...mockSettings, ...patch }));
    fireEvent.change(input, { target: { value: "3" } });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    fireEvent.blur(input);
    await waitFor(() => {
      expect(mockApi.updateSettings).toHaveBeenCalledWith({ max_file_size: 3 * 1024 * 1024 });
    });
  });

  it("says when the max file size could not be saved", async () => {
    mockApi.updateSettings.mockRejectedValueOnce(new Error("disk full"));
    await act(async () => {
      render(<SettingsModal {...defaultProps} />);
    });
    const input = screen.getByLabelText("Max file size (MB)");
    fireEvent.change(input, { target: { value: "9" } });
    fireEvent.blur(input);
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not save max file size");
    expect(input).toHaveValue(9);
  });

  it("filters the sidebar by tab names and the settings on each page", async () => {
    await act(async () => {
      render(<SettingsModal {...defaultProps} />);
    });
    const search = screen.getByRole("searchbox", { name: "Search settings" });

    fireEvent.change(search, { target: { value: "models" } });
    expect(screen.getByRole("button", { name: "Models" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "LLMs" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Logs" })).not.toBeInTheDocument();

    // A control's label finds its page, and the page is opened.
    fireEvent.change(search, { target: { value: "gitignore" } });
    expect(screen.getByRole("button", { name: "Files and extensions" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Interface" })).not.toBeInTheDocument();
    expect(screen.getByLabelText("Respect .gitignore files").closest("[data-settings-panel]")).toHaveClass("block");

    fireEvent.change(search, { target: { value: "zzzz nothing" } });
    expect(screen.getByText(/No settings match/)).toBeInTheDocument();

    fireEvent.keyDown(search, { key: "Escape" });
    expect(search).toHaveValue("");
    expect(screen.getByRole("button", { name: "Interface" })).toBeInTheDocument();
  });

  it("configures the file list as a collapsible folder tree", async () => {
    await act(async () => {
      render(<SettingsModal {...defaultProps} />);
    });
    fireEvent.click(screen.getByLabelText("Show folders in file list"));
    expect(mockApi.updateSettings).toHaveBeenCalledWith({ file_tree_enabled: true });
  });

  it("turns off line numbers in the editor", async () => {
    await act(async () => {
      render(<SettingsModal {...defaultProps} />);
    });
    const toggle = screen.getByLabelText("Show line numbers in the editor");
    expect(toggle).toBeChecked();
    fireEvent.click(toggle);
    expect(mockApi.updateSettings).toHaveBeenCalledWith({ editor_line_numbers: false });
  });

  it("turns off opening web links in the browser pane", async () => {
    await act(async () => {
      render(<SettingsModal {...defaultProps} />);
    });
    const toggle = screen.getByLabelText("Open web links in Wilkes");
    expect(toggle).toBeChecked();
    fireEvent.click(toggle);
    expect(mockApi.updateSettings).toHaveBeenCalledWith({ open_links_in_app: false });
  });

  it("updates theme", async () => {
    await act(async () => {
      render(<SettingsModal {...defaultProps} />);
    });
    fireEvent.click(screen.getByText("Dark"));
    expect(mockApi.updateSettings).toHaveBeenCalledWith({ theme: "Dark" });
  });

  it("keeps the inversion default and saves a change to zero", async () => {
    const onSettingsUpdate = vi.fn();
    await act(async () => {
      render(<SettingsModal {...defaultProps} onSettingsUpdate={onSettingsUpdate} />);
    });
    const slider = screen.getByRole("slider", { name: "Dark-mode color inversion" });
    expect(slider).toHaveValue("90");
    expect(slider).toHaveAttribute("min", "0");
    expect(slider).toHaveAttribute("max", "100");
    await act(async () => {
      fireEvent.change(slider, { target: { value: "0" } });
    });
    expect(mockApi.updateSettings).toHaveBeenCalledWith({ dark_mode_inversion: 0 });
    expect(onSettingsUpdate).toHaveBeenCalledWith({ dark_mode_inversion: 0 });
  });

  it("previews dragging immediately and serializes saves without snapping back", async () => {
    const onSettingsUpdate = vi.fn();
    let finishFirst!: (settings: unknown) => void;
    let finishSecond!: (settings: unknown) => void;
    mockApi.updateSettings
      .mockImplementationOnce(() => new Promise((resolve) => { finishFirst = resolve; }))
      .mockImplementationOnce(() => new Promise((resolve) => { finishSecond = resolve; }));
    await act(async () => {
      render(<SettingsModal {...defaultProps} onSettingsUpdate={onSettingsUpdate} />);
    });
    const slider = screen.getByRole("slider", { name: "Dark-mode color inversion" });
    fireEvent.change(slider, { target: { value: "75" } });
    expect(slider).toHaveValue("75");
    expect(onSettingsUpdate).toHaveBeenLastCalledWith({ dark_mode_inversion: 75 });
    fireEvent.change(slider, { target: { value: "30" } });
    expect(slider).toHaveValue("30");
    expect(onSettingsUpdate).toHaveBeenLastCalledWith({ dark_mode_inversion: 30 });
    expect(mockApi.updateSettings).toHaveBeenCalledTimes(1);

    await act(async () => { finishFirst({ ...mockSettings, dark_mode_inversion: 75 }); });
    expect(slider).toHaveValue("30");
    expect(mockApi.updateSettings).toHaveBeenLastCalledWith({ dark_mode_inversion: 30 });
    expect(mockApi.updateSettings).toHaveBeenCalledTimes(2);
    expect(onSettingsUpdate).toHaveBeenCalledTimes(2);
    await act(async () => { finishSecond({ ...mockSettings, dark_mode_inversion: 30 }); });
    expect(slider).toHaveValue("30");
  });

  it("reports a failed slider save and allows a subsequent change", async () => {
    mockApi.updateSettings
      .mockRejectedValueOnce(new Error("Save failed"))
      .mockResolvedValueOnce({ ...mockSettings, dark_mode_inversion: 80 });
    await act(async () => { render(<SettingsModal {...defaultProps} />); });
    const slider = screen.getByRole("slider", { name: "Dark-mode color inversion" });
    await act(async () => { fireEvent.change(slider, { target: { value: "70" } }); });
    expect(screen.getByRole("alert")).toHaveTextContent("Could not save dark-mode reading");
    await act(async () => { fireEvent.change(slider, { target: { value: "80" } }); });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(slider).toHaveValue("80");
  });

  it("dims pages instead of inverting them, with its own strength", async () => {
    const onSettingsUpdate = vi.fn();
    mockApi.updateSettings.mockImplementation(async (patch: any) => ({ ...mockSettings, ...patch }));
    await act(async () => {
      render(<SettingsModal {...defaultProps} onSettingsUpdate={onSettingsUpdate} />);
    });
    expect(screen.getByRole("radio", { name: "Invert colors" })).toHaveAttribute("aria-checked", "true");
    expect(screen.queryByRole("slider", { name: "Dark-mode dimming" })).toBeNull();

    await act(async () => {
      fireEvent.click(screen.getByRole("radio", { name: "Dim" }));
    });
    expect(mockApi.updateSettings).toHaveBeenCalledWith({ dark_mode_reading: "Dim" });
    expect(onSettingsUpdate).toHaveBeenCalledWith({ dark_mode_reading: "Dim" });
    expect(screen.queryByRole("slider", { name: "Dark-mode color inversion" })).toBeNull();

    const dimming = screen.getByRole("slider", { name: "Dark-mode dimming" });
    expect(dimming).toHaveValue("50");
    await act(async () => {
      fireEvent.change(dimming, { target: { value: "35" } });
    });
    expect(mockApi.updateSettings).toHaveBeenLastCalledWith({ dark_mode_dimming: 35 });
    expect(onSettingsUpdate).toHaveBeenLastCalledWith({ dark_mode_dimming: 35 });
  });

  it("updates the PDF auto-zoom target", async () => {
    await act(async () => {
      render(<SettingsModal {...defaultProps} />);
    });
    fireEvent.change(screen.getByLabelText("PDF auto-zoom target (px)"), {
      target: { value: "17" },
    });
    expect(mockApi.updateSettings).toHaveBeenCalledWith({ pdf_auto_zoom_target_px: 17 });
  });

  it("persists chat custom instructions", async () => {
    await act(async () => {
      render(<SettingsModal {...defaultProps} />);
    });
    fireEvent.click(screen.getByRole("button", { name: "Chat" }));
    fireEvent.change(screen.getByLabelText("Custom instructions"), {
      target: { value: "Answer in Spanish." },
    });
    fireEvent.blur(screen.getByLabelText("Custom instructions"));
    expect(mockApi.updateSettings).toHaveBeenCalledWith({
      chat_custom_instructions: "Answer in Spanish.",
    });
  });

  it("keeps the server listeners out of the Chat tab", async () => {
    await act(async () => {
      render(<SettingsModal {...defaultProps} />);
    });
    fireEvent.click(screen.getByRole("button", { name: "Chat" }));

    // jsdom knows nothing of Tailwind, so ask which pane each control sits in
    // rather than whether it paints.
    const paneOf = (el: HTMLElement) => el.closest("div.block, div.hidden");
    expect(paneOf(screen.getByLabelText("Custom instructions"))).toHaveClass("block");
    expect(paneOf(screen.getByLabelText("Serve MCP for external clients"))).toHaveClass("hidden");
    expect(paneOf(screen.getByLabelText("Serve the HTTP API"))).toHaveClass("hidden");
  });

  it("starts the external MCP server from Servers settings", async () => {
    await act(async () => {
      render(<SettingsModal {...defaultProps} />);
    });
    fireEvent.click(screen.getByRole("button", { name: "MCP and HTTP API servers" }));

    await act(async () => {
      fireEvent.click(screen.getByLabelText("Serve MCP for external clients"));
    });

    expect(mockApi.configureExternalMcp).toHaveBeenCalledWith(
      true,
      false,
      "127.0.0.1",
      39217,
    );
    expect(await screen.findByText("Listening")).toBeInTheDocument();
    expect(screen.getByText("http://127.0.0.1:39217/mcp")).toBeInTheDocument();
  });

  it("copies tokenless client setup commands by default", async () => {
    await act(async () => {
      render(<SettingsModal {...defaultProps} />);
    });
    fireEvent.click(screen.getByRole("button", { name: "MCP and HTTP API servers" }));
    await act(async () => {
      fireEvent.click(screen.getByLabelText("Serve MCP for external clients"));
    });

    fireEvent.click(await screen.findByRole("button", { name: "Copy Claude setup" }));
    expect(mockApi.writeClipboard).toHaveBeenLastCalledWith(
      "claude mcp add --transport http --scope user wilkes http://127.0.0.1:39217/mcp",
    );
    fireEvent.click(screen.getByRole("button", { name: "Copy Codex setup" }));
    expect(mockApi.writeClipboard).toHaveBeenLastCalledWith(
      "codex mcp add --url http://127.0.0.1:39217/mcp wilkes",
    );
    expect(screen.queryByRole("button", { name: "Copy token" })).not.toBeInTheDocument();
  });

  it("allows a non-loopback bind address and warns about network exposure", async () => {
    mockApi.configureExternalMcp.mockResolvedValue({
      enabled: true,
      running: true,
      require_token: false,
      bind_address: "0.0.0.0",
      port: 39217,
      url: "http://0.0.0.0:39217/mcp",
      token: null,
      error: null,
    });
    await act(async () => {
      render(<SettingsModal {...defaultProps} />);
    });
    fireEvent.click(screen.getByRole("button", { name: "MCP and HTTP API servers" }));
    fireEvent.change(screen.getByLabelText("External MCP bind address"), {
      target: { value: "0.0.0.0" },
    });
    expect(screen.getByText(/exposes Wilkes MCP without authentication/)).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    });
    expect(mockApi.configureExternalMcp).toHaveBeenCalledWith(
      false,
      false,
      "0.0.0.0",
      39217,
    );
    expect(await screen.findByText("http://0.0.0.0:39217/mcp")).toBeInTheDocument();
  });

  it("serves the HTTP API without a token unless one is asked for", async () => {
    mockApi.configureHttpApi.mockResolvedValue({
      enabled: true,
      running: true,
      require_token: true,
      bind_address: "0.0.0.0",
      port: 2020,
      url: "http://0.0.0.0:2020",
      token: "api-token",
      error: null,
    });
    await act(async () => {
      render(<SettingsModal {...defaultProps} />);
    });
    fireEvent.click(screen.getByRole("button", { name: "MCP and HTTP API servers" }));
    const requireToken = await screen.findByLabelText("Require bearer token for the HTTP API");
    expect(requireToken).not.toBeChecked();

    fireEvent.change(screen.getByLabelText("HTTP API bind address"), {
      target: { value: "0.0.0.0" },
    });
    expect(screen.getByText(/exposes this API without authentication/)).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(requireToken);
    });
    expect(mockApi.configureHttpApi).toHaveBeenCalledWith(false, true, "0.0.0.0", 2020);
    expect(requireToken).toBeChecked();
    expect(screen.queryByText(/exposes this API without authentication/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Rotate token" })).toBeInTheDocument();
  });

  it("copies client setup commands without exposing the token as text", async () => {
    mockApi.getExternalMcpStatus.mockResolvedValue({
      enabled: true,
      running: true,
      require_token: true,
      bind_address: "127.0.0.1",
      port: 39217,
      url: "http://127.0.0.1:39217/mcp",
      token: "secret-token",
      error: null,
    });
    await act(async () => {
      render(<SettingsModal {...defaultProps} />);
    });
    fireEvent.click(screen.getByRole("button", { name: "MCP and HTTP API servers" }));

    await act(async () => {
      fireEvent.click(await screen.findByRole("button", { name: "Copy Claude setup" }));
    });
    expect(mockApi.writeClipboard).toHaveBeenCalledWith(
      expect.stringContaining('Authorization: Bearer secret-token'),
    );
    expect(screen.queryByText("secret-token")).not.toBeInTheDocument();
  });

  it("sends embeddings to another Wilkes with its address and token", async () => {
    mockApi.configureRemoteHost.mockResolvedValue({
      enabled: true,
      address: "http://mini.local:2020",
      has_token: true,
      error: null,
    });
    await act(async () => {
      render(<SettingsModal {...defaultProps} />);
    });
    fireEvent.click(screen.getByRole("button", { name: "Models" }));
    expect(screen.getAllByText("On this computer")).toHaveLength(3);
    // No address, nothing to turn on.
    expect(screen.getByLabelText("Embed on another Wilkes")).toBeDisabled();

    fireEvent.change(screen.getByLabelText("Embedding host address"), {
      target: { value: " http://mini.local:2020 " },
    });
    fireEvent.change(screen.getByLabelText("Embedding host token"), {
      target: { value: "secret" },
    });
    await act(async () => {
      fireEvent.click(screen.getByLabelText("Embed on another Wilkes"));
    });

    expect(mockApi.configureRemoteHost).toHaveBeenCalledWith(
      "embedding",
      true,
      "http://mini.local:2020",
      "secret",
    );
    expect(await screen.findByText("On another Wilkes")).toBeInTheDocument();
    // The typed token is not kept in the field once stored.
    expect(screen.getByLabelText("Embedding host token")).toHaveValue("");

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Forget token" }));
    });
    expect(mockApi.configureRemoteHost).toHaveBeenLastCalledWith(
      "embedding",
      true,
      "http://mini.local:2020",
      "",
    );
  });

  it("sends generation to another Wilkes and reads the model list from there", async () => {
    mockApi.configureRemoteHost.mockResolvedValue({
      enabled: true,
      address: "http://mini.local:2020",
      has_token: false,
      error: null,
    });
    await act(async () => {
      render(<SettingsModal {...defaultProps} />);
    });
    fireEvent.click(screen.getByRole("button", { name: "LLMs" }));
    fireEvent.change(screen.getByLabelText("Generation host address"), {
      target: { value: "http://mini.local:2020" },
    });
    generationPanelMounted.mockClear();
    await act(async () => {
      fireEvent.click(screen.getByLabelText("Generate on another Wilkes"));
    });

    expect(mockApi.configureRemoteHost).toHaveBeenCalledWith(
      "generation",
      true,
      "http://mini.local:2020",
      null,
    );
    // A new panel, which reads its model list from the new place.
    expect(generationPanelMounted).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("generation-panel")).toHaveTextContent("remote models");
    // Embeddings are placed separately.
    expect(screen.getByLabelText("Embed on another Wilkes")).not.toBeChecked();
  });

  it("sends reading to another Wilkes and reads what it can read with from there", async () => {
    mockApi.configureRemoteHost.mockResolvedValue({
      enabled: true,
      address: "http://mini.local:2020",
      has_token: true,
      error: null,
    });
    const onSettingsUpdate = vi.fn();
    await act(async () => {
      render(<SettingsModal {...defaultProps} onSettingsUpdate={onSettingsUpdate} />);
    });
    fireEvent.change(screen.getByLabelText("Reading host address"), {
      target: { value: "http://mini.local:2020" },
    });
    fireEvent.change(screen.getByLabelText("Reading host token"), { target: { value: "secret" } });
    lovmPanelMounted.mockClear();
    generationPanelMounted.mockClear();
    await act(async () => {
      fireEvent.click(screen.getByLabelText("Read on another Wilkes"));
    });

    expect(mockApi.configureRemoteHost).toHaveBeenCalledWith(
      "reading",
      true,
      "http://mini.local:2020",
      "secret",
    );
    expect(onSettingsUpdate).toHaveBeenCalledWith({
      remote_reading: { enabled: true, address: "http://mini.local:2020" },
    });
    expect(lovmPanelMounted).toHaveBeenCalledTimes(1);
    expect(generationPanelMounted).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Generate on another Wilkes")).not.toBeChecked();
  });

  it("preserves the custom instructions cursor while persisting an edit", async () => {
    mockApi.getSettings.mockResolvedValue({
      ...mockSettings,
      chat_custom_instructions: "Write concise answers.",
    });
    mockApi.updateSettings.mockResolvedValue({
      ...mockSettings,
      chat_custom_instructions: "Write very concise answers.",
    });

    await act(async () => {
      render(<SettingsModal {...defaultProps} />);
    });
    fireEvent.click(screen.getByRole("button", { name: "Chat" }));

    const textarea = screen.getByLabelText("Custom instructions") as HTMLTextAreaElement;
    vi.useFakeTimers();
    fireEvent.change(textarea, { target: { value: "Write very concise answers." } });
    textarea.focus();
    textarea.setSelectionRange(10, 10);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });

    expect(textarea).toHaveValue("Write very concise answers.");
    expect(textarea.selectionStart).toBe(10);
    expect(textarea.selectionEnd).toBe(10);
    vi.useRealTimers();
  });

  it("switches to JSON and applies changes", async () => {
    await act(async () => {
      render(<SettingsModal {...defaultProps} />);
    });
    fireEvent.click(screen.getByText("Raw config"));
    const applyBtn = screen.getByText("Apply Changes");
    mockApi.updateSettings.mockResolvedValue(undefined);
    await act(async () => {
      fireEvent.click(applyBtn);
    });
    expect(mockApi.updateSettings).toHaveBeenCalled();
    expect(screen.getByText("Settings saved")).toBeInTheDocument();
  });

  it("gates HyDE on generation readiness and persists PRF as a complete retrieval object", async () => {
    // Return the merged settings so the component re-renders with the toggle on.
    mockApi.updateSettings.mockImplementation(async (patch: any) => ({ ...mockSettings, ...patch }));

    await act(async () => {
      render(<SettingsModal {...defaultProps} />);
    });

    expect(screen.getByText("Query enhancement")).toBeInTheDocument();

    // Generation is not ready in this harness, so enabling HyDE must be disabled.
    const hydeCheckbox = screen
      .getByText(/HyDE/i)
      .closest("label")!
      .querySelector("input[type=checkbox]") as HTMLInputElement;
    expect(hydeCheckbox.disabled).toBe(true);

    // PRF has no generation dependency and must persist the full nested object,
    // because the backend merges settings at the top level only.
    const prfCheckbox = screen
      .getByText(/Pseudo-relevance feedback/i)
      .closest("label")!
      .querySelector("input[type=checkbox]") as HTMLInputElement;
    await act(async () => {
      fireEvent.click(prfCheckbox);
    });

    expect(mockApi.updateSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        retrieval: expect.objectContaining({
          hyde: expect.any(Object),
          pseudo_relevance_feedback: expect.objectContaining({ enabled: true }),
        }),
      }),
    );
  });

  it("allows enabled HyDE to be turned off when generation is unavailable", async () => {
    const settingsWithHyde = {
      ...mockSettings,
      retrieval: {
        hyde: { enabled: true, hypotheticals: 1, include_query: true },
        pseudo_relevance_feedback: {
          enabled: false,
          feedback_docs: 5,
          alpha: 1,
          beta: 0.5,
        },
      },
    };
    mockApi.getSettings.mockResolvedValue(settingsWithHyde);
    mockApi.updateSettings.mockImplementation(async (patch: any) => ({
      ...settingsWithHyde,
      ...patch,
    }));

    await act(async () => {
      render(<SettingsModal {...defaultProps} />);
    });

    const hydeCheckbox = screen
      .getByText(/HyDE/i)
      .closest("label")!
      .querySelector("input[type=checkbox]") as HTMLInputElement;
    expect(hydeCheckbox.checked).toBe(true);
    expect(hydeCheckbox.disabled).toBe(false);

    await act(async () => {
      fireEvent.click(hydeCheckbox);
    });

    expect(mockApi.updateSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        retrieval: expect.objectContaining({
          hyde: expect.objectContaining({ enabled: false }),
        }),
      }),
    );
  });

  it("closes on Escape and backdrop click, and holds docked browser panes while open", async () => {
    const { useBrowserStore } = await import("../stores/useBrowserStore");
    useBrowserStore.setState({ holdCount: 0, held: false });
    const onClose = vi.fn();

    let rerender!: ReturnType<typeof render>["rerender"];
    await act(async () => {
      ({ rerender } = render(<SettingsModal {...defaultProps} isOpen={true} onClose={onClose} />));
    });

    expect(useBrowserStore.getState().held).toBe(true);

    const dialog = screen.getByRole("dialog", { name: "Settings" });
    fireEvent.mouseDown(dialog.parentElement!);
    expect(onClose).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(2);

    await act(async () => {
      rerender(<SettingsModal {...defaultProps} isOpen={false} onClose={onClose} />);
    });
    expect(useBrowserStore.getState().held).toBe(false);
  });

  it("opens directly to initialTab when provided", async () => {
    let rerender!: ReturnType<typeof render>["rerender"];
    await act(async () => {
      ({ rerender } = render(
        <SettingsModal {...defaultProps} isOpen={false} initialTab={undefined} />,
      ));
    });

    await act(async () => {
      rerender(
        <SettingsModal {...defaultProps} isOpen={true} initialTab="semantic-models" />,
      );
    });

    const semanticPanel = document.querySelector('[data-settings-panel="semantic-models"]');
    expect(semanticPanel).toHaveClass("block");
    expect(document.querySelector('[data-settings-panel="interface"]')).toHaveClass("hidden");
  });
});
