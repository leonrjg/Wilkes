import { useEffect, useRef, useState, type ReactNode } from "react";
import { ChevronRight } from "react-feather";
import type { Badge, SignalStatus, TextSpan, Verdict } from "../lib/lovm";
import type { LovmAssistant } from "../hooks/useLovm";
import { documentEvents, eventsOfSentence, leadingEvent } from "../lib/lovm/analysis";
import { BADGES, badgeLabel, findingOf } from "../lib/lovm/labels";
import { errorMessage, regradeResult } from "../lib/lovm/session";
import LovmMark, { Finding } from "./LovmMark";
import { BadgeGlyph, LOVM_BUTTON, LOVM_HEADING, LOVM_LINK } from "./LovmShared";
import { PaneError } from "./PaneError";

const CHIP = "inline-flex items-center gap-1 rounded-full border border-transparent px-1 py-0.5 text-[10px] text-[var(--text-muted)] hover:bg-[var(--bg-active)] aria-pressed:border-[var(--border-strong)] aria-pressed:bg-[var(--bg-active)] aria-pressed:text-[var(--text-main)]";

function Notice({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="space-y-1.5 py-2 text-[var(--text-muted)]">
      <p className="text-xs font-medium text-[var(--text-main)]">{title}</p>
      {children}
    </div>
  );
}

/** The heading of a list under the marks, folded until it is wanted. */
function Fold({ label, open, onToggle }: { label: string; open: boolean; onToggle(): void }) {
  return (
    <button
      type="button"
      aria-expanded={open}
      onClick={onToggle}
      className="flex items-center gap-1 px-1.5 py-1 text-[var(--text-muted)] hover:text-[var(--text-main)]"
    >
      <ChevronRight size={11} aria-hidden="true" className={open ? "rotate-90" : ""} />
      {label}
    </button>
  );
}

/** Why there are no marks, which is good news only when the reader could have
 *  made some. */
function NoMarks({ assistant, hidden }: { assistant: LovmAssistant; hidden: number }) {
  const { trust } = assistant.measurement;
  const { openSettings } = assistant;
  const setUp = openSettings && (
    <button type="button" onClick={openSettings} className={LOVM_BUTTON}>Open LOVM settings</button>
  );
  if (trust === "unmeasured") {
    return (
      <Notice title="The reader is not measured yet">
        <p>
          It marks nothing until Wilkes has tried it on texts with known flaws and seen what it can be trusted to find.
          That is done once for each choice of models.
        </p>
        {setUp}
      </Notice>
    );
  }
  if (trust === "unreliable") {
    return (
      <Notice title="Nothing this reader finds is reliable enough">
        <p>It was measured and no signal did well enough to put a mark in your text. Another reader may do better.</p>
        {setUp}
      </Notice>
    );
  }
  return (
    <Notice title="Nothing stopped the reader">
      {hidden > 0 && (
        <p>
          {hidden === 1 ? "1 tentative mark is hidden." : `${hidden} tentative marks are hidden.`}{" "}
          <button type="button" onClick={() => assistant.setShowTentative(true)} className={LOVM_LINK}>
            Show tentative marks
          </button>
        </p>
      )}
    </Notice>
  );
}

/** How the rewrite the writer accepted was graded in its turn. */
function Regraded({ assistant }: { assistant: LovmAssistant }) {
  const { snapshot, settings, caret } = assistant;
  const { regrade } = snapshot;
  if (!regrade?.span || caret < regrade.span.start || caret > regrade.span.end) return null;
  const badges = regradeResult(snapshot, settings.show_tentative);
  const before = regrade.before ? BADGES[regrade.before].label : "nothing marked";
  return (
    <p role="status" className="rounded bg-[var(--bg-active)] px-2 py-1.5 text-[var(--text-main)]">
      {badges === null
        ? "Reading the rewrite…"
        : `Read again: ${badges.length === 0 ? "nothing marked" : badges.map((badge) => BADGES[badge].label).join(", ")}. It was ${before}.`}
    </p>
  );
}

/** The caret's sentence when it carries no mark: that it carries none, and what
 *  was noticed there that does not amount to one. */
function Unmarked({ assistant, signals }: {
  assistant: LovmAssistant;
  signals: ReadonlyMap<string, SignalStatus>;
}) {
  const { snapshot, settings, current, verdicts } = assistant;
  const analysis = snapshot.analysis;
  if (!analysis || !current || verdicts.some((verdict) => verdict.sentence === current.id)) return null;
  const dismissed = analysis.verdicts.find((verdict) => verdict.sentence === current.id)?.dismissed;
  const events = dismissed ? [] : eventsOfSentence(analysis, current.id, settings.show_tentative);
  return (
    <div className="space-y-1.5 rounded border border-dashed border-[var(--border-main)] px-2 py-1.5 text-[var(--text-muted)]">
      <p>
        {dismissed
          ? `You dismissed “${BADGES[dismissed.badge].label}” on the sentence at the caret.`
          : `The sentence at the caret has no mark.${events.length > 0 ? " The reader did notice:" : ""}`}
      </p>
      {events.length > 0 && (
        <ul className="space-y-2">
          {events.map((event) => <Finding key={event.id} assistant={assistant} event={event} signals={signals} />)}
        </ul>
      )}
    </div>
  );
}

/** What the reader thinks the piece is about, beside the writer's own thesis,
 *  with the paragraph-by-paragraph evolution folded underneath. */
function ReaderTakeaway({ assistant }: { assistant: LovmAssistant }) {
  const { analysis, brief } = assistant.snapshot;
  const [showOutline, setShowOutline] = useState(false);
  if (!analysis) return null;
  const takeaway = analysis.inferred_thesis?.trim() || null;
  const paragraphs = new Map(analysis.paragraphs.map((p, index) => [p.id, { span: p.span, index }]));
  const outline = analysis.states
    .filter((state): state is typeof state & { summary: string } => Boolean(state.summary?.trim()))
    .map((state) => ({
      paragraph: state.paragraph,
      index: paragraphs.get(state.paragraph)?.index ?? 0,
      span: paragraphs.get(state.paragraph)?.span ?? null,
      summary: state.summary.trim(),
    }));
  if (!takeaway && outline.length === 0) return null;
  const stated = brief?.thesis.trim() || null;

  return (
    <section
      aria-label="Reader's takeaway"
      className="space-y-1.5 rounded-md border border-[var(--border-main)] bg-[var(--bg-app)] p-2"
    >
      <h3 className={LOVM_HEADING}>Reader&apos;s takeaway</h3>
      {takeaway && <p className="leading-snug text-[var(--text-main)]">{takeaway}</p>}
      {stated && (
        <p className="text-[10px] text-[var(--text-muted)]">
          <span className="text-[var(--text-dim)]">Your thesis: </span>
          {stated}
        </p>
      )}
      {outline.length > 1 && (
        <div>
          <Fold
            label={`Paragraph by paragraph (${outline.length})`}
            open={showOutline}
            onToggle={() => setShowOutline((open) => !open)}
          />
          {showOutline && (
            <ol className="mt-1 space-y-1 border-l border-[var(--border-main)] pl-2 text-[10px]">
              {outline.map((entry) => (
                <li key={entry.paragraph}>
                  <button
                    type="button"
                    disabled={!entry.span}
                    onClick={() => entry.span && assistant.goTo(entry.span)}
                    className="w-full text-left text-[var(--text-muted)] hover:text-[var(--text-main)]"
                  >
                    <span className="mr-1 text-[var(--text-dim)]">¶{entry.index + 1}</span>
                    {entry.summary}
                  </button>
                </li>
              ))}
            </ol>
          )}
        </div>
      )}
    </section>
  );
}

/** The marks in the order of the text, the one at the caret opened where it
 *  stands. Where the writer is in the list is where the caret is, so moving in
 *  the text moves it too. */
export default function LovmMarks({ assistant, signals, readOnly }: {
  assistant: LovmAssistant;
  signals: ReadonlyMap<string, SignalStatus>;
  readOnly: boolean;
}) {
  const { session, snapshot, settings, verdicts, current, only } = assistant;
  const { analysis, doc } = snapshot;
  const [showDismissed, setShowDismissed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const opened = useRef<HTMLLIElement>(null);
  const failures = useRef<HTMLDivElement>(null);
  const shown = only === null ? verdicts : verdicts.filter((verdict) => verdict.badge === only);
  const open = shown.find((verdict) => verdict.sentence === current?.id)?.sentence ?? null;

  useEffect(() => {
    if (open !== null) opened.current?.scrollIntoView({ block: "nearest" });
  }, [open]);

  useEffect(() => {
    if (assistant.showFailures) failures.current?.scrollIntoView({ block: "nearest" });
  }, [assistant.showFailures]);

  if (!analysis) {
    return (
      <p className="text-[var(--text-dim)]">
        {snapshot.status === "failed" ? "The draft could not be read." : "Reading…"}
      </p>
    );
  }

  const sentences = new Map(analysis.sentences.map((sentence) => [sentence.id, sentence]));
  const textOf = ({ start, end }: TextSpan) => doc.sliceString(start, end);
  const finding = (verdict: Verdict) => {
    const lead = leadingEvent(analysis, verdict);
    return lead ? findingOf(lead, textOf(lead.span)) : BADGES[verdict.badge].meaning;
  };
  const counts = new Map<Badge, number>();
  for (const { badge } of verdicts) counts.set(badge, (counts.get(badge) ?? 0) + 1);
  const dismissed = analysis.verdicts.filter((verdict) => verdict.dismissed);
  const docEvents = documentEvents(analysis, settings.show_tentative);
  const hidden = settings.show_tentative
    ? 0
    : analysis.verdicts.filter((verdict) => verdict.tentative && !verdict.dismissed).length;

  const restore = (verdict: Verdict) => {
    setError(null);
    session.restore(verdict.sentence, verdict.dismissed!.badge, verdict.decision).catch((cause) => {
      console.error("LOVM could not restore a badge:", cause);
      setError(errorMessage(cause));
    });
  };

  return (
    <div className="space-y-2">
      <ReaderTakeaway assistant={assistant} />
      <Regraded assistant={assistant} />
      {verdicts.length === 0 && docEvents.length === 0 && <NoMarks assistant={assistant} hidden={hidden} />}
      {docEvents.length > 0 && (
        <section aria-label="Brief and notes" className="space-y-1.5 rounded-md border border-[var(--border-main)] bg-[var(--bg-app)] p-2">
          <h3 className={LOVM_HEADING}>Brief &amp; notes</h3>
          <ul className="space-y-2">
            {docEvents.map((event) => (
              <Finding key={event.id} assistant={assistant} event={event} signals={signals} />
            ))}
          </ul>
        </section>
      )}

      {counts.size > 1 && (
        <div role="group" aria-label="Kinds of mark" className="flex flex-wrap gap-0.5">
          <button type="button" aria-pressed={only === null} onClick={() => assistant.setOnly(null)} className={`${CHIP} px-2`}>
            All {verdicts.length}
          </button>
          {[...counts].map(([badge, count]) => (
            <button
              key={badge}
              type="button"
              aria-pressed={only === badge}
              aria-label={`${BADGES[badge].label}, ${count}`}
              title={`${BADGES[badge].label}: ${BADGES[badge].meaning}`}
              onClick={() => assistant.setOnly(only === badge ? null : badge)}
              className={CHIP}
            >
              <BadgeGlyph badge={badge} /> {count}
            </button>
          ))}
        </div>
      )}

      {verdicts.length > 0 && <Unmarked assistant={assistant} signals={signals} />}

      {shown.length > 0 && (
        <ol aria-label="Marks" className="space-y-0.5">
          {shown.map((verdict) => {
            const sentence = sentences.get(verdict.sentence)!;
            return verdict.sentence === open
              ? (
                <li key={verdict.sentence} ref={opened} aria-current="step" className="py-1">
                  <LovmMark
                    assistant={assistant}
                    sentence={sentence}
                    verdict={verdict}
                    signals={signals}
                    readOnly={readOnly}
                  />
                </li>
              )
              : (
                <li key={verdict.sentence}>
                  <button
                    type="button"
                    title={badgeLabel(verdict.badge, verdict)}
                    onClick={() => assistant.goToSentence(verdict.sentence)}
                    onPointerEnter={() => assistant.setHovered(verdict.sentence)}
                    onPointerLeave={() => assistant.setHovered(null)}
                    className="flex w-full gap-2 rounded px-1.5 py-1.5 text-left hover:bg-[var(--bg-active)]"
                  >
                    <BadgeGlyph badge={verdict.badge} tentative={verdict.tentative} />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[var(--text-main)]">{finding(verdict)}</span>
                      <span className="block truncate text-[10px] text-[var(--text-dim)]">{textOf(sentence.span)}</span>
                    </span>
                  </button>
                </li>
              );
          })}
        </ol>
      )}

      {verdicts.length > 0 && hidden > 0 && (
        <button type="button" onClick={() => assistant.setShowTentative(true)} className={`${LOVM_LINK} px-1.5`}>
          Show {hidden} tentative {hidden === 1 ? "mark" : "marks"}
        </button>
      )}

      {dismissed.length > 0 && (
        <section>
          <Fold
            label={`Dismissed (${dismissed.length})`}
            open={showDismissed}
            onToggle={() => setShowDismissed((all) => !all)}
          />
          {showDismissed && (
            <ul className="space-y-0.5">
              {dismissed.map((verdict) => (
                <li key={verdict.sentence} className="flex gap-2 px-1.5 py-1.5">
                  <BadgeGlyph badge={verdict.dismissed!.badge} tentative />
                  <button
                    type="button"
                    onClick={() => assistant.goToSentence(verdict.sentence)}
                    className="min-w-0 flex-1 text-left"
                  >
                    <span className="block text-[var(--text-muted)] [overflow-wrap:anywhere]">{verdict.dismissed!.reason}</span>
                    <span className="block truncate text-[10px] text-[var(--text-dim)]">
                      {textOf(sentences.get(verdict.sentence)!.span)}
                    </span>
                  </button>
                  <button
                    type="button"
                    aria-label={`Restore ${BADGES[verdict.dismissed!.badge].label}`}
                    onClick={() => restore(verdict)}
                    className={`${LOVM_LINK} shrink-0 self-start`}
                  >
                    Restore
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
      {error && <PaneError title="Could not restore the mark" detail={error} onDismiss={() => setError(null)} />}

      {analysis.failures.length > 0 && (
        <section>
          <Fold
            label={analysis.failures.length === 1 ? "1 check failed" : `${analysis.failures.length} checks failed`}
            open={assistant.showFailures}
            onToggle={() => assistant.setShowFailures(!assistant.showFailures)}
          />
          {assistant.showFailures && (
            <div ref={failures} className="space-y-1.5 pt-1">
              {analysis.failures.map((failure) => (
                <PaneError
                  key={failure.signal}
                  title={`Could not check: ${signals.get(failure.signal)?.claim ?? failure.signal}`}
                  detail={failure.message}
                />
              ))}
            </div>
          )}
        </section>
      )}
    </div>
  );
}
