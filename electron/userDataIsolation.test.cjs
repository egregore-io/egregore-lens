"use strict";

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const mainPath = path.join(__dirname, "main.cjs");
const mainSource = fs.readFileSync(mainPath, "utf8");
const desktopEnv = {
  HOME: "/desktop/home",
  PATH: "/desktop/bin:/usr/bin",
  XDG_CONFIG_HOME: "/desktop/config",
  XDG_DATA_HOME: "/desktop/data",
  XDG_CACHE_HOME: "/desktop/cache",
  XDG_STATE_HOME: "/desktop/state",
  XDG_CONFIG_DIRS: "/desktop/etc/xdg:/etc/xdg",
  XDG_DATA_DIRS: "/desktop/share:/usr/share",
  XDG_RUNTIME_DIR: "/run/user/1234",
  DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1234/bus",
  DISPLAY: ":42",
  PYTHONPATH: "/desktop/python",
  LENS_DATA_HOME: "/private/lens-data",
};

// Execute the real entrypoint without Electron, children, disk writes, or any
// changes to the test runner's environment. Every host boundary is a fake.
function loadMain(extraEnv = {}) {
  const inheritedEnv = { ...desktopEnv, ...extraEnv };
  const failMutation = () => { throw new Error("main must not mutate process.env"); };
  const env = new Proxy(Object.freeze({ ...inheritedEnv }), {
    set: failMutation,
    deleteProperty: failMutation,
    defineProperty: failMutation,
  });
  const fakeProcess = new Proxy({
    env,
    argv: ["electron", mainPath],
    platform: "linux",
    stdout: { write() {} },
    stderr: { write() {} },
  }, {
    set(target, key, value) {
      if (key === "env") return failMutation();
      return Reflect.set(target, key, value);
    },
  });
  const calls = [];
  const handlers = new Map();
  const externalCalls = [];
  const spawns = [];
  let onReady;
  const app = {
    setPath: (name, value) => calls.push(["setPath", name, value]),
    getPath: (name) => `/desktop/${name}`,
    whenReady() {
      calls.push(["whenReady"]);
      return { then(callback) { onReady = callback; } };
    },
    on() {},
    quit() {},
  };
  class BrowserWindow extends EventEmitter {
    constructor() {
      super();
      calls.push(["BrowserWindow"]);
      this.webContents = new EventEmitter();
    }
    static getAllWindows() { return []; }
    isDestroyed() { return false; }
    async loadURL() {}
    async loadFile() {}
  }
  const modules = {
    "./mainWindowPlacement.cjs": { mainWindowPlacement: () => ({ options: {}, attach() {} }) },
    electron: {
      app,
      BrowserWindow,
      ipcMain: { handle: (channel, callback) => handlers.set(channel, callback) },
      dialog: {},
      session: {},
      shell: {
        async openExternal(...args) {
          externalCalls.push({ args, env: { ...fakeProcess.env } });
        },
      },
    },
    "node:fs": {
      existsSync: () => false,
      mkdirSync: (dir, options) => calls.push(["mkdirSync", dir, { ...options }]),
    },
    "node:path": path,
    "node:os": { homedir: () => desktopEnv.HOME },
    "node:readline": { createInterface: () => new EventEmitter() },
    "node:child_process": {
      spawn(command, args, options) {
        spawns.push({ command, args: [...args], options });
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.stdin = { write() {} };
        child.kill = () => {};
        return child;
      },
    },
    "./imageAttachmentTemp.cjs": {},
    "./dataHome.cjs": { ...require("./dataHome.cjs"), prepareDataHome() {} },
    "./imageDataUrl.cjs": {},
    "./artifactServer.cjs": { createArtifactServerRegistry: () => ({}) },
    "./browserGuestHost.cjs": {
      createBrowserGuestHost() {
        calls.push(["createBrowserGuestHost"]);
        return {};
      },
    },
    "./browserGuestSecurity.cjs": { installBrowserGuestSecurity() {} },
    "./terminalPtyHost.cjs": {},
    "./pendingInvokes.cjs": require("./pendingInvokes.cjs"),
    "./bridgeShutdown.cjs": require("./bridgeShutdown.cjs"),
    "./storageFlush.cjs": {
      installStorageFlush() { calls.push(["installStorageFlush"]); },
    },
  };
  vm.runInNewContext(mainSource, {
    require(id) {
      assert.ok(Object.hasOwn(modules, id), `Unexpected dependency: ${id}`);
      return modules[id];
    },
    __dirname,
    process: fakeProcess,
    URL,
    URLSearchParams,
    console,
  }, { filename: mainPath });
  return {
    calls,
    handlers,
    externalCalls,
    spawns,
    inheritedEnv,
    async ready() { await onReady(); },
    assertEnvUnchanged() { assert.deepEqual({ ...env }, inheritedEnv); },
  };
}

test("user-data override resolves and creates both Chromium paths before host initialization", async () => {
  const override = "./test-profiles/../isolated profile";
  const resolved = path.resolve(override);
  const main = loadMain({ LENS_ELECTRON_USER_DATA_DIR: override });
  await main.ready();
  assert.deepEqual(main.calls.slice(0, 3), [
    ["mkdirSync", resolved, { recursive: true }],
    ["setPath", "userData", resolved],
    ["setPath", "sessionData", resolved],
  ]);
  assert.deepEqual(main.calls.filter(([name]) => name === "setPath"), [
    ["setPath", "userData", resolved],
    ["setPath", "sessionData", resolved],
  ]);
  for (const name of ["createBrowserGuestHost", "installStorageFlush", "whenReady", "BrowserWindow"]) {
    assert.ok(main.calls.findIndex(([call]) => call === name) >= 3, `${name} must follow path setup`);
  }
  main.assertEnvUnchanged();
});

test("absent or empty override leaves Electron's default paths untouched", async (t) => {
  for (const extraEnv of [{}, { LENS_ELECTRON_USER_DATA_DIR: "" }]) {
    await t.test(JSON.stringify(extraEnv), async () => {
      const main = loadMain(extraEnv);
      await main.ready();
      assert.deepEqual(main.calls.filter(([name]) => name === "setPath" || name === "mkdirSync"), []);
      main.assertEnvUnchanged();
    });
  }
});

test("external HTTP(S) links inherit desktop XDG without private Chromium path rewrites", async () => {
  const main = loadMain({ LENS_ELECTRON_USER_DATA_DIR: "/private/chromium" });
  await main.ready();
  const openExternal = main.handlers.get("lens:open-external");
  for (const url of ["https://example.test/path?q=value", "http://example.test/"]) {
    assert.equal((await openExternal({}, url)).ok, true);
  }
  assert.deepEqual(main.externalCalls, [
    { args: ["https://example.test/path?q=value"], env: main.inheritedEnv },
    { args: ["http://example.test/"], env: main.inheritedEnv },
  ]);
  for (const url of ["file:///private/lens-data", "javascript:alert(1)", "mailto:user@example.test", "ftp://example.test/", "data:text/plain,hello", "not a URL"]) {
    await assert.rejects(() => openExternal({}, url));
  }
  assert.equal(main.externalCalls.length, 2, "invalid schemes must never reach the desktop opener");
  main.assertEnvUnchanged();
});

test("Python startup inherits desktop XDG and only extends PYTHONPATH", async () => {
  const main = loadMain({ LENS_ELECTRON_USER_DATA_DIR: "/private/chromium" });
  assert.equal(main.spawns.length, 0, "Python must wait for app readiness");
  await main.ready();
  assert.equal(main.spawns.length, 1);
  const child = main.spawns[0];
  assert.equal(child.command, "python3");
  assert.deepEqual(child.args, ["-m", "lens.electron_bridge"]);
  assert.deepEqual({ ...child.options.env }, {
    ...main.inheritedEnv,
    PYTHONPATH: [path.join(__dirname, "..", "src-tauri", "src-python"), desktopEnv.PYTHONPATH].join(path.delimiter),
  });
  main.assertEnvUnchanged();
});
