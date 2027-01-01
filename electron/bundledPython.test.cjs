"use strict";

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const repoRoot = path.resolve(__dirname, "..");
const mainPath = path.join(__dirname, "main.cjs");
const mainSource = fs.readFileSync(mainPath, "utf8");

function loadMainInSimulatedBundle({
  extraEnv = {},
  existingPaths = new Set(),
  simulatedAppDir = "/opt/egregore-lens/resources/app",
} = {}) {
  const simulatedDirname = path.join(simulatedAppDir, "electron");
  const baseEnv = {
    HOME: "/clean/home",
    PATH: "/usr/bin:/bin",
    PYTHONPATH: "/extra/py",
    PYTHONHOME: "/stale/host/python",
    VIRTUAL_ENV: "/stale/host/.venv",
    ...extraEnv,
  };
  const spawns = [];
  let onReady;

  const app = {
    setPath() {},
    getPath: (name) => `/clean/${name}`,
    whenReady() {
      return { then(cb) { onReady = cb; } };
    },
    on() {},
    quit() {},
  };
  class BrowserWindow extends EventEmitter {
    constructor() {
      super();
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
      ipcMain: { handle() {}, on() {} },
      dialog: {},
      screen: { getPrimaryDisplay: () => ({ workAreaSize: { width: 1280, height: 800 } }) },
      session: { defaultSession: {} },
      shell: { async openExternal() {} },
      webContents: { getAllWebContents: () => [] },
    },
    "node:fs": {
      existsSync: (p) => existingPaths.has(path.resolve(String(p))),
      mkdirSync() {},
    },
    "node:path": path,
    "node:os": { homedir: () => baseEnv.HOME },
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
    "node:crypto": require("node:crypto"),
    "./imageAttachmentTemp.cjs": {},
    "./attachmentRetention.cjs": require("./attachmentRetention.cjs"),
    "./mobileDesktop.cjs": { getActiveUploadPaths: () => [], ensurePrivateSubdir() {} },
    "./rendererWatchdog.cjs": { installRendererWatchdog() {} },
    "./rendererWatch.cjs": { watchRenderer() {} },
    "./imageDataUrl.cjs": {},
    "./artifactServer.cjs": { createArtifactServerRegistry: () => ({}) },
    "./browserGuestHost.cjs": { createBrowserGuestHost: () => ({}) },
    "./browserGuestSecurity.cjs": { installBrowserGuestSecurity() {} },
    "./browserGuestDownloads.cjs": { noteTypedAddress() {} },
    "./browserGuestShortcuts.cjs": { installBrowserGuestShortcuts() {} },
    "./vendorView.cjs": { registerVendorView() {} },
    "./firstPrograms.cjs": { firstPrograms: async () => null },
    "./terminalIpc.cjs": { createTerminalIpc: () => ({ install() {}, trackWindow() {}, dispose() {} }) },
    "./mobileServer.cjs": { startMobileServer: async () => null },
    "./externalLinks.cjs": { installExternalLinkHandler() {} },
    "./pendingInvokes.cjs": require("./pendingInvokes.cjs"),
    "./invokeErrors.cjs": require("./invokeErrors.cjs"),
    "./bridgeShutdown.cjs": require("./bridgeShutdown.cjs"),
    "./storageFlush.cjs": { installStorageFlush() {} },
    "./openExternal.cjs": { openExternalWebUrl() {}, openExternalPath() {} },
    "./exportSlidesPdf.cjs": { exportSlidesPdf() {} },
    "./reviewSnapshot.cjs": { createReviewSnapshotHandler: () => async () => ({}) },
    "./mockupHost.cjs": { installMockupHost: () => ({}) },
    "./mockupHostCore.cjs": {
      resolveMockupRoot: () => null,
      readMockupVersion: () => null,
      hardenMockupWebviewPreferences() {},
    },
    "./mockupPicker.cjs": { createMockupPicking: () => ({}) },
    "./workbenchWindows.cjs": {
      createWorkbenchWindows: () => ({
        install() {},
        attachMain() {},
        restore: async () => {},
        beginQuit() {},
      }),
    },
    "./sharedDiscussions.cjs": require("./__tests__/quietDiscussions.cjs"),
    "./sharedProjects.cjs": require("./__tests__/quietProjects.cjs"),
    "./coreSettings.cjs": require("./__tests__/quietSettings.cjs"),
    "./commentFileService.cjs": { createCommentFileService: () => ({ limits: {}, fromWindow: async () => null, stop: async () => {} }) },
    "./dataHome.cjs": { ...require("./dataHome.cjs"), prepareDataHome() {} },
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
      stripManagedGraphicsEnv: (env) => ({ ...env }),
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
    "./coreFeatureSwitches.cjs": require("./coreFeatureSwitches.cjs"),
    "./coreBridgeHost.cjs": { createCoreBridgeHost: () => ({ connect() {}, handle() {}, close() {} }) },
    "./bridgeLiveHost.cjs": { createBridgeLiveHost: () => ({ connect() {}, handle() {}, close() {}, forwardEvent() {}, observe() {} }) },
    "./streamPortBridge.cjs": { createStreamPortBridge: () => ({ attach() {}, detach() {}, forwardEvent: () => 0, closeAll() {} }) },
    "./pluginRegistry.cjs": { registerPluginRegistryIpc() {} },
    "./fileWatch.cjs": { createFileWatch: () => ({ watch() {}, unwatch() {}, closeAll() {} }) },
    "./mockupChoices.cjs": { readChoices: () => ({}), saveChoice() {} },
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
  };

  vm.runInNewContext(
    mainSource,
    {
      require(id) {
        assert.ok(Object.hasOwn(modules, id), `Unexpected dependency: ${id}`);
        return modules[id];
      },
      __dirname: simulatedDirname,
      process: {
        env: { ...baseEnv },
        argv: ["electron", path.join(simulatedDirname, "main.cjs")],
        platform: "linux",
        stdout: { write() {} },
        stderr: { write() {} },
      },
      URL,
      URLSearchParams,
      console,
      setTimeout,
      clearTimeout,
    },
    { filename: mainPath },
  );

  return {
    spawns,
    async ready() { await onReady(); },
  };
}

test("packaged Electron prefers bundled resources/python over host VIRTUAL_ENV and scrubs host Python env", async () => {
  const bundledPy = "/opt/egregore-lens/resources/python/bin/python3";
  const main = loadMainInSimulatedBundle({
    existingPaths: new Set([bundledPy, "/stale/host/.venv/bin/python"]),
  });
  await main.ready();
  assert.equal(main.spawns.length, 1);
  const child = main.spawns[0];
  assert.equal(child.command, bundledPy);
  assert.deepEqual(child.args, ["-m", "lens.electron_bridge"]);
  assert.equal(child.options.env.PYTHONNOUSERSITE, "1");
  assert.equal(child.options.env.PYTHONHOME, undefined);
  assert.equal(child.options.env.VIRTUAL_ENV, undefined);
  assert.ok(
    child.options.env.PYTHONPATH.startsWith(
      "/opt/egregore-lens/resources/app/src-tauri/src-python",
    ),
  );
});

test("the bridge finds the bundled CLI on a bare PATH and leaves unbundled runs alone", async () => {
  for (const present of [true, false]) {
    const bin = "/opt/egregore-lens/resources/nexus/bin";
    const main = loadMainInSimulatedBundle({ existingPaths: new Set(present ? [bin + "/nexus"] : []) });
    await main.ready();
    assert.equal(main.spawns[0].options.env.PATH, present ? bin + ":/usr/bin:/bin" : "/usr/bin:/bin");
  }
});

test("explicit LENS_PYTHON override still takes precedence over bundled Python", async () => {
  const bundledPy = "/opt/egregore-lens/resources/python/bin/python3";
  const overridePy = "/custom/python3.13/bin/python3";
  const main = loadMainInSimulatedBundle({
    extraEnv: { LENS_PYTHON: overridePy },
    existingPaths: new Set([bundledPy, overridePy]),
  });
  await main.ready();
  assert.equal(main.spawns.length, 1);
  assert.equal(main.spawns[0].command, overridePy);
});

test("AppImage and prealpha launcher scripts ship bundled Python and remove build-host .venv fallbacks", () => {
  const appImageScript = fs.readFileSync(
    path.join(repoRoot, "scripts", "build-electron-appimage.mjs"),
    "utf8",
  );
  const prealphaScript = fs.readFileSync(
    path.join(repoRoot, "scripts", "build-electron-prealpha.mjs"),
    "utf8",
  );

  assert.doesNotMatch(appImageScript, /\$\{root\}\/\.venv/, "AppRun must not hardcode build-host .venv");
  assert.doesNotMatch(appImageScript, /image_dir\/\.\.\/\.venv/, "AppRun must not probe host ../.venv");
  assert.match(appImageScript, /resources\/python\/bin\/python3/);
  assert.match(appImageScript, /PYTHONNOUSERSITE=1/);
  assert.match(appImageScript, /unset PYTHONHOME VIRTUAL_ENV/);

  assert.doesNotMatch(prealphaScript, /\$REPO_ROOT\/\.venv/, "run-egregore-lens must not fall back to repo .venv");
  assert.match(prealphaScript, /bundleElectronPython/);
  assert.match(prealphaScript, /resources\/python\/bin\/python3/);
  assert.match(prealphaScript, /PYTHONNOUSERSITE=1/);
  assert.match(prealphaScript, /unset PYTHONHOME VIRTUAL_ENV/);
});

test("auditRelocatablePython rejects absolute symlinks, escaping symlinks, and host-path .pth files", async () => {
  const { auditRelocatablePython } = await import(
    path.join(repoRoot, "scripts", "bundle-electron-python.mjs")
  );
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "t1703-audit-"));
  try {
    const pyRoot = path.join(tmp, "python");
    const binDir = path.join(pyRoot, "bin");
    const spDir = path.join(pyRoot, "lib", "python3.13", "site-packages");
    await fsp.mkdir(binDir, { recursive: true });
    await fsp.mkdir(spDir, { recursive: true });
    const py3 = path.join(binDir, "python3");
    await fsp.writeFile(py3, "#!/usr/bin/env bash\necho 3.13.7\n", { mode: 0o755 });
    await fsp.symlink("python3", path.join(binDir, "python"));

    // Clean tree passes
    assert.equal(await auditRelocatablePython({ destDir: pyRoot, hostRoot: repoRoot }), "3.13.7");

    // Host-path .pth fails
    const badPth = path.join(spDir, "leak.pth");
    await fsp.writeFile(badPth, "/home/builder/Projects/pactree-py/src\n");
    await assert.rejects(
      () => auditRelocatablePython({ destDir: pyRoot, hostRoot: repoRoot }),
      /Non-relocatable path in bundled \.pth/,
    );
    await fsp.rm(badPth);

    // Absolute symlink fails
    const absLink = path.join(binDir, "abs-link");
    await fsp.symlink("/usr/bin/python3", absLink);
    await assert.rejects(
      () => auditRelocatablePython({ destDir: pyRoot, hostRoot: repoRoot }),
      /Non-relocatable absolute symlink/,
    );
    await fsp.rm(absLink);

    // Relative symlink escaping root fails
    const escLink = path.join(binDir, "esc-link");
    await fsp.symlink("../../../etc/hosts", escLink);
    await assert.rejects(
      () => auditRelocatablePython({ destDir: pyRoot, hostRoot: repoRoot }),
      /Symlink escapes bundled Python root|Broken symlink/,
    );
    await fsp.rm(escLink);
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true });
  }
});

test("bundle-electron-python smoke check verifies PXR1 support and extensions() readback", () => {
  const bundleScript = fs.readFileSync(
    path.join(repoRoot, "scripts", "bundle-electron-python.mjs"),
    "utf8",
  );
  assert.match(bundleScript, /assert b"PXR1" in eng_path\.read_bytes\(\)/);
  assert.match(bundleScript, /handle\.extensions\(kind="lens\.bundle\.smoke\.v1"/);
  assert.match(bundleScript, /row\.get\("created_at_ns"\)/);
});
