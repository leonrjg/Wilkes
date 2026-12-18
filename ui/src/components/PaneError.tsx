import { useId, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { AlertCircle, Check, Copy, X } from "react-feather";
import { CopyButton } from "./CopyButton";

interface PaneErrorProps {
  /** What failed, as a sentence the reader can act on: read first, in the pane's own text colour. */
  title: string;
  /**
   * The reason as the failing side gave it: paths, codes, byte counts. Shown
   * beneath the title, muted, wrapped anywhere so a long path cannot run out
   * of a narrow pane, and folded to a few lines until asked for in full.
   */
  detail?: string | null;
  /** The one thing that may put it right, such as trying again. */
  action?: { label: string; onClick: () => void };
  /** Given when the error outlives what caused it and the reader may put it away. */
  onDismiss?: () => void;
  /** Further controls that belong with this error, after the action. */
  children?: ReactNode;
  className?: string;
}

/**
 * An error inside a pane: what failed, why, and what can be done about it.
 *
 * Every pane reports its failures through this, so they read the same way
 * wherever they appear and follow the theme, rather than as red text that
 * looks like a stray line of content.
 */
export function PaneError({ title, detail, action, onDismiss, children, className = "" }: PaneErrorProps) {
  const detailId = useId();
  const detailRef = useRef<HTMLParagraphElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [overflows, setOverflows] = useState(false);
  const hasDetail = detail !== undefined && detail !== null && detail !== "";

  useLayoutEffect(() => {
    const element = detailRef.current;
    if (element === null || expanded) return;
    const measure = () => setOverflows(element.scrollHeight > element.clientHeight + 1);
    measure();
    // The pane can be resized by dragging its neighbour, which reflows the text.
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [detail, expanded]);

  const report = hasDetail ? `${title}\n${detail}` : title;

  return (
    <div
      role="alert"
      className={`flex gap-2 rounded-md border border-[var(--accent-red-border)] bg-[var(--accent-red-muted)] px-2.5 py-2 text-[11px] leading-snug ${className}`}
    >
      <AlertCircle size={13} aria-hidden="true" className="mt-px shrink-0 text-[var(--accent-red)]" />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <p className="font-medium text-[var(--text-main)] [overflow-wrap:anywhere]">{title}</p>
        {hasDetail && (
          <p
            id={detailId}
            ref={detailRef}
            className={`whitespace-pre-wrap text-[10px] text-[var(--text-muted)] [overflow-wrap:anywhere] ${
              expanded ? "" : "line-clamp-3"
            }`}
          >
            {detail}
          </p>
        )}
        {(action !== undefined || children !== undefined || (hasDetail && (overflows || expanded))) && (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[10px]">
            {action !== undefined && (
              <button
                type="button"
                onClick={action.onClick}
                className="font-semibold text-[var(--accent-blue)] hover:underline"
              >
                {action.label}
              </button>
            )}
            {children}
            {hasDetail && (overflows || expanded) && (
              <button
                type="button"
                aria-expanded={expanded}
                aria-controls={detailId}
                onClick={() => setExpanded((current) => !current)}
                className="text-[var(--text-dim)] hover:text-[var(--text-main)]"
              >
                {expanded ? "Show less" : "Show all"}
              </button>
            )}
          </div>
        )}
      </div>
      <div className="-mr-1 -mt-0.5 flex shrink-0 items-start">
        <CopyButton
          copy={() => navigator.clipboard.writeText(report)}
          aria-label="Copy error"
          copiedAriaLabel="Error copied"
          copiedChildren={<Check size={12} />}
          className="rounded p-0.5 text-[var(--text-dim)] transition-colors hover:bg-[var(--bg-active)] hover:text-[var(--text-main)]"
        >
          <Copy size={12} />
        </CopyButton>
        {onDismiss !== undefined && (
          <button
            type="button"
            onClick={onDismiss}
            aria-label="Dismiss error"
            className="rounded p-0.5 text-[var(--text-dim)] transition-colors hover:bg-[var(--bg-active)] hover:text-[var(--text-main)]"
          >
            <X size={12} />
          </button>
        )}
      </div>
    </div>
  );
}
