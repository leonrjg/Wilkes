import { useCallback, useEffect, useMemo, useState } from "react";
import { Activity, BookOpen, CheckSquare, Cpu, Feather, FileText, GitBranch, X } from "react-feather";
import type { LovmSettings, LovmStatus, ReaderCapability, ReaderCatalogue, Verifier } from "../lib/lovm";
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
import LovmReader, { readerInUse, useReaderInstall } from "./LovmReader";
import { LOVM_BUTTON, LOVM_HEADING } from "./LovmShared";
import LovmSignals, { LovmMeasure } from "./LovmSignals";
import LovmStyleEmbedder from "./LovmStyleEmbedder";
import { formatModelBytes } from "./ModelCatalog";
import ModelDownloadBar, { downloadLabel } from "./ModelDownloadBar";
import { PaneError } from "./PaneError";

interface Props {
  api: SearchApi;
  settings: Settings;
  onUpdateSettings: (patch: Partial<Settings>) => Promise<void>;
  /** The modal stays mounted while hidden; what the panel shows is read when
   *  it is. */
  visible: boolean;
}

const CATALOGUE_ERROR = "Could not list the reader models";
const STATUS_ERROR = "Could not say which models are ready";
const GROUP = "divide-y divide-[var(--border-main)] rounded-lg border border-[var(--border-main)] bg-[var(--bg-input)]";

/** Models chosen for the rest of Wilkes that LOVM draws on too. */
const SHARED: { role: "embedder" | "generator"; adds: string }[] = [
  { role: "embedder", adds: "An embedding model (Semantic, Models) adds rough transitions, drift, repetition and filler." },
  { role: "generator", adds: "A language model (Generation, LLMs) adds explanations, remarks and rewrites." },
];

/** How many documents a search for a baseline lists. */
const BASELINE_MATCHES = 8;

/** Everything LOVM is set up with. Like GenerationPanel, the one surface that
 *  shows while the feature is not ready, because it is what makes it ready. */
export default function LovmSettingsPanel({ api, settings, onUpdateSettings, visible }: Props) {
  const { lovm, reader } = settings;
  const [catalogue, setCatalogue] = useState<ReaderCatalogue | null>(null);
  const [status, setStatus] = useState<LovmStatus | null>(null);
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
    lovm.enabled, reader.engine, reader.model, lovm.style_embedder, lovm.verifier, lovm.decider,
  ]);
  useEffect(() => {
    if (!visible) return;
    let current = true;
    const isCurrent = () => current;
    read(CATALOGUE_ERROR, api.getReaderCatalogue(), setCatalogue, isCurrent);
    read(STATUS_ERROR, api.lovmStatus(), setStatus, isCurrent);
    void refreshReady();
    return () => {
      current = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, visible, revision, configuration]);

  const shownAs = visible ? `${revision}:${configuration}` : null;
  const measurement = useSignalMeasurement(api, { revision: shownAs, following: true });
  const { report: signals } = measurement;

  const patchLovm = (patch: Partial<LovmSettings>) => onUpdateSettings({ lovm: { ...lovm, ...patch } });
  const save = (patch: Partial<LovmSettings>) => {
    patchLovm(patch).catch(report("Could not save the setting"));
  };

  const remote = settings.remote_reading?.enabled ?? false;
  const inUse = readerInUse(reader, catalogue);
  const name = inUse?.display_name ?? reader.model ?? "";
  // Without a model there is nothing to read with, whatever was switched on.
  const on = lovm.enabled && reader.model !== null;
  const turnOn = () => {
    const enabled = { ...lovm, enabled: true };
    // Saving it is what downloads and loads the reader.
    if (reader.model !== null) void install.begin("reader", () => onUpdateSettings({ lovm: enabled }));
    else if (inUse) {
      void install.begin("reader", () => onUpdateSettings({
        reader: { ...reader, engine: inUse.engine, model: inUse.model_id },
        lovm: enabled,
      }));
    }
  };
  // One nobody here started is the reader's: a settings change loads it too.
  const installing = install.busy && (install.subject === null || install.subject === "reader");
  const setupHint = () => {
    if (!catalogue) return errors[CATALOGUE_ERROR] ? "Reader list unavailable." : "Checking available readers…";
    if (!inUse) {
      if (reader.model) return "The saved reader is missing from the catalogue.";
      return catalogue.models.length ? "Choose a model under Reader to get started." : "No reader models are available.";
    }
    if (inUse.is_cached) return `Reads with ${name}.`;
    const size = inUse.size_bytes === null ? "" : ` (${formatModelBytes(inUse.size_bytes)})`;
    return `Turning it on downloads ${name}${size} and gets it ready.`;
  };
  const nameOf = (models: ReaderCapability[] | undefined, chosen: Verifier | null) =>
    models?.find(({ engine, model_id }) => engine === chosen?.engine && model_id === chosen.model)?.display_name
      ?? chosen?.model ?? "Off";

  return (
    <div className="flex flex-col gap-5 p-1">
      <section>
        <div className="flex items-center gap-3 pb-3">
          <span className="rounded-lg bg-[var(--accent-blue-muted)] p-2 text-[var(--accent-blue)]">
            <BookOpen size={20} aria-hidden="true" />
          </span>
          <div>
            <h3 className="text-sm font-semibold text-[var(--text-main)]">Look over my shoulder</h3>
            <p className="mt-0.5 text-xs leading-relaxed text-[var(--text-muted)]">
              See where a first-time reader might stumble, lose the thread or find a passage striking.
            </p>
          </div>
        </div>
        <div className={GROUP}>
          <label className="flex cursor-pointer items-center justify-between gap-3 p-3">
            <span className="text-xs font-medium text-[var(--text-main)]">
              Read my drafts while I edit them
              {remote && (
                <span className="mt-1 block text-[11px] font-normal text-[var(--accent-amber)]">
                  Draft text goes to your configured reading host.
                </span>
              )}
            </span>
            <input
              type="checkbox"
              aria-label="Read my drafts while I edit them"
              checked={on}
              disabled={!on && ((inUse === null && reader.model === null) || install.busy)}
              onChange={(event) => (event.target.checked ? turnOn() : save({ enabled: false }))}
              className="peer sr-only"
            />
            <span aria-hidden="true" className="flex h-5 w-9 shrink-0 items-center rounded-full bg-[var(--text-dim)] p-0.5 peer-checked:justify-end peer-checked:bg-[var(--accent-blue)] peer-focus-visible:ring-2 peer-focus-visible:ring-[var(--accent-blue)] peer-focus-visible:ring-offset-2 peer-disabled:opacity-40">
              <span className="h-4 w-4 rounded-full bg-white shadow-sm" />
            </span>
          </label>
          <div role="group" aria-label="State of the reader" aria-live="polite" className="space-y-2 bg-[var(--bg-active)] px-3 py-2.5 text-[11px] leading-relaxed text-[var(--text-muted)] [overflow-wrap:anywhere]">
            {installing ? (
              <>
                <p className="text-[var(--text-muted)]">
                  {install.progress ? downloadLabel(install.progress) : install.setup ?? "Preparing…"}
                </p>
                {install.progress && <ModelDownloadBar progress={install.progress} />}
              </>
            ) : !on ? (
              <div>
                <p>{setupHint()}</p>
                {inUse && <p>Wilkes tests the reader on sample essays before showing marks in your drafts.</p>}
              </div>
            ) : status && !status.reader ? (
              <div className="flex items-start justify-between gap-3">
                <p className="text-[var(--accent-amber)]">{name} is not loaded.</p>
                <button
                  type="button"
                  disabled={install.busy}
                  onClick={() => void install.begin("reader", () => api.loadReaderModel(), true)}
                  className={`shrink-0 ${LOVM_BUTTON}`}
                >
                  Load it
                </button>
              </div>
            ) : status ? (
              <LovmMeasure measurement={measurement} name={name} />
            ) : (
              <p>{errors[STATUS_ERROR] ? "Reader status unavailable." : "Checking reader status…"}</p>
            )}
          </div>
          {install.error && <div className="p-3"><PaneError title="The install did not finish" detail={install.error} /></div>}
          {on && (
            <label className="flex cursor-pointer items-center gap-2.5 p-3">
              <input
                type="checkbox"
                checked={lovm.show_tentative}
                onChange={(event) => save({ show_tentative: event.target.checked })}
                className="h-3.5 w-3.5 accent-[var(--accent-blue)]"
              />
              <span className="text-xs text-[var(--text-main)]">Also show marks the reader is less sure of</span>
            </label>
          )}
          <Disclosure icon={Cpu} title="Reader" summary={name} description="Choose the model and how it runs.">
            <LovmReader api={api} settings={settings} catalogue={catalogue} install={install} onUpdateSettings={onUpdateSettings} />
          </Disclosure>
          {on && signals && status?.reader && (
            <Disclosure icon={Activity} title="What it can notice" description="Review results on sample essays." summary={`${signals.signals.filter(({ available }) => available).length} of ${signals.signals.length}`}>
              <LovmSignals measurement={measurement} report={signals} />
            </Disclosure>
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

      {on && (
        <section className="space-y-2">
          <h3 className={LOVM_HEADING}>Optional checks</h3>
          <div className={GROUP}>
            <Disclosure icon={GitBranch} title="Reasoning" description="Flag claims that may not follow." summary={nameOf(catalogue?.verifiers, lovm.verifier)}>
              <LovmBesideModel
                role="verifier"
                settings={lovm}
                engine={reader.engine}
                remote={remote}
                ready={status?.verifier ?? false}
                catalogue={catalogue}
                install={install}
                onChange={patchLovm}
              />
            </Disclosure>
            <Disclosure icon={CheckSquare} title="Decisions" description="Ask your own questions about the draft." summary={nameOf(catalogue?.deciders, lovm.decider)}>
              <LovmBesideModel
                role="decider"
                settings={lovm}
                engine={reader.engine}
                remote={remote}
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
          </div>
          <h3 className={`${LOVM_HEADING} pt-3`}>Writing style</h3>
          <div className={GROUP}>
            <Disclosure icon={Feather} title="Voice" description="Spot shifts in writing style." summary={lovm.style_embedder?.model ?? "Off"}>
              <LovmStyleEmbedder api={api} selected={lovm.style_embedder} revision={shownAs} onChange={patchLovm} />
            </Disclosure>
            <Disclosure
              icon={FileText}
              title="Your earlier writing"
              description="Compare scores with your past drafts."
              summary={lovm.baseline.length === 0 ? "None" : `${lovm.baseline.length} ${lovm.baseline.length === 1 ? "document" : "documents"}`}
            >
              <Baseline documents={lovm.baseline} onChange={(baseline) => save({ baseline })} />
            </Disclosure>
          </div>
          {status && SHARED.filter(({ role }) => !status[role]).map(({ role, adds }) => (
            <p key={role} className="px-1 pt-1 text-[11px] text-[var(--text-muted)]">{adds}</p>
          ))}
        </section>
      )}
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
          Documents you wrote. Scores are put beside your usual ones, and signals are measured on your own text, from the next time you choose Measure again.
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
