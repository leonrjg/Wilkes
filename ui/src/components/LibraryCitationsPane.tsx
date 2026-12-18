import type React from "react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronRight, FileText, Loader, Search, X } from "react-feather";
import { Tooltip } from "@leonrjg/wilkes-reader";
import type {
  CitationGraph,
  CitationGraphDocument,
  ExternalCitedWork,
  FileEntry,
  FileMatches,
} from "../lib/types";
import {
  documentLabel,
  documentYear,
  externalLabel,
  layoutCitationGraph,
  type GraphNode,
} from "../lib/utils/citationGraphLayout";
import { api } from "../services";
import { useCatalogueStore } from "../stores/useCatalogueStore";
import {
  citationQueryKey,
  MIN_EXTERNAL_CITATION_OPTIONS,
  useCitationsStore,
  type CitationScope,
  type CitationView,
} from "../stores/useCitationsStore";
import { useSearchStore } from "../stores/useSearchStore";
import { useSettingsStore } from "../stores/useSettingsStore";
import { useViewerStore } from "../stores/useViewerStore";
import { useToasts } from "./Toast";
import { PaneError } from "./PaneError";

/** The citation graph of the current folder or the whole library: what is
 *  cited most within it, what it cites most that it does not hold, the two
 *  drawn by year, and how much of the scope the graph covers. */
export default function LibraryCitationsPane() {
  const { addToast } = useToasts();
  const directory = useSettingsStore((state) => state.directory);
  const scope = useCitationsStore((state) => state.scope);
  const view = useCitationsStore((state) => state.view);
  const minExternal = useCitationsStore((state) => state.minExternalCitations);
  const loading = useCitationsStore((state) => state.loading);
  const error = useCitationsStore((state) => state.error);
  const graph = useCitationsStore((state) => state.graph);
  const loadedKey = useCitationsStore((state) => state.loadedKey);
  const fetching = useCitationsStore((state) => state.fetching);
  const setScope = useCitationsStore((state) => state.setScope);
  const setView = useCitationsStore((state) => state.setView);
  const setMinExternal = useCitationsStore((state) => state.setMinExternalCitations);
  const load = useCitationsStore((state) => state.load);
  const fetchMissing = useCitationsStore((state) => state.fetchMissing);
  const closePane = useCitationsStore((state) => state.closePane);
  const showResultSet = useSearchStore((state) => state.showResultSet);
  const openFile = useViewerStore((state) => state.openFile);
  const searchInPane = useCatalogueStore((state) => state.searchInPane);
  const [refreshVersion, setRefreshVersion] = useState(0);

  useEffect(() => {
    if (!directory) return;
    load(directory).catch((error) => {
      console.error("Failed to build citation graph:", error);
    });
  }, [directory, scope, minExternal, refreshVersion, load]);

  // Metadata and references fill in the background, after a listing or a
  // fetch. Rebuild once a burst of updates settles rather than per update.
  useEffect(() => {
    let mounted = true;
    let timeout: number | undefined;
    let unlisten: (() => void) | undefined;
    api
      .onFileMetadataUpdated(() => {
        window.clearTimeout(timeout);
        timeout = window.setTimeout(() => {
          if (mounted) setRefreshVersion((version) => version + 1);
        }, 1500);
      })
      .then((nextUnlisten) => {
        if (mounted) unlisten = nextUnlisten;
        else nextUnlisten();
      });
    return () => {
      mounted = false;
      window.clearTimeout(timeout);
      unlisten?.();
    };
  }, []);

  const current =
    directory && loadedKey === citationQueryKey(scope, directory, minExternal) ? graph : null;
  const here = scope === "root" ? "this folder" : "your library";

  const showFiles = async (entries: FileEntry[], subject: string) => {
    const results: FileMatches[] = entries.map((entry) => ({
      path: entry.path,
      file_type: entry.file_type,
      title: entry.title,
      matches: [],
    }));
    await showResultSet(results, { kind: "citations", subject });
  };

  const onFetchMissing = async () => {
    if (!directory) return;
    try {
      const queued = await fetchMissing(directory);
      addToast(
        queued === 0
          ? "Every document's references have been asked for"
          : `Fetching references for ${queued} ${queued === 1 ? "document" : "documents"}`,
        { type: "info" },
      );
    } catch (error) {
      console.error("Failed to fetch missing references:", error);
      addToast(error instanceof Error ? error.message : String(error), { type: "error" });
    }
  };


  const onFind = (work: ExternalCitedWork) =>
    void searchInPane(work.reference.title ?? work.reference.doi);

  return (
    <aside
      aria-label="Library citations"
      className="flex h-full flex-col border-l border-[var(--border-main)] bg-[var(--bg-sidebar)]"
    >
      <header className="flex flex-col gap-2 border-b border-[var(--border-main)] p-2">
        <div className="flex items-center gap-2">
          <h2 className="min-w-0 flex-1 truncate text-xs font-semibold text-[var(--text-main)]">
            Citations
          </h2>
          <Segmented<CitationScope>
            label="Citation scope"
            value={scope}
            onChange={setScope}
            options={[
              ["root", "This folder"],
              ["library", "Library"],
            ]}
          />
          <Tooltip content="Close citations">
            <button
              type="button"
              aria-label="Close citations"
              onClick={closePane}
              className="flex h-7 w-7 flex-shrink-0 items-center justify-center rounded border border-[var(--border-main)] bg-[var(--bg-active)] text-[var(--text-muted)] hover:text-[var(--text-main)]"
            >
              <X size={14} />
            </button>
          </Tooltip>
        </div>
        <Segmented<CitationView>
          label="Citation view"
          value={view}
          onChange={setView}
          stretch
          options={[
            ["cited", "Most cited", current ? citedCount(current) : undefined],
            ["external", "Not held", current?.external.length],
            ["graph", "Graph"],
          ]}
        />
        {current && (
          <CoverageNotice
            graph={current}
            fetching={fetching}
            onFetchMissing={() => void onFetchMissing()}
            onShowWithoutDoi={() =>
              void showFiles(current.without_doi, "Documents without a DOI")
            }
          />
        )}
      </header>

      <div className="min-h-0 flex-1 overflow-auto custom-scrollbar">
        {!directory && (
          <p className="p-3 text-xs text-[var(--text-dim)]">Choose a folder to see its citations.</p>
        )}
        {directory && loading && !current && (
          <div className="flex items-center gap-2 p-3 text-xs text-[var(--text-dim)]">
            <Loader size={13} className="animate-spin" />
            Reading citations…
          </div>
        )}
        {directory && !loading && error && (
          <PaneError className="m-3" title="The citations could not be read" detail={error} />
        )}
        {current && current.documents.length === 0 && (
          <p className="p-3 text-xs text-[var(--text-dim)]">
            No document in {here} has a DOI yet, so none can be joined by citation.
          </p>
        )}
        {current && current.documents.length > 0 && view === "cited" && (
          <MostCitedList
            graph={current}
            here={here}
            onOpen={(path) => openFile(path)}
            onShowFiles={(entries, subject) => void showFiles(entries, subject)}
          />
        )}
        {current && current.documents.length > 0 && view === "external" && (
          <NotHeldList
            graph={current}
            here={here}
            minExternal={minExternal}
            onMinExternalChange={setMinExternal}
            onOpen={(path) => openFile(path)}
            onFind={onFind}
          />
        )}
        {current && current.documents.length > 0 && view === "graph" && (
          <CitationGraphView
            graph={current}
            here={here}
            onOpen={(path) => openFile(path)}
            onFind={onFind}
          />
        )}
      </div>
    </aside>
  );
}

/** How many documents in the scope another one in it cites. */
function citedCount(graph: CitationGraph) {
  return graph.documents.filter((document) => document.cited_by.length > 0).length;
}

function Segmented<T extends string>({
  label,
  value,
  options,
  onChange,
  stretch = false,
}: {
  label: string;
  value: T;
  /** Value, text, and a count drawn beside the text when known. */
  options: [T, string, number?][];
  onChange: (value: T) => void;
  /** Share the full width equally rather than fit the text. */
  stretch?: boolean;
}) {
  return (
    <div
      role="group"
      aria-label={label}
      className={`${stretch ? "flex" : "inline-flex flex-shrink-0"} overflow-hidden rounded border border-[var(--border-main)] bg-[var(--bg-active)]`}
    >
      {options.map(([option, text, count], index) => (
        <button
          key={option}
          type="button"
          aria-pressed={value === option}
          aria-label={count === undefined ? undefined : `${text}, ${count}`}
          onClick={() => onChange(option)}
          className={`flex items-center justify-center gap-1 whitespace-nowrap px-2 py-1 text-[11px] ${stretch ? "min-w-0 flex-1" : ""} ${index > 0 ? "border-l border-[var(--border-main)]" : ""} ${
            value === option
              ? "bg-[var(--bg-header)] font-medium text-[var(--text-main)]"
              : "text-[var(--text-muted)] hover:text-[var(--text-main)]"
          }`}
        >
          {text}
          {count !== undefined && (
            <span className="text-[10px] font-normal tabular-nums text-[var(--text-dim)]">
              {count.toLocaleString()}
            </span>
          )}
        </button>
      ))}
    </div>
  );
}

/** How much of the scope the graph covers, drawn whenever it is not all of
 *  it: a partial graph must not read as a complete one. */
function CoverageNotice({
  graph,
  fetching,
  onFetchMissing,
  onShowWithoutDoi,
}: {
  graph: CitationGraph;
  fetching: boolean;
  onFetchMissing: () => void;
  onShowWithoutDoi: () => void;
}) {
  const { coverage } = graph;
  const missing = coverage.with_doi - coverage.references_fetched;
  const complete =
    missing === 0 &&
    coverage.pending_metadata === 0 &&
    coverage.metadata_unavailable === 0 &&
    graph.without_doi.length === 0;
  const share = (count: number) =>
    coverage.files === 0 ? 0 : (100 * Math.max(0, count)) / coverage.files;
  const segments = [
    { key: "fetched", count: coverage.references_fetched, color: "var(--accent-blue)", opacity: 1 },
    { key: "missing", count: missing, color: "var(--accent-blue)", opacity: 0.35 },
    { key: "pending", count: coverage.pending_metadata, color: "var(--text-dim)", opacity: 0.6 },
    { key: "unavailable", count: coverage.metadata_unavailable, color: "var(--accent-red)", opacity: 0.6 },
  ];

  return (
    <div role="status" className="flex flex-col gap-1.5 text-[11px] leading-snug">
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-[var(--text-muted)]">
          {coverage.with_doi.toLocaleString()} of {coverage.files.toLocaleString()} files have a
          DOI
        </span>
        <span className="flex-shrink-0 text-[10px] text-[var(--text-dim)]">
          {graph.edges.length.toLocaleString()}{" "}
          {graph.edges.length === 1 ? "link" : "links"} between them
        </span>
      </div>
      <div
        aria-hidden
        className="flex h-1 w-full overflow-hidden rounded-full bg-[var(--bg-active)]"
      >
        {segments.map((segment) => (
          <div
            key={segment.key}
            style={{
              width: `${share(segment.count)}%`,
              background: segment.color,
              opacity: segment.opacity,
            }}
          />
        ))}
      </div>
      {!complete && (
        <ul className="flex flex-wrap gap-x-3 gap-y-0.5 text-[10px] text-[var(--text-dim)]">
          <CoverageItem color="var(--accent-blue)">
            {coverage.references_fetched.toLocaleString()} with references
          </CoverageItem>
          {missing > 0 && (
            <CoverageItem color="var(--accent-blue)" faded>
              {missing.toLocaleString()} without
              {coverage.references_provider && (
                <button
                  type="button"
                  disabled={fetching}
                  onClick={onFetchMissing}
                  className="ml-1 text-[var(--accent-blue)] hover:underline disabled:opacity-50"
                >
                  {fetching ? "Fetching…" : "Fetch"}
                </button>
              )}
            </CoverageItem>
          )}
          {coverage.pending_metadata > 0 && (
            <CoverageItem color="var(--text-dim)">
              {coverage.pending_metadata.toLocaleString()} still being read
            </CoverageItem>
          )}
          {coverage.metadata_unavailable > 0 && (
            <CoverageItem color="var(--accent-red)">
              {coverage.metadata_unavailable.toLocaleString()} cannot be read
            </CoverageItem>
          )}
          {graph.without_doi.length > 0 && (
            <CoverageItem color="var(--bg-active)" outlined>
              {graph.without_doi.length.toLocaleString()} without a DOI, left out
              <button
                type="button"
                onClick={onShowWithoutDoi}
                className="ml-1 text-[var(--accent-blue)] hover:underline"
              >
                Show
              </button>
            </CoverageItem>
          )}
        </ul>
      )}
      {missing > 0 && !coverage.references_provider && (
        <p className="text-[10px] text-[var(--text-dim)]">
          No enabled integration fetches references; turn on OpenAlex in Settings › Integrations.
        </p>
      )}
    </div>
  );
}

function CoverageItem({
  color,
  faded = false,
  outlined = false,
  children,
}: {
  color: string;
  faded?: boolean;
  /** For the bar's empty track, which is too pale to show as a dot alone. */
  outlined?: boolean;
  children: React.ReactNode;
}) {
  return (
    <li className="flex items-center gap-1">
      <span
        aria-hidden
        className="inline-block h-1.5 w-1.5 flex-shrink-0 rounded-full"
        style={{
          background: color,
          opacity: faded ? 0.35 : 1,
          boxShadow: outlined ? "inset 0 0 0 1px var(--border-strong)" : undefined,
        }}
      />
      <span>{children}</span>
    </li>
  );
}

function MostCitedList({
  graph,
  here,
  onOpen,
  onShowFiles,
}: {
  graph: CitationGraph;
  here: string;
  onOpen: (path: string) => void;
  onShowFiles: (entries: FileEntry[], subject: string) => void;
}) {
  const mostCited = useMemo(
    () =>
      graph.documents
        .filter((document) => document.cited_by.length > 0)
        .sort(
          (a, b) =>
            b.cited_by.length - a.cited_by.length ||
            documentLabel(a).localeCompare(documentLabel(b)),
        ),
    [graph],
  );
  const unconnected = useMemo(() => {
    const linked = new Set<number>();
    for (const edge of graph.edges) {
      linked.add(edge.source);
      linked.add(edge.target);
    }
    return graph.documents.filter(
      (document, index) => document.references_fetched && !linked.has(index),
    );
  }, [graph]);
  const max = mostCited[0]?.cited_by.length ?? 0;

  return (
    <>
      <ListCaption>Documents in {here}, by how many others here cite them.</ListCaption>
      {mostCited.length === 0 ? (
        <EmptyList>No document here cites another one here yet.</EmptyList>
      ) : (
        <ul>
          {mostCited.map((document) => (
            <li key={document.doi}>
              <CitationRow
                {...documentRowProps(document)}
                count={document.cited_by.length}
                max={max}
                citing={document.cited_by.map((source) => graph.documents[source])}
                onActivate={() => onOpen(document.entries[0].path)}
                onOpen={onOpen}
              />
            </li>
          ))}
        </ul>
      )}
      {unconnected.length > 0 && (
        <button
          type="button"
          className="block w-full px-3 py-2 text-left text-[10px] text-[var(--text-dim)] hover:text-[var(--text-main)]"
          onClick={() =>
            onShowFiles(
              unconnected.flatMap((document) => document.entries),
              `Documents with no citation links in ${here}`,
            )
          }
        >
          {unconnected.length} with no links to others here ·{" "}
          <span className="text-[var(--accent-blue)]">Show</span>
        </button>
      )}
    </>
  );
}

function NotHeldList({
  graph,
  here,
  minExternal,
  onMinExternalChange,
  onOpen,
  onFind,
}: {
  graph: CitationGraph;
  here: string;
  minExternal: number;
  onMinExternalChange: (min: number) => void;
  onOpen: (path: string) => void;
  onFind: (work: ExternalCitedWork) => void;
}) {
  const max = graph.external[0]?.cited_by.length ?? 0;
  return (
    <>
      <div className="flex items-center gap-2 px-3 pb-1 pt-2">
        <p className="min-w-0 flex-1 text-[10px] leading-snug text-[var(--text-dim)]">
          Works {here} cites but does not hold.
        </p>
        <label className="flex flex-shrink-0 items-center gap-1 text-[10px] text-[var(--text-dim)]">
          Cited by ≥
          <select
            aria-label="Minimum citations for outside works"
            value={minExternal}
            onChange={(event) => onMinExternalChange(Number(event.target.value))}
            className="rounded border border-[var(--border-main)] bg-[var(--bg-app)] px-1 text-[10px] text-[var(--text-main)]"
          >
            {MIN_EXTERNAL_CITATION_OPTIONS.map((option) => (
              <option key={option} value={option}>
                {option}
              </option>
            ))}
          </select>
        </label>
      </div>
      {graph.external.length === 0 ? (
        <EmptyList>
          {graph.external_total === 0
            ? "No outside work is cited here yet."
            : `None of the ${graph.external_total} outside works is cited ${minExternal} times or more.`}
        </EmptyList>
      ) : (
        <ul>
          {graph.external.map((work) => (
            <li key={work.reference.doi}>
              <CitationRow
                {...externalRowProps(work)}
                count={work.cited_by.length}
                max={max}
                citing={work.cited_by.map((source) => graph.documents[source])}
                action={externalAction(work, onOpen, onFind)}
                onOpen={onOpen}
              />
            </li>
          ))}
        </ul>
      )}
      {graph.external_total > graph.external.length && (
        <p className="px-3 py-2 text-[10px] text-[var(--text-dim)]">
          {(graph.external_total - graph.external.length).toLocaleString()} more cited fewer than{" "}
          {minExternal} {minExternal === 1 ? "time" : "times"}.
        </p>
      )}
    </>
  );
}

function ListCaption({ children }: { children: React.ReactNode }) {
  return (
    <p className="px-3 pb-1 pt-2 text-[10px] leading-snug text-[var(--text-dim)]">{children}</p>
  );
}

function EmptyList({ children }: { children: React.ReactNode }) {
  return <p className="px-3 py-2 text-[11px] text-[var(--text-dim)]">{children}</p>;
}

/** What a row shows of a work, whether held in the scope or not. */
interface RowSubject {
  title: string;
  /** The title is a DOI, for want of one. */
  titleIsDoi: boolean;
  byline: string;
  doi: string;
  inLibrary: boolean;
}

function documentRowProps(document: CitationGraphDocument): RowSubject {
  const entry = document.entries[0];
  const year = documentYear(document);
  return {
    title: documentLabel(document),
    titleIsDoi: false,
    byline: [entry.author, year?.toString()].filter(Boolean).join(" · "),
    doi: document.doi,
    inLibrary: false,
  };
}

function externalRowProps(work: ExternalCitedWork): RowSubject {
  const { reference } = work;
  return {
    title: externalLabel(work),
    titleIsDoi: reference.title === null,
    byline: [reference.authors, reference.year?.toString(), reference.venue]
      .filter(Boolean)
      .join(" · "),
    doi: reference.doi,
    inLibrary: work.library_entry !== null,
  };
}

interface RowAction {
  label: string;
  tooltip: string;
  icon: typeof Search;
  onClick: () => void;
}

/** A work held elsewhere in the library opens; any other is searched for. */
function externalAction(
  work: ExternalCitedWork,
  onOpen: (path: string) => void,
  onFind: (work: ExternalCitedWork) => void,
): RowAction {
  const entry = work.library_entry;
  return entry
    ? {
        label: `Open ${externalLabel(work)}`,
        tooltip: "Open this work from your library",
        icon: FileText,
        onClick: () => onOpen(entry.path),
      }
    : {
        label: `Find ${externalLabel(work)}`,
        tooltip: "Search the literature pane for this work",
        icon: Search,
        onClick: () => onFind(work),
      };
}

/** One cited work: how often it is cited here, what it is, and, unfolded,
 *  which documents here cite it. */
function CitationRow({
  title,
  titleIsDoi,
  byline,
  doi,
  inLibrary,
  count,
  max,
  citing,
  action,
  onActivate,
  onOpen,
  initiallyExpanded = false,
}: RowSubject & {
  count: number;
  /** The highest count in the list, which fills the count's bar. */
  max: number;
  citing: CitationGraphDocument[];
  action?: RowAction;
  /** What clicking the row itself does; absent, it unfolds the citing list. */
  onActivate?: () => void;
  onOpen: (path: string) => void;
  initiallyExpanded?: boolean;
}) {
  const [expanded, setExpanded] = useState(initiallyExpanded);
  const toggle = () => setExpanded((value) => !value);
  const citingLabel = `Cited by ${count} here`;
  return (
    <div className="group border-b border-[var(--border-main)] last:border-b-0">
      <div className="flex items-start gap-2 px-3 py-2 hover:bg-[var(--bg-active)]">
        <Tooltip content={citingLabel}>
          <div className="flex w-7 flex-shrink-0 flex-col items-end gap-1 pt-px">
            <span className="text-[13px] font-semibold leading-none tabular-nums text-[var(--text-main)]">
              {count.toLocaleString()}
            </span>
            <span aria-hidden className="h-0.5 w-full overflow-hidden rounded-full bg-[var(--bg-active)]">
              <span
                className="block h-full rounded-full bg-[var(--accent-blue)]"
                style={{ width: `${max === 0 ? 0 : (100 * count) / max}%` }}
              />
            </span>
          </div>
        </Tooltip>
        <button
          type="button"
          onClick={onActivate ?? toggle}
          className="min-w-0 flex-1 text-left"
        >
          <Tooltip content={doi} size="wide">
            <span
              className={`line-clamp-2 text-[11px] font-medium leading-snug text-[var(--text-main)] ${
                titleIsDoi ? "break-all font-mono" : "break-words"
              } ${onActivate ? "group-hover:underline" : ""}`}
            >
              {title}
            </span>
          </Tooltip>
          {(byline || inLibrary) && (
            <span className="mt-0.5 flex min-w-0 items-center gap-1 text-[10px] text-[var(--text-dim)]">
              {byline && <span className="min-w-0 truncate">{byline}</span>}
              {inLibrary && (
                <span className="flex-shrink-0 rounded bg-[var(--bg-active)] px-1 text-[var(--accent-blue)]">
                  in library
                </span>
              )}
            </span>
          )}
        </button>
        {action && (
          <Tooltip content={action.tooltip}>
            <button
              type="button"
              onClick={action.onClick}
              aria-label={action.label}
              className={ROW_BUTTON_CLASS}
            >
              <action.icon size={12} />
            </button>
          </Tooltip>
        )}
        <Tooltip content={expanded ? "Hide who cites it" : "Show who cites it"}>
          <button
            type="button"
            aria-expanded={expanded}
            aria-label={citingLabel}
            onClick={toggle}
            className={ROW_BUTTON_CLASS}
          >
            {expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          </button>
        </Tooltip>
      </div>
      {expanded && (
        <ul className="mb-2 ml-12 mr-3 flex flex-col border-l border-[var(--border-main)]">
          {citing.map((source) => (
            <li key={source.doi}>
              <button
                type="button"
                onClick={() => onOpen(source.entries[0].path)}
                className="flex w-full items-baseline gap-2 py-0.5 pl-2 text-left text-[10px] text-[var(--text-muted)] hover:text-[var(--text-main)]"
              >
                <span className="min-w-0 flex-1 truncate">{documentLabel(source)}</span>
                <span className="flex-shrink-0 tabular-nums text-[var(--text-dim)]">
                  {documentYear(source) ?? ""}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

const ROW_BUTTON_CLASS =
  "flex h-6 w-6 flex-shrink-0 items-center justify-center rounded text-[var(--text-dim)] transition-colors hover:bg-[var(--bg-header)] hover:text-[var(--text-main)]";

/** The year-axis drawing of the graph. Older work is to the left, so every
 *  citation runs leftward or within a year's column. A work picked on it is
 *  described below, where it can be opened or searched for. */
function CitationGraphView({
  graph,
  here,
  onOpen,
  onFind,
}: {
  graph: CitationGraph;
  here: string;
  onOpen: (path: string) => void;
  onFind: (work: ExternalCitedWork) => void;
}) {
  // The drawing spreads to the pane's width, and follows it as it is resized.
  const frameRef = useRef<HTMLDivElement>(null);
  const [frameWidth, setFrameWidth] = useState(0);
  useLayoutEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;
    setFrameWidth(frame.clientWidth);
    const observer = new ResizeObserver(() => setFrameWidth(frame.clientWidth));
    observer.observe(frame);
    return () => observer.disconnect();
  }, []);
  const layout = useMemo(() => layoutCitationGraph(graph, frameWidth), [graph, frameWidth]);
  const [hovered, setHovered] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const byKey = useMemo(
    () => new Map(layout.nodes.map((node) => [node.key, node])),
    [layout],
  );
  // A rebuilt graph may no longer hold the picked work.
  const selectedNode = selected ? (byKey.get(selected) ?? null) : null;
  const focus = hovered ?? selectedNode?.key ?? null;
  const neighbours = useMemo(() => {
    if (!focus) return null;
    const keys = new Set([focus]);
    for (const edge of layout.edges) {
      if (edge.from === focus) keys.add(edge.to);
      if (edge.to === focus) keys.add(edge.from);
    }
    return keys;
  }, [focus, layout]);

  const pick = (node: GraphNode) =>
    setSelected((current) => (current === node.key ? null : node.key));
  const shownDocuments = layout.nodes.filter((node) => node.kind === "document").length;

  return (
    <div className="flex flex-col gap-2 p-2">
      <div
        ref={frameRef}
        className="overflow-x-auto rounded border border-[var(--border-main)] bg-[var(--bg-app)] pb-1 custom-scrollbar"
      >
        <svg
          role="img"
          aria-label={`Citation graph by year: ${layout.nodes.length} works, ${layout.edges.length} citations`}
          width={layout.width}
          height={layout.height}
          className="mx-auto block"
          onClick={(event) => {
            if (event.target === event.currentTarget) setSelected(null);
          }}
        >
          <defs>
            <marker
              id="citation-arrow"
              viewBox="0 0 6 6"
              refX="5"
              refY="3"
              markerWidth="5"
              markerHeight="5"
              orient="auto-start-reverse"
            >
              <path d="M0,0 L6,3 L0,6 z" style={{ fill: "var(--text-dim)" }} />
            </marker>
          </defs>
          {layout.columns.map((column) => (
            <line
              key={`grid-${column.label}`}
              x1={column.x}
              x2={column.x}
              y1={0}
              y2={layout.axisY}
              style={{ stroke: "var(--border-main)", strokeDasharray: "1 3" }}
            />
          ))}
          {layout.edges.map((edge) => {
            const from = byKey.get(edge.from)!;
            const to = byKey.get(edge.to)!;
            const active = focus !== null && (edge.from === focus || edge.to === focus);
            return (
              <path
                key={`${edge.from}-${edge.to}`}
                d={edgePath(from, to)}
                fill="none"
                markerEnd="url(#citation-arrow)"
                style={{
                  stroke: active ? "var(--accent-blue)" : "var(--border-strong)",
                  strokeWidth: active ? 1.4 : 0.8,
                  opacity: neighbours && !active ? 0.15 : 0.8,
                }}
              />
            );
          })}
          {layout.nodes.map((node) => {
            const dimmed = neighbours !== null && !neighbours.has(node.key);
            const external = node.kind === "external";
            const isSelected = node.key === selectedNode?.key;
            return (
              <g
                key={node.key}
                role="button"
                tabIndex={0}
                aria-pressed={isSelected}
                aria-label={node.description.replace(/\n/g, ", ")}
                onMouseEnter={() => setHovered(node.key)}
                onMouseLeave={() => setHovered(null)}
                onFocus={() => setHovered(node.key)}
                onBlur={() => setHovered(null)}
                onClick={() => pick(node)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    pick(node);
                  }
                  if (event.key === "Escape") setSelected(null);
                }}
                style={{ cursor: "pointer", opacity: dimmed ? 0.25 : 1, outline: "none" }}
              >
                <title>{node.description}</title>
                {isSelected && (
                  <circle
                    cx={node.x}
                    cy={node.y}
                    r={node.r + 3}
                    fill="none"
                    style={{ stroke: "var(--accent-blue)", strokeWidth: 1.5 }}
                  />
                )}
                <circle
                  cx={node.x}
                  cy={node.y}
                  r={node.r}
                  strokeDasharray={external ? "2 2" : undefined}
                  style={{
                    fill: external ? "var(--bg-app)" : "var(--accent-blue)",
                    fillOpacity: external ? 1 : 0.75,
                    stroke: external ? "var(--text-dim)" : "var(--accent-blue)",
                    strokeWidth: 1,
                  }}
                />
                {node.r >= COUNT_INSIDE_RADIUS && (
                  <text
                    x={node.x}
                    y={node.y + 3}
                    textAnchor="middle"
                    aria-hidden
                    style={{
                      fill: external ? "var(--text-muted)" : "white",
                      fontSize: 9,
                      fontWeight: 600,
                      pointerEvents: "none",
                    }}
                  >
                    {node.citedBy}
                  </text>
                )}
              </g>
            );
          })}
          <line
            x1={0}
            x2={layout.width}
            y1={layout.axisY}
            y2={layout.axisY}
            style={{ stroke: "var(--border-strong)" }}
          />
          {layout.columns.map((column) => (
            <text
              key={column.label}
              x={column.x}
              y={layout.axisY + 14}
              textAnchor="middle"
              style={{ fill: "var(--text-dim)", fontSize: 10 }}
            >
              {column.label}
            </text>
          ))}
        </svg>
      </div>

      <ul className="flex flex-wrap items-center gap-x-3 gap-y-0.5 px-1 text-[10px] text-[var(--text-dim)]">
        <li className="flex items-center gap-1">
          <svg aria-hidden width="10" height="10">
            <circle cx="5" cy="5" r="4" style={{ fill: "var(--accent-blue)", fillOpacity: 0.75 }} />
          </svg>
          In {here}
        </li>
        <li className="flex items-center gap-1">
          <svg aria-hidden width="10" height="10">
            <circle
              cx="5"
              cy="5"
              r="4"
              strokeDasharray="2 2"
              style={{ fill: "none", stroke: "var(--text-dim)" }}
            />
          </svg>
          Not held
        </li>
        <li>Size: citations here</li>
        <li>Arrow: cites</li>
      </ul>

      {selectedNode ? (
        <div className="overflow-hidden rounded border border-[var(--border-main)] bg-[var(--bg-app)]">
          <GraphSelection
            key={selectedNode.key}
            node={selectedNode}
            graph={graph}
            onOpen={onOpen}
            onFind={onFind}
          />
        </div>
      ) : (
        <p className="px-1 text-[10px] text-[var(--text-dim)]">
          Pick a work to see who cites it.
        </p>
      )}

      {(layout.hiddenDocuments > 0 || layout.hiddenExternal > 0) && (
        <p className="px-1 text-[10px] leading-snug text-[var(--text-dim)]">
          {layout.hiddenDocuments > 0 &&
            `Showing the ${shownDocuments} best-connected of ${graph.documents.length} documents. `}
          {layout.hiddenExternal > 0 &&
            `${layout.hiddenExternal} more outside works are under Not held.`}
        </p>
      )}
    </div>
  );
}

/** Below this radius a node is too small to carry its count. */
const COUNT_INSIDE_RADIUS = 8;

function GraphSelection({
  node,
  graph,
  onOpen,
  onFind,
}: {
  node: GraphNode;
  graph: CitationGraph;
  onOpen: (path: string) => void;
  onFind: (work: ExternalCitedWork) => void;
}) {
  if (node.kind === "document") {
    const document = graph.documents[node.index];
    return (
      <CitationRow
        {...documentRowProps(document)}
        count={document.cited_by.length}
        max={node.citedBy}
        citing={document.cited_by.map((source) => graph.documents[source])}
        action={{
          label: `Open ${documentLabel(document)}`,
          tooltip: "Open this document",
          icon: FileText,
          onClick: () => onOpen(document.entries[0].path),
        }}
        onOpen={onOpen}
        initiallyExpanded
      />
    );
  }
  const work = graph.external[node.index];
  return (
    <CitationRow
      {...externalRowProps(work)}
      count={work.cited_by.length}
      max={node.citedBy}
      citing={work.cited_by.map((source) => graph.documents[source])}
      action={externalAction(work, onOpen, onFind)}
      onOpen={onOpen}
      initiallyExpanded
    />
  );
}

/** A curve from the citing work to the cited one, ending at its edge. Works in
 *  one column are joined by an arc bowed to the right. */
function edgePath(from: GraphNode, to: GraphNode) {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const length = Math.hypot(dx, dy) || 1;
  if (Math.abs(dx) < 1) {
    const bow = 18 + Math.min(40, Math.abs(dy) / 4);
    const endY = to.y - Math.sign(dy) * to.r;
    return `M${from.x},${from.y} C${from.x + bow},${from.y} ${to.x + bow},${to.y} ${to.x + to.r * 0.7},${endY}`;
  }
  const endX = to.x - (dx / length) * to.r;
  const endY = to.y - (dy / length) * to.r;
  const midX = (from.x + to.x) / 2;
  return `M${from.x},${from.y} C${midX},${from.y} ${midX},${endY} ${endX},${endY}`;
}
