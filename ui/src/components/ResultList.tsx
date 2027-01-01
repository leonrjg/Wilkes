import React, { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { matchSorter, rankings } from "match-sorter";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  ArrowDown,
  ArrowUp,
  Calendar,
  CheckSquare,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Clock,
  Compass,
  File,
  FileText,
  Folder,
  HardDrive,
  Hash,
  Info,
  Layers,
  Square,
  User,
  X,
} from "react-feather";
import { buildRows, COLLAPSED_LIMIT, type Row } from "../lib/utils/flattenResults";
import { useToasts } from "./Toast";
import { useFileContextMenu } from "./FileContextMenu";
import { Tooltip } from "@leonrjg/wilkes-reader";
import { useSearchStore } from "../stores/useSearchStore";
import { activeViewerTab, useViewerStore } from "../stores/useViewerStore";
import { useChatStore } from "../stores/useChatStore";
import { useSettingsStore } from "../stores/useSettingsStore";
import { useResearchStore } from "../stores/useResearchStore";
import { useCatalogueStore } from "../stores/useCatalogueStore";
import { sourceLabel } from "../lib/integrations/names";
import { isPagedPath } from "../lib/documentFormats";
import { useGenerationStore } from "../stores/useGenerationStore";
import { useTopicsStore } from "../stores/useTopicsStore";
import { useTidyStore } from "../stores/useTidyStore";
import { useReadingOrderStore } from "../stores/useReadingOrderStore";
import ReadingOrderStrip from "./ReadingOrderStrip";
import { useDocumentClustersStore } from "../stores/useDocumentClustersStore";
import { useSemanticStore } from "../stores/useSemanticStore";
import DocumentClustersStrip from "./DocumentClustersStrip";
import {
  indexDocumentClusters,
  sortByCluster,
  type DocumentClusterIndex,
} from "../lib/documentClusters";
import {
  READING_GROUP_LABELS,
  describeReadingPlacement,
  indexReadingOrder,
  readingGroup,
  sortByReadingOrder,
  type ReadingOrderIndex,
} from "../lib/readingOrder";
import { FileScopeControls } from "./FileScopeControls";
import { MetadataField } from "../lib/types";
import type {
  FileDisplayField,
  FileEntry,
  FileSortDirection,
  FileSortKey,
  LiteratureProviderInfo,
  Match,
  MatchEvidence,
  MatchRef,
  OmittedFileEntry,
  SearchField,
  SearchFieldMatch,
  SourceOrigin,
} from "../lib/types";
import { isTauri, source } from "../services";
import type { DesktopSourceApi } from "../services/api";
import {
  formatDocumentFullDate,
  formatDocumentMonthYear,
  formatTimestampFullDate,
} from "../lib/dateFormatting";
import {
  DocumentEntryRow,
  fileName,
  type DetailIcon,
  type DocumentDetail,
} from "./DocumentEntryRow";
import { CoverViewer, DocumentCover } from "./DocumentCover";
import BulkActionsBar from "./BulkActionsBar";
import CatalogueGapStrip, { CatalogueGapPrompt } from "./CatalogueGapStrip";
import SearchResultsSummary from "./SearchResultsSummary";
import {
  buildSearchResultsChatPrompt,
  buildSearchResultsSummaryInput,
  searchResultsSummaryKey,
} from "../lib/utils/searchResultsSummary";
import {
  configuredLibraryRoots,
  pathIsWithinRoot,
  pathsEqual,
} from "../lib/configuredRoots";
import FileTree, { type FileTreeDragProps, type FileTreeHandle } from "./FileTree";
import { useActiveWorkspaceReadOnly } from "../stores/useWorkspaceStore";

function originLabel(origin: SourceOrigin): string {
  if ("TextFile" in origin) return `L${origin.TextFile.line}`;
  if ("PdfPage" in origin) return `p.${origin.PdfPage.page}`;
  return "";
}

function highlightMatch(contextBefore: string, matchedText: string, contextAfter: string): React.ReactNode {
  if (!contextBefore && !contextAfter) {
    return <span className="text-[var(--text-muted)]">{matchedText}</span>;
  }
  return (
    <>
      <span className="text-[var(--text-muted)]">{contextBefore}</span>
      <mark className="match-highlight text-[var(--text-main)] bg-transparent">{matchedText}</mark>
      <span className="text-[var(--text-muted)]">{contextAfter}</span>
    </>
  );
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Collect every scalar value available on a file entry. Keeping this
 * schema-agnostic means metadata added to FileEntry later is searchable without
 * maintaining a second field list here. Returning separate values prevents a
 * fuzzy subsequence from spanning unrelated metadata fields.
 */
function fileSearchValues(entry: FileEntry): string[] {
  const values: string[] = [];
  const visit = (value: unknown) => {
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      values.push(String(value));
    } else if (Array.isArray(value)) {
      value.forEach(visit);
    } else if (value && typeof value === "object") {
      Object.values(value).forEach(visit);
    }
  };

  visit(entry);
  return values;
}

function fileSearchTokens(entry: FileEntry): string[] {
  return fileSearchValues(entry).flatMap((value) =>
    value.split(/[^\p{L}\p{N}]+/u).filter(Boolean),
  );
}

function filterFileEntries<T extends FileEntry>(entries: T[], filterText: string): T[] {
  if (!filterText) return entries;

  const matches = new Set(matchSorter(entries, filterText, {
    keys: [
      // Keep typo-like/subsequence matching useful within individual words.
      { key: fileSearchTokens, threshold: rankings.MATCHES },
      // Multi-word queries and identifiers may match a complete metadata value,
      // but not through a loose subsequence spread across a long sentence.
      { key: fileSearchValues, threshold: rankings.CONTAINS },
    ],
  }));
  // match-sorter ranks by relevance; retain the user's explicit list sorting
  // while using its result solely to decide which entries are included.
  return entries.filter((entry) => matches.has(entry));
}

/**
 * Optional document-metadata columns for the file list, offered in the merged
 * sort/visibility dropdown. To surface a new field: project it onto FileEntry
 * (backend + type), then add one entry here, the matching `FileDisplayField`
 * union member, and a `FileSortKey` entry if it should also be sortable.
 */
interface FileDisplayFieldDef {
  key: FileDisplayField;
  label: string;
  get: (entry: FileEntry) => string | null | undefined;
  fullWidth?: boolean;
  monospace?: boolean;
  hideWhenMissing?: boolean;
}

const FILE_DISPLAY_FIELDS: FileDisplayFieldDef[] = [
  { key: "title", label: "Title", get: (e) => e.title, fullWidth: true, monospace: false, hideWhenMissing: true },
  { key: "author", label: "Author", get: (e) => e.author, fullWidth: false, monospace: false, hideWhenMissing: true },
  { key: "created", label: "Created", get: (e) => (e.created_at_ms != null ? formatTimestampFullDate(e.created_at_ms) : null) },
  { key: "modified", label: "Modified", get: (e) => (e.modified_at_ms != null ? formatTimestampFullDate(e.modified_at_ms) : null) },
  { key: "publication", label: "Publication date", get: (e) => formatDocumentMonthYear(e.publication_date) },
  {
    key: "citations",
    label: "Citations",
    get: (e) =>
      e.citation_count != null
        ? e.citation_count.toLocaleString()
        : null,
  },
  { key: "size", label: "Size", get: (e) => formatSize(e.size_bytes) },
];

const FILE_DETAIL_ICONS: Record<FileDisplayField, DetailIcon> = {
  title: FileText,
  author: User,
  created: Calendar,
  modified: Clock,
  publication: Calendar,
  citations: Hash,
  size: HardDrive,
};

const SORT_KEYS: FileSortKey[] = ["filename", "title", "author", "created", "modified", "publication", "citations", "size", "reading_order", "clusters"];
/** Sort keys that are not a column of the list, so have none to show or hide. */
const COLUMNLESS_SORT_KEYS: FileSortKey[] = ["filename", "reading_order", "clusters"];
const SORT_KEY_LABELS: Record<FileSortKey, string> = {
  filename: "Name",
  title: "Title",
  author: "Author",
  created: "Created",
  modified: "Modified",
  publication: "Publication date",
  citations: "Citations",
  size: "Size",
  reading_order: "Reading order",
  clusters: "Clusters",
};

const FIELD_MATCH_LABELS: Record<SearchField, string> = {
  filename: "Name",
  title: "Title",
  author: "Author",
};

function displayFieldValue(entry: FileEntry, field: FileDisplayField): string | null {
  const def = FILE_DISPLAY_FIELDS.find((f) => f.key === field);
  const value = def?.get(entry);
  return value && value.trim() !== "" ? value : null;
}

function displayFieldTitle(entry: FileEntry, field: FileDisplayField): string | undefined {
  if (field === "title") return normalizedDetailValue(entry.title) ?? undefined;
  if (field === "author") return normalizedDetailValue(entry.author) ?? undefined;
  if (field !== "publication") return undefined;
  return formatDocumentFullDate(entry.publication_date) ?? undefined;
}

const DISPLAY_FIELD_METADATA_KEYS: Partial<Record<FileDisplayField, string>> = {
  title: MetadataField.Title,
  author: MetadataField.Author,
  publication: MetadataField.PublicationDate,
  citations: MetadataField.CitationCount,
};

interface MetadataConflictGroup {
  value: string;
  sources: string[];
  selected: boolean;
}

function groupMetadataConflictValues(
  values: Array<{ source: string; value: string }>,
  displayedValue: string,
  providers: readonly LiteratureProviderInfo[],
): MetadataConflictGroup[] {
  const groups = new Map<string, MetadataConflictGroup>();
  for (const item of values) {
    const value = String(item.value);
    const label = sourceLabel(item.source, providers);
    const group = groups.get(value);
    if (group) {
      group.sources.push(label);
    } else {
      groups.set(value, {
        value,
        sources: [label],
        selected: value === displayedValue,
      });
    }
  }
  return Array.from(groups.values());
}

function metadataConflictTooltip(
  entry: FileEntry,
  field: FileDisplayField,
  displayedValue: string,
): React.ReactNode | undefined {
  const metadataKey = DISPLAY_FIELD_METADATA_KEYS[field];
  const values = metadataKey ? entry.metadata_conflicts?.[metadataKey] : undefined;
  if (!values || values.length < 2) return undefined;
  const groupedValues = groupMetadataConflictValues(
    values,
    displayedValue,
    useCatalogueStore.getState().providerOptions,
  );

  return (
    <div className="flex min-w-[220px] flex-col gap-1.5">
      <div className="font-semibold text-[var(--text-main)]">Sources</div>
      <div className="mt-0.5 flex flex-col gap-1">
        {groupedValues.map((group) => (
          <div key={group.value} className="grid grid-cols-[minmax(7rem,0.45fr)_minmax(0,1fr)] gap-x-2 gap-y-0.5">
            <span
              className={`min-w-0 break-words ${
                group.selected ? "text-[var(--accent-blue)]" : "text-[var(--text-dim)]"
              }`}
            >
              {group.sources.join(", ")}:{" "}
            </span>
            <span className="min-w-0 break-words text-[var(--text-main)]">
              {group.value}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

function normalizedDetailValue(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

function compareFileNames(a: string, b: string): number {
  return fileName(a).localeCompare(fileName(b), undefined, {
    numeric: true,
    sensitivity: "base",
  });
}

function compareOptionalNumber(a: number | null | undefined, b: number | null | undefined): number {
  const aMissing = a == null;
  const bMissing = b == null;
  if (aMissing && bMissing) return 0;
  if (aMissing) return 1;
  if (bMissing) return -1;
  return a - b;
}

function isBlank(value: string | null | undefined): boolean {
  return value == null || value === "";
}

function compareOptionalString(a: string | null | undefined, b: string | null | undefined): number {
  const aMissing = isBlank(a);
  const bMissing = isBlank(b);
  if (aMissing && bMissing) return 0;
  if (aMissing) return 1;
  if (bMissing) return -1;
  return (a as string).localeCompare(b as string);
}

function sortFileEntries<T extends FileEntry>(
  entries: T[],
  key: FileSortKey,
  direction: FileSortDirection,
  /** The folder's reading order, when the list has it. Until it arrives the
   *  files are listed by name. */
  reading: ReadingOrderIndex | null = null,
  /** The folder's clusters, likewise. They are already in their direction. */
  clusters: DocumentClusterIndex | null = null,
): T[] {
  if (key === "clusters") {
    return sortByCluster(entries, clusters, (a, b) => compareFileNames(a, b) || a.localeCompare(b));
  }
  if (key === "reading_order") {
    return sortByReadingOrder(
      entries,
      reading,
      direction,
      (a, b) => compareFileNames(a, b) || a.localeCompare(b),
    );
  }
  return [...entries].sort((a, b) => {
    let result = 0;
    if (key === "filename") {
      result = compareFileNames(a.path, b.path);
      if (direction === "desc") result *= -1;
    } else if (key === "size") {
      result = a.size_bytes - b.size_bytes;
      if (direction === "desc") result *= -1;
    } else if (key === "title" || key === "author" || key === "publication") {
      const left = key === "title" ? a.title : key === "author" ? a.author : a.publication_date;
      const right = key === "title" ? b.title : key === "author" ? b.author : b.publication_date;
      result = compareOptionalString(left, right);
      // Keep files with no value last regardless of direction.
      if (direction === "desc" && !isBlank(left) && !isBlank(right)) {
        result *= -1;
      }
    } else if (key === "citations") {
      result = compareOptionalNumber(
        a.citation_count,
        b.citation_count,
      );
      if (
        direction === "desc" &&
        a.citation_count != null &&
        b.citation_count != null
      ) {
        result *= -1;
      }
    } else {
      result = compareOptionalNumber(
        key === "created" ? a.created_at_ms : a.modified_at_ms,
        key === "created" ? b.created_at_ms : b.modified_at_ms,
      );
      if (
        direction === "desc" &&
        (key === "created" ? a.created_at_ms : a.modified_at_ms) != null &&
        (key === "created" ? b.created_at_ms : b.modified_at_ms) != null
      ) {
        result *= -1;
      }
    }

    return result || compareFileNames(a.path, b.path) || a.path.localeCompare(b.path);
  });
}

function isSelected(row: Row, selectedMatch: MatchRef | null): boolean {
  if (!selectedMatch || row.kind !== "match") return false;
  if (row.path !== selectedMatch.path) return false;
  return (
    JSON.stringify(row.match.origin) === JSON.stringify(selectedMatch.origin) &&
    JSON.stringify(row.match.text_range) === JSON.stringify(selectedMatch.text_range)
  );
}

export interface ResultListHandle {
  focusList: () => void;
}

interface Props {
  onMatchClick: (ref: MatchRef) => void;
  onFileClick: (path: string) => void;
  filterText: string;
  onFilterTextChange: (text: string) => void;
  documents?: FileEntry[];
  preserveDocumentOrder?: boolean;
  documentDetails?: (entry: FileEntry) => DocumentDetail[];
  /** Extra content rendered under each document row. Used by the related
   *  documents pane for on-demand relation explanations. */
  documentAccessory?: (entry: FileEntry) => React.ReactNode;
  /** Reaches the folder tree so a drag the desktop shell owns — files coming
   *  in from outside the application — can be tracked and dropped by the same
   *  hit test as a drag within the tree. Absent where no tree is drawn. */
  fileTreeRef?: React.Ref<FileTreeHandle>;
  listRef?: React.Ref<ResultListHandle>;
  onOpenFolder?: () => void;
}

export default function ResultList({
  onMatchClick,
  onFileClick,
  filterText,
  onFilterTextChange,
  documents,
  preserveDocumentOrder = false,
  documentDetails,
  documentAccessory,
  fileTreeRef,
  listRef,
  onOpenFolder,
}: Props) {
  const results = useSearchStore((s) => s.results);
  const stats = useSearchStore((s) => s.stats);
  const searching = useSearchStore((s) => s.searching);
  const storeHasQuery = useSearchStore((s) => s.hasQuery);
  const resultContext = useSearchStore((s) => s.resultContext);
  const clearResults = useSearchStore((s) => s.clearResults);
  const goToPage = useSearchStore((s) => s.goToPage);
  const page = useSearchStore((s) => s.lastQuery?.page ?? 1);
  const hasQuery = documents ? false : storeHasQuery;
  const selectedMatch = useViewerStore((state) => activeViewerTab(state)?.match ?? null);
  const { addToast } = useToasts();
  const generationReady = useGenerationStore((s) => s.ready);
  const hasAvailableChatBackend = useChatStore((s) => s.hasAvailableBackend);
  const openChatPaneAndSend = useChatStore((s) => s.openPaneAndSend);
  const selectTopic = useTopicsStore((s) => s.selectTopic);

  const fileList = useSettingsStore((s) => s.fileList);
  const omittedFileList = useSettingsStore((s) => s.omittedFileList);
  const directoryList = useSettingsStore((s) => s.directoryList);
  const indexing = useSettingsStore((s) => s.indexing);
  const refreshFileList = useSettingsStore((s) => s.refreshFileList);
  const fileSortKey = useSettingsStore((s) => s.fileSortKey);
  const fileSortDirection = useSettingsStore((s) => s.fileSortDirection);
  const setFileSortKey = useSettingsStore((s) => s.setFileSortKey);
  const setFileSortDirection = useSettingsStore((s) => s.setFileSortDirection);
  const fileDisplayFields = useSettingsStore((s) => s.fileDisplayFields);
  const fileTreeEnabled = useSettingsStore((s) => s.fileTreeEnabled);
  const toggleFileDisplayField = useSettingsStore((s) => s.toggleFileDisplayField);
  const directory = useSettingsStore((s) => s.directory);
  const favorites = useSettingsStore((s) => s.favorites);
  const recentDirs = useSettingsStore((s) => s.recentDirs);
  const configuredRoots = React.useMemo(
    () => configuredLibraryRoots({ directory, favorites, recentDirs }),
    [directory, favorites, recentDirs],
  );
  const additionalRootsForPath = React.useCallback(
    (path: string) =>
      configuredRoots.filter(
        (root) => !pathsEqual(root, directory) && pathIsWithinRoot(path, root),
      ),
    [configuredRoots, directory],
  );
  const selectedCollectionId = useResearchStore((s) => s.selectedCollectionId);
  const selectedTagId = useResearchStore((s) => s.selectedTagId);
  const draftCollectionExpression = useResearchStore((s) => s.draftCollectionExpression);
  const setSelectedCollection = useResearchStore((s) => s.setSelectedCollection);
  const setSelectedTag = useResearchStore((s) => s.setSelectedTag);
  const readOnly = useActiveWorkspaceReadOnly();

  const parentRef = useRef<HTMLDivElement>(null);
  const fileListContainerRef = useRef<HTMLDivElement>(null);
  const sortMenuTriggerRef = useRef<HTMLButtonElement>(null);
  const [sortMenuOpen, setSortMenuOpen] = useState(false);
  const [expandedFiles, setExpandedFiles] = useState<Set<number>>(new Set());
  // The keyboard position is a place in one set of results, so it is kept with
  // the set it was taken in and is gone once another replaces it. Clearing it
  // from an effect would answer every streamed result with a second update, and
  // React fails a burst of those as an endless loop.
  const [rowFocus, setRowFocus] = useState<{ results: typeof results; index: number } | null>(null);
  const focusedRowIndex = rowFocus?.results === results ? rowFocus.index : null;
  const setFocusedRowIndex = (index: number | null) =>
    setRowFocus(index === null ? null : { results, index });
  const [showOmittedFiles, setShowOmittedFiles] = useState(false);
  const [selectionMode, setSelectionMode] = useState(false);
  const [selectedPaths, setSelectedPaths] = useState<string[]>([]);
  const [openSummaryKey, setOpenSummaryKey] = useState<string | null>(null);
  const [viewedCover, setViewedCover] = useState<string | null>(null);
  const [hydeOpen, setHydeOpen] = useState(false);
  const [turningPage, setTurningPage] = useState(false);
  const activeFilterKeyRef = useRef(
    `${selectedCollectionId ?? ""}|${selectedTagId ?? ""}|${draftCollectionExpression ?? ""}`,
  );

  useEffect(() => {
    const key = `${selectedCollectionId ?? ""}|${selectedTagId ?? ""}|${draftCollectionExpression ?? ""}`;
    if (activeFilterKeyRef.current === key) return;
    activeFilterKeyRef.current = key;
    if (!documents && !hasQuery && directory) refreshFileList();
  }, [selectedCollectionId, selectedTagId, draftCollectionExpression, documents, hasQuery, directory, refreshFileList]);

  useEffect(() => {
    if (results.length === 0) setExpandedFiles(new Set());
  }, [results]);

  useEffect(() => {
    if (searching) {
      setOpenSummaryKey(null);
      setHydeOpen(false);
    }
  }, [searching]);

  useEffect(() => {
    if (!searching) setTurningPage(false);
  }, [searching]);

  useEffect(() => {
    if (omittedFileList.length === 0) setShowOmittedFiles(false);
  }, [omittedFileList.length]);

  useEffect(() => {
    if (!stats || stats.errors.length === 0) return;
    addToast(stats.errors[0], { type: "error" });
  }, [addToast, stats]);

  const displayedFileList = documents ?? fileList;
  const displayedOmittedFileList = documents ? [] : omittedFileList;

  // Reading order is the backend's to work out: the list asks for it when it
  // is sorted that way, and again when the folder's files change.
  const readingOrderActive = !documents && fileSortKey === "reading_order" && !!directory;
  const readingOrder = useReadingOrderStore((s) => s.order);
  const loadReadingOrder = useReadingOrderStore((s) => s.load);
  const clustersActive = !documents && fileSortKey === "clusters" && !!directory;
  const documentClusters = useDocumentClustersStore((s) => s.result);
  const loadDocumentClusters = useDocumentClustersStore((s) => s.load);
  const indexStatus = useSemanticStore((s) => s.indexStatus);
  const listing = React.useMemo(
    () => readingOrderActive || clustersActive
      ? fileList
        .map((entry) => `${entry.path}|${entry.modified_at_ms}|${entry.size_bytes}|${entry.title ?? ""}`)
        .join("\n")
      : "",
    [clustersActive, fileList, readingOrderActive],
  );
  useEffect(() => {
    if (readingOrderActive && directory) void loadReadingOrder(directory, listing);
  }, [directory, listing, loadReadingOrder, readingOrderActive]);
  // The clusters also follow the index their vectors are in.
  const indexState = `${indexStatus?.built_at ?? ""}|${indexStatus?.total_chunks ?? ""}`;
  useEffect(() => {
    if (clustersActive && directory) void loadDocumentClusters(directory, `${indexState}\n${listing}`);
  }, [clustersActive, directory, indexState, listing, loadDocumentClusters]);
  const readingIndex = React.useMemo(
    () => readingOrderActive && readingOrder && pathsEqual(readingOrder.root, directory)
      ? indexReadingOrder(readingOrder)
      : null,
    [directory, readingOrder, readingOrderActive],
  );
  const documentNames = React.useMemo(
    () => new Map(fileList.map((entry) => [entry.path, normalizedDetailValue(entry.title) ?? fileName(entry.path)])),
    [fileList],
  );
  const clusterIndex = React.useMemo(
    () => clustersActive && documentClusters && pathsEqual(documentClusters.root, directory)
      ? indexDocumentClusters(
          documentClusters,
          fileSortDirection,
          (path) => documentNames.get(path) ?? fileName(path),
        )
      : null,
    [clustersActive, directory, documentClusters, fileSortDirection, documentNames],
  );
  const readingDetails = (entry: FileEntry): DocumentDetail[] => {
    const placed = readingIndex?.byPath.get(entry.path);
    if (!placed) return [];
    const { value, title } = describeReadingPlacement(
      placed.document,
      (path) => documentNames.get(path) ?? fileName(path),
      readingIndex?.theme ?? null,
    );
    return [{
      key: "reading_order",
      label: "Reading order",
      value,
      valueTitle: title,
      icon: Compass,
      fullWidth: true,
      monospace: false,
    }];
  };
  /** What a flat list puts over a row: the cluster it opens, or the part of
   *  the reading order when that is not the ordered part. */
  const rowHeading = (entries: FileEntry[], at: number): string | null => {
    if (clusterIndex) {
      const place = clusterIndex.get(entries[at].path);
      const before = at > 0 ? clusterIndex.get(entries[at - 1].path) : undefined;
      return place && place.id !== before?.id ? place.heading : null;
    }
    if (!readingIndex || readingIndex.theme) return null;
    const group = (entry: FileEntry | undefined) => {
      const placed = entry && readingIndex.byPath.get(entry.path);
      return placed ? readingGroup(placed.document.placement) : null;
    };
    const own = group(entries[at]);
    if (!own || own === "ordered" || own === group(entries[at - 1])) return null;
    return READING_GROUP_LABELS[own];
  };

  const sortedFileList = React.useMemo(
    () => preserveDocumentOrder
      ? displayedFileList
      : sortFileEntries(displayedFileList, fileSortKey, fileSortDirection, readingIndex, clusterIndex),
    [clusterIndex, displayedFileList, fileSortDirection, fileSortKey, preserveDocumentOrder, readingIndex],
  );
  const sortedOmittedFileList = React.useMemo(
    () => sortFileEntries(displayedOmittedFileList, fileSortKey, fileSortDirection),
    [displayedOmittedFileList, fileSortDirection, fileSortKey],
  );
  const filteredVisibleFiles = React.useMemo(
    () => filterFileEntries(sortedFileList, filterText),
    [filterText, sortedFileList],
  );
  const filteredOmittedFiles = React.useMemo(
    () => filterFileEntries(sortedOmittedFileList, filterText),
    [filterText, sortedOmittedFileList],
  );
  const selectedPathSet = React.useMemo(() => new Set(selectedPaths), [selectedPaths]);
  // A selection only ever names files the list is showing: filtering or
  // switching scope must not leave actions pointing at rows that are gone.
  useEffect(() => {
    if (!selectionMode) return;
    const visible = new Set(filteredVisibleFiles.map((entry) => entry.path));
    setSelectedPaths((paths) => {
      const next = paths.filter((path) => visible.has(path));
      return next.length === paths.length ? paths : next;
    });
  }, [filteredVisibleFiles, selectionMode]);

  const toggleSelectedPath = (path: string) =>
    setSelectedPaths((paths) =>
      paths.includes(path) ? paths.filter((candidate) => candidate !== path) : [...paths, path],
    );
  const exitSelectionMode = () => {
    setSelectionMode(false);
    setSelectedPaths([]);
  };
  const rowClickHandler = (path: string) =>
    selectionMode ? () => toggleSelectedPath(path) : () => onFileClick(path);

  const rows = buildRows(results, expandedFiles);

  const { openFileMenu, fileMenu } = useFileContextMenu({
    entryForPath: (path) =>
      [...displayedFileList, ...displayedOmittedFileList].find(
        (candidate) => candidate.path === path,
      ),
  });

  const rowVirtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => parentRef.current,
    estimateSize: (index) => {
      const row = rows[index];
      return row.kind === "file" ? (row.fileMatches.title ? 48 : 40) : 28;
    },
    overscan: 20,
  });

  const expandFile = (fileIndex: number) => {
    setExpandedFiles((prev) => {
      const next = new Set(prev);
      next.add(fileIndex);
      return next;
    });
  };

  const activateResultRow = (row: Row) => {
    if (row.kind === "file" || row.kind === "field_match") {
      onFileClick(row.path);
    } else if (row.kind === "expand") {
      expandFile(row.fileIndex);
    } else {
      onMatchClick({
        path: row.path,
        origin: row.match.origin,
        text_range: row.match.text_range ?? undefined,
      });
    }
  };

  const focusFirstFileListRow = () => {
    const first = fileListContainerRef.current?.querySelector<HTMLButtonElement>('button[data-list-row="true"]');
    first?.focus();
  };

  useImperativeHandle(listRef, () => ({
    focusList: () => {
      if (hasQuery) {
        parentRef.current?.focus();
        if (rows.length > 0) {
          setFocusedRowIndex(0);
          rowVirtualizer.scrollToIndex?.(0, { align: "auto" });
        }
      } else {
        focusFirstFileListRow();
      }
    },
  }));

  const handleFileListKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    const container = fileListContainerRef.current;
    if (!container) return;
    const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>('button[data-list-row="true"]'));
    if (buttons.length === 0) return;
    const current = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (current < 0 && event.target !== container) return;
    event.preventDefault();
    const next =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? buttons.length - 1
          : event.key === "ArrowDown"
            ? current < 0 ? 0 : Math.min(buttons.length - 1, current + 1)
            : current <= 0 ? 0 : current - 1;
    buttons[next]?.focus();
  };

  const handleSearchResultsKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (rows.length === 0) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      const next = focusedRowIndex === null ? 0 : Math.min(rows.length - 1, focusedRowIndex + 1);
      setFocusedRowIndex(next);
      rowVirtualizer.scrollToIndex?.(next, { align: "auto" });
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      const next = focusedRowIndex === null ? rows.length - 1 : Math.max(0, focusedRowIndex - 1);
      setFocusedRowIndex(next);
      rowVirtualizer.scrollToIndex?.(next, { align: "auto" });
    } else if (event.key === "Home") {
      event.preventDefault();
      setFocusedRowIndex(0);
      rowVirtualizer.scrollToIndex?.(0, { align: "auto" });
    } else if (event.key === "End") {
      event.preventDefault();
      const last = rows.length - 1;
      setFocusedRowIndex(last);
      rowVirtualizer.scrollToIndex?.(last, { align: "auto" });
    } else if (event.key === "Enter") {
      const targetIndex = focusedRowIndex ?? 0;
      const row = rows[targetIndex];
      if (!row) return;
      event.preventDefault();
      activateResultRow(row);
    } else if (event.key === "Escape") {
      setFocusedRowIndex(null);
    }
  };

  const contentMatchCount = results.reduce((n, fm) => n + fm.matches.length, 0);
  const totalCount = results.reduce(
    (n, fm) => n + fm.matches.length + (fm.field_matches?.length ?? 0),
    0,
  );
  const hydeDocuments = stats?.hyde_documents ?? [];
  // While a page is on its way nothing says yet whether another follows it, so
  // the pager stays for the turn it was asked for.
  const paged =
    resultContext?.kind === "search" && (page > 1 || Boolean(stats?.has_more) || turningPage);
  const turnPage = (next: number) => {
    setTurningPage(true);
    setExpandedFiles(new Set());
    parentRef.current?.scrollTo?.({ top: 0 });
    goToPage(next).catch((error) => {
      console.error("Turning the results page failed:", error);
      addToast("Could not load that page", { type: "error" });
    });
  };
  const handleClearResults = () => {
    setOpenSummaryKey(null);
    setHydeOpen(false);
    selectTopic(null);
    clearResults();
  };
  const moveTreeFile = async (path: string, targetDirectory: string) => {
    const parent = path.replace(/[/\\][^/\\]*$/, "");
    if (pathsEqual(parent, targetDirectory)) return;
    try {
      await (source as DesktopSourceApi).moveFile(path, targetDirectory);
      useViewerStore.getState().closePath(path);
      await refreshFileList();
      addToast(`Moved ${fileName(path)} to ${fileName(targetDirectory)}`, { type: "success" });
    } catch (error) {
      console.error("Failed to move file:", error);
      addToast(error instanceof Error ? error.message : "Failed to move file", { type: "error" });
    }
  };
  const createTreeFolder = async (directory: string, name: string) => {
    try {
      const created = await (source as DesktopSourceApi).createDirectory(directory, name);
      await refreshFileList();
      addToast(`Created ${fileName(created)} in ${fileName(directory)}`, { type: "success" });
    } catch (error) {
      console.error("Failed to create folder:", error);
      addToast(error instanceof Error ? error.message : "Failed to create folder", { type: "error" });
    }
  };
  const summaryInput = React.useMemo(
    () => buildSearchResultsSummaryInput(resultContext?.subject ?? "", results),
    [resultContext?.subject, results],
  );
  const completedSummaryKey =
    !searching &&
    !indexing &&
    stats &&
    stats.total_matches === totalCount &&
    summaryInput.query &&
    contentMatchCount > 0
      ? searchResultsSummaryKey(summaryInput)
      : null;
  const summaryOpen =
    generationReady &&
    completedSummaryKey != null &&
    openSummaryKey === completedSummaryKey;

  const hasActiveScopeFilter = Boolean(
    selectedCollectionId || selectedTagId || draftCollectionExpression,
  );
  // Clusters reach across folders, so they are shown without the tree.
  const showFileTree =
    fileTreeEnabled &&
    !clustersActive &&
    !documents &&
    Boolean(directory) &&
    (filteredVisibleFiles.length > 0 || (!filterText.trim() && directoryList.length > 0));
  const canOpenFolder = Boolean(onOpenFolder) && !readOnly;

  if (!hasQuery) {
    return (
      <div className="flex flex-col h-full overflow-hidden relative bg-[var(--bg-app)]">
        {indexing && (
          <div className="absolute inset-0 z-10 pointer-events-none overflow-hidden">
            <div className="absolute inset-0 bg-[var(--bg-app)] opacity-30" />
            <div
              className="absolute inset-y-0 w-1/2"
              style={{
                background: "linear-gradient(90deg, transparent, var(--shimmer-highlight), transparent)",
                animation: "shimmer 1.5s ease-in-out infinite",
              }}
            />
          </div>
        )}
        {!documents && <FileScopeControls matchCount={sortedFileList.length} />}
        <div className="px-2 py-1.5 text-xs text-[var(--text-muted)] border-b border-[var(--border-main)] flex-shrink-0 flex items-center gap-1">
          <Tooltip
            content={
              indexing
                ? "Indexing files"
                : `${sortedFileList.length} file${sortedFileList.length === 1 ? "" : "s"}`
            }
          >
            <div
              className="flex flex-shrink-0 items-center gap-1 whitespace-nowrap"
              aria-label={
                indexing
                  ? "Indexing files"
                  : `${sortedFileList.length} file${sortedFileList.length === 1 ? "" : "s"}`
              }
            >
              {indexing ? (
                "Indexing..."
              ) : (
                <>
                  <File size={12} aria-hidden="true" />
                  <span className="tabular-nums">{sortedFileList.length}</span>
                </>
              )}
            </div>
          </Tooltip>
          <input
            type="text"
            placeholder="Filter files..."
            value={filterText}
            onChange={(e) => onFilterTextChange(e.target.value)}
            onKeyDown={(event) => {
              if (event.key === "ArrowDown") {
                event.preventDefault();
                focusFirstFileListRow();
              } else if (event.key === "Escape") {
                event.preventDefault();
                if (filterText) onFilterTextChange("");
                else event.currentTarget.blur();
              }
            }}
            className="flex-1 min-w-0 bg-transparent border-none outline-none text-[11px] text-[var(--text-main)] placeholder-[var(--text-dim)]"
          />
          {filterText && (
            <button
              type="button"
              aria-label="Clear file filter"
              onClick={() => onFilterTextChange("")}
              className="inline-flex h-5 w-5 flex-shrink-0 items-center justify-center rounded text-[var(--text-dim)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-main)]"
            >
              <X size={12} aria-hidden="true" />
            </button>
          )}
          {!preserveDocumentOrder && (
            <>
              <button
                ref={sortMenuTriggerRef}
                type="button"
                aria-label="Sort and column visibility"
                aria-haspopup="menu"
                aria-expanded={sortMenuOpen}
                onClick={() => setSortMenuOpen((open) => !open)}
                className="flex h-6 flex-shrink-0 items-center gap-0.5 rounded border border-[var(--border-main)] bg-[var(--bg-active)] px-1 text-[11px] text-[var(--text-main)] outline-none hover:bg-[var(--bg-hover)]"
              >
                <span className="max-w-[68px] truncate">{SORT_KEY_LABELS[fileSortKey]}</span>
                <ChevronDown size={10} aria-hidden="true" />
              </button>
              <SortVisibilityMenu
                anchorRef={sortMenuTriggerRef}
                open={sortMenuOpen}
                onClose={() => setSortMenuOpen(false)}
                sortKey={fileSortKey}
                onSortKeyChange={setFileSortKey}
                displayFields={fileDisplayFields}
                onToggleDisplayField={toggleFileDisplayField}
              />
              <Tooltip content={`Sort ${fileSortDirection === "asc" ? "ascending" : "descending"}`}>
                <button
                  type="button"
                  aria-label="Toggle file sort direction"
                  onClick={() => setFileSortDirection(fileSortDirection === "asc" ? "desc" : "asc")}
                  className="flex h-6 w-6 flex-shrink-0 items-center justify-center rounded border border-[var(--border-main)] bg-[var(--bg-active)] text-[var(--text-main)] hover:bg-[var(--bg-hover)]"
                >
                  {fileSortDirection === "asc" ? (
                    <ArrowUp size={12} aria-hidden="true" />
                  ) : (
                    <ArrowDown size={12} aria-hidden="true" />
                  )}
                </button>
              </Tooltip>
            </>
          )}
          <Tooltip content={selectionMode ? "Leave selection mode" : "Select multiple files"}>
            <button
              type="button"
              aria-label={selectionMode ? "Leave selection mode" : "Select multiple files"}
              aria-pressed={selectionMode}
              onClick={() => (selectionMode ? exitSelectionMode() : setSelectionMode(true))}
              className={`flex h-6 w-6 flex-shrink-0 items-center justify-center rounded border border-[var(--border-main)] hover:bg-[var(--bg-hover)] ${
                selectionMode
                  ? "bg-[var(--accent-blue-muted)] text-[var(--accent-blue)]"
                  : "bg-[var(--bg-active)] text-[var(--text-main)]"
              }`}
            >
              <CheckSquare size={12} aria-hidden="true" />
            </button>
          </Tooltip>
        </div>
        {readingOrderActive && <ReadingOrderStrip />}
        {clustersActive && <DocumentClustersStrip />}
        {selectionMode && (
          <BulkActionsBar
            selected={filteredVisibleFiles
              .map((entry) => entry.path)
              .filter((path) => selectedPathSet.has(path))}
            visible={filteredVisibleFiles.map((entry) => entry.path)}
            onSelectionChange={setSelectedPaths}
            moveRoots={configuredRoots.filter((root) => !pathsEqual(root, directory))}
            readOnly={readOnly}
            onExit={exitSelectionMode}
          />
        )}
        <div
          ref={fileListContainerRef}
          onKeyDown={handleFileListKeyDown}
          className="flex-1 overflow-y-auto"
        >
          {showFileTree ? (
            <FileTree
              ref={fileTreeRef}
              root={directory}
              files={filteredVisibleFiles}
              directories={filterText.trim() ? [] : directoryList}
              movable={isTauri && !readOnly}
              expandAll={filterText.trim().length > 0}
              onMove={moveTreeFile}
              onCreateFolder={isTauri && !readOnly ? createTreeFolder : undefined}
              onTidyFolder={isTauri && !readOnly
                ? (folder) => useTidyStore.getState().open(folder)
                : undefined}
              renderFile={(entry, drag) => (
                <FileEntryRowAdapter
                  entry={entry}
                  leadingDetails={[...(documentDetails?.(entry) ?? []), ...readingDetails(entry)]}
                  accessory={documentAccessory?.(entry)}
                  displayFields={fileDisplayFields}
                  additionalRoots={additionalRootsForPath(entry.path)}
                  selected={selectedMatch?.path === entry.path}
                  drag={drag}
                  checked={selectionMode ? selectedPathSet.has(entry.path) : undefined}
                  onCoverOpen={() => setViewedCover(entry.path)}
                  onClick={rowClickHandler(entry.path)}
                  onContextMenu={(event) =>
                    openFileMenu(event, {
                      kind: "file",
                      path: entry.path,
                      open: () => onFileClick(entry.path),
                    })}
                />
              )}
            />
          ) : filteredVisibleFiles.map((entry, at) => (
            <React.Fragment key={entry.path}>
              {rowHeading(filteredVisibleFiles, at) && (
                <div
                  role="heading"
                  aria-level={3}
                  // A cluster is headed with a name, which can be a long one.
                  className={`border-[var(--border-main)] px-3 pb-0.5 pt-2 ${at > 0 ? "mt-2 border-t" : ""} ${
                    clusterIndex
                      ? "text-[11px] font-medium text-[var(--text-muted)]"
                      : "text-[10px] uppercase tracking-wider text-[var(--text-dim)]"
                  }`}
                >
                  {clusterIndex ? (
                    <Tooltip content={rowHeading(filteredVisibleFiles, at)}>
                      <span className="block truncate">{rowHeading(filteredVisibleFiles, at)}</span>
                    </Tooltip>
                  ) : rowHeading(filteredVisibleFiles, at)}
                </div>
              )}
              <FileEntryRowAdapter
                entry={entry}
                leadingDetails={[...(documentDetails?.(entry) ?? []), ...readingDetails(entry)]}
                accessory={documentAccessory?.(entry)}
                displayFields={fileDisplayFields}
                additionalRoots={additionalRootsForPath(entry.path)}
                selected={selectedMatch?.path === entry.path}
                checked={selectionMode ? selectedPathSet.has(entry.path) : undefined}
                onCoverOpen={() => setViewedCover(entry.path)}
                onClick={rowClickHandler(entry.path)}
                onContextMenu={(event) =>
                  openFileMenu(event, {
                    kind: "file",
                    path: entry.path,
                    open: () => onFileClick(entry.path),
                  })}
              />
            </React.Fragment>
            ))}
          {filteredVisibleFiles.length === 0 && sortedFileList.length > 0 && (
            <div className="px-3 py-8 text-center text-xs text-[var(--text-dim)] italic">
              No files match "{filterText}"
            </div>
          )}
          {filteredVisibleFiles.length === 0 && sortedFileList.length === 0 && !indexing && !showFileTree && (
            documents ? (
              <div className="px-3 py-8 text-center text-xs text-[var(--text-dim)]">
                No documents
              </div>
            ) : !directory ? (
              <div className="flex flex-col items-center px-4 py-10 text-center">
                <Folder size={20} className="mb-2 text-[var(--text-dim)]" aria-hidden="true" />
                <p className="text-xs font-medium text-[var(--text-main)]">No folder open</p>
                <p className="mt-1 text-[11px] leading-relaxed text-[var(--text-muted)]">
                  {readOnly
                    ? "This workspace has no folder open."
                    : canOpenFolder || isTauri
                      ? "Choose a folder or drag one into this window to browse your documents."
                      : "Upload files or a folder above to browse your documents."}
                </p>
                {canOpenFolder && (
                  <button
                    type="button"
                    onClick={onOpenFolder}
                    className="mt-3 inline-flex items-center gap-1.5 rounded bg-[var(--accent-blue)] px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-[var(--accent-blue-hover)]"
                  >
                    <Folder size={12} aria-hidden="true" />
                    <span>Open folder</span>
                  </button>
                )}
              </div>
            ) : hasActiveScopeFilter ? (
              <div className="flex flex-col items-center px-4 py-8 text-center">
                <p className="text-xs font-medium text-[var(--text-main)]">
                  No files match the active filter
                </p>
                <p className="mt-1 text-[11px] text-[var(--text-muted)]">
                  Adjust or clear the collection or tag filter above.
                </p>
                {(selectedCollectionId || selectedTagId) && (
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedCollection(null);
                      setSelectedTag(null);
                    }}
                    className="mt-3 rounded border border-[var(--border-main)] bg-[var(--bg-active)] px-2.5 py-1 text-[11px] text-[var(--text-main)] transition-colors hover:bg-[var(--bg-hover)]"
                  >
                    Clear filters
                  </button>
                )}
              </div>
            ) : displayedOmittedFileList.length > 0 ? (
              <div className="px-4 py-6 text-center">
                <p className="text-xs font-medium text-[var(--text-main)]">
                  {filteredOmittedFiles.length > 0
                    ? "No supported documents in this folder"
                    : `No files match "${filterText}"`}
                </p>
                {filteredOmittedFiles.length > 0 && (
                  <p className="mt-1 text-[11px] text-[var(--text-muted)]">
                    Inspect the omitted files below or adjust file settings.
                  </p>
                )}
              </div>
            ) : (
              <div className="flex flex-col items-center px-4 py-10 text-center">
                <Folder size={20} className="mb-2 text-[var(--text-dim)]" aria-hidden="true" />
                <p className="text-xs font-medium text-[var(--text-main)]">This folder is empty</p>
                <p className="mt-1 text-[11px] leading-relaxed text-[var(--text-muted)]">
                  {readOnly
                    ? "No supported documents were found in this folder."
                    : canOpenFolder || isTauri
                      ? "Drag and drop files here to import them, or open another folder."
                      : "Upload documents above to add them to this workspace."}
                </p>
                {canOpenFolder && (
                  <button
                    type="button"
                    onClick={onOpenFolder}
                    className="mt-3 inline-flex items-center gap-1.5 rounded border border-[var(--border-main)] bg-[var(--bg-active)] px-2.5 py-1 text-[11px] text-[var(--text-main)] transition-colors hover:bg-[var(--bg-hover)]"
                  >
                    <Folder size={12} aria-hidden="true" />
                    <span>Open another folder</span>
                  </button>
                )}
              </div>
            )
          )}
          {filteredOmittedFiles.length > 0 && (
            <div className="mt-2 px-3 text-[11px] text-[var(--text-dim)]">
              <button
                type="button"
                onClick={() => setShowOmittedFiles((shown) => !shown)}
                className="w-full flex items-center justify-between gap-3 text-left hover:text-[var(--text-muted)] transition-colors"
              >
                <span>
                  {filteredOmittedFiles.length} file{filteredOmittedFiles.length === 1 ? "" : "s"} omitted from this list
                </span>
                <span className="text-[10px] uppercase tracking-wider">
                  {showOmittedFiles ? "Hide" : "Show"}
                </span>
              </button>
              {showOmittedFiles && (
                <div className="mt-2">
                  {filteredOmittedFiles.map((entry) => (
                    <FileEntryRowAdapter
                      key={entry.path}
                      entry={entry}
                      displayFields={[]}
                      additionalRoots={additionalRootsForPath(entry.path)}
                      selected={selectedMatch?.path === entry.path}
                      detail={formatOmittedReason(entry)}
                      muted
                      onClick={() => onFileClick(entry.path)}
                      onContextMenu={(event) =>
                        openFileMenu(event, {
                          kind: "file",
                          path: entry.path,
                          open: () => onFileClick(entry.path),
                        })}
                    />
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
        {fileMenu}
        {viewedCover && <CoverViewer path={viewedCover} onClose={() => setViewedCover(null)} />}
      </div>
    );
  }

  return (
    <div className="flex flex-col h-full overflow-hidden bg-[var(--bg-app)] relative">
      {(searching || indexing) && (
        <div className="absolute inset-0 z-10 pointer-events-none overflow-hidden">
          <div className="absolute inset-0 bg-[var(--bg-app)] opacity-30" />
          <div
            className="absolute inset-y-0 w-1/2"
            style={{
              background: "linear-gradient(90deg, transparent, var(--shimmer-highlight), transparent)",
              animation: "shimmer 1.5s ease-in-out infinite",
            }}
          />
        </div>
      )}
      <div className="px-3 py-1.5 text-xs text-[var(--text-muted)] border-b border-[var(--border-main)] flex-shrink-0 flex flex-col gap-0.5 bg-[var(--bg-header)]">
        <div className="flex min-w-0 items-center gap-2">
          <span className="min-w-0 flex-1 truncate">
            {searching
              ? `${totalCount} matches…`
              : indexing
                ? "Indexing files…"
                : stats
                  ? `${stats.total_matches} matches${paged ? " on this page" : ""} · ${stats.files_scanned} files searched (${stats.elapsed_ms}ms)`
                  : "Ready"}
          </span>
          {hydeDocuments.length > 0 && !searching && !indexing && (
            <Tooltip content={hydeOpen ? "Hide HyDE passages" : "Show HyDE passages used for search"}>
              <button
                type="button"
                aria-label={hydeOpen ? "Hide HyDE passages" : "Show HyDE passages"}
                aria-expanded={hydeOpen}
                onClick={() => setHydeOpen((open) => !open)}
                className={`inline-flex h-6 flex-shrink-0 items-center gap-1 rounded px-1.5 transition-colors ${
                  hydeOpen
                    ? "bg-[var(--accent-blue-muted)] text-[var(--accent-blue)]"
                    : "text-[var(--text-muted)] hover:bg-[var(--bg-active)] hover:text-[var(--text-main)]"
                }`}
              >
                <Info size={12} aria-hidden="true" />
                <span>HyDE</span>
                <ChevronDown
                  size={11}
                  aria-hidden="true"
                  className={`transition-transform ${hydeOpen ? "rotate-180" : ""}`}
                />
              </button>
            </Tooltip>
          )}
          {generationReady && completedSummaryKey && (
            <Tooltip content={summaryOpen ? "Close results summary" : "Summarize results"}>
              <button
                type="button"
                aria-label={summaryOpen ? "Close results summary" : "Summarize results"}
                aria-pressed={summaryOpen}
                onClick={() =>
                  setOpenSummaryKey(summaryOpen ? null : completedSummaryKey)
                }
                className={`inline-flex h-6 w-6 flex-shrink-0 items-center justify-center rounded transition-colors ${
                  summaryOpen
                    ? "bg-[var(--accent-blue-muted)] text-[var(--accent-blue)]"
                    : "text-[var(--text-muted)] hover:bg-[var(--bg-active)] hover:text-[var(--text-main)]"
                }`}
              >
                <FileText size={14} />
              </button>
            </Tooltip>
          )}
          {stats && !searching && !indexing && (
            <Tooltip content="Clear results">
              <button
                type="button"
                aria-label="Clear results"
                onClick={handleClearResults}
                className="inline-flex h-6 w-6 flex-shrink-0 items-center justify-center rounded text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-active)] hover:text-[var(--text-main)]"
              >
                <X size={14} />
              </button>
            </Tooltip>
          )}
        </div>
        {stats && stats.errors.length > 0 && (
          <Tooltip content={<span className="whitespace-pre-line">{stats.errors.join("\n")}</span>}>
            <span className="text-red-500 font-medium">
              {stats.errors.length} file{stats.errors.length === 1 ? "" : "s"} failed (hover for details)
            </span>
          </Tooltip>
        )}
        {hydeOpen && hydeDocuments.length > 0 && (
          <div
            role="region"
            aria-label="HyDE passages used for search"
            className="mt-1 max-h-48 overflow-y-auto rounded border border-[var(--border-main)] bg-[var(--bg-app)] p-2 text-[var(--text-main)] shadow-sm"
          >
            <div className="mb-1 text-[10px] font-medium uppercase tracking-wide text-[var(--text-dim)]">
              {hydeDocuments.length === 1
                ? "Hypothetical passage used for semantic search"
                : `${hydeDocuments.length} hypothetical passages used for semantic search`}
            </div>
            <div className="space-y-2">
              {hydeDocuments.map((document, index) => (
                <div key={`${index}-${document}`}>
                  {hydeDocuments.length > 1 && (
                    <div className="mb-0.5 text-[10px] font-medium text-[var(--text-dim)]">
                      Passage {index + 1}
                    </div>
                  )}
                  <p className="whitespace-pre-wrap leading-relaxed">{document}</p>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {summaryOpen && completedSummaryKey && (
        <SearchResultsSummary
          input={summaryInput}
          requestKey={completedSummaryKey}
          onClose={() => setOpenSummaryKey(null)}
          onExplore={
            hasAvailableChatBackend
              ? () => {
                  openChatPaneAndSend(
                    buildSearchResultsChatPrompt(summaryInput.query, results),
                  ).catch((error) => {
                    console.error("Explore search results failed:", error);
                    addToast("Could not open agent chat", { type: "error" });
                  });
                }
              : undefined
          }
        />
      )}

      <div className="flex-1 overflow-hidden relative">
        <div
          ref={parentRef}
          tabIndex={0}
          aria-label="Search results"
          onKeyDown={handleSearchResultsKeyDown}
          className="h-full overflow-y-auto outline-none"
        >
        {rows.length === 0 && !searching && (
          <div className="text-[var(--text-dim)] text-sm p-4 text-center">
            {stats ? (page > 1 ? "No more results" : "No results") : "Type to search"}
          </div>
        )}

        {/* A completed search that found nothing is the one moment the library
            has proved it falls short, and the query is already in the user's
            own words. Anything less than zero rows is theirs to judge, not
            ours, so the strip does not appear over a thin result. */}
        {rows.length === 0 && !searching && stats !== null && page === 1 &&
          resultContext?.kind === "search" && resultContext.subject.trim() !== "" && (
            <CatalogueGapStrip query={resultContext.subject} />
          )}

        <div
          style={{
            height: `${rowVirtualizer.getTotalSize()}px`,
            width: "100%",
            position: "relative",
          }}
        >
          <div
            style={{
              position: "absolute",
              top: 0,
              left: 0,
              width: "100%",
              transform: `translateY(${rowVirtualizer.getVirtualItems()[0]?.start ?? 0}px)`,
            }}
          >
            {rowVirtualizer.getVirtualItems().map((virtualRow) => {
              const row = rows[virtualRow.index];
              const keyboardFocused = focusedRowIndex === virtualRow.index;
              return (
                <div
                  key={virtualRow.key}
                  data-index={virtualRow.index}
                  data-keyboard-focused={keyboardFocused ? "true" : undefined}
                  ref={rowVirtualizer.measureElement}
                  className={keyboardFocused ? "ring-1 ring-inset ring-[var(--accent-blue)]" : undefined}
                >
                  {row.kind === "file" ? (
                    <FileHeader
                      path={row.path}
                      count={
                        row.fileMatches.matches.length +
                        (row.fileMatches.field_matches?.length ?? 0)
                      }
                      title={row.fileMatches.title}
                      evidence={row.fileMatches.evidence}
                      additionalRoots={additionalRootsForPath(row.path)}
                      onClick={() => onFileClick(row.path)}
                      onContextMenu={(event) =>
                        openFileMenu(event, {
                          kind: "file",
                          path: row.path,
                          open: () => onFileClick(row.path),
                        })}
                    />
                  ) : row.kind === "expand" ? (
                    <ExpandStrip
                      remaining={row.totalMatches - COLLAPSED_LIMIT}
                      onExpand={() => expandFile(row.fileIndex)}
                    />
                  ) : row.kind === "field_match" ? (
                    <FieldMatchRow
                      fieldMatch={row.fieldMatch}
                      onClick={() => onFileClick(row.path)}
                      onContextMenu={(event) =>
                        openFileMenu(event, {
                          kind: "file",
                          path: row.path,
                          open: () => onFileClick(row.path),
                        })}
                    />
                  ) : (
                    <MatchRow
                      match={row.match}
                      path={row.path}
                      selected={isSelected(row, selectedMatch)}
                      onClick={() =>
                        onMatchClick({
                          path: row.path,
                          origin: row.match.origin,
                          text_range: row.match.text_range ?? undefined,
                        })
                      }
                      onContextMenu={(event) =>
                        openFileMenu(event, {
                          kind: "match",
                          path: row.path,
                          open: () =>
                            onMatchClick({
                              path: row.path,
                              origin: row.match.origin,
                              text_range: row.match.text_range ?? undefined,
                            }),
                        })}
                    />
                  )}
                </div>
              );
            })}
          </div>
        </div>

        {/* The same offer under a search that did return something. A line, and
            nothing is fetched until it is clicked: grep matches carry no
            relevance score, so any threshold for "thin" would be invented, and
            deciding a user's own results are inadequate is not ours to do. */}
        {rows.length > 0 && !searching && stats !== null &&
          resultContext?.kind === "search" && resultContext.subject.trim() !== "" && (
            <CatalogueGapPrompt query={resultContext.subject} />
          )}
      </div>
      </div>
      {paged && (
        <ResultsPager
          page={page}
          hasPrevious={!searching && page > 1}
          hasNext={!searching && Boolean(stats?.has_more)}
          onTurn={turnPage}
        />
      )}
      {fileMenu}
    </div>
  );
}

/** The pages of a search, one at a time. How many there are is not shown: an
 *  exact search stops reading once its page is full, so it does not know. */
function ResultsPager({
  page,
  hasPrevious,
  hasNext,
  onTurn,
}: {
  page: number;
  hasPrevious: boolean;
  hasNext: boolean;
  onTurn: (page: number) => void;
}) {
  // `aria-disabled` and not `disabled`: a button pressed from the keyboard
  // keeps the focus while the page it asked for is on its way.
  const turn = (label: string, enabled: boolean, target: number, icon: React.ReactNode) => (
    <Tooltip content={label}>
      <button
        type="button"
        aria-label={label}
        aria-disabled={!enabled}
        onClick={() => enabled && onTurn(target)}
        className={`inline-flex h-6 w-6 items-center justify-center rounded transition-colors ${
          enabled
            ? "text-[var(--text-muted)] hover:bg-[var(--bg-active)] hover:text-[var(--text-main)]"
            : "cursor-default text-[var(--text-dim)] opacity-40"
        }`}
      >
        {icon}
      </button>
    </Tooltip>
  );
  return (
    <nav
      aria-label="Result pages"
      className="flex flex-shrink-0 items-center justify-center gap-2 border-t border-[var(--border-main)] bg-[var(--bg-header)] px-3 py-1 text-xs text-[var(--text-muted)]"
    >
      {turn("Previous page", hasPrevious, page - 1, <ChevronLeft size={14} aria-hidden="true" />)}
      <span aria-live="polite" className="tabular-nums">Page {page}</span>
      {turn("Next page", hasNext, page + 1, <ChevronRight size={14} aria-hidden="true" />)}
    </nav>
  );
}

function formatOmittedReason(entry: OmittedFileEntry): string {
  if (entry.reason === "TooLarge") {
    return `${formatSize(entry.size_bytes)} exceeds current file size limit`;
  }
  return entry.extension
    ? `.${entry.extension} is not in the allowed extensions`
    : "File extension is not in the allowed extensions";
}

/** What each explanation states, in the words shown and the words behind them.
 *  Both are facts about the document, not judgements of it: one says the query
 *  occurs in it as written, the other that a passage of it is a near neighbour
 *  of the query in embedding space. A combined search can establish either or
 *  both, and a document that carries both is the case it exists to surface. */
const EVIDENCE_LABELS: Record<MatchEvidence, { label: string; explanation: string }> = {
  exact_phrase: {
    label: "Exact phrase",
    explanation: "Contains the query text as written",
  },
  related_passage: {
    label: "Related passage",
    explanation: "Discusses the subject, in its own words",
  },
};

function EvidenceChips({ evidence }: { evidence: MatchEvidence[] }) {
  return (
    <span className="flex flex-shrink-0 items-center gap-1">
      {evidence.map((kind) => (
        <Tooltip key={kind} content={EVIDENCE_LABELS[kind].explanation}>
          <span className="whitespace-nowrap rounded-full border border-[var(--border-main)] px-1.5 py-0.5 text-[9px] font-medium uppercase tracking-wide text-[var(--text-muted)]">
            {EVIDENCE_LABELS[kind].label}
          </span>
        </Tooltip>
      ))}
    </span>
  );
}

function FileHeader({
  path,
  count,
  title,
  evidence,
  additionalRoots,
  onClick,
  onContextMenu,
}: {
  path: string;
  count: number;
  title?: string | null;
  /** Empty or absent for a single-lane search, where the mode already says
   *  what found the document and a chip would only restate it. */
  evidence?: MatchEvidence[];
  additionalRoots: string[];
  onClick: () => void;
  onContextMenu: (event: React.MouseEvent) => void;
}) {
  return (
    <div
      className="flex select-none items-center gap-2 px-3 py-2 bg-[var(--bg-sidebar)] border-y border-[var(--border-main)] cursor-pointer hover:bg-[var(--bg-hover)] transition-colors"
      onClick={onClick}
      onContextMenu={onContextMenu}
    >
      <AdditionalRootsIndicator roots={additionalRoots} />
      <span className="flex min-w-0 flex-1 flex-col">
        <Tooltip content={fileName(path)} className="break-words">
          <span className="truncate text-xs font-semibold text-[var(--text-main)]">
            {fileName(path)}
          </span>
        </Tooltip>
        {title && (
          <Tooltip content={title}>
            <span className="truncate text-[11px] font-normal text-[var(--text-muted)]">
              {title}
            </span>
          </Tooltip>
        )}
      </span>
      {evidence && evidence.length > 0 && <EvidenceChips evidence={evidence} />}
      <span className="text-[10px] text-[var(--text-muted)] bg-[var(--bg-active)] px-1.5 py-0.5 rounded-full">
        {count}
      </span>
      <Tooltip content={path} className="font-mono break-all">
        <span
          className="flex h-5 w-5 flex-shrink-0 items-center justify-center text-[var(--text-dim)]"
          aria-label={`Path: ${path}`}
        >
          <Folder size={12} aria-hidden="true" />
        </span>
      </Tooltip>
    </div>
  );
}

function ExpandStrip({ remaining, onExpand }: { remaining: number; onExpand: () => void }) {
  return (
    <button
      onClick={onExpand}
      className="w-full select-none py-1 text-[10px] text-[var(--accent-blue)] hover:bg-[var(--accent-blue-muted)] transition-colors border-b border-[var(--border-main)]"
    >
      Show {remaining} more matches...
    </button>
  );
}

function SortVisibilityMenu({
  anchorRef,
  open,
  onClose,
  sortKey,
  onSortKeyChange,
  displayFields,
  onToggleDisplayField,
}: {
  anchorRef: React.RefObject<HTMLButtonElement | null>;
  open: boolean;
  onClose: () => void;
  sortKey: FileSortKey;
  onSortKeyChange: (key: FileSortKey) => void;
  displayFields: FileDisplayField[];
  onToggleDisplayField: (field: FileDisplayField) => void;
}) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<{ x: number; y: number } | null>(null);

  useEffect(() => {
    if (!open) return;

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!menuRef.current?.contains(target) && !anchorRef.current?.contains(target)) {
        onClose();
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      const hadFocus = menuRef.current?.contains(document.activeElement) ?? false;
      onClose();
      if (hadFocus) anchorRef.current?.focus({ preventScroll: true });
    };

    document.addEventListener("pointerdown", handlePointerDown);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [open, onClose, anchorRef]);

  useEffect(() => {
    if (!open) setPosition(null);
  }, [open]);

  useLayoutEffect(() => {
    if (!open || !anchorRef.current || !menuRef.current) return;

    const anchorRect = anchorRef.current.getBoundingClientRect();
    const menuRect = menuRef.current.getBoundingClientRect();
    const margin = 8;
    const x = Math.min(
      Math.max(anchorRect.right - menuRect.width, margin),
      window.innerWidth - menuRect.width - margin,
    );
    const y = Math.min(anchorRect.bottom + 4, window.innerHeight - menuRect.height - margin);

    setPosition({ x, y });
  }, [open, anchorRef]);

  // Once placed, the keyboard is on the current sort.
  const placed = position !== null;
  useEffect(() => {
    if (!open || !placed) return;
    menuRef.current
      ?.querySelector<HTMLElement>('[role="menuitemradio"][aria-checked="true"]')
      ?.focus({ preventScroll: true });
  }, [open, placed]);

  /** Arrow keys move along a column of the menu (the "Show" boxes or the
   *  "Sort by" choices) and across between the two in a row. */
  const handleMenuKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const menu = menuRef.current;
    const current = document.activeElement as HTMLElement | null;
    if (!menu || !current || !menu.contains(current)) return;
    const row = current.closest<HTMLElement>("[data-sort-row]");
    const inShowColumn = current.matches('input[type="checkbox"]');
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      const target = event.key === "ArrowLeft"
        ? row?.querySelector<HTMLElement>('input[type="checkbox"]:not(:disabled)')
        : row?.querySelector<HTMLElement>('[role="menuitemradio"]');
      if (target) {
        event.preventDefault();
        target.focus({ preventScroll: true });
      }
      return;
    }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    const column = Array.from(
      menu.querySelectorAll<HTMLElement>(
        inShowColumn ? 'input[type="checkbox"]:not(:disabled)' : '[role="menuitemradio"]',
      ),
    );
    if (column.length === 0) return;
    event.preventDefault();
    const index = column.indexOf(current);
    const next =
      event.key === "Home" ? 0
        : event.key === "End" ? column.length - 1
          : event.key === "ArrowDown" ? (index + 1) % column.length
            : (index <= 0 ? column.length : index) - 1;
    column[next].focus({ preventScroll: true });
  };

  if (!open) return null;

  return createPortal(
    <div
      ref={menuRef}
      role="menu"
      aria-label="Sort and column visibility"
      onKeyDown={handleMenuKeyDown}
      className="fixed z-[150] w-52 rounded-lg border border-[var(--border-main)] bg-[var(--bg-app)] p-1 shadow-2xl"
      style={{
        left: `${position?.x ?? 0}px`,
        top: `${position?.y ?? 0}px`,
        visibility: position ? "visible" : "hidden",
      }}
    >
      <div
        aria-hidden="true"
        className="flex items-center gap-1 px-2 pb-1 pt-0.5 text-[9px] font-semibold uppercase tracking-wider text-[var(--text-dim)]"
      >
        <span className="w-8 text-center">Show</span>
        <span className="flex-1" />
        <span>Sort by</span>
      </div>
      {SORT_KEYS.map((key) => {
        const columnless = COLUMNLESS_SORT_KEYS.includes(key);
        const shown = columnless || displayFields.includes(key as FileDisplayField);
        const active = sortKey === key;
        return (
          <div
            key={key}
            data-sort-row
            className="flex items-center gap-1 rounded-md px-2 hover:bg-[var(--bg-hover)]"
          >
            <span className="flex w-8 flex-shrink-0 justify-center">
              <input
                type="checkbox"
                aria-label={`Show ${SORT_KEY_LABELS[key]} column`}
                title={columnless ? "Not a column: always the row itself" : undefined}
                checked={shown}
                disabled={columnless}
                tabIndex={-1}
                onChange={() => onToggleDisplayField(key as FileDisplayField)}
                className="h-3 w-3 rounded border-[var(--border-strong)] disabled:opacity-40"
              />
            </span>
            <button
              type="button"
              role="menuitemradio"
              aria-checked={active}
              tabIndex={active ? 0 : -1}
              onClick={() => onSortKeyChange(key)}
              className={`flex min-w-0 flex-1 items-center gap-2 rounded px-1 py-1.5 text-left text-xs outline-none focus-visible:bg-[var(--bg-active)] ${
                active ? "font-medium text-[var(--accent-blue)]" : "text-[var(--text-main)]"
              }`}
            >
              <span className="flex-1 truncate">{SORT_KEY_LABELS[key]}</span>
              <span
                aria-hidden="true"
                className={`flex h-3 w-3 flex-shrink-0 items-center justify-center rounded-full border ${
                  active ? "border-[var(--accent-blue)]" : "border-[var(--border-strong)]"
                }`}
              >
                {active && <span className="h-1.5 w-1.5 rounded-full bg-[var(--accent-blue)]" />}
              </span>
            </button>
          </div>
        );
      })}
    </div>,
    document.body,
  );
}

function FileEntryRowAdapter({
  entry,
  leadingDetails = [],
  accessory,
  displayFields,
  additionalRoots = [],
  selected,
  checked,
  detail,
  muted = false,
  drag,
  onCoverOpen,
  onClick,
  onContextMenu,
}: {
  entry: FileEntry;
  leadingDetails?: DocumentDetail[];
  accessory?: React.ReactNode;
  displayFields: FileDisplayField[];
  additionalRoots?: string[];
  selected: boolean;
  /** Tick state while the list is in selection mode; absent when it is not. */
  checked?: boolean;
  detail?: string;
  muted?: boolean;
  drag?: FileTreeDragProps;
  onCoverOpen?: () => void;
  onClick: () => void;
  onContextMenu: (event: React.MouseEvent) => void;
}) {
  const details: DocumentDetail[] = [
    ...leadingDetails,
    ...(detail ? [{ key: "detail", label: "Detail", value: detail, icon: Info }] : []),
    ...FILE_DISPLAY_FIELDS.filter((f) => displayFields.includes(f.key)).map((field) => {
      const value = displayFieldValue(entry, field.key) ?? "—";
      return {
        key: field.key,
        label: field.label,
        value,
        valueTitle: displayFieldTitle(entry, field.key),
        icon: FILE_DETAIL_ICONS[field.key],
        fullWidth: field.fullWidth,
        monospace: field.monospace ?? true,
        hideWhenMissing: field.hideWhenMissing ?? false,
        conflictTooltip: metadataConflictTooltip(entry, field.key, value),
      };
    }),
  ];

  return (
    <DocumentEntryRow
      entry={entry}
      details={details}
      nameAccessory={
        <>
          {checked !== undefined && (
            <span
              className={`flex h-4 w-4 flex-shrink-0 items-center justify-center ${
                checked ? "text-[var(--accent-blue)]" : "text-[var(--text-dim)]"
              }`}
              role="checkbox"
              aria-checked={checked}
              aria-label={`Select ${fileName(entry.path)}`}
            >
              {checked ? <CheckSquare size={12} /> : <Square size={12} />}
            </span>
          )}
          <AdditionalRootsIndicator roots={additionalRoots} />
        </>
      }
      leading={isPagedPath(entry.path) && !muted ? (
        <DocumentCover
          path={entry.path}
          version={`${entry.modified_at_ms}:${entry.size_bytes}`}
          // In selection mode a click anywhere on a row ticks it.
          onOpen={checked === undefined ? onCoverOpen : undefined}
        />
      ) : undefined}
      accessory={accessory}
      selected={selected}
      muted={muted}
      drag={drag}
      onClick={onClick}
      onContextMenu={onContextMenu}
      onTagClick={(tag) => useResearchStore.getState().setSelectedTag(tag.id)}
    />
  );
}

function AdditionalRootsIndicator({ roots }: { roots: string[] }) {
  if (roots.length === 0) return null;
  const label = `Also in ${roots.length === 1 ? "root" : `${roots.length} roots`}: ${roots.join(", ")}`;

  return (
    <Tooltip
      content={
        <span className="font-mono break-all">
          Also in {roots.length === 1 ? "root" : `${roots.length} roots`}: {roots.join(", ")}
        </span>
      }
    >
      <span
        className="inline-flex h-5 w-5 flex-shrink-0 items-center justify-center text-[var(--accent-blue)]"
        aria-label={label}
      >
        <Layers size={12} aria-hidden="true" />
      </span>
    </Tooltip>
  );
}

function MatchRow({
  match,
  path: _path,
  selected,
  onClick,
  onContextMenu,
}: {
  match: Match;
  path: string;
  selected: boolean;
  onClick: () => void;
  onContextMenu: (event: React.MouseEvent) => void;
}) {
  return (
    <button
      onClick={onClick}
      onContextMenu={onContextMenu}
      className={`w-full flex select-none items-start gap-2 px-3 py-1 text-left hover:bg-[var(--bg-hover)] transition-colors ${
        selected ? "bg-[var(--bg-active)]" : ""
      }`}
    >
      <span className="text-xs text-[var(--accent-blue)] w-10 flex-shrink-0 font-mono text-right pt-px">
        {originLabel(match.origin)}
      </span>
      {match.score != null && (
        <span className="text-xs text-[var(--text-muted)] flex-shrink-0 font-mono pt-px">
          {(match.score * 100).toFixed(0)}%
        </span>
      )}
      <span className="text-xs line-clamp-3 flex-1 font-mono break-all">
        {highlightMatch(match.context_before, match.matched_text, match.context_after)}
      </span>
    </button>
  );
}

function FieldMatchRow({
  fieldMatch,
  onClick,
  onContextMenu,
}: {
  fieldMatch: SearchFieldMatch;
  onClick: () => void;
  onContextMenu: (event: React.MouseEvent) => void;
}) {
  return (
    <button
      onClick={onClick}
      onContextMenu={onContextMenu}
      className="w-full flex select-none items-start gap-2 px-3 py-1 text-left hover:bg-[var(--bg-hover)] transition-colors"
    >
      <span className="text-xs text-[var(--accent-blue)] w-10 flex-shrink-0 text-right pt-px">
        {FIELD_MATCH_LABELS[fieldMatch.field]}
      </span>
      <span className="text-xs line-clamp-3 flex-1 break-all">
        {highlightMatch(
          fieldMatch.context_before,
          fieldMatch.matched_text,
          fieldMatch.context_after,
        )}
      </span>
    </button>
  );
}
