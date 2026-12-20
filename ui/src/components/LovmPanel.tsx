import { useEffect, useRef, useState } from "react";
import { X } from "react-feather";
import type { SignalStatus } from "../lib/lovm";
import type { LovmAssistant, LovmPanelTab } from "../hooks/useLovm";
import { errorMessage } from "../lib/lovm/session";
import { api } from "../services";
import LovmBrief from "./LovmBrief";
import LovmDrafts from "./LovmDrafts";
import LovmReview from "./LovmReview";
import LovmSentence from "./LovmSentence";
import { PaneError } from "./PaneError";

const TITLES: Record<LovmPanelTab, string> = {
  sentence: "This sentence",
  review: "Review",
  brief: "Brief",
  drafts: "Drafts",
};

/** The assistant's side panel. Beside the text where the pane has room for
 *  both, and over its lower half where it has not. */
export default function LovmPanel({ assistant, readOnly }: { assistant: LovmAssistant; readOnly: boolean }) {
  const { panel, panelTakesFocus, session, snapshot } = assistant;
  const panelRef = useRef<HTMLElement>(null);
  const [signals, setSignals] = useState<ReadonlyMap<string, SignalStatus>>(new Map());
  const [signalsError, setSignalsError] = useState<string | null>(null);
  const wantsSignals = panel === "sentence" || panel === "review";

  // What each signal claims, for the evidence to be worded with.
  useEffect(() => {
    if (!wantsSignals) return;
    let current = true;
    setSignalsError(null);
    api.lovmSignals().then(
      (report) => {
        if (current) setSignals(new Map(report.signals.map((signal) => [signal.id, signal])));
      },
      (cause) => {
        console.error("LOVM could not list its signals:", cause);
        if (current) setSignalsError(errorMessage(cause));
      },
    );
    return () => {
      current = false;
    };
  }, [wantsSignals]);

  useEffect(() => {
    if (panel && panelTakesFocus) panelRef.current?.focus();
  }, [panel, panelTakesFocus]);

  if (!panel) return null;
  return (
    <aside
      ref={panelRef}
      tabIndex={-1}
      aria-label={TITLES[panel]}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.stopPropagation();
        assistant.closePanel();
      }}
      className="absolute inset-x-0 bottom-0 z-20 flex max-h-[60%] flex-col border-t border-[var(--border-main)] bg-[var(--bg-sidebar)] text-[11px] shadow-xl outline-none @2xl:static @2xl:max-h-none @2xl:w-72 @2xl:shrink-0 @2xl:border-l @2xl:border-t-0 @2xl:shadow-none"
    >
      <div className="flex items-center border-b border-[var(--border-main)] px-3 py-1.5 text-xs font-medium text-[var(--text-main)]">
        <h2 className="flex-1">{TITLES[panel]}</h2>
        <button
          type="button"
          aria-label={`Close ${TITLES[panel].toLowerCase()}`}
          onClick={assistant.closePanel}
          className="rounded p-0.5 text-[var(--text-dim)] hover:bg-[var(--bg-active)] hover:text-[var(--text-main)]"
        >
          <X size={14} />
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-3">
        {wantsSignals && signalsError && (
          <PaneError
            title="Signals are shown by name only"
            detail={signalsError}
            className="mb-3"
          />
        )}
        {panel === "sentence" && <LovmSentence assistant={assistant} signals={signals} readOnly={readOnly} />}
        {panel === "review" && <LovmReview assistant={assistant} signals={signals} readOnly={readOnly} />}
        {panel === "brief" && (snapshot.brief
          ? <LovmBrief session={session} brief={snapshot.brief} />
          : <p className="text-[var(--text-dim)]">Opening…</p>)}
        {panel === "drafts" && <LovmDrafts assistant={assistant} />}
      </div>
    </aside>
  );
}
