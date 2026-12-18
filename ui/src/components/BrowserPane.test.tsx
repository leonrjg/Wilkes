import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../services", () => ({
  isTauri: true,
  api: {
    browserPaneShow: vi.fn(() => Promise.resolve()),
    browserPaneSetBounds: vi.fn(() => Promise.resolve()),
    browserPaneSetVisible: vi.fn(() => Promise.resolve()),
    browserPaneSetDarkFilter: vi.fn(() => Promise.resolve()),
    browserPaneSetZoom: vi.fn(() => Promise.resolve()),
    browserPaneStep: vi.fn(() => Promise.resolve()),
    browserPaneClearData: vi.fn(() => Promise.resolve()),
    browserPaneSavePage: vi.fn(() => Promise.resolve()),
    browserPaneFind: vi.fn(() => Promise.resolve({ found: true, matches: null })),
    browserPaneEndFind: vi.fn(() => Promise.resolve()),
    browserPaneClose: vi.fn(() => Promise.resolve()),
    onBrowserPanePage: vi.fn(() => Promise.resolve(() => {})),
    openPath: vi.fn(() => Promise.resolve()),
  },
}));
vi.mock("../lib/utils/dialog", () => ({ confirmDialog: vi.fn(() => Promise.resolve(true)) }));

import { api } from "../services";
import { steppedZoom, useAgentBrowserStore, useBrowserStore } from "../stores/useBrowserStore";
import { useSettingsStore } from "../stores/useSettingsStore";
import type { Settings } from "../lib/types";
import BrowserPane, { addressFrom, addressParts, zoomFactor } from "./BrowserPane";

describe("BrowserPane", () => {
  beforeAll(() => {
    // The colour the app's own stylesheet gives the pane.
    const style = document.createElement("style");
    style.textContent = `[class~="bg-[var(--bg-sidebar)]"] { background-color: rgb(30, 31, 34); }`;
    document.head.appendChild(style);
  });

  beforeEach(() => {
    vi.clearAllMocks();
    useBrowserStore.setState({
      paneOpen: true,
      request: null,
      url: null,
      title: null,
      loading: false,
      holdCount: 0,
      held: false,
      darkenLightPages: true,
      zoom: "fit",
      finding: false,
      findRequests: 0,
      hoveredLink: null,
    });
    useSettingsStore.setState({ colorScheme: "light", settings: { dark_mode_inversion: 80 } as Settings });
  });

  it("inverts light pages in dark mode at the reader's strength, until switched off", async () => {
    useSettingsStore.setState({ colorScheme: "dark" });
    await act(async () => {
      render(<BrowserPane />);
    });
    expect(api.browserPaneSetDarkFilter).toHaveBeenLastCalledWith(
      "user",
      "invert(0.8) hue-rotate(180deg) brightness(1.1)",
    );
    await act(async () => {
      fireEvent.click(screen.getByLabelText("Darken light pages"));
    });
    expect(api.browserPaneSetDarkFilter).toHaveBeenLastCalledWith("user", null);
  });

  it("dims light pages instead when the reader dims its own", async () => {
    useSettingsStore.setState({
      colorScheme: "dark",
      settings: { dark_mode_reading: "Dim", dark_mode_dimming: 40 } as Settings,
    });
    await act(async () => {
      render(<BrowserPane />);
    });
    expect(api.browserPaneSetDarkFilter).toHaveBeenLastCalledWith("user", "brightness(0.6)");
  });

  it("does not darken in light mode", async () => {
    await act(async () => {
      render(<BrowserPane />);
    });
    expect(api.browserPaneSetDarkFilter).toHaveBeenLastCalledWith("user", null);
    expect(screen.queryByLabelText("Darken light pages")).toBeNull();
  });

  it("opens the requested address over its stage, in the colour behind it", async () => {
    useBrowserStore.setState({ request: { url: "https://example.org/" } });
    await act(async () => {
      render(<BrowserPane />);
    });
    expect(api.browserPaneShow).toHaveBeenCalledWith(
      "user",
      "https://example.org/",
      expect.objectContaining({ x: expect.any(Number), width: expect.any(Number) }),
      [30, 31, 34],
    );
  });

  it("opens the find strip for Cmd/Ctrl+F in the pane, and ends the find on Escape", async () => {
    useBrowserStore.setState({ request: { url: "https://example.org/" }, url: "https://example.org/" });
    await act(async () => {
      render(<BrowserPane />);
    });
    expect(screen.queryByLabelText("Find in page")).toBeNull();
    await act(async () => {
      useBrowserStore.getState().applyPageEvent({ kind: "find_requested" });
    });
    const input = screen.getByLabelText("Find in page");
    expect(input).toHaveFocus();
    await act(async () => {
      fireEvent.keyDown(input, { key: "Escape" });
    });
    expect(screen.queryByLabelText("Find in page")).toBeNull();
    expect(api.browserPaneEndFind).toHaveBeenCalled();
  });

  it("shows the link under the pointer below the page", async () => {
    await act(async () => {
      render(<BrowserPane />);
    });
    const line = screen.getByLabelText("Link under the pointer");
    expect(line).toBeEmptyDOMElement();
    await act(async () => {
      useBrowserStore.getState().applyPageEvent({ kind: "hover", url: "https://example.org/paper.pdf" });
    });
    expect(line).toHaveTextContent("https://example.org/paper.pdf");
  });

  it("navigates to what is typed in the address bar", async () => {
    await act(async () => {
      render(<BrowserPane />);
    });
    const address = screen.getByLabelText("Address");
    fireEvent.change(address, { target: { value: "arxiv.org" } });
    await act(async () => {
      fireEvent.submit(address.closest("form")!);
    });
    expect(api.browserPaneShow).toHaveBeenCalledWith("user", "https://arxiv.org", expect.anything(), expect.anything());
  });

  it("shows the address as its site and the rest, and the whole of it while typing", async () => {
    const page = "https://www.example.org/papers/1?x=2";
    useBrowserStore.setState({ request: { url: page }, url: page });
    await act(async () => {
      render(<BrowserPane />);
    });
    const address = screen.getByLabelText("Address");
    expect(address).toHaveValue(page);
    expect(screen.getByText("example.org")).toBeInTheDocument();
    expect(screen.getByText("/papers/1?x=2")).toBeInTheDocument();
    await act(async () => {
      fireEvent.focus(address);
    });
    expect(screen.queryByText("example.org")).toBeNull();
  });

  it("puts the page's address back on Escape", async () => {
    const page = "https://example.org/a";
    useBrowserStore.setState({ request: { url: page }, url: page });
    await act(async () => {
      render(<BrowserPane />);
    });
    const address = screen.getByLabelText("Address");
    await act(async () => {
      fireEvent.focus(address);
      fireEvent.change(address, { target: { value: "something else" } });
      fireEvent.keyDown(address, { key: "Escape" });
    });
    expect(address).toHaveValue(page);
  });

  it("opens the sign-ins strip from the bar", async () => {
    useBrowserStore.setState({ request: { url: "https://example.org/" }, url: "https://example.org/" });
    await act(async () => {
      render(<BrowserPane />);
    });
    const button = screen.getByLabelText("Sign-ins and site data");
    expect(button).toHaveAttribute("aria-pressed", "false");
    await act(async () => {
      fireEvent.click(button);
    });
    expect(button).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText("Clear cookies and site data")).toBeInTheDocument();
  });

  it("steps aside while the page holds the pointer or a modal is open, once the webview exists", async () => {
    useBrowserStore.setState({ request: { url: "https://example.org/" } });
    await act(async () => {
      render(<BrowserPane />);
    });
    let release!: () => void;
    await act(async () => {
      release = useBrowserStore.getState().acquireHold();
    });
    expect(api.browserPaneSetVisible).toHaveBeenLastCalledWith("user", false);
    await act(async () => {
      release();
    });
    expect(api.browserPaneSetVisible).toHaveBeenLastCalledWith("user", true);
  });

  it("keeps the integration maker's browser visible while docked panes are held", async () => {
    const { useMakerBrowserStore } = await import("../stores/useBrowserStore");
    useMakerBrowserStore.setState({ paneOpen: true, request: { url: "https://example.org/" } });
    await act(async () => {
      render(<BrowserPane kind="maker" />);
    });
    let release!: () => void;
    await act(async () => {
      release = useBrowserStore.getState().acquireHold();
    });
    expect(api.browserPaneSetVisible).not.toHaveBeenCalledWith("maker", false);
    await act(async () => {
      release();
    });
  });

  it("immediately hides a docked webview that finishes initializing while already held", async () => {
    const release = useBrowserStore.getState().acquireHold();
    useBrowserStore.setState({ request: { url: "https://example.org/" } });
    await act(async () => {
      render(<BrowserPane />);
    });
    expect(api.browserPaneSetVisible).toHaveBeenCalledWith("user", false);
    release();
  });

  it("shows the agent's webview where the agent left it, and only hides it on close", async () => {
    useAgentBrowserStore.setState({ paneOpen: true, request: null, url: null });
    let view: ReturnType<typeof render>;
    await act(async () => {
      view = render(<BrowserPane kind="agent" />);
    });
    // Nothing opened yet: no webview to show, and the pane says what it is for.
    expect(api.browserPaneShow).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Agent browser")).toBeInTheDocument();
    expect(screen.getByText(/Pages an agent opens show here/)).toBeInTheDocument();
    await act(async () => {
      useAgentBrowserStore.getState().applyPageEvent({ kind: "loaded", url: "https://dl.acm.org/doi/pdf/1" });
    });
    expect(api.browserPaneShow).toHaveBeenCalledWith(
      "agent",
      null,
      expect.objectContaining({ width: expect.any(Number) }),
      expect.anything(),
    );
    view!.unmount();
    expect(api.browserPaneClose).toHaveBeenCalledWith("agent");
  });

  it("closes its webview when the pane closes", async () => {
    let view: ReturnType<typeof render>;
    await act(async () => {
      view = render(<BrowserPane />);
    });
    view!.unmount();
    expect(api.browserPaneClose).toHaveBeenCalled();
  });

  it("saves what it is showing to the library", async () => {
    useBrowserStore.setState({ request: { url: "https://arxiv.org/pdf/1706.03762" }, url: "https://arxiv.org/pdf/1706.03762" });
    await act(async () => {
      render(<BrowserPane />);
    });
    fireEvent.click(screen.getByLabelText("Save to library"));
    expect(api.browserPaneSavePage).toHaveBeenCalled();
  });

  it("fits a full-size page into the pane by default, and switches to actual size and zooms", async () => {
    const measure = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
      { x: 0, y: 0, left: 0, top: 0, width: 640, height: 480, right: 640, bottom: 480, toJSON: () => ({}) } as DOMRect,
    );
    useBrowserStore.setState({ request: { url: "https://example.org/" }, url: "https://example.org/" });
    await act(async () => {
      render(<BrowserPane />);
    });
    // A browser window's 1280 pixels, in a pane half as wide.
    expect(api.browserPaneSetZoom).toHaveBeenLastCalledWith("user", 0.5);
    const chip = screen.getByLabelText("Page zoom");
    expect(chip.textContent).toBe("Fit");
    expect(screen.queryByRole("group", { name: "Zoom" })).toBeNull();
    fireEvent.click(chip);
    expect(chip.getAttribute("aria-expanded")).toBe("true");
    const fit = screen.getByRole("button", { name: "Fit width" });
    expect(fit.getAttribute("aria-pressed")).toBe("true");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Actual size" }));
    });
    expect(api.browserPaneSetZoom).toHaveBeenLastCalledWith("user", 1);
    expect(chip.textContent).toBe("100%");
    expect(fit.getAttribute("aria-pressed")).toBe("false");
    await act(async () => {
      fireEvent.click(screen.getByLabelText("Zoom in"));
    });
    expect(api.browserPaneSetZoom).toHaveBeenLastCalledWith("user", 1.1);
    await act(async () => {
      fireEvent.click(fit);
    });
    expect(api.browserPaneSetZoom).toHaveBeenLastCalledWith("user", 0.5);
    await act(async () => {
      fireEvent.click(screen.getByLabelText("Zoom out"));
    });
    // Out from where fitting left it.
    expect(api.browserPaneSetZoom).toHaveBeenLastCalledWith("user", 0.33);
    fireEvent.click(screen.getByLabelText("Close zoom"));
    expect(screen.queryByRole("group", { name: "Zoom" })).toBeNull();
    measure.mockRestore();
  });

  it("fits a browser window's width, never above a page's own size or below the least zoom", () => {
    expect(zoomFactor("fit", 640)).toBe(0.5);
    expect(zoomFactor("fit", 2000)).toBe(1);
    expect(zoomFactor("fit", 100)).toBe(0.25);
    expect(zoomFactor("fit", 0)).toBeNull();
    expect(zoomFactor(1.25, 640)).toBe(1.25);
  });

  it("steps the zoom through a browser's steps, staying put at either end", () => {
    expect(steppedZoom(1, "in")).toBe(1.1);
    expect(steppedZoom(1, "out")).toBe(0.9);
    expect(steppedZoom(0.42, "in")).toBe(0.5);
    expect(steppedZoom(0.42, "out")).toBe(0.33);
    expect(steppedZoom(3, "in")).toBe(3);
    expect(steppedZoom(0.25, "out")).toBe(0.25);
  });

  it("splits a web address into its site and the rest", () => {
    expect(addressParts("https://www.sciencedirect.com/science/article/1?via=x#s2")).toEqual({
      secure: true,
      site: "sciencedirect.com",
      rest: "/science/article/1?via=x#s2",
    });
    expect(addressParts("http://localhost:5173/")).toEqual({ secure: false, site: "localhost:5173", rest: "" });
    expect(addressParts("about:blank")).toBeNull();
    expect(addressParts("arxiv")).toBeNull();
  });

  it("reads a bare host as its https site", () => {
    expect(addressFrom(" example.org/a ")).toBe("https://example.org/a");
    expect(addressFrom("http://example.org")).toBe("http://example.org");
    expect(addressFrom("en.wikipedia.org/wiki/EDSAC?x=1#y")).toBe("https://en.wikipedia.org/wiki/EDSAC?x=1#y");
    expect(addressFrom("localhost:5173")).toBe("https://localhost:5173");
    expect(addressFrom("192.168.0.1:8080/a")).toBe("https://192.168.0.1:8080/a");
    expect(addressFrom("münchen.de")).toBe("https://münchen.de");
  });

  it("searches Google for anything that is not a host", () => {
    const search = (q: string) => `https://www.google.com/search?q=${encodeURIComponent(q)}`;
    expect(addressFrom("attention is all you need")).toBe(search("attention is all you need"));
    expect(addressFrom("transformers")).toBe(search("transformers"));
    expect(addressFrom("1706.03762")).toBe(search("1706.03762"));
    expect(addressFrom("3.14")).toBe(search("3.14"));
    expect(addressFrom("define:entropy")).toBe(search("define:entropy"));
    expect(addressFrom("c++ & rust?")).toBe(search("c++ & rust?"));
  });
});
