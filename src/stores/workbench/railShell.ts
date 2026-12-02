import { useSyncExternalStore } from "react";
import type { LeftRailChromeMode, LeftRailDomain } from "@/ui/workbench/protocol";

// Rail shell facade for the collapsible-spine left rail (T-639 Step 5).
//
// Persisted preference (`mode: "expanded" | "spine"`, `domain`) is owned by
// `LayoutStore.regions.left.{chromeMode, railDomain}` inside the single
// `egregore-lens.surface-tiling-layout.v1` key.
//
// When mounted under a non-ephemeral `LayoutStoreProvider`, mutations route
// straight into `LayoutStore.setLeftRailChrome(...)`; standalone unit tests
// without a mounted layout store keep clean in-memory state.

export type RailShellMode = LeftRailChromeMode;
export type RailDomain = LeftRailDomain;

export type RailShellState = {
  mode: RailShellMode;
  domain: RailDomain;
};

export type RailShellLayoutSink = {
  setChrome(next: { chromeMode: RailShellMode; railDomain: RailDomain }): void;
};

let state: RailShellState = {
  mode: "expanded",
  domain: "sessions",
};
let layoutSink: RailShellLayoutSink | null = null;
const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) listener();
}

function setState(next: RailShellState) {
  if (next.mode === state.mode && next.domain === state.domain) return;
  state = { mode: next.mode, domain: next.domain };
  layoutSink?.setChrome({ chromeMode: state.mode, railDomain: state.domain });
  emit();
}

/** Bind the active non-ephemeral LayoutStore as the persisted backing owner. */
export function bindRailShellLayoutSink(
  sink: RailShellLayoutSink | null,
  initial?: { mode?: RailShellMode; domain?: RailDomain },
): void {
  layoutSink = sink;
  if (initial) {
    syncRailShellFromLayout({
      mode: initial.mode ?? state.mode,
      domain: initial.domain ?? state.domain,
    });
  }
}

/** Mirror committed LayoutStore left-rail chrome changes into subscribers. */
export function syncRailShellFromLayout(next: {
  mode: RailShellMode;
  domain: RailDomain;
}): void {
  if (next.mode === state.mode && next.domain === state.domain) return;
  state = { mode: next.mode, domain: next.domain };
  emit();
}

export function getRailShellState(): RailShellState {
  return state;
}

export function subscribeRailShell(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Open (or keep) the panel on `domain`. Clicking the ACTIVE domain's spine
 * icon while expanded collapses back to spine-only — the icon is a toggle. */
export function activateRailDomain(domain: RailDomain) {
  if (state.mode === "expanded" && state.domain === domain) {
    setState({ ...state, mode: "spine" });
    return;
  }
  setState({ mode: "expanded", domain });
}

/** Point the panel at `domain` without ever collapsing (programmatic follows,
 * e.g. an extension surface becoming active in main). */
export function setRailDomain(domain: RailDomain) {
  setState({ mode: state.mode, domain });
}

export function setRailShellMode(mode: RailShellMode) {
  setState({ ...state, mode });
}

export function useRailShell(): RailShellState {
  return useSyncExternalStore(subscribeRailShell, getRailShellState, () => state);
}

/** Test hook: reset in-memory state (jsdom storage is per-test anyway). */
export function resetRailShellForTests(next?: Partial<RailShellState>) {
  layoutSink = null;
  state = {
    mode: next?.mode ?? "expanded",
    domain: next?.domain ?? "sessions",
  };
  emit();
}
