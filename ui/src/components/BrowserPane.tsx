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
import { ArrowLeft, ArrowRight, Cpu, Download, ExternalLink, Globe, Loader, LogIn, Moon, RotateCw, Trash2, X } from "react-feather";
import { Tooltip } from "@leonrjg/wilkes-reader";
import { api } from "../services";
import type { BrowserPaneKind, BrowserStep, PaneBounds, RgbColor } from "../services/api";
import { browserStoreFor, useBrowserStore } from "../stores/useBrowserStore";
import { useSettingsStore } from "../stores/useSettingsStore";
import { darkPageFilter } from "../lib/darkPages";
import { confirmDialog } from "../lib/utils/dialog";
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

const iconButton =
  "inline-flex shrink-0 rounded p-1 text-[var(--text-dim)] transition-colors hover:bg-[var(--bg-active)] hover:text-[var(--text-main)] disabled:opacity-40 disabled:hover:bg-transparent";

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
    let frame = requestAnimationFrame(function follow() {
      const next = boundsOf(element);
      if (!sameBounds(last, next)) {
        last = next;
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

  useEffect(() => {
    if (!created.current) return;
    api.browserPaneSetVisible?.(kind, !held).catch((e) => console.error("browser pane: could not step aside", e));
  }, [held, kind]);

  const step = (to: BrowserStep) =>
    api.browserPaneStep?.(kind, to).catch((e) => console.error(`browser pane: ${to} failed`, e));

  const clearData = async () => {
    const confirmed = await confirmDialog(
      "Clear the browser pane's cookies and site data? This signs you out of every site you signed in to there.",
    );
    if (!confirmed) return;
    await api.browserPaneClearData?.(kind).catch((e) => console.error("browser pane: clearing data failed", e));
  };

  const endFind = () => {
    useStore.getState().closeFind();
    api.browserPaneEndFind?.(kind).catch((e) => console.error("browser pane: could not end find", e));
  };

  // The agent's pane shows whatever the agent opened, with no request of its own.
  const hasPage = url !== null && (agent || request !== null);

  return (
    <div ref={root} className="flex h-full min-h-0 flex-col bg-[var(--bg-sidebar)]">
      <form
        className="flex items-center gap-1 border-b border-[var(--border-main)] p-2"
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
              className="inline-flex shrink-0 items-center gap-1 rounded bg-[var(--bg-active)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--accent-blue)]"
            >
              <Cpu size={10} />
              Agent
            </span>
          </Tooltip>
        )}
        <Tooltip content="Back">
          <button type="button" aria-label="Back" disabled={!hasPage} onClick={() => step("back")} className={iconButton}>
            <ArrowLeft size={12} />
          </button>
        </Tooltip>
        <Tooltip content="Forward">
          <button type="button" aria-label="Forward" disabled={!hasPage} onClick={() => step("forward")} className={iconButton}>
            <ArrowRight size={12} />
          </button>
        </Tooltip>
        <Tooltip content="Reload">
          <button type="button" aria-label="Reload" disabled={!hasPage} onClick={() => step("reload")} className={iconButton}>
            {loading ? <Loader size={12} className="animate-spin" /> : <RotateCw size={12} />}
          </button>
        </Tooltip>
        <div className="flex min-w-0 flex-1 items-center gap-1.5 rounded border border-[var(--border-main)] bg-[var(--bg-app)] pl-2 pr-1">
          <Globe size={12} className="shrink-0 text-[var(--text-dim)]" />
          <input
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onFocus={(e) => {
              setEditing(true);
              e.target.select();
            }}
            onBlur={() => setEditing(false)}
            placeholder="Enter an address"
            aria-label="Address"
            title={title ?? undefined}
            spellCheck={false}
            className="min-w-0 flex-1 bg-transparent py-1.5 text-[11px] text-[var(--text-main)] outline-none placeholder:text-[var(--text-dim)]"
          />
        </div>
        <Tooltip content="Save to library">
          <button
            type="button"
            aria-label="Save to library"
            disabled={!hasPage}
            onClick={() => {
              api.browserPaneSavePage?.(kind).catch((e) => console.error("browser pane: save to library failed", e));
            }}
            className={iconButton}
          >
            <Download size={12} />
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
            className={iconButton}
          >
            <ExternalLink size={12} />
          </button>
        </Tooltip>
        {dark && (
          <Tooltip content={darkenLightPages ? "Stop darkening light pages" : "Darken light pages"}>
            <button
              type="button"
              aria-label="Darken light pages"
              aria-pressed={darkenLightPages}
              onClick={toggleDarkening}
              className={`${iconButton} ${darkenLightPages ? "text-[var(--accent-blue)]" : ""}`}
            >
              <Moon size={12} />
            </button>
          </Tooltip>
        )}
        <Tooltip content="Sign in with cookies from your browser">
          <button
            type="button"
            aria-label="Import cookies from your browser"
            aria-pressed={importingCookies}
            disabled={!hasPage}
            onClick={() => setImportingCookies((open) => !open)}
            className={`${iconButton} ${importingCookies ? "text-[var(--accent-blue)]" : ""}`}
          >
            <LogIn size={12} />
          </button>
        </Tooltip>
        <Tooltip content="Clear cookies and site data">
          <button
            type="button"
            aria-label="Clear cookies and site data"
            disabled={!hasPage}
            onClick={() => void clearData()}
            className={iconButton}
          >
            <Trash2 size={12} />
          </button>
        </Tooltip>
        <Tooltip content="Close">
          <button
            type="button"
            aria-label={agent ? "Close agent browser" : kind === "maker" ? "Close integration maker" : "Close browser pane"}
            onClick={closePane}
            className={iconButton}
          >
            <X size={12} />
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
