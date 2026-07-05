import { useSyncExternalStore } from "react";

// Rail shell state for the collapsible-spine left rail (Owner 2026-07-05,
// internal/design/left-rail-spine.html). The 46px icon spine + one domain
// panel replace the old stacked nav-tree rail. Modes:
//   "expanded" — spine + the active domain's panel
//   "spine"    — spine only; the panel is collapsed away
// Fully-hidden is NOT a mode here: it is the existing left-region close
// (layout.closeRegion("left")), so File-menu toggle/persistence keep working.
//
// The domain is which panel the spine points at: sessions, the agents
// libraries (profiles/scaffolds — for SETTING them; per-session state lives in
// the session brief), the extension browser, or one pinned extension.

export type RailShellMode = "spine" | "expanded";
export type RailDomain = "sessions" | "agents" | "extensions" | `ext:${string}`;

export type RailShellState = {
  mode: RailShellMode;
  domain: RailDomain;
};

const STORAGE_KEY = "lens.rail-shell.v1";

function isMode(value: unknown): value is RailShellMode {
  return value === "spine" || value === "expanded";
}

function isDomain(value: unknown): value is RailDomain {
  return (
    value === "sessions" ||
    value === "agents" ||
    value === "extensions" ||
    (typeof value === "string" && value.startsWith("ext:"))
  );
}

function readPersisted(): RailShellState {
  const fallback: RailShellState = { mode: "expanded", domain: "sessions" };
  if (typeof window === "undefined") return fallback;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<RailShellState>;
    return {
      mode: isMode(parsed.mode) ? parsed.mode : fallback.mode,
      domain: isDomain(parsed.domain) ? parsed.domain : fallback.domain,
    };
  } catch {
    return fallback;
  }
}

let state: RailShellState = readPersisted();
const listeners = new Set<() => void>();

function setState(next: RailShellState) {
  if (next.mode === state.mode && next.domain === state.domain) return;
  state = next;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    /* storage may be disabled — keep in-memory state */
  }
  for (const listener of listeners) listener();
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
  state = {
    mode: next?.mode ?? "expanded",
    domain: next?.domain ?? "sessions",
  };
  for (const listener of listeners) listener();
}
