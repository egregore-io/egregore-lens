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
      ipcMain: { handle: (channel, callback) => handlers.set(channel, callback), on() {} },
      dialog: {},
      nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
      nativeTheme: { shouldUseDarkColors: true },
      Notification: class Notification {},
      screen: { getPrimaryDisplay: () => ({ workAreaSize: { width: 1280, height: 800 } }), getAllDisplays: () => [] },
      session: { defaultSession: {} },
      shell: {
        async openExternal(...args) {
          externalCalls.push({ args, env: { ...fakeProcess.env } });
        },
      },
      utilityProcess: {},
      webContents: { getAllWebContents: () => [] },
    },
    "node:crypto": require("node:crypto"),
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
    "./closingLens.cjs": { ...require("./closingLens.cjs"), profileOf: () => ({ take: () => "ours", markClosing() {} }) },
    "./graphicsCard.cjs": {
      GRAPHICS_STATE_FILE: "graphics.json",
      clearAppliedGraphicsEnv() {},
      createGraphicsController: () => ({
        getSyncSnapshot: () => ({ fallbackNotice: null }),
        noteGpuCrash: () => ({ reverted: false }),
        didRevertOnCrash: () => false,
      }),
      createGraphicsStateStore: () => ({ load: () => ({}), save() {} }),
      detectCanSelfRestart: () => false,
      detectGraphicsCards: () => [],
      handleGraphicsPainted() {},
      handleGraphicsSetCard: async () => ({ ok: true }),
      prepareStartupGraphicsSelection: () => ({ applied: null }),
      stripManagedGraphicsEnv: (e) => ({ ...e }),
    },
    "./commentFileService.cjs": { createCommentFileService: () => ({ limits: {}, fromWindow: async () => null, stop: async () => {} }) },
    "./imageAttachmentTemp.cjs": {},
    "./attachmentRetention.cjs": require("./attachmentRetention.cjs"),
    "./mobileDesktop.cjs": { getActiveUploadPaths: () => [], ensurePrivateSubdir() {} },
    "./dataHome.cjs": { ...require("./dataHome.cjs"), prepareDataHome() {} },
    "./imageDataUrl.cjs": {},
    "./artifactServer.cjs": { createArtifactServerRegistry: () => ({}) },
    "./browserGuestHost.cjs": {
      createBrowserGuestHost() {
        calls.push(["createBrowserGuestHost"]);
        return {};
      },
    },
    "./browserGuestDownloads.cjs": { noteTypedAddress() {} },
    "./browserGuestSecurity.cjs": { installBrowserGuestSecurity() {} },
    "./browserGuestShortcuts.cjs": { installBrowserGuestShortcuts() {} },
    "./terminalIpc.cjs": { createTerminalIpc: () => ({ install() {}, trackWindow() {}, dispose() {} }) },
    "./externalLinks.cjs": { installExternalLinkHandler() {} },
    "./terminalPtyHost.cjs": {},
    "./pendingInvokes.cjs": require("./pendingInvokes.cjs"),
    "./invokeErrors.cjs": require("./invokeErrors.cjs"),
    "./bridgeShutdown.cjs": require("./bridgeShutdown.cjs"),
    "./storageFlush.cjs": {
      installStorageFlush() { calls.push(["installStorageFlush"]); },
    },
    "./processDeaths.cjs": {
      createDeathLog: () => ({ write() {}, record() {} }),
      createReloadGuard: () => ({ decide: () => "auto_reload" }),
      watchHelpers() {},
      watchPage() {},
    },
    "./gpuRecovery.cjs": {
      createCrashMarkerStore: () => ({ load: () => [], save() {} }),
      createGpuRecovery: () => ({
        registerWindow() {},
        noteHeartbeat() {},
        onGpuGone() {},
        isRecovering: () => false,
      }),
    },
    "./systemMenu.cjs": { keepSystemMenuAway() {} },
    "./rendererWatchdog.cjs": { installRendererWatchdog() {} },
    "./rendererWatch.cjs": { watchRenderer() {} },
    "./openExternal.cjs": {
      browserOpener: () => ({}),
      openExternalWebUrl: async (rawUrl) => {
        const parsed = new URL(String(rawUrl));
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
          throw new Error(`Unsupported external URL scheme: ${parsed.protocol}`);
        }
        await modules.electron.shell.openExternal(parsed.toString());
        return { ok: true };
      },
      openExternalPath() {},
    },
    "./exportSlidesPdf.cjs": { exportSlidesPdf() {} },
    "./reviewSnapshot.cjs": { createReviewSnapshotHandler: () => async () => ({}) },
    "./mockupHost.cjs": { installMockupHost: () => ({ isPartition: () => false, guardGuest() {} }) },
    "./mockupHostCore.cjs": {
      resolveMockupRoot: () => null,
      readMockupVersion: () => null,
      readSharedMockupVersion: () => null,
      hardenMockupWebviewPreferences() {},
    },
    "./mockupPicker.cjs": { createMockupPicking: () => ({}) },
    "./mockupChoices.cjs": { readChoices: () => ({}), saveChoice() {} },
    "./workbenchWindows.cjs": {
      createWorkbenchWindows: () => ({
        install() {},
        attachMain() {},
        restore: async () => {},
        beginQuit() {},
      }),
    },
    "./nexusSupervisor.cjs": {
      createNexusSupervisor: () => ({
        start: async () => ({ state: "disabled", ownership: "none" }),
        stop: async () => ({ forced: false, alreadyExited: true }),
        restart: async () => ({ state: "disabled", ownership: "none" }),
        checkHealth: async () => ({ state: "disabled", ownership: "none" }),
        isRunning: () => false,
        getStatus: () => ({ state: "disabled", ownership: "none" }),
      }),
    },
    "./terminalUpdate.cjs": require("./terminalUpdate.cjs"),
    "./appUpdater.cjs": {
      createAppUpdater: () => ({
        getStatus: () => ({ state: "idle" }),
        checkForUpdates: async () => ({ state: "idle" }),
        downloadAndVerifyUpdate: async () => ({ ok: false }),
        installReadyUpdate: async () => ({ ok: false }),
        dismissOutcome: () => ({ ok: true }),
        confirmUpdateStartup: () => null,
        reconcilePendingUpdateOnStartup: () => null,
      }),
    },
    "./openTarget.cjs": require("./openTarget.cjs"),
    "./sharedDiscussions.cjs": require("./__tests__/quietDiscussions.cjs"),
    "./sharedProjects.cjs": require("./__tests__/quietProjects.cjs"),
    "./coreSettings.cjs": require("./__tests__/quietSettings.cjs"),
    "./coreFeatureSwitches.cjs": require("./coreFeatureSwitches.cjs"),
    "./coreBridgeHost.cjs": { createCoreBridgeHost: () => ({ connect() {}, handle() {}, close() {} }) },
    "./bridgeLiveHost.cjs": { createBridgeLiveHost: () => ({ connect() {}, handle() {}, close() {}, forwardEvent() {}, observe() {} }) },
    "./streamPortBridge.cjs": { createStreamPortBridge: () => ({ attach() {}, detach() {}, forwardEvent: () => 0, closeAll() {} }) },
    "./pluginRegistry.cjs": { registerPluginRegistryIpc() {} },
    "./fileWatch.cjs": { createFileWatch: () => ({ watch() {}, unwatch() {}, closeAll() {} }) },
    "./vendorView.cjs": { registerVendorView() {} },
    "./firstPrograms.cjs": { firstPrograms: async () => null },
    "./mobileServer.cjs": { startMobileServer: async () => null },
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
    setTimeout,
    clearTimeout,
    setImmediate,
    clearImmediate,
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
  const { LENS_CORE_BOOT_TOKEN, ...restEnv } = child.options.env;
  assert.match(String(LENS_CORE_BOOT_TOKEN || ""), /^[0-9a-f-]{36}$/i);
  assert.deepEqual(restEnv, {
    ...main.inheritedEnv,
    MALLOC_ARENA_MAX: "2",
    MALLOC_MMAP_THRESHOLD_: "131072",
    PYTHONPATH: [path.join(__dirname, "..", "src-tauri", "src-python"), desktopEnv.PYTHONPATH].join(path.delimiter),
  });
  main.assertEnvUnchanged();
});
