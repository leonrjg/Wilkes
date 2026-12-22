/**
 * The wire types of LOVM, the look-over-my-shoulder editor assistant
 * (docs/lovm.md). They mirror `crates/core/src/lovm/types.rs` and
 * `crates/core/src/read/mod.rs`; change both together.
 *
 * Every offset is in Unicode code points into the text the session was last
 * given, not UTF-16 units: convert at the editor's edge.
 */

export interface TextSpan {
  start: number;
  end: number;
}

// ── Reader role ──────────────────────────────────────────────────────────────

/** "mlx" reads quantised models on Apple silicon; "transformers" provides every
 *  operation, everywhere. */
export type ReaderEngine = "transformers" | "mlx";

export type ReaderOperation =
  | "token_logprobs"
  | "continuations"
  | "hidden_states"
  | "attention"
  | "attribution"
  | "prefix_reuse";

/** What a model on an engine provides, known without loading it. */
export interface ReaderCapability {
  engine: ReaderEngine;
  model_id: string;
  display_name: string;
  description: string;
  operations: ReaderOperation[];
  layers: number;
  attention_layers: number[];
  context_length: number;
  is_cached: boolean;
  is_default: boolean;
  is_recommended: boolean;
  size_bytes: number | null;
  /** Memory the model occupies once loaded, at its stored precision. Null when
   *  nothing has established it. */
  resident_bytes: number | null;
}

/** What the machine that reads can read with, this one or another. */
export interface ReaderCatalogue {
  /** The engines that run there. */
  engines: ReaderEngine[];
  /** The memory it has, to show a model's size beside. */
  memory_bytes: number;
  /** The models of every one of those engines. */
  models: ReaderCapability[];
  /** The models that check a text step by step, on every one of them too. */
  verifiers: ReaderCapability[];
  /** The models that say why a sentence does not hold. */
  explainers: ReaderCapability[];
  /** The feature dictionaries whose files are there, by id. */
  dictionaries: string[];
}

export interface ReaderSettings {
  enabled: boolean;
  engine: ReaderEngine;
  model: string | null;
  device: string | null;
}

// ── Inputs from the writer ───────────────────────────────────────────────────

export interface Brief {
  thesis: string;
  audience: string;
  tone: string;
  outline: string[];
  notes: string[];
}

/** An embedding model, as `SemanticSettings.selected` names one. */
export interface StyleEmbedder {
  engine: "SBERT" | "Candle" | "Fastembed";
  model: string;
  dimension: number;
}

/** A model beside the reader that checks a draft step by step, or explains
 *  what that finds. */
export interface Verifier {
  engine: ReaderEngine;
  model: string;
}

export interface LovmSettings {
  /** Read drafts while they are edited. */
  enabled: boolean;
  /** Show events whose only support is tentative. */
  show_tentative: boolean;
  style_embedder: StyleEmbedder | null;
  /** The second reader slot. Runs on the reader's engine. */
  verifier: Verifier | null;
  /** The model that says why a sentence the verifier doubts does not hold. */
  explainer: Verifier | null;
  /** The feature dictionary in use, by id. */
  dictionary: string | null;
  /** The writer's earlier documents. */
  baseline: string[];
}

// ── Analysis ─────────────────────────────────────────────────────────────────

export type Cadence = "keystroke" | "pause" | "idle";
export type SignalUnit = "token" | "sentence" | "paragraph" | "pair" | "document";
export type Tier = "established" | "tentative" | "corroborating" | "uninformative";

export type EventKind =
  | "predictable_run"
  | "surprisal_spike"
  | "ambiguous_reference"
  | "promise_opened"
  | "promise_delivered"
  | "promise_dangling"
  | "thesis_drift"
  | "flow_break"
  | "unused_paragraph"
  | "unprepared_paragraph"
  | "missing_break"
  | "unexpected_break"
  | "wrong_link"
  | "missing_link"
  | "against_thesis"
  | "redundancy"
  | "filler"
  | "hedged"
  | "tone_mismatch"
  | "voice_shift"
  | "doubt"
  | "unsound"
  | "uncovered_claim"
  | "unused_note"
  | "missed_outline"
  | "depended_on"
  | "thesis_jump"
  | "ending_off_topic"
  | "ending_disagrees";

export type Badge =
  | "book"
  | "stumble"
  | "sets_up"
  | "pays_off"
  | "dangling"
  | "off_thesis"
  | "tangent"
  | "unprepared"
  | "against_thesis"
  | "break_here"
  | "early_break"
  | "wrong_link"
  | "missing_link"
  | "said_already"
  | "filler"
  | "hedged"
  | "tone_mismatch"
  | "voice_shift"
  | "hanging_claim"
  | "unsound"
  | "great"
  | "brilliant"
  | "turning_point";

/** How a measurement came about. */
export type SignalSource =
  | "embedder"
  | "style_embedder"
  | "probabilities"
  | "continuations"
  | "states"
  | "features"
  | "attention"
  | "attribution"
  | "generator"
  | "verifier";

/** One signal's part in an event. */
export interface Support {
  signal: string;
  /** Two signals of one source share whatever is wrong with it, so agreement
   *  is counted by source. */
  source: SignalSource;
  /** Whether it bears the event out. One that was consulted and does not is
   *  listed too. */
  agrees: boolean;
  tier: Tier;
  score: number;
  /** 0 to 1: where the score falls among the document's own. */
  rank: number;
  /** Standard deviations from the writer's usual, when there is a baseline. */
  baseline: number | null;
}

export interface ReaderEvent {
  id: string;
  kind: EventKind;
  span: TextSpan;
  sentence: number | null;
  paragraph: number | null;
  tentative: boolean;
  /** Later text can still resolve it. */
  provisional: boolean;
  /** 0 to 1. Agreement between independent sources raises it. */
  strength: number;
  support: Support[];
  /** The other end of it: the passage repeated, the promise delivered. */
  related: TextSpan | null;
  /** The term, the note, the top alternatives: what the kind alone cannot say. */
  detail: string | null;
}

export interface SentenceUnit {
  /** Survives edits elsewhere in the document. */
  id: number;
  paragraph: number;
  span: TextSpan;
}

export interface ParagraphUnit {
  id: number;
  span: TextSpan;
}

export interface Dismissal {
  badge: Badge;
  reason: string;
}

export interface Verdict {
  sentence: number;
  badge: Badge;
  tentative: boolean;
  provisional: boolean;
  /** Every event of the sentence; the badge's own come first. */
  events: string[];
  dismissed: Dismissal | null;
}

/** What the reader holds at the end of a paragraph. */
export interface ReaderState {
  paragraph: number;
  position: number;
  /** 0 to 1: how well the reader could state the thesis here. */
  thesis: number | null;
  /** What the reader thinks the point of the piece is by here, in one line. */
  summary?: string | null;
  open_promises: TextSpan[];
  unresolved: TextSpan[];
  /** The audience the text reads as written for. */
  audience: string | null;
  /** The tone the text reads as across fitted axes. */
  tone?: string | null;
}

export interface LinePoint {
  sentence: number;
  /** -1 (lost) to 1 (following and interested). */
  value: number;
}

export interface Expected {
  position: number;
  text: string;
}

/** Everything the session knows about one version of the text. */
export interface Analysis {
  path: string;
  /** The `revision` of the edit this describes. */
  revision: number;
  paragraphs: ParagraphUnit[];
  sentences: SentenceUnit[];
  events: ReaderEvent[];
  verdicts: Verdict[];
  states: ReaderState[];
  line: LinePoint[];
  /** Real continuous signal profiles over the draft, keyed by profile id. */
  profiles?: Record<string, LinePoint[]>;
  /** The reader's inferred one-sentence takeaway of the whole draft. */
  inferred_thesis?: string | null;
  expected: Expected | null;
  /** Event ids, against the analysis sent before this one. */
  established: string[];
  revised: string[];
  withdrawn: string[];
  /** Cadences still working on this revision. */
  running: Cadence[];
  /** Signals that failed on this revision, and why. */
  failures: { signal: string; message: string }[];
  /** What each lens can do with the models in use. */
  lenses: {
    predictability: LensAvailability;
    /** By the id of the tone axis. */
    tone: Record<string, LensAvailability>;
    dependency: LensAvailability;
  };
}

/** `unmeasured` works once the signals have been measured on the reader;
 *  `unsupported` does not with this reader at all. */
export type LensAvailability = "ready" | "unmeasured" | "unsupported";

export type Lens =
  | { kind: "predictability" }
  | { kind: "tone"; axis: string }
  /** What a chosen sentence depends on. */
  | { kind: "dependency"; sentence: number };

export interface LensSpan {
  span: TextSpan;
  /** 0 to 1, within the document. */
  value: number;
}

export interface Draft {
  id: string;
  name: string;
  saved_at: string;
}

export interface VerdictChange {
  sentence: number;
  /** In the current text; null when the sentence is gone. */
  span: TextSpan | null;
  text: string;
  before: Badge | null;
  after: Badge | null;
}

export interface DraftComparison {
  draft: Draft;
  appeared: VerdictChange[];
  cleared: VerdictChange[];
  changed: VerdictChange[];
}

export interface OpenedSession {
  brief: Brief;
  drafts: Draft[];
  /** Null until the first pass over the text ends. */
  analysis: Analysis | null;
}

// ── Configuration, validation and dictionaries ───────────────────────────────

export interface LovmStatus {
  reader: boolean;
  embedder: boolean;
  style_embedder: boolean;
  generator: boolean;
  verifier: boolean;
}

export interface SignalStatus {
  id: string;
  claim: string;
  unit: SignalUnit;
  cadence: Cadence;
  available: boolean;
  /** What it needs and this configuration lacks, worded for a person. */
  missing: string[];
  /** "ranked_first" is a share of documents, "auc" an area under the curve. */
  metric: "ranked_first" | "auc";
  score: number | null;
  lower_bound: number | null;
  documents: number;
  tier: Tier | null;
}

export interface SignalReport {
  /** Names the embedder, style embedder, reader and dictionary measured. */
  configuration: string;
  reference_version: number;
  /** The tiers are for this configuration and reference-set version. */
  current: boolean;
  signals: SignalStatus[];
}

export interface ValidationProgress {
  phase: "readouts" | "features" | "baseline" | "signals" | "done" | "cancelled" | "failed";
  /** The signal, readout or document being worked on. */
  item: string | null;
  done: number;
  total: number;
  error: string | null;
}

export interface DictionaryStatus {
  id: string;
  display_name: string;
  /** The reader it was trained on. */
  reader: string;
  repository: string;
  license: string;
  width: number;
  sparsity: number;
  layers_covered: number[];
  /** The layers Wilkes downloads. */
  layers: number[];
  size_bytes: number;
  installed: boolean;
  /** Share of hidden-state variance it reconstructs on the installed reader. */
  fit: number | null;
}
