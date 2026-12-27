/**
 * Per-kind reactive store for Provider Management local preferences
 * (pinned rail accounts, warning/critical thresholds, dismissed alerts).
 *
 * Renewed strictly by `MANAGER_PREFS_CHANGED` and cross-tab `storage` events —
 * zero polling. Shared between Provider Management and the rail usage strip.
 */

import { useSyncExternalStore } from "react";
import {
  DEFAULT_NEXUS_MANAGER_PREFS,
  MANAGER_PREFS_CHANGED,
  NEXUS_MANAGER_PREFS_STORAGE_KEY,
  loadNexusManagerPreferences,
  saveNexusManagerPreferences,
  type NexusManagerPreferences,
} from "./nexusManagerApi";

const listeners = new Set<() => void>();
let currentSnapshot: NexusManagerPreferences | null = null;
let subscribedWindow = false;

function readCurrent(): NexusManagerPreferences {
  if (!currentSnapshot) {
    currentSnapshot = loadNexusManagerPreferences();
  }
  return currentSnapshot;
}

function reloadAndNotify(): void {
  currentSnapshot = loadNexusManagerPreferences();
  for (const listener of [...listeners]) listener();
}

function attachWindowEvents(): void {
  if (subscribedWindow || typeof window === "undefined") return;
  subscribedWindow = true;
  window.addEventListener(MANAGER_PREFS_CHANGED, reloadAndNotify);
  window.addEventListener("storage", (event) => {
    if (event.key === NEXUS_MANAGER_PREFS_STORAGE_KEY) {
      reloadAndNotify();
    }
  });
}

export function subscribeManagerPreferences(listener: () => void): () => void {
  attachWindowEvents();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getManagerPreferencesSnapshot(): NexusManagerPreferences {
  return readCurrent();
}

export function updateManagerPreferences(
  updater: (prev: NexusManagerPreferences) => NexusManagerPreferences,
): NexusManagerPreferences {
  const next = updater(readCurrent());
  currentSnapshot = next;
  saveNexusManagerPreferences(next);
  for (const listener of [...listeners]) listener();
  return next;
}

export function resetManagerPreferencesStoreForTest(): void {
  currentSnapshot = null;
}

export function useManagerPreferences(): NexusManagerPreferences {
  return useSyncExternalStore(
    subscribeManagerPreferences,
    getManagerPreferencesSnapshot,
    () => DEFAULT_NEXUS_MANAGER_PREFS,
  );
}
