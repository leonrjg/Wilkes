import type { Badge, TextSpan } from "../lib/lovm";
import type { LovmAssistant } from "../hooks/useLovm";
import { BADGES } from "../lib/lovm/labels";

export const LOVM_BUTTON = "rounded border border-[var(--border-main)] bg-[var(--bg-app)] px-2 py-1 text-[var(--text-muted)] hover:border-[var(--border-strong)] hover:text-[var(--text-main)] disabled:opacity-40";
export const LOVM_PRIMARY = "rounded bg-[var(--accent-blue)] px-2 py-1 font-medium text-white hover:bg-[var(--accent-blue-hover)] disabled:opacity-50";
export const LOVM_LINK = "text-[var(--accent-blue)] hover:underline disabled:opacity-40";
export const LOVM_HEADING = "text-[10px] font-medium uppercase tracking-wider text-[var(--text-dim)]";
export const LOVM_FIELD = "w-full rounded border border-[var(--border-main)] bg-[var(--bg-app)] px-2 py-1 text-[var(--text-main)] placeholder-[var(--text-dim)] focus:border-[var(--accent-blue)] focus:outline-none";

/** A badge as it stands in the text, for everywhere else: filled when it is
 *  sure, outlined when it is tentative. */
export function BadgeGlyph({ badge, tentative = false }: { badge: Badge; tentative?: boolean }) {
  const { symbol, tone } = BADGES[badge];
  return (
    <span
      aria-hidden="true"
      className={`lovm-${tone} inline-block min-w-5 shrink-0 self-start rounded-full border px-1 text-center text-[10px] font-bold leading-4 text-[var(--lovm-tone)] ${
        tentative
          ? "border-dashed border-[color-mix(in_srgb,var(--lovm-tone)_45%,transparent)]"
          : "border-[color-mix(in_srgb,var(--lovm-tone)_45%,transparent)] bg-[color-mix(in_srgb,var(--lovm-tone)_16%,transparent)]"
      }`}
    >
      {symbol}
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
      className="line-clamp-2 w-full border-l-2 border-[var(--border-strong)] pl-2 text-left text-[var(--text-muted)] hover:text-[var(--text-main)]"
    >
      {assistant.snapshot.doc.sliceString(span.start, span.end)}
    </button>
  );
}
