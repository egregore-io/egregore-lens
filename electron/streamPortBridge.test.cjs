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

test("window commands stay bound through delayed signing and cannot deliver to a replacement frame", async () => {
  const { nexusWindows } = require("./nexusPort.cjs");
  const sender = new (require("node:events").EventEmitter)();
  sender.mainFrame = {};
  sender.isDestroyed = () => false;
  const frame = { sender, senderFrame: sender.mainFrame };
  let writes = 0;
  const windows = nexusWindows(async () => ({ daemonBootId: "boot", transport: {
    async write(data, options) {
      if (!writes) windows.retire(sender);
      writes++;
      if (!options.current()) throw Object.assign(new Error(), { state: "not_reached" });
      sender.mainFrame = {};
      return data;
    },
  } }));
  const grant = () => windows.grant(frame, "boot", []);
  const send = binding => windows.dispatch(frame, binding.generation, Buffer.from("{}"));
  const original = await grant();
  assert.equal(await send(original), "not_reached");
  const replacement = await grant();
  assert.equal(await send(original), "not_reached");
  assert.equal(writes, 1);
  assert.equal(await send(replacement), "unknown");
});

test("only the granted window receives an accepted command's bridge result", async () => {
  const { nexusWindows } = require("./nexusPort.cjs");
  const { EventEmitter } = require("node:events");
  const events = [];
  const sender = new EventEmitter();
  sender.isDestroyed = () => false;
  sender.mainFrame = { send: (...args) => events.push(args) };
  const frame = { sender, senderFrame: sender.mainFrame };
  const other = new EventEmitter();
  other.isDestroyed = () => false;
  other.mainFrame = { send: () => assert.fail("wrong window") };
  const sibling = { sender: other, senderFrame: other.mainFrame };
  let connections = 0, writes = 0;
  const encode = value => new TextEncoder().encode(JSON.stringify(value));
  const windows = nexusWindows(async () => {
    connections++;
    return { daemonBootId: "boot", nodeId: "node", capabilities: ["guard"],
      transport: { async write(bytes, options) {
        const call = JSON.parse(new TextDecoder().decode(bytes));
        if (!options.authorize(call)) throw Object.assign(new Error(), { state: "not_reached" });
        writes++;
        return encode({ accepted: true, callId: call.params.callId, target: call.params.id, generation: "boot" });
      } } };
  }, (call, scope) => scope.capabilities.includes("guard") &&
      scope.lookup("Thread", call.params.id)?.name === "shared", 50);
  const original = [{ threadId: "original", name: "shared" }];
  const replacement = [{ threadId: "replacement", name: "shared" }];
  const grant = await windows.grant(frame, "boot", original);
  const second = await windows.grant(sibling, "boot", replacement);
  assert.equal(connections, 1);
  async function send(source, binding, callId) {
    return windows.dispatch(source, binding.generation, encode({ params: { callId, id: "original" } }));
  }
  assert.equal(await send(sibling, grant, "a"), "not_reached");
  assert.equal(await send(sibling, second, "a"), "not_reached");
  assert.ok(await send(frame, grant, "a") instanceof Uint8Array);
  assert.equal(await send(frame, grant, "a"), "not_reached");
  const result = { callId: "a", target: "original", generation: "boot", result: null };
  const done = data => windows.completion({ event: "command.done", data: { bridgeSeq: 1, data } });
  windows.forget(sibling, grant.generation, "a");
  done({ ...result, generation: "stale" });
  done({ ...result, target: "replacement" });
  assert.equal(events.length, 0);
  done(result);
  done(result);
  assert.deepEqual(events, [["lens:nexus-result", grant.generation, { ...result, event: "command.done" }]]);
  await send(frame, grant, "forgotten");
  windows.forget(frame, grant.generation, "forgotten");
  done({ ...result, callId: "forgotten" });
  assert.equal(events.length, 1);
  await send(frame, grant, "b");
  await windows.grant(frame, "boot", replacement);
  assert.equal(await send(frame, grant, "c"), "not_reached");
  assert.equal(writes, 3);
  await new Promise(resolve => setTimeout(resolve, 75));
  done({ ...result, callId: "b" });
  assert.equal(events.length, 1);
  await windows.grant(frame, "boot", original);
  await send(frame, grant, "c");
  windows.reset();
  done({ ...result, callId: "c" });
  assert.equal(events.length, 1);
});

test("a local SDK read needs a live window grant and cannot replace the channel snapshot", async () => {
  const { nexusWindows } = require("./nexusPort.cjs");
  const { Agent, Thread, permits } = await import("@egregore/nexus-sdk/objects");
  const sender = new (require("node:events").EventEmitter)();
  sender.isDestroyed = () => false;
  sender.mainFrame = {};
  const event = { sender, senderFrame: sender.mainFrame };
  let connections = 0;
  const writes = [];
  const windows = nexusWindows(async () => {
    connections++;
    return { daemonBootId: "boot", capabilities: [], transport: {
      async write(bytes, options) {
        const call = JSON.parse(new TextDecoder().decode(bytes));
        if (!options.authorize(call)) throw Object.assign(new Error(), { state: "not_reached" });
        writes.push(options.operator);
        return Buffer.from(JSON.stringify(options.operator
          ? { daemonBootId: "boot", agents: [] }
          : { ok: true, status: "done", result: null, callId: call.params.callId }));
      },
    } };
  }, permits);
  const grant = await windows.grant(event, "boot", null);
  const send = bytes => windows.dispatch(event, grant.generation, bytes);
  const binding = { ...grant, current: () => true, signal: new AbortController().signal, transport: { write: send } };
  assert.equal((await Agent.list(binding)).state, "done");
  const snapshot = { threadId: "original", name: "shared" };
  const thread = new Thread(binding, snapshot);
  assert.notEqual((await thread.rename("changed")).state, "done");
  await windows.grant(event, "boot", [snapshot]);
  await windows.grant(event, "boot", null);
  assert.equal((await thread.rename("changed")).state, "done");
  assert.equal(await send(Buffer.from(JSON.stringify({ mode: "query", method: "other", params: {} }))), "not_reached");
  windows.reset();
  assert.notEqual((await Agent.list(binding)).state, "done");
  assert.deepEqual(writes, [true, false]);
  assert.equal(connections, 1);
});
