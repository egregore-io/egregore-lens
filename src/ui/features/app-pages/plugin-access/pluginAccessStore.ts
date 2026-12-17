import { useSyncExternalStore } from "react";
import type { PluginAccessReviewPair } from "@/plugin/interop";

/**
 * T-1771: which part of the Plugins marketplace page is showing, and which
 * plugin pair an access-review link asked for. Plugin access moved here from
 * Settings > Plugins; this state only routes the view, it never decides access.
 */
export type PluginsPageTab = "bundled" | "access";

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
}>;

const INITIAL: PluginAccessState = { tab: "bundled", review: null };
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
  if (state.tab === tab && state.review === null) return;
  set({ tab, review: null });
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
    tab: "access",
    review: { pair: { consumerId: pair.consumerId, providerId: pair.providerId }, returnOnBack: options.returnOnBack ?? false, seq },
  });
}

export function clearPluginAccessReview(): void {
  if (state.review === null) return;
  set({ tab: state.tab, review: null });
}

export function resetPluginAccessStateForTests(): void {
  seq = 0;
  set(INITIAL);
}
