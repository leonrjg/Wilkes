import { useEffect } from "react";
import { Tooltip } from "@leonrjg/wilkes-reader";
import { describeClusters, describeClusterSort } from "../lib/documentClusters";
import { api } from "../services";
import { useDocumentClustersStore } from "../stores/useDocumentClustersStore";
import FolderListStatus from "./FolderListStatus";

/** What the file list says about itself while it is in clusters. Listens for
 *  what arrives after them for as long as it is shown. */
export default function DocumentClustersStrip() {
  const result = useDocumentClustersStore((s) => s.result);
  const loading = useDocumentClustersStore((s) => s.loading);
  const error = useDocumentClustersStore((s) => s.error);
  const refresh = useDocumentClustersStore((s) => s.refresh);

  useEffect(() => {
    let mounted = true;
    const stops: Array<() => void> = [];
    const { onLabelled, onSort, onReaderLoaded } = useDocumentClustersStore.getState();
    for (const subscribed of [
      api.onDocumentClusterLabelled(onLabelled),
      api.onDocumentClustersSort(onSort),
      api.onReaderDone(onReaderLoaded),
    ]) {
      subscribed
        .then((stop) => {
          if (mounted) stops.push(stop);
          else stop();
        })
        .catch((cause) => console.error("Document clusters subscription failed:", cause));
    }
    return () => {
      mounted = false;
      stops.forEach((stop) => stop());
    };
  }, []);

  const sorting = result && !error ? describeClusterSort(result) : null;
  return (
    <div
      className="flex flex-shrink-0 flex-col gap-0.5 border-b border-[var(--border-main)] px-2 py-1.5 text-[11px] text-[var(--text-muted)]"
      aria-label="Clusters"
    >
      <FolderListStatus
        status={result ? describeClusters(result) : loading ? "Clustering…" : ""}
        error={error}
        loading={loading}
        hint="Cluster again"
        label="Cluster the documents again"
        onRefresh={() => void refresh()}
      />
      {sorting && (
        <Tooltip content={sorting}>
          <span className="min-w-0 truncate text-[var(--text-dim)]">{sorting}</span>
        </Tooltip>
      )}
    </div>
  );
}
