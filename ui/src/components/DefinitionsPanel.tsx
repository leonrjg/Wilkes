import { useCallback, useEffect, useState } from "react";
import type { DefinitionProgress, ListedDefinitions } from "../lib/definitions";
import type { SearchApi } from "../services/api";
import { PaneError } from "./PaneError";

const BUTTON = "px-2.5 py-1 text-[10px] font-bold uppercase tracking-wider rounded border transition-colors disabled:opacity-50";
const PLAIN = "bg-[var(--bg-app)] hover:bg-[var(--bg-active)] border-[var(--border-main)] text-[var(--text-main)]";

function gigabytes(bytes: number): string {
  return `${(bytes / 1e9).toFixed(1)} GB`;
}

function said(progress: DefinitionProgress | null): string {
  if (progress === null) return "Starting…";
  if (progress.stage === "finishing" || progress.total === 0) return "Putting it in order…";
  const share = Math.floor((progress.done / progress.total) * 100);
  return progress.stage === "entries" ? `Downloading articles, ${share}%` : `Downloading other names, ${share}%`;
}

/** The reference works "Define" looks terms up in. Each is downloaded whole,
 *  which takes a while and goes on when this is closed. */
export default function DefinitionsPanel({ api, onChanged }: {
  api: SearchApi;
  /** Told after one was downloaded or removed. */
  onChanged?: () => void;
}) {
  const [listed, setListed] = useState<ListedDefinitions[] | null>(null);
  const [error, setError] = useState<{ title: string; detail: string } | null>(null);
  const [armed, setArmed] = useState<string | null>(null);
  const [stopping, setStopping] = useState<string | null>(null);

  const fail = useCallback((title: string, cause: unknown) => {
    console.error(`definitions: ${title}`, cause);
    setError({ title, detail: cause instanceof Error ? cause.message : String(cause) });
  }, []);

  const refresh = useCallback(
    () => api.definitionsStatus().then(setListed).catch((cause) => fail("The definitions could not be listed", cause)),
    [api, fail],
  );

  useEffect(() => {
    let mounted = true;
    const stops: (() => void)[] = [];
    const keep = (listening: Promise<() => void>) =>
      listening
        .then((stop) => {
          if (mounted) stops.push(stop);
          else stop();
        })
        .catch((cause) => console.error("definitions: progress unavailable", cause));
    void refresh();
    void keep(api.onDefinitionsProgress((progress) => {
      setListed((held) => held?.map((one) =>
        one.source === progress.source ? { ...one, fetching: true, progress } : one) ?? held);
    }));
    void keep(api.onDefinitionsDone((done) => {
      setStopping(null);
      if (done.error !== null && !done.cancelled) fail("The download failed", done.error);
      void refresh();
      onChanged?.();
    }));
    return () => {
      mounted = false;
      stops.forEach((stop) => stop());
    };
  }, [api, refresh, fail, onChanged]);

  const act = async (title: string, work: () => Promise<void>) => {
    setError(null);
    setArmed(null);
    try {
      await work();
    } catch (cause) {
      fail(title, cause);
    }
    await refresh();
  };

  return (
    <section className="space-y-4">
      <div className="space-y-1.5">
        <h3 className="text-[10px] font-bold uppercase tracking-wider text-[var(--text-dim)]">Definitions</h3>
        <p className="text-[11px] leading-relaxed text-[var(--text-muted)]">
          What “Define” looks up when you select a term. Kept on this computer and shared across workspaces, so a
          lookup sends nothing anywhere.
        </p>
      </div>
      {error && <PaneError title={error.title} detail={error.detail} onDismiss={() => setError(null)} />}
      <div className="divide-y divide-[var(--border-main)] rounded-lg border border-[var(--border-main)] bg-[var(--bg-active)] px-3">
        {listed?.map((one) => (
          <div key={one.source} className="flex items-center justify-between gap-3 py-3">
            <div className="flex min-w-0 flex-col gap-1">
              <span className="text-[11px] font-medium text-[var(--text-main)]">{one.name}</span>
              <span className="text-[10px] leading-relaxed text-[var(--text-muted)]">
                {one.fetching
                  ? stopping === one.source ? "Stopping…" : said(one.progress)
                  : one.held === null
                    ? `English. Downloads about ${gigabytes(one.download_bytes)} and keeps ${gigabytes(one.disk_bytes)}.`
                    : `${one.held.entries.toLocaleString()} articles, ${gigabytes(one.held.bytes)}, downloaded ${new Date(one.held.fetched_at_ms).toLocaleDateString()}`}
                {" "}{one.license}
              </span>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              {one.held !== null && !one.fetching && (
                <button
                  type="button"
                  aria-label={`${armed === one.source ? "Confirm removing" : "Remove"} ${one.name}`}
                  onClick={() => armed === one.source
                    ? void act("It could not be removed", async () => {
                      await api.definitionsRemove(one.source);
                      onChanged?.();
                    })
                    : setArmed(one.source)}
                  // Both, because a WebKit button is not focused by a click and
                  // so never blurs.
                  onBlur={() => setArmed(null)}
                  onMouseLeave={() => setArmed(null)}
                  className={`${BUTTON} ${armed === one.source
                    ? "bg-red-900/20 border-red-900/50 text-red-400 hover:bg-red-900/30"
                    : PLAIN}`}
                >
                  {armed === one.source ? "Confirm" : "Remove"}
                </button>
              )}
              {one.fetching
                ? (
                  <button
                    type="button"
                    aria-label={`Stop downloading ${one.name}`}
                    disabled={stopping === one.source}
                    onClick={() => {
                      setStopping(one.source);
                      void act("The download could not be stopped", () => api.definitionsCancel(one.source));
                    }}
                    className={`${BUTTON} ${PLAIN}`}
                  >
                    Stop
                  </button>
                )
                : (
                  <button
                    type="button"
                    aria-label={`${one.held === null ? "Download" : "Update"} ${one.name}`}
                    onClick={() => void act("The download could not be started", () => api.definitionsFetch(one.source))}
                    className={`${BUTTON} ${PLAIN}`}
                  >
                    {one.held === null ? "Download" : "Update"}
                  </button>
                )}
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}
