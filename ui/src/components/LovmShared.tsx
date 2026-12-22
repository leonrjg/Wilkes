import type { Badge, TextSpan } from "../lib/lovm";
import type { LovmAssistant } from "../hooks/useLovm";
import { BADGES } from "../lib/lovm/labels";

export const LOVM_BUTTON = "inline-flex items-center justify-center gap-1.5 rounded-md border border-[var(--border-main)] bg-[var(--bg-app)] px-2.5 py-1 text-xs font-medium text-[var(--text-muted)] transition-colors hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-main)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-blue)] disabled:pointer-events-none disabled:opacity-40";
export const LOVM_PRIMARY = "inline-flex items-center justify-center gap-1.5 rounded-md bg-[var(--accent-blue)] px-2.5 py-1 text-xs font-medium text-white transition-colors hover:bg-[var(--accent-blue-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-blue)] focus-visible:ring-offset-1 disabled:pointer-events-none disabled:opacity-50";
export const LOVM_LINK = "text-[var(--accent-blue)] hover:underline focus-visible:outline-none focus-visible:underline disabled:opacity-40";
export const LOVM_HEADING = "text-[10px] font-semibold uppercase tracking-wider text-[var(--text-dim)]";
export const LOVM_FIELD = "w-full rounded-md border border-[var(--border-main)] bg-[var(--bg-app)] px-2.5 py-1.5 text-xs text-[var(--text-main)] placeholder-[var(--text-dim)] transition-colors focus:border-[var(--accent-blue)] focus:outline-none focus:ring-1 focus:ring-[var(--accent-blue)]/30";

/** A readable semantic badge pill: a tone dot (filled when sure, hollow ring
 *  when tentative) paired with the badge's name. Replaces cryptic single-glyph
 *  symbols across the review workspace. */
export function BadgePill({
  badge,
  tentative = false,
  provisional = false,
  compact = false,
}: {
  badge: Badge;
  tentative?: boolean;
  provisional?: boolean;
  compact?: boolean;
}) {
  const { label, tone, meaning } = BADGES[badge];
  return (
    <span
      title={meaning}
      className={`lovm-${tone} inline-flex shrink-0 items-center gap-1.5 rounded-full border font-medium leading-none text-[var(--lovm-tone)] ${
        compact ? "px-1.5 py-0.5 text-[10px]" : "px-2 py-0.5 text-[11px]"
      } ${
        tentative
          ? "border-dashed border-[color-mix(in_srgb,var(--lovm-tone)_45%,transparent)] bg-transparent"
          : "border-[color-mix(in_srgb,var(--lovm-tone)_30%,transparent)] bg-[color-mix(in_srgb,var(--lovm-tone)_12%,transparent)]"
      }`}
    >
      <span
        aria-hidden="true"
        className={`h-1.5 w-1.5 shrink-0 rounded-full ${
          tentative
            ? "border-[1.5px] border-[var(--lovm-tone)] bg-transparent"
            : "bg-[var(--lovm-tone)]"
        }`}
      />
      <span>{label}</span>
      {tentative && !compact && <span className="font-normal opacity-75">· tentative</span>}
      {provisional && !compact && <span className="font-normal opacity-75">· provisional</span>}
    </span>
  );
}

/** A passage of the draft, which the caret goes to when it is chosen. */
export function Passage({ assistant, span }: { assistant: LovmAssistant; span: TextSpan }) {
  return (
    <button
      type="button"
      title="Go to this passage"
      onClick={() => assistant.goTo(span)}
      className="line-clamp-2 w-full rounded-r border-l-2 border-[var(--border-strong)] bg-[var(--bg-card)]/60 py-1 pl-2.5 pr-2 text-left text-[11px] leading-snug text-[var(--text-muted)] transition-colors hover:border-[var(--accent-blue)] hover:bg-[var(--bg-active)] hover:text-[var(--text-main)]"
    >
      {assistant.snapshot.doc.sliceString(span.start, span.end)}
    </button>
  );
}
