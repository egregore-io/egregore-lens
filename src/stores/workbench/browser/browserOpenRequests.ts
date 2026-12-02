import { useSyncExternalStore } from "react";

// Cross-surface "open this URL" channel for the in-app browser — the web
// twin of explorerOpenRequests. Markdown links (and anything else) request
// an open without holding a ref to the browser surface's component state;
// the surface consumes the request once mounted, so opens issued before the
// pane exists still land.

export interface BrowserUrlOpenRequest {
  url: string;
  nonce: number;
  /** Optional exact Browser surface ID when the caller revealed a specific seat. */
  targetSurfaceId?: string;
}

let pending: BrowserUrlOpenRequest | null = null;
let nonce = 0;
const listeners = new Set<() => void>();

export function requestBrowserUrlOpen(
  url: string,
  options?: { targetSurfaceId?: string },
): void {
  nonce += 1;
  pending = {
    nonce,
    url,
    ...(options?.targetSurfaceId ? { targetSurfaceId: options.targetSurfaceId } : {}),
  };
  for (const listener of listeners) listener();
}

/** Clear the request once handled; false when the nonce was already
 * consumed (StrictMode double effect) so callers skip the side effect. */
export function consumeBrowserUrlOpenRequest(requestNonce: number): boolean {
  if (pending?.nonce !== requestNonce) return false;
  pending = null;
  for (const listener of listeners) listener();
  return true;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useBrowserUrlOpenRequest(): BrowserUrlOpenRequest | null {
  return useSyncExternalStore(
    subscribe,
    () => pending,
    () => pending,
  );
}
