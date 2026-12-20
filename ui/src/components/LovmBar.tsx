import { useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronUp, X } from "react-feather";
import type { Lens, LensAvailability } from "../lib/lovm";
import { LENS_OBSTACLES, LINE_PROFILES, TONE_AXES } from "../lib/lovm/labels";
import { errorMessage } from "../lib/lovm/session";
import type { LovmAssistant } from "../hooks/useLovm";
import LovmLine from "./LovmLine";
import { LOVM_HEADING, LOVM_LINK } from "./LovmShared";
import { PaneError } from "./PaneError";

const BUTTON = "inline-flex items-center gap-1 rounded border border-[var(--border-main)] px-1.5 py-0.5 text-[var(--text-muted)] hover:text-[var(--text-main)] disabled:opacity-40 aria-pressed:bg-[var(--bg-active)] aria-pressed:text-[var(--text-main)]";
const STEP = "rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-active)] hover:text-[var(--text-main)] disabled:opacity-40";

const DEPENDENCY_LABEL = "What this sentence rests on";

function lensName(lens: Lens): string {
  if (lens.kind === "predictability") return "Predictability";
  if (lens.kind === "dependency") return DEPENDENCY_LABEL;
  return TONE_AXES.find(({ axis }) => axis === lens.axis)?.label ?? lens.axis;
}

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
  const { snapshot, verdicts, measurement, remarks } = assistant;
  const working = activity(assistant);
  const { running, trust } = measurement;
  const marks = snapshot.analysis && (trust === "measured" || verdicts.length > 0)
    ? verdicts.length === 1 ? "1 mark" : `${verdicts.length || "No"} marks`
    : null;
  const doing = running
    ? `Measuring the reader${running.total > 0 ? `, ${running.done} of ${running.total}` : "…"}`
    : working
      ?? (remarks.enabled && remarks.waiting > 0 && !remarks.error
        ? remarks.waiting === 1 ? "1 remark to write" : `${remarks.waiting} remarks to write`
        : null);
  return (
    <div className="flex shrink-0 items-center gap-1.5">
      {snapshot.status === "failed" && <span className="text-[var(--text-muted)]">Not read</span>}
      {marks && <span title={readingChange(assistant)} className="font-medium text-[var(--text-main)]">{marks}</span>}
      {verdicts.length > 0 && (
        <span className="flex">
          <button type="button" aria-label="Previous mark" title="Previous mark (⌘⇧,)" onClick={() => assistant.step(-1)} className={STEP}>
            <ChevronUp size={12} />
          </button>
          <button type="button" aria-label="Next mark" title="Next mark (⌘⇧.)" onClick={() => assistant.step(1)} className={STEP}>
            <ChevronDown size={12} />
          </button>
        </span>
      )}
      {doing && (
        <span className="flex items-center gap-1.5 text-[var(--text-dim)]">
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
    <p role="note" className="min-w-0 text-[var(--text-muted)]">
      {trust === "unmeasured"
        ? running
          ? "Marks appear once the reader has been measured."
          : "The reader marks nothing until it has been measured on these models."
        : "No signal is reliable enough on these models to mark anything."}
      {openSettings && !running && (
        <>
          {" "}
          <button type="button" onClick={openSettings} className={LOVM_LINK}>
            {trust === "unmeasured" ? "Measure it in Settings" : "Open Settings"}
          </button>
        </>
      )}
    </p>
  );
}

/** The strip between the editor's own toolbar and the text: how the draft
 *  stands, the line across it, and what to show in the text. Everything there
 *  is to say is in the panel it opens. */
export default function LovmBar({ assistant }: { assistant: LovmAssistant }) {
  const { session, snapshot, verdicts, current, panel, remarks, measurement } = assistant;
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
    ?? (remarks.error && `Could not write a remark: ${remarks.error}`);
  const untrusted = verdicts.length === 0
    && (measurement.trust === "unmeasured" || measurement.trust === "unreliable");
  const failures = analysis?.failures.length ?? 0;

  return (
    <section
      aria-label="Reader"
      className="relative border-b border-[var(--border-main)] bg-[var(--bg-header)] px-2 py-1 text-[10px]"
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <Status assistant={assistant} />
        <div className="order-last min-w-0 basis-full px-1 @xl:order-none @xl:flex-1 @xl:basis-0">
          {untrusted
            ? <Untrusted assistant={assistant} />
            : analysis && (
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
              className="text-[var(--accent-amber)] hover:underline"
            >
              {failures === 1 ? "1 check failed" : `${failures} checks failed`}
            </button>
          )}
          {lens && (
            <span className="inline-flex items-center gap-1.5 rounded border border-[var(--border-main)] bg-[var(--bg-app)] px-1.5 py-0.5 text-[var(--text-main)]">
              <span aria-hidden="true" className="lovm-lens-scale h-2 w-6 rounded-sm" />
              <span title="The stronger the tint, the more of it, compared with the rest of the document">
                {lensName(lens)}
                {snapshot.lensWaiting && <span className="text-[var(--text-dim)]"> · with the next reading</span>}
              </span>
              <button
                type="button"
                aria-label="Remove the tint"
                onClick={() => session.setLens(null)}
                className="text-[var(--text-dim)] hover:text-[var(--text-main)]"
              >
                <X size={10} />
              </button>
            </span>
          )}
          <ViewMenu assistant={assistant} onReadClosely={readClosely} />
          <button
            type="button"
            title="What happened to the reader, and what to do about it (⌘⇧E)"
            aria-pressed={panel !== null}
            onClick={() => (panel === null ? assistant.openPanel("marks") : assistant.closePanel())}
            className={BUTTON}
          >
            Review
          </button>
        </div>
      </div>
      {error && (
        <PaneError
          title={error}
          action={snapshot.error || remarks.error
            ? { label: "Try again", onClick: () => (snapshot.error ? session.retry() : remarks.retry()) }
            : undefined}
          className="my-1"
        />
      )}
    </section>
  );
}

/** What is drawn in the text besides the marks themselves. */
function ViewMenu({ assistant, onReadClosely }: { assistant: LovmAssistant; onReadClosely(): void }) {
  const { session, snapshot, settings, remarks, current } = assistant;
  const { analysis, lens } = snapshot;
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

  const tint = (label: string, choice: Lens | null, availability: LensAvailability = "ready", needsSentence = false) => {
    const obstacle = LENS_OBSTACLES[availability] ?? (needsSentence && !current ? "Put the caret in a sentence" : null);
    return (
      <label
        key={label}
        className={`flex items-baseline gap-2 ${obstacle ? "text-[var(--text-dim)]" : "cursor-pointer text-[var(--text-main)]"}`}
      >
        <input
          type="radio"
          name="lovm-tint"
          aria-label={label}
          checked={choice === null ? lens === null : lens !== null && lensName(lens) === label}
          disabled={obstacle !== null}
          onChange={() => session.setLens(choice)}
          className="h-3 w-3 shrink-0 translate-y-0.5 accent-[var(--accent-blue)]"
        />
        <span className="min-w-0">
          {label}
          {obstacle && <span className="block text-[10px]">{obstacle}</span>}
        </span>
      </label>
    );
  };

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
        View <ChevronDown size={10} aria-hidden="true" />
      </button>
      {open && (
        // Hung from the bar: its button can end up anywhere along it.
        <div className="absolute right-2 top-full z-40 mt-1 max-h-[60vh] w-60 space-y-2.5 overflow-y-auto rounded-md border border-[var(--border-main)] bg-[var(--bg-sidebar)] p-2.5 text-[11px] shadow-xl">
          <fieldset className="space-y-1.5">
            <legend className={`mb-1 ${LOVM_HEADING}`}>In the text</legend>
            <Toggle label="Tentative marks" checked={settings.show_tentative} onChange={assistant.setShowTentative} />
            {assistant.canWrite && (
              <Toggle label="The reader's remarks" checked={remarks.enabled} onChange={remarks.setEnabled} />
            )}
            <Toggle label="What the reader expects next" checked={assistant.showExpected} onChange={assistant.setShowExpected} />
          </fieldset>
          {analysis && (
            <fieldset className="space-y-1.5">
              <legend className={`mb-1 ${LOVM_HEADING}`}>Line across the piece</legend>
              <label className="flex cursor-pointer items-center gap-2 text-[var(--text-main)]">
                <input
                  type="radio"
                  name="lovm-line-profile"
                  checked={assistant.lineProfile === null}
                  onChange={() => assistant.setLineProfile(null)}
                  className="h-3 w-3 shrink-0 accent-[var(--accent-blue)]"
                />
                Reader&apos;s thread
              </label>
              {Object.entries(LINE_PROFILES).map(([id, { label }]) => {
                const ready = Boolean(analysis.profiles?.[id]?.length);
                return (
                  <label
                    key={id}
                    className={`flex items-center gap-2 ${ready ? "cursor-pointer text-[var(--text-main)]" : "text-[var(--text-dim)]"}`}
                  >
                    <input
                      type="radio"
                      name="lovm-line-profile"
                      checked={assistant.lineProfile === id}
                      disabled={!ready}
                      onChange={() => assistant.setLineProfile(id)}
                      className="h-3 w-3 shrink-0 accent-[var(--accent-blue)]"
                    />
                    {label}
                  </label>
                );
              })}
            </fieldset>
          )}
          {analysis && (
            <fieldset className="space-y-1.5">
              <legend className={`mb-1 ${LOVM_HEADING}`}>Tint the text by</legend>
              {tint("Nothing", null)}
              {tint("Predictability", { kind: "predictability" }, analysis.lenses.predictability)}
              {TONE_AXES.map(({ axis, label }) => tint(label, { kind: "tone", axis }, analysis.lenses.tone[axis]))}
              {tint(
                DEPENDENCY_LABEL,
                { kind: "dependency", sentence: current?.id ?? -1 },
                analysis.lenses.dependency,
                lens?.kind !== "dependency",
              )}
            </fieldset>
          )}
          <div className="space-y-1.5 border-t border-[var(--border-main)] pt-2">
            <button
              type="button"
              disabled={snapshot.status !== "open"}
              title="Run the slow checks now: what each paragraph is for, and what it rests on"
              onClick={() => {
                setOpen(false);
                onReadClosely();
              }}
              className={`block ${LOVM_LINK}`}
            >
              Read closely now
            </button>
            {assistant.openSettings && (
              <button
                type="button"
                onClick={() => {
                  setOpen(false);
                  assistant.openSettings!();
                }}
                className={`block ${LOVM_LINK}`}
              >
                LOVM settings…
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function Toggle({ label, checked, onChange }: {
  label: string;
  checked: boolean;
  onChange(checked: boolean): void;
}) {
  return (
    <label className="flex cursor-pointer items-center gap-2 text-[var(--text-main)]">
      <input
        type="checkbox"
        checked={checked}
        onChange={(event) => onChange(event.target.checked)}
        className="h-3 w-3 accent-[var(--accent-blue)]"
      />
      {label}
    </label>
  );
}
