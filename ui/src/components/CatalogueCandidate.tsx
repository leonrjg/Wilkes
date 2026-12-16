import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Bookmark, Check, Download, ExternalLink, X } from "react-feather";
import type {
  CatalogueCourseProgress,
  CatalogueDownloadProgress,
  LiteratureSearchResult,
} from "../lib/types";
import { openLink } from "../lib/openLink";
import { useCatalogueAdd } from "../hooks/useCatalogueAdd";
import { findSavedWork, useSavedWorksStore } from "../stores/useSavedWorksStore";
import { useToasts } from "./Toast";
import {
  type AddStage,
  paperKey,
  useCatalogueSearch,
  useCatalogueSearchStore,
  useCatalogueStore,
} from "../stores/useCatalogueStore";
import { Tooltip } from "@leonrjg/wilkes-reader";
import { useBrowserHold } from "../stores/useBrowserStore";
import { ImageViewer } from "./DocumentCover";

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * A row's facts, as one run of text rather than a row of chips.
 *
 * Each fact used to be its own flex item, and a flex item cannot be broken
 * across lines: three facts that did not fit side by side took three lines
 * even when two of them were one word. Joined, the line fills to the edge and
 * wraps where the text allows, which is the difference between a two-line row
 * and a four-line one. Clamped at two lines, with the whole thing on hover,
 * because these are facts to skim past, not to read.
 */
/** The facts a row shows under its title, one line of them, or nothing when
 *  the provider reported none. */
function metaText(parts: (string | null | undefined | false)[]): string | null {
  const shown: string[] = [];
  for (const part of parts) {
    if (typeof part !== "string" || part === "") continue;
    // A fact the line has already said is not said again: a feed's row names
    // the feed and the full date first, and the work then repeats the feed as
    // its venue and the date as its year. Matched as a whole word, so "en"
    // is not taken for said by "Open access".
    const said = new RegExp(`(^|[\\s·,])${part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[\\s·,])`);
    if (said.test(shown.join(" · "))) continue;
    shown.push(part);
  }
  return shown.length === 0 ? null : shown.join(" · ");
}

function MetaLine({ text }: { text: string }) {
  return (
    <Tooltip content={text} size="wide">
      <p className="line-clamp-2 text-[10px] leading-snug text-[var(--text-dim)]">{text}</p>
    </Tooltip>
  );
}

/** A title long enough to take four lines is a title nobody reads to the end
 *  of in a pane this wide. Two lines, the rest on hover, and everything the
 *  provider said about the work on a click. */
function RowTitle({ title, onOpen }: { title: string; onOpen: () => void }) {
  return (
    <Tooltip content={title} size="wide">
      <button
        type="button"
        onClick={onOpen}
        aria-label={`Details for ${title}`}
        className="text-left text-[11px] font-medium leading-snug text-[var(--text-main)] hover:underline"
      >
        <span className="line-clamp-2">{title}</span>
      </button>
    </Tooltip>
  );
}

/** A fact's link, followed the way every link in the app is. */
function DetailLink({ href }: { href: string }) {
  return (
    <a
      href={href}
      rel="noreferrer noopener"
      onClick={(e) => {
        e.preventDefault();
        openLink(href).catch((err) => console.error("Open catalogue link failed:", err));
      }}
      className="break-all text-[var(--accent-blue)] hover:underline"
    >
      {href}
    </a>
  );
}

/**
 * Everything a provider said about one result, over the app: the picture at a
 * size it can be seen, every fact it reported, the summary whole, and where it
 * links. The row is a line to skim; this is the place to read it. A fact the
 * provider did not report is left out rather than shown blank.
 */
function WorkDetails({
  provider,
  work,
  title,
  link,
  doiLink,
  actions,
  onClose,
}: {
  provider: string;
  work: LiteratureSearchResult;
  title: string;
  link: string | null;
  doiLink: string | null;
  /** The row's own buttons, so what can be done from the row can be done here. */
  actions: ReactNode;
  onClose: () => void;
}) {
  const titleId = useId();
  const closeButton = useRef<HTMLButtonElement>(null);
  const [imageFailed, setImageFailed] = useState(false);
  useBrowserHold(true);
  const source = useCatalogueStore(
    (s) => s.providerOptions.find((option) => option.provider === provider)?.name ?? provider,
  );
  // Once, on opening: the row re-renders while it downloads, and focus
  // pulled back to Close each time would be taken from whatever was pressed.
  useEffect(() => {
    closeButton.current?.focus();
  }, []);

  const facts: [string, ReactNode][] = [
    ["Source", source],
    ["Authors", work.authors],
    ["Published", work.publication_date ?? (work.year !== null ? `${work.year}` : null)],
    ["Venue", work.venue],
    ["Publisher", work.publisher !== work.venue ? work.publisher : null],
    [
      "Citations",
      work.citation_count !== null ? work.citation_count.toLocaleString() : null,
    ],
    ["Kind", work.kind],
    ["Subject", work.subject],
    ["Language", work.language],
    ["Pages", work.pages !== null ? work.pages.toLocaleString() : null],
    ["Format", work.file_format],
    ["File size", work.file_size],
    ["Licence", work.license],
    ["Access", work.open_access_status ?? (work.is_open_access ? "Open access" : null)],
    ["DOI", doiLink !== null ? <DetailLink href={doiLink} /> : null],
    ["Page", work.landing_page_url !== null ? <DetailLink href={work.landing_page_url} /> : null],
    ["File", work.pdf_url !== null ? <DetailLink href={work.pdf_url} /> : null],
    ["Identifier", work.id],
  ];
  const shown = facts.filter(([, value]) => value !== null && value !== "");

  return createPortal(
    // A portal is outside the row in the page but inside it in React, so what
    // happens here would otherwise reach whatever the row sits in — a search
    // result's own handlers, for the strip under one. It stops here, and
    // Escape is therefore heard here rather than on the window.
    <div
      className="fixed inset-0 z-[160] flex items-center justify-center bg-black/50 px-4"
      onMouseDown={(event) => {
        event.stopPropagation();
        if (event.target === event.currentTarget) onClose();
      }}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
      onContextMenu={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === "Escape") {
          event.preventDefault();
          onClose();
        }
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        // Focusable, so a click on its text keeps Escape working.
        tabIndex={-1}
        className="flex max-h-[85vh] w-full max-w-xl flex-col overflow-hidden rounded-lg border border-[var(--border-main)] bg-[var(--bg-app)] shadow-2xl outline-none"
      >
        <div className="flex items-start gap-2 border-b border-[var(--border-main)] px-3 py-2">
          <h2 id={titleId} className="min-w-0 flex-1 text-sm font-semibold leading-snug text-[var(--text-main)]">
            {title}
          </h2>
          <div className="flex shrink-0 items-center gap-1">
            {actions}
            <button
              ref={closeButton}
              type="button"
              onClick={onClose}
              aria-label="Close details"
              className="flex h-[26px] w-[26px] items-center justify-center rounded text-[var(--text-dim)] transition-colors hover:text-[var(--text-main)]"
            >
              <X size={14} />
            </button>
          </div>
        </div>
        <div className="flex min-h-0 flex-col gap-3 overflow-y-auto p-3">
          <div className="flex items-start gap-3">
            {work.image_url && !imageFailed && (
              <img
                src={work.image_url}
                alt={`Image for ${title}`}
                referrerPolicy="no-referrer"
                onError={() => setImageFailed(true)}
                className="max-h-64 w-36 shrink-0 rounded object-contain"
              />
            )}
            <dl className="grid min-w-0 flex-1 grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-[11px] leading-snug">
              {shown.map(([label, value]) => (
                <div key={label} className="contents">
                  <dt className="text-[var(--text-dim)]">{label}</dt>
                  <dd className="min-w-0 break-words text-[var(--text-main)]">{value}</dd>
                </div>
              ))}
            </dl>
          </div>
          {work.summary?.trim() && (
            <p className="whitespace-pre-wrap break-words text-[11px] leading-relaxed text-[var(--text-muted)]">
              {work.summary.trim()}
            </p>
          )}
          {link === null && (
            <p className="text-[10px] text-[var(--text-dim)]">The provider gave no link for this work.</p>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}

/** A result's picture, which opens as large as the window allows on a click,
 *  as a document's cover in the sidebar does. It is the picture this row has
 *  already drawn, so the viewer cannot be left waiting on it. */
function ResultImage({ url, title }: { url: string; title: string }) {
  const [failed, setFailed] = useState(false);
  const [viewing, setViewing] = useState(false);
  if (failed) return null;
  return (
    <>
      <button
        type="button"
        onClick={() => setViewing(true)}
        aria-label={`Show image for ${title}`}
        className="shrink-0 cursor-zoom-in rounded border border-transparent hover:border-[var(--border-strong)]"
      >
        {/* As tall as the picture is at this width, up to a cover's height: a
            landscape picture in a cover-shaped box left the row half empty. */}
        <img
          src={url}
          alt={`Image for ${title}`}
          loading="lazy"
          referrerPolicy="no-referrer"
          onError={() => setFailed(true)}
          className="block h-auto max-h-20 w-14 rounded object-contain"
        />
      </button>
      {viewing && (
        <ImageViewer
          src={url}
          failed={false}
          label={`Image for ${title}`}
          referrerPolicy="no-referrer"
          onClose={() => setViewing(false)}
        />
      )}
    </>
  );
}

function ResultDescription({ text, title }: { text: string; title: string }) {
  const [expanded, setExpanded] = useState(false);
  const id = useId();
  return (
    <div className="flex min-w-0 flex-col items-start gap-0.5">
      <p
        id={id}
        className={`${expanded ? "whitespace-pre-wrap" : "line-clamp-2"} break-words text-[10px] leading-snug text-[var(--text-muted)]`}
      >
        {text}
      </p>
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={id}
        aria-label={`${expanded ? "Collapse" : "Expand"} description for ${title}`}
        onClick={() => setExpanded((current) => !current)}
        className="text-[10px] text-[var(--text-dim)] hover:text-[var(--text-main)] hover:underline"
      >
        {expanded ? "Show less" : "Show more"}
      </button>
    </div>
  );
}

interface Props {
  /** The provider that returned the result, as the registry names it. */
  provider: string;
  work: LiteratureSearchResult;
  /** Compact drops the blurb: the strip under a search result is an offer, not
   *  a reading list, and four two-line rows beat two paragraphs. It also drops
   *  the row's filters, which refine the search of the pane the row is in —
   *  and only a row in a pane has one. */
  compact?: boolean;
  /** The provider's name, for a list that mixes providers and so has no
   *  heading to say whose row this is. */
  source?: string;
  /** Whether the row offers the filters that refine its pane's search. Off
   *  where the pane is not showing a search, so a filter would refine one
   *  nobody can see. */
  refinable?: boolean;
  /** In place of the row's save and add buttons, for a list whose rows come
   *  into the library another way: a feed's inbox imports through its feed. */
  actions?: ReactNode;
}

/**
 * One result a provider returned — a paper, a textbook, a course — shared by
 * the pane and the search-result strip so that it looks and behaves the same
 * wherever it is offered.
 *
 * One row for all of them, because they are one type: a result carries the
 * facts its source knows and the row shows the ones it carries. A paper has a
 * year, a venue and a citation count; a textbook has a kind, a subject, a
 * licence and a blurb; neither shows a blank for what the other has.
 */
export default function CatalogueCandidate({
  provider,
  work,
  compact = false,
  source,
  refinable = !compact,
  actions,
}: Props) {
  const { add, canAdd, needsDirectory, readOnly, stageOf, isAdded } = useCatalogueAdd();
  const stage = stageOf(provider, work);
  const adding = stage !== undefined;
  // Staged is not added. `acquired` is written when the file lands in uploads,
  // which is before it is moved into the library, so a row that read it alone
  // said "Added" — and offered no way to see the move — while the move was
  // still running.
  const added = !adding && isAdded(provider, work);
  // Keyed by the URL this row asked for, so two rows added at once do not
  // read each other's bytes.
  const download = useCatalogueStore((s) =>
    work.pdf_url === null ? undefined : s.downloads[work.pdf_url],
  );
  // A course reports its own two-stage progress; the byte stream above cannot
  // say which of forty documents it belongs to.
  const courseProgress = useCatalogueStore((s) =>
    work.landing_page_url === null ? undefined : s.courseProgress[work.landing_page_url],
  );
  const course = useCatalogueStore((s) => s.courses[paperKey(provider, work)]);
  // A provider may return a record with no title. It is still a record the
  // user can open, so it is named by what identifies it rather than dropped.
  const title = work.title ?? (work.doi !== null ? `DOI ${work.doi}` : work.id);
  // A user-described provider may report the DOI already as a resolver URL.
  const doiLink =
    work.doi === null ? null : /^https?:\/\//i.test(work.doi) ? work.doi : `https://doi.org/${work.doi}`;
  const link = work.landing_page_url ?? doiLink;
  // What adding would do was decided by the source that returned the result.
  // A result nothing can fetch says so rather than offering a button that
  // would fail on click.
  const acquisition = work.acquisition ?? (work.pdf_url === null ? "none" : "direct");
  const isCourse = acquisition === "course";
  const acquirable = acquisition !== "none" && !(isCourse && work.landing_page_url === null);

  const addTitle = readOnly
    ? "This workspace is read-only"
    : needsDirectory
      ? "Choose a directory before adding documents"
      : isCourse
        ? "Fetch every document this course publishes, with a generated syllabus, into the current directory"
        : "Fetch this document and add it to the current directory";

  const [detailsOpen, setDetailsOpen] = useState(false);
  const closeDetails = () => setDetailsOpen(false);
  // What a person chooses by comes first — when, how cited, whether it can be
  // had — because the line is clamped at two lines and a long author list used
  // to push the citations and the access out of view. A count the provider did
  // not report is left out rather than shown as zero, and "open access" is left
  // to the licence where the whole source is an open catalogue.
  const meta = metaText([
    source,
    work.year !== null && `${work.year}`,
    work.citation_count !== null &&
      `${work.citation_count.toLocaleString()} citation${work.citation_count === 1 ? "" : "s"}`,
    work.is_open_access && work.kind === null && "Open access",
    work.subject,
    work.authors,
    work.venue,
    work.publisher !== work.venue && work.publisher,
    work.language,
    work.file_format,
    work.file_size,
    work.license,
    work.pages !== null && `${work.pages.toLocaleString()} pp`,
  ]);
  const description = !compact && work.summary?.trim() ? (
    <ResultDescription key={work.summary} text={work.summary} title={title} />
  ) : null;
  const buttons = (
    <>
      {actions === undefined && <SaveButton provider={provider} work={work} title={title} />}
      {link !== null && <OpenLink link={link} title={title} />}
      {actions}
      {actions === undefined && acquirable && (
        <AddButton
          title={title}
          tooltip={added ? "Added to this library" : addTitle}
          onAdd={() => void add(provider, work)}
          disabled={!canAdd || adding || added}
          adding={adding}
          added={added}
        />
      )}
    </>
  );

  return (
    <div className="flex items-start gap-2 py-1.5">
      {detailsOpen && (
        <WorkDetails
          provider={provider}
          work={work}
          title={title}
          link={link}
          doiLink={doiLink}
          actions={buttons}
          onClose={closeDetails}
        />
      )}
      {!compact && work.image_url && (
        <ResultImage key={work.image_url} url={work.image_url} title={title} />
      )}
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        {/* The title takes the row's whole width and the buttons sit beside the
            facts under it: beside the title they squeezed it into a column a
            few words wide, and the title is what the row is read by. */}
        <RowTitle title={title} onOpen={() => setDetailsOpen(true)} />
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0 flex-1">
            {meta !== null ? (
              <MetaLine text={meta} />
            ) : (
              // With no facts to show, the description takes their place
              // beside the buttons rather than leaving them a row of their own.
              description
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1">{buttons}</div>
        </div>

        {meta !== null && description}
        {refinable && <ResultFilters provider={provider} work={work} title={title} />}
        {stage !== undefined && (
          <AddProgress
            stage={stage}
            title={title}
            download={download}
            course={isCourse ? courseProgress : undefined}
          />
        )}
        {added && course !== undefined && (
          /* What a course actually turned out to be. A gap in the sequence has
             a reason, and saying "4 audiovisual" is how a reader learns the
             lectures they cannot find were never documents. */
          <span className="text-[10px] text-[var(--text-dim)]">
            {course.documents.length} document
            {course.documents.length === 1 ? "" : "s"} and a syllabus
            {course.skipped.length > 0 && `, ${course.skipped.length} skipped`}
            {course.failures.length > 0 && `, ${course.failures.length} failed`}
          </span>
        )}
        {/* Why there is no add button, in the space a button would have
            taken. What adding a course *does* is the button's own tooltip:
            a paragraph of it under every course row was the same sentence
            repeated down the pane. */}
        {actions === undefined && !acquirable && (work.kind !== null || work.is_open_access) && (
          <span className="text-[10px] leading-snug text-[var(--text-dim)]">
            {work.kind !== null
              ? "No downloadable copy — open it to read it where it lives."
              : "Listed as open access, but no file was reported — open it to find one."}
          </span>
        )}
      </div>
    </div>
  );
}

/** What each stage of an add is called, in the order they happen. */
const STAGE_LABELS: Record<AddStage, string> = {
  resolving: "Finding a copy…",
  fetching: "Fetching…",
  importing: "Adding to the library…",
};

/**
 * One row's add, reported from the click until the file is in the library.
 *
 * The byte counter used to be the whole of this, so a row said nothing while
 * a provider was being asked where the file was, nothing between the request
 * going out and the first byte arriving, and nothing while the fetched file
 * was moved into the root — and that last silence flipped the button back to
 * an enabled "Add" for as long as the move took.
 *
 * Where there is a denominator the bar shows the fraction. Where there is not
 * — every stage but one, and a chunked response even in that one — it shows
 * that work is happening and does not pretend to know how much is left.
 */
function AddProgress({
  stage,
  title,
  download,
  course,
}: {
  stage: AddStage;
  title: string;
  download?: CatalogueDownloadProgress;
  /** A course reports its own two phases; the byte stream cannot say which of
   *  forty documents it belongs to. */
  course?: CatalogueCourseProgress;
}) {
  if (stage === "fetching" && course !== undefined) {
    return <CourseProgress course={course} title={title} />;
  }
  if (stage === "fetching" && download !== undefined) {
    return <DownloadProgress download={download} title={title} />;
  }
  return <Working label={STAGE_LABELS[stage]} title={title} />;
}

/** A stage that is under way with no way to say how far. The bar carries no
 *  `aria-valuenow`, which is how a progress bar says it is indeterminate. */
function Working({ label, title }: { label: string; title: string }) {
  return (
    <div className="flex flex-col gap-1 pt-0.5">
      <span className="text-[10px] leading-snug text-[var(--text-dim)]">{label}</span>
      <div
        role="progressbar"
        aria-label={`Adding ${title}`}
        className="animate-shimmer h-0.5 w-full overflow-hidden rounded bg-[var(--bg-active)]"
      />
    </div>
  );
}

function CourseProgress({
  course,
  title,
}: {
  course: CatalogueCourseProgress;
  title: string;
}) {
  const label =
    course.stage === "manifest"
      ? `Reading the course${course.total !== null ? ` — ${course.done} of ${course.total}` : ""}`
      : `Document ${course.done}${course.total !== null ? ` of ${course.total}` : ""}`;
  if (course.total === null || course.total <= 0) {
    return <Working label={label} title={title} />;
  }
  return (
    <div className="flex flex-col gap-1 pt-0.5">
      <span className="text-[10px] leading-snug text-[var(--text-dim)]">{label}</span>
      <div
        role="progressbar"
        aria-label={`Fetching ${title}`}
        aria-valuemin={0}
        aria-valuemax={course.total}
        aria-valuenow={course.done}
        className="h-0.5 w-full overflow-hidden rounded bg-[var(--bg-app)]"
      >
        <div
          className="h-full bg-[var(--accent-blue)] transition-[width] duration-200"
          style={{ width: `${Math.min(100, Math.round((course.done / course.total) * 100))}%` }}
        />
      </div>
    </div>
  );
}

function DownloadProgress({
  download,
  title,
}: {
  download: CatalogueDownloadProgress;
  title: string;
}) {
  /* A chunked response has no length, so there is a figure but no fraction.
     Saying how much has arrived is still more than an ellipsis says, and the
     bar below it moves without claiming to know the end. */
  if (download.total_bytes === null || download.total_bytes <= 0) {
    return <Working label={`${formatBytes(download.received_bytes)} so far`} title={title} />;
  }
  return (
    <div className="flex flex-col gap-1 pt-0.5">
      <span className="text-[10px] leading-snug text-[var(--text-dim)]">
        {formatBytes(download.received_bytes)} of {formatBytes(download.total_bytes)}
      </span>
      <div
        role="progressbar"
        aria-label={`Downloading ${title}`}
        aria-valuemin={0}
        aria-valuemax={download.total_bytes}
        aria-valuenow={download.received_bytes}
        className="h-0.5 w-full overflow-hidden rounded bg-[var(--bg-app)]"
      >
        <div
          className="h-full bg-[var(--accent-blue)] transition-[width] duration-200"
          style={{
            width: `${Math.min(100, Math.round((download.received_bytes / download.total_bytes) * 100))}%`,
          }}
        />
      </div>
    </div>
  );
}

/**
 * Keeps the result for later, or lets it go. Offered on every row, the strip's
 * included: a result is worth keeping wherever it was found, and whether it
 * can be fetched now says nothing about whether it is wanted.
 */
function SaveButton({
  provider,
  work,
  title,
}: {
  provider: string;
  work: LiteratureSearchResult;
  title: string;
}) {
  const saved = useSavedWorksStore((s) => findSavedWork(s.works, provider, work));
  const save = useSavedWorksStore((s) => s.save);
  const remove = useSavedWorksStore((s) => s.remove);
  const { addToast } = useToasts();
  const [busy, setBusy] = useState(false);
  const toggle = async () => {
    setBusy(true);
    try {
      if (saved === undefined) await save(provider, work);
      else await remove(saved.id);
    } catch (error) {
      console.error("saving a literature result failed:", error);
      addToast(`Could not ${saved === undefined ? "save" : "unsave"} ${title}: ${error}`, {
        type: "error",
      });
    } finally {
      setBusy(false);
    }
  };
  return (
    <Tooltip content={saved === undefined ? "Save for later" : "Remove from saved"}>
      <button
        type="button"
        onClick={() => void toggle()}
        disabled={busy}
        aria-pressed={saved !== undefined}
        aria-label={`${saved === undefined ? "Save" : "Unsave"} ${title}`}
        className={`flex h-[26px] w-[26px] items-center justify-center rounded border border-[var(--border-main)] bg-[var(--bg-app)] transition-colors disabled:opacity-50 ${
          saved === undefined
            ? "text-[var(--text-muted)] hover:text-[var(--text-main)]"
            : "text-[var(--accent-blue)]"
        }`}
      >
        <Bookmark size={12} fill={saved === undefined ? "none" : "currentColor"} />
      </button>
    </Tooltip>
  );
}

function OpenLink({ link, title }: { link: string; title: string }) {
  return (
    <Tooltip content="Open link">
      <a
        href={link}
        rel="noreferrer noopener"
        onClick={(e) => {
          e.preventDefault();
          openLink(link).catch((err) => console.error("Open catalogue link failed:", err));
        }}
        aria-label={`Open ${title}`}
        className="flex h-[26px] w-[26px] items-center justify-center rounded border border-[var(--border-main)] bg-[var(--bg-app)] text-[var(--text-muted)] transition-colors hover:text-[var(--text-main)]"
      >
        <ExternalLink size={12} />
      </a>
    </Tooltip>
  );
}

function AddButton({
  title,
  tooltip,
  onAdd,
  disabled,
  adding,
  added,
}: {
  title: string;
  tooltip: string;
  onAdd: () => void;
  disabled: boolean;
  adding: boolean;
  added: boolean;
}) {
  return (
    <Tooltip content={tooltip}>
      <button
        type="button"
        onClick={onAdd}
        disabled={disabled}
        aria-label={`Add ${title} to library`}
        className="flex h-[26px] min-w-[26px] items-center justify-center gap-1 rounded border border-[var(--border-main)] bg-[var(--bg-app)] px-1.5 text-[10px] font-bold uppercase tracking-wider text-[var(--text-main)] transition-colors hover:bg-[var(--bg-active)] disabled:opacity-50"
      >
        {added ? (
          <>
            <Check size={11} /> Added
          </>
        ) : adding ? (
          /* "Adding", not "Downloading": the button is busy for the resolve
             and the move as well, and only the middle of that is a download. */
          <span
            aria-label="Adding"
            className="h-[11px] w-[11px] animate-spin rounded-full border border-current border-t-transparent"
          />
        ) : (
          <Download size={11} />
        )}
      </button>
    </Tooltip>
  );
}

/**
 * The filters a provider can set from this row: "works citing this one".
 *
 * A provider declares them (`from_result` names the result field that supplies
 * the value), so the row knows nothing about citations or about any provider;
 * it offers whatever was declared, for a row that holds the field. Using one
 * sets that filter to this row and lists the provider by it, keeping the
 * row's title as what the filter's chip says.
 */
function ResultFilters({
  provider,
  work,
  title,
}: {
  provider: string;
  work: LiteratureSearchResult;
  title: string;
}) {
  const filters = useCatalogueStore(
    (s) =>
      s.providerOptions.find((option) => option.provider === provider)?.capabilities.browse
        ?.filters,
  );
  const search = useCatalogueSearchStore();
  const setFilter = useCatalogueSearch((s) => s.setBrowseFilter);
  const refine = useCatalogueSearch((s) => s.refine);
  const offers = (filters ?? []).flatMap((filter) => {
    if (filter.from_result === null) return [];
    const value = (work as unknown as Record<string, unknown>)[filter.from_result];
    return typeof value === "string" && value !== "" ? [{ filter, value }] : [];
  });
  if (offers.length === 0) return null;
  return (
    <p className="flex flex-wrap gap-x-2 text-[10px] leading-snug">
      {offers.map(({ filter, value }) => (
        <button
          key={filter.name}
          type="button"
          onClick={() => {
            setFilter(provider, filter.name, [value], { [value]: title });
            void refine(search.getState().query, provider);
          }}
          aria-label={`${filter.label} ${title}`}
          className="text-[var(--text-dim)] underline-offset-2 transition-colors hover:text-[var(--accent-blue)] hover:underline"
        >
          {filter.label}
        </button>
      ))}
    </p>
  );
}
