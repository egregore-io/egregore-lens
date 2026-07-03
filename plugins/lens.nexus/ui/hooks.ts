// React glue for the framework-free store.
import { useSyncExternalStore } from "react";
import type { NexusSnapshot, NexusStore } from "./store";

export function useNexusSnapshot(store: NexusStore): NexusSnapshot {
  return useSyncExternalStore(store.subscribe, store.getSnapshot);
}
