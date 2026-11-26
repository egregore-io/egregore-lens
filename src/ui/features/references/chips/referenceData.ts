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
type Flight = { controller: AbortController; users: number; settled: boolean };

const DEFAULT_TTL_MS = 60_000;
/** The cache's bounds: at most this many answers and this many (estimated) bytes. */
export const REFERENCE_CACHE_MAX_ENTRIES = 400;
export const REFERENCE_CACHE_MAX_BYTES = 4 * 1024 * 1024;
/** A peek payload larger than this is not kept once its peek closes. */
const DROP_ON_CLOSE_BYTES = 16 * 1024;

const entries = new Map<string, Entry>();
const flights = new Map<string, Flight>();
const keyListeners = new Map<string, Set<() => void>>();
/** Readers (mounted chips and open peeks) per key: a key in use is never evicted. */
const readers = new Map<string, number>();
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

type AcquireOptions = { abortOnRelease?: boolean; ttlMs?: number };

/**
 * Join (or start) the read for `key`. Returns its release: the last release
 * of a read that has not answered aborts it when `abortOnRelease` is set (a
 * peek that closed), so nothing it answers later is kept or drawn; and a
 * large peek payload is dropped then.
 */
export function acquireReferenceData<T>(key: string, loader: ReferenceLoader<T>, options: AcquireOptions = {}): () => void {
  readers.set(key, (readers.get(key) ?? 0) + 1);
  touch(key);
  let joined: Flight | null = null;
  if (!fresh(entries.get(key))) {
    let flight = flights.get(key);
    if (!flight) {
      const controller = new AbortController();
      const started: Flight = { controller, users: 0, settled: false };
      flight = started;
      flights.set(key, started);
      const ttl = options.ttlMs ?? DEFAULT_TTL_MS;
      const dropOnClose = Boolean(options.abortOnRelease);
      let read: Promise<ReferenceDataState<T>>;
      try {
        read = loader(controller.signal);
      } catch {
        read = Promise.resolve({ status: "unavailable" });
      }
      void read
        .catch((): ReferenceDataState<T> => ({ status: "unavailable" }))
        .then((state) => {
          started.settled = true;
          if (flights.get(key) === started) flights.delete(key);
          if (controller.signal.aborted) return;
          putEntry(key, state, ttl, dropOnClose);
          // Its peek already closed: a large payload is not kept.
          if ((readers.get(key) ?? 0) === 0 && entries.get(key)?.dropOnClose) removeEntry(key);
        });
    }
    joined = flight;
    joined.users += 1;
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
      if (options.abortOnRelease && joined.users <= 0 && !joined.settled) {
        joined.controller.abort();
        if (flights.get(key) === joined) flights.delete(key);
      }
    }
    if (left <= 0 && entries.get(key)?.dropOnClose) removeEntry(key);
  };
}

/** What is known for `key` now (a stale answer is still shown while it is read again). */
export function readReferenceData<T>(key: string): ReferenceDataState<T> | null {
  return (entries.get(key)?.state as ReferenceDataState<T> | undefined) ?? null;
}

/** Re-read an exact alias after a write; a read started before the commit cannot settle over it. */
export function refreshReferenceData<T>(key: string, confirmed?: T): void {
  const flight = flights.get(key);
  if (flight) {
    flights.delete(key);
    flight.controller.abort();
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
  for (const key of new Set([...entries.keys(), ...flights.keys()])) {
    if (prefixes.some((prefix) => key.startsWith(prefix))) refreshReferenceData(key);
  }
}

// Re-read ticket and decision chips when their board changes.
function listenForChanges() {
  if (listening || typeof window === "undefined") return;
  listening = true;
  window.addEventListener(LENS_ACTION_ITEMS_REFRESH_EVENT, () => invalidateReferenceData(["ref:"]));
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
  options: AcquireOptions = {},
): ReferenceDataState<T> | null {
  const subscribe = useCallback((listener: () => void) => (key ? subscribeKey(key, listener) : () => undefined), [key]);
  const snapshot = useCallback(() => (key ? entries.get(key) ?? null : null), [key]);
  const entry = useSyncExternalStore(subscribe, snapshot, snapshot);
  const loaderRef = useRef(loader);
  loaderRef.current = loader;
  const { abortOnRelease = false, ttlMs } = options;
  // An invalidation (a new generation) re-runs the read; an answer arriving does not.
  const generation = entry?.generation ?? 0;
  useEffect(() => {
    listenForChanges();
    if (!key) return;
    return acquireReferenceData(key, (signal) => loaderRef.current(signal), {
      abortOnRelease,
      ...(ttlMs === undefined ? {} : { ttlMs }),
    });
  }, [key, abortOnRelease, ttlMs, generation]);
  if (!key) return null;
  return (entry?.state as ReferenceDataState<T> | undefined) ?? { status: "loading" };
}

/** Tests only: the cache's size now. */
export function referenceCacheStats(): { entries: number; bytes: number } {
  return { entries: entries.size, bytes: totalBytes };
}

/** Tests only: forget every answer and read. */
export function resetReferenceDataForTests(): void {
  for (const flight of flights.values()) flight.controller.abort();
  flights.clear();
  const keys = [...entries.keys()];
  entries.clear();
  readers.clear();
  totalBytes = 0;
  for (const key of keys) notify(key);
}
