// What a reference chip and its peek show, read from the app's existing
// verbs (the ticket and decision lookup, the workspace file read, a plugin
// kind's own peek) through ONE cache: a read is shared by every chip and
// peek that asks for the same key while it runs, kept for a while once it
// answers, and refreshed (never blanked) when the board says things changed.
// A peek's read is cancelled when the peek closes before it answers; a
// chip's own small read is never cancelled (it is cheap, and a chip that
// remounts while a message streams must not start it again).
import { useEffect, useRef, useSyncExternalStore } from "react";
import { LENS_ACTION_ITEMS_REFRESH_EVENT } from "@/lib/protocol";

export type ReferenceDataState<T> =
  | { status: "loading" }
  | { status: "ready"; data: T }
  /** The thing does not exist (any more): the chip's unavailable state. */
  | { status: "missing" }
  /** It could not be read here (no runtime, a transport failure): drawn plainly, no error. */
  | { status: "unavailable" };

export type ReferenceLoader<T> = (signal: AbortSignal) => Promise<ReferenceDataState<T>>;

type Entry = { state: ReferenceDataState<unknown>; at: number; ttl: number };
type Flight = { controller: AbortController; users: number; settled: boolean };

const DEFAULT_TTL_MS = 60_000;
const entries = new Map<string, Entry>();
const flights = new Map<string, Flight>();
const listeners = new Set<() => void>();
let revision = 0;
let epoch = 0;
let refreshListening = false;

function changed() {
  revision += 1;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const snapshot = () => revision;

function fresh(entry: Entry | undefined): boolean {
  return Boolean(entry && Date.now() - entry.at <= entry.ttl);
}

/**
 * Join (or start) the read for `key`. Returns its release: the last release
 * of a read that has not answered aborts it when `abortOnRelease` is set (a
 * peek that closed), so nothing it answers later is kept or drawn.
 */
export function acquireReferenceData<T>(
  key: string,
  loader: ReferenceLoader<T>,
  options: { abortOnRelease?: boolean; ttlMs?: number } = {},
): () => void {
  if (fresh(entries.get(key))) return () => undefined;
  let flight = flights.get(key);
  if (!flight) {
    const controller = new AbortController();
    const started: Flight = { controller, users: 0, settled: false };
    flight = started;
    flights.set(key, started);
    const ttl = options.ttlMs ?? DEFAULT_TTL_MS;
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
        entries.set(key, { state, at: Date.now(), ttl });
        changed();
      });
  }
  const joined = flight;
  joined.users += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    joined.users -= 1;
    if (options.abortOnRelease && joined.users <= 0 && !joined.settled) {
      joined.controller.abort();
      if (flights.get(key) === joined) flights.delete(key);
    }
  };
}

/** What is known for `key` now (a stale answer is still shown while it is read again). */
export function readReferenceData<T>(key: string): ReferenceDataState<T> | null {
  return (entries.get(key)?.state as ReferenceDataState<T> | undefined) ?? null;
}

/** Mark every answer whose key starts with one of `prefixes` as stale: mounted readers read again. */
export function invalidateReferenceData(prefixes: readonly string[]): void {
  let any = false;
  for (const [key, entry] of entries) {
    if (prefixes.some((prefix) => key.startsWith(prefix))) {
      entry.at = 0;
      any = true;
    }
  }
  if (!any) return;
  epoch += 1;
  changed();
}

// A ticket or decision changed on the board: their chips read again. One
// window listener for the app's lifetime, added by the first chip.
function listenForBoardChanges() {
  if (refreshListening || typeof window === "undefined") return;
  refreshListening = true;
  window.addEventListener(LENS_ACTION_ITEMS_REFRESH_EVENT, () => invalidateReferenceData(["ref:"]));
}

/**
 * The state for `key`, read through the cache. `null` key: nothing to read.
 * The first render already shows a cached answer (no loading flash when a
 * chip remounts); a stale one stays on screen while it is read again.
 */
export function useReferenceData<T>(
  key: string | null,
  loader: ReferenceLoader<T>,
  options: { abortOnRelease?: boolean; ttlMs?: number } = {},
): ReferenceDataState<T> | null {
  useSyncExternalStore(subscribe, snapshot, snapshot);
  const loaderRef = useRef(loader);
  loaderRef.current = loader;
  const { abortOnRelease = false, ttlMs } = options;
  const currentEpoch = epoch;
  useEffect(() => {
    listenForBoardChanges();
    if (!key) return;
    return acquireReferenceData(key, (signal) => loaderRef.current(signal), {
      abortOnRelease,
      ...(ttlMs === undefined ? {} : { ttlMs }),
    });
  }, [key, abortOnRelease, ttlMs, currentEpoch]);
  if (!key) return null;
  return readReferenceData<T>(key) ?? { status: "loading" };
}

/** Tests only: forget every answer and read. */
export function resetReferenceDataForTests(): void {
  for (const flight of flights.values()) flight.controller.abort();
  flights.clear();
  entries.clear();
  epoch += 1;
  changed();
}
