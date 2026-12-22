import type { SignalReport, SignalStatus, Tier, ValidationProgress } from "../lib/lovm";
import type { SignalMeasurement } from "../hooks/useSignalMeasurement";
import { CADENCES, TIERS } from "../lib/lovm/labels";
import { Disclosure } from "./LovmDisclosure";
import { PaneError } from "./PaneError";

const PHASES: Record<ValidationProgress["phase"], string> = {
  readouts: "Fitting readouts",
  features: "Finding features",
  baseline: "Reading your earlier documents",
  signals: "Scoring signals",
  done: "Finished",
  cancelled: "Cancelled",
  failed: "Failed",
};

const SMALL_BUTTON = "shrink-0 rounded border border-[var(--border-main)] px-2.5 py-1 text-xs text-[var(--text-main)] hover:bg-[var(--bg-active)] disabled:opacity-50";
const PRIMARY_BUTTON = "shrink-0 rounded bg-[var(--accent-blue)] px-2.5 py-1 text-xs font-medium text-white hover:bg-[var(--accent-blue-hover)] disabled:opacity-50";

/** Trying the signals on the models chosen: where that stands, and doing it. */
export function LovmMeasure({ measurement, ready }: {
  measurement: SignalMeasurement;
  /** Whether there is a reader to measure. */
  ready: boolean;
}) {
  const { report, trust, running, cancelled, cancelling, error } = measurement;
  // Grades of an unfinished run are in use, but the run is still to finish.
  const stale = report !== null && !report.current && trust !== "unmeasured";
  const todo = !running && (trust === "unmeasured" || stale);
  const stands = (() => {
    if (running) return "Under way. It goes on if you close the settings.";
    if (trust === null) return "Asking…";
    if (trust === "unmeasured") return "Not done. The reader marks nothing until it is.";
    if (stale) return "These results are unfinished, or for an older version of the test texts. Measure again before trusting them.";
    return trust === "unreliable"
      ? "Done. No signal is reliable enough on these models to mark anything; another reader may do better."
      : "Done for the models chosen now.";
  })();

  return (
    <div className="space-y-2">
      <div className="flex items-start justify-between gap-3">
        <p className={`text-[10px] ${todo ? "text-[var(--accent-amber)]" : "text-[var(--text-dim)]"}`}>
          {stands}
        </p>
        {running
          ? (
            <button type="button" disabled={cancelling} onClick={() => void measurement.cancel()} className={SMALL_BUTTON}>
              {cancelling ? "Cancelling…" : "Cancel"}
            </button>
          )
          : (
            <button
              type="button"
              disabled={!report || !ready}
              onClick={() => void measurement.start()}
              className={todo ? PRIMARY_BUTTON : SMALL_BUTTON}
            >
              {trust === null || trust === "unmeasured" ? "Measure the signals" : "Measure again"}
            </button>
          )}
      </div>
      {!running && trust === "unmeasured" && (
        <p className="text-[10px] text-[var(--text-dim)]">
          Wilkes plants known flaws in sample essays and sees which ones these models find. It takes several minutes, can be
          stopped and gone on with later, and is needed again after a change of model.
        </p>
      )}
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
        <p role="status" className="text-[10px] text-[var(--text-muted)]">Cancelled. Measuring again goes on from where this stopped.</p>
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
export default function LovmSignals({ report }: { report: SignalReport }) {
  return (
    <section className="flex flex-col gap-2">
      <h3 className="text-[10px] font-medium uppercase tracking-wider text-[var(--text-dim)]">What the reader can notice</h3>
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
      <p className="selectable break-words text-[10px] text-[var(--text-dim)]">
        {report.configuration} · reference set {report.reference_version}
      </p>
    </section>
  );
}
