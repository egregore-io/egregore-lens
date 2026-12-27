/**
 * Escape coordinator — single window-level Escape handler with fixed precedence:
 *
 *   1. Modal overlays & dialogs first:
 *      a) Host-managed modal overlays (`OverlayHost`): if a top modal exists,
 *         consume Escape and close it if `dismissal.escape !== false` (a
 *         non-dismissible modal blocks fall-through).
 *      b) Registered portaled modal dialogs (`bindModalEscapeDismissal` /
 *         `registerModalEscapeDismissal`, LIFO — e.g. ReferenceOverlayShell,
 *         ActionBoardTicketPopup, Overview DecisionPopup): close the topmost
 *         registered dialog and stop.
 *   2. Floating workbench windows (`registerFloatingEscapeDismissal`, LIFO —
 *      e.g. a floating surface window): close the topmost floating window and stop.
 *      Under them, the rails that a narrow window opens over its panes
 *      (`bindRailEscapeDismissal`).
 *      A large side pane comes next: it goes back to its small size.
 *   3. Active takeover exit: if no overlay, modal dialog, or floating window
 *      consumed Escape AND a takeover view is active, deactivate it via
 *      requestWorkbenchViewDeactivation.
 *   4. Non-takeover exclusive exit: if no takeover is active but a region holds
 *      a non-takeover exclusive surface with a RegionExit, invoke that exit.
 *      The caller supplies a `getExclusiveRegionExit` getter that reads live
 *      layout state (React context) and returns the thunk, or null when none.
 *
 * Where nobody takes Escape nothing happens. It never closes a separate window: that holds panes
 * one works in, and is no dialog.
 *
 * The listener is ALWAYS armed (one persistent registration), not gated on
 * whether overlays are currently open. This lets Escape fall through to the
 * takeover exit even when the overlay stack is empty.
 *
 * It is the fallback: an Escape already consumed (`defaultPrevented`) or part
 * of IME composition (`isComposing` / `keyCode === 229`) before it reaches the
 * window is left alone (no step runs, no propagation change).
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
import {
  countEscapeCoordinator,
  hasActiveEscapeCoordinator,
  hasRegisteredModalEscapeDismissal,
  setManagedOverlay,
  topModalEscapeEntry,
  type EscapeCoordinatorTarget,
  type EscapeDismissalCallback,
} from "@/lib/modalEscape";
import { getDismissal } from "./overlayRegistry";
import {
  activeWorkbenchViewIdFromSnapshot,
  requestWorkbenchViewDeactivation,
} from "@/ui/workbench/routing";

export {
  bindModalEscapeDismissal,
  bindModalLayer,
  hasActiveEscapeCoordinator,
  hasRegisteredModalEscapeDismissal,
  registerModalEscapeDismissal,
  type EscapeCoordinatorTarget,
} from "@/lib/modalEscape";

export interface EscapeCoordinatorOptions {
  /**
   * Optional getter for a non-takeover exclusive region's exit thunk. Read at
   * event time (not at build time) so stale closures are not an issue. Returns
   * a ready-to-call thunk when a non-takeover region currently holds an
   * exclusive surface with a RegionExit, null otherwise. Production passes this
   * from OverlayHost via a React ref so the coordinator stays outside React.
   */
  getExclusiveRegionExit?: () => (() => void) | null;
  /** Optional: gives a large side pane its small size back, when the key is its to take. */
  getLargePaneExit?: (event: KeyboardEvent) => (() => void) | null;
  /** Event target — for testing only; production always uses `window`. */
  target?: EscapeCoordinatorTarget;
}

type EscapeDismissalEntry = { onClose: EscapeDismissalCallback; zIndex?: number };

// LIFO stack of mounted floating workbench windows (e.g. floating surfaces).
// Evaluated after modal overlays & portaled dialogs and before takeover /
// exclusive region exits, so a newer dialog/menu/overlay always dismisses
// ahead of a background floating window.
const floatingEscapeStack: EscapeDismissalEntry[] = [];
type RailEscapeEntry = { onClose: EscapeDismissalCallback; takes: (event: KeyboardEvent) => boolean };
// Rails open over the panes of a narrow window, last opened on top.
const railEscapeStack: RailEscapeEntry[] = [];
setManagedOverlay(() => peekTopModalOverlay()?.id ?? null);

/**
 * True iff `overlayId` is currently the topmost `OverlayHost` modal layer —
 * the exact same top witness used by `buildEscapeCoordinator` Step 1 and
 * `OverlayHost` backdrop fencing.
 */
export function isTopModalLayer(overlayId: string): boolean {
  return peekTopModalOverlay()?.id === overlayId;
}

function topFloatingEscapeEntry(): EscapeDismissalEntry | undefined {
  const last = floatingEscapeStack[floatingEscapeStack.length - 1];
  if (!last) return undefined;
  if (last.zIndex === undefined) return last;
  let best = last;
  for (let i = floatingEscapeStack.length - 2; i >= 0; i -= 1) {
    const candidate = floatingEscapeStack[i]!;
    if (candidate.zIndex !== undefined && candidate.zIndex > best.zIndex!) {
      best = candidate;
    }
  }
  return best;
}

export function registerFloatingEscapeDismissal(
  onClose: EscapeDismissalCallback,
  zIndex?: number,
): () => void {
  const entry: EscapeDismissalEntry = { onClose, zIndex };
  floatingEscapeStack.push(entry);
  return () => {
    const idx = floatingEscapeStack.lastIndexOf(entry);
    if (idx !== -1) floatingEscapeStack.splice(idx, 1);
  };
}

export function bindFloatingEscapeDismissal(
  onClose: EscapeDismissalCallback,
  zIndex?: number,
  target: EscapeCoordinatorTarget = window,
): () => void {
  const entry: EscapeDismissalEntry = { onClose, zIndex };
  floatingEscapeStack.push(entry);
  function handleFallbackKeyDown(event: KeyboardEvent): void {
    if (hasActiveEscapeCoordinator(target)) return;
    if (event.key !== "Escape") return;
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
    if (peekTopModalOverlay() || hasRegisteredModalEscapeDismissal()) return;
    if (topFloatingEscapeEntry() !== entry) return;
    event.stopPropagation();
    event.preventDefault();
    entry.onClose();
  }
  target.addEventListener("keydown", handleFallbackKeyDown);
  return () => {
    const idx = floatingEscapeStack.lastIndexOf(entry);
    if (idx !== -1) floatingEscapeStack.splice(idx, 1);
    target.removeEventListener("keydown", handleFallbackKeyDown);
  };
}

/**
 * Seat a rail that lies over the panes of a narrow window: under the floating
 * windows, over a large side pane. `takes` leaves the key to a terminal or dialog.
 * Without a coordinator (a layout mounted alone) it listens for itself.
 */
export function bindRailEscapeDismissal(
  onClose: EscapeDismissalCallback,
  takes: (event: KeyboardEvent) => boolean,
  target: EscapeCoordinatorTarget = window,
): () => void {
  const entry: RailEscapeEntry = { onClose, takes };
  railEscapeStack.push(entry);
  function handleFallbackKeyDown(event: KeyboardEvent): void {
    if (hasActiveEscapeCoordinator(target) || event.key !== "Escape") return;
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
    if (peekTopModalOverlay() || hasRegisteredModalEscapeDismissal() || topFloatingEscapeEntry()) return;
    closeTopRail(event);
  }
  target.addEventListener("keydown", handleFallbackKeyDown);
  return () => {
    const idx = railEscapeStack.lastIndexOf(entry);
    if (idx !== -1) railEscapeStack.splice(idx, 1);
    target.removeEventListener("keydown", handleFallbackKeyDown);
  };
}

function closeTopRail(event: KeyboardEvent): boolean {
  const rail = railEscapeStack[railEscapeStack.length - 1];
  if (!rail?.takes(event)) return false;
  event.stopPropagation();
  event.preventDefault();
  rail.onClose();
  return true;
}

/** Mount the single Escape coordinator. Returns a cleanup function. */
export function buildEscapeCoordinator(
  targetOrOptions: EscapeCoordinatorTarget | EscapeCoordinatorOptions = window,
): () => void {
  // Accept the legacy single-argument form (just a target) for backwards compat
  // with existing tests, as well as the new options bag.
  let target: EscapeCoordinatorTarget;
  let getExclusiveRegionExit: (() => (() => void) | null) | undefined;
  let getLargePaneExit: EscapeCoordinatorOptions["getLargePaneExit"];

  if (
    typeof (targetOrOptions as EscapeCoordinatorTarget).addEventListener ===
    "function"
  ) {
    target = targetOrOptions as EscapeCoordinatorTarget;
  } else {
    const opts = targetOrOptions as EscapeCoordinatorOptions;
    target = opts.target ?? window;
    getExclusiveRegionExit = opts.getExclusiveRegionExit;
    getLargePaneExit = opts.getLargePaneExit;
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

    // Step 1b: registered portaled modal dialogs (reference overlays, ticket
    // pop-up, decision pop-up) dismiss ahead of background floating windows,
    // while still yielding to host-managed / non-dismissible overlays above.
    const topRegisteredModal = topModalEscapeEntry();
    if (topRegisteredModal) {
      event.stopPropagation();
      event.preventDefault();
      topRegisteredModal.onClose();
      return;
    }

    // Step 2: floating workbench windows sit below modal overlays / dialogs
    // and above takeover views & exclusive region exits.
    const topFloating = topFloatingEscapeEntry();
    if (topFloating) {
      event.stopPropagation();
      event.preventDefault();
      topFloating.onClose();
      return;
    }

    if (closeTopRail(event)) return;

    // A large side pane lies over everything below: it shrinks first.
    const leaveLarge = getLargePaneExit?.(event);
    if (leaveLarge) {
      event.stopPropagation();
      event.preventDefault();
      leaveLarge();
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
        return;
      }
    }
  }

  const release = countEscapeCoordinator(target);
  target.addEventListener("keydown", handleKeyDown);
  return () => {
    target.removeEventListener("keydown", handleKeyDown);
    release();
  };
}
