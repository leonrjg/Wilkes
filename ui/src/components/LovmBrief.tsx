import { useState } from "react";
import type { Brief } from "../lib/lovm";
import { errorMessage, type LovmSession } from "../lib/lovm/session";
import { PaneError } from "./PaneError";

const FIELD = "w-full rounded border border-[var(--border-main)] bg-[var(--bg-app)] px-2 py-1 text-[var(--text-main)] focus:border-[var(--accent-blue)] focus:outline-none";

const entries = (text: string, separator: RegExp) =>
  text.split(separator).map((entry) => entry.trim()).filter(Boolean);

/** What the writer says the draft is for. Signals are read against it. */
export default function LovmBrief({ session, brief }: { session: LovmSession; brief: Brief }) {
  const [fields, setFields] = useState(() => ({
    thesis: brief.thesis,
    audience: brief.audience,
    tone: brief.tone,
    outline: brief.outline.join("\n"),
    notes: brief.notes.join("\n\n"),
  }));
  const [state, setState] = useState<"edited" | "saving" | "saved" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const field = (name: keyof typeof fields) => ({
    value: fields[name],
    onChange: (event: { target: { value: string } }) => {
      const { value } = event.target;
      setFields((current) => ({ ...current, [name]: value }));
      setState("edited");
    },
    className: FIELD,
  });

  const save = async () => {
    setState("saving");
    setError(null);
    try {
      await session.setBrief({
        thesis: fields.thesis.trim(),
        audience: fields.audience.trim(),
        tone: fields.tone.trim(),
        outline: entries(fields.outline, /\n/),
        // A note can run over several lines, so a blank one parts them.
        notes: entries(fields.notes, /\n\s*\n/),
      });
      setState((current) => (current === "saving" ? "saved" : current));
    } catch (cause) {
      console.error("LOVM could not save the brief:", cause);
      setState("edited");
      setError(errorMessage(cause));
    }
  };

  return (
    <form
      className="space-y-2.5"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <p className="text-[var(--text-muted)]">The reader never sees this. It is what the draft is held against.</p>
      <label className="block space-y-1">
        <span className="text-[var(--text-muted)]">Thesis, in a sentence</span>
        <textarea rows={2} {...field("thesis")} />
      </label>
      <label className="block space-y-1">
        <span className="text-[var(--text-muted)]">Who it is for</span>
        <input type="text" {...field("audience")} />
      </label>
      <label className="block space-y-1">
        <span className="text-[var(--text-muted)]">Tone</span>
        <input type="text" {...field("tone")} />
      </label>
      <label className="block space-y-1">
        <span className="text-[var(--text-muted)]">Outline, one point per line (optional)</span>
        <textarea rows={4} {...field("outline")} />
      </label>
      <label className="block space-y-1">
        <span className="text-[var(--text-muted)]">Source notes, with a blank line between them (optional)</span>
        <textarea rows={5} {...field("notes")} />
      </label>
      <div className="flex items-center gap-2">
        <button
          type="submit"
          disabled={state !== "edited"}
          className="rounded bg-[var(--accent-blue)] px-2.5 py-1 font-medium text-white hover:bg-[var(--accent-blue-hover)] disabled:opacity-50"
        >
          {state === "saving" ? "Saving…" : "Save brief"}
        </button>
        {state === "saved" && <span role="status" className="text-[var(--text-muted)]">Saved</span>}
      </div>
      {error && <PaneError title="Could not save the brief" detail={error} />}
    </form>
  );
}
