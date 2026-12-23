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
  hoverTooltip,
  keymap,
  type Tooltip,
  ViewPlugin,
  type ViewUpdate,
  WidgetType,
} from "@codemirror/view";
import type { Badge, LensSpan, TextSpan } from "../lovm";
import { leadingEvent, pinpoints, visibleVerdicts } from "./analysis";
import { BADGES, badgeLabel, detailOf, findingOf } from "./labels";
import type { LovmSnapshot } from "./session";

// ── What is drawn ────────────────────────────────────────────────────────────

export interface BadgeMark {
  sentence: number;
  span: TextSpan;
  position: number;
  badge: Badge;
  tentative: boolean;
  provisional: boolean;
  /** What happened to the reader there. */
  finding: string;
  /** Optional extra detail (top alternatives, note snippet, etc.). */
  detail: string | null;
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
  const spans = new Map(analysis.sentences.map((sentence) => [sentence.id, sentence.span]));
  return {
    badges: visibleVerdicts(analysis, show.tentative).map((verdict) => {
      const lead = leadingEvent(analysis, verdict);
      const raw = spans.get(verdict.sentence)!;
      const text = textOf(raw);
      const leadSpace = text.length - text.trimStart().length;
      const span = { start: Math.min(raw.start + leadSpace, raw.end), end: raw.end };
      return {
        sentence: verdict.sentence,
        span,
        position: span.end,
        badge: verdict.badge,
        tentative: verdict.tentative,
        provisional: verdict.provisional,
        finding: lead ? findingOf(lead, textOf(lead.span)) : BADGES[verdict.badge].meaning,
        detail: lead ? detailOf(lead) : null,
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

class GutterMarkWidget extends WidgetType {
  constructor(readonly mark: BadgeMark) {
    super();
  }

  eq({ mark }: GutterMarkWidget) {
    return mark.sentence === this.mark.sentence
      && mark.badge === this.mark.badge
      && mark.tentative === this.mark.tentative
      && mark.provisional === this.mark.provisional
      && mark.finding === this.mark.finding
      && mark.edited === this.mark.edited;
  }

  toDOM() {
    const { badge, sentence, tentative, edited, finding } = this.mark;
    const { tone } = BADGES[badge];
    const label = badgeLabel(badge, this.mark);
    const button = document.createElement("button");
    button.type = "button";
    // Tab stays the editor's; the keyboard reaches marks by the commands
    // below and by the line above the text.
    button.tabIndex = -1;
    button.className = [
      "cm-lovm-gutter-mark",
      `lovm-${tone}`,
      tentative && "cm-lovm-tentative",
      edited && "cm-lovm-edited",
    ].filter(Boolean).join(" ");
    button.setAttribute(SENTENCE_ATTRIBUTE, String(sentence));
    button.setAttribute("aria-label", `${label}. Explain this sentence`);
    button.title = `${label}: ${finding}${edited ? " (edited since last read)" : ""}`;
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
      attributes: { style: `--lovm-lens: ${share}`, title: `The reader saw each word here coming with a ${Math.round(share * 100)}% chance, on average` },
    });
    lensTints.set(step, tint);
  }
  return tint;
}

function sentenceUnderline({ sentence, badge, tentative, edited }: BadgeMark): Decoration {
  return Decoration.mark({
    class: [
      "cm-lovm-sentence",
      `lovm-${BADGES[badge].tone}`,
      tentative && "cm-lovm-tentative",
      edited && "cm-lovm-edited",
    ].filter(Boolean).join(" "),
    attributes: { [SENTENCE_ATTRIBUTE]: String(sentence) },
  });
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
  for (const { span, value } of lens) {
    if (span.start < span.end) ranges.push(lensTint(value).range(span.start, span.end));
  }
  for (const mark of badges) {
    if (mark.span.start < mark.span.end) {
      ranges.push(sentenceUnderline(mark).range(mark.span.start, mark.span.end));
    }
    // Out-of-flow gutter marker anchored to the start of the flagged sentence
    // so prose flows uninterrupted and typing after the sentence leaves it put.
    ranges.push(Decoration.widget({ widget: new GutterMarkWidget(mark), side: -1 }).range(mark.span.start));
    if (mark.remark) {
      ranges.push(Decoration.widget({
        widget: new RemarkWidget(mark.sentence, mark.badge, mark.remark),
        side: -1,
      }).range(mark.position));
    }
  }
  for (const word of words) {
    if (word.span.start < word.span.end) ranges.push(underline(word).range(word.span.start, word.span.end));
  }
  return Decoration.set(ranges, true);
}

const marksDataField = StateField.define<BadgeMark[]>({
  create: () => [],
  update(value, transaction) {
    for (const effect of transaction.effects) {
      if (effect.is(setLovmMarks)) return effect.value ? effect.value.badges : [];
    }
    if (!transaction.docChanged || value.length === 0) return value;
    return value.flatMap((mark) => {
      const start = transaction.changes.mapPos(mark.span.start, 1);
      const end = transaction.changes.mapPos(mark.span.end, -1);
      if (start >= end) return [];
      return [{ ...mark, span: { start, end }, position: end }];
    });
  },
});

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

// ── Gutter marks and margin remarks layout ──────────────────────────────────

/** Narrower than this, a margin would leave the text too little, and a remark
 *  follows its sentence in the text instead. */
const MARGIN_MIN_WIDTH = 720;
const REMARK_GAP = 6;

const REMARK_PLACE = "data-lovm-remarks";
const MARKS_ACTIVE = "data-lovm-marks";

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

/** Horizontal offsets for gutter dots that fall on the same visual line so
 *  adjacent flagged sentences remain individually visible and clickable. */
function spreadRowDots(tops: number[]): number[] {
  let lastTop = -Infinity;
  let slot = 0;
  return tops.map((top) => {
    if (Math.abs(top - lastTop) < 10) {
      slot += 1;
    } else {
      lastTop = top;
      slot = 0;
    }
    return slot === 0 ? 0 : -Math.min(slot, 2) * 8;
  });
}

const markLayout = ViewPlugin.fromClass(class {
  private readonly measurement: { read(view: EditorView): void; write(): void; key: unknown };
  private place: "margin" | "inline" | null = null;
  private hasMarks = false;
  private notes: { element: HTMLElement; shift: number }[] = [];
  private dots: { element: HTMLElement; shiftX: number }[] = [];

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

    const dotElements = [...this.view.contentDOM.querySelectorAll<HTMLElement>(".cm-lovm-gutter-mark")];
    this.hasMarks = dotElements.length > 0;
    const dotShifts = spreadRowDots(dotElements.map((element) => element.offsetTop));
    this.dots = dotElements.map((element, index) => ({ element, shiftX: dotShifts[index] }));
  }

  private write() {
    const { dom } = this.view;
    const moved = dom.getAttribute(REMARK_PLACE) !== this.place;
    if (this.place === null) dom.removeAttribute(REMARK_PLACE);
    else dom.setAttribute(REMARK_PLACE, this.place);
    if (this.hasMarks) dom.setAttribute(MARKS_ACTIVE, "true");
    else dom.removeAttribute(MARKS_ACTIVE);
    for (const { element, shift } of this.notes) {
      element.style.transform = shift === 0 ? "" : `translateY(${shift}px)`;
    }
    for (const { element, shiftX } of this.dots) {
      element.style.transform = shiftX === 0 ? "" : `translateX(${shiftX}px)`;
    }
    // Changing where remarks go reflows the text they are measured against.
    if (moved) this.view.requestMeasure(this.measurement);
  }

  destroy() {
    this.view.dom.removeAttribute(REMARK_PLACE);
    this.view.dom.removeAttribute(MARKS_ACTIVE);
  }
});

export function buildPreviewTooltip(mark: BadgeMark, host: LovmEditorHost): Tooltip {
  return {
    pos: mark.span.start,
    end: mark.span.end,
    above: true,
    create() {
      const { tone } = BADGES[mark.badge];
      const label = badgeLabel(mark.badge, mark);
      const card = document.createElement("div");
      card.className = `cm-lovm-preview lovm-${tone}`;
      card.setAttribute("role", "dialog");
      card.setAttribute("aria-label", `${label} preview`);

      const header = document.createElement("div");
      header.className = "cm-lovm-preview-header";

      const pill = document.createElement("span");
      pill.className = `cm-lovm-preview-pill${mark.tentative ? " cm-lovm-tentative" : ""}`;
      const dot = document.createElement("span");
      dot.className = "cm-lovm-preview-dot";
      pill.append(dot, document.createTextNode(label));
      header.append(pill);

      if (mark.edited) {
        const edited = document.createElement("span");
        edited.className = "cm-lovm-preview-edited";
        edited.textContent = "Edited";
        header.append(edited);
      }

      const finding = document.createElement("p");
      finding.className = "cm-lovm-preview-finding";
      finding.textContent = mark.finding;

      card.append(header, finding);

      if (mark.detail) {
        const detail = document.createElement("p");
        detail.className = "cm-lovm-preview-detail";
        detail.textContent = mark.detail;
        card.append(detail);
      }

      const footer = document.createElement("div");
      footer.className = "cm-lovm-preview-footer";

      const action = document.createElement("button");
      action.type = "button";
      action.className = "cm-lovm-preview-action";
      action.textContent = "Open in Review";
      action.addEventListener("mousedown", (event) => event.preventDefault());
      action.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        host.explain(mark.sentence);
      });

      const hint = document.createElement("span");
      hint.className = "cm-lovm-preview-hint";
      hint.textContent = "⌘⇧E";

      footer.append(action, hint);
      card.append(footer);
      return { dom: card };
    },
  };
}

function hoverPreview(host: LovmEditorHost): Extension {
  return hoverTooltip((view, pos) => {
    const marks = view.state.field(marksDataField, false);
    if (!marks || marks.length === 0) return null;
    const match = marks.find((mark) => pos >= mark.span.start && pos <= mark.span.end);
    return match ? buildPreviewTooltip(match, host) : null;
  }, { hoverTime: 220 });
}

const theme = EditorView.baseTheme({
  "&[data-lovm-marks=true] .cm-content": {
    position: "relative",
    paddingLeft: "max(24px, 1.5rem)",
  },
  "&[data-lovm-marks=true] .cm-line": {
    position: "relative",
  },
  // Clean out-of-flow gutter dot anchored to the sentence's opening row.
  ".cm-line .cm-lovm-gutter-mark": {
    position: "absolute",
    left: "-15px",
    display: "inline-block",
    boxSizing: "border-box",
    width: "7px",
    height: "7px",
    marginTop: "0.52em",
    padding: "0",
    border: "1.5px solid var(--lovm-tone)",
    borderRadius: "9999px",
    backgroundColor: "var(--lovm-tone)",
    cursor: "pointer",
    opacity: "0.82",
    transition: "transform 120ms ease, opacity 120ms ease, box-shadow 120ms ease",
  },
  ".cm-line .cm-lovm-gutter-mark:hover": {
    opacity: "1",
    boxShadow: "0 0 0 3px color-mix(in srgb, var(--lovm-tone) 22%, transparent)",
  },
  ".cm-line .cm-lovm-gutter-mark.cm-lovm-tentative": {
    backgroundColor: "var(--bg-app)",
  },
  ".cm-line .cm-lovm-gutter-mark.cm-lovm-edited": {
    opacity: "0.35",
  },
  // Subtle prose underline keeping text completely uninterrupted.
  ".cm-lovm-sentence": {
    textDecorationLine: "underline",
    textDecorationThickness: "1.5px",
    textDecorationColor: "color-mix(in srgb, var(--lovm-tone) 36%, transparent)",
    textUnderlineOffset: "4px",
    textDecorationSkipInk: "auto",
    borderRadius: "2px",
    transition: "background-color 120ms ease, text-decoration-color 120ms ease",
  },
  ".cm-lovm-sentence:hover": {
    backgroundColor: "color-mix(in srgb, var(--lovm-tone) 8%, transparent)",
    textDecorationColor: "color-mix(in srgb, var(--lovm-tone) 65%, transparent)",
  },
  ".cm-lovm-sentence.cm-lovm-tentative": {
    textDecorationStyle: "dashed",
    textDecorationColor: "color-mix(in srgb, var(--lovm-tone) 30%, transparent)",
  },
  ".cm-lovm-sentence.cm-lovm-edited": {
    textDecorationColor: "color-mix(in srgb, var(--lovm-tone) 16%, transparent)",
  },
  ".cm-lovm-words": {
    // Apart, because WebKit does not read them all from the shorthand.
    textDecorationLine: "underline",
    textDecorationThickness: "2px",
    textDecorationColor: "color-mix(in srgb, var(--lovm-tone) 80%, transparent)",
    textUnderlineOffset: "3px",
    textDecorationSkipInk: "none",
    backgroundColor: "color-mix(in srgb, var(--lovm-tone) 10%, transparent)",
    borderRadius: "2px",
  },
  ".cm-lovm-words.cm-lovm-tentative": { textDecorationStyle: "dotted" },
  ".cm-lovm-words.cm-lovm-edited": {
    textDecorationColor: "transparent",
    backgroundColor: "transparent",
  },
  ".cm-lovm-lens": { backgroundColor: "rgba(var(--lovm-lens-hue), calc(0.12 + var(--lovm-lens) * 0.4))" },
  ".cm-lovm-current": {
    backgroundColor: "var(--hl-match-bg)",
    borderRadius: "3px",
  },
  ".cm-lovm-hovered": {
    backgroundColor: "var(--hl-active-bg)",
    borderRadius: "3px",
  },
  ".cm-line .cm-lovm-remark": {
    margin: "0 4px",
    padding: "4px 8px",
    border: "1px solid var(--border-main)",
    borderLeft: "2.5px solid var(--lovm-tone)",
    borderRadius: "5px",
    backgroundColor: "var(--bg-card)",
    color: "var(--text-muted)",
    fontFamily: "var(--default-font-family)",
    fontSize: "11.5px",
    fontWeight: "400",
    fontStyle: "italic",
    lineHeight: "1.45",
    textDecoration: "none",
    whiteSpace: "normal",
    cursor: "pointer",
    transition: "border-color 120ms ease, color 120ms ease",
  },
  ".cm-line .cm-lovm-remark:hover": {
    borderColor: "var(--border-strong)",
    borderLeftColor: "var(--lovm-tone)",
    color: "var(--text-main)",
  },
  "&[data-lovm-remarks=margin] .cm-content": { position: "relative", paddingRight: "16.5rem" },
  "&[data-lovm-remarks=margin] .cm-line .cm-lovm-remark": {
    // Inline-level, so that with no top of its own it starts level with the
    // line its sentence ends on and not under it.
    display: "inline-block",
    boxSizing: "border-box",
    position: "absolute",
    right: "0.75rem",
    width: "14.5rem",
    margin: "0",
  },
  // Lightweight floating hover preview card
  ".cm-tooltip:has(.cm-lovm-preview)": {
    border: "none",
    backgroundColor: "transparent",
  },
  ".cm-lovm-preview": {
    width: "min(20rem, calc(100vw - 2rem))",
    padding: "10px 12px",
    borderRadius: "8px",
    border: "1px solid var(--border-strong)",
    borderLeft: "3px solid var(--lovm-tone)",
    backgroundColor: "var(--bg-sidebar)",
    color: "var(--text-main)",
    fontFamily: "var(--default-font-family)",
    fontSize: "12px",
    lineHeight: "1.45",
    boxShadow: "0 10px 25px -5px rgba(0, 0, 0, 0.25), 0 4px 10px -4px rgba(0, 0, 0, 0.15)",
  },
  ".cm-lovm-preview-header": {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "8px",
    marginBottom: "6px",
  },
  ".cm-lovm-preview-pill": {
    display: "inline-flex",
    alignItems: "center",
    gap: "6px",
    padding: "2px 8px",
    borderRadius: "9999px",
    border: "1px solid color-mix(in srgb, var(--lovm-tone) 32%, transparent)",
    backgroundColor: "color-mix(in srgb, var(--lovm-tone) 12%, transparent)",
    color: "var(--lovm-tone)",
    fontSize: "11px",
    fontWeight: "600",
    lineHeight: "1.2",
  },
  ".cm-lovm-preview-pill.cm-lovm-tentative": {
    borderStyle: "dashed",
    backgroundColor: "transparent",
  },
  ".cm-lovm-preview-dot": {
    width: "6px",
    height: "6px",
    borderRadius: "9999px",
    backgroundColor: "var(--lovm-tone)",
  },
  ".cm-lovm-preview-pill.cm-lovm-tentative .cm-lovm-preview-dot": {
    backgroundColor: "transparent",
    border: "1.5px solid var(--lovm-tone)",
  },
  ".cm-lovm-preview-edited": {
    fontSize: "10px",
    color: "var(--text-dim)",
  },
  ".cm-lovm-preview-finding": {
    margin: "0",
    fontWeight: "500",
    color: "var(--text-main)",
  },
  ".cm-lovm-preview-detail": {
    margin: "4px 0 0",
    fontSize: "11px",
    color: "var(--text-muted)",
  },
  ".cm-lovm-preview-footer": {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    marginTop: "8px",
    paddingTop: "6px",
    borderTop: "1px solid var(--border-main)",
  },
  ".cm-lovm-preview-action": {
    padding: "2px 8px",
    borderRadius: "5px",
    border: "1px solid var(--border-main)",
    backgroundColor: "var(--bg-app)",
    color: "var(--accent-blue)",
    fontSize: "11px",
    fontWeight: "500",
    cursor: "pointer",
  },
  ".cm-lovm-preview-action:hover": {
    borderColor: "var(--accent-blue)",
    backgroundColor: "var(--bg-hover)",
  },
  ".cm-lovm-preview-hint": {
    fontSize: "10px",
    color: "var(--text-dim)",
  },
});

// ── The extension ────────────────────────────────────────────────────────────

export interface LovmEditorHost {
  edited(changes: ChangeSet, doc: Text, cursor: number): void;
  /** Explain a sentence whose gutter mark, remark, or preview action was clicked. */
  explain(sentence: number): void;
  /** Explain the sentence at the caret. False when there is nothing to say. */
  explainCaret(): boolean;
  /** Go to the next or previous sentence with a mark. */
  step(direction: 1 | -1): boolean;
}

/** Everything the assistant puts in an editor. It draws nothing until it is
 *  given marks, so it is always installed and costs an editor without the
 *  assistant nothing. */
export function lovmEditor(host: LovmEditorHost): Extension {
  return [
    marksDataField,
    marksField,
    focusField,
    markLayout,
    hoverPreview(host),
    theme,
    EditorView.updateListener.of((update) => {
      if (update.docChanged) host.edited(update.changes, update.state.doc, update.state.selection.main.head);
    }),
    EditorView.domEventHandlers({
      // Only gutter marks and margin remarks intercept clicks; prose clicks
      // keep placing the caret normally.
      mousedown: (event) => triggerSentenceOf(event) !== null && (event.preventDefault(), true),
      click: (event) => {
        const sentence = triggerSentenceOf(event);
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

function triggerSentenceOf(event: Event): number | null {
  if (!(event.target instanceof Element)) return null;
  const marked = event.target.closest(`.cm-lovm-gutter-mark[${SENTENCE_ATTRIBUTE}], .cm-lovm-remark[${SENTENCE_ATTRIBUTE}]`);
  return marked ? Number(marked.getAttribute(SENTENCE_ATTRIBUTE)) : null;
}
