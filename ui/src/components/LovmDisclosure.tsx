import { useId, useState, type ReactNode } from "react";
import { ChevronRight } from "react-feather";

/** A settings section folded to its title and what it is set to. What is
 *  inside stays mounted, so that nothing under way there stops, and the
 *  settings search finds it. */
export function Disclosure({ title, summary, children }: {
  title: string;
  summary?: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const bodyId = useId();
  return (
    <section className="rounded-lg border border-[var(--border-main)] bg-[var(--bg-input)]">
      <h4>
        <button
          type="button"
          aria-expanded={open}
          aria-controls={bodyId}
          onClick={() => setOpen((shown) => !shown)}
          className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs text-[var(--text-main)]"
        >
          <ChevronRight size={12} aria-hidden="true" className={`shrink-0 text-[var(--text-dim)] ${open ? "rotate-90" : ""}`} />
          <span className="flex-1">{title}</span>{" "}
          {summary && <span className="max-w-[55%] truncate text-[10px] text-[var(--text-dim)]">{summary}</span>}
        </button>
      </h4>
      <div id={bodyId} hidden={!open} className="px-3 pb-3">{children}</div>
    </section>
  );
}
