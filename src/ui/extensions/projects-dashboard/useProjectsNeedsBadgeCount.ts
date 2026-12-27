import { useEffect, useSyncExternalStore } from "react";
import { LENS_PROJECTS_NEEDS_BADGE_EVENT } from "@/lib/protocol";
import { missedEvents } from "@/runtime/lanes/laneChannel";
import { lensRuntimeVisit, useLensRuntimeOptional } from "@/runtime";
import type { ProjectsNeedsBadgeCountResult } from "@/runtime/types/projects";

export type PushedNeedsBadgeSnapshot = Readonly<{
  state: "unavailable" | "loading" | "ready" | "failed";
  count: number;
  decisions: number;
  tickets: number;
  revision: number;
}>;

type Reader = () => Promise<ProjectsNeedsBadgeCountResult>;

type VisitStore = {
  reader: Reader;
  visit: number;
  snapshot: PushedNeedsBadgeSnapshot;
  listeners: Set<() => void>;
  subscribers: number;
  unlisten: (() => void) | null;
  generation: number;
  pushEpoch: number;
  inFlight: boolean;
  dirty: boolean;
  loaded: boolean;
};

const UNAVAILABLE: PushedNeedsBadgeSnapshot = Object.freeze({
  state: "unavailable",
  count: 0,
  decisions: 0,
  tickets: 0,
  revision: 0,
});

const LOADING: PushedNeedsBadgeSnapshot = Object.freeze({
  state: "loading",
  count: 0,
  decisions: 0,
  tickets: 0,
  revision: 0,
});

let activeStore: VisitStore | null = null;

function notify(store: VisitStore): void {
  for (const listener of [...store.listeners]) listener();
}

function getOrCreateStore(reader: Reader, visit: number): VisitStore {
  if (activeStore && activeStore.reader === reader && activeStore.visit === visit) {
    return activeStore;
  }
  if (activeStore) {
    activeStore.generation += 1;
    activeStore.unlisten?.();
    activeStore.unlisten = null;
  }
  activeStore = {
    reader,
    visit,
    snapshot: LOADING,
    listeners: new Set(),
    subscribers: 0,
    unlisten: null,
    generation: 0,
    pushEpoch: 0,
    inFlight: false,
    dirty: false,
    loaded: false,
  };
  return activeStore;
}

function isLiveStore(store: VisitStore): boolean {
  return activeStore === store && store.visit === lensRuntimeVisit() && store.subscribers > 0;
}

function parsePushedPayload(detail: unknown): ProjectsNeedsBadgeCountResult | null {
  if (!detail || typeof detail !== "object") return null;
  const record = detail as Record<string, unknown>;
  if (missedEvents(record)) return null;
  const count = record.count;
  const revision = record.revision;
  if (typeof count !== "number" || !Number.isFinite(count) || count < 0) return null;
  const decisions =
    typeof record.decisions === "number" && Number.isFinite(record.decisions) && record.decisions >= 0
      ? record.decisions
      : 0;
  const tickets =
    typeof record.tickets === "number" && Number.isFinite(record.tickets) && record.tickets >= 0
      ? record.tickets
      : 0;
  const rev =
    typeof revision === "number" && Number.isFinite(revision) && revision >= 0 ? revision : 0;
  return { count, decisions, tickets, revision: rev };
}

function triggerRead(store: VisitStore): void {
  if (!isLiveStore(store)) return;
  if (store.inFlight) {
    store.dirty = true;
    return;
  }
  store.inFlight = true;
  store.dirty = false;
  const gen = ++store.generation;
  const startPushEpoch = store.pushEpoch;
  void store
    .reader()
    .then(
      (result) => {
        store.inFlight = false;
        if (!isLiveStore(store) || gen !== store.generation) return;
        const count =
          typeof result?.count === "number" && Number.isFinite(result.count) && result.count >= 0
            ? result.count
            : 0;
        const decisions =
          typeof result?.decisions === "number" && Number.isFinite(result.decisions) && result.decisions >= 0
            ? result.decisions
            : 0;
        const tickets =
          typeof result?.tickets === "number" && Number.isFinite(result.tickets) && result.tickets >= 0
            ? result.tickets
            : 0;
        const revision =
          typeof result?.revision === "number" && Number.isFinite(result.revision) && result.revision >= 0
            ? result.revision
            : 0;
        const pushArrivedDuringRead = store.pushEpoch !== startPushEpoch;
        if (!pushArrivedDuringRead || revision > store.snapshot.revision) {
          store.loaded = true;
          store.snapshot = Object.freeze({
            state: "ready",
            count,
            decisions,
            tickets,
            revision,
          });
          notify(store);
        }
        if (store.dirty) {
          store.dirty = false;
          triggerRead(store);
        }
      },
      () => {
        store.inFlight = false;
        if (!isLiveStore(store) || gen !== store.generation) return;
        store.loaded = false;
        store.snapshot = Object.freeze({
          state: "failed",
          count: 0,
          decisions: 0,
          tickets: 0,
          revision: store.snapshot.revision,
        });
        notify(store);
        if (store.dirty) {
          store.dirty = false;
          triggerRead(store);
        }
      },
    );
}

function attachWindowListener(store: VisitStore): void {
  if (store.unlisten || typeof window === "undefined" || typeof window.addEventListener !== "function") {
    return;
  }
  const onBadgeEvent = (event: Event) => {
    if (!isLiveStore(store)) return;
    const detail = (event as CustomEvent<unknown>).detail;
    if (missedEvents(detail)) {
      triggerRead(store);
      return;
    }
    const pushed = parsePushedPayload(detail);
    if (!pushed) return;
    if (store.snapshot.state === "ready" && pushed.revision < store.snapshot.revision) {
      return;
    }
    store.pushEpoch += 1;
    store.loaded = true;
    store.snapshot = Object.freeze({
      state: "ready",
      count: pushed.count,
      decisions: pushed.decisions,
      tickets: pushed.tickets,
      revision: pushed.revision,
    });
    notify(store);
  };
  window.addEventListener(LENS_PROJECTS_NEEDS_BADGE_EVENT, onBadgeEvent);
  store.unlisten = () => {
    window.removeEventListener(LENS_PROJECTS_NEEDS_BADGE_EVENT, onBadgeEvent);
  };
}

/**
 * Subscribe to the single backend-pushed Projects badge count.
 *
 * - Performs ONE initial `projects.needs_badge_count` read per runtime visit
 *   (and one coalesced read on `resync` gap after reconnect).
 * - Applies live `needs_badge.changed` pushes directly in memory (zero RPCs).
 * - Zero per-project fan-out and zero polling timers.
 */
export function useProjectsNeedsBadgeCount(enabled: boolean): PushedNeedsBadgeSnapshot {
  const reader = useLensRuntimeOptional()?.actionItems?.getNeedsBadgeCount ?? null;
  const visit = lensRuntimeVisit();
  const activeReader = enabled ? reader : null;
  const store = activeReader ? getOrCreateStore(activeReader, visit) : null;

  useEffect(() => {
    if (!store) return;
    store.subscribers += 1;
    attachWindowListener(store);
    if (!store.loaded) {
      triggerRead(store);
    }
    return () => {
      store.subscribers = Math.max(0, store.subscribers - 1);
      if (store.subscribers === 0) {
        store.generation += 1;
        store.inFlight = false;
        store.dirty = false;
        store.loaded = false;
        store.unlisten?.();
        store.unlisten = null;
      }
    };
  }, [store]);

  return useSyncExternalStore(
    (listener) => {
      if (!store) return () => {};
      store.listeners.add(listener);
      return () => {
        store.listeners.delete(listener);
      };
    },
    () => (store ? store.snapshot : UNAVAILABLE),
    () => UNAVAILABLE,
  );
}
