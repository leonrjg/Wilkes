// The integration maker: a browser on the site the user wants to follow, and
// beside it what an integration of it needs. The user opens the site's
// listing, picks an entry and then each part of it by clicking it in the page,
// clicks the link to the next page to say how its pages are numbered, and sets
// what is not an element of the page. What comes out is a manifest read
// through Wilkes's own browser, which the maker probes on request and hands to
// whoever opened it to save. A manifest it wrote says where its elements were
// picked, so the maker can open it there again.
import { useEffect, useRef, useState } from "react";
import { Crosshair, Loader, X } from "react-feather";
import { api } from "../services";
import type { CustomIntegrationConfig, ManifestSummary, ProbeReport } from "../lib/types";
import { confirmDialog } from "../lib/utils/dialog";
import type { MakerPickState, MakerPreview, MakerPreviewField, MakerRole } from "../services/api";
import { useBrowserHold, useBrowserPageEvents, useMakerBrowserStore } from "../stores/useBrowserStore";
import {
  MAKER_FIELDS,
  makerEditing,
  makerManifest,
  pagingFrom,
  type MakerDraft,
  type MakerField,
  type Paging,
  type PickedField,
} from "../lib/integrations/maker";
import {
  BUTTON_CLASS,
  CHECKBOX_CLASS,
  ERROR_TEXT_CLASS,
  FIELD_LABEL_CLASS,
  GHOST_BUTTON_CLASS,
  INPUT_CLASS,
} from "../lib/integrations/styles";
import BrowserPane from "./BrowserPane";
import ProbeReportView from "./ProbeReportView";

/** How often a pick in progress is asked about. */
const PICK_POLL_MS = 300;

/** A made integration opened in the maker again: its picks, kept under its
 *  id whatever it is renamed to. */
export interface MakerEditing {
  id: string;
  draft: MakerDraft;
}

/**
 * What to open the maker on for a made integration called `name`, once the
 * user agrees to write over what was written into its manifest by hand that
 * the maker cannot show. Null when they do not; why not when it cannot be
 * opened in the maker.
 */
export async function madeForEditing(
  config: CustomIntegrationConfig,
  name: string,
  summarize: (manifest: string) => Promise<ManifestSummary>,
): Promise<MakerEditing | string | null> {
  const answer = await makerEditing(config, summarize);
  if (typeof answer === "string") return `${name} cannot be opened in the maker: ${answer}`;
  if (
    answer.changed.length > 0 &&
    !(await confirmDialog(
      `${name}'s manifest was changed by hand where the maker cannot show it (${answer.changed.join(", ")}). Saving from the maker writes over those changes. Open it in the maker?`,
    ))
  ) {
    return null;
  }
  return { id: config.id, draft: answer.draft };
}

interface IntegrationMakerProps {
  /** Ids already taken, which a new one keeps apart from. */
  takenIds: string[];
  editing?: MakerEditing | null;
  onClose: () => void;
  /** Saves what the picks came to under `id`. A refusal is thrown, and said
   *  here; the maker stays open until the save is done. */
  onSave: (made: { id: string; manifest: string; draft: MakerDraft }) => Promise<void>;
  /** What saving is called where the maker was opened. */
  saveLabel?: string;
}

const PREVIEW_FIELD_NAMES: Record<MakerField, string> = {
  title: "title",
  link: "link",
  image: "image",
  description: "description",
  authors: "authors",
  date: "date",
  download: "download",
};

function roleLabel(role: MakerRole): string {
  if (role === "record") return "Entry";
  if (role === "next") return "Next page";
  return MAKER_FIELDS.find((field) => field.role === role)?.label ?? role;
}

export default function IntegrationMaker({
  takenIds,
  editing = null,
  onClose,
  onSave,
  saveLabel = "Save",
}: IntegrationMakerProps) {
  useBrowserHold(true);
  useBrowserPageEvents("maker");
  const url = useMakerBrowserStore((s) => s.url);
  const loading = useMakerBrowserStore((s) => s.loading);
  const paneOpen = useMakerBrowserStore((s) => s.paneOpen);

  const start = editing?.draft;
  const [name, setName] = useState(start?.name ?? "");
  const [listingUrl, setListingUrl] = useState<string | null>(start?.listingUrl ?? null);
  const [items, setItems] = useState<string | null>(start?.items ?? null);
  const [fields, setFields] = useState<Partial<Record<MakerField, PickedField>>>(start?.fields ?? {});
  const [paging, setPaging] = useState<Paging | null>(start?.paging ?? null);
  const [pageSize, setPageSize] = useState<number | null>(start?.pageSize ?? null);
  const [searchTerm, setSearchTerm] = useState(start?.searchTerm ?? "");
  const [readAll, setReadAll] = useState(start?.readAllPagesOnFirstUse ?? false);
  const [picking, setPicking] = useState<MakerRole | null>(null);
  const [preview, setPreview] = useState<MakerPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [report, setReport] = useState<ProbeReport | null>(null);
  const [busy, setBusy] = useState<"checking" | "saving" | null>(null);
  const polling = useRef<number | null>(null);

  // The pane opens empty, for the user to say where the listing is, or on
  // the listing a made integration was picked on; closing it, from its own
  // close button, closes the maker.
  useEffect(() => {
    useMakerBrowserStore.setState({
      paneOpen: true,
      request: start ? { url: start.listingUrl } : null,
      url: null,
      title: null,
    });
    return () => useMakerBrowserStore.getState().closePane();
    // Where the pane starts is decided once, when the maker opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const wasOpen = useRef(false);
  useEffect(() => {
    if (paneOpen) wasOpen.current = true;
    else if (wasOpen.current) onClose();
  }, [paneOpen, onClose]);

  const stopPolling = () => {
    if (polling.current !== null) window.clearInterval(polling.current);
    polling.current = null;
  };
  useEffect(
    () => () => {
      stopPolling();
      api.integrationMakerCancelPick?.().catch((e) => console.error("integration maker: could not stop picking", e));
    },
    [],
  );

  const previewFields = (from: Partial<Record<MakerField, PickedField>>): MakerPreviewField[] =>
    (Object.entries(from) as [MakerField, PickedField][]).map(([role, field]) => ({
      name: PREVIEW_FIELD_NAMES[role],
      path: field.path,
      attribute: field.attribute,
    }));

  const refreshPreview = async (nextItems: string | null, nextFields: Partial<Record<MakerField, PickedField>>) => {
    if (!nextItems) {
      setPreview(null);
      return;
    }
    try {
      setPreview((await api.integrationMakerPreview?.(nextItems, previewFields(nextFields))) ?? null);
    } catch (e) {
      console.error("integration maker: preview failed", e);
      setError(`The page could not be read: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  // The picks are shown on the listing whenever it has loaded: on a made
  // integration opened again, and on coming back to it from another page.
  const picks = useRef({ items, fields });
  picks.current = { items, fields };
  useEffect(() => {
    if (loading || !url || url !== listingUrl || !picks.current.items) return;
    void refreshPreview(picks.current.items, picks.current.fields);
    // Asked again only when the page loads, not at every pick: a pick asks
    // for its own preview.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading, url, listingUrl]);

  // A probe says what the picks were when it ran; any change leaves it behind.
  useEffect(() => setReport(null), [name, listingUrl, items, fields, paging, pageSize, searchTerm, readAll]);

  // A pick's answer, put where it belongs.
  const settle = (state: MakerPickState) => {
    if (state.status === "waiting") return;
    stopPolling();
    setPicking(null);
    if (state.status === "idle") {
      setError("The page changed before anything was picked. Pick again on the listing.");
      return;
    }
    if (state.status === "cancelled") return;
    if (state.status === "failed") {
      setError(state.error);
      return;
    }
    // Where the page says it is: a tab it switched to by script (Substack's
    // Posts) has an address the pane never loaded, which is the one to read.
    const here = state.page ?? url;
    if (state.page && state.page !== url) useMakerBrowserStore.setState({ url: state.page });
    if (state.role !== "record" && listingUrl && here !== listingUrl) {
      setError("That was picked on another page than the entries were. Go back to it, or pick the entry again here.");
      return;
    }
    if (state.role === "next") {
      if (!state.href) return;
      if (!listingUrl) {
        setError("Pick an entry of the list before the link to the next page.");
        return;
      }
      const found = pagingFrom(listingUrl, state.href);
      if (typeof found === "string") {
        setError(found);
        return;
      }
      setPaging(found);
      setPageSize(found.kind === "offset" ? found.step : (preview?.records ?? pageSize));
      return;
    }
    if (state.role === "record") {
      if (!state.items) return;
      // Fields were found inside the entries picked before; another kind of
      // entry has other insides.
      setItems(state.items);
      setFields({});
      setListingUrl(here);
      void refreshPreview(state.items, {});
      return;
    }
    if (!state.path || !state.items) return;
    const nextItems = items ?? state.items;
    const nextFields = { ...fields, [state.role]: { path: state.path, attribute: state.attribute ?? null } };
    setItems(nextItems);
    setFields(nextFields);
    if (!listingUrl) setListingUrl(here);
    void refreshPreview(nextItems, nextFields);
  };

  const pick = async (role: MakerRole) => {
    setError(null);
    if (!url) {
      setError("Open the site's listing first.");
      return;
    }
    stopPolling();
    try {
      await api.integrationMakerPick?.(role, roleLabel(role), role === "record" || role === "next" ? null : items);
    } catch (e) {
      setError(`Picking could not start: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    setPicking(role);
    polling.current = window.setInterval(() => {
      api
        .integrationMakerTakePick?.()
        .then((state) => state && settle(state))
        .catch((e) => {
          stopPolling();
          setPicking(null);
          setError(`The pick could not be read: ${e instanceof Error ? e.message : String(e)}`);
        });
    }, PICK_POLL_MS);
  };

  const cancelPick = () => {
    stopPolling();
    setPicking(null);
    api.integrationMakerCancelPick?.().catch((e) => console.error("integration maker: could not stop picking", e));
  };

  const clearField = (role: MakerField) => {
    const { [role]: _, ...rest } = fields;
    setFields(rest);
    void refreshPreview(items, rest);
  };

  /** The manifest the picks come to, and the picks, or null with what stands
   *  in the way said. */
  const written = (): { draft: MakerDraft; manifest: string } | null => {
    setError(null);
    if (!listingUrl || !items) {
      setError("Pick an entry of the list first.");
      return null;
    }
    const draft: MakerDraft = {
      name,
      listingUrl,
      items,
      fields,
      searchTerm,
      paging,
      pageSize,
      readAllPagesOnFirstUse: readAll,
    };
    try {
      return { draft, manifest: makerManifest(draft, takenIds, editing?.id) };
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return null;
    }
  };

  // Read once as Wilkes will read it: through its browser, from the address
  // the manifest names, which is not the page on screen.
  const check = async () => {
    const made = written();
    if (!made) return;
    setBusy("checking");
    try {
      setReport(await api.customIntegrationProbe(made.manifest, {}, searchTerm.trim() || name.trim() || "listing"));
    } catch (e) {
      setError(`It could not be checked: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(null);
    }
  };

  const save = async () => {
    const made = written();
    if (!made) return;
    setBusy("saving");
    try {
      const summary = await api.customIntegrationSummary(made.manifest);
      if (summary.problems.length > 0) {
        setError(summary.problems.join("\n"));
        return;
      }
      await onSave({ id: summary.id, manifest: made.manifest, draft: made.draft });
    } catch (e) {
      setError(`It could not be saved: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(null);
    }
  };

  const pickButton = (role: MakerRole, picked: boolean) =>
    picking === role ? (
      <button type="button" onClick={cancelPick} className={GHOST_BUTTON_CLASS}>
        <span className="inline-flex items-center gap-1">
          <Loader size={10} className="animate-spin" /> Click it… (Esc)
        </span>
      </button>
    ) : (
      <button
        type="button"
        aria-label={`Pick ${roleLabel(role)}`}
        disabled={picking !== null || !url}
        onClick={() => void pick(role)}
        className={GHOST_BUTTON_CLASS}
      >
        <span className="inline-flex items-center gap-1">
          <Crosshair size={10} /> {picked ? "Re-pick" : "Pick"}
        </span>
      </button>
    );

  return (
    <div
      role="dialog"
      aria-label={editing ? `Edit ${start?.name} in the maker` : "Make an integration from a website"}
      // It covers the whole window, whatever list it is opened from, and the
      // title row with it, so it leaves the window's controls a strip
      // of their own, which moves the window as that row does.
      data-tauri-drag-region
      className="fixed inset-0 z-[160] m-0 flex bg-[var(--bg-app)] pt-[var(--window-controls-height)]"
    >
      <div className="min-w-0 flex-1">
        <BrowserPane kind="maker" />
      </div>
      <aside className="flex w-80 shrink-0 flex-col border-l border-[var(--border-main)] bg-[var(--bg-sidebar)]">
        <header className="flex items-center justify-between border-b border-[var(--border-main)] px-3 py-2">
          <h2 className="text-xs font-semibold text-[var(--text-main)]">
            {editing ? `Editing ${start?.name}` : "Integration from a website"}
          </h2>
          <button
            type="button"
            aria-label="Close"
            onClick={onClose}
            className="rounded p-1 text-[var(--text-dim)] hover:bg-[var(--bg-active)] hover:text-[var(--text-main)]"
          >
            <X size={12} />
          </button>
        </header>
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-3">
          <p className="text-[11px] leading-relaxed text-[var(--text-dim)]">
            Open the page that lists what you want, then pick its parts by clicking them in the page. It is read,
            and its files downloaded, through Wilkes's own browser: sign in here first if the site needs it.
          </p>

          <label className="block space-y-1">
            <span className={FIELD_LABEL_CLASS}>Name</span>
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Journal: latest articles"
              className={INPUT_CLASS}
            />
          </label>

          <section className="space-y-2">
            <h3 className="text-[10px] font-semibold uppercase tracking-wider text-[var(--text-dim)]">Elements</h3>
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <div className="text-xs text-[var(--text-main)]">Entry</div>
                <div className="text-[10px] text-[var(--text-dim)]">
                  {items
                    ? `${preview?.records ?? "?"} on this page`
                    : "Click anywhere inside one entry of the list. Or pick a title first."}
                </div>
              </div>
              {pickButton("record", items !== null)}
            </div>
            {MAKER_FIELDS.map(({ role, label, hint }) => {
              const picked = fields[role];
              const found = preview?.fields[PREVIEW_FIELD_NAMES[role]];
              return (
                <div key={role} className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-xs text-[var(--text-main)]">{label}</div>
                    <div className="truncate text-[10px] text-[var(--text-dim)]" title={found?.sample ?? undefined}>
                      {picked
                        ? found
                          ? `${found.found}/${preview?.records ?? "?"} · ${found.sample ?? ""}`
                          : picked.path
                        : hint}
                    </div>
                  </div>
                  <div className="flex shrink-0 gap-1">
                    {picked && (
                      <button
                        type="button"
                        aria-label={`Clear ${label}`}
                        onClick={() => clearField(role)}
                        className="rounded p-1 text-[var(--text-dim)] hover:text-[var(--text-main)]"
                      >
                        <X size={10} />
                      </button>
                    )}
                    {pickButton(role, Boolean(picked))}
                  </div>
                </div>
              );
            })}
          </section>

          <section className="space-y-2">
            <h3 className="text-[10px] font-semibold uppercase tracking-wider text-[var(--text-dim)]">Pages</h3>
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0 text-[10px] text-[var(--text-dim)]">
                {paging
                  ? paging.kind === "page"
                    ? "Pages are numbered."
                    : `Pages start ${paging.step} entries apart.`
                  : "One page, unless you pick the link to the next one."}
              </div>
              <div className="flex shrink-0 gap-1">
                {paging && (
                  <button
                    type="button"
                    aria-label="Clear next page"
                    onClick={() => {
                      setPaging(null);
                      setReadAll(false);
                    }}
                    className="rounded p-1 text-[var(--text-dim)] hover:text-[var(--text-main)]"
                  >
                    <X size={10} />
                  </button>
                )}
                {pickButton("next", paging !== null)}
              </div>
            </div>
            {paging && (
              <label className="block space-y-1">
                <span className={FIELD_LABEL_CLASS}>Entries on a full page</span>
                <input
                  type="number"
                  min={1}
                  value={pageSize ?? ""}
                  disabled={paging.kind === "offset"}
                  onChange={(e) => setPageSize(e.target.value === "" ? null : Number(e.target.value))}
                  className={INPUT_CLASS}
                />
              </label>
            )}
            <label className="flex items-start gap-2">
              <input
                type="checkbox"
                checked={readAll}
                disabled={!paging}
                onChange={(e) => setReadAll(e.target.checked)}
                className={`${CHECKBOX_CLASS} mt-0.5`}
              />
              <span className="text-xs text-[var(--text-main)]">
                Read all pages on first use
                <span className="block text-[10px] text-[var(--text-dim)]">
                  A feed that follows it takes in the whole archive the first time, not only the newest page.
                </span>
              </span>
            </label>
          </section>

          <section className="space-y-2">
            <h3 className="text-[10px] font-semibold uppercase tracking-wider text-[var(--text-dim)]">Search</h3>
            <label className="block space-y-1">
              <span className={FIELD_LABEL_CLASS}>Words this page shows results for</span>
              <input
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                placeholder="Leave empty for a plain listing"
                className={INPUT_CLASS}
              />
              <span className="block text-[10px] text-[var(--text-dim)]">
                Where they are in the page's address is where a search in Wilkes writes its own.
              </span>
            </label>
          </section>

          {error && <p className={`${ERROR_TEXT_CLASS} whitespace-pre-line`}>{error}</p>}
          {report && <ProbeReportView report={report} />}
        </div>
        <footer className="flex justify-end gap-2 border-t border-[var(--border-main)] p-3">
          <button type="button" onClick={onClose} className={GHOST_BUTTON_CLASS}>
            Cancel
          </button>
          <button
            type="button"
            onClick={() => void check()}
            disabled={!items || !fields.title || busy !== null}
            className={GHOST_BUTTON_CLASS}
          >
            {busy === "checking" ? "Checking…" : "Check"}
          </button>
          <button
            type="button"
            onClick={() => void save()}
            disabled={!items || !fields.title || busy !== null}
            className={BUTTON_CLASS}
          >
            {busy === "saving" ? "Saving…" : saveLabel}
          </button>
        </footer>
      </aside>
    </div>
  );
}
