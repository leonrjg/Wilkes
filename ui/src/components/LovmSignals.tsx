import type { SignalReport, SignalStatus, Tier, ValidationProgress } from "../lib/lovm";
import type { SignalMeasurement } from "../hooks/useSignalMeasurement";
import { CADENCES, TIERS } from "../lib/lovm/labels";
import { Disclosure } from "./LovmDisclosure";
import { LOVM_BUTTON } from "./LovmShared";
import { PaneError } from "./PaneError";

const PHASES: Record<ValidationProgress["phase"], string> = {
  baseline: "Reading your earlier documents",
  signals: "Reading test texts",
  done: "Finished",
  cancelled: "Cancelled",
  failed: "Failed",
};

/** Where the reader stands with the models in use. They are measured without
 *  being asked, so there is something to do only when that was stopped, failed,
 *  or waits for a model that did not load. */
export function LovmMeasure({ measurement, name }: { measurement: SignalMeasurement; name: string }) {
  const { report, trust, running, cancelled, cancelling, error } = measurement;
  // Grades of an unfinished run are in use, but the run is still to finish.
  const stale = report !== null && !report.current && trust !== "unmeasured";
  const todo = !running && (trust === "unmeasured" || stale);
  const stands = (() => {
    if (running) return `Trying ${name} on sample essays with known flaws, to see what it can be trusted to find. It takes a few minutes, once, and goes on if you close the settings.`;
    if (trust === null) return "Asking…";
    if (trust === "unmeasured") return `${name} has not been tried on the sample essays, and marks nothing until it is.`;
    if (stale) return "What it can be trusted to find was only partly tried, or on older sample essays.";
    return trust === "unreliable"
      ? `Nothing ${name} finds is reliable enough to mark. Another reader may do better.`
      : `Ready. ${name} reads the drafts you open.`;
  })();

  return (
    <div className="space-y-2">
      <div className="flex items-start justify-between gap-3">
        <p className={`text-[11px] ${todo ? "text-[var(--accent-amber)]" : "text-[var(--text-muted)]"}`}>
          {stands}
        </p>
        {running && (
          <button type="button" disabled={cancelling} onClick={() => void measurement.cancel()} className={`shrink-0 ${LOVM_BUTTON}`}>
            {cancelling ? "Cancelling…" : "Cancel"}
          </button>
        )}
        {todo && (
          <button type="button" onClick={() => void measurement.start()} className={`shrink-0 ${LOVM_BUTTON}`}>Try it now</button>
        )}
      </div>
      {running && (
        <div className="space-y-1">
          <p role="status" className="text-[10px] text-[var(--text-muted)]">
            {PHASES[running.phase]}{running.item ? `: ${running.item}` : ""}
            {running.total > 0 && ` (${running.done} of ${running.total})`}
          </p>
          <div
            role="progressbar"
            aria-label="Measurement progress"
            aria-valuemin={0}
            aria-valuemax={running.total || undefined}
            aria-valuenow={running.total > 0 ? running.done : undefined}
            className="h-1.5 overflow-hidden rounded-full bg-[var(--border-main)]"
          >
            <div
              className="h-full rounded-full bg-[var(--accent-blue)] transition-all"
              style={{ width: `${running.total > 0 ? (running.done / running.total) * 100 : 0}%` }}
            />
          </div>
        </div>
      )}
      {cancelled && (
        <p role="status" className="text-[10px] text-[var(--text-muted)]">Cancelled. The next try goes on from where this stopped.</p>
      )}
      {error && <PaneError {...error} onDismiss={measurement.clearError} />}
    </div>
  );
}

function scoreLabel({ metric, score, lower_bound, documents }: SignalStatus): string {
  if (score === null) return "Not measured";
  const value = (share: number) => (metric === "ranked_first" ? `${Math.round(share * 100)}%` : share.toFixed(2));
  return [
    metric === "ranked_first" ? `Ranked first in ${value(score)}` : `AUC ${value(score)}`,
    lower_bound !== null && `at least ${value(lower_bound)}`,
    `${documents} ${documents === 1 ? "document" : "documents"}`,
  ].filter(Boolean).join(", ");
}

const TIER_ORDER: Tier[] = ["established", "tentative", "corroborating", "uninformative"];

/** The signals by what they are worth here, the most trusted first. */
function groupsOf({ signals }: SignalReport): { title: string; meaning: string; signals: SignalStatus[] }[] {
  const available = signals.filter((signal) => signal.available);
  return [
    ...TIER_ORDER.map((tier) => ({
      title: TIERS[tier].label,
      meaning: TIERS[tier].meaning,
      signals: available.filter((signal) => signal.tier === tier),
    })),
    {
      title: "Not measured",
      meaning: "Not used until it is.",
      signals: available.filter((signal) => signal.tier === null),
    },
    {
      title: "Not available",
      meaning: "Needs a model that is not set up, or that cannot do what it asks.",
      signals: signals.filter((signal) => !signal.available),
    },
  ].filter((group) => group.signals.length > 0);
}

/** What the reader can be trusted to notice on the models chosen: every signal
 *  there is, what it claims, and how well it did. */
export default function LovmSignals({ measurement, report }: { measurement: SignalMeasurement; report: SignalReport }) {
  return (
    <div className="flex flex-col gap-2">
      {groupsOf(report).map(({ title, meaning, signals }) => (
        <Disclosure key={title} title={title} summary={String(signals.length)}>
          <p className="mb-1.5 text-[10px] text-[var(--text-dim)]">{meaning}</p>
          <ul className="divide-y divide-[var(--border-main)]">
            {signals.map((signal) => (
              <li key={signal.id} className="py-1.5 text-[10px]">
                <p className="text-[11px] text-[var(--text-main)]">{signal.claim}</p>
                {/* What it lacks, where that is why it has no score. */}
                {signal.missing.length > 0 && (
                  <p className="text-[var(--text-muted)]">Needs {signal.missing.join(", ")}</p>
                )}
                {signal.score !== null && <p className="text-[var(--text-muted)]">{scoreLabel(signal)}</p>}
                {signal.score === null && signal.tier !== null && (
                  <p className="text-[var(--text-muted)]">Not measured here: marks what its own model is sure enough of</p>
                )}
                <p className="selectable text-[var(--text-dim)]">
                  {signal.id} · per {signal.unit} · {CADENCES[signal.cadence]}
                </p>
              </li>
            ))}
          </ul>
        </Disclosure>
      ))}
      <div className="flex items-center justify-between gap-3">
        <p className="selectable min-w-0 break-words text-[10px] text-[var(--text-dim)]">
          {report.configuration} · reference set {report.reference_version}
        </p>
        <button
          type="button"
          disabled={measurement.running !== null}
          onClick={() => void measurement.start()}
          className={`shrink-0 ${LOVM_BUTTON}`}
        >
          Measure again
        </button>
      </div>
    </div>
  );
}
