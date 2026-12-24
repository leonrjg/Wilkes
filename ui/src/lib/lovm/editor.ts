import {
  Compartment,
  type EditorState,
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
  tooltips,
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
  badge: Badge;
  tentative: boolean;
  provisional: boolean;
  /** What happened to the reader there. */
  finding: string;
  /** Optional extra detail (top alternatives, note snippet, etc.). */
  detail: string | null;
  /** The sentence was edited after it was read. */
  edited: boolean;
  /** What the reader would pencil beside it, where remarks are shown. */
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
      return [{ ...mark, span: { start, end } }];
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

/** Whether the assistant is on, and so keeps room beside the text for its
 *  marks. Kept apart from whether there are any, so the text does not move
 *  when the first one arrives or the last one goes. */
const activeField = StateField.define<boolean>({
  create: () => false,
  update(value, transaction) {
    for (const effect of transaction.effects) {
      if (effect.is(setLovmMarks)) return effect.value !== null;
    }
    return value;
  },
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

// ── Gutter marks ─────────────────────────────────────────────────────────────

// A dot is placed against the text as a whole, never against its line: a line
// is as wide as the text only, and what is placed against it lands on the text.
const MARKS_ROOM = EditorView.theme({
  ".cm-scroller .cm-content": { position: "relative", paddingLeft: "max(24px, 1.5rem)" },
});

/** The room in force. It is a theme, and not an attribute the styles go by,
 *  because room reflows the text: the editor measures its lines again when a
 *  theme changes, and with an attribute it went on drawing line numbers where
 *  the lines used to be. */
const roomTheme = new Compartment();

/** Horizontal offsets for gutter dots that fall on the same visual line so
 *  adjacent flagged sentences remain individually visible and clickable.
 *  `tops` are in document order, measured from the top of the text. */
export function spreadRowDots(tops: number[]): number[] {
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
  /** Whether room was last asked for, to ask again only when that changes. */
  private room = false;
  private destroyed = false;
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
    if (
      update.geometryChanged
      || update.viewportChanged
      || roomTheme.get(update.state) !== roomTheme.get(update.startState)
      || update.transactions.some((transaction) => transaction.effects.some((effect) => effect.is(setLovmMarks)))
    ) {
      this.view.requestMeasure(this.measurement);
    }
  }

  private read() {
    const dotElements = [...this.view.contentDOM.querySelectorAll<HTMLElement>(".cm-lovm-gutter-mark")];
    const dotShifts = spreadRowDots(dotElements.map((element) => element.offsetTop));
    this.dots = dotElements.map((element, index) => ({ element, shiftX: dotShifts[index] }));
  }

  private write() {
    for (const { element, shiftX } of this.dots) {
      element.style.transform = shiftX === 0 ? "" : `translateX(${shiftX}px)`;
    }
    const active = this.view.state.field(activeField);
    if (active === this.room) return;
    this.room = active;
    // Not from here: the editor is in the middle of an update. The dots are
    // measured again once the room has changed.
    queueMicrotask(() => {
      if (!this.destroyed) this.view.dispatch({ effects: roomTheme.reconfigure(active ? MARKS_ROOM : []) });
    });
  }

  destroy() {
    this.destroyed = true;
  }
});

/** The mark on the sentence `position` is in, where it has one. */
export function markAt(state: EditorState, position: number): BadgeMark | null {
  const marks = state.field(marksDataField, false) ?? [];
  return marks.find((mark) => position >= mark.span.start && position <= mark.span.end) ?? null;
}

/** The box shown over a marked sentence the pointer rests on: what happened
 *  to the reader there, their remark where remarks are written, and the way
 *  to the rest. It stays for the whole sentence and is drawn at `at`, where
 *  the pointer is: a sentence runs over several rows, and its start can be
 *  far from the row being read. */
export function buildPreviewTooltip(mark: BadgeMark, host: LovmEditorHost, at = mark.span.start): Tooltip {
  return {
    pos: mark.span.start,
    end: mark.span.end,
    above: true,
    create(view) {
      const { label, tone } = BADGES[mark.badge];
      const element = <K extends keyof HTMLElementTagNameMap>(tag: K, name: string, text?: string) => {
        const made = document.createElement(tag);
        made.className = name;
        if (text !== undefined) made.textContent = text;
        return made;
      };
      const box = element("div", `cm-lovm-preview lovm-${tone}`);
      box.setAttribute("role", "dialog");
      box.setAttribute("aria-label", `${badgeLabel(mark.badge, mark)} preview`);

      const kind = element("div", "cm-lovm-preview-kind");
      kind.append(
        element("span", `cm-lovm-preview-dot${mark.tentative ? " cm-lovm-tentative" : ""}`),
        element("span", "", label),
      );
      const notes = [
        mark.tentative && "tentative",
        mark.provisional && "may still resolve",
        mark.edited && "edited since it was read",
      ].filter(Boolean);
      if (notes.length > 0) kind.append(element("span", "cm-lovm-preview-note", notes.join(" · ")));
      box.append(kind, element("p", "cm-lovm-preview-finding", mark.finding));
      if (mark.detail) box.append(element("p", "cm-lovm-preview-detail", mark.detail));
      if (mark.remark) {
        const remark = element("p", "cm-lovm-preview-remark", mark.remark);
        remark.setAttribute("role", "note");
        remark.setAttribute("aria-label", "Reader's remark");
        box.append(remark);
      }

      const action = element("button", "cm-lovm-preview-action", "Open in Review");
      action.type = "button";
      action.addEventListener("mousedown", (event) => event.preventDefault());
      action.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        host.explain(mark.sentence);
      });
      const footer = element("div", "cm-lovm-preview-footer");
      footer.append(action, element("span", "cm-lovm-preview-hint", "⌘⇧E"));
      box.append(footer);
      return {
        dom: box,
        // Null, as the editor's own answer would be, when the place is not drawn.
        getCoords: (start) => (view.coordsAtPos(at) ?? view.coordsAtPos(start)) as NonNullable<ReturnType<EditorView["coordsAtPos"]>>,
      };
    },
  };
}

function hoverPreview(host: LovmEditorHost): Extension {
  return hoverTooltip((view, pos) => {
    const mark = markAt(view.state, pos);
    return mark ? buildPreviewTooltip(mark, host, pos) : null;
    // An edit moves what the box was drawn against.
  }, { hoverTime: 220, hideOnChange: true });
}

const theme = EditorView.baseTheme({
  // A dot before the text, level with the row its sentence opens on.
  ".cm-content .cm-lovm-gutter-mark": {
    position: "absolute",
    left: "11px",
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
  ".cm-content .cm-lovm-gutter-mark:hover": {
    opacity: "1",
    boxShadow: "0 0 0 3px color-mix(in srgb, var(--lovm-tone) 22%, transparent)",
  },
  ".cm-content .cm-lovm-gutter-mark.cm-lovm-tentative": {
    backgroundColor: "var(--bg-app)",
  },
  ".cm-content .cm-lovm-gutter-mark.cm-lovm-edited": {
    opacity: "0.35",
  },
  // A hairline under a marked sentence: enough to say which one, and quiet
  // enough that a page with many marks still reads as a page.
  ".cm-lovm-sentence": {
    textDecorationLine: "underline",
    textDecorationThickness: "1px",
    textDecorationColor: "color-mix(in srgb, var(--lovm-tone) 34%, transparent)",
    textUnderlineOffset: "4px",
    textDecorationSkipInk: "auto",
    borderRadius: "2px",
    transition: "background-color 120ms ease, text-decoration-color 120ms ease",
  },
  ".cm-lovm-sentence:hover": {
    backgroundColor: "color-mix(in srgb, var(--lovm-tone) 8%, transparent)",
    textDecorationColor: "color-mix(in srgb, var(--lovm-tone) 70%, transparent)",
  },
  ".cm-lovm-sentence.cm-lovm-tentative": {
    textDecorationStyle: "dotted",
    textDecorationThickness: "1.5px",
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
  // The box over a marked sentence. Plain: the tone is in its dot alone.
  ".cm-tooltip:has(.cm-lovm-preview)": {
    border: "none",
    backgroundColor: "transparent",
  },
  ".cm-lovm-preview": {
    width: "min(19rem, calc(100vw - 2rem))",
    padding: "8px 10px",
    borderRadius: "6px",
    border: "1px solid var(--border-strong)",
    backgroundColor: "var(--bg-app)",
    color: "var(--text-main)",
    fontFamily: "var(--default-font-family)",
    fontSize: "12px",
    lineHeight: "1.45",
    boxShadow: "0 4px 14px rgba(0, 0, 0, 0.12)",
  },
  ".cm-lovm-preview-kind": {
    display: "flex",
    alignItems: "center",
    gap: "6px",
    marginBottom: "3px",
    color: "var(--text-muted)",
    fontSize: "11px",
    fontWeight: "500",
  },
  ".cm-lovm-preview-dot": {
    flex: "none",
    boxSizing: "border-box",
    width: "6px",
    height: "6px",
    borderRadius: "9999px",
    backgroundColor: "var(--lovm-tone)",
  },
  ".cm-lovm-preview-dot.cm-lovm-tentative": {
    backgroundColor: "transparent",
    border: "1.5px solid var(--lovm-tone)",
  },
  ".cm-lovm-preview-note": {
    color: "var(--text-dim)",
    fontWeight: "400",
  },
  ".cm-lovm-preview-finding": {
    margin: "0",
  },
  ".cm-lovm-preview-detail": {
    margin: "3px 0 0",
    fontSize: "11px",
    color: "var(--text-muted)",
  },
  ".cm-lovm-preview-remark": {
    margin: "6px 0 0",
    paddingLeft: "8px",
    borderLeft: "2px solid var(--border-strong)",
    color: "var(--text-muted)",
  },
  ".cm-lovm-preview-footer": {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    marginTop: "7px",
    paddingTop: "6px",
    borderTop: "1px solid var(--border-main)",
  },
  ".cm-lovm-preview-action": {
    padding: "0",
    border: "none",
    backgroundColor: "transparent",
    color: "var(--text-muted)",
    fontSize: "11px",
    fontWeight: "500",
    cursor: "pointer",
  },
  ".cm-lovm-preview-action:hover": {
    color: "var(--text-main)",
    textDecoration: "underline",
  },
  ".cm-lovm-preview-hint": {
    fontSize: "10px",
    color: "var(--text-dim)",
  },
});

// ── The extension ────────────────────────────────────────────────────────────

export interface LovmEditorHost {
  edited(changes: ChangeSet, doc: Text, cursor: number): void;
  /** Explain a sentence whose gutter mark or preview action was clicked. */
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
    activeField,
    roomTheme.of([]),
    focusField,
    markLayout,
    hoverPreview(host),
    // A box goes under its sentence where there is no room above it in the
    // text, and not up over the bars above the editor.
    tooltips({ tooltipSpace: (view) => view.scrollDOM.getBoundingClientRect() }),
    theme,
    EditorView.updateListener.of((update) => {
      if (update.docChanged) host.edited(update.changes, update.state.doc, update.state.selection.main.head);
    }),
    EditorView.domEventHandlers({
      // Only gutter marks intercept clicks; prose clicks keep placing the
      // caret normally.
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
  const marked = event.target.closest(`.cm-lovm-gutter-mark[${SENTENCE_ATTRIBUTE}]`);
  return marked ? Number(marked.getAttribute(SENTENCE_ATTRIBUTE)) : null;
}
