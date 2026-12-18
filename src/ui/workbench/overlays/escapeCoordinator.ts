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
 *   3. Active takeover exit: if no overlay, modal dialog, or floating window
 *      consumed Escape AND a takeover view is active, deactivate it via
 *      requestWorkbenchViewDeactivation.
 *   4. Non-takeover exclusive exit: if no takeover is active but a region holds
 *      a non-takeover exclusive surface with a RegionExit, invoke that exit.
 *      The caller supplies a `getExclusiveRegionExit` getter that reads live
 *      layout state (React context) and returns the thunk, or null when none.
 *   5. A real OS pop-out window (T-1806, `registerWindowEscapeDismissal`): when
 *      nothing above took Escape, close the pop-out window (the same close as
 *      its × and the OS close: its tabs go back to the main window).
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

type EscapeDismissalCallback = () => void;
type EscapeDismissalEntry = { onClose: EscapeDismissalCallback; zIndex?: number };

// LIFO stack of mounted portaled modal dialogs that are not yet OverlayHost
// entries (e.g. ReferenceOverlayShell, ActionBoardTicketPopup, Overview
// DecisionPopup). Evaluated immediately after OverlayHost modal overlays
// (preserving managed and non-dismissible overlay precedence) and ahead of
// floating workbench windows, takeover views, and exclusive region exits.
const modalEscapeStack: EscapeDismissalEntry[] = [];

// LIFO stack of mounted floating workbench windows (e.g. floating surfaces).
// Evaluated after modal overlays & portaled dialogs and before takeover /
// exclusive region exits, so a newer dialog/menu/overlay always dismisses
// ahead of a background floating window.
const floatingEscapeStack: EscapeDismissalEntry[] = [];
// T-1806: the OS pop-out window this renderer is (at most one per renderer); last step.
const windowEscapeStack: EscapeDismissalEntry[] = [];
const activeCoordinatorCounts = new WeakMap<EscapeCoordinatorTarget, number>();

/**
 * T-1806: seat this renderer's OS pop-out window as Escape's last step: closed only when
 * no overlay, dialog, floating window, takeover or exclusive exit took Escape.
 */
export function registerWindowEscapeDismissal(onClose: EscapeDismissalCallback): () => void {
  const entry: EscapeDismissalEntry = { onClose };
  windowEscapeStack.push(entry);
  return () => {
    const idx = windowEscapeStack.lastIndexOf(entry);
    if (idx !== -1) windowEscapeStack.splice(idx, 1);
  };
}

export function registerModalEscapeDismissal(
  onClose: EscapeDismissalCallback,
): () => void {
  const entry: EscapeDismissalEntry = { onClose };
  modalEscapeStack.push(entry);
  return () => {
    const idx = modalEscapeStack.lastIndexOf(entry);
    if (idx !== -1) modalEscapeStack.splice(idx, 1);
  };
}

/**
 * Seat a portaled modal dialog in the shared Escape coordinator (ahead of
 * floating windows, takeover exits, and exclusive exits, and below OverlayHost
 * managed/non-dismissible modals). When mounted standalone without an active
 * window coordinator (e.g. isolated component tests), a LIFO bubble-phase
 * fallback preserves the same defaultPrevented, IME, and overlay guards.
 */
export function bindModalLayer(
  onClose: EscapeDismissalCallback,
  target: EscapeCoordinatorTarget = window,
): { dispose: () => void; isTop: () => boolean } {
  const entry: EscapeDismissalEntry = { onClose };
  modalEscapeStack.push(entry);
  function handleFallbackKeyDown(event: KeyboardEvent): void {
    if (hasActiveEscapeCoordinator(target)) return;
    if (event.key !== "Escape") return;
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
    if (peekTopModalOverlay()) return;
    if (modalEscapeStack[modalEscapeStack.length - 1] !== entry) return;
    event.stopPropagation();
    event.preventDefault();
    entry.onClose();
  }
  target.addEventListener("keydown", handleFallbackKeyDown);
  return {
    isTop: () =>
      !peekTopModalOverlay() &&
      modalEscapeStack[modalEscapeStack.length - 1] === entry,
    dispose: () => {
      const idx = modalEscapeStack.lastIndexOf(entry);
      if (idx !== -1) modalEscapeStack.splice(idx, 1);
      target.removeEventListener("keydown", handleFallbackKeyDown);
    },
  };
}

export function bindModalEscapeDismissal(
  onClose: EscapeDismissalCallback,
  target: EscapeCoordinatorTarget = window,
): () => void {
  return bindModalLayer(onClose, target).dispose;
}

export function hasRegisteredModalEscapeDismissal(): boolean {
  return modalEscapeStack.length > 0;
}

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

export function hasActiveEscapeCoordinator(
  target: EscapeCoordinatorTarget | undefined = typeof window !== "undefined"
    ? window
    : undefined,
): boolean {
  if (!target) return false;
  return (activeCoordinatorCounts.get(target) ?? 0) > 0;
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

    // Step 1b: registered portaled modal dialogs (reference overlays, ticket
    // pop-up, decision pop-up) dismiss ahead of background floating windows,
    // while still yielding to host-managed / non-dismissible overlays above.
    const topRegisteredModal = modalEscapeStack[modalEscapeStack.length - 1];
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

    // Step 5 (T-1806): nothing in the window took it: a real OS pop-out closes.
    const popoutWindow = windowEscapeStack[windowEscapeStack.length - 1];
    if (popoutWindow) {
      event.stopPropagation();
      event.preventDefault();
      popoutWindow.onClose();
    }
  }

  activeCoordinatorCounts.set(target, (activeCoordinatorCounts.get(target) ?? 0) + 1);
  target.addEventListener("keydown", handleKeyDown);
  return () => {
    target.removeEventListener("keydown", handleKeyDown);
    const next = (activeCoordinatorCounts.get(target) ?? 1) - 1;
    if (next <= 0) {
      activeCoordinatorCounts.delete(target);
    } else {
      activeCoordinatorCounts.set(target, next);
    }
  };
}
