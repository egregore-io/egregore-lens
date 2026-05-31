import { useCallback, useEffect, useState } from "react";
import { requestPaneActivation } from "@/ui/workbench/routing";
import { normalizeActionItem, type ActionItem } from "./actionBoardModel";

const STORAGE_KEY = "lens:action-board:v1";
const STORAGE_EVENT = "lens:action-board:changed";
const SELECTED_ACTION_KEY = "lens:action-board:selected";
const SELECTED_ACTION_EVENT = "lens:action-board:selected-changed";
const ACTION_BOARD_ASSISTANT_SESSION_KEY = "lens:action-board:assistant-session";

export function usePersistentActionItems() {
  const [items, setItemsState] = useState<ActionItem[]>(() => readStoredItems());

  useEffect(() => {
    const refresh = () => setItemsState(readStoredItems());
    window.addEventListener(STORAGE_EVENT, refresh);
    window.addEventListener("storage", refresh);
    return () => {
      window.removeEventListener(STORAGE_EVENT, refresh);
      window.removeEventListener("storage", refresh);
    };
  }, []);

  const setItems = useCallback((updater: (current: ActionItem[]) => ActionItem[]) => {
    setItemsState((current) => {
      const next = updater(current);
      writeStoredItems(next);
      return next;
    });
  }, []);

  return [items, setItems] as const;
}

export function readSelectedActionId(): string | null {
  if (typeof window === "undefined") return null;
  return window.localStorage.getItem(SELECTED_ACTION_KEY);
}

export function writeSelectedActionId(id: string) {
  if (typeof window === "undefined") return;
  window.localStorage.setItem(SELECTED_ACTION_KEY, id);
  window.dispatchEvent(new CustomEvent(SELECTED_ACTION_EVENT, { detail: { id } }));
}

export function clearSelectedActionId() {
  if (typeof window === "undefined") return;
  window.localStorage.removeItem(SELECTED_ACTION_KEY);
  window.dispatchEvent(new CustomEvent(SELECTED_ACTION_EVENT, { detail: { id: null } }));
}

export function listenSelectedActionIdChange(refresh: () => void) {
  window.addEventListener(SELECTED_ACTION_EVENT, refresh);
  window.addEventListener("storage", refresh);
  return () => {
    window.removeEventListener(SELECTED_ACTION_EVENT, refresh);
    window.removeEventListener("storage", refresh);
  };
}

export function readActionBoardAssistantSessionId() {
  if (typeof window === "undefined") return null;
  return window.localStorage.getItem(ACTION_BOARD_ASSISTANT_SESSION_KEY);
}

export function writeActionBoardAssistantSessionId(sessionId: string) {
  if (typeof window === "undefined") return;
  window.localStorage.setItem(ACTION_BOARD_ASSISTANT_SESSION_KEY, sessionId);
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
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.map(normalizeActionItem).filter(Boolean) as ActionItem[];
  } catch {
    return [];
  }
}

function writeStoredItems(items: ActionItem[]) {
  if (typeof window === "undefined") return;
  window.localStorage.setItem(STORAGE_KEY, JSON.stringify(items));
  window.dispatchEvent(new CustomEvent(STORAGE_EVENT));
}
