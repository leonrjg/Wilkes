import { useCallback, useEffect, useState, type ReactNode } from "react";
import type { Badge, ReaderEvent, ReaderState, SentenceUnit, SignalStatus, TextSpan } from "../lib/lovm";
import { eventsOfSentence } from "../lib/lovm/analysis";
import { BADGES, EVENTS, TIERS, badgeLabel } from "../lib/lovm/labels";
import { errorMessage, regradeResult } from "../lib/lovm/session";
import type { LovmAssistant } from "../hooks/useLovm";
import { useGenerationStream, type GenerationStreamPhase } from "../hooks/useGenerationStream";
import { api } from "../services";
import { PaneError } from "./PaneError";
import { TextInputDialog } from "./TextInputDialog";

export const LOVM_BUTTON = "rounded border border-[var(--border-main)] px-2 py-1 text-[var(--text-muted)] hover:bg-[var(--bg-active)] hover:text-[var(--text-main)] disabled:opacity-40";
export const LOVM_HEADING = "text-[10px] font-medium uppercase tracking-wider text-[var(--text-dim)]";

/** A badge named in full, for everywhere but the text itself. */
export function BadgeName({ badge, tentative = false, provisional = false }: {
  badge: Badge;
  tentative?: boolean;
  provisional?: boolean;
}) {
  const { symbol, tone } = BADGES[badge];
  return (
    <span className="inline-flex items-center gap-1.5 font-medium text-[var(--text-main)]">
      <span
        aria-hidden="true"
        className={`lovm-${tone} inline-block min-w-5 rounded-full border border-[var(--lovm-tone)] px-1 text-center text-[10px] font-bold leading-4 ${
          tentative ? "text-[var(--lovm-tone)]" : "bg-[var(--lovm-tone)] text-[var(--bg-app)]"
        }`}
      >
        {symbol}
      </span>
      {badgeLabel(badge, { tentative, provisional })}
    </span>
  );
}

/** A passage of the draft, which the caret goes to when it is chosen. */
export function Passage({ assistant, span, clamp = true }: {
  assistant: LovmAssistant;
  span: TextSpan;
  clamp?: boolean;
}) {
  return (
    <button
      type="button"
      title="Go to this passage"
      onClick={() => assistant.goTo(span)}
      className={`block w-full border-l-2 border-[var(--border-strong)] pl-2 text-left text-[var(--text-muted)] hover:text-[var(--text-main)] ${clamp ? "line-clamp-2" : ""}`}
    >
      {assistant.snapshot.doc.sliceString(span.start, span.end)}
    </button>
  );
}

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

function ordinalShare(rank: number): string {
  return `higher than ${Math.round(rank * 100)}% of this document`;
}

function EventEvidence({ assistant, event, signals }: {
  assistant: LovmAssistant;
  event: ReaderEvent;
  signals: ReadonlyMap<string, SignalStatus>;
}) {
  const { session, canWrite } = assistant;
  const [asked, setAsked] = useState(false);
  const start = useCallback(
    (requestId: string) => session.inOrder(() => api.lovmExplain(requestId, session.path, event.id)),
    [session, event.id],
  );
  const { phase, retry } = useGenerationStream({
    enabled: asked,
    requestKey: event.id,
    task: "event_explanation",
    start,
  });
  const sources = new Set(event.support.filter((support) => support.agrees).map((support) => support.source)).size;
  const notes = [event.tentative && "tentative", event.provisional && "may still resolve"].filter(Boolean);

  return (
    <li className="space-y-1.5 rounded border border-[var(--border-main)] p-2">
      <div className="flex items-baseline justify-between gap-2">
        <span className="font-medium text-[var(--text-main)]">{EVENTS[event.kind]}</span>
        <span className="shrink-0 text-[10px] text-[var(--text-dim)]">{notes.join(" · ")}</span>
      </div>
      {event.detail && <p className="break-words text-[var(--text-muted)]">{event.detail}</p>}
      {event.related && <Passage assistant={assistant} span={event.related} />}
      <p className="text-[10px] text-[var(--text-muted)]">
        {sources === 1 ? "1 source" : `${sources} sources agree`} · strength {Math.round(event.strength * 100)}%
      </p>
      <ul className="space-y-1">
        {event.support.map((support) => (
          <li key={support.signal} className="text-[10px] text-[var(--text-dim)]">
            <span className="text-[var(--text-muted)]">{signals.get(support.signal)?.claim ?? support.signal}</span>
            {" "}
            <span title={TIERS[support.tier].meaning}>({TIERS[support.tier].label.toLowerCase()})</span>
            {": "}
            {support.score.toFixed(2)}, {ordinalShare(support.rank)}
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
      {canWrite && !asked && (
        <button type="button" onClick={() => setAsked(true)} className={LOVM_BUTTON}>
          Explain in words
        </button>
      )}
      <Streamed phase={phase} retry={retry} waiting="Thinking…" failed="No explanation" />
    </li>
  );
}

function Rewrite({ assistant, sentence }: { assistant: LovmAssistant; sentence: SentenceUnit }) {
  const { session, snapshot } = assistant;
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
  const ask = () => {
    setRefusal(null);
    setOriginal(snapshot.doc.sliceString(sentence.span.start, sentence.span.end));
    retry();
  };
  const rewrite = phase.kind === "done" ? phase.text.trim() : "";

  if (original === null) {
    return <button type="button" onClick={ask} className={LOVM_BUTTON}>Suggest a rewrite</button>;
  }
  return (
    <div className="space-y-1.5 rounded border border-[var(--border-main)] p-2">
      <h4 className={LOVM_HEADING}>Rewrite</h4>
      <Streamed phase={phase} retry={retry} waiting="Rewriting…" failed="No rewrite" />
      {phase.kind === "done" && rewrite === "" && (
        <p className="text-[var(--text-muted)]">The model gave nothing back.</p>
      )}
      {refusal && <p role="alert" className="text-[var(--accent-red)]">{refusal}</p>}
      <div className="flex flex-wrap gap-1.5">
        {rewrite !== "" && refusal === null && (
          <button
            type="button"
            onClick={() => {
              const refused = assistant.acceptRewrite(sentence.id, original, rewrite);
              if (refused) setRefusal(refused);
              else setOriginal(null);
            }}
            className="rounded bg-[var(--accent-blue)] px-2 py-1 font-medium text-white hover:bg-[var(--accent-blue-hover)]"
          >
            Use this
          </button>
        )}
        {phase.kind === "done" && <button type="button" onClick={ask} className={LOVM_BUTTON}>Another</button>}
        <button type="button" onClick={() => setOriginal(null)} className={LOVM_BUTTON}>Keep mine</button>
      </div>
    </div>
  );
}

/** How the rewrite the writer accepted was graded in its turn. */
function Regraded({ assistant }: { assistant: LovmAssistant }) {
  const { snapshot, settings, caret } = assistant;
  const { regrade } = snapshot;
  if (!regrade?.span || caret < regrade.span.start || caret > regrade.span.end) return null;
  const badges = regradeResult(snapshot, settings.show_tentative);
  const before = regrade.before ? BADGES[regrade.before].label : "nothing marked";
  return (
    <p role="status" className="rounded bg-[var(--bg-active)] px-2 py-1 text-[var(--text-main)]">
      {badges === null
        ? "Reading the rewrite…"
        : `Read again: ${badges.length === 0 ? "nothing marked" : badges.map((badge) => BADGES[badge].label).join(", ")}. It was ${before}.`}
    </p>
  );
}

function Held({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <dt className="text-[10px] text-[var(--text-dim)]">{label}</dt>
      <dd className="space-y-1 text-[var(--text-main)]">{children}</dd>
    </div>
  );
}

/** What the reader holds at the caret, asked for once it has settled. */
function StateAtCaret({ assistant }: { assistant: LovmAssistant }) {
  const { session, snapshot, caret } = assistant;
  const revision = snapshot.analysis?.revision;
  const [held, setHeld] = useState<{ state: ReaderState; doc: unknown } | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let current = true;
    const timer = window.setTimeout(() => {
      const { doc } = session.getSnapshot()!;
      session.stateAt(caret).then(
        (state) => {
          if (!current || !state) return;
          setHeld({ state, doc });
          setError(null);
        },
        (cause) => {
          if (!current) return;
          console.error("LOVM could not say what the reader holds:", cause);
          setError(errorMessage(cause));
        },
      );
    }, 300);
    return () => {
      current = false;
      window.clearTimeout(timer);
    };
  }, [session, caret, revision]);

  return (
    <section className="space-y-1.5">
      <h3 className={LOVM_HEADING}>What the reader holds here</h3>
      {error
        ? <PaneError title="Could not say what the reader holds" detail={error} />
        // Its passages are places in the text it was asked about.
        : held && held.doc === snapshot.doc
          ? <StateHeld assistant={assistant} state={held.state} />
          : <p className="text-[var(--text-dim)]">Reading…</p>}
    </section>
  );
}

function StateHeld({ assistant, state }: { assistant: LovmAssistant; state: ReaderState }) {
  return (
    <dl className="space-y-1.5">
      {state.thesis !== null && (
        <Held label="Could state your thesis">{Math.round(state.thesis * 100)}%</Held>
      )}
      {state.audience && <Held label="Reads as written for">{state.audience}</Held>}
      {state.open_promises.length > 0 && (
        <Held label="Still waiting for">
          {state.open_promises.map((span) => <Passage key={span.start} assistant={assistant} span={span} />)}
        </Held>
      )}
      {state.unresolved.length > 0 && (
        <Held label="Not sure what this refers to">
          {state.unresolved.map((span) => <Passage key={span.start} assistant={assistant} span={span} />)}
        </Held>
      )}
      {state.unknown_terms.length > 0 && (
        <Held label="Does not know">{state.unknown_terms.join(", ")}</Held>
      )}
      {state.open_promises.length + state.unresolved.length + state.unknown_terms.length === 0 && (
        <Held label="Open questions">None</Held>
      )}
    </dl>
  );
}

/** One sentence: its badge, why it has it, and what can be done about it. */
export default function LovmSentence({ assistant, signals, readOnly }: {
  assistant: LovmAssistant;
  signals: ReadonlyMap<string, SignalStatus>;
  readOnly: boolean;
}) {
  const { session, snapshot, settings, current, verdicts, canWrite } = assistant;
  const [dismissing, setDismissing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const analysis = snapshot.analysis;
  if (!analysis) return <p className="text-[var(--text-dim)]">Reading…</p>;
  if (!current) {
    return (
      <div className="space-y-3">
        <Regraded assistant={assistant} />
        <p className="text-[var(--text-muted)]">Put the caret in a sentence to see what it did to the reader.</p>
      </div>
    );
  }
  const verdict = verdicts.find((candidate) => candidate.sentence === current.id) ?? null;
  const events = eventsOfSentence(analysis, current.id, settings.show_tentative);

  return (
    <div className="space-y-3">
      <Regraded assistant={assistant} />
      <div className="space-y-1.5">
        {verdict
          ? (
            <>
              <BadgeName badge={verdict.badge} tentative={verdict.tentative} provisional={verdict.provisional} />
              <p className="text-[var(--text-muted)]">{BADGES[verdict.badge].meaning}</p>
            </>
          )
          : <p className="text-[var(--text-muted)]">Nothing marked on this sentence.</p>}
        {snapshot.edited.has(current.id) && (
          <p className="text-[var(--text-dim)]">Edited since it was read; the reader will get to it when you pause.</p>
        )}
        <Passage assistant={assistant} span={current.span} clamp={false} />
      </div>

      {verdict && (
        <div className="flex flex-wrap items-start gap-1.5">
          {canWrite && !readOnly && <Rewrite key={current.id} assistant={assistant} sentence={current} />}
          <button type="button" onClick={() => setDismissing(true)} className={LOVM_BUTTON}>Dismiss…</button>
        </div>
      )}
      {error && <PaneError title="Could not dismiss the badge" detail={error} onDismiss={() => setError(null)} />}

      {events.length > 0 && (
        <section className="space-y-1.5">
          <h3 className={LOVM_HEADING}>Why</h3>
          <ul className="space-y-1.5">
            {events.map((event) => (
              <EventEvidence key={event.id} assistant={assistant} event={event} signals={signals} />
            ))}
          </ul>
        </section>
      )}

      <StateAtCaret assistant={assistant} />

      {verdict && (
        <TextInputDialog
          open={dismissing}
          title={`Dismiss “${BADGES[verdict.badge].label}”`}
          label="Why it does not apply"
          initialValue=""
          confirmLabel="Dismiss"
          busy={busy}
          onCancel={() => setDismissing(false)}
          onSubmit={(reason) => {
            setBusy(true);
            setError(null);
            session.dismiss(current.id, verdict.badge, reason)
              .catch((cause) => {
                console.error("LOVM could not dismiss a badge:", cause);
                setError(errorMessage(cause));
              })
              .finally(() => {
                setBusy(false);
                setDismissing(false);
              });
          }}
        />
      )}
    </div>
  );
}
