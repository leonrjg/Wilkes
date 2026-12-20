/** A choice between named engines, with what the chosen one is like. One
 *  control for every model role that has more than one. */
export default function EnginePicker<E extends string>({
  title,
  label,
  engines,
  selected,
  describe,
  disabled = false,
  onChange,
}: {
  title: string;
  /** What the group is announced as. */
  label: string;
  engines: readonly E[];
  selected: E;
  describe: Record<E, { label: string; blurb: string }>;
  disabled?: boolean;
  onChange: (engine: E) => void;
}) {
  return (
    <div>
      <span className="text-xs text-[var(--text-muted)]">{title}</span>
      <div
        role="radiogroup"
        aria-label={label}
        className="mt-1 flex w-full rounded-lg bg-[var(--bg-active)] p-0.5"
      >
        {engines.map((engine) => (
          <button
            key={engine}
            type="button"
            role="radio"
            aria-checked={selected === engine}
            disabled={disabled}
            onClick={() => onChange(engine)}
            className={`flex-1 rounded-md px-3 py-1 text-xs transition-all ${
              selected === engine
                ? "bg-[var(--bg-app)] text-[var(--text-main)] shadow-sm"
                : "text-[var(--text-muted)] hover:text-[var(--text-main)] disabled:opacity-50"
            }`}
          >
            {describe[engine].label}
          </button>
        ))}
      </div>
      <p className="selectable mt-1.5 px-1 text-[10px] text-[var(--text-dim)]">{describe[selected].blurb}</p>
    </div>
  );
}
