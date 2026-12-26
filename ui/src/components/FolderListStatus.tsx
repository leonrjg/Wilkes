import { RefreshCw } from "react-feather";
import { Tooltip } from "@leonrjg/wilkes-reader";

/** What a list the backend worked out says about itself, and the button that
 *  asks for it again. */
export default function FolderListStatus({ status, error, loading, hint, label, onRefresh }: {
  status: string;
  error: string | null;
  loading: boolean;
  hint: string;
  label: string;
  onRefresh: () => void;
}) {
  return (
    <div className="flex min-w-0 items-center gap-1">
      <span
        className={`min-w-0 flex-1 truncate ${error ? "text-[var(--accent-red)]" : ""}`}
        role={error ? "alert" : "status"}
      >
        {error ?? status}
      </span>
      <Tooltip content={hint}>
        <button
          type="button"
          aria-label={label}
          disabled={loading}
          onClick={onRefresh}
          className="flex h-5 w-5 flex-shrink-0 items-center justify-center rounded text-[var(--text-dim)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-main)] disabled:opacity-50"
        >
          <RefreshCw size={11} aria-hidden="true" className={loading ? "animate-spin" : ""} />
        </button>
      </Tooltip>
    </div>
  );
}
