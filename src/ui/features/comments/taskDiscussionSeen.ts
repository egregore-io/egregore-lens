// Each desktop user's renderer profile has its own local storage. Immutable
// comment IDs, unlike timestamps, distinguish replies written in the same tick.
const PREFIX = "lens:comments:seen:v1:";
const RECENT_LIMIT = 32;
const visits = new Map<string, { ids: readonly string[]; persisted: boolean }>();
const subscribers = new Map<string, Set<() => void>>();
// T-1154: Cache parsed per-task seen entry lists in memory while subscribed so
// virtualized / dense Action Board rows do not hit localStorage.getItem + JSON.parse
// on every keystroke or re-render. Invalidated on storage events and last unsubscribe.
const cachedSeen = new Map<string, readonly string[]>();

function readSeenFromStorage(taskId: string): readonly string[] {
  const visit = visits.get(taskId);
  try {
    const raw = window.localStorage.getItem(PREFIX + taskId);
    const stored: unknown = raw && JSON.parse(raw);
    const ids = Array.isArray(stored) ? stored.filter((id) => typeof id === "string") : [];
    return visit && !visit.persisted ? [...ids, ...visit.ids] : ids;
  } catch {
    return visit?.ids ?? [];
  }
}

function seenEntries(taskId: string): readonly string[] {
  if (subscribers.has(taskId)) {
    const cached = cachedSeen.get(taskId);
    if (cached !== undefined) return cached;
    const fresh = readSeenFromStorage(taskId);
    cachedSeen.set(taskId, fresh);
    return fresh;
  }
  return readSeenFromStorage(taskId);
}

export function hasSeenTaskEntry(taskId: string, entryId: string): boolean {
  return seenEntries(taskId).includes(entryId);
}

export function markTaskDiscussionSeen(taskId: string, displayedEntryIds: readonly string[]): void {
  if (!displayedEntryIds.length) return;
  const previous = seenEntries(taskId);
  const displayed = new Set(displayedEntryIds);
  if (displayedEntryIds.every((id) => previous.includes(id))) return;
  const older = [...new Set(previous)].filter((id) => !displayed.has(id));
  const next = [...older.slice(-RECENT_LIMIT), ...displayed];
  try {
    window.localStorage.setItem(PREFIX + taskId, JSON.stringify(next));
    visits.set(taskId, { ids: next, persisted: true });
  } catch {
    visits.set(taskId, { ids: next, persisted: false });
  }
  if (subscribers.has(taskId)) cachedSeen.set(taskId, next);
  else cachedSeen.delete(taskId);
  subscribers.get(taskId)?.forEach((notify) => notify());
}

function onStorage(event: StorageEvent): void {
  if (event.key === null) {
    cachedSeen.clear();
    subscribers.forEach((listeners) => listeners.forEach((notify) => notify()));
  } else if (event.key.startsWith(PREFIX)) {
    const taskId = event.key.slice(PREFIX.length);
    cachedSeen.delete(taskId);
    subscribers.get(taskId)?.forEach((notify) => notify());
  }
}

export function subscribeTaskSeen(taskId: string, notify: () => void): () => void {
  if (subscribers.size === 0) window.addEventListener("storage", onStorage);
  const listeners = subscribers.get(taskId) ?? new Set<() => void>();
  subscribers.set(taskId, listeners);
  listeners.add(notify);
  return () => {
    listeners.delete(notify);
    if (!listeners.size) {
      subscribers.delete(taskId);
      cachedSeen.delete(taskId);
    }
    if (!subscribers.size) window.removeEventListener("storage", onStorage);
  };
}
