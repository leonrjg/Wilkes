import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Defined, Sense, TermPlace } from "../lib/definitions";

const { api } = vi.hoisted(() => ({
  api: { definitionsOf: vi.fn(), define: vi.fn(), defineCancel: vi.fn(), openPath: vi.fn() },
}));
vi.mock("../services", () => ({ isTauri: false, api }));

import Definition from "./Definition";

const PLACE: TermPlace = { kind: "draft", path: "/w/draft.md" };

function sense(title: string, extra: Partial<Sense> = {}): Sense {
  return {
    source: "wikipedia", source_name: "Wikipedia", license: "CC BY-SA 4.0", license_url: "https://cc",
    name: title.toLowerCase(), title, description: `${title} in short`, text: `${title} at length.`,
    section: null, url: `https://en.wikipedia.org/wiki/${title}`, ...extra,
  };
}

function defined(extra: Partial<Defined>): Defined {
  return { held: true, senses: [], choice: null, undecided: null, ...extra };
}

/** Answers a lookup: the meanings first, then which of them it is. */
const answers = (found: Defined) => {
  api.definitionsOf.mockResolvedValue({ ...found, choice: null, undecided: null });
  api.define.mockResolvedValue(found);
};

const show = (onOpenSettings?: () => void) =>
  render(<Definition term="recall" place={PLACE} onOpenSettings={onOpenSettings} />);

describe("Definition", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    api.defineCancel.mockResolvedValue(undefined);
  });

  it("shows the meaning that was picked, with its source, and the others when asked", async () => {
    answers(defined({
      senses: [sense("Memory"), sense("Precision")],
      choice: { kind: "sense", index: 1, chance: 0.9 },
    }));
    show();
    expect(await screen.findByText("Precision at length.")).toBeInTheDocument();
    expect(screen.queryByText(/Memory/)).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "CC BY-SA 4.0" })).toHaveAttribute("href", "https://cc");
    expect(api.define).toHaveBeenCalledWith("recall", PLACE);

    fireEvent.click(screen.getByRole("button", { name: "1 other meaning" }));
    fireEvent.click(screen.getByRole("button", { name: /^Memory/ }));
    expect(screen.getByText("Memory at length.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Precision/ })).toBeInTheDocument();
  });

  it("lists the meanings while the model is still picking one", async () => {
    const found = defined({ senses: [sense("Memory"), sense("Precision")], choice: { kind: "sense", index: 1, chance: 0.9 } });
    answers(found);
    let picked!: (found: Defined) => void;
    api.define.mockReturnValue(new Promise((resolve) => { picked = resolve; }));
    show();
    expect(await screen.findByText("Picking the one meant here…")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Memory/ })).toBeInTheDocument();
    picked(found);
    expect(await screen.findByText("Precision at length.")).toBeInTheDocument();
    expect(screen.queryByText("Picking the one meant here…")).not.toBeInTheDocument();
  });

  it("puts no meaning forward when none was picked", async () => {
    answers(defined({
      senses: [sense("Memory"), sense("Precision")],
      undecided: { kind: "no_model" },
    }));
    show();
    expect(await screen.findByText(/It can mean any of these/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Memory/ })).toBeInTheDocument();
    expect(screen.queryByText("Memory at length.")).not.toBeInTheDocument();
  });

  it("does not show a lone meaning as the right one when the model says it is not", async () => {
    answers(defined({
      senses: [sense("Distillation")],
      choice: { kind: "neither", nearest: 0 },
    }));
    show();
    expect(await screen.findByText("This may not be what it means here.")).toBeInTheDocument();
    expect(screen.queryByText("Distillation at length.")).not.toBeInTheDocument();
  });

  it("puts the nearest meaning first when none is clearly right", async () => {
    answers(defined({ senses: [sense("Memory"), sense("Precision")], choice: { kind: "neither", nearest: 1 } }));
    show();
    expect(await screen.findByText(/The first is the nearest/)).toBeInTheDocument();
    expect(screen.getAllByRole("listitem")[0]).toHaveTextContent("Precision");
    expect(screen.queryByText("Precision at length.")).not.toBeInTheDocument();
  });

  it("says when the text is about something wider than the term", async () => {
    answers(defined({
      senses: [sense("Decision tree learning", { name: "gini impurity", section: "sec3" })],
      choice: { kind: "sense", index: 0, chance: 0.9 },
    }));
    show();
    expect(await screen.findByText("gini impurity")).toBeInTheDocument();
    expect(screen.getByText(/Covered in the article “Decision tree learning”/)).toBeInTheDocument();
  });

  it("tells nothing found from nothing to look in, and leads to the download", async () => {
    answers(defined({}));
    const first = show();
    expect(await screen.findByText("No definition of “recall” was found.")).toBeInTheDocument();
    first.unmount();

    const openSettings = vi.fn();
    answers(defined({ held: false }));
    show(openSettings);
    fireEvent.click(await screen.findByRole("button", { name: "Download definitions…" }));
    expect(openSettings).toHaveBeenCalled();
  });

  it("withdraws the lookup when it is put away, and shows one that failed", async () => {
    api.definitionsOf.mockRejectedValue(new Error("the disk is gone"));
    const { unmount } = show();
    expect(await screen.findByText("the disk is gone")).toBeInTheDocument();
    unmount();
    await waitFor(() => expect(api.defineCancel).toHaveBeenCalledTimes(1));
  });
});
