import { useMemo, useState, type KeyboardEvent, type PointerEvent } from "react";
import type { Verdict } from "../lib/lovm";
import type { EditorAnalysis } from "../lib/lovm/analysis";
import { BADGES, badgeLabel } from "../lib/lovm/labels";

interface Props {
  analysis: EditorAnalysis;
  verdicts: Verdict[];
  /** The sentence the caret is in. */
  current: number | null;
  onHover(sentence: number | null): void;
  onGoTo(sentence: number): void;
  onExplain(sentence: number): void;
}

/** Sentences a Page Up or Page Down goes over. */
const PAGE = 10;

/** How a value on the line is said: -1 is lost, 1 is following and interested. */
export function attentionLabel(value: number): string {
  if (value <= -0.5) return "lost";
  if (value < -0.1) return "losing the thread";
  if (value <= 0.1) return "neither lost nor held";
  if (value < 0.5) return "following";
  return "following and interested";
}

/**
 * The reader's line across the piece, with a point per sentence. It is the
 * text seen from above: the sentence the caret is in is marked on it, and
 * pointing at or choosing a place on it does so in the text. One control to
 * the keyboard, moved along like a slider.
 */
export default function LovmLine({ analysis, verdicts, current, onHover, onGoTo, onExplain }: Props) {
  const [hovered, setHovered] = useState<number | null>(null);
  const points = useMemo(() => {
    const badges = new Map(verdicts.map((verdict) => [verdict.sentence, verdict]));
    const order = new Map(analysis.sentences.map((sentence, index) => [sentence.id, index]));
    return analysis.line
      .filter((point) => order.has(point.sentence))
      .sort((a, b) => order.get(a.sentence)! - order.get(b.sentence)!)
      .map((point) => ({ ...point, verdict: badges.get(point.sentence) ?? null }));
  }, [analysis, verdicts]);

  if (points.length === 0) return null;

  const left = (index: number) => (points.length === 1 ? 50 : (index / (points.length - 1)) * 100);
  const top = (value: number) => ((1 - value) / 2) * 100;
  const at = points.findIndex((point) => point.sentence === current);
  const shown = hovered ?? (at < 0 ? null : at);

  const describe = (index: number) => {
    const { value, verdict } = points[index];
    return [
      `Sentence ${index + 1} of ${points.length}`,
      verdict && badgeLabel(verdict.badge, verdict),
      `${attentionLabel(value)} (${value.toFixed(2)})`,
    ].filter(Boolean).join(" · ");
  };

  const nearest = (event: PointerEvent<HTMLElement>) => {
    const { left: edge, width } = event.currentTarget.getBoundingClientRect();
    const share = width === 0 ? 0 : (event.clientX - edge) / width;
    return Math.max(0, Math.min(points.length - 1, Math.round(share * (points.length - 1))));
  };

  const hover = (index: number | null) => {
    setHovered(index);
    onHover(index === null ? null : points[index].sentence);
  };

  const onKeyDown = (event: KeyboardEvent) => {
    const from = Math.max(0, at);
    const to = {
      ArrowRight: from + 1,
      ArrowUp: from + 1,
      ArrowLeft: from - 1,
      ArrowDown: from - 1,
      PageUp: from + PAGE,
      PageDown: from - PAGE,
      Home: 0,
      End: points.length - 1,
    }[event.key];
    if (to !== undefined) {
      event.preventDefault();
      onGoTo(points[Math.max(0, Math.min(points.length - 1, to))].sentence);
    } else if ((event.key === "Enter" || event.key === " ") && at >= 0) {
      event.preventDefault();
      onExplain(points[at].sentence);
    }
  };

  return (
    <div className="relative px-3 pb-1 pt-1.5">
      <div
        role="slider"
        tabIndex={0}
        aria-label="Reader's line across the document"
        aria-valuemin={1}
        aria-valuemax={points.length}
        aria-valuenow={Math.max(0, at) + 1}
        aria-valuetext={at < 0 ? "The caret is outside the sentences read" : describe(at)}
        onKeyDown={onKeyDown}
        onPointerMove={(event) => hover(nearest(event))}
        onPointerLeave={() => hover(null)}
        onClick={() => hovered !== null && onGoTo(points[hovered].sentence)}
        onDoubleClick={() => hovered !== null && onExplain(points[hovered].sentence)}
        className="relative h-9 cursor-pointer rounded outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-blue)]"
      >
        <svg
          aria-hidden="true"
          viewBox="0 0 100 100"
          preserveAspectRatio="none"
          className="absolute inset-0 h-full w-full overflow-visible"
        >
          <line x1="0" x2="100" y1="50" y2="50" stroke="var(--border-main)" strokeWidth="1" vectorEffect="non-scaling-stroke" />
          <polyline
            points={points.map((point, index) => `${left(index)},${top(point.value)}`).join(" ")}
            fill="none"
            stroke="var(--accent-blue)"
            strokeWidth="2"
            strokeLinejoin="round"
            strokeLinecap="round"
            vectorEffect="non-scaling-stroke"
          />
          {shown !== null && (
            <line
              x1={left(shown)} x2={left(shown)} y1="0" y2="100"
              stroke="var(--text-muted)" strokeWidth="1" vectorEffect="non-scaling-stroke"
            />
          )}
        </svg>
        {points.map(({ sentence, value, verdict }, index) => {
          const size = index === shown ? 10 : verdict ? 8 : 4;
          const color = verdict ? "var(--lovm-tone)" : "var(--accent-blue)";
          return (
            <span
              key={sentence}
              data-sentence={sentence}
              aria-hidden="true"
              className={`pointer-events-none absolute -translate-x-1/2 -translate-y-1/2 rounded-full ${
                verdict ? `lovm-${BADGES[verdict.badge].tone}` : ""
              }`}
              style={{
                left: `${left(index)}%`,
                top: `${top(value)}%`,
                width: size,
                height: size,
                // Outlined when tentative, as the badge in the text is.
                backgroundColor: verdict?.tentative ? "var(--bg-header)" : color,
                border: verdict?.tentative ? `1.5px solid ${color}` : undefined,
                boxShadow: verdict ? "0 0 0 1.5px var(--bg-header)" : undefined,
              }}
            />
          );
        })}
      </div>
      <p className="min-h-3.5 truncate text-[10px] text-[var(--text-muted)]" data-testid="lovm-line-readout">
        {shown === null ? "" : describe(shown)}
      </p>
    </div>
  );
}
