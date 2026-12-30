// Local bridge channels, thread/DM history, posting, and pushed unread controller.
// Reads `core.query "channels.list"`, `"thread.history"`, and `"dm.history"`,
// sends operator-signed `live.command` `"message.post"`, `"message.dm"`,
// `"thread.new"`, and `"unread.seen"`, and reacts to pushed `live.message`,
// `live.thread`, and `live.unread` frames with zero Gateway calls and zero polling.

import type { BridgeLiveHub, BridgeLiveHubEvent } from "./bridgeChatReader";
import {
  classifyBridgeCommandError,
  parseBridgeCommandOutcome,
  type BridgeCommandOutcome,
} from "./bridgeCommands";
import type { ChannelEntry } from "./channelHistoryLane";
import type { NexusThread } from "./model";

export type BridgeThreadMessageEvent = Readonly<{
  scope: "thread" | "dm" | "topic" | "other";
  messageId: string;
  threadId: string | null;
  thread: string | null;
  from: string;
  fromAgentId: string | null;
  body: string;
  createdAt: number;
}>;

export type BridgeUnreadPushEvent = Readonly<{
  action: "message" | "seen";
  scope: "thread" | "dm" | "agent" | "topic";
  target: string;
  threadId: string | null;
  thread: string | null;
  messageId: string | null;
  from: string | null;
  createdAt: number | null;
}>;

export type BridgeThreadHistoryPage = Readonly<{
  threadId: string | null;
  thread: string;
  entries: readonly ChannelEntry[];
  hasMore: boolean;
  nextBefore: string | null;
  nextAfter: string | null;
}>;

export type BridgeReadMessageResult = Readonly<{
  id: string;
  from: string | null;
  scope: string | null;
  thread: string | null;
  body: string | null;
  createdAt: number | null;
}>;

export type BridgeSearchHit = Readonly<{
  messageId: string;
  scope: string | null;
  threadId: string | null;
  thread: string | null;
  topic: string | null;
  with: string | null;
  from: string;
  fromAgentId: string | null;
  when: number;
  snippet: string;
  score: number | null;
}>;

export type BridgeSearchResult = Readonly<{
  hits: readonly BridgeSearchHit[];
}>;

export function assertBridgeChannelCommandOk(
  outcome: BridgeCommandOutcome,
  fallbackMessage: string,
): void {
  if (outcome.status === "done" || outcome.status === "already_settled") return;
  const message =
    "message" in outcome && typeof outcome.message === "string" && outcome.message.trim()
      ? outcome.message
      : fallbackMessage;
  const err = new Error(message);
  (err as { kind?: string }).kind = outcome.status;
  throw err;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function asNullableNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function parseBridgeChannelsList(raw: unknown): NexusThread[] {
  const obj = asRecord(raw);
  if (!obj || !Array.isArray(obj.threads)) return [];
  const out: NexusThread[] = [];
  for (const item of obj.threads) {
    const row = asRecord(item);
    if (!row) continue;
    const name = asNonEmptyString(row.name);
    if (!name) continue;
    const threadId = asNonEmptyString(row.threadId);
    const members = Array.isArray(row.members)
      ? row.members.filter((m): m is string => typeof m === "string" && m.trim().length > 0)
      : [];
    const lastAt = asNullableNumber(row.lastAt);
    out.push({
      name,
      ...(threadId ? { threadId } : {}),
      members,
      lastAt,
    });
  }
  return out;
}

export function parseBridgeHistoryItem(raw: unknown): {
  entry: ChannelEntry;
  cursorOpaque: string | null;
} | null {
  const row = asRecord(raw);
  if (!row) return null;
  const from = asNonEmptyString(row.from) ?? "unknown";
  const body = typeof row.body === "string" ? row.body : "";
  const when =
    asNullableNumber(row.when) ??
    asNullableNumber(row.createdAt) ??
    Date.now();
  const messageId = asNonEmptyString(row.messageId);
  const summary = asNonEmptyString(row.summary);
  const cursorObj = asRecord(row.cursor);
  const cursorOpaque = asNonEmptyString(cursorObj?.opaque);
  const entry: ChannelEntry = {
    ...(messageId ? { messageId } : {}),
    from,
    when,
    ...(summary ? { summary } : {}),
    body,
    ...(row.fromAgentId && typeof row.fromAgentId === "string"
      ? { fromAgentId: row.fromAgentId }
      : {}),
    ...(typeof row.fromSelf === "boolean" ? { fromSelf: row.fromSelf } : {}),
    ...(row.clientMessageId && typeof row.clientMessageId === "string"
      ? { clientMessageId: row.clientMessageId }
      : {}),
    ...(row.autoReply === true ? { autoReply: true } : {}),
    ...(asRecord(row.metadata) ? { metadata: row.metadata } : {}),
  };
  return { entry, cursorOpaque };
}

export function parseBridgeUnreadFrame(frame: Record<string, unknown>): BridgeUnreadPushEvent | null {
  const data = asRecord(frame.data) ?? frame;
  const rawAction = asNonEmptyString(data.action);
  if (rawAction !== "message" && rawAction !== "seen") return null;
  const rawScope = asNonEmptyString(data.scope);
  if (
    rawScope !== "thread" &&
    rawScope !== "dm" &&
    rawScope !== "agent" &&
    rawScope !== "topic"
  ) {
    return null;
  }
  const thread = asNonEmptyString(data.thread);
  const target = asNonEmptyString(data.target) ?? thread;
  if (!target) return null;
  return {
    action: rawAction,
    scope: rawScope,
    target,
    threadId: asNonEmptyString(data.threadId),
    thread: thread ?? (rawScope === "thread" ? target : null),
    messageId:
      asNonEmptyString(data.messageId) ??
      asNonEmptyString(data.lastMessageId) ??
      asNonEmptyString(frame.messageId),
    from: asNonEmptyString(data.from),
    createdAt:
      asNullableNumber(data.createdAt) ??
      asNullableNumber(data.lastAt) ??
      asNullableNumber(frame.occurredAt),
  };
}

export function parseBridgeMessageFrame(frame: Record<string, unknown>): BridgeThreadMessageEvent | null {
  const data = asRecord(frame.data) ?? frame;
  const messageId =
    asNonEmptyString(data.messageId) ?? asNonEmptyString(frame.messageId);
  if (!messageId) return null;
  const rawScope = asNonEmptyString(data.scope);
  const scope: BridgeThreadMessageEvent["scope"] =
    rawScope === "thread" || rawScope === "dm" || rawScope === "topic"
      ? rawScope
      : "other";
  return {
    scope,
    messageId,
    threadId: asNonEmptyString(data.threadId),
    thread: asNonEmptyString(data.thread),
    from: asNonEmptyString(data.from) ?? "unknown",
    fromAgentId: asNonEmptyString(data.fromAgentId) ?? asNonEmptyString(frame.agentId),
    body: typeof data.body === "string" ? data.body : "",
    createdAt:
      asNullableNumber(data.createdAt) ??
      asNullableNumber(frame.occurredAt) ??
      Date.now(),
  };
}

export class BridgeChannelsController {
  private unsubscribe: (() => void) | null = null;
  private active = false;
  private grant?: Parameters<NonNullable<import("./plugin-api").PluginContext["nexus"]>["thread"]>[0];
  private inFlight: Promise<void> | null = null;
  private pendingRefresh = false;
  get binding() { return this.grant; }
  private set binding(next: typeof this.grant) {
    if (this.grant && this.grant.generation !== next?.generation) this.callbacks.retire?.();
    this.grant = next;
  }
  private readonly cursorByMessageId = new Map<string, string>();

  constructor(
    private readonly hub: BridgeLiveHub,
    private readonly callbacks: {
      retire?: () => void;
      onThreadsUpdate: (threads: readonly NexusThread[]) => void;
      onThreadMessage?: (event: BridgeThreadMessageEvent) => void;
      onUnreadEvent?: (event: BridgeUnreadPushEvent) => void;
    },
  ) {}

  start(): void {
    if (this.unsubscribe) return;
    this.unsubscribe = this.hub.onBridgeEvent((event) => this.handleBridgeEvent(event));
    if (this.hub.isAvailable() && this.hub.hasCapability("messaging")) {
      this.active = true;
      void this.refresh();
    }
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.binding = undefined;
    this.active = false;
    this.pendingRefresh = false;
    this.cursorByMessageId.clear();
  }

  isActive(): boolean {
    return (
      this.unsubscribe !== null &&
      this.active &&
      this.hub.isAvailable() &&
      this.hub.hasCapability("messaging")
    );
  }

  canSend(): boolean {
    return (
      this.isActive() &&
      this.hub.hasCapability("send") &&
      this.hub.hasCapability("operator_proof")
    );
  }

  refresh(): Promise<void> {
    if (
      !this.unsubscribe ||
      !this.hub.isAvailable() ||
      !this.hub.hasCapability("messaging")
    ) {
      return Promise.resolve();
    }
    if (this.inFlight) {
      this.pendingRefresh = true;
      return this.inFlight;
    }
    return this.inFlight = this.drainRefreshes();
  }

  private async drainRefreshes(): Promise<void> {
    try {
      do {
        this.pendingRefresh = false;
        await this.fetchChannelsOnce();
      } while (this.pendingRefresh && this.isActive());
    } finally {
      this.inFlight = null;
    }
  }

  private async fetchChannelsOnce(): Promise<void> {
    try {
      const raw = await this.hub.request("core.query", {
        method: "channels.list",
        params: {},
      });
      if (!this.unsubscribe || !this.active) return;
      const threads = parseBridgeChannelsList(raw);
      this.binding = asRecord(raw)?.binding as typeof this.binding;
      this.callbacks.onThreadsUpdate(threads);
    } catch {
      this.binding = undefined;
      // Transient bridge read errors recover on the next subscribed/live.thread frame.
    }
  }

  private handleBridgeEvent(event: BridgeLiveHubEvent): void {
    if (event.type === "status" || event.type === "subscribed") {
      this.active = (event.type === "subscribed" || Boolean(event.status.available)) &&
        this.hub.hasCapability("messaging");
      if (this.active) void this.refresh();
      else this.binding = undefined;
      return;
    }

    if (event.type === "gap") {
      this.binding = undefined;
      if (this.active) {
        void this.refresh();
      }
      return;
    }

    if (event.type !== "event" || !this.active) return;

    if (event.event === "live.thread") {
      void this.refresh();
      return;
    }

    if (event.event === "live.message") {
      const parsed = parseBridgeMessageFrame(event.data);
      if (parsed) {
        this.callbacks.onThreadMessage?.(parsed);
      }
      return;
    }

    if (event.event === "live.unread") {
      const parsed = parseBridgeUnreadFrame(event.data);
      if (parsed) {
        this.callbacks.onUnreadEvent?.(parsed);
      }
    }
  }

  private rememberCursor(messageId: string | undefined | null, opaque: string | null): void {
    if (!messageId || !opaque) return;
    this.cursorByMessageId.set(messageId, opaque);
    if (this.cursorByMessageId.size > 2000) {
      const oldest = this.cursorByMessageId.keys().next().value;
      if (oldest !== undefined) this.cursorByMessageId.delete(oldest);
    }
  }

  cursorForMessageId(messageId: string | undefined | null): string | undefined {
    if (!messageId) return undefined;
    return this.cursorByMessageId.get(messageId);
  }

  async readThreadHistory(input: {
    thread: string;
    limit?: number;
    before?: string;
    after?: string;
  }): Promise<BridgeThreadHistoryPage> {
    if (!this.isActive()) {
      throw Object.assign(new Error("The local Nexus bridge messaging view is not connected"), {
        kind: "not_sent",
      });
    }
    const params: Record<string, unknown> = {
      thread: input.thread,
    };
    if (typeof input.limit === "number" && input.limit > 0) params.limit = input.limit;
    if (input.before?.trim()) params.before = input.before.trim();
    if (input.after?.trim()) params.after = input.after.trim();
    const raw = await this.hub.request("core.query", {
      method: "thread.history",
      params,
    });
    const obj = asRecord(raw);
    const items = Array.isArray(obj?.items) ? obj.items : [];
    const entries: ChannelEntry[] = [];
    for (const rawItem of items) {
      const parsed = parseBridgeHistoryItem(rawItem);
      if (!parsed) continue;
      this.rememberCursor(parsed.entry.messageId, parsed.cursorOpaque);
      entries.push(parsed.entry);
    }
    return {
      threadId: asNonEmptyString(obj?.threadId),
      thread: asNonEmptyString(obj?.thread) ?? input.thread,
      entries,
      hasMore: obj?.hasMore === true,
      nextBefore: asNonEmptyString(obj?.nextBefore),
      nextAfter: asNonEmptyString(obj?.nextAfter),
    };
  }

  async readDmHistory(input: {
    peer: string;
    agentId?: string | null;
    me?: string | null;
    limit?: number;
    before?: string;
  }): Promise<ChannelEntry[]> {
    if (!this.isActive()) {
      throw Object.assign(new Error("The local Nexus bridge messaging view is not connected"), {
        kind: "not_sent",
      });
    }
    const params: Record<string, unknown> = {
      peer: input.peer,
    };
    if (input.agentId?.trim()) params.agentId = input.agentId.trim();
    if (input.me?.trim()) params.me = input.me.trim();
    if (typeof input.limit === "number" && input.limit > 0) params.limit = input.limit;
    if (input.before?.trim()) params.before = input.before.trim();
    const raw = await this.hub.request("core.query", {
      method: "dm.history",
      params,
    });
    const obj = asRecord(raw);
    const items = Array.isArray(obj?.items) ? obj.items : [];
    const entries: ChannelEntry[] = [];
    for (const rawItem of items) {
      const parsed = parseBridgeHistoryItem(rawItem);
      if (!parsed) continue;
      this.rememberCursor(parsed.entry.messageId, parsed.cursorOpaque);
      entries.push(parsed.entry);
    }
    return entries;
  }

  async readDmRecency(input: {
    me?: string | null;
    project?: string | null;
    limit?: number;
  } = {}): Promise<Record<string, number>> {
    if (!this.isActive()) {
      throw Object.assign(new Error("The local Nexus bridge messaging view is not connected"), {
        kind: "not_sent",
      });
    }
    const params: Record<string, unknown> = {};
    if (input.me?.trim()) params.me = input.me.trim();
    if (input.project?.trim()) params.project = input.project.trim();
    if (typeof input.limit === "number" && Number.isFinite(input.limit) && input.limit > 0) {
      params.limit = Math.floor(input.limit);
    }
    const raw = await this.hub.request("core.query", {
      method: "dm.recency",
      params,
    });
    const obj = asRecord(raw);
    const peers = Array.isArray(obj?.peers) ? obj.peers : [];
    const times: Record<string, number> = {};
    for (const item of peers) {
      const row = asRecord(item);
      if (!row) continue;
      const name = asNonEmptyString(row.name);
      const when = asNullableNumber(row.when);
      if (name && when !== null && when > 0) {
        const existing = times[name];
        if (existing === undefined || when > existing) {
          times[name] = when;
        }
      }
    }
    return times;
  }

  async readThreadMetadata(name: string): Promise<Record<string, unknown>> {
    if (!this.isActive()) {
      throw Object.assign(new Error("The local Nexus bridge messaging view is not connected"), {
        kind: "not_sent",
      });
    }
    const raw = await this.hub.request("core.query", {
      method: "thread.metadata.get",
      params: { name },
    });
    const obj = asRecord(raw);
    return asRecord(obj?.metadata) ?? {};
  }

  async readMessage(id: string): Promise<BridgeReadMessageResult | null> {
    const cleanId = id.trim();
    if (!cleanId) return null;
    if (!this.isActive()) {
      throw Object.assign(new Error("The local Nexus bridge messaging view is not connected"), {
        kind: "not_sent",
      });
    }
    const raw = await this.hub.request("core.query", {
      method: "messages.read",
      params: { id: cleanId },
    });
    const obj = asRecord(raw);
    const msg = asRecord(obj?.message) ?? obj;
    if (!msg) return null;
    const body = typeof msg.body === "string" ? msg.body : null;
    if (body === null) return null;
    return {
      id: asNonEmptyString(msg.id) ?? asNonEmptyString(msg.messageId) ?? cleanId,
      from: asNonEmptyString(msg.from),
      scope: asNonEmptyString(msg.scope) ?? asNonEmptyString(msg.kind),
      thread: asNonEmptyString(msg.thread) ?? asNonEmptyString(msg.target),
      body,
      createdAt: asNullableNumber(msg.createdAt) ?? asNullableNumber(msg.when),
    };
  }

  async searchMessages(input: {
    query: string;
    thread?: string | null;
    topic?: string | null;
    with?: string | null;
    since?: number | null;
    limit?: number;
  }): Promise<BridgeSearchResult> {
    const cleanQuery = input.query.trim();
    if (!cleanQuery) {
      return { hits: [] };
    }
    if (!this.isActive()) {
      throw Object.assign(new Error("The local Nexus bridge messaging view is not connected"), {
        kind: "not_sent",
      });
    }
    const params: Record<string, unknown> = {
      query: cleanQuery,
    };
    if (input.thread?.trim()) params.thread = input.thread.trim();
    if (input.topic?.trim()) params.topic = input.topic.trim();
    if (input.with?.trim()) params.with = input.with.trim();
    if (typeof input.since === "number" && Number.isFinite(input.since)) params.since = input.since;
    if (typeof input.limit === "number" && input.limit > 0) params.limit = input.limit;
    const raw = await this.hub.request("core.query", {
      method: "messages.search",
      params,
    });
    const obj = asRecord(raw);
    const rawHits = Array.isArray(obj?.hits) ? obj.hits : [];
    const hits: BridgeSearchHit[] = [];
    for (const rawHit of rawHits) {
      const row = asRecord(rawHit);
      if (!row) continue;
      const messageId = asNonEmptyString(row.messageId);
      if (!messageId) continue;
      hits.push({
        messageId,
        scope: asNonEmptyString(row.scope),
        threadId: asNonEmptyString(row.threadId),
        thread: asNonEmptyString(row.thread),
        topic: asNonEmptyString(row.topic),
        with: asNonEmptyString(row.with),
        from: asNonEmptyString(row.from) ?? "unknown",
        fromAgentId: asNonEmptyString(row.fromAgentId),
        when: asNullableNumber(row.when) ?? 0,
        snippet: typeof row.snippet === "string" ? row.snippet : "",
        score: asNullableNumber(row.score),
      });
    }
    return { hits };
  }

  private async runSignedCommand(
    callId: string,
    method: string,
    params: Record<string, unknown>,
  ): Promise<BridgeCommandOutcome> {
    if (!this.canSend()) {
      return {
        status: "not_sent",
        callId,
        message: "The local Nexus bridge is not connected for messaging; the command was not sent",
      };
    }
    try {
      const raw = await this.hub.request("live.command", {
        callId,
        method,
        params,
      });
      return parseBridgeCommandOutcome(callId, raw);
    } catch (error) {
      return classifyBridgeCommandError(callId, error);
    }
  }

  postMessage(input: {
    callId: string;
    thread: string;
    body: string;
    expectedThreadId?: string | null;
    metadata?: Record<string, unknown>;
  }): Promise<BridgeCommandOutcome> {
    const callId = input.callId.trim();
    const params: Record<string, unknown> = {
      thread: input.thread,
      body: input.body,
      clientMessageId: callId,
      idempotencyKey: callId,
    };
    if (input.expectedThreadId?.trim()) params.expectedThreadId = input.expectedThreadId.trim();
    if (input.metadata && Object.keys(input.metadata).length > 0) {
      params.metadata = input.metadata;
    }
    return this.runSignedCommand(callId, "message.post", params);
  }

  markUnreadSeen(input: {
    callId: string;
    scope: "thread" | "dm" | "agent" | "topic";
    target: string;
    threadId?: string | null;
    lastMessageId?: string | null;
    lastAt?: number | null;
  }): Promise<BridgeCommandOutcome> {
    const callId = input.callId.trim();
    const params: Record<string, unknown> = {
      scope: input.scope,
      target: input.target,
    };
    if (input.threadId?.trim()) params.threadId = input.threadId.trim();
    if (input.lastMessageId?.trim()) params.lastMessageId = input.lastMessageId.trim();
    if (typeof input.lastAt === "number" && Number.isFinite(input.lastAt)) {
      params.lastAt = input.lastAt;
    }
    return this.runSignedCommand(callId, "unread.seen", params);
  }

  createThread(input: {
    callId: string;
    name: string;
    members?: readonly string[];
  }): Promise<BridgeCommandOutcome> {
    const callId = input.callId.trim();
    const params: Record<string, unknown> = {
      name: input.name.trim(),
    };
    const members = (input.members ?? []).map((m) => m.trim()).filter(Boolean);
    if (members.length > 0) params.members = members;
    return this.runSignedCommand(callId, "thread.new", params);
  }

  deleteThread(input: {
    callId: string;
    name: string;
    expectedThreadId?: string | null;
  }): Promise<BridgeCommandOutcome> {
    const callId = input.callId.trim();
    const params: Record<string, unknown> = {
      name: input.name.trim(),
    };
    if (input.expectedThreadId?.trim()) {
      params.expectedThreadId = input.expectedThreadId.trim();
    }
    return this.runSignedCommand(callId, "thread.delete", params);
  }

  addThreadMember(input: {
    callId: string;
    name: string;
    member: string;
    expectedThreadId?: string | null;
  }): Promise<BridgeCommandOutcome> {
    const callId = input.callId.trim();
    const params: Record<string, unknown> = {
      name: input.name.trim(),
      member: input.member.trim(),
    };
    if (input.expectedThreadId?.trim()) {
      params.expectedThreadId = input.expectedThreadId.trim();
    }
    return this.runSignedCommand(callId, "thread.addMember", params);
  }

  removeThreadMember(input: {
    callId: string;
    name: string;
    member: string;
    expectedThreadId?: string | null;
  }): Promise<BridgeCommandOutcome> {
    const callId = input.callId.trim();
    const params: Record<string, unknown> = {
      name: input.name.trim(),
      member: input.member.trim(),
    };
    if (input.expectedThreadId?.trim()) {
      params.expectedThreadId = input.expectedThreadId.trim();
    }
    return this.runSignedCommand(callId, "thread.removeMember", params);
  }

  setThreadMetadata(input: {
    callId: string;
    name: string;
    threadId?: string | null;
    metadata: Record<string, unknown>;
    expectedRevision?: number | null;
  }): Promise<BridgeCommandOutcome> {
    const callId = input.callId.trim();
    const params: Record<string, unknown> = {
      name: input.name.trim(),
      metadata: input.metadata,
    };
    if (input.threadId?.trim()) params.threadId = input.threadId.trim();
    if (typeof input.expectedRevision === "number" && Number.isFinite(input.expectedRevision)) {
      params.expectedRevision = input.expectedRevision;
    }
    return this.runSignedCommand(callId, "thread.metadata.set", params);
  }
}
