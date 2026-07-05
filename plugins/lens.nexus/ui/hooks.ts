// React glue for the framework-free store.
import { useSyncExternalStore } from "react";
import type { NexusSnapshot, NexusStore } from "./store";

export function useNexusSnapshot(store: NexusStore): NexusSnapshot {
  return useSyncExternalStore(store.subscribe, store.getSnapshot);
}

import { useSyncExternalStore as useSyncStore } from "react";
import type { NexusUi } from "./runtime";

/** Re-renders when the operator identity changes (wizard completes or is
 * dismissed via its [x]). */
export function useIdentityVersion(ui: NexusUi): number {
  return useSyncStore(
    (cb) => ui.onIdentityChange(cb),
    () => (ui.needsFirstBoot() ? 1 : 0) | (ui.showFirstBootWizard() ? 2 : 0),
  );
}
