/**
 * Card-own UI preference store (`expanded`, `pinned`, `order` per chat lane).
 *
 * Holds ONLY what belongs to the chat header card itself — never copies
 * agent, file, ticket, helper, or inbox facts. Persists per lane in
 * localStorage (`lens.nexus.session-tools.<laneKey>`) and stays synchronized
 * across consumers and windows via storage events.
 */

import { useCallback, useSyncExternalStore } from "react";
import {
  DEFAULT_PREFERENCES,
  parseStoredPreferences,
  preferencesEqual,
  serializeStoredPreferences,
  type ChatHeaderCardPreferences,
} from "./chatHeaderCardModel";

const STORAGE_KEY_PREFIX = "lens.nexus.session-tools.";
const PREFS_CHANGE_EVENT = "lens:nexus-session-tools-change";

const fallbackStorage = new Map<string, string>();
const cache = new Map<string, { raw: string; parsed: ChatHeaderCardPreferences }>();
const listeners = new Set<() => void>();
let windowBound = false;

function storageKeyFor(laneKey: string): string {
  return STORAGE_KEY_PREFIX + laneKey;
}

function readRaw(laneKey: string): string {
  const key = storageKeyFor(laneKey);
  if (fallbackStorage.has(key)) return fallbackStorage.get(key)!;
  try {
    return window.localStorage.getItem(key) ?? "";
  } catch {
    return "";
  }
}

function notify(): void {
  for (const listener of [...listeners]) listener();
}

function ensureWindowListeners(): void {
  if (windowBound || typeof window === "undefined") return;
  windowBound = true;
  window.addEventListener(PREFS_CHANGE_EVENT, notify);
  window.addEventListener("storage", (event: StorageEvent) => {
    if (event.key === null || event.key.startsWith(STORAGE_KEY_PREFIX)) {
      notify();
    }
  });
}

export function readChatHeaderCardPreferences(laneKey: string): ChatHeaderCardPreferences {
  const raw = readRaw(laneKey);
  const cached = cache.get(laneKey);
  if (cached && cached.raw === raw) return cached.parsed;
  const parsed = raw ? parseStoredPreferences(raw) : DEFAULT_PREFERENCES;
  cache.set(laneKey, { raw, parsed });
  return parsed;
}

export function writeChatHeaderCardPreferences(
  laneKey: string,
  next: ChatHeaderCardPreferences,
): void {
  const current = readChatHeaderCardPreferences(laneKey);
  if (preferencesEqual(current, next)) return;
  const key = storageKeyFor(laneKey);
  const raw = serializeStoredPreferences(next);
  cache.set(laneKey, { raw, parsed: next });
  try {
    window.localStorage.setItem(key, raw);
    fallbackStorage.delete(key);
  } catch {
    fallbackStorage.set(key, raw);
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(PREFS_CHANGE_EVENT));
  } else {
    notify();
  }
}

export function updateChatHeaderCardPreferences(
  laneKey: string,
  updater: (current: ChatHeaderCardPreferences) => ChatHeaderCardPreferences,
): void {
  const current = readChatHeaderCardPreferences(laneKey);
  writeChatHeaderCardPreferences(laneKey, updater(current));
}

export function subscribeChatHeaderCardPreferences(listener: () => void): () => void {
  ensureWindowListeners();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function resetChatHeaderCardPreferencesCacheForTest(): void {
  fallbackStorage.clear();
  cache.clear();
}

export function useChatHeaderCardPreferences(laneKey: string): ChatHeaderCardPreferences {
  const getSnapshot = useCallback(
    () => readChatHeaderCardPreferences(laneKey),
    [laneKey],
  );
  return useSyncExternalStore(
    subscribeChatHeaderCardPreferences,
    getSnapshot,
    () => DEFAULT_PREFERENCES,
  );
}
