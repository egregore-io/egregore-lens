// Each desktop user's renderer profile has its own local storage. Immutable
// comment IDs, unlike timestamps, distinguish replies written in the same tick.
const PREFIX = "lens:comments:seen:v1:";
const RECENT_LIMIT = 32;
const visits = new Map<string, { ids: readonly string[]; persisted: boolean }>();
const subscribers = new Map<string, Set<() => void>>();

function seenEntries(taskId: string): readonly string[] {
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
  subscribers.get(taskId)?.forEach((notify) => notify());
}

function onStorage(event: StorageEvent): void {
  if (event.key === null) {
    subscribers.forEach((listeners) => listeners.forEach((notify) => notify()));
  } else if (event.key.startsWith(PREFIX)) {
    subscribers.get(event.key.slice(PREFIX.length))?.forEach((notify) => notify());
  }
}

export function subscribeTaskSeen(taskId: string, notify: () => void): () => void {
  if (subscribers.size === 0) window.addEventListener("storage", onStorage);
  const listeners = subscribers.get(taskId) ?? new Set<() => void>();
  subscribers.set(taskId, listeners);
  listeners.add(notify);
  return () => {
    listeners.delete(notify);
    if (!listeners.size) subscribers.delete(taskId);
    if (!subscribers.size) window.removeEventListener("storage", onStorage);
  };
}
