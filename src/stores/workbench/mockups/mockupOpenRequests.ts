import { useSyncExternalStore } from "react";

// Cross-surface "open this mock-up" channel for the Mock-ups pane — the
// mock-up twin of browserOpenRequests. Chat, tickets and Files request an open
// by file (and ticket) without holding a ref to the pane's component state;
// the pane consumes the request once mounted, so opens issued before the pane
// exists still land.

export interface MockupOpenRequest {
  /** Null opens the catalog without forgetting the previous document. */
  path: string | null;
  nonce: number;
  /** The mock-up's ticket, when the caller knows it. */
  ticketId?: string;
  /** The agent whose chat message held the link: the mock-up's default owner (T-1172). */
  sourceAgent?: string;
  /** Optional exact Mock-ups surface ID when the caller revealed a specific seat. */
  targetSurfaceId?: string;
}

let pending: MockupOpenRequest | null = null;
let nonce = 0;
const listeners = new Set<() => void>();

export function requestMockupOpen(
  path: string | null,
  options?: { ticketId?: string; sourceAgent?: string; targetSurfaceId?: string },
): void {
  nonce += 1;
  pending = {
    nonce,
    path,
    ...(options?.ticketId ? { ticketId: options.ticketId } : {}),
    ...(options?.sourceAgent ? { sourceAgent: options.sourceAgent } : {}),
    ...(options?.targetSurfaceId ? { targetSurfaceId: options.targetSurfaceId } : {}),
  };
  for (const listener of listeners) listener();
}

/** Clear the request once handled; false when the nonce was already
 * consumed (StrictMode double effect) so callers skip the side effect. */
export function consumeMockupOpenRequest(requestNonce: number): boolean {
  if (pending?.nonce !== requestNonce) return false;
  pending = null;
  for (const listener of listeners) listener();
  return true;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useMockupOpenRequest(): MockupOpenRequest | null {
  return useSyncExternalStore(
    subscribe,
    () => pending,
    () => pending,
  );
}
