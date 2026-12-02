/**
 * v23 title bar slots (gate 1 fix 2). The window-level controls (rail toggle,
 * Back, Forward at the start; the side-panel toggle at the end) live in the
 * title bar, so no control straddles a plate's corner. The app header keeps
 * owning their state and renders them here through a portal. Without a
 * mounted title bar (tests, harnesses) they render in place, as before.
 */
import { useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";

/** "narrow-rail": the top of the narrow right overlay, where the rail's tab
 *  strip and frame controls sit while the overlay shows (the app header has no
 *  room for them then). */
export type TitlebarSlotName = "start" | "end" | "narrow-rail";

const slots: Record<TitlebarSlotName, HTMLElement | null> = { start: null, end: null, "narrow-rail": null };
const listeners = new Set<() => void>();

export function registerTitlebarSlot(name: TitlebarSlotName, element: HTMLElement | null): void {
  if (slots[name] === element) return;
  slots[name] = element;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useTitlebarSlot(name: TitlebarSlotName): HTMLElement | null {
  return useSyncExternalStore(subscribe, () => slots[name], () => null);
}

export function TitlebarPortal({ slot, children }: { slot: TitlebarSlotName; children: ReactNode }) {
  const element = useTitlebarSlot(slot);
  return element ? createPortal(children, element) : <>{children}</>;
}
