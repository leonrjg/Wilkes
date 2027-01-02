import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DefinitionProgress, DefinitionsDone, ListedDefinitions } from "../lib/definitions";
import DefinitionsPanel from "./DefinitionsPanel";

const WIKIPEDIA: ListedDefinitions = {
  source: "wikipedia", name: "Wikipedia", license: "CC BY-SA 4.0", license_url: "https://cc",
  download_bytes: 1.9e9, disk_bytes: 2.9e9, held: null, fetching: false, progress: null,
};
const HELD = { fetched_at_ms: 1_767_225_600_000, entries: 7_000_000, names: 19_000_000, bytes: 2.8e9 };

let listed: ListedDefinitions;
let progress: (progress: DefinitionProgress) => void;
let done: (done: DefinitionsDone) => void;
const api = {
  definitionsStatus: vi.fn(() => Promise.resolve([listed])),
  definitionsFetch: vi.fn(() => Promise.resolve()),
  definitionsCancel: vi.fn(() => Promise.resolve()),
  definitionsRemove: vi.fn(() => Promise.resolve()),
  onDefinitionsProgress: vi.fn((handler: typeof progress) => { progress = handler; return Promise.resolve(() => {}); }),
  onDefinitionsDone: vi.fn((handler: typeof done) => { done = handler; return Promise.resolve(() => {}); }),
};
const changed = vi.fn();
const show = async () => {
  render(<DefinitionsPanel api={api as any} onChanged={changed} />);
  await screen.findByText("Wikipedia");
};

describe("DefinitionsPanel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    listed = WIKIPEDIA;
  });

  it("says what a download takes before it is started, and follows it", async () => {
    await show();
    expect(screen.getByText(/Downloads about 1\.9 GB and keeps 2\.9 GB/)).toBeInTheDocument();
    listed = { ...WIKIPEDIA, fetching: true };
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Download Wikipedia" })); });
    expect(api.definitionsFetch).toHaveBeenCalledWith("wikipedia");
    act(() => progress({ source: "wikipedia", stage: "entries", done: 43, total: 86 }));
    expect(screen.getByText(/Downloading articles, 50%/)).toBeInTheDocument();

    listed = { ...WIKIPEDIA, held: HELD };
    await act(async () => done({ source: "wikipedia", error: null, cancelled: false }));
    expect(screen.getByText(/articles, 2\.8 GB/)).toBeInTheDocument();
    expect(changed).toHaveBeenCalled();
  });

  it("finds a download that was already under way, and stops it without calling that a failure", async () => {
    listed = { ...WIKIPEDIA, fetching: true, progress: { source: "wikipedia", stage: "names", done: 1, total: 4 } };
    await show();
    expect(screen.getByText(/Downloading other names, 25%/)).toBeInTheDocument();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Stop downloading Wikipedia" })); });
    expect(api.definitionsCancel).toHaveBeenCalledWith("wikipedia");
    expect(screen.getByText(/Stopping…/)).toBeInTheDocument();
    listed = WIKIPEDIA;
    await act(async () => done({ source: "wikipedia", error: "cancelled", cancelled: true }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Download Wikipedia" })).toBeEnabled();
  });

  it("shows why a download failed", async () => {
    await show();
    await act(async () => done({ source: "wikipedia", error: "HTTP 503", cancelled: false }));
    expect(screen.getByRole("alert")).toHaveTextContent("HTTP 503");
  });

  it("removes on the second click", async () => {
    listed = { ...WIKIPEDIA, held: HELD };
    await show();
    fireEvent.click(screen.getByRole("button", { name: "Remove Wikipedia" }));
    expect(api.definitionsRemove).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Confirm removing Wikipedia" })); });
    expect(api.definitionsRemove).toHaveBeenCalledWith("wikipedia");
  });
});
