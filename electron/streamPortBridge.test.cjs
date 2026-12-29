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
