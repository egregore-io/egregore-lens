import type { TicketPopupState } from "./actionBoardTicketOpen";

// Keep this store independent of the renderer graph. Fast Refresh can reload
// ticket openers while OverlayHost still has the mounted popup subscriber.
let popup: TicketPopupState | null = null;
let popupVersion = 0;
const popupListeners = new Set<() => void>();

export function setPopup(next: TicketPopupState | null) {
  popup = next;
  popupVersion += 1;
  for (const listener of [...popupListeners]) listener();
}

export function readTicketPopup(): TicketPopupState | null {
  return popup;
}

/** Monotonic version incremented on every popup open/close transition. */
export function readTicketPopupVersion(): number {
  return popupVersion;
}

export function subscribeTicketPopup(listener: () => void): () => void {
  popupListeners.add(listener);
  return () => void popupListeners.delete(listener);
}

export function resetPopupStateForTests() {
  popup = null;
  popupVersion = 0;
  popupListeners.clear();
}
