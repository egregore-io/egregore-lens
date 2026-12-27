// Unread marks for the project rail's linked channels and agents (C35 rail
// rows). The Gateway has no unread feed, so the plugin backend keeps what the
// operator was last shown in each conversation (`rail_seen`, per Gateway and
// proved local operator) and works out each mark from one bounded read
// (`rail_unread`). This tracker only asks, shows and records:
//
// - a mark is shown only as the backend proved it: an exact count, or a dot
//   (with "at least N" when a lower bound is known); read and unknown are no
//   mark, and nothing it was not told becomes a number;
// - answers are bound to the source they were asked under (Gateway, operator
//   and the store's source epoch) and to each conversation's seen revision:
//   a late answer for another source, or for a conversation seen meanwhile,
//   is dropped;
// - a conversation on screen in an attended window shows no mark and records
//   its newest shown message (or saved-history head) instead;
// - it asks only on change: a conversation newly tracked, a changed latest
//   time in the thread list, a message event, an agent's turn settling, the
//   window coming back, and a light poll of the channels (the backend answers
//   an unchanged channel from its cache, without reading history). Agents
//   are never polled. State is held only for tracked conversations.
import type { NexusSnapshot } from "./store";
import type { NexusSessionStreamMutation } from "./sessionStreamStore";
import { PhoneRailUnread } from "./phoneRailUnread";
import { isBridgeOnlyAuthority } from "./bridgeAgents";
import type { BridgeUnreadPushEvent } from "./bridgeChannels";

export type BridgeUnreadAdapter = Readonly<{
  isActive(): boolean;
  markSeen(input: {
    scope: "thread" | "dm" | "agent" | "topic";
    target: string;
    threadId?: string | null;
    lastMessageId?: string | null;
    lastAt?: number | null;
  }): Promise<unknown>;
}>;

export type RailConversation =
  | { kind: "thread"; name: string }
  | { kind: "agent"; agentId: string; sessionId: string };

export type RailUnreadMark =
  | { kind: "count"; count: number }
  | { kind: "dot"; atLeast: number | null };

export type RailSeenAnchor =
  | { kind: "thread"; name: string; messageId: string; when: number }
  | { kind: "agent"; agentId: string; sessionId: string; rootId: string; revision: number };

type Invoke = <T>(command: string, args?: Record<string, unknown>) => Promise<T>;

export type RailUnreadDeps = {
  invoke: Invoke;
  store: {
    getSnapshot(): NexusSnapshot;
    readonly cacheStatus?: NexusSnapshot["status"];
    subscribe(listener: () => void): () => void;
  };
  /** The Lens window is visible and focused. */
  attended?: () => boolean;
  pollMs?: number;
  agentSettleMs?: number;
  flushMs?: number;
  seenMs?: number;
};

const MAX_THREADS = 64;
const MAX_AGENTS = 32;

export function railConversationKey(conversation: RailConversation): string {
  return conversation.kind === "thread"
    ? JSON.stringify(["thread", conversation.name])
    : JSON.stringify(["agent", conversation.agentId, conversation.sessionId]);
}

function anchorConversation(anchor: RailSeenAnchor): RailConversation {
  return anchor.kind === "thread"
    ? { kind: "thread", name: anchor.name }
    : { kind: "agent", agentId: anchor.agentId, sessionId: anchor.sessionId };
}

/** The source a mark belongs to: the connected Gateway, the PROVED local
 * operator and the store's source epoch. Null: no marks, no requests. */
function sourceOf(snapshot: NexusSnapshot): { key: string; gateway: string } | null {
  const status = snapshot.status;
  const name = status?.localOperatorName;
  const project = status?.localOperatorProject;
  if (status?.connected !== true || typeof status.gatewayUrl !== "string" || !status.gatewayUrl) return null;
  if (typeof name !== "string" || !name.trim() || typeof project !== "string" || !project.trim()) return null;
  return {
    key: JSON.stringify([status.gatewayUrl, name, project, snapshot.sourceEpoch ?? 0]),
    gateway: status.gatewayUrl,
  };
}

function lookingKey(sourceKey: string, conversationKey: string): string {
  return `${sourceKey}\u0000${conversationKey}`;
}

function newerAnchor(stored: RailSeenAnchor | undefined, offered: RailSeenAnchor): RailSeenAnchor {
  if (!stored || stored.kind !== offered.kind) return offered;
  if (stored.kind === "thread" && offered.kind === "thread") {
    // Same millisecond: the later mark is the later message (ids are random).
    return offered.when >= stored.when ? offered : stored;
  }
  if (stored.kind === "agent" && offered.kind === "agent") {
    return offered.rootId !== stored.rootId || offered.revision >= stored.revision ? offered : stored;
  }
  return offered;
}

function anchorArgs(anchor: RailSeenAnchor): Record<string, unknown> {
  return anchor.kind === "thread"
    ? { kind: "thread", name: anchor.name, messageId: anchor.messageId, when: anchor.when }
    : { kind: "agent", agentId: anchor.agentId, sessionId: anchor.sessionId, rootId: anchor.rootId, revision: anchor.revision };
}

function parseMark(raw: unknown): { key: string; mark: RailUnreadMark | null } | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  let conversation: RailConversation;
  if (value.kind === "thread" && typeof value.name === "string" && value.name) {
    conversation = { kind: "thread", name: value.name };
  } else if (value.kind === "agent" && typeof value.agentId === "string" && value.agentId &&
      typeof value.sessionId === "string" && value.sessionId) {
    conversation = { kind: "agent", agentId: value.agentId, sessionId: value.sessionId };
  } else {
    return null;
  }
  const key = railConversationKey(conversation);
  if (value.state !== "unread") return { key, mark: null };
  if (value.count === null || value.count === undefined) {
    const atLeast = Number.isSafeInteger(value.atLeast) && (value.atLeast as number) > 0 ? value.atLeast as number : null;
    return { key, mark: { kind: "dot", atLeast } };
  }
  return Number.isSafeInteger(value.count) && (value.count as number) > 0
    ? { key, mark: { kind: "count", count: value.count as number } }
    : { key, mark: null };
}

function defaultAttended(): boolean {
  if (typeof document === "undefined" || typeof document.hasFocus !== "function") return false;
  return document.visibilityState === "visible" && document.hasFocus();
}

/** Window focus and page visibility, where the environment has them. */
function windowEvents(listener: () => void, add: boolean): void {
  const method = add ? "addEventListener" : "removeEventListener";
  if (typeof window !== "undefined" && typeof window[method] === "function") window[method]("focus", listener);
  if (typeof document !== "undefined" && typeof document[method] === "function") document[method]("visibilitychange", listener);
}

export class RailUnreadTracker {
  private readonly phone?: PhoneRailUnread;
  private readonly listeners = new Set<() => void>();
  private version = 0;
  private source: { key: string; gateway: string } | null;
  /** Tracked conversations by key, with how many rail views track each. */
  private readonly tracked = new Map<string, { conversation: RailConversation; gateway: string; count: number }>();
  private readonly marks = new Map<string, RailUnreadMark>();
  private readonly seenRevision = new Map<string, number>();
  /** Conversations on screen, keyed by (source, conversation): looking at
   * #Nexus on one Gateway or operator never hides #Nexus on another. */
  private readonly lookingAt = new Map<string, number>();
  /** The last list signal acted on: thread lastAt / revision, agent presence. */
  private readonly signals = new Map<string, string>();
  private readonly pending = new Set<string>();
  private readonly pendingSeen = new Map<string, {
    anchor: RailSeenAnchor | null; atHead: boolean; conversation: RailConversation; source: string; gateway: string;
  }>();
  private readonly agentTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Agents already checked under the current source: window focus
   * refreshes channels (cached on the backend) and only re-checks agents that
   * have not been checked yet or whose signal changed. */
  private readonly checkedAgents = new Set<string>();
  private bridgeUnread: BridgeUnreadAdapter | null = null;
  private readonly bridgeThreadHeads = new Map<
    string,
    { threadId: string | null; lastMessageId: string | null; lastAt: number | null }
  >();
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private seenTimer: ReturnType<typeof setTimeout> | null = null;
  private inFlight = false;
  private disposed = false;
  private readonly attended: () => boolean;
  private readonly unsubscribe: () => void;
  private readonly onWindowBack = () => {
    if (!this.attended()) return;
    const keys: string[] = [];
    for (const [key, entry] of this.tracked) {
      if (entry.conversation.kind === "thread" || !this.checkedAgents.has(key)) {
        keys.push(key);
      }
    }
    if (keys.length > 0) this.queue(keys);
  };

  constructor(private readonly deps: RailUnreadDeps) {
    this.attended = deps.attended ?? defaultAttended;
    if (typeof document !== "undefined" && document.documentElement.hasAttribute("data-lens-mobile")) {
      this.phone = new PhoneRailUnread(() => this.snapshotForUnread(), () => this.emit());
    }
    this.source = sourceOf(this.snapshotForUnread());
    this.phone?.source(!!this.source);
    this.unsubscribe = deps.store.subscribe(() => this.onStore());
    windowEvents(this.onWindowBack, true);
  }

  private snapshotForUnread(): NexusSnapshot {
    const snapshot = this.deps.store.getSnapshot();
    if (!this.phone) return snapshot;
    // The first live status proves a viewer before the roster publishes.
    // An explicit null retires that proof during an authority handoff.
    const status = this.deps.store.cacheStatus;
    return status === undefined || status === snapshot.status ? snapshot : { ...snapshot, status };
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getVersion = (): number => this.version;

  /** The row's mark, or null for no mark (read, unknown, being looked at,
   * another Gateway, or a source that is not the current one). */
  mark(gatewayUrl: string, conversation: RailConversation): RailUnreadMark | null {
    if (!this.source || this.source.gateway !== gatewayUrl) return null;
    const key = railConversationKey(conversation);
    if (this.isLooking(key)) return null;
    // Released by every rail view (its forgetting is only deferred): no mark.
    if ((this.tracked.get(key)?.count ?? 0) <= 0) return null;
    return this.phone ? this.phone.mark(conversation) : this.marks.get(key) ?? null;
  }

  attachBridgeUnread(adapter: BridgeUnreadAdapter | null): void {
    this.bridgeUnread = adapter;
  }

  /** Apply a live pushed `live.unread` event from the local Nexus bridge (zero polling). */
  applyBridgeUnreadEvent(event: BridgeUnreadPushEvent): void {
    if (this.disposed || this.phone) return;
    if (event.scope !== "thread") return;
    const threadName = event.thread ?? event.target;
    if (!threadName) return;
    const snapshot = this.snapshotForUnread();
    const localOperator = snapshot.status?.localOperatorName?.trim().toLowerCase() ?? "";
    const key = railConversationKey({ kind: "thread", name: threadName });
    if (event.action === "seen") {
      if (this.marks.delete(key)) this.emit();
      return;
    }
    this.bridgeThreadHeads.set(threadName, {
      threadId: event.threadId,
      lastMessageId: event.messageId,
      lastAt: event.createdAt,
    });
    if (localOperator && event.from?.trim().toLowerCase() === localOperator) {
      return;
    }
    if (this.isLooking(key)) {
      if (this.marks.delete(key)) this.emit();
      if (this.bridgeUnread?.isActive()) {
        void this.bridgeUnread
          .markSeen({
            scope: "thread",
            target: threadName,
            threadId: event.threadId,
            lastMessageId: event.messageId,
            lastAt: event.createdAt,
          })
          .catch(() => {});
      }
      return;
    }
    const existing = this.marks.get(key);
    const nextCount = existing?.kind === "count" ? existing.count + 1 : 1;
    this.marks.set(key, { kind: "count", count: nextCount });
    this.emit();
  }

  pushMessage(event: Parameters<PhoneRailUnread["pushMessage"]>[0]): void {
    if (!this.phone || !this.source || !event.thread || this.disposed) return;
    const key = railConversationKey({ kind: "thread", name: event.thread });
    this.phone.pushMessage(event, this.isLooking(key));
  }

  pushSession(event: NexusSessionStreamMutation): void {
    if (!this.phone || !this.source || this.disposed || !event.agentId || !event.runtimeSessionId ||
        (event.op !== "upsert" && event.op !== "append_text")) return;
    const key = railConversationKey({ kind: "agent", agentId: event.agentId, sessionId: event.runtimeSessionId });
    this.phone.pushSession(event, this.isLooking(key));
  }

  /** Called by a rail view with its resolved linked conversations. */
  track(gatewayUrl: string, conversations: readonly RailConversation[]): () => void {
    const added: string[] = [];
    const keys: string[] = [];
    let threads = 0;
    let agents = 0;
    for (const conversation of conversations) {
      if (conversation.kind === "thread" ? ++threads > MAX_THREADS : ++agents > MAX_AGENTS) continue;
      const key = railConversationKey(conversation);
      if (keys.includes(key)) continue;
      keys.push(key);
      const existing = this.tracked.get(key);
      // A conversation released in this same commit (a rail view re-tracking
      // after its links changed) is taken back with its mark, not asked again.
      if (existing && existing.gateway === gatewayUrl) {
        existing.count += 1;
      } else {
        this.tracked.set(key, { conversation, gateway: gatewayUrl, count: 1 });
        added.push(key);
      }
    }
    this.queue(added);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const toForget: string[] = [];
      for (const key of keys) {
        const entry = this.tracked.get(key);
        if (!entry || entry.gateway !== gatewayUrl) continue;
        entry.count -= 1;
        if (entry.count <= 0) toForget.push(key);
      }
      // Forget after this commit: React runs a view's effect cleanup and its
      // next effect back to back, and a conversation tracked again by then
      // keeps its mark (dropping and re-asking it blinked the mark).
      if (toForget.length > 0) {
        queueMicrotask(() => {
          if (this.disposed) return;
          for (const key of toForget) {
            const entry = this.tracked.get(key);
            if (entry && entry.count <= 0) this.forget(key);
          }
        });
      }
      this.emit();
    };
  }

  /** While a conversation is on screen in an attended window: no mark, and
   * answers that arrive meanwhile are not shown. */
  looking(gatewayUrl: string, conversation: RailConversation): () => void {
    const source = this.source;
    if (!source || source.gateway !== gatewayUrl) return () => undefined;
    const key = railConversationKey(conversation);
    const scoped = lookingKey(source.key, key);
    this.lookingAt.set(scoped, (this.lookingAt.get(scoped) ?? 0) + 1);
    this.bumpSeen(key);
    const hadMark = this.marks.delete(key);
    if (
      conversation.kind === "thread" &&
      this.bridgeUnread?.isActive() &&
      (hadMark || this.bridgeThreadHeads.has(conversation.name))
    ) {
      const head = this.bridgeThreadHeads.get(conversation.name);
      void this.bridgeUnread
        .markSeen({
          scope: "thread",
          target: conversation.name,
          threadId: head?.threadId ?? null,
          lastMessageId: head?.lastMessageId ?? null,
          lastAt: head?.lastAt ?? null,
        })
        .catch(() => {});
    }
    this.emit();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const count = (this.lookingAt.get(scoped) ?? 1) - 1;
      if (count <= 0) this.lookingAt.delete(scoped);
      else this.lookingAt.set(scoped, count);
      // A release from another source changes nothing on the current one.
      if (this.source?.key !== source.key) return;
      this.bumpSeen(key);
      this.emit();
    };
  }

  /** The conversation showed this as its newest content, on screen. */
  seen(gatewayUrl: string, anchor: RailSeenAnchor): void {
    const source = this.source;
    if (this.disposed || !source || source.gateway !== gatewayUrl) return;
    const conversation = anchorConversation(anchor);
    if (this.phone) return this.phone.seen(conversation, anchor);
    const key = railConversationKey(conversation);
    const previous = this.pendingSeen.get(key);
    const same = previous && previous.source === source.key ? previous : undefined;
    this.pendingSeen.set(key, {
      anchor: newerAnchor(same?.anchor ?? undefined, anchor),
      atHead: same?.atHead ?? false,
      conversation,
      source: source.key,
      gateway: gatewayUrl,
    });
    this.afterSeen(key);
  }

  /** The operator left a live agent chat: record its saved-history head as
   * seen (the backend reads it), since saved history lags the live stream
   * that already showed the agent's text. */
  seenAtHead(gatewayUrl: string, conversation: RailConversation, shown?: { id: string; when: number }): void {
    const source = this.source;
    if (this.disposed || !source || source.gateway !== gatewayUrl || conversation.kind !== "agent") return;
    if (this.phone) return this.phone.seen(conversation, undefined, shown);
    const key = railConversationKey(conversation);
    const previous = this.pendingSeen.get(key);
    this.pendingSeen.set(key, {
      anchor: previous && previous.source === source.key ? previous.anchor : null,
      atHead: true,
      conversation,
      source: source.key,
      gateway: gatewayUrl,
    });
    this.afterSeen(key);
  }

  private afterSeen(key: string): void {
    this.bumpSeen(key);
    if (this.marks.delete(key)) this.emit();
    if (this.seenTimer === null) {
      this.seenTimer = setTimeout(() => {
        this.seenTimer = null;
        void this.flushSeen();
      }, this.deps.seenMs ?? 300);
    }
  }

  dispose(): void {
    this.disposed = true;
    this.phone?.dispose();
    this.unsubscribe();
    windowEvents(this.onWindowBack, false);
    for (const timer of this.agentTimers.values()) clearTimeout(timer);
    this.agentTimers.clear();
    if (this.flushTimer !== null) clearTimeout(this.flushTimer);
    if (this.seenTimer !== null) clearTimeout(this.seenTimer);
    this.flushTimer = this.seenTimer = null;
    this.tracked.clear();
    this.marks.clear();
    this.checkedAgents.clear();
    this.pending.clear();
    this.pendingSeen.clear();
    this.listeners.clear();
  }

  private emit(): void {
    this.version += 1;
    for (const listener of this.listeners) listener();
  }

  private isLooking(key: string): boolean {
    return this.source !== null && this.lookingAt.has(lookingKey(this.source.key, key));
  }

  private bumpSeen(key: string): void {
    this.seenRevision.set(key, (this.seenRevision.get(key) ?? 0) + 1);
  }

  private forget(key: string): void {
    this.tracked.delete(key);
    if (!this.bridgeUnread?.isActive()) {
      this.marks.delete(key);
    }
    this.checkedAgents.delete(key);
    this.signals.delete(key);
    this.pending.delete(key);
    if (!this.isLooking(key) && !this.pendingSeen.has(key)) this.seenRevision.delete(key);
    const timer = this.agentTimers.get(key);
    if (timer !== undefined) clearTimeout(timer);
    this.agentTimers.delete(key);
  }

  private onStore(): void {
    const snapshot = this.snapshotForUnread();
    const next = sourceOf(snapshot);
    if (next?.key !== this.source?.key) {
      this.source = next;
      this.phone?.source(!!next);
      // Another Gateway, operator or epoch: nothing shown belongs to it.
      this.marks.clear();
      this.checkedAgents.clear();
      this.signals.clear();
      this.pendingSeen.clear();
      for (const timer of this.agentTimers.values()) clearTimeout(timer);
      this.agentTimers.clear();
      // What was on screen under the old source hides nothing under this one.
      for (const scoped of [...this.lookingAt.keys()]) {
        if (!next || !scoped.startsWith(lookingKey(next.key, ""))) this.lookingAt.delete(scoped);
      }
      for (const key of this.tracked.keys()) this.bumpSeen(key);
      this.emit();
      this.queue([...this.tracked.keys()]);
      return;
    }
    if (!next) return;
    if (this.phone) return this.phone.roster();
    const changed: string[] = [];
    for (const [key, entry] of this.tracked) {
      if (entry.gateway !== next.gateway) continue;
      const signal = this.signalOf(entry.conversation, snapshot);
      const previous = this.signals.get(key);
      if (signal === previous) continue;
      this.signals.set(key, signal);
      if (previous === undefined) continue;
      if (entry.conversation.kind === "thread") {
        changed.push(key);
      } else if ((JSON.parse(signal) as unknown[])[0] !== "busy") {
        // An agent's turn settled: its saved history needs a moment to land.
        const timer = this.agentTimers.get(key);
        if (timer !== undefined) clearTimeout(timer);
        this.agentTimers.set(key, setTimeout(() => {
          this.agentTimers.delete(key);
          this.queue([key]);
        }, this.deps.agentSettleMs ?? 2_000));
      }
    }
    this.queue(changed);
  }

  private signalOf(conversation: RailConversation, snapshot: NexusSnapshot): string {
    if (conversation.kind === "thread") {
      const thread = snapshot.threads.find((candidate) => candidate.name === conversation.name);
      return JSON.stringify([thread?.lastAt ?? null, snapshot.conversationRevisions[`thread:${conversation.name}`] ?? 0]);
    }
    const member = snapshot.members.find((candidate) =>
      candidate.agentId === conversation.agentId && candidate.sessionId === conversation.sessionId);
    return JSON.stringify([member?.presence ?? null]);
  }

  private queue(keys: readonly string[]): void {
    if (this.phone || this.disposed || !this.source) return;
    for (const key of keys) {
      const entry = this.tracked.get(key);
      if (!entry || entry.gateway !== this.source.gateway || entry.count <= 0) continue;
      if (!this.signals.has(key)) this.signals.set(key, this.signalOf(entry.conversation, this.deps.store.getSnapshot()));
      // On screen: it shows no mark and its answer would be dropped, so it is
      // not asked about (each ask re-read the channel list and newest page).
      if (this.isLooking(key)) continue;
      this.pending.add(key);
    }
    if (this.pending.size === 0 || this.flushTimer !== null || this.inFlight) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.flush();
    }, this.deps.flushMs ?? 250);
  }

  private async flush(): Promise<void> {
    const source = this.source;
    if (this.disposed || !source || this.inFlight || this.pending.size === 0) return;
    if (isBridgeOnlyAuthority(source.gateway) || this.bridgeUnread?.isActive()) {
      this.pending.clear();
      return;
    }
    const asked = [...this.pending].flatMap((key) => {
      const entry = this.tracked.get(key);
      return entry && entry.gateway === source.gateway ? [[key, entry.conversation] as const] : [];
    });
    this.pending.clear();
    const threads = asked.flatMap(([, c]) => (c.kind === "thread" ? [c.name] : [])).slice(0, MAX_THREADS);
    const agents = asked
      .flatMap(([, c]) => (c.kind === "agent" ? [{ agentId: c.agentId, sessionId: c.sessionId }] : []))
      .slice(0, MAX_AGENTS);
    if (threads.length === 0 && agents.length === 0) return;
    const revisions = new Map(asked.map(([key]) => [key, this.seenRevision.get(key) ?? 0]));
    this.inFlight = true;
    let answer: unknown;
    let failed = false;
    try {
      answer = await this.deps.invoke<unknown>("rail_unread", { expectedGatewayUrl: source.gateway, threads, agents });
    } catch {
      failed = true;
    } finally {
      this.inFlight = false;
    }
    if (this.disposed) return;
    if (this.source?.key === source.key) {
      const parsed = new Map<string, RailUnreadMark | null>();
      const value = answer as { gatewayUrl?: unknown; marks?: unknown } | undefined;
      if (!failed && value && value.gatewayUrl === source.gateway && Array.isArray(value.marks)) {
        for (const raw of value.marks) {
          const mark = parseMark(raw);
          if (mark && revisions.has(mark.key)) parsed.set(mark.key, mark.mark);
        }
      }
      let changed = false;
      for (const [key, revision] of revisions) {
        // Seen (or looked at) since the question was asked: the answer is old.
        if (!this.tracked.has(key) || (this.seenRevision.get(key) ?? 0) !== revision || this.isLooking(key)) continue;
        if (!failed && this.tracked.get(key)?.conversation.kind === "agent") {
          this.checkedAgents.add(key);
        }
        // Asked but not answered, or the read failed: unknown, so no mark.
        const mark = parsed.get(key) ?? null;
        if (mark) this.marks.set(key, mark);
        else if (!this.marks.delete(key)) continue;
        changed = true;
      }
      if (changed) this.emit();
    }
    if (this.pending.size > 0) this.queue([]);
  }

  private async flushSeen(): Promise<void> {
    const batch = [...this.pendingSeen.values()];
    this.pendingSeen.clear();
    for (const { anchor, atHead, conversation, source, gateway } of batch) {
      // Captured under another Gateway, operator or epoch: record nothing.
      if (this.disposed || this.source?.key !== source) continue;
      const args = atHead && conversation.kind === "agent"
        ? { kind: "agent", agentId: conversation.agentId, sessionId: conversation.sessionId, atHead: true }
        : anchor ? anchorArgs(anchor) : null;
      if (!args) continue;
      if (isBridgeOnlyAuthority(gateway) || this.bridgeUnread?.isActive()) {
        if (conversation.kind === "thread" && this.bridgeUnread?.isActive()) {
          const head = this.bridgeThreadHeads.get(conversation.name);
          try {
            await this.bridgeUnread.markSeen({
              scope: "thread",
              target: conversation.name,
              threadId: head?.threadId ?? null,
              lastMessageId: anchor?.kind === "thread" ? anchor.messageId : (head?.lastMessageId ?? null),
              lastAt: anchor?.kind === "thread" ? anchor.when : (head?.lastAt ?? null),
            });
          } catch {
            // Keep cleared locally; next snapshot reconciles if needed.
          }
        }
        continue;
      }
      try {
        await this.deps.invoke("rail_seen", { expectedGatewayUrl: gateway, ...args });
      } catch {
        // Not recorded: the next check reports what the backend knows.
      }
    }
    // Keep revisions only for what is still tracked, looked at or pending.
    for (const key of [...this.seenRevision.keys()]) {
      if (!this.tracked.has(key) && !this.isLooking(key) && !this.pendingSeen.has(key)) this.seenRevision.delete(key);
    }
  }
}
