import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DictionaryStatus, ReaderCapability, SignalReport, ValidationProgress } from "../lib/lovm";
import type { EmbedDone, EmbedProgress, GenerationDone, GenerationError, Settings } from "../lib/types";
import { useReaderStore } from "../stores/useReaderStore";
import { useSettingsStore } from "../stores/useSettingsStore";
import { signalOf } from "../test/lovm";
import LovmSettingsPanel from "./LovmSettingsPanel";

const reader = (patch: Partial<ReaderCapability>): ReaderCapability => ({
  engine: "transformers", model_id: "org/reader", display_name: "Reader", description: "Reads",
  operations: ["token_logprobs", "hidden_states"], layers: 24, attention_layers: [], context_length: 32_768,
  is_cached: true, is_default: true, is_recommended: true, size_bytes: 1_073_741_824, ...patch,
});
const DICTIONARY: DictionaryStatus = {
  id: "dict", display_name: "Dictionary", reader: "org/other", repository: "org/sae", license: "Apache-2.0",
  width: 32_768, sparsity: 50, layers_covered: [1, 2, 3], layers: [12], size_bytes: 524_288_000, installed: false, fit: null,
};
const REPORT: SignalReport = {
  configuration: "Qwen reader, e5 embedder",
  reference_version: 3,
  current: true,
  signals: [
    signalOf(),
    signalOf({ id: "voice", claim: "This does not sound like the rest", available: false, missing: ["a style embedder"],
      metric: "auc", score: null, lower_bound: null, documents: 0, tier: null }),
    signalOf({ id: "flow", claim: "A rough transition", metric: "auc", score: 0.875, lower_bound: 0.81, tier: "tentative" }),
  ],
};
const SETTINGS = {
  reader: { enabled: false, engine: "transformers", model: null, device: null },
  lovm: { enabled: false, show_tentative: false, style_embedder: null, dictionary: null, baseline: ["/w/old.md"] },
} as unknown as Settings;

describe("LovmSettingsPanel", () => {
  const handlers: {
    progress?: (progress: EmbedProgress) => void;
    done?: (done: GenerationDone) => void;
    error?: (error: GenerationError) => void;
    validation?: (progress: ValidationProgress) => void;
    embedDone?: (done: EmbedDone) => void;
  } = {};
  const keep = (name: keyof typeof handlers) => vi.fn(async (handler: never) => {
    handlers[name] = handler;
    return () => {};
  });
  const api = {} as any;
  const onUpdateSettings = vi.fn();
  const refreshReady = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    onUpdateSettings.mockResolvedValue(undefined);
    refreshReady.mockResolvedValue(false);
    Object.assign(api, {
      listReaderModels: vi.fn().mockResolvedValue([
        reader({}),
        reader({ model_id: "org/large", display_name: "Large", is_cached: false, is_default: false, size_bytes: null }),
      ]),
      getReaderModelSize: vi.fn().mockResolvedValue(2_147_483_648),
      loadReaderModel: vi.fn().mockResolvedValue(true),
      lovmStatus: vi.fn().mockResolvedValue({ reader: true, embedder: true, style_embedder: false, generator: false }),
      lovmDictionaries: vi.fn().mockResolvedValue([DICTIONARY]),
      lovmInstallDictionary: vi.fn().mockResolvedValue(undefined),
      lovmSignals: vi.fn().mockResolvedValue(REPORT),
      lovmValidate: vi.fn().mockResolvedValue(undefined),
      lovmCancelValidation: vi.fn().mockResolvedValue(undefined),
      getEmbedderCapabilities: vi.fn().mockResolvedValue({
        engines: ["SBERT"], roles: [], models: [
          { engine: "SBERT", model_id: "org/style", display_name: "Style", description: "Voice", dimension: 768, locally_available: false, size_bytes: 1 },
          { engine: "SBERT", model_id: "me/custom", display_name: "Custom", description: "", dimension: null, locally_available: true, size_bytes: null },
        ],
      }),
      downloadModel: vi.fn().mockResolvedValue(undefined),
      onReaderProgress: keep("progress"),
      onReaderDone: keep("done"),
      onReaderError: keep("error"),
      onLovmValidation: keep("validation"),
      onEmbedProgress: vi.fn().mockResolvedValue(() => {}),
      onEmbedDone: keep("embedDone"),
      onEmbedError: vi.fn().mockResolvedValue(() => {}),
    });
    useReaderStore.setState({ ready: false, refreshReady });
    useSettingsStore.setState({ fileList: [] });
  });

  const mount = async (settings = SETTINGS, visible = true) => {
    const result = render(
      <LovmSettingsPanel api={api} settings={settings} onUpdateSettings={onUpdateSettings} visible={visible} />,
    );
    await act(async () => {});
    return result;
  };

  it("asks nothing of the backend while it is hidden", async () => {
    await mount(SETTINGS, false);
    for (const ask of ["listReaderModels", "lovmStatus", "lovmDictionaries", "lovmSignals", "getEmbedderCapabilities"]) {
      expect(api[ask]).not.toHaveBeenCalled();
    }
  });

  it("switches reading on, and says what is missing for the rest", async () => {
    await mount();
    expect(screen.getByText(/Not ready\. No voice shifts/)).toBeInTheDocument();
    expect(screen.getByText(/No explanations, remarks or rewrites/)).toBeInTheDocument();
    await act(async () => fireEvent.click(screen.getByLabelText("Read my drafts while I edit them")));
    expect(onUpdateSettings).toHaveBeenCalledWith({ lovm: { ...SETTINGS.lovm, enabled: true } });
  });

  it("gets a reader once by saving it, and follows its download to the end", async () => {
    await mount();
    expect(screen.getByText(/Provides word predictability, hidden states\. 24 layers, 32,768 tokens/)).toBeInTheDocument();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: /Large/ })));
    expect(await screen.findByText("Estimated download: 2.0 GB")).toBeInTheDocument();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Download and read with it" })));
    expect(onUpdateSettings).toHaveBeenCalledWith({ reader: { ...SETTINGS.reader, enabled: true, model: "org/large" } });
    expect(api.loadReaderModel).not.toHaveBeenCalled();

    act(() => handlers.progress!({ Setup: "Installing Transformers" }));
    expect(screen.getByText("Installing Transformers")).toBeInTheDocument();
    act(() => handlers.progress!({ Download: { bytes_received: 1_073_741_824, total_bytes: 2_147_483_648 } } as EmbedProgress));
    expect(screen.getByText("50%")).toBeInTheDocument();
    refreshReady.mockClear();
    await act(async () => handlers.done!({ model: "org/large" }));
    expect(screen.queryByText("50%")).not.toBeInTheDocument();
    expect(refreshReady).toHaveBeenCalled();
    expect(api.listReaderModels).toHaveBeenCalledTimes(2);
  });

  it("reloads the reader already chosen without rewriting the settings", async () => {
    await mount({ ...SETTINGS, reader: { ...SETTINGS.reader, enabled: true, model: "org/reader" } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Reload the reader" })));
    expect(api.loadReaderModel).toHaveBeenCalledOnce();
    expect(onUpdateSettings).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Reload the reader" })).toBeEnabled();
  });

  it("says why an install did not finish", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await mount();
    await act(async () => handlers.error!({ message: "disk full" }));
    expect(screen.getByRole("alert")).toHaveTextContent("disk full");
    error.mockRestore();
  });

  it("downloads a dictionary and shows what it is, with its fit once measured", async () => {
    await mount({ ...SETTINGS, reader: { ...SETTINGS.reader, enabled: true, model: "org/reader" } });
    expect(screen.getByText("500 MB · Apache-2.0 · org/sae")).toBeInTheDocument();
    expect(screen.getByText(/Trained on org\/other, not on your reader org\/reader/)).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "Dictionary" })).toBeDisabled();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Download Dictionary" })));
    expect(api.lovmInstallDictionary).toHaveBeenCalledWith("dict");
    act(() => handlers.progress!({ Download: { bytes_received: 1, total_bytes: 4 } } as EmbedProgress));
    expect(screen.getByText("25%")).toBeInTheDocument();
    api.lovmDictionaries.mockResolvedValue([{ ...DICTIONARY, installed: true, fit: 0.82 }]);
    await act(async () => handlers.done!({ model: "dict" }));
    expect(screen.getByText(/reconstructs 82%/)).toBeInTheDocument();
    await act(async () => fireEvent.click(screen.getByRole("radio", { name: "Dictionary" })));
    expect(onUpdateSettings).toHaveBeenCalledWith({ lovm: { ...SETTINGS.lovm, dictionary: "dict" } });
  });

  it("fills the style slot after its download, and not with a model of unknown width", async () => {
    await mount();
    fireEvent.click(screen.getByRole("button", { name: /Custom/ }));
    expect(screen.getByRole("button", { name: "Use for voice" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: /^Style/ }));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Download and use for voice" })));
    const style_embedder = { engine: "SBERT", model: "org/style", dimension: 768 };
    expect(api.downloadModel).toHaveBeenCalledWith(style_embedder);
    expect(onUpdateSettings).not.toHaveBeenCalled();
    await act(async () => handlers.embedDone!({ operation: "Build" }));
    expect(onUpdateSettings).not.toHaveBeenCalled();
    await act(async () => handlers.embedDone!({ operation: "Download" }));
    expect(onUpdateSettings).toHaveBeenCalledWith({ lovm: { ...SETTINGS.lovm, style_embedder } });
  });

  it("chooses the writer's earlier documents from the library", async () => {
    useSettingsStore.setState({ fileList: [{ path: "/w/essay.md", title: "My essay" }, { path: "/w/old.md" }] as never });
    await mount();
    fireEvent.change(screen.getByLabelText("Find a document you wrote"), { target: { value: "essay" } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "My essay" })));
    expect(onUpdateSettings).toHaveBeenLastCalledWith({ lovm: { ...SETTINGS.lovm, baseline: ["/w/old.md", "/w/essay.md"] } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Remove old.md from your earlier writing" })));
    expect(onUpdateSettings).toHaveBeenLastCalledWith({ lovm: { ...SETTINGS.lovm, baseline: [] } });
  });

  it("lists every signal with its claim, score, tier and what it lacks", async () => {
    await mount();
    const row = (claim: string) => within(screen.getByText(claim).closest("li")!);
    expect(row("This token is a stumble").getByText("Ranked first in 94%, at least 91%, 40 documents")).toBeInTheDocument();
    expect(row("This token is a stumble").getByText("Established")).toBeInTheDocument();
    expect(row("A rough transition").getByText("AUC 0.88, at least 0.81, 40 documents")).toBeInTheDocument();
    expect(row("This does not sound like the rest").getByText("Not available. Needs a style embedder")).toBeInTheDocument();
    expect(row("This does not sound like the rest").getByText("Not measured")).toBeInTheDocument();
    expect(screen.queryByRole("note")).not.toBeInTheDocument();
  });

  it("says plainly when the tiers are for another configuration", async () => {
    api.lovmSignals.mockResolvedValue({ ...REPORT, current: false });
    await mount();
    expect(screen.getByRole("note")).toHaveTextContent("These tiers are not for the models chosen now.");
  });

  it("runs the validation, shows how far it is, and cancels it", async () => {
    await mount();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Measure again" })));
    expect(api.lovmValidate).toHaveBeenCalledOnce();
    act(() => handlers.validation!({ phase: "signals", item: "flow", done: 3, total: 12, error: null }));
    expect(screen.getByRole("status")).toHaveTextContent("Scoring signals: flow (3 of 12)");
    expect(screen.getByRole("progressbar", { name: "Validation progress" })).toHaveAttribute("aria-valuenow", "3");
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Cancel" })));
    expect(api.lovmCancelValidation).toHaveBeenCalledOnce();
    await act(async () => handlers.validation!({ phase: "cancelled", item: null, done: 3, total: 12, error: null }));
    expect(screen.queryByRole("progressbar", { name: "Validation progress" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Measure again" })).toBeEnabled();
    await waitFor(() => expect(api.lovmSignals).toHaveBeenCalledTimes(2));
  });

  it("shows why a validation failed", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await mount();
    await act(async () => handlers.validation!({ phase: "failed", item: null, done: 0, total: 0, error: "reader died" }));
    expect(screen.getByRole("alert")).toHaveTextContent("reader died");
    error.mockRestore();
  });
});
