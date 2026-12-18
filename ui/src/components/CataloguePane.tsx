import { Tooltip } from "@leonrjg/wilkes-reader";
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { Bookmark, ChevronDown, Rss, Search, Sliders, Square, X } from "react-feather";
import type {
  BrowseControls,
  CatalogueGrain,
  ControlOption,
  FilterControl,
  FilterInput,
  FilterSuggestion,
  LiteratureProviderAnswer,
  LiteratureProviderInfo,
} from "../lib/types";
import {
  browseProviderIds,
  enabledProviderIds,
  type LiteratureAnswer,
  NO_REFINEMENT,
  type Refinement,
  refinedProviderIds,
  refinementCount,
  totalRefinements,
  type Selection,
  selects,
  selectsAny,
  CatalogueSearchContext,
  type CataloguePaneEntry,
  useCatalogueSearch,
  useCatalogueSearchStore,
  useCatalogueStore,
} from "../stores/useCatalogueStore";
import { useGenerationStore } from "../stores/useGenerationStore";
import { useCatalogueAdd } from "../hooks/useCatalogueAdd";
import { api } from "../services";
import CatalogueCandidate from "./CatalogueCandidate";
import FeedsView, { FollowButton } from "./FeedsView";
import { useFeedsStore } from "../stores/useFeedsStore";
import { useSavedWorksStore } from "../stores/useSavedWorksStore";
import { useViewerStore } from "../stores/useViewerStore";
import type { SavedWork } from "../lib/types";
import { PaneError } from "./PaneError";

/** What a learning catalogue holds, said beside its name: the one thing a
 *  catalogue's name does not say about it. */
const GRAIN_LABELS: Record<CatalogueGrain, string> = {
  textbook: "Textbooks",
  course: "Courses",
  reference: "Reference",
};

/**
 * Looking for something to add: every source that is on, asked one question at
 * once.
 *
 * Sits with the other ways documents enter a library rather than with the
 * search results: looking for material to acquire is an acquisition, and the
 * pane it opens beside is the file list it will change.
 *
 * The open learning catalogues and the remote indexes are one list of
 * providers here, because they are one kind of thing: each is asked the query,
 * answers under its own name, and is never ranked against another. One filter
 * chooses which of them are asked. What a catalogue has that an index does not
 * — it is answered from this machine, and holds one kind of thing — is said
 * beside its name rather than by a second section with a second filter.
 *
 * Several can be open at once, each asking its own question: the pane's search
 * is its own `CatalogueSearch`, and only the provider list and the
 * acquisitions are shared.
 */
export default function CataloguePane({ pane }: { pane: CataloguePaneEntry }) {
  return (
    <CatalogueSearchContext.Provider value={pane.search}>
      <CataloguePaneBody paneId={pane.id} />
    </CatalogueSearchContext.Provider>
  );
}

function CataloguePaneBody({ paneId }: { paneId: string }) {
  const closePane = useCatalogueStore((s) => s.closePane);
  const search = useCatalogueSearchStore();
  const providers = useCatalogueSearch((s) => s.providers);
  const providerOptions = useCatalogueStore((s) => s.providerOptions);
  const providerOptionsError = useCatalogueStore((s) => s.providerOptionsError);
  const chooseProviders = useCatalogueSearch((s) => s.chooseProviders);
  const loadProviders = useCatalogueStore((s) => s.loadProviders);
  const runSearch = useCatalogueSearch((s) => s.search);
  const clearSearch = useCatalogueSearch((s) => s.clearSearch);
  const searchInput = useRef<HTMLInputElement>(null);
  const literatureLoading = useCatalogueSearch((s) => s.literatureLoading);
  const literature = useCatalogueSearch((s) => s.literature);
  const literatureError = useCatalogueSearch((s) => s.literatureError);
  const acquireError = useCatalogueStore((s) => s.acquireError);
  const noteAddError = useCatalogueStore((s) => s.noteAddError);
  const refinements = useCatalogueSearch((s) => s.refinements);
  const listings = useCatalogueSearch((s) => s.listings);
  const listed = useMemo(
    () => refinedProviderIds({ refinements, providerOptions, providers }),
    [refinements, providerOptions, providers],
  );
  const setBrowseOpen = useCatalogueSearch((s) => s.setBrowseOpen);
  const compose = useCatalogueSearch((s) => s.compose);
  const generationReady = useGenerationStore((s) => s.ready);
  const { readOnly, needsDirectory } = useCatalogueAdd();
  const query = useCatalogueSearch((s) => s.query);
  const composedQuery = useCatalogueSearch((s) => s.composedQuery);
  // The box holds what was written. Where that was a request filters were
  // composed from, the sources are asked its subject, not the sentence.
  const [draft, setDraft] = useState(() => {
    const held = search.getState();
    return held.composedQuery !== null && held.composedQuery.keyword === held.query
      ? held.composedQuery.text
      : held.query;
  });
  const [composeMode, setComposeMode] = useState(false);
  // Which the pane shows: what the sources hold, or what the user kept. Held
  // per pane, so a second pane can search while another lists the saved.
  const [view, setView] = useState<"search" | "saved" | "feeds">("search");
  const savedCount = useSavedWorksStore((s) => s.works.length);
  const inboxCount = useFeedsStore((s) => s.inboxTotal);
  const loadFeeds = useFeedsStore((s) => s.load);

  // Read when the pane opens, so the count beside the Feeds button is the
  // inbox as it stands rather than nothing until Feeds is first opened.
  useEffect(() => {
    void loadFeeds();
  }, [loadFeeds]);

  // The filter is offered before anything has been asked, so the list it is
  // built from is read when the pane opens rather than from a search.
  useEffect(() => {
    void loadProviders();
  }, [loadProviders]);

  const enabled = providerOptions.filter((option) => option.enabled);
  const listedAsked = listed.some((id) => {
    const listing = listings[id];
    return listing !== undefined && (listing.loading || listing.error !== null || listing.answer !== null);
  });
  const asked =
    (selectsAny(providers) &&
      (literatureLoading || literatureError !== null || literature !== null)) ||
    listedAsked;
  const browsable = browseProviderIds(providerOptions);
  const keyword =
    composedQuery !== null && composedQuery.text === draft && composedQuery.keyword === query
      ? composedQuery.keyword
      : draft;
  // Composing is offered only where it can do something — the generation
  // model is ready and a provider declares filters — and is in force only
  // while it is offered.
  const composable = generationReady && browsable.length > 0;
  const composeInForce = composeMode && composable;

  return (
    <div className="flex h-full flex-col border-l border-[var(--border-main)] bg-[var(--bg-sidebar)]">
      <div className="flex items-center justify-between border-b border-[var(--border-main)] px-3 py-1.5">
        <h2 className="text-[11px] font-bold uppercase tracking-wider text-[var(--text-dim)]">
          {view === "saved" ? "Saved works" : view === "feeds" ? "Feeds" : "Catalogues & literature"}
        </h2>
        <div className="flex items-center gap-1">
          <Tooltip content={view === "feeds" ? "Back to search" : "Feeds you follow, and what they found"}>
            <button
              type="button"
              onClick={() => setView(view === "feeds" ? "search" : "feeds")}
              aria-pressed={view === "feeds"}
              aria-label="Feeds"
              className={`flex h-[22px] items-center gap-1 rounded px-1 text-[10px] tabular-nums transition-colors hover:text-[var(--text-main)] ${
                view === "feeds" ? "text-[var(--accent-blue)]" : "text-[var(--text-dim)]"
              }`}
            >
              <Rss size={12} />
              {inboxCount > 0 && inboxCount}
            </button>
          </Tooltip>
          <Tooltip content={view === "saved" ? "Back to search" : "Works you saved for later"}>
            <button
              type="button"
              onClick={() => setView(view === "saved" ? "search" : "saved")}
              aria-pressed={view === "saved"}
              aria-label="Saved works"
              className={`flex h-[22px] items-center gap-1 rounded px-1 text-[10px] tabular-nums transition-colors hover:text-[var(--text-main)] ${
                view === "saved" ? "text-[var(--accent-blue)]" : "text-[var(--text-dim)]"
              }`}
            >
              <Bookmark size={12} fill={view === "saved" ? "currentColor" : "none"} />
              {savedCount > 0 && savedCount}
            </button>
          </Tooltip>
          <button
            type="button"
            onClick={() => closePane(paneId)}
            aria-label="Close catalogue"
            className="flex h-[22px] w-[22px] items-center justify-center rounded text-[var(--text-dim)] transition-colors hover:text-[var(--text-main)]"
          >
            <X size={13} />
          </button>
        </div>
      </div>

      {view === "search" && (
        <>
          <form
            className="px-3 py-1.5"
            onSubmit={(e) => {
              e.preventDefault();
              if (composeInForce && draft.trim() !== "") void compose(draft);
              else void runSearch(draft);
            }}
          >
            <div className="flex items-stretch gap-1.5">
              <div className="flex min-w-0 flex-1 items-center gap-1.5 rounded border border-[var(--border-main)] bg-[var(--bg-app)] pl-2 pr-1">
                <Search size={12} className="shrink-0 text-[var(--text-dim)]" />
                <input
                  ref={searchInput}
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  placeholder="What do you want to learn or read?"
                  aria-label="Search catalogues and literature"
                  className="min-w-0 flex-1 bg-transparent py-1.5 text-[11px] text-[var(--text-main)] outline-none placeholder:text-[var(--text-dim)]"
                />
                {draft !== "" && (
                  <Tooltip content="Clear search">
                    <button
                      type="button"
                      aria-label="Clear catalogue search"
                      onClick={() => {
                        setDraft("");
                        clearSearch();
                        searchInput.current?.focus();
                      }}
                      className="inline-flex shrink-0 rounded p-1 text-[var(--text-dim)] transition-colors hover:bg-[var(--bg-active)] hover:text-[var(--text-main)]"
                    >
                      <X size={14} aria-hidden="true" />
                    </button>
                  </Tooltip>
                )}
                {composable && (
                  <ComposeToggle active={composeMode} onToggle={() => setComposeMode(!composeMode)} />
                )}
              </div>
              <FiltersButton />
            </div>
          </form>
          <RefineBar keyword={keyword} options={providerOptions} />
          <ComposeStatus />
        </>
      )}

      {(readOnly || needsDirectory) && (
        <p className="border-b border-[var(--border-main)] px-3 py-1.5 text-[10px] leading-snug text-[var(--text-dim)]">
          {readOnly
            ? "This workspace is read-only. You can search and open what the sources hold, but nothing can be added to it."
            : "Choose a directory before adding documents."}
        </p>
      )}

      <div className="flex-1 overflow-y-auto border-t border-[var(--border-main)] px-3 pb-2">
        {acquireError !== null && (
          <PaneError
            className="my-2"
            title={acquireError.title}
            detail={acquireError.detail}
            onDismiss={() => noteAddError(null)}
          />
        )}

        {view === "saved" ? (
          <SavedWorksList />
        ) : view === "feeds" ? (
          <FeedsView readOnly={readOnly} />
        ) : (
          <>
            {providerOptionsError !== null ? (
              <PaneError className="my-2" title="The sources could not be listed" detail={providerOptionsError} />
            ) : (
              <SourcePicker selection={providers} options={enabled} onChoose={chooseProviders} />
            )}
            {!selectsAny(providers) ? (
              <Note>No source selected, so nothing was searched.</Note>
            ) : (
              <>
                {literatureLoading && <Spinner />}
                {/* The error and the answer are shown together when both exist.
                    A failed request for a provider the user has just re-selected
                    says nothing about what the others already answered, and
                    hiding their results would take away what is being read. */}
                {literatureError !== null && !literatureLoading && (
                  <PaneError className="my-2" title="The search could not be run" detail={literatureError} />
                )}
                <ProviderResults
                  answer={literatureLoading ? null : literature}
                  listed={listed}
                  providerOptions={providerOptions}
                  selection={providers}
                />
              </>
            )}

            {!asked && (
              <>
                <Note>
                  Search your enabled catalogues and indexes.
                </Note>
                {browsable.length > 0 && (
                  <Note>
                    Browse without keywords:{" "}
                    <button
                      type="button"
                      onClick={() => setBrowseOpen(true)}
                      className="font-bold text-[var(--accent-blue)] hover:underline"
                    >
                      open Filters
                    </button>.
                  </Note>
                )}
                {browsable.length > 0 && generationReady && (
                  <Note>
                    Use the sparkles button to turn a search description into filters.
                  </Note>
                )}
              </>
            )}
          </>
        )}
      </div>
    </div>
  );
}

/**
 * What the user kept for later, newest first, in the rows a search shows: a
 * saved work is a result, and is added, opened and unsaved as one.
 *
 * Each row is the result as it was when saved, so the list reads the same
 * when its provider is unreachable or has since been switched off.
 */
function SavedWorksList() {
  const works = useSavedWorksStore((s) => s.works);
  const providerOptions = useCatalogueStore((s) => s.providerOptions);
  if (works.length === 0) {
    return <Note>Nothing saved yet. Use the bookmark button on a result to keep it for later.</Note>;
  }
  return (
    <div className="flex flex-col divide-y divide-[var(--border-main)]">
      {[...works].reverse().map((saved) => (
        <div key={saved.id} className="py-0.5">
          <CatalogueCandidate
            provider={saved.provider}
            work={saved.work}
            source={
              providerOptions.find((option) => option.provider === saved.provider)?.name ??
              saved.provider
            }
            refinable={false}
          />
          <SavedWorkDetails saved={saved} />
        </div>
      ))}
    </div>
  );
}

/** The last segment of a path, for a link that names a file it opens. */
function fileName(path: string): string {
  const cut = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return path.slice(cut + 1);
}

/** What a saved work has that a result does not: where it landed in the
 *  library, if it was added, and the user's note. */
function SavedWorkDetails({ saved }: { saved: SavedWork }) {
  const updateNote = useSavedWorksStore((s) => s.updateNote);
  const openFile = useViewerStore((s) => s.openFile);
  const [draft, setDraft] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const title = saved.work.title ?? saved.work.id;

  const commit = async () => {
    if (draft === null) return;
    try {
      await updateNote(saved.id, draft);
      setDraft(null);
      setError(null);
    } catch (failure) {
      console.error("saving a note on a saved work failed:", failure);
      setError(`${failure}`);
    }
  };

  return (
    <div className="flex flex-col gap-1 pb-1.5 text-[10px] leading-snug">
      {saved.acquired && (
        <p className="flex min-w-0 items-center gap-1 text-[var(--text-dim)]">
          <span className="shrink-0">In library:</span>
          <Tooltip content={saved.acquired.path}>
            <button
              type="button"
              onClick={() => openFile(saved.acquired!.path)}
              aria-label={`Open ${title} from the library`}
              className="min-w-0 truncate text-[var(--accent-blue)] hover:underline"
            >
              {fileName(saved.acquired.path)}
            </button>
          </Tooltip>
        </p>
      )}
      {draft === null ? (
        <div className="flex min-w-0 items-start gap-2">
          {saved.note && (
            <p className="min-w-0 flex-1 whitespace-pre-wrap break-words text-[var(--text-muted)]">
              {saved.note}
            </p>
          )}
          <button
            type="button"
            onClick={() => setDraft(saved.note ?? "")}
            aria-label={`${saved.note ? "Edit" : "Add"} note for ${title}`}
            className="shrink-0 text-[var(--text-dim)] hover:text-[var(--text-main)] hover:underline"
          >
            {saved.note ? "Edit note" : "Add note"}
          </button>
        </div>
      ) : (
        <form
          className="flex flex-col gap-1"
          onSubmit={(event) => {
            event.preventDefault();
            void commit();
          }}
        >
          <textarea
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            autoFocus
            rows={3}
            aria-label={`Note for ${title}`}
            className="w-full resize-y rounded border border-[var(--border-main)] bg-[var(--bg-app)] px-1.5 py-1 text-[11px] text-[var(--text-main)] outline-none"
          />
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => {
                setDraft(null);
                setError(null);
              }}
              className="text-[var(--text-dim)] hover:text-[var(--text-main)]"
            >
              Cancel
            </button>
            <button type="submit" className="font-bold text-[var(--accent-blue)] hover:underline">
              Save note
            </button>
          </div>
        </form>
      )}
      {error !== null && <PaneError title="The note could not be saved" detail={error} onDismiss={() => setError(null)} />}
    </div>
  );
}

function Note({ children }: { children: ReactNode }) {
  return (
    <p className="py-1.5 text-[10px] leading-snug text-[var(--text-muted)]">{children}</p>
  );
}

/** Why the last press added nothing: the provider answered the pages asked
 *  for with works already shown, the one skipped past and the one after it.
 *  Without it the press looks ignored, and the next one — which asks for the
 *  page after — looks like the one that worked. */
function RepeatedPage({
  name,
  page,
  count,
  more,
}: {
  name: string;
  /** The last page asked for. */
  page: number;
  /** How many pages in a row, ending with `page`, repeated what was shown. */
  count: number;
  more: boolean;
}) {
  const pages = count === 1 ? `page ${page}` : `pages ${page - count + 1}–${page}`;
  return (
    <p role="status" className="pt-1 text-[10px] leading-snug text-[var(--text-muted)]">
      {name} answered {pages} with works already shown, so nothing was added.
      {more && ` Load more asks for page ${page + 1}.`}
    </p>
  );
}

/** The kinds of source the picker groups by: what Wilkes knows of each one
 *  without being told, which is where its answers come from. */
const SOURCE_GROUPS: { label: string; holds: (option: LiteratureProviderInfo) => boolean }[] = [
  { label: "Catalogues", holds: (option) => option.builtin && option.capabilities.mirrored },
  { label: "Research databases", holds: (option) => option.builtin && !option.capabilities.mirrored },
  { label: "Your integrations", holds: (option) => !option.builtin },
];

/** What the closed picker says is searched. */
export function sourcesSummary(selection: Selection<string>, options: LiteratureProviderInfo[]): string {
  const chosen = options.filter((option) => selects(selection, option.provider));
  if (chosen.length === options.length) return "All sources";
  if (chosen.length === 0) return "No sources";
  if (chosen.length <= 2) return chosen.map((option) => option.name).join(", ");
  return `${chosen.length} of ${options.length} sources`;
}

/**
 * Which sources are asked, above what they answered.
 *
 * One line, saying what is searched, rather than a chip per source: with ten
 * sources the chips took four lines above the results, and searching one of
 * them took nine clicks. Opened, it is a checklist grouped by where each
 * source's answers come from, where Only asks just one source and All a whole
 * group.
 *
 * Nothing stored means every source is on, so a source reads as checked when
 * the selection admits it rather than when the selection happens to name it.
 */
function SourcePicker({
  selection,
  options,
  onChoose,
}: {
  selection: Selection<string>;
  options: LiteratureProviderInfo[];
  onChoose: (next: Selection<string>) => void;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement | null>(null);
  const panelId = useId();

  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", outside);
    window.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      window.removeEventListener("keydown", escape);
    };
  }, [open]);

  if (options.length === 0) return null;
  const all = options.map((option) => option.provider);
  const chosen = all.filter((id) => selects(selection, id));
  const groups = SOURCE_GROUPS.map((group) => ({
    label: group.label,
    members: options.filter(group.holds),
  })).filter((group) => group.members.length > 0);
  // Choosing every source is said as "every source", so one switched on later
  // is searched too.
  const choose = (ids: string[]) =>
    onChoose(all.every((id) => ids.includes(id)) ? null : all.filter((id) => ids.includes(id)));
  const toggle = (id: string) =>
    choose(chosen.includes(id) ? chosen.filter((member) => member !== id) : [...chosen, id]);

  return (
    // Named for what it decides. It chooses which sources are asked; the
    // Filters button beside the search box narrows what one of them returns,
    // and both being called "filters" sent people to the wrong one.
    <div ref={root} role="group" aria-label="Search in" className="relative flex items-center gap-1.5 pb-1 pt-2">
      <span className="text-[9px] uppercase tracking-wider text-[var(--text-muted)]">Search in</span>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={panelId}
        aria-label={`Sources: ${sourcesSummary(selection, options)}`}
        onClick={() => setOpen((current) => !current)}
        className={`inline-flex min-w-0 items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] transition-colors hover:text-[var(--text-main)] ${
          open
            ? "border-[var(--border-strong)] bg-[var(--bg-active)] text-[var(--text-main)]"
            : "border-[var(--border-main)] text-[var(--text-muted)]"
        }`}
      >
        <span className="truncate">{sourcesSummary(selection, options)}</span>
        <ChevronDown size={11} aria-hidden="true" className="shrink-0" />
      </button>
      {open && (
        <div
          id={panelId}
          className="absolute left-0 top-full z-30 mt-0.5 w-64 max-w-[calc(100vw-1.5rem)] rounded-lg border border-[var(--border-main)] bg-[var(--bg-app)] p-1 shadow-2xl"
        >
          {groups.map((group) => {
            const ids = group.members.map((option) => option.provider);
            const whole = ids.every((id) => chosen.includes(id));
            return (
              <div key={group.label} role="group" aria-label={group.label} className="py-0.5">
                {groups.length > 1 && (
                  <div className="flex items-center justify-between px-2 pb-0.5 pt-1">
                    <span className="text-[9px] uppercase tracking-wider text-[var(--text-dim)]">
                      {group.label}
                    </span>
                    {!whole && (
                      <button
                        type="button"
                        aria-label={`Search all ${group.label.toLowerCase()}`}
                        onClick={() => choose([...chosen, ...ids])}
                        className="text-[10px] text-[var(--text-dim)] hover:text-[var(--text-main)] hover:underline"
                      >
                        All
                      </button>
                    )}
                  </div>
                )}
                {group.members.map((option) => (
                  <div
                    key={option.provider}
                    className="group flex items-center justify-between gap-2 rounded-md px-2 py-1 hover:bg-[var(--bg-hover)]"
                  >
                    <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-xs text-[var(--text-main)]">
                      <input
                        type="checkbox"
                        checked={chosen.includes(option.provider)}
                        onChange={() => toggle(option.provider)}
                        className="h-3.5 w-3.5 shrink-0 rounded border-[var(--border-strong)] bg-[var(--bg-input)] text-[var(--accent-blue)]"
                      />
                      <span className="truncate">{option.name}</span>
                    </label>
                    <button
                      type="button"
                      aria-label={`Search only ${option.name}`}
                      onClick={() => {
                        choose([option.provider]);
                        setOpen(false);
                      }}
                      className="shrink-0 text-[10px] text-[var(--text-dim)] opacity-0 hover:text-[var(--text-main)] hover:underline focus:opacity-100 group-hover:opacity-100"
                    >
                      Only
                    </button>
                  </div>
                ))}
              </div>
            );
          })}
          {chosen.length < all.length && (
            <>
              <div role="separator" className="my-1 border-t border-[var(--border-main)]" />
              <button
                type="button"
                onClick={() => {
                  onChoose(null);
                  setOpen(false);
                }}
                className="w-full rounded-md px-2 py-1 text-left text-xs text-[var(--text-main)] hover:bg-[var(--bg-hover)]"
              >
                Search all sources
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}

function Spinner() {
  return (
    <div className="flex items-center justify-center py-4">
      <div className="h-5 w-5 animate-spin rounded-full border-2 border-[var(--accent-blue)] border-t-transparent" />
    </div>
  );
}

/**
 * Chooses whether what is typed is searched for or composed into filters.
 *
 * A choice held in the box and not a guess about what was typed: with it off
 * Enter searches for the words, as it always has, and a sentence that happens
 * to read like a description is still words someone may have meant to search
 * for. While a composition works it is the control that stops it.
 */
function ComposeToggle({ active, onToggle }: { active: boolean; onToggle: () => void }) {
  const composing = useCatalogueSearch((s) => s.composing);
  const cancel = useCatalogueSearch((s) => s.cancelCompose);
  const label = composing ? "Stop composing filters" : "Compose filters from what you type";
  return (
    <Tooltip
      content={
        composing ? label : "Describe what you want in a sentence, and the filters are set for you"
      }
    >
      <button
        type="button"
        onClick={composing ? cancel : onToggle}
        aria-label={label}
        aria-pressed={composing ? undefined : active}
        className={`inline-flex shrink-0 rounded p-1 transition-colors hover:bg-[var(--bg-active)] hover:text-[var(--text-main)] ${
          active ? "bg-[var(--accent-blue-muted)] text-[var(--accent-blue)]" : "text-[var(--text-dim)]"
        }`}
      >
        {composing ? <Square size={11} /> : (
          <svg
            width={11}
            height={11}
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth={2}
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
            focusable="false"
          >
            <path d="M9 4L11 10L17 12L11 14L9 20L7 14L1 12L7 10Z" />
            <path d="M20 2v6m-3-3h6m-3 12v4m-2-2h4" />
          </svg>
        )}
      </button>
    </Tooltip>
  );
}

/**
 * What a composition is doing, or what became of it.
 *
 * The filters it set are drawn where filters are drawn, as chips a person can
 * remove. This says the two things chips cannot: what they were composed
 * from, and what was asked for and could not be set — a name the provider did
 * not know is a filter silently missing unless something says so.
 */
function ComposeStatus() {
  const composing = useCatalogueSearch((s) => s.composing);
  const composed = useCatalogueSearch((s) => s.composed);
  const error = useCatalogueSearch((s) => s.composeError);
  const dismiss = useCatalogueSearch((s) => s.dismissComposition);
  if (composing) {
    return (
      <p role="status" className="px-3 pb-1.5 text-[10px] leading-snug text-[var(--text-muted)]">
        Composing filters…
      </p>
    );
  }
  if (composed === null && error === null) return null;
  return (
    <div
      role="status"
      aria-label="Composed filters"
      className="flex items-start justify-between gap-2 px-3 pb-1.5 text-[10px] leading-snug"
    >
      <div className="flex min-w-0 flex-col gap-0.5">
        {error !== null && <PaneError title="The filters could not be composed" detail={error} />}
        {composed !== null && (
          <>
            <p className="text-[var(--text-muted)]">Filters composed from “{composed.text}”.</p>
            {composed.notes.map((note) => (
              <p key={note} className="text-[var(--text-dim)]">
                {note}
              </p>
            ))}
            {composed.failures.map((failure) => (
              <PaneError
                key={failure.name}
                title={`${failure.name} could not apply the request`}
                detail={failure.error}
              />
            ))}
          </>
        )}
      </div>
      <button
        type="button"
        onClick={dismiss}
        aria-label="Dismiss"
        className="shrink-0 text-[var(--text-dim)] transition-colors hover:text-[var(--text-main)]"
      >
        <X size={11} />
      </button>
    </div>
  );
}

/**
 * The control that opens the filters, beside the search box rather than under
 * a section: what a provider can be filtered by is a property of the whole
 * search, and a control hidden at the foot of the results was one nobody found.
 * It shows how many filters are set, so a closed panel still says the results
 * below are narrowed.
 */
function FiltersButton() {
  const open = useCatalogueSearch((s) => s.browseOpen);
  const setOpen = useCatalogueSearch((s) => s.setBrowseOpen);
  const refinements = useCatalogueSearch((s) => s.refinements);
  const selected = useCatalogueSearch((s) => s.providers);
  const options = useCatalogueStore((s) => s.providerOptions);
  const count = totalRefinements({ refinements, providerOptions: options, providers: selected });
  if (browseProviderIds(options).length === 0) return null;
  return (
    <Tooltip content="Filter and sort a provider's works, with or without a keyword">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        aria-label={count > 0 ? `Filters, ${count} set` : "Filters"}
        className={`flex shrink-0 items-center gap-1 rounded border px-2 text-[10px] font-bold uppercase tracking-wider transition-colors ${
          open || count > 0
            ? "border-[var(--border-strong)] bg-[var(--bg-active)] text-[var(--text-main)]"
            : "border-[var(--border-main)] bg-[var(--bg-app)] text-[var(--text-dim)] hover:text-[var(--text-main)]"
        }`}
      >
        <Sliders size={11} />
        {count > 0 && (
          <span className="rounded-full bg-[var(--accent-blue)] px-1 text-[9px] leading-[14px] text-white">
            {count}
          </span>
        )}
      </button>
    </Tooltip>
  );
}

/**
 * Filtering and sorting, drawn entirely from what each provider's manifest
 * declares: the sort, the filters and what kind each is all come from the
 * provider, so a provider added tomorrow gets controls with no change here.
 *
 * Every selected provider that declares something to refine gets its own set,
 * and several can be filtered at once; a provider that is off, or declares
 * nothing, has no set. Filters belong to the provider that declared them, not
 * to the pane, so nothing here chooses "the" provider to filter.
 *
 * Changes apply as they are made. A filter is a narrowing of what is already
 * on screen, and a separate "apply" button between the choice and its effect
 * made the pane look inert. Ranges apply when the field is left, since a
 * request per keystroke would ask a rate-limited service about "2", "20" and
 * "202". The keyword in the search box rides along wherever a listing takes one.
 */
function RefineBar({
  keyword,
  options,
}: {
  keyword: string;
  options: LiteratureProviderInfo[];
}) {
  const open = useCatalogueSearch((s) => s.browseOpen);
  const refinements = useCatalogueSearch((s) => s.refinements);
  const selected = useCatalogueSearch((s) => s.providers);
  const clearFilter = useCatalogueSearch((s) => s.clearBrowseFilter);
  const setSort = useCatalogueSearch((s) => s.setBrowseSort);
  const reset = useCatalogueSearch((s) => s.resetRefinement);
  const refine = useCatalogueSearch((s) => s.refine);

  const offered = browseProviderIds(options);
  if (offered.length === 0) return null;
  const shown = offered.filter((id) => selects(selected, id));
  const listed = refinedProviderIds({ refinements, providerOptions: options, providers: selected });
  const typed = keyword.trim() !== "";

  return (
    <div className="px-3 pb-1.5">
      {listed.length > 0 && !open && (
        <ActiveFilters
          options={options}
          refinements={refinements}
          listed={listed}
          onClearFilter={(provider, name) => {
            clearFilter(provider, name);
            void refine(keyword, provider);
          }}
          onClearSort={(provider) => {
            setSort(provider, null);
            void refine(keyword, provider);
          }}
          onReset={() => {
            reset();
            void refine(keyword);
          }}
        />
      )}
      {open && (
        <div
          role="group"
          aria-label="Filters"
          className="flex max-h-[45vh] flex-col gap-2 overflow-y-auto rounded border border-[var(--border-main)] bg-[var(--bg-app)] p-2"
        >
          {shown.length === 0 && (
            <p className="text-[10px] leading-snug text-[var(--text-muted)]">
              None of the sources selected above can be filtered. Select one that can to
              set filters.
            </p>
          )}
          {shown.map((id) => (
            <ProviderFilters
              key={id}
              info={options.find((option) => option.provider === id)}
              typed={typed}
              keyword={keyword}
            />
          ))}
        </div>
      )}
    </div>
  );
}

/** A provider that declares more filters than this shows only the ones in use,
 *  and offers the rest from a menu: forty controls is not a panel. */
const FILTERS_SHOWN_AT_ONCE = 8;

/** What is drawn on one line of a provider's filters: one filter, or the
 *  filters that share a group. */
interface FilterRow {
  key: string;
  label: string;
  members: FilterControl[];
}

/** The declared filters as rows, in declaration order, a group standing where
 *  its first member does. A filter whose value only ever comes from a result
 *  row has no control of its own and is a row only once it is set. */
function filterRows(controls: BrowseControls, filters: Record<string, string[]>): FilterRow[] {
  const rows: FilterRow[] = [];
  for (const filter of controls.filters) {
    if (filter.input === "result" && !(filter.name in filters)) continue;
    const row =
      filter.group === null ? undefined : rows.find((candidate) => candidate.key === `group:${filter.group}`);
    if (row !== undefined) row.members.push(filter);
    else {
      rows.push({
        key: filter.group === null ? filter.name : `group:${filter.group}`,
        label: filter.group ?? filter.label,
        members: [filter],
      });
    }
  }
  return rows;
}

/** One provider's filters and sort, under its name. */
function ProviderFilters({
  info,
  typed,
  keyword,
}: {
  info: LiteratureProviderInfo | undefined;
  typed: boolean;
  keyword: string;
}) {
  const refinement = useCatalogueSearch((s) => (info ? s.refinements[info.provider] : undefined));
  const setSort = useCatalogueSearch((s) => s.setBrowseSort);
  const reset = useCatalogueSearch((s) => s.resetRefinement);
  const refine = useCatalogueSearch((s) => s.refine);
  // Rows the user asked to see and has not yet set. A display choice, like
  // the panel being open: it is not part of what is asked.
  const [added, setAdded] = useState<string[]>([]);
  const controls = info?.capabilities.browse ?? null;
  if (!info || controls === null) return null;
  const provider = info.provider;
  const filters = refinement?.filters ?? {};
  const sort = refinement?.sort ?? null;
  const count = refinementCount(refinement);
  const apply = () => void refine(keyword, provider);

  const rows = filterRows(controls, filters);
  const inUse = (row: FilterRow) => row.members.some((member) => member.name in filters);
  const compact = controls.filters.length > FILTERS_SHOWN_AT_ONCE;
  const shown = compact ? rows.filter((row) => inUse(row) || added.includes(row.key)) : rows;
  const offered = compact ? rows.filter((row) => !shown.includes(row)) : [];

  return (
    <div role="group" aria-label={`${info.name} filters`} className="flex flex-col gap-1.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[10px] font-bold uppercase tracking-wider text-[var(--text-main)]">
          {info.name}
        </span>
        {count > 0 && (
          <button
            type="button"
            onClick={() => {
              reset(provider);
              setAdded([]);
              apply();
            }}
            aria-label={`Reset ${info.name} filters`}
            className="text-[10px] text-[var(--text-dim)] underline-offset-2 hover:text-[var(--text-main)] hover:underline"
          >
            Reset
          </button>
        )}
      </div>
      <div className="grid grid-cols-2 gap-1.5">
        {controls.sort !== null && (
          <ControlRow label="Sort by" wide={!compact && rows.length === 0}>
            <select
              aria-label="Sort"
              value={sort ?? ""}
              onChange={(e) => {
                setSort(provider, e.target.value === "" ? null : e.target.value);
                apply();
              }}
              className={CONTROL_CLASS}
            >
              <option value="">{defaultSortLabel(controls, typed)}</option>
              {controls.sort.options
                .filter((option) => option.value !== controls.sort?.default)
                .map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
            </select>
          </ControlRow>
        )}
        {offered.length > 0 && (
          <ControlRow label="Filter by">
            <select
              aria-label={`Add a ${info.name} filter`}
              value=""
              onChange={(e) => {
                if (e.target.value !== "") setAdded((current) => [...current, e.target.value]);
              }}
              className={CONTROL_CLASS}
            >
              <option value="">Add a filter…</option>
              {offered.map((row) => (
                <option key={row.key} value={row.key}>
                  {row.label}
                </option>
              ))}
            </select>
          </ControlRow>
        )}
        {shown.map((row) => (
          <FilterRowView
            key={row.key}
            row={row}
            provider={provider}
            modes={controls.modes}
            refinement={refinement ?? NO_REFINEMENT}
            onApply={apply}
          />
        ))}
      </div>
      {typed && !controls.keyword && (
        <p className="text-[10px] leading-snug text-[var(--text-muted)]">
          {info.name}'s listing does not take a keyword, so “{keyword.trim()}” only
          searches the other sources.
        </p>
      )}
      {count === 0 && (
        <p className="text-[10px] leading-snug text-[var(--text-muted)]">
          Set a filter or a sort to list {info.name} works
          {controls.keyword_required
            ? ", with a keyword"
            : controls.keyword
              ? ", with or without a keyword"
              : ""}
          .
        </p>
      )}
      {count > 0 && !typed && controls.keyword_required && (
        <p className="text-[10px] leading-snug text-[var(--text-muted)]">
          {info.name} lists only with a keyword: type one to see these filters applied.
        </p>
      )}
    </div>
  );
}

/** What the unset sort means right now: with a keyword typed, the provider
 *  ranks by relevance; without one, by its own default. */
function defaultSortLabel(controls: BrowseControls, keywordTyped: boolean): string {
  const sort = controls.sort;
  if (sort === null) return "";
  if (keywordTyped && controls.keyword && sort.keyword_default) {
    return `${optionLabel(sort.options, sort.keyword_default, "Relevance")} (default)`;
  }
  return `${optionLabel(sort.options, sort.default, sort.default)} (default)`;
}

/** What a filter is called on its own: a grouped one by its group as well,
 *  since "From" says nothing without "Year". */
function filterName(filter: FilterControl): string {
  return filter.group === null || filter.input === "toggle"
    ? filter.label
    : `${filter.group} ${filter.label.toLowerCase()}`;
}

/** One row: a lone on/off filter is just its checkbox; anything else is a
 *  heading over its members, each drawn by the control its value calls for. */
function FilterRowView({
  row,
  provider,
  modes,
  refinement,
  onApply,
}: {
  row: FilterRow;
  provider: string;
  modes: ControlOption[];
  refinement: Refinement;
  onApply: () => void;
}) {
  const setFilter = useCatalogueSearch((s) => s.setBrowseFilter);
  const setMode = useCatalogueSearch((s) => s.setBrowseMode);
  const member = (filter: FilterControl) => {
    const Control = CONTROLS[filter.input];
    const values = refinement.filters[filter.name] ?? [];
    return (
      <div key={filter.name} className="flex min-w-0 flex-1 flex-col gap-1">
        {filter.modes.length > 1 && values.length > 0 && (
          <select
            aria-label={`${filterName(filter)} matches`}
            value={refinement.modes[filter.name] ?? filter.modes[0]}
            onChange={(e) => {
              setMode(provider, filter.name, e.target.value);
              onApply();
            }}
            className="self-start rounded border border-[var(--border-main)] bg-[var(--bg-sidebar)] px-1 py-0.5 text-[10px] text-[var(--text-dim)] outline-none"
          >
            {filter.modes.map((id) => (
              <option key={id} value={id}>
                {optionLabel(modes, id, id)}
              </option>
            ))}
          </select>
        )}
        <Control
          provider={provider}
          filter={filter}
          name={filterName(filter)}
          caption={row.members.length > 1 ? filter.label : undefined}
          values={values}
          labels={refinement.labels[filter.name] ?? {}}
          onChange={(next, labels) => setFilter(provider, filter.name, next, labels)}
          onApply={onApply}
        />
      </div>
    );
  };
  const only = row.members.length === 1 ? row.members[0] : null;
  if (only !== null && only.input === "toggle") {
    return <div className="col-span-2 flex">{member(only)}</div>;
  }
  // A single plain control fits half the panel; a group, a checklist or a
  // typeahead needs its width.
  const narrow =
    only !== null &&
    only.modes.length === 0 &&
    only.input !== "suggest" &&
    only.input !== "result";
  return (
    <ControlRow label={row.label} wide={!narrow} group>
      <span className={`flex gap-1.5 ${row.members.every((m) => m.input === "toggle") ? "flex-col" : "items-start"}`}>
        {row.members.map(member)}
      </span>
    </ControlRow>
  );
}

/** What every filter control is given. The value is always a list, whatever
 *  sets it, so a control differs from another only in how it is drawn. */
interface FilterControlProps {
  provider: string;
  filter: FilterControl;
  /** What the control is called to a screen reader: the filter's full name. */
  name: string;
  /** What to say inside the control when it shares a row with others. */
  caption?: string;
  values: string[];
  /** What the chosen values are called, where they cannot be read. */
  labels: Record<string, string>;
  onChange: (values: string[], labels?: Record<string, string>) => void;
  onApply: () => void;
}

/** The control each value source is set by. A new value type is one row here
 *  and one arm of the engine's `ValueRule::admit`; nothing else tells filters
 *  apart. */
const CONTROLS: Record<FilterInput, (props: FilterControlProps) => ReactNode> = {
  toggle: ToggleControl,
  options: OptionsControl,
  integer: TypedControl,
  number: TypedControl,
  date: TypedControl,
  text: TypedControl,
  suggest: SuggestControl,
  result: ChosenValues,
};

function ToggleControl({ filter, values, onChange, onApply }: FilterControlProps) {
  return (
    <label className="flex items-center gap-1.5 text-[11px] text-[var(--text-main)]">
      <input
        type="checkbox"
        checked={values[0] === "true"}
        onChange={(e) => {
          onChange(e.target.checked ? ["true"] : []);
          onApply();
        }}
      />
      {filter.label}
    </label>
  );
}

/** One of a closed list, or several of it where the filter combines values. */
function OptionsControl({ filter, name, caption, values, onChange, onApply }: FilterControlProps) {
  const [search, setSearch] = useState("");
  const searchable = filter.options.length > 10;
  const query = searchable ? search.trim().toLowerCase() : "";
  const matches = filter.options.filter((option) =>
    option.label.toLowerCase().includes(query) || option.value.toLowerCase().includes(query),
  );
  const options = filter.options.filter((option) =>
    values.includes(option.value) || matches.includes(option),
  );

  return (
    <div className="flex min-w-0 flex-col gap-1">
      {searchable && (
        <input
          type="search"
          aria-label={`Search ${name}`}
          placeholder="Search…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") e.preventDefault();
          }}
          className={CONTROL_CLASS}
        />
      )}
      {filter.modes.length === 0 ? (
        <select
          aria-label={name}
          value={values[0] ?? ""}
          onChange={(e) => {
            onChange(e.target.value === "" ? [] : [e.target.value]);
            onApply();
          }}
          className={CONTROL_CLASS}
        >
          <option value="">{caption ?? "Any"}</option>
          {options.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      ) : (
        <div
          role="group"
          aria-label={name}
          className="flex max-h-28 flex-col gap-0.5 overflow-y-auto rounded border border-[var(--border-main)] bg-[var(--bg-sidebar)] px-1.5 py-1"
        >
          {options.map((option) => (
            <label key={option.value} className="flex items-center gap-1.5 text-[11px] text-[var(--text-main)]">
              <input
                type="checkbox"
                checked={values.includes(option.value)}
                onChange={(e) => {
                  onChange(
                    e.target.checked
                      ? [...values, option.value]
                      : values.filter((value) => value !== option.value),
                  );
                  onApply();
                }}
              />
              {option.label}
            </label>
          ))}
        </div>
      )}
      {matches.length === 0 && (
        <p role="status" className="text-[10px] text-[var(--text-dim)]">No matches</p>
      )}
    </div>
  );
}

const TYPED_INPUTS: Partial<Record<FilterInput, { type: string; step?: string; hint: string }>> = {
  integer: { type: "number", step: "1", hint: "Number" },
  number: { type: "number", step: "any", hint: "Number" },
  date: { type: "date", hint: "Date" },
  text: { type: "text", hint: "Words" },
};

/** A typed value. Applies when the field is left, and only if it changed while
 *  it held focus; Enter leaves it, so the two ways of finishing are one
 *  request, and a value typed a character at a time is asked about once. */
function TypedControl({ filter, name, caption, values, onChange, onApply }: FilterControlProps) {
  const value = values[0] ?? "";
  const atFocus = useRef(value);
  const shape = TYPED_INPUTS[filter.input];
  return (
    <input
      type={shape?.type ?? "text"}
      step={shape?.step}
      aria-label={name}
      placeholder={caption ?? shape?.hint}
      value={value}
      onFocus={() => {
        atFocus.current = value;
      }}
      onChange={(e) => onChange(e.target.value === "" ? [] : [e.target.value])}
      onBlur={() => {
        if (value !== atFocus.current) onApply();
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          e.currentTarget.blur();
        }
      }}
      className={CONTROL_CLASS}
    />
  );
}

/** The values chosen so far, each removable, called what they were called
 *  when they were chosen. */
function ChosenValues({ name, values, labels, onChange, onApply }: FilterControlProps) {
  if (values.length === 0) return null;
  return (
    <span className="flex flex-wrap gap-1">
      {values.map((value) => (
        <Tooltip key={value} content={labels[value] ?? value}>
          <button
            type="button"
            onClick={() => {
              onChange(values.filter((kept) => kept !== value));
              onApply();
            }}
            aria-label={`Remove ${labels[value] ?? value} from ${name}`}
            className="flex max-w-full items-center gap-1 rounded-full border border-[var(--border-strong)] bg-[var(--bg-active)] px-2 py-0.5 text-[10px] text-[var(--text-main)] transition-colors hover:border-red-400"
          >
            <span className="truncate">{labels[value] ?? value}</span>
            <X size={9} className="shrink-0" />
          </button>
        </Tooltip>
      ))}
    </span>
  );
}

/** How long typing must pause before the provider is asked. These are
 *  rate-limited services, and "hin", "hint" and "hinto" are one question. */
const SUGGEST_PAUSE_MS = 250;

/** A value chosen from what the provider suggests for what was typed. */
function SuggestControl(props: FilterControlProps) {
  const { provider, filter, name, caption, values, onChange, onApply } = props;
  const [text, setText] = useState("");
  const [suggestions, setSuggestions] = useState<FilterSuggestion[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const asked = useRef(0);
  const several = filter.modes.length > 0;

  useEffect(() => {
    const typed = text.trim();
    const request = ++asked.current;
    setError(null);
    if (typed.length < 2) {
      setSuggestions(null);
      return;
    }
    const timer = setTimeout(() => {
      api
        .literatureFilterSuggest(provider, filter.name, typed)
        .then((found) => {
          if (request === asked.current) setSuggestions(found);
        })
        .catch((reason) => {
          if (request !== asked.current) return;
          console.error(`filter suggestions for ${provider}/${filter.name} failed:`, reason);
          setSuggestions(null);
          setError(reason?.toString?.() ?? "");
        });
    }, SUGGEST_PAUSE_MS);
    return () => clearTimeout(timer);
  }, [text, provider, filter.name]);

  return (
    <div className="flex flex-col gap-1">
      <ChosenValues {...props} />
      <input
        type="text"
        aria-label={name}
        placeholder={caption ?? "Type to search"}
        value={text}
        onChange={(e) => setText(e.target.value)}
        className={CONTROL_CLASS}
      />
      {error !== null && <PaneError title="Suggestions could not be read" detail={error} />}
      {suggestions !== null && suggestions.length === 0 && (
        <p className="text-[10px] leading-snug text-[var(--text-muted)]">Nothing matches.</p>
      )}
      {suggestions !== null && suggestions.length > 0 && (
        <ul
          aria-label={`${name} suggestions`}
          className="flex max-h-36 flex-col overflow-y-auto rounded border border-[var(--border-main)] bg-[var(--bg-sidebar)]"
        >
          {suggestions
            .filter((suggestion) => !values.includes(suggestion.value))
            .map((suggestion) => (
              <li key={suggestion.value}>
                <button
                  type="button"
                  onClick={() => {
                    onChange(several ? [...values, suggestion.value] : [suggestion.value], {
                      [suggestion.value]: suggestion.label,
                    });
                    setText("");
                    setSuggestions(null);
                    onApply();
                  }}
                  className="flex w-full flex-col px-1.5 py-1 text-left transition-colors hover:bg-[var(--bg-active)]"
                >
                  <span className="text-[11px] text-[var(--text-main)]">{suggestion.label}</span>
                  {suggestion.hint !== null && (
                    <span className="truncate text-[10px] text-[var(--text-muted)]">
                      {suggestion.hint}
                    </span>
                  )}
                </button>
              </li>
            ))}
        </ul>
      )}
    </div>
  );
}

/** The filters that are set, one removable chip each, for when the panel is
 *  closed and the results would otherwise look unexplained. With more than one
 *  provider filtered, each chip is prefixed with the provider it belongs to. */
function ActiveFilters({
  options,
  refinements,
  listed,
  onClearFilter,
  onClearSort,
  onReset,
}: {
  options: LiteratureProviderInfo[];
  refinements: Record<string, Refinement>;
  listed: string[];
  onClearFilter: (provider: string, name: string) => void;
  onClearSort: (provider: string) => void;
  onReset: () => void;
}) {
  const chips: { key: string; text: string; clear: () => void }[] = [];
  for (const provider of listed) {
    const info = options.find((option) => option.provider === provider);
    const controls = info?.capabilities.browse ?? null;
    const refinement = refinements[provider];
    if (!info || controls === null || refinement === undefined) continue;
    const prefix = listed.length > 1 ? `${info.name} · ` : "";
    for (const filter of controls.filters) {
      const values = refinement.filters[filter.name];
      if (values === undefined) continue;
      chips.push({
        key: `${provider}:${filter.name}`,
        text: prefix + filterSummary(filter, values, refinement, controls.modes),
        clear: () => onClearFilter(provider, filter.name),
      });
    }
    if (refinement.sort !== null && controls.sort !== null) {
      chips.push({
        key: `${provider}:sort`,
        text: `${prefix}Sort: ${optionLabel(controls.sort.options, refinement.sort, refinement.sort)}`,
        clear: () => onClearSort(provider),
      });
    }
  }
  return (
    <div className="flex flex-wrap items-center gap-1" aria-label="Active filters">
      {chips.map((chip) => (
        <Tooltip key={chip.key} content={chip.text}>
          <button
            type="button"
            onClick={chip.clear}
            aria-label={`Remove ${chip.text}`}
            className="flex max-w-full items-center gap-1 rounded-full border border-[var(--border-strong)] bg-[var(--bg-active)] px-2 py-0.5 text-[10px] text-[var(--text-main)] transition-colors hover:border-red-400"
          >
            <span className="truncate">{chip.text}</span>
            <X size={9} className="shrink-0" />
          </button>
        </Tooltip>
      ))}
      {chips.length > 1 && (
        <button
          type="button"
          onClick={onReset}
          className="px-1 text-[10px] text-[var(--text-dim)] underline-offset-2 hover:text-[var(--text-main)] hover:underline"
        >
          Clear all
        </button>
      )}
    </div>
  );
}

/** How one set filter reads in a chip: its name, how its values are combined
 *  where that is not the usual way, and the values as a person would say
 *  them. */
function filterSummary(
  filter: FilterControl,
  values: string[],
  refinement: Refinement,
  modes: ControlOption[],
): string {
  if (filter.input === "toggle") return filter.label;
  const labels = refinement.labels[filter.name] ?? {};
  const said = values
    .map((value) => optionLabel(filter.options, value, labels[value] ?? value))
    .join(", ");
  const mode = refinement.modes[filter.name];
  const how =
    mode !== undefined && mode !== filter.modes[0]
      ? ` (${optionLabel(modes, mode, mode).toLowerCase()})`
      : "";
  return `${filterName(filter)}${how}: ${said}`;
}

const CONTROL_CLASS =
  "w-full rounded border border-[var(--border-main)] bg-[var(--bg-sidebar)] px-1.5 py-1 text-[11px] text-[var(--text-main)] outline-none focus:border-[var(--border-strong)]";

/** A labelled control. A row holding several controls is a group and not a
 *  `<label>`, which would name only the first of them. */
function ControlRow({
  label,
  wide = false,
  group = false,
  children,
}: {
  label: string;
  wide?: boolean;
  group?: boolean;
  children: ReactNode;
}) {
  const heading = (
    <span className="text-[9px] font-bold uppercase tracking-wider text-[var(--text-dim)]">
      {label}
    </span>
  );
  const className = `flex min-w-0 flex-col gap-0.5 ${wide ? "col-span-2" : ""}`;
  return group ? (
    <div className={className}>
      {heading}
      {children}
    </div>
  ) : (
    <label className={className}>
      {heading}
      {children}
    </label>
  );
}

function optionLabel(
  options: readonly { value: string; label: string }[],
  value: string,
  fallback: string,
): string {
  return options.find((option) => option.value === value)?.label ?? fallback;
}

/**
 * A provider's filtered works, under its name like any other provider's
 * answer, with the next page one press away.
 *
 * While the first page is on its way or has failed there is no answer yet; the
 * heading and the reason are shown either way, so a refinement that is asking
 * does not look like one that was ignored.
 */
function ListingBody({ provider, name }: { provider: string; name: string }) {
  const { readOnly } = useCatalogueAdd();
  const listing = useCatalogueSearch((s) => s.listings[provider]);
  const more = useCatalogueSearch((s) => s.browseMore);
  const request = listing?.request ?? null;
  const answer = listing?.answer ?? null;
  const loading = listing?.loading ?? false;
  const error = listing?.error ?? null;
  return (
    <div className="flex flex-col" aria-label={`${name} listing`}>
      <h4 className="mt-2 flex items-baseline gap-1.5 border-b border-[var(--border-strong)] pb-1 text-[10px] font-bold uppercase tracking-wider text-[var(--text-main)]">
        {name}
        <span className="font-normal normal-case tracking-normal text-[var(--text-muted)]">
          filtered
          {answer !== null &&
            ` · ${answer.results.length.toLocaleString()}${
              // A page of ten out of twelve thousand is a different thing from
              // ten in all, so the total is said where the provider gives one.
              answer.total !== null && answer.total > answer.results.length
                ? ` of ${answer.total.toLocaleString()}`
                : ""
            }`}
        </span>
        {/* Followable as soon as it is asked: a listing waited on for
            something not yet published has nothing to show. */}
        {request !== null && !readOnly && <FollowButton provider={provider} name={name} request={request} />}
      </h4>
      {answer === null && loading && <Spinner />}
      {error !== null && !loading && (
        <PaneError className="my-2" title={`${name} could not list works`} detail={error} />
      )}
      {answer !== null &&
        (answer.results.length === 0 ? (
          <Note>Nothing in {name} matches these filters.</Note>
        ) : (
          <div className="divide-y divide-[var(--border-main)]">
            {answer.results.map((work) => (
              <CatalogueCandidate key={work.id} provider={provider} work={work} />
            ))}
          </div>
        ))}
      {answer !== null && answer.repeated > 0 && !loading && (
        <RepeatedPage name={name} page={answer.page} count={answer.repeated} more={!answer.exhausted} />
      )}
      {answer !== null && !answer.exhausted && (
        <button
          type="button"
          onClick={() => void more(provider)}
          disabled={loading}
          aria-label={`Load more filtered ${name}`}
          className="mt-1.5 self-start rounded border border-[var(--border-main)] bg-[var(--bg-app)] px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider text-[var(--text-dim)] transition-colors hover:text-[var(--text-main)] disabled:opacity-50"
        >
          {loading ? "Loading" : "Load more"}
        </button>
      )}
    </div>
  );
}

/** An entry with neither results nor an error breaks the response contract.
 *  It is reported as a failure rather than read as "nothing found". */
function providerAnswerMalformed(provider: string): string {
  console.error(`literature search: provider ${provider} answered with neither results nor an error`);
  return "the answer carried neither results nor an error";
}

/**
 * Every selected provider's part of the answer, in the registry's order and each under its own name: a filtered listing for a provider with
 * filters set, otherwise its answer to the keyword.
 *
 * The held answers can cover more providers than the selection admits —
 * narrowing the selection hides a provider rather than re-asking the rest — so
 * what is listed is the intersection, not everything that replied.
 */
function ProviderResults({
  answer,
  listed,
  providerOptions,
  selection,
}: {
  answer: LiteratureAnswer | null;
  listed: string[];
  providerOptions: LiteratureProviderInfo[];
  selection: Selection<string>;
}) {
  // No source being on is a setting, not a search result: saying "nothing
  // found" would send someone rephrasing a query no index ever saw.
  if (answer !== null && answer.providers.length === 0 && listed.length === 0) {
    return (
      <Note>
        No sources enabled. Enable sources in Settings › Integrations.
      </Note>
    );
  }
  const known = enabledProviderIds(providerOptions).filter((id) => selects(selection, id));
  // An answer from a provider the list does not know is kept, at the end,
  // rather than dropped: the answer is what the backend said, and the list may
  // be older than it.
  const order = [
    ...known,
    ...(answer?.providers ?? [])
      .map((entry) => entry.provider)
      .filter((id) => !known.includes(id) && selects(selection, id)),
  ];
  return (
    <div className="flex flex-col">
      {order.map((id) => {
        const info = providerOptions.find((option) => option.provider === id);
        if (listed.includes(id)) {
          return <ListingBody key={id} provider={id} name={info?.name ?? id} />;
        }
        const entry = answer?.providers.find((candidate) => candidate.provider === id);
        if (answer === null || entry === undefined) return null;
        return (
          <ProviderEntry
            key={id}
            answer={answer}
            entry={entry}
            paged={info?.capabilities.paged_search === true}
            grain={info?.mirror?.grain ?? null}
          />
        );
      })}
    </div>
  );
}

/** One provider's answer to the keyword, with its next page one press away
 *  where the provider can be read on. Any answer can be followed: through the
 *  provider's listing where it takes a keyword, through its search otherwise. */
function ProviderEntry({
  answer,
  entry,
  paged,
  grain,
}: {
  answer: LiteratureAnswer;
  entry: LiteratureProviderAnswer;
  paged: boolean;
  /** What a learning catalogue holds; null for any other provider. */
  grain: CatalogueGrain | null;
}) {
  const { readOnly } = useCatalogueAdd();
  const moreLoading = useCatalogueSearch((s) => s.literatureMore);
  const moreError = useCatalogueSearch((s) => s.literatureMoreError);
  const loadMore = useCatalogueSearch((s) => s.loadMoreLiterature);
  return (
    <div className="flex flex-col">
      {/* The provider is the strongest label in the pane: it says whose
          index a row came from, and for most rows it is the only thing that
          does. So it reads bright and sits on a rule of its own, rather than
          as a dim line that scanned as part of the row beneath. A catalogue
          says beside its name what it is a catalogue of. */}
      <h4 className="mt-2 flex items-baseline gap-1.5 border-b border-[var(--border-strong)] pb-1 text-[10px] font-bold uppercase tracking-wider text-[var(--text-main)]">
        {entry.name}
        {(grain !== null || entry.results !== null) && (
          <span className="font-normal normal-case tracking-normal text-[var(--text-muted)]">
            {[grain !== null ? GRAIN_LABELS[grain] : null, entry.results?.length ?? null]
              .filter((part) => part !== null)
              .join(" · ")}
          </span>
        )}
        {!readOnly && (
          <FollowButton provider={entry.provider} name={entry.name} request={{ query: answer.query }} />
        )}
      </h4>
      {entry.error !== null || entry.results === null ? (
        <PaneError
          className="my-2"
          title={`${entry.name} could not answer`}
          detail={entry.error ?? providerAnswerMalformed(entry.provider)}
        />
      ) : entry.results.length === 0 ? (
        <Note>
          {entry.name} returned nothing for “{answer.query}”.
        </Note>
      ) : (
        <div className="divide-y divide-[var(--border-main)]">
          {entry.results.map((work) => (
            <CatalogueCandidate key={work.id} provider={entry.provider} work={work} />
          ))}
        </div>
      )}
      {moreError[entry.provider] !== undefined && (
        <PaneError
          className="my-2"
          title={`${entry.name} could not read the next page`}
          detail={moreError[entry.provider]}
        />
      )}
      {(answer.pages[entry.provider]?.repeated ?? 0) > 0 && !moreLoading.includes(entry.provider) && (
        <RepeatedPage
          name={entry.name}
          page={answer.pages[entry.provider].page}
          count={answer.pages[entry.provider].repeated}
          more={!answer.pages[entry.provider].exhausted}
        />
      )}
      {entry.results !== null &&
        entry.results.length > 0 &&
        paged &&
        answer.pages[entry.provider]?.exhausted === false && (
          <button
            type="button"
            onClick={() => void loadMore(entry.provider)}
            disabled={moreLoading.includes(entry.provider)}
            aria-label={`Load more from ${entry.name}`}
            className="mt-1.5 self-start rounded border border-[var(--border-main)] bg-[var(--bg-app)] px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider text-[var(--text-dim)] transition-colors hover:text-[var(--text-main)] disabled:opacity-50"
          >
            {moreLoading.includes(entry.provider) ? "Loading" : "Load more"}
          </button>
        )}
    </div>
  );
}
