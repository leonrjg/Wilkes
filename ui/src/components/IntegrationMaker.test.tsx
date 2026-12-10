import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../services", () => ({
  isTauri: true,
  api: {
    browserPaneShow: vi.fn(() => Promise.resolve()),
    browserPaneSetBounds: vi.fn(() => Promise.resolve()),
    browserPaneSetVisible: vi.fn(() => Promise.resolve()),
    browserPaneSetDarkFilter: vi.fn(() => Promise.resolve()),
    browserPaneClose: vi.fn(() => Promise.resolve()),
    onBrowserPanePage: vi.fn(() => Promise.resolve(() => {})),
    integrationMakerPick: vi.fn(() => Promise.resolve()),
    integrationMakerTakePick: vi.fn(),
    integrationMakerCancelPick: vi.fn(() => Promise.resolve()),
    integrationMakerPreview: vi.fn(),
    integrationMakerClearPreview: vi.fn(() => Promise.resolve()),
    customIntegrationSummary: vi.fn(),
    customIntegrationProbe: vi.fn(),
  },
}));

import { api } from "../services";
import type { MakerPickState } from "../services/api";
import { useMakerBrowserStore } from "../stores/useBrowserStore";
import IntegrationMaker from "./IntegrationMaker";

const LISTING = "https://journal.test/latest";

/** Clicks the maker's save, and lets the save it starts finish. */
async function save(label = "Save") {
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: label }));
  });
}

/** Answer the pick in progress with `state`, as the page would. */
async function answer(state: MakerPickState) {
  vi.mocked(api.integrationMakerTakePick!).mockResolvedValue(state);
  await act(async () => {
    vi.advanceTimersByTime(400);
  });
}

describe("IntegrationMaker", () => {
  beforeAll(() => {
    const style = document.createElement("style");
    style.textContent = `[class~="bg-[var(--bg-sidebar)]"] { background-color: rgb(30, 31, 34); }`;
    document.head.appendChild(style);
  });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.mocked(api.integrationMakerPreview!).mockResolvedValue({
      records: 20,
      fields: { title: { found: 20, sample: "A title" }, link: { found: 20, sample: `${LISTING}/a` } },
    });
    vi.mocked(api.customIntegrationSummary).mockImplementation(async (manifest: string) => ({
      id: /^id = "([^"]+)"/m.exec(manifest)![1],
      name: "",
      origins: [],
      capabilities: [],
      required_secrets: [],
      optional_secrets: [],
      secrets: [],
      problems: [],
    }));
  });

  it("turns picks in the page into a manifest read through the browser", async () => {
    const onSave = vi.fn(() => Promise.resolve());
    await act(async () => {
      render(<IntegrationMaker takenIds={[]} onClose={() => {}} onSave={onSave} />);
    });
    // The user opened the listing in the maker's browser.
    act(() => useMakerBrowserStore.getState().applyPageEvent({ kind: "loaded", url: LISTING }));

    fireEvent.change(screen.getByPlaceholderText("Journal: latest articles"), { target: { value: "Journal" } });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Pick Title" }));
    });
    expect(api.integrationMakerPick).toHaveBeenCalledWith("title", "Title", null);
    await answer({ status: "picked", role: "title", items: "ul > li", path: "h3", attribute: null, count: 20, found: 20 });
    expect(api.integrationMakerPreview).toHaveBeenLastCalledWith("ul > li", [{ name: "title", path: "h3", attribute: null }]);

    // A field picked later is picked inside the entries already known.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Pick Link" }));
    });
    expect(api.integrationMakerPick).toHaveBeenLastCalledWith("link", "Link", "ul > li");
    await answer({ status: "picked", role: "link", items: "ul > li", path: "h3 > a", attribute: "href" });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Pick Next page" }));
    });
    await answer({ status: "picked", role: "next", href: `${LISTING}?page=2` });
    expect(screen.getByText("Pages are numbered.")).toBeTruthy();
    fireEvent.click(screen.getByRole("checkbox"));

    await save();
    expect(onSave).toHaveBeenCalledTimes(1);
    const { id, manifest } = (onSave.mock.calls[0] as unknown as [{ id: string; manifest: string }])[0];
    expect(id).toBe("journal");
    expect(manifest).toContain('transport = "browser"');
    expect(manifest).toContain('path = "/latest?page={page}"');
    expect(manifest).toContain('items = "ul > li"');
    expect(manifest).toContain("page_size = 20");
    expect(manifest).toContain('landing_page_url = { path = "h3 > a", attribute = "href", then = "absolute_url(@)" }');
    expect(manifest).toContain("read_all_pages_on_first_use = true");
    expect(manifest).toContain(`[maker]\nlisting_url = "${LISTING}"`);
    vi.useRealTimers();
  });

  it("says why a pick failed, and that a page that moved on took the pick with it", async () => {
    await act(async () => {
      render(<IntegrationMaker takenIds={[]} onClose={() => {}} onSave={() => Promise.resolve()} />);
    });
    act(() => useMakerBrowserStore.getState().applyPageEvent({ kind: "loaded", url: LISTING }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Pick Image" }));
    });
    await answer({ status: "failed", role: "image", error: "That is not a picture." });
    expect(screen.getByText("That is not a picture.")).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Pick Title" }));
    });
    await answer({ status: "idle" });
    expect(screen.getByText(/The page changed before anything was picked/)).toBeTruthy();
    vi.useRealTimers();
  });

  it("reads the listing where the page says it is, after a tab it switched to by script", async () => {
    const onSave = vi.fn(() => Promise.resolve());
    await act(async () => {
      render(<IntegrationMaker takenIds={[]} onClose={() => {}} onSave={onSave} />);
    });
    // The pane loaded the profile; its Posts tab changed the address by script.
    act(() => useMakerBrowserStore.getState().applyPageEvent({ kind: "loaded", url: "https://substack.com/@writer" }));
    fireEvent.change(screen.getByPlaceholderText("Journal: latest articles"), { target: { value: "Writer" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Pick Title" }));
    });
    await answer({
      status: "picked",
      role: "title",
      items: "div.post",
      path: "div.title",
      attribute: null,
      page: "https://substack.com/@writer/posts",
    });
    expect(useMakerBrowserStore.getState().url).toBe("https://substack.com/@writer/posts");
    await save();
    expect((onSave.mock.calls[0] as unknown as [{ manifest: string }])[0].manifest).toContain(
      'path = "/@writer/posts"',
    );
    vi.useRealTimers();
  });

  it("closes with its browser", async () => {
    const onClose = vi.fn();
    await act(async () => {
      render(<IntegrationMaker takenIds={[]} onClose={onClose} onSave={() => Promise.resolve()} />);
    });
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Close integration maker" }));
    });
    expect(onClose).toHaveBeenCalled();
    vi.useRealTimers();
  });

  it("opens a made integration on its listing with its picks, and saves it under its id", async () => {
    const onSave = vi.fn(() => Promise.resolve());
    await act(async () => {
      render(
        <IntegrationMaker
          takenIds={["journal"]}
          editing={{
            id: "journal",
            draft: {
              name: "Journal",
              listingUrl: LISTING,
              items: "ul > li",
              fields: { title: { path: "h3", attribute: null } },
              searchTerm: "",
              paging: null,
              pageSize: null,
              readAllPagesOnFirstUse: false,
            },
          }}
          onClose={() => {}}
          onSave={onSave}
        />,
      );
    });
    expect(useMakerBrowserStore.getState().request).toEqual({ url: LISTING });
    expect(screen.getByText("Editing Journal")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Pick Title" }).textContent).toContain("Re-pick");

    // Once the listing has loaded, the picks are shown on it.
    await act(async () => {
      useMakerBrowserStore.getState().applyPageEvent({ kind: "loaded", url: LISTING });
    });
    expect(api.integrationMakerPreview).toHaveBeenLastCalledWith("ul > li", [{ name: "title", path: "h3", attribute: null }]);

    fireEvent.change(screen.getByPlaceholderText("Journal: latest articles"), { target: { value: "Renamed" } });
    await save();
    const { id, manifest } = (onSave.mock.calls[0] as unknown as [{ id: string; manifest: string }])[0];
    expect(id).toBe("journal");
    expect(manifest).toContain('id = "journal"\nname = "Renamed"');
    vi.useRealTimers();
  });

  it("checks the picks as Wilkes will read them, and says what refuses a save", async () => {
    const onSave = vi.fn(() => Promise.resolve());
    vi.mocked(api.customIntegrationProbe).mockResolvedValue({
      id: "journal",
      capability: "search",
      request_url: `${LISTING}`,
      raw_response: "",
      results: [{ id: "a", title: "A title" } as never],
      issues: [],
      unfound: [],
      ok: true,
    });
    await act(async () => {
      render(<IntegrationMaker takenIds={[]} onClose={() => {}} onSave={onSave} />);
    });
    act(() => useMakerBrowserStore.getState().applyPageEvent({ kind: "loaded", url: LISTING }));
    fireEvent.change(screen.getByPlaceholderText("Journal: latest articles"), { target: { value: "Journal" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Pick Title" }));
    });
    await answer({ status: "picked", role: "title", items: "ul > li", path: "h3", attribute: null });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Check" }));
    });
    expect(api.customIntegrationProbe).toHaveBeenCalledWith(expect.stringContaining('items = "ul > li"'), {}, "Journal");
    expect(screen.getByText("Mapped 1 record with nothing left over.")).toBeTruthy();

    vi.mocked(api.customIntegrationSummary).mockResolvedValueOnce({
      id: "",
      name: "",
      origins: [],
      capabilities: [],
      required_secrets: [],
      optional_secrets: [],
      secrets: [],
      problems: ["search.items is not a selector"],
    });
    await save();
    expect(onSave).not.toHaveBeenCalled();
    expect(screen.getByText("search.items is not a selector")).toBeTruthy();

    onSave.mockRejectedValueOnce(new Error("disk full"));
    await save();
    expect(screen.getByText("It could not be saved: disk full")).toBeTruthy();
    vi.useRealTimers();
  });
});
