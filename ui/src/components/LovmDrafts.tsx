import { useState } from "react";
import { Bookmark } from "react-feather";
import type { Badge, VerdictChange } from "../lib/lovm";
import type { LovmAssistant } from "../hooks/useLovm";
import { errorMessage } from "../lib/lovm/session";
import { BadgePill, LOVM_BUTTON, LOVM_HEADING, LOVM_LINK, LOVM_PRIMARY } from "./LovmShared";
import { PaneError } from "./PaneError";
import { TextInputDialog } from "./TextInputDialog";

function savedAt(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? value
    : date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

function Changes({ title, changes, assistant }: {
  title: string;
  changes: VerdictChange[];
  assistant: LovmAssistant;
}) {
  if (changes.length === 0) return null;
  const name = (badge: Badge | null) => (badge
    ? <BadgePill badge={badge} compact />
    : <span className="text-[11px] text-[var(--text-dim)]">Nothing marked</span>);
  return (
    <section className="space-y-1.5">
      <h4 className={LOVM_HEADING}>{title} ({changes.length})</h4>
      <ul className="space-y-2">
        {changes.map((change, index) => (
          <li key={`${change.sentence}:${index}`} className="space-y-1 rounded-md border border-[var(--border-main)] bg-[var(--bg-app)] p-2">
            <div className="flex flex-wrap items-center gap-1.5 text-[var(--text-muted)]">
              {name(change.before)} <span aria-label="became" className="text-[var(--text-dim)]">→</span> {name(change.after)}
            </div>
            <button
              type="button"
              disabled={!change.span}
              title={change.span ? "Go to this sentence" : "No longer in the draft"}
              onClick={() => change.span && assistant.goTo(change.span)}
              className="line-clamp-2 w-full border-l-2 border-[var(--border-strong)] pl-2 text-left text-[11px] leading-snug text-[var(--text-muted)] transition-colors enabled:hover:border-[var(--accent-blue)] enabled:hover:text-[var(--text-main)] disabled:line-through"
            >
              {change.text}
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** Versions of the draft the writer kept, and what changed for the reader
 *  between one of them and the text as it is. */
export default function LovmDrafts({ assistant }: { assistant: LovmAssistant }) {
  const { session, snapshot } = assistant;
  const { drafts, comparison } = snapshot;
  const [naming, setNaming] = useState(false);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<{ title: string; detail: string } | null>(null);

  const run = async (what: string, title: string, action: () => Promise<void>) => {
    setBusy(what);
    setError(null);
    try {
      await action();
    } catch (cause) {
      console.error(`LOVM: ${title}:`, cause);
      setError({ title, detail: errorMessage(cause) });
    } finally {
      setBusy(null);
    }
  };

  const same = comparison
    && comparison.appeared.length + comparison.cleared.length + comparison.changed.length === 0;

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-2">
        <h3 className={LOVM_HEADING}>Saved versions</h3>
        <button
          type="button"
          disabled={busy !== null || snapshot.status !== "open"}
          onClick={() => setNaming(true)}
          className={LOVM_PRIMARY}
        >
          <Bookmark size={11} aria-hidden="true" />
          Save this version…
        </button>
      </div>
      {error && <PaneError {...error} onDismiss={() => setError(null)} />}
      {drafts.length === 0
        ? (
          <p className="rounded-lg border border-dashed border-[var(--border-main)] bg-[var(--bg-app)]/50 p-3.5 text-xs leading-relaxed text-[var(--text-muted)]">
            Save the draft as it is now, and compare later to see which marks your edits cleared and which they added.
          </p>
        )
        : (
          <ul className="space-y-2">
            {drafts.map((draft) => {
              const comparing = comparison?.draft.id === draft.id;
              return (
                <li
                  key={draft.id}
                  className={`rounded-lg border p-3 transition-colors ${
                    comparing
                      ? "border-[var(--accent-blue)]/60 bg-[var(--accent-blue-muted)]/20"
                      : "border-[var(--border-main)] bg-[var(--bg-app)]"
                  }`}
                >
                  <p className="break-words text-xs font-semibold text-[var(--text-main)]">{draft.name}</p>
                  <p className="mt-0.5 text-[11px] text-[var(--text-dim)]">{savedAt(draft.saved_at)}</p>
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    <button
                      type="button"
                      disabled={busy !== null}
                      aria-label={`Compare with ${draft.name}`}
                      onClick={() => void run(`compare:${draft.id}`, "Could not compare the versions", () => session.compareDraft(draft.id))}
                      className={LOVM_BUTTON}
                    >
                      {busy === `compare:${draft.id}` ? "Comparing…" : comparing ? "Re-compare" : "Compare"}
                    </button>
                    {deleting === draft.id
                      ? (
                        <>
                          <button
                            type="button"
                            disabled={busy !== null}
                            onClick={() => void run(`delete:${draft.id}`, "Could not delete the version", () => session.deleteDraft(draft.id))
                              .then(() => setDeleting(null))}
                            className={`${LOVM_BUTTON} border-[var(--accent-red-border)] text-[var(--accent-red)]`}
                          >
                            Delete for good
                          </button>
                          <button type="button" onClick={() => setDeleting(null)} className={LOVM_BUTTON}>Keep</button>
                        </>
                      )
                      : (
                        <button
                          type="button"
                          disabled={busy !== null}
                          aria-label={`Delete ${draft.name}`}
                          onClick={() => setDeleting(draft.id)}
                          className={LOVM_BUTTON}
                        >
                          Delete…
                        </button>
                      )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}

      {comparison && (
        <section aria-label="Comparison" className="space-y-3 border-t border-[var(--border-main)] pt-3">
          <div className="flex items-baseline justify-between gap-2">
            <h3 className="text-xs font-semibold text-[var(--text-main)]">Since “{comparison.draft.name}”</h3>
            <button
              type="button"
              onClick={() => session.clearComparison()}
              className={`shrink-0 text-[11px] font-medium ${LOVM_LINK}`}
            >
              Close
            </button>
          </div>
          {same
            ? <p className="rounded-md bg-[var(--bg-app)] p-2.5 text-xs text-[var(--text-muted)]">The same marks as then.</p>
            : (
              <div className="flex flex-wrap gap-1.5 text-[10px] font-medium">
                {comparison.appeared.length > 0 && (
                  <span className="rounded-full bg-[var(--accent-red-muted)] px-2 py-0.5 text-[var(--accent-red)]">
                    +{comparison.appeared.length} appeared
                  </span>
                )}
                {comparison.cleared.length > 0 && (
                  <span className="rounded-full bg-[var(--accent-green-muted)] px-2 py-0.5 text-[var(--accent-green)]">
                    −{comparison.cleared.length} cleared
                  </span>
                )}
                {comparison.changed.length > 0 && (
                  <span className="rounded-full bg-[var(--accent-amber-muted)] px-2 py-0.5 text-[var(--accent-amber)]">
                    ~{comparison.changed.length} changed
                  </span>
                )}
              </div>
            )}
          <Changes title="Appeared" changes={comparison.appeared} assistant={assistant} />
          <Changes title="Cleared" changes={comparison.cleared} assistant={assistant} />
          <Changes title="Changed" changes={comparison.changed} assistant={assistant} />
        </section>
      )}

      <TextInputDialog
        open={naming}
        title="Save this version"
        label="Name"
        initialValue={`Version ${drafts.length + 1}`}
        confirmLabel="Save"
        busy={busy === "save"}
        onCancel={() => setNaming(false)}
        onSubmit={(name) => void run("save", "Could not save the version", () => session.saveDraft(name))
          .then(() => setNaming(false))}
      />
    </div>
  );
}
