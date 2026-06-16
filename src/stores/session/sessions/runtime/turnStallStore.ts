import { useSyncExternalStore } from "react";

// Which sessions have a turn the backend flagged as STALLED — no stream activity
// past the watchdog's observe threshold. Set by `session.turn.stalled`, cleared by
// `session.turn.killed` / `resumed` (or the turn finishing). Module-level so the
// AG-UI event handler can write it and the bottom status bar can read it, same
// shape as the toast store.

const stalled = new Set<string>();
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

export function setTurnStalled(sessionId: string | null, value: boolean): void {
  if (!sessionId) return;
  if (stalled.has(sessionId) === value) return; // no-op when unchanged
  if (value) stalled.add(sessionId);
  else stalled.delete(sessionId);
  emit();
}

export function isTurnStalled(sessionId: string | null): boolean {
  return sessionId ? stalled.has(sessionId) : false;
}

export function useTurnStalled(sessionId: string | null): boolean {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => (sessionId ? stalled.has(sessionId) : false),
    () => false,
  );
}
