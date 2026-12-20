import {
  Prec,
  StateEffect,
  StateField,
  type ChangeSet,
  type Extension,
  type Range,
  type Text,
} from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  keymap,
  ViewPlugin,
  type ViewUpdate,
  WidgetType,
} from "@codemirror/view";
import type { Badge, LensSpan, TextSpan } from "../lovm";
import { leadingEvent, pinpoints, visibleVerdicts } from "./analysis";
import { BADGES, badgeLabel, findingOf } from "./labels";
import type { LovmSnapshot } from "./session";

// ── What is drawn ────────────────────────────────────────────────────────────

export interface BadgeMark {
  sentence: number;
  position: number;
  badge: Badge;
  tentative: boolean;
  provisional: boolean;
  /** What happened to the reader there. */
  finding: string;
  /** The sentence was edited after it was read. */
  edited: boolean;
  remark: string | null;
}

/** The words a badge is about, where it is about words. */
export interface WordMark {
  span: TextSpan;
  badge: Badge;
  tentative: boolean;
  edited: boolean;
  finding: string;
}

export interface LovmMarks {
  badges: BadgeMark[];
  words: WordMark[];
  lens: LensSpan[];
}

/** The sentences picked out of the text: the one being explained, and the one
 *  under the pointer on the line above. */
export interface LovmFocus {
  current: TextSpan | null;
  hovered: TextSpan | null;
}

export function marksOf(
  snapshot: LovmSnapshot,
  show: { tentative: boolean; remarks: boolean },
): LovmMarks {
  const { analysis, doc, edited, remarks, lensSpans } = snapshot;
  if (!analysis) return { badges: [], words: [], lens: lensSpans };
  const textOf = (span: TextSpan) => doc.sliceString(span.start, span.end);
  const ends = new Map(analysis.sentences.map((sentence) => [sentence.id, sentence.span.end]));
  return {
    badges: visibleVerdicts(analysis, show.tentative).map((verdict) => {
      const lead = leadingEvent(analysis, verdict);
      return {
        sentence: verdict.sentence,
        position: ends.get(verdict.sentence)!,
        badge: verdict.badge,
        tentative: verdict.tentative,
        provisional: verdict.provisional,
        finding: lead ? findingOf(lead, textOf(lead.span)) : BADGES[verdict.badge].meaning,
        edited: edited.has(verdict.sentence),
        remark: show.remarks ? remarks.get(verdict.sentence) ?? null : null,
      };
    }),
    words: pinpoints(analysis, show.tentative).map(({ event, verdict }) => {
      const text = textOf(event.span);
      return {
        // A token brings the space before it along.
        span: { start: event.span.start + text.length - text.trimStart().length, end: event.span.end },
        badge: verdict.badge,
        tentative: event.tentative,
        edited: edited.has(verdict.sentence),
        finding: findingOf(event, text),
      };
    }),
    lens: lensSpans,
  };
}

/** Null clears everything the assistant has drawn. */
export const setLovmMarks = StateEffect.define<LovmMarks | null>();
export const setLovmFocus = StateEffect.define<LovmFocus>();

const SENTENCE_ATTRIBUTE = "data-lovm-sentence";

class BadgeWidget extends WidgetType {
  constructor(readonly mark: BadgeMark) {
    super();
  }

  eq({ mark }: BadgeWidget) {
    return mark.sentence === this.mark.sentence
      && mark.badge === this.mark.badge
      && mark.tentative === this.mark.tentative
      && mark.provisional === this.mark.provisional
      && mark.finding === this.mark.finding
      && mark.edited === this.mark.edited;
  }

  toDOM() {
    const { badge, sentence, tentative, edited, finding } = this.mark;
    const { symbol, tone } = BADGES[badge];
    const label = badgeLabel(badge, this.mark);
    const button = document.createElement("button");
    button.type = "button";
    // Tab stays the editor's; the keyboard reaches badges by the commands
    // below and by the line above the text.
    button.tabIndex = -1;
    button.className = [
      "cm-lovm-badge",
      `lovm-${tone}`,
      tentative && "cm-lovm-tentative",
      edited && "cm-lovm-edited",
    ].filter(Boolean).join(" ");
    button.setAttribute(SENTENCE_ATTRIBUTE, String(sentence));
    button.setAttribute("aria-label", `${label}. Explain this sentence`);
    button.title = `${finding}\n${label}${edited ? ". Edited since it was read." : ""}`;
    button.textContent = symbol;
    return button;
  }

  ignoreEvent() {
    return false;
  }
}

class RemarkWidget extends WidgetType {
  constructor(readonly sentence: number, readonly badge: Badge, readonly text: string) {
    super();
  }

  eq(other: RemarkWidget) {
    return other.sentence === this.sentence && other.badge === this.badge && other.text === this.text;
  }

  toDOM() {
    const note = document.createElement("span");
    note.className = `cm-lovm-remark lovm-${BADGES[this.badge].tone}`;
    note.setAttribute("role", "note");
    note.setAttribute("aria-label", "Reader's remark");
    note.setAttribute(SENTENCE_ATTRIBUTE, String(this.sentence));
    note.textContent = this.text;
    return note;
  }

  ignoreEvent() {
    return false;
  }
}

/** Twenty steps of tint are more than an eye tells apart, and a decoration
 *  per step rather than per word keeps a long document cheap to tint. */
const LENS_STEPS = 20;
const lensTints = new Map<number, Decoration>();

function lensTint(value: number): Decoration {
  const step = Math.round(value * LENS_STEPS);
  let tint = lensTints.get(step);
  if (!tint) {
    const share = step / LENS_STEPS;
    tint = Decoration.mark({
      class: "cm-lovm-lens",
      attributes: { style: `--lovm-lens: ${share}`, title: `${Math.round(share * 100)}%` },
    });
    lensTints.set(step, tint);
  }
  return tint;
}

function underline({ badge, tentative, edited, finding }: WordMark): Decoration {
  return Decoration.mark({
    class: [
      "cm-lovm-words",
      `lovm-${BADGES[badge].tone}`,
      tentative && "cm-lovm-tentative",
      edited && "cm-lovm-edited",
    ].filter(Boolean).join(" "),
    attributes: { title: finding },
  });
}

function drawMarks({ badges, words, lens }: LovmMarks): DecorationSet {
  const ranges: Range<Decoration>[] = [];
  for (const word of words) {
    if (word.span.start < word.span.end) ranges.push(underline(word).range(word.span.start, word.span.end));
  }
  for (const { span, value } of lens) {
    if (span.start < span.end) ranges.push(lensTint(value).range(span.start, span.end));
  }
  for (const mark of badges) {
    // On the near side of the caret, so text typed on after the sentence
    // comes after its badge.
    ranges.push(Decoration.widget({ widget: new BadgeWidget(mark), side: -2 }).range(mark.position));
    if (mark.remark) {
      ranges.push(Decoration.widget({
        widget: new RemarkWidget(mark.sentence, mark.badge, mark.remark),
        side: -1,
      }).range(mark.position));
    }
  }
  return Decoration.set(ranges, true);
}

const marksField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, transaction) {
    for (const effect of transaction.effects) {
      if (effect.is(setLovmMarks)) return effect.value ? drawMarks(effect.value) : Decoration.none;
    }
    return value.map(transaction.changes);
  },
  provide: (field) => EditorView.decorations.from(field),
});

const currentSentence = Decoration.mark({ class: "cm-lovm-current" });
const hoveredSentence = Decoration.mark({ class: "cm-lovm-hovered" });

const focusField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, transaction) {
    for (const effect of transaction.effects) {
      if (!effect.is(setLovmFocus)) continue;
      const { current, hovered } = effect.value;
      const ranges: Range<Decoration>[] = [];
      if (current && current.start < current.end) ranges.push(currentSentence.range(current.start, current.end));
      if (hovered && hovered.start < hovered.end) ranges.push(hoveredSentence.range(hovered.start, hovered.end));
      return Decoration.set(ranges, true);
    }
    return value.map(transaction.changes);
  },
  provide: (field) => EditorView.decorations.from(field),
});

// ── Remarks in the margin ────────────────────────────────────────────────────

/** Narrower than this, a margin would leave the text too little, and a remark
 *  follows its sentence in the text instead. */
const MARGIN_MIN_WIDTH = 720;
const REMARK_GAP = 6;

const REMARK_PLACE = "data-lovm-remarks";

/** How far each note has to move down to clear the one above it. Notes are in
 *  document order; `top` is where each one's sentence puts it. */
export function stackRemarks(notes: { top: number; height: number }[]): number[] {
  let free = -Infinity;
  return notes.map(({ top, height }) => {
    const placed = Math.max(top, free);
    free = placed + height + REMARK_GAP;
    return placed - top;
  });
}

const remarkMargin = ViewPlugin.fromClass(class {
  private readonly measurement: { read(view: EditorView): void; write(): void; key: unknown };
  private place: "margin" | "inline" | null = null;
  private notes: { element: HTMLElement; shift: number }[] = [];

  constructor(private readonly view: EditorView) {
    this.measurement = {
      key: this,
      read: () => this.read(),
      write: () => this.write(),
    };
    view.requestMeasure(this.measurement);
  }

  update(update: ViewUpdate) {
    if (update.geometryChanged || update.viewportChanged || update.transactions.some((transaction) =>
      transaction.effects.some((effect) => effect.is(setLovmMarks)))) {
      this.view.requestMeasure(this.measurement);
    }
  }

  private read() {
    const elements = [...this.view.contentDOM.querySelectorAll<HTMLElement>(".cm-lovm-remark")];
    this.place = elements.length === 0
      ? null
      : this.view.dom.clientWidth >= MARGIN_MIN_WIDTH ? "margin" : "inline";
    // Offsets are before any transform, so a note already moved still says
    // where its sentence is.
    const shifts = stackRemarks(elements.map((element) => ({
      top: element.offsetTop,
      height: element.offsetHeight,
    })));
    this.notes = elements.map((element, index) => ({ element, shift: this.place === "margin" ? shifts[index] : 0 }));
  }

  private write() {
    const { dom } = this.view;
    const moved = dom.getAttribute(REMARK_PLACE) !== this.place;
    if (this.place === null) dom.removeAttribute(REMARK_PLACE);
    else dom.setAttribute(REMARK_PLACE, this.place);
    for (const { element, shift } of this.notes) {
      element.style.transform = shift === 0 ? "" : `translateY(${shift}px)`;
    }
    // Changing where remarks go reflows the text they are measured against.
    if (moved) this.view.requestMeasure(this.measurement);
  }

  destroy() {
    this.view.dom.removeAttribute(REMARK_PLACE);
  }
});

const theme = EditorView.baseTheme({
  // Through the line, to outrank what Markdown does to everything inside a
  // heading or a link.
  ".cm-line .cm-lovm-badge": {
    display: "inline-block",
    boxSizing: "border-box",
    minWidth: "1.5em",
    margin: "0 2px 0 4px",
    padding: "0 0.35em",
    border: "1px solid color-mix(in srgb, var(--lovm-tone) 45%, transparent)",
    borderRadius: "0.75em",
    backgroundColor: "color-mix(in srgb, var(--lovm-tone) 16%, transparent)",
    color: "var(--lovm-tone)",
    fontFamily: "var(--default-font-family)",
    fontSize: "11px",
    fontWeight: "700",
    fontStyle: "normal",
    lineHeight: "1.35",
    textAlign: "center",
    textDecoration: "none",
    verticalAlign: "middle",
    cursor: "pointer",
  },
  ".cm-line .cm-lovm-badge:hover": { borderColor: "var(--lovm-tone)" },
  ".cm-line .cm-lovm-badge.cm-lovm-tentative": { backgroundColor: "transparent", borderStyle: "dashed" },
  ".cm-line .cm-lovm-badge.cm-lovm-edited": { opacity: "0.45" },
  ".cm-lovm-words": {
    // Apart, because WebKit does not read them all from the shorthand.
    textDecorationLine: "underline",
    textDecorationThickness: "2px",
    textDecorationColor: "color-mix(in srgb, var(--lovm-tone) 75%, transparent)",
    textUnderlineOffset: "3px",
    textDecorationSkipInk: "none",
  },
  ".cm-lovm-words.cm-lovm-tentative": { textDecorationStyle: "dotted" },
  ".cm-lovm-words.cm-lovm-edited": { textDecorationColor: "transparent" },
  ".cm-lovm-lens": { backgroundColor: "rgba(var(--lovm-lens-hue), calc(var(--lovm-lens) * 0.45))" },
  ".cm-lovm-current": { backgroundColor: "var(--hl-match-bg)" },
  ".cm-lovm-hovered": { backgroundColor: "var(--hl-active-bg)" },
  ".cm-line .cm-lovm-remark": {
    margin: "0 4px",
    padding: "0 6px",
    borderLeft: "2px solid var(--lovm-tone)",
    color: "var(--text-muted)",
    fontFamily: "var(--default-font-family)",
    fontSize: "12px",
    fontWeight: "400",
    fontStyle: "italic",
    lineHeight: "1.4",
    textDecoration: "none",
    whiteSpace: "normal",
    cursor: "pointer",
  },
  "&[data-lovm-remarks=margin] .cm-content": { position: "relative", paddingRight: "16rem" },
  "&[data-lovm-remarks=margin] .cm-line .cm-lovm-remark": {
    // Inline-level, so that with no top of its own it starts level with the
    // line its sentence ends on and not under it.
    display: "inline-block",
    boxSizing: "border-box",
    position: "absolute",
    right: "0.75rem",
    width: "14rem",
    margin: "0",
  },
});

// ── The extension ────────────────────────────────────────────────────────────

export interface LovmEditorHost {
  edited(changes: ChangeSet, doc: Text, cursor: number): void;
  /** Explain a sentence whose badge or remark was clicked. */
  explain(sentence: number): void;
  /** Explain the sentence at the caret. False when there is nothing to say. */
  explainCaret(): boolean;
  /** Go to the next or previous sentence with a badge. */
  step(direction: 1 | -1): boolean;
}

/** Everything the assistant puts in an editor. It draws nothing until it is
 *  given marks, so it is always installed and costs an editor without the
 *  assistant nothing. */
export function lovmEditor(host: LovmEditorHost): Extension {
  return [
    marksField,
    focusField,
    remarkMargin,
    theme,
    EditorView.updateListener.of((update) => {
      if (update.docChanged) host.edited(update.changes, update.state.doc, update.state.selection.main.head);
    }),
    EditorView.domEventHandlers({
      // The click is the badge's; the caret is moved by what it opens.
      mousedown: (event) => sentenceOf(event) !== null && (event.preventDefault(), true),
      click: (event) => {
        const sentence = sentenceOf(event);
        if (sentence === null) return false;
        host.explain(sentence);
        return true;
      },
    }),
    Prec.high(keymap.of([
      { key: "Mod-Shift-e", run: () => host.explainCaret() },
      { key: "Mod-Shift-.", run: () => host.step(1) },
      { key: "Mod-Shift-,", run: () => host.step(-1) },
    ])),
  ];
}

function sentenceOf(event: Event): number | null {
  if (!(event.target instanceof Element)) return null;
  const marked = event.target.closest(`[${SENTENCE_ATTRIBUTE}]`);
  return marked ? Number(marked.getAttribute(SENTENCE_ATTRIBUTE)) : null;
}
