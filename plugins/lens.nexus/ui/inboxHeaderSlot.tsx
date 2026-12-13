/**
 * v23 A-002: the lane's inbox button sits in the chat header, in one group
 * with the terminal switch, instead of floating over the transcript. The lane
 * header declares this empty slot; LaneInbox (which owns the inbox state)
 * portals its tab into it, and draws it over the transcript as before when no
 * slot exists (a lane without a header, tests).
 */
import { useSyncExternalStore } from "react";

const slots = new Map<string, HTMLElement>();
const openers = new Map<string, () => void>();
export function registerInboxOpener(key: string, open: () => void) {
  openers.set(key, open);
  return () => { if (openers.get(key) === open) openers.delete(key); };
}
export function openLaneInbox(key: string) { openers.get(key)?.(); }
const listeners = new Set<() => void>();

function register(owner: string, element: HTMLElement | null) {
  const current = slots.get(owner) ?? null;
  if (current === element) return;
  if (element) slots.set(owner, element);
  else slots.delete(owner);
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useInboxHeaderSlot(owner: string): HTMLElement | null {
  return useSyncExternalStore(subscribe, () => slots.get(owner) ?? null, () => null);
}

export function InboxHeaderSlot({ owner }: { owner: string }) {
  return (
    <span
      className="nx-inbox-header-slot"
      data-owner={owner}
      ref={(element) => register(owner, element)}
    />
  );
}
