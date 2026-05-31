import { useCallback, useEffect, useState } from "react";
import { requestPaneActivation } from "@/ui/workbench/routing";
import { createExtensionStorage } from "@/ui/extensions/host";
import { normalizeActionItem, type ActionItem } from "./actionBoardModel";

const actionBoardStorage = createExtensionStorage("action-board");
const ITEMS_KEY = "items:v1";
const SELECTED_ACTION_KEY = "selected";
const ACTION_BOARD_ASSISTANT_SESSION_KEY = "assistant-session";

export function usePersistentActionItems() {
  const [items, setItemsState] = useState<ActionItem[]>(() =>
    readStoredItems(),
  );

  useEffect(() => {
    const refresh = () => setItemsState(readStoredItems());
    return subscribeActionBoardItems(refresh);
  }, []);

  const setItems = useCallback(
    (updater: (current: ActionItem[]) => ActionItem[]) => {
      setItemsState((current) => {
        const next = updater(current);
        writeStoredItems(next);
        return next;
      });
    },
    [],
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
  return readStoredItems();
}

export function subscribeActionBoardItems(refresh: () => void) {
  return actionBoardStorage.subscribe(ITEMS_KEY, refresh);
}

export function readActionBoardAssistantSessionId() {
  return actionBoardStorage.readText(ACTION_BOARD_ASSISTANT_SESSION_KEY);
}

export function writeActionBoardAssistantSessionId(sessionId: string) {
  actionBoardStorage.writeText(ACTION_BOARD_ASSISTANT_SESSION_KEY, sessionId);
}

export function revealActionBoardDetail() {
  if (typeof window === "undefined") return;
  requestPaneActivation("action_board_detail", { reveal: true });
}

export function hideActionBoardDetail() {
  if (typeof window === "undefined") return;
  requestPaneActivation("explorer");
}

function readStoredItems(): ActionItem[] {
  const parsed = actionBoardStorage.readJson<unknown[]>(ITEMS_KEY, []);
  if (!Array.isArray(parsed)) return [];
  return parsed.map(normalizeActionItem).filter(Boolean) as ActionItem[];
}

function writeStoredItems(items: ActionItem[]) {
  actionBoardStorage.writeJson(ITEMS_KEY, items);
}
