import type { ByteRange, SourceOrigin } from "./types";

// They mirror `crates/core/src/definitions` and
// `crates/api/src/context/definitions.rs`.

export type DefinitionStage = "entries" | "names" | "finishing";

export interface DefinitionProgress {
  source: string;
  stage: DefinitionStage;
  done: number;
  total: number;
}

/** A reference work terms can be looked up in, and what is held of it. */
export interface ListedDefinitions {
  source: string;
  name: string;
  license: string;
  license_url: string;
  /** About what fetching it downloads, and what it keeps. */
  download_bytes: number;
  disk_bytes: number;
  held: { fetched_at_ms: number; entries: number; names: number; bytes: number } | null;
  fetching: boolean;
  progress: DefinitionProgress | null;
}

export interface DefinitionsDone {
  source: string;
  error: string | null;
  cancelled: boolean;
}

/** Where a term was met, which is what its meaning is chosen by. */
export type TermPlace =
  | { kind: "document"; path: string; origin: SourceOrigin; text_range?: ByteRange }
  | { kind: "draft"; path: string };

export interface Sense {
  source: string;
  source_name: string;
  license: string;
  license_url: string;
  /** The name it was found by, which may be narrower than the term. */
  name: string;
  title: string;
  description: string | null;
  text: string;
  /** The part of the entry that is about the term. `text` is then about
   *  something wider. */
  section: string | null;
  url: string;
}

export type SenseChoice =
  | { kind: "sense"; index: number; chance: number }
  /** `nearest` came before the others, and did not seem right either. */
  | { kind: "neither"; nearest: number | null };

export type Undecided =
  | { kind: "no_model" }
  | { kind: "model_loading" }
  | { kind: "failed"; error: string };

export interface Defined {
  held: boolean;
  senses: Sense[];
  /** Null when there are no senses, or `undecided` says why. */
  choice: SenseChoice | null;
  undecided: Undecided | null;
}

/** The most a name can take in Wikipedia, in bytes. What is longer is a
 *  passage, and no term. */
const LONGEST_NAME = 255;

export function isTerm(text: string): boolean {
  const trimmed = text.trim();
  return trimmed !== "" && new TextEncoder().encode(trimmed).length <= LONGEST_NAME;
}
