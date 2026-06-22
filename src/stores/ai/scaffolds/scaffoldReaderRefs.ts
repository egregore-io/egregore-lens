// Reader ref-counting for subscription-driven scaffold loading.
//
// A scaffold's data is fetched when its first reader mounts and is kept live
// (re-fetched on backend change notifications) only while ≥1 reader is mounted —
// "streams while watched, stops when none". Nothing here gates a component from
// MOUNTING; a surface acquires a reader as a side effect of reading, and renders
// its own empty state when no data has arrived.
//
// A reader can be scoped to a single scaffold (`sessionId:scaffoldKey`) or to a
// whole session via the wildcard (`sessionId:*`), which the all-scaffolds
// consumer (the aux-lane port) uses since it does not know keys ahead of time.

export type ReaderRefs = Map<string, number>;

export const SESSION_WILDCARD = "*";

export function readerRefKey(sessionId: string, scaffoldKey: string): string {
  return `${sessionId}:${scaffoldKey}`;
}

/** Register a reader. Returns true when this is the FIRST reader of the key
 * (0 → 1), i.e. the caller should trigger the initial load. */
export function acquireReader(refs: ReaderRefs, key: string): boolean {
  const count = refs.get(key) ?? 0;
  refs.set(key, count + 1);
  return count === 0;
}

/** Deregister a reader. Returns true when this was the LAST reader (1 → 0). */
export function releaseReader(refs: ReaderRefs, key: string): boolean {
  const count = refs.get(key) ?? 0;
  if (count <= 1) {
    refs.delete(key);
    return count === 1;
  }
  refs.set(key, count - 1);
  return false;
}

/** Whether a scaffold has any live reader — a direct reader of its key, or a
 * session-wildcard reader (the all-scaffolds consumer). Backend-change refreshes
 * are gated on this so unwatched scaffolds stop streaming. */
export function hasReader(
  refs: ReaderRefs,
  sessionId: string,
  scaffoldKey: string,
): boolean {
  if ((refs.get(readerRefKey(sessionId, scaffoldKey)) ?? 0) > 0) return true;
  return (refs.get(readerRefKey(sessionId, SESSION_WILDCARD)) ?? 0) > 0;
}
