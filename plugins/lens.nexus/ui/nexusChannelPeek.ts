// Live channel peek session bridge for Nexus #channel references (T-481).
// Reads real Gateway channel history and fences reply-in-place posting to the
// exact captured Gateway, sourceEpoch, and live channel membership.
import { decodePeekMessageText } from "@/ui/features/references/chips/peekMessageContent";
import type {
  ChannelPeekLiveState,
  ChannelPeekSession,
  ReferencePeekMessage,
} from "@/ui/features/references/references";
import { parseTaskDiscussion } from "./messageThread";
import { afterChatAccepted, chatMentionControl } from "./chatMentions";
import type { NexusUi } from "./runtime";
import { membershipThread, type NexusSnapshot } from "./store";

const PEEK_TEXT = 600;
const PEEK_TEXT_EXPANDED = 4000;
const COMPACT_LIMIT = 2;
const EXPANDED_LIMIT = 8;
const CHANNEL_PEEK_CACHE_MAX = 64;
const CHANNEL_PEEK_CACHE_TTL_MS = 5 * 60_000;

type CachedChannelPeek = {
  compact?: readonly ReferencePeekMessage[];
  expanded?: readonly ReferencePeekMessage[];
  memberCount: number;
  at: number;
};

// Scoped strictly to (store instance, gatewayUrl, sourceEpoch, channelName) so
// switching Gateways, operators, or runtime sessions never reuses stale history.
let channelPeekCaches = new WeakMap<object, Map<string, CachedChannelPeek>>();

function channelPeekCacheKey(source: NexusChannelPeekSource, channelName: string): string {
  return `${source.gatewayUrl}\0${source.sourceEpoch}\0${channelName}`;
}

function readChannelPeekCache(
  store: object,
  source: NexusChannelPeekSource,
  channelName: string,
): CachedChannelPeek | null {
  const bucket = channelPeekCaches.get(store);
  if (!bucket) return null;
  const key = channelPeekCacheKey(source, channelName);
  const entry = bucket.get(key);
  if (!entry) return null;
  if (Date.now() - entry.at > CHANNEL_PEEK_CACHE_TTL_MS) {
    bucket.delete(key);
    return null;
  }
  bucket.delete(key);
  bucket.set(key, entry);
  return entry;
}

function writeChannelPeekCache(
  store: object,
  source: NexusChannelPeekSource,
  channelName: string,
  expanded: boolean,
  messages: readonly ReferencePeekMessage[],
  memberCount: number,
): void {
  let bucket = channelPeekCaches.get(store);
  if (!bucket) {
    bucket = new Map();
    channelPeekCaches.set(store, bucket);
  }
  const key = channelPeekCacheKey(source, channelName);
  const prev = bucket.get(key);
  const freshPrev = prev && Date.now() - prev.at <= CHANNEL_PEEK_CACHE_TTL_MS ? prev : undefined;
  const next: CachedChannelPeek = {
    compact: expanded ? freshPrev?.compact : messages,
    expanded: expanded ? messages : freshPrev?.expanded,
    memberCount,
    at: Date.now(),
  };
  bucket.delete(key);
  bucket.set(key, next);
  while (bucket.size > CHANNEL_PEEK_CACHE_MAX) {
    const oldest = bucket.keys().next().value;
    if (oldest === undefined) break;
    bucket.delete(oldest);
  }
}

export function resetChannelPeekCacheForTests(): void {
  channelPeekCaches = new WeakMap();
}

export type NexusChannelPeekSource = Readonly<{
  gatewayUrl: string;
  sourceEpoch: number;
}>;

export type NexusChannelPeekRuntime = {
  mentions?: typeof chatMentionControl;
  store: {
    getSnapshot(): NexusSnapshot;
    subscribe(listener: () => void): () => void;
    threadHistory?(
      name: string,
      limit?: number,
      expectedGatewayUrl?: string,
    ): Promise<readonly { messageId?: string | null; from: string; when: number; summary: string | null; body: string }[]>;
  };
  channelLanes?: {
    peek(
      gatewayUrl: string,
      target: string,
    ): { entries: readonly { from: string; when: number; summary?: string | null; body: string }[] } | null | undefined;
    subscribe(listener: () => void): () => void;
  };
  send(
    mode: "thread",
    target: string,
    body: string,
    options?: { gatewayUrl?: string },
  ): Promise<void>;
  ctx?: {
    nav: {
      openSurface(
        surfaceId: string,
        params?: Record<string, unknown>,
        options?: { title?: string; placement?: "tab" | "split"; regionAffinity?: "main" | "right" | "bottom" },
      ): unknown;
    };
  };
};

export function channelPeekRuntime(ui: NexusUi): NexusChannelPeekRuntime {
  return {
    store: ui.store,
    channelLanes: ui.channelLanes,
    ctx: ui.ctx,
    mentions: chatMentionControl,
    async send(mode, target, body, options) {
      const notify = afterChatAccepted(ui, mode, target, body);
      await ui.send(mode, target, body, options);
      await notify();
    },
  };
}

function parsePeekMessages(
  rows: readonly { from?: unknown; when?: unknown; summary?: unknown; body?: unknown }[],
  limit: number,
  options?: { preferBody?: boolean; maxChars?: number },
): readonly ReferencePeekMessage[] | null {
  if (!Array.isArray(rows)) return null;
  const preferBody = options?.preferBody === true;
  const maxChars = options?.maxChars ?? PEEK_TEXT;
  const messages: ReferencePeekMessage[] = [];
  for (const row of rows.slice(-limit)) {
    const from = row?.from;
    const bodyStr = typeof row?.body === "string" && row.body.trim() ? row.body : null;
    const summaryStr = typeof row?.summary === "string" && row.summary.trim() ? row.summary : null;
    const rawText = preferBody ? (bodyStr ?? summaryStr) : (summaryStr ?? bodyStr);
    if (typeof from !== "string" || !from.trim() || typeof rawText !== "string" || !rawText.trim()) return null;
    const discussion = parseTaskDiscussion(rawText);
    const unwrapped = discussion ? discussion.content : rawText;
    const decoded = decodePeekMessageText(unwrapped);
    if (!decoded || !decoded.trim()) continue;
    messages.push(
      Object.freeze({
        from,
        when: typeof row.when === "number" ? row.when : null,
        text: decoded.trim().slice(0, maxChars),
        decoded: true,
      }),
    );
  }
  return Object.freeze(messages);
}

export function createNexusChannelPeekSession(
  runtime: NexusChannelPeekRuntime,
  channelName: string,
  source: NexusChannelPeekSource,
): ChannelPeekSession {
  const listeners = new Set<() => void>();
  let expanded = false;
  let hasLoadedHistory = false;
  let loadedMessages: readonly ReferencePeekMessage[] = Object.freeze([]);
  let lastMemberCount: number | null = null;
  let currentSnapshot: ChannelPeekLiveState | null = null;
  let readSeq = 0;
  let refreshInFlight = false;
  let refreshPending = false;
  let lastObservedRevision: number | null = null;
  let disposed = false;
  let unsubStore: (() => void) | null = null;
  let unsubLanes: (() => void) | null = null;

  const channelRevision = (snapshot: NexusSnapshot): number =>
    snapshot.conversationRevisions?.[`thread:${channelName}`] ?? 0;

  const isSourceCurrent = (snapshot: NexusSnapshot): boolean =>
    snapshot.status?.connected === true &&
    snapshot.gatewayOffline !== true &&
    snapshot.status.gatewayUrl === source.gatewayUrl &&
    (snapshot.sourceEpoch ?? 0) === source.sourceEpoch;

  const liveThread = (snapshot: NexusSnapshot) =>
    isSourceCurrent(snapshot) ? (membershipThread(snapshot, channelName, source) ?? null) : null;

  const assertLiveChannel = (): void => {
    const snapshot = runtime.store.getSnapshot();
    if (snapshot.status?.connected !== true || snapshot.gatewayOffline === true) {
      throw new Error("Disconnected from Nexus; message was not sent.");
    }
    if (snapshot.status.gatewayUrl !== source.gatewayUrl || (snapshot.sourceEpoch ?? 0) !== source.sourceEpoch) {
      throw new Error("This channel belongs to a previous Nexus connection; message was not sent.");
    }
    if (!membershipThread(snapshot, channelName, source)) {
      throw new Error(`Channel #${channelName} is no longer available; message was not sent.`);
    }
    if (snapshot.status.writeAuthenticated !== true) {
      throw new Error("Sign in to message; message was not sent.");
    }
  };

  const notify = (): void => {
    for (const listener of listeners) listener();
  };

  const buildSnapshot = (): ChannelPeekLiveState | null => {
    if (!hasLoadedHistory) return null;
    const snapshot = runtime.store.getSnapshot();
    const thread = liveThread(snapshot);
    const members = thread && Array.isArray(thread.members) ? thread.members.length : lastMemberCount;
    if (members == null) return null;
    if (thread && Array.isArray(thread.members)) {
      lastMemberCount = thread.members.length;
    }

    const canSend = thread !== null && snapshot.status?.writeAuthenticated === true;
    const cannotSendReason = canSend
      ? null
      : snapshot.status?.connected !== true || snapshot.gatewayOffline === true
        ? "Disconnected from Nexus"
        : snapshot.status.writeAuthenticated !== true
          ? "Sign in to message"
          : "Channel is no longer available";

    const send = canSend
      ? async (text: string) => {
          const trimmed = text.trim();
          if (!trimmed) return;
          assertLiveChannel();
          await runtime.send("thread", channelName, trimmed, { gatewayUrl: source.gatewayUrl });
          if (!disposed && liveThread(runtime.store.getSnapshot())) {
            void scheduleRefreshHistory();
          }
        }
      : undefined;

    const memberNames =
      thread && Array.isArray(thread.members)
        ? thread.members
            .map((entry) => (typeof entry === "string" ? entry.trim() : ""))
            .filter(Boolean)
            .slice(0, 3)
        : undefined;

    const openPlacement = (regionAffinity: "main" | "right") => {
      if (!runtime.ctx?.nav) return;
      const latest = runtime.store.getSnapshot();
      if (!liveThread(latest)) return;
      runtime.ctx.nav.openSurface(
        "nexus-conversation",
        {
          mode: "thread",
          target: channelName,
          ...(source.gatewayUrl ? { gatewayUrl: source.gatewayUrl } : {}),
        },
        {
          title: `# ${channelName}`,
          placement: "tab",
          regionAffinity,
        },
      );
    };

    return Object.freeze({
      name: channelName,
      members,
      ...(memberNames?.length ? { memberNames } : {}),
      messages: loadedMessages,
      ...(canSend && runtime.mentions ? { mentions: runtime.mentions(snapshot) } : {}),
      canSend,
      cannotSendReason,
      send,
      ...(runtime.ctx?.nav
        ? {
            openMain: () => openPlacement("main"),
            openRail: () => openPlacement("right"),
          }
        : {}),
    });
  };

  const recompute = (): void => {
    currentSnapshot = buildSnapshot();
    notify();
  };

  const refreshHistoryOnce = async (): Promise<void> => {
    if (disposed || !runtime.store.threadHistory) return;
    const before = runtime.store.getSnapshot();
    if (!liveThread(before)) return;
    const seq = ++readSeq;
    const limit = expanded ? EXPANDED_LIMIT : COMPACT_LIMIT;
    let rows: Awaited<ReturnType<NonNullable<typeof runtime.store.threadHistory>>>;
    try {
      rows = await runtime.store.threadHistory(channelName, limit, source.gatewayUrl);
    } catch {
      return;
    }
    if (disposed || seq !== readSeq) return;
    const after = runtime.store.getSnapshot();
    const thread = liveThread(after);
    if (!thread || !Array.isArray(thread.members)) return;
    const parsed = parsePeekMessages(rows, limit, {
      preferBody: expanded,
      maxChars: expanded ? PEEK_TEXT_EXPANDED : PEEK_TEXT,
    });
    if (!parsed) return;
    lastMemberCount = thread.members.length;
    loadedMessages = parsed;
    hasLoadedHistory = true;
    writeChannelPeekCache(runtime.store, source, channelName, expanded, parsed, lastMemberCount);
    recompute();
  };

  const scheduleRefreshHistory = async (): Promise<void> => {
    if (disposed || !runtime.store.threadHistory) return;
    if (!liveThread(runtime.store.getSnapshot())) return;
    if (refreshInFlight) {
      refreshPending = true;
      return;
    }
    refreshInFlight = true;
    try {
      do {
        refreshPending = false;
        await refreshHistoryOnce();
      } while (refreshPending && !disposed && liveThread(runtime.store.getSnapshot()));
    } finally {
      refreshInFlight = false;
    }
  };

  const syncFromLiveLane = (): void => {
    if (disposed || !hasLoadedHistory || !runtime.channelLanes) return;
    const snapshot = runtime.store.getSnapshot();
    if (!liveThread(snapshot)) return;
    const lane = runtime.channelLanes.peek(source.gatewayUrl, channelName);
    if (!lane || lane.entries.length === 0) return;
    const limit = expanded ? EXPANDED_LIMIT : COMPACT_LIMIT;
    const parsed = parsePeekMessages(lane.entries, limit, {
      preferBody: expanded,
      maxChars: expanded ? PEEK_TEXT_EXPANDED : PEEK_TEXT,
    });
    if (!parsed) return;
    loadedMessages = parsed;
    if (lastMemberCount != null) {
      writeChannelPeekCache(runtime.store, source, channelName, expanded, parsed, lastMemberCount);
    }
    recompute();
  };

  const seedFromWarmSources = (): void => {
    const snapshot = runtime.store.getSnapshot();
    const thread = liveThread(snapshot);
    if (!thread || !Array.isArray(thread.members)) return;
    const limit = expanded ? EXPANDED_LIMIT : COMPACT_LIMIT;
    const lane = runtime.channelLanes?.peek(source.gatewayUrl, channelName);
    if (lane && lane.entries.length > 0) {
      const parsed = parsePeekMessages(lane.entries, limit, {
        preferBody: expanded,
        maxChars: expanded ? PEEK_TEXT_EXPANDED : PEEK_TEXT,
      });
      if (parsed) {
        lastMemberCount = thread.members.length;
        loadedMessages = parsed;
        hasLoadedHistory = true;
        writeChannelPeekCache(runtime.store, source, channelName, expanded, parsed, lastMemberCount);
        currentSnapshot = buildSnapshot();
        return;
      }
    }
    const cached = readChannelPeekCache(runtime.store, source, channelName);
    const cachedMessages = expanded
      ? (cached?.expanded ?? cached?.compact)
      : (cached?.compact ?? cached?.expanded?.slice(-COMPACT_LIMIT));
    if (cached && cachedMessages) {
      lastMemberCount = thread.members.length;
      loadedMessages = cachedMessages;
      hasLoadedHistory = true;
      currentSnapshot = buildSnapshot();
    }
  };

  seedFromWarmSources();

  const start = (): void => {
    disposed = false;
    const initial = runtime.store.getSnapshot();
    lastObservedRevision = channelRevision(initial);
    unsubStore = runtime.store.subscribe(() => {
      recompute();
      if (disposed) return;
      const snapshot = runtime.store.getSnapshot();
      if (!liveThread(snapshot)) return;
      const nextRev = channelRevision(snapshot);
      if (nextRev !== lastObservedRevision) {
        lastObservedRevision = nextRev;
        void scheduleRefreshHistory();
      }
    });
    if (runtime.channelLanes) {
      unsubLanes = runtime.channelLanes.subscribe(() => {
        syncFromLiveLane();
      });
    }
    void scheduleRefreshHistory();
  };

  const stop = (): void => {
    disposed = true;
    readSeq += 1;
    refreshInFlight = false;
    refreshPending = false;
    lastObservedRevision = null;
    unsubStore?.();
    unsubStore = null;
    unsubLanes?.();
    unsubLanes = null;
  };

  return {
    getSnapshot() {
      return currentSnapshot;
    },
    subscribe(listener) {
      const wasEmpty = listeners.size === 0;
      listeners.add(listener);
      if (wasEmpty) start();
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) stop();
      };
    },
    setExpanded(nextExpanded) {
      if (expanded === nextExpanded) return;
      expanded = nextExpanded;
      if (!disposed) {
        seedFromWarmSources();
        if (hasLoadedHistory) recompute();
      }
      if (listeners.size > 0 && !disposed) {
        void scheduleRefreshHistory();
      }
    },
  };
}
