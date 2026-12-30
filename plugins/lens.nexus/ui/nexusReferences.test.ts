// The Nexus native references: @agent, #channel and a
// message id, declared by this plugin and resolved ONLY against the surface's
// exact Gateway (a Nexus conversation) or the project's own authorized Nexus
// links (a document). Missing scope, another Gateway, a roster not read for
// this source, an ambiguous name or an unloaded message is plain text; a
// click re-reads the same identity and opens its lane, channel or message.
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import * as nexus from "./nexusReferences";
import { agentAttentionEndpoint, reportLaneAttention } from "./laneAttention";
import type { NexusAgentPeekRuntime } from "./nexusAgentPeek";
import type { NexusMember } from "./model";
import type { NexusSnapshot } from "./store";

type ScopeLink = { kind: string; source: string | null; targetId: string; provider: string | null };
type Scope = {
  gateway?: string; projectId?: string; links?: readonly ScopeLink[];
  allowPeerAgentLookup?: boolean;
  allowAgentRosterLookup?: boolean;
  agentLinks?: { projectId: string; links: readonly ScopeLink[] };
};
type Entry = { id: string; label: string };
type Owner = {
  index(scope: Scope): ReadonlyMap<string, Entry> | null;
  confirm(token: string, entry: Entry, scope: Scope): Readonly<Record<string, unknown>> | null;
  subscribe?(listener: () => void): () => void;
};
type Api = {
  createNexusReferenceOwners(deps: {
    store: { getSnapshot(): NexusSnapshot; subscribe(listener: () => void): () => void };
    messages: unknown;
  }): { agent: Owner; channel: Owner; message: Owner };
  NexusLoadedMessages: new () => {
    publish(owner: object, gateway: string, rows: readonly { messageId: string; mode: "thread" | "dm"; target: string }[]): void;
    release(owner: object): void;
  };
  conversationReferenceScope(input: { mode: string; gatewayUrl?: unknown; projectId?: unknown; status: { connected: boolean; gatewayUrl?: string | null } | null }): Scope | null;
};
const api = nexus as unknown as Api;

const G = "http://127.0.0.1:4100";
const member = (name: string, agentId: string | null, extra: Partial<NexusMember> = {}): NexusMember => ({
  name, agentId, sessionId: `s_${name}`, agent: "claude", role: null, presence: "online", currentWork: null, ...extra,
});

function snapshotOf(patch: Partial<NexusSnapshot> = {}): NexusSnapshot {
  return {
    status: { configured: true, connected: true, gatewayUrl: G },
    threads: [{ name: "lens", members: [], lastAt: null }, { name: "ops", members: [], lastAt: null }],
    members: [member("tracker", "a_tracker"), member("relayer", "a_relayer"), member("principal", null, { agent: "human" }),
      member("twin", "a_twin1"), member("twin", "a_twin2")],
    runtimes: [], avatars: new Map(), conversationRevisions: {}, errors: {}, loading: false,
    sourceEpoch: 3, rosterEpoch: 3,
    ...patch,
  };
}

function owners(initial = snapshotOf()) {
  let snapshot = initial;
  const listeners = new Set<() => void>();
  const store = {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); },
  };
  const messages = new api.NexusLoadedMessages();
  const set = (next: NexusSnapshot) => { snapshot = next; for (const listener of listeners) listener(); };
  return { ...nexus.createNexusReferenceOwners({ store, messages: messages as never }), messages, set };
}

const keys = (map: ReadonlyMap<string, Entry> | null) => (map ? [...map.keys()].sort() : null);

describe("declared reference destinations", () => {
  it("opens an agent, channel, or message in the unified nexus conversation surface", () => {
    const manifest = JSON.parse(readFileSync(new URL("../lens-plugin.json", import.meta.url), "utf8"));
    expect(manifest.contributes.referenceKinds).toEqual([
      { id: "agent", title: "Agent", grammar: "at-name", surface: "nexus-conversation" },
      { id: "channel", title: "Channel", grammar: "hash-name", surface: "nexus-conversation" },
      { id: "message", title: "Message", grammar: "prefixed-hex", prefix: "m_", surface: "nexus-conversation" },
    ]);
  });
});

describe("@agent", () => {
  it("resolves a unique agent on the conversation's exact Gateway; humans and shared names are not links", () => {
    const { agent } = owners();
    expect(keys(agent.index({ gateway: G }))).toEqual(["relayer", "tracker"]);
    expect(agent.index({ gateway: "http://other" })).toBeNull();
    expect(agent.index({})).toBeNull();
  });

  // Reviewer hold R2: Gateway human kinds are namespaced ("local.human", "remote.human").
  it("never links a human member, whatever its kind's namespace", () => {
    const { agent } = owners(snapshotOf({
      members: [
        member("tracker", "a_tracker"),
        member("principal", "a_principal", { kind: "local.human" }),
        member("guest", "a_guest", { kind: "remote.human" }),
        member("plain", "a_plain", { kind: "human" }),
      ],
    }));
    expect(keys(agent.index({ gateway: G }))).toEqual(["tracker"]);
  });

  it("is plain text while this source's roster has not been read", () => {
    const { agent } = owners(snapshotOf({ rosterEpoch: 2 }));
    expect(agent.index({ gateway: G })).toBeNull();
  });

  it("a click opens that agent's lane on that Gateway, and refuses once the identity changed", () => {
    const state = owners();
    const entry = state.agent.index({ gateway: G })!.get("tracker")!;
    expect(state.agent.confirm("tracker", entry, { gateway: G })).toMatchObject({
      sideChat: { surfaceId: "nexus-conversation", params: {
        mode: "session", target: "tracker", agentId: "a_tracker", sessionId: "s_tracker", gatewayUrl: G,
      } },
    });
    state.set(snapshotOf({ members: [member("tracker", "a_other")] }));
    expect(state.agent.confirm("tracker", entry, { gateway: G })).toBeNull();
  });

  it("in a document, resolves only through the project's own authorized agent link on the connected Gateway", () => {
    const { agent } = owners();
    const link = (targetId: string, source: string | null = G) => ({ kind: "nexus-agent", source, targetId, provider: "lens.nexus" });
    expect(keys(agent.index({ projectId: "p1", links: [link("a_tracker")] }))).toEqual(["tracker"]);
    expect(agent.index({ projectId: "p1", links: [] })?.size ?? 0).toBe(0);
    expect(agent.index({ projectId: "p1", links: [link("a_tracker", "http://other")] })?.size ?? 0).toBe(0);
    expect(agent.index({ projectId: "p1", links: [link("a_twin1"), link("a_twin2")] })?.size ?? 0).toBe(0);
  });

  it("a projectless surface's lookup-only agent links resolve agents only, never channels or messages", () => {
    const { agent, channel, message } = owners();
    const agentLink = (targetId: string) => ({ kind: "nexus-agent", source: G, targetId, provider: "lens.nexus" });
    const lookup = { agentLinks: { projectId: "p1", links: [agentLink("a_tracker"), { kind: "nexus-thread", source: G, targetId: "ops", provider: "lens.nexus" }] } };
    expect(keys(agent.index(lookup))).toEqual(["tracker"]);
    expect(agent.index({ agentLinks: { projectId: "p1", links: [] } })?.size ?? 0).toBe(0);
    expect(channel.index(lookup)).toBeNull();
    expect(message.index(lookup)).toBeNull();
    const entry = agent.index(lookup)!.get("tracker")!;
    expect(agent.confirm("tracker", entry, lookup)).toMatchObject({ sideChat: { params: { agentId: "a_tracker" } } });
  });

  it("indexes the qualified peer and its short alias, but vetoes short names shared across the visible roster", () => {
    const box = member("box@other-computer", "a_box", { node: "other-computer", remote: true });
    const teamBox = member("box@team", "a_team_box", { node: "team", remote: true });
    const transient = member("BOX", "a_local_box", { sessionId: "" });
    const bad = member("bad@unknown", "a_bad", { remote: true });
    const scope = { gateway: G };
    const state = owners(snapshotOf({ members: [box, bad, member("Implementer", "a_implementer")] }));
    expect(keys(state.agent.index(scope))).toEqual(["Implementer", "box", "box@other-computer"]);
    expect(state.agent.index(scope)?.get("implementer")).toBeUndefined();
    const alias = state.agent.index(scope)!.get("box")!;
    expect(alias).toBe(state.agent.index(scope)!.get("box@other-computer"));
    expect(alias.label).toBe("box@other-computer");
    expect(state.agent.confirm("box", alias, scope)).toMatchObject({
      sideChat: { params: { mode: "dm", target: "box@other-computer", agentId: "a_box", node: "other-computer" } },
    });

    state.set(snapshotOf({ members: [box, teamBox, bad] }));
    expect(keys(state.agent.index(scope))).toEqual(["box@other-computer", "box@team"]);
    expect(state.agent.confirm("box", alias, scope)).toBeNull();
    expect(state.agent.confirm("box@other-computer", alias, scope)).not.toBeNull();

    state.set(snapshotOf({ members: [box, transient] }));
    expect(keys(state.agent.index(scope))).toEqual(["box@other-computer"]);
    expect(state.agent.confirm("box", alias, scope)).toBeNull();

    state.set(snapshotOf({ members: [teamBox] }));
    expect(state.agent.index(scope)?.get("box")?.label).toBe("box@team");
    expect(state.agent.confirm("box", alias, scope)).toBeNull();
  });

  it("fails closed during an authority handoff and refuses a pre-handoff chip after the roster returns", () => {
    const box = member("box@other-computer", "a_box", { node: "other-computer", remote: true });
    const scope = { gateway: G };
    const state = owners(snapshotOf({ members: [box] }));
    const alias = state.agent.index(scope)!.get("box")!;
    state.set(snapshotOf({ members: [box], errors: { members: "Roster refresh failed" } }));
    expect(state.agent.index(scope)).toBeNull();
    expect(state.agent.confirm("box", alias, scope)).toBeNull();
    state.set(snapshotOf({ members: [box], gatewayOffline: true }));
    expect(state.agent.index(scope)).toBeNull();
    state.set(snapshotOf({ members: [box], sourceEpoch: 4, rosterEpoch: 3 }));
    expect(state.agent.index(scope)).toBeNull();
    state.set(snapshotOf({ members: [box], sourceEpoch: 4, rosterEpoch: 4 }));
    expect(state.agent.index(scope)?.get("box")?.label).toBe("box@other-computer");
    expect(state.agent.confirm("box", alias, scope)).toBeNull();
  });

  it("extends a bound project comment scope only to peers on its current owned Gateway", () => {
    const box = member("box@other-computer", "a_box", { node: "other-computer", remote: true });
    const localNamesake = member("Box", "a_local_box");
    const linked = member("tracker", "a_tracker");
    const unlinked = member("scribe", "a_scribe");
    const state = owners(snapshotOf({ members: [box, localNamesake, linked, unlinked] }));
    const authorized = { kind: "nexus-agent", targetId: linked.agentId!, source: G, provider: "lens.nexus" };
    const project = { projectId: "p1", links: [authorized] };
    expect(keys(state.agent.index(project))).toEqual(["tracker"]);
    const commentScope = { ...project, allowPeerAgentLookup: true };
    expect(keys(state.agent.index(commentScope))).toEqual(["box@other-computer", "tracker"]);
    expect(state.agent.confirm("box@other-computer", state.agent.index(commentScope)!.get("box@other-computer")!, commentScope))
      .toMatchObject({ sideChat: { params: { mode: "dm", projectId: "p1", node: "other-computer" } } });

    const channelLink = { kind: "nexus-thread", source: G, targetId: "ops", provider: "lens.nexus" };
    expect(keys(state.agent.index({ ...commentScope, links: [channelLink] }))).toEqual(["box@other-computer"]);
    expect(keys(state.agent.index({ ...commentScope, links: [{ ...channelLink, source: "http://other" }] }))).toEqual([]);
    expect(keys(state.agent.index({ ...commentScope, links: [{ ...channelLink, provider: "unrelated" }] }))).toEqual([]);
    expect(keys(state.agent.index({ ...commentScope, links: [{ ...channelLink, kind: "unrelated" }] }))).toEqual([]);
    expect(keys(state.agent.index({
      allowPeerAgentLookup: true,
      agentLinks: { projectId: "p1", links: [authorized, channelLink] },
    }))).toEqual(["tracker"]);

    state.set(snapshotOf({ members: [box, linked, unlinked] }));
    expect(keys(state.agent.index(commentScope))).toEqual(["box", "box@other-computer", "tracker"]);
    const alias = state.agent.index(commentScope)!.get("box")!;
    expect(state.agent.confirm("box", alias, commentScope)).toMatchObject({
      sideChat: { params: { mode: "dm", target: "box@other-computer", node: "other-computer" } },
    });
  });

  it("lets a document opt into lookup-only roster @agents (including bridge://local) while keeping channels, messages, and unlinked/projectless scopes strict", () => {
    const bridgeSnap = snapshotOf({
      status: { configured: true, connected: true, gatewayUrl: "bridge://local" },
      members: [
        member("checker", "a_checker", { agent: "codex", jobRole: "security", currentWork: "checking rights" }),
        member("coordinator", "a_coordinator", { agent: "claude" }),
        member("principal", null, { agent: "human" }),
        member("twin", "a_twin1"),
        member("twin", "a_twin2"),
      ],
      threads: [{ name: "lens", members: [], lastAt: null }],
    });
    const state = owners(bridgeSnap);
    const legacyLink = { kind: "nexus-agent", source: G, targetId: "a_coordinator", provider: null };
    const strictScope: Scope = { projectId: "p1", links: [legacyLink] };
    expect(state.agent.index(strictScope)?.size ?? 0).toBe(0);

    const rosterScope: Scope = { projectId: "p1", links: [legacyLink], allowAgentRosterLookup: true };
    const index = state.agent.index(rosterScope);
    expect(keys(index)).toEqual(["checker", "coordinator"]);
    expect(index?.get("unknown")).toBeUndefined();
    expect(state.agent.peek?.("checker", index!.get("checker")!, rosterScope, new AbortController().signal)).toEqual({
      type: "agent",
      name: "checker",
      harness: "codex",
      jobRole: "security",
      authRole: "agent",
      state: "online",
      work: "checking rights",
    });
    // Channels and messages remain strictly restricted on documents.
    expect(state.channel.index(rosterScope)?.size ?? 0).toBe(0);
    expect(state.message.index(rosterScope)).toBeNull();
    // Without projectId or inside agentLinks, allowAgentRosterLookup does not widen scope.
    expect(state.agent.index({ allowAgentRosterLookup: true })).toBeNull();
    expect(state.agent.index({
      allowAgentRosterLookup: true,
      agentLinks: { projectId: "p1", links: [] },
    })?.size ?? 0).toBe(0);
  });

  it("preserves peer node across @agent confirm, attention peek, and openPeekSession even on same-ID collision", async () => {
    const local = member("implementer", "a_shared", { sessionId: "s_shared" });
    const remote = member("implementer@box2", "a_shared", { sessionId: "s_shared", remote: true, node: "box2" });
    let snapshot = snapshotOf({
      status: { configured: true, connected: true, gatewayUrl: G, writeAuthenticated: true },
      members: [local, remote],
    });
    const store = { getSnapshot: () => snapshot, subscribe: () => () => undefined };
    const messages = new api.NexusLoadedMessages();
    const send = vi.fn(async () => undefined);
    const openAgentSession = vi.fn();
    const sessionLaneKey = vi.fn((target: string, auth?: { agentId: string; sessionId: string; node?: string }) =>
      auth?.node ? `${target}@${auth.node}` : target,
    );
    const agentPeek = {
      store,
      sessionStream: { getSnapshot: () => ({ rows: new Map(), queueCommands: new Map(), turnActive: false }), subscribe: () => () => undefined },
      hookRequests: { watchLane: () => () => undefined, forLane: () => [], subscribe: () => () => undefined, reply: vi.fn(), alwaysAllow: vi.fn() },
      identityName: () => "principal",
      sessionLaneKey,
      sessionConversationRows: () => [],
      send,
      openAgentSession,
    } as unknown as NexusAgentPeekRuntime;

    const ownersMap = nexus.createNexusReferenceOwners({ store, messages: messages as never, agentPeek });
    expect(ownersMap.agent.index({ gateway: G })?.get("implementer")).toBeUndefined();
    const remoteEntry = ownersMap.agent.index({ gateway: G })!.get("implementer@box2")!;
    expect(ownersMap.agent.confirm("implementer@box2", remoteEntry, { gateway: G })).toMatchObject({
      sideChat: {
        surfaceId: "nexus-conversation",
        title: "\u2709 implementer@box2",
        params: { mode: "dm", target: "implementer@box2", agentId: "a_shared", sessionId: "s_shared", gatewayUrl: G, node: "box2" },
        chatBinding: { target: { mode: "dm", target: "implementer@box2", agentId: "a_shared", sessionId: "s_shared", gatewayUrl: G, node: "box2" } },
      },
    });

    const releaseLocalWaiting = reportLaneAttention(agentAttentionEndpoint(G, local)!, "waiting", 1);
    try {
      expect(ownersMap.agent.peek?.("implementer@box2", remoteEntry, { gateway: G }, new AbortController().signal)).toMatchObject({
        type: "agent",
        name: "implementer@box2",
        state: "online",
      });
    } finally {
      releaseLocalWaiting();
    }

    const session = ownersMap.agent.openPeekSession?.("implementer@box2", remoteEntry, { gateway: G });
    expect(session).toBeTruthy();
    const unsub = session!.subscribe(() => undefined);
    await session!.getSnapshot()!.send!("hello peer");
    expect(send).toHaveBeenCalledWith("session", "implementer@box2", "hello peer", {
      sessionAuthority: { gatewayUrl: G, agentId: "a_shared", sessionId: "s_shared", node: "box2" },
    });
    expect(sessionLaneKey).toHaveBeenCalledWith("implementer@box2", {
      gatewayUrl: G,
      agentId: "a_shared",
      sessionId: "s_shared",
      node: "box2",
    });
    session!.getSnapshot()!.openMain!();
    expect(openAgentSession).toHaveBeenCalledWith("implementer@box2", {
      agentId: "a_shared",
      sessionId: "s_shared",
      node: "box2",
    });
    unsub();

    const scope = { gateway: G };
    snapshot = { ...snapshot, members: [{ ...remote, name: "implementer", remoteName: "implementer" }] };
    const alias = ownersMap.agent.index(scope)!.get("implementer")!;
    expect(ownersMap.agent.peek?.("implementer", alias, scope, new AbortController().signal))
      .toMatchObject({ type: "agent", name: "implementer@box2" });
    const aliasSession = ownersMap.agent.openPeekSession!("implementer", alias, scope)!;
    const release = aliasSession.subscribe(() => undefined);
    const oldControls = aliasSession.getSnapshot()!;
    await oldControls.send!("via short mention");
    expect(send).toHaveBeenLastCalledWith("session", "implementer@box2", "via short mention", {
      sessionAuthority: { gatewayUrl: G, agentId: "a_shared", sessionId: "s_shared", node: "box2" },
    });
    oldControls.openMain!();
    expect(openAgentSession).toHaveBeenCalledTimes(2);

    snapshot = { ...snapshot, members: [local, remote] };
    expect(ownersMap.agent.peek?.("implementer", alias, scope, new AbortController().signal)).toBeNull();
    expect(ownersMap.agent.openPeekSession!("implementer", alias, scope)).toBeNull();
    await expect(oldControls.send!("must not redirect")).rejects.toThrow();
    expect(send).toHaveBeenCalledTimes(2);
    oldControls.openMain!();
    expect(openAgentSession).toHaveBeenCalledTimes(2);
    release();
  });
});

describe("#channel", () => {
  it("resolves a channel of the conversation's Gateway and opens it", () => {
    const { channel } = owners();
    expect(keys(channel.index({ gateway: G }))).toEqual(["lens", "ops"]);
    expect(channel.index({ gateway: "http://other" })).toBeNull();
    const entry = channel.index({ gateway: G })!.get("lens")!;
    expect(channel.confirm("lens", entry, { gateway: G })).toEqual({ mode: "thread", target: "lens" });
  });

  it("in a document, resolves only a channel the project links", () => {
    const { channel } = owners();
    expect(keys(channel.index({ projectId: "p1", links: [{ kind: "nexus-thread", source: G, targetId: "ops", provider: "lens.nexus" }] }))).toEqual(["ops"]);
  });
});

describe("message id", () => {
  const id = "m_" + "c7".repeat(16);
  it("resolves only a message loaded in a conversation on the same Gateway, and lands on it", () => {
    const state = owners();
    expect(state.message.index({ gateway: G })?.size ?? 0).toBe(0);
    const surface = {};
    state.messages.publish(surface, G, [{ messageId: id, mode: "thread", target: "lens" }]);
    const entry = state.message.index({ gateway: G })!.get(id.slice(2))!;
    expect(entry.id).toBe(id);
    expect(state.message.index({ gateway: "http://other" })?.size ?? 0).toBe(0);
    expect(state.message.confirm(id.slice(2), entry, { gateway: G })).toEqual(expect.objectContaining({
      mode: "thread", target: "lens", focusMessage: id,
    }));
    state.messages.release(surface);
    expect(state.message.index({ gateway: G })?.size ?? 0).toBe(0);
    expect(state.message.confirm(id.slice(2), entry, { gateway: G })).toBeNull();
  });
});

describe("the conversation's scope", () => {
  it("is its captured Gateway, else the connected one; nothing when not connected", () => {
    const status = { connected: true, gatewayUrl: G };
    expect(api.conversationReferenceScope({ mode: "thread", status })).toEqual({ gateway: G });
    expect(api.conversationReferenceScope({ mode: "session", gatewayUrl: G, status, projectId: "p1" })).toEqual({ gateway: G, projectId: "p1" });
    expect(api.conversationReferenceScope({ mode: "session", gatewayUrl: "http://other", status })).toEqual({ gateway: "http://other" });
    expect(api.conversationReferenceScope({ mode: "thread", status: { connected: false, gatewayUrl: G } })).toBeNull();
  });
});

describe("a full message id written anywhere (hand check)", () => {
  // The kind existed, but its owner knew only ids a mounted channel or DM had
  // loaded, so a full id in an agent lane or a card stayed plain code. A full
  // id (m_ and 32 hex) on the connected Gateway is read once by id (the
  // existing read_message verb) and becomes the message chip once it answers.
  const id = "m_" + "0123456789abcdef".repeat(2);
  function withReader(read: (id: string) => Promise<unknown>) {
    const store = { getSnapshot: () => snapshotOf(), subscribe: () => () => undefined };
    const messages = new api.NexusLoadedMessages();
    const create = api.createNexusReferenceOwners as unknown as (deps: unknown) => { message: Owner & { peek?: (...args: unknown[]) => unknown } };
    return create({ store, messages, readMessage: read }).message;
  }

  it("is read by id, then resolves to its channel, opens there at the message, and peeks its sender and text", async () => {
    const reads: string[] = [];
    const message = withReader(async (asked) => {
      reads.push(asked);
      return { from: "inspector", scope: "thread", thread: "lens", body: "Official c41b7476 HELD on three P1s", createdAt: 1 };
    });
    let notified = 0;
    message.subscribe?.(() => { notified += 1; });
    // First drawn: read once, not yet a link.
    expect(message.index({ gateway: G })?.get(id.slice(2))).toBeUndefined();
    expect(message.index({ gateway: G })?.get(id.slice(2))).toBeUndefined();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(reads).toEqual([id]);
    expect(notified).toBeGreaterThan(0);
    const entry = message.index({ gateway: G })!.get(id.slice(2))!;
    expect(entry).toEqual({ id, label: "# lens" });
    expect(message.confirm(id.slice(2), entry, { gateway: G })).toEqual(expect.objectContaining({ mode: "thread", target: "lens", focusMessage: id }));
    const peek = await message.peek?.(id.slice(2), entry, { gateway: G }, new AbortController().signal);
    expect(peek).toEqual(expect.objectContaining({ type: "message", from: "inspector", where: "#lens", text: "Official c41b7476 HELD on three P1s" }));
  });

  it("a short id, another Gateway, or an id this operator cannot read stays plain", async () => {
    const message = withReader(async () => { throw new Error("not found"); });
    expect(message.index({ gateway: G })?.get(id.slice(2))).toBeUndefined();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(message.index({ gateway: G })?.get(id.slice(2))).toBeUndefined();
    expect(message.index({ gateway: G })?.get("9cbf2f79")).toBeUndefined();
    expect(message.index({ gateway: "http://other" })).toBeNull();
  });
});

describe("messages read by id are kept bounded (reviewer P2)", () => {
  it("keeps at most READ_BY_ID_MAX answers, the oldest evicted and read again when drawn", async () => {
    const reads: string[] = [];
    const store = { getSnapshot: () => snapshotOf(), subscribe: () => () => undefined };
    const create = api.createNexusReferenceOwners as unknown as (deps: unknown) => { message: Owner };
    const message = create({ store, messages: new api.NexusLoadedMessages(), readMessage: async (asked: string) => {
      reads.push(asked);
      return { from: "inspector", scope: "thread", thread: "lens", body: "x", createdAt: 1 };
    } }).message;
    const max = (nexus as unknown as { READ_BY_ID_MAX: number }).READ_BY_ID_MAX;
    const token = (n: number) => n.toString(16).padStart(32, "0");
    for (let n = 1; n <= max + 5; n += 1) message.index({ gateway: G })?.get(token(n));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(reads).toHaveLength(max + 5);
    // The first ones were evicted: drawing them reads again; a recent one does not.
    message.index({ gateway: G })?.get(token(1));
    message.index({ gateway: G })?.get(token(max + 5));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(reads).toHaveLength(max + 6);
    expect(reads.at(-1)).toBe(`m_${token(1)}`);
  });

  it("caps concurrent readMessage flights at READ_BY_ID_MAX_CONCURRENT and coalesces notifications", async () => {
    let active = 0;
    let peakActive = 0;
    const resolvers: Array<() => void> = [];
    const store = { getSnapshot: () => snapshotOf(), subscribe: () => () => undefined };
    const create = api.createNexusReferenceOwners as unknown as (deps: unknown) => { message: Owner };
    const message = create({
      store,
      messages: new api.NexusLoadedMessages(),
      readMessage: async () => {
        active += 1;
        peakActive = Math.max(peakActive, active);
        await new Promise<void>((resolve) => { resolvers.push(resolve); });
        active -= 1;
        return { from: "inspector", scope: "thread", thread: "lens", body: "ok", createdAt: 1 };
      },
    }).message;
    let notifications = 0;
    const unsub = message.subscribe?.(() => { notifications += 1; });
    const maxConcurrent = (nexus as unknown as { READ_BY_ID_MAX_CONCURRENT: number }).READ_BY_ID_MAX_CONCURRENT;
    expect(maxConcurrent).toBe(2);
    const token = (n: number) => n.toString(16).padStart(32, "0");
    for (let n = 1; n <= 8; n += 1) message.index({ gateway: G })?.get(token(n));
    expect(peakActive).toBe(maxConcurrent);
    expect(resolvers).toHaveLength(maxConcurrent);
    // Resolve the first batch simultaneously: both completions coalesce into one microtask notify.
    const batch = resolvers.splice(0, maxConcurrent);
    for (const resolve of batch) resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(notifications).toBe(1);
    expect(peakActive).toBe(maxConcurrent);
    // Drain the rest.
    while (resolvers.length > 0) {
      for (const resolve of resolvers.splice(0)) resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(peakActive).toBe(maxConcurrent);
    expect(message.index({ gateway: G })?.get(token(8))).toBeDefined();
    unsub?.();
  });

  it("a retained full-ID index cannot start a read during unproved same-Gateway sign-in", () => {
    const initial = snapshotOf();
    let snapshot = initial;
    const store = { getSnapshot: () => snapshot, subscribe: () => () => undefined };
    const calls: string[] = [];
    const create = api.createNexusReferenceOwners as unknown as (deps: unknown) => { message: Owner };
    const { message } = create({
      store,
      messages: new api.NexusLoadedMessages(),
      readMessage: async (id: string) => { calls.push(id); return null; },
    });
    const retained = message.index({ gateway: G });
    expect(retained).not.toBeNull();
    snapshot = { ...initial, sourceEpoch: (initial.sourceEpoch ?? 0) + 1, rosterEpoch: null };
    expect(message.index({ gateway: G })).toBeNull();
    retained?.get("11111111111111111111111111111111");
    expect(calls).toEqual([]);
  });

  it("retires queued and cached readMessage work when authority/sourceEpoch changes on the same Gateway", async () => {
    let epoch = 1;
    let operatorName = "approver";
    const dispatched: Array<{ id: string; gateway?: string }> = [];
    const resolvers: Array<() => void> = [];
    const store = {
      getSnapshot: () => ({
        ...snapshotOf(),
        sourceEpoch: epoch,
        rosterEpoch: epoch,
        status: {
          connected: true,
          gatewayUrl: G,
          writeAuthenticated: true,
          localOperatorName: operatorName,
          localOperatorProject: "lens",
        },
      }),
      subscribe: () => () => undefined,
    };
    const create = api.createNexusReferenceOwners as unknown as (deps: unknown) => { message: Owner };
    const message = create({
      store,
      messages: new api.NexusLoadedMessages(),
      readMessage: async (id: string, expectedGatewayUrl?: string) => {
        dispatched.push({ id, gateway: expectedGatewayUrl });
        await new Promise<void>((resolve) => { resolvers.push(resolve); });
        return { from: "inspector", scope: "thread", thread: "lens", body: `secret for ${operatorName}`, createdAt: 1 };
      },
    }).message;

    const token = (n: number) => n.toString(16).padStart(32, "0");
    // Queue 5 IDs under approver (2 in-flight, 3 queued).
    for (let n = 1; n <= 5; n += 1) message.index({ gateway: G })?.get(token(n));
    expect(dispatched).toHaveLength(2);
    expect(dispatched.every((call) => call.gateway === G)).toBe(true);

    // Same-Gateway operator sign-in advances sourceEpoch & operatorName.
    epoch = 2;
    operatorName = "implementer";

    // Complete the 2 old in-flight reads; queued IDs 3..5 must NOT dispatch and old answers must NOT populate reviewer's cache.
    for (const resolve of resolvers.splice(0)) resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(dispatched).toHaveLength(2);
    expect(message.index({ gateway: G })?.get(token(1))).toBeUndefined();
    // That read triggered a fresh clerk-scoped lookup for token(1), not approver's cached answer.
    expect(dispatched).toHaveLength(3);
  });
});

describe("@agent jobRole & authRole metadata projection", () => {
  it("projects jobRole onto scoped entries and jobRole + authRole onto agent peek", async () => {
    const state = owners(
      snapshotOf({
        members: [
          member("mentor", "a_mentor", {
            tier: "agent",
            kind: "agent",
            jobRole: "builder-ui",
            currentWork: "Polishing T-646",
          }),
        ],
      }),
    );
    const entry = state.agent.index({ gateway: G })!.get("mentor")!;
    expect(entry).toEqual({ id: JSON.stringify([G, 3, "a_mentor", "s_mentor", null]), label: "mentor", jobRole: "builder-ui" });

    const peek = await (
      state.agent as Owner & {
        peek?: (
          token: string,
          entry: Entry,
          scope: Scope,
          signal: AbortSignal,
        ) => Promise<unknown>;
      }
    ).peek?.("mentor", entry, { gateway: G }, new AbortController().signal);
    expect(peek).toEqual({
      type: "agent",
      name: "mentor",
      harness: "claude",
      jobRole: "builder-ui",
      authRole: "agent",
      state: "online",
      work: "Polishing T-646",
    });
  });

  it("ignores volatile presence, currentWork, subagents, and conversationRevisions churn in reference subscriptions", () => {
    const base = snapshotOf({
      members: [member("tracker", "a_tracker", { presence: "online", currentWork: "idle", jobRole: "pm" })],
    });
    const state = owners(base);
    const onAgent = vi.fn();
    const onChannel = vi.fn();
    const onMessage = vi.fn();
    const unsubAgent = state.agent.subscribe!(onAgent);
    const unsubChannel = state.channel.subscribe!(onChannel);
    const unsubMessage = state.message.subscribe!(onMessage);

    // Volatile fleet status churn must NOT notify scoped reference listeners.
    state.set({
      ...base,
      members: [member("tracker", "a_tracker", { presence: "busy", currentWork: "triaging", jobRole: "pm", subagents: [{ id: "sub1" } as never] })],
      conversationRevisions: { "thread:lens": 12 },
    });
    expect(onAgent).not.toHaveBeenCalled();
    expect(onChannel).not.toHaveBeenCalled();
    expect(onMessage).not.toHaveBeenCalled();

    // Structural agent change (jobRole or rename) MUST notify agent listeners only.
    state.set({
      ...base,
      members: [member("tracker", "a_tracker", { presence: "busy", currentWork: "triaging", jobRole: "reviewer" })],
    });
    expect(onAgent).toHaveBeenCalledTimes(1);
    expect(onChannel).not.toHaveBeenCalled();
    expect(onMessage).not.toHaveBeenCalled();

    // Structural channel list change MUST notify channel listeners only.
    state.set({
      ...base,
      members: [member("tracker", "a_tracker", { presence: "busy", currentWork: "triaging", jobRole: "reviewer" })],
      threads: [...base.threads, { name: "design", members: [], lastAt: null }],
    });
    expect(onAgent).toHaveBeenCalledTimes(1);
    expect(onChannel).toHaveBeenCalledTimes(1);
    expect(onMessage).not.toHaveBeenCalled();

    // Authority/epoch change notifies all three owners.
    state.set({
      ...base,
      sourceEpoch: 4,
      rosterEpoch: 4,
    });
    expect(onAgent).toHaveBeenCalledTimes(2);
    expect(onChannel).toHaveBeenCalledTimes(2);
    expect(onMessage).toHaveBeenCalledTimes(1);

    unsubAgent();
    unsubChannel();
    unsubMessage();
  });
});
