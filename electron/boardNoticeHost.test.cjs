"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  answerBoardNotice,
  createBoardNoticeHost,
  isProvenLocalSource,
  readLocalMessageCommand,
} = require("./boardNoticeHost.cjs");

test("isProvenLocalSource rejects remote sources, loopback SSH tunnels, missing node IDs, and mismatched selectors", () => {
  // Local bridge mode without Gateway is proven local only with empty or bridge://local selector.
  const bridgeStatus = { gatewayUrl: "bridge://local", recordingMode: "bridge", nodeId: null };
  assert.equal(isProvenLocalSource(bridgeStatus, "node-local", undefined), true);
  assert.equal(isProvenLocalSource(bridgeStatus, "node-local", "bridge://local"), true);
  assert.equal(isProvenLocalSource(bridgeStatus, "node-local", "http://127.0.0.1:19999"), false);

  // Local Gateway requires matching non-empty local daemon and status node IDs.
  const localGwStatus = { gatewayUrl: "http://127.0.0.1:4100", nodeId: "node-local" };
  assert.equal(isProvenLocalSource(localGwStatus, "node-local", undefined), true);
  assert.equal(isProvenLocalSource(localGwStatus, "node-local", "http://127.0.0.1:4100"), true);
  assert.equal(isProvenLocalSource(localGwStatus, "node-local", "http://127.0.0.1:19999"), false);

  // Loopback SSH tunnel to a remote Gateway has a foreign status.nodeId -> NOT local even with absent selector!
  const tunnelStatus = { gatewayUrl: "http://127.0.0.1:19999", nodeId: "node-remote" };
  assert.equal(isProvenLocalSource(tunnelStatus, "node-local", undefined), false);
  assert.equal(isProvenLocalSource(tunnelStatus, "node-local", "http://127.0.0.1:19999"), false);

  // Remote HTTPS Gateway with absent selector -> NOT local.
  const remoteStatus = { gatewayUrl: "https://remote.example.test", nodeId: "node-remote" };
  assert.equal(isProvenLocalSource(remoteStatus, "node-local", undefined), false);

  // Missing node ID on either side -> NOT proven local.
  assert.equal(isProvenLocalSource({ gatewayUrl: "http://127.0.0.1:4100" }, "node-local", undefined), false);
  assert.equal(isProvenLocalSource(localGwStatus, null, undefined), false);
  assert.equal(isProvenLocalSource(null, "node-local", undefined), false);
});

test("boardNoticeHost requires proven local source, resolves/delivers/reconciles notices, and refuses remote/tunnel sources", async () => {
  const calls = [];
  let notifyReply = { state: "done", value: { messageId: "m_board_1" } };
  let active = { gatewayUrl: "bridge://local", recordingMode: "bridge", nodeId: "node-local" };
  const fakeBinding = { daemonBootId: "boot-1", nodeId: "node-local", current: () => true };
  const fakeObjects = {
    Agent: {
      async list(binding) {
        calls.push(["Agent.list", binding]);
        return {
          state: "done",
          value: {
            agents: [
              { agentId: "a_keeper", name: "keeper", sessionId: "s_keeper" },
            ],
          },
        };
      },
    },
    Message: {
      async notifyBoard(binding, input) {
        calls.push(["Message.notifyBoard", binding, input]);
        return notifyReply;
      },
      async dmHistory() {
        throw new Error("reconcileNotice must never inspect dmHistory");
      },
    },
  };

  let statusReply = {
    ok: true,
    result: {
      ok: true,
      callId: "intent-lost-ack",
      found: true,
      outcome: {
        ok: true,
        callId: "intent-lost-ack",
        status: "done",
        result: { commandId: "intent-lost-ack", status: "done", messageId: "m_already_1" },
      },
    },
  };
  let switchInsideHostBinding = null;
  let switchInsideObjects = null;

  const host = createBoardNoticeHost({
    hostBinding: async () => {
      if (typeof switchInsideHostBinding === "function") {
        const fn = switchInsideHostBinding;
        switchInsideHostBinding = null;
        fn();
      }
      return fakeBinding;
    },
    objects: async () => {
      if (typeof switchInsideObjects === "function") {
        const fn = switchInsideObjects;
        switchInsideObjects = null;
        fn();
      }
      return fakeObjects;
    },
    activeSource: async () => active,
    commandStatus: async (callId) => {
      calls.push(["commandStatus", callId]);
      return statusReply;
    },
  });

  const resolved = await answerBoardNotice(
    { type: "boardNotice", id: "req-1", action: "resolveRecipient", args: { recipient: "keeper" } },
    host,
  );
  assert.deepEqual(resolved, {
    type: "boardNoticeResult",
    id: "req-1",
    ok: true,
    result: { agentId: "a_keeper", name: "keeper" },
  });

  const delivered = await answerBoardNotice(
    {
      type: "boardNotice",
      id: "req-2",
      action: "deliverNotice",
      args: { agentId: "a_keeper", body: "Paint the boat", idempotencyKey: "intent-1" },
    },
    host,
  );
  assert.deepEqual(delivered, {
    type: "boardNoticeResult",
    id: "req-2",
    ok: true,
    result: { status: "accepted", messageId: "m_board_1" },
  });

  // Authoritative command_intents receipt WITH actual delivery messageId confirms delivery without touching dmHistory.
  const reconciled = await answerBoardNotice(
    {
      type: "boardNotice",
      id: "req-rec",
      action: "reconcileNotice",
      args: { agentId: "a_keeper", idempotencyKey: "intent-lost-ack" },
    },
    host,
  );
  assert.deepEqual(reconciled, {
    type: "boardNoticeResult",
    id: "req-rec",
    ok: true,
    result: { status: "delivered", messageId: "m_already_1" },
  });

  // Real Nexus 0.3.9 `live.command.status` `done` shape (omits result_json/messageId, also used for muted_for_agent)
  // MUST retain uncertain (`inconclusive`) and NEVER invent messageId from commandId/idempotencyKey!
  statusReply = {
    ok: true,
    result: {
      ok: true,
      callId: "intent-lost-ack",
      found: true,
      outcome: {
        ok: true,
        callId: "intent-lost-ack",
        status: "done",
        result: {
          commandId: "intent-lost-ack",
          status: "done",
          createdAt: 1700000000000,
          revision: 1,
          sessionId: null,
          seq: 0,
        },
      },
    },
  };
  const doneNoMessageId = await host.reconcileNotice({ agentId: "a_keeper", idempotencyKey: "intent-lost-ack" });
  assert.equal(doneNoMessageId.status, "inconclusive");
  assert.equal("messageId" in doneNoMessageId, false);

  // Unrelated operator DM with matching key (`result: { messageId }` without `commandId`) MUST NOT falsely settle!
  statusReply = {
    ok: true,
    result: {
      ok: true,
      callId: "intent-lost-ack",
      found: true,
      outcome: {
        ok: true,
        callId: "intent-lost-ack",
        status: "done",
        result: { messageId: "m_unrelated_operator_dm" },
      },
    },
  };
  const unrelatedDm = await host.reconcileNotice({ agentId: "a_keeper", idempotencyKey: "intent-lost-ack" });
  assert.equal(unrelatedDm.status, "inconclusive");

  // Unavailable status lookup MUST return inconclusive (never not_sent/retry).
  statusReply = { ok: false, error: "daemon unavailable", kind: "unavailable" };
  const unavailableRec = await host.reconcileNotice({ agentId: "a_keeper", idempotencyKey: "intent-lost-ack" });
  assert.equal(unavailableRec.status, "inconclusive");

  // Nexus 0.3.9 swallows receipt DB errors into `found: false` -> MUST retain uncertain (NO automatic resend!).
  statusReply = { ok: true, result: { ok: true, callId: "intent-never-sent", found: false, outcome: null } };
  const notFoundRec = await host.reconcileNotice({ agentId: "a_keeper", idempotencyKey: "intent-never-sent" });
  assert.equal(notFoundRec.status, "inconclusive");

  // Mid-await source switch INSIDE hostBinding() (bridge A -> remote B): notifyBoard must NOT be called!
  const callsBeforeSwitch = calls.length;
  switchInsideHostBinding = () => {
    active = { gatewayUrl: "https://remote.example.com", nodeId: "node-remote", sourceGeneration: "gen-remote" };
  };
  const switchedDeliver = await host.deliverNotice({
    agentId: "a_keeper",
    body: "Switched mid-bind",
    idempotencyKey: "intent-switched-1",
  });
  assert.equal(switchedDeliver.status, "refused");
  assert.match(switchedDeliver.reason, /source changed|not this local daemon/i);
  assert.equal(calls.length, callsBeforeSwitch);

  // Restore local bridge and switch sourceGeneration INSIDE objects() during resolveRecipient & reconcileNotice.
  active = { recordingMode: "bridge", gatewayUrl: "bridge://local", sourceGeneration: "gen-1" };
  switchInsideObjects = () => {
    active = { recordingMode: "bridge", gatewayUrl: "bridge://local", sourceGeneration: "gen-2" };
  };
  await assert.rejects(
    host.resolveRecipient({ recipient: "keeper" }),
    /source changed/i,
  );
  active = { recordingMode: "bridge", gatewayUrl: "bridge://local", sourceGeneration: "gen-1" };
  switchInsideObjects = () => {
    active = { gatewayUrl: "https://remote.example.com", nodeId: "node-remote", sourceGeneration: "gen-remote" };
  };
  const switchedRec = await host.reconcileNotice({ agentId: "a_keeper", idempotencyKey: "intent-never-sent" });
  assert.equal(switchedRec.status, "inconclusive");
  assert.equal(calls.length, callsBeforeSwitch);

  // Restore local bridge for remaining refusal/unknown checks.
  active = { recordingMode: "bridge", gatewayUrl: "bridge://local" };

  notifyReply = { state: "refused", reason: "Notification is muted for this agent" };
  assert.deepEqual(
    await host.deliverNotice({ agentId: "a_keeper", message: "Muted", idempotencyKey: "intent-2" }),
    { status: "refused", reason: "Notification is muted for this agent" },
  );

  notifyReply = { state: "unknown" };
  assert.equal(
    (await host.deliverNotice({ agentId: "a_keeper", body: "Uncertain", idempotencyKey: "intent-3" })).status,
    "unknown",
  );

  // Switch active source to a loopback SSH tunnel -> both lookup and delivery are refused with ZERO SDK calls!
  const callsBeforeTunnel = calls.length;
  active = { gatewayUrl: "http://127.0.0.1:19999", nodeId: "node-remote" };
  const tunnelDeliver = await host.deliverNotice({
    agentId: "a_keeper",
    body: "Tunnel notice",
    idempotencyKey: "intent-4",
  });
  assert.equal(tunnelDeliver.status, "refused");
  assert.match(tunnelDeliver.reason, /not this local daemon/i);
  const tunnelLookup = await answerBoardNotice(
    { type: "boardNotice", id: "req-tunnel", action: "resolveRecipient", args: { recipient: "keeper" } },
    host,
  );
  assert.equal(tunnelLookup.ok, false);
  assert.equal(calls.length, callsBeforeTunnel);

  // Unknown actions from Python are always rejected without touching Nexus.
  const badAction = await answerBoardNotice(
    { type: "boardNotice", id: "req-3", action: "rawCommand", args: { method: "chat.prompt" } },
    host,
  );
  assert.equal(badAction.ok, false);
  assert.equal(badAction.error.kind, "invalid_request");
});

test("readLocalMessageCommand enforces proven local source and rejects mid-await source switches", async () => {
  const seen = [];
  let active = { gatewayUrl: "http://127.0.0.1:4100", nodeId: "node-local", sourceGeneration: "gen-1" };
  let switchDuringRead = false;
  const fakeBinding = { daemonBootId: "boot-local", nodeId: "node-local" };
  const readLocal = async (fn) => fn(fakeBinding);
  const objects = async () => ({
    Message: class FakeMessage {
      constructor(binding, snap) {
        this.binding = binding;
        this.id = snap.messageId;
      }
      async read() {
        seen.push(["read", this.id]);
        if (switchDuringRead) {
          active = { gatewayUrl: "http://127.0.0.1:19999", nodeId: "node-remote", sourceGeneration: "gen-2" };
        }
        return { state: "done", value: { messageId: this.id, from: "keeper", when: 100, body: "hi" } };
      }
      static async dmHistory(_binding, peer, opts) {
        seen.push(["dmHistory", peer, opts]);
        return {
          state: "done",
          value: {
            peer,
            peerAgentId: "a_keeper",
            items: [{ messageId: "m_1", from: "operator", when: 100, body: "From the person" }],
            hasMore: false,
            nextBefore: null,
            nextAfter: null,
          },
        };
      }
      static async dmRecency(_binding, opts) {
        seen.push(["dmRecency", opts]);
        return {
          state: "done",
          value: { peers: [{ name: "keeper", when: 500 }, { name: "other", when: 200 }] },
        };
      }
      static async search(_binding, query, opts) {
        seen.push(["search", query, opts]);
        return { state: "done", value: { hits: [{ messageId: "m_1", snippet: "From the person" }] } };
      }
    },
  });

  const hist = await readLocalMessageCommand(
    "nexus.dm_history",
    { name: "keeper", limit: 20 },
    readLocal,
    objects,
    async () => active,
  );
  assert.equal(hist.handled, true);
  assert.equal(hist.value.entries[0].body, "From the person");

  const rec = await readLocalMessageCommand(
    "nexus.dm_recency",
    { names: ["keeper"] },
    readLocal,
    objects,
    async () => active,
  );
  assert.deepEqual(rec, { handled: true, value: { gatewayUrl: "http://127.0.0.1:4100", times: { keeper: 500 } } });

  // Mid-await switch to remote tunnel rejects stale local read!
  switchDuringRead = true;
  await assert.rejects(
    readLocalMessageCommand("nexus.read_message", { id: "m_1" }, readLocal, objects, async () => active),
    /source changed during read/i,
  );
  switchDuringRead = false;

  // Now active source IS a loopback SSH tunnel -> even with ABSENT selector, returns handled:false (zero SDK calls)!
  const callsBefore = seen.length;
  const tunnel = await readLocalMessageCommand(
    "nexus.dm_history",
    { name: "keeper" },
    readLocal,
    objects,
    async () => active,
  );
  assert.deepEqual(tunnel, { handled: false });
  assert.equal(seen.length, callsBefore);

  // Missing nodeId on active Gateway -> handled:false (never assumed local).
  const missingId = await readLocalMessageCommand(
    "nexus.read_message",
    { id: "m_1" },
    readLocal,
    objects,
    async () => ({ gatewayUrl: "http://127.0.0.1:4100" }),
  );
  assert.deepEqual(missingId, { handled: false });
  assert.equal(seen.length, callsBefore);

  // Unconfigured Gateway (Gateway off before renderer sets bridge mode) -> handled locally for
  // absent selector, rejected for explicit loopback tunnel or remote selector.
  const noGateway = await readLocalMessageCommand(
    "nexus.dm_history",
    { name: "keeper" },
    readLocal,
    objects,
    async () => ({ configured: false, connected: false, gatewayUrl: null, offlineGatewayUrl: null }),
  );
  assert.equal(noGateway.handled, true);
  assert.equal(noGateway.value.entries[0].body, "From the person");

  const offlineRemote = await readLocalMessageCommand(
    "nexus.dm_history",
    { name: "keeper" },
    readLocal,
    objects,
    async () => ({
      configured: false,
      connected: false,
      gatewayUrl: null,
      offlineGatewayUrl: "https://remote.example.com",
    }),
  );
  assert.deepEqual(offlineRemote, { handled: false });
});
