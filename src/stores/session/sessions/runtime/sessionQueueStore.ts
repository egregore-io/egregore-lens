import type { PendingMessage } from "./types";

// T-969: the frontend send queue is SESSION state. One store per runtime host
// holds every session's queue under its exact session id; the pane reads and
// writes only the queue of the session it shows, navigation never clears or
// moves a queue, and a drain settles its rows in the queue of the session it
// drained (never in whatever the pane shows when the outcome arrives).
//
// A draft (no session yet) holds no queue: its key exists only so the pane
// view has one; follow-ups sent before the session exists are refused.

const EMPTY: PendingMessage[] = [];

export function draftQueueKey(draftVisit: number | string): string {
  return `draft:${draftVisit}`;
}

export function sessionQueueKey(
  sessionId: string | null | undefined,
  draftVisit: number | string,
): string {
  return sessionId ?? draftQueueKey(draftVisit);
}

export type SessionQueueStore = {
  /** The exact queue held for a key; a stable empty array when none. */
  get(key: string | null | undefined): PendingMessage[];
  /** Replace one key's queue; every other key is untouched. */
  update(
    key: string,
    fn: (prev: PendingMessage[]) => PendingMessage[],
  ): PendingMessage[];
  /** Explicit removal of a whole queue (the session itself was deleted). */
  drop(key: string): void;
  keys(): string[];
};

export function createSessionQueueStore(onChange: () => void): SessionQueueStore {
  const queues = new Map<string, PendingMessage[]>();
  const write = (key: string, next: PendingMessage[]) => {
    if (next.length === 0) queues.delete(key);
    else queues.set(key, next);
  };
  return {
    get(key) {
      if (!key) return EMPTY;
      return queues.get(key) ?? EMPTY;
    },
    update(key, fn) {
      const prev = queues.get(key) ?? EMPTY;
      const next = fn(prev);
      if (next === prev) return prev;
      write(key, next);
      onChange();
      return next.length === 0 ? EMPTY : next;
    },
    drop(key) {
      if (!queues.has(key)) return;
      queues.delete(key);
      onChange();
    },
    keys() {
      return [...queues.keys()];
    },
  };
}
