import { useCallback, useEffect, useMemo, useState } from "react";
import { X } from "react-feather";
import type { DictionaryStatus, LovmSettings, LovmStatus, ReaderCapability } from "../lib/lovm";
import { errorMessage } from "../lib/lovm/session";
import type { Settings } from "../lib/types";
import type { SearchApi } from "../services/api";
import { useReaderStore } from "../stores/useReaderStore";
import { useSettingsStore } from "../stores/useSettingsStore";
import { fileName } from "./DocumentEntryRow";
import LovmReader, { useReaderInstall, type ReaderInstall } from "./LovmReader";
import LovmSignals from "./LovmSignals";
import LovmStyleEmbedder from "./LovmStyleEmbedder";
import { formatModelBytes } from "./ModelCatalog";
import ModelDownloadBar from "./ModelDownloadBar";
import { PaneError } from "./PaneError";

interface Props {
  api: SearchApi;
  settings: Settings;
  onUpdateSettings: (patch: Partial<Settings>) => Promise<void>;
  /** The modal stays mounted while hidden; what the panel shows is read when
   *  it is. */
  visible: boolean;
}

const HEADING = "mb-2 text-[10px] font-medium uppercase tracking-wider text-[var(--text-dim)]";
const CARD = "rounded-lg border border-[var(--border-main)] bg-[var(--bg-input)] p-3";

const ROLES: { role: Exclude<keyof LovmStatus, "reader_engines" | "memory_bytes">; label: string; without: string }[] = [
  { role: "reader", label: "Reader", without: "Nothing shows in the editor without one." },
  { role: "embedder", label: "Embedding model", without: "No flow, drift, repetition or filler. Choose one under Semantic, Models." },
  { role: "style_embedder", label: "Style embedder", without: "No voice shifts." },
  { role: "generator", label: "Language model", without: "No explanations, remarks or rewrites. Choose one under Generation, LLMs." },
];

/** How many documents a search for a baseline lists. */
const BASELINE_MATCHES = 8;

/** Everything LOVM is set up with. Like GenerationPanel, the one surface that
 *  shows while the feature is not ready, because it is what makes it ready. */
export default function LovmSettingsPanel({ api, settings, onUpdateSettings, visible }: Props) {
  const { lovm, reader } = settings;
  const [models, setModels] = useState<ReaderCapability[]>([]);
  const [status, setStatus] = useState<LovmStatus | null>(null);
  const [dictionaries, setDictionaries] = useState<DictionaryStatus[]>([]);
  const [revision, setRevision] = useState(0);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const refreshReady = useReaderStore((state) => state.refreshReady);

  const refresh = useCallback(() => {
    setRevision((current) => current + 1);
    void refreshReady();
  }, [refreshReady]);
  const install = useReaderInstall(api, refresh);

  const report = (title: string) => (cause: unknown) => {
    console.error(`LOVM: ${title}:`, cause);
    setErrors((current) => ({ ...current, [title]: errorMessage(cause) }));
  };
  const read = <T,>(title: string, ask: Promise<T>, show: (answer: T) => void, isCurrent: () => boolean) => {
    ask.then(
      (answer) => {
        if (!isCurrent()) return;
        show(answer);
        setErrors(({ [title]: _, ...others }) => others);
      },
      (cause) => {
        if (isCurrent()) report(title)(cause);
      },
    );
  };

  // What is available depends on every model chosen here, so any of them
  // changing reads it all again.
  const configuration = JSON.stringify([
    reader.enabled, reader.engine, reader.model, lovm.style_embedder, lovm.dictionary,
  ]);
  useEffect(() => {
    if (!visible) return;
    let current = true;
    const isCurrent = () => current;
    read("Could not list the reader models", api.listReaderModels(), setModels, isCurrent);
    read("Could not say which models are ready", api.lovmStatus(), setStatus, isCurrent);
    read("Could not list the feature dictionaries", api.lovmDictionaries(), setDictionaries, isCurrent);
    void refreshReady();
    return () => {
      current = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, visible, revision, configuration]);

  const shownAs = visible ? `${revision}:${configuration}` : null;

  const patchLovm = (patch: Partial<LovmSettings>) => onUpdateSettings({ lovm: { ...lovm, ...patch } });
  const save = (patch: Partial<LovmSettings>) => {
    patchLovm(patch).catch(report("Could not save the setting"));
  };

  return (
    <div className="flex flex-col gap-5 p-1">
      <section>
        <h3 className={HEADING}>Look over my shoulder</h3>
        <div className={`space-y-3 ${CARD}`}>
          <label className="flex cursor-pointer items-center gap-2.5">
            <input
              type="checkbox"
              checked={lovm.enabled}
              onChange={(event) => save({ enabled: event.target.checked })}
              className="h-3.5 w-3.5 accent-[var(--accent-blue)]"
            />
            <span className="text-xs text-[var(--text-main)]">Read my drafts while I edit them</span>
          </label>
          <label className="flex cursor-pointer items-center gap-2.5">
            <input
              type="checkbox"
              checked={lovm.show_tentative}
              onChange={(event) => save({ show_tentative: event.target.checked })}
              className="h-3.5 w-3.5 accent-[var(--accent-blue)]"
            />
            <span className="text-xs text-[var(--text-main)]">Show badges that rest only on tentative signals</span>
          </label>
          {status && (
            <ul className="space-y-1 border-t border-[var(--border-main)] pt-3 text-[10px]">
              {ROLES.map(({ role, label, without }) => (
                <li key={role} className="flex justify-between gap-3">
                  <span className="text-[var(--text-muted)]">{label}</span>
                  <span className={status[role] ? "font-medium text-emerald-500" : "text-right text-[var(--text-dim)]"}>
                    {status[role] ? "Ready" : `Not ready. ${without}`}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </section>

      {Object.entries(errors).map(([title, detail]) => (
        <PaneError
          key={title}
          title={title}
          detail={detail}
          onDismiss={() => setErrors(({ [title]: _, ...others }) => others)}
        />
      ))}

      <LovmReader
        api={api}
        settings={settings}
        models={models}
        status={status}
        install={install}
        onUpdateSettings={onUpdateSettings}
      />

      <LovmStyleEmbedder api={api} selected={lovm.style_embedder} revision={shownAs} onChange={patchLovm} />

      <Dictionaries
        api={api}
        dictionaries={dictionaries}
        selected={lovm.dictionary}
        readerModel={reader.model}
        install={install}
        onSelect={(dictionary) => save({ dictionary })}
      />

      <Baseline documents={lovm.baseline} onChange={(baseline) => save({ baseline })} />

      <LovmSignals api={api} revision={shownAs} />
    </div>
  );
}

function Dictionaries({ api, dictionaries, selected, readerModel, install, onSelect }: {
  api: SearchApi;
  dictionaries: DictionaryStatus[];
  selected: string | null;
  readerModel: string | null;
  install: ReaderInstall;
  onSelect(id: string | null): void;
}) {
  return (
    <section>
      <h3 className={HEADING}>Feature dictionary</h3>
      <div role="radiogroup" aria-label="Feature dictionary" className="flex flex-col gap-1">
        <label className="flex cursor-pointer items-center gap-2 p-2 text-[11px] text-[var(--text-main)]">
          <input
            type="radio"
            name="lovm-dictionary"
            checked={selected === null}
            onChange={() => onSelect(null)}
            className="accent-[var(--accent-blue)]"
          />
          None
        </label>
        {dictionaries.map((dictionary) => {
          const installing = install.busy && install.subject === dictionary.id;
          return (
            <div key={dictionary.id} className={`space-y-1 text-[10px] ${CARD}`}>
              <div className="flex items-center gap-2">
                <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-[11px] text-[var(--text-main)]">
                  <input
                    type="radio"
                    name="lovm-dictionary"
                    checked={selected === dictionary.id}
                    disabled={!dictionary.installed}
                    onChange={() => onSelect(dictionary.id)}
                    className="accent-[var(--accent-blue)]"
                  />
                  {dictionary.display_name}
                </label>
                {!dictionary.installed && (
                  <button
                    type="button"
                    aria-label={`Download ${dictionary.display_name}`}
                    disabled={install.busy}
                    onClick={() => void install.begin(dictionary.id, () => api.lovmInstallDictionary(dictionary.id))}
                    className="shrink-0 rounded border border-[var(--border-main)] px-2 py-1 text-[var(--text-main)] hover:bg-[var(--bg-active)] disabled:opacity-50"
                  >
                    {installing ? install.setup ?? "Downloading…" : `Download ${formatModelBytes(dictionary.size_bytes)}`}
                  </button>
                )}
              </div>
              <p className="selectable text-[var(--text-muted)]">
                {formatModelBytes(dictionary.size_bytes)} · {dictionary.license} · {dictionary.repository}
              </p>
              <p className="text-[var(--text-dim)]">
                {dictionary.width.toLocaleString()} features, {dictionary.sparsity} active at a time, at{" "}
                {dictionary.layers.length === 1 ? "layer" : "layers"} {dictionary.layers.join(", ")}
              </p>
              <p className="text-[var(--text-dim)]">
                {dictionary.fit !== null
                  ? `Fit: reconstructs ${Math.round(dictionary.fit * 100)}% of what your reader holds`
                  : dictionary.installed ? "Fit: not measured" : "Fit is measured when it is installed"}
              </p>
              {readerModel !== dictionary.reader && (
                <p className="text-[var(--accent-amber)]">
                  Trained on {dictionary.reader}, {readerModel ? `not on your reader ${readerModel}` : "which is not chosen as your reader"}.
                </p>
              )}
              {installing && install.progress && <ModelDownloadBar progress={install.progress} />}
            </div>
          );
        })}
        {dictionaries.length === 0 && (
          <p className="py-2 text-center text-xs text-[var(--text-muted)]">No feature dictionaries found</p>
        )}
      </div>
    </section>
  );
}

/** The writer's earlier documents, picked from the folder the library is
 *  showing. */
function Baseline({ documents, onChange }: { documents: string[]; onChange(documents: string[]): void }) {
  const files = useSettingsStore((state) => state.fileList);
  const [search, setSearch] = useState("");
  const matches = useMemo(() => {
    const words = search.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (words.length === 0) return [];
    return files
      .filter((file) => !documents.includes(file.path))
      .filter((file) => {
        const name = `${file.title ?? ""} ${fileName(file.path)}`.toLowerCase();
        return words.every((word) => name.includes(word));
      })
      .slice(0, BASELINE_MATCHES);
  }, [documents, files, search]);

  return (
    <section>
      <h3 className={HEADING}>Your earlier writing</h3>
      <div className={`space-y-2 ${CARD}`}>
        <p className="text-[10px] text-[var(--text-dim)]">
          Documents you wrote. Scores are put beside your usual ones, and signals are measured on your own text.
        </p>
        {documents.length > 0 && (
          <ul className="space-y-1">
            {documents.map((path) => (
              <li key={path} className="flex items-center gap-2 rounded bg-[var(--bg-active)] px-2 py-1 text-[11px]">
                <span className="min-w-0 flex-1 truncate text-[var(--text-main)]" title={path}>{fileName(path)}</span>
                <button
                  type="button"
                  aria-label={`Remove ${fileName(path)} from your earlier writing`}
                  onClick={() => onChange(documents.filter((document) => document !== path))}
                  className="text-[var(--text-dim)] hover:text-[var(--text-main)]"
                >
                  <X size={12} />
                </button>
              </li>
            ))}
          </ul>
        )}
        <input
          type="search"
          aria-label="Find a document you wrote"
          placeholder="Find a document in the open folder…"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          className="w-full rounded border border-[var(--border-main)] bg-[var(--bg-app)] px-2.5 py-1.5 text-xs text-[var(--text-main)] placeholder-[var(--text-dim)] focus:border-[var(--accent-blue)] focus:outline-none"
        />
        {search.trim() !== "" && (
          <ul className="space-y-0.5">
            {matches.map((file) => (
              <li key={file.path}>
                <button
                  type="button"
                  title={file.path}
                  onClick={() => {
                    onChange([...documents, file.path]);
                    setSearch("");
                  }}
                  className="w-full truncate rounded px-2 py-1 text-left text-[11px] text-[var(--text-main)] hover:bg-[var(--bg-active)]"
                >
                  {file.title ?? fileName(file.path)}
                </button>
              </li>
            ))}
            {matches.length === 0 && (
              <li className="px-2 py-1 text-[11px] text-[var(--text-muted)]">No document here matches</li>
            )}
          </ul>
        )}
      </div>
    </section>
  );
}
