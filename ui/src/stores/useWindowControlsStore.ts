import { create } from "zustand";
import { api } from "../services";
import type { WindowControls } from "../services/api";

interface WindowControlsStore {
  /** The corner of the page the window's own controls -- macOS's traffic
   *  lights -- take, or null while they are not drawn over it. */
  controls: WindowControls | null;
}

/** Where the page has to make room for the window's controls. The title row
 *  lays itself out from this; whatever covers the whole window instead of
 *  sitting under that row reads the same corner from the custom properties
 *  `--window-controls-width` and `--window-controls-height`. */
export const useWindowControlsStore = create<WindowControlsStore>(() => ({ controls: null }));

function place(controls: WindowControls | null) {
  const { style } = window.document.documentElement;
  style.setProperty("--window-controls-width", `${controls?.width ?? 0}px`);
  style.setProperty("--window-controls-height", `${controls?.height ?? 0}px`);
  useWindowControlsStore.setState({ controls });
}

/** Keeps the store on this window's controls for as long as the page lives.
 *  Called before the first render, so the title row is not drawn under the
 *  controls and then moved. */
export function followWindowControls(): void {
  api
    .watchWindowControls?.(place)
    .catch((error) => console.error("Could not find the window's controls:", error));
}
