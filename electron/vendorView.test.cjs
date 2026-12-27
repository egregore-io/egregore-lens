"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { registerVendorView } = require("./vendorView.cjs");

const bounds = { x: 1, y: 40, width: 480, height: 320 };
const maker = { kind: "codex", id: "one", bounds, url: "https://developers.openai.com/codex/cli/" };
const auth = { ...maker, url: "https://auth.openai.com/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback" };
const turn = () => new Promise(resolve => setImmediate(resolve));

function fixture() {
  const calls = new Map(), notices = [], external = [], views = [], partitions = [];
  const sender = Object.assign(new EventEmitter(), {
    isDestroyed: () => false, getZoomFactor: () => 2,
    send: (topic, item) => {
      assert.equal(topic, "lens:vendor-view-status");
      assert.deepEqual(Object.keys(item), ["id", "state"]);
      notices.push(item);
    },
  });
  const owner = {
    webContents: sender, isDestroyed: () => false, getContentSize: () => [800, 640],
    contentView: { addChildView() {}, removeChildView(view) { view.removed = true; } },
  };
  class Guest {
    constructor({ webPreferences }) {
      views.push(this);
      this.prefs = webPreferences;
      this.webContents = Object.assign(new EventEmitter(), {
        isDestroyed() { return !!this.closed; },
        close() { this.closed = true; this.emit("destroyed"); },
        setWindowOpenHandler(handler) { this.popup = handler; },
        async loadURL(url) { this.url = url; },
        getURL() { return this.url; },
      });
    }
    setVisible(v) { this.visible = v; }
    setBounds(b) { this.bounds = b; }
  }
  registerVendorView({
    ipcMain: { handle: (key, fn) => calls.set(key, fn) },
    assertTrusted(e) { if (e.untrusted) throw Error("untrusted"); },
    WebContentsView: Guest, BrowserWindow: { fromWebContents: () => owner },
    session: { fromPartition(name) {
      const isolated = Object.assign(new EventEmitter(), {
        name, setPermissionRequestHandler(fn) { this.permit = fn; },
        setPermissionCheckHandler(fn) { this.check = fn; },
        setDisplayMediaRequestHandler() {}, webRequest: { onBeforeRequest() {} },
        async clearData() { this.cleared = true; },
        async clearAuthCache() { this.authCleared = true; },
        async closeAllConnections() { this.disconnected = true; },
      });
      partitions.push(isolated);
      return isolated;
    }},
    shell: { async openExternal(url) { external.push(url); } },
  });
  const invoke = (key, args, event = { sender }) => calls.get("lens:vendor-view-" + key)(event, args);
  return { invoke, sender, views, partitions, notices, external };
}

test("only the owning app frame can open a page, and only a maker's own", () => {
  const { invoke, sender, views } = fixture();
  assert.throws(() => invoke("open", maker, { sender, untrusted: true }));
  for (const change of [
    { url: "file:///tmp/a" }, { url: "http://developers.openai.com/codex/cli/" }, { url: "https://openai.com/" },
    { url: "https://name@developers.openai.com/codex/cli/" }, { url: "https://developers.openai.com:7777/codex/cli/" },
    { kind: "claude" }, { kind: "__proto__" }, { kind: undefined },
  ]) assert.equal(invoke("open", { ...maker, ...change }), false);
  assert.equal(views.length, 0);
});

test("sandbox blocks popups, permissions, downloads and unexpected destinations", async () => {
  const { invoke, views, partitions, external, notices } = fixture();
  assert.equal(invoke("open", maker), true);
  const [view] = views, [partition] = partitions, web = view.webContents;
  assert.equal(view.prefs.session, partition);
  assert.equal(view.prefs.sandbox, true);
  assert.equal(view.prefs.nodeIntegration, false);
  assert.equal(view.prefs.contextIsolation, true);
  assert.equal(view.prefs.preload, undefined);
  assert.equal(web.popup({ url: maker.url }).action, "deny");
  assert.equal(partition.check(), false);
  let prevented = false;
  partition.emit("will-download", { preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  function blocked(url) {
    let stopped = false;
    web.emit("will-redirect", { url, isMainFrame: true, preventDefault() { stopped = true; } });
    return stopped;
  }
  assert.equal(blocked("https://developers.openai.com/codex/"), false);
  assert.equal(blocked("https://accounts.google.com/signin"), true);
  assert.equal(blocked("http://localhost:1455/auth/callback?code=sample"), true);
  assert.equal(blocked("https://other.invalid"), true);
  await turn();
  assert.equal(notices.at(-1).state, "failed");
  assert.deepEqual(external, []);
});

test("geometry and cancellation stay bound to this operation, with fresh private state on reopen", async () => {
  const { invoke, sender, views, partitions } = fixture();
  invoke("open", maker);
  assert.deepEqual(views[0].bounds, { x: 2, y: 80, width: 798, height: 560 });
  assert.equal(invoke("bounds", { id: maker.id, bounds }, { sender: {} }), false);
  assert.equal(invoke("close", maker.id, { sender: {} }), false);
  assert.equal(invoke("open", { ...maker, id: "two" }), true);
  assert.equal(await invoke("close", maker.id), false);
  assert.equal(views[0].removed, true);
  assert.equal(partitions[0].name.startsWith("persist:"), false);
  assert.notEqual(partitions[0].name, partitions[1].name);
  assert.equal(partitions[1].cleared, undefined);
  sender.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
  for (const part of partitions) assert.ok(part.cleared && part.authCleared && part.disconnected);
});

test("a sign-in never gets a view, whatever the program or the page says it is for", async () => {
  const pages = { claude: "https://claude.ai/oauth/authorize?state=private", codex: auth.url,
    agy: "https://accounts.google.com/o/oauth2/v2/auth?state=private", opencode: "https://opencode.ai/auth",
    hermes: "https://portal.nousresearch.com/device" };
  const { invoke, views, partitions, notices, external } = fixture();
  for (const [kind, url] of Object.entries(pages)) {
    for (const purpose of [undefined, "auth", "maker"]) assert.equal(await invoke("open", { ...auth, kind, url, purpose }), false);
  }
  await turn();
  assert.deepEqual([views, partitions, notices, external], [[], [], [], []]);
});

test("a maker page never opens an outside browser", async () => {
  const { invoke, views, external } = fixture();
  assert.equal(invoke("open", maker), true);
  views.at(-1).webContents.emit("did-finish-load");
  await invoke("close", maker.id);
  await turn();
  assert.deepEqual(external, []);
});
