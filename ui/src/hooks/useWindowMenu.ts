import { useEffect, useEffectEvent } from "react";
import { api } from "../services";

type Actions = Record<string, (() => void) | undefined>;

/** Subscribe once per window. Only send a new list when availability changes. */
export function useWindowMenu(actions: Actions, modalOpen: () => boolean) {
  const dispatch = useEffectEvent((id: string) => {
    if (modalOpen()) return;
    if (Object.prototype.hasOwnProperty.call(actions, id)) actions[id]?.();
  });
  useEffect(() => {
    if (!api.onMenuCommand) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    api.onMenuCommand((id) => {
      if (!disposed) dispatch(id);
    }).then((stop) => {
      if (disposed) stop();
      else unlisten = stop;
    }).catch((error) => console.error("Could not listen for menu commands", error));
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  const enabled = Object.keys(actions).filter((key) => actions[key]).join(" ");
  useEffect(() => {
    api.setMenuCommands?.(enabled ? enabled.split(" ") : [])
      .catch((error) => console.error("Could not update the window menu", error));
  }, [enabled]);
}
