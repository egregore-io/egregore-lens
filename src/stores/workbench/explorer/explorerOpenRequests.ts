import { useSyncExternalStore } from "react";

// Cross-surface "focus this file" channel for the explorer. Chat tool chips
// (and anything else) request an open without holding a ref to the explorer's
// component state; the explorer consumes the request once mounted, so opens
// issued before the pane exists still land.

export interface ExplorerFileOpenRequest {
  path: string;
  nonce: number;
  /** When set, only the Files surface with this exact surfaceId may consume the request. */
  targetSurfaceId?: string;
  /** Optional file comment thread alias (`TH-<n>`) to focus once the file is shown. */
  commentThreadRef?: string;
  /** Optional 1-based line number to jump to once the file is shown (T-1480). */
  line?: number;
}

export interface ExplorerFileOpenRequestOptions {
  targetSurfaceId?: string;
  commentThreadRef?: string;
  line?: number;
}

let pending: ExplorerFileOpenRequest | null = null;
let nonce = 0;
const listeners = new Set<() => void>();

export function requestExplorerFileOpen(
  path: string,
  options?: ExplorerFileOpenRequestOptions,
): void {
  nonce += 1;
  pending = {
    nonce,
    path,
    ...(options?.targetSurfaceId ? { targetSurfaceId: options.targetSurfaceId } : {}),
    ...(options?.commentThreadRef ? { commentThreadRef: options.commentThreadRef } : {}),
    ...(typeof options?.line === "number" && options.line >= 1 ? { line: Math.floor(options.line) } : {}),
  };
  for (const listener of listeners) listener();
}

/**
 * Clear the request once handled so a later remount doesn't replay it.
 * Returns false when the nonce was already consumed (e.g. a StrictMode
 * double effect run) so callers can skip the side effect.
 */
export function consumeExplorerFileOpenRequest(requestNonce: number): boolean {
  if (pending?.nonce !== requestNonce) return false;
  pending = null;
  for (const listener of listeners) listener();
  return true;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useExplorerFileOpenRequest(): ExplorerFileOpenRequest | null {
  return useSyncExternalStore(
    subscribe,
    () => pending,
    () => pending,
  );
}
