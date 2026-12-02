import { useSyncExternalStore } from "react";

/**
 * X-001 narrow form: whether the right rail is stepped aside (mounted, hidden
 * and inert) right now. TiledLayout owns it; the app header reads it so a
 * stepped-aside rail reads as closed there (its toggle reveals it, and no
 * control acts on a pane that is not on screen). View state only: never
 * persisted, and the layout's own right-region mode is unchanged.
 */
let stashed = false;
const listeners = new Set<() => void>();

export function setNarrowRightRailStashed(next: boolean): void {
  if (stashed === next) return;
  stashed = next;
  for (const listener of listeners) listener();
}

export function isNarrowRightRailStashed(): boolean {
  return stashed;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useNarrowRightRailStashed(): boolean {
  return useSyncExternalStore(subscribe, isNarrowRightRailStashed, () => false);
}

/** A request to hide the narrow right overlay (the title bar's Hide): it
 *  steps the rail aside again, never closing the region. Transient. */
export const NARROW_RIGHT_RAIL_HIDE_REQUESTED = "lens:narrow-right-rail-hide-requested";

export function requestNarrowRightRailHide(): void {
  if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent(NARROW_RIGHT_RAIL_HIDE_REQUESTED));
}
