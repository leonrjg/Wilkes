import { describe, expect, it } from "vitest";
import type { ReaderState } from "../lib/lovm";
import { stateChanges } from "./LovmReaderState";

const state = (patch: Partial<ReaderState>): ReaderState => ({
  paragraph: 0, position: 0,
  ...patch,
});

describe("stateChanges", () => {
  it("reports when the reader's inferred takeaway shifts", () => {
    const before = state({ summary: "Ferries stop in winter." });
    const after = state({ summary: "Winter schedules disrupt island commuters." });
    expect(stateChanges(before, after)).toEqual([
      "Takeaway: Winter schedules disrupt island commuters.",
    ]);
    expect(stateChanges(after, after)).toEqual([]);
    expect(stateChanges(null, before)).toEqual(["Takeaway: Ferries stop in winter."]);
  });
});
