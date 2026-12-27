// Which open dialog takes Escape. The dialogs seat themselves here; the workbench's Escape coordinator
// asks for the topmost one, and without a coordinator each dialog listens for itself.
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

export type EscapeDismissalCallback = () => void;
type EscapeDismissalEntry = { onClose: EscapeDismissalCallback };

// LIFO stack of mounted portaled modal dialogs that are not yet OverlayHost
// entries (e.g. ReferenceOverlayShell, ActionBoardTicketPopup, Overview
// DecisionPopup). Evaluated immediately after OverlayHost modal overlays
// (preserving managed and non-dismissible overlay precedence) and ahead of
// floating workbench windows, takeover views, and exclusive region exits.
const modalEscapeStack: EscapeDismissalEntry[] = [];

const activeCoordinatorCounts = new WeakMap<EscapeCoordinatorTarget, number>();
let managedOverlay: () => string | null = () => null;
const managedOverlayOpen = () => managedOverlay() !== null;

/** The workbench names the topmost of its own overlays: the coordinator asks that one first. */
export function setManagedOverlay(top: () => string | null): void {
  managedOverlay = top;
}

/** Which overlay of the workbench is on top now. A dialog compares it with the one it opened over. */
export function topManagedOverlay(): string | null {
  return managedOverlay();
}

export function topModalEscapeEntry(): EscapeDismissalEntry | undefined {
  return modalEscapeStack[modalEscapeStack.length - 1];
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
    if (managedOverlayOpen()) return;
    if (modalEscapeStack[modalEscapeStack.length - 1] !== entry) return;
    event.stopPropagation();
    event.preventDefault();
    entry.onClose();
  }
  target.addEventListener("keydown", handleFallbackKeyDown);
  return {
    isTop: () =>
      !managedOverlayOpen() &&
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

export function hasActiveEscapeCoordinator(
  target: EscapeCoordinatorTarget | undefined = typeof window !== "undefined"
    ? window
    : undefined,
): boolean {
  if (!target) return false;
  return (activeCoordinatorCounts.get(target) ?? 0) > 0;
}

export function countEscapeCoordinator(target: EscapeCoordinatorTarget): () => void {
  activeCoordinatorCounts.set(target, (activeCoordinatorCounts.get(target) ?? 0) + 1);
  return () => {
    const next = (activeCoordinatorCounts.get(target) ?? 1) - 1;
    if (next <= 0) activeCoordinatorCounts.delete(target);
    else activeCoordinatorCounts.set(target, next);
  };
}
