"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  answerBoardNotice,
  createBoardNoticeHost,
  isLocalGatewayUrl,
  readLocalMessageCommand,
} = require("./boardNoticeHost.cjs");

test("boardNoticeHost resolves recipients via Agent.list and delivers board notices via Message.notifyBoard", async () => {
  const calls = [];
  let notifyReply = { state: "done", value: { messageId: "m_board_1" } };
  const fakeBinding = { daemonBootId: "boot-1", current: () => true };
  const fakeObjects = {
    Agent: {
      async list(binding) {
        calls.push(["Agent.list", binding]);
        return {
          state: "done",
          value: {
            agents: [
              { agentId: "a_keeper", name: "keeper", sessionId: "s_keeper" },
              { agentId: "a_other", name: "other", sessionId: "s_other" },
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
    },
  };

  const host = createBoardNoticeHost({
    hostBinding: async () => fakeBinding,
    objects: async () => fakeObjects,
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
  assert.deepEqual(calls[1][2], {
    agentId: "a_keeper",
    body: "Paint the boat",
    idempotencyKey: "intent-1",
  });

  notifyReply = { state: "refused", reason: "Notification is muted for this agent" };
  const muted = await host.deliverNotice({
    agentId: "a_keeper",
    message: "Muted notice",
    idempotencyKey: "intent-2",
  });
  assert.deepEqual(muted, {
    status: "refused",
    reason: "Notification is muted for this agent",
  });

  notifyReply = { state: "unknown", reason: "Missing notification messageId" };
  const unconfirmed = await host.deliverNotice({
    agentId: "a_keeper",
    body: "Uncertain notice",
    idempotencyKey: "intent-3",
  });
  assert.deepEqual(unconfirmed, {
    status: "unknown",
    reason: "Missing notification messageId",
  });

  const remoteRefused = await host.deliverNotice({
    agentId: "a_keeper",
    body: "Remote notice",
    idempotencyKey: "intent-4",
    expectedGatewayUrl: "https://remote.example.test",
  });
  assert.equal(remoteRefused.status, "refused");
  assert.match(remoteRefused.reason, /another Gateway/i);

  // Unknown actions from Python are always rejected without touching Nexus.
  const badAction = await answerBoardNotice(
    { type: "boardNotice", id: "req-3", action: "rawCommand", args: { method: "chat.prompt" } },
    host,
  );
  assert.equal(badAction.ok, false);
  assert.equal(badAction.error.kind, "invalid_request");
});

test("readLocalMessageCommand routes local DM history, recency, message read, and search through readLocal", async () => {
  assert.equal(isLocalGatewayUrl(undefined), true);
  assert.equal(isLocalGatewayUrl("bridge://local"), true);
  assert.equal(isLocalGatewayUrl("http://127.0.0.1:4100"), true);
  assert.equal(isLocalGatewayUrl("https://peer.example.test"), false);

  const seen = [];
  const fakeBinding = { daemonBootId: "boot-local" };
  const readLocal = async (fn) => fn(fakeBinding);
  const objects = async () => ({
    Message: class FakeMessage {
      constructor(binding, snap) {
        this.binding = binding;
        this.id = snap.messageId;
      }
      async read() {
        seen.push(["read", this.id]);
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
          value: {
            peers: [
              { name: "keeper", when: 500 },
              { name: "other", when: 200 },
            ],
          },
        };
      }
      static async search(_binding, query, opts) {
        seen.push(["search", query, opts]);
        return { state: "done", value: { hits: [{ messageId: "m_1", snippet: "From the person" }] } };
      }
    },
  });

  const hist = await readLocalMessageCommand("nexus.dm_history", { name: "keeper", limit: 20 }, readLocal, objects);
  assert.equal(hist.handled, true);
  assert.equal(hist.value.entries[0].body, "From the person");
  assert.equal(hist.value.peerAgentId, "a_keeper");

  const rec = await readLocalMessageCommand("nexus.dm_recency", { names: ["keeper"] }, readLocal, objects);
  assert.equal(rec.handled, true);
  assert.deepEqual(rec.value, { gatewayUrl: "bridge://local", times: { keeper: 500 } });

  const single = await readLocalMessageCommand("nexus.read_message", { id: "m_1" }, readLocal, objects);
  assert.equal(single.handled, true);
  assert.equal(single.value.body, "hi");

  const search = await readLocalMessageCommand("nexus.search", { query: "person", limit: 10 }, readLocal, objects);
  assert.equal(search.handled, true);
  assert.equal(search.value.hits.length, 1);

  // Remote Gateway selectors return handled:false so main forwards to the remote linked Gateway path.
  const remote = await readLocalMessageCommand(
    "nexus.dm_history",
    { name: "keeper", expectedGatewayUrl: "https://remote.example.test" },
    readLocal,
    objects,
  );
  assert.deepEqual(remote, { handled: false });
  assert.deepEqual(seen.map(([op]) => op), ["dmHistory", "dmRecency", "read", "search"]);
});
