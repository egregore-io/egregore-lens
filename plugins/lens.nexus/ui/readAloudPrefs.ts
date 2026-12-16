// Per-device read-aloud preferences (Settings · Voice · Read aloud).
import { useSyncExternalStore } from "react";

export type ReadAloudMode = "request" | "headphones" | "always";
export type ReadAloudPrefs = {
  mode: ReadAloudMode;
  skipCode: boolean;
  linkTitles: boolean;
  keepOriginal: boolean;
};

const KEY = "lens.nexus.readAloud.v1";
export const DEFAULT_READ_ALOUD: ReadAloudPrefs = {
  mode: "request",
  skipCode: true,
  linkTitles: true,
  keepOriginal: false,
};

let cache: { raw: string | null; value: ReadAloudPrefs } | undefined;

export function loadReadAloudPrefs(): ReadAloudPrefs {
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(KEY);
  } catch {
    raw = null;
  }
  if (cache && cache.raw === raw) return cache.value;
  let value = DEFAULT_READ_ALOUD;
  try {
    const parsed = raw ? (JSON.parse(raw) as Partial<ReadAloudPrefs>) : {};
    value = {
      mode: parsed.mode === "always" || parsed.mode === "headphones" ? parsed.mode : "request",
      skipCode: parsed.skipCode !== false,
      linkTitles: parsed.linkTitles !== false,
      keepOriginal: parsed.keepOriginal === true,
    };
  } catch {
    value = DEFAULT_READ_ALOUD;
  }
  cache = { raw, value };
  return value;
}

export function saveReadAloudPrefs(next: ReadAloudPrefs) {
  try {
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    // private mode: keep the session copy
    cache = { raw: null, value: next };
  }
  window.dispatchEvent(new Event(KEY));
}

function subscribe(refresh: () => void) {
  window.addEventListener(KEY, refresh);
  window.addEventListener("storage", refresh);
  return () => {
    window.removeEventListener(KEY, refresh);
    window.removeEventListener("storage", refresh);
  };
}

export function useReadAloudPrefs() {
  return useSyncExternalStore(subscribe, loadReadAloudPrefs, () => DEFAULT_READ_ALOUD);
}
