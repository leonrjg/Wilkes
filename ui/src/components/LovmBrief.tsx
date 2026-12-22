import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Brief } from "../lib/lovm";
import { errorMessage, type LovmSession } from "../lib/lovm/session";
import { LOVM_FIELD, LOVM_HEADING } from "./LovmShared";
import { PaneError } from "./PaneError";

/** How long after the last keystroke the brief is saved. Each save has the
 *  draft read against it again. */
const SAVE_AFTER_MS = 900;

const entries = (text: string, separator: RegExp) =>
  text.split(separator).map((entry) => entry.trim()).filter(Boolean);

const fieldsOf = (brief: Brief) => ({
  thesis: brief.thesis,
  audience: brief.audience,
  outline: brief.outline.join("\n"),
  notes: brief.notes.join("\n\n"),
  terms: brief.terms.join("\n"),
});
type Fields = ReturnType<typeof fieldsOf>;

const briefOf = (fields: Fields): Brief => ({
  thesis: fields.thesis.trim(),
  audience: fields.audience.trim(),
  outline: entries(fields.outline, /\n/),
  // A note can run over several lines, so a blank one parts them.
  notes: entries(fields.notes, /\n\s*\n/),
  terms: entries(fields.terms, /\n/),
});

/** What the writer says the draft is for. Kept as it is typed, so that looking
 *  at the marks and coming back loses nothing. */
export default function LovmBrief({ session, brief }: { session: LovmSession; brief: Brief }) {
  const [fields, setFields] = useState(() => fieldsOf(brief));
  const [state, setState] = useState<"edited" | "saving" | "saved" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const unsaved = useRef<Fields | null>(null);

  const save = () => {
    const edited = unsaved.current;
    if (!edited) return;
    unsaved.current = null;
    setState("saving");
    setError(null);
    session.setBrief(briefOf(edited)).then(
      () => setState((current) => (current === "saving" ? "saved" : current)),
      (cause) => {
        console.error("LOVM could not save the brief:", cause);
        // Still to be saved, unless something newer is.
        unsaved.current ??= edited;
        setState("edited");
        setError(errorMessage(cause));
      },
    );
  };
  const latest = useRef(save);
  latest.current = save;

  useEffect(() => {
    if (!unsaved.current) return;
    const timer = window.setTimeout(() => latest.current(), SAVE_AFTER_MS);
    return () => window.clearTimeout(timer);
  }, [fields]);
  // Leaving the tab before then. In the layout phase, while the session that
  // takes it is still open.
  useLayoutEffect(() => () => latest.current(), []);

  const field = (name: keyof Fields) => ({
    value: fields[name],
    onChange: (event: { target: { value: string } }) => {
      const next = { ...fields, [name]: event.target.value };
      unsaved.current = next;
      setFields(next);
      setState("edited");
    },
    className: LOVM_FIELD,
  });

  const outlineCount = entries(fields.outline, /\n/).length;
  const notesCount = entries(fields.notes, /\n\s*\n/).length;
  const termsCount = entries(fields.terms, /\n/).length;

  return (
    <div className="space-y-4">
      <section className="space-y-4">
        <div className="flex items-center justify-between gap-2">
          <h3 className={LOVM_HEADING}>Read against</h3>
          <span
            role="status"
            className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
              state === "saved"
                ? "bg-[var(--accent-green-muted)] text-[var(--accent-green)]"
                : state === null || error
                  ? "text-transparent"
                  : "bg-[var(--bg-active)] text-[var(--text-muted)]"
            }`}
          >
            {state === "saved" ? "Saved" : state === null || error ? "" : "Saving…"}
          </span>
        </div>
        <label className="block space-y-1.5">
          <span className="block text-xs font-medium text-[var(--text-main)]">Thesis, in a sentence</span>
          <textarea rows={3} placeholder="What the piece ultimately argues…" {...field("thesis")} />
          <span className="block text-[11px] leading-snug text-[var(--text-dim)]">
            The reader never sees it. Whether they could have stated it is what is measured.
          </span>
        </label>
        <label className="block space-y-1.5">
          <span className="block text-xs font-medium text-[var(--text-main)]">Who it is for</span>
          <input type="text" placeholder="e.g. Practising clinicians, first-year students…" {...field("audience")} />
          <span className="block text-[11px] leading-snug text-[var(--text-dim)]">
            Shown beside who the text reads as written for. Say what they know, to have terms checked for them.
          </span>
        </label>
        <label className="block space-y-1.5">
          <span className="flex items-baseline justify-between gap-2">
            <span className="text-xs font-medium text-[var(--text-main)]">Outline</span>
            {outlineCount > 0 && (
              <span className="text-[10px] tabular-nums text-[var(--text-dim)]">
                {outlineCount} {outlineCount === 1 ? "point" : "points"}
              </span>
            )}
          </span>
          <textarea rows={4} placeholder="One point per line" {...field("outline")} />
          <span className="block text-[11px] leading-snug text-[var(--text-dim)]">
            To find outline points the draft does not cover yet. Needs a decision model.
          </span>
        </label>
        <label className="block space-y-1.5">
          <span className="flex items-baseline justify-between gap-2">
            <span className="text-xs font-medium text-[var(--text-main)]">Source notes</span>
            {notesCount > 0 && (
              <span className="text-[10px] tabular-nums text-[var(--text-dim)]">
                {notesCount} {notesCount === 1 ? "note" : "notes"}
              </span>
            )}
          </span>
          <textarea rows={4} placeholder="One note, then a blank line, then the next" {...field("notes")} />
          <span className="block text-[11px] leading-snug text-[var(--text-dim)]">
            To find notes the draft never uses. Needs an embedding model.
          </span>
        </label>
        <label className="block space-y-1.5">
          <span className="flex items-baseline justify-between gap-2">
            <span className="text-xs font-medium text-[var(--text-main)]">Terms to explain</span>
            {termsCount > 0 && (
              <span className="text-[10px] tabular-nums text-[var(--text-dim)]">
                {termsCount} {termsCount === 1 ? "term" : "terms"}
              </span>
            )}
          </span>
          <textarea rows={3} placeholder="One term per line" {...field("terms")} />
          <span className="block text-[11px] leading-snug text-[var(--text-dim)]">
            To find terms the draft does not explain to them. Needs a decision model.
          </span>
        </label>
      </section>
      {error && <PaneError title="Could not save the brief" detail={error} action={{ label: "Try again", onClick: save }} />}
    </div>
  );
}
