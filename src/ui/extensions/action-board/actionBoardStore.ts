import { useCallback, useEffect, useRef, useState } from "react";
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

  useEffect(() => {
    let cancelled = false;
    void refreshActionBoardItems().then((loaded) => {
      if (!cancelled) replaceItems(loaded);
    });
    const refresh = () => replaceItems(readCachedItems());
    return subscribeActionBoardItems(refresh);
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

export function subscribeActionBoardItems(refresh: () => void) {
  return actionBoardStorage.subscribe(ITEMS_CACHE_KEY, refresh);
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
  const persist = () => {
    writeCachedItems(nextItems);
    void persistItemDelta(previousItems, nextItems);
  };
  if (typeof queueMicrotask === "function") {
    queueMicrotask(persist);
    return;
  }
  void Promise.resolve().then(persist);
}

function readStoredItems(): ActionItem[] {
  const parsed = actionBoardStorage.readJson<unknown[]>(ITEMS_KEY, []);
  if (!Array.isArray(parsed)) return [];
  return parsed.map(normalizeActionItem).filter(Boolean) as ActionItem[];
}

function readCachedItems(): ActionItem[] {
  const parsed = actionBoardStorage.readJson<unknown[]>(ITEMS_CACHE_KEY, []);
  if (!Array.isArray(parsed)) return [];
  return parsed.map(normalizeActionItem).filter(Boolean) as ActionItem[];
}

function writeCachedItems(items: ActionItem[]) {
  actionBoardStorage.writeJson(ITEMS_CACHE_KEY, items);
}

export async function refreshActionBoardItems(): Promise<ActionItem[]> {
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
    writeCachedItems(loaded);
    return loaded;
  } catch (error) {
    console.warn("Action Board SQLite persistence unavailable; using local cache.", error);
    const fallback = legacy.length ? legacy : readCachedItems();
    writeCachedItems(fallback);
    return fallback;
  }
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
