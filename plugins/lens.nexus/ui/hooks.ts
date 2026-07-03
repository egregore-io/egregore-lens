// React glue for the framework-free store.
import { useSyncExternalStore } from "react";
import type { NexusSnapshot, NexusStore } from "./store";

export function useNexusSnapshot(store: NexusStore): NexusSnapshot {
  return useSyncExternalStore(store.subscribe, store.getSnapshot);
}

import { useSyncExternalStore as useSyncStore } from "react";
import type { NexusUi } from "./runtime";

/** Re-renders when the operator identity changes (wizard completes). */
export function useIdentityVersion(ui: NexusUi): number {
  return useSyncStore(
    (cb) => ui.onIdentityChange(cb),
    () => (ui.needsFirstBoot() ? 0 : 1),
  );
}
