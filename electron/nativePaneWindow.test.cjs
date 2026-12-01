const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

// Execute the actual main entry point with inert Electron/host dependencies.
// No app, Python process, IPC server, window or Browser guest is started.
function host(production = false) {
  const handlers = new Map();
  const windows = [];
  let resolveLoad;
  let rejectLoad;
  const loading = new Promise((resolve, reject) => { resolveLoad = resolve; rejectLoad = reject; });
  class BrowserWindow {
    constructor(options = {}) { this.icon = options.icon; this.webContents = { on() {} }; this.destroyed = false; windows.push(this); }
    loadURL(url) { this.url = url; return loading; }
    loadFile(file, options) { this.file = file; this.options = options; return loading; }
    isDestroyed() { return this.destroyed; }
    destroy() { this.destroyed = true; }
  }
  const electron = {
    app: { whenReady: () => ({ then() {} }), on() {} },
    BrowserWindow,
    ipcMain: { handle: (id, handler) => handlers.set(id, handler) },
    session: {},
  };
  const inert = {
    "./artifactServer.cjs": { createArtifactServerRegistry: () => ({}) },
    "./browserGuestHost.cjs": { createBrowserGuestHost: () => ({}) },
    "./browserGuestSecurity.cjs": { installBrowserGuestSecurity() {} },
    "./terminalPtyHost.cjs": { createTerminalPtyHost() { throw new Error("must not create terminal"); } },
    "./exportSlidesPdf.cjs": { exportSlidesPdf() { throw new Error("must not export slides"); } },
    "node:child_process": { spawn() { throw new Error("must not spawn"); } },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "main.cjs"), "utf8"), {
    require: (id) => id === "electron" ? electron : inert[id] ?? require(id),
    __dirname, URL, URLSearchParams, Buffer, console,
    process: { env: { NODE_ENV: production ? "production" : "development" }, argv: [], stdout: { write() {} }, stderr: { write() {} } },
  }, { filename: "electron/main.cjs" });
  return { open: handlers.get("lens:open-pane-window"), windows, resolveLoad, rejectLoad };
}

const transfer = { surfaceId: "browser-actual", snapshot: { tabs: ["first", "second"], activeTabId: "second" } };

for (const production of [false, true]) {
  test(`actual Electron handler carries state and awaits ${production ? "packaged loadFile" : "development loadURL"}`, async () => {
    const h = host(production);
    let settled = false;
    const result = h.open({}, { paneId: "browser", surfaceState: transfer, chatBinding: { resolverId: "example" } }).then((reply) => { settled = true; return reply; });
    await Promise.resolve();
    assert.equal(settled, false);
    const win = h.windows[0];
    const fragment = production ? win.options.hash : new URL(win.url).hash.slice(1);
    assert.deepEqual(JSON.parse(new URLSearchParams(fragment).get("surfaceState")), transfer);
    const query = production ? win.options.query : Object.fromEntries(new URL(win.url).searchParams);
    assert.equal(query.surfaceState, undefined);
    assert.equal(query.chatBinding, '{"resolverId":"example"}');
    h.resolveLoad();
    assert.equal((await result).stateTransferVersion, 1);
  });
}

test("actual Electron handler rejects failed load and destroys only provisional window", async () => {
  const h = host();
  const pending = h.open({}, { paneId: "browser", surfaceState: transfer });
  h.rejectLoad(new Error("load refused"));
  await assert.rejects(pending, /load refused/);
  assert.equal(h.windows[0].destroyed, true);
});

test("actual Electron handler refuses invalid transfer before creating a window", async () => {
  const h = host();
  await assert.rejects(h.open({}, { paneId: "browser", surfaceState: { surfaceId: "browser-actual", snapshot: { text: "x".repeat(65536) } } }), /exceeds/);
  assert.equal(h.windows.length, 0);
});

test("Lens windows use the approved Lens icon", async () => {
  // Development serves public/; a packaged build serves dist/, which Vite fills from public/.
  const h = host(false);
  h.open({}, { paneId: "browser", surfaceState: transfer, chatBinding: { resolverId: "example" } });
  await Promise.resolve();
  const icon = h.windows[0].icon;
  assert.equal(icon, path.join(path.resolve(__dirname, ".."), "public", "lens-icon.png"));
  assert.ok(fs.existsSync(icon));
});
