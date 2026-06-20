/**
 * Escape coordinator — single window-level Escape handler with fixed precedence:
 *
 *   1. Overlays first: call closeTopModalOverlay(). If it returns true, stop.
 *   2. Active takeover exit: if no overlay consumed Escape AND a takeover view
 *      is active, deactivate it via requestWorkbenchViewDeactivation.
 *
 * The listener is ALWAYS armed (one persistent registration), not gated on
 * whether overlays are currently open. This lets Escape fall through to the
 * takeover exit even when the overlay stack is empty.
 *
 * Call buildEscapeCoordinator() once at mount; call the returned cleanup fn at
 * unmount. OverlayHost calls this instead of registering its own conditional
 * listener.
 *
 * The optional `target` parameter is for testing only — production always uses
 * `window`.
 */

import { closeTopModalOverlay } from "@/stores/workbench/overlays/overlayStore";
import {
  activeWorkbenchViewIdFromSnapshot,
  requestWorkbenchViewDeactivation,
} from "@/ui/workbench/routing";

export interface EscapeCoordinatorTarget {
  addEventListener(
    type: "keydown",
    listener: (event: KeyboardEvent) => void,
  ): void;
  removeEventListener(
    type: "keydown",
    listener: (event: KeyboardEvent) => void,
  ): void;
}

/** Mount the single Escape coordinator. Returns a cleanup function. */
export function buildEscapeCoordinator(
  target: EscapeCoordinatorTarget = window,
): () => void {
  function handleKeyDown(event: KeyboardEvent): void {
    if (event.key !== "Escape") return;

    // Step 1: overlays have priority.
    if (closeTopModalOverlay()) {
      event.stopPropagation();
      event.preventDefault();
      return;
    }

    // Step 2: no overlay consumed it — try the active takeover exit.
    const activeTakeoverId = activeWorkbenchViewIdFromSnapshot();
    if (activeTakeoverId) {
      event.stopPropagation();
      event.preventDefault();
      requestWorkbenchViewDeactivation(activeTakeoverId);
    }
  }

  target.addEventListener("keydown", handleKeyDown);
  return () => target.removeEventListener("keydown", handleKeyDown);
}
