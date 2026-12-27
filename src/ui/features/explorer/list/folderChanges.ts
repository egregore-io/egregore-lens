import { useSyncExternalStore } from "react";
import { placeKey, trimFolder } from "@/files/paths";

const revisions = new Map<string, number>();
let changes = 0;
const listeners = new Set<() => void>();

/** Lens put a file into this folder or renamed one there: every list showing it reads it again. */
export function announceFolderChange(folder: string) {
  const key = keyOf(folder);
  revisions.set(key, (revisions.get(key) ?? 0) + 1);
  changes += 1;
  for (const listener of listeners) listener();
}

const keyOf = (folder: string) => placeKey(trimFolder(folder));

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

export function useFolderRevision(folder: string): number {
  const read = () => revisions.get(keyOf(folder)) ?? 0;
  return useSyncExternalStore(subscribe, read, read);
}

const readChanges = () => changes;

/** Moves with every change in any folder. */
export function useFolderChanges(): number {
  return useSyncExternalStore(subscribe, readChanges, readChanges);
}
