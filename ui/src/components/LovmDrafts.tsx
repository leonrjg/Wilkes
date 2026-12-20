import { useState } from "react";
import type { Badge, VerdictChange } from "../lib/lovm";
import type { LovmAssistant } from "../hooks/useLovm";
import { errorMessage } from "../lib/lovm/session";
import { BadgeName, LOVM_BUTTON, LOVM_HEADING } from "./LovmSentence";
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
  const name = (badge: Badge | null) => (badge ? <BadgeName badge={badge} /> : <span>Nothing marked</span>);
  return (
    <section className="space-y-1">
      <h4 className={LOVM_HEADING}>{title} ({changes.length})</h4>
      <ul className="space-y-1.5">
        {changes.map((change, index) => (
          <li key={`${change.sentence}:${index}`} className="space-y-1">
            <div className="flex flex-wrap items-center gap-1.5 text-[var(--text-muted)]">
              {name(change.before)} <span aria-label="became">→</span> {name(change.after)}
            </div>
            <button
              type="button"
              disabled={!change.span}
              title={change.span ? "Go to this sentence" : "No longer in the draft"}
              onClick={() => change.span && assistant.goTo(change.span)}
              className="line-clamp-2 w-full border-l-2 border-[var(--border-strong)] pl-2 text-left text-[var(--text-muted)] enabled:hover:text-[var(--text-main)] disabled:line-through"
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
    <div className="space-y-3">
      <button
        type="button"
        disabled={busy !== null || snapshot.status !== "open"}
        onClick={() => setNaming(true)}
        className={LOVM_BUTTON}
      >
        Save this version…
      </button>
      {error && <PaneError {...error} onDismiss={() => setError(null)} />}
      {drafts.length === 0
        ? <p className="text-[var(--text-muted)]">Save a version to see later what your edits changed for the reader.</p>
        : (
          <ul className="space-y-1.5">
            {drafts.map((draft) => (
              <li key={draft.id} className="rounded border border-[var(--border-main)] p-2">
                <p className="break-words font-medium text-[var(--text-main)]">{draft.name}</p>
                <p className="text-[10px] text-[var(--text-dim)]">{savedAt(draft.saved_at)}</p>
                <div className="mt-1 flex flex-wrap gap-1.5">
                  <button
                    type="button"
                    disabled={busy !== null}
                    aria-label={`Compare with ${draft.name}`}
                    onClick={() => void run(`compare:${draft.id}`, "Could not compare the drafts", () => session.compareDraft(draft.id))}
                    className={LOVM_BUTTON}
                  >
                    {busy === `compare:${draft.id}` ? "Comparing…" : "Compare"}
                  </button>
                  {deleting === draft.id
                    ? (
                      <>
                        <button
                          type="button"
                          disabled={busy !== null}
                          onClick={() => void run(`delete:${draft.id}`, "Could not delete the draft", () => session.deleteDraft(draft.id))
                            .then(() => setDeleting(null))}
                          className={`${LOVM_BUTTON} text-[var(--accent-red)]`}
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
            ))}
          </ul>
        )}

      {comparison && (
        <section aria-label="Comparison" className="space-y-2 border-t border-[var(--border-main)] pt-2">
          <div className="flex items-baseline justify-between gap-2">
            <h3 className="font-medium text-[var(--text-main)]">Since “{comparison.draft.name}”</h3>
            <button
              type="button"
              onClick={() => session.clearComparison()}
              className="shrink-0 text-[var(--accent-blue)] hover:underline"
            >
              Close
            </button>
          </div>
          {same && <p className="text-[var(--text-muted)]">The same badges as then.</p>}
          <Changes title="Appeared" changes={comparison.appeared} assistant={assistant} />
          <Changes title="Cleared" changes={comparison.cleared} assistant={assistant} />
          <Changes title="Changed" changes={comparison.changed} assistant={assistant} />
        </section>
      )}

      <TextInputDialog
        open={naming}
        title="Save this version"
        label="Name"
        initialValue={`Draft ${drafts.length + 1}`}
        confirmLabel="Save"
        busy={busy === "save"}
        onCancel={() => setNaming(false)}
        onSubmit={(name) => void run("save", "Could not save the draft", () => session.saveDraft(name))
          .then(() => setNaming(false))}
      />
    </div>
  );
}
