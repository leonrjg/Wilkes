// The docked browser. The page only lays out a placeholder (the stage); the
// desktop shell keeps a native webview over its rectangle. That webview sits
// above everything the page draws, so drags and open modals hold docked panes
// aside (`useBrowserHold` / `acquireHold`) while they are active.
//
// The same pane shows the agent's browser (`kind="agent"`): the webview MCP
// tools fetch and read pages in, which exists whether or not this pane is open.
// Opening it shows that webview where the agent left it, for the user to watch
// or take over -- sign in, pass a check -- and closing it only hides it. It is
// also the integration maker's browser (`kind="maker"`), where a site's
// elements are picked; closing it there closes the maker.
import { useEffect, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, Cpu, Download, ExternalLink, Globe, Key, Loader, Lock, Moon, RotateCw, Unlock, X, ZoomIn, ZoomOut } from "react-feather";
import { Tooltip } from "@leonrjg/wilkes-reader";
import { api } from "../services";
import type { BrowserPaneKind, BrowserStep, PaneBounds, RgbColor } from "../services/api";
import { browserStoreFor, steppedZoom, useBrowserStore, ZOOM_STEPS, type BrowserZoom } from "../stores/useBrowserStore";
import { useSettingsStore } from "../stores/useSettingsStore";
import { darkPageFilter } from "../lib/darkPages";
import CookieImportStrip from "./CookieImportStrip";
import BrowserDownloads from "./BrowserDownloads";
import BrowserFindStrip from "./BrowserFindStrip";

function boundsOf(element: HTMLElement): PaneBounds {
  const rect = element.getBoundingClientRect();
  return { x: rect.left, y: rect.top, width: rect.width, height: rect.height };
}

/** The colour an element paints, which the webview over it starts out in
 *  rather than its own white. */
function backgroundOf(element: HTMLElement): RgbColor {
  const painted = getComputedStyle(element).backgroundColor;
  const channels = painted.match(/[\d.]+/g)?.map(Number);
  if (!channels || channels.length < 3) throw new Error(`no colour in "${painted}"`);
  return [Math.round(channels[0]), Math.round(channels[1]), Math.round(channels[2])];
}

function sameBounds(a: PaneBounds, b: PaneBounds) {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

const SEARCH = "https://www.google.com/search?q=";

/** The width a fitted page is laid out at: a browser window's, the width the
 *  agent's pane browses at unwatched (`UNSEEN_SIZE` in the shell). */
const FIT_WIDTH = 1280;
/** The least zoom: the pane's first step, which the shell accepts. */
const MIN_ZOOM = ZOOM_STEPS[0];

/** The zoom a pane `width` pixels wide shows pages at: a number as it is,
 *  `"fit"` whatever scales a browser window's width into the pane -- never
 *  above a page's own size, so a wide pane does not blow pages up. Null until
 *  the pane has a width to fit. */
export function zoomFactor(zoom: BrowserZoom, width: number): number | null {
  if (zoom !== "fit") return zoom;
  if (width <= 0) return null;
  return Math.max(MIN_ZOOM, Math.min(1, Math.floor((width / FIT_WIDTH) * 100) / 100));
}

/** Whether `input`, which has no scheme, starts with a host: a name with a
 *  dot and a top-level domain (`arxiv.org`, `en.wikipedia.org/wiki/EDSAC`),
 *  `localhost` or an IP address, with any port and path after it. A number
 *  like `3.14` or `1706.03762` is not one, nor is anything with a space. */
function startsWithHost(input: string): boolean {
  if (/\s/.test(input)) return false;
  if (/^(\d{1,3}\.){3}\d{1,3}(:\d+)?([/?#]|$)/.test(input) || input.startsWith("[")) return true;
  let host: string;
  try {
    host = new URL(`https://${input}`).hostname;
  } catch {
    return false;
  }
  if (host === "localhost") return true;
  const labels = host.split(".");
  const domain = labels[labels.length - 1];
  return labels.length > 1 && !labels.includes("") && /^([a-z]{2,}|xn--[a-z0-9-]+)$/.test(domain);
}

/** What someone types into the address bar, as an address: an address as it
 *  is, a host as its https site, and anything else as a Google search. */
export function addressFrom(input: string): string {
  const trimmed = input.trim();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) return trimmed;
  if (startsWithHost(trimmed)) return `https://${trimmed}`;
  return `${SEARCH}${encodeURIComponent(trimmed)}`;
}

/** An address as the bar shows it while nobody is typing in it: the site,
 *  without `www.`, which says where the page is, then the rest of the address
 *  quieter. Only web addresses are shown so; anything else shows as it is. */
export function addressParts(address: string): { secure: boolean; site: string; rest: string } | null {
  if (!URL.canParse(address)) return null;
  const parsed = new URL(address);
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
  const path = parsed.pathname === "/" ? "" : parsed.pathname;
  return {
    secure: parsed.protocol === "https:",
    site: parsed.host.replace(/^www\./, ""),
    rest: `${path}${parsed.search}${parsed.hash}`,
  };
}

// The bar's controls are the reader bar's: 24px targets that stay quiet until
// hovered, and a toggle that is on says so in the accent colour.
function toolbarButton(active = false) {
  return [
    "inline-flex h-6 min-w-6 shrink-0 items-center justify-center gap-1 rounded px-1 transition-colors",
    "hover:bg-[var(--bg-active)] disabled:pointer-events-none disabled:opacity-35",
    active
      ? "bg-[var(--bg-active)] text-[var(--accent-blue)]"
      : "text-[var(--text-muted)] hover:text-[var(--text-main)]",
  ].join(" ");
}

export default function BrowserPane({ kind = "user" }: { kind?: BrowserPaneKind }) {
  const agent = kind === "agent";
  const useStore = browserStoreFor(kind);
  const root = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  // Whether the native webview is shown here yet. The user's is made by the
  // first address the pane is asked to show; the agent's is shown on opening.
  const created = useRef(false);
  const request = useStore((s) => s.request);
  const url = useStore((s) => s.url);
  const title = useStore((s) => s.title);
  const loading = useStore((s) => s.loading);
  // A drag or modal in the window: docked panes step aside for it. The
  // integration maker's own browser sits inside its modal and stays visible.
  const windowHeld = useBrowserStore((s) => s.held);
  const held = kind !== "maker" && windowHeld;
  const closePane = useStore((s) => s.closePane);
  const darkenLightPages = useStore((s) => s.darkenLightPages);
  const toggleDarkening = useStore((s) => s.toggleDarkening);
  const finding = useStore((s) => s.finding);
  const findRequests = useStore((s) => s.findRequests);
  const hoveredLink = useStore((s) => s.hoveredLink);
  const dark = useSettingsStore((s) => s.colorScheme === "dark");
  // The reader's dark-mode filter: inverted or dimmed, as the reader's pages are.
  const readerFilter = useSettingsStore((s) => darkPageFilter(s.settings ?? {}));
  const darkFilter = dark && darkenLightPages ? readerFilter : null;
  const [draft, setDraft] = useState(request?.url ?? "");
  const [editing, setEditing] = useState(false);
  const [importingCookies, setImportingCookies] = useState(false);
  const [zooming, setZooming] = useState(false);
  const zoom = useStore((s) => s.zoom);
  const setZoom = useStore((s) => s.setZoom);
  const [stageWidth, setStageWidth] = useState(0);
  const factor = zoomFactor(zoom, stageWidth);

  useEffect(() => {
    if (!editing && url) setDraft(url);
  }, [url, editing]);

  // Follow the stage wherever the layout moves it. A frame loop rather than a
  // ResizeObserver, because a neighbouring pane moves the stage without
  // resizing it. The webview closes with the pane.
  useEffect(() => {
    const element = stage.current;
    if (!element) return;
    let last = boundsOf(element);
    setStageWidth(last.width);
    let frame = requestAnimationFrame(function follow() {
      const next = boundsOf(element);
      if (!sameBounds(last, next)) {
        last = next;
        setStageWidth(next.width);
        api.browserPaneSetBounds?.(kind, next).catch((e) => console.error("browser pane: move failed", e));
      }
      frame = requestAnimationFrame(follow);
    });
    return () => {
      cancelAnimationFrame(frame);
      created.current = false;
      api.browserPaneClose?.(kind).catch((e) => console.error("browser pane: close failed", e));
    };
  }, [kind]);

  // The agent's webview is there whether or not anyone watches, once an
  // agent has opened something: shown here, where the agent left it, as soon
  // as there is a page to show.
  const hasAgentPage = agent && url !== null;
  useEffect(() => {
    const element = stage.current;
    const pane = root.current;
    if (!hasAgentPage || created.current || !element || !pane) return;
    api
      .browserPaneShow?.(kind, null, boundsOf(element), backgroundOf(pane))
      .then(() => {
        created.current = true;
        if (useBrowserStore.getState().held) {
          api.browserPaneSetVisible?.(kind, false).catch((e) => console.error("browser pane: could not step aside", e));
        }
      })
      .catch((e) => console.error("browser pane: could not show the agent's browser", e));
  }, [hasAgentPage, kind]);

  useEffect(() => {
    const element = stage.current;
    const pane = root.current;
    if (!request || !element || !pane) return;
    setDraft(request.url);
    const show = async () => api.browserPaneShow?.(kind, request.url, boundsOf(element), backgroundOf(pane));
    show()
      .then(() => {
        created.current = true;
        if (kind !== "maker" && useBrowserStore.getState().held) {
          api.browserPaneSetVisible?.(kind, false).catch((e) => console.error("browser pane: could not step aside", e));
        }
      })
      .catch((e) => console.error("browser pane: could not open", request.url, e));
  }, [request, kind]);

  // Held by the shell for every page the pane loads, so it is sent whether or
  // not the webview exists yet.
  useEffect(() => {
    api.browserPaneSetDarkFilter?.(kind, darkFilter).catch((e) => console.error("browser pane: could not set the dark filter", e));
  }, [darkFilter, kind]);

  // Held by the shell too, for a webview yet to be made. A fitted page
  // follows the pane's width as it is resized.
  useEffect(() => {
    if (factor === null) return;
    api.browserPaneSetZoom?.(kind, factor).catch((e) => console.error("browser pane: could not zoom", e));
  }, [factor, kind]);

  useEffect(() => {
    if (!created.current) return;
    api.browserPaneSetVisible?.(kind, !held).catch((e) => console.error("browser pane: could not step aside", e));
  }, [held, kind]);

  const zoomBy = (direction: "in" | "out") => setZoom(steppedZoom(factor ?? 1, direction));
  const percent = `${Math.round((factor ?? 1) * 100)}%`;

  const step = (to: BrowserStep) =>
    api.browserPaneStep?.(kind, to).catch((e) => console.error(`browser pane: ${to} failed`, e));

  const endFind = () => {
    useStore.getState().closeFind();
    api.browserPaneEndFind?.(kind).catch((e) => console.error("browser pane: could not end find", e));
  };

  // The agent's pane shows whatever the agent opened, with no request of its own.
  const hasPage = url !== null && (agent || request !== null);

  const shown = editing ? null : addressParts(draft);
  const SiteIcon = loading ? Loader : shown === null ? Globe : shown.secure ? Lock : Unlock;
  const siteLabel = loading
    ? "Loading"
    : shown === null
      ? undefined
      : shown.secure
        ? "Encrypted connection (HTTPS)"
        : "Unencrypted connection (HTTP)";

  return (
    <div ref={root} className="flex h-full min-h-0 flex-col bg-[var(--bg-sidebar)]">
      {/* One row in three groups: moving about, where the pane is, and what to
          do with the page there. The address takes whatever room is left. */}
      <form
        className="@container flex min-h-8 shrink-0 items-center gap-1.5 border-b border-[var(--border-main)] bg-[var(--bg-header)] px-1.5 py-1"
        onSubmit={(event) => {
          event.preventDefault();
          if (draft.trim() === "") return;
          useStore.getState().show(addressFrom(draft));
          (document.activeElement as HTMLElement | null)?.blur();
        }}
      >
        {agent && (
          <Tooltip content="The agent's browser. Sign-ins are shared with yours.">
            <span
              aria-label="Agent browser"
              className="inline-flex h-6 shrink-0 items-center gap-1 rounded bg-[var(--bg-active)] px-1.5 text-[10px] font-medium text-[var(--accent-blue)]"
            >
              <Cpu size={12} />
              <span className="hidden @md:inline">Agent</span>
            </span>
          </Tooltip>
        )}
        <div role="group" aria-label="Navigation" className="flex shrink-0 items-center">
          <Tooltip content="Back">
            <button type="button" aria-label="Back" disabled={!hasPage} onClick={() => step("back")} className={toolbarButton()}>
              <ArrowLeft size={14} />
            </button>
          </Tooltip>
          <Tooltip content="Forward">
            <button
              type="button"
              aria-label="Forward"
              disabled={!hasPage}
              onClick={() => step("forward")}
              className={toolbarButton()}
            >
              <ArrowRight size={14} />
            </button>
          </Tooltip>
          <Tooltip content="Reload">
            <button type="button" aria-label="Reload" disabled={!hasPage} onClick={() => step("reload")} className={toolbarButton()}>
              <RotateCw size={13} />
            </button>
          </Tooltip>
        </div>
        <div className="flex h-6 min-w-0 flex-1 items-center gap-1.5 rounded-md border border-[var(--border-main)] bg-[var(--bg-app)] pl-2 pr-0.5 transition-colors focus-within:border-[var(--accent-blue)]">
          <span title={siteLabel} className="inline-flex shrink-0 text-[var(--text-dim)]">
            <SiteIcon size={11} aria-hidden="true" className={loading ? "animate-spin" : undefined} />
          </span>
          {/* While nobody types here, the address shows as its site and, quieter,
              the rest of it, drawn over the field's own text. */}
          <div className="relative flex min-w-0 flex-1 items-center self-stretch">
            <input
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onFocus={(e) => {
                setEditing(true);
                e.target.select();
              }}
              onBlur={() => setEditing(false)}
              onKeyDown={(e) => {
                if (e.key !== "Escape") return;
                e.preventDefault();
                setDraft(url ?? request?.url ?? "");
                e.currentTarget.blur();
              }}
              placeholder="Search or enter an address"
              aria-label="Address"
              title={title ?? undefined}
              spellCheck={false}
              className={`h-full w-full min-w-0 bg-transparent text-[11px] outline-none placeholder:text-[var(--text-dim)] ${
                shown ? "text-transparent" : "text-[var(--text-main)]"
              }`}
            />
            {shown && (
              <span
                aria-hidden="true"
                className="pointer-events-none absolute inset-0 flex min-w-0 items-center overflow-hidden whitespace-nowrap text-[11px]"
              >
                {/* The rest gives way first; the site only once the rest is gone. */}
                <span className="max-w-full shrink-0 truncate text-[var(--text-main)]">{shown.site}</span>
                <span className="min-w-0 truncate text-[var(--text-dim)]">{shown.rest}</span>
              </span>
            )}
          </div>
          {/* How the page is shown -- its zoom and, in dark mode, darkening --
              sits in the field, as a browser's zoom indicator does; the zoom's
              controls open in a strip under the bar. */}
          {hasPage && (
            <Tooltip content={zoom === "fit" ? `Fitting the page's full width, at ${percent}` : `Zoom: ${percent}`}>
              <button
                type="button"
                aria-label="Page zoom"
                aria-expanded={zooming}
                onClick={() => setZooming((open) => !open)}
                className={`inline-flex h-5 shrink-0 items-center rounded px-1 text-[10px] font-medium tabular-nums leading-none transition-colors hover:bg-[var(--bg-active)] ${
                  zooming ? "text-[var(--accent-blue)]" : "text-[var(--text-dim)] hover:text-[var(--text-main)]"
                }`}
              >
                {zoom === "fit" ? "Fit" : percent}
              </button>
            </Tooltip>
          )}
          {dark && (
            <Tooltip content={darkenLightPages ? "Stop darkening light pages" : "Darken light pages"}>
              <button
                type="button"
                aria-label="Darken light pages"
                aria-pressed={darkenLightPages}
                onClick={toggleDarkening}
                className={`inline-flex size-5 shrink-0 items-center justify-center rounded transition-colors hover:bg-[var(--bg-active)] ${
                  darkenLightPages ? "text-[var(--accent-blue)]" : "text-[var(--text-dim)] hover:text-[var(--text-main)]"
                }`}
              >
                <Moon size={11} />
              </button>
            </Tooltip>
          )}
        </div>
        <div role="group" aria-label="Page" className="flex shrink-0 items-center gap-0.5">
          <Tooltip content="Save this page to the library">
            <button
              type="button"
              aria-label="Save to library"
              disabled={!hasPage}
              onClick={() => {
                api.browserPaneSavePage?.(kind).catch((e) => console.error("browser pane: save to library failed", e));
              }}
              className={toolbarButton()}
            >
              <Download size={13} />
              <span className="hidden pr-0.5 text-[11px] leading-none @lg:inline">Save</span>
            </button>
          </Tooltip>
          <Tooltip content="Open in your browser">
            <button
              type="button"
              aria-label="Open in your browser"
              disabled={!url}
              onClick={() => {
                if (url) api.openPath(url).catch((e) => console.error("browser pane: open in browser failed", e));
              }}
              className={toolbarButton()}
            >
              <ExternalLink size={13} />
            </button>
          </Tooltip>
          <Tooltip content="Sign-ins and site data">
            <button
              type="button"
              aria-label="Sign-ins and site data"
              aria-pressed={importingCookies}
              disabled={!hasPage}
              onClick={() => setImportingCookies((open) => !open)}
              className={toolbarButton(importingCookies)}
            >
              <Key size={13} />
            </button>
          </Tooltip>
        </div>
        <span aria-hidden="true" className="h-4 w-px shrink-0 bg-[var(--border-main)]" />
        <Tooltip content="Close">
          <button
            type="button"
            aria-label={agent ? "Close agent browser" : kind === "maker" ? "Close integration maker" : "Close browser pane"}
            onClick={closePane}
            className={toolbarButton()}
          >
            <X size={14} />
          </button>
        </Tooltip>
      </form>
      {finding && hasPage && <BrowserFindStrip kind={kind} requests={findRequests} onClose={endFind} />}
      <BrowserDownloads kind={kind} />
      {importingCookies && hasPage && (
        <CookieImportStrip
          kind={kind}
          url={url}
          onImported={() => void step("reload")}
          onClose={() => setImportingCookies(false)}
        />
      )}
      {/* Fitted, a page is laid out as a full-size browser window shows it
          and scaled into the pane; at actual size or a zoom of the user's, a
          page wider than the pane scrolls sideways. */}
      {zooming && hasPage && (
        <div
          role="group"
          aria-label="Zoom"
          className="@container flex items-center gap-1.5 border-b border-[var(--border-main)] px-1.5 py-1 text-[11px] text-[var(--text-muted)]"
        >
          <div className="flex shrink-0 items-center">
            <Tooltip content="Zoom out">
              <button
                type="button"
                aria-label="Zoom out"
                disabled={(factor ?? 1) <= MIN_ZOOM}
                onClick={() => zoomBy("out")}
                className={toolbarButton()}
              >
                <ZoomOut size={13} />
              </button>
            </Tooltip>
            <span className="min-w-9 text-center tabular-nums text-[var(--text-main)]">{percent}</span>
            <Tooltip content="Zoom in">
              <button
                type="button"
                aria-label="Zoom in"
                disabled={(factor ?? 1) >= ZOOM_STEPS[ZOOM_STEPS.length - 1]}
                onClick={() => zoomBy("in")}
                className={toolbarButton()}
              >
                <ZoomIn size={13} />
              </button>
            </Tooltip>
          </div>
          <span aria-hidden="true" className="h-4 w-px shrink-0 bg-[var(--border-main)]" />
          <button
            type="button"
            aria-pressed={zoom === "fit"}
            onClick={() => setZoom("fit")}
            className={`${toolbarButton(zoom === "fit")} px-1.5 text-[11px]`}
          >
            Fit width
          </button>
          <button
            type="button"
            aria-pressed={zoom === 1}
            onClick={() => setZoom(1)}
            className={`${toolbarButton(zoom === 1)} px-1.5 text-[11px]`}
          >
            Actual size
          </button>
          {/* Said only where there is room for it whole. */}
          <span className="hidden min-w-0 flex-1 truncate text-[var(--text-dim)] @md:block">
            {zoom === "fit" ? "Laid out as a browser window, scaled into the pane" : "Pages wider than the pane scroll sideways"}
          </span>
          <span className="flex-1 @md:hidden" />
          <Tooltip content="Close">
            <button type="button" aria-label="Close zoom" onClick={() => setZooming(false)} className={toolbarButton()}>
              <X size={13} />
            </button>
          </Tooltip>
        </div>
      )}
      <div ref={stage} className="relative min-h-0 flex-1">
        {!request && !agent && (
          <p className="p-4 text-center text-[11px] text-[var(--text-dim)]">
            {kind === "maker"
              ? "Open the page that lists what the integration should read: an archive, the latest articles, search results."
              : "Links you follow open here."}
          </p>
        )}
        {agent && !url && (
          <p className="p-4 text-center text-[11px] text-[var(--text-dim)]">
            Pages an agent opens show here. Where a site asks for you, sign in here and the agent can try again.
          </p>
        )}
      </div>
      {/* Where a browser shows a link's address on hover. Always there, so
          the page above does not resize as the pointer crosses links. */}
      <p
        aria-label="Link under the pointer"
        className="h-[18px] shrink-0 truncate border-t border-[var(--border-main)] px-2 text-[10px] leading-[17px] text-[var(--text-muted)]"
      >
        {hoveredLink}
      </p>
    </div>
  );
}
