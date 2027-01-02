import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { EditorView } from "@codemirror/view";
import { beforeEach, describe, expect, it, vi } from "vitest";

// These are about what the assistant does in a real editor.
vi.unmock("@codemirror/view");
vi.unmock("@codemirror/state");

import type { Analysis, LovmSettings, OpenedSession, ValidationProgress } from "../lib/lovm";
import { markAt } from "../lib/lovm/editor";
import type { GenerationStreamEvent, Settings } from "../lib/types";
import { api } from "../services";
import { useEditorStore } from "../stores/useEditorStore";
import { useReaderStore } from "../stores/useReaderStore";
import { useSettingsStore } from "../stores/useSettingsStore";
import { useViewerStore } from "../stores/useViewerStore";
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
    cancelGenerationStream: vi.fn(),
    onLovmAnalysis: vi.fn(),
    lovmOpen: vi.fn(),
    lovmEdit: vi.fn(),
    lovmClose: vi.fn(),
    lovmRunIdle: vi.fn(),
    lovmLens: vi.fn(),
    lovmSetBrief: vi.fn(),
    lovmDismiss: vi.fn(),
    definitionsOf: vi.fn(),
    defineCancel: vi.fn(() => Promise.resolve()),
    lovmRestore: vi.fn(),
    lovmSaveDraft: vi.fn(),
    lovmDeleteDraft: vi.fn(),
    lovmCompareDraft: vi.fn(),
    lovmExplain: vi.fn(),
    lovmRemark: vi.fn(),
    lovmRetry: vi.fn(),
    lovmSignals: vi.fn(),
    lovmValidate: vi.fn(),
    lovmCancelValidation: vi.fn(),
    onLovmValidation: vi.fn(),
  },
}));

const mocked = vi.mocked(api);
const PATH = "/library/draft.md";
const SENTENCES = ["😀 One thing.", "Two things.", "Three things."];
const TEXT = SENTENCES.join(" ");
const LOVM: LovmSettings = { enabled: true, show_tentative: true, style_embedder: null, verifier: null, decider: null, decisions: [], baseline: [] };
const FLAGS = {
  0: { badge: "filler" as const },
  1: { badge: "stumble" as const, kind: "surprisal_spike" as const },
  2: { badge: "turning_point" as const, tentative: true },
};

let receive: (analysis: Analysis) => void;
let validation: (progress: ValidationProgress) => void;
let streams: Set<(event: GenerationStreamEvent) => void>;

const emit = (event: GenerationStreamEvent) => act(async () => {
  for (const handler of [...streams]) handler(event);
});
const analyse = (analysis: Analysis) => act(async () => receive(analysis));

const openSettings = vi.fn();

async function mount({ settings = LOVM, ready = true, generation = true, language = "markdown", text = TEXT } = {}) {
  useReaderStore.setState({ ready });
  useSettingsStore.setState({ settings: { editor_line_numbers: false, lovm: settings } as Settings });
  const result = render(
    <DocumentEditor
      content={text}
      language={language}
      documentPath={PATH}
      semanticReady={false}
      generationReady={generation}
      onOpenLovmSettings={openSettings}
    />,
  );
  await act(async () => {});
  const dom = result.container.querySelector<HTMLElement>(".cm-editor")!;
  return { ...result, view: () => EditorView.findFromDOM(dom)! };
}

const panel = () => screen.getByRole("complementary", { name: "Review" });
const openPanel = (tab?: string) => {
  fireEvent.click(screen.getByRole("button", { name: "Review" }));
  if (tab) fireEvent.click(screen.getByRole("tab", { name: tab }));
};
const clickBadge = (index: number) =>
  act(async () => document.querySelectorAll<HTMLElement>(".cm-lovm-gutter-mark")[index].click());

const badges = () => [...document.querySelectorAll(".cm-lovm-gutter-mark")].map((badge) => badge.getAttribute("aria-label")!.split(".")[0]);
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
    mocked.onLovmValidation.mockImplementation(async (handler) => {
      validation = handler;
      return vi.fn();
    });
    mocked.onGenerationStream.mockImplementation(async (handler) => {
      streams.add(handler);
      return () => streams.delete(handler);
    });
    mocked.lovmOpen.mockResolvedValue({
      brief: { thesis: "Old thesis", audience: "", outline: ["a"], notes: [], terms: [] },
      drafts: [{ id: "d1", name: "First", saved_at: "2026-12-01T10:00:00Z" }],
      analysis: null,
    } satisfies OpenedSession);
    mocked.lovmSignals.mockResolvedValue({
      configuration: "c", reference_version: 1, current: true, signals: [signalOf()],
    });
  });

  it.each([
    ["it is switched off", { settings: { ...LOVM, enabled: false } }],
    ["no reader is ready", { ready: false }],
  ])("is not there when %s", async (_name, options) => {
    const { container } = await mount(options);
    expect(mocked.lovmOpen).not.toHaveBeenCalled();
    expect(mocked.onLovmAnalysis).not.toHaveBeenCalled();
    expect(mocked.onLovmValidation).not.toHaveBeenCalled();
    expect(mocked.lovmSignals).not.toHaveBeenCalled();
    expect(screen.queryByRole("region", { name: "Reader" })).not.toBeInTheDocument();
    expect(container.querySelector("[class*=lovm]")).toBeNull();
  });

  it.each(["markdown", "plaintext"])("opens, follows and closes a session with a %s document", async (language) => {
    const { view, unmount } = await mount({ language });
    expect(mocked.lovmOpen).toHaveBeenCalledWith(PATH, TEXT);
    await analyse(analysisOf(TEXT, SENTENCES, FLAGS));
    expect(badges()).toEqual(["Filler", "Stumble", "Turning point (tentative)"]);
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

  it("opens a clicked badge at what happened and where, with why when asked", async () => {
    await mount();
    const at = Array.from(TEXT.slice(0, TEXT.indexOf("things"))).length;
    await analyse(analysisOf(TEXT, SENTENCES, {
      ...FLAGS, 1: { ...FLAGS[1], event: { span: { start: at, end: at + 6 } } },
    }));
    expect([...document.querySelectorAll(".cm-lovm-words")].map((words) => words.textContent)).toContain("things");
    await clickBadge(1);
    expect(within(panel()).getByRole("heading", { name: "The reader did not expect “things”" })).toBeInTheDocument();
    expect(panel().querySelector("mark")).toHaveTextContent("things");
    expect(panel()).not.toHaveTextContent("strength");
    expect(mocked.lovmExplain).not.toHaveBeenCalled();

    await act(async () => fireEvent.click(within(panel()).getByRole("button", { name: /^Why: / })));
    expect(panel()).toHaveTextContent("1 source · strength 80%");
    expect(panel()).toHaveTextContent("This token is a stumble (established): 0.91, higher than 97% of this document, 2.1 standard deviations above your usual");
    const [id, path, event] = mocked.lovmExplain.mock.calls[0];
    expect([path, event]).toEqual([PATH, "event-1"]);
    await emit({ phase: "delta", request_id: id, task: "event_explanation", delta: "Nobody told" });
    expect(panel()).toHaveTextContent("Nobody told▍");
    await emit({ phase: "completed", request_id: id, task: "event_explanation", text: "Nobody told me what it is." });
    expect(panel()).toHaveTextContent("Nobody told me what it is.");
  });

  it("has a doubted sentence explained without a language model, and keeps the answer", async () => {
    await mount({ generation: false });
    await analyse(analysisOf(TEXT, SENTENCES, { 1: { badge: "unsound", kind: "unsound", tentative: true } }));
    await clickBadge(0);
    const why = () => within(panel()).getByRole("button", { name: /^Why: / });
    await act(async () => fireEvent.click(why()));
    expect(panel()).toHaveTextContent("Asking the reasoning checker…");
    // Folded away before it is done, it is stopped.
    await act(async () => fireEvent.click(why()));
    expect(mocked.cancelGenerationStream).toHaveBeenCalledExactlyOnceWith(mocked.lovmExplain.mock.calls[0][0]);

    await act(async () => fireEvent.click(why()));
    const [id] = mocked.lovmExplain.mock.calls[1];
    await emit({ phase: "completed", request_id: id, task: "event_explanation", text: "It is the other way round." });
    await act(async () => fireEvent.click(why()));
    await act(async () => fireEvent.click(why()));
    expect(panel()).toHaveTextContent("It is the other way round.");
    expect(mocked.lovmExplain).toHaveBeenCalledTimes(2);
  });

  it("asks nothing to explain the other marks without a language model", async () => {
    await mount({ generation: false });
    await analyse(analysisOf(TEXT, SENTENCES, FLAGS));
    await clickBadge(1);
    await act(async () => fireEvent.click(within(panel()).getByRole("button", { name: /^Why: / })));
    expect(mocked.lovmExplain).not.toHaveBeenCalled();
  });

  it("applies a rewrite only when it is accepted, and then shows the new grade", async () => {
    const { view } = await mount();
    await analyse(analysisOf(TEXT, SENTENCES, FLAGS));
    await clickBadge(1);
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
    await clickBadge(1);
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
    await clickBadge(1);
    fireEvent.click(screen.getByRole("button", { name: "Dismiss…" }));
    fireEvent.change(screen.getByLabelText("Another reason"), { target: { value: " They know it " } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Dismiss" })));
    expect(mocked.lovmDismiss).toHaveBeenCalledWith(PATH, 1, "stumble", null, "They know it");
    expect(badges()).toEqual(["Filler", "Turning point (tentative)"]);

    expect(panel()).toHaveTextContent("You dismissed “Stumble” on the sentence at the caret.");
    fireEvent.click(screen.getByRole("button", { name: "Dismissed (1)" }));
    expect(screen.getByText("They know it")).toBeInTheDocument();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Restore Stumble" })));
    expect(mocked.lovmRestore).toHaveBeenCalledWith(PATH, 1, "stumble", null);
    expect(badges()).toHaveLength(3);
  });

  it("dismisses a badge for a common reason in one more click", async () => {
    await mount();
    await analyse(analysisOf(TEXT, SENTENCES, FLAGS));
    await clickBadge(0);
    fireEvent.click(screen.getByRole("button", { name: "Dismiss…" }));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "I meant it" })));
    expect(mocked.lovmDismiss).toHaveBeenCalledWith(PATH, 0, "filler", null, "I meant it");
  });

  it("shows how a decision was answered, with the page it was made with, and dismisses that one", async () => {
    await mount({ generation: false });
    await analyse(analysisOf(TEXT, SENTENCES, { 1: { badge: "decision", kind: "decided", tentative: true, event: { decision: {
      id: "against",
      title: "At odds with your library",
      note: false, about: "library",
      answered: [{ ask: "What does this page do to the claim?", chances: [["Supports", 0.08], ["Contradicts", 0.84], ["Unrelated", 0.08]] }],
      page: { path: "/library/frost.pdf", page: 190, text: "It is the other way round." },
    } } } }));
    await clickBadge(0);
    expect(panel()).toHaveTextContent("At odds with your library");
    expect(panel()).toHaveTextContent("Contradicts 84% · Supports 8% · Unrelated 8%");
    expect(panel()).toHaveTextContent("It is the other way round.frost.pdf, page 190");
    expect(screen.queryByRole("button", { name: "Why: At odds with your library" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss…" }));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "I meant it" })));
    expect(mocked.lovmDismiss).toHaveBeenCalledWith(PATH, 1, "decision", "against", "I meant it");
    expect(badges()).toEqual([]);
  });

  it("defines a term the draft leaves unexplained, when that is asked for", async () => {
    mocked.definitionsOf.mockResolvedValue({ held: true, senses: [], choice: null, undecided: null });
    await mount({ generation: false });
    await analyse(analysisOf(TEXT, SENTENCES, { 1: { badge: "decision", kind: "decided", tentative: true, event: {
      detail: "covariates",
      decision: { id: "term", title: "Term not explained", note: false, about: "term", answered: [], page: null },
    } } }));
    await clickBadge(0);
    expect(mocked.definitionsOf).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Definition of covariates" })));
    expect(mocked.definitionsOf).toHaveBeenCalledWith("covariates");
    expect(panel()).toHaveTextContent("No definition of “covariates” was found.");
  });

  it("lists what the library covers without marking it, and opens the page", async () => {
    const openMatch = vi.spyOn(useViewerStore.getState(), "openMatch").mockImplementation(() => {});
    const { view } = await mount({ generation: true });
    const noted = analysisOf(TEXT, SENTENCES, { 1: { badge: "decision", kind: "decided", tentative: true, event: { decision: {
      id: "reference",
      title: "Your library covers this",
      note: true, about: "library",
      answered: [{ ask: "What does this page do to the claim?", chances: [["Supports", 0.8], ["Unrelated", 0.2]] }],
      page: { path: "/library/frost.pdf", page: 190, text: "The more tests you perform." },
    } } } });
    await analyse({ ...noted, verdicts: [] });
    expect(badges()).toEqual([]);
    openPanel();
    const notes = within(screen.getByRole("region", { name: "Notes" }));
    expect(notes.getByText("The more tests you perform.")).toBeInTheDocument();
    await act(async () => fireEvent.click(notes.getByRole("button", { name: /^Your library covers this/ })));
    expect(view().state.selection.main.head).toBe(TEXT.indexOf("Two"));
    fireEvent.click(notes.getByRole("button", { name: "Open frost.pdf, page 190" }));
    expect(openMatch).toHaveBeenCalledWith({ path: "/library/frost.pdf", origin: { PdfPage: { page: 190, bbox: null } } });
    fireEvent.click(screen.getByRole("button", { name: "Notes (1)" }));
    expect(screen.queryByText("The more tests you perform.")).not.toBeInTheDocument();
    openMatch.mockRestore();
  });

  it("lists the marks in order and opens the one at the caret where it stands", async () => {
    const { view } = await mount();
    await caretTo(view(), "One");
    await analyse(analysisOf(TEXT, SENTENCES, { 1: FLAGS[1], 2: FLAGS[2] }));
    openPanel();
    const items = () => within(screen.getByRole("list", { name: "Marks" })).getAllByRole("listitem")
      .filter((item) => item.parentElement?.getAttribute("aria-label") === "Marks");
    expect(items()).toHaveLength(2);
    expect(panel()).toHaveTextContent("The sentence at the caret has no mark.");
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Next mark" })));
    expect(view().state.selection.main.head).toBe(TEXT.indexOf("Two"));
    expect(items()[0]).toHaveAttribute("aria-current", "step");
    await act(async () => fireEvent.click(within(items()[1]).getByRole("button")));
    expect(view().state.selection.main.head).toBe(TEXT.indexOf("Three"));
    expect(items()[1]).toHaveAttribute("aria-current", "step");
    expect(items()[0]).not.toHaveAttribute("aria-current");
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Previous mark" })));
    expect(view().state.selection.main.head).toBe(TEXT.indexOf("Two"));
    // Before the first mark it comes round to the last, and back.
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Previous mark" })));
    expect(view().state.selection.main.head).toBe(TEXT.indexOf("Three"));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Next mark" })));
    expect(view().state.selection.main.head).toBe(TEXT.indexOf("Two"));
    fireEvent.keyDown(panel(), { key: "Escape" });
    expect(screen.queryByRole("complementary")).not.toBeInTheDocument();
  });

  it("goes through one kind of mark, and through all of them again once closed", async () => {
    const { view } = await mount();
    await analyse(analysisOf(TEXT, SENTENCES, FLAGS));
    await caretTo(view(), "One");
    openPanel();
    fireEvent.click(screen.getByRole("button", { name: "Turning point, 1" }));
    expect(badges()).toHaveLength(3);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Next mark" })));
    expect(view().state.selection.main.head).toBe(TEXT.indexOf("Three"));
    fireEvent.click(screen.getByRole("button", { name: "Close review" }));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Previous mark" })));
    expect(view().state.selection.main.head).toBe(TEXT.indexOf("Two"));
  });

  const report = (signals: ReturnType<typeof signalOf>[]) =>
    ({ configuration: "c", reference_version: 1, current: true, signals });

  it("does not pass off a reader that was never measured for a good draft", async () => {
    mocked.lovmSignals.mockResolvedValue(report([signalOf({ tier: null, score: null })]));
    await mount();
    await analyse(analysisOf(TEXT, SENTENCES));
    const bar = screen.getByRole("region", { name: "Reader" });
    expect(bar).toHaveTextContent("The reader marks nothing until it has been measured on these models.");
    expect(bar).not.toHaveTextContent("No marks");
    expect(screen.queryByRole("slider")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Measure it in Settings" }));
    expect(openSettings).toHaveBeenCalledOnce();
    openPanel();
    expect(panel()).toHaveTextContent("The reader is not measured yet");

    act(() => validation({ phase: "signals", item: "spike", done: 2, total: 9, error: null }));
    expect(bar).toHaveTextContent("Measuring the reader, 2 of 9");
    mocked.lovmSignals.mockResolvedValue(report([signalOf()]));
    await act(async () => validation({ phase: "done", item: null, done: 1, total: 1, error: null }));
    expect(bar).toHaveTextContent("No marks");
    expect(panel()).toHaveTextContent("Nothing stopped the reader");
  });

  it("says when measuring found nothing to rely on", async () => {
    mocked.lovmSignals.mockResolvedValue(report([signalOf({ tier: "corroborating" })]));
    await mount();
    await analyse(analysisOf(TEXT, SENTENCES));
    expect(screen.getByRole("note")).toHaveTextContent("No signal is reliable enough on these models");
  });

  it("says how many tentative marks it is keeping back", async () => {
    await mount({ settings: { ...LOVM, show_tentative: false } });
    await analyse(analysisOf(TEXT, SENTENCES, { 2: FLAGS[2] }));
    openPanel();
    expect(panel()).toHaveTextContent("Nothing stopped the reader1 tentative mark is hidden.");
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Show tentative marks" })));
    expect(mocked.updateSettings).toHaveBeenCalledWith({ lovm: LOVM });
  });

  it("writes remarks one at a time for the sentences they are about", async () => {
    const { view } = await mount();
    await analyse(analysisOf(TEXT, SENTENCES, FLAGS));
    expect(mocked.lovmRemark).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "View" }));
    await act(async () => fireEvent.click(screen.getByLabelText("The reader's remarks")));
    expect(mocked.lovmRemark).toHaveBeenCalledOnce();
    await emit({ phase: "completed", request_id: mocked.lovmRemark.mock.calls[0][0], task: "margin_remark", text: "You said that." });
    expect(mocked.lovmRemark.mock.calls.map((call) => call[2])).toEqual([0, 1]);
    // Kept for the box over the sentence; nothing is put in the text.
    expect(markAt(view().state, TEXT.indexOf("One"))?.remark).toBe("You said that.");
    expect(document.querySelector(".cm-content")).not.toHaveTextContent("You said that.");
    await emit({ phase: "failed", request_id: mocked.lovmRemark.mock.calls[1][0], task: "margin_remark", error: "out of memory" });
    expect(screen.getByRole("alert")).toHaveTextContent("Could not write a remark: out of memory");
    // One that could not be written is passed over, and tried again when asked.
    expect(mocked.lovmRemark.mock.calls.map((call) => call[2])).toEqual([0, 1, 2]);
    await emit({ phase: "failed", request_id: mocked.lovmRemark.mock.calls[2][0], task: "margin_remark", error: "out of memory" });
    expect(screen.getByRole("alert")).toHaveTextContent("Could not write 2 remarks: out of memory");
    expect(mocked.lovmRemark).toHaveBeenCalledTimes(3);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Try again" })));
    expect(mocked.lovmRemark.mock.calls.map((call) => call[2])).toEqual([0, 1, 2, 1]);
  });

  it("offers nothing that writes when no language model is ready", async () => {
    await mount({ generation: false });
    await analyse(analysisOf(TEXT, SENTENCES, FLAGS));
    await clickBadge(1);
    expect(screen.queryByRole("button", { name: "Suggest a rewrite" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Putting it into words…" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "View" }));
    expect(screen.queryByLabelText("The reader's remarks")).not.toBeInTheDocument();
  });

  it("saves the switch for tentative signals in the settings", async () => {
    await mount();
    await analyse(analysisOf(TEXT, SENTENCES, FLAGS));
    fireEvent.click(screen.getByRole("button", { name: "View" }));
    await act(async () => fireEvent.click(screen.getByLabelText("Tentative marks")));
    expect(mocked.updateSettings).toHaveBeenCalledWith({ lovm: { ...LOVM, show_tentative: false } });
    expect(badges()).toEqual(["Filler", "Stumble"]);
  });

  it("tints the text by how predictable it is", async () => {
    await mount();
    await analyse(analysisOf(TEXT, SENTENCES));
    mocked.lovmLens.mockResolvedValue([{ span: { start: 2, end: 5 }, value: 0.9 }]);
    const toggle = screen.getByRole("button", { name: "Predictability" });
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    await act(async () => fireEvent.click(toggle));
    expect(mocked.lovmLens).toHaveBeenCalledWith(PATH, { kind: "predictability" });
    expect(toggle).toHaveAttribute("aria-pressed", "true");
    expect(document.querySelector(".cm-lovm-lens")).toHaveTextContent("One");
    expect(toggle).not.toHaveTextContent("none");
    // A draft nobody could have foreseen has no tint, and the button says so.
    mocked.lovmLens.mockResolvedValue([]);
    await analyse(analysisOf(TEXT, SENTENCES));
    expect(document.querySelector(".cm-lovm-lens")).toBeNull();
    expect(toggle).toHaveTextContent("none");
    await act(async () => fireEvent.click(toggle));
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    expect(document.querySelector(".cm-lovm-lens")).toBeNull();
  });

  it("says when the reader in use cannot show a lens", async () => {
    await mount();
    await analyse(analysisOf(TEXT, SENTENCES, {}, { lenses: { predictability: "unsupported" } }));
    const toggle = screen.getByRole("button", { name: "Predictability" });
    expect(toggle).toBeDisabled();
    expect(toggle).toHaveAttribute("title", "Not with this reader");
  });

  it("switches reader arc profiles directly from the bar when available", async () => {
    const { view } = await mount();
    await analyse(analysisOf(TEXT, SENTENCES, FLAGS, {
      profiles: {
        surprise: SENTENCES.map((_, id) => ({ sentence: id, value: id === 0 ? -0.8 : 0.6 })),
      },
    }));
    const group = screen.getByRole("group", { name: "Reader arc profile" });
    const thread = within(group).getByRole("button", { name: "Thread" });
    const surprise = within(group).getByRole("button", { name: "Surprise" });
    expect(thread).toHaveAttribute("aria-pressed", "true");
    expect(surprise).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(surprise);
    expect(surprise).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("slider")).toHaveAttribute("aria-valuetext", expect.stringContaining("surprising"));
    await caretTo(view(), "One");
    expect(screen.getByRole("slider")).toHaveAttribute("aria-valuetext", expect.stringContaining("predictable"));
  });

  it("shows what is expected at the caret until it is switched off", async () => {
    const { view } = await mount();
    await act(async () => view().dispatch({ selection: { anchor: TEXT.length } }));
    await analyse(analysisOf(TEXT, SENTENCES, {}, { expected: { position: Array.from(TEXT).length, text: " And so" } }));
    expect(document.querySelector(".cm-expected-ghost")).toHaveTextContent("And so");
    fireEvent.click(screen.getByRole("button", { name: "View" }));
    await act(async () => fireEvent.click(screen.getByLabelText("What the reader expects next")));
    expect(document.querySelector(".cm-expected-ghost")).toBeNull();
  });

  it("saves the brief as it is written", async () => {
    await mount();
    openPanel("Brief");
    vi.useFakeTimers();
    try {
      const thesis = screen.getByLabelText(/^Thesis, in a sentence/);
      expect(thesis).toHaveValue("Old thesis");
      fireEvent.change(thesis, { target: { value: "New thesis" } });
      fireEvent.change(screen.getByLabelText(/^Outline/), { target: { value: "One\n\n Two " } });
      fireEvent.change(screen.getByLabelText(/^Terms to explain/), { target: { value: " covariates\n\np-value" } });
      fireEvent.change(screen.getByLabelText(/^Source notes/), { target: { value: "A note\nover two lines\n\nAnother" } });
      expect(mocked.lovmSetBrief).not.toHaveBeenCalled();
      await act(async () => vi.advanceTimersByTimeAsync(1000));
    } finally {
      vi.useRealTimers();
    }
    expect(mocked.lovmSetBrief.mock.calls).toEqual([[PATH, {
      thesis: "New thesis", audience: "", outline: ["One", "Two"], notes: ["A note\nover two lines", "Another"],
      terms: ["covariates", "p-value"],
    }]]);
    expect(screen.getByRole("status")).toHaveTextContent("Saved");
  });

  it("keeps what was written in the brief when it is left at once", async () => {
    await mount();
    openPanel("Brief");
    fireEvent.change(screen.getByLabelText(/^Thesis, in a sentence/), { target: { value: "New thesis" } });
    await act(async () => fireEvent.click(screen.getByRole("tab", { name: "Marks" })));
    expect(mocked.lovmSetBrief).toHaveBeenCalledWith(PATH, expect.objectContaining({ thesis: "New thesis" }));
    fireEvent.click(screen.getByRole("tab", { name: "Brief" }));
    expect(screen.getByLabelText(/^Thesis, in a sentence/)).toHaveValue("New thesis");
  });

  it("saves, compares and deletes versions", async () => {
    const { view } = await mount();
    mocked.lovmSaveDraft.mockResolvedValue({ id: "d2", name: "Second", saved_at: "2026-12-02T10:00:00Z" });
    mocked.lovmCompareDraft.mockResolvedValue({
      draft: { id: "d1", name: "First", saved_at: "2026-12-01T10:00:00Z" },
      appeared: [{ sentence: 1, span: { start: 13, end: 24 }, text: "Two things.", before: null, after: "stumble" }],
      cleared: [{ sentence: 9, span: null, text: "Gone.", before: "filler", after: null }],
      changed: [],
    });
    openPanel("Versions");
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
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "1 check failed", expanded: undefined })));
    expect(screen.getByRole("alert")).toHaveTextContent("This token is a stumble");
    expect(screen.getByRole("alert")).toHaveTextContent("no tokens");
    error.mockRestore();
  });

  it("shows what was found about the brief as a whole", async () => {
    await mount();
    const end = Array.from(TEXT).length;
    await analyse(analysisOf(TEXT, SENTENCES, {}, {
      events: [
        {
          id: "unused_note:d:abc",
          kind: "unused_note",
          span: { start: end, end },
          sentence: null,
          paragraph: null,
          tentative: false,
          provisional: true,
          strength: 0.8,
          support: [{ signal: "coverage.note", source: "embedder", agrees: true, tier: "established", score: -0.2, rank: 0.9, baseline: null }],
          related: null,
          detail: "Port authority timetable from 2024.",
          decision: null,
        },
      ],
    }));
    openPanel("Marks");
    const notes = screen.getByRole("region", { name: "Brief and notes" });
    expect(notes).toHaveTextContent("A note is not used");
    expect(notes).toHaveTextContent("Port authority timetable from 2024.");
  });
});
