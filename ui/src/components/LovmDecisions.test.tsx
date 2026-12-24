import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Decision, ListedDecision, TriedDecision } from "../lib/lovm";
import LovmDecisions from "./LovmDecisions";

const decision = (patch: Partial<Decision> = {}): Decision => ({
  id: "source", name: "Needs a source", about: "sentence", note: false, enabled: true,
  questions: [{ ask: "Does it?", answers: [{ name: "Yes", meaning: "", marks: true }, { name: "No", meaning: "", marks: false }] }],
  ...patch,
});
const SHIPPED = decision();
const MINE = decision({ id: "mine", name: "Mine", enabled: false });

describe("LovmDecisions", () => {
  const api = {} as any;
  const onChange = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    onChange.mockResolvedValue(undefined);
    const listed: ListedDecision[] = [{ decision: SHIPPED, shipped: SHIPPED }, { decision: MINE, shipped: null }];
    Object.assign(api, {
      lovmDecisions: vi.fn().mockResolvedValue(listed),
      lovmCheckDecision: vi.fn().mockResolvedValue(undefined),
      lovmTryDecision: vi.fn(),
      lovmCancelTry: vi.fn().mockResolvedValue(undefined),
    });
  });

  const mount = async (own: Decision[] = [MINE], draft: string | null = "/w/draft.md") => {
    const result = render(<LovmDecisions api={api} own={own} revision="1" draft={draft} onChange={onChange} />);
    await act(async () => {});
    return result;
  };
  const press = (name: string | RegExp) => act(async () => fireEvent.click(screen.getByRole("button", { name })));
  const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

  it("keeps only what differs from what Wilkes comes with", async () => {
    await mount();
    await act(async () => fireEvent.click(screen.getByRole("checkbox", { name: "Needs a source" })));
    expect(onChange).toHaveBeenLastCalledWith([MINE, { ...SHIPPED, enabled: false }]);
    await press("Delete Mine");
    expect(onChange).toHaveBeenLastCalledWith([]);
    expect(screen.queryByRole("button", { name: "Delete Needs a source" })).not.toBeInTheDocument();
    // Switched off is not changed.
    expect(screen.queryByRole("button", { name: "Reset Needs a source" })).not.toBeInTheDocument();
  });

  it("puts a changed one back to how it came", async () => {
    const changed = decision({ name: "Cite this" });
    api.lovmDecisions.mockResolvedValue([{ decision: changed, shipped: SHIPPED }]);
    await mount([changed]);
    await press("Reset Cite this");
    expect(onChange).toHaveBeenCalledWith([]);
  });

  it("adds one with two questions, once the backend finds it can be asked", async () => {
    await mount([]);
    await press("New decision");
    type("Name of the mark", "Two things");
    fireEvent.change(screen.getByLabelText(/^Asked about/), { target: { value: "paragraph" } });
    type("Question", "First?");
    await press("Add a second question");
    type("Question 2", "Second?");
    const second = within(screen.getByRole("group", { name: "Answers to question 2" }));
    fireEvent.change(second.getByLabelText("What answer 2 means"), { target: { value: "It does not" } });
    api.lovmCheckDecision.mockRejectedValueOnce(new Error("A question is empty"));
    await press("Save");
    expect(screen.getByText("A question is empty")).toBeInTheDocument();
    expect(onChange).not.toHaveBeenCalled();
    await press("Save");
    const [[saved]] = onChange.mock.calls[0];
    expect(saved).toMatchObject({ name: "Two things", about: "paragraph", enabled: true });
    expect(saved.questions.map(({ ask }: { ask: string }) => ask)).toEqual(["First?", "Second?"]);
    expect(saved.questions[1].answers[1]).toEqual({ name: "No", meaning: "It does not", marks: false });
    expect(screen.queryByRole("form", { name: "New decision" })).not.toBeInTheDocument();
  });

  it("tries one on the open draft, and shows what it would mark first", async () => {
    const tried = (text: string, marks: boolean): TriedDecision => ({
      text, decided: { subject: null, marks, answer: marks ? "Yes" : "No", chance: 0.9, page: null,
        answered: [{ ask: "Does it?", chances: [["Yes", marks ? 0.9 : 0.1], ["No", marks ? 0.1 : 0.9]] }] },
    });
    api.lovmTryDecision.mockResolvedValue([tried("Plain.", false), tried("Wu found it.", true)]);
    await mount();
    await press("Edit Mine");
    await press("Try it on draft.md");
    expect(api.lovmTryDecision).toHaveBeenCalledWith("/w/draft.md", MINE);
    expect(screen.getByRole("status")).toHaveTextContent("Would mark 1 of the first 2");
    const shown = within(screen.getByRole("region", { name: "Tried" })).getAllByText(/Plain|Wu/);
    expect(shown.map((line) => line.textContent)).toEqual(["Wu found it.", "Plain."]);
    // What it came to is not what it would come to now.
    type("Question", "Does it not?");
    expect(screen.queryByRole("region", { name: "Tried" })).not.toBeInTheDocument();
  });

  it("stops a try when it is edited or left, and does not show what comes of it", async () => {
    let answer!: (tried: TriedDecision[]) => void;
    api.lovmTryDecision.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    await mount();
    await press("Edit Mine");
    await press("Try it on draft.md");
    type("Question", "Else?");
    expect(api.lovmCancelTry).toHaveBeenCalledTimes(1);
    await act(async () => answer([]));
    expect(screen.queryByRole("region", { name: "Tried" })).not.toBeInTheDocument();
    await press("Try it on draft.md");
    await press("Cancel");
    expect(api.lovmCancelTry).toHaveBeenCalledTimes(2);
  });

  it("says what trying takes when there is nothing to try it on", async () => {
    await mount([MINE], null);
    await press("Edit Mine");
    expect(screen.getByRole("button", { name: "Try it" })).toBeDisabled();
    expect(screen.getByText(/have a decision model ready and a draft open/)).toBeInTheDocument();
  });
});
