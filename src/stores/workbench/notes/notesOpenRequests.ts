import { useSyncExternalStore } from "react";

// Cross-surface "focus this note" channel, mirroring the explorer's
// open-request store. Chat tool chips and the header notes popover request
// an open without holding a ref to the notes surface; the surface consumes
// the request once mounted — no CustomEvent timing to race.

export interface NoteOpenRequest {
  noteId: string;
  content: string;
  operation: string;
  nonce: number;
}

export interface NoteOpenTarget {
  noteId?: string;
  content?: string;
  operation?: string;
}

let pending: NoteOpenRequest | null = null;
let nonce = 0;
const listeners = new Set<() => void>();

export function requestNoteOpen(target: NoteOpenTarget): void {
  nonce += 1;
  pending = {
    content: target.content ?? "",
    nonce,
    noteId: target.noteId ?? "",
    operation: target.operation ?? "",
  };
  for (const listener of listeners) listener();
}

/**
 * Clear the request once handled. Returns false when the nonce was already
 * consumed (e.g. a StrictMode double effect run) so callers can skip the
 * side effect.
 */
export function consumeNoteOpenRequest(requestNonce: number): boolean {
  if (pending?.nonce !== requestNonce) return false;
  pending = null;
  for (const listener of listeners) listener();
  return true;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useNoteOpenRequest(): NoteOpenRequest | null {
  return useSyncExternalStore(
    subscribe,
    () => pending,
    () => pending,
  );
}
