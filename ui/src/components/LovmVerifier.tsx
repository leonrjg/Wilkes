import { useEffect, useState } from "react";
import type { LovmSettings, ReaderCatalogue, ReaderEngine, Verifier } from "../lib/lovm";
import { READER_ENGINES } from "../lib/lovm/labels";
import { ModelMemory, type ReaderInstall } from "./LovmReader";
import ModelCatalog from "./ModelCatalog";
import ModelDownloadBar, { downloadLabel } from "./ModelDownloadBar";

const BUTTON = "rounded border border-[var(--border-main)] px-2.5 py-1.5 text-xs text-[var(--text-main)] hover:bg-[var(--bg-active)] disabled:opacity-50";

/** The second reading model, which checks whether each sentence holds. Got the
 *  way the reader is: saving the choice is what downloads and loads it. */
export default function LovmVerifier({ settings, engine, remote, ready, catalogue, install, onChange }: {
  settings: LovmSettings;
  /** The reader's: the two share a process, so they have to share this. */
  engine: ReaderEngine;
  /** Whether another Wilkes reads. */
  remote: boolean;
  ready: boolean;
  catalogue: ReaderCatalogue | null;
  install: ReaderInstall;
  onChange: (patch: Partial<LovmSettings>) => Promise<void>;
}) {
  const selected = settings.verifier;
  const [filter, setFilter] = useState("");
  const [draftId, setDraftId] = useState(selected?.model ?? null);
  useEffect(() => setDraftId(selected?.model ?? null), [selected?.model]);

  const offered = (catalogue?.verifiers ?? []).filter((model) => model.engine === engine);
  const draft = offered.find((model) => model.model_id === draftId) ?? null;
  const elsewhere = selected !== null && selected.engine !== engine;
  const current = draft !== null && !elsewhere && selected?.model === draft.model_id;
  const installing = install.busy && install.subject === "verifier";

  const choose = (verifier: Verifier | null) => {
    if (verifier && settings.enabled) void install.begin("verifier", () => onChange({ verifier }));
    // Nothing loads for either, so there is no end to wait for.
    else onChange({ verifier }).catch(install.fail);
  };

  return (
    <section className="flex flex-col gap-2">
      <p className="px-1 text-[10px] text-[var(--text-dim)]">
        Marks sentences that do not seem to hold, or to follow from the ones before. It cannot say why, and is often wrong.
      </p>
      <ModelCatalog
        title="Reasoning checker"
        catalogKey={`verifier:${engine}`}
        models={offered}
        filter={filter}
        selectedModelId={draftId}
        activeModelId={elsewhere ? null : selected?.model ?? null}
        disabled={install.busy}
        emptyMessage="No reasoning checkers found"
        onFilterChange={setFilter}
        onSelect={(model) => setDraftId(model.model_id)}
        note={(model) => (
          <ModelMemory resident={model.resident_bytes} machine={catalogue?.memory_bytes ?? null} remote={remote} />
        )}
      />
      {elsewhere && (
        <p className="px-1 text-[10px] text-[var(--accent-amber)]">
          Chosen for {READER_ENGINES[selected.engine].label}, and the reader runs on {READER_ENGINES[engine].label}. Choose it again
          here to use it.
        </p>
      )}
      {selected && !elsewhere && !installing && (
        <p className="px-1 text-[10px] text-[var(--text-dim)]">
          {!settings.enabled
            ? "Loads once drafts are read."
            : ready ? "Ready. It reads a draft a few seconds after you stop typing." : "Not ready."}
        </p>
      )}
      {selected && !settings.show_tentative && (
        <p className="px-1 text-[10px] text-[var(--accent-amber)]">
          Its marks are tentative, and those are hidden.{" "}
          <button
            type="button"
            onClick={() => onChange({ show_tentative: true }).catch(install.fail)}
            className="underline hover:text-[var(--text-main)]"
          >
            Show tentative marks
          </button>
        </p>
      )}
      {installing && (
        <>
          <p className="px-1 text-[10px] text-[var(--text-muted)]">
            {install.progress ? downloadLabel(install.progress) : install.setup ?? "Preparing…"}
          </p>
          {install.progress && <ModelDownloadBar progress={install.progress} />}
        </>
      )}
      <div className="flex gap-2">
        <button
          type="button"
          disabled={!draft || current || install.busy}
          onClick={() => draft && choose({ engine: draft.engine, model: draft.model_id })}
          className={BUTTON}
        >
          {installing ? "Preparing…" : draft && !draft.is_cached ? "Download and check with it" : "Check with this model"}
        </button>
        {selected && (
          <button
            type="button"
            disabled={install.busy}
            onClick={() => choose(null)}
            className="rounded px-2.5 py-1.5 text-xs text-[var(--text-muted)] hover:text-[var(--text-main)] disabled:opacity-50"
          >
            Use none
          </button>
        )}
      </div>
    </section>
  );
}
