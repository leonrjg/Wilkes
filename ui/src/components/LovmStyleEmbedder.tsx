import { useEffect, useState } from "react";
import type { LovmSettings, StyleEmbedder } from "../lib/lovm";
import { errorMessage } from "../lib/lovm/session";
import type { EmbedderCapability } from "../lib/types";
import type { SearchApi } from "../services/api";
import ModelCatalog, { type CatalogModel } from "./ModelCatalog";
import ModelDownloadBar, { downloadLabel, type DownloadProgress } from "./ModelDownloadBar";
import { PaneError } from "./PaneError";

type Listed = CatalogModel & { embedder: EmbedderCapability };

/** One list over every engine, so an entry is named by both. */
const entryId = (engine: string, model: string) => `${engine}:${model}`;

/** The second embedding model, which only listens for voice. Downloaded the
 *  way any embedding model is, and never made the index's own. */
export default function LovmStyleEmbedder({ api, selected, revision, onChange }: {
  api: SearchApi;
  selected: StyleEmbedder | null;
  /** Changes when the list should be read again; null while the panel is
   *  hidden. */
  revision: string | null;
  onChange: (patch: Pick<LovmSettings, "style_embedder">) => Promise<void>;
}) {
  const [embedders, setEmbedders] = useState<EmbedderCapability[]>([]);
  const [filter, setFilter] = useState("");
  const selectedId = selected && entryId(selected.engine, selected.model);
  const [draftId, setDraftId] = useState(selectedId);
  const [downloading, setDownloading] = useState<StyleEmbedder | null>(null);
  const [progress, setProgress] = useState<DownloadProgress | null>(null);
  const [error, setError] = useState<string | null>(null);

  const report = (what: string) => (cause: unknown) => {
    console.error(`Style embedder: ${what}:`, cause);
    setError(`${what}: ${errorMessage(cause)}`);
  };

  useEffect(() => setDraftId(selectedId), [selectedId]);

  useEffect(() => {
    if (revision === null) return;
    let mounted = true;
    api.getEmbedderCapabilities()
      .then((manifest) => {
        if (mounted) setEmbedders(manifest.models);
      })
      .catch((cause) => {
        if (mounted) report("Could not list the embedding models")(cause);
      });
    return () => {
      mounted = false;
    };
  }, [api, revision]);

  // The embed stream also carries the index's own downloads and builds; it is
  // listened to only while a download asked for here is under way.
  useEffect(() => {
    if (!downloading) return;
    let current = true;
    const unlisteners: Array<() => void> = [];
    const finish = () => {
      setDownloading(null);
      setProgress(null);
    };
    const keep = (unlisten: () => void) => {
      if (current) unlisteners.push(unlisten);
      else unlisten();
    };
    Promise.all([
      api.onEmbedProgress((event) => {
        if (current && "Download" in event) {
          setProgress({ received: event.Download.bytes_received, total: event.Download.total_bytes });
        }
      }).then(keep),
      api.onEmbedDone((done) => {
        if (!current || done.operation !== "Download") return;
        finish();
        onChange({ style_embedder: downloading }).catch(report("Could not save the style embedder"));
      }).then(keep),
      api.onEmbedError((failure) => {
        if (!current || failure.operation !== "Download") return;
        finish();
        report("Could not download the model")(failure.message);
      }).then(keep),
    ])
      .then(() => (current ? api.downloadModel({ ...downloading }) : undefined))
      .catch((cause) => {
        if (!current) return;
        finish();
        report("Could not download the model")(cause);
      });
    return () => {
      current = false;
      unlisteners.forEach((unlisten) => unlisten());
    };
    // One download, followed to its end whatever else renders meanwhile.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, downloading]);

  const models: Listed[] = embedders.map((embedder) => ({
    model_id: entryId(embedder.engine, embedder.model_id),
    display_name: embedder.display_name,
    description: `${embedder.engine}. ${embedder.description}`,
    is_cached: embedder.locally_available,
    // Default and recommended are said of searching, not of voice.
    is_default: false,
    is_recommended: false,
    size_bytes: embedder.size_bytes,
    embedder,
  }));
  const draft = models.find((model) => model.model_id === draftId) ?? null;

  const use = () => {
    if (!draft || draft.embedder.dimension === null) return;
    setError(null);
    const { engine, model_id: model, dimension } = draft.embedder;
    const style_embedder: StyleEmbedder = { engine, model, dimension };
    if (draft.is_cached) {
      onChange({ style_embedder }).catch(report("Could not save the style embedder"));
    } else {
      setDownloading(style_embedder);
    }
  };

  return (
    <section className="flex flex-col gap-2">
      <ModelCatalog
        title="Style embedder"
        catalogKey="style-embedder"
        models={models}
        filter={filter}
        selectedModelId={draftId}
        activeModelId={selectedId}
        disabled={downloading !== null}
        emptyMessage="No embedding models found"
        onFilterChange={setFilter}
        onSelect={(model) => setDraftId(model.model_id)}
      />
      <p className="px-1 text-[10px] text-[var(--text-dim)]">
        Used only to hear whether a passage sounds like the rest. The search index keeps its own model.
      </p>
      {draft && draft.embedder.dimension === null && (
        <p className="px-1 text-[10px] text-[var(--accent-amber)]">
          The size of this model's vectors is not known until it has been loaded once. Load it under Semantic, Models first.
        </p>
      )}
      {progress && (
        <>
          <p className="px-1 text-[10px] text-[var(--text-muted)]">{downloadLabel(progress)}</p>
          <ModelDownloadBar progress={progress} />
        </>
      )}
      <div className="flex gap-2">
        <button
          type="button"
          disabled={!draft || draft.embedder.dimension === null || draftId === selectedId || downloading !== null}
          onClick={use}
          className="rounded border border-[var(--border-main)] px-2.5 py-1.5 text-xs text-[var(--text-main)] hover:bg-[var(--bg-active)] disabled:opacity-50"
        >
          {downloading ? "Downloading…" : draft && !draft.is_cached ? "Download and use for voice" : "Use for voice"}
        </button>
        {selected && (
          <button
            type="button"
            disabled={downloading !== null}
            onClick={() => onChange({ style_embedder: null }).catch(report("Could not clear the style embedder"))}
            className="rounded px-2.5 py-1.5 text-xs text-[var(--text-muted)] hover:text-[var(--text-main)] disabled:opacity-50"
          >
            Use none
          </button>
        )}
      </div>
      {error && <PaneError title={error} onDismiss={() => setError(null)} />}
    </section>
  );
}
