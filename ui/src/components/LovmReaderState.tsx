import { useEffect, useState, type ReactNode } from "react";
import { ChevronRight } from "react-feather";
import type { ReaderState, TextSpan } from "../lib/lovm";
import type { LovmAssistant } from "../hooks/useLovm";
import { errorMessage } from "../lib/lovm/session";
import { LOVM_HEADING, LOVM_LINK, Passage } from "./LovmShared";
import { PaneError } from "./PaneError";

/** What a paragraph changed in what the reader holds, in words. */
export function stateChanges(before: ReaderState | null, after: ReaderState): string[] {
  const changes: string[] = [];
  if (after.summary?.trim() && after.summary.trim() !== before?.summary?.trim()) {
    changes.push(`Takeaway: ${after.summary.trim()}`);
  }
  if (after.thesis !== null && before?.thesis != null) {
    const [from, to] = [before.thesis, after.thesis].map((share) => Math.round(share * 100));
    if (from !== to) changes.push(`Could state your thesis: ${from}% to ${to}%`);
  }
  const overlaps = (a: TextSpan, b: TextSpan) => a.start < b.end && a.end > b.start;
  const count = (change: string, spans: TextSpan[], others: TextSpan[], one: string, many: string) => {
    const fresh = spans.filter((span) => !others.some((other) => overlaps(span, other))).length;
    if (fresh > 0) changes.push(`${change} ${fresh} ${fresh === 1 ? one : many}`);
  };
  const earlier: Pick<ReaderState, "open_promises" | "unresolved" | "audience"> =
    before ?? { open_promises: [], unresolved: [], audience: null };
  count("Waiting for", after.open_promises, earlier.open_promises, "more promise", "more promises");
  count("Got", earlier.open_promises, after.open_promises, "promise delivered", "promises delivered");
  count("Unsure of", after.unresolved, earlier.unresolved, "more reference", "more references");
  count("Worked out", earlier.unresolved, after.unresolved, "reference", "references");
  if (after.audience && after.audience !== earlier.audience) changes.push(`Reads as written for: ${after.audience}`);
  return changes;
}

function Held({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="space-y-1">
      <dt className="text-[10px] font-semibold uppercase tracking-wider text-[var(--text-dim)]">{label}</dt>
      <dd className="space-y-1 text-xs text-[var(--text-main)]">{children}</dd>
    </div>
  );
}

function StateHeld({ assistant, state }: { assistant: LovmAssistant; state: ReaderState }) {
  const { brief } = assistant.snapshot;
  const meant = brief?.audience.trim();
  const thesisPercent = state.thesis !== null ? Math.round(state.thesis * 100) : null;
  return (
    <dl className="space-y-3">
      {state.summary?.trim() && (
        <Held label="What the reader thinks your point is">
          <p className="rounded-md border border-[var(--border-main)] bg-[var(--bg-app)] px-2.5 py-1.5 leading-snug">
            {state.summary.trim()}
          </p>
        </Held>
      )}
      {thesisPercent !== null && (
        <Held label="Could state your thesis">
          <div className="space-y-1">
            <span className="font-semibold tabular-nums">{thesisPercent}%</span>
            <div aria-hidden="true" className="h-1.5 overflow-hidden rounded-full bg-[var(--border-main)]">
              <div className="h-full rounded-full bg-[var(--accent-blue)] transition-[width] duration-200" style={{ width: `${thesisPercent}%` }} />
            </div>
          </div>
        </Held>
      )}
      {brief && !brief.thesis.trim() && (
        <Held label="Your thesis">
          <button type="button" onClick={() => assistant.openPanel("brief")} className={`text-left text-[11px] font-medium ${LOVM_LINK}`}>
            Write it in the brief to see whether it comes across
          </button>
        </Held>
      )}
      {state.audience && (
        <Held label="Reads as written for">
          <div className="flex flex-wrap items-baseline gap-1.5">
            <span className="rounded-md border border-[var(--border-main)] bg-[var(--bg-app)] px-2 py-0.5 font-medium">
              {state.audience}
            </span>
            {meant && <span className="text-[11px] text-[var(--text-muted)]"> (you meant: {meant})</span>}
          </div>
        </Held>
      )}
      {state.open_promises.length > 0 && (
        <Held label={`Still waiting for (${state.open_promises.length})`}>
          {state.open_promises.map((span) => <Passage key={span.start} assistant={assistant} span={span} />)}
        </Held>
      )}
      {state.unresolved.length > 0 && (
        <Held label={`Not sure what this refers to (${state.unresolved.length})`}>
          {state.unresolved.map((span) => <Passage key={span.start} assistant={assistant} span={span} />)}
        </Held>
      )}
      {state.open_promises.length + state.unresolved.length === 0 && (
        <Held label="Open questions">
          <span className="text-[var(--text-muted)]">None</span>
        </Held>
      )}
    </dl>
  );
}

/** What the reader holds at the caret, asked for once it has settled. */
function StateAtCaret({ assistant }: { assistant: LovmAssistant }) {
  const { session, snapshot, caret, current } = assistant;
  const { analysis } = snapshot;
  const revision = analysis?.revision;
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

  if (error) return <PaneError title="Could not say what the reader holds" detail={error} />;
  // Its passages are places in the text it was asked about.
  if (!held || held.doc !== snapshot.doc) return <p className="text-[var(--text-dim)]">Reading…</p>;
  const states = analysis?.states ?? [];
  const index = states.findIndex((state) => state.paragraph === current?.paragraph);
  const changes = index < 0 ? [] : stateChanges(states[index - 1] ?? null, states[index]);
  return (
    <div className="space-y-2.5">
      <StateHeld assistant={assistant} state={held.state} />
      {changes.length > 0 && (
        <section className="space-y-1">
          <h4 className={LOVM_HEADING}>By the end of this paragraph</h4>
          <ul className="space-y-0.5 text-[var(--text-main)]">
            {changes.map((change) => <li key={change}>{change}</li>)}
          </ul>
        </section>
      )}
    </div>
  );
}

/** The foot of the panel: asked for only once it is opened. */
export default function LovmReaderState({ assistant }: { assistant: LovmAssistant }) {
  const [open, setOpen] = useState(false);
  return (
    <section className="shrink-0 border-t border-[var(--border-main)] bg-[var(--bg-header)]">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((shown) => !shown)}
        className="flex w-full items-center gap-2 px-3.5 py-2.5 text-left text-xs font-medium text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-active)]/50 hover:text-[var(--text-main)]"
      >
        <ChevronRight size={12} aria-hidden="true" className={`shrink-0 transition-transform ${open ? "rotate-90" : ""}`} />
        What the reader holds at the caret
      </button>
      {open && (
        <div className="max-h-64 overflow-y-auto border-t border-[var(--border-main)] bg-[var(--bg-sidebar)] px-3.5 py-3">
          <StateAtCaret assistant={assistant} />
        </div>
      )}
    </section>
  );
}
