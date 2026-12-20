import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { EditorView } from "@codemirror/view";
import { beforeEach, describe, expect, it, vi } from "vitest";

// These are about what the assistant does in a real editor.
vi.unmock("@codemirror/view");
vi.unmock("@codemirror/state");

import type { Analysis, LovmSettings, OpenedSession } from "../lib/lovm";
import type { GenerationStreamEvent, Settings } from "../lib/types";
import { api } from "../services";
import { useEditorStore } from "../stores/useEditorStore";
import { useReaderStore } from "../stores/useReaderStore";
import { useSettingsStore } from "../stores/useSettingsStore";
import { analysisOf, signalOf } from "../test/lovm";
import DocumentEditor from "./DocumentEditor";

vi.mock("../services", () => ({
  api: {
    cancelCompletion: vi.fn(),
    completionFeedback: vi.fn(),
    onCompletion: vi.fn(),
    requestCompletion: vi.fn(),
    saveDocument: vi.fn(),
    updateSettings: vi.fn(),
    resolveAssetUrl: vi.fn((path: string) => path),
    onGenerationStream: vi.fn(),
    onLovmAnalysis: vi.fn(),
    lovmOpen: vi.fn(),
    lovmEdit: vi.fn(),
    lovmClose: vi.fn(),
    lovmRunIdle: vi.fn(),
    lovmLens: vi.fn(),
    lovmStateAt: vi.fn(),
    lovmSetBrief: vi.fn(),
    lovmDismiss: vi.fn(),
    lovmRestore: vi.fn(),
    lovmSaveDraft: vi.fn(),
    lovmDeleteDraft: vi.fn(),
    lovmCompareDraft: vi.fn(),
    lovmExplain: vi.fn(),
    lovmRemark: vi.fn(),
    lovmRetry: vi.fn(),
    lovmSignals: vi.fn(),
  },
}));

const mocked = vi.mocked(api);
const PATH = "/library/draft.md";
const SENTENCES = ["😀 One thing.", "Two things.", "Three things."];
const TEXT = SENTENCES.join(" ");
const LOVM: LovmSettings = { enabled: true, show_tentative: true, style_embedder: null, dictionary: null, baseline: [] };
const FLAGS = {
  0: { badge: "filler" as const },
  1: { badge: "stumble" as const, kind: "unfamiliar_term" as const, event: { detail: "qubit" } },
  2: { badge: "great" as const, tentative: true },
};

let receive: (analysis: Analysis) => void;
let streams: Set<(event: GenerationStreamEvent) => void>;

const emit = (event: GenerationStreamEvent) => act(async () => {
  for (const handler of [...streams]) handler(event);
});
const analyse = (analysis: Analysis) => act(async () => receive(analysis));

async function mount({ settings = LOVM, ready = true, generation = true, language = "markdown", text = TEXT } = {}) {
  useReaderStore.setState({ ready });
  useSettingsStore.setState({ settings: { editor_line_numbers: false, lovm: settings } as Settings });
  const result = render(
    <DocumentEditor content={text} language={language} documentPath={PATH} semanticReady={false} generationReady={generation} />,
  );
  await act(async () => {});
  const dom = result.container.querySelector<HTMLElement>(".cm-editor")!;
  return { ...result, view: () => EditorView.findFromDOM(dom)! };
}

const badges = () => [...document.querySelectorAll(".cm-lovm-badge")].map((badge) => badge.getAttribute("aria-label")!.split(".")[0]);
const caretTo = (view: EditorView, text: string) => act(async () => {
  view.dispatch({ selection: { anchor: view.state.doc.toString().indexOf(text) } });
});

describe("the draft reader in the document editor", () => {
  beforeEach(() => {
    useEditorStore.setState({ buffers: {}, activeEditorPath: null });
    streams = new Set();
    // Only these: the shared setup's stand-ins for the browser are mocks too.
    for (const method of Object.values(mocked)) (method as any).mockReset().mockResolvedValue(undefined);
    mocked.onLovmAnalysis.mockImplementation(async (handler) => {
      receive = handler;
      return vi.fn();
    });
    mocked.onGenerationStream.mockImplementation(async (handler) => {
      streams.add(handler);
      return () => streams.delete(handler);
    });
    mocked.lovmOpen.mockResolvedValue({
      brief: { thesis: "Old thesis", audience: "", tone: "", outline: ["a"], notes: [] },
      drafts: [{ id: "d1", name: "First", saved_at: "2026-12-01T10:00:00Z" }],
      analysis: null,
    } satisfies OpenedSession);
    mocked.lovmSignals.mockResolvedValue({
      configuration: "c", reference_version: 1, current: true, signals: [signalOf()],
    });
    mocked.lovmStateAt.mockResolvedValue({
      paragraph: 0, position: 0, thesis: 0.42, open_promises: [], unresolved: [], unknown_terms: ["qubit"], audience: "experts",
    });
  });

  it.each([
    ["it is switched off", { settings: { ...LOVM, enabled: false } }],
    ["no reader is ready", { ready: false }],
  ])("is not there when %s", async (_name, options) => {
    const { container } = await mount(options);
    expect(mocked.lovmOpen).not.toHaveBeenCalled();
    expect(mocked.onLovmAnalysis).not.toHaveBeenCalled();
    expect(screen.queryByRole("region", { name: "Reader" })).not.toBeInTheDocument();
    expect(container.querySelector("[class*=lovm]")).toBeNull();
  });

  it.each(["markdown", "plaintext"])("opens, follows and closes a session with a %s document", async (language) => {
    const { view, unmount } = await mount({ language });
    expect(mocked.lovmOpen).toHaveBeenCalledWith(PATH, TEXT);
    await analyse(analysisOf(TEXT, SENTENCES, FLAGS));
    expect(badges()).toEqual(["Filler", "Stumble", "Great (tentative)"]);
    expect(screen.getByRole("slider").querySelectorAll("[data-sentence]")).toHaveLength(3);

    await act(async () => view().dispatch({ changes: { from: 0, insert: "Hi. " }, selection: { anchor: 4 } }));
    expect(mocked.lovmEdit).toHaveBeenCalledWith(PATH, `Hi. ${TEXT}`, 4, 1);
    expect(badges()).toHaveLength(3);
    expect(screen.getByText("Reading…")).toBeInTheDocument();

    unmount();
    await waitFor(() => expect(mocked.lovmClose).toHaveBeenCalledWith(PATH));
  });

  it("comes and goes with its setting without disturbing the text", async () => {
    const { view } = await mount();
    const before = view();
    await act(async () => before.dispatch({ changes: { from: 0, insert: "X" } }));
    await analyse(analysisOf(`X${TEXT}`, [`X${SENTENCES[0]}`], FLAGS[0] && { 0: FLAGS[0] }, { revision: 1 }));
    expect(badges()).toEqual(["Filler"]);
    await act(async () => useSettingsStore.setState({ settings: { editor_line_numbers: false, lovm: { ...LOVM, enabled: false } } as Settings }));
    expect(badges()).toEqual([]);
    expect(screen.queryByRole("region", { name: "Reader" })).not.toBeInTheDocument();
    await waitFor(() => expect(mocked.lovmClose).toHaveBeenCalled());
    expect(view()).toBe(before);
    expect(before.state.doc.toString()).toBe(`X${TEXT}`);
  });

  it("links the line and the text both ways", async () => {
    const { view } = await mount();
    await analyse(analysisOf(TEXT, SENTENCES, FLAGS));
    await caretTo(view(), "Two");
    const line = screen.getByRole("slider");
    expect(line).toHaveAttribute("aria-valuenow", "2");
    fireEvent.keyDown(line, { key: "ArrowRight" });
    expect(view().state.selection.main.head).toBe(TEXT.indexOf("Three"));
    line.getBoundingClientRect = () => ({ left: 0, width: 100 }) as DOMRect;
    fireEvent.pointerMove(line, { clientX: 1 });
    expect(document.querySelector(".cm-lovm-hovered")).toHaveTextContent("One thing.");
  });

  it("explains a clicked badge with its evidence, and in words when asked", async () => {
    await mount();
    await analyse(analysisOf(TEXT, SENTENCES, FLAGS));
    await act(async () => document.querySelectorAll<HTMLElement>(".cm-lovm-badge")[1].click());
    const panel = screen.getByRole("complementary", { name: "This sentence" });
    expect(panel).toHaveTextContent("Unfamiliar term");
    expect(panel).toHaveTextContent("qubit");
    expect(panel).toHaveTextContent("1 source · strength 80%");
    expect(panel).toHaveTextContent("This token is a stumble (established): 0.91, higher than 97% of this document, 2.1 standard deviations above your usual");
    await waitFor(() => expect(panel).toHaveTextContent("Could state your thesis42%"));
    expect(mocked.lovmStateAt).toHaveBeenCalledWith(PATH, Array.from("😀 One thing. ").length);

    await act(async () => fireEvent.click(within(panel).getByRole("button", { name: "Explain in words" })));
    const [id, path, event] = mocked.lovmExplain.mock.calls[0];
    expect([path, event]).toEqual([PATH, "event-1"]);
    await emit({ phase: "delta", request_id: id, task: "event_explanation", delta: "Nobody told" });
    expect(panel).toHaveTextContent("Nobody told▍");
    await emit({ phase: "completed", request_id: id, task: "event_explanation", text: "Nobody told me what it is." });
    expect(panel).toHaveTextContent("Nobody told me what it is.");
  });

  it("applies a rewrite only when it is accepted, and then shows the new grade", async () => {
    const { view } = await mount();
    await analyse(analysisOf(TEXT, SENTENCES, FLAGS));
    await act(async () => document.querySelectorAll<HTMLElement>(".cm-lovm-badge")[1].click());
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Suggest a rewrite" })));
    const [id] = mocked.lovmRetry.mock.calls[0];
    await emit({ phase: "completed", request_id: id, task: "sentence_retry", text: "Two better things." });
    expect(view().state.doc.toString()).toBe(TEXT);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Use this" })));
    const text = TEXT.replace("Two things.", "Two better things.");
    expect(view().state.doc.toString()).toBe(text);
    expect(screen.getByText("Reading the rewrite…")).toBeInTheDocument();
    await analyse(analysisOf(text, [SENTENCES[0], "Two better things.", SENTENCES[2]], { 0: FLAGS[0] }, { revision: 1 }));
    expect(screen.getByText("Read again: nothing marked. It was Stumble.")).toBeInTheDocument();
  });

  it("does not put a rewrite over a sentence that has changed", async () => {
    const { view } = await mount();
    await analyse(analysisOf(TEXT, SENTENCES, FLAGS));
    await act(async () => document.querySelectorAll<HTMLElement>(".cm-lovm-badge")[1].click());
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Suggest a rewrite" })));
    await emit({ phase: "completed", request_id: mocked.lovmRetry.mock.calls[0][0], task: "sentence_retry", text: "Other." });
    const at = TEXT.indexOf("things", TEXT.indexOf("Two"));
    await act(async () => view().dispatch({ changes: { from: at, insert: "odd " } }));
    const edited = view().state.doc.toString();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Use this" })));
    expect(screen.getByRole("alert")).toHaveTextContent("The sentence has changed");
    expect(view().state.doc.toString()).toBe(edited);
  });

  it("dismisses a badge with a reason, lists it in the review and restores it", async () => {
    await mount();
    await analyse(analysisOf(TEXT, SENTENCES, FLAGS));
    await act(async () => document.querySelectorAll<HTMLElement>(".cm-lovm-badge")[1].click());
    fireEvent.click(screen.getByRole("button", { name: "Dismiss…" }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByRole("button", { name: "Dismiss" })).toBeDisabled();
    fireEvent.change(within(dialog).getByLabelText("Why it does not apply"), { target: { value: "They know it" } });
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Dismiss" })));
    expect(mocked.lovmDismiss).toHaveBeenCalledWith(PATH, 1, "stumble", "They know it");
    expect(badges()).toEqual(["Filler", "Great (tentative)"]);

    fireEvent.click(screen.getByRole("button", { name: "Review" }));
    expect(screen.getByText("They know it")).toBeInTheDocument();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Restore Stumble" })));
    expect(mocked.lovmRestore).toHaveBeenCalledWith(PATH, 1, "stumble");
    expect(badges()).toHaveLength(3);
  });

  it("walks through the marked sentences in order", async () => {
    const { view } = await mount();
    await caretTo(view(), "One");
    await analyse(analysisOf(TEXT, SENTENCES, { 1: FLAGS[1], 2: FLAGS[2] }));
    fireEvent.click(screen.getByRole("button", { name: "Review" }));
    const panel = screen.getByRole("complementary", { name: "Review" });
    expect(panel).toHaveTextContent("2 to go through");
    await act(async () => fireEvent.click(within(panel).getByRole("button", { name: "Start" })));
    expect(panel).toHaveTextContent("1 of 2");
    expect(within(panel).getByRole("button", { name: "Previous" })).toBeDisabled();
    expect(view().state.selection.main.head).toBe(TEXT.indexOf("Two"));
    await act(async () => fireEvent.click(within(panel).getByRole("button", { name: "Next" })));
    expect(panel).toHaveTextContent("2 of 2");
    expect(within(panel).getByRole("button", { name: "Next" })).toBeDisabled();
    fireEvent.keyDown(panel, { key: "Escape" });
    expect(screen.queryByRole("complementary")).not.toBeInTheDocument();
  });

  it("writes remarks one at a time beside the sentences they are about", async () => {
    await mount();
    await analyse(analysisOf(TEXT, SENTENCES, { 0: FLAGS[0], 1: FLAGS[1] }));
    expect(mocked.lovmRemark).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Show" }));
    await act(async () => fireEvent.click(screen.getByLabelText("Remarks in the margin")));
    expect(mocked.lovmRemark).toHaveBeenCalledOnce();
    await emit({ phase: "completed", request_id: mocked.lovmRemark.mock.calls[0][0], task: "margin_remark", text: "You said that." });
    expect(mocked.lovmRemark.mock.calls.map((call) => call[2])).toEqual([0, 1]);
    expect(screen.getByRole("note", { name: "Reader's remark" })).toHaveTextContent("You said that.");
    await emit({ phase: "failed", request_id: mocked.lovmRemark.mock.calls[1][0], task: "margin_remark", error: "out of memory" });
    expect(screen.getByRole("alert")).toHaveTextContent("Could not write a remark: out of memory");
    expect(mocked.lovmRemark).toHaveBeenCalledTimes(2);
  });

  it("offers nothing that writes when no language model is ready", async () => {
    await mount({ generation: false });
    await analyse(analysisOf(TEXT, SENTENCES, FLAGS));
    await act(async () => document.querySelectorAll<HTMLElement>(".cm-lovm-badge")[1].click());
    expect(screen.queryByRole("button", { name: "Suggest a rewrite" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Explain in words" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Show" }));
    expect(screen.queryByLabelText("Remarks in the margin")).not.toBeInTheDocument();
  });

  it("saves the switch for tentative signals in the settings", async () => {
    await mount();
    await analyse(analysisOf(TEXT, SENTENCES, FLAGS));
    fireEvent.click(screen.getByRole("button", { name: "Show" }));
    await act(async () => fireEvent.click(screen.getByLabelText("Tentative signals")));
    expect(mocked.updateSettings).toHaveBeenCalledWith({ lovm: { ...LOVM, show_tentative: false } });
    expect(badges()).toEqual(["Filler", "Stumble"]);
  });

  it("tints the text by a lens, and by what the caret's sentence rests on", async () => {
    const { view } = await mount();
    await analyse(analysisOf(TEXT, SENTENCES));
    await caretTo(view(), "Three");
    mocked.lovmLens.mockResolvedValue([{ span: { start: 2, end: 5 }, value: 0.9 }]);
    const select = screen.getByLabelText("Tint the text by");
    await act(async () => fireEvent.change(select, { target: { value: "dependency" } }));
    expect(mocked.lovmLens).toHaveBeenCalledWith(PATH, { kind: "dependency", sentence: 2 });
    expect(document.querySelector(".cm-lovm-lens")).toHaveTextContent("One");
    await act(async () => fireEvent.change(select, { target: { value: "" } }));
    expect(document.querySelector(".cm-lovm-lens")).toBeNull();
  });

  it("offers only the lenses the models in use can show, and says what the others lack", async () => {
    const { view } = await mount();
    const { lenses } = analysisOf(TEXT, SENTENCES);
    await analyse(analysisOf(TEXT, SENTENCES, {}, {
      lenses: { ...lenses, tone: { ...lenses.tone, warmth: "unmeasured" }, dependency: "unsupported" },
    }));
    await caretTo(view(), "Three");
    expect(screen.getByRole("option", { name: "Predictability" })).toBeEnabled();
    expect(screen.getByRole("option", { name: "Formality" })).toBeEnabled();
    expect(screen.getByRole("option", { name: "Warmth (measure the signals in Settings first)" })).toBeDisabled();
    expect(screen.getByRole("option", { name: "What this sentence rests on (not with this reader)" })).toBeDisabled();
  });

  it("shows what is expected at the caret until it is switched off", async () => {
    const { view } = await mount();
    await act(async () => view().dispatch({ selection: { anchor: TEXT.length } }));
    await analyse(analysisOf(TEXT, SENTENCES, {}, { expected: { position: Array.from(TEXT).length, text: " And so" } }));
    expect(document.querySelector(".cm-expected-ghost")).toHaveTextContent("And so");
    fireEvent.click(screen.getByRole("button", { name: "Show" }));
    await act(async () => fireEvent.click(screen.getByLabelText("What the reader expects next")));
    expect(document.querySelector(".cm-expected-ghost")).toBeNull();
  });

  it("edits the brief", async () => {
    await mount();
    fireEvent.click(screen.getByRole("button", { name: "Brief" }));
    const thesis = screen.getByLabelText("Thesis, in a sentence");
    expect(thesis).toHaveValue("Old thesis");
    fireEvent.change(thesis, { target: { value: "New thesis" } });
    fireEvent.change(screen.getByLabelText(/Outline/), { target: { value: "One\n\n Two " } });
    fireEvent.change(screen.getByLabelText(/Source notes/), { target: { value: "A note\nover two lines\n\nAnother" } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Save brief" })));
    expect(mocked.lovmSetBrief).toHaveBeenCalledWith(PATH, {
      thesis: "New thesis", audience: "", tone: "", outline: ["One", "Two"], notes: ["A note\nover two lines", "Another"],
    });
    expect(screen.getByRole("status")).toHaveTextContent("Saved");
  });

  it("saves, compares and deletes drafts", async () => {
    const { view } = await mount();
    mocked.lovmSaveDraft.mockResolvedValue({ id: "d2", name: "Second", saved_at: "2026-12-02T10:00:00Z" });
    mocked.lovmCompareDraft.mockResolvedValue({
      draft: { id: "d1", name: "First", saved_at: "2026-12-01T10:00:00Z" },
      appeared: [{ sentence: 1, span: { start: 13, end: 24 }, text: "Two things.", before: null, after: "stumble" }],
      cleared: [{ sentence: 9, span: null, text: "Gone.", before: "filler", after: null }],
      changed: [],
    });
    fireEvent.click(screen.getByRole("button", { name: "Drafts" }));
    fireEvent.click(screen.getByRole("button", { name: "Save this version…" }));
    const dialog = screen.getByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "Second" } });
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Save" })));
    expect(mocked.lovmSaveDraft).toHaveBeenCalledWith(PATH, "Second");
    expect(screen.getByText("Second")).toBeInTheDocument();

    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Compare with First" })));
    const comparison = screen.getByRole("region", { name: "Comparison" });
    expect(comparison).toHaveTextContent("Appeared (1)");
    expect(within(comparison).getByRole("button", { name: "Gone." })).toBeDisabled();
    await act(async () => fireEvent.click(within(comparison).getByRole("button", { name: "Two things." })));
    expect(view().state.selection.main.head).toBe(TEXT.indexOf("Two"));

    fireEvent.click(screen.getByRole("button", { name: "Delete First" }));
    expect(mocked.lovmDeleteDraft).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Delete for good" })));
    expect(mocked.lovmDeleteDraft).toHaveBeenCalledWith(PATH, "d1");
    expect(screen.queryByRole("region", { name: "Comparison" })).not.toBeInTheDocument();
  });

  it("says which signals failed, and when the document could not be read", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    mocked.lovmOpen.mockRejectedValueOnce(new Error("worker died"));
    await mount();
    expect(screen.getByText("Not read")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("worker died");
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Try again" })));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    await analyse(analysisOf(TEXT, SENTENCES, {}, { failures: [{ signal: "spike", message: "no tokens" }] }));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "1 signal failed" })));
    expect(screen.getByRole("alert")).toHaveTextContent("This token is a stumble");
    expect(screen.getByRole("alert")).toHaveTextContent("no tokens");
    error.mockRestore();
  });
});
