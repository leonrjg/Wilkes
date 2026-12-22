import type { LovmSettings, ReaderCapability, ReaderCatalogue, ReaderEngine } from "../lib/lovm";
import { ModelMemory, type ReaderInstall } from "./LovmReader";
import { formatModelBytes } from "./ModelCatalog";
import ModelDownloadBar, { downloadLabel } from "./ModelDownloadBar";

const BUTTON = "rounded border border-[var(--border-main)] px-2.5 py-1.5 text-xs text-[var(--text-main)] hover:bg-[var(--bg-active)] disabled:opacity-50";

/** The model that answers "Why" on the reasoning checker's marks, which the
 *  checker itself cannot. Saving the choice is what downloads it; it takes
 *  memory only once asked. */
export default function LovmExplainer({ settings, engine, remote, catalogue, install, onChange }: {
  settings: LovmSettings;
  /** The reader's: they share a process, so they have to share this. */
  engine: ReaderEngine;
  /** Whether another Wilkes reads. */
  remote: boolean;
  catalogue: ReaderCatalogue | null;
  install: ReaderInstall;
  onChange: (patch: Partial<LovmSettings>) => Promise<void>;
}) {
  const offered = (catalogue?.explainers ?? []).filter((model) => model.engine === engine);
  if (offered.length === 0) return null;
  const chosen = settings.explainer;
  const installing = install.busy && install.subject === "explainer";
  const inUse = (model: ReaderCapability) =>
    chosen?.engine === model.engine && chosen.model === model.model_id && model.is_cached && !installing;

  const choose = (model: ReaderCapability) => {
    const explainer = { engine: model.engine, model: model.model_id };
    if (settings.enabled) void install.begin("explainer", () => onChange({ explainer }));
    // Nothing is fetched while drafts are not read, so there is no end to
    // wait for.
    else onChange({ explainer }).catch(install.fail);
  };

  return (
    <section aria-label="Explaining its marks" className="mt-3 flex flex-col gap-2 border-t border-[var(--border-main)] pt-3">
      <h4 className="px-1 text-xs text-[var(--text-main)]">Explaining its marks</h4>
      <p className="px-1 text-[10px] text-[var(--text-dim)]">
        When you click Why on one of its marks, a second model says what is wrong with the sentence, or that it finds
        nothing. Without one, your language model answers.
      </p>
      {offered.map((model) => (
        <div key={model.model_id} className="flex items-center justify-between gap-3 px-1">
          <span className="min-w-0 text-xs text-[var(--text-main)]">
            {model.display_name}
            <span className="block text-[10px] text-[var(--text-dim)]">
              {model.description}
              {!model.is_cached && model.size_bytes !== null && `. ${formatModelBytes(model.size_bytes)} to download`}
            </span>
            <span className="-ml-3.5 block">
              <ModelMemory resident={model.resident_bytes} machine={catalogue?.memory_bytes ?? null} remote={remote} />
            </span>
          </span>
          {inUse(model)
            ? <span className="shrink-0 text-[10px] font-medium text-[var(--accent-green)]">In use</span>
            : (
              <button type="button" disabled={install.busy} onClick={() => choose(model)} className={`shrink-0 ${BUTTON}`}>
                {installing ? "Preparing…" : model.is_cached ? "Explain with it" : "Download and explain with it"}
              </button>
            )}
        </div>
      ))}
      {installing && (
        <>
          <p className="px-1 text-[10px] text-[var(--text-muted)]">
            {install.progress ? downloadLabel(install.progress) : install.setup ?? "Preparing…"}
          </p>
          {install.progress && <ModelDownloadBar progress={install.progress} />}
        </>
      )}
      {chosen && (
        <button
          type="button"
          disabled={install.busy}
          onClick={() => onChange({ explainer: null }).catch(install.fail)}
          className="self-start rounded px-1 py-1.5 text-xs text-[var(--text-muted)] hover:text-[var(--text-main)] disabled:opacity-50"
        >
          Use none
        </button>
      )}
    </section>
  );
}
