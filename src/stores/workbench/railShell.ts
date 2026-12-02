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
  /** v23 X-001: the window is narrow, so the rail is held to its spine and
   * the persisted mode is left untouched. */
  narrow?: boolean;
  /** While narrow, the panel is open as an overlay above the content. */
  peek?: boolean;
};

/** Below this window width the workbench takes its narrow form: the left rail
 * shows only its spine and the right rail steps aside (X-001). */
export const NARROW_WORKBENCH_MAX_WIDTH = 999;
const NARROW_QUERY = `(max-width: ${NARROW_WORKBENCH_MAX_WIDTH}px)`;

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

// `state` is the persisted preference; `narrow`/`peek` are window-derived and
// never written to storage. Readers get the EFFECTIVE state (cached so
// useSyncExternalStore sees a stable reference).
let state: RailShellState = readPersisted();
let narrow = readNarrow();
let peek = false;
let effective: RailShellState = computeEffective();
const listeners = new Set<() => void>();

function readNarrow(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  try {
    return window.matchMedia(NARROW_QUERY).matches;
  } catch {
    return false;
  }
}

function computeEffective(): RailShellState {
  if (!narrow) return { mode: state.mode, domain: state.domain };
  return { mode: peek ? "expanded" : "spine", domain: state.domain, narrow: true, peek };
}

function emit() {
  const next = computeEffective();
  if (
    next.mode === effective.mode &&
    next.domain === effective.domain &&
    next.narrow === effective.narrow &&
    next.peek === effective.peek
  ) {
    return;
  }
  effective = next;
  for (const listener of listeners) listener();
}

function setState(next: RailShellState) {
  if (next.mode === state.mode && next.domain === state.domain) return;
  state = { mode: next.mode, domain: next.domain };
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    /* storage may be disabled — keep in-memory state */
  }
  emit();
}

function setNarrow(next: boolean) {
  if (next === narrow) return;
  narrow = next;
  peek = false;
  emit();
}

if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
  try {
    const query = window.matchMedia(NARROW_QUERY);
    const onChange = () => setNarrow(query.matches);
    if (typeof query.addEventListener === "function") query.addEventListener("change", onChange);
    else query.addListener?.(onChange);
  } catch {
    /* no media queries (tests) — the workbench is never narrow */
  }
}

export function getRailShellState(): RailShellState {
  return effective;
}

export function subscribeRailShell(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Open (or keep) the panel on `domain`. Clicking the ACTIVE domain's spine
 * icon while expanded collapses back to spine-only — the icon is a toggle. */
export function activateRailDomain(domain: RailDomain) {
  if (narrow) {
    // Narrow: the spine icon opens/closes the panel as an overlay and never
    // touches the persisted expanded/spine preference.
    if (peek && state.domain === domain) {
      peek = false;
      emit();
      return;
    }
    peek = true;
    if (state.domain === domain) emit();
    else setState({ mode: state.mode, domain });
    return;
  }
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
  if (narrow) {
    const nextPeek = mode === "expanded";
    if (nextPeek === peek) return;
    peek = nextPeek;
    emit();
    return;
  }
  setState({ ...state, mode });
}

/** Close the narrow overlay panel (outside click, Esc, or a navigation). */
export function closeRailPeek() {
  if (!peek) return;
  peek = false;
  emit();
}

export function useRailShell(): RailShellState {
  return useSyncExternalStore(subscribeRailShell, getRailShellState, () => effective);
}

/** Test hook: reset in-memory state (jsdom storage is per-test anyway). */
export function resetRailShellForTests(next?: Partial<RailShellState>) {
  state = {
    mode: next?.mode ?? "expanded",
    domain: next?.domain ?? "sessions",
  };
  narrow = next?.narrow ?? false;
  peek = next?.peek ?? false;
  effective = computeEffective();
  for (const listener of listeners) listener();
}

/** Test hook: simulate the window crossing the narrow breakpoint. */
export function setRailShellNarrowForTests(next: boolean) {
  setNarrow(next);
}
