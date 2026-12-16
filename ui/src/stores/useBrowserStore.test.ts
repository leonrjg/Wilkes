import { beforeEach, describe, expect, it } from "vitest";
import { agentBrowserInUse, browserStoreFor, useAgentBrowserStore, useBrowserStore } from "./useBrowserStore";

describe("useBrowserStore", () => {
  beforeEach(() => {
    useBrowserStore.setState({
      paneOpen: false,
      request: null,
      url: null,
      title: null,
      loading: false,
      holdCount: 0,
      held: false,
    });
  });

  it("asks again for an address followed twice", () => {
    const { show } = useBrowserStore.getState();
    show("https://example.org/");
    const first = useBrowserStore.getState().request;
    show("https://example.org/");
    expect(useBrowserStore.getState().request).not.toBe(first);
  });

  it("reopens where the page was when the pane closed", () => {
    const store = useBrowserStore.getState();
    store.show("https://example.org/");
    store.applyPageEvent({ kind: "loaded", url: "https://example.org/next" });
    store.closePane();
    store.togglePane();
    expect(useBrowserStore.getState()).toMatchObject({
      paneOpen: true,
      request: { url: "https://example.org/next" },
    });
  });

  it("opens empty when nothing has been shown", () => {
    useBrowserStore.getState().togglePane();
    expect(useBrowserStore.getState()).toMatchObject({ paneOpen: true, request: null });
  });

  it("follows the page's loading, address and title", () => {
    const { applyPageEvent } = useBrowserStore.getState();
    applyPageEvent({ kind: "loading", url: "https://example.org/a" });
    expect(useBrowserStore.getState()).toMatchObject({ url: "https://example.org/a", loading: true });
    applyPageEvent({ kind: "title", title: "A" });
    applyPageEvent({ kind: "loaded", url: "https://example.org/b" });
    expect(useBrowserStore.getState()).toMatchObject({
      url: "https://example.org/b",
      title: "A",
      loading: false,
    });
  });
});

describe("useBrowserStore downloads", () => {
  beforeEach(() => {
    useBrowserStore.setState({ downloads: [] });
  });

  it("follows a download from saving to saved, newest first", () => {
    const { applyPageEvent } = useBrowserStore.getState();
    applyPageEvent({ kind: "download_started", url: "https://x.org/a.epub", name: "a.epub" });
    applyPageEvent({ kind: "download_started", url: "https://x.org/b.zip", name: "b.zip" });
    applyPageEvent({ kind: "download_finished", url: "https://x.org/a.epub", name: "a.epub", path: "/lib/a.epub", success: true });
    expect(useBrowserStore.getState().downloads).toEqual([
      { url: "https://x.org/a.epub", name: "a.epub", path: "/lib/a.epub", state: "saved" },
      { url: "https://x.org/b.zip", name: "b.zip", path: null, state: "saving" },
    ]);
  });

  it("keeps a refused download's reason, named after its address", () => {
    useBrowserStore.getState().applyPageEvent({
      kind: "download_refused",
      url: "https://x.org/files/report.pdf?token=1",
      reason: "No library folder is open to save it in",
    });
    expect(useBrowserStore.getState().downloads[0]).toMatchObject({
      name: "report.pdf",
      state: "refused",
      reason: "No library folder is open to save it in",
    });
  });

  it("clears", () => {
    useBrowserStore.getState().applyPageEvent({ kind: "download_started", url: "u", name: "n" });
    useBrowserStore.getState().clearDownloads();
    expect(useBrowserStore.getState().downloads).toEqual([]);
  });
});

describe("useBrowserStore find", () => {
  beforeEach(() => {
    useBrowserStore.setState({ paneOpen: true, finding: false, findRequests: 0 });
  });

  it("opens the find strip for Cmd/Ctrl+F, counting each ask", () => {
    const { applyPageEvent } = useBrowserStore.getState();
    applyPageEvent({ kind: "find_requested" });
    applyPageEvent({ kind: "find_requested" });
    expect(useBrowserStore.getState()).toMatchObject({ finding: true, findRequests: 2 });
  });

  it("closes the strip with the pane", () => {
    useBrowserStore.getState().applyPageEvent({ kind: "find_requested" });
    useBrowserStore.getState().closePane();
    expect(useBrowserStore.getState().finding).toBe(false);
  });
});

describe("useBrowserStore hovered link", () => {
  beforeEach(() => {
    useBrowserStore.setState({ paneOpen: true, hoveredLink: null });
  });

  it("follows the link under the pointer, and forgets it on the next page", () => {
    const { applyPageEvent } = useBrowserStore.getState();
    applyPageEvent({ kind: "hover", url: "https://example.org/paper.pdf" });
    expect(useBrowserStore.getState().hoveredLink).toBe("https://example.org/paper.pdf");
    applyPageEvent({ kind: "hover", url: null });
    expect(useBrowserStore.getState().hoveredLink).toBeNull();
    applyPageEvent({ kind: "hover", url: "https://example.org/a" });
    applyPageEvent({ kind: "loading", url: "https://example.org/a" });
    expect(useBrowserStore.getState().hoveredLink).toBeNull();
  });
});

describe("the agent's browser store", () => {
  it("is its own: the agent's page is not the user's", () => {
    useBrowserStore.setState({ url: null, paneOpen: false });
    useAgentBrowserStore.setState({ url: null, paneOpen: false });
    useAgentBrowserStore.getState().applyPageEvent({ kind: "loaded", url: "https://dl.acm.org/doi/x" });
    useAgentBrowserStore.getState().togglePane();
    expect(useAgentBrowserStore.getState()).toMatchObject({ url: "https://dl.acm.org/doi/x", paneOpen: true });
    expect(useBrowserStore.getState()).toMatchObject({ url: null, paneOpen: false });
    expect(browserStoreFor("agent")).toBe(useAgentBrowserStore);
    expect(browserStoreFor("user")).toBe(useBrowserStore);
  });
});

describe("whether the agent's browser is in use", () => {
  it("is offered once an agent has opened something, and while it browses", () => {
    useAgentBrowserStore.setState({ url: null, busy: false, paneOpen: false });
    expect(agentBrowserInUse(useAgentBrowserStore.getState())).toBe(false);

    useAgentBrowserStore.getState().applyPageEvent({ kind: "busy", busy: true });
    expect(useAgentBrowserStore.getState().busy).toBe(true);
    expect(agentBrowserInUse(useAgentBrowserStore.getState())).toBe(true);

    useAgentBrowserStore.getState().applyPageEvent({ kind: "loaded", url: "https://dl.acm.org/doi/pdf/1" });
    useAgentBrowserStore.getState().applyPageEvent({ kind: "busy", busy: false });
    // Done browsing, but what it left there is still for the user to see.
    expect(useAgentBrowserStore.getState().busy).toBe(false);
    expect(agentBrowserInUse(useAgentBrowserStore.getState())).toBe(true);
  });
});

describe("useBrowserStore hold reference counting", () => {
  beforeEach(() => {
    useBrowserStore.setState({ holdCount: 0, held: false });
  });

  it("stays held until every acquired hold is released and ignores duplicate releases", () => {
    const releaseA = useBrowserStore.getState().acquireHold();
    expect(useBrowserStore.getState()).toMatchObject({ holdCount: 1, held: true });

    const releaseB = useBrowserStore.getState().acquireHold();
    expect(useBrowserStore.getState()).toMatchObject({ holdCount: 2, held: true });

    releaseA();
    releaseA(); // idempotent
    expect(useBrowserStore.getState()).toMatchObject({ holdCount: 1, held: true });

    releaseB();
    expect(useBrowserStore.getState()).toMatchObject({ holdCount: 0, held: false });
  });
});

