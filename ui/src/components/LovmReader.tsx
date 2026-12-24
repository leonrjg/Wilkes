import { useCallback, useEffect, useState } from "react";
import type { ReaderCapability, ReaderCatalogue, ReaderEngine, ReaderSettings } from "../lib/lovm";
import { READER_ENGINES } from "../lib/lovm/labels";
import { errorMessage } from "../lib/lovm/session";
import type { Settings } from "../lib/types";
import type { SearchApi } from "../services/api";
import EnginePicker from "./EnginePicker";
import ModelCatalog, { formatModelBytes } from "./ModelCatalog";
import { LOVM_BUTTON } from "./LovmShared";
import type { DownloadProgress } from "./ModelDownloadBar";

/** An install on the reader's stream, which every model that reads shares.
 *  The events do not name what they are about, so what was
 *  asked for here is kept beside them. */
export interface ReaderInstall {
  /** "reader", another model's role, or null for one this window did not start. */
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

/** The reader the settings name, or the one to use when they name none. Null
 *  until the catalogue is here, and for a model that is not in it. */
export function readerInUse({ engine, model }: ReaderSettings, catalogue: ReaderCatalogue | null): ReaderCapability | null {
  if (!catalogue) return null;
  return catalogue.models.find((offered) => (model === null
    ? offered.engine === catalogue.engines[0] && offered.is_default
    : offered.engine === engine && offered.model_id === model)) ?? null;
}

/** Another reader than the one Wilkes picks: its engine, model and device. */
export default function LovmReader({ api, settings, catalogue, install, onUpdateSettings }: {
  api: SearchApi;
  settings: Settings;
  /** Null until the machine that reads has said what it can read with. */
  catalogue: ReaderCatalogue | null;
  install: ReaderInstall;
  onUpdateSettings: (patch: Partial<Settings>) => Promise<void>;
}) {
  const { reader, lovm } = settings;
  // The device is the machine's that reads, so there is none to choose here
  // when that is another Wilkes.
  const remote = settings.remote_reading?.enabled ?? false;
  const inUse = readerInUse(reader, catalogue);
  const [filter, setFilter] = useState("");
  // What is picked here and not in use yet. An engine is left only along with
  // its model, so that there is never one without the other.
  const [draft, setDraft] = useState<{ engine: ReaderEngine; modelId: string | null } | null>(null);
  const [sizes, setSizes] = useState<Record<string, number>>({});
  const [sizeFetchingFor, setSizeFetchingFor] = useState<string | null>(null);
  useEffect(() => setDraft(null), [reader.engine, reader.model]);

  const engine = draft?.engine ?? inUse?.engine ?? reader.engine;
  const listed = (catalogue?.models ?? [])
    .filter((model) => model.engine === engine)
    .map((model) => ({ ...model, size_bytes: model.size_bytes ?? sizes[model.model_id] ?? null }));
  const selectedId = draft ? draft.modelId : inUse?.model_id ?? null;
  const selected = listed.find((model) => model.model_id === selectedId) ?? null;
  const current = reader.engine === engine && reader.model !== null && reader.model === selectedId;

  const patchReader = (patch: Partial<Settings["reader"]>) =>
    onUpdateSettings({ reader: { ...reader, ...patch } });

  const choose = async (model: ReaderCapability) => {
    setDraft({ engine: model.engine, modelId: model.model_id });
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

  const changeEngine = (next: ReaderEngine) => {
    if (next === engine) return;
    const first = catalogue?.models.find((model) => model.engine === next && model.is_default);
    setDraft({ engine: next, modelId: first?.model_id ?? null });
  };

  const act = () => {
    if (!selected) return;
    const chosen = () => patchReader({ engine: selected.engine, model: selected.model_id });
    // Nothing loads while drafts are not read, so there is no end to wait for.
    if (!lovm.enabled) chosen().catch(install.fail);
    // Saving another one is what loads it; asking for the load as well would
    // queue a second install.
    else if (current) void install.begin("reader", () => api.loadReaderModel(), true);
    else void install.begin("reader", chosen);
  };

  const action = (() => {
    if (!selected) return "Select a model";
    if (current && lovm.enabled) return "Reload the reader";
    return lovm.enabled && !selected.is_cached ? "Download and read with it" : "Read with this model";
  })();

  return (
    <div className="flex flex-col gap-3">
      {/* Also where there is one, if it is not the one chosen: an engine picked
          for another machine is left by picking this one's. */}
      {catalogue && catalogue.engines.some((offered) => offered !== engine) && (
        <EnginePicker
          title="Reader engine"
          label="Reader engine"
          engines={catalogue.engines}
          selected={engine}
          describe={READER_ENGINES}
          disabled={install.busy}
          onChange={changeEngine}
        />
      )}
      <ModelCatalog
        title="Reader model"
        catalogKey={`reader:${engine}`}
        models={listed}
        filter={filter}
        selectedModelId={selectedId}
        activeModelId={lovm.enabled && reader.engine === engine ? reader.model : null}
        sizeFetchingFor={sizeFetchingFor}
        disabled={install.busy}
        emptyMessage="No reader models found"
        onFilterChange={setFilter}
        onSelect={(model) => void choose(model)}
        note={(model) => (
          <ModelMemory resident={model.resident_bytes} machine={catalogue?.memory_bytes ?? null} remote={remote} />
        )}
      />
      {engine === "transformers" && !remote && (
        <label className="flex flex-col gap-1">
          <span className="text-xs text-[var(--text-muted)]">Device</span>
          <select
            value={reader.device ?? "auto"}
            disabled={install.busy}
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
      <button
        type="button"
        disabled={install.busy || !selected || (current && !lovm.enabled)}
        onClick={act}
        className={`self-start ${LOVM_BUTTON}`}
      >
        {action}
      </button>
    </div>
  );
}
