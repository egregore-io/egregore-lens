const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { watchRenderer } = require("./rendererWatch.cjs");

function fixture(shared = false) {
  const actions = [], entries = [];
  const url = "file:///fixture/index.html";
  const mainFrame = { url, collectJavaScriptCallStack: async () =>
    "at hydrate (file:///private/folder/chat.js:22:6)\nat eval (private draft)" };
  const wc = Object.assign(new EventEmitter(), {
    mainFrame, id: 7, isDestroyed: () => false, getOSProcessId: () => 9,
    reload: () => actions.push("reload"),
    forcefullyCrashRenderer: () => actions.push("restart"),
  });
  const win = { webContents: wc, isVisible: () => true, isMinimized: () => false };
  let time = 0, callback;
  const bridge = { pending: new Map(), child: {}, invoke: async (_, {entries: [entry]}) => entries.push(entry.data) };
  watchRenderer(win, bridge, {
    appEntry: { packagedEntry: "/fixture/index.html" },
    getContents: () => shared ? [wc, { ...wc }] : [wc],
    now: () => time, schedule(fn) { callback = fn; return { unref() {} }; },
  });
  const beat = (visible = true, senderFrame = mainFrame) =>
    wc.emit("ipc-message", { senderFrame }, "lens:renderer-heartbeat", visible);
  const unsafe = flag => wc.emit("ipc-message", { senderFrame: mainFrame }, "lens:draft-unsafe", "draft-1", flag);
  function navigate() {
    wc.emit("did-start-navigation", {}, url, false, true);
    wc.emit("did-navigate", {}, url);
    beat();
  }
  navigate();
  return { win, wc, actions, entries, beat, unsafe, navigate, bridge,
    tick(n, step = 500) { for (; n > 0; n -= step) { time += step; callback(); } } };
}
const flush = () => new Promise(resolve => setImmediate(resolve));

test("redacts stack at two seconds, targets only the hung window at eight", async () => {
  const a = fixture(), b = fixture();
  a.tick(2000);
  await flush();
  assert.deepEqual(a.entries[1].stack, ["hydrate chat.js:22:6"]);
  assert.doesNotMatch(JSON.stringify(a.entries), /private/);
  a.tick(5500);
  assert.deepEqual(a.actions, []);
  a.tick(500);
  assert.deepEqual(a.actions, ["restart"]);
  assert.deepEqual(b.actions, []);
  a.navigate();
  a.tick(20000);
  assert.equal(a.actions.length, 1);
  for (let i = 0; i < 122; i++) { a.beat(); a.tick(500); }
  a.tick(8000);
  assert.equal(a.actions.length, 2);
});

test("unresolved stack, shared renderer and late recovery", () => {
  const a = fixture(true);
  a.wc.mainFrame.collectJavaScriptCallStack = () => new Promise(() => {});
  a.tick(2500);
  a.beat();
  a.tick(7500);
  assert.deepEqual(a.actions, []);
  a.tick(500);
  assert.deepEqual(a.actions, ["reload"]);
});

test("no destructive recovery for unpersisted drafts, hidden or sleeping windows, blocked bridge, quit", () => {
  const a = fixture();
  a.unsafe(true);
  a.tick(9000);
  a.unsafe(false);
  a.beat(false);
  a.tick(9000);
  a.beat();
  a.tick(10000, 10000);
  a.bridge.invoke = () => new Promise(() => {});
  for (let i = 0; i < 20; i++) { a.tick(500); a.beat(); }
  a.win.isMinimized = () => true;
  a.tick(10000);
  a.win.isMinimized = () => false;
  a.beat();
  a.bridge.shuttingDown = true;
  a.tick(10000);
  assert.deepEqual(a.actions, []);
});

test("subframes cannot cancel recovery and navigation discards a stale stack", async () => {
  const a = fixture();
  a.tick(2000);
  a.navigate();
  await flush();
  assert.ok(!a.entries.some(e => e.phase === "renderer_stack"));
  a.tick(6500);
  a.beat(true, {url: a.wc.mainFrame.url});
  a.tick(1500);
  assert.equal(a.actions.length, 1);
});
