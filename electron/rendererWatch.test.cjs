const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { watchRenderer } = require("./rendererWatch.cjs");

function fixture(shared = false, internal = true) {
  const actions = [], entries = [];
  const url = "file:///fixture/index.html";
  const mainFrame = { url, collectJavaScriptCallStack: async () =>
    "at hydrate (file:///private/folder/chat.js:22:6)\nat eval (private draft)" };
  let onHeaders;
  const session = { webRequest: { onHeadersReceived: (_, listener) => { onHeaders = listener; } } };
  const wc = Object.assign(new EventEmitter(), {
    mainFrame, session, id: 7, isDestroyed: () => false, getOSProcessId: () => 9,
    reload: () => actions.push("reload"),
    forcefullyCrashRenderer: () => actions.push("restart"),
  });
  const win = { webContents: wc, isVisible: () => true, isMinimized: () => false };
  let time = 0, callback;
  const bridge = { pending: new Map(), child: {}, invoke: async (_, {entries: [entry]}) => entries.push(entry.data) };
  const diagnostics = watchRenderer(win, bridge, {
    internal,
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
  const served = address => {
    let answer;
    onHeaders({ url: address, responseHeaders: { "Content-Type": ["text/html"] } }, value => { answer = value; });
    return answer.responseHeaders;
  };
  return { served, diagnostics, win, wc, actions, entries, beat, unsafe, navigate, bridge,
    tick(n, step = 500) { for (; n > 0; n -= step) { time += step; callback(); } } };
}
const flush = () => new Promise(resolve => setImmediate(resolve));

test("a lost window says what was open in it, by kind only", () => {
  const a = fixture();
  a.wc.emit("ipc-message", { senderFrame: a.wc.mainFrame }, "lens:renderer-heartbeat", true,
    { pane: "chat", open: ["chat", "pdf", "/private/plan.pdf"] });
  a.tick(2000);
  return flush().then(() => {
    assert.deepEqual(a.entries[0].open, ["chat", "pdf", "other"]);
    assert.equal(a.entries[0].active_pane, "chat");
  });
});

test("only the Lens page is served so that a freeze names its place", () => {
  const { served } = fixture();
  assert.deepEqual(served("file:///fixture/index.html?lensWindow=2"), {
    "Content-Type": ["text/html"],
    "Document-Policy": ["include-js-call-stacks-in-crash-reports"],
  });
  assert.equal(served("https://example.com/"), undefined);
});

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

function sample(a, pane, usedHeapSize, senderFrame = a.wc.mainFrame) {
  a.wc.emit("ipc-message", { senderFrame }, "lens:renderer-heartbeat", true,
    { pane, usedHeapSize, totalHeapSize: 600000, heapSizeLimit: 4194048, url: "/private" });
}

test("heap budget warns once in development, without forcing recovery", async () => {
  const a = fixture();
  sample(a, "chat", 512 * 1024);
  await flush();
  assert.equal(a.entries.length, 0);
  sample(a, "mockups", 512 * 1024 + 1);
  sample(a, "mockups", 550000);
  await flush();
  assert.equal(a.entries.length, 1);
  assert.equal(a.entries[0].usedHeapKiB, 524289);
  assert.deepEqual(a.actions, []);
});

test("production retains only safe main-frame measurements across a crash until navigation", async () => {
  const a = fixture(false, false);
  sample(a, "chat", 10000);
  sample(a, "mockups", 550000);
  sample(a, "terminal", 42, { url: a.wc.mainFrame.url });
  a.wc.emit("render-process-gone");
  await flush();
  assert.deepEqual(a.entries, []);
  assert.deepEqual(a.diagnostics(), { activePane: "mockups", previousPane: "chat", navigationAgeMs: 0,
    sampleAgeMs: 0, usedHeapKiB: 550000, totalHeapKiB: 600000, heapLimitKiB: 4194048 });
  a.navigate();
  assert.equal(a.diagnostics(), null);
  sample(a, "/private", NaN);
  assert.equal(a.diagnostics().activePane, "other");
  assert.equal(a.diagnostics().usedHeapKiB, null);
});

test("startup leaves Chromium and V8 heap flags alone", () => {
  const source = require("node:fs").readFileSync(require.resolve("./main.cjs"), "utf8");
  assert.doesNotMatch(source, /max[-_]old[-_]space[-_]size|LENS_RENDERER_MAX_OLD_SPACE_MB/);
});
