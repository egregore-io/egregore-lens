// The Nexus native references (Owner 2026-11-25): `@agent`, `#channel` and a
// message id in any chat or document. They are this plugin's declared
// reference kinds (lens-plugin.json contributes.referenceKinds): the host
// finds the tokens with its own grammar; this module answers, for ONE
// surface's scope, which of them name something, and confirms the same
// identity again on click. It reads only the store's projection of the
// CONNECTED Gateway (and, in a document, the project's own Nexus links); a
// token it cannot name exactly is plain text.
import type {
  ReferencePeekData,
  ReferenceScope,
  ReferenceScopeLink,
  ScopedReferenceEntry,
  ScopedReferenceProvider,
} from "@/ui/features/references/references";
import type { ProjectIntegrationRuntimeLink } from "@/ports/extensions/ProjectIntegrationPort";
import { isHumanMember, remoteNodeOf, visibleMembers, type NexusMember, type NexusStatus } from "./model";
import { resolveNexusLink } from "./ProjectNexusIntegration";
import { exactAgentSideChatTarget } from "./exactAgentSideChat";
import { createNexusAgentPeekSession, type NexusAgentPeekRuntime } from "./nexusAgentPeek";
import { createNexusChannelPeekSession, type NexusChannelPeekRuntime } from "./nexusChannelPeek";
import { NEXUS_AGENT_LINK_KIND, NEXUS_THREAD_LINK_KIND } from "./projectNexusLinkWrite";
import { membershipThread, type NexusSnapshot } from "./store";
import { agentAttentionEndpoint, laneAttentionOf, subscribeLaneAttention } from "./laneAttention";

type StoreView = {
  getSnapshot(): NexusSnapshot;
  subscribe(listener: () => void): () => void;
  /** The existing `thread_history` read (a channel peek's latest messages). */
  threadHistory?(
    name: string,
    limit?: number,
    expectedGatewayUrl?: string,
  ): Promise<readonly { messageId?: string | null; from: string; when: number; summary: string | null; body: string }[]>;
};

/** A loaded message; `from`, `when` and `text` feed its hover peek (sender, when, first lines). */
type LoadedMessage = Readonly<{
  messageId: string;
  mode: "thread" | "dm";
  target: string;
  from?: string;
  when?: number;
  text?: string;
}>;

const PEEK_TEXT = 600;

// At most this many loaded messages per mounted conversation are linkable.
const LOADED_PER_SURFACE = 500;
const MESSAGE_PREFIX = "m_";

/**
 * The messages mounted conversations have loaded, per Gateway: a message id
 * resolves only while a conversation on the same Gateway shows it.
 */
export class NexusLoadedMessages {
  private readonly surfaces = new Map<object, { gateway: string; rows: ReadonlyMap<string, LoadedMessage> }>();
  private readonly listeners = new Set<() => void>();
  private revision = 0;
  private views = new Map<string, ReadonlyMap<string, LoadedMessage>>();

  publish(owner: object, gateway: string, rows: readonly LoadedMessage[]): void {
    const next = new Map<string, LoadedMessage>();
    for (const row of rows.slice(-LOADED_PER_SURFACE)) {
      if (row.messageId.startsWith(MESSAGE_PREFIX)) next.set(row.messageId, row);
    }
    const current = this.surfaces.get(owner);
    if (current && current.gateway === gateway && sameRows(current.rows, next)) return;
    this.surfaces.set(owner, { gateway, rows: next });
    this.changed();
  }

  release(owner: object): void {
    if (this.surfaces.delete(owner)) this.changed();
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** id -> where it is loaded, for one Gateway; an id loaded in two different places names neither. */
  forGateway(gateway: string): ReadonlyMap<string, LoadedMessage> {
    const cached = this.views.get(gateway);
    if (cached) return cached;
    const found = new Map<string, LoadedMessage | null>();
    for (const surface of this.surfaces.values()) {
      if (surface.gateway !== gateway) continue;
      for (const [id, row] of surface.rows) {
        const seen = found.get(id);
        if (seen === undefined) found.set(id, row);
        else if (seen && (seen.mode !== row.mode || seen.target !== row.target)) found.set(id, null);
      }
    }
    const view = new Map<string, LoadedMessage>();
    for (const [id, row] of found) if (row) view.set(id, row);
    this.views.set(gateway, view);
    return view;
  }

  get version(): number {
    return this.revision;
  }

  private changed(): void {
    this.revision += 1;
    this.views = new Map();
    for (const listener of this.listeners) listener();
  }
}

// One registry per activation (its UI object): a new activation starts empty.
const registries = new WeakMap<object, NexusLoadedMessages>();

export function loadedMessagesOf(ui: object): NexusLoadedMessages {
  let registry = registries.get(ui);
  if (!registry) {
    registry = new NexusLoadedMessages();
    registries.set(ui, registry);
  }
  return registry;
}

function sameRows(a: ReadonlyMap<string, LoadedMessage>, b: ReadonlyMap<string, LoadedMessage>): boolean {
  if (a.size !== b.size) return false;
  for (const [id, row] of b) {
    const other = a.get(id);
    if (!other || other.mode !== row.mode || other.target !== row.target || other.from !== row.from || other.when !== row.when || other.text !== row.text) return false;
  }
  return true;
}

/** The scope a Nexus conversation gives the references in it: its captured Gateway, else the connected one. */
export function conversationReferenceScope(input: {
  mode: string;
  gatewayUrl?: unknown;
  projectId?: unknown;
  status: Pick<NexusStatus, "connected" | "gatewayUrl"> | null;
}): ReferenceScope | null {
  if (input.status?.connected !== true) return null;
  const captured =
    (input.mode === "session" || input.mode === "thread") &&
    typeof input.gatewayUrl === "string" &&
    input.gatewayUrl.trim()
      ? input.gatewayUrl
      : null;
  const gateway = captured ?? input.status.gatewayUrl ?? null;
  if (!gateway) return null;
  const projectId = typeof input.projectId === "string" && input.projectId.trim() ? input.projectId : null;
  return { gateway, ...(projectId ? { projectId } : {}) };
}

/** The connected Gateway whose roster this source has read, or null. */
function readGateway(snapshot: NexusSnapshot): string | null {
  const status = snapshot.status;
  if (status?.connected !== true || !status.gatewayUrl) return null;
  if (snapshot.rosterEpoch == null || snapshot.rosterEpoch !== (snapshot.sourceEpoch ?? 0)) return null;
  return status.gatewayUrl;
}

function asRuntimeLink(link: ReferenceScopeLink, projectId: string): ProjectIntegrationRuntimeLink {
  return {
    id: `${link.kind}:${link.targetId}`,
    project_id: projectId,
    kind: link.kind,
    source: link.source,
    target_id: link.targetId,
    role: "",
    created_at: 0,
    updated_at: 0,
    metadata: {},
    provider_id: link.provider,
    integration_id: null,
  };
}

type Built = Readonly<{ gateway: string; entries: ReadonlyMap<string, ScopedReferenceEntry> }>;

/** Names that occur once keep their entry; a name two identities share names neither. */
function uniqueBy<T>(
  items: readonly T[],
  name: (item: T) => string,
  identity: (item: T) => string,
  label: (item: T) => string,
  extra?: (item: T) => Partial<ScopedReferenceEntry> | null | undefined,
) {
  const byName = new Map<string, { item: T; id: string } | null>();
  for (const item of items) {
    const key = name(item);
    const id = identity(item);
    const seen = byName.get(key);
    if (seen === undefined) byName.set(key, { item, id });
    else if (seen && seen.id !== id) byName.set(key, null);
  }
  const entries = new Map<string, ScopedReferenceEntry>();
  for (const [key, hit] of byName) {
    if (!hit) continue;
    const more = extra?.(hit.item);
    entries.set(key, { id: hit.id, label: label(hit.item), ...(more ?? {}) });
  }
  return entries;
}

function agentsFor(snapshot: NexusSnapshot, scope: ReferenceScope): { gateway: string; members: NexusMember[] } | null {
  const gateway = readGateway(snapshot);
  if (!gateway) return null;
  if (scope.gateway !== undefined) {
    if (scope.gateway !== gateway) return null;
    return {
      gateway,
      members: visibleMembers(snapshot.members).filter(
        (member) => !isHumanMember(member) && Boolean(member.agentId && member.sessionId?.trim() && member.name.trim()),
      ),
    };
  }
  // A projectless surface's lookup-only agent links (T-968): agents only.
  const lookup = !scope.projectId && scope.agentLinks ? scope.agentLinks : null;
  const projectId = scope.projectId ?? lookup?.projectId;
  const links = scope.projectId ? scope.links : lookup?.links;
  if (!projectId || !links) return null;
  const members: NexusMember[] = [];
  for (const link of links) {
    if (link.kind !== NEXUS_AGENT_LINK_KIND) continue;
    const resolution = resolveNexusLink(asRuntimeLink(link, projectId), snapshot);
    if (
      resolution.state === "resolved" &&
      resolution.kind === NEXUS_AGENT_LINK_KIND &&
      !isHumanMember(resolution.member)
    ) {
      members.push(resolution.member);
    }
  }
  return { gateway, members };
}

function channelsFor(snapshot: NexusSnapshot, scope: ReferenceScope): { gateway: string; names: string[] } | null {
  const gateway = readGateway(snapshot);
  if (!gateway || snapshot.errors.threads !== undefined) return null;
  if (scope.gateway !== undefined) {
    if (scope.gateway !== gateway) return null;
    return { gateway, names: snapshot.threads.map((thread) => thread.name).filter(Boolean) };
  }
  if (!scope.projectId || !scope.links) return null;
  const names: string[] = [];
  for (const link of scope.links) {
    if (link.kind !== NEXUS_THREAD_LINK_KIND) continue;
    const resolution = resolveNexusLink(asRuntimeLink(link, scope.projectId), snapshot);
    if (resolution.state === "resolved" && resolution.kind === NEXUS_THREAD_LINK_KIND) names.push(resolution.thread.name);
  }
  return { gateway, names };
}

function scopeKey(scope: ReferenceScope): string {
  return JSON.stringify([
    scope.gateway ?? null,
    scope.projectId ?? null,
    (scope.links ?? []).map((link) => [link.kind, link.source, link.targetId]),
    scope.agentLinks
      ? [scope.agentLinks.projectId, scope.agentLinks.links.map((link) => [link.kind, link.source, link.targetId])]
      : null,
  ]);
}

const title = (mode: "thread" | "dm", target: string) => (mode === "thread" ? `# ${target}` : `✉ ${target}`);

/** One bus message read by id through the existing `read_message` verb. */
export type ReadMessage = (
  id: string,
  expectedGatewayUrl?: string,
  expectedSourceGeneration?: string,
) => Promise<{
  from?: string | null;
  scope?: string | null;
  thread?: string | null;
  body?: string | null;
  createdAt?: number | null;
} | null>;

/** At most this many messages read by id are kept (per activation). */
export const READ_BY_ID_MAX = 200;
/** Cap concurrent `nexus.read_message` bridge lookups so opening a channel never floods the bridge. */
export const READ_BY_ID_MAX_CONCURRENT = 2;
const READ_BY_ID_MAX_QUEUED = READ_BY_ID_MAX * 2;

/** A full Gateway message id (`m_` and 32 hex digits) names a message wherever it is written. */
const FULL_MESSAGE_ID = /^[0-9a-f]{32}$/;

/** The three owners this plugin binds (ctx.references.bind). */
export function createNexusReferenceOwners(deps: {
  store: StoreView;
  messages: NexusLoadedMessages;
  /** Reads a message by id (a full id written outside the conversation that loaded it). */
  readMessage?: ReadMessage;
  /** Live agent runtime for interactive agent peeks (session transcript, requests, send, main open). */
  agentPeek?: NexusAgentPeekRuntime;
  /** Live channel runtime for interactive channel peeks (latest messages and reply in place). */
  channelPeek?: NexusChannelPeekRuntime;
}): { agent: ScopedReferenceProvider; channel: ScopedReferenceProvider; message: ScopedReferenceProvider } {
  const { store, messages, readMessage, agentPeek, channelPeek } = deps;
  // Full ids read by id, per frozen Gateway + authority: the message, or null when this operator cannot read it.
  type ReadOne = NonNullable<Awaited<ReturnType<ReadMessage>>>;
  const readById = new Map<string, ReadOne | null>();
  const reading = new Set<string>();
  const readQueue: Array<{
    key: string;
    id: string;
    gateway: string;
    authority: string;
    sourceGeneration?: string;
  }> = [];
  let activeReads = 0;
  let notifyScheduled = false;
  const readListeners = new Set<() => void>();
  let readVersion = 0;
  let lastAuthority: string | null = null;
  const currentReadAuthority = (gateway: string): string | null => {
    const snapshot = store.getSnapshot();
    const status = snapshot.status;
    if (readGateway(snapshot) !== gateway || !status) return null;
    return JSON.stringify([
      gateway,
      snapshot.sourceEpoch ?? 0,
      status.sourceGeneration ?? null,
      status.writeAuthenticated === true,
      status.localOperatorName ?? null,
      status.localOperatorProject ?? null,
    ]);
  };
  const liveSnapshotAuthority = (): string | null => {
    const gw = store.getSnapshot().status?.gatewayUrl;
    return gw ? currentReadAuthority(gw) : null;
  };
  const syncReadAuthority = () => {
    const current = liveSnapshotAuthority();
    if (current === lastAuthority) return;
    lastAuthority = current;
    readById.clear();
    readQueue.length = 0;
    reading.clear();
  };
  const scheduleNotify = () => {
    if (notifyScheduled) return;
    notifyScheduled = true;
    queueMicrotask(() => {
      notifyScheduled = false;
      readVersion += 1;
      for (const listener of [...readListeners]) listener();
    });
  };
  const drainReads = () => {
    if (!readMessage) return;
    syncReadAuthority();
    while (activeReads < READ_BY_ID_MAX_CONCURRENT && readQueue.length > 0) {
      const next = readQueue.shift()!;
      if (currentReadAuthority(next.gateway) !== next.authority) {
        reading.delete(next.key);
        continue;
      }
      activeReads += 1;
      const keep = (value: ReadOne | null) => {
        if (currentReadAuthority(next.gateway) !== next.authority) return;
        readById.set(next.key, value);
        // Bounded: the oldest answers go first (a message read again is read once more).
        while (readById.size > READ_BY_ID_MAX) readById.delete(readById.keys().next().value as string);
      };
      void readMessage(next.id, next.gateway, next.sourceGeneration)
        .then((message) => keep(message && typeof message.body === "string" ? message : null))
        .catch(() => keep(null))
        .finally(() => {
          activeReads = Math.max(0, activeReads - 1);
          reading.delete(next.key);
          if (currentReadAuthority(next.gateway) === next.authority) {
            scheduleNotify();
          }
          drainReads();
        });
    }
  };
  const readOnce = (gateway: string, id: string) => {
    syncReadAuthority();
    const authority = currentReadAuthority(gateway);
    if (!readMessage || !authority) return;
    const key = `${authority}\n${id}`;
    if (readById.has(key) || reading.has(key)) return;
    if (readQueue.length >= READ_BY_ID_MAX_QUEUED) return;
    const rawGeneration = store.getSnapshot().status?.sourceGeneration;
    const sourceGeneration =
      typeof rawGeneration === "string" && rawGeneration.trim() ? rawGeneration : undefined;
    reading.add(key);
    readQueue.push({ key, id, gateway, authority, sourceGeneration });
    drainReads();
  };
  const readMessageOf = (gateway: string, id: string) => {
    syncReadAuthority();
    const authority = currentReadAuthority(gateway);
    if (!authority) return null;
    return readById.get(`${authority}\n${id}`) ?? null;
  };
  // One answer per snapshot and scope: drawing many references costs one build.
  const memo = new WeakMap<object, Map<string, Built | null>>();
  const cached = (kind: string, scope: ReferenceScope, build: (snapshot: NexusSnapshot) => Built | null): Built | null => {
    const snapshot = store.getSnapshot();
    let bySnapshot = memo.get(snapshot);
    if (!bySnapshot) {
      bySnapshot = new Map();
      memo.set(snapshot, bySnapshot);
    }
    const key = `${kind}:${kind === "message" ? `${messages.version}.${readVersion}` : ""}:${scopeKey(scope)}`;
    if (!bySnapshot.has(key)) bySnapshot.set(key, build(snapshot));
    return bySnapshot.get(key) ?? null;
  };
  const subscribeAll = (listener: () => void) => {
    const offStore = store.subscribe(listener);
    const offMessages = messages.subscribe(listener);
    readListeners.add(listener);
    return () => {
      offStore();
      offMessages();
      readListeners.delete(listener);
    };
  };

  const agents = (scope: ReferenceScope) =>
    cached("agent", scope, (snapshot) => {
      const found = agentsFor(snapshot, scope);
      if (!found) return null;
      const entries = uniqueBy(
        found.members,
        (member) => member.name,
        (member) => `${found.gateway}\n${member.agentId}\n${member.sessionId}\n${remoteNodeOf(member) ?? ""}`,
        (member) => member.name,
        (member) => (member.jobRole?.trim() ? { jobRole: member.jobRole.trim() } : null),
      );
      return { gateway: found.gateway, entries };
    });
  const agent: ScopedReferenceProvider = {
    index: (scope) => agents(scope)?.entries ?? null,
    confirm(token, entry, scope) {
      const built = agents(scope);
      const now = built?.entries.get(token);
      if (!built || !now || now.id !== entry.id) return null;
      const [, agentId, sessionId, rawNode] = now.id.split("\n");
      if (!agentId || !sessionId) return null;
      const node = rawNode || undefined;
      return {
        sideChat: exactAgentSideChatTarget(
          { gatewayUrl: built.gateway, agentId, sessionId, ...(node ? { node } : {}) },
          token,
          scope.projectId,
        ),
      };
    },
    subscribe(listener) {
      const off = subscribeAll(listener);
      const offAttention = subscribeLaneAttention(listener);
      return () => { off(); offAttention(); };
    },
    // The hover peek: the member as the roster has it (harness, presence, current work).
    peek(token, entry, scope): ReferencePeekData | null {
      const found = agentsFor(store.getSnapshot(), scope);
      const [, agentId, sessionId, rawNode] = entry.id.split("\n");
      const expectedNode = rawNode || null;
      const member = found?.members.find(
        (candidate) =>
          candidate.name === token &&
          candidate.agentId === agentId &&
          candidate.sessionId === sessionId &&
          remoteNodeOf(candidate) === expectedNode,
      );
      if (!member) return null;
      const waiting = laneAttentionOf(agentAttentionEndpoint(found?.gateway, member)) === "waiting";
      const authRole =
        member.tier?.trim() ||
        member.kind?.trim() ||
        (member.agent === "human" ? "human" : "agent");
      return {
        type: "agent",
        name: member.name,
        harness: member.agent || null,
        jobRole: member.jobRole?.trim() || null,
        authRole,
        state: waiting ? "waiting on you" : member.presence || null,
        work: member.currentWork?.trim() || null,
      };
    },
    ...(agentPeek
      ? {
          openPeekSession(token, entry, scope) {
            const [, agentId, sessionId, rawNode] = entry.id.split("\n");
            const expectedNode = rawNode || null;
            const findMember = (snapshot: NexusSnapshot) =>
              agentsFor(snapshot, scope)?.members.find(
                (candidate) =>
                  candidate.name === token &&
                  candidate.agentId === agentId &&
                  candidate.sessionId === sessionId &&
                  remoteNodeOf(candidate) === expectedNode,
              ) ?? null;
            const found = agentsFor(store.getSnapshot(), scope);
            const member = found?.members.find(
              (candidate) =>
                candidate.name === token &&
                candidate.agentId === agentId &&
                candidate.sessionId === sessionId &&
                remoteNodeOf(candidate) === expectedNode,
            );
            if (!found || !member || !agentId || !sessionId) return null;
            return createNexusAgentPeekSession(
              agentPeek,
              member.name,
              {
                gatewayUrl: found.gateway,
                agentId,
                sessionId,
                ...(expectedNode ? { node: expectedNode } : {}),
              },
              findMember,
            );
          },
        }
      : {}),
  };

  const channels = (scope: ReferenceScope) =>
    cached("channel", scope, (snapshot) => {
      const found = channelsFor(snapshot, scope);
      if (!found) return null;
      // A different operator can see a different history at the same URL.
      // The peek cache keys its reads by this entry ID.
      const entries = uniqueBy(found.names, (name) => name, (name) => `${found.gateway}\n${snapshot.sourceEpoch}\n#${name}`, (name) => title("thread", name));
      return { gateway: found.gateway, entries };
    });
  const channel: ScopedReferenceProvider = {
    index: (scope) => channels(scope)?.entries ?? null,
    confirm(token, entry, scope) {
      const now = channels(scope)?.entries.get(token);
      if (!now || now.id !== entry.id) return null;
      return { mode: "thread", target: token };
    },
    subscribe: subscribeAll,
    // The hover peek: the channel's latest two messages, read only when the peek opens.
    async peek(token, entry, scope, signal): Promise<ReferencePeekData | null> {
      const built = channels(scope);
      if (signal.aborted || !built || built.entries.get(token)?.id !== entry.id || !store.threadHistory) return null;
      const source = { gatewayUrl: built.gateway, sourceEpoch: store.getSnapshot().sourceEpoch ?? 0 };
      let rows: Awaited<ReturnType<typeof store.threadHistory>>;
      try {
        rows = await store.threadHistory(token, 2, source.gatewayUrl);
      } catch {
        return null;
      }
      const thread = membershipThread(store.getSnapshot(), token, source);
      if (signal.aborted || !thread || !Array.isArray(thread.members) || !Array.isArray(rows)) return null;
      const messages = [];
      for (const row of rows.slice(-2)) {
        const from = row?.from;
        const text = typeof row?.summary === "string" && row.summary.trim() ? row.summary : row?.body;
        if (typeof from !== "string" || !from.trim() || typeof text !== "string" || !text.trim()) return null;
        messages.push({ from, when: row.when, text: text.trim().slice(0, PEEK_TEXT) });
      }
      return { type: "channel", name: thread.name, members: thread.members.length, messages };
    },
    ...(channelPeek
      ? {
          openChannelPeekSession(token, entry, scope) {
            const built = channels(scope);
            if (!built || built.entries.get(token)?.id !== entry.id || !store.threadHistory) return null;
            const source = { gatewayUrl: built.gateway, sourceEpoch: store.getSnapshot().sourceEpoch ?? 0 };
            if (!membershipThread(store.getSnapshot(), token, source)) return null;
            return createNexusChannelPeekSession(
              {
                ...channelPeek,
                store,
              },
              token,
              source,
            );
          },
        }
      : {}),
  };

  let landing = 0;
  const loaded = (scope: ReferenceScope) =>
    cached("message", scope, (snapshot) => {
      const gateway = readGateway(snapshot);
      // Only inside a conversation of the connected Gateway, never by project alone.
      if (!gateway || scope.gateway !== gateway) return null;
      const entries = new FullIdIndex(gateway);
      for (const [id, row] of messages.forGateway(gateway)) {
        entries.set(id.slice(MESSAGE_PREFIX.length), { id, label: title(row.mode, row.target) });
      }
      return { gateway, entries };
    });
  // Loaded messages, and any full id this operator can read on the Gateway
  // (read once, by id, the first time it is drawn; a chip once it answers).
  class FullIdIndex extends Map<string, ScopedReferenceEntry> {
    constructor(private readonly gateway: string) {
      super();
    }
    override get(token: string): ScopedReferenceEntry | undefined {
      const loadedHit = super.get(token);
      if (loadedHit || !FULL_MESSAGE_ID.test(token)) return loadedHit;
      const id = `${MESSAGE_PREFIX}${token}`;
      readOnce(this.gateway, id);
      const message = readMessageOf(this.gateway, id);
      if (!message) return undefined;
      return { id, label: message.thread ? title("thread", message.thread) : title("dm", message.from ?? "") };
    }
  }
  const message: ScopedReferenceProvider = {
    index: (scope) => loaded(scope)?.entries ?? null,
    confirm(token, entry, scope) {
      const built = loaded(scope);
      const now = built?.entries.get(token);
      if (!built || !now || now.id !== entry.id) return null;
      const row = messages.forGateway(built.gateway).get(now.id);
      if (!row) {
        // A full id read by id: its channel (or the DM with its sender), landing on it.
        const read = readMessageOf(built.gateway, now.id);
        const target = read?.thread || read?.from || "";
        if (!read || !target) return null;
        landing += 1;
        return { mode: read.thread ? "thread" : "dm", target, focusMessage: now.id, focusLanding: landing };
      }
      landing += 1;
      return { mode: row.mode, target: row.target, focusMessage: row.messageId, focusLanding: landing };
    },
    subscribe: subscribeAll,
    // The overlay: the message with up to three before and after it, in its
    // channel (the existing thread_history read); a DM, or one not in the
    // channel's recent history, shows the message alone.
    async context(token, entry, scope, signal) {
      const built = loaded(scope);
      if (!built || built.entries.get(token)?.id !== entry.id) return null;
      const row = messages.forGateway(built.gateway).get(entry.id);
      const read = row ? null : readMessageOf(built.gateway, entry.id);
      const thread = row ? (row.mode === "thread" ? row.target : null) : read?.thread || null;
      const where = thread ? `#${thread}` : `DM with ${row?.target ?? read?.from ?? "someone"}`;
      const alone = row?.from && row.text
        ? [{ from: row.from, when: row.when ?? null, text: row.text, focus: true }]
        : read?.body ? [{ from: read.from || "someone", when: read.createdAt ?? null, text: read.body.slice(0, PEEK_TEXT), focus: true }] : [];
      if (!thread || !store.threadHistory) return alone.length ? { where, messages: alone } : null;
      let history: readonly { messageId?: string | null; from: string; when: number; summary: string | null; body: string }[] = [];
      try {
        history = await store.threadHistory(thread, 60, built.gateway);
      } catch {
        history = [];
      }
      if (signal.aborted) return null;
      const at = history.findIndex((item) => item.messageId === entry.id);
      if (at < 0) return alone.length ? { where, messages: alone } : null;
      return {
        where,
        messages: history.slice(Math.max(0, at - 3), at + 4).map((item, index, shown) => ({
          from: item.from,
          when: item.when,
          text: (item.body || item.summary || "").slice(0, PEEK_TEXT),
          focus: shown[index] === history[at],
        })),
      };
    },
    // The hover peek: who sent it, where, and its first lines, as the conversation loaded it.
    peek(token, entry, scope): ReferencePeekData | null {
      const built = loaded(scope);
      if (!built || built.entries.get(token)?.id !== entry.id) return null;
      const row = messages.forGateway(built.gateway).get(entry.id);
      if (!row) {
        const read = readMessageOf(built.gateway, entry.id);
        if (!read?.body) return null;
        return {
          type: "message",
          from: read.from || "someone",
          where: read.thread ? `#${read.thread}` : "DM",
          when: read.createdAt ?? null,
          text: read.body.slice(0, PEEK_TEXT),
        };
      }
      if (!row.from || !row.text) return null;
      return {
        type: "message",
        from: row.from,
        where: row.mode === "thread" ? `#${row.target}` : `DM → ${row.target}`,
        when: row.when ?? null,
        text: row.text,
      };
    },
  };

  return { agent, channel, message };
}
