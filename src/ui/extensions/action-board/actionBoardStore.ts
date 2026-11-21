import { useCallback, useEffect, useRef, useState } from "react";
import { LENS_ACTION_ITEMS_REFRESH_EVENT } from "@/lib/protocol";
import type { ProjectActionItemsReadStatus } from "@/ports";
import {
  createActionItem,
  createExtensionStorage,
  deleteActionItem,
  listActionItems,
  updateActionItem,
  useOpenExtensionSurface,
  type PersistedActionItem,
} from "@/ui/extensions/host";
import { normalizeActionItem, type ActionItem } from "./actionBoardModel";

const actionBoardStorage = createExtensionStorage("action-board");
const ITEMS_KEY = "items:v1";
const ITEMS_CACHE_KEY = "items:cache:v2";
const ITEMS_MIGRATED_KEY = "items:v1:migrated-to-sqlite";
const SELECTED_ACTION_KEY = "selected";
const ACTION_BOARD_ASSISTANT_SESSION_KEY = "assistant-session";

export function usePersistentActionItems() {
  const [items, setItemsState] = useState<ActionItem[]>(() => readCachedItems());
  const itemsRef = useRef(items);

  const replaceItems = useCallback((next: ActionItem[]) => {
    itemsRef.current = next;
    setItemsState(next);
  }, []);

  // The store notifies on every cache write (its own refreshes included), so
  // the hook only follows the cache; it never applies a refresh result itself.
  useEffect(() => {
    const refresh = () => replaceItems(readCachedItems());
    const unsubscribe = subscribeActionBoardItems(refresh);
    refresh();
    void refreshActionBoardItems();
    return unsubscribe;
  }, [replaceItems]);

  const setItems = useCallback(
    (updater: (current: ActionItem[]) => ActionItem[]) => {
      const previousItems = itemsRef.current;
      const nextItems = updater(previousItems);
      replaceItems(nextItems);
      deferActionBoardPersistence(previousItems, nextItems);
    },
    [replaceItems],
  );

  return [items, setItems] as const;
}

export function readSelectedActionId(): string | null {
  return actionBoardStorage.readText(SELECTED_ACTION_KEY);
}

export function writeSelectedActionId(id: string) {
  actionBoardStorage.writeText(SELECTED_ACTION_KEY, id);
}

export function clearSelectedActionId() {
  actionBoardStorage.remove(SELECTED_ACTION_KEY);
}

export function listenSelectedActionIdChange(refresh: () => void) {
  return actionBoardStorage.subscribe(SELECTED_ACTION_KEY, refresh);
}

export function readActionBoardItems(): ActionItem[] {
  return readCachedItems();
}

/**
 * Subscribe to the item cache. While at least one subscriber exists the store
 * holds exactly one window listener for the bridged backend change event and
 * refreshes from the backend on it; the returned function is idempotent.
 */
export function subscribeActionBoardItems(refresh: () => void) {
  const unsubscribeCache = actionBoardStorage.subscribe(ITEMS_CACHE_KEY, refresh);
  const statusListener = () => refresh();
  readStatusListeners.add(statusListener);
  retainBackendChangeListener();
  let subscribed = true;
  return () => {
    if (!subscribed) return;
    subscribed = false;
    readStatusListeners.delete(statusListener);
    unsubscribeCache();
    releaseBackendChangeListener();
  };
}

/**
 * Whether the items are current. `stale` means the last backend read failed,
 * or its result could not be written to the cache, so the items are the last
 * ones loaded. Subscribers are notified when it changes.
 */
export function readActionBoardReadStatus(): ProjectActionItemsReadStatus {
  return readFailure === null ? { state: "current" } : { state: "stale", error: readFailure };
}

export function readActionBoardAssistantSessionId() {
  return actionBoardStorage.readText(ACTION_BOARD_ASSISTANT_SESSION_KEY);
}

export function writeActionBoardAssistantSessionId(sessionId: string) {
  actionBoardStorage.writeText(ACTION_BOARD_ASSISTANT_SESSION_KEY, sessionId);
}

/** Open the detail companion surface. Its exclusive claim and its lifetime
 * binding to the board (companionOf) are declared on the registered surface;
 * the layout layer enforces both, so this opener carries no policy. */
export function useRevealActionBoardDetail() {
  const openExtensionSurface = useOpenExtensionSurface();
  return useCallback(() => {
    openExtensionSurface("lens.action-board", "action-board-detail");
  }, [openExtensionSurface]);
}

export function hideActionBoardDetail(closeDetail?: () => void) {
  closeDetail?.();
}

function deferActionBoardPersistence(
  previousItems: ActionItem[],
  nextItems: ActionItem[],
) {
  // Counted now, not in the microtask: a backend read that resolves before
  // the deferred write must already see that a newer local state exists.
  // Every exit of the persist ends it exactly once: a throw before the
  // backend write starts, the write settling either way, or failing to
  // schedule it at all. A cache write that fails (QuotaExceededError) is
  // logged and the backend write still runs.
  localRevision += 1;
  beginPersist();
  let ended = false;
  const end = () => {
    if (ended) return;
    ended = true;
    endPersist();
  };
  const persist = () => {
    let delta: Promise<void> | null = null;
    try {
      writeCachedItems(nextItems);
      delta = persistItemDelta(previousItems, nextItems);
    } finally {
      if (delta) void delta.then(end, end);
      else end();
    }
  };
  try {
    if (typeof queueMicrotask === "function") queueMicrotask(persist);
    else void Promise.resolve().then(persist);
  } catch (error) {
    end();
    throw error;
  }
}

function readStoredItems(): ActionItem[] {
  const parsed = actionBoardStorage.readJson<unknown[]>(ITEMS_KEY, []);
  if (!Array.isArray(parsed)) return [];
  return parsed.map(normalizeActionItem).filter(Boolean) as ActionItem[];
}

// Reads are structurally shared: the same cache text returns the same array,
// and an item whose content did not change keeps its object identity, so a
// refresh that only changed other items does not re-key or reset a view
// (for example the detail editor's draft) bound to an unchanged one.
let cachedRead: { raw: string | null; items: ActionItem[] } | null = null;

function readCachedItems(): ActionItem[] {
  const raw = actionBoardStorage.readText(ITEMS_CACHE_KEY);
  if (cachedRead && cachedRead.raw === raw) return cachedRead.items;
  const parsed = actionBoardStorage.readJson<unknown[]>(ITEMS_CACHE_KEY, []);
  const fresh = Array.isArray(parsed)
    ? (parsed.map(normalizeActionItem).filter(Boolean) as ActionItem[])
    : [];
  const previous = new Map(
    (cachedRead?.items ?? []).map((item) => [item.id, item] as const),
  );
  const items = fresh.map((item) => {
    const known = previous.get(item.id);
    return known && JSON.stringify(known) === JSON.stringify(item) ? known : item;
  });
  cachedRead = { raw, items };
  return items;
}

/** Write the cache. Never throws: a storage failure is logged and reported. */
function writeCachedItems(items: ActionItem[]): unknown {
  try {
    actionBoardStorage.writeJson(ITEMS_CACHE_KEY, items);
    return null;
  } catch (error) {
    console.warn("Action Board could not write its local cache.", error);
    return error ?? new Error("cache write failed");
  }
}

function failureText(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return String(error || "unknown error");
}

// --- Backend refresh -----------------------------------------------------
//
// One read is in flight at a time. Any refresh asked for while it runs (a
// backend change event or an explicit caller) folds into ONE trailing read
// that starts after it, so a burst costs at most two reads and a later read
// can never resolve before an earlier one. A read result is applied only when
// no newer state exists: no local write was made (or is still persisting) and
// no other window rewrote the cache since the read started. Otherwise it is
// dropped and re-read once the local writes have settled. Every caller gets
// the store's current items once the reads it waited on are done.

let localRevision = 0;
let pendingPersists = 0;
let refreshAfterPersists = false;
let refreshRequested = false;
let refreshLoop: Promise<void> | null = null;
let backendChangeSubscribers = 0;
let readFailure: string | null = null;
const readStatusListeners = new Set<() => void>();

function setReadFailure(next: string | null) {
  if (next === readFailure) return;
  readFailure = next;
  for (const listener of [...readStatusListeners]) listener();
}

export function refreshActionBoardItems(): Promise<ActionItem[]> {
  refreshRequested = true;
  if (!refreshLoop) refreshLoop = runRefreshLoop();
  return refreshLoop.then(() => readCachedItems());
}

async function runRefreshLoop(): Promise<void> {
  try {
    while (refreshRequested) {
      refreshRequested = false;
      await readBackendOnce();
    }
  } finally {
    // Same synchronous step as the final loop check: a request made after it
    // starts a new loop instead of being lost.
    refreshLoop = null;
  }
}

async function readBackendOnce(): Promise<void> {
  const startedAtRevision = localRevision;
  const startedAtCache = actionBoardStorage.readText(ITEMS_CACHE_KEY);
  const { items: next, failure } = await loadBackendItems();
  setReadFailure(failure);
  if (pendingPersists > 0) {
    refreshAfterPersists = true;
    return;
  }
  if (
    localRevision !== startedAtRevision ||
    actionBoardStorage.readText(ITEMS_CACHE_KEY) !== startedAtCache
  ) {
    refreshRequested = true;
    return;
  }
  const cacheFailure = writeCachedItems(next);
  if (cacheFailure) setReadFailure(`local cache write failed: ${failureText(cacheFailure)}`);
}

function beginPersist() {
  pendingPersists += 1;
}

function endPersist() {
  pendingPersists = Math.max(0, pendingPersists - 1);
  if (pendingPersists === 0 && refreshAfterPersists) {
    refreshAfterPersists = false;
    void refreshActionBoardItems();
  }
}

function onBackendActionItemsChanged() {
  void refreshActionBoardItems();
}

function retainBackendChangeListener() {
  if (typeof window === "undefined" || typeof window.addEventListener !== "function") {
    return;
  }
  backendChangeSubscribers += 1;
  if (backendChangeSubscribers === 1) {
    window.addEventListener(LENS_ACTION_ITEMS_REFRESH_EVENT, onBackendActionItemsChanged);
  }
}

function releaseBackendChangeListener() {
  if (typeof window === "undefined" || typeof window.removeEventListener !== "function") {
    return;
  }
  backendChangeSubscribers = Math.max(0, backendChangeSubscribers - 1);
  if (backendChangeSubscribers === 0) {
    window.removeEventListener(LENS_ACTION_ITEMS_REFRESH_EVENT, onBackendActionItemsChanged);
  }
}

async function loadBackendItems(): Promise<{
  items: ActionItem[];
  failure: string | null;
}> {
  const legacy = readStoredItems();
  try {
    const result = await listActionItems();
    let loaded = result.items.map(normalizeActionItem).filter(Boolean) as ActionItem[];
    const migrated = actionBoardStorage.readText(ITEMS_MIGRATED_KEY) === "true";
    if (!migrated && loaded.length === 0 && legacy.length > 0) {
      const created = await Promise.all(
        legacy.map((item) => createActionItem(toPersistedActionItem(item))),
      );
      loaded = created.map(normalizeActionItem).filter(Boolean) as ActionItem[];
      actionBoardStorage.writeJson(`${ITEMS_KEY}.bak`, legacy);
      actionBoardStorage.writeText(ITEMS_MIGRATED_KEY, "true");
      actionBoardStorage.remove(ITEMS_KEY);
    }
    return { items: loaded, failure: null };
  } catch (error) {
    console.warn("Action Board SQLite persistence unavailable; using local cache.", error);
    return {
      items: legacy.length ? legacy : readCachedItems(),
      failure: failureText(error),
    };
  }
}

/**
 * Update one action item through the store. Same contract as the host's
 * `updateActionItem`: it resolves with exactly the item the backend returned
 * and rejects with the backend's error unchanged. On success that item
 * replaces its row in the one cache (subscribers are notified), so the
 * writer's views are consistent before the backend's change event lands. A
 * cache write that fails is logged; the call still resolves with the item.
 */
export async function updateActionBoardItem(
  id: string,
  patch: Partial<PersistedActionItem>,
): Promise<PersistedActionItem> {
  beginPersist();
  try {
    const updated = await updateActionItem(id, patch);
    // The backend write succeeded; failing to cache it is not a failed write.
    try {
      applyPersistedItem(updated);
    } catch (error) {
      console.warn("Action Board could not cache an updated item.", error);
    }
    return updated;
  } finally {
    endPersist();
  }
}

function applyPersistedItem(persisted: PersistedActionItem) {
  const item = normalizeActionItem(persisted);
  if (!item) return;
  localRevision += 1;
  const current = readCachedItems();
  const index = current.findIndex((candidate) => candidate.id === item.id);
  writeCachedItems(
    index === -1
      ? [item, ...current]
      : current.map((candidate, position) => (position === index ? item : candidate)),
  );
}

export const __actionBoardStoreTest = {
  loadPersistedItems: refreshActionBoardItems,
};

async function persistItemDelta(previous: ActionItem[], next: ActionItem[]) {
  const previousById = new Map(previous.map((item) => [item.id, item]));
  const nextById = new Map(next.map((item) => [item.id, item]));
  try {
    for (const item of next) {
      const existing = previousById.get(item.id);
      if (!existing) {
        await createActionItem(toPersistedActionItem(item));
      } else if (JSON.stringify(existing) !== JSON.stringify(item)) {
        await updateActionItem(item.id, toPersistedActionItem(item));
      }
    }
    for (const item of previous) {
      if (!nextById.has(item.id)) await deleteActionItem(item.id);
    }
  } catch (error) {
    console.warn("Action Board persistence sync failed.", error);
  }
}

function toPersistedActionItem(item: ActionItem): PersistedActionItem {
  const normalized = normalizeActionItem(item) as ActionItem;
  return {
    ...normalized,
    metadata: Object.fromEntries(
      Object.entries(normalized.metadata).filter((entry): entry is [
        string,
        string | number | boolean | null,
      ] => {
        const value = entry[1];
        return (
          value === null ||
          typeof value === "string" ||
          typeof value === "number" ||
          typeof value === "boolean"
        );
      }),
    ),
  };
}
