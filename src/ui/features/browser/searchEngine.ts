import { useSyncExternalStore } from "react";

export const SEARCH_ENGINES = [
  { id: "duckduckgo", name: "DuckDuckGo", address: "https://duckduckgo.com/?q=" },
  { id: "brave", name: "Brave Search", address: "https://search.brave.com/search?q=" },
] as const;
export type SearchEngineId = (typeof SEARCH_ENGINES)[number]["id"];

const KEY = "lens.browser.searchEngine";
const USUAL: SearchEngineId = "duckduckgo";
const listeners = new Set<() => void>();
// Kept for this window when storage is not there.
let unsaved: SearchEngineId | null = null;

export function readSearchEngine(): SearchEngineId {
  if (unsaved) return unsaved;
  try {
    const kept = window.localStorage.getItem(KEY);
    return SEARCH_ENGINES.find(({ id }) => id === kept)?.id ?? USUAL;
  } catch {
    return USUAL;
  }
}

export function writeSearchEngine(id: SearchEngineId) {
  try {
    window.localStorage.setItem(KEY, id);
    unsaved = null;
  } catch {
    unsaved = id;
  }
  for (const listener of listeners) listener();
}

export function searchUrl(id: SearchEngineId, words: string): string {
  const engine = SEARCH_ENGINES.find((item) => item.id === id) ?? SEARCH_ENGINES[0];
  return engine.address + encodeURIComponent(words);
}

/** A page of results: what was searched is not kept with the visited sites. */
export function isSearchPage(url: string): boolean {
  try {
    const { host, searchParams } = new URL(url);
    return searchParams.has("q") && SEARCH_ENGINES.some(({ address }) => new URL(address).host === host);
  } catch {
    return false;
  }
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  window.addEventListener("storage", listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", listener);
  };
}

export function useSearchEngine(): SearchEngineId {
  return useSyncExternalStore(subscribe, readSearchEngine, () => USUAL);
}
