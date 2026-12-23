import { fireEvent, render, screen } from "@testing-library/react";
import { Text } from "@codemirror/state";
import { describe, expect, it, vi } from "vitest";

vi.unmock("@codemirror/state");

import { analysisOf } from "../test/lovm";
import type { EditorAnalysis } from "../lib/lovm/analysis";
import LovmLine from "./LovmLine";

const SENTENCES = ["One.", "Two.", "Three.", "Four.", "Five."];
const doc = Text.of([SENTENCES.join(" ")]);
const analysis = {
  ...analysisOf(SENTENCES.join(" "), SENTENCES, { 1: { badge: "stumble" }, 2: { badge: "turning_point", tentative: true } }),
  positions: "editor",
} as EditorAnalysis;

function mount(current: number | null = 1) {
  const handlers = { onHover: vi.fn(), onGoTo: vi.fn(), onExplain: vi.fn() };
  render(<LovmLine analysis={analysis} doc={doc} verdicts={analysis.verdicts} current={current} {...handlers} />);
  const line = screen.getByRole("slider", { name: "Reader's line across the document" });
  line.getBoundingClientRect = () => ({ left: 0, width: 400 }) as DOMRect;
  return { line, ...handlers };
}

describe("LovmLine", () => {
  it("has a point for each mark and the caret, and says where the caret's sentence stands", () => {
    const { line } = mount();
    expect(line.querySelectorAll("[data-sentence]")).toHaveLength(2);
    expect(line).toHaveAttribute("aria-valuenow", "2");
    expect(line).toHaveAttribute("aria-valuetext", "Sentence 2 of 5 · Stumble · losing the thread");
    expect(screen.queryByTestId("lovm-line-readout")).not.toBeInTheDocument();
  });

  it("picks out the sentence pointed at, and goes to one clicked", () => {
    const { line, onHover, onGoTo, onExplain } = mount();
    fireEvent.pointerMove(line, { clientX: 205 });
    expect(onHover).toHaveBeenLastCalledWith(2);
    const readout = screen.getByTestId("lovm-line-readout");
    expect(readout).toHaveTextContent("Three.");
    expect(readout).toHaveTextContent("Sentence 3 of 5");
    expect(readout).toHaveTextContent("Turning point");
    fireEvent.click(line);
    expect(onGoTo).toHaveBeenCalledWith(2);
    fireEvent.doubleClick(line);
    expect(onExplain).toHaveBeenCalledWith(2);
    fireEvent.pointerLeave(line);
    expect(onHover).toHaveBeenLastCalledWith(null);
    expect(screen.queryByTestId("lovm-line-readout")).not.toBeInTheDocument();
  });

  it("is moved along and opened from the keyboard", () => {
    const { line, onGoTo, onExplain } = mount();
    for (const key of ["ArrowRight", "ArrowLeft", "End", "Home", "PageUp", "PageDown"]) fireEvent.keyDown(line, { key });
    expect(onGoTo.mock.calls.flat()).toEqual([2, 0, 4, 0, 4, 0]);
    fireEvent.keyDown(line, { key: "Enter" });
    expect(onExplain).toHaveBeenCalledWith(1);
  });

  it("says so when the caret is in none of them", () => {
    expect(mount(null).line).toHaveAttribute("aria-valuetext", "The caret is outside the sentences read");
  });

  it("shows continuous signal profiles when one is selected", () => {
    const withProfiles = {
      ...analysis,
      profiles: {
        surprise: SENTENCES.map((_, id) => ({ sentence: id, value: id === 1 ? -0.7 : 0.6 })),
      },
    } as EditorAnalysis;
    const handlers = { onHover: vi.fn(), onGoTo: vi.fn(), onExplain: vi.fn() };
    render(
      <LovmLine
        analysis={withProfiles}
        doc={doc}
        verdicts={withProfiles.verdicts}
        current={1}
        profile="surprise"
        {...handlers}
      />,
    );
    const line = screen.getByRole("slider", { name: "Reader's line across the document" });
    expect(line).toHaveAttribute("aria-valuetext", "Sentence 2 of 5 · Stumble · predictable");
  });
});
