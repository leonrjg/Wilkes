import { formatModelBytes } from "./ModelCatalog";

export interface DownloadProgress {
  received: number;
  total: number;
}

export function downloadLabel(progress: DownloadProgress): string {
  if (progress.total <= 0) {
    return `${formatModelBytes(progress.received)} downloaded`;
  }
  return `Downloading ${formatModelBytes(progress.received)} of ${formatModelBytes(
    progress.total,
  )}`;
}

/** How far a model download has got. Nothing to draw until its size is known. */
export default function ModelDownloadBar({ progress }: { progress: DownloadProgress }) {
  if (progress.total <= 0) return null;
  const percent = Math.round((progress.received / progress.total) * 100);
  return (
    <div className="relative h-5 overflow-hidden rounded-full border border-[var(--border-main)]/60 bg-[var(--bg-app)]">
      <div
        className="h-full rounded-full bg-[var(--accent-blue)] transition-all duration-300 ease-out"
        style={{ width: `${percent}%` }}
      />
      <div className="pointer-events-none absolute inset-0 flex items-center justify-between px-2">
        <span className="text-[9px] font-medium uppercase tracking-[0.14em] text-[var(--text-dim)]">
          Downloading model
        </span>
        <span className="rounded-full bg-black/20 px-1.5 py-0.5 text-[10px] font-semibold tabular-nums text-white backdrop-blur-sm">
          {percent}%
        </span>
      </div>
    </div>
  );
}
