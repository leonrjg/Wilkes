import type { Analysis, Badge, EventKind, ReaderEvent, SignalStatus, Verdict } from "../lib/lovm";

const codePoints = (text: string) => Array.from(text).length;

export interface FlaggedSentence {
  badge: Badge;
  kind?: EventKind;
  tentative?: boolean;
  provisional?: boolean;
  event?: Partial<ReaderEvent>;
}

/** An analysis as the backend sends it: `sentences` are found in `text` in
 *  order and spanned in code points, the nth with id n, every one in
 *  paragraph 0, flagged where `flags` says so. */
export function analysisOf(
  text: string,
  sentences: string[],
  flags: Record<number, FlaggedSentence> = {},
  patch: Partial<Analysis> = {},
): Analysis {
  let from = 0;
  const units = sentences.map((sentence, id) => {
    const at = text.indexOf(sentence, from);
    if (at < 0) throw new Error(`"${sentence}" is not in the text`);
    from = at + sentence.length;
    const start = codePoints(text.slice(0, at));
    return { id, paragraph: 0, span: { start, end: start + codePoints(sentence) } };
  });
  const events: ReaderEvent[] = [];
  const verdicts: Verdict[] = [];
  for (const [key, flag] of Object.entries(flags)) {
    const id = Number(key);
    const event: ReaderEvent = {
      id: `event-${id}`,
      kind: flag.kind ?? "surprisal_spike",
      span: units[id].span,
      sentence: id,
      paragraph: 0,
      tentative: flag.tentative ?? false,
      provisional: flag.provisional ?? false,
      strength: 0.8,
      support: [{ signal: "spike", source: "probabilities", agrees: true, tier: "established", score: 0.91, rank: 0.97, baseline: 2.14 }],
      related: null,
      detail: null,
      decision: null,
      ...flag.event,
    };
    events.push(event);
    verdicts.push({
      sentence: id,
      badge: flag.badge,
      decision: event.decision?.id ?? null,
      tentative: event.tentative,
      provisional: event.provisional,
      events: [event.id],
      dismissed: null,
    });
  }
  return {
    path: "/library/draft.md",
    revision: 0,
    paragraphs: [{ id: 0, span: { start: 0, end: codePoints(text) } }],
    sentences: units,
    events,
    verdicts,
    states: [],
    line: units.map(({ id }) => ({ sentence: id, value: id % 2 === 0 ? 0.6 : -0.4 })),
    profiles: {},
    inferred_thesis: null,
    expected: null,
    established: [],
    revised: [],
    withdrawn: [],
    running: [],
    failures: [],
    lenses: {
      predictability: "ready",
      tone: { hedging: "ready", concreteness: "ready", formality: "ready", warmth: "ready" },
      dependency: "ready",
    },
    ...patch,
  };
}

export function signalOf(patch: Partial<SignalStatus> = {}): SignalStatus {
  return {
    id: "spike",
    claim: "This token is a stumble",
    unit: "token",
    cadence: "keystroke",
    available: true,
    missing: [],
    metric: "ranked_first",
    score: 0.94,
    lower_bound: 0.91,
    documents: 40,
    tier: "established",
    ...patch,
  };
}
