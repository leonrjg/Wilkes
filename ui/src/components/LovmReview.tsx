import { useState } from "react";
import type { ReaderState, SignalStatus, TextSpan } from "../lib/lovm";
import type { LovmAssistant } from "../hooks/useLovm";
import { BADGES } from "../lib/lovm/labels";
import { errorMessage } from "../lib/lovm/session";
import LovmSentence, { BadgeName, LOVM_BUTTON, LOVM_HEADING, Passage } from "./LovmSentence";
import { PaneError } from "./PaneError";

/** What a paragraph changed in what the reader holds, in words. */
export function stateChanges(before: ReaderState | null, after: ReaderState): string[] {
  const changes: string[] = [];
  if (after.thesis !== null && before?.thesis != null) {
    const [from, to] = [before.thesis, after.thesis].map((share) => Math.round(share * 100));
    if (from !== to) changes.push(`Could state your thesis: ${from}% to ${to}%`);
  }
  const overlaps = (a: TextSpan, b: TextSpan) => a.start < b.end && a.end > b.start;
  const count = (change: string, spans: TextSpan[], others: TextSpan[], one: string, many: string) => {
    const fresh = spans.filter((span) => !others.some((other) => overlaps(span, other))).length;
    if (fresh > 0) changes.push(`${change} ${fresh} ${fresh === 1 ? one : many}`);
  };
  const earlier: Pick<ReaderState, "open_promises" | "unresolved" | "unknown_terms" | "audience"> =
    before ?? { open_promises: [], unresolved: [], unknown_terms: [], audience: null };
  count("Waiting for", after.open_promises, earlier.open_promises, "more promise", "more promises");
  count("Got", earlier.open_promises, after.open_promises, "promise delivered", "promises delivered");
  count("Unsure of", after.unresolved, earlier.unresolved, "more reference", "more references");
  count("Worked out", earlier.unresolved, after.unresolved, "reference", "references");
  const terms = after.unknown_terms.filter((term) => !earlier.unknown_terms.includes(term));
  if (terms.length > 0) changes.push(`Met without knowing: ${terms.join(", ")}`);
  if (after.audience && after.audience !== earlier.audience) changes.push(`Reads as written for: ${after.audience}`);
  return changes;
}

/** The walkthrough: the marked sentences in order, each with what its
 *  paragraph did to the reader and everything there is to say about it. Where
 *  it stands is where the caret is, so moving in the text moves it too. */
export default function LovmReview({ assistant, signals, readOnly }: {
  assistant: LovmAssistant;
  signals: ReadonlyMap<string, SignalStatus>;
  readOnly: boolean;
}) {
  const { session, snapshot, verdicts, current } = assistant;
  const [error, setError] = useState<string | null>(null);
  const { analysis } = snapshot;
  if (!analysis) return <p className="text-[var(--text-dim)]">Reading…</p>;

  const at = verdicts.findIndex((verdict) => verdict.sentence === current?.id);
  const index = analysis.states.findIndex((state) => state.paragraph === current?.paragraph);
  const changes = index < 0 ? [] : stateChanges(analysis.states[index - 1] ?? null, analysis.states[index]);
  const spans = new Map(analysis.sentences.map((sentence) => [sentence.id, sentence.span]));
  const dismissed = analysis.verdicts.filter((verdict) => verdict.dismissed);

  return (
    <div className="space-y-3">
      {verdicts.length === 0
        ? <p className="text-[var(--text-muted)]">Nothing in the draft is marked.</p>
        : (
          <div className="flex items-center gap-1.5">
            {at < 0
              ? (
                <button type="button" onClick={() => assistant.goToSentence(verdicts[0].sentence)} className={LOVM_BUTTON}>
                  Start
                </button>
              )
              : (
                <>
                  <button type="button" disabled={at === 0} onClick={() => assistant.step(-1)} className={LOVM_BUTTON}>
                    Previous
                  </button>
                  <button
                    type="button"
                    disabled={at === verdicts.length - 1}
                    onClick={() => assistant.step(1)}
                    className={LOVM_BUTTON}
                  >
                    Next
                  </button>
                </>
              )}
            <span role="status" className="text-[var(--text-muted)]">
              {at < 0 ? `${verdicts.length} to go through` : `${at + 1} of ${verdicts.length}`}
            </span>
          </div>
        )}

      {at >= 0 && (
        <>
          {changes.length > 0 && (
            <section className="space-y-1">
              <h3 className={LOVM_HEADING}>By the end of this paragraph</h3>
              <ul className="space-y-0.5 text-[var(--text-main)]">
                {changes.map((change) => <li key={change}>{change}</li>)}
              </ul>
            </section>
          )}
          <LovmSentence assistant={assistant} signals={signals} readOnly={readOnly} />
        </>
      )}

      {verdicts.length > 0 && (
        <section className="space-y-1">
          <h3 className={LOVM_HEADING}>All marked sentences</h3>
          <ol className="space-y-1.5">
            {verdicts.map((verdict) => (
              <li key={verdict.sentence} aria-current={verdict.sentence === current?.id ? "step" : undefined}>
                <BadgeName badge={verdict.badge} tentative={verdict.tentative} provisional={verdict.provisional} />
                <Passage assistant={assistant} span={spans.get(verdict.sentence)!} />
              </li>
            ))}
          </ol>
        </section>
      )}

      {dismissed.length > 0 && (
        <section className="space-y-1">
          <h3 className={LOVM_HEADING}>Dismissed</h3>
          <ul className="space-y-1.5">
            {dismissed.map((verdict) => (
              <li key={verdict.sentence} className="space-y-1 rounded border border-[var(--border-main)] p-2">
                <div className="flex items-center justify-between gap-2">
                  <BadgeName badge={verdict.dismissed!.badge} />
                  <button
                    type="button"
                    aria-label={`Restore ${BADGES[verdict.dismissed!.badge].label}`}
                    onClick={() => {
                      setError(null);
                      session.restore(verdict.sentence, verdict.dismissed!.badge).catch((cause) => {
                        console.error("LOVM could not restore a badge:", cause);
                        setError(errorMessage(cause));
                      });
                    }}
                    className="text-[var(--accent-blue)] hover:underline"
                  >
                    Restore
                  </button>
                </div>
                <p className="text-[var(--text-muted)]">{verdict.dismissed!.reason}</p>
                <Passage assistant={assistant} span={spans.get(verdict.sentence)!} />
              </li>
            ))}
          </ul>
        </section>
      )}
      {error && <PaneError title="Could not restore the badge" detail={error} onDismiss={() => setError(null)} />}

      {analysis.failures.length > 0 && (
        <section className="space-y-1">
          <h3 className={LOVM_HEADING}>Signals that failed</h3>
          {analysis.failures.map((failure) => (
            <PaneError
              key={failure.signal}
              title={signals.get(failure.signal)?.claim ?? failure.signal}
              detail={failure.message}
            />
          ))}
        </section>
      )}
    </div>
  );
}
