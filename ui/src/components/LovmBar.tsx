import { useEffect, useRef, useState } from "react";
import { AlertCircle, ChevronDown, ChevronUp, RefreshCw, Settings, Sliders } from "react-feather";
import type { LensAvailability } from "../lib/lovm";
import { LENS_OBSTACLES, LINE_PROFILES } from "../lib/lovm/labels";
import { errorMessage } from "../lib/lovm/session";
import type { LovmAssistant } from "../hooks/useLovm";
import LovmLine from "./LovmLine";
import { LOVM_HEADING, LOVM_LINK } from "./LovmShared";
import { PaneError } from "./PaneError";

const BUTTON = "inline-flex items-center gap-1.5 rounded-md border border-[var(--border-main)] bg-[var(--bg-app)] px-2 py-1 text-[11px] font-medium text-[var(--text-muted)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-main)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-blue)] disabled:pointer-events-none disabled:opacity-40 aria-pressed:border-[var(--accent-blue)]/50 aria-pressed:bg-[var(--accent-blue-muted)]/40 aria-pressed:text-[var(--text-main)]";
const STEP = "inline-flex items-center justify-center rounded p-1 text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-active)] hover:text-[var(--text-main)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-blue)] disabled:opacity-40";
const PROFILE_PILL = "rounded px-1.5 py-0.5 text-[10px] font-medium transition-colors text-[var(--text-muted)] hover:text-[var(--text-main)] aria-pressed:bg-[var(--bg-app)] aria-pressed:text-[var(--text-main)] aria-pressed:shadow-xs";

const PROFILE_SHORT_LABELS: Record<string, string> = {
  surprise: "Surprise",
};

/** What the reader is doing, when that is not waiting for the writer. */
function activity({ snapshot }: LovmAssistant): string | null {
  const { status, analysis, revision } = snapshot;
  if (status === "failed") return null;
  if (status === "opening" || !analysis) return "Reading…";
  if (analysis.revision < revision || analysis.running.some((cadence) => cadence !== "idle")) return "Reading…";
  return analysis.running.length > 0 ? "Reading closely…" : null;
}

/** What the last reading changed about the one before it. */
function readingChange({ snapshot }: LovmAssistant): string | undefined {
  const analysis = snapshot.analysis;
  if (!analysis) return undefined;
  const parts = [
    analysis.established.length > 0 && `${analysis.established.length} new`,
    analysis.revised.length > 0 && `${analysis.revised.length} revised`,
    analysis.withdrawn.length > 0 && `${analysis.withdrawn.length} resolved`,
  ].filter(Boolean);
  return parts.length > 0 ? `Since the last reading: ${parts.join(", ")}` : undefined;
}

/** How the draft stands, and the way through its marks. */
function Status({ assistant }: { assistant: LovmAssistant }) {
  const { snapshot, verdicts, current, measurement, remarks } = assistant;
  const working = activity(assistant);
  const { running, trust } = measurement;
  const activeIndex = current ? verdicts.findIndex((verdict) => verdict.sentence === current.id) : -1;
  const marks = snapshot.analysis && (trust === "measured" || verdicts.length > 0)
    ? verdicts.length === 0
      ? "No marks"
      : activeIndex >= 0
        ? `${activeIndex + 1} / ${verdicts.length} ${verdicts.length === 1 ? "mark" : "marks"}`
        : verdicts.length === 1 ? "1 mark" : `${verdicts.length} marks`
    : null;
  const doing = running
    ? `Measuring the reader${running.total > 0 ? `, ${running.done} of ${running.total}` : "…"}`
    : working
      ?? (remarks.enabled && remarks.waiting > 0
        ? remarks.waiting === 1 ? "1 remark to write" : `${remarks.waiting} remarks to write`
        : null);
  return (
    <div className="flex shrink-0 items-center gap-2">
      {snapshot.status === "failed" && (
        <span className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--text-muted)]">
          <AlertCircle size={12} aria-hidden="true" className="text-[var(--accent-red)]" />
          Not read
        </span>
      )}
      {marks && (
        <div className="flex items-center gap-0.5 rounded-md border border-[var(--border-main)] bg-[var(--bg-app)] px-1.5 py-0.5">
          <span title={readingChange(assistant)} className="px-1 text-[11px] font-medium tabular-nums text-[var(--text-main)]">
            {marks}
          </span>
          {verdicts.length > 0 && (
            <span className="flex items-center border-l border-[var(--border-main)] pl-0.5">
              <button type="button" aria-label="Previous mark" title="Previous mark (⌘⇧,)" onClick={() => assistant.step(-1)} className={STEP}>
                <ChevronUp size={13} />
              </button>
              <button type="button" aria-label="Next mark" title="Next mark (⌘⇧.)" onClick={() => assistant.step(1)} className={STEP}>
                <ChevronDown size={13} />
              </button>
            </span>
          )}
        </div>
      )}
      {doing && (
        <span className="inline-flex items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
          <span aria-hidden="true" className="h-1.5 w-1.5 animate-pulse rounded-full bg-[var(--accent-blue)]" />
          {doing}
        </span>
      )}
    </div>
  );
}

/** Said in the line's place when the reader cannot mark anything: a draft with
 *  no marks would otherwise look like a good one. */
function Untrusted({ assistant }: { assistant: LovmAssistant }) {
  const { measurement: { trust, running }, openSettings } = assistant;
  return (
    <p
      role="note"
      className="flex min-w-0 items-center gap-2 rounded-md border border-[var(--accent-amber-border)] bg-[var(--accent-amber-muted)]/40 px-2.5 py-1.5 text-[11px] text-[var(--text-main)]"
    >
      <AlertCircle size={13} aria-hidden="true" className="shrink-0 text-[var(--accent-amber)]" />
      <span className="min-w-0">
        {trust === "unmeasured"
          ? running
            ? "Marks appear once the reader has been measured."
            : "The reader marks nothing until it has been measured on these models."
          : "No signal is reliable enough on these models to mark anything."}
        {openSettings && !running && (
          <>
            {" "}
            <button type="button" onClick={openSettings} className={`font-medium ${LOVM_LINK}`}>
              {trust === "unmeasured" ? "Measure it in Settings" : "Open Settings"}
            </button>
          </>
        )}
      </span>
    </p>
  );
}

/** Direct switcher for the arc's active continuous profile when available. */
function ProfileSwitcher({ assistant }: { assistant: LovmAssistant }) {
  const { analysis } = assistant.snapshot;
  if (!analysis?.profiles) return null;
  const readyProfiles = Object.entries(LINE_PROFILES).filter(([id]) => Boolean(analysis.profiles?.[id]?.length));
  if (readyProfiles.length === 0) return null;
  return (
    <div
      role="group"
      aria-label="Reader arc profile"
      className="flex shrink-0 items-center gap-0.5 rounded-md border border-[var(--border-main)] bg-[var(--bg-active)]/70 p-0.5"
    >
      <button
        type="button"
        aria-pressed={assistant.lineProfile === null}
        title="Reader's thread"
        onClick={() => assistant.setLineProfile(null)}
        className={PROFILE_PILL}
      >
        Thread
      </button>
      {readyProfiles.map(([id, { label }]) => (
        <button
          key={id}
          type="button"
          aria-pressed={assistant.lineProfile === id}
          title={label}
          onClick={() => assistant.setLineProfile(id)}
          className={PROFILE_PILL}
        >
          {PROFILE_SHORT_LABELS[id] ?? label}
        </button>
      ))}
    </div>
  );
}

/** One-click toggle for the predictability text tint. */
function PredictabilityToggle({
  active,
  waiting,
  nothing,
  availability,
  onToggle,
}: {
  active: boolean;
  waiting: boolean;
  /** The draft has been read, and no sentence of it was predictable. */
  nothing: boolean;
  availability: LensAvailability;
  onToggle(): void;
}) {
  const obstacle = LENS_OBSTACLES[availability];
  return (
    <button
      type="button"
      aria-pressed={active}
      disabled={obstacle !== null}
      title={obstacle ?? "Tint the sentences the reader could largely have predicted (stronger tint = more predictable)"}
      onClick={onToggle}
      className={BUTTON}
    >
      <span
        aria-hidden="true"
        className={`h-2 w-4 rounded-xs ${active ? "lovm-lens-scale" : "border border-[var(--border-strong)] bg-[var(--bg-active)]"}`}
      />
      <span>Predictability</span>
      {active && waiting && <span className="text-[10px] text-[var(--text-dim)]">· next</span>}
      {active && !waiting && nothing && <span className="text-[10px] text-[var(--text-dim)]">· none</span>}
    </button>
  );
}

/** The reader strip beneath the editor's unified header: mark navigation,
 *  the reader arc with direct profile switching, quick predictability tint,
 *  and secondary text-overlay controls. */
export default function LovmBar({ assistant }: { assistant: LovmAssistant }) {
  const { session, snapshot, verdicts, current, remarks, measurement } = assistant;
  const { analysis, lens } = snapshot;
  const [idleError, setIdleError] = useState<string | null>(null);

  const readClosely = () => {
    setIdleError(null);
    session.runIdle().catch((cause) => {
      console.error("LOVM could not read closely:", cause);
      setIdleError(`Could not read closely: ${errorMessage(cause)}`);
    });
  };

  const error = snapshot.error ?? assistant.settingsError ?? idleError
    ?? (remarks.error
      && `Could not write ${remarks.failed === 1 ? "a remark" : `${remarks.failed} remarks`}: ${remarks.error}`);
  const untrusted = verdicts.length === 0
    && (measurement.trust === "unmeasured" || measurement.trust === "unreliable");
  const failures = analysis?.failures.length ?? 0;

  return (
    <section
      aria-label="Reader"
      className="relative border-b border-[var(--border-main)] bg-[var(--bg-sidebar)]/70 px-3 py-1.5 text-xs"
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <Status assistant={assistant} />
        <div className="order-last flex min-w-0 basis-full items-center gap-2 @xl:order-none @xl:flex-1 @xl:basis-0">
          {untrusted
            ? <div className="min-w-0 flex-1"><Untrusted assistant={assistant} /></div>
            : analysis && (
              <>
                <ProfileSwitcher assistant={assistant} />
                <div className="min-w-0 flex-1">
                  <LovmLine
                    analysis={analysis}
                    doc={snapshot.doc}
                    verdicts={verdicts}
                    current={current?.id ?? null}
                    profile={assistant.lineProfile}
                    onHover={assistant.setHovered}
                    onGoTo={assistant.goToSentence}
                    onExplain={(sentence) => {
                      assistant.goToSentence(sentence);
                      assistant.openPanel("marks");
                    }}
                  />
                </div>
              </>
            )}
        </div>
        <div className="ml-auto flex shrink-0 items-center gap-1.5">
          {failures > 0 && (
            <button
              type="button"
              onClick={() => {
                assistant.setShowFailures(true);
                assistant.openPanel("marks");
              }}
              title={analysis!.failures.map((failure) => `${failure.signal}: ${failure.message}`).join("\n")}
              className="inline-flex items-center gap-1 rounded-md border border-[var(--accent-amber-border)] bg-[var(--accent-amber-muted)]/60 px-2 py-1 text-[11px] font-medium text-[var(--accent-amber)] hover:underline"
            >
              <AlertCircle size={12} aria-hidden="true" />
              {failures === 1 ? "1 check failed" : `${failures} checks failed`}
            </button>
          )}
          {analysis && (
            <PredictabilityToggle
              active={lens?.kind === "predictability"}
              waiting={snapshot.lensWaiting}
              nothing={snapshot.lensSpans.length === 0}
              availability={analysis.lenses.predictability}
              onToggle={() => session.setLens(lens?.kind === "predictability" ? null : { kind: "predictability" })}
            />
          )}
          <ViewMenu assistant={assistant} onReadClosely={readClosely} />
        </div>
      </div>
      {error && (
        <PaneError
          title={error}
          action={snapshot.error || remarks.error
            ? { label: "Try again", onClick: () => (snapshot.error ? session.retry() : remarks.retry()) }
            : undefined}
          className="mt-1.5"
        />
      )}
    </section>
  );
}

/** Secondary editor overlays and manual pass actions. */
function ViewMenu({ assistant, onReadClosely }: { assistant: LovmAssistant; onReadClosely(): void }) {
  const { snapshot, settings, remarks } = assistant;
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const close = (event: PointerEvent) => {
      if (!ref.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", close);
    return () => document.removeEventListener("pointerdown", close);
  }, [open]);

  return (
    <div
      ref={ref}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || !open) return;
        event.stopPropagation();
        setOpen(false);
        button.current?.focus();
      }}
    >
      <button ref={button} type="button" aria-expanded={open} onClick={() => setOpen((shown) => !shown)} className={BUTTON}>
        <Sliders size={11} aria-hidden="true" />
        <span>View</span>
        <ChevronDown size={11} aria-hidden="true" className={`transition-transform ${open ? "rotate-180" : ""}`} />
      </button>
      {open && (
        // Hung from the bar: its button can end up anywhere along it.
        <div className="absolute right-3 top-full z-40 mt-1.5 max-h-[65vh] w-68 space-y-3 overflow-y-auto rounded-lg border border-[var(--border-strong)] bg-[var(--bg-sidebar)] p-3 text-xs shadow-xl">
          <fieldset className="space-y-2">
            <legend className={`mb-1.5 ${LOVM_HEADING}`}>In the text</legend>
            <Toggle
              label="Tentative marks"
              hint="Include lower-confidence signals"
              checked={settings.show_tentative}
              onChange={assistant.setShowTentative}
            />
            {assistant.canWrite && (
              <Toggle
                label="The reader's remarks"
                hint="Add the reader's reaction to the box over a marked sentence"
                checked={remarks.enabled}
                onChange={remarks.setEnabled}
              />
            )}
            <Toggle
              label="What the reader expects next"
              hint="Show predicted continuation ghost text"
              checked={assistant.showExpected}
              onChange={assistant.setShowExpected}
            />
          </fieldset>
          <div className="space-y-1.5 border-t border-[var(--border-main)] pt-2.5">
            <button
              type="button"
              disabled={snapshot.status !== "open"}
              title="Run the slow checks now: what each paragraph is for, and what it rests on"
              onClick={() => {
                setOpen(false);
                onReadClosely();
              }}
              className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-[var(--text-main)] transition-colors hover:bg-[var(--bg-active)] disabled:opacity-40"
            >
              <RefreshCw size={12} aria-hidden="true" className="text-[var(--text-muted)]" />
              <span>Read closely now</span>
            </button>
            {assistant.openSettings && (
              <button
                type="button"
                onClick={() => {
                  setOpen(false);
                  assistant.openSettings!();
                }}
                className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-[var(--text-main)] transition-colors hover:bg-[var(--bg-active)]"
              >
                <Settings size={12} aria-hidden="true" className="text-[var(--text-muted)]" />
                <span>LOVM settings…</span>
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function Toggle({ label, hint, checked, onChange }: {
  label: string;
  hint: string;
  checked: boolean;
  onChange(checked: boolean): void;
}) {
  return (
    <label className="flex cursor-pointer items-start gap-2.5 rounded-md p-1 transition-colors hover:bg-[var(--bg-active)]/60">
      <input
        type="checkbox"
        aria-label={label}
        checked={checked}
        onChange={(event) => onChange(event.target.checked)}
        className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-[var(--accent-blue)]"
      />
      <span className="min-w-0">
        <span className="block font-medium leading-tight text-[var(--text-main)]">{label}</span>
        <span className="mt-0.5 block text-[10px] leading-snug text-[var(--text-dim)]">{hint}</span>
      </span>
    </label>
  );
}
