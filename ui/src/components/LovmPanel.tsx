import { useEffect, useMemo, useRef, type KeyboardEvent } from "react";
import { X } from "react-feather";
import type { LovmAssistant, LovmPanelTab } from "../hooks/useLovm";
import LovmBrief from "./LovmBrief";
import LovmDrafts from "./LovmDrafts";
import LovmMarks from "./LovmMarks";
import LovmReaderState from "./LovmReaderState";
import { PaneError } from "./PaneError";

const TABS: { tab: LovmPanelTab; label: string; title: string }[] = [
  { tab: "marks", label: "Marks", title: "What happened to the reader, sentence by sentence" },
  { tab: "brief", label: "Brief", title: "What the draft argues, and for whom" },
  { tab: "versions", label: "Versions", title: "Save this version and compare with earlier ones" },
];

/** The assistant's panel: beside the text where the pane has room for both, and
 *  under it where it has not. Never over it, or it would hide the sentence it
 *  is about. */
export default function LovmPanel({ assistant, readOnly }: { assistant: LovmAssistant; readOnly: boolean }) {
  const { panel, panelTakesFocus, session, snapshot, measurement } = assistant;
  const panelRef = useRef<HTMLElement>(null);
  // What each signal claims, for the evidence to be worded with.
  const { report, error } = measurement;
  const signals = useMemo(() => new Map(report?.signals.map((signal) => [signal.id, signal])), [report]);

  useEffect(() => {
    if (panel && panelTakesFocus) panelRef.current?.focus();
  }, [panel, panelTakesFocus]);

  if (!panel) return null;

  const moveTab = (event: KeyboardEvent<HTMLElement>) => {
    const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
    if (!step) return;
    event.preventDefault();
    const at = TABS.findIndex(({ tab }) => tab === panel);
    const next = (at + step + TABS.length) % TABS.length;
    assistant.openPanel(TABS[next].tab);
    event.currentTarget.querySelectorAll<HTMLElement>("[role=tab]")[next].focus();
  };

  const hasBrief = Boolean(
    snapshot.brief && (
      snapshot.brief.thesis.trim()
      || snapshot.brief.audience.trim()
      || snapshot.brief.outline.length > 0
      || snapshot.brief.notes.length > 0
      || snapshot.brief.terms.length > 0
    ),
  );

  const badgeFor = (tab: LovmPanelTab) => {
    if (tab === "marks" && assistant.verdicts.length > 0) {
      return (
        <span aria-hidden="true" className="rounded-full bg-[var(--bg-active)] px-1.5 py-0.5 text-[10px] font-semibold leading-none tabular-nums text-[var(--text-main)]">
          {assistant.verdicts.length}
        </span>
      );
    }
    if (tab === "versions" && snapshot.drafts.length > 0) {
      return (
        <span aria-hidden="true" className="rounded-full bg-[var(--bg-active)] px-1.5 py-0.5 text-[10px] font-semibold leading-none tabular-nums text-[var(--text-muted)]">
          {snapshot.drafts.length}
        </span>
      );
    }
    if (tab === "brief" && hasBrief) {
      return <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-[var(--accent-blue)]" />;
    }
    return null;
  };

  return (
    <aside
      ref={panelRef}
      tabIndex={-1}
      aria-label="Review"
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.stopPropagation();
        assistant.closePanel();
      }}
      className="flex h-[55%] shrink-0 flex-col border-t border-[var(--border-main)] bg-[var(--bg-sidebar)] text-xs outline-none @2xl:h-auto @2xl:w-96 @2xl:border-l @2xl:border-t-0"
    >
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--border-main)] bg-[var(--bg-header)] px-2.5">
        <div role="tablist" aria-label="Review" onKeyDown={moveTab} className="flex flex-1 gap-1">
          {TABS.map(({ tab, label, title }) => (
            <button
              key={tab}
              type="button"
              role="tab"
              id={`lovm-tab-${tab}`}
              aria-selected={panel === tab}
              aria-controls="lovm-tabpanel"
              tabIndex={panel === tab ? 0 : -1}
              title={title}
              onClick={() => assistant.openPanel(tab)}
              className="-mb-px inline-flex items-center gap-1.5 border-b-2 border-transparent px-2.5 py-2 text-xs font-medium text-[var(--text-muted)] transition-colors hover:text-[var(--text-main)] focus-visible:outline-none aria-selected:border-[var(--accent-blue)] aria-selected:text-[var(--text-main)]"
            >
              <span>{label}</span>
              {badgeFor(tab)}
            </button>
          ))}
        </div>
        <button
          type="button"
          aria-label="Close review"
          title="Close review (Esc)"
          onClick={assistant.closePanel}
          className="rounded-md p-1 text-[var(--text-dim)] transition-colors hover:bg-[var(--bg-active)] hover:text-[var(--text-main)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-blue)]"
        >
          <X size={14} />
        </button>
      </div>
      <div
        role="tabpanel"
        id="lovm-tabpanel"
        aria-labelledby={`lovm-tab-${panel}`}
        className="min-h-0 flex-1 overflow-y-auto p-3.5"
      >
        {panel === "marks" && error && (
          <PaneError title={error.title} detail={error.detail} onDismiss={measurement.clearError} className="mb-3" />
        )}
        {panel === "marks" && <LovmMarks assistant={assistant} signals={signals} readOnly={readOnly} />}
        {panel === "brief" && (snapshot.brief
          ? <LovmBrief session={session} brief={snapshot.brief} />
          : <p className="text-[var(--text-dim)]">Opening…</p>)}
        {panel === "versions" && <LovmDrafts assistant={assistant} />}
      </div>
      {panel === "marks" && snapshot.analysis && <LovmReaderState assistant={assistant} />}
    </aside>
  );
}
