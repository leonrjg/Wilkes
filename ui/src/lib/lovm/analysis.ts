import type { ChangeDesc, Text } from "@codemirror/state";
import type {
  Analysis,
  DraftComparison,
  LensSpan,
  ReaderEvent,
  ReaderState,
  SentenceUnit,
  TextSpan,
  Verdict,
  VerdictChange,
} from "../lovm";
import { isAboutWords } from "./labels";
import { CodePointIndex } from "./offsets";

/** An analysis whose offsets are editor positions (UTF-16 units) in the text
 *  now in the editor, rather than code points in the text it was made from. */
export type EditorAnalysis = Analysis & { readonly positions: "editor" };

type SpanMap = (span: TextSpan) => TextSpan | null;

function present<T>(value: T | null): value is T {
  return value !== null;
}

/** The analysis with every position passed through `mapSpan` and
 *  `mapPosition`. What stands on text that is gone goes with it. */
function relocate(analysis: Analysis, mapSpan: SpanMap, mapPosition: (position: number) => number): EditorAnalysis {
  const units = <T extends { span: TextSpan }>(items: T[]): T[] =>
    items.flatMap((item) => {
      const span = mapSpan(item.span);
      return span ? [{ ...item, span }] : [];
    });
  const paragraphs = units(analysis.paragraphs);
  const sentences = units(analysis.sentences);
  const paragraphIds = new Set(paragraphs.map((paragraph) => paragraph.id));
  const sentenceIds = new Set(sentences.map((sentence) => sentence.id));
  const events = units(analysis.events)
    .filter((event) =>
      (event.sentence === null || sentenceIds.has(event.sentence))
      && (event.paragraph === null || paragraphIds.has(event.paragraph)))
    .map((event) => ({ ...event, related: event.related && mapSpan(event.related) }));
  const profiles = analysis.profiles
    ? Object.fromEntries(
      Object.entries(analysis.profiles).map(([key, points]) => [
        key,
        points.filter((point) => sentenceIds.has(point.sentence)),
      ]),
    )
    : undefined;
  return {
    ...analysis,
    positions: "editor",
    paragraphs,
    sentences,
    events,
    verdicts: analysis.verdicts.filter((verdict) => sentenceIds.has(verdict.sentence)),
    states: analysis.states
      .filter((state) => paragraphIds.has(state.paragraph))
      .map((state) => relocateState(state, mapSpan, mapPosition)),
    line: analysis.line.filter((point) => sentenceIds.has(point.sentence)),
    profiles,
    expected: analysis.expected && { ...analysis.expected, position: mapPosition(analysis.expected.position) },
  };
}

function relocateState(
  state: ReaderState,
  mapSpan: SpanMap,
  mapPosition: (position: number) => number,
): ReaderState {
  return {
    ...state,
    position: mapPosition(state.position),
    open_promises: state.open_promises.map(mapSpan).filter(present),
    unresolved: state.unresolved.map(mapSpan).filter(present),
  };
}

/** Where a span lies after an edit; null once nothing is left of it. Text
 *  typed at either edge is outside it. */
export function mapSpan(span: TextSpan, changes: ChangeDesc): TextSpan | null {
  if (span.start === span.end) {
    const position = changes.mapPos(span.start, -1);
    return { start: position, end: position };
  }
  const start = changes.mapPos(span.start, 1);
  const end = changes.mapPos(span.end, -1);
  return start < end ? { start, end } : null;
}

function spanFromWire(index: CodePointIndex) {
  return (span: TextSpan): TextSpan => ({
    start: index.toUtf16(span.start),
    end: index.toUtf16(span.end),
  });
}

/** A backend answer about `doc`, in editor positions. Throws when an offset
 *  lies outside the text: the answer is then about some other text. */
export const fromWire = {
  analysis(analysis: Analysis, doc: Text): EditorAnalysis {
    const index = new CodePointIndex(doc.toString());
    return relocate(analysis, spanFromWire(index), (position) => index.toUtf16(position));
  },
  state(state: ReaderState, doc: Text): ReaderState {
    const index = new CodePointIndex(doc.toString());
    return relocateState(state, spanFromWire(index), (position) => index.toUtf16(position));
  },
  lens(spans: LensSpan[], doc: Text): LensSpan[] {
    const toEditor = spanFromWire(new CodePointIndex(doc.toString()));
    return spans.map(({ span, value }) => ({ span: toEditor(span), value }));
  },
  comparison(comparison: DraftComparison, doc: Text): DraftComparison {
    const toEditor = spanFromWire(new CodePointIndex(doc.toString()));
    return changeSpans(comparison, toEditor);
  },
};

function changeSpans(comparison: DraftComparison, map: SpanMap): DraftComparison {
  const each = (changes: VerdictChange[]) =>
    changes.map((change) => ({ ...change, span: change.span && map(change.span) }));
  return {
    draft: comparison.draft,
    appeared: each(comparison.appeared),
    cleared: each(comparison.cleared),
    changed: each(comparison.changed),
  };
}

/** The same answers after the writer has edited on. */
export const throughEdit = {
  analysis(analysis: EditorAnalysis, changes: ChangeDesc): EditorAnalysis {
    return {
      ...relocate(analysis, (span) => mapSpan(span, changes), (position) => changes.mapPos(position, -1)),
      // What comes next was guessed from the text before the edit.
      expected: null,
    };
  },
  lens(spans: LensSpan[], changes: ChangeDesc): LensSpan[] {
    return spans.flatMap(({ span, value }) => {
      const mapped = mapSpan(span, changes);
      return mapped ? [{ span: mapped, value }] : [];
    });
  },
  comparison(comparison: DraftComparison, changes: ChangeDesc): DraftComparison {
    return changeSpans(comparison, (span) => mapSpan(span, changes));
  },
};

/** The sentences an edit reached into. One whose neighbour changed, or that
 *  had text typed at its edge, reads as it did. */
export function editedSentences(sentences: SentenceUnit[], changes: ChangeDesc): number[] {
  const edited: number[] = [];
  for (const { id, span } of sentences) {
    let touched = false;
    changes.iterChangedRanges((from, to) => {
      if (from < span.end && to > span.start) touched = true;
    });
    if (touched) edited.push(id);
  }
  return edited;
}

// ── Reading an analysis ──────────────────────────────────────────────────────

/** Document-level events not anchored to one sentence or paragraph (unused notes,
 *  missed outline points). */
export function documentEvents(analysis: Analysis, showTentative: boolean): ReaderEvent[] {
  return analysis.events.filter(
    (event) =>
      event.sentence === null
      && event.paragraph === null
      && (showTentative || !event.tentative),
  );
}

/** The verdicts the writer is shown: not dismissed, and not tentative unless
 *  tentative ones are switched on. In document order. */
export function visibleVerdicts(analysis: Analysis, showTentative: boolean): Verdict[] {
  const order = new Map(analysis.sentences.map((sentence, index) => [sentence.id, index]));
  return analysis.verdicts
    .filter((verdict) => !verdict.dismissed && (showTentative || !verdict.tentative))
    .filter((verdict) => order.has(verdict.sentence))
    .sort((a, b) => order.get(a.sentence)! - order.get(b.sentence)!);
}

/** A sentence's events, the badge's own first, as its verdict orders them. */
export function eventsOfSentence(analysis: Analysis, sentence: number, showTentative: boolean): ReaderEvent[] {
  const verdict = analysis.verdicts.find((candidate) => candidate.sentence === sentence);
  const byId = new Map(analysis.events.map((event) => [event.id, event]));
  const events = verdict
    ? verdict.events.flatMap((id) => byId.get(id) ?? [])
    : analysis.events.filter((event) => event.sentence === sentence);
  return events.filter((event) => showTentative || !event.tentative);
}

/** The event a verdict's badge was given for. */
export function leadingEvent(analysis: Analysis, verdict: Verdict): ReaderEvent | null {
  return analysis.events.find((event) => event.id === verdict.events[0]) ?? null;
}

/** The very words the marks shown are about, where they are about words. */
export function pinpoints(analysis: Analysis, showTentative: boolean): { event: ReaderEvent; verdict: Verdict }[] {
  return visibleVerdicts(analysis, showTentative).flatMap((verdict) => {
    const lead = leadingEvent(analysis, verdict);
    if (!lead || !isAboutWords(lead.kind)) return [];
    return eventsOfSentence(analysis, verdict.sentence, showTentative)
      .filter((event) => isAboutWords(event.kind))
      .map((event) => ({ event, verdict }));
  });
}

/** The sentence the caret is in. At the end of one, or in the space after it
 *  on the same line, it is still that sentence. */
export function sentenceAt(analysis: Analysis, doc: Text, position: number): SentenceUnit | null {
  let found: SentenceUnit | null = null;
  for (const sentence of analysis.sentences) {
    if (sentence.span.start <= position && (!found || sentence.span.start >= found.span.start)) found = sentence;
  }
  if (!found) return null;
  if (position <= found.span.end) return found;
  return /^[^\S\n]*$/.test(doc.sliceString(found.span.end, position)) ? found : null;
}
