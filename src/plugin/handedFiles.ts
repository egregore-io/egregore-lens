import { useSyncExternalStore } from "react";

/** One file the person chose to open in a surface of a plugin. It is read when it is taken, and taken once. */
export type HandedFile = Readonly<{ name: string; take(): Promise<File> | null }>;

const waiting = new Map<string, HandedFile>();
const listeners = new Set<() => void>();
const publish = () => { for (const listener of [...listeners]) listener(); };
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
const keyOf = (pluginId: string, surfaceId: string) => `${pluginId}:${surfaceId}`;

export function handFile(pluginId: string, surfaceId: string, name: string, read: () => Promise<File>): () => void {
  const key = keyOf(pluginId, surfaceId);
  const drop = () => {
    if (waiting.get(key) !== file) return false;
    waiting.delete(key);
    publish();
    return true;
  };
  const file: HandedFile = { name, take: () => (drop() ? read() : null) };
  waiting.set(key, file);
  publish();
  return () => void drop();
}

export const useHandedFile = (pluginId: string, surfaceId: string) => {
  const read = () => waiting.get(keyOf(pluginId, surfaceId));
  return useSyncExternalStore(subscribe, read, read);
};
