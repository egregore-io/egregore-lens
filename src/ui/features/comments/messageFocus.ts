import { useSyncExternalStore } from "react";

/**
 * "Show this message": asked by a marker that names one message, answered by the
 * panel that shows its discussion, which may mount only later. It is not kept
 * with the panel's address, so a restored window does not jump.
 */
export type MessageFocus = { readonly threadId: string; readonly entryId: string };

const KEEP_MS = 30_000;
let wanted: MessageFocus | null = null;
let expiry: ReturnType<typeof setTimeout> | undefined;
const listeners = new Set<() => void>();

function set(next: MessageFocus | null) {
  clearTimeout(expiry);
  wanted = next;
  if (next) expiry = setTimeout(() => endMessageFocus(next), KEEP_MS);
  for (const listener of [...listeners]) listener();
}

export function focusMessage(threadId: string, entryId: string): void {
  set({ threadId, entryId });
}

/** It was shown, or cannot be. Does nothing once another one was asked for. */
export function endMessageFocus(focus: MessageFocus): void {
  if (wanted === focus) set(null);
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export const useMessageFocus = () => useSyncExternalStore(subscribe, () => wanted);
