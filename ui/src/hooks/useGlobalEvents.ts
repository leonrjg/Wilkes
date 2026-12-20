import { useResearchStore } from "../stores/useResearchStore";
import { useEffect, useRef } from "react";
import { useToasts } from "../components/Toast";
import { api } from "../services";
import { useSettingsStore } from "../stores/useSettingsStore";
import { useSemanticStore } from "../stores/useSemanticStore";
import { useBookmarksStore } from "../stores/useBookmarksStore";
import { useSavedWorksStore } from "../stores/useSavedWorksStore";
import { useGenerationStore } from "../stores/useGenerationStore";
import { useReaderStore } from "../stores/useReaderStore";
import { useTopicsStore } from "../stores/useTopicsStore";
import { useSearchStore } from "../stores/useSearchStore";
import { useCatalogueStore } from "../stores/useCatalogueStore";
import { useLanPeersStore } from "../stores/useLanPeersStore";

export function useGlobalEvents() {
  const { addToast, removeToast, setToastProgress } = useToasts();
  const reindexToastId = useRef<string | null>(null);

  useEffect(() => {
    let managerUnlisten: (() => void) | undefined;
    let reindexProgressUnlisten: (() => void) | undefined;
    let fileListUnlisten: (() => void) | undefined;
    let researchUnlisten: (() => void) | undefined;
    let integrationsUnlisten: (() => void) | undefined;
    let rootsRelocatedUnlisten: (() => void) | undefined;
    let metadataUnlisten: (() => void) | undefined;
    let clusterLabelUnlisten: (() => void) | undefined;
    let topicLabelUnlisten: (() => void) | undefined;
    let catalogueDownloadUnlisten: (() => void) | undefined;
    let catalogueCourseUnlisten: (() => void) | undefined;
    let lanPeersUnlisten: (() => void) | undefined;
    let lanReceivedUnlisten: (() => void) | undefined;
    let mounted = true;

    const closeReindexToast = () => {
      if (reindexToastId.current) {
        removeToast(reindexToastId.current);
        reindexToastId.current = null;
      }
    };

    api.onManagerEvent((payload) => {
      if (!mounted) return;
      if (payload === "WorkerStarting") {
        addToast("Starting worker... Next queries will be faster", { type: "info" });
      } else if (payload === "Reindexing") {
        if (!reindexToastId.current) {
          reindexToastId.current = addToast(
            "Indexing... Semantic search is temporarily unavailable",
            { type: "info", duration: 0, startTime: Date.now(), shimmer: true },
          );
        }
      } else if (payload === "ReindexingDone") {
        closeReindexToast();
        void useSemanticStore.getState().handleIndexUpdated();
      } else if (payload === "ReindexingCancelled") {
        closeReindexToast();
        void useSemanticStore.getState().handleIndexTerminated();
      }
    }).then((u) => {
      if (!mounted) {
        u();
      } else {
        managerUnlisten = u;
      }
    });

    // Builds and the watcher's passes both report here. A count with no toast
    // open belongs to a pass that has already ended, and is dropped.
    api.onReindexProgress((progress) => {
      if (!mounted || !reindexToastId.current) return;
      setToastProgress(reindexToastId.current, progress);
    }).then((u) => {
      if (mounted) reindexProgressUnlisten = u; else u();
    });

    // Subscribed once here rather than per row: a download is reported by URL
    // and any number of candidate rows may be rendering at the time.
    api.onCatalogueDownloadProgress((progress) => {
      if (!mounted) return;
      useCatalogueStore.getState().noteDownloadProgress(progress);
    }).then((u) => {
      if (!mounted) {
        u();
      } else {
        catalogueDownloadUnlisten = u;
      }
    });

    // Its own stream, for the same reason the download stream is one: a course
    // is a manifest walk and then dozens of documents, and the byte reports
    // cannot say which document they belong to.
    api.onCatalogueCourseProgress((progress) => {
      if (!mounted) return;
      useCatalogueStore.getState().noteCourseProgress(progress);
    }).then((u) => {
      if (!mounted) {
        u();
      } else {
        catalogueCourseUnlisten = u;
      }
    });

    api.onFileListChanged((payload) => {
      if (!mounted) return;
      const settings = useSettingsStore.getState();
      if (settings.directory === payload.root) {
        settings.refreshFileList();
      }
    }).then((u) => {
      if (!mounted) {
        u();
      } else {
        fileListUnlisten = u;
      }
    });

    api.onResearchStateUpdated(() => {
      if (!mounted) return;
      // An MCP edit has no initiating screen to refresh these projections.
      void Promise.all([
        useBookmarksStore.getState().load(),
        useSavedWorksStore.getState().load(),
        useResearchStore.getState().load(),
        useSettingsStore.getState().refreshFileList(),
      ]).catch((error) => addToast(`Could not refresh the library: ${error}`, { type: "error" }));
    }).then((u) => { if (mounted) researchUnlisten = u; else u(); });

    api.onIntegrationsUpdated(() => {
      if (!mounted) return;
      // An agent saved a manifest. Without this the settings held here stay
      // as they were, and the next integrations write from them undoes it.
      void useSettingsStore.getState().refreshSettings()
        .catch((error) => addToast(`Could not refresh settings: ${error}`, { type: "error" }));
    }).then((u) => { if (mounted) integrationsUnlisten = u; else u(); });

    api.onRootsRelocated(() => {
      if (!mounted) return;
      // A root was renamed or moved and the backend followed it: the roots,
      // and every document path under them, are read again at their new place.
      void Promise.all([
        useSettingsStore.getState().refreshSettings(),
        useBookmarksStore.getState().load(),
        useResearchStore.getState().load(),
        useSettingsStore.getState().refreshFileList(),
      ]).catch((error) => addToast(`Could not refresh the library: ${error}`, { type: "error" }));
    }).then((u) => { if (mounted) rootsRelocatedUnlisten = u; else u(); });

    api.onFileMetadataUpdated((updates) => {
      if (!mounted) return;
      useSettingsStore.getState().applyMetadataUpdates(updates);
      // This event fires right after the metadata cache is re-keyed for
      // renamed files, so it is the moment a bookmark's stale path can be
      // re-resolved. Reload so `list_bookmarks` re-points them in-session
      // instead of only on the next app start.
      void useBookmarksStore.getState().load();
    }).then((u) => {
      if (!mounted) {
        u();
      } else {
        metadataUnlisten = u;
      }
    });

    // Cluster labels arrive after `cluster_bookmarks` has already returned:
    // labelling one cluster takes ~370ms, so inlining it would add seconds to
    // a call that is otherwise pure compute.
    api.onBookmarkClusterLabelled((event) => {
      if (!mounted) return;
      useGenerationStore.getState().applyClusterLabel(event);
    }).then((u) => {
      if (!mounted) {
        u();
      } else {
        clusterLabelUnlisten = u;
      }
    });

    api.onChunkTopicLabelled((event) => {
      if (!mounted) return;
      useTopicsStore.getState().applyLabel(event);
      useSearchStore
        .getState()
        .updateTopicResultSubject(event.cluster_key, event.label);
    }).then((unlisten) => {
      if (!mounted) {
        unlisten();
      } else {
        topicLabelUnlisten = unlisten;
      }
    });

    // Subscribed before the initial listing is read, so a peer that appears in
    // between is not lost; the listing then only ever repeats what an event
    // already said.
    api.onLanPeersChanged?.((peers) => {
      if (!mounted) return;
      useLanPeersStore.getState().setPeers(peers);
    }).then((u) => {
      if (mounted) lanPeersUnlisten = u; else u();
      return api.listLanPeers?.();
    }).then((peers) => {
      if (mounted && peers) useLanPeersStore.getState().setPeers(peers);
    }).catch((error) => console.error("Failed to list Wilkes on the local network:", error));

    // The file is already in the current root, whose watcher refreshes the
    // list; this only says where it came from.
    api.onLanFileReceived?.((event) => {
      if (!mounted) return;
      addToast(`Received "${event.name}" from ${event.from}`, { type: "success" });
    }).then((u) => { if (mounted) lanReceivedUnlisten = u; else u(); });

    void useGenerationStore.getState().refreshReady();
    void useReaderStore.getState().refreshReady();

    return () => {
      mounted = false;
      if (managerUnlisten) managerUnlisten();
      if (reindexProgressUnlisten) reindexProgressUnlisten();
      if (fileListUnlisten) fileListUnlisten();
      if (researchUnlisten) researchUnlisten();
      if (integrationsUnlisten) integrationsUnlisten();
      if (rootsRelocatedUnlisten) rootsRelocatedUnlisten();
      if (metadataUnlisten) metadataUnlisten();
      if (clusterLabelUnlisten) clusterLabelUnlisten();
      if (topicLabelUnlisten) topicLabelUnlisten();
      if (catalogueDownloadUnlisten) catalogueDownloadUnlisten();
      if (catalogueCourseUnlisten) catalogueCourseUnlisten();
      if (lanPeersUnlisten) lanPeersUnlisten();
      if (lanReceivedUnlisten) lanReceivedUnlisten();
    };
  }, [addToast, removeToast, setToastProgress]);
}
