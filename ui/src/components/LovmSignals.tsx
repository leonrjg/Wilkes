import { useCallback, useEffect, useState } from "react";
import type { SignalReport, SignalStatus, ValidationProgress } from "../lib/lovm";
import { CADENCES, TIERS } from "../lib/lovm/labels";
import { errorMessage } from "../lib/lovm/session";
import type { SearchApi } from "../services/api";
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

const ended = (phase: ValidationProgress["phase"]) =>
  phase === "done" || phase === "cancelled" || phase === "failed";

function scoreLabel({ metric, score, lower_bound, documents }: SignalStatus): string {
  if (score === null) return "Not measured";
  const value = (share: number) => (metric === "ranked_first" ? `${Math.round(share * 100)}%` : share.toFixed(2));
  return [
    metric === "ranked_first" ? `Ranked first in ${value(score)}` : `AUC ${value(score)}`,
    lower_bound !== null && `at least ${value(lower_bound)}`,
    `${documents} ${documents === 1 ? "document" : "documents"}`,
  ].filter(Boolean).join(", ");
}

/** Every signal there is, what it claims, and how far it can be believed on
 *  the models chosen above. */
export default function LovmSignals({ api, revision }: {
  api: SearchApi;
  /** Changes when the configuration the tiers are for may have; null while the
   *  panel is hidden. */
  revision: string | null;
}) {
  const [report, setReport] = useState<SignalReport | null>(null);
  const [progress, setProgress] = useState<ValidationProgress | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [error, setError] = useState<{ title: string; detail: string } | null>(null);

  const fail = (title: string, cause: unknown) => {
    console.error(`LOVM: ${title}:`, cause);
    setError({ title, detail: errorMessage(cause) });
  };

  const load = useCallback(async () => {
    try {
      setReport(await api.lovmSignals());
    } catch (cause) {
      fail("Could not list the signals", cause);
    }
  }, [api]);

  useEffect(() => {
    if (revision !== null) void load();
  }, [load, revision]);

  useEffect(() => {
    let mounted = true;
    let unlisten: (() => void) | undefined;
    api.onLovmValidation((next) => {
      if (!mounted) return;
      setProgress(next);
      if (!ended(next.phase)) return;
      setCancelling(false);
      if (next.phase === "failed") {
        fail("Validation failed", next.error ?? "The backend gave no reason");
      }
      void load();
    })
      .then((stop) => {
        if (mounted) unlisten = stop;
        else stop();
      })
      .catch((cause) => {
        if (mounted) fail("Could not follow the validation", cause);
      });
    return () => {
      mounted = false;
      unlisten?.();
    };
  }, [api, load]);

  const running = progress !== null && !ended(progress.phase);

  const validate = async () => {
    setError(null);
    setProgress({ phase: "readouts", item: null, done: 0, total: 0, error: null });
    try {
      await api.lovmValidate();
    } catch (cause) {
      setProgress(null);
      fail("Could not start the validation", cause);
    }
  };

  const cancel = async () => {
    setCancelling(true);
    try {
      await api.lovmCancelValidation();
    } catch (cause) {
      setCancelling(false);
      fail("Could not cancel the validation", cause);
    }
  };

  const measured = report?.signals.some((signal) => signal.tier !== null) ?? false;

  return (
    <section className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-[10px] font-medium uppercase tracking-wider text-[var(--text-dim)]">Signals</h3>
        {running
          ? (
            <button
              type="button"
              disabled={cancelling}
              onClick={() => void cancel()}
              className="rounded border border-[var(--border-main)] px-2.5 py-1 text-xs text-[var(--text-main)] hover:bg-[var(--bg-active)] disabled:opacity-50"
            >
              {cancelling ? "Cancelling…" : "Cancel"}
            </button>
          )
          : (
            <button
              type="button"
              disabled={!report}
              onClick={() => void validate()}
              className="rounded border border-[var(--border-main)] px-2.5 py-1 text-xs text-[var(--text-main)] hover:bg-[var(--bg-active)] disabled:opacity-50"
            >
              {measured ? "Measure again" : "Measure the signals"}
            </button>
          )}
      </div>

      {running && (
        <div className="space-y-1">
          <p role="status" className="text-[10px] text-[var(--text-muted)]">
            {PHASES[progress.phase]}{progress.item ? `: ${progress.item}` : ""}
            {progress.total > 0 && ` (${progress.done} of ${progress.total})`}
          </p>
          <div
            role="progressbar"
            aria-label="Validation progress"
            aria-valuemin={0}
            aria-valuemax={progress.total || undefined}
            aria-valuenow={progress.total > 0 ? progress.done : undefined}
            className="h-1.5 overflow-hidden rounded-full bg-[var(--border-main)]"
          >
            <div
              className="h-full rounded-full bg-[var(--accent-blue)] transition-all"
              style={{ width: `${progress.total > 0 ? (progress.done / progress.total) * 100 : 0}%` }}
            />
          </div>
        </div>
      )}
      {progress?.phase === "cancelled" && (
        <p role="status" className="text-[10px] text-[var(--text-muted)]">Cancelled. Measuring again goes on from where this stopped.</p>
      )}
      {error && <PaneError {...error} onDismiss={() => setError(null)} />}

      {report && (
        <>
          {!report.current && (
            <p
              role="note"
              className="rounded border border-[var(--accent-amber-border)] bg-[var(--accent-amber-muted)] px-2.5 py-2 text-[11px] text-[var(--accent-amber)]"
            >
              {measured
                ? "These tiers are not for the models chosen now. They were measured on other models or on an older reference set. Measure again before trusting them."
                : "Nothing has been measured on the models chosen now, so no signal has a tier yet."}
            </p>
          )}
          <p className="selectable break-words text-[10px] text-[var(--text-dim)]">
            {report.configuration} · reference set {report.reference_version}
          </p>
          <ul className="flex flex-col gap-1">
            {report.signals.map((signal) => (
              <li
                key={signal.id}
                className="rounded-lg border border-[var(--border-main)] bg-[var(--bg-input)] p-2 text-[10px]"
              >
                <div className="flex items-baseline justify-between gap-2">
                  <span className="text-[11px] text-[var(--text-main)]">{signal.claim}</span>
                  <span
                    title={signal.tier ? TIERS[signal.tier].meaning : undefined}
                    className={`shrink-0 font-medium ${
                      signal.tier && signal.tier !== "uninformative" ? "text-[var(--text-main)]" : "text-[var(--text-dim)]"
                    }`}
                  >
                    {signal.tier ? TIERS[signal.tier].label : "No tier"}
                  </span>
                </div>
                <p className="selectable text-[var(--text-dim)]">
                  {signal.id} · per {signal.unit} · {CADENCES[signal.cadence]}
                </p>
                <p className="text-[var(--text-muted)]">{scoreLabel(signal)}</p>
                {!signal.available && (
                  <p className="text-[var(--accent-amber)]">
                    Not available{signal.missing.length > 0 ? `. Needs ${signal.missing.join(", ")}` : ""}
                  </p>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
