/**
 * Derived local chat cache and message reconciler for Lens (T-1755).
 *
 * Keeps a bounded local cache of the last K messages (default K=50) per
 * recently opened conversation (session, thread, or DM), scoped per Gateway,
 * operator, project, and conversation key:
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
import type { NexusConversationRow } from "./chatContract";
import { orderConversationRows, sameRowOrder } from "./deliveryOrder";

export const LOCAL_CHAT_CACHE_LIMIT = 50;
export const LOCAL_CHAT_CACHE_MAX_CONVERSATIONS = 64;
export const LOCAL_CHAT_CACHE_MAX_CONVERSATION_BYTES = 512 * 1024;
export const LOCAL_CHAT_CACHE_MAX_TOTAL_BYTES = 4 * 1024 * 1024;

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
  return (url ?? "").trim().replace(/\/+$/, "");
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

/** Stable message identifier used for deduplication and reconciliation. */
export function stableRowMessageId(row: NexusConversationRow): string {
  const messageId = typeof row.messageId === "string" ? row.messageId.trim() : "";
  if (messageId) return `mid:${messageId}`;
  const occId = typeof row.occurrenceId === "string" ? row.occurrenceId.trim() : "";
  if (occId) return `occ:${occId}`;
  const nativeId = typeof row.nativeMessageId === "string" ? row.nativeMessageId.trim() : "";
  if (nativeId) return `nid:${nativeId}`;
  const key = typeof row.key === "string" ? row.key.trim() : "";
  if (key) return `key:${key}`;
  return `ts:${row.when}:${row.author}:${row.body}`;
}

function sameCachedRow(a: NexusConversationRow, b: NexusConversationRow): boolean {
  if (a === b) return true;
  if (
    a.key !== b.key ||
    a.author !== b.author ||
    a.authorKind !== b.authorKind ||
    a.sessionId !== b.sessionId ||
    a.mine !== b.mine ||
    a.body !== b.body ||
    a.when !== b.when ||
    (a.summary ?? null) !== (b.summary ?? null) ||
    (a.messageId ?? null) !== (b.messageId ?? null) ||
    (a.occurrenceId ?? null) !== (b.occurrenceId ?? null) ||
    (a.nativeMessageId ?? null) !== (b.nativeMessageId ?? null) ||
    (a.nativeTurnId ?? null) !== (b.nativeTurnId ?? null) ||
    (a.clientMessageId ?? null) !== (b.clientMessageId ?? null) ||
    (a.rowSource ?? null) !== (b.rowSource ?? null) ||
    (a.channel ?? null) !== (b.channel ?? null) ||
    !sameRowOrder(a.order, b.order) ||
    !sameRowOrder(a.pactOrder, b.pactOrder)
  ) {
    return false;
  }
  if (Boolean(a.tool) !== Boolean(b.tool)) return false;
  if (a.tool && b.tool) {
    if (
      a.tool.id !== b.tool.id ||
      a.tool.name !== b.tool.name ||
      a.tool.status !== b.tool.status ||
      a.tool.args !== b.tool.args ||
      a.tool.result !== b.tool.result
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Reconcile cached conversation rows with authoritative live Gateway rows by
 * stable message id:
 * - Zero duplicates
 * - Preserves authoritative Gateway order (no reordering)
 * - Applies edits/corrections from live rows
 * - Removes messages deleted upstream (when mode === "replace")
 * - Reuses unchanged row object identities to prevent unnecessary redraws
 */
export function reconcileCachedConversationRows(
  cached: readonly NexusConversationRow[],
  live: readonly NexusConversationRow[],
  options: { mode?: "replace" | "append"; limit?: number } = {},
): readonly NexusConversationRow[] {
  const mode = options.mode ?? "replace";
  const byIdCached = new Map<string, NexusConversationRow>();
  for (const row of cached) {
    const id = stableRowMessageId(row);
    if (!byIdCached.has(id)) byIdCached.set(id, row);
  }

  // Deduplicate incoming live rows while preserving authoritative order
  // (latest occurrence of a repeated id wins in place).
  const liveDeduped: NexusConversationRow[] = [];
  const liveIndex = new Map<string, number>();
  for (const row of live) {
    const id = stableRowMessageId(row);
    const prevIdx = liveIndex.get(id);
    if (prevIdx === undefined) {
      liveIndex.set(id, liveDeduped.length);
      liveDeduped.push(row);
    } else {
      liveDeduped[prevIdx] = row;
    }
  }

  let reconciled: NexusConversationRow[];
  if (mode === "replace") {
    reconciled = liveDeduped.map((row) => {
      const existing = byIdCached.get(stableRowMessageId(row));
      return existing && sameCachedRow(existing, row) ? existing : row;
    });
  } else {
    const merged: NexusConversationRow[] = [];
    const mergedIndex = new Map<string, number>();
    for (const row of cached) {
      const id = stableRowMessageId(row);
      if (mergedIndex.has(id)) continue;
      mergedIndex.set(id, merged.length);
      merged.push(row);
    }
    for (const row of liveDeduped) {
      const id = stableRowMessageId(row);
      const idx = mergedIndex.get(id);
      if (idx === undefined) {
        mergedIndex.set(id, merged.length);
        merged.push(row);
      } else {
        merged[idx] = sameCachedRow(merged[idx]!, row) ? merged[idx]! : row;
      }
    }
    reconciled = merged;
  }

  reconciled = orderConversationRows(reconciled);

  if (options.limit !== undefined && options.limit > 0 && reconciled.length > options.limit) {
    reconciled = reconciled.slice(-options.limit);
  }
  if (
    reconciled.length === cached.length &&
    reconciled.every((row, index) => row === cached[index])
  ) {
    return cached;
  }
  return reconciled;
}

/** Serialize one row down to disposable display-only fields safe for local storage. */
export function sanitizeRowForLocalCache(row: NexusConversationRow): NexusConversationRow | null {
  if (!row || typeof row !== "object") return null;
  // Never persist optimistic/sending/failed local send placeholders or raw evidence blobs.
  if (row.deliveryStatus || row.outgoingStatus || row.evidence) return null;
  if (typeof row.key !== "string" || !row.key.trim()) return null;
  if (typeof row.author !== "string" || typeof row.body !== "string") return null;
  const clean: NexusConversationRow = {
    key: row.key,
    rowSource: row.rowSource ?? "cache",
    ...(row.order ? { order: row.order } : {}),
    ...(row.pactOrder ? { pactOrder: row.pactOrder } : {}),
    author: row.author,
    authorKind: typeof row.authorKind === "string" ? row.authorKind : (row.mine ? "human" : "agent"),
    sessionId: typeof row.sessionId === "string" ? row.sessionId : null,
    mine: Boolean(row.mine),
    body: row.body,
    when: Number.isFinite(row.when) ? row.when : 0,
    ...(typeof row.summary === "string" ? { summary: row.summary } : {}),
    ...(typeof row.messageId === "string" && row.messageId.trim() ? { messageId: row.messageId.trim() } : {}),
    ...(typeof row.clientMessageId === "string" && row.clientMessageId.trim()
      ? { clientMessageId: row.clientMessageId.trim() }
      : {}),
    ...(typeof row.occurrenceId === "string" && row.occurrenceId.trim()
      ? { occurrenceId: row.occurrenceId.trim() }
      : {}),
    ...(typeof row.nativeMessageId === "string" && row.nativeMessageId.trim()
      ? { nativeMessageId: row.nativeMessageId.trim() }
      : {}),
    ...(typeof row.nativeTurnId === "string" && row.nativeTurnId.trim()
      ? { nativeTurnId: row.nativeTurnId.trim() }
      : {}),
    ...(row.channel === "reasoning" || row.channel === "command" ? { channel: row.channel } : {}),
    ...(row.tool && typeof row.tool === "object"
      ? {
          tool: {
            id: String(row.tool.id ?? ""),
            name: String(row.tool.name ?? ""),
            status: String(row.tool.status ?? ""),
            args: String(row.tool.args ?? ""),
            result: String(row.tool.result ?? ""),
          },
        }
      : {}),
    ...(row.slashCommand ? { slashCommand: row.slashCommand } : {}),
    ...(row.markdownSettled === true ? { markdownSettled: true } : {}),
  };
  return clean;
}

/** Keep at most K newest display-only rows fitting within the per-conversation byte budget. */
export function trimRowsForLocalCache(
  rows: readonly NexusConversationRow[],
  options: { limit?: number; maxBytes?: number } = {},
): { rows: NexusConversationRow[]; bytes: number } {
  const limit = Math.max(1, options.limit ?? LOCAL_CHAT_CACHE_LIMIT);
  const maxBytes = Math.max(1024, options.maxBytes ?? LOCAL_CHAT_CACHE_MAX_CONVERSATION_BYTES);
  const sanitized: NexusConversationRow[] = [];
  const seen = new Map<string, number>();
  for (const row of rows) {
    const clean = sanitizeRowForLocalCache(row);
    if (!clean) continue;
    const id = stableRowMessageId(clean);
    const existing = seen.get(id);
    if (existing === undefined) {
      seen.set(id, sanitized.length);
      sanitized.push(clean);
    } else {
      sanitized[existing] = clean;
    }
  }
  const tail = sanitized.slice(-limit);
  const fullJson = JSON.stringify(tail);
  if (fullJson.length <= maxBytes) {
    return { rows: tail, bytes: fullJson.length };
  }
  let lo = 0;
  let hi = tail.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (JSON.stringify(tail.slice(mid)).length <= maxBytes) hi = mid;
    else lo = mid + 1;
  }
  const fitted = tail.slice(lo);
  const fittedBytes = JSON.stringify(fitted).length;
  if (fittedBytes > maxBytes) {
    return { rows: [], bytes: 2 };
  }
  return { rows: fitted, bytes: fittedBytes };
}

function hydrateCachedRows(raw: unknown): NexusConversationRow[] {
  if (!Array.isArray(raw)) return [];
  const out: NexusConversationRow[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const clean = sanitizeRowForLocalCache(item as NexusConversationRow);
    if (clean) out.push(clean);
  }
  return out;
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

export class LocalChatCache {
  private readonly memory = new Map<string, MemoryBucket>();
  private totalBytes = 0;
  private readonly inflightReads = new Map<string, Promise<LocalChatCacheEntry | null>>();
  private readonly pendingWrites = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly trackedPhoneKeys = new Set<string>();
  private readonly listeners = new Set<() => void>();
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
    } = {},
  ) {}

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
   * desktop). Never contacts the Gateway.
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
          const entry = this.parseWireRecord(stored, gatewayUrl, viewer);
          if (!entry) return null;
          this.putMemory(entry);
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
        const entry = this.parseWireRecord(wire, gatewayUrl, viewer ?? undefined);
        if (!entry) return null;
        this.putMemory(entry);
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

  private parseWireRecord(
    wire: WireChatCacheRecord,
    expectedGateway: string,
    expectedViewer?: LocalChatCacheViewer,
  ): LocalChatCacheEntry | null {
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
    const messages = hydrateCachedRows(wire.messages).slice(-this.limit);
    if (messages.length === 0) return null;
    const kind = wire.kind === "session" || wire.kind === "thread" || wire.kind === "dm"
      ? wire.kind
      : null;
    if (!kind || typeof wire.conversationKey !== "string" || !wire.conversationKey) return null;
    return {
      cached: true,
      kind,
      conversationKey: wire.conversationKey,
      target: typeof wire.target === "string" ? wire.target : "",
      agentId: typeof wire.agentId === "string" ? wire.agentId : null,
      sessionId: typeof wire.sessionId === "string" ? wire.sessionId : null,
      updatedAt: Number.isFinite(wire.updatedAt) ? Number(wire.updatedAt) : Date.now(),
      viewer: normalizedViewer,
      messages,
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
    const bytes = precomputedBytes ?? JSON.stringify(entry.messages).length;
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

  /**
   * Persist the newest K authoritative messages for a conversation in both the
   * in-memory LRU and durable local cache (Lens data home on desktop, encrypted
   * IndexedDB on phone). Empty authoritative lists remove stale cached rows.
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
    const existing = this.peek(normalizedViewer, scope);
    const merged = reconcileCachedConversationRows(
      existing?.messages ?? [],
      rows,
      { mode, limit: this.limit },
    );
    const { rows: trimmed, bytes } = trimRowsForLocalCache(merged, {
      limit: this.limit,
      maxBytes: this.maxConversationBytes,
    });
    const memKey = this.memoryKey(sig, scope.mode, convKey);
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
        kind: scope.mode,
        conversationKey: convKey,
        target: scope.target,
        agentId: scope.agentId ?? null,
        sessionId: scope.sessionId ?? null,
        updatedAt: Date.now(),
        viewer: normalizedViewer,
        messages: trimmed,
      };
      this.putMemory(entry, bytes);
    }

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
    if (options.immediate || this.writeDebounceMs === 0) {
      persist();
    } else {
      this.pendingWrites.set(memKey, setTimeout(persist, this.writeDebounceMs));
    }
  }

  /** Clear in-memory cached conversations (e.g., on viewer switch). */
  clearMemory(): void {
    for (const timer of this.pendingWrites.values()) clearTimeout(timer);
    this.pendingWrites.clear();
    this.inflightReads.clear();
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
    this.listeners.clear();
  }
}
