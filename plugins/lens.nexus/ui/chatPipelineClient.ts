/**
 * Async client and yielded ~6 ms main-thread commit scheduler for Lens's
 * dedicated chat pipeline Web Worker (T-1909).
 *
 * Guarantees:
 * - Every heavy chat job (cache read/hydrate, cache write/stringify, delivery
 *   order reconciliation) carries `(sessionKey, revision)` fencing.
 * - Superseding a session's job or switching/clearing a session posts an
 *   explicit `cancel` frame and immediately resolves stale promises to `null`
 *   so outdated results can never paint into React.
 * - Main-thread commits (chat row updates or terminal chunk writes) run
 *   through `YieldedSliceQueue` / `runInYieldedSlices` in ~6 ms slices with
 *   backpressure and latest-revision coalescing.
 */

import type { NexusConversationRow } from "./chatContract";
import {
  LOCAL_CHAT_CACHE_LIMIT,
  LOCAL_CHAT_CACHE_MAX_CONVERSATION_BYTES,
  hydrateCachedRows,
  reconcileCachedConversationRows,
  trimRowsForLocalCache,
} from "./chatCacheProjection";
import {
  DEFAULT_VISIBLE_WINDOW_LIMIT,
  type ChatPipelineRequest,
  type ChatPipelineResponse,
  type ChatPipelineResultResponse,
} from "./chatPipelineTypes";
import { orderConversationRows } from "./deliveryOrder";

export const DEFAULT_MAIN_THREAD_SLICE_MS = 6;
export const MAX_FALLBACK_ORDER_ROWS = 256;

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
 * Strictly bounded, zero-JSON fallback executed asynchronously (off the call
 * stack via `yieldFn`) ONLY when `Worker` is unavailable (e.g. jsdom/Node
 * tests). Exact JSON parsing and serialization stay isolated inside
 * `chatPipeline.worker.ts`.
 */
function runBoundedFallbackRequest(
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
      const boundedExisting =
        msg.existing.length > limit ? msg.existing.slice(-limit) : msg.existing;
      const boundedLive =
        msg.live.length > limit * 2 ? msg.live.slice(-limit * 2) : msg.live;
      const merged = reconcileCachedConversationRows(boundedExisting, boundedLive, {
        mode: msg.mode,
        limit,
      });
      const trimmed = trimRowsForLocalCache(merged, { limit, maxBytes });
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
      // Never invoke JSON.parse on the renderer main thread: string payloads
      // are decoded strictly inside `chatPipeline.worker.ts`.
      const hydrated = hydrateCachedRows(msg.raw, limit);
      const ordered = orderConversationRows(hydrated);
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

    const boundedRows =
      msg.rows.length > MAX_FALLBACK_ORDER_ROWS
        ? msg.rows.slice(-MAX_FALLBACK_ORDER_ROWS)
        : msg.rows;
    const ordered = orderConversationRows(boundedRows);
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

export type WorkerLike = {
  postMessage: (message: ChatPipelineRequest) => void;
  addEventListener: (
    type: "message" | "error",
    listener: (event: { data?: ChatPipelineResponse; message?: string }) => void,
  ) => void;
  removeEventListener?: (
    type: "message" | "error",
    listener: (event: { data?: ChatPipelineResponse; message?: string }) => void,
  ) => void;
  terminate: () => void;
};

export type ChatPipelinePrepareWriteResult = {
  sessionKey: string;
  revision: number;
  rows: NexusConversationRow[];
  visibleRows: NexusConversationRow[];
  bytes: number;
};

export type ChatPipelineHydrateResult = {
  sessionKey: string;
  revision: number;
  rows: NexusConversationRow[];
  visibleRows: NexusConversationRow[];
};

export type ChatPipelineOrderResult = {
  sessionKey: string;
  revision: number;
  rows: NexusConversationRow[];
  visibleRows: NexusConversationRow[];
};

function defaultNow(): number {
  if (typeof performance !== "undefined" && typeof performance.now === "function") {
    return performance.now();
  }
  return Date.now();
}

/** Yield back to the browser/Electron event loop without the 4 ms nested timer clamp. */
export function yieldToMainThread(): Promise<void> {
  if (typeof MessageChannel === "function") {
    return new Promise((resolve) => {
      const channel = new MessageChannel();
      channel.port1.onmessage = () => {
        channel.port1.onmessage = null;
        channel.port1.close();
        channel.port2.close();
        resolve();
      };
      channel.port2.postMessage(undefined);
    });
  }
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

/**
 * Process an array of DOM/terminal/state items in ~6 ms main-thread slices,
 * yielding between slices and stopping immediately if cancelled.
 */
export async function runInYieldedSlices<T>(
  items: readonly T[],
  processItem: (item: T, index: number) => void,
  options: {
    budgetMs?: number;
    shouldCancel?: () => boolean;
    now?: () => number;
    yieldFn?: () => Promise<void>;
  } = {},
): Promise<{ processed: number; slices: number; cancelled: boolean }> {
  const budgetMs = Math.max(1, options.budgetMs ?? DEFAULT_MAIN_THREAD_SLICE_MS);
  const now = options.now ?? defaultNow;
  const yieldFn = options.yieldFn ?? yieldToMainThread;
  if (items.length === 0) {
    return { processed: 0, slices: 0, cancelled: false };
  }

  let processed = 0;
  let slices = 1;
  let sliceStart = now();
  for (let i = 0; i < items.length; i += 1) {
    if (options.shouldCancel?.()) {
      return { processed, slices, cancelled: true };
    }
    processItem(items[i]!, i);
    processed += 1;
    if (i + 1 < items.length && now() - sliceStart >= budgetMs) {
      await yieldFn();
      if (options.shouldCancel?.()) {
        return { processed, slices, cancelled: true };
      }
      slices += 1;
      sliceStart = now();
    }
  }
  return { processed, slices, cancelled: false };
}

type QueuedSliceTask<T> = {
  key: string;
  revision: number;
  payload: T;
  run: (payload: T) => void;
};

/**
 * Bounded main-thread commit queue with ~6 ms slice budgets, backpressure, and
 * latest-revision coalescing per key (chat session or terminal stream).
 */
export class YieldedSliceQueue<T = unknown> {
  private readonly pending = new Map<string, QueuedSliceTask<T>>();
  private readonly latestRevision = new Map<string, number>();
  private draining = false;
  private disposed = false;
  private droppedByBackpressure = 0;
  private totalSlices = 0;
  private readonly budgetMs: number;
  private readonly maxPending: number;
  private readonly now: () => number;
  private readonly yieldFn: () => Promise<void>;

  constructor(options: {
    budgetMs?: number;
    maxPending?: number;
    now?: () => number;
    yieldFn?: () => Promise<void>;
  } = {}) {
    this.budgetMs = Math.max(1, options.budgetMs ?? DEFAULT_MAIN_THREAD_SLICE_MS);
    this.maxPending = Math.max(1, options.maxPending ?? 64);
    this.now = options.now ?? defaultNow;
    this.yieldFn = options.yieldFn ?? yieldToMainThread;
  }

  enqueue(key: string, revision: number, payload: T, run: (payload: T) => void): boolean {
    if (this.disposed) return false;
    const prevRev = this.latestRevision.get(key) ?? 0;
    if (revision < prevRev) return false;
    this.latestRevision.set(key, revision);

    if (this.pending.has(key)) {
      // Coalesce: latest revision replaces older pending work for the same key.
      this.pending.delete(key);
    } else if (this.pending.size >= this.maxPending) {
      // Backpressure: drop the oldest queued key when saturated.
      const oldestKey = this.pending.keys().next().value;
      if (oldestKey !== undefined) {
        this.pending.delete(oldestKey);
        this.droppedByBackpressure += 1;
      }
    }
    this.pending.set(key, { key, revision, payload, run });
    if (!this.draining) {
      this.draining = true;
      queueMicrotask(() => {
        void this.drain();
      });
    }
    return true;
  }

  cancel(key: string): void {
    const prev = this.latestRevision.get(key) ?? 0;
    this.latestRevision.set(key, prev + 1);
    this.pending.delete(key);
  }

  getStats(): { pending: number; droppedByBackpressure: number; totalSlices: number } {
    return {
      pending: this.pending.size,
      droppedByBackpressure: this.droppedByBackpressure,
      totalSlices: this.totalSlices,
    };
  }

  async flushForTest(): Promise<void> {
    while (this.draining || this.pending.size > 0) {
      await this.yieldFn();
    }
  }

  dispose(): void {
    this.disposed = true;
    this.pending.clear();
  }

  private async drain(): Promise<void> {
    try {
      while (!this.disposed && this.pending.size > 0) {
        this.totalSlices += 1;
        const sliceStart = this.now();
        while (!this.disposed && this.pending.size > 0) {
          const next = this.pending.entries().next().value as
            | [string, QueuedSliceTask<T>]
            | undefined;
          if (!next) break;
          const [key, task] = next;
          this.pending.delete(key);
          if (task.revision < (this.latestRevision.get(key) ?? 0)) {
            continue;
          }
          task.run(task.payload);
          if (this.pending.size > 0 && this.now() - sliceStart >= this.budgetMs) {
            break;
          }
        }
        if (!this.disposed && this.pending.size > 0) {
          await this.yieldFn();
        }
      }
    } finally {
      this.draining = false;
      if (!this.disposed && this.pending.size > 0) {
        this.draining = true;
        void this.drain();
      }
    }
  }
}

type PendingRequest = {
  sessionKey: string;
  revision: number;
  resolve: (response: ChatPipelineResultResponse | null) => void;
};

export class ChatPipelineClient {
  private worker: WorkerLike | null = null;
  private workerInitAttempted = false;
  private workerFailed = false;
  private disposed = false;
  private nextRequestId = 1;
  private readonly sessionRevisions = new Map<string, number>();
  private readonly pending = new Map<number, PendingRequest>();
  private readonly fallbackCancelledUpTo = new Map<string, number>();
  private readonly workerFactory?: () => WorkerLike | null;
  private readonly visibleWindowLimit: number;
  private readonly yieldFn: () => Promise<void>;

  constructor(options: {
    workerFactory?: () => WorkerLike | null;
    visibleWindowLimit?: number;
    yieldFn?: () => Promise<void>;
  } = {}) {
    this.workerFactory = options.workerFactory;
    this.visibleWindowLimit = Math.max(
      1,
      Math.floor(options.visibleWindowLimit ?? DEFAULT_VISIBLE_WINDOW_LIMIT),
    );
    this.yieldFn = options.yieldFn ?? yieldToMainThread;
  }

  private ensureWorker(): WorkerLike | null {
    if (this.disposed || this.workerFailed) return null;
    if (this.worker) return this.worker;
    if (this.workerInitAttempted) return null;
    this.workerInitAttempted = true;
    try {
      let created: WorkerLike | null = null;
      if (this.workerFactory) {
        created = this.workerFactory();
      } else if (typeof Worker === "function") {
        created = new Worker(
          new URL("./chatPipeline.worker.ts", import.meta.url),
          { type: "module" },
        ) as unknown as WorkerLike;
      }
      if (!created) return null;
      created.addEventListener("message", this.handleWorkerMessage);
      created.addEventListener("error", this.handleWorkerError);
      this.worker = created;
      return created;
    } catch {
      this.workerFailed = true;
      return null;
    }
  }

  private readonly handleWorkerMessage = (event: {
    data?: ChatPipelineResponse;
  }): void => {
    const response = event.data;
    if (!response) return;
    const entry = this.pending.get(response.requestId);
    if (!entry) return;
    this.pending.delete(response.requestId);
    if (this.disposed) {
      entry.resolve(null);
      return;
    }
    const latest = this.sessionRevisions.get(entry.sessionKey) ?? 0;
    if (entry.revision < latest || response.type !== "result") {
      entry.resolve(null);
      return;
    }
    entry.resolve(response);
  };

  private readonly handleWorkerError = (): void => {
    this.workerFailed = true;
    if (this.worker) {
      try {
        this.worker.terminate();
      } catch {
        // Best-effort worker cleanup.
      }
      this.worker = null;
    }
    for (const [id, entry] of this.pending.entries()) {
      this.pending.delete(id);
      entry.resolve(null);
    }
  };

  private bumpRevision(sessionKey: string): number {
    const prev = this.sessionRevisions.get(sessionKey) ?? 0;
    const next = prev + 1;
    this.sessionRevisions.set(sessionKey, next);
    if (prev > 0) {
      this.cancelPendingUpTo(sessionKey, prev);
    }
    return next;
  }

  private cancelPendingUpTo(sessionKey: string, upToRevision: number): void {
    for (const [id, entry] of this.pending.entries()) {
      if (entry.sessionKey === sessionKey && entry.revision <= upToRevision) {
        this.pending.delete(id);
        entry.resolve(null);
      }
    }
    const cancelMsg: ChatPipelineRequest = {
      type: "cancel",
      sessionKey,
      upToRevision,
    };
    const worker = this.worker;
    if (worker) {
      try {
        worker.postMessage(cancelMsg);
      } catch {
        this.handleWorkerError();
      }
    } else {
      runBoundedFallbackRequest(cancelMsg, this.fallbackCancelledUpTo);
    }
  }

  cancelSession(sessionKey: string): void {
    const prev = this.sessionRevisions.get(sessionKey) ?? 0;
    const next = prev + 1;
    this.sessionRevisions.set(sessionKey, next);
    this.cancelPendingUpTo(sessionKey, next);
  }

  cancelAll(): void {
    for (const sessionKey of [...this.sessionRevisions.keys()]) {
      this.cancelSession(sessionKey);
    }
  }

  private dispatch(
    sessionKey: string,
    buildRequest: (requestId: number, revision: number) => ChatPipelineRequest,
  ): Promise<ChatPipelineResultResponse | null> {
    if (this.disposed) return Promise.resolve(null);
    const revision = this.bumpRevision(sessionKey);
    const requestId = this.nextRequestId;
    this.nextRequestId += 1;
    const request = buildRequest(requestId, revision);
    const worker = this.ensureWorker();

    if (worker) {
      return new Promise<ChatPipelineResultResponse | null>((resolve) => {
        this.pending.set(requestId, { sessionKey, revision, resolve });
        try {
          worker.postMessage(request);
        } catch {
          this.pending.delete(requestId);
          this.handleWorkerError();
          resolve(null);
        }
      });
    }

    // Async fallback when `Worker` is unavailable (jsdom / Node tests): yield
    // off the current call stack so callers never block synchronously, while
    // preserving identical (sessionKey, revision) cancellation semantics.
    return new Promise<ChatPipelineResultResponse | null>((resolve) => {
      this.pending.set(requestId, { sessionKey, revision, resolve });
      void this.yieldFn().then(() => {
        const entry = this.pending.get(requestId);
        if (!entry) return;
        this.pending.delete(requestId);
        if (this.disposed) {
          entry.resolve(null);
          return;
        }
        const latest = this.sessionRevisions.get(sessionKey) ?? 0;
        if (revision < latest) {
          entry.resolve(null);
          return;
        }
        const response = runBoundedFallbackRequest(request, this.fallbackCancelledUpTo);
        if (!response || response.type !== "result") {
          entry.resolve(null);
          return;
        }
        if (this.disposed || revision < (this.sessionRevisions.get(sessionKey) ?? 0)) {
          entry.resolve(null);
          return;
        }
        entry.resolve(response);
      });
    });
  }

  async prepareCacheWrite(params: {
    sessionKey: string;
    existing: readonly NexusConversationRow[];
    live: readonly NexusConversationRow[];
    mode: "replace" | "append";
    limit?: number;
    maxBytes?: number;
    visibleWindowLimit?: number;
  }): Promise<ChatPipelinePrepareWriteResult | null> {
    const res = await this.dispatch(params.sessionKey, (requestId, revision) => ({
      type: "cache_prepare_write",
      requestId,
      sessionKey: params.sessionKey,
      revision,
      existing: params.existing,
      live: params.live,
      mode: params.mode,
      limit: params.limit,
      maxBytes: params.maxBytes,
      visibleWindowLimit: params.visibleWindowLimit ?? this.visibleWindowLimit,
    }));
    if (!res || res.kind !== "cache_prepare_write") return null;
    return {
      sessionKey: res.sessionKey,
      revision: res.revision,
      rows: res.rows,
      visibleRows: res.visibleRows,
      bytes: res.bytes,
    };
  }

  async hydrateCacheRead(params: {
    sessionKey: string;
    raw: unknown;
    limit?: number;
    visibleWindowLimit?: number;
  }): Promise<ChatPipelineHydrateResult | null> {
    const res = await this.dispatch(params.sessionKey, (requestId, revision) => ({
      type: "cache_hydrate_read",
      requestId,
      sessionKey: params.sessionKey,
      revision,
      raw: params.raw,
      limit: params.limit,
      visibleWindowLimit: params.visibleWindowLimit ?? this.visibleWindowLimit,
    }));
    if (!res || res.kind !== "cache_hydrate_read") return null;
    return {
      sessionKey: res.sessionKey,
      revision: res.revision,
      rows: res.rows,
      visibleRows: res.visibleRows,
    };
  }

  async orderReconcile(params: {
    sessionKey: string;
    rows: readonly NexusConversationRow[];
    visibleWindowLimit?: number;
  }): Promise<ChatPipelineOrderResult | null> {
    const res = await this.dispatch(params.sessionKey, (requestId, revision) => ({
      type: "order_reconcile",
      requestId,
      sessionKey: params.sessionKey,
      revision,
      rows: params.rows,
      visibleWindowLimit: params.visibleWindowLimit ?? this.visibleWindowLimit,
    }));
    if (!res || res.kind !== "order_reconcile") return null;
    return {
      sessionKey: res.sessionKey,
      revision: res.revision,
      rows: res.rows,
      visibleRows: res.visibleRows,
    };
  }

  dispose(): void {
    this.disposed = true;
    for (const [id, entry] of this.pending.entries()) {
      this.pending.delete(id);
      entry.resolve(null);
    }
    if (this.worker) {
      try {
        this.worker.terminate();
      } catch {
        // Best-effort worker termination.
      }
      this.worker = null;
    }
  }
}
