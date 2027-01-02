import { useCallback, useState, type ReactNode } from "react";
import { ChevronRight, Edit3, Slash } from "react-feather";
import type { AnsweredQuestion, DecisionPage, ReaderEvent, SentenceUnit, SignalStatus, TextSpan, Verdict } from "../lib/lovm";
import { eventsOfSentence } from "../lib/lovm/analysis";
import { BADGES, DISMISS_REASONS, TIERS, detailOf, findingOf, isAboutWords } from "../lib/lovm/labels";
import { errorMessage } from "../lib/lovm/session";
import type { LovmAssistant } from "../hooks/useLovm";
import { useViewerStore } from "../stores/useViewerStore";
import { useGenerationStream, type GenerationStreamPhase } from "../hooks/useGenerationStream";
import { api } from "../services";
import { BadgeLabel, LOVM_BUTTON, LOVM_FIELD, LOVM_HEADING, LOVM_LINK, LOVM_PRIMARY, Passage } from "./LovmShared";
import { fileName } from "./DocumentEntryRow";
import { PaneError } from "./PaneError";
import Definition from "./Definition";

function Streamed({ phase, retry, waiting, failed }: {
  phase: GenerationStreamPhase;
  retry(): void;
  waiting: string;
  failed: string;
}) {
  if (phase.kind === "absent") return null;
  if (phase.kind === "failed") {
    return <PaneError title={failed} detail={phase.error} action={{ label: "Try again", onClick: retry }} />;
  }
  return (
    <p aria-live="polite" className="whitespace-pre-wrap leading-relaxed text-[var(--text-main)]">
      {phase.kind === "queued" ? <span className="italic text-[var(--text-dim)]">{waiting}</span> : phase.text}
      {phase.kind === "streaming" && <span className="animate-pulse">▍</span>}
    </p>
  );
}

function standing(rank: number): string {
  const share = Math.round(rank * 100);
  return share >= 100 ? "the highest in this document" : `higher than ${share}% of this document`;
}

/** What a finding rests on, signal by signal. */
function Evidence({ event, signals }: { event: ReaderEvent; signals: ReadonlyMap<string, SignalStatus> }) {
  const sources = new Set(event.support.filter((support) => support.agrees).map((support) => support.source)).size;
  const strength = Math.round(event.strength * 100);
  return (
    <div className="space-y-1.5 text-[11px] text-[var(--text-dim)]">
      <p className="font-medium text-[var(--text-muted)]">
        {sources === 1 ? "1 source" : `${sources} sources agree`} · strength {strength}%
      </p>
      <ul className="space-y-1.5">
        {event.support.map((support) => (
          <li key={support.signal} className="leading-snug">
            <span className="font-medium text-[var(--text-muted)]">{signals.get(support.signal)?.claim ?? support.signal}</span>
            {" "}
            <span title={TIERS[support.tier].meaning}>({TIERS[support.tier].label.toLowerCase()})</span>
            {": "}
            {support.score.toFixed(2)}, {standing(support.rank)}
            {!support.agrees && ", does not agree"}
            {support.baseline !== null && (
              <>
                {", "}
                {Math.abs(support.baseline).toFixed(1)} standard deviations {support.baseline < 0 ? "below" : "above"} your usual
              </>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** What a page of the library says, and where. */
export function PageQuote({ page, canOpen }: {
  page: DecisionPage;
  /** Whether the page can be shown beside what this is in. */
  canOpen: boolean;
}) {
  const name = fileName(page.path);
  const at = page.page === null ? "" : `, page ${page.page}`;
  // A long name is cut, and never the page.
  const where = (
    <span className="flex min-w-0">
      <span className="truncate">{name}</span>
      <span className="shrink-0 whitespace-pre">{at}</span>
    </span>
  );
  return (
    <figure className="space-y-1 text-[11px]">
      <blockquote className="selectable line-clamp-6 border-l border-[var(--border-strong)] pl-2.5 leading-relaxed text-[var(--text-muted)]">
        {page.text}
      </blockquote>
      <figcaption title={page.path} className="text-[10px] font-medium text-[var(--text-dim)]">
        {canOpen
          ? (
            <button
              type="button"
              aria-label={`Open ${name}${at}`}
              onClick={() => useViewerStore.getState().openMatch({
                path: page.path,
                origin: page.page === null ? { TextFile: { line: 0, col: 0 } } : { PdfPage: { page: page.page, bbox: null } },
              })}
              className={`block max-w-full text-left ${LOVM_LINK}`}
            >
              {where}
            </button>
          )
          : where}
      </figcaption>
    </figure>
  );
}

/** How a decision was answered, question by question, and the library page it
 *  was made with. */
export function Answers({ answered, page, canOpen = false }: {
  answered: AnsweredQuestion[];
  page: DecisionPage | null;
  canOpen?: boolean;
}) {
  return (
    <div className="space-y-2.5 text-[11px] text-[var(--text-dim)]">
      <ul className="space-y-2">
        {answered.map(({ ask, chances }) => {
          const sorted = [...chances].sort((a, b) => b[1] - a[1]);
          return (
            <li key={ask} className="space-y-0.5">
              <span className="block whitespace-pre-wrap text-[var(--text-main)] [overflow-wrap:anywhere]">{ask}</span>
              <span className="block text-[var(--text-muted)]">
                {sorted.map(([name, chance]) => `${name} ${Math.round(chance * 100)}%`).join(" · ")}
              </span>
            </li>
          );
        })}
      </ul>
      {page && <PageQuote page={page} canOpen={canOpen} />}
    </div>
  );
}

/** What a term the draft leaves unexplained means, for the writer to go by.
 *  Looked up when it is asked for. */
function TermDefinition({ term, path }: { term: string; path: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="space-y-1.5">
      <button
        type="button"
        aria-expanded={open}
        aria-label={`Definition of ${term}`}
        onClick={() => setOpen(!open)}
        className="inline-flex items-center gap-1 rounded px-1 py-0.5 text-[11px] font-medium text-[var(--text-dim)] transition-colors hover:bg-[var(--bg-active)] hover:text-[var(--text-main)]"
      >
        <ChevronRight size={11} aria-hidden="true" className={`transition-transform ${open ? "rotate-90" : ""}`} />
        Definition
      </button>
      {open && (
        <div className="border-l border-[var(--border-strong)] pl-3">
          <Definition term={term} place={{ kind: "draft", path }} />
        </div>
      )}
    </div>
  );
}

/** One thing that happened to the reader, and why it is thought to have: in
 *  words where a language model can give them, and the measurements. */
export function Finding({ assistant, event, signals, leading = false }: {
  assistant: LovmAssistant;
  event: ReaderEvent;
  signals: ReadonlyMap<string, SignalStatus>;
  /** The one the mark was given for, which the card already names. */
  leading?: boolean;
}) {
  const { session, snapshot, canWrite } = assistant;
  const [open, setOpen] = useState(false);
  const [asked, setAsked] = useState(false);
  // Explained by the model that made it, which needs no language model.
  const checked = event.kind === "unsound";
  const start = useCallback(
    (requestId: string) => session.inOrder(() => api.lovmExplain(requestId, session.path, event.id)),
    [session, event.id],
  );
  const { phase, retry } = useGenerationStream({
    enabled: asked && (canWrite || checked),
    requestKey: event.id,
    task: "event_explanation",
    start,
  });
  const detail = detailOf(event);
  const finding = findingOf(event, snapshot.doc.sliceString(event.span.start, event.span.end));
  const toggle = () => {
    // Folded away unfinished, it is stopped; finished, it is kept to unfold.
    setAsked(!open || phase.kind === "done");
    setOpen(!open);
  };

  return (
    <li className="space-y-1.5">
      {!leading && (
        <p className="text-xs font-medium leading-snug text-[var(--text-main)]">
          {finding}
          {event.tentative && !event.decision?.note && <span className="font-normal text-[var(--text-dim)]"> · tentative</span>}
        </p>
      )}
      {detail && <p className="text-xs leading-snug text-[var(--text-muted)] [overflow-wrap:anywhere]">{detail}</p>}
      {event.related && <Passage assistant={assistant} span={event.related} />}
      {event.decision && <Answers answered={event.decision.answered} page={event.decision.page} canOpen />}
      {event.decision?.about === "term" && event.detail && (
        <TermDefinition term={event.detail} path={session.path} />
      )}
      {/* How a decision was answered is above, so only words are left to add. */}
      {(event.decision ? canWrite && !event.decision.note : true) && (
        <button
          type="button"
          aria-expanded={open}
          aria-label={`Why: ${finding}`}
          onClick={toggle}
          className="inline-flex items-center gap-1 rounded px-1 py-0.5 text-[11px] font-medium text-[var(--text-dim)] transition-colors hover:bg-[var(--bg-active)] hover:text-[var(--text-main)]"
        >
          <ChevronRight size={11} aria-hidden="true" className={`transition-transform ${open ? "rotate-90" : ""}`} />
          Why
        </button>
      )}
      {open && (
        <div className="space-y-2 border-l border-[var(--border-strong)] pl-3">
          <Streamed
            phase={phase}
            retry={retry}
            waiting={checked ? "Asking the reasoning checker…" : "Putting it into words…"}
            failed="No explanation"
          />
          {checked && phase.kind !== "absent" && phase.kind !== "failed" && (
            <p className="text-[10px] text-[var(--text-dim)]">A step is a sentence, counted from the start of the draft.</p>
          )}
          {!event.decision && <Evidence event={event} signals={signals} />}
        </div>
      )}
    </li>
  );
}

/** The sentence with the words its findings are about picked out. */
export function MarkedSentence({ text, start, words }: { text: string; start: number; words: TextSpan[] }) {
  const parts: ReactNode[] = [];
  let at = 0;
  for (const span of [...words].sort((a, b) => a.start - b.start)) {
    const from = Math.max(at, span.start - start);
    const to = Math.min(text.length, span.end - start);
    if (from >= to) continue;
    const picked = text.slice(from, to);
    const lead = picked.length - picked.trimStart().length;
    parts.push(text.slice(at, from + lead));
    parts.push(
      <mark
        key={from}
        className="bg-transparent text-[var(--text-main)] underline decoration-[var(--text-dim)] decoration-1 underline-offset-2"
      >
        {picked.trimStart()}
      </mark>,
    );
    at = to;
  }
  parts.push(text.slice(at));
  return <>{parts}</>;
}

function useRewrite({ session, snapshot, acceptRewrite }: LovmAssistant, sentence: SentenceUnit) {
  const [original, setOriginal] = useState<string | null>(null);
  const [refusal, setRefusal] = useState<string | null>(null);
  const start = useCallback(
    (requestId: string) => session.inOrder(() => api.lovmRetry(requestId, session.path, sentence.id)),
    [session, sentence.id],
  );
  const { phase, retry } = useGenerationStream({
    enabled: original !== null,
    requestKey: `${sentence.id}:${original}`,
    task: "sentence_retry",
    start,
  });
  const rewrite = phase.kind === "done" ? phase.text.trim() : "";
  return {
    asked: original !== null,
    phase,
    retry,
    rewrite,
    refusal,
    ask() {
      setRefusal(null);
      setOriginal(snapshot.doc.sliceString(sentence.span.start, sentence.span.end));
      retry();
    },
    accept() {
      const refused = acceptRewrite(sentence.id, original!, rewrite);
      if (refused) setRefusal(refused);
      else setOriginal(null);
    },
    drop: () => setOriginal(null),
  };
}

function Dismissing({ badge, busy, onCancel, onDismiss }: {
  badge: string;
  busy: boolean;
  onCancel(): void;
  onDismiss(reason: string): void;
}) {
  const [reason, setReason] = useState("");
  return (
    <form
      aria-label={`Dismiss ${badge}`}
      className="space-y-1.5"
      onSubmit={(event) => {
        event.preventDefault();
        if (reason.trim()) onDismiss(reason.trim());
      }}
    >
      <h4 className={LOVM_HEADING}>Why it does not apply</h4>
      <div className="flex flex-wrap gap-1.5">
        {DISMISS_REASONS.map((common) => (
          <button key={common} type="button" disabled={busy} onClick={() => onDismiss(common)} className={LOVM_BUTTON}>
            {common}
          </button>
        ))}
      </div>
      <div className="flex gap-1.5">
        <input
          type="text"
          aria-label="Another reason"
          placeholder="Another reason…"
          value={reason}
          onChange={(event) => setReason(event.target.value)}
          className={LOVM_FIELD}
        />
        {reason.trim()
          ? <button type="submit" disabled={busy} className={LOVM_BUTTON}>Dismiss</button>
          : <button type="button" onClick={onCancel} className={LOVM_BUTTON}>Cancel</button>}
      </div>
    </form>
  );
}

/** A mark opened: what happened to the reader, at which words, and what can be
 *  done about it. */
export default function LovmMark({ assistant, sentence, verdict, signals, readOnly }: {
  assistant: LovmAssistant;
  sentence: SentenceUnit;
  verdict: Verdict;
  signals: ReadonlyMap<string, SignalStatus>;
  readOnly: boolean;
}) {
  const { session, snapshot, settings, canWrite } = assistant;
  const rewriting = useRewrite(assistant, sentence);
  const [dismissing, setDismissing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const events = eventsOfSentence(snapshot.analysis!, sentence.id, settings.show_tentative);
  const [lead] = events;
  const textOf = ({ start, end }: TextSpan) => snapshot.doc.sliceString(start, end);
  const { meaning } = BADGES[verdict.badge];

  const dismiss = (reason: string) => {
    setBusy(true);
    setError(null);
    session.dismiss(sentence.id, verdict.badge, verdict.decision, reason)
      .catch((cause) => {
        console.error("LOVM could not dismiss a badge:", cause);
        setError(errorMessage(cause));
      })
      .finally(() => {
        setBusy(false);
        setDismissing(false);
      });
  };

  return (
    <div className="space-y-3">
      <div className="space-y-1.5">
        <BadgeLabel badge={verdict.badge} tentative={verdict.tentative} provisional={verdict.provisional} />
        <h3 className="text-xs font-semibold leading-snug text-[var(--text-main)] [overflow-wrap:anywhere]">
          {lead ? findingOf(lead, textOf(lead.span)) : meaning}
        </h3>
      </div>
      <blockquote className="border-l border-[var(--border-strong)] pl-2.5 text-xs leading-relaxed text-[var(--text-muted)]">
        <MarkedSentence
          text={textOf(sentence.span)}
          start={sentence.span.start}
          words={events.filter((event) => isAboutWords(event.kind)).map((event) => event.span)}
        />
      </blockquote>
      {snapshot.edited.has(sentence.id) && (
        <p className="rounded-md bg-[var(--bg-active)]/70 px-2.5 py-1.5 text-[11px] text-[var(--text-muted)]">
          Edited since it was read. The reader gets to it when you pause.
        </p>
      )}
      <ul className="space-y-2.5">
        {events.map((event) => (
          <Finding key={event.id} assistant={assistant} event={event} signals={signals} leading={event === lead} />
        ))}
      </ul>

      {rewriting.asked && (
        <div className="space-y-2 border-t border-[var(--border-main)] pt-2.5">
          <h4 className={LOVM_HEADING}>Suggested rewrite</h4>
          <Streamed phase={rewriting.phase} retry={rewriting.retry} waiting="Rewriting…" failed="No rewrite" />
          {rewriting.phase.kind === "done" && rewriting.rewrite === "" && (
            <p className="text-xs text-[var(--text-muted)]">The model gave nothing back.</p>
          )}
          {rewriting.refusal && <p role="alert" className="text-xs text-[var(--accent-red)]">{rewriting.refusal}</p>}
          <div className="flex flex-wrap gap-1.5 pt-0.5">
            {rewriting.rewrite !== "" && rewriting.refusal === null && (
              <button type="button" onClick={rewriting.accept} className={LOVM_PRIMARY}>Use this</button>
            )}
            {rewriting.phase.kind === "done" && (
              <button type="button" onClick={rewriting.ask} className={LOVM_BUTTON}>Another</button>
            )}
            <button type="button" onClick={rewriting.drop} className={LOVM_BUTTON}>Keep mine</button>
          </div>
        </div>
      )}
      {dismissing
        ? (
          <div className="border-t border-[var(--border-main)] pt-2.5">
            <Dismissing
              badge={BADGES[verdict.badge].label}
              busy={busy}
              onCancel={() => setDismissing(false)}
              onDismiss={dismiss}
            />
          </div>
        )
        : !rewriting.asked && (
          <div className="flex flex-wrap gap-2 border-t border-[var(--border-main)] pt-2.5">
            {canWrite && !readOnly && (
              <button type="button" onClick={rewriting.ask} className={LOVM_BUTTON}>
                <Edit3 size={11} aria-hidden="true" />
                Suggest a rewrite
              </button>
            )}
            <button type="button" onClick={() => setDismissing(true)} className={LOVM_BUTTON}>
              <Slash size={11} aria-hidden="true" />
              Dismiss…
            </button>
          </div>
        )}
      {error && <PaneError title="Could not dismiss the mark" detail={error} onDismiss={() => setError(null)} />}
    </div>
  );
}
