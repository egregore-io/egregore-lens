/**
 * Escape coordinator — single window-level Escape handler with fixed precedence:
 *
 *   1. Overlays first: call closeTopModalOverlay(). If it returns true, stop.
 *   2. Active takeover exit: if no overlay consumed Escape AND a takeover view
 *      is active, deactivate it via requestWorkbenchViewDeactivation.
 *   3. Non-takeover exclusive exit: if no takeover is active but a region holds
 *      a non-takeover exclusive surface with a RegionExit, invoke that exit.
 *      The caller supplies a `getExclusiveRegionExit` getter that reads live
 *      layout state (React context) and returns the thunk, or null when none.
 *
 * The listener is ALWAYS armed (one persistent registration), not gated on
 * whether overlays are currently open. This lets Escape fall through to the
 * takeover exit even when the overlay stack is empty.
 *
 * It is the fallback: an Escape already consumed (`defaultPrevented`) before
 * it reaches the window is left alone (no step runs, no propagation change).
 *
 * Call buildEscapeCoordinator() once at mount; call the returned cleanup fn at
 * unmount. OverlayHost calls this instead of registering its own conditional
 * listener.
 *
 * The optional `target` parameter is for testing only — production always uses
 * `window`.
 */

import {
  closeTopModalOverlay,
  peekTopModalOverlay,
} from "@/stores/workbench/overlays/overlayStore";
import { getDismissal } from "./overlayRegistry";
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

export interface EscapeCoordinatorOptions {
  /**
   * Optional getter for a non-takeover exclusive region's exit thunk. Read at
   * event time (not at build time) so stale closures are not an issue. Returns
   * a ready-to-call thunk when a non-takeover region currently holds an
   * exclusive surface with a RegionExit, null otherwise. Production passes this
   * from OverlayHost via a React ref so the coordinator stays outside React.
   */
  getExclusiveRegionExit?: () => (() => void) | null;
  /** Event target — for testing only; production always uses `window`. */
  target?: EscapeCoordinatorTarget;
}

type FloatingEscapeDismissal = () => void;

// LIFO stack of mounted floating workbench windows (e.g. FloatingChatWindow).
// Evaluated after OverlayHost modal overlays (Step 1) and before takeover /
// exclusive region exits (Steps 2–3), so a newer dialog/menu/overlay always
// dismisses ahead of a background floating window.
const floatingEscapeStack: FloatingEscapeDismissal[] = [];
let activeWindowCoordinatorCount = 0;

export function registerFloatingEscapeDismissal(
  onClose: FloatingEscapeDismissal,
): () => void {
  floatingEscapeStack.push(onClose);
  return () => {
    const idx = floatingEscapeStack.lastIndexOf(onClose);
    if (idx !== -1) floatingEscapeStack.splice(idx, 1);
  };
}

export function hasActiveEscapeCoordinator(): boolean {
  return activeWindowCoordinatorCount > 0;
}

/** Mount the single Escape coordinator. Returns a cleanup function. */
export function buildEscapeCoordinator(
  targetOrOptions: EscapeCoordinatorTarget | EscapeCoordinatorOptions = window,
): () => void {
  // Accept the legacy single-argument form (just a target) for backwards compat
  // with existing tests, as well as the new options bag.
  let target: EscapeCoordinatorTarget;
  let getExclusiveRegionExit: (() => (() => void) | null) | undefined;

  if (
    typeof (targetOrOptions as EscapeCoordinatorTarget).addEventListener ===
    "function"
  ) {
    target = targetOrOptions as EscapeCoordinatorTarget;
  } else {
    const opts = targetOrOptions as EscapeCoordinatorOptions;
    target = opts.target ?? window;
    getExclusiveRegionExit = opts.getExclusiveRegionExit;
  }

  function handleKeyDown(event: KeyboardEvent): void {
    if (event.key !== "Escape") return;

    // This window bubble listener is the FALLBACK (L7 I2). An Escape a
    // component already handled before it reached the window (a popover,
    // menu, dialog, editor, or IME composition) is not the host's to act
    // on again: no overlay lookup, floating close, takeover or region exit.
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;

    // Step 1: overlays have priority — but only if the top modal allows Escape.
    // If dismissal.escape is false the overlay blocks Escape without being
    // closed (the Escape event is still consumed so later steps do not fire).
    const topModal = peekTopModalOverlay();
    if (topModal) {
      const dismissal = getDismissal(topModal.ref.kind);
      event.stopPropagation();
      event.preventDefault();
      if (dismissal?.escape !== false) {
        closeTopModalOverlay();
      }
      return;
    }

    // Step 1.5: floating workbench windows sit below modal overlays / menus
    // and above takeover views & exclusive region exits.
    const topFloating = floatingEscapeStack[floatingEscapeStack.length - 1];
    if (topFloating) {
      event.stopPropagation();
      event.preventDefault();
      topFloating();
      return;
    }

    // Step 2: no overlay or floating window consumed it — try the active takeover exit.
    const activeTakeoverId = activeWorkbenchViewIdFromSnapshot();
    if (activeTakeoverId) {
      event.stopPropagation();
      event.preventDefault();
      requestWorkbenchViewDeactivation(activeTakeoverId);
      return;
    }

    // Step 3: no takeover — try a non-takeover exclusive region exit.
    if (getExclusiveRegionExit) {
      const exit = getExclusiveRegionExit();
      if (exit) {
        event.stopPropagation();
        event.preventDefault();
        exit();
      }
    }
  }

  const isGlobalWindow = typeof window !== "undefined" && target === window;
  if (isGlobalWindow) activeWindowCoordinatorCount += 1;
  target.addEventListener("keydown", handleKeyDown);
  return () => {
    target.removeEventListener("keydown", handleKeyDown);
    if (isGlobalWindow) {
      activeWindowCoordinatorCount = Math.max(0, activeWindowCoordinatorCount - 1);
    }
  };
}
