/**
 * Dedicated Web Worker for Lens's async chat pipeline (T-1909).
 *
 * Runs strictly off the renderer main thread (NEVER imported by main-thread
 * runtime modules — only spawned via `new Worker(new URL("./chatPipeline.worker.ts", ...))`).
 * Offloads:
 * - String JSON parsing (when needed) and single-pass exact byte-budgeted JSON sizing
 * - Paint-only cache projection & reconciliation
 * - Unified delivery-order computation (O(n log n) LIS + turn ordering)
 * - Bounded visible-row windowing with `(sessionKey, revision)` fencing + `cancel`
 */

import type { NexusConversationRow } from "./chatContract";
import {
  LOCAL_CHAT_CACHE_LIMIT,
  LOCAL_CHAT_CACHE_MAX_CONVERSATION_BYTES,
  hydrateCachedRows,
  reconcileCachedConversationRows,
  sanitizeRowForLocalCache,
  stableRowMessageId,
} from "./chatCacheProjection";
import {
  DEFAULT_VISIBLE_WINDOW_LIMIT,
  type ChatPipelineRequest,
  type ChatPipelineResponse,
} from "./chatPipelineTypes";
import { orderConversationRows } from "./deliveryOrder";

function boundVisibleRows(
  rows: readonly NexusConversationRow[],
  visibleWindowLimit?: number,
): NexusConversationRow[] {
  const limit = Math.max(
    1,
    Math.floor(visibleWindowLimit ?? DEFAULT_VISIBLE_WINDOW_LIMIT),
  );
  return rows.length > limit ? rows.slice(-limit) : [...rows];
}

/**
 * Worker-only single-pass exact JSON byte-budgeting: stringifies each kept
 * paint-only row AT MOST ONCE newest-to-oldest (never runs on main thread).
 */
function trimExactInWorker(
  rows: readonly NexusConversationRow[],
  limit: number,
  maxBytes: number,
): { rows: NexusConversationRow[]; bytes: number } {
  const seen = new Set<string>();
  const keptRev: NexusConversationRow[] = [];
  let totalBytes = 2; // "[]"
  for (let i = rows.length - 1; i >= 0 && keptRev.length < limit; i -= 1) {
    const clean = sanitizeRowForLocalCache(rows[i]!);
    if (!clean) continue;
    const id = stableRowMessageId(clean);
    if (seen.has(id)) continue;
    const encoded = JSON.stringify(clean);
    const added = encoded.length + (keptRev.length > 0 ? 1 : 0);
    if (totalBytes + added > maxBytes) {
      break;
    }
    seen.add(id);
    totalBytes += added;
    keptRev.push(clean);
  }
  keptRev.reverse();
  return { rows: keptRev, bytes: keptRev.length === 0 ? 2 : totalBytes };
}

/** Worker message handler (exported for unit tests of the worker itself). */
export function handleChatPipelineWorkerRequest(
  msg: ChatPipelineRequest,
  cancelledUpTo: Map<string, number>,
): ChatPipelineResponse | null {
  if (msg.type === "cancel") {
    const prev = cancelledUpTo.get(msg.sessionKey) ?? 0;
    if (msg.upToRevision > prev) {
      cancelledUpTo.set(msg.sessionKey, msg.upToRevision);
    }
    return null;
  }

  const cancelledRev = cancelledUpTo.get(msg.sessionKey) ?? 0;
  if (msg.revision <= cancelledRev) {
    return {
      type: "cancelled",
      requestId: msg.requestId,
      sessionKey: msg.sessionKey,
      revision: msg.revision,
    };
  }

  try {
    if (msg.type === "cache_prepare_write") {
      const limit = Math.max(1, msg.limit ?? LOCAL_CHAT_CACHE_LIMIT);
      const maxBytes = Math.max(1024, msg.maxBytes ?? LOCAL_CHAT_CACHE_MAX_CONVERSATION_BYTES);
      const merged = reconcileCachedConversationRows(msg.existing, msg.live, {
        mode: msg.mode,
        limit,
      });
      const trimmed = trimExactInWorker(merged, limit, maxBytes);
      if (msg.revision <= (cancelledUpTo.get(msg.sessionKey) ?? 0)) {
        return {
          type: "cancelled",
          requestId: msg.requestId,
          sessionKey: msg.sessionKey,
          revision: msg.revision,
        };
      }
      return {
        type: "result",
        kind: "cache_prepare_write",
        requestId: msg.requestId,
        sessionKey: msg.sessionKey,
        revision: msg.revision,
        rows: trimmed.rows,
        visibleRows: boundVisibleRows(trimmed.rows, msg.visibleWindowLimit),
        bytes: trimmed.bytes,
      };
    }

    if (msg.type === "cache_hydrate_read") {
      const limit = Math.max(1, msg.limit ?? LOCAL_CHAT_CACHE_LIMIT);
      let decoded: unknown = msg.raw;
      if (typeof decoded === "string") {
        try {
          decoded = JSON.parse(decoded) as unknown;
        } catch {
          decoded = [];
        }
      }
      const hydrated = hydrateCachedRows(decoded, limit);
      const ordered = orderConversationRows(hydrated);
      if (msg.revision <= (cancelledUpTo.get(msg.sessionKey) ?? 0)) {
        return {
          type: "cancelled",
          requestId: msg.requestId,
          sessionKey: msg.sessionKey,
          revision: msg.revision,
        };
      }
      return {
        type: "result",
        kind: "cache_hydrate_read",
        requestId: msg.requestId,
        sessionKey: msg.sessionKey,
        revision: msg.revision,
        rows: ordered,
        visibleRows: boundVisibleRows(ordered, msg.visibleWindowLimit),
      };
    }

    const ordered = orderConversationRows(msg.rows);
    if (msg.revision <= (cancelledUpTo.get(msg.sessionKey) ?? 0)) {
      return {
        type: "cancelled",
        requestId: msg.requestId,
        sessionKey: msg.sessionKey,
        revision: msg.revision,
      };
    }
    return {
      type: "result",
      kind: "order_reconcile",
      requestId: msg.requestId,
      sessionKey: msg.sessionKey,
      revision: msg.revision,
      rows: ordered,
      visibleRows: boundVisibleRows(ordered, msg.visibleWindowLimit),
    };
  } catch (err) {
    return {
      type: "error",
      requestId: msg.requestId,
      sessionKey: msg.sessionKey,
      revision: msg.revision,
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

type WorkerScopeLike = {
  postMessage: (message: ChatPipelineResponse) => void;
  addEventListener: (
    type: "message",
    listener: (event: MessageEvent<ChatPipelineRequest>) => void,
  ) => void;
};

const maybeWorkerScope = globalThis as unknown as Partial<WorkerScopeLike> & {
  window?: unknown;
  document?: unknown;
};

const workerPostMessage = maybeWorkerScope.postMessage;
const workerAddEventListener = maybeWorkerScope.addEventListener;

if (
  typeof maybeWorkerScope.window === "undefined" &&
  typeof maybeWorkerScope.document === "undefined" &&
  typeof workerPostMessage === "function" &&
  typeof workerAddEventListener === "function"
) {
  const cancelledUpTo = new Map<string, number>();
  workerAddEventListener.call(maybeWorkerScope, "message", (event) => {
    const response = handleChatPipelineWorkerRequest(event.data, cancelledUpTo);
    if (response) {
      workerPostMessage.call(maybeWorkerScope, response);
    }
  });
}
