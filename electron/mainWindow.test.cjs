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
  let readyCallback = null;
  let resolveLoad;
  let rejectLoad;
  const loading = new Promise((resolve, reject) => {
    resolveLoad = resolve;
    rejectLoad = reject;
  });
  class BrowserWindow {
    constructor(options = {}) {
      this.icon = options.icon;
      this.webContents = { on() {} };
      this.destroyed = false;
      windows.push(this);
    }
    loadURL(url) {
      this.url = url;
      return loading;
    }
    loadFile(file, options) {
      this.file = file;
      this.options = options;
      return loading;
    }
    isDestroyed() {
      return this.destroyed;
    }
    destroy() {
      this.destroyed = true;
    }
  }
  const electron = {
    app: {
      whenReady: () => ({
        then(cb) {
          readyCallback = cb;
        },
      }),
      on() {},
    },
    BrowserWindow,
    ipcMain: { handle: (id, handler) => handlers.set(id, handler) },
    session: {},
  };
  const inert = {
    "./artifactServer.cjs": { createArtifactServerRegistry: () => ({}) },
    "./browserGuestHost.cjs": { createBrowserGuestHost: () => ({}) },
    "./browserGuestSecurity.cjs": { installBrowserGuestSecurity() {} },
    "./terminalPtyHost.cjs": {
      createTerminalPtyHost() {
        throw new Error("must not create terminal");
      },
    },
    "./exportSlidesPdf.cjs": {
      exportSlidesPdf() {
        throw new Error("must not export slides");
      },
    },
    "node:child_process": {
      spawn() {
        return {
          stdout: { on() {}, pipe() {}, setEncoding() {} },
          stderr: { on() {} },
          stdin: { write() {} },
          on() {},
          kill() {},
        };
      },
    },
    "node:readline": { createInterface: () => ({ on() {} }) },
    readline: { createInterface: () => ({ on() {} }) },
  };
  vm.runInNewContext(
    fs.readFileSync(path.join(__dirname, "main.cjs"), "utf8"),
    {
      require: (id) => (id === "electron" ? electron : inert[id] ?? require(id)),
      __dirname,
      URL,
      URLSearchParams,
      Buffer,
      console: { ...console, error() {} },
      process: {
        env: { NODE_ENV: production ? "production" : "development" },
        argv: [],
        stdout: { write() {} },
        stderr: { write() {} },
      },
    },
    { filename: "electron/main.cjs" },
  );
  return {
    handlers,
    windows,
    triggerReady: () => readyCallback?.(),
    resolveLoad,
    rejectLoad,
  };
}

test("retires lens:open-pane-window IPC handler (T-639 Slice 4)", () => {
  const h = host(false);
  assert.equal(h.handlers.has("lens:open-pane-window"), false);
});

for (const production of [false, true]) {
  test(`main Lens window loads cleanly in ${production ? "packaged loadFile" : "development loadURL"} mode`, async () => {
    const h = host(production);
    h.triggerReady();
    await Promise.resolve();
    assert.equal(h.windows.length, 1);
    const win = h.windows[0];
    if (production) {
      assert.ok(win.file.endsWith(path.join("dist", "index.html")));
    } else {
      assert.ok(win.url.startsWith("http://"));
    }
    h.resolveLoad();
    await Promise.resolve();
    assert.equal(win.destroyed, false);
  });
}

test("main Lens window destroys provisional window on failed load", async () => {
  const h = host(false);
  h.triggerReady();
  await Promise.resolve();
  assert.equal(h.windows.length, 1);
  h.rejectLoad(new Error("load refused"));
  await new Promise((r) => setImmediate(r));
  assert.equal(h.windows[0].destroyed, true);
});

test("Lens windows use the approved Lens icon", async () => {
  const h = host(false);
  h.triggerReady();
  await Promise.resolve();
  const icon = h.windows[0].icon;
  assert.equal(
    icon,
    path.join(path.resolve(__dirname, ".."), "public", "lens-icon.png"),
  );
  assert.ok(fs.existsSync(icon));
  h.resolveLoad();
});
