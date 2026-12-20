import { useId, useMemo, useState, type KeyboardEvent, type PointerEvent } from "react";
import type { Text } from "@codemirror/state";
import type { Verdict } from "../lib/lovm";
import type { EditorAnalysis } from "../lib/lovm/analysis";
import { BADGES, LINE_PROFILES, badgeLabel } from "../lib/lovm/labels";

interface Props {
  analysis: EditorAnalysis;
  /** The text the analysis is placed in. */
  doc: Text;
  verdicts: Verdict[];
  /** The sentence the caret is in. */
  current: number | null;
  /** Optional continuous signal profile id from `analysis.profiles`. */
  profile?: string | null;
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

export function profileValueLabel(profile: string | null, value: number): string {
  if (!profile || !(profile in LINE_PROFILES)) return attentionLabel(value);
  const { high, low } = LINE_PROFILES[profile];
  if (value > 0.15) return high;
  if (value < -0.15) return low;
  return "neutral";
}

/**
 * The reader's line across the piece: it rises while they follow and falls
 * when they are lost, with a point at every sentence that has a mark. It is the
 * text seen from above: the sentence the caret is in is marked on it, and
 * pointing at or choosing a place on it does so in the text. One control to
 * the keyboard, moved along like a slider.
 */
export default function LovmLine({ analysis, doc, verdicts, current, profile = null, onHover, onGoTo, onExplain }: Props) {
  const [hovered, setHovered] = useState<number | null>(null);
  const [focused, setFocused] = useState(false);
  const clip = useId();
  const activeProfile = profile && analysis.profiles?.[profile]?.length ? profile : null;
  const source = activeProfile ? analysis.profiles![activeProfile] : analysis.line;
  const points = useMemo(() => {
    const badges = new Map(verdicts.map((verdict) => [verdict.sentence, verdict]));
    const spans = new Map(analysis.sentences.map((sentence) => [sentence.id, sentence.span]));
    const order = new Map(analysis.sentences.map((sentence, index) => [sentence.id, index]));
    return source
      .filter((point) => order.has(point.sentence))
      .sort((a, b) => order.get(a.sentence)! - order.get(b.sentence)!)
      .map((point) => ({ ...point, span: spans.get(point.sentence)!, verdict: badges.get(point.sentence) ?? null }));
  }, [analysis, source, verdicts]);

  if (points.length === 0) return null;

  const left = (index: number) => (points.length === 1 ? 50 : (index / (points.length - 1)) * 100);
  const top = (value: number) => ((1 - value) / 2) * 100;
  const at = points.findIndex((point) => point.sentence === current);
  const shown = hovered ?? (at < 0 ? null : at);
  // Said beside the line only while it is being used; the caret's place on it
  // needs no words.
  const said = hovered ?? (focused ? shown : null);
  const line = points.map((point, index) => `${left(index)},${top(point.value)}`).join(" ");
  const area = `${left(0)},50 ${line} ${left(points.length - 1)},50`;

  const describe = (index: number) => {
    const { value, verdict } = points[index];
    return [
      `Sentence ${index + 1} of ${points.length}`,
      verdict && badgeLabel(verdict.badge, verdict),
      profileValueLabel(activeProfile, value),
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
    <div className="relative">
      <div
        role="slider"
        tabIndex={0}
        aria-label="Reader's line across the document"
        aria-valuemin={1}
        aria-valuemax={points.length}
        aria-valuenow={Math.max(0, at) + 1}
        aria-valuetext={at < 0 ? "The caret is outside the sentences read" : describe(at)}
        onKeyDown={onKeyDown}
        onFocus={(event) => setFocused(event.currentTarget.matches(":focus-visible"))}
        onBlur={() => setFocused(false)}
        onPointerMove={(event) => hover(nearest(event))}
        onPointerLeave={() => hover(null)}
        onClick={() => hovered !== null && onGoTo(points[hovered].sentence)}
        onDoubleClick={() => hovered !== null && onExplain(points[hovered].sentence)}
        className="relative h-7 cursor-pointer rounded outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-blue)]"
      >
        <svg
          aria-hidden="true"
          viewBox="0 0 100 100"
          preserveAspectRatio="none"
          className="absolute inset-0 h-full w-full overflow-visible"
        >
          <defs>
            <clipPath id={`${clip}-above`}><rect x="0" y="0" width="100" height="50" /></clipPath>
            <clipPath id={`${clip}-below`}><rect x="0" y="50" width="100" height="50" /></clipPath>
          </defs>
          <polygon points={area} clipPath={`url(#${clip}-above)`} fill="var(--accent-green)" opacity="0.22" />
          <polygon points={area} clipPath={`url(#${clip}-below)`} fill="var(--accent-amber)" opacity="0.22" />
          <line x1="0" x2="100" y1="50" y2="50" stroke="var(--border-strong)" strokeWidth="1" vectorEffect="non-scaling-stroke" />
          <polyline
            points={line}
            fill="none"
            stroke="var(--text-dim)"
            strokeWidth="1.25"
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
          if (!verdict && index !== shown) return null;
          const size = index === shown ? 9 : 7;
          const color = verdict ? "var(--lovm-tone)" : "var(--text-main)";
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
      {said !== null && (
        <div
          data-testid="lovm-line-readout"
          aria-hidden="true"
          // Hung from its place on the line, and never past either end of it.
          style={{ left: `${left(said)}%`, transform: `translateX(-${left(said)}%)` }}
          className="pointer-events-none absolute top-full z-30 mt-1 w-64 max-w-full rounded border border-[var(--border-main)] bg-[var(--bg-sidebar)] px-2 py-1.5 text-[10px] shadow-lg"
        >
          <p className="line-clamp-2 text-[var(--text-main)]">{doc.sliceString(points[said].span.start, points[said].span.end)}</p>
          <p className="mt-0.5 text-[var(--text-muted)]">{describe(said)}</p>
        </div>
      )}
    </div>
  );
}
