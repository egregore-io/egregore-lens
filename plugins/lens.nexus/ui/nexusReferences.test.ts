// The Nexus native references (Earl 2026-11-25): @agent, #channel and a
// message id, declared by this plugin and resolved ONLY against the surface's
// exact Gateway (a Nexus conversation) or the project's own authorized Nexus
// links (a document). Missing scope, another Gateway, a roster not read for
// this source, an ambiguous name or an unloaded message is plain text; a
// click re-reads the same identity and opens its lane, channel or message.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as nexus from "./nexusReferences";
import type { NexusMember } from "./model";
import type { NexusSnapshot } from "./store";

type Scope = { gateway?: string; projectId?: string; links?: readonly { kind: string; source: string | null; targetId: string; provider: string | null }[] };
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
    members: [member("trisha", "a_trisha"), member("ray", "a_ray"), member("earl", null, { agent: "human" }),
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
  return { ...api.createNexusReferenceOwners({ store, messages }), messages, set };
}

const keys = (map: ReadonlyMap<string, Entry> | null) => (map ? [...map.keys()].sort() : null);

describe("the manifest declares the three kinds on the conversation surface", () => {
  it("agent (@), channel (#) and message (m_ id), each opening nexus-conversation", () => {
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
    expect(keys(agent.index({ gateway: G }))).toEqual(["ray", "trisha"]);
    expect(agent.index({ gateway: "http://other" })).toBeNull();
    expect(agent.index({})).toBeNull();
  });

  // Reviewer hold R2: Gateway human kinds are namespaced ("local.human", "remote.human").
  it("never links a human member, whatever its kind's namespace", () => {
    const { agent } = owners(snapshotOf({
      members: [
        member("trisha", "a_trisha"),
        member("earl", "a_earl", { kind: "local.human" }),
        member("guest", "a_guest", { kind: "remote.human" }),
        member("plain", "a_plain", { kind: "human" }),
      ],
    }));
    expect(keys(agent.index({ gateway: G }))).toEqual(["trisha"]);
  });

  it("is plain text while this source's roster has not been read", () => {
    const { agent } = owners(snapshotOf({ rosterEpoch: 2 }));
    expect(agent.index({ gateway: G })).toBeNull();
  });

  it("a click opens that agent's lane on that Gateway, and refuses once the identity changed", () => {
    const state = owners();
    const entry = state.agent.index({ gateway: G })!.get("trisha")!;
    expect(state.agent.confirm("trisha", entry, { gateway: G })).toEqual({
      mode: "session", target: "trisha", agentId: "a_trisha", sessionId: "s_trisha", gatewayUrl: G,
    });
    state.set(snapshotOf({ members: [member("trisha", "a_other")] }));
    expect(state.agent.confirm("trisha", entry, { gateway: G })).toBeNull();
  });

  it("in a document, resolves only through the project's own authorized agent link on the connected Gateway", () => {
    const { agent } = owners();
    const link = (targetId: string, source: string | null = G) => ({ kind: "nexus-agent", source, targetId, provider: "lens.nexus" });
    expect(keys(agent.index({ projectId: "p1", links: [link("a_trisha")] }))).toEqual(["trisha"]);
    expect(agent.index({ projectId: "p1", links: [] })?.size ?? 0).toBe(0);
    expect(agent.index({ projectId: "p1", links: [link("a_trisha", "http://other")] })?.size ?? 0).toBe(0);
    expect(agent.index({ projectId: "p1", links: [link("a_twin1"), link("a_twin2")] })?.size ?? 0).toBe(0);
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
