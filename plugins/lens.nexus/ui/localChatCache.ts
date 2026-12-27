/**
 * Derived local chat cache and message reconciler for Lens.
 *
 * Keeps a bounded paint-only local cache of the last K messages (default K=50)
 * per recently opened conversation (session, thread, or DM), scoped per
 * Gateway, operator, project, and conversation key:
 * - Stores ONLY paint-only fields (ids, order keys, text, one-line tool
 *   summaries) — NEVER full tool arguments or results (loaded on demand).
 * - Heavy work (cache read hydration, reconciliation, ordering, paint-only
 *   projection, single-pass JSON serialization) runs OFF the renderer main
 *   thread in the dedicated chat pipeline Web Worker with `(sessionKey,
 *   revision)` fencing and cancellation.
 * - Main-thread memory commits run through `YieldedSliceQueue` (~6 ms slices)
 *   with latest-revision coalescing and backpressure.
 * - Desktop persists in Lens's own data home (`chat-cache.sqlite3`) via
 *   `chat_cache_read` / `chat_cache_write` / `chat_cache_clear` (never
 *   contacting the Gateway on read).
 * - Phone persists in the encrypted browser `phoneCache` (IndexedDB), which
 *   stays readable in-memory even while the mobile WebSocket is reconnecting
 *   across a Gateway restart.
 * - Strictly derived, rebuildable, and safe to clear; never a second source
 *   of truth and never injects PACT cursors or queue authority.
 */

import { phoneCacheActive, phoneRead, phoneWrite } from "@/lib/phoneCache";
import { isBridgeOnlyAuthority } from "./bridgeAgents";
import type { NexusConversationRow } from "./chatContract";
import {
  LOCAL_CHAT_CACHE_LIMIT,
  LOCAL_CHAT_CACHE_MAX_BODY_CHARS,
  LOCAL_CHAT_CACHE_MAX_CONVERSATION_BYTES,
  LOCAL_CHAT_CACHE_MAX_CONVERSATIONS,
  LOCAL_CHAT_CACHE_MAX_TOOL_SUMMARY_CHARS,
  LOCAL_CHAT_CACHE_MAX_TOTAL_BYTES,
  estimateRowsByteSize,
  extractOneLineToolSummary,
  projectToolForLocalCache,
  reconcileCachedConversationRows,
  sanitizeRowForLocalCache,
  stableRowMessageId,
  trimRowsForLocalCache,
} from "./chatCacheProjection";
import { ChatPipelineClient, YieldedSliceQueue } from "./chatPipelineClient";

export {
  LOCAL_CHAT_CACHE_LIMIT,
  LOCAL_CHAT_CACHE_MAX_BODY_CHARS,
  LOCAL_CHAT_CACHE_MAX_CONVERSATION_BYTES,
  LOCAL_CHAT_CACHE_MAX_CONVERSATIONS,
  LOCAL_CHAT_CACHE_MAX_TOOL_SUMMARY_CHARS,
  LOCAL_CHAT_CACHE_MAX_TOTAL_BYTES,
  extractOneLineToolSummary,
  projectToolForLocalCache,
  reconcileCachedConversationRows,
  sanitizeRowForLocalCache,
  stableRowMessageId,
  trimRowsForLocalCache,
};

export type LocalChatCacheMode = "session" | "thread" | "dm";

export type LocalChatCacheViewer = {
  gatewayUrl: string;
  localOperatorName: string;
  localOperatorProject: string;
};

export type LocalChatCacheScope = {
  mode: LocalChatCacheMode;
  target: string;
  agentId?: string | null;
  sessionId?: string | null;
  node?: string | null;
};

export type LocalChatCacheEntry = {
  readonly cached: true;
  readonly kind: LocalChatCacheMode;
  readonly conversationKey: string;
  readonly target: string;
  readonly agentId?: string | null;
  readonly sessionId?: string | null;
  readonly updatedAt: number;
  readonly viewer: LocalChatCacheViewer;
  readonly messages: readonly NexusConversationRow[];
};

export type LocalChatCacheBackend = {
  invoke<T = unknown>(
    command: string,
    args?: Record<string, unknown>,
    options?: { read?: boolean },
  ): Promise<T>;
};

export function normalizeLocalCacheGateway(url: string | null | undefined): string {
  const trimmed = (url ?? "").trim().replace(/\/+$/, "");
  if (isBridgeOnlyAuthority(trimmed)) return "";
  return trimmed;
}

export function localChatViewerSignature(viewer: LocalChatCacheViewer | null | undefined): string | null {
  if (!viewer) return null;
  const gatewayUrl = normalizeLocalCacheGateway(viewer.gatewayUrl);
  const operator = viewer.localOperatorName.trim();
  const project = viewer.localOperatorProject.trim();
  if (!gatewayUrl || !operator || !project) return null;
  return JSON.stringify([gatewayUrl, operator, project]);
}

export function conversationCacheKey(scope: LocalChatCacheScope): string {
  const target = scope.target.trim();
  if (scope.mode === "session") {
    const agentId = (scope.agentId ?? "").trim();
    const sessionId = (scope.sessionId ?? "").trim();
    const node = (scope.node ?? "").trim().toLowerCase();
    if (agentId && sessionId) {
      return node ? `session:${node}:${agentId}:${sessionId}` : `session:${agentId}:${sessionId}`;
    }
    return `session:target:${target}`;
  }
  if (scope.mode === "dm") {
    const agentId = (scope.agentId ?? "").trim();
    return agentId ? `dm:${target}:${agentId}` : `dm:${target}`;
  }
  return `thread:${target}`;
}

function phoneStorageKey(viewer: LocalChatCacheViewer, mode: LocalChatCacheMode, conversationKey: string): string {
  const origin = typeof window !== "undefined" && window.location ? window.location.origin : "local";
  return JSON.stringify([
    "chat-cache-v1",
    origin,
    normalizeLocalCacheGateway(viewer.gatewayUrl),
    viewer.localOperatorName.trim(),
    viewer.localOperatorProject.trim(),
    mode,
    conversationKey,
  ]);
}

type WireChatCacheRecord = {
  cached?: boolean;
  kind?: LocalChatCacheMode;
  conversationKey?: string;
  target?: string;
  agentId?: string | null;
  sessionId?: string | null;
  updatedAt?: number;
  viewer?: LocalChatCacheViewer;
  messages?: unknown;
};

type MemoryBucket = {
  entry: LocalChatCacheEntry;
  bytes: number;
};

type QueuedWriteJob = {
  viewerSig: string;
  viewer: LocalChatCacheViewer;
  scope: LocalChatCacheScope;
  convKey: string;
  rows: readonly NexusConversationRow[];
  mode: "replace" | "append";
  revision: number;
};

export class LocalChatCache {
  private readonly memory = new Map<string, MemoryBucket>();
  private totalBytes = 0;
  private readonly inflightReads = new Map<string, Promise<LocalChatCacheEntry | null>>();
  private readonly pendingWrites = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly queuedWriteJobs = new Map<string, QueuedWriteJob>();
  private readonly inflightWriteJobs = new Set<string>();
  private readonly writeRevisions = new Map<string, number>();
  private readonly trackedPhoneKeys = new Set<string>();
  private readonly listeners = new Set<() => void>();
  private readonly pipeline: ChatPipelineClient;
  private readonly ownsPipeline: boolean;
  private readonly commitQueue: YieldedSliceQueue<() => void>;
  private revision = 0;
  private activeViewerSig: string | null = null;
  private disposed = false;

  constructor(
    private readonly backend: LocalChatCacheBackend | null | undefined,
    private readonly options: {
      limit?: number;
      maxConversations?: number;
      maxConversationBytes?: number;
      maxTotalBytes?: number;
      writeDebounceMs?: number;
      pipeline?: ChatPipelineClient;
    } = {},
  ) {
    if (options.pipeline) {
      this.pipeline = options.pipeline;
      this.ownsPipeline = false;
    } else {
      this.pipeline = new ChatPipelineClient({
        visibleWindowLimit: Math.max(1, options.limit ?? LOCAL_CHAT_CACHE_LIMIT),
      });
      this.ownsPipeline = true;
    }
    this.commitQueue = new YieldedSliceQueue<() => void>();
  }

  private get limit(): number {
    return Math.max(1, this.options.limit ?? LOCAL_CHAT_CACHE_LIMIT);
  }

  private get maxConversations(): number {
    return Math.max(1, this.options.maxConversations ?? LOCAL_CHAT_CACHE_MAX_CONVERSATIONS);
  }

  private get maxConversationBytes(): number {
    return Math.max(1024, this.options.maxConversationBytes ?? LOCAL_CHAT_CACHE_MAX_CONVERSATION_BYTES);
  }

  private get maxTotalBytes(): number {
    return Math.max(this.maxConversationBytes, this.options.maxTotalBytes ?? LOCAL_CHAT_CACHE_MAX_TOTAL_BYTES);
  }

  private get writeDebounceMs(): number {
    return Math.max(0, this.options.writeDebounceMs ?? 120);
  }

  private memoryKey(viewerSig: string, mode: LocalChatCacheMode, conversationKey: string): string {
    return `${viewerSig}\0${mode}\0${conversationKey}`;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getVersion = (): number => this.revision;

  private emit(): void {
    this.revision += 1;
    for (const listener of [...this.listeners]) listener();
  }

  /** Clear in-memory cached conversations when switching to a different proved viewer. */
  syncActiveViewer(viewer: LocalChatCacheViewer | null | undefined): void {
    const nextSig = localChatViewerSignature(viewer);
    if (!nextSig) return;
    if (this.activeViewerSig !== null && this.activeViewerSig !== nextSig) {
      this.clearMemory();
    }
    this.activeViewerSig = nextSig;
  }

  /** Synchronous 0 ms read of cached messages held in memory for this exact viewer. */
  peek(
    viewer: LocalChatCacheViewer | null | undefined,
    scope: LocalChatCacheScope,
  ): LocalChatCacheEntry | null {
    const sig = localChatViewerSignature(viewer);
    if (!sig) return null;
    const convKey = conversationCacheKey(scope);
    const key = this.memoryKey(sig, scope.mode, convKey);
    const bucket = this.memory.get(key);
    if (!bucket) return null;
    // Touch LRU order.
    this.memory.delete(key);
    this.memory.set(key, bucket);
    return bucket.entry;
  }

  /**
   * Cold-boot peek before the first status identifies the viewer: returns a
   * cached entry only when this exact Gateway URL has a single unambiguous
   * viewer in memory and no active viewer has been established yet.
   */
  peekCold(
    gatewayUrl: string | null | undefined,
    scope: LocalChatCacheScope,
  ): LocalChatCacheEntry | null {
    if (this.activeViewerSig !== null) return null;
    const normalizedGw = normalizeLocalCacheGateway(gatewayUrl);
    if (!normalizedGw) return null;
    const convKey = conversationCacheKey(scope);
    const viewerSigs = new Set<string>();
    let match: LocalChatCacheEntry | null = null;
    for (const bucket of this.memory.values()) {
      const entry = bucket.entry;
      if (normalizeLocalCacheGateway(entry.viewer.gatewayUrl) !== normalizedGw) continue;
      const sig = localChatViewerSignature(entry.viewer);
      if (sig) viewerSigs.add(sig);
      if (viewerSigs.size > 1) return null;
      if (entry.kind === scope.mode && entry.conversationKey === convKey) {
        match = entry;
      }
    }
    return match;
  }

  /**
   * Read the derived local cache for one conversation (in-memory first, then
   * phone encrypted IndexedDB on mobile or Lens's `chat-cache.sqlite3` on
   * desktop). Parsing, sanitization, and ordering run off the main thread in
   * the chat pipeline worker. Never contacts the Gateway.
   */
  async read(
    viewer: LocalChatCacheViewer | null | undefined,
    scope: LocalChatCacheScope,
    options: { coldGatewayUrl?: string | null } = {},
  ): Promise<LocalChatCacheEntry | null> {
    if (this.disposed) return null;
    const sig = localChatViewerSignature(viewer);
    const convKey = conversationCacheKey(scope);
    if (sig) {
      const mem = this.peek(viewer, scope);
      if (mem) return mem;
    }
    const gatewayUrl = normalizeLocalCacheGateway(viewer?.gatewayUrl ?? options.coldGatewayUrl);
    if (!gatewayUrl) return null;

    const readKey = `${sig ?? `cold:${gatewayUrl}`}\0${scope.mode}\0${convKey}`;
    const existing = this.inflightReads.get(readKey);
    if (existing) return existing;

    let pending: Promise<LocalChatCacheEntry | null> | null = null;
    pending = (async (): Promise<LocalChatCacheEntry | null> => {
      try {
        if (phoneCacheActive()) {
          if (!viewer || !sig) return null;
          const stored = await phoneRead<WireChatCacheRecord>(
            phoneStorageKey(viewer, scope.mode, convKey),
          );
          if (this.disposed || !stored) return null;
          const entry = await this.parseWireRecordAsync(readKey, stored, gatewayUrl, viewer);
          if (!entry) return null;
          this.putMemory(entry, estimateRowsByteSize(entry.messages));
          return entry;
        }
        if (!this.backend) return null;
        const wire = await this.backend.invoke<WireChatCacheRecord | null>(
          "chat_cache_read",
          {
            expectedGatewayUrl: gatewayUrl,
            kind: scope.mode,
            conversationKey: convKey,
            limit: this.limit,
            ...(viewer?.localOperatorName?.trim()
              ? { expectedOperatorName: viewer.localOperatorName.trim() }
              : {}),
            ...(viewer?.localOperatorProject?.trim()
              ? { expectedOperatorProject: viewer.localOperatorProject.trim() }
              : {}),
          },
          { read: true },
        );
        if (this.disposed || !wire) return null;
        const entry = await this.parseWireRecordAsync(readKey, wire, gatewayUrl, viewer ?? undefined);
        if (!entry) return null;
        this.putMemory(entry, estimateRowsByteSize(entry.messages));
        return entry;
      } catch {
        // Derived cache failures never disturb live chat.
        return null;
      } finally {
        if (this.inflightReads.get(readKey) === pending) {
          this.inflightReads.delete(readKey);
        }
      }
    })();

    this.inflightReads.set(readKey, pending);
    return pending;
  }

  private async parseWireRecordAsync(
    readKey: string,
    wire: WireChatCacheRecord,
    expectedGateway: string,
    expectedViewer?: LocalChatCacheViewer,
  ): Promise<LocalChatCacheEntry | null> {
    const wireViewer = wire.viewer;
    if (
      !wireViewer ||
      normalizeLocalCacheGateway(wireViewer.gatewayUrl) !== expectedGateway ||
      typeof wireViewer.localOperatorName !== "string" ||
      !wireViewer.localOperatorName.trim() ||
      typeof wireViewer.localOperatorProject !== "string" ||
      !wireViewer.localOperatorProject.trim()
    ) {
      return null;
    }
    const normalizedViewer: LocalChatCacheViewer = {
      gatewayUrl: expectedGateway,
      localOperatorName: wireViewer.localOperatorName.trim(),
      localOperatorProject: wireViewer.localOperatorProject.trim(),
    };
    if (expectedViewer) {
      if (localChatViewerSignature(normalizedViewer) !== localChatViewerSignature(expectedViewer)) {
        return null;
      }
    } else if (
      this.activeViewerSig !== null &&
      localChatViewerSignature(normalizedViewer) !== this.activeViewerSig
    ) {
      return null;
    }
    const kind = wire.kind === "session" || wire.kind === "thread" || wire.kind === "dm"
      ? wire.kind
      : null;
    if (!kind || typeof wire.conversationKey !== "string" || !wire.conversationKey) return null;

    const hydrated = await this.pipeline.hydrateCacheRead({
      sessionKey: `read:${readKey}`,
      raw: wire.messages,
      limit: this.limit,
      visibleWindowLimit: this.limit,
    });
    if (this.disposed || !hydrated || hydrated.rows.length === 0) return null;
    if (
      this.activeViewerSig !== null &&
      localChatViewerSignature(normalizedViewer) !== this.activeViewerSig
    ) {
      return null;
    }
    return {
      cached: true,
      kind,
      conversationKey: wire.conversationKey,
      target: typeof wire.target === "string" ? wire.target : "",
      agentId: typeof wire.agentId === "string" ? wire.agentId : null,
      sessionId: typeof wire.sessionId === "string" ? wire.sessionId : null,
      updatedAt: Number.isFinite(wire.updatedAt) ? Number(wire.updatedAt) : Date.now(),
      viewer: normalizedViewer,
      messages: hydrated.visibleRows,
    };
  }

  private putMemory(entry: LocalChatCacheEntry, precomputedBytes?: number): void {
    const sig = localChatViewerSignature(entry.viewer);
    if (!sig) return;
    if (this.activeViewerSig !== null && this.activeViewerSig !== sig) return;
    const key = this.memoryKey(sig, entry.kind, entry.conversationKey);
    const prev = this.memory.get(key);
    if (prev) {
      this.totalBytes = Math.max(0, this.totalBytes - prev.bytes);
      this.memory.delete(key);
    }
    const bytes = precomputedBytes ?? estimateRowsByteSize(entry.messages);
    this.memory.set(key, { entry, bytes });
    this.totalBytes += bytes;
    this.evictMemory();
    this.emit();
  }

  private evictMemory(): void {
    while (
      this.memory.size > this.maxConversations ||
      (this.memory.size > 1 && this.totalBytes > this.maxTotalBytes)
    ) {
      const oldestKey = this.memory.keys().next().value;
      if (oldestKey === undefined) break;
      const bucket = this.memory.get(oldestKey);
      this.memory.delete(oldestKey);
      if (bucket) this.totalBytes = Math.max(0, this.totalBytes - bucket.bytes);
    }
  }

  private schedulePersist(
    memKey: string,
    sig: string,
    normalizedViewer: LocalChatCacheViewer,
    scope: LocalChatCacheScope,
    convKey: string,
    trimmed: readonly NexusConversationRow[],
    immediate: boolean,
  ): void {
    const persist = () => {
      this.pendingWrites.delete(memKey);
      if (this.disposed) return;
      if (this.activeViewerSig !== null && this.activeViewerSig !== sig) return;
      if (phoneCacheActive()) {
        const pKey = phoneStorageKey(normalizedViewer, scope.mode, convKey);
        if (trimmed.length === 0) {
          this.trackedPhoneKeys.delete(pKey);
          void phoneWrite(pKey, undefined).catch(() => {});
          return;
        }
        this.trackedPhoneKeys.add(pKey);
        const record: WireChatCacheRecord = {
          cached: true,
          kind: scope.mode,
          conversationKey: convKey,
          target: scope.target,
          agentId: scope.agentId ?? null,
          sessionId: scope.sessionId ?? null,
          updatedAt: Date.now(),
          viewer: normalizedViewer,
          messages: trimmed,
        };
        void phoneWrite(pKey, record).catch(() => {});
        return;
      }
      if (!this.backend) return;
      if (trimmed.length === 0) {
        void this.backend
          .invoke("chat_cache_clear", {
            expectedGatewayUrl: normalizedViewer.gatewayUrl,
            kind: scope.mode,
            conversationKey: convKey,
          })
          .catch(() => {});
        return;
      }
      void this.backend
        .invoke("chat_cache_write", {
          expectedGatewayUrl: normalizedViewer.gatewayUrl,
          kind: scope.mode,
          conversationKey: convKey,
          target: scope.target,
          messages: trimmed,
          mode: "replace",
          ...(scope.agentId ? { agentId: scope.agentId } : {}),
          ...(scope.sessionId ? { sessionId: scope.sessionId } : {}),
          limit: this.limit,
        })
        .catch(() => {});
    };

    const existingTimer = this.pendingWrites.get(memKey);
    if (existingTimer !== undefined) clearTimeout(existingTimer);
    if (immediate || this.writeDebounceMs === 0) {
      persist();
    } else {
      this.pendingWrites.set(memKey, setTimeout(persist, this.writeDebounceMs));
    }
  }

  private applyPreparedWrite(
    memKey: string,
    job: QueuedWriteJob,
    trimmed: readonly NexusConversationRow[],
    bytes: number,
    immediate: boolean,
  ): void {
    if (this.disposed) return;
    if (this.activeViewerSig !== null && this.activeViewerSig !== job.viewerSig) return;
    const latestRev = this.writeRevisions.get(memKey) ?? 0;
    if (job.revision < latestRev) return;

    if (trimmed.length === 0) {
      const prev = this.memory.get(memKey);
      if (prev) {
        this.totalBytes = Math.max(0, this.totalBytes - prev.bytes);
        this.memory.delete(memKey);
        this.emit();
      }
    } else {
      const entry: LocalChatCacheEntry = {
        cached: true,
        kind: job.scope.mode,
        conversationKey: job.convKey,
        target: job.scope.target,
        agentId: job.scope.agentId ?? null,
        sessionId: job.scope.sessionId ?? null,
        updatedAt: Date.now(),
        viewer: job.viewer,
        messages: trimmed,
      };
      this.putMemory(entry, bytes);
    }

    this.schedulePersist(
      memKey,
      job.viewerSig,
      job.viewer,
      job.scope,
      job.convKey,
      trimmed,
      immediate,
    );
  }

  private flushAsyncWriteJob(memKey: string): void {
    if (this.disposed || this.inflightWriteJobs.has(memKey)) return;
    const job = this.queuedWriteJobs.get(memKey);
    if (!job) return;
    this.queuedWriteJobs.delete(memKey);
    this.inflightWriteJobs.add(memKey);

    const existing = this.memory.get(memKey)?.entry.messages ?? [];
    // Bound and shallow-strip heavy tool args/results BEFORE worker.postMessage
    // so structured cloning never copies megabytes of raw tool output on the
    // renderer main thread.
    const tailSlice =
      job.rows.length > this.limit * 2
        ? job.rows.slice(-this.limit * 2)
        : job.rows;
    const transferRows = tailSlice.map((row) => {
      const needsBodyTrim =
        typeof row.body === "string" && row.body.length > LOCAL_CHAT_CACHE_MAX_BODY_CHARS;
      if (!row.tool && !needsBodyTrim) return row;
      return {
        ...row,
        ...(needsBodyTrim
          ? { body: `${row.body.slice(0, LOCAL_CHAT_CACHE_MAX_BODY_CHARS - 1)}…` }
          : {}),
        ...(row.tool ? { tool: projectToolForLocalCache(row.tool) } : {}),
      };
    });
    void this.pipeline
      .prepareCacheWrite({
        sessionKey: `write:${memKey}`,
        existing,
        live: transferRows,
        mode: job.mode,
        limit: this.limit,
        maxBytes: this.maxConversationBytes,
        visibleWindowLimit: this.limit,
      })
      .then((prepared) => {
        if (!prepared || this.disposed) return;
        const latestRev = this.writeRevisions.get(memKey) ?? 0;
        if (job.revision < latestRev) return;
        this.commitQueue.enqueue(memKey, job.revision, () => {
          this.applyPreparedWrite(memKey, job, prepared.visibleRows, prepared.bytes, false);
        }, (commit) => {
          commit();
        });
      })
      .catch(() => {
        // Derived cache write failures never disturb live chat.
      })
      .finally(() => {
        this.inflightWriteJobs.delete(memKey);
        if (!this.disposed && this.queuedWriteJobs.has(memKey)) {
          this.flushAsyncWriteJob(memKey);
        }
      });
  }

  /**
   * Persist the newest K authoritative paint-only messages for a conversation
   * in both the in-memory LRU and durable local cache.
   *
   * Standard calls run reconciliation, ordering, paint-only projection, and
   * single-pass JSON serialization OFF the renderer main thread in the chat
   * pipeline worker, coalescing burst updates per conversation.
   */
  write(
    viewer: LocalChatCacheViewer | null | undefined,
    scope: LocalChatCacheScope,
    rows: readonly NexusConversationRow[],
    options: { mode?: "replace" | "append"; immediate?: boolean } = {},
  ): void {
    if (this.disposed) return;
    const sig = localChatViewerSignature(viewer);
    if (!viewer || !sig) return;
    this.syncActiveViewer(viewer);
    const normalizedViewer: LocalChatCacheViewer = {
      gatewayUrl: normalizeLocalCacheGateway(viewer.gatewayUrl),
      localOperatorName: viewer.localOperatorName.trim(),
      localOperatorProject: viewer.localOperatorProject.trim(),
    };
    const convKey = conversationCacheKey(scope);
    const mode = options.mode ?? "replace";
    const memKey = this.memoryKey(sig, scope.mode, convKey);
    const nextRev = (this.writeRevisions.get(memKey) ?? 0) + 1;
    this.writeRevisions.set(memKey, nextRev);

    if (options.immediate) {
      // Explicit immediate write (used by deterministic cache unit tests):
      // cancel superseded async work and apply a strictly bounded O(limit),
      // zero-JSON tail projection directly so the main thread never runs
      // unbounded reconciliation, ordering, or JSON serialization.
      this.queuedWriteJobs.delete(memKey);
      this.pipeline.cancelSession(`write:${memKey}`);
      this.commitQueue.cancel(memKey);
      const boundedLive =
        rows.length > this.limit * 2 ? rows.slice(-this.limit * 2) : rows;
      const candidate =
        mode === "append"
          ? [
              ...(this.peek(normalizedViewer, scope)?.messages.slice(-this.limit) ?? []),
              ...boundedLive,
            ]
          : boundedLive;
      const { rows: trimmed, bytes } = trimRowsForLocalCache(candidate, {
        limit: this.limit,
        maxBytes: this.maxConversationBytes,
      });
      this.applyPreparedWrite(
        memKey,
        {
          viewerSig: sig,
          viewer: normalizedViewer,
          scope,
          convKey,
          rows: boundedLive,
          mode,
          revision: nextRev,
        },
        trimmed,
        bytes,
        true,
      );
      return;
    }

    // Async non-blocking path: record only the latest snapshot for this
    // conversation and run reconcile/order/project/stringify off the main
    // thread in the chat pipeline worker.
    const hadQueued = this.queuedWriteJobs.has(memKey);
    this.queuedWriteJobs.set(memKey, {
      viewerSig: sig,
      viewer: normalizedViewer,
      scope,
      convKey,
      rows,
      mode,
      revision: nextRev,
    });
    if (!hadQueued && !this.inflightWriteJobs.has(memKey)) {
      // Batch synchronous same-tick mutation bursts into a single worker job.
      queueMicrotask(() => {
        this.flushAsyncWriteJob(memKey);
      });
    }
  }

  /** Clear in-memory cached conversations (e.g., on viewer switch). */
  clearMemory(): void {
    for (const timer of this.pendingWrites.values()) clearTimeout(timer);
    this.pendingWrites.clear();
    this.queuedWriteJobs.clear();
    this.inflightWriteJobs.clear();
    this.writeRevisions.clear();
    this.inflightReads.clear();
    this.pipeline.cancelAll();
    const hadAny = this.memory.size > 0;
    this.memory.clear();
    this.totalBytes = 0;
    this.activeViewerSig = null;
    if (hadAny) this.emit();
  }

  /** Clear both in-memory and persistent derived chat cache (safe to clear at any time). */
  async clearAll(gatewayUrl?: string | null): Promise<void> {
    this.clearMemory();
    if (phoneCacheActive()) {
      const keys = [...this.trackedPhoneKeys];
      this.trackedPhoneKeys.clear();
      await Promise.all(keys.map((key) => phoneWrite(key, undefined).catch(() => {})));
      return;
    }
    if (!this.backend) return;
    try {
      await this.backend.invoke("chat_cache_clear", {
        ...(gatewayUrl ? { expectedGatewayUrl: normalizeLocalCacheGateway(gatewayUrl) } : {}),
      });
    } catch {
      // Best-effort clear.
    }
  }

  dispose(): void {
    this.disposed = true;
    this.clearMemory();
    this.commitQueue.dispose();
    if (this.ownsPipeline) {
      this.pipeline.dispose();
    }
    this.listeners.clear();
  }
}
