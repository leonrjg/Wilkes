import { describe, expect, it } from "vitest";
import type { ReaderState } from "../lib/lovm";
import { stateChanges } from "./LovmReaderState";

const state = (patch: Partial<ReaderState>): ReaderState => ({
  paragraph: 0, position: 0, thesis: null, open_promises: [], unresolved: [], unknown_terms: [], audience: null,
  ...patch,
});

describe("stateChanges", () => {
  it("says what a paragraph changed and nothing it left alone", () => {
    const before = state({ thesis: 0.2, open_promises: [{ start: 0, end: 5 }], unknown_terms: ["qubit"], audience: "experts" });
    const after = state({
      thesis: 0.75,
      open_promises: [{ start: 40, end: 50 }, { start: 60, end: 70 }],
      unresolved: [{ start: 42, end: 44 }],
      unknown_terms: ["qubit", "ansatz"],
      audience: "experts",
    });
    expect(stateChanges(before, after)).toEqual([
      "Could state your thesis: 20% to 75%",
      "Waiting for 2 more promises",
      "Got 1 promise delivered",
      "Unsure of 1 more reference",
      "Met without knowing: ansatz",
    ]);
    expect(stateChanges(after, after)).toEqual([]);
  });

  it("starts the first paragraph from nothing", () => {
    expect(stateChanges(null, state({ thesis: 0.5, audience: "beginners" }))).toEqual(["Reads as written for: beginners"]);
  });

  it("reports when the reader's inferred takeaway or tone shifts", () => {
    const before = state({ summary: "Ferries stop in winter.", tone: "direct, concrete" });
    const after = state({ summary: "Winter schedules disrupt island commuters.", tone: "formal, detached" });
    expect(stateChanges(before, after)).toEqual([
      "Takeaway: Winter schedules disrupt island commuters.",
      "Tone reads as: formal, detached",
    ]);
    expect(stateChanges(after, after)).toEqual([]);
  });
});
