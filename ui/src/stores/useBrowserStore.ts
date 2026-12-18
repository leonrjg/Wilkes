import { useEffect } from "react";
import { create } from "zustand";
import { api } from "../services";
import type { BrowserPageEvent, BrowserPaneKind } from "../services/api";

/** A download from the pane, which goes into the library root. */
export interface BrowserDownload {
  url: string;
  name: string;
  path: string | null;
  state: "saving" | "saved" | "failed" | "refused";
  reason?: string;
}

/** How big the pane shows pages: `"fit"` lays them out at a browser window's
 *  width and scales that into the pane, so a page looks as it does full size;
 *  a number is a zoom the user chose, 1 being a page's own size, where a page
 *  wider than the pane scrolls sideways. */
export type BrowserZoom = "fit" | number;

/** The zooms the pane steps through, as a browser's do. */
export const ZOOM_STEPS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3];

/** The zoom a step in or out of `current` lands on, or `current` at either end. */
export function steppedZoom(current: number, direction: "in" | "out"): number {
  const next =
    direction === "in"
      ? ZOOM_STEPS.find((step) => step > current + 0.005)
      : [...ZOOM_STEPS].reverse().find((step) => step < current - 0.005);
  return next ?? current;
}

/** An address the app asked the pane to show. A new object per request, so
 *  following the same link twice navigates twice. */
export interface BrowserRequest {
  url: string;
}

interface BrowserStore {
  paneOpen: boolean;
  request: BrowserRequest | null;
  /** What the page in the pane reports: its address, title and whether it is
   *  still loading. Kept after the pane closes, so reopening it returns there. */
  url: string | null;
  title: string | null;
  loading: boolean;
  /** A drag or modal in the page is active, and the docked native panes must
   *  step aside for it to keep the pointer and stay visible above the webview.
   *  The window's, so held in the user's store and read from there by every
   *  docked pane. Reference-counted so overlapping holds do not release early. */
  holdCount: number;
  held: boolean;
  /** In dark mode, darken pages that come out light, as the reader darkens its
   *  own. On by default; the pane's own switch, for a page the lightness check
   *  misjudges. */
  darkenLightPages: boolean;
  /** How big pages show: fitted to the pane by default. */
  zoom: BrowserZoom;
  /** This session's downloads, newest first, until cleared. */
  downloads: BrowserDownload[];
  /** The link the pointer is over in the page, for the pane's status line. */
  hoveredLink: string | null;
  /** The find strip is open. */
  finding: boolean;
  /** An agent is fetching or reading in the pane. The agent's pane only. */
  busy: boolean;
  /** How many times Cmd/Ctrl+F has asked for the strip, so asking again while
   *  it is open puts the keyboard back in it. */
  findRequests: number;
  show: (url: string) => void;
  togglePane: () => void;
  closePane: () => void;
  applyPageEvent: (event: BrowserPageEvent) => void;
  /** Acquire a hold that hides docked native browser panes until the returned
   *  release callback is called (idempotent). */
  acquireHold: () => () => void;
  toggleDarkening: () => void;
  setZoom: (zoom: BrowserZoom) => void;
  clearDownloads: () => void;
  closeFind: () => void;
}

/** The download for `url` replaced by `next`, or `next` added first. */
function withDownload(downloads: BrowserDownload[], next: BrowserDownload): BrowserDownload[] {
  const rest = downloads.filter((d) => d.url !== next.url);
  return [next, ...rest];
}

const createBrowserStore = () => create<BrowserStore>((set, get) => ({
  paneOpen: false,
  request: null,
  url: null,
  title: null,
  loading: false,
  holdCount: 0,
  held: false,
  darkenLightPages: true,
  zoom: "fit",
  downloads: [],
  hoveredLink: null,
  finding: false,
  findRequests: 0,
  busy: false,
  show: (url) => set({ paneOpen: true, request: { url } }),
  togglePane: () => {
    const { paneOpen, url } = get();
    if (paneOpen) set({ paneOpen: false });
    else set({ paneOpen: true, request: url ? { url } : null });
  },
  closePane: () => set({ paneOpen: false, loading: false, finding: false, hoveredLink: null }),
  applyPageEvent: (event) => {
    switch (event.kind) {
      case "loading":
        set({ url: event.url, loading: true, hoveredLink: null });
        break;
      case "loaded":
        set({ url: event.url, loading: false });
        break;
      case "title":
        set({ title: event.title });
        break;
      case "download_started":
        set((state) => ({
          downloads: withDownload(state.downloads, { url: event.url, name: event.name, path: null, state: "saving" }),
        }));
        break;
      case "download_finished":
        set((state) => ({
          downloads: withDownload(state.downloads, {
            url: event.url,
            name: event.name,
            path: event.path,
            state: event.success ? "saved" : "failed",
          }),
        }));
        break;
      case "download_refused":
        set((state) => ({
          downloads: withDownload(state.downloads, {
            url: event.url,
            name: event.url.split(/[?#]/)[0].split("/").filter(Boolean).pop() ?? event.url,
            path: null,
            state: "refused",
            reason: event.reason,
          }),
        }));
        break;
      case "hover":
        set({ hoveredLink: event.url });
        break;
      case "busy":
        set({ busy: event.busy });
        break;
      case "find_requested":
        set((state) => ({ finding: true, findRequests: state.findRequests + 1 }));
        break;
    }
  },
  acquireHold: () => {
    set((state) => {
      const holdCount = state.holdCount + 1;
      return { holdCount, held: true };
    });
    let released = false;
    return () => {
      if (released) return;
      released = true;
      set((state) => {
        const holdCount = Math.max(0, state.holdCount - 1);
        return { holdCount, held: holdCount > 0 };
      });
    };
  },
  toggleDarkening: () => set((state) => ({ darkenLightPages: !state.darkenLightPages })),
  setZoom: (zoom) => set({ zoom }),
  clearDownloads: () => set({ downloads: [] }),
  closeFind: () => set({ finding: false }),
}));

/** The user's own pane. */
export const useBrowserStore = createBrowserStore();
/** The pane the agent browses in, which the user opens to watch or take over. */
export const useAgentBrowserStore = createBrowserStore();

/** Whether the agent's browser is worth offering: an agent has opened
 *  something in it, is using it now, or the user has it open. Until then
 *  there is nothing in it to watch or take over. */
export function agentBrowserInUse(state: Pick<BrowserStore, "url" | "busy" | "paneOpen">): boolean {
  return state.url !== null || state.busy || state.paneOpen;
}

/** The pane a custom integration is made in, inside the integration maker. */
export const useMakerBrowserStore = createBrowserStore();

export function browserStoreFor(kind: BrowserPaneKind) {
  if (kind === "agent") return useAgentBrowserStore;
  if (kind === "maker") return useMakerBrowserStore;
  return useBrowserStore;
}

/** Hide docked native browser panes while `active` is true (e.g. while a modal
 *  dialog covers the window). Safe for nested or concurrent modals. */
export function useBrowserHold(active: boolean) {
  useEffect(() => {
    if (!active) return;
    return useBrowserStore.getState().acquireHold();
  }, [active]);
}

/** Keep `kind`'s store following its pane's page for as long as the window
 *  lives, open or not: the agent browses with nobody watching, and opening its
 *  pane should show where it is. */
export function useBrowserPageEvents(kind: BrowserPaneKind) {
  useEffect(() => {
    let unlisten: (() => void) | null = null;
    let disposed = false;
    api
      .onBrowserPanePage?.(kind, browserStoreFor(kind).getState().applyPageEvent)
      .then((stop) => {
        if (disposed) stop();
        else unlisten = stop;
      })
      .catch((e) => console.error(`browser pane (${kind}): could not listen to its page`, e));
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [kind]);
}
