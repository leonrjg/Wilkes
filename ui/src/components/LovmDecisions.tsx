import { useEffect, useRef, useState } from "react";
import { Plus, X } from "react-feather";
import type { Decision, DecisionAbout, DecisionAnswer, DecisionQuestion, ListedDecision, TriedDecision } from "../lib/lovm";
import { DECISION_ABOUT } from "../lib/lovm/labels";
import { errorMessage } from "../lib/lovm/session";
import type { SearchApi } from "../services/api";
import { fileName } from "./DocumentEntryRow";
import { Answers } from "./LovmMark";
import { LOVM_BUTTON, LOVM_FIELD, LOVM_LINK, LOVM_PRIMARY } from "./LovmShared";
import { PaneError } from "./PaneError";

/** As `MAX_ANSWERS` and `MAX_QUESTIONS` in `crates/core/src/lovm/decisions.rs`,
 *  which refuses more. */
const MAX_ANSWERS = 8;
const MAX_QUESTIONS = 2;

const answer = (name = "", marks = false): DecisionAnswer => ({ name, meaning: "", marks });
const question = (): DecisionQuestion => ({ ask: "", answers: [answer("Yes", true), answer("No")] });
const blank = (): Decision =>
  ({ id: crypto.randomUUID(), name: "", about: "sentence", note: false, enabled: true, questions: [question()] });

const replaced = <T,>(items: T[], index: number, item: T): T[] => items.map((held, at) => (at === index ? item : held));
const without = <T,>(items: T[], index: number): T[] => items.filter((_, at) => at !== index);

/** The questions a draft is put to: which are in use, and changing, adding and
 *  trying one. */
export default function LovmDecisions({ api, own, revision, draft, onChange }: {
  api: SearchApi;
  /** The writer's own, and those Wilkes comes with that were changed. */
  own: Decision[];
  /** Changes when what is shown has to be read again; null while hidden. */
  revision: string | null;
  /** An open draft to try one on, while there is a model to try it with. */
  draft: string | null;
  onChange(own: Decision[]): Promise<void>;
}) {
  const [listed, setListed] = useState<ListedDecision[]>([]);
  const [editing, setEditing] = useState<Decision | null>(null);
  const [error, setError] = useState<string | null>(null);
  const saved = JSON.stringify(own);

  const fail = (cause: unknown) => {
    console.error("LOVM decisions:", cause);
    setError(errorMessage(cause));
  };

  useEffect(() => {
    if (revision === null) return;
    let current = true;
    api.lovmDecisions().then(
      (answered) => current && setListed(answered),
      (cause) => current && fail(cause),
    );
    return () => {
      current = false;
    };
  }, [api, revision, saved]);

  const keep = async (decision: Decision) => {
    setError(null);
    const others = own.filter(({ id }) => id !== decision.id);
    await onChange([...others, decision]);
  };
  /** Back to how it came, or gone when it is the writer's own. */
  const drop = (id: string) => {
    setError(null);
    onChange(own.filter((decision) => decision.id !== id)).catch(fail);
  };
  const isNew = editing !== null && listed.every(({ decision }) => decision.id !== editing.id);
  const editor = editing && (
    <Editor
      key={editing.id}
      api={api}
      decision={editing}
      draft={draft}
      onCancel={() => setEditing(null)}
      onSave={async (decision) => {
        await keep(decision);
        setEditing(null);
      }}
    />
  );

  return (
    <section aria-label="What it decides" className="mt-3 flex flex-col gap-2 border-t border-[var(--border-main)] pt-3">
      <h4 className="px-1 text-xs text-[var(--text-main)]">What it decides</h4>
      <ul className="space-y-1">
        {listed.map(({ decision, shipped }) => (
          <li key={decision.id} className="rounded px-1 py-1 text-xs">
            {editing?.id === decision.id ? editor : (
              <div className="flex items-start gap-2.5">
                <input
                  type="checkbox"
                  aria-label={decision.name}
                  checked={decision.enabled}
                  onChange={(event) => keep({ ...decision, enabled: event.target.checked }).catch(fail)}
                  className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-[var(--accent-blue)]"
                />
                <div className="min-w-0 flex-1">
                  <p className="text-[var(--text-main)]">{decision.name}</p>
                  <p className="text-[10px] text-[var(--text-dim)] [overflow-wrap:anywhere]">
                    {DECISION_ABOUT[decision.about].label}. {decision.questions.map(({ ask }) => ask).join(" ")}
                  </p>
                </div>
                <span className="flex shrink-0 gap-2 text-[10px]">
                  <button type="button" aria-label={`Edit ${decision.name}`} onClick={() => setEditing(decision)} className={LOVM_LINK}>
                    Edit
                  </button>
                  {shipped === null
                    ? (
                      <button type="button" aria-label={`Delete ${decision.name}`} onClick={() => drop(decision.id)} className={LOVM_LINK}>
                        Delete
                      </button>
                    )
                    : JSON.stringify({ ...shipped, enabled: decision.enabled }) !== JSON.stringify(decision) && (
                      <button type="button" aria-label={`Reset ${decision.name}`} onClick={() => drop(decision.id)} className={LOVM_LINK}>
                        Reset
                      </button>
                    )}
                </span>
              </div>
            )}
          </li>
        ))}
      </ul>
      {isNew && editor}
      {editing === null && (
        <button type="button" onClick={() => setEditing(blank())} className={`${LOVM_BUTTON} inline-flex items-center gap-1 self-start text-xs`}>
          <Plus size={11} aria-hidden="true" /> New decision
        </button>
      )}
      {error && <PaneError title="Could not change the decisions" detail={error} onDismiss={() => setError(null)} />}
    </section>
  );
}

function Editor({ api, decision, draft, onCancel, onSave }: {
  api: SearchApi;
  decision: Decision;
  draft: string | null;
  onCancel(): void;
  onSave(decision: Decision): Promise<void>;
}) {
  const [edited, setEdited] = useState(decision);
  const [tried, setTried] = useState<TriedDecision[] | null>(null);
  const [busy, setBusy] = useState<"trying" | "saving" | null>(null);
  const [error, setError] = useState<{ title: string; detail: string } | null>(null);
  // Of the try under way: an edit, or leaving, makes its answer stale.
  const trying = useRef(0);

  const stop = () => {
    trying.current += 1;
    setBusy(null);
    api.lovmCancelTry().catch((cause) => console.error("LOVM could not stop trying a decision:", cause));
  };
  const latest = useRef({ busy, stop });
  latest.current = { busy, stop };
  useEffect(() => () => {
    if (latest.current.busy === "trying") latest.current.stop();
  }, []);

  const change = (patch: Partial<Decision>) => {
    if (busy === "trying") stop();
    setTried(null);
    setError(null);
    setEdited((held) => ({ ...held, ...patch }));
  };
  const changeQuestion = (index: number, patch: Partial<DecisionQuestion>) =>
    change({ questions: replaced(edited.questions, index, { ...edited.questions[index], ...patch }) });

  const attempt = async (doing: "trying" | "saving", title: string, work: () => Promise<void>) => {
    const own = ++trying.current;
    setBusy(doing);
    setError(null);
    try {
      await work();
    } catch (cause) {
      if (trying.current !== own) return;
      console.error(`LOVM: ${title}:`, cause);
      setError({ title, detail: errorMessage(cause) });
    }
    if (trying.current === own) setBusy(null);
  };
  const tryIt = () => attempt("trying", "Could not try it", async () => {
    const own = trying.current;
    const answered = await api.lovmTryDecision(draft!, edited);
    if (trying.current === own) setTried(answered);
  });
  const save = () => attempt("saving", "Could not save it", async () => {
    await api.lovmCheckDecision(edited);
    await onSave(edited);
  });

  return (
    <form
      aria-label={decision.name ? `Edit ${decision.name}` : "New decision"}
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
      className="space-y-2.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-app)] p-2.5 text-[11px]"
    >
      <label className="block space-y-1">
        <span className="text-[var(--text-main)]">{edited.note ? "Name of the note" : "Name of the mark"}</span>
        <input type="text" value={edited.name} onChange={(event) => change({ name: event.target.value })} className={LOVM_FIELD} />
      </label>
      <label className="block space-y-1">
        <span className="text-[var(--text-main)]">Asked about</span>
        <select
          value={edited.about}
          onChange={(event) => change({ about: event.target.value as DecisionAbout })}
          className={LOVM_FIELD}
        >
          {Object.entries(DECISION_ABOUT).map(([about, { label }]) => <option key={about} value={about}>{label}</option>)}
        </select>
        <span className="block text-[10px] text-[var(--text-dim)]">{DECISION_ABOUT[edited.about].hint}</span>
      </label>
      <label className="flex items-start gap-1.5">
        <input
          type="checkbox"
          aria-label="Only a note"
          checked={edited.note}
          onChange={(event) => change({ note: event.target.checked })}
          className="mt-0.5 accent-[var(--accent-blue)]"
        />
        <span>
          <span className="text-[var(--text-main)]">Only a note</span>
          <span className="block text-[10px] text-[var(--text-dim)]">Listed in the review, with no mark in the text: for what is good to know and needs no fixing.</span>
        </span>
      </label>
      {edited.questions.map((asked, index) => (
        <QuestionFields
          key={index}
          number={edited.questions.length > 1 ? index + 1 : null}
          question={asked}
          onChange={(patch) => changeQuestion(index, patch)}
          onRemove={edited.questions.length > 1 ? () => change({ questions: without(edited.questions, index) }) : null}
        />
      ))}
      {edited.questions.length < MAX_QUESTIONS && (
        <div>
          <button type="button" onClick={() => change({ questions: [...edited.questions, question()] })} className={LOVM_LINK}>
            Add a second question
          </button>
          <p className="text-[10px] text-[var(--text-dim)]">
            Ask one thing at a time: “states a fact” and “names no source” work better as two questions. A mark takes both.
          </p>
        </div>
      )}
      <p className="text-[10px] text-[var(--text-dim)]">
        {"{thesis}"} and {"{audience}"} stand for what the draft&apos;s brief says. {"{subject}"} stands for what is asked about, which
        otherwise follows the question.
      </p>
      {error && <PaneError title={error.title} detail={error.detail} onDismiss={() => setError(null)} />}
      {tried && <Tried tried={tried} />}
      <div className="flex flex-wrap items-center gap-1.5">
        <button type="submit" disabled={busy !== null} className={LOVM_PRIMARY}>Save</button>
        {busy === "trying"
          ? <button type="button" onClick={stop} className={LOVM_BUTTON}>Stop trying</button>
          : (
            <button type="button" disabled={draft === null || busy !== null} onClick={() => void tryIt()} className={LOVM_BUTTON}>
              {draft === null ? "Try it" : `Try it on ${fileName(draft)}`}
            </button>
          )}
        <button type="button" onClick={onCancel} className={LOVM_BUTTON}>Cancel</button>
        {draft === null && (
          <span className="text-[10px] text-[var(--text-dim)]">To try it, have a decision model ready and a draft open.</span>
        )}
      </div>
    </form>
  );
}

function QuestionFields({ number, question: asked, onChange, onRemove }: {
  /** Which of two it is. */
  number: number | null;
  question: DecisionQuestion;
  onChange(patch: Partial<DecisionQuestion>): void;
  onRemove: (() => void) | null;
}) {
  const label = number === null ? "Question" : `Question ${number}`;
  const change = (index: number, patch: Partial<DecisionAnswer>) =>
    onChange({ answers: replaced(asked.answers, index, { ...asked.answers[index], ...patch }) });
  return (
    <fieldset className="space-y-1.5 border-l-2 border-[var(--border-strong)] pl-2">
      <div className="flex items-baseline justify-between">
        <legend className="text-[var(--text-main)]">{label}</legend>
        {onRemove && (
          <button type="button" aria-label={`Remove ${label.toLowerCase()}`} onClick={onRemove} className={LOVM_LINK}>Remove</button>
        )}
      </div>
      <textarea
        rows={2}
        aria-label={label}
        value={asked.ask}
        onChange={(event) => onChange({ ask: event.target.value })}
        className={LOVM_FIELD}
      />
      <div role="group" aria-label={`Answers to ${label.toLowerCase()}`} className="space-y-1">
        {asked.answers.map((given, index) => (
          <div key={index} className="flex items-center gap-1.5">
            <input
              type="text"
              aria-label={`Answer ${index + 1}`}
              placeholder="Answer"
              value={given.name}
              onChange={(event) => change(index, { name: event.target.value })}
              className={`${LOVM_FIELD} !w-24 shrink-0`}
            />
            <input
              type="text"
              aria-label={`What answer ${index + 1} means`}
              placeholder="What it means (optional)"
              value={given.meaning}
              onChange={(event) => change(index, { meaning: event.target.value })}
              className={`${LOVM_FIELD} min-w-0`}
            />
            <label className="flex shrink-0 items-center gap-1 text-[10px] text-[var(--text-muted)]">
              <input
                type="checkbox"
                checked={given.marks}
                onChange={(event) => change(index, { marks: event.target.checked })}
                className="accent-[var(--accent-blue)]"
              />
              Marks
            </label>
            <button
              type="button"
              aria-label={`Remove answer ${index + 1}`}
              disabled={asked.answers.length <= 2}
              onClick={() => onChange({ answers: without(asked.answers, index) })}
              className="shrink-0 text-[var(--text-dim)] hover:text-[var(--text-main)] disabled:opacity-30"
            >
              <X size={11} />
            </button>
          </div>
        ))}
      </div>
      {asked.answers.length < MAX_ANSWERS && (
        <button type="button" onClick={() => onChange({ answers: [...asked.answers, answer()] })} className={LOVM_LINK}>Add an answer</button>
      )}
    </fieldset>
  );
}

/** What it came to, the ones that would be marked first. */
function Tried({ tried }: { tried: TriedDecision[] }) {
  const marked = tried.filter(({ decided }) => decided.marks).length;
  const sorted = [...tried].sort((a, b) => Number(b.decided.marks) - Number(a.decided.marks));
  return (
    <section aria-label="Tried" className="space-y-1">
      <p role="status" className="text-[var(--text-main)]">Would mark {marked} of the first {tried.length} it looked at.</p>
      <ol className="max-h-64 space-y-2 overflow-y-auto">
        {sorted.map(({ text, decided }, index) => (
          <li
            key={index}
            className={`space-y-1 border-l-2 pl-2 ${decided.marks ? "border-[var(--accent-amber)]" : "border-[var(--border-main)]"}`}
          >
            <p className={`line-clamp-3 ${decided.marks ? "text-[var(--text-main)]" : "text-[var(--text-dim)]"}`}>
              {text ?? "The whole draft"}
            </p>
            <Answers answered={decided.answered} page={decided.page} />
          </li>
        ))}
      </ol>
    </section>
  );
}
