import type { Badge, Cadence, EventKind, LensAvailability, ReaderEngine, ReaderOperation, Tier } from "../lovm";

/** Whether a verdict is something to keep, to look at, to fix, or only to know. */
export type Tone = "good" | "caution" | "problem" | "neutral";

/** How each badge reads: the mark beside the sentence, its name, and what it
 *  says happened to the reader. */
export const BADGES: Record<Badge, { symbol: string; label: string; meaning: string; tone: Tone }> = {
  book: { symbol: "≡", label: "Book", meaning: "Anyone would have written this run of words.", tone: "neutral" },
  stumble: { symbol: "?", label: "Stumble", meaning: "The reader tripped here.", tone: "caution" },
  sets_up: { symbol: "↗", label: "Sets up", meaning: "The reader now expects something from you.", tone: "neutral" },
  pays_off: { symbol: "✓", label: "Pays off", meaning: "This delivers something promised earlier.", tone: "good" },
  dangling: { symbol: "…", label: "Dangling", meaning: "This promise is still open when the conclusion starts.", tone: "problem" },
  off_thesis: { symbol: "⊘", label: "Off-thesis", meaning: "The reader cannot tell what this has to do with the thesis.", tone: "problem" },
  tangent: { symbol: "↪", label: "Tangent", meaning: "The piece wanders here.", tone: "caution" },
  said_already: { symbol: "↺", label: "Said already", meaning: "The reader has read this before, further up.", tone: "caution" },
  filler: { symbol: "≈", label: "Filler", meaning: "This restates the sentence before it.", tone: "caution" },
  hedged: { symbol: "~", label: "Hedged", meaning: "The claim backs away from itself.", tone: "caution" },
  voice_shift: { symbol: "♪", label: "Voice shift", meaning: "This does not sound like the rest.", tone: "caution" },
  hanging_claim: { symbol: "?!", label: "Hanging claim", meaning: "The reader doubts this, and nothing nearby supports it.", tone: "problem" },
  great: { symbol: "!", label: "Great", meaning: "Unexpected, and later text rests on it.", tone: "good" },
  brilliant: { symbol: "!!", label: "Brilliant", meaning: "Very unexpected, and much of the piece rests on it.", tone: "good" },
  turning_point: { symbol: "◆", label: "Turning point", meaning: "Here the reader works out what the piece is about.", tone: "good" },
};

export const EVENTS: Record<EventKind, string> = {
  predictable_run: "Predictable run",
  surprisal_spike: "Unexpected word",
  ambiguous_reference: "Unclear what this refers to",
  unfamiliar_term: "Unfamiliar term",
  promise_opened: "Promise opened",
  promise_delivered: "Promise delivered",
  promise_dangling: "Promise never delivered",
  thesis_drift: "Far from the thesis",
  flow_break: "Rough transition",
  unused_paragraph: "Nothing later rests on this",
  redundancy: "Repeats an earlier passage",
  filler: "Restates the sentence before",
  hedged: "Hedged",
  voice_shift: "Different voice",
  doubt: "Doubtful claim",
  uncovered_claim: "Nothing in the library covers this claim",
  unused_note: "A note is not used",
  depended_on: "Later text rests on this",
  thesis_jump: "The thesis becomes clear",
  ending_off_topic: "The ending leaves the opening's subject",
  ending_disagrees: "The ending disagrees with the thesis",
};

export const TIERS: Record<Tier, { label: string; meaning: string }> = {
  established: { label: "Established", meaning: "Raises a badge on its own." },
  tentative: { label: "Tentative", meaning: "Raises a badge marked tentative." },
  corroborating: { label: "Corroborating", meaning: "Only strengthens or weakens what another signal raised." },
  uninformative: { label: "Uninformative", meaning: "Not used." },
};

export const CADENCES: Record<Cadence, string> = {
  keystroke: "as you type",
  pause: "when you pause",
  idle: "when idle or on request",
};

export const READER_ENGINES: Record<ReaderEngine, { label: string; blurb: string }> = {
  transformers: { label: "Transformers", blurb: "Provides everything, on any machine." },
  mlx: {
    label: "MLX",
    blurb: "Reads quantised models on Apple silicon, in less memory. It has no attention or input attribution, so some signals stay unavailable.",
  },
};

export const OPERATIONS: Record<ReaderOperation, string> = {
  token_logprobs: "word predictability",
  continuations: "scoring continuations",
  hidden_states: "hidden states",
  attention: "attention",
  attribution: "attribution",
  prefix_reuse: "fast re-reading",
};

/** A lens in the menu, with what keeps it from being chosen. */
export function lensLabel(label: string, availability: LensAvailability): string {
  if (availability === "unmeasured") return `${label} (measure the signals in Settings first)`;
  if (availability === "unsupported") return `${label} (not with this reader)`;
  return label;
}

/** What a badge is announced as. */
export function badgeLabel(badge: Badge, marks: { tentative: boolean; provisional: boolean }): string {
  const notes = [marks.tentative && "tentative", marks.provisional && "may still resolve"].filter(Boolean);
  return notes.length > 0 ? `${BADGES[badge].label} (${notes.join(", ")})` : BADGES[badge].label;
}

/** The tone lenses. The contract names an axis by a plain string and lists
 *  none; these are the axes `crates/core/src/lovm/reference/contrast_pairs.json`
 *  defines, so one added there is added here. */
export const TONE_AXES: { axis: string; label: string }[] = [
  { axis: "hedging", label: "Hedging" },
  { axis: "concreteness", label: "Concreteness" },
  { axis: "formality", label: "Formality" },
  { axis: "warmth", label: "Warmth" },
];
