import { useEffect, useRef, useState } from "react";
import { ChevronDown } from "react-feather";
import type { Lens, LensAvailability } from "../lib/lovm";
import { lensLabel, TONE_AXES } from "../lib/lovm/labels";
import { errorMessage } from "../lib/lovm/session";
import type { LovmAssistant, LovmPanelTab } from "../hooks/useLovm";
import LovmLine from "./LovmLine";
import { PaneError } from "./PaneError";

const BUTTON = "rounded border border-[var(--border-main)] px-1.5 py-0.5 text-[var(--text-muted)] hover:text-[var(--text-main)] disabled:opacity-40";
const PRESSED = "aria-pressed:bg-[var(--bg-active)] aria-pressed:text-[var(--text-main)]";

const TABS: { tab: LovmPanelTab; label: string; title: string }[] = [
  { tab: "sentence", label: "Explain", title: "Explain the sentence at the caret (⌘⇧E)" },
  { tab: "review", label: "Review", title: "Walk through the sentences that changed what the reader holds (⌘⇧. and ⌘⇧,)" },
  { tab: "brief", label: "Brief", title: "The thesis, audience, tone, outline and notes the draft is read against" },
  { tab: "drafts", label: "Drafts", title: "Save this version and compare with earlier ones" },
];

function lensValue(lens: Lens | null): string {
  if (!lens) return "";
  return lens.kind === "tone" ? `tone:${lens.axis}` : lens.kind;
}

function readingStatus({ snapshot, verdicts }: LovmAssistant): string {
  const { status, analysis, revision } = snapshot;
  if (status === "failed") return "Not read";
  if (status === "opening" || !analysis) return "Reading…";
  if (analysis.revision < revision || analysis.running.some((cadence) => cadence !== "idle")) return "Reading…";
  if (analysis.running.length > 0) return "Reading closely…";
  return verdicts.length === 1 ? "1 sentence marked" : `${verdicts.length} sentences marked`;
}

/** What the last reading changed about the one before it. */
function readingChange({ snapshot }: LovmAssistant): string | null {
  const analysis = snapshot.analysis;
  if (!analysis) return null;
  const parts = [
    analysis.established.length > 0 && `${analysis.established.length} new`,
    analysis.revised.length > 0 && `${analysis.revised.length} revised`,
    analysis.withdrawn.length > 0 && `${analysis.withdrawn.length} resolved`,
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(" · ") : null;
}

/** The strip between the editor's own toolbar and the text: the line across
 *  the piece, and everything the assistant can be asked for. */
export default function LovmBar({ assistant }: { assistant: LovmAssistant }) {
  const { session, snapshot, verdicts, current, panel, remarks, settings } = assistant;
  const { analysis, lens } = snapshot;
  const [viewOpen, setViewOpen] = useState(false);
  const [idleError, setIdleError] = useState<string | null>(null);
  const viewRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!viewOpen) return;
    const close = (event: PointerEvent) => {
      if (!viewRef.current?.contains(event.target as Node)) setViewOpen(false);
    };
    document.addEventListener("pointerdown", close);
    return () => document.removeEventListener("pointerdown", close);
  }, [viewOpen]);

  const chooseLens = (value: string) => {
    if (value === "") session.setLens(null);
    else if (value === "predictability") session.setLens({ kind: "predictability" });
    else if (value === "dependency") {
      if (current) session.setLens({ kind: "dependency", sentence: current.id });
    } else session.setLens({ kind: "tone", axis: value.slice("tone:".length) });
  };

  const error = snapshot.error ?? assistant.settingsError ?? idleError
    ?? (remarks.error && `Could not write a remark: ${remarks.error}`);
  const change = readingChange(assistant);

  return (
    <section
      aria-label="Reader"
      className="border-b border-[var(--border-main)] bg-[var(--bg-header)] text-[10px]"
    >
      {analysis && (
        <LovmLine
          analysis={analysis}
          verdicts={verdicts}
          current={current?.id ?? null}
          onHover={assistant.setHovered}
          onGoTo={assistant.goToSentence}
          onExplain={(sentence) => {
            assistant.goToSentence(sentence);
            assistant.openPanel("sentence");
          }}
        />
      )}
      <div className="relative flex flex-wrap items-center gap-1.5 px-2 pb-1.5 pt-1">
        <span className="text-[var(--text-muted)]">{readingStatus(assistant)}</span>
        {change && <span className="text-[var(--text-dim)]">{change}</span>}
        {analysis && analysis.failures.length > 0 && (
          <button
            type="button"
            onClick={() => assistant.openPanel("review")}
            title={analysis.failures.map((failure) => `${failure.signal}: ${failure.message}`).join("\n")}
            className="text-[var(--accent-amber)] underline"
          >
            {analysis.failures.length === 1 ? "1 signal failed" : `${analysis.failures.length} signals failed`}
          </button>
        )}
        {remarks.enabled && remarks.waiting > 0 && !remarks.error && (
          <span className="text-[var(--text-dim)]">
            {remarks.waiting === 1 ? "1 remark to write" : `${remarks.waiting} remarks to write`}
          </span>
        )}
        {snapshot.lensWaiting && <span className="text-[var(--text-dim)]">Tint follows the next reading</span>}
        <span className="flex-1" />
        <label className="relative">
          <select
            aria-label="Tint the text by"
            value={lensValue(lens)}
            disabled={!analysis}
            onChange={(event) => chooseLens(event.target.value)}
            className="appearance-none rounded border border-[var(--border-main)] bg-[var(--bg-app)] py-0.5 pl-1.5 pr-5 text-[var(--text-muted)]"
          >
            <option value="">No lens</option>
            {analysis && (
              <>
                <LensOption value="predictability" label="Predictability" availability={analysis.lenses.predictability} />
                {TONE_AXES.map(({ axis, label }) => (
                  <LensOption key={axis} value={`tone:${axis}`} label={label} availability={analysis.lenses.tone[axis]} />
                ))}
                <LensOption
                  value="dependency"
                  label="What this sentence rests on"
                  availability={analysis.lenses.dependency}
                  disabled={!current && lens?.kind !== "dependency"}
                />
              </>
            )}
          </select>
          <ChevronDown size={10} className="pointer-events-none absolute right-1 top-1/2 -translate-y-1/2" />
        </label>
        <div
          ref={viewRef}
          onKeyDown={(event) => {
            if (event.key === "Escape" && viewOpen) {
              event.stopPropagation();
              setViewOpen(false);
            }
          }}
        >
          <button
            type="button"
            aria-expanded={viewOpen}
            onClick={() => setViewOpen((open) => !open)}
            className={`${BUTTON} inline-flex items-center gap-1`}
          >
            Show <ChevronDown size={10} />
          </button>
          {viewOpen && (
            // Hung from the row: its button can end up anywhere on it.
            <div className="absolute right-2 top-full z-30 w-56 space-y-1.5 rounded border border-[var(--border-main)] bg-[var(--bg-sidebar)] p-2 shadow-xl">
              <Toggle
                label="Tentative signals"
                checked={settings.show_tentative}
                onChange={assistant.setShowTentative}
              />
              {assistant.canWrite && (
                <Toggle label="Remarks in the margin" checked={remarks.enabled} onChange={remarks.setEnabled} />
              )}
              <Toggle
                label="What the reader expects next"
                checked={assistant.showExpected}
                onChange={assistant.setShowExpected}
              />
              <button
                type="button"
                disabled={snapshot.status !== "open"}
                title="Run the slow checks now: what each paragraph is for, and what it rests on"
                onClick={() => {
                  setViewOpen(false);
                  setIdleError(null);
                  session.runIdle().catch((cause) => {
                    console.error("LOVM could not read closely:", cause);
                    setIdleError(`Could not read closely: ${errorMessage(cause)}`);
                  });
                }}
                className={`${BUTTON} w-full`}
              >
                Read closely now
              </button>
            </div>
          )}
        </div>
        {TABS.map(({ tab, label, title }) => (
          <button
            key={tab}
            type="button"
            title={title}
            aria-pressed={panel === tab}
            onClick={() => (panel === tab ? assistant.closePanel() : assistant.openPanel(tab))}
            className={`${BUTTON} ${PRESSED}`}
          >
            {label}
          </button>
        ))}
      </div>
      {error && (
        <PaneError
          title={error}
          action={snapshot.error || remarks.error
            ? { label: "Try again", onClick: () => (snapshot.error ? session.retry() : remarks.retry()) }
            : undefined}
          className="mx-2 mb-1.5"
        />
      )}
    </section>
  );
}

function LensOption({ value, label, availability, disabled = false }: {
  value: string;
  label: string;
  availability: LensAvailability;
  disabled?: boolean;
}) {
  return (
    <option value={value} disabled={disabled || availability !== "ready"}>
      {lensLabel(label, availability)}
    </option>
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
