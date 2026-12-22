import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { Check, X } from "react-feather";
import type { DictionaryStatus, LovmSettings, LovmStatus, ReaderCatalogue } from "../lib/lovm";
import { errorMessage } from "../lib/lovm/session";
import type { Settings } from "../lib/types";
import type { SearchApi } from "../services/api";
import { useSignalMeasurement } from "../hooks/useSignalMeasurement";
import { useReaderStore } from "../stores/useReaderStore";
import { useSettingsStore } from "../stores/useSettingsStore";
import { fileName } from "./DocumentEntryRow";
import LovmBesideModel from "./LovmBesideModel";
import LovmDecisions from "./LovmDecisions";
import { Disclosure } from "./LovmDisclosure";
import LovmExplainer from "./LovmExplainer";
import LovmReader, { useReaderInstall, type ReaderInstall } from "./LovmReader";
import LovmSignals, { LovmMeasure } from "./LovmSignals";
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

/** The models that add to what the reader can do alone. */
const EXTRAS: { role: Exclude<keyof LovmStatus, "reader" | "open_drafts">; label: string; gives: string; where: string }[] = [
  { role: "embedder", label: "Embedding model", gives: "Rough transitions, drift, repetition and filler", where: "Choose one under Semantic, Models." },
  { role: "generator", label: "Language model", gives: "Explanations, remarks and rewrites", where: "Choose one under Generation, LLMs." },
  { role: "style_embedder", label: "Style embedder", gives: "Shifts of voice", where: "Choose one under Voice, below." },
  { role: "verifier", label: "Reasoning checker", gives: "Sentences that do not seem to hold", where: "Choose one under Reasoning, below." },
  { role: "decider", label: "Decision model", gives: "Answers to your own questions about a draft", where: "Choose one under Decisions, below." },
];

/** How many documents a search for a baseline lists. */
const BASELINE_MATCHES = 8;

/** Everything LOVM is set up with. Like GenerationPanel, the one surface that
 *  shows while the feature is not ready, because it is what makes it ready. */
export default function LovmSettingsPanel({ api, settings, onUpdateSettings, visible }: Props) {
  const { lovm, reader } = settings;
  const [catalogue, setCatalogue] = useState<ReaderCatalogue | null>(null);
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
    lovm.enabled, reader.enabled, reader.engine, reader.model, lovm.style_embedder, lovm.verifier, lovm.explainer, lovm.decider, lovm.dictionary,
  ]);
  useEffect(() => {
    if (!visible) return;
    let current = true;
    const isCurrent = () => current;
    read("Could not list the reader models", api.getReaderCatalogue(), setCatalogue, isCurrent);
    read("Could not say which models are ready", api.lovmStatus(), setStatus, isCurrent);
    read("Could not list the feature dictionaries", api.lovmDictionaries(), setDictionaries, isCurrent);
    void refreshReady();
    return () => {
      current = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, visible, revision, configuration]);

  const shownAs = visible ? `${revision}:${configuration}` : null;
  const measurement = useSignalMeasurement(api, { revision: shownAs, following: true });
  const { report: signals, trust } = measurement;

  const patchLovm = (patch: Partial<LovmSettings>) => onUpdateSettings({ lovm: { ...lovm, ...patch } });
  const save = (patch: Partial<LovmSettings>) => {
    patchLovm(patch).catch(report("Could not save the setting"));
  };

  return (
    <div className="flex flex-col gap-5 p-1">
      <section>
        <h3 className={HEADING}>Look over my shoulder</h3>
        <div className={CARD}>
          <label className="flex cursor-pointer items-start gap-2.5">
            <input
              type="checkbox"
              aria-label="Read my drafts while I edit them"
              checked={lovm.enabled}
              onChange={(event) => save({ enabled: event.target.checked })}
              className="mt-0.5 h-3.5 w-3.5 accent-[var(--accent-blue)]"
            />
            <span className="text-xs text-[var(--text-main)]">
              Read my drafts while I edit them
              <span className="mt-0.5 block text-[10px] text-[var(--text-dim)]">
                A model reads the open document as a first-time reader would, and marks where they stumbled, lost the thread or
                were struck by something.
              </span>
            </span>
          </label>
          {status && (
            <ol aria-label="Setup" className="mt-3 space-y-3 border-t border-[var(--border-main)] pt-3">
              <Step done={status.reader} title="Choose a reader">
                <p className="text-[10px] text-[var(--text-dim)]">
                  {status.reader
                    ? catalogue?.models.find((model) => model.engine === reader.engine && model.model_id === reader.model)?.display_name
                      ?? reader.model
                    : "Pick a model below. Nothing shows in the editor without one."}
                </p>
              </Step>
              <Step done={trust !== null && trust !== "unmeasured" && Boolean(signals?.current)} title="Measure what it can be trusted to find">
                <LovmMeasure measurement={measurement} ready={status.reader} />
              </Step>
            </ol>
          )}
          {status && (
            <ul aria-label="Models that add to it" className="mt-3 space-y-1.5 border-t border-[var(--border-main)] pt-3 text-[10px]">
              {EXTRAS.map(({ role, label, gives, where }) => (
                <li key={role} className="flex justify-between gap-3">
                  <span className="text-[var(--text-muted)]">
                    {label}
                    <span className="block text-[var(--text-dim)]">{gives}</span>
                  </span>
                  <span className={`shrink-0 text-right ${status[role] ? "font-medium text-[var(--accent-green)]" : "text-[var(--text-dim)]"}`}>
                    {status[role] ? "Ready" : `Optional. ${where}`}
                  </span>
                </li>
              ))}
            </ul>
          )}
          <label className="mt-3 flex cursor-pointer items-center gap-2.5 border-t border-[var(--border-main)] pt-3">
            <input
              type="checkbox"
              checked={lovm.show_tentative}
              onChange={(event) => save({ show_tentative: event.target.checked })}
              className="h-3.5 w-3.5 accent-[var(--accent-blue)]"
            />
            <span className="text-xs text-[var(--text-main)]">Also show marks the reader is less sure of</span>
          </label>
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
        catalogue={catalogue}
        install={install}
        onUpdateSettings={onUpdateSettings}
      />

      {signals && <LovmSignals report={signals} />}

      <section className="flex flex-col gap-2">
        <h3 className="text-[10px] font-medium uppercase tracking-wider text-[var(--text-dim)]">Optional</h3>
        <Disclosure
          title="Reasoning"
          summary={catalogue?.verifiers.find(({ engine, model_id }) => engine === lovm.verifier?.engine && model_id === lovm.verifier.model)?.display_name ?? lovm.verifier?.model ?? "Off"}
        >
          <LovmBesideModel
            role="verifier"
            settings={lovm}
            engine={reader.engine}
            remote={settings.remote_reading?.enabled ?? false}
            ready={status?.verifier ?? false}
            catalogue={catalogue}
            install={install}
            onChange={patchLovm}
          />
          {lovm.verifier && (
            <LovmExplainer
              settings={lovm}
              engine={reader.engine}
              remote={settings.remote_reading?.enabled ?? false}
              catalogue={catalogue}
              install={install}
              onChange={patchLovm}
            />
          )}
        </Disclosure>
        <Disclosure
          title="Decisions"
          summary={catalogue?.deciders.find(({ engine, model_id }) => engine === lovm.decider?.engine && model_id === lovm.decider.model)?.display_name ?? lovm.decider?.model ?? "Off"}
        >
          <LovmBesideModel
            role="decider"
            settings={lovm}
            engine={reader.engine}
            remote={settings.remote_reading?.enabled ?? false}
            ready={status?.decider ?? false}
            catalogue={catalogue}
            install={install}
            onChange={patchLovm}
          />
          <LovmDecisions
            api={api}
            own={lovm.decisions}
            revision={shownAs}
            draft={status?.decider ? status.open_drafts[0] ?? null : null}
            onChange={(decisions) => patchLovm({ decisions })}
          />
        </Disclosure>
        <Disclosure title="Voice" summary={lovm.style_embedder?.model ?? "Off"}>
          <LovmStyleEmbedder api={api} selected={lovm.style_embedder} revision={shownAs} onChange={patchLovm} />
        </Disclosure>
        <Disclosure
          title="Your earlier writing"
          summary={lovm.baseline.length === 0 ? "None" : `${lovm.baseline.length} ${lovm.baseline.length === 1 ? "document" : "documents"}`}
        >
          <Baseline documents={lovm.baseline} onChange={(baseline) => save({ baseline })} />
        </Disclosure>
        <Disclosure
          title="Feature dictionary"
          summary={dictionaries.find(({ id }) => id === lovm.dictionary)?.display_name ?? lovm.dictionary ?? "None"}
        >
          <Dictionaries
            api={api}
            dictionaries={dictionaries}
            selected={lovm.dictionary}
            readerModel={reader.model}
            install={install}
            onSelect={(dictionary) => save({ dictionary })}
          />
        </Disclosure>
      </section>
    </div>
  );
}

function Step({ done, title, children }: { done: boolean; title: string; children: ReactNode }) {
  return (
    <li className="flex gap-2.5">
      <span
        role="img"
        aria-label={done ? "Done" : "To do"}
        className={`mt-px flex h-4 w-4 shrink-0 items-center justify-center rounded-full border ${
          done
            ? "border-[var(--accent-green-border)] bg-[var(--accent-green-muted)] text-[var(--accent-green)]"
            : "border-[var(--border-strong)]"
        }`}
      >
        {done && <Check size={10} />}
      </span>
      <div className="min-w-0 flex-1 space-y-1">
        <p className="text-xs text-[var(--text-main)]">{title}</p>
        {children}
      </div>
    </li>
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
    <div>
      <p className="text-[10px] text-[var(--text-dim)]">
        Splits what some readers hold into separate features, as a second way to measure tone.
      </p>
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
    </div>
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
      <div className="space-y-2">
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
  );
}
