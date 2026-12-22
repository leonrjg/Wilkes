import { useCallback, useEffect, useState } from "react";
import type { ReaderCapability, ReaderCatalogue, ReaderEngine } from "../lib/lovm";
import { OPERATIONS, READER_ENGINES } from "../lib/lovm/labels";
import { errorMessage } from "../lib/lovm/session";
import type { Settings } from "../lib/types";
import type { SearchApi } from "../services/api";
import { useReaderStore } from "../stores/useReaderStore";
import EnginePicker from "./EnginePicker";
import ModelCatalog, { formatModelBytes } from "./ModelCatalog";
import ModelDownloadBar, { downloadLabel, type DownloadProgress } from "./ModelDownloadBar";
import { PaneError } from "./PaneError";

/** An install on the reader's stream, which its model and the feature
 *  dictionaries share. The events do not name what they are about, so what was
 *  asked for here is kept beside them. */
export interface ReaderInstall {
  /** A dictionary's id, "reader", or null for one this window did not start. */
  subject: string | null;
  busy: boolean;
  progress: DownloadProgress | null;
  /** What it is doing when that is not downloading. */
  setup: string | null;
  error: string | null;
  /** Run the command that starts one. It stays busy until the stream ends it,
   *  or until the command does where that is what it waits for. */
  begin(subject: string, command: () => Promise<unknown>, endsWithCommand?: boolean): Promise<void>;
  fail(error: unknown): void;
}

export function useReaderInstall(api: SearchApi, onSettled: () => void): ReaderInstall {
  const [state, setState] = useState<Pick<ReaderInstall, "subject" | "busy" | "progress" | "setup" | "error">>({
    subject: null, busy: false, progress: null, setup: null, error: null,
  });

  const settle = useCallback((error: string | null) => {
    setState({ subject: null, busy: false, progress: null, setup: null, error });
  }, []);
  const fail = useCallback((error: unknown) => {
    console.error("Reader install failed:", error);
    settle(errorMessage(error));
  }, [settle]);

  useEffect(() => {
    let mounted = true;
    const unlisteners: Array<() => void> = [];
    const track = (subscribe: Promise<() => void>, label: string) => {
      subscribe
        .then((unlisten) => {
          if (mounted) unlisteners.push(unlisten);
          else unlisten();
        })
        .catch((cause) => console.error(`${label} subscription failed:`, cause));
    };
    track(api.onReaderProgress((event) => {
      if (!mounted) return;
      if ("Download" in event) {
        const { bytes_received, total_bytes } = event.Download;
        setState((current) => ({
          ...current,
          busy: true,
          setup: null,
          progress: { received: bytes_received, total: total_bytes },
        }));
      } else if ("Setup" in event) {
        setState((current) => ({ ...current, busy: true, setup: event.Setup }));
      }
    }), "onReaderProgress");
    track(api.onReaderDone(() => {
      if (!mounted) return;
      settle(null);
      onSettled();
    }), "onReaderDone");
    track(api.onReaderError((error) => {
      if (!mounted) return;
      fail(error.message);
      onSettled();
    }), "onReaderError");
    return () => {
      mounted = false;
      unlisteners.forEach((unlisten) => unlisten());
    };
  }, [api, fail, onSettled, settle]);

  const begin = async (subject: string, command: () => Promise<unknown>, endsWithCommand = false) => {
    setState({ subject, busy: true, progress: null, setup: null, error: null });
    try {
      await command();
      if (endsWithCommand) {
        settle(null);
        onSettled();
      }
    } catch (error) {
      fail(error);
    }
  };

  return { ...state, begin, fail };
}

/** The share of the machine's memory past which a reader crowds out the rest:
 *  it needs room to work in beside its own weights. */
const MEMORY_LIMIT = 2 / 3;

/** What a model will occupy beside what the machine has. Nothing while either
 *  is unknown. */
export function ModelMemory({ resident, machine, remote }: { resident: number | null; machine: number | null; remote: boolean }) {
  if (resident === null || machine === null) return null;
  const size = (bytes: number) => formatModelBytes(bytes).replace(".0 GB", " GB");
  const heavy = resident > machine * MEMORY_LIMIT;
  return (
    <span className={`ml-3.5 mt-0.5 text-[9px] ${heavy ? "text-[var(--accent-amber)]" : "text-[var(--text-dim)]"}`}>
      {size(resident)} of {size(machine)} memory
      {heavy && `. May slow ${remote ? "that" : "this"} computer down.`}
    </span>
  );
}

/** The reading model: which one, whether it is here, and getting it. The
 *  counterpart of GenerationPanel for the model that reads. */
export default function LovmReader({ api, settings, catalogue, install, onUpdateSettings }: {
  api: SearchApi;
  settings: Settings;
  /** Null until the machine that reads has said what it can read with. */
  catalogue: ReaderCatalogue | null;
  install: ReaderInstall;
  onUpdateSettings: (patch: Partial<Settings>) => Promise<void>;
}) {
  const { reader } = settings;
  // The device is the machine's that reads, so there is none to choose here
  // when that is another Wilkes.
  const remote = settings.remote_reading?.enabled ?? false;
  const ready = useReaderStore((state) => state.ready);
  const [filter, setFilter] = useState("");
  const [draftModelId, setDraftModelId] = useState<string | null>(reader.model);
  const [sizes, setSizes] = useState<Record<string, number>>({});
  const [sizeFetchingFor, setSizeFetchingFor] = useState<string | null>(null);

  const [changingEngine, setChangingEngine] = useState(false);
  const busy = install.busy || changingEngine;

  // Nothing chosen or measured under one engine carries over to another.
  useEffect(() => setSizes({}), [reader.engine]);
  useEffect(() => setDraftModelId(reader.model), [reader.engine, reader.model]);

  // The list is read again for a new engine; until it is here, the models of
  // the old one are not on offer.
  const offered = (catalogue?.models ?? []).filter((model) => model.engine === reader.engine);
  const selectedId = draftModelId ?? offered.find((model) => model.is_default)?.model_id ?? null;
  const listed = offered.map((model) => ({ ...model, size_bytes: model.size_bytes ?? sizes[model.model_id] ?? null }));
  const selected = listed.find((model) => model.model_id === selectedId) ?? null;
  const current = reader.enabled && reader.model === selectedId;

  const patchReader = (patch: Partial<Settings["reader"]>) =>
    onUpdateSettings({ reader: { ...reader, ...patch } });

  const choose = async (model: ReaderCapability) => {
    setDraftModelId(model.model_id);
    if (model.is_cached || model.size_bytes !== null) return;
    setSizeFetchingFor(model.model_id);
    try {
      const size = await api.getReaderModelSize(model.model_id);
      setSizes((known) => ({ ...known, [model.model_id]: size }));
    } catch (error) {
      install.fail(error);
    } finally {
      setSizeFetchingFor(null);
    }
  };

  const changeEngine = (engine: ReaderEngine) => {
    if (engine === reader.engine) return;
    setChangingEngine(true);
    patchReader({ engine, model: null })
      .then(() => useReaderStore.getState().refreshReady())
      .catch(install.fail)
      .finally(() => setChangingEngine(false));
  };

  const act = () => {
    if (!selectedId) return;
    // Persisting a new selection is the single trigger for its first load;
    // asking for the load as well would queue a second install.
    if (current) void install.begin("reader", () => api.loadReaderModel(), true);
    else void install.begin("reader", () => patchReader({ enabled: true, model: selectedId }));
  };

  // One nobody here started is the reader's: a settings change loads it too.
  const installing = install.busy && (install.subject === null || install.subject === "reader");
  const status = installing && install.progress
    ? downloadLabel(install.progress)
    : installing
      ? install.setup ?? "Preparing…"
      : reader.enabled ? (ready ? "Ready" : "Not ready") : "Off";

  const action = (() => {
    if (installing) return "Preparing…";
    if (!selected) return "Select a model";
    if (!selected.is_cached) return "Download and read with it";
    return current ? "Reload the reader" : "Read with this model";
  })();

  return (
    <section className="flex flex-col gap-3">
      {/* Also where there is one, if it is not the one chosen: an engine picked
          for another machine is left by picking this one's. */}
      {catalogue && catalogue.engines.some((engine) => engine !== reader.engine) && (
        <EnginePicker
          title="Reader engine"
          label="Reader engine"
          engines={catalogue.engines}
          selected={reader.engine}
          describe={READER_ENGINES}
          disabled={busy}
          onChange={changeEngine}
        />
      )}
      <ModelCatalog
        title="Reader model"
        catalogKey={`reader:${reader.engine}`}
        models={listed}
        filter={filter}
        selectedModelId={selectedId}
        activeModelId={reader.enabled ? reader.model : null}
        sizeFetchingFor={sizeFetchingFor}
        disabled={busy}
        emptyMessage="No reader models found"
        onFilterChange={setFilter}
        onSelect={(model) => void choose(model)}
        note={(model) => (
          <ModelMemory resident={model.resident_bytes} machine={catalogue?.memory_bytes ?? null} remote={remote} />
        )}
      />
      {selected && (
        <p className="selectable px-1 text-[10px] text-[var(--text-dim)]">
          Provides {selected.operations.map((operation) => OPERATIONS[operation]).join(", ")}.
          {" "}{selected.layers} layers, {selected.context_length.toLocaleString()} tokens of context.
        </p>
      )}
      <div className="flex flex-col gap-3 rounded-xl border border-[var(--border-main)] bg-[var(--bg-active)]/30 p-3">
        {reader.engine === "transformers" && !remote && (
          <label className="flex flex-col gap-1">
            <span className="text-xs text-[var(--text-muted)]">Device</span>
            <select
              value={reader.device ?? "auto"}
              disabled={busy}
              onChange={(event) => {
                const device = event.target.value === "auto" ? null : event.target.value;
                patchReader({ device }).catch(install.fail);
              }}
              className="w-full rounded border border-[var(--border-main)] bg-[var(--bg-app)] px-2.5 py-1.5 text-xs text-[var(--text-main)]"
            >
              <option value="auto">Auto (GPU preferred)</option>
              <option value="mps">Require Metal</option>
              <option value="cuda">Require CUDA</option>
              <option value="cpu">CPU</option>
            </select>
          </label>
        )}
        <div className="flex items-center justify-between px-1 text-[10px]">
          <span className="text-[var(--text-muted)]">Reader status</span>
          <span className={status === "Ready" ? "font-medium text-emerald-500" : "text-[var(--text-dim)]"}>
            {status}
          </span>
        </div>
        {installing && install.progress && <ModelDownloadBar progress={install.progress} />}
        <button
          type="button"
          disabled={busy || !selected}
          onClick={act}
          // The one in use needs nothing done to it.
          className={current && ready
            ? "w-full rounded-lg border border-[var(--border-main)] py-1.5 text-xs text-[var(--text-muted)] hover:bg-[var(--bg-active)] hover:text-[var(--text-main)] disabled:opacity-50"
            : "w-full rounded-lg bg-[var(--accent-blue)] py-2 text-xs font-semibold text-white shadow-sm transition-all hover:bg-[var(--accent-blue-hover)] active:scale-[0.98] disabled:opacity-50"}
        >
          {action}
        </button>
        {reader.enabled && (
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              patchReader({ enabled: false })
                .then(() => useReaderStore.getState().refreshReady())
                .catch(install.fail);
            }}
            className="text-xs text-[var(--text-muted)] hover:text-[var(--text-main)] disabled:opacity-50"
          >
            Turn the reader off
          </button>
        )}
        {install.error && <PaneError title="The install did not finish" detail={install.error} />}
      </div>
    </section>
  );
}
