import { useSyncExternalStore } from "react";
import type { PaletteItem, PaletteItemSource } from "@/ports/palette";

const EMPTY: readonly PaletteItem[] = [];
const MAX_RECENT_SELECTIONS = 200;

type Registration = {
  pluginId: string;
  source: PaletteItemSource;
  rows: readonly PaletteItem[];
  onReadError?: (error: unknown) => void;
};

const registrations = new Set<Registration>();
const listeners = new Set<() => void>();
const recentSelections = new Map<string, number>();
let snapshot: readonly PaletteItem[] = EMPTY;

function notify(): void {
  for (const listener of listeners) listener();
}

function rebuildSnapshot(): void {
  const byId = new Map<string, PaletteItem>();
  for (const reg of registrations) {
    for (const item of reg.rows) byId.set(item.id, item);
  }
  const next = [...byId.values()];
  if (
    next.length === snapshot.length &&
    next.every((item, index) => item === snapshot[index])
  ) {
    return;
  }
  snapshot = next.length ? next : EMPTY;
  notify();
}

/**
 * Bind a plugin's Command Palette item source for the lifetime of its
 * activation. Every item id is host-namespaced by `pluginId`, and `run()` is
 * fenced so stale items from a deactivated or superseded plugin cannot execute.
 */
export function registerPaletteItemSource(
  pluginId: string,
  source: PaletteItemSource,
  onReadError?: (error: unknown) => void,
): () => void {
  const registration: Registration = {
    pluginId,
    source,
    rows: EMPTY,
    onReadError,
  };
  const admitted = new WeakMap<PaletteItem, PaletteItem>();
  const isLive = () => registrations.has(registration);

  const read = () => {
    if (!isLive()) return;
    const raw = source.getSnapshot();
    const nextRows = raw.map((item): PaletteItem => {
      const cached = admitted.get(item);
      if (cached) return cached;
      const namespacedId = `${pluginId}:${item.id}`;
      const wrapped: PaletteItem = {
        ...item,
        id: namespacedId,
        run: () => {
          if (!isLive()) return;
          if (!registration.rows.some((entry) => entry.id === namespacedId)) return;
          item.run();
        },
      };
      admitted.set(item, wrapped);
      return wrapped;
    });
    registration.rows = nextRows;
    rebuildSnapshot();
  };

  registrations.add(registration);
  let unsubscribe: (() => void) | undefined;
  try {
    unsubscribe = source.subscribe(() => {
      try {
        read();
      } catch (error) {
        registration.rows = EMPTY;
        rebuildSnapshot();
        onReadError?.(error);
      }
    });
    read();
  } catch (error) {
    registrations.delete(registration);
    unsubscribe?.();
    rebuildSnapshot();
    throw error;
  }

  return () => {
    if (!registrations.delete(registration)) return;
    try {
      unsubscribe?.();
    } finally {
      rebuildSnapshot();
    }
  };
}

/** Trigger non-blocking refresh on all registered sources when the palette opens. */
export function refreshPaletteItemSources(): void {
  for (const reg of [...registrations]) {
    if (!registrations.has(reg) || typeof reg.source.refresh !== "function") continue;
    try {
      const pending = reg.source.refresh();
      if (pending && typeof (pending as Promise<unknown>).catch === "function") {
        void (pending as Promise<unknown>).catch((error) => {
          if (registrations.has(reg)) reg.onReadError?.(error);
        });
      }
    } catch (error) {
      reg.onReadError?.(error);
    }
  }
}

export function recordPaletteSelection(id: string, at = Date.now()): void {
  if (!id) return;
  recentSelections.delete(id);
  recentSelections.set(id, at);
  while (recentSelections.size > MAX_RECENT_SELECTIONS) {
    const oldest = recentSelections.keys().next().value;
    if (oldest === undefined) break;
    recentSelections.delete(oldest);
  }
}

export function getPaletteSelectionTimestamp(id: string): number {
  return recentSelections.get(id) ?? 0;
}

export function __resetPaletteStoreForTest(): void {
  registrations.clear();
  recentSelections.clear();
  snapshot = EMPTY;
  notify();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function usePaletteItems(): readonly PaletteItem[] {
  return useSyncExternalStore(subscribe, () => snapshot, () => EMPTY);
}
