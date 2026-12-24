import { useId, useState, type ReactNode } from "react";
import { ChevronRight, type Icon } from "react-feather";

/** Keep folded content mounted for settings search and ongoing work. */
export function Disclosure({ title, summary, description, icon: Icon, children }: {
  title: string;
  summary?: string;
  description?: string;
  icon?: Icon;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const bodyId = useId();
  return (
    <section className={Icon ? "" : "rounded-lg border border-[var(--border-main)] bg-[var(--bg-input)]"}>
      <h4>
        <button
          type="button"
          aria-expanded={open}
          aria-controls={bodyId}
          aria-describedby={description ? bodyId + "-description" : undefined}
          onClick={() => setOpen((shown) => !shown)}
          className="flex w-full items-center gap-3 px-3 py-2.5 text-left text-xs text-[var(--text-main)] hover:bg-[var(--bg-hover)] focus-visible:outline-[var(--accent-blue)]"
        >
          {Icon && <Icon size={16} aria-hidden="true" className="shrink-0 text-[var(--text-muted)]" />}
          <span className="min-w-0 flex-1 font-medium">
            {title}
            {description && (
              <span id={bodyId + "-description"} aria-hidden="true" className="mt-0.5 block text-[11px] font-normal text-[var(--text-muted)]">
                {description}
              </span>
            )}
          </span>{" "}
          {summary && <span title={summary} className="max-w-[40%] truncate text-[11px] text-[var(--text-muted)]">{summary}</span>}
          <ChevronRight size={14} aria-hidden="true" className={`shrink-0 text-[var(--text-dim)] transition-transform ${open ? "rotate-90" : ""}`} />
        </button>
      </h4>
      <div id={bodyId} hidden={!open} className="px-3 pb-3">{children}</div>
    </section>
  );
}
