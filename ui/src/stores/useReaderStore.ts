import { create } from "zustand";
import { api } from "../services";

/**
 * The readiness gate for everything a reading model makes possible, as
 * `useGenerationStore.ready` is for a writing one, and with the same rule at
 * every call site: when it is false the UI renders as if the feature did not
 * exist. The LOVM section of Settings is the exception, because it is what
 * makes the reader ready.
 */
interface ReaderStore {
  ready: boolean;
  refreshReady: () => Promise<boolean>;
}

export const useReaderStore = create<ReaderStore>((set) => ({
  ready: false,

  refreshReady: async () => {
    try {
      const ready = await api.isReaderReady();
      set({ ready });
      return ready;
    } catch (error) {
      console.error("Reader readiness check failed:", error);
      set({ ready: false });
      return false;
    }
  },
}));
