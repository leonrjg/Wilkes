import { create } from "zustand";
import { api } from "../services";
import type {
  BookmarkClusterLabelled,
  DocumentClusters,
  DocumentClusterSortEvent,
} from "../lib/types";

let latestRequest = 0;
/** What came while a request was out may be about its answer. */
let heardSort: DocumentClusterSortEvent | null = null;
let heardLabels: BookmarkClusterLabelled[] = [];

function withSort(result: DocumentClusters, event: DocumentClusterSortEvent | null): DocumentClusters {
  return event?.partition === result.partition ? { ...result, sort: event.sort } : result;
}

function withLabel(result: DocumentClusters, { cluster_key, label }: BookmarkClusterLabelled): DocumentClusters {
  return {
    ...result,
    clusters: result.clusters.map((cluster) =>
      cluster.cluster_key === cluster_key ? { ...cluster, label } : cluster),
  };
}

/** The clusters of the folder the file list shows. The backend's, as the
 *  reading order is; labels and the order of the clusters arrive after. */
interface DocumentClustersStore {
  root: string | null;
  /** Which listing, and which state of the index, they were asked for. */
  listing: string | null;
  result: DocumentClusters | null;
  loading: boolean;
  error: string | null;
  load: (root: string, listing: string) => Promise<void>;
  refresh: () => Promise<void>;
  onLabelled: (event: BookmarkClusterLabelled) => void;
  onSort: (event: DocumentClusterSortEvent) => void;
  /** A model of the reading worker was loaded: it may be the one the order
   *  was waiting for. */
  onReaderLoaded: () => void;
  resetForWorkspace: () => void;
}

export const useDocumentClustersStore = create<DocumentClustersStore>((set, get) => {
  const ask = async () => {
    const { root } = get();
    if (!root) return;
    const request = ++latestRequest;
    heardSort = null;
    heardLabels = [];
    set({ loading: true, error: null });
    try {
      const answer = await api.documentClusters({ root });
      if (request !== latestRequest) return;
      set({ result: heardLabels.reduce(withLabel, withSort(answer, heardSort)), loading: false });
    } catch (error) {
      if (request !== latestRequest) return;
      console.error("Clustering documents failed:", error);
      set({ loading: false, error: error instanceof Error ? error.message : String(error) });
    }
  };

  return {
    root: null,
    listing: null,
    result: null,
    loading: false,
    error: null,

    load: async (root, listing) => {
      const current = get();
      if (current.root === root && current.listing === listing) return;
      set({ root, listing, result: current.root === root ? current.result : null });
      await ask();
    },

    refresh: ask,

    onLabelled: (event) => {
      const { loading, result } = get();
      if (loading) heardLabels.push(event);
      if (result) set({ result: withLabel(result, event) });
    },

    onSort: (event) => {
      const { loading, result } = get();
      if (loading) heardSort = event;
      if (result) set({ result: withSort(result, event) });
    },

    onReaderLoaded: () => {
      const { loading, result } = get();
      const state = result?.sort.state;
      if (loading || state === "off" || state === "waiting" || state === "failed") void ask();
    },

    resetForWorkspace: () => {
      latestRequest += 1;
      set({ root: null, listing: null, result: null, loading: false, error: null });
    },
  };
});
