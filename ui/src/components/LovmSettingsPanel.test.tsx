import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ReaderCapability, ReaderCatalogue, SignalReport, ValidationProgress } from "../lib/lovm";
import type { EmbedDone, EmbedProgress, GenerationDone, GenerationError, Settings } from "../lib/types";
import { useReaderStore } from "../stores/useReaderStore";
import { useSettingsStore } from "../stores/useSettingsStore";
import { signalOf } from "../test/lovm";
import LovmSettingsPanel from "./LovmSettingsPanel";

const reader = (patch: Partial<ReaderCapability>): ReaderCapability => ({
  engine: "transformers", model_id: "org/reader", display_name: "Reader", description: "Reads",
  operations: ["token_logprobs", "continuations"], layers: 24, context_length: 32_768,
  is_cached: true, is_default: true, is_recommended: true, size_bytes: 1_073_741_824, resident_bytes: null, ...patch,
});
const GB = 1_073_741_824;
const catalogueOf = (models: ReaderCapability[], patch: Partial<ReaderCatalogue> = {}): ReaderCatalogue =>
  ({ engines: ["transformers"], memory_bytes: 24 * GB, models, verifiers: [], deciders: [], ...patch });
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
  reader: { engine: "transformers", model: "org/reader", device: null },
  lovm: { enabled: true, show_tentative: false, style_embedder: null, verifier: null, decider: null, decisions: [], baseline: ["/w/old.md"] },
} as unknown as Settings;
/** As Wilkes comes: off, with no reader chosen. */
const NEW = {
  ...SETTINGS,
  reader: { ...SETTINGS.reader, model: null },
  lovm: { ...SETTINGS.lovm, enabled: false },
} as Settings;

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
      getReaderCatalogue: vi.fn().mockResolvedValue(catalogueOf([
        reader({}),
        reader({ model_id: "org/large", display_name: "Large", is_cached: false, is_default: false, size_bytes: null }),
      ])),
      getReaderModelSize: vi.fn().mockResolvedValue(2_147_483_648),
      loadReaderModel: vi.fn().mockResolvedValue(true),
      lovmStatus: vi.fn().mockResolvedValue({
        reader: true, embedder: true, style_embedder: false, generator: false, verifier: false, decider: false, open_drafts: [],
      }),
      lovmDecisions: vi.fn().mockResolvedValue([]),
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

  const unfold = (name: string) => fireEvent.click(screen.getByRole("button", { name: new RegExp(`^${name}`), expanded: false }));

  it("asks nothing of the backend while it is hidden", async () => {
    await mount(SETTINGS, false);
    for (const ask of ["getReaderCatalogue", "lovmStatus", "lovmSignals", "getEmbedderCapabilities"]) {
      expect(api[ask]).not.toHaveBeenCalled();
    }
  });

  const SWITCH = "Read my drafts while I edit them";
  const state = () => screen.getByRole("group", { name: "State of the reader" });

  it("explains how to start when no default reader is offered", async () => {
    api.getReaderCatalogue.mockResolvedValue(catalogueOf([reader({ is_default: false })]));
    await mount(NEW);
    expect(screen.getByLabelText(SWITCH)).toBeDisabled();
    expect(state()).toHaveTextContent("Choose a model under Reader");
    unfold("Reader");
    expect(screen.getByText("Reader model")).toBeVisible();
  });

  it("distinguishes an empty catalogue from a missing default", async () => {
    api.getReaderCatalogue.mockResolvedValue(catalogueOf([]));
    await mount(NEW);
    expect(state()).toHaveTextContent("No reader models are available.");
  });

  it("discloses remote reading before activation", async () => {
    await mount({ ...NEW, remote_reading: { enabled: true } } as Settings);
    expect(screen.getByText("Draft text goes to your configured reading host.")).toBeVisible();
    expect(screen.getByRole("button", { name: /^Reader/ })).toHaveAccessibleDescription("Choose the model and how it runs.");
  });

  it("is set up by one switch, which gets the reader to use on this machine", async () => {
    const fourBit = reader({ engine: "mlx", model_id: "org/reader-4bit", display_name: "Four bit", is_cached: false, size_bytes: 2 * GB });
    api.getReaderCatalogue.mockResolvedValue(catalogueOf([fourBit, reader({})], { engines: ["mlx", "transformers"] }));
    const { rerender } = await mount(NEW);
    expect(state()).toHaveTextContent("Turning it on downloads Four bit (2.0 GB) and gets it ready.");
    expect(screen.queryByRole("button", { name: /^Reasoning/ })).not.toBeInTheDocument();

    await act(async () => fireEvent.click(screen.getByLabelText(SWITCH)));
    const reads = {
      reader: { ...NEW.reader, engine: "mlx", model: "org/reader-4bit" },
      lovm: { ...NEW.lovm, enabled: true },
    };
    expect(onUpdateSettings).toHaveBeenCalledExactlyOnceWith(reads);
    expect(api.loadReaderModel).not.toHaveBeenCalled();
    rerender(<LovmSettingsPanel api={api} settings={{ ...NEW, ...reads } as Settings} onUpdateSettings={onUpdateSettings} visible />);
    act(() => handlers.progress!({ Setup: "Installing MLX" }));
    expect(state()).toHaveTextContent("Installing MLX");
    act(() => handlers.progress!({ Download: { bytes_received: GB, total_bytes: 2 * GB } } as EmbedProgress));
    expect(within(state()).getByText("50%")).toBeInTheDocument();
    refreshReady.mockClear();
    await act(async () => handlers.done!({ model: "org/reader-4bit" }));
    expect(refreshReady).toHaveBeenCalled();
    expect(state()).toHaveTextContent("Ready. Four bit reads the drafts you open.");
    expect(screen.getByLabelText(SWITCH)).toBeChecked();
  });

  it("turns off, and on again with the reader chosen before", async () => {
    const { rerender } = await mount();
    await act(async () => fireEvent.click(screen.getByLabelText(SWITCH)));
    const off = { ...SETTINGS, lovm: { ...SETTINGS.lovm, enabled: false } } as Settings;
    expect(onUpdateSettings).toHaveBeenLastCalledWith({ lovm: off.lovm });
    rerender(<LovmSettingsPanel api={api} settings={off} onUpdateSettings={onUpdateSettings} visible />);
    await act(async () => {});
    expect(state()).toHaveTextContent("Reads with Reader.");
    await act(async () => fireEvent.click(screen.getByLabelText(SWITCH)));
    expect(onUpdateSettings).toHaveBeenLastCalledWith({ lovm: SETTINGS.lovm });
  });

  it("is off without a reader, whatever the setting says", async () => {
    await mount({ ...NEW, lovm: { ...NEW.lovm, enabled: true } } as Settings);
    expect(screen.getByLabelText(SWITCH)).not.toBeChecked();
    expect(screen.getByLabelText(SWITCH)).toBeEnabled();
  });

  it("names the models chosen elsewhere that it would draw on, while they are missing", async () => {
    await mount();
    expect(screen.getByText(/^A language model \(Generation, LLMs\)/)).toBeInTheDocument();
    expect(screen.queryByText(/^An embedding model/)).not.toBeInTheDocument();
  });

  it("gets another reader once by saving it", async () => {
    await mount();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: /Large/, hidden: true })));
    expect(await screen.findByText("Estimated download: 2.0 GB")).toBeInTheDocument();
    unfold("Reader");
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Download and read with it" })));
    expect(onUpdateSettings).toHaveBeenCalledWith({ reader: { ...SETTINGS.reader, model: "org/large" } });
    expect(api.loadReaderModel).not.toHaveBeenCalled();
    expect(state()).toHaveTextContent("Preparing…");
    await act(async () => handlers.done!({ model: "org/large" }));
    expect(api.getReaderCatalogue).toHaveBeenCalledTimes(2);
  });

  it("only notes another reader while drafts are not read", async () => {
    await mount(NEW);
    unfold("Reader");
    await act(async () => fireEvent.click(screen.getByRole("button", { name: /Large/ })));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Read with this model" })));
    expect(onUpdateSettings).toHaveBeenCalledWith({ reader: { ...NEW.reader, model: "org/large" } });
    expect(state()).not.toHaveTextContent("Preparing…");
  });

  it("reloads the reader already chosen without rewriting the settings", async () => {
    await mount();
    unfold("Reader");
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Reload the reader" })));
    expect(api.loadReaderModel).toHaveBeenCalledOnce();
    expect(onUpdateSettings).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Reload the reader" })).toBeEnabled();
  });

  it("offers to load a reader that is not there", async () => {
    api.lovmStatus.mockResolvedValue({
      reader: false, embedder: true, style_embedder: false, generator: false, verifier: false, decider: false, open_drafts: [],
    });
    await mount();
    expect(state()).toHaveTextContent("Reader is not loaded.");
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Load it" })));
    expect(api.loadReaderModel).toHaveBeenCalledOnce();
  });

  const withReader = (patch: Partial<Settings["reader"]>) =>
    ({ ...SETTINGS, reader: { ...SETTINGS.reader, ...patch } }) as Settings;

  it("offers no engine where there is only one to read with", async () => {
    await mount();
    unfold("Reader");
    expect(screen.queryByRole("radiogroup", { name: "Reader engine" })).not.toBeInTheDocument();
    expect(screen.getByLabelText("Device")).toBeInTheDocument();
  });

  it("changes the engine along with its model, never one without the other", async () => {
    api.getReaderCatalogue.mockResolvedValue(catalogueOf(
      [reader({ engine: "mlx", model_id: "org/reader-4bit", display_name: "Four bit" }), reader({})],
      { engines: ["mlx", "transformers"] },
    ));
    await mount();
    unfold("Reader");
    const picker = within(screen.getByRole("radiogroup", { name: "Reader engine" }));
    expect(picker.getByRole("radio", { name: "Transformers" })).toBeChecked();
    expect(screen.getByLabelText("Device")).toBeInTheDocument();
    fireEvent.click(picker.getByRole("radio", { name: "MLX" }));
    expect(screen.queryByLabelText("Device")).not.toBeInTheDocument();
    expect(onUpdateSettings).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Read with this model" })));
    expect(onUpdateSettings).toHaveBeenCalledExactlyOnceWith({
      reader: { ...SETTINGS.reader, engine: "mlx", model: "org/reader-4bit" },
    });
  });

  it("puts each reader's memory beside the machine's, and warns past two thirds of it", async () => {
    api.getReaderCatalogue.mockResolvedValue(catalogueOf([
      reader({ display_name: "Small", resident_bytes: 6 * GB }),
      reader({ model_id: "org/limit", display_name: "Limit", resident_bytes: 16 * GB }),
      reader({ model_id: "org/big", display_name: "Big", resident_bytes: 16.3 * GB }),
      reader({ model_id: "org/unknown", display_name: "Unknown", resident_bytes: null }),
    ]));
    await mount();
    const row = (name: string) => within(screen.getByText("Reader model").closest("section")!).getByText(name).closest("button")!;
    expect(row("Small")).toHaveTextContent("6 GB of 24 GB memory");
    expect(row("Small")).not.toHaveTextContent("May slow");
    expect(row("Limit")).not.toHaveTextContent("May slow");
    expect(row("Big")).toHaveTextContent("16.3 GB of 24 GB memory. May slow this computer down.");
    expect(row("Unknown")).not.toHaveTextContent("memory");
  });

  it("leaves the device to the other Wilkes when it reads, and speaks of its memory", async () => {
    api.getReaderCatalogue.mockResolvedValue(catalogueOf([reader({ resident_bytes: 6 * GB })], { memory_bytes: 8 * GB }));
    await mount({ ...SETTINGS, remote_reading: { enabled: true, address: "http://mini:2020" } });
    expect(screen.queryByLabelText("Device")).not.toBeInTheDocument();
    expect(screen.getByText(/6 GB of 8 GB memory\. May slow that computer down/)).toBeInTheDocument();
  });

  it("offers the one engine the other Wilkes has when the one chosen does not run there", async () => {
    await mount({
      ...withReader({ engine: "mlx", model: "org/reader-4bit" }),
      remote_reading: { enabled: true, address: "http://mini:2020" },
    });
    unfold("Reader");
    const picker = within(screen.getByRole("radiogroup", { name: "Reader engine" }));
    expect(picker.queryByRole("radio", { name: "MLX" })).not.toBeInTheDocument();
    fireEvent.click(picker.getByRole("radio", { name: "Transformers" }));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Read with this model" })));
    expect(onUpdateSettings).toHaveBeenCalledWith({ reader: SETTINGS.reader });
  });

  it("says why an install did not finish", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await mount();
    await act(async () => handlers.error!({ message: "disk full" }));
    expect(screen.getByRole("alert")).toHaveTextContent("disk full");
    error.mockRestore();
  });

  it("fills the style slot after its download, and not with a model of unknown width", async () => {
    await mount();
    unfold("Voice");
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

  describe("the reasoning checker", () => {
    const CHECKER = reader({
      model_id: "org/checker", display_name: "Checker", is_cached: false, is_default: false, is_recommended: false,
      size_bytes: 15 * GB, resident_bytes: 8 * GB,
    });
    const verifier = { engine: "transformers" as const, model: "org/checker" };
    const lovmWith = (patch: Partial<Settings["lovm"]>) => ({ ...SETTINGS, lovm: { ...SETTINGS.lovm, ...patch } }) as Settings;
    beforeEach(() => api.getReaderCatalogue.mockResolvedValue(catalogueOf(
      [reader({})], {
        verifiers: [CHECKER, { ...CHECKER, engine: "mlx", display_name: "Checker for MLX" }],
      },
    )));
    const checkers = () => within(screen.getByRole("button", { name: /^Reasoning/ }).closest("section")!);

    it("is got by saving it, and followed to the end", async () => {
      const settings = lovmWith({ enabled: true });
      await mount(settings);
      unfold("Reasoning");
      expect(checkers().queryByText("Checker for MLX")).not.toBeInTheDocument();
      expect(checkers().getByText(/8 GB of 24 GB memory/)).toBeInTheDocument();
      fireEvent.click(checkers().getByRole("button", { name: /^Checker/ }));
      await act(async () => fireEvent.click(checkers().getByRole("button", { name: "Download and check with it" })));
      expect(onUpdateSettings).toHaveBeenCalledWith({ lovm: { ...settings.lovm, verifier } });
      act(() => handlers.progress!({ Download: { bytes_received: 1, total_bytes: 4 } } as EmbedProgress));
      expect(checkers().getByText("25%")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Reload the reader", hidden: true })).toBeDisabled();
      await act(async () => handlers.done!({ model: "org/checker" }));
      expect(checkers().queryByText("25%")).not.toBeInTheDocument();
    });

    it("says that its marks are hidden, and shows them", async () => {
      const settings = lovmWith({ enabled: true, verifier });
      await mount(settings);
      unfold("Reasoning");
      await act(async () => fireEvent.click(checkers().getByRole("button", { name: "Show tentative marks" })));
      expect(onUpdateSettings).toHaveBeenLastCalledWith({ lovm: { ...settings.lovm, show_tentative: true } });
      await act(async () => fireEvent.click(checkers().getByRole("button", { name: "Use none" })));
      expect(onUpdateSettings).toHaveBeenLastCalledWith({ lovm: { ...settings.lovm, verifier: null } });
    });

    it("says when it was chosen for the other engine", async () => {
      await mount(lovmWith({ enabled: true, verifier: { ...verifier, engine: "mlx" } }));
      unfold("Reasoning");
      expect(checkers().getByText(/Chosen for MLX, and the reader runs on Transformers/)).toBeInTheDocument();
      expect(checkers().queryByText(/Not ready/)).not.toBeInTheDocument();
    });

    it("does not pass for the signals having been measured", async () => {
      api.lovmSignals.mockResolvedValue({ ...REPORT, current: false, signals: [
        signalOf({ tier: null, score: null }),
        signalOf({ id: "step", claim: "This does not hold", tier: "tentative", score: null, lower_bound: null, documents: 0 }),
      ] });
      await mount();
      expect(state()).toHaveTextContent("marks nothing until it is");
      expect(screen.getByText("This does not hold").closest("li")).toHaveTextContent("Not measured here");
    });
  });

  it("gets a decision model the same way, beside the decisions it is for", async () => {
    const model = reader({ model_id: "org/decider", display_name: "Decider", is_cached: false, size_bytes: 9 * GB });
    api.getReaderCatalogue.mockResolvedValue(catalogueOf([reader({})], { deciders: [model] }));
    const settings = { ...SETTINGS, lovm: { ...SETTINGS.lovm, enabled: true } } as Settings;
    await mount(settings);
    unfold("Decisions");
    const section = within(screen.getByRole("button", { name: /^Decisions/ }).closest("section")!);
    fireEvent.click(section.getByRole("button", { name: /^Decider/ }));
    await act(async () => fireEvent.click(section.getByRole("button", { name: "Download and decide with it" })));
    const decider = { engine: "transformers", model: "org/decider" };
    expect(onUpdateSettings).toHaveBeenCalledWith({ lovm: { ...settings.lovm, decider } });
    expect(section.getByRole("region", { name: "What it decides" })).toBeInTheDocument();
  });

  it("chooses the writer's earlier documents from the library", async () => {
    useSettingsStore.setState({ fileList: [{ path: "/w/essay.md", title: "My essay" }, { path: "/w/old.md" }] as never });
    await mount();
    unfold("Your earlier writing 1 document");
    fireEvent.change(screen.getByLabelText("Find a document you wrote"), { target: { value: "essay" } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "My essay" })));
    expect(onUpdateSettings).toHaveBeenLastCalledWith({ lovm: { ...SETTINGS.lovm, baseline: ["/w/old.md", "/w/essay.md"] } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Remove old.md from your earlier writing" })));
    expect(onUpdateSettings).toHaveBeenLastCalledWith({ lovm: { ...SETTINGS.lovm, baseline: [] } });
  });

  it("groups the signals by what they are worth, with their scores and what they lack", async () => {
    await mount();
    unfold("What it can notice 2 of 3");
    const group = (name: RegExp) => screen.getByRole("button", { name }).closest("section")!;
    expect(group(/^Established 1$/)).toHaveTextContent("This token is a stumbleRanked first in 94%, at least 91%, 40 documents");
    expect(group(/^Tentative 1$/)).toHaveTextContent("A rough transitionAUC 0.88, at least 0.81, 40 documents");
    expect(screen.getByText("This does not sound like the rest")).not.toBeVisible();
    unfold("Not available 1");
    expect(screen.getByText("This does not sound like the rest").closest("li")).toHaveTextContent("Needs a style embedder");
    expect(screen.getByText("This does not sound like the rest")).toBeVisible();
  });

  it("says that nothing is marked while the reader was not tried, and tries it", async () => {
    api.lovmSignals.mockResolvedValue({ ...REPORT, current: false, signals: REPORT.signals.map((signal) => ({ ...signal, tier: null, score: null })) });
    await mount();
    expect(state()).toHaveTextContent("Reader has not been tried on the sample essays, and marks nothing until it is.");
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Try it now" })));
    expect(api.lovmValidate).toHaveBeenCalledOnce();
  });

  it("follows a run nobody here asked for", async () => {
    await mount();
    expect(within(state()).queryByRole("button")).not.toBeInTheDocument();
    act(() => handlers.validation!({ phase: "signals", item: null, done: 0, total: 0, error: null }));
    expect(state()).toHaveTextContent("Trying Reader on sample essays with known flaws");
    expect(within(state()).getByRole("button", { name: "Cancel" })).toBeEnabled();
  });

  it("says plainly when the tiers are unfinished or out of date", async () => {
    api.lovmSignals.mockResolvedValue({ ...REPORT, current: false });
    await mount();
    expect(state()).toHaveTextContent("only partly tried, or on older sample essays");
    expect(screen.getByRole("button", { name: "Try it now" })).toBeEnabled();
  });

  it("knows a run has ended that ended while it was hidden", async () => {
    const { rerender } = await mount();
    act(() => handlers.validation!({ phase: "signals", item: "flow", done: 3, total: 12, error: null }));
    const show = (visible: boolean) => rerender(
      <LovmSettingsPanel api={api} settings={SETTINGS} onUpdateSettings={onUpdateSettings} visible={visible} />,
    );
    show(false);
    await act(async () => handlers.validation!({ phase: "done", item: null, done: 12, total: 12, error: null }));
    expect(api.lovmSignals).toHaveBeenCalledOnce();
    show(true);
    await act(async () => {});
    expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
    expect(api.lovmSignals).toHaveBeenCalledTimes(2);
  });

  it("runs the validation, shows how far it is, and cancels it", async () => {
    await mount();
    unfold("What it can notice");
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Measure again" })));
    expect(api.lovmValidate).toHaveBeenCalledOnce();
    act(() => handlers.validation!({ phase: "signals", item: "flow", done: 3, total: 12, error: null }));
    expect(screen.getByRole("status")).toHaveTextContent("Reading test texts: flow (3 of 12)");
    expect(screen.getByRole("progressbar", { name: "Measurement progress" })).toHaveAttribute("aria-valuenow", "3");
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Cancel" })));
    expect(api.lovmCancelValidation).toHaveBeenCalledOnce();
    await act(async () => handlers.validation!({ phase: "cancelled", item: null, done: 3, total: 12, error: null }));
    expect(screen.queryByRole("progressbar", { name: "Measurement progress" })).not.toBeInTheDocument();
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
