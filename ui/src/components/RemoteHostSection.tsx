import { useEffect, useState } from "react";
import type { SearchApi } from "../services/api";
import type { RemoteHostSettings, RemoteHostStatus, RemoteTask } from "../lib/types";

const COPY: Record<RemoteTask, {
  title: string;
  blurb: string;
  toggle: string;
  host: string;
  note: string;
}> = {
  embedding: {
    title: "Where embeddings run",
    blurb: "Use another Wilkes's computer to embed. The library and its index stay here.",
    toggle: "Embed on another Wilkes",
    host: "Embedding host",
    note: "While it cannot be reached, semantic search and indexing stop; nothing moves back to this computer on its own.",
  },
  generation: {
    title: "Where generation runs",
    blurb: "Use another Wilkes's computer to generate. The library stays here; prompts, with the passages they quote, go there.",
    toggle: "Generate on another Wilkes",
    host: "Generation host",
    note: "While it cannot be reached, generation stops; nothing moves back to this computer on its own.",
  },
  reading: {
    title: "Where the reader runs",
    blurb: "Use another Wilkes's computer to read your drafts. They stay here; their text goes there to be read.",
    toggle: "Read on another Wilkes",
    host: "Reading host",
    note: "While it cannot be reached, nothing new is marked in a draft; nothing moves back to this computer on its own.",
  },
};

interface Props {
  api: SearchApi;
  task: RemoteTask;
  /** What the settings say, shown until the status has been read. */
  settings: RemoteHostSettings | undefined;
  /** Changes when the status should be read again. */
  revision: number;
  /** The place the task runs, or its token, was changed. */
  onConfigured: (settings: RemoteHostSettings) => void;
}

/** Whether a task runs on another Wilkes instance, and which. */
export default function RemoteHostSection({ api, task, settings, revision, onConfigured }: Props) {
  const copy = COPY[task];
  const [status, setStatus] = useState<RemoteHostStatus | null>(null);
  const [address, setAddress] = useState("");
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let mounted = true;
    api.getRemoteHostStatus?.(task)
      .then((next) => {
        if (!mounted) return;
        setStatus(next);
        setAddress(next.address);
        setError(next.error);
      })
      .catch((cause) => {
        if (mounted) setError(String(cause));
      });
    return () => {
      mounted = false;
    };
  }, [api, task, revision]);

  if (!api.configureRemoteHost) return null;
  const enabled = status?.enabled ?? settings?.enabled ?? false;

  /** `nextToken`: what to store — the typed one by default, `""` to forget the
   *  stored one, `null` to keep it. */
  const configure = async (
    nextEnabled: boolean,
    nextToken: string | null = token.trim() === "" ? null : token.trim(),
  ) => {
    if (!api.configureRemoteHost) return;
    setBusy(true);
    setError(null);
    try {
      const next = await api.configureRemoteHost(task, nextEnabled, address.trim(), nextToken);
      setStatus(next);
      setAddress(next.address);
      setToken("");
      setError(next.error);
      onConfigured({ enabled: next.enabled, address: next.address });
    } catch (cause) {
      setError(String(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="mb-4 pb-4 border-b border-[var(--border-main)]">
      <div className="flex items-center justify-between mb-2">
        <div>
          <h3 className="text-[10px] font-medium text-[var(--text-dim)] uppercase tracking-wider">
            {copy.title}
          </h3>
          <p className="text-[10px] text-[var(--text-dim)] mt-1">{copy.blurb}</p>
        </div>
        <span className="shrink-0 pl-3 text-[10px] font-medium text-[var(--text-dim)]">
          {enabled ? "On another Wilkes" : "On this computer"}
        </span>
      </div>

      <div className="space-y-3">
        <label className="flex items-center gap-2.5 cursor-pointer">
          <input
            type="checkbox"
            aria-label={copy.toggle}
            checked={enabled}
            disabled={busy || (!enabled && address.trim().length === 0)}
            onChange={(event) => void configure(event.target.checked)}
            className="w-3.5 h-3.5 accent-[var(--accent-blue)]"
          />
          <span className="text-xs text-[var(--text-muted)]">{copy.toggle}</span>
        </label>

        <div className="grid grid-cols-[minmax(0,3fr)_minmax(0,2fr)_auto] items-end gap-2">
          <label className="space-y-1">
            <span className="text-xs text-[var(--text-muted)]">Its HTTP API</span>
            <input
              aria-label={`${copy.host} address`}
              type="text"
              value={address}
              disabled={busy}
              spellCheck={false}
              onChange={(event) => setAddress(event.target.value)}
              placeholder="http://192.168.1.20:2020"
              className="w-full bg-[var(--bg-input)] border border-[var(--border-main)] rounded px-2.5 py-1.5 text-xs font-mono text-[var(--text-main)] focus:outline-none focus:border-[var(--accent-blue)]"
            />
          </label>
          <label className="space-y-1">
            <span className="text-xs text-[var(--text-muted)]">Token</span>
            <input
              aria-label={`${copy.host} token`}
              type="password"
              value={token}
              disabled={busy}
              autoComplete="off"
              onChange={(event) => setToken(event.target.value)}
              placeholder={status?.has_token ? "Stored" : "If it requires one"}
              className="w-full bg-[var(--bg-input)] border border-[var(--border-main)] rounded px-2.5 py-1.5 text-xs font-mono text-[var(--text-main)] focus:outline-none focus:border-[var(--accent-blue)]"
            />
          </label>
          <button
            type="button"
            aria-label={`Apply ${copy.host.toLowerCase()} settings`}
            disabled={busy || address.trim().length === 0}
            onClick={() => void configure(enabled)}
            className="px-3 py-1.5 text-xs rounded border border-[var(--border-main)] bg-[var(--bg-active)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
          >
            Apply
          </button>
        </div>

        {status?.has_token && (
          <button
            type="button"
            disabled={busy}
            onClick={() => void configure(enabled, "")}
            className="px-2.5 py-1 text-[10px] rounded border border-red-900/50 text-red-400 hover:bg-red-900/20 disabled:opacity-50"
          >
            Forget token
          </button>
        )}

        <p className="text-[10px] text-[var(--text-dim)]">
          The other Wilkes serves its HTTP API on an address this computer can reach.
          Models download there, not here. {copy.note}
        </p>

        {error && (
          <div role="alert" className="p-2 bg-red-900/20 border border-red-900/50 rounded text-[10px] text-red-400 break-all">
            {error}
          </div>
        )}
      </div>
    </section>
  );
}
