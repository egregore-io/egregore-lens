import { useSyncExternalStore } from "react";
import type { LeftRailChromeMode, LeftRailDomain } from "@/ui/workbench/protocol";

// Rail shell facade for the collapsible-spine left rail (Step 5).
//
// Persisted preference (`mode: "expanded" | "spine"`, `domain`) is owned by
// `LayoutStore.regions.left.{chromeMode, railDomain}` inside the single
// `egregore-lens.surface-tiling-layout.v1` key.
//
// When mounted under a non-ephemeral `LayoutStoreProvider`, mutations route
// straight into `LayoutStore.setLeftRailChrome(...)`; standalone unit tests
// without a mounted layout store keep clean in-memory state.
//
// X-001 narrow form (the redesign): below NARROW_WORKBENCH_MAX_WIDTH the
// rail is held to its spine and its panel opens as an overlay ("peek").
// `narrow` and `peek` are window-derived view state, never persisted and never
// sent to the layout sink; readers get the EFFECTIVE state.

export type RailShellMode = LeftRailChromeMode;
export type RailDomain = LeftRailDomain;

export type RailShellState = {
  mode: RailShellMode;
  domain: RailDomain;
  /** X-001: the window is narrow, so the rail is held to its spine and
   * the persisted mode is left untouched. */
  narrow?: boolean;
  /** While narrow, the panel is open as an overlay above the content. */
  peek?: boolean;
};

export type RailShellLayoutSink = {
  setChrome(next: { chromeMode: RailShellMode; railDomain: RailDomain }): void;
};

/** Below this window width the workbench takes its narrow form: the left rail
 * shows only its spine and the right rail steps aside (X-001). */
export const NARROW_WORKBENCH_MAX_WIDTH = 999;
const NARROW_QUERY = `(max-width: ${NARROW_WORKBENCH_MAX_WIDTH}px)`;

let state: { mode: RailShellMode; domain: RailDomain } = {
  mode: "expanded",
  domain: "sessions",
};
let layoutSink: RailShellLayoutSink | null = null;
let narrow = readNarrow();
let peek = false;
let effective: RailShellState = computeEffective();
const listeners = new Set<() => void>();

function readNarrow(query?: MediaQueryList): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  try {
    return (query ?? window.matchMedia(NARROW_QUERY)).matches || document.documentElement.hasAttribute("data-lens-phone");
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

function setState(next: { mode: RailShellMode; domain: RailDomain }) {
  if (next.mode === state.mode && next.domain === state.domain) return;
  state = { mode: next.mode, domain: next.domain };
  layoutSink?.setChrome({ chromeMode: state.mode, railDomain: state.domain });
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
    // Defer matchMedia narrow/wide transitions by one animation frame + macrotask
    // so viewport breakpoint crossings (phone <-> desktop resize) let phoneViewport
    // + usePhoneLayout paint before mounting/unmounting the desktop left rail.
    let pendingNarrowTimer: ReturnType<typeof setTimeout> | null = null;
    let pendingNarrowRaf: number | null = null;
    const onChange = () => {
      if (pendingNarrowTimer !== null) {
        clearTimeout(pendingNarrowTimer);
        pendingNarrowTimer = null;
      }
      if (pendingNarrowRaf !== null && typeof window.cancelAnimationFrame === "function") {
        window.cancelAnimationFrame(pendingNarrowRaf);
        pendingNarrowRaf = null;
      }
      const commit = () => {
        pendingNarrowTimer = setTimeout(() => {
          pendingNarrowTimer = null;
          setNarrow(readNarrow(query));
        }, 0);
      };
      if (typeof window.requestAnimationFrame === "function") {
        pendingNarrowRaf = window.requestAnimationFrame(() => {
          pendingNarrowRaf = null;
          commit();
        });
      } else {
        commit();
      }
    };
    if (typeof query.addEventListener === "function") query.addEventListener("change", onChange);
    else query.addListener?.(onChange);
  } catch {
    /* no media queries (tests) — the workbench is never narrow */
  }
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

let moving = false;
const whenStill = new Set<() => void>();

/** The rail says when its edge sets out, and when everything stands again. */
export function setRailMoving(next: boolean): void {
  moving = next;
  if (moving) return;
  const waiting = [...whenStill];
  whenStill.clear();
  for (const run of waiting) run();
}

/** Runs once the rail stands still: work for the whole window must not hold up its edge. */
export function onceRailStill(run: () => void): () => void {
  if (!moving) run();
  else whenStill.add(run);
  return () => { whenStill.delete(run); };
}

/** What has to leave the rail before it changes: how long that takes, and the way back. */
export type RailLeave = Readonly<{ ms: number; back(): void }>;
let leave: ((mode: RailShellMode) => RailLeave | null) | null = null;
let leaving: Readonly<{ timer: ReturnType<typeof setTimeout>; back(): void }> | null = null;

/** The rail on screen says goodbye to its words first. Without it a change is made at once. */
export function onRailLeave(next: (mode: RailShellMode) => RailLeave | null): () => void {
  leave = next;
  return () => { if (leave === next) leave = null; };
}

export function setRailShellMode(mode: RailShellMode) {
  // Pressed again while the words leave: they come back, and nothing has changed.
  if (leaving) {
    clearTimeout(leaving.timer);
    leaving.back();
    leaving = null;
    return;
  }
  const first = !narrow && mode !== state.mode ? leave?.(mode) : null;
  if (first) {
    leaving = { back: first.back, timer: setTimeout(() => {
      leaving = null;
      setState({ ...state, mode });
    }, first.ms) };
    return;
  }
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
  layoutSink = null;
  if (leaving) clearTimeout(leaving.timer);
  leaving = null;
  moving = false;
  whenStill.clear();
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
