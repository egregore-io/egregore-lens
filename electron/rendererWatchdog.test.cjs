"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const { installRendererWatchdog } = require("./rendererWatchdog.cjs");

function createFakeWindow() {
  const win = new EventEmitter();
  win.destroyed = false;
  win.isDestroyed = () => win.destroyed;
  win.webContents = new EventEmitter();
  win.webContents.id = 1;
  win.webContents.isDestroyed = () => win.destroyed;
  return win;
}

test("a window that is destroyed outright is let go without asking it for anything", () => {
  const win = new EventEmitter();
  const contents = new EventEmitter();
  let gone = false;
  Object.defineProperty(win, "webContents", { get() { if (gone) throw new TypeError("Object has been destroyed"); return contents; } });
  installRendererWatchdog(win, { writeLog: () => {} });
  let reached = false;
  win.on("closed", () => { reached = true; });
  gone = true;
  win.emit("closed");
  assert.equal(reached, true);
  assert.deepEqual([contents.listenerCount("destroyed"), win.listenerCount("unresponsive")], [0, 0]);
});

test("rendererWatchdog logs and reports unresponsive/responsive transitions without polling", () => {
  const win = createFakeWindow();
  const logs = [];
  const events = [];
  let clock = 10_000;

  const wd = installRendererWatchdog(win, {
    windowId: "main",
    writeLog: (line) => logs.push(line),
    reportEvent: (entry) => events.push(entry),
    now: () => clock,
  });

  win.emit("unresponsive");
  clock += 4_250;
  win.emit("responsive");

  assert.equal(events.length, 2);
  assert.equal(events[0].event, "lens.renderer.unresponsive");
  assert.equal(events[0].level, "error");
  assert.equal(events[1].event, "lens.renderer.responsive");
  assert.equal(events[1].data.unresponsiveMs, 4_250);
  assert.match(logs[0], /^\[renderer:unresponsive\]/);
  assert.match(logs[1], /^\[renderer:responsive\]/);

  // Closing the window removes listeners cleanly.
  win.emit("closed");
  win.emit("unresponsive");
  assert.equal(events.length, 2);
  wd.dispose();
});

test("main.cjs logs unexpected SIGBUS bridge exit, notifies windows, and records structured event on respawn", async () => {
  const ipcHandlers = new Map();
  const ipcMain = new EventEmitter();
  ipcMain.handle = (id, fn) => ipcHandlers.set(id, fn);

  let readyCallback = null;
  const spawned = [];
  const stderrChunks = [];
  const allWindows = [];

  class FakeChild extends EventEmitter {
    constructor(pid) {
      super();
      this.pid = pid;
      this.exitCode = null;
      this.signalCode = null;
      this.stdout = new EventEmitter();
      this.stderr = new EventEmitter();
      this.lines = new EventEmitter();
      this.writes = [];
      this.stdin = {
        destroyed: false,
        writableEnded: false,
        end() { this.writableEnded = true; },
        write: (data, _enc, cb) => {
          const msg = JSON.parse(data);
          this.writes.push(msg);
          this.lines.emit("line", JSON.stringify({ type: "response", id: msg.id, ok: true, result: { ok: true } }));
          if (cb) cb(null);
        },
      };
    }
    kill() {}
  }

  class FakeBrowserWindow extends EventEmitter {
    static getAllWindows() { return allWindows; }
    static fromWebContents(contents) { return allWindows.find((w) => w.webContents === contents) ?? null; }
    constructor() {
      super();
      this.destroyed = false;
      this.sent = [];
      this.webContents = new EventEmitter();
      this.webContents.id = allWindows.length + 1;
      this.webContents.mainFrame = { url: "http://localhost:1421/" };
      this.webContents.isDestroyed = () => this.destroyed;
      this.webContents.send = (channel, payload) => this.sent.push({ channel, payload });
      this.webContents.setWindowOpenHandler = () => {};
      allWindows.push(this);
    }
    isDestroyed() { return this.destroyed; }
    loadURL() { return Promise.resolve(); }
    loadFile() { return Promise.resolve(); }
  }

  const electron = {
    app: {
      whenReady: () => ({ then(cb) { readyCallback = cb; } }),
      on() {},
      quit() {},
      getPath: () => "/tmp",
    },
    BrowserWindow: FakeBrowserWindow,
    ipcMain,
    dialog: {},
    nativeTheme: { shouldUseDarkColors: true },
    screen: { getAllDisplays: () => [] },
    session: { defaultSession: { flushStorageData() {} } },
    shell: {},
    webContents: { getAllWebContents: () => [] },
  };

  const mainPath = path.join(__dirname, "main.cjs");
  const source = fs.readFileSync(mainPath, "utf8");
  const customRequire = (id) => {
    if (id === "electron") return electron;
    if (id === "node:child_process") {
      return {
        spawn: () => {
          const child = new FakeChild(50_000 + spawned.length);
          spawned.push(child);
          return child;
        },
      };
    }
    if (id === "node:readline") {
      return {
        createInterface: ({ input }) => {
          const owner = spawned.find((c) => c.stdout === input);
          return owner.lines;
        },
      };
    }
    if (id === "./mainWindowPlacement.cjs") return { mainWindowPlacement: () => ({ options: {}, attach() {} }) };
    if (id === "./artifactServer.cjs") return { createArtifactServerRegistry: () => ({}) };
    if (id === "./browserGuestHost.cjs") return { createBrowserGuestHost: () => ({}) };
    if (id === "./browserGuestSecurity.cjs") return { installBrowserGuestSecurity() {} };
    if (id === "./mockupHost.cjs") return { installMockupHost: () => ({ isPartition: () => false, guardGuest() {} }) };
    if (id === "./sharedDiscussions.cjs") return require("./__tests__/quietDiscussions.cjs");
    if (id === "./sharedProjects.cjs") return require("./__tests__/quietProjects.cjs");
    if (id === "./coreSettings.cjs") return require("./__tests__/quietSettings.cjs");
    if (id === "./terminalPtyHost.cjs") return { createTerminalPtyHost: () => ({}) };
    if (id === "./exportSlidesPdf.cjs") return { exportSlidesPdf: async () => ({}) };
    if (id === "./dataHome.cjs") return { ...require("./dataHome.cjs"), prepareDataHome() {} };
    if (id === "./nexusSupervisor.cjs") {
      return {
        createNexusSupervisor: () => ({
          start: async () => ({ state: "disabled", ownership: "none" }),
          stop: async () => ({ forced: false, alreadyExited: true }),
          restart: async () => ({ state: "disabled", ownership: "none" }),
          checkHealth: async () => ({ state: "disabled", ownership: "none" }),
          getStatus: () => ({ state: "disabled", ownership: "none" }),
        }),
      };
    }
    if (id === "./workbenchWindows.cjs") {
      return { createWorkbenchWindows: () => ({ install() {}, attachMain() {}, destroyAll() {}, register() {}, registerIpc() {}, restore: async () => {} }) };
    }
    if (id === "./mobileServer.cjs") return { startMobileServer: async () => ({ close: async () => {}, publish() {} }) };
    if (id === "./externalLinks.cjs") return { installExternalLinkHandler() {} };
    return require(id.startsWith(".") ? path.join(__dirname, id) : id);
  };

  const sandboxProcess = {
    env: { ...process.env, LENS_MOBILE_ENABLED: "0" },
    argv: [],
    platform: process.platform,
    stderr: { write: (chunk) => { stderrChunks.push(String(chunk)); } },
    stdout: { write: () => {} },
    once() {},
  };

  vm.runInNewContext(source, {
    require: customRequire,
    module: { exports: {} },
    exports: {},
    __filename: mainPath,
    __dirname,
    process: sandboxProcess,
    console,
    Buffer,
    URL,
    URLSearchParams,
    setTimeout,
    clearTimeout,
  }, { filename: mainPath });

  readyCallback();
  await new Promise((r) => setImmediate(r));
  assert.equal(allWindows.length, 1);

  const invokeHandler = ipcHandlers.get("lens:invoke");
  const sender = { sender: allWindows[0].webContents, senderFrame: allWindows[0].webContents.mainFrame };
  await invokeHandler(sender, "lanes.subscribe", { channel_id: "c1", lane: "lens.nexus/agents" });
  assert.equal(spawned.length, 1);

  // Simulate unexpected SIGBUS exit of the Python bridge.
  spawned[0].signalCode = "SIGBUS";
  spawned[0].emit("exit", null, "SIGBUS");

  assert.ok(
    stderrChunks.some((line) => line.includes("[lens-python] bridge exited unexpectedly:") && line.includes("SIGBUS")),
    `expected stderr exit log, got: ${stderrChunks.join("")}`,
  );
  const restartNotices = allWindows[0].sent.filter((m) => m.channel === "lens:bridge-restarted");
  assert.equal(restartNotices.length, 1);
  assert.equal(restartNotices[0].payload.signal, "SIGBUS");
  assert.equal(restartNotices[0].payload.epoch, 1);

  // Next invoke spawns replacement bridge and flushes structured lens.bridge.exited_unexpectedly event.
  await invokeHandler(sender, "lanes.subscribe", { channel_id: "c1", lane: "lens.nexus/agents" });
  await new Promise((r) => setImmediate(r));
  assert.equal(spawned.length, 2);
  const exitLogWrite = spawned[1].writes.find((w) => w.command === "logs.append_nexus_events");
  assert.ok(exitLogWrite, "expected replacement bridge to receive lens.bridge.exited_unexpectedly");
  assert.equal(exitLogWrite.args.entries[0].event, "lens.bridge.exited_unexpectedly");
  assert.equal(exitLogWrite.args.entries[0].data.signal, "SIGBUS");
  assert.equal(exitLogWrite.args.entries[0].data.nextEpoch, 2);

  // Renderer unresponsive/responsive transitions are captured via main.cjs without polling.
  allWindows[0].emit("unresponsive");
  await new Promise((r) => setImmediate(r));
  const unresponsiveLog = spawned[1].writes.find(
    (w) => w.command === "logs.append_nexus_events" && w.args.entries[0]?.event === "lens.renderer.unresponsive",
  );
  assert.ok(unresponsiveLog, "expected main.cjs to report lens.renderer.unresponsive to bridge");

  allWindows[0].emit("closed");
});
