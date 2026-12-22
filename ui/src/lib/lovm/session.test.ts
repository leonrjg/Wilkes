import { beforeEach, describe, expect, it, vi } from "vitest";

// The session is about how CodeMirror carries positions through edits.
vi.unmock("@codemirror/view");
vi.unmock("@codemirror/state");

import { ChangeSet, Text } from "@codemirror/state";
import { analysisOf } from "../../test/lovm";
import type { Analysis, Brief } from "../lovm";
import { sentenceAt, visibleVerdicts } from "./analysis";
import { LovmSession, regradeResult } from "./session";

const PATH = "/library/draft.md";
const BRIEF: Brief = { thesis: "T", audience: "", tone: "", outline: [], notes: [], terms: [] };
const SENTENCES = ["😀 One thing.", "Two things.", "Three."];
const TEXT = SENTENCES.join(" ");

const flush = async () => {
  for (let turn = 0; turn < 20; turn++) await Promise.resolve();
};
const textOf = (text: string) => Text.of(text.split("\n"));

describe("LovmSession", () => {
  let receive: (analysis: Analysis) => void;
  const unlisten = vi.fn();
  const api = {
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
  };
  let session: LovmSession;
  let doc: Text;

  beforeEach(() => {
    vi.resetAllMocks();
    api.onLovmAnalysis.mockImplementation(async (handler) => {
      receive = handler;
      return unlisten;
    });
    api.lovmOpen.mockResolvedValue({ brief: BRIEF, drafts: [], analysis: null });
    for (const command of [api.lovmEdit, api.lovmClose, api.lovmDismiss, api.lovmRestore]) {
      command.mockResolvedValue(undefined);
    }
    session = new LovmSession(api, PATH);
    doc = textOf(TEXT);
  });

  const edit = (from: number, to: number, insert: string) => {
    const changes = ChangeSet.of({ from, to, insert }, doc.length);
    doc = changes.apply(doc);
    session.edit(changes, doc, from + insert.length);
  };
  const shown = () => {
    const { analysis, doc: current } = session.getSnapshot()!;
    return analysis!.sentences.map(({ span }) => current.sliceString(span.start, span.end));
  };

  it("opens with the text, and places an analysis past an emoji in editor positions", async () => {
    session.attach(doc, 0);
    await flush();
    expect(api.lovmOpen).toHaveBeenCalledWith(PATH, TEXT);
    expect(session.getSnapshot()).toMatchObject({ status: "open", brief: BRIEF, revision: 0 });
    receive(analysisOf(TEXT, SENTENCES));
    expect(shown()).toEqual(SENTENCES);
  });

  it("takes the analysis the opening already has", async () => {
    api.lovmOpen.mockResolvedValue({ brief: BRIEF, drafts: [], analysis: analysisOf(TEXT, SENTENCES, {}, { revision: 7 }) });
    session.attach(doc, 0);
    await flush();
    expect(shown()).toEqual(SENTENCES);
  });

  it("sends edits with increasing revisions, the cursor in code points, and only the newest of those that waited", async () => {
    let answer!: () => void;
    api.lovmEdit.mockImplementationOnce(() => new Promise<void>((resolve) => { answer = resolve; }));
    session.attach(doc, 0);
    await flush();
    edit(2, 2, "!");
    await flush();
    expect(api.lovmEdit).toHaveBeenLastCalledWith(PATH, doc.toString(), 2, 1);
    edit(3, 3, "a");
    edit(4, 4, "b");
    await flush();
    expect(api.lovmEdit).toHaveBeenCalledTimes(1);
    answer();
    await flush();
    expect(api.lovmEdit).toHaveBeenCalledTimes(2);
    expect(api.lovmEdit).toHaveBeenLastCalledWith(PATH, doc.toString(), 4, 3);
  });

  it("sends what was typed while it was opening", async () => {
    session.attach(doc, 0);
    edit(0, 0, "X");
    await flush();
    expect(api.lovmOpen).toHaveBeenCalledWith(PATH, TEXT);
    expect(api.lovmEdit).toHaveBeenCalledWith(PATH, `X${TEXT}`, 1, 1);
  });

  it("carries an analysis of an earlier revision through the edits made since", async () => {
    session.attach(doc, 0);
    await flush();
    edit(0, 0, "New start. ");
    edit(doc.length, doc.length, " More 😀.");
    receive(analysisOf(TEXT, SENTENCES, { 1: { badge: "stumble" } }));
    expect(shown()).toEqual(SENTENCES);
    expect(session.getSnapshot()!.edited.size).toBe(0);
    expect(session.getSnapshot()!.revision).toBe(2);
  });

  it("drops an analysis older than the one shown, and one of a revision it never sent", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    session.attach(doc, 0);
    await flush();
    edit(0, 0, "X");
    receive(analysisOf(`X${TEXT}`, [`X${SENTENCES[0]}`], {}, { revision: 1 }));
    receive(analysisOf(TEXT, SENTENCES, {}, { revision: 0 }));
    expect(shown()).toEqual([`X${SENTENCES[0]}`]);
    receive(analysisOf(TEXT, SENTENCES, {}, { revision: 9 }));
    expect(shown()).toEqual([`X${SENTENCES[0]}`]);
    expect(warn).toHaveBeenCalledOnce();
    receive({ ...analysisOf("other", ["other"], {}, { revision: 1 }), path: "/library/other.md" });
    expect(shown()).toEqual([`X${SENTENCES[0]}`]);
    warn.mockRestore();
  });

  it("moves what is shown with each edit, marks an edited sentence, and drops a deleted one", async () => {
    session.attach(doc, 0);
    await flush();
    receive(analysisOf(TEXT, SENTENCES, { 0: { badge: "filler" }, 1: { badge: "stumble" }, 2: { badge: "book" } },
      { expected: { position: 3, text: "next" } }));
    session.setRemark(1, "Hm.");
    const second = TEXT.indexOf("things");
    edit(second, second, "big ");
    expect(shown()).toEqual([SENTENCES[0], "Two big things.", SENTENCES[2]]);
    const snapshot = session.getSnapshot()!;
    expect([...snapshot.edited]).toEqual([1]);
    expect(snapshot.remarks.size).toBe(0);
    expect(snapshot.analysis!.expected).toBeNull();

    edit(0, SENTENCES[0].length + 1, "");
    expect(shown()).toEqual(["Two big things.", SENTENCES[2]]);
    expect(visibleVerdicts(session.getSnapshot()!.analysis!, true).map((verdict) => verdict.sentence)).toEqual([1, 2]);
    expect(session.getSnapshot()!.analysis!.line).toHaveLength(2);
    expect(session.getSnapshot()!.analysis!.events).toHaveLength(2);
  });

  it("says so when an analysis lies outside the text, and keeps the one it has", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    session.attach(doc, 0);
    await flush();
    receive(analysisOf(TEXT, SENTENCES));
    const bad = analysisOf(TEXT, SENTENCES);
    receive({ ...bad, sentences: [{ id: 0, paragraph: 0, span: { start: 0, end: 900 } }] });
    expect(shown()).toEqual(SENTENCES);
    expect(session.getSnapshot()!.error).toMatch(/outside a text/);
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });

  it("reports a failed opening and opens again, with the text as it is by then", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    api.lovmOpen.mockRejectedValueOnce(new Error("no reader"));
    session.attach(doc, 0);
    edit(0, 0, "X");
    await flush();
    expect(session.getSnapshot()).toMatchObject({ status: "failed", error: expect.stringContaining("no reader") });
    session.retry();
    await flush();
    expect(api.lovmOpen).toHaveBeenLastCalledWith(PATH, `X${TEXT}`);
    expect(session.getSnapshot()).toMatchObject({ status: "open", error: null, revision: 0 });
    error.mockRestore();
  });

  it("reports an edit that did not arrive, and clears that once one does", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    session.attach(doc, 0);
    await flush();
    api.lovmEdit.mockRejectedValueOnce(new Error("offline"));
    edit(0, 0, "X");
    await flush();
    expect(session.getSnapshot()!.error).toContain("offline");
    session.retry();
    await flush();
    expect(session.getSnapshot()!.error).toBeNull();
    expect(api.lovmEdit).toHaveBeenLastCalledWith(PATH, doc.toString(), 1, 2);
    error.mockRestore();
  });

  it("closes before the same document is opened again, and hears nothing after", async () => {
    const order: string[] = [];
    let closed!: () => void;
    api.lovmClose.mockImplementation(() => new Promise<void>((resolve) => {
      order.push("close");
      closed = resolve;
    }));
    session.attach(doc, 0);
    await flush();
    session.close();
    const next = new LovmSession(api, PATH);
    api.lovmOpen.mockImplementation(async () => {
      order.push("open");
      return { brief: BRIEF, drafts: [], analysis: null };
    });
    next.attach(doc, 0);
    await flush();
    expect(order).toEqual(["close"]);
    closed();
    await flush();
    expect(order).toEqual(["close", "open"]);
    expect(unlisten).toHaveBeenCalledOnce();
    api.lovmClose.mockResolvedValue(undefined);
    next.close();
    await flush();
  });

  it("asks for a lens again when an edit overtook the answer", async () => {
    session.attach(doc, 0);
    await flush();
    let answer!: (spans: unknown) => void;
    api.lovmLens.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    api.lovmLens.mockResolvedValueOnce([{ span: { start: 2, end: 5 }, value: 0.5 }]);
    session.setLens({ kind: "predictability" });
    await flush();
    edit(0, 0, "X");
    answer([{ span: { start: 1, end: 4 }, value: 0.5 }]);
    await flush();
    expect(api.lovmLens).toHaveBeenCalledTimes(2);
    const { lensSpans, doc: current } = session.getSnapshot()!;
    expect(lensSpans.map(({ span }) => current.sliceString(span.start, span.end))).toEqual([" On"]);
  });

  it("keeps a lens the draft has yet to be read for, and fills it in with the reading", async () => {
    session.attach(doc, 0);
    await flush();
    api.lovmLens.mockResolvedValueOnce(null);
    session.setLens({ kind: "tone", axis: "warmth" });
    await flush();
    expect(session.getSnapshot()).toMatchObject({
      lens: { kind: "tone", axis: "warmth" }, lensSpans: [], lensWaiting: true, error: null,
    });
    api.lovmLens.mockResolvedValueOnce([{ span: { start: 2, end: 5 }, value: 0.5 }]);
    receive(analysisOf(TEXT, SENTENCES));
    await flush();
    expect(session.getSnapshot()).toMatchObject({ lensSpans: [{ value: 0.5 }], lensWaiting: false });
  });

  it("takes a lens away and says why when it cannot be applied", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    session.attach(doc, 0);
    await flush();
    api.lovmLens.mockRejectedValue(new Error("needs attention"));
    session.setLens({ kind: "tone", axis: "warmth" });
    await flush();
    expect(session.getSnapshot()).toMatchObject({ lens: null, error: expect.stringContaining("needs attention") });
    expect(api.lovmLens).toHaveBeenCalledOnce();
    error.mockRestore();
  });

  it("asks what the reader holds in code points and answers in editor positions", async () => {
    session.attach(doc, 0);
    await flush();
    api.lovmStateAt.mockResolvedValue({
      paragraph: 0, position: 12, thesis: 0.4, audience: null, unresolved: [],
      open_promises: [{ start: 2, end: 5 }],
    });
    const state = await session.stateAt(13);
    expect(api.lovmStateAt).toHaveBeenCalledWith(PATH, 12);
    expect(state!.position).toBe(13);
    expect(doc.sliceString(state!.open_promises[0].start, state!.open_promises[0].end)).toBe("One");
  });

  it("hides a dismissed badge at once, and shows a restored one", async () => {
    session.attach(doc, 0);
    await flush();
    receive(analysisOf(TEXT, SENTENCES, { 1: { badge: "stumble" } }));
    await session.dismiss(1, "stumble", null, "On purpose");
    expect(api.lovmDismiss).toHaveBeenCalledWith(PATH, 1, "stumble", null, "On purpose");
    expect(visibleVerdicts(session.getSnapshot()!.analysis!, true)).toEqual([]);
    await session.restore(1, "stumble", null);
    expect(visibleVerdicts(session.getSnapshot()!.analysis!, true)).toHaveLength(1);
  });

  it("grades a rewrite only once the reader has finished with the text that holds it", async () => {
    session.attach(doc, 0);
    await flush();
    const from = TEXT.indexOf("Two");
    edit(from, from + "Two things.".length, "Better.");
    session.followRewrite({ start: from, end: from + "Better.".length }, "stumble");
    const text = doc.toString();
    const sentences = [SENTENCES[0], "Better.", SENTENCES[2]];
    const flags = { 0: { badge: "filler" as const }, 1: { badge: "great" as const } };
    const result = () => regradeResult(session.getSnapshot()!, false);
    expect(result()).toBeNull();
    receive(analysisOf(TEXT, SENTENCES, {}, { revision: 0 }));
    expect(result()).toBeNull();
    receive(analysisOf(text, sentences, {}, { revision: 1, running: ["pause", "idle"] }));
    expect(result()).toBeNull();
    receive(analysisOf(text, sentences, flags, { revision: 1, running: ["idle"] }));
    expect(result()).toEqual(["great"]);
  });
});

describe("sentenceAt", () => {
  it("keeps to a sentence through the space after it, and not onto another line", () => {
    const text = "One. Two.\n\nThree.";
    const doc = textOf(text);
    const analysis = analysisOf(text, ["One.", "Two.", "Three."]);
    const at = (position: number) => sentenceAt(analysis, doc, position)?.id;
    expect([0, 4, 5, 9].map(at)).toEqual([0, 0, 1, 1]);
    expect(at(10)).toBeUndefined();
    expect(at(11)).toBe(2);
  });
});
