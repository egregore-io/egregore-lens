import { useLayoutEffect, useRef, useSyncExternalStore, type ReactNode } from "react";
import { useSurfaceFrameKey } from "./surfaceHeader";
import type { HeaderSwipe } from "../chrome/phoneHeaderSwipe";

type Title = { title: string; mark?: ReactNode; onBrief?: () => void;
  agent?: {
    /** What was pressed: the card opens out of it. */
    open(event?: { currentTarget: Element }): void; close(): void; target: HTMLElement | null;
    /** the header's tap and swipe up open the agent switcher. */
    switcher?: { open(event?: { currentTarget: Element }): void; swipe: HeaderSwipe };
  };
};
export type PhoneTitle = Title & { target: HTMLElement };
const slots = new Map<string, PhoneTitle>();
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

// Only the visible surface gets a header portal. The picker remains mounted
// under its own conversation contract, never the currently selected session.
export function usePhoneTitleSlot() {
  const key = useSurfaceFrameKey();
  return useSyncExternalStore(subscribe, () => key ? slots.get(key) : undefined, () => undefined);
}

export function PhoneTitleSlot({ surfaceId, title, mark, onBrief, agent }: Title & { surfaceId: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const slot = { target: ref.current!, title, mark, onBrief, agent };
    slots.set(surfaceId, slot);
    listeners.forEach(notify => notify());
    return () => {
      if (slots.get(surfaceId) !== slot) return;
      slots.delete(surfaceId);
      listeners.forEach(notify => notify());
    };
  }, [surfaceId, title, mark, onBrief, agent]);
  return <div ref={ref} className="lens-phone-title-slot" />;
}
