import { useSyncExternalStore } from "react";
import type { PluginAccessReviewPair } from "@/plugin/interop";

/**
 * which part of the Plugins marketplace page is showing, and which
 * plugin pair an access-review link asked for. Plugin access moved here from
 * Settings > Plugins; this state only routes the view, it never decides access.
 */
export type PluginsPageTab = "bundled" | "access";
/** A page of the same frame that a plugin fills in. */
export type PluginsPagePart = "mcps" | "skills";

export type PluginAccessReviewRequest = Readonly<{
  pair: PluginAccessReviewPair;
  /** Back leaves the Plugins page and returns to the view that asked for the review. */
  returnOnBack: boolean;
  /** Fresh identity per request, so the same pair reopens after Back. */
  seq: number;
}>;

export type PluginAccessState = Readonly<{
  tab: PluginsPageTab;
  review: PluginAccessReviewRequest | null;
  /** The plugin whose own page is open. */
  plugin: string | null;
  part: PluginsPagePart | null;
  /** What that page shows first, by the name it knows it by. */
  item: string | null;
}>;

const INITIAL: PluginAccessState = { tab: "bundled", review: null, plugin: null, part: null, item: null };
let state: PluginAccessState = INITIAL;
let seq = 0;
const listeners = new Set<() => void>();

function set(next: PluginAccessState) {
  state = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getPluginAccessState(): PluginAccessState {
  return state;
}

export function usePluginAccessState(): PluginAccessState {
  return useSyncExternalStore(subscribe, getPluginAccessState, getPluginAccessState);
}

export function setPluginsPageTab(tab: PluginsPageTab): void {
  if (state.tab === tab && state.review === null && state.plugin === null && state.part === null) return;
  set({ tab, review: null, plugin: null, part: null, item: null });
}

/** Open the page of one plugin, or the page with all of them. */
export function openPluginPage(plugin: string | null): void {
  set({ tab: "bundled", review: null, plugin, part: null, item: null });
}

export function openPluginsPagePart(part: PluginsPagePart, item: string | null = null): void {
  set({ tab: "bundled", review: null, plugin: null, part, item });
}

/** Open the installed-plugins access catalogue (no specific pair). */
export function openPluginAccessArea(): void {
  setPluginsPageTab("access");
}

/** Open the access review for exactly this consumer/provider pair. */
export function openPluginAccessReview(
  pair: PluginAccessReviewPair,
  options: { returnOnBack?: boolean } = {},
): void {
  seq += 1;
  set({
    plugin: null,
    part: null,
    item: null,
    tab: "access",
    review: { pair: { consumerId: pair.consumerId, providerId: pair.providerId }, returnOnBack: options.returnOnBack ?? false, seq },
  });
}

export function clearPluginAccessReview(): void {
  if (state.review === null) return;
  set({ ...state, review: null });
}

export function resetPluginAccessStateForTests(): void {
  seq = 0;
  set(INITIAL);
}
