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
  },
}));

import { api } from "../services";
import type { MakerPickState } from "../services/api";
import { useMakerBrowserStore } from "../stores/useBrowserStore";
import IntegrationMaker from "./IntegrationMaker";

const LISTING = "https://journal.test/latest";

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
  });

  it("turns picks in the page into a manifest read through the browser", async () => {
    const onDone = vi.fn();
    await act(async () => {
      render(<IntegrationMaker takenIds={[]} onClose={() => {}} onDone={onDone} />);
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

    fireEvent.click(screen.getByRole("button", { name: "Check and save" }));
    expect(onDone).toHaveBeenCalledTimes(1);
    const manifest: string = onDone.mock.calls[0][0];
    expect(manifest).toContain('transport = "browser"');
    expect(manifest).toContain('path = "/latest?page={page}"');
    expect(manifest).toContain('items = "ul > li"');
    expect(manifest).toContain("page_size = 20");
    expect(manifest).toContain('landing_page_url = { path = "h3 > a", attribute = "href", then = "absolute_url(@)" }');
    expect(manifest).toContain("read_all_pages_on_first_use = true");
    vi.useRealTimers();
  });

  it("says why a pick failed, and that a page that moved on took the pick with it", async () => {
    await act(async () => {
      render(<IntegrationMaker takenIds={[]} onClose={() => {}} onDone={() => {}} />);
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
    const onDone = vi.fn();
    await act(async () => {
      render(<IntegrationMaker takenIds={[]} onClose={() => {}} onDone={onDone} />);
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
    fireEvent.click(screen.getByRole("button", { name: "Check and save" }));
    expect(onDone.mock.calls[0][0]).toContain('path = "/@writer/posts"');
    vi.useRealTimers();
  });

  it("closes with its browser", async () => {
    const onClose = vi.fn();
    await act(async () => {
      render(<IntegrationMaker takenIds={[]} onClose={onClose} onDone={() => {}} />);
    });
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Close integration maker" }));
    });
    expect(onClose).toHaveBeenCalled();
    vi.useRealTimers();
  });
});
