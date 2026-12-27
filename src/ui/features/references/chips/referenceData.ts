// What a reference chip and its peek show, read from the app's existing
// verbs (the ticket and decision lookup, the workspace file read, a plugin
// kind's own peek) through ONE cache: a read is shared by every chip and
// peek that asks for the same key while it runs, kept for a while once it
// answers, and refreshed (never blanked) when the board says things changed.
//
// Each key has its own subscribers: an answer re-renders only the chips and
// peeks showing that key (Lens reviewer P1: one global revision re-rendered
// every chip on every answer, quadratic). The cache is bounded by count and
// by bytes, least recently used first, never evicting a key on screen; a
// large peek payload (a thumbnail) is dropped as soon as its peek closes.
// A peek's read is cancelled when the peek closes before it answers; a
// chip's own small read is never cancelled (a chip that remounts while a
// message streams must not start it again).
import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import { LENS_ACTION_ITEMS_REFRESH_EVENT } from "@/lib/protocol";
import { missedEvents } from "@/runtime/lanes/laneChannel";
import {
  getDecisionByIdOrRef,
  getTicketByIdOrRef,
  isDecisionStale,
  isTicketStale,
  resetBoardEntityStoreForTests,
  upsertDecisionEntity,
  upsertTicketEntity,
} from "@/stores/entities/boardEntityStore";
import type { ActionDecision, PersistedActionItem } from "@/runtime/types/projects";

export type ReferenceDataState<T> =
  | { status: "loading" }
  | { status: "ready"; data: T }
  /** The thing does not exist (any more): the chip's unavailable state. */
  | { status: "missing" }
  /** It could not be read here (no runtime, a transport failure): drawn plainly, no error. */
  | { status: "unavailable" };

export type ReferenceLoader<T> = (signal: AbortSignal) => Promise<ReferenceDataState<T>>;

/** One answer. Replaced (never mutated) on change, so it is its key's snapshot. */
type Entry = Readonly<{
  state: ReferenceDataState<unknown>;
  at: number;
  ttl: number;
  bytes: number;
  dropOnClose: boolean;
  /** Advanced only by an invalidation: its readers read again. */
  generation: number;
}>;
export type ReferenceLoadPriority = "high" | "normal";
type Flight = {
  key: string;
  controller: AbortController;
  users: number;
  started: boolean;
  settled: boolean;
  cancelled: boolean;
  priority: ReferenceLoadPriority;
  run: () => void;
};

const DEFAULT_TTL_MS = 60_000;
/** Short cooldown for transient bridge/transport errors so chips neither hammer nor stick. */
const UNAVAILABLE_TTL_MS = 15_000;
/**
 * Cap concurrent reference/chip bridge probes so passive chip resolution in a
 * long chat never saturates Electron's 96-slot PendingInvokeRegistry or
 * starves interactive board writes and chat commands.
 */
export const REFERENCE_MAX_CONCURRENT_LOADS = 2;
/** The cache's bounds: at most this many answers and this many (estimated) bytes. */
export const REFERENCE_CACHE_MAX_ENTRIES = 800;
export const REFERENCE_CACHE_MAX_BYTES = 4 * 1024 * 1024;
/** A peek payload larger than this is not kept once its peek closes. */
const DROP_ON_CLOSE_BYTES = 16 * 1024;

const entries = new Map<string, Entry>();
const flights = new Map<string, Flight>();
const keyListeners = new Map<string, Set<() => void>>();
/** Readers (mounted chips and open peeks) per key: a key in use is never evicted. */
const readers = new Map<string, number>();
const highQueue: Flight[] = [];
const normalQueue: Flight[] = [];
const invalidateHooks = new Set<(prefixes: readonly string[]) => void>();
const resetHooks = new Set<() => void>();
let activeLoads = 0;
let resetEpoch = 0;
let totalBytes = 0;
let listening = false;

function notify(key: string) {
  const listeners = keyListeners.get(key);
  if (!listeners) return;
  for (const listener of [...listeners]) listener();
}

function subscribeKey(key: string, listener: () => void): () => void {
  let listeners = keyListeners.get(key);
  if (!listeners) {
    listeners = new Set();
    keyListeners.set(key, listeners);
  }
  listeners.add(listener);
  return () => {
    listeners!.delete(listener);
    if (!listeners!.size && keyListeners.get(key) === listeners) keyListeners.delete(key);
  };
}

function estimateBytes(state: ReferenceDataState<unknown>): number {
  if (state.status !== "ready") return 64;
  try {
    return 64 + 2 * (JSON.stringify(state.data)?.length ?? 0);
  } catch {
    return 1024;
  }
}

function removeEntry(key: string): void {
  const entry = entries.get(key);
  if (!entry) return;
  entries.delete(key);
  totalBytes -= entry.bytes;
}

function evict(): void {
  if (entries.size <= REFERENCE_CACHE_MAX_ENTRIES && totalBytes <= REFERENCE_CACHE_MAX_BYTES) return;
  // Oldest first (Map order is use order); a key on screen stays.
  for (const key of [...entries.keys()]) {
    if (entries.size <= REFERENCE_CACHE_MAX_ENTRIES && totalBytes <= REFERENCE_CACHE_MAX_BYTES) break;
    if ((readers.get(key) ?? 0) > 0) continue;
    removeEntry(key);
    notify(key);
  }
}

function putEntry(key: string, state: ReferenceDataState<unknown>, ttl: number, dropOnClose: boolean): void {
  // A key on screen is never evicted, so its readers see generations only grow.
  const generation = entries.get(key)?.generation ?? 0;
  removeEntry(key);
  const bytes = estimateBytes(state);
  entries.set(key, { state, at: Date.now(), ttl, bytes, dropOnClose: dropOnClose && bytes > DROP_ON_CLOSE_BYTES, generation });
  totalBytes += bytes;
  evict();
  notify(key);
}

function touch(key: string): void {
  const entry = entries.get(key);
  if (!entry) return;
  entries.delete(key);
  entries.set(key, entry);
}

function fresh(entry: Entry | undefined): boolean {
  return Boolean(entry && Date.now() - entry.at <= entry.ttl);
}

function removeFromQueues(flight: Flight): void {
  const highIdx = highQueue.indexOf(flight);
  if (highIdx >= 0) highQueue.splice(highIdx, 1);
  const normalIdx = normalQueue.indexOf(flight);
  if (normalIdx >= 0) normalQueue.splice(normalIdx, 1);
}

function enqueueFlight(flight: Flight): void {
  if (flight.priority === "high") highQueue.push(flight);
  else normalQueue.push(flight);
  drainLoadQueue();
}

function promoteFlight(flight: Flight): void {
  if (flight.started || flight.settled || flight.cancelled || flight.priority === "high") return;
  flight.priority = "high";
  const idx = normalQueue.indexOf(flight);
  if (idx >= 0) {
    normalQueue.splice(idx, 1);
    highQueue.push(flight);
  }
}

function drainLoadQueue(): void {
  while (activeLoads < REFERENCE_MAX_CONCURRENT_LOADS) {
    const next = highQueue.shift() ?? normalQueue.shift();
    if (!next) return;
    if (next.cancelled || next.settled || next.controller.signal.aborted) {
      if (flights.get(next.key) === next) flights.delete(next.key);
      continue;
    }
    next.started = true;
    activeLoads += 1;
    next.run();
  }
}

export type AcquireOptions<T = unknown> = {
  abortOnRelease?: boolean;
  cancelIfQueued?: boolean;
  priority?: ReferenceLoadPriority;
  ttlMs?: number;
  /** Optional shorter TTL for `missing` outcomes so newly created files recover promptly. */
  missingTtlMs?: number;
  /** Optional per-outcome TTL resolver (e.g. expiring candidate fallbacks with their prerequisite miss). */
  ttlForState?: (state: ReferenceDataState<T>) => number | undefined;
};

export type UseReferenceDataOptions<T = unknown> = AcquireOptions<T> & {
  /** When false, cached state is still rendered without triggering a new bridge load. */
  enabled?: boolean;
  /** When true, hide an expired entry as `loading` while revalidating instead of serving stale data. */
  hideExpiredWhileRevalidating?: boolean;
  /** Monotonic interaction counter used to re-arm retries when the cached state is `unavailable`. */
  retryNonce?: number;
};

/**
 * Join (or start) the read for `key`. Returns its release: the last release
 * of a read that has not answered aborts it when `abortOnRelease` is set (a
 * peek that closed), so nothing it answers later is kept or drawn; and a
 * large peek payload is dropped then. Passive loads are bounded by
 * `REFERENCE_MAX_CONCURRENT_LOADS` so long chats never saturate the bridge.
 */
export function acquireReferenceData<T>(key: string, loader: ReferenceLoader<T>, options: AcquireOptions<T> = {}): () => void {
  readers.set(key, (readers.get(key) ?? 0) + 1);
  touch(key);
  const priority: ReferenceLoadPriority = options.priority ?? (options.abortOnRelease ? "high" : "normal");
  let joined: Flight | null = null;
  let existing = entries.get(key);
  if (!existing) {
    const alias = extractAliasFromRefKey(key);
    if (alias) {
      if (/^T-[1-9]\d*$/i.test(alias)) {
        const held = getTicketByIdOrRef(alias);
        if (held && !isTicketStale(held.id)) {
          putEntry(
            key,
            { status: "ready", data: { kind: "task", task: held } },
            options.ttlMs ?? DEFAULT_TTL_MS,
            Boolean(options.abortOnRelease),
          );
          existing = entries.get(key);
        }
      } else if (/^D-[1-9]\d*$/i.test(alias)) {
        const held = getDecisionByIdOrRef(alias);
        if (held && !isDecisionStale(held.id)) {
          putEntry(
            key,
            { status: "ready", data: { kind: "decision", decision: held } },
            options.ttlMs ?? DEFAULT_TTL_MS,
            Boolean(options.abortOnRelease),
          );
          existing = entries.get(key);
        }
      }
    }
  }
  const retryUnavailable = priority === "high" && existing?.state.status === "unavailable";
  if (!fresh(existing) || retryUnavailable) {
    let flight = flights.get(key);
    if (!flight) {
      const controller = new AbortController();
      const ttl = options.ttlMs ?? DEFAULT_TTL_MS;
      const missingTtl = options.missingTtlMs;
      const ttlForState = options.ttlForState;
      const dropOnClose = Boolean(options.abortOnRelease);
      const epoch = resetEpoch;
      const created: Flight = {
        key,
        controller,
        users: 0,
        started: false,
        settled: false,
        cancelled: false,
        priority,
        run() {
          let read: Promise<ReferenceDataState<T>>;
          try {
            read = loader(controller.signal);
          } catch {
            read = Promise.resolve({ status: "unavailable" });
          }
          void read
            .catch((): ReferenceDataState<T> => ({ status: "unavailable" }))
            .then((state) => {
              created.settled = true;
              if (epoch !== resetEpoch) return;
              if (flights.get(key) === created) flights.delete(key);
              if (controller.signal.aborted || created.cancelled) return;
              const resolvedTtl = ttlForState?.(state);
              const baseTtl = resolvedTtl ?? ttl;
              const entryTtl =
                state.status === "unavailable"
                  ? Math.min(baseTtl, UNAVAILABLE_TTL_MS)
                  : state.status === "missing" && missingTtl !== undefined
                    ? Math.min(baseTtl, missingTtl)
                    : baseTtl;
              if (state.status === "ready" && state.data && typeof state.data === "object") {
                const rec = state.data as { kind?: unknown; task?: unknown; decision?: unknown };
                if (rec.kind === "task" && rec.task && typeof rec.task === "object") {
                  const merged = upsertTicketEntity(rec.task as PersistedActionItem);
                  putEntry(key, { status: "ready", data: { kind: "task", task: merged } }, entryTtl, dropOnClose);
                } else if (rec.kind === "decision" && rec.decision && typeof rec.decision === "object") {
                  const merged = upsertDecisionEntity(rec.decision as ActionDecision);
                  putEntry(key, { status: "ready", data: { kind: "decision", decision: merged } }, entryTtl, dropOnClose);
                } else {
                  putEntry(key, state, entryTtl, dropOnClose);
                }
              } else {
                putEntry(key, state, entryTtl, dropOnClose);
              }
              // Its peek already closed: a large payload is not kept.
              if ((readers.get(key) ?? 0) === 0 && entries.get(key)?.dropOnClose) removeEntry(key);
            })
            .finally(() => {
              if (epoch !== resetEpoch) return;
              activeLoads = Math.max(0, activeLoads - 1);
              drainLoadQueue();
            });
        },
      };
      flight = created;
      flights.set(key, created);
      joined = flight;
      joined.users += 1;
      enqueueFlight(created);
    } else {
      if (priority === "high") promoteFlight(flight);
      joined = flight;
      joined.users += 1;
    }
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const left = (readers.get(key) ?? 1) - 1;
    if (left > 0) readers.set(key, left);
    else readers.delete(key);
    if (joined) {
      joined.users -= 1;
      if (joined.users <= 0 && !joined.settled) {
        if (!joined.started && (options.abortOnRelease || options.cancelIfQueued)) {
          joined.cancelled = true;
          joined.controller.abort();
          removeFromQueues(joined);
          if (flights.get(key) === joined) flights.delete(key);
        } else if (options.abortOnRelease) {
          joined.cancelled = true;
          joined.controller.abort();
          removeFromQueues(joined);
          if (flights.get(key) === joined) flights.delete(key);
        }
      }
    }
    if (left <= 0 && entries.get(key)?.dropOnClose) removeEntry(key);
  };
}

function extractAliasFromRefKey(key: string): string | null {
  if (!key.startsWith("ref:")) return null;
  const second = key.indexOf(":", 4);
  if (second < 0) return null;
  const alias = key.slice(second + 1).trim();
  return alias || null;
}

/** What is known for `key` now (a stale answer is still shown while it is read again). */
export function readReferenceData<T>(key: string): ReferenceDataState<T> | null {
  const alias = extractAliasFromRefKey(key);
  if (alias) {
    if (/^T-[1-9]\d*$/i.test(alias)) {
      const held = getTicketByIdOrRef(alias);
      if (held) return { status: "ready", data: { kind: "task", task: held } as unknown as T };
    } else if (/^D-[1-9]\d*$/i.test(alias)) {
      const held = getDecisionByIdOrRef(alias);
      if (held) return { status: "ready", data: { kind: "decision", decision: held } as unknown as T };
    }
  }
  return (entries.get(key)?.state as ReferenceDataState<T> | undefined) ?? null;
}

/** True when `key` currently holds an unexpired cached answer (safe for synchronous action guards). */
export function isReferenceDataFresh(key: string): boolean {
  return fresh(entries.get(key));
}

/** Re-read an exact alias after a write; a read started before the commit cannot settle over it. */
export function refreshReferenceData<T>(key: string, confirmed?: T): void {
  if (confirmed && typeof confirmed === "object") {
    const rec = confirmed as { kind?: unknown; task?: unknown; decision?: unknown };
    if (rec.kind === "task" && rec.task && typeof rec.task === "object") {
      upsertTicketEntity(rec.task as PersistedActionItem);
    } else if (rec.kind === "decision" && rec.decision && typeof rec.decision === "object") {
      upsertDecisionEntity(rec.decision as ActionDecision);
    }
  }
  const flight = flights.get(key);
  if (flight) {
    flights.delete(key);
    flight.cancelled = true;
    flight.controller.abort();
    if (!flight.started) removeFromQueues(flight);
    // An initial lookup has no cached row yet. Give its subscribers a
    // generation to invalidate so they start a post-change lookup as well.
    if (!entries.has(key)) putEntry(key, { status: "loading" }, DEFAULT_TTL_MS, false);
  }
  if (confirmed !== undefined) putEntry(key, { status: "ready", data: confirmed }, DEFAULT_TTL_MS, false);
  const entry = entries.get(key);
  if (entry) {
    entries.set(key, { ...entry, at: -Infinity, generation: entry.generation + 1 });
    notify(key);
  }
}

/** Mark every answer whose key starts with one of `prefixes` as stale: its readers read again. */
export function invalidateReferenceData(prefixes: readonly string[]): void {
  for (const hook of invalidateHooks) hook(prefixes);
  const matching: string[] = [];
  for (const key of new Set([...entries.keys(), ...flights.keys()])) {
    if (prefixes.some((prefix) => key.startsWith(prefix))) {
      matching.push(key);
    }
  }
  // Small sets (and headless tests) refresh synchronously; large caches chunk
  // active-subscriber notifications across animation frames so a board burst
  // never causes a multi-second synchronous redraw stall.
  const SYNC_CHUNK_LIMIT = 24;
  if (
    matching.length <= SYNC_CHUNK_LIMIT ||
    typeof window === "undefined" ||
    typeof window.requestAnimationFrame !== "function"
  ) {
    for (const key of matching) refreshReferenceData(key);
    return;
  }
  const active: string[] = [];
  for (const key of matching) {
    const hasSubscribers = (keyListeners.get(key)?.size ?? 0) > 0;
    if (!hasSubscribers) {
      // Unmounted keys only need their cache timestamp marked stale (no React notify).
      const flight = flights.get(key);
      if (flight) {
        flights.delete(key);
        flight.cancelled = true;
        flight.controller.abort();
        if (!flight.started) removeFromQueues(flight);
      }
      const entry = entries.get(key);
      if (entry) {
        entries.set(key, { ...entry, at: -Infinity, generation: entry.generation + 1 });
      }
    } else {
      active.push(key);
    }
  }
  if (active.length <= SYNC_CHUNK_LIMIT) {
    for (const key of active) refreshReferenceData(key);
    return;
  }
  let idx = 0;
  const epoch = resetEpoch;
  const drainChunk = () => {
    if (epoch !== resetEpoch) return;
    const end = Math.min(idx + SYNC_CHUNK_LIMIT, active.length);
    for (; idx < end; idx += 1) {
      refreshReferenceData(active[idx]!);
    }
    if (idx < active.length) {
      window.requestAnimationFrame(drainChunk);
    }
  };
  drainChunk();
}

// Re-read or patch ticket and decision chips when their board changes.
// Coalesce burst events within a single frame so rapid link/board updates never
// trigger full-cache invalidation storms or abort unrelated lookups.
type PendingItemPatch = {
  ids: string[];
  item: Record<string, unknown>;
};

type PendingStatusPatch = {
  ids: string[];
  status: string;
  title?: string;
  owner?: string | null;
};

function extractHydratedTaskItem(detail: Record<string, unknown>): Record<string, unknown> | null {
  const raw = detail.item;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const item = raw as Record<string, unknown>;
  if (!nonEmptyString(item.id) || !nonEmptyString(item.status)) return null;
  return item;
}

function patchCachedTicketItem(key: string, hydratedItem: Record<string, unknown>): boolean {
  const entry = entries.get(key);
  const existingRecord =
    entry?.state.status === "ready" && entry.state.data && typeof entry.state.data === "object"
      ? (entry.state.data as { kind?: unknown; task?: unknown })
      : null;
  if (existingRecord && existingRecord.kind !== "task") return false;
  const existingTask =
    existingRecord &&
    existingRecord.task &&
    typeof existingRecord.task === "object"
      ? (existingRecord.task as Record<string, unknown>)
      : null;
  const itemId = nonEmptyString(hydratedItem.id);
  const itemRef = nonEmptyString(hydratedItem.ref);
  const keyMatches =
    (itemRef !== null && key.endsWith(`:${itemRef}`)) ||
    (itemId !== null && key.endsWith(`:${itemId}`));
  if (!existingTask && !keyMatches) return false;
  // Abort any pre-change in-flight lookup so an older read cannot overwrite the
  // pushed hydrated item snapshot.
  const flight = flights.get(key);
  if (flight) {
    flights.delete(key);
    flight.cancelled = true;
    flight.controller.abort();
    if (!flight.started) removeFromQueues(flight);
  }
  const nextTask: Record<string, unknown> = existingTask
    ? { ...existingTask, ...hydratedItem }
    : { ...hydratedItem };
  const baseRecord =
    entry?.state.status === "ready" && entry.state.data && typeof entry.state.data === "object"
      ? (entry.state.data as Record<string, unknown>)
      : {};
  putEntry(
    key,
    { status: "ready", data: { ...baseRecord, kind: "task", task: nextTask } },
    entry?.ttl ?? DEFAULT_TTL_MS,
    entry?.dropOnClose ?? false,
  );
  return true;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function collectEventIdentifiers(detail: Record<string, unknown>): string[] {
  const found: string[] = [];
  for (const field of [
    "id",
    "item_id",
    "itemId",
    "itemRef",
    "item_ref",
    "ref",
    "decisionId",
    "decision_id",
    "decisionRef",
    "decision_ref",
  ]) {
    const val = nonEmptyString(detail[field]);
    if (val && !found.includes(val)) found.push(val);
  }
  return found;
}

function entryMatchesIdentifier(key: string, entry: Entry | undefined, idOrRef: string): boolean {
  if (key.endsWith(`:${idOrRef}`)) return true;
  if (!entry || entry.state.status !== "ready") return false;
  const data = entry.state.data;
  if (!data || typeof data !== "object") return false;
  const record = data as {
    kind?: unknown;
    task?: { id?: unknown; ref?: unknown } | null;
    decision?: { id?: unknown; ref?: unknown } | null;
  };
  if (record.kind === "task" && record.task) {
    return record.task.id === idOrRef || record.task.ref === idOrRef;
  }
  if (record.kind === "decision" && record.decision) {
    return record.decision.id === idOrRef || record.decision.ref === idOrRef;
  }
  return false;
}

function patchCachedTicketStatus(key: string, patch: PendingStatusPatch): boolean {
  const entry = entries.get(key);
  if (!entry || entry.state.status !== "ready") return false;
  const data = entry.state.data;
  if (!data || typeof data !== "object") return false;
  const record = data as { kind?: unknown; task?: Record<string, unknown> | null };
  if (record.kind !== "task" || !record.task) return false;
  // Abort any pre-change in-flight lookup so an older read cannot overwrite the
  // pushed status transition.
  const flight = flights.get(key);
  if (flight) {
    flights.delete(key);
    flight.cancelled = true;
    flight.controller.abort();
    if (!flight.started) removeFromQueues(flight);
  }
  const nextTask: Record<string, unknown> = {
    ...record.task,
    status: patch.status,
  };
  if (patch.title !== undefined) nextTask.title = patch.title;
  if (patch.owner !== undefined) nextTask.owner = patch.owner;
  putEntry(
    key,
    { status: "ready", data: { ...record, task: nextTask } },
    entry.ttl,
    entry.dropOnClose,
  );
  return true;
}

function listenForChanges() {
  if (listening || typeof window === "undefined") return;
  listening = true;
  let pendingRaf = 0;
  let pendingFull = false;
  const pendingRefreshIds = new Set<string>();
  const pendingDeletedIds = new Set<string>();
  const pendingItemPatches: PendingItemPatch[] = [];
  const pendingStatusPatches: PendingStatusPatch[] = [];
  const flush = () => {
    pendingRaf = 0;
    const full = pendingFull;
    const refreshIds = [...pendingRefreshIds];
    const deletedIds = new Set(pendingDeletedIds);
    const itemPatches = pendingItemPatches.splice(0, pendingItemPatches.length);
    const statusPatches = pendingStatusPatches.splice(0, pendingStatusPatches.length);
    pendingFull = false;
    pendingRefreshIds.clear();
    pendingDeletedIds.clear();
    if (full) {
      invalidateReferenceData(["ref:"]);
      return;
    }

    const allRefKeys = [...new Set([...entries.keys(), ...flights.keys()])].filter((key) =>
      key.startsWith("ref:"),
    );
    const patchedKeys = new Set<string>();
    const keysToRefresh = new Set<string>();

    // 0. Apply full hydrated item payloads directly in place (0 RPCs, single-chip notify).
    for (const patch of itemPatches) {
      for (const key of allRefKeys) {
        if (!patch.ids.some((id) => entryMatchesIdentifier(key, entries.get(key), id))) continue;
        if (patch.ids.some((id) => deletedIds.has(id))) {
          keysToRefresh.add(key);
          continue;
        }
        if (patchCachedTicketItem(key, patch.item)) {
          patchedKeys.add(key);
        } else if (flights.has(key) || entries.has(key)) {
          keysToRefresh.add(key);
        }
      }
    }

    // 1. Apply status-only transitions directly in place when no full item payload accompanied the event.
    for (const patch of statusPatches) {
      for (const key of allRefKeys) {
        if (patchedKeys.has(key)) continue;
        if (!patch.ids.some((id) => entryMatchesIdentifier(key, entries.get(key), id))) continue;
        if (patch.ids.some((id) => deletedIds.has(id))) {
          keysToRefresh.add(key);
          continue;
        }
        if (patchCachedTicketStatus(key, patch)) {
          patchedKeys.add(key);
        } else if (flights.has(key) || entries.has(key)) {
          keysToRefresh.add(key);
        }
      }
    }

    // 2. Targeted re-read for non-status item/decision updates (matched by alias OR UUID).
    if (refreshIds.length > 0) {
      for (const key of allRefKeys) {
        const entry = entries.get(key);
        const matchedDelete = [...deletedIds].some((id) =>
          entryMatchesIdentifier(key, entry, id),
        );
        // An in-flight lookup whose UUID is not yet cached cannot be proven
        // distinct from a deleted item; abort & re-read it so a pre-delete
        // response can never land as ready.
        const unknownInFlightOnDelete =
          deletedIds.size > 0 && flights.has(key) && (!entry || entry.state.status !== "ready");
        if (patchedKeys.has(key) && !matchedDelete) continue;
        if (
          unknownInFlightOnDelete ||
          refreshIds.some((id) => entryMatchesIdentifier(key, entry, id))
        ) {
          keysToRefresh.add(key);
        }
      }
    }

    if (keysToRefresh.size > 0) {
      for (const hook of invalidateHooks) hook(["ref:"]);
      for (const key of keysToRefresh) refreshReferenceData(key);
    }
  };
  const scheduleFlush = (immediate = false) => {
    if (immediate || typeof window.requestAnimationFrame !== "function") {
      if (pendingRaf && typeof window.cancelAnimationFrame === "function") {
        window.cancelAnimationFrame(pendingRaf);
        pendingRaf = 0;
      }
      flush();
      return;
    }
    if (!pendingRaf) pendingRaf = window.requestAnimationFrame(flush);
  };
  window.addEventListener(LENS_ACTION_ITEMS_REFRESH_EVENT, (event: Event) => {
    const detail =
      event instanceof CustomEvent && event.detail && typeof event.detail === "object"
        ? (event.detail as Record<string, unknown>)
        : null;
    if (!detail || missedEvents(detail)) {
      pendingFull = true;
      scheduleFlush();
      return;
    }
    const kind = nonEmptyString(detail.kind);
    const rawId = nonEmptyString(detail.id);
    // Ignore Jira sync chatter and pure metadata/track/column reorders that
    // cannot change any ticket or decision chip.
    if (detail.jira === true || kind === "jira" || (rawId !== null && rawId.startsWith("jira:"))) {
      return;
    }
    if (kind === "track") {
      return;
    }
    if (kind === "column") {
      const rewritten = typeof detail.rewrittenTaskCount === "number" ? detail.rewrittenTaskCount : 0;
      const moved = typeof detail.movedTaskCount === "number" ? detail.movedTaskCount : 0;
      if (rewritten > 0 || moved > 0) {
        pendingFull = true;
        scheduleFlush();
      }
      return;
    }

    const ids = collectEventIdentifiers(detail);
    if (ids.length === 0) {
      pendingFull = true;
      scheduleFlush();
      return;
    }

    if (detail.deleted === true) {
      for (const id of ids) {
        pendingDeletedIds.add(id);
        pendingRefreshIds.add(id);
      }
      scheduleFlush(true);
      return;
    }

    const hydratedItem = extractHydratedTaskItem(detail);
    if (hydratedItem) {
      upsertTicketEntity(hydratedItem as unknown as PersistedActionItem);
      const itemIds = [...ids];
      for (const extra of [nonEmptyString(hydratedItem.id), nonEmptyString(hydratedItem.ref)]) {
        if (extra && !itemIds.includes(extra)) itemIds.push(extra);
      }
      pendingItemPatches.push({ ids: itemIds, item: hydratedItem });
      scheduleFlush();
      return;
    }

    // Full decision payload carried on the lane: update entity store + matching reference entries in 0 RPCs.
    if (
      detail.decision &&
      typeof detail.decision === "object" &&
      !Array.isArray(detail.decision) &&
      typeof (detail.decision as Record<string, unknown>).id === "string" &&
      typeof (detail.decision as Record<string, unknown>).ref === "string"
    ) {
      const dec = detail.decision as ActionDecision;
      upsertDecisionEntity(dec);
      for (const key of [...entries.keys()]) {
        if (!key.startsWith("ref:")) continue;
        if (entryMatchesIdentifier(key, entries.get(key), dec.id) || entryMatchesIdentifier(key, entries.get(key), dec.ref)) {
          const entry = entries.get(key);
          if (entry) {
            putEntry(key, { status: "ready", data: { kind: "decision", decision: dec } }, entry.ttl, entry.dropOnClose);
          }
        }
      }
      return;
    }

    const after =
      detail.after && typeof detail.after === "object"
        ? (detail.after as Record<string, unknown>)
        : null;
    const nextStatus = after ? nonEmptyString(after.status) : null;
    if (nextStatus) {
      const title = nonEmptyString(detail.title) ?? undefined;
      const owner =
        after && "owner" in after
          ? (typeof after.owner === "string" ? after.owner : null)
          : undefined;
      pendingStatusPatches.push({
        ids,
        status: nextStatus,
        ...(title !== undefined ? { title } : {}),
        ...(owner !== undefined ? { owner } : {}),
      });
      scheduleFlush();
      return;
    }

    for (const id of ids) pendingRefreshIds.add(id);
    scheduleFlush();
  });
}

/**
 * The state for `key`, read through the cache. `null` key: nothing to read.
 * The first render already shows a cached answer (no loading flash when a
 * chip remounts); a stale one stays on screen while it is read again. Only
 * a change to THIS key re-renders the caller.
 */
export function useReferenceData<T>(
  key: string | null,
  loader: ReferenceLoader<T>,
  options: UseReferenceDataOptions<T> = {},
): ReferenceDataState<T> | null {
  const subscribe = useCallback((listener: () => void) => (key ? subscribeKey(key, listener) : () => undefined), [key]);
  const snapshot = useCallback(() => (key ? entries.get(key) ?? null : null), [key]);
  const entry = useSyncExternalStore(subscribe, snapshot, snapshot);
  const loaderRef = useRef(loader);
  loaderRef.current = loader;
  const ttlForStateRef = useRef(options.ttlForState);
  ttlForStateRef.current = options.ttlForState;
  const {
    abortOnRelease = false,
    cancelIfQueued = false,
    enabled = true,
    hideExpiredWhileRevalidating = false,
    priority,
    retryNonce = 0,
    ttlMs,
    missingTtlMs,
  } = options;
  // An invalidation (a new generation) re-runs the read; an answer arriving does not.
  const generation = entry?.generation ?? 0;
  // Re-arm on fresh interactions when the cached answer is a transient failure or has expired.
  const activeRetryNonce =
    entry && (entry.state.status === "unavailable" || !fresh(entry)) ? retryNonce : 0;
  useEffect(() => {
    listenForChanges();
    if (!key || !enabled) return;
    // Capture the loader and TTL policy for this (key, generation) at enqueue time so a
    // deferred flight still runs the original target's loader even if this
    // component rebinds to a different key while another subscriber holds it.
    const capturedLoader = loaderRef.current;
    const capturedTtlForState = ttlForStateRef.current;
    return acquireReferenceData(key, capturedLoader, {
      abortOnRelease,
      cancelIfQueued,
      ...(priority === undefined ? {} : { priority }),
      ...(ttlMs === undefined ? {} : { ttlMs }),
      ...(missingTtlMs === undefined ? {} : { missingTtlMs }),
      ...(capturedTtlForState === undefined ? {} : { ttlForState: capturedTtlForState }),
    });
  }, [key, enabled, abortOnRelease, cancelIfQueued, priority, ttlMs, missingTtlMs, generation, activeRetryNonce]);
  if (!key) return null;
  if (hideExpiredWhileRevalidating && entry && !fresh(entry)) {
    return enabled ? { status: "loading" } : null;
  }
  if (!enabled) return (entry?.state as ReferenceDataState<T> | undefined) ?? null;
  return (entry?.state as ReferenceDataState<T> | undefined) ?? { status: "loading" };
}

/** Register a sibling cache invalidation hook invoked by `invalidateReferenceData`. */
export function onReferenceDataInvalidate(hook: (prefixes: readonly string[]) => void): void {
  invalidateHooks.add(hook);
}

/** Register a sibling cache reset hook invoked by `resetReferenceDataForTests`. */
export function onReferenceDataResetForTests(hook: () => void): void {
  resetHooks.add(hook);
}

/** Tests only: the cache's size now. */
export function referenceCacheStats(): { entries: number; bytes: number } {
  return { entries: entries.size, bytes: totalBytes };
}

/** Tests only: active and queued load counts. */
export function referenceLoadQueueStats(): { active: number; queued: number } {
  return { active: activeLoads, queued: highQueue.length + normalQueue.length };
}

/** Tests only: forget every answer and read. */
export function resetReferenceDataForTests(): void {
  resetEpoch += 1;
  activeLoads = 0;
  highQueue.length = 0;
  normalQueue.length = 0;
  for (const flight of flights.values()) {
    flight.cancelled = true;
    flight.controller.abort();
  }
  flights.clear();
  const keys = [...entries.keys()];
  entries.clear();
  readers.clear();
  totalBytes = 0;
  resetBoardEntityStoreForTests();
  for (const hook of resetHooks) hook();
  for (const key of keys) notify(key);
}
