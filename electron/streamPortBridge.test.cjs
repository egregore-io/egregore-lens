const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { createStreamPortBridge } = require("./streamPortBridge.cjs");

function fakePort() {
  const ee = new EventEmitter();
  return {
    posted: [],
    started: false,
    closed: false,
    on: ee.on.bind(ee),
    emitMessage: (data) => ee.emit("message", { data }),
    postMessage(msg) { this.posted.push(msg); },
    start() { this.started = true; },
    close() { this.closed = true; },
  };
}

function fakeWindow() {
  const ee = new EventEmitter();
  const sent = [];
  return {
    sent,
    isDestroyed: () => false,
    once: ee.once.bind(ee),
    removeListener: ee.removeListener.bind(ee),
    listenerCount: () => ee.listenerCount("closed"),
    close: () => ee.emit("closed"),
    webContents: {
      postMessage: (channel, msg, ports) => sent.push({ channel, msg, ports }),
    },
  };
}

test("streamPortBridge forwards events straight over port1 and enforces invoke allowlist", async () => {
  const port1 = fakePort();
  const port2 = fakePort();
  const invoked = [];
  const bridge = createStreamPortBridge({
    channelFactory: () => ({ port1, port2 }),
    invoke: async (cmd, args) => {
      invoked.push([cmd, args]);
      return { rows: [{ id: "r1" }] };
    },
  });

  const win = fakeWindow();
  bridge.attach(win);
  assert.equal(port1.started, true);
  assert.equal(win.sent.length, 1);
  assert.equal(win.sent[0].channel, "lens:stream-port");
  assert.equal(win.sent[0].ports[0], port2);

  // Direct event forwarding never calls win.webContents.postMessage again.
  assert.equal(bridge.forwardEvent("nexus:session-stream:upsert", { id: "u1" }), 1);
  assert.equal(win.sent.length, 1);
  assert.deepEqual(port1.posted[0], { type: "event", event: "nexus:session-stream:upsert", payload: { id: "u1" } });

  // Allowlisted read command invokes and replies straight over port1.
  port1.emitMessage({ type: "invoke", id: 7, cmd: "nexus.observe_tail", args: { lane: "a" } });
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(invoked, [["nexus.observe_tail", { lane: "a" }]]);
  assert.deepEqual(port1.posted[1], { type: "invoke-reply", id: 7, ok: true, value: { rows: [{ id: "r1" }] } });

  // Disallowed command is rejected without calling invoke.
  port1.emitMessage({ type: "invoke", id: 8, cmd: "shell.exec", args: {} });
  assert.equal(invoked.length, 1);
  assert.deepEqual(port1.posted[2], { type: "invoke-reply", id: 8, ok: false, error: "command_not_allowed:shell.exec" });

  // Bare chat_cache_read maps to nexus.chat_cache_read at the Electron boundary.
  port1.emitMessage({ type: "invoke", id: 9, cmd: "chat_cache_read", args: { conversationKey: "c1" } });
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(invoked[1], ["nexus.chat_cache_read", { conversationKey: "c1" }]);
  assert.deepEqual(port1.posted[3], { type: "invoke-reply", id: 9, ok: true, value: { rows: [{ id: "r1" }] } });

  // Reattaching replaces the old port and removes the stale closed listener.
  bridge.attach(win);
  assert.equal(win.listenerCount(), 1);
  assert.equal(port1.closed, true);

  // Window close detaches and closes the current port.
  win.close();
  assert.equal(bridge.size(), 0);
  assert.equal(win.listenerCount(), 0);
});

test("retiring the window or replacing a session during signing blocks the old command", async () => {
  const { Agent, permits } = await import("@egregore/nexus-sdk/objects");
  const { nexusWindows } = require("./nexusPort.cjs");
  const sender = new (require("node:events").EventEmitter)();
  sender.mainFrame = {};
  sender.isDestroyed = () => false;
  const event = { sender, senderFrame: sender.mainFrame };
  let nodeId = "local", connections = 0, writes = 0, sessionId = "first", signing, release;
  const windows = nexusWindows(async () => {
    connections++;
    return { daemonBootId: "boot", nodeId, capabilities: [], transport: {
      async write(bytes, options) {
        const call = JSON.parse(new TextDecoder().decode(bytes));
        if (options.operator) return Buffer.from(JSON.stringify({
          nodeId, daemonBootId: "stream", livePosition: { bootId: "stream", liveSeq: 1 },
          agents: [{ agentId: "id", name: "worker", sessionId }],
        }));
        if (!options.authorize(call)) throw Object.assign(new Error(), { state: "not_reached" });
        signing();
        await new Promise(resolve => { release = resolve; });
        if (!options.current() || !options.authorize(call)) throw Object.assign(new Error(), { state: "not_reached" });
        writes++;
        return Buffer.from(JSON.stringify({ ok: true, status: "done", result: null, callId: call.params.callId }));
      },
    } };
  }, () => ({ Agent, permits }));
  const host = await windows.hostBinding();
  for (const change of ["session", "scope", "none"]) {
    const grant = await windows.grant(event, "boot", () => true);
    const send = bytes => windows.dispatch(event, grant.generation, bytes);
    const binding = { ...grant, current: () => true, signal: new AbortController().signal, transport: { write: send } };
    const roster = await Agent.list(binding);
    const agent = new Agent(binding, roster.value.agents[0]);
    const started = new Promise(resolve => { signing = resolve; });
    const stop = agent.stop();
    await started;
    if (change === "session") {
      sessionId = "replacement";
      assert.equal((await Agent.list(binding)).state, "done");
    }
    if (change === "scope") windows.revoke(event);
    release();
    assert.equal((await stop).state === "done", change === "none");
    assert.equal(await send(Buffer.from('{"mode":"command","kind":"notification.send"}')), "not_reached");
  }
  assert.equal(connections, 1);
  assert.equal(writes, 1);
  assert.equal(host.current(), true);
  windows.reset();
  assert.equal(host.current(), false);
  nodeId = null;
  const grant = await windows.grant(event, "boot", () => true);
  const binding = { ...grant, current: () => true, signal: new AbortController().signal,
    transport: { write: bytes => windows.dispatch(event, grant.generation, bytes) } };
  const roster = await Agent.list(binding);
  assert.equal(roster.state, "done");
  assert.equal(await windows.dispatch(event, grant.generation, Buffer.from(JSON.stringify({
    mode: "query", method: "live.command", params: { callId: "stop", method: Agent.stopMethod,
      params: { agentId: "id", sessionId } },
  }))), "not_reached");
  assert.equal(writes, 1);
  windows.reset();
});

test("retiring a main-frame scope rejects a profile read still awaiting connection", async () => {
  const { nexusWindows } = require("./nexusPort.cjs");
  const sender = new (require("node:events").EventEmitter)();
  sender.mainFrame = {};
  sender.isDestroyed = () => false;
  const event = { sender, senderFrame: sender.mainFrame };
  let ready;
  const windows = nexusWindows(() => new Promise(resolve => { ready = resolve; }));
  let reads = 0;
  const read = () => windows.readLocal(event, () => ++reads);
  const pending = read();
  windows.revoke(event);
  ready({ daemonBootId: "boot" });
  await assert.rejects(pending, /Inactive window/);
  assert.equal(await read(), 1);
  assert.equal(sender.listenerCount("destroyed"), 0);
});

test("Me.read and ScriptIdentity run through both window grants and readLocal on one shared connection", async () => {
  const { Agent, Me, ScriptIdentity, permits } = await import("@egregore/nexus-sdk/objects");
  const { nexusWindows } = require("./nexusPort.cjs");
  const sender = new (require("node:events").EventEmitter)();
  sender.mainFrame = {};
  sender.isDestroyed = () => false;
  const event = { sender, senderFrame: sender.mainFrame };
  let connections = 0;
  const observed = [];
  const windows = nexusWindows(async () => {
    connections++;
    return {
      daemonBootId: "boot-me",
      nodeId: "node-local",
      capabilities: [],
      transport: {
        async write(bytes, options) {
          const call = JSON.parse(new TextDecoder().decode(bytes));
          if (options.authorize && !options.authorize(call, [])) {
            throw Object.assign(new Error("not_reached"), { state: "not_reached" });
          }
          observed.push([call.method, options.operator]);
          if (call.method === "owner.profile.get") {
            return Buffer.from(JSON.stringify({
              ownerId: "h_owner_1",
              name: "operator",
              email: "owner@example.com",
              shareEmailWithPeers: false,
              updatedAtMs: 1_797_000_000_000,
            }));
          }
          if (call.method === "metadata.get" && call.params.entity === "agent" && call.params.id === "h_owner_1") {
            return Buffer.from(JSON.stringify({
              entity: "agent",
              id: "h_owner_1",
              metadata: { displayName: "Owner Name", email: "ignored-public@example.com" },
              revision: 3,
              etag: "rev-3",
            }));
          }
          if (call.method === "local.system.list") {
            return Buffer.from(JSON.stringify([
              {
                agentId: "a_script_1",
                name: "nightly-watch",
                owner: "Supervisor",
                state: "active",
                fingerprint: { path: "/usr/local/bin/nightly-watch.py", sha256: "abc12345" },
                lastSeenAt: 1_797_000_100_000,
                createdAt: 1_796_000_000_000,
              },
            ]));
          }
          if (call.method === "local.system.show" && call.params.name === "nightly-watch") {
            return Buffer.from(JSON.stringify({
              agentId: "a_script_1",
              name: "nightly-watch",
              owner: "Supervisor",
              state: "active",
              fingerprint: { path: "/usr/local/bin/nightly-watch.py", sha256: "abc12345" },
              lastSeenAt: 1_797_000_100_000,
              createdAt: 1_796_000_000_000,
              activity: [{ event: "tier_set", at: 1_796_500_000_000, from: "agent" }],
            }));
          }
          throw Object.assign(new Error("unexpected"), { state: "refused" });
        },
      },
    };
  }, () => ({ Agent, Me, ScriptIdentity, permits }));

  const grant = await windows.grant(event, "boot-me", () => true);
  const send = bytes => windows.dispatch(event, grant.generation, bytes);
  const binding = { ...grant, current: () => true, signal: new AbortController().signal, transport: { write: send } };

  const profile = await Me.read(binding);
  assert.equal(profile.state, "done");
  assert.equal(profile.value.ownerId, "h_owner_1");
  assert.equal(profile.value.displayName, "Owner Name");
  assert.equal(profile.value.email, "owner@example.com");
  assert.equal(profile.value.revision, 3);

  const scripts = await ScriptIdentity.listDetailed(binding);
  assert.equal(scripts.state, "done");
  assert.equal(scripts.value.length, 1);
  assert.equal(scripts.value[0].name, "nightly-watch");
  assert.deepEqual(scripts.value[0].activity, [{ event: "tier_set", at: 1_796_500_000_000, from: "agent" }]);

  // Window metadata reads through permitsMe must stay strictly scoped to h_* owner IDs.
  const disallowed = await send(Buffer.from(JSON.stringify({
    mode: "query",
    method: "metadata.get",
    params: { entity: "agent", id: "a_other" },
  })));
  assert.equal(disallowed, "not_reached");

  // Trusted main-process reads share the exact same Nexus connection.
  const mainProfile = await windows.readLocal(event, localBinding => Me.read(localBinding));
  assert.equal(mainProfile.state, "done");
  assert.equal(mainProfile.value.email, "owner@example.com");

  const mainScripts = await windows.readLocal(event, localBinding => ScriptIdentity.list(localBinding));
  assert.equal(mainScripts.state, "done");
  assert.equal(mainScripts.value[0].name, "nightly-watch");

  assert.equal(connections, 1);
  assert.deepEqual(observed, [
    ["owner.profile.get", true],
    ["metadata.get", true],
    ["local.system.list", true],
    ["local.system.show", true],
    ["owner.profile.get", true],
    ["metadata.get", true],
    ["local.system.list", true],
  ]);
});

test("a launch requires a launchable local program and the same roster through signing", async () => {
  const sdk = await import("@egregore/nexus-sdk/objects");
  const { nexusWindows } = require("./nexusPort.cjs");
  const sender = Object.assign(new (require("node:events").EventEmitter)(), { mainFrame: {}, isDestroyed: () => false });
  const event = { sender, senderFrame: sender.mainFrame };
  const sent = [];
  let replace;
  const windows = nexusWindows(async () => ({
    daemonBootId: "boot", nodeId: "local", capabilities: [],
    transport: { async write(bytes, options) {
      const call = JSON.parse(new TextDecoder().decode(bytes));
      const reply = value => Buffer.from(JSON.stringify(value));
      if (call.method === sdk.Agent.roster) return reply({
        nodeId: "local", daemonBootId: "live", livePosition: { bootId: "live", liveSeq: 1 },
        agents: [{ agentId: "id", name: "worker", sessionId: "session" }],
      });
      if (call.method === sdk.Program.availabilityMethod) return reply({
        checkedAtMs: 1, harnesses: [{ kind: "codex", installed: true, signedInState: "signed_in",
          version: null, launchable: { headed: false, headless: true } }],
      });
      if (replace) await replace();
      if (!options.authorize(call)) throw Object.assign(new Error(), { state: "not_reached" });
      sent.push(call.params.method);
      return reply({ ok: true, status: "done", callId: call.params.callId, result: { sessionId: call.params.params.sessionId ?? "new" } });
    } },
  }), () => sdk);
  const grant = await windows.grant(event, "boot", () => true);
  const binding = { ...grant, signal: new AbortController().signal, current: () => true, transport: {
    async write(bytes) {
      const reply = await windows.dispatch(event, grant.generation, bytes);
      if (typeof reply === "string") throw Object.assign(new Error(), { state: reply });
      return reply;
    },
  } };
  const start = headless => sdk.Agent.start(binding, { kind: "codex", headless });
  assert.equal((await start(true)).state, "not_reached");
  const roster = await sdk.Agent.list(binding);
  assert.equal((await start(false)).state, "not_reached");
  assert.equal((await start(true)).state, "done");
  const agent = new sdk.Agent(binding, roster.value.agents[0]);
  assert.equal((await agent.resume()).state, "done");
  replace = () => sdk.Agent.list(binding);
  assert.equal((await start(true)).state, "not_reached");
  assert.equal((await agent.resume()).state, "not_reached");
  assert.deepEqual(sent, [sdk.Agent.startMethod, sdk.Agent.resumeMethod]);
  windows.reset();
});
