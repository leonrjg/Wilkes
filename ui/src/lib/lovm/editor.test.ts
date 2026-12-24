import { afterEach, describe, expect, it, vi } from "vitest";

vi.unmock("@codemirror/view");
vi.unmock("@codemirror/state");

import { markdown } from "@codemirror/lang-markdown";
import { EditorState, Text } from "@codemirror/state";
import { EditorView, runScopeHandlers } from "@codemirror/view";
import { analysisOf } from "../../test/lovm";
import { ghostText, setGhost } from "../ghostText";
import { markdownLivePreview } from "../markdownLivePreview";
import { fromWire } from "./analysis";
import {
  buildPreviewTooltip,
  lovmEditor,
  markAt,
  marksOf,
  setLovmFocus,
  setLovmMarks,
  spreadRowDots,
  type LovmEditorHost,
} from "./editor";
import type { LovmSnapshot } from "./session";

const SENTENCES = ["# One 😀 thing.", "Two **bold** things.", "Three."];
const TEXT = "# One 😀 thing.\n\nTwo **bold** things. Three.";

const views: EditorView[] = [];
afterEach(() => {
  for (const view of views.splice(0)) {
    view.dom.remove();
    view.destroy();
  }
});

function snapshotOf(flags: Parameters<typeof analysisOf>[2]): LovmSnapshot {
  const doc = Text.of(TEXT.split("\n"));
  return {
    status: "open",
    doc,
    revision: 0,
    brief: null,
    drafts: [],
    analysis: fromWire.analysis(analysisOf(TEXT, SENTENCES, flags), doc),
    edited: new Set(),
    lens: null,
    lensSpans: [],
    comparison: null,
    remarks: new Map(),
    regrade: null,
    error: null,
  };
}

function mount(preview = false) {
  const host = {
    edited: vi.fn(),
    explain: vi.fn(),
    explainCaret: vi.fn(() => true),
    step: vi.fn(() => true),
  } satisfies LovmEditorHost;
  const parent = document.createElement("div");
  document.body.append(parent);
  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc: TEXT,
      selection: { anchor: TEXT.length },
      extensions: [
        ghostText,
        lovmEditor(host),
        preview
          ? markdownLivePreview({ documentPath: "/a.md", dark: true, resolveAsset: (path) => path, openLink: vi.fn() })
          : markdown(),
      ],
    }),
  });
  views.push(view);
  const gutterMarks = () => [...view.dom.querySelectorAll<HTMLElement>(".cm-lovm-gutter-mark")];
  const sentences = () => [...view.dom.querySelectorAll<HTMLElement>(".cm-lovm-sentence")];
  return { view, host, gutterMarks, sentences };
}

describe("the editor's marks", () => {
  it.each([["plain source", false], ["Markdown live preview", true]])(
    "puts a subtle sentence underline and gutter marker on each flagged sentence in %s",
    (_name, preview) => {
      const { view, gutterMarks, sentences } = mount(preview);
      expect(gutterMarks()).toEqual([]);
      expect(sentences()).toEqual([]);
      const snapshot = snapshotOf({
        0: { badge: "book" },
        1: { badge: "stumble" },
        2: { badge: "turning_point", tentative: true, provisional: true },
      });
      view.dispatch({ effects: setLovmMarks.of(marksOf(snapshot, { tentative: true, remarks: false })) });
      expect(gutterMarks().map((mark) => mark.getAttribute("aria-label"))).toEqual([
        "Book. Explain this sentence",
        "Stumble. Explain this sentence",
        "Turning point (tentative, may still resolve). Explain this sentence",
      ]);
      expect(gutterMarks().map((mark) => mark.classList.contains("cm-lovm-tentative"))).toEqual([false, false, true]);
      expect(gutterMarks().map((mark) => view.posAtDOM(mark))).toEqual(
        SENTENCES.map((sentence) => TEXT.indexOf(sentence)),
      );
      expect(sentences().length).toBeGreaterThanOrEqual(3);
      expect(view.dom.querySelector(".cm-lovm-badge")).toBeNull();
    },
  );

  it("leaves out tentative badges when they are switched off, and dismissed ones always", () => {
    const snapshot = snapshotOf({ 0: { badge: "book" }, 1: { badge: "stumble", tentative: true }, 2: { badge: "filler" } });
    snapshot.analysis!.verdicts[2].dismissed = { badge: "filler", reason: "Meant" };
    const badges = (tentative: boolean) =>
      marksOf(snapshot, { tentative, remarks: false }).badges.map((mark) => mark.badge);
    expect(badges(false)).toEqual(["book"]);
    expect(badges(true)).toEqual(["book", "stumble"]);
  });

  it("keeps a gutter marker at its sentence while text is typed after it", () => {
    const { view, host, gutterMarks } = mount();
    const snapshot = snapshotOf({ 2: { badge: "stumble" } });
    view.dispatch({ effects: setLovmMarks.of(marksOf(snapshot, { tentative: true, remarks: false })) });
    view.dispatch({ changes: { from: TEXT.length, insert: " And on." }, selection: { anchor: TEXT.length + 8 } });
    expect(view.posAtDOM(gutterMarks()[0])).toBe(TEXT.indexOf(SENTENCES[2]));
    expect(host.edited).toHaveBeenCalledWith(expect.anything(), view.state.doc, TEXT.length + 8);
  });

  it("explains a sentence whose gutter marker is clicked, without hijacking prose clicks", () => {
    const { view, host, gutterMarks, sentences } = mount();
    view.dispatch({
      effects: setLovmMarks.of(marksOf(snapshotOf({ 1: { badge: "stumble" } }), { tentative: true, remarks: false })),
    });
    sentences()[0].click();
    expect(host.explain).not.toHaveBeenCalled();
    gutterMarks()[0].click();
    expect(host.explain).toHaveBeenCalledExactlyOnceWith(1);
  });

  it("puts the reader's remark in the box over its sentence, and nothing in the text", () => {
    const { view, host } = mount();
    const snapshot = { ...snapshotOf({ 1: { badge: "stumble" } }), remarks: new Map([[1, "Wait, what?"]]) };
    const within = TEXT.indexOf("bold");
    for (const remarks of [true, false]) {
      view.dispatch({ effects: setLovmMarks.of(marksOf(snapshot, { tentative: true, remarks })) });
      const mark = markAt(view.state, within)!;
      expect(mark.sentence).toBe(1);
      const note = buildPreviewTooltip(mark, host, within).create(view).dom.querySelector("[role=note]");
      expect(note?.textContent).toBe(remarks ? "Wait, what?" : undefined);
      expect(view.dom).not.toHaveTextContent("Wait, what?");
    }
    expect(markAt(view.state, 0)).toBeNull();
  });

  it("underlines the words a mark is about, and not the space before them", () => {
    const at = Array.from("# One 😀 thing.\n\nTwo").length;
    const snapshot = snapshotOf({
      0: { badge: "filler", kind: "filler" },
      1: { badge: "stumble", event: { span: { start: at, end: at + " **bold**".length }, detail: "expected: red" } },
    });
    const { words, badges } = marksOf(snapshot, { tentative: true, remarks: false });
    expect(words.map(({ span }) => TEXT.slice(span.start, span.end))).toEqual(["**bold**"]);
    expect(badges.map(({ finding }) => finding)).toEqual([
      "This restates the sentence before it", "The reader did not expect “**bold**”",
    ]);
  });

  it("tints by a lens and picks out the sentences in focus", () => {
    const { view } = mount();
    view.dispatch({
      effects: [
        setLovmMarks.of({ badges: [], words: [], lens: [{ span: { start: 2, end: 5 }, value: 0.5 }] }),
        setLovmFocus.of({ current: { start: 16, end: 20 }, hovered: { start: 36, end: 42 } }),
      ],
    });
    const lens = view.dom.querySelector<HTMLElement>(".cm-lovm-lens")!;
    expect(lens.textContent).toBe("One");
    expect(lens.style.getPropertyValue("--lovm-lens")).toBe("0.5");
    expect(view.dom.querySelector(".cm-lovm-current")).not.toBeNull();
    expect(view.dom.querySelector(".cm-lovm-hovered")).not.toBeNull();
    view.dispatch({ effects: [setLovmMarks.of(null), setLovmFocus.of({ current: null, hovered: null })] });
    expect(view.dom.querySelector("[class*=cm-lovm]")).toBeNull();
  });

  it("reaches badges from the keyboard", () => {
    const { view, host } = mount();
    const press = (key: string, code: number) => runScopeHandlers(
      view,
      new KeyboardEvent("keydown", { key, keyCode: code, ctrlKey: true, shiftKey: true }),
      "editor",
    );
    press(">", 190);
    press("<", 188);
    press("E", 69);
    expect(host.step.mock.calls).toEqual([[1], [-1]]);
    expect(host.explainCaret).toHaveBeenCalledOnce();
  });

  it("builds a box over a marked sentence whose action opens the sentence in Review", () => {
    const { view, host } = mount();
    const snapshot = snapshotOf({ 1: { badge: "stumble", event: { detail: "expected: red" } } });
    const [mark] = marksOf(snapshot, { tentative: true, remarks: false }).badges;
    const tooltip = buildPreviewTooltip(mark, host);
    const { dom } = tooltip.create(view);
    expect(dom).toHaveTextContent("Stumble");
    expect(dom).toHaveTextContent(mark.finding);
    expect(dom).toHaveTextContent("Expected: red");
    dom.querySelector<HTMLButtonElement>(".cm-lovm-preview-action")!.click();
    expect(host.explain).toHaveBeenCalledExactlyOnceWith(1);
  });

  it("moves a dot aside only for another on the same row of the text", () => {
    expect(spreadRowDots([4, 4, 4, 4, 30, 56, 58])).toEqual([0, -8, -16, -16, 0, 0, -8]);
  });

});

describe("text shown at the caret", () => {
  const ghosts = (view: EditorView) =>
    [...view.dom.querySelectorAll(".cm-grounded-ghost, .cm-expected-ghost")].map((ghost) => ghost.className);
  const show = (view: EditorView, source: "completion" | "expected", text: string | null) =>
    view.dispatch({ effects: setGhost.of({ source, ghost: text === null ? null : { position: TEXT.length, text } }) });

  it("gives way to a completion the writer can accept, and comes back after it", () => {
    const { view } = mount();
    show(view, "expected", " of course");
    expect(ghosts(view)).toEqual(["cm-expected-ghost"]);
    show(view, "completion", " a grounded one");
    expect(ghosts(view)).toEqual(["cm-grounded-ghost"]);
    show(view, "expected", " something else");
    expect(ghosts(view)).toEqual(["cm-grounded-ghost"]);
    show(view, "completion", null);
    expect(ghosts(view)).toEqual(["cm-expected-ghost"]);
  });

  it("shows what is expected only at the caret it was asked for, and not past an edit", () => {
    const { view } = mount();
    show(view, "expected", " of course");
    view.dispatch({ selection: { anchor: 0 } });
    expect(ghosts(view)).toEqual([]);
    view.dispatch({ selection: { anchor: TEXT.length } });
    expect(ghosts(view)).toEqual(["cm-expected-ghost"]);
    view.dispatch({ changes: { from: TEXT.length, insert: "x" }, selection: { anchor: TEXT.length + 1 } });
    expect(ghosts(view)).toEqual([]);
  });
});
