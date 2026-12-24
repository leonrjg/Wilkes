import type { Badge, Cadence, DecisionAbout, EventKind, LensAvailability, ReaderEngine, ReaderEvent, Tier } from "../lovm";

/** Whether a verdict is something to keep, to look at, to fix, or only to know. */
export type Tone = "good" | "caution" | "problem" | "neutral";

/** How each badge reads: the mark beside the sentence, its name, and what it
 *  says happened to the reader. */
export const BADGES: Record<Badge, { symbol: string; label: string; meaning: string; tone: Tone }> = {
  book: { symbol: "≡", label: "Book", meaning: "Anyone would have written this run of words.", tone: "neutral" },
  stumble: { symbol: "?", label: "Stumble", meaning: "The reader tripped here.", tone: "caution" },
  off_thesis: { symbol: "⊘", label: "Off-thesis", meaning: "The reader cannot tell what this has to do with the thesis.", tone: "problem" },
  tangent: { symbol: "↪", label: "Tangent", meaning: "The piece wanders here.", tone: "caution" },
  break_here: { symbol: "¶", label: "Break here", meaning: "The reader expected a new paragraph here.", tone: "caution" },
  said_already: { symbol: "↺", label: "Said already", meaning: "The reader has read this before, further up.", tone: "caution" },
  filler: { symbol: "≈", label: "Filler", meaning: "This restates the sentence before it.", tone: "caution" },
  voice_shift: { symbol: "♪", label: "Voice shift", meaning: "This does not sound like the rest.", tone: "caution" },
  unsound: { symbol: "✗", label: "Doesn't hold", meaning: "This does not seem to hold, or to follow from what comes before.", tone: "problem" },
  decision: { symbol: "◇", label: "Decision", meaning: "A question you have asked of your drafts came out this way.", tone: "caution" },
  turning_point: { symbol: "◆", label: "Turning point", meaning: "Here the reader works out what the piece is about.", tone: "good" },
};

export const EVENTS: Record<EventKind, string> = {
  predictable_run: "Anyone would have written this",
  surprisal_spike: "Unexpected words",
  thesis_drift: "This is far from the thesis",
  flow_break: "The transition here is rough",
  missing_break: "A paragraph break is expected here",
  redundancy: "The reader has read this already",
  filler: "This restates the sentence before it",
  voice_shift: "This does not sound like the rest",
  unsound: "This does not seem to hold, or to follow from what comes before",
  unused_note: "A note is not used",
  thesis_jump: "Here the reader works out your thesis",
  ending_off_topic: "The ending leaves the opening's subject",
  ending_disagrees: "The ending disagrees with the thesis",
  decided: "A question you have asked of your drafts came out this way",
};

export const TIERS: Record<Tier, { label: string; meaning: string }> = {
  established: { label: "Established", meaning: "Trusted on its own." },
  tentative: { label: "Tentative", meaning: "Right often enough to show. Its marks are outlined, and can be hidden." },
  corroborating: { label: "Corroborating", meaning: "Only strengthens or weakens what another signal found." },
  uninformative: { label: "Uninformative", meaning: "Did no better than chance on these models, so it is not used." },
};

export const CADENCES: Record<Cadence, string> = {
  keystroke: "as you type",
  pause: "when you pause",
  idle: "when idle or on request",
};

export const READER_ENGINES: Record<ReaderEngine, { label: string; blurb: string }> = {
  transformers: { label: "Transformers", blurb: "Reads models at full precision, on any machine." },
  mlx: {
    label: "MLX",
    blurb: "Reads quantised models on Apple silicon, in less memory.",
  },
};

/** What keeps a lens from being chosen. */
export const LENS_OBSTACLES: Record<LensAvailability, string | null> = {
  ready: null,
  unsupported: "Not with this reader",
};

/** The kinds that point at words rather than at a whole sentence or
 *  paragraph, and what is said of those words. */
const ABOUT_WORDS: Partial<Record<EventKind, (words: string) => string>> = {
  surprisal_spike: (words) => `The reader did not expect ${words}`,
};

export const isAboutWords = (kind: EventKind): boolean => kind in ABOUT_WORDS;

/** What happened to the reader, with the words it happened at: the first thing
 *  a writer is told. `words` is the text of the event's own span. */
export function findingOf(event: Pick<ReaderEvent, "kind" | "decision">, words: string): string {
  if (event.decision) return event.decision.title;
  return ABOUT_WORDS[event.kind]?.(`“${words.trim()}”`) ?? EVENTS[event.kind];
}

export function detailOf({ detail }: Pick<ReaderEvent, "detail">): string | null {
  if (!detail) return null;
  return detail.charAt(0).toUpperCase() + detail.slice(1);
}

/** The reasons a mark is most often wrong, for dismissing it without typing. */
export const DISMISS_REASONS = ["I meant it", "My readers will follow", "The reader is wrong"];

/** What a badge is announced as. */
export function badgeLabel(badge: Badge, marks: { tentative: boolean; provisional: boolean }): string {
  const notes = [marks.tentative && "tentative", marks.provisional && "may still resolve"].filter(Boolean);
  return notes.length > 0 ? `${BADGES[badge].label} (${notes.join(", ")})` : BADGES[badge].label;
}

/** What a decision can be made about. */
export const DECISION_ABOUT: Record<DecisionAbout, { label: string; hint: string }> = {
  sentence: { label: "Each sentence", hint: "The model is given the paragraph it is in and the one before." },
  paragraph: { label: "Each paragraph", hint: "The model is given the one before as well." },
  draft: { label: "The whole draft", hint: "Asked once. The draft has to be short enough to be read at once." },
  outline: { label: "Each outline point", hint: "From the draft's brief. The model is given the draft." },
  term: { label: "Each term to explain", hint: "From the draft's brief. The model is given the draft." },
  library: { label: "Each sentence, with your library", hint: "The lines of your library nearest to the sentence, one extract at a time." },
  correction: {
    label: "What the reasoning checker finds wrong, with your library",
    hint: "What it says of each sentence it doubts, and the lines of your library nearest to that.",
  },
};

/** The continuous signal profiles the line across the piece can show. */
export const LINE_PROFILES: Record<string, { label: string; high: string; low: string }> = {
  surprise: { label: "Surprise", high: "surprising", low: "predictable" },
};
