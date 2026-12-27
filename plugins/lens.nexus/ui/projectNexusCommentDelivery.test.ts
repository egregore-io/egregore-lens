// The Nexus provider's comment delivery (C35/C40) through the REAL plugin
// send path: `createProjectNexusIntegrationBinding(new NexusUi(ctx))`, with
// only the lowest TypeScript level faked (`ctx.backend.invoke`, the IPC to the
// plugin's Python backend, whose `dm_agent` verb has its own HTTP tests).
import { describe, expect, it, vi } from "vitest";
import type { PluginContext, ProjectIntegrationRuntimeLink } from "./plugin-api";
import { NexusUi } from "./runtime";
import { createProjectNexusIntegrationBinding, sendProjectNexusComment } from "./ProjectNexusIntegration";

const GATEWAY = "http://127.0.0.1:4100";

function fakeCtx(responses: Record<string, unknown>) {
  const invoke = vi.fn(async (verb: string, args?: unknown) => {
    const canned = responses[verb];
    if (canned instanceof Error) throw canned;
    if (typeof canned === "function") return (canned as (args: unknown) => unknown)(args);
    if (canned !== undefined) return canned;
    if (verb === "session_transcript") return { events: [], total: 0 };
    throw new Error(`unexpected verb ${verb}`);
  });
  const kv = new Map<string, unknown>();
  const ctx = {
    manifest: { id: "lens.nexus", name: "Nexus", version: "0.0.1" },
    backend: { invoke },
    nav: { openSurface: vi.fn() },
    storage: {
      has: (key: string) => kv.has(key),
      get: <T>(key: string, fallback?: T): T | undefined => (kv.has(key) ? (kv.get(key) as T) : fallback),
      set: async (key: string, value: unknown) => void kv.set(key, value),
      delete: async (key: string) => void kv.delete(key),
      keys: () => [...kv.keys()],
      clear: async () => kv.clear(),
    },
    events: { on: () => () => undefined },
    fail: vi.fn(),
  } as unknown as PluginContext;
  return { ctx, invoke };
}

function connected(extra: Record<string, unknown> = {}) {
  return {
    status: { configured: true, connected: true, gatewayUrl: GATEWAY, recordingMode: "gateway" },
    threads: { threads: [] },
    members: {
      members: [
        { agentId: "a_coordinator", name: "coordinator", sessionId: "s_t", agent: "claude", role: null, presence: "online", currentWork: null },
        { agentId: "a_implementer", name: "implementer", sessionId: null, agent: "codex", role: null, presence: "offline", currentWork: null },
      ],
    },
    ...extra,
  };
}

function link(fields: Partial<ProjectIntegrationRuntimeLink> = {}): ProjectIntegrationRuntimeLink {
  return {
    id: "link-1",
    project_id: "p1",
    kind: "nexus-agent",
    source: GATEWAY,
    target_id: "a_coordinator",
    role: "related",
    created_at: 1,
    updated_at: 1,
    metadata: { label: "coordinator" },
    provider_id: "lens.nexus",
    integration_id: "nexus",
    ...fields,
  } as ProjectIntegrationRuntimeLink;
}

const MESSAGE = '{"type":"message-thread","source":"action-board","payload":{"id":"T-1/TH-1","type":"task","seq":0,"content":"Check the redirect"}}';
// the operator's Action Board comment is marked as the board relaying it.
const RELAY = { source: "action-board", thread: "T-1/TH-1", author: "operator" };

async function deliver(responses: Record<string, unknown>, target = link()) {
  const { ctx, invoke } = fakeCtx(responses);
  const ui = new NexusUi(ctx);
  const binding = createProjectNexusIntegrationBinding(ui);
  const result = await binding.commentDelivery!.send({
    link: target,
    message: MESSAGE,
    idempotencyKey: "lens-comment:snap-1",
  });
  const dms = invoke.mock.calls.filter((call) => call[0] === "dm_agent");
  return { result, dms };
}

describe("Nexus comment delivery", () => {
  it("keeps the committed key and body through a lost answer and an explicit retry", async () => {
    const input = { link: link(), message: MESSAGE, idempotencyKey: "lens-comment:0123456789abcdef0123456789abcdef" };
    for (const answer of [new Error("lost"), { status: "accepted", messageId: "m_original" }]) {
      const { ctx, invoke } = fakeCtx(connected({ dm_agent: answer }));
      const provider = createProjectNexusIntegrationBinding(new NexusUi(ctx)).commentDelivery!;
      const result = await provider.send(input);
      expect(result.status).toBe(answer instanceof Error ? "unknown" : "accepted");
      expect(invoke.mock.calls.filter(([verb]) => verb === "dm_agent")).toEqual([["dm_agent", {
        agentId: "a_coordinator", name: "coordinator", expectedGatewayUrl: GATEWAY,
        message: MESSAGE, idempotencyKey: input.idempotencyKey, metadata: { relay: RELAY },
      }]]);
    }
  });

  it("tags a dictated DM without rewriting its thread envelope or delivery key", async () => {
    const { ctx, invoke } = fakeCtx(connected({ dm_agent: { status: "accepted", messageId: "m_voice" } }));
    const voiceContext = { before: "before", selection: "", after: "", cue: "sorry" } as const;
    const binding = createProjectNexusIntegrationBinding(new NexusUi(ctx));
    await binding.commentDelivery!.send({
      link: link(), message: MESSAGE, idempotencyKey: "lens-comment:snap-1", voiceContext,
    });
    expect(invoke).toHaveBeenCalledWith("dm_agent", {
      agentId: "a_coordinator", name: "coordinator", expectedGatewayUrl: GATEWAY,
      message: MESSAGE, idempotencyKey: "lens-comment:snap-1",
      metadata: { origin: "voice", voiceContext, relay: RELAY },
    });
  });
  it("DMs the linked agent by its stable id on the link's Gateway and returns the receipt", async () => {
    const { result, dms } = await deliver(
      connected({ dm_agent: { status: "accepted", messageId: "m_42", reason: "" } }),
    );
    expect(result).toEqual({ status: "accepted", messageId: "m_42" });
    expect(dms).toEqual([
      [
        "dm_agent",
        {
          agentId: "a_coordinator",
          name: "coordinator",
          message: MESSAGE,
          idempotencyKey: "lens-comment:snap-1",
          expectedGatewayUrl: GATEWAY,
          metadata: { relay: RELAY },
        },
      ],
    ]);
  });

  it("sends to an offline agent too: the bus holds it; presence is shown, not enforced", async () => {
    const { result, dms } = await deliver(
      connected({ dm_agent: { status: "accepted", messageId: "m_43", reason: "" } }),
      link({ target_id: "a_implementer" }),
    );
    expect(result).toEqual({ status: "accepted", messageId: "m_43" });
    expect(dms[0][1]).toMatchObject({ agentId: "a_implementer", name: "implementer" });
  });

  it.each([
    ["Nexus is not connected", { status: { configured: true, connected: false } }, link()],
    ["Linked on another Gateway", {}, link({ source: "http://127.0.0.1:9999" })],
    ["Not on this Gateway", {}, link({ target_id: "a_gone", metadata: { label: "gone" } })],
    ["Unresolved source — relink required", {}, link({ source: null as unknown as string })],
    ["Only linked agents receive comments", {}, link({ kind: "nexus-thread", target_id: "ops" })],
  ])("refuses before sending: %s", async (reason, overrides, target) => {
    const { result, dms } = await deliver(
      { ...connected(), ...overrides, dm_agent: { status: "accepted", messageId: "m_x" } },
      target,
    );
    expect(result).toEqual({ status: "refused", reason });
    expect(dms).toEqual([]);
  });

  it("L1: refuses a stale relaunched agentId instead of silently redirecting to a same-name live agent at send time", async () => {
    const { result, dms } = await deliver(
      connected({ dm_agent: { status: "accepted", messageId: "m_relaunch", reason: "" } }),
      link({ target_id: "a_coordinator_retired", metadata: { label: "coordinator" } }),
    );
    expect(result).toEqual({ status: "refused", reason: "Not on this Gateway" });
    expect(dms).toEqual([]);
  });

  it("L1: never retries a refused send under a different same-name agentId after refresh", async () => {
    let calls = 0;
    const responses = connected({
      members: {
        members: [
          { agentId: "a_coordinator_old", name: "coordinator", sessionId: "s_old", agent: "codex", role: null, presence: "online", currentWork: null },
        ],
      },
      dm_agent: { status: "refused", messageId: null, reason: "agent not found" },
    });
    const { ctx, invoke } = fakeCtx(responses);
    const ui = new NexusUi(ctx);
    await ui.store.refresh();
    // Simulate roster replacement with a different same-name agentId after admission.
    responses.members = {
      members: [
        { agentId: "a_coordinator_new", name: "coordinator", sessionId: "s_new", agent: "codex", role: null, presence: "online", currentWork: null },
      ],
    };
    const origInvoke = ui.sendAgentDm!.bind(ui);
    ui.sendAgentDm = async (args) => {
      calls += 1;
      return origInvoke(args);
    };
    const result = await sendProjectNexusComment(ui, {
      link: link({ target_id: "a_coordinator_old", metadata: { label: "coordinator" } }),
      message: MESSAGE,
      idempotencyKey: "lens-comment:snap-old",
    });
    expect(result).toEqual({ status: "refused", reason: "agent not found" });
    expect(calls).toBe(1);
    const dmCalls = invoke.mock.calls.filter(([verb]) => verb === "dm_agent");
    expect(dmCalls).toHaveLength(1);
    expect((dmCalls[0]![1] as Record<string, unknown>).agentId).toBe("a_coordinator_old");
  });

  it("L1: refuses ambiguous same-name local agents and remote peers when exact admitted agentId is absent", async () => {
    const ambiguous = await deliver(
      connected({
        members: {
          members: [
            { agentId: "a_n1", name: "maintainer", sessionId: "s1", agent: "codex", role: null, presence: "online", currentWork: null },
            { agentId: "a_n2", name: "maintainer", sessionId: "s2", agent: "codex", role: null, presence: "online", currentWork: null },
          ],
        },
        dm_agent: { status: "accepted", messageId: "m_x", reason: "" },
      }),
      link({ target_id: "a_maintainer_old", metadata: { label: "maintainer" } }),
    );
    expect(ambiguous.result).toEqual({ status: "refused", reason: "Not on this Gateway" });
    expect(ambiguous.dms).toEqual([]);

    const remoteOnly = await deliver(
      connected({
        members: {
          members: [
            { agentId: "a_maintainer_peer", name: "maintainer", sessionId: "s_p", agent: "codex", role: null, presence: "online", currentWork: null, remote: true, node: "workbench" },
          ],
        },
        dm_agent: { status: "accepted", messageId: "m_x", reason: "" },
      }),
      link({ target_id: "a_maintainer_old", metadata: { label: "maintainer" } }),
    );
    expect(remoteOnly.result).toEqual({ status: "refused", reason: "Not on this Gateway" });
    expect(remoteOnly.dms).toEqual([]);
  });

  it("passes on the backend's refusal and its unknown outcome in its own words", async () => {
    const refused = await deliver(
      connected({ dm_agent: { status: "refused", messageId: null, reason: "Nexus refused the message (404): unknown agent" } }),
    );
    expect(refused.result).toEqual({ status: "refused", reason: "Nexus refused the message (404): unknown agent" });
    const unknown = await deliver(
      connected({ dm_agent: { status: "unknown", messageId: null, reason: "Nexus did not confirm the message" } }),
    );
    expect(unknown.result).toEqual({ status: "unknown", reason: "Nexus did not confirm the message" });
  });

  it("never reports a receipt it did not get", async () => {
    const thrown = await deliver(connected({ dm_agent: new Error("IPC lost") }));
    expect(thrown.result).toMatchObject({ status: "unknown" });
    const empty = await deliver(connected({ dm_agent: { status: "accepted" } }));
    expect(empty.result).toMatchObject({ status: "unknown" });
    const odd = await deliver(connected({ dm_agent: "ok" }));
    expect(odd.result).toMatchObject({ status: "unknown" });
  });
});

describe("Nexus standalone file owner delivery", () => {
  const local = { agentId: "a_owner", name: "owner", sessionId: "s_local", agent: "codex", role: null, presence: "offline", currentWork: null };
  const peer = { ...local, name: "owner@workbench", sessionId: "s_remote", remote: true, node: "workbench", presence: "online" };
  const noNode = { ...peer, agentId: "a_without_node", node: null };
  const duplicate = { ...local, agentId: "a_duplicate" };
  const human = { ...local, agentId: "a_human", kind: "nexus.human", agent: "human" };
  const request = {
    agentId: peer.agentId, node: peer.node, gatewayUrl: GATEWAY, message: MESSAGE, idempotencyKey: "lens-comment:file-1",
  };
  function standalone(writable: boolean, actionResult: unknown = { status: "accepted", messageId: "m_file" }) {
    const responses = connected({
      status: { configured: true, connected: true, gatewayUrl: GATEWAY, recordingMode: "gateway", writeAuthenticated: writable },
      members: { members: [local, peer, noNode, duplicate, duplicate, human] },
      dm_agent: actionResult,
    });
    const { ctx, invoke } = fakeCtx(responses);
    const ui = new NexusUi(ctx);
    return { responses, ui, invoke, fileOwners: createProjectNexusIntegrationBinding(ui).commentDelivery!.fileOwners! };
  }

  it("projects unrelated-to-project local and node-qualified peer agents and sends to the exact peer", async () => {
    const { fileOwners, invoke } = standalone(true);
    expect(fileOwners.getSnapshot()).toEqual([]);
    await fileOwners.refresh();
    expect(fileOwners.getSnapshot()).toEqual([
      { gatewayUrl: GATEWAY, agentId: local.agentId, node: null, label: local.name, state: "offline" },
      { gatewayUrl: GATEWAY, agentId: peer.agentId, node: peer.node, label: peer.name, state: "online" },
    ]);
    await expect(fileOwners.send(request)).resolves.toEqual({ status: "accepted", messageId: "m_file" });
    const dms = invoke.mock.calls.filter((call) => call[0] === "dm_agent");
    expect(dms).toEqual([["dm_agent", {
      agentId: peer.agentId, name: peer.name, node: peer.node, message: MESSAGE,
      expectedGatewayUrl: GATEWAY, idempotencyKey: request.idempotencyKey, metadata: { relay: RELAY },
    }]]);
  });

  it("refuses missing write auth, a changed Gateway, or an erased or ambiguous peer identity", async () => {
    const readOnly = standalone(false);
    await readOnly.fileOwners.refresh();
    await expect(readOnly.fileOwners.send(request)).resolves.toMatchObject({ status: "refused" });
    expect(readOnly.invoke.mock.calls.some(([verb]) => verb === "dm_agent")).toBe(false);
    const ready = standalone(true);
    await ready.fileOwners.refresh();
    for (const changed of [
      { ...request, gatewayUrl: "http://localhost:9999" },
      { ...request, node: "other" },
      { ...request, node: null, agentId: duplicate.agentId },
    ]) await expect(ready.fileOwners.send(changed)).resolves.toMatchObject({ status: "refused" });
    expect(ready.invoke.mock.calls.some(([verb]) => verb === "dm_agent")).toBe(false);
  });

  it("L1: standalone file owner send refuses when admitted agentId is replaced by a same-name agent", async () => {
    const { fileOwners, invoke } = standalone(true);
    await fileOwners.refresh();
    await expect(
      fileOwners.send({
        gatewayUrl: GATEWAY,
        agentId: "a_owner_retired",
        node: null,
        label: "owner",
        message: MESSAGE,
        idempotencyKey: "lens-comment:file-retired",
      }),
    ).resolves.toMatchObject({ status: "refused" });
    expect(invoke.mock.calls.some(([verb]) => verb === "dm_agent")).toBe(false);
  });

  it("does not fabricate a receipt for an unconfirmed standalone delivery", async () => {
    const { fileOwners } = standalone(true, { status: "accepted" });
    await fileOwners.refresh();
    await expect(fileOwners.send(request)).resolves.toMatchObject({ status: "unknown" });
  });
});
