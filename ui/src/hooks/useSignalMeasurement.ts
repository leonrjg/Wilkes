import { useCallback, useEffect, useRef, useState } from "react";
import type { SignalReport, ValidationProgress } from "../lib/lovm";
import { errorMessage } from "../lib/lovm/session";
import type { SearchApi } from "../services/api";

const ended = (phase: ValidationProgress["phase"]) =>
  phase === "done" || phase === "cancelled" || phase === "failed";

/** Whether the reader may put anything in the text on the models in use:
 *  "unmeasured" until the signals have been tried on them, "unreliable" when
 *  none of them did well enough to raise a mark. */
export type Trust = "unmeasured" | "unreliable" | "measured";

export interface SignalMeasurement {
  /** Null until the backend has listed the signals. */
  report: SignalReport | null;
  trust: Trust | null;
  /** How far a run is, whichever window started it; null when there is none. */
  running: ValidationProgress | null;
  cancelled: boolean;
  cancelling: boolean;
  error: { title: string; detail: string } | null;
  clearError(): void;
  start(): Promise<void>;
  cancel(): Promise<void>;
}

export function trustOf({ signals }: SignalReport): Trust {
  // One with a tier and no score was not measured: its model came with it.
  const measured = signals.filter(({ score }) => score !== null);
  if (measured.length === 0) return "unmeasured";
  return measured.some(({ available, tier }) => available && (tier === "established" || tier === "tentative"))
    ? "measured"
    : "unreliable";
}

/** The signals with what each is worth, and the run that measures it: the same
 *  for the settings, which start one, and the editor, which says when there
 *  has been none. */
export function useSignalMeasurement(api: Pick<
  SearchApi,
  "lovmSignals" | "lovmValidate" | "lovmCancelValidation" | "onLovmValidation"
>, {
  revision,
  following = revision !== null,
}: {
  /** Changes when the models measured may have; null while nothing is shown. */
  revision: string | null;
  /** Whether to follow a run. On while hidden too for whoever starts one: it
   *  goes on when they are closed, and has to be known to have ended. */
  following?: boolean;
}): SignalMeasurement {
  const [report, setReport] = useState<SignalReport | null>(null);
  const [progress, setProgress] = useState<ValidationProgress | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [error, setError] = useState<SignalMeasurement["error"]>(null);
  // An answer about models since changed is not shown over a later one.
  const asked = useRef(0);
  const wanted = useRef(false);
  wanted.current = revision !== null;

  const fail = useCallback((title: string, cause: unknown) => {
    console.error(`LOVM: ${title}:`, cause);
    setError({ title, detail: errorMessage(cause) });
  }, []);

  const load = useCallback(async () => {
    const question = ++asked.current;
    try {
      const answer = await api.lovmSignals();
      if (question === asked.current) setReport(answer);
    } catch (cause) {
      if (question === asked.current) fail("Could not list the signals", cause);
    }
  }, [api, fail]);

  useEffect(() => {
    if (revision !== null) void load();
    return () => {
      asked.current += 1;
    };
  }, [load, revision]);

  useEffect(() => {
    if (!following) return;
    let mounted = true;
    let unlisten: (() => void) | undefined;
    api.onLovmValidation((next) => {
      if (!mounted) return;
      setProgress(next);
      if (!ended(next.phase)) return;
      setCancelling(false);
      if (next.phase === "failed") fail("The measurement failed", next.error ?? "The backend gave no reason");
      if (wanted.current) void load();
    })
      .then((stop) => {
        if (mounted) unlisten = stop;
        else stop();
      })
      .catch((cause) => {
        if (mounted) fail("Could not follow the measurement", cause);
      });
    return () => {
      mounted = false;
      unlisten?.();
      // Nobody would say when it ended.
      setProgress(null);
      setCancelling(false);
    };
  }, [api, fail, following, load]);

  const start = async () => {
    setError(null);
    setProgress({ phase: "readouts", item: null, done: 0, total: 0, error: null });
    try {
      await api.lovmValidate();
    } catch (cause) {
      setProgress(null);
      fail("Could not start the measurement", cause);
    }
  };

  const cancel = async () => {
    setCancelling(true);
    try {
      await api.lovmCancelValidation();
    } catch (cause) {
      setCancelling(false);
      fail("Could not cancel the measurement", cause);
    }
  };

  return {
    report,
    trust: report && trustOf(report),
    running: progress && !ended(progress.phase) ? progress : null,
    cancelled: progress?.phase === "cancelled",
    cancelling,
    error,
    clearError: () => setError(null),
    start,
    cancel,
  };
}
