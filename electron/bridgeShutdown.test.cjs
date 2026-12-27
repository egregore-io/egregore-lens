"use strict";

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const http = require("node:http");
const test = require("node:test");
const {
  stopChildGracefully,
  installGracefulBridgeQuit,
} = require("./bridgeShutdown.cjs");

test("installGracefulBridgeQuit defers before-quit until bridge stops, then re-quits once", async () => {
  const listeners = new Map();
  let quitCalls = 0;
  let running = true;
  let stopCalls = 0;
  let releaseStop;
  const stopPromise = new Promise((resolve) => {
    releaseStop = resolve;
  });

  const app = {
    on(event, fn) {
      listeners.set(event, fn);
    },
    quit() {
      quitCalls += 1;
      const ev = { prevented: false, preventDefault() { this.prevented = true; } };
      listeners.get("before-quit")(ev);
      return ev;
    },
  };
  const bridge = {
    isRunning: () => running,
    stopGracefully: async () => {
      stopCalls += 1;
      await stopPromise;
      running = false;
    },
  };

  installGracefulBridgeQuit({ app, bridge, timeoutMs: 500 });
  const firstEvent = { prevented: false, preventDefault() { this.prevented = true; } };
  listeners.get("before-quit")(firstEvent);

  assert.equal(firstEvent.prevented, true);
  assert.equal(stopCalls, 1);
  assert.equal(quitCalls, 0);

  releaseStop();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(quitCalls, 1);
  assert.equal(stopCalls, 1);
});

test("repeat quit remains deferred while the detached child is still draining", async () => {
  let beforeQuit;
  let running = true;
  let finishDrain;
  let stopCalls = 0;
  let quitCalls = 0;
  const drain = new Promise((resolve) => {
    finishDrain = resolve;
  });
  const app = {
    on: (_, fn) => {
      beforeQuit = fn;
    },
    quit() {
      quitCalls += 1;
      const ev = { prevented: false, preventDefault() { this.prevented = true; } };
      beforeQuit(ev);
      return ev;
    },
  };
  const bridge = {
    isRunning: () => running,
    async stopGracefully() {
      stopCalls += 1;
      // PythonBridge clears its child reference before awaiting child exit.
      running = false;
      await drain;
    },
  };
  installGracefulBridgeQuit({ app, bridge });
  const ev = () => ({ prevented: false, preventDefault() { this.prevented = true; } });
  const first = ev();
  const second = ev();
  try {
    beforeQuit(first);
    beforeQuit(second);
    assert.equal(first.prevented, true);
    assert.equal(second.prevented, true);
    assert.equal(stopCalls, 1);
    assert.equal(quitCalls, 0);
  } finally {
    finishDrain();
  }
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(quitCalls, 1);
  assert.equal(stopCalls, 1);
});

test("main.cjs PythonBridge permanently blocks renderer invoke restarts and identity-fences exits during graceful quit", async () => {
  const EventEmitter = require("node:events");
  const fs = require("node:fs");
  const path = require("node:path");
  const vm = require("node:vm");

  const listeners = new Map();
  const ipcHandlers = new Map();
  let readyCallback = null;
  let quitCalls = 0;
  const spawnedChildren = [];
  const published = [];
  const lines = new EventEmitter();
  let mobile;
  let mobileClosed = 0;

  class FakeChild extends EventEmitter {
    constructor() {
      super();
      this.exitCode = null;
      this.signalCode = null;
      this.stdout = new EventEmitter();
      this.stderr = new EventEmitter();
      this.stdin = {
        destroyed: false,
        writableEnded: false,
        end() {
          this.writableEnded = true;
        },
        write(data, _enc, cb) {
          const { id, command } = JSON.parse(data);
          lines.emit("line", JSON.stringify({ type: "response", id, ok: true, result: command }));
          if (cb) cb(null);
        },
      };
      this.signals = [];
    }
    kill(signal) {
      this.signals.push(signal || "SIGTERM");
    }
  }

  class FakeBrowserWindow {
    static getAllWindows() {
      return [];
    }
    constructor() {
      this.webContents = new EventEmitter();
    }
    loadURL() {
      return Promise.resolve();
    }
    loadFile() {
      return Promise.resolve();
    }
    isDestroyed() {
      return false;
    }
    destroy() {}
  }

  const electron = {
    app: {
      getPath: () => __dirname,
      whenReady: () => ({
        then(cb) {
          readyCallback = cb;
        },
      }),
      on(event, fn) {
        const list = listeners.get(event) || [];
        list.push(fn);
        listeners.set(event, list);
      },
      quit() {
        quitCalls += 1;
        const ev = { prevented: false, preventDefault() { this.prevented = true; } };
        for (const fn of listeners.get("before-quit") || []) fn(ev);
        return ev;
      },
    },
    BrowserWindow: FakeBrowserWindow,
    ipcMain: { handle: (id, fn) => ipcHandlers.set(id, fn), on() {} },
    dialog: {},
    session: { defaultSession: { flushStorageData() {} } },
    shell: {},
  };

  const inert = {
    "./mainWindowPlacement.cjs": { mainWindowPlacement: () => ({ options: {}, attach() {} }) },
    "./mockupHost.cjs": { installMockupHost: () => ({}) },
    "./mobileServer.cjs": {
      startMobileServer(options) {
        mobile = options;
        return { publish: (...args) => published.push(args), close: () => mobileClosed++ };
      },
    },
    "./artifactServer.cjs": { createArtifactServerRegistry: () => ({ stopAll() {} }) },
    "./browserGuestHost.cjs": { createBrowserGuestHost: () => ({}) },
    "./browserGuestSecurity.cjs": { installBrowserGuestSecurity() {} },
    "./terminalPtyHost.cjs": { createTerminalPtyHost: () => ({}) },
    "./exportSlidesPdf.cjs": { exportSlidesPdf: () => ({}) },
    "./sharedDiscussions.cjs": require("./__tests__/quietDiscussions.cjs"),
    "./sharedProjects.cjs": require("./__tests__/quietProjects.cjs"),
    "./coreSettings.cjs": require("./__tests__/quietSettings.cjs"),
    "./dataHome.cjs": { ...require("./dataHome.cjs"), prepareDataHome() {} },
    "./closingLens.cjs": { ...require("./closingLens.cjs"), profileOf: () => ({ take: () => "ours", markClosing() {} }) },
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
    "node:child_process": {
      spawn() {
        const child = new FakeChild();
        spawnedChildren.push(child);
        return child;
      },
    },
    "node:readline": { createInterface: () => lines },
  };

  vm.runInNewContext(
    fs.readFileSync(path.join(__dirname, "main.cjs"), "utf8"),
    {
      require: (id) => (id === "electron" ? electron : inert[id] ?? require(id)),
      __dirname,
      URL,
      URLSearchParams,
      Buffer,
      setTimeout,
      clearTimeout,
      console: { ...console, error() {} },
      process: {
        env: { NODE_ENV: "development", LENS_MOBILE_ENABLED: "1" },
        argv: [],
        platform: process.platform,
        stdout: { write() {} },
        stderr: { write() {} },
      },
    },
    { filename: "electron/main.cjs" },
  );

  readyCallback();
  // The phone's server starts a little after the first window.
  while (!mobile) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(await mobile.invoke("workspace.ping", {}), "workspace.ping");
  const desktop = await ipcHandlers.get("lens:invoke")({}, "workspace.ping", {});
  assert.equal(desktop.value, "workspace.ping");
  lines.emit("line", JSON.stringify({ type: "event", event: "agui", payload: "one" }));
  assert.deepEqual(published, [["agui", "one"]]);
  assert.equal(spawnedChildren.length, 1);
  const firstChild = spawnedChildren[0];

  const emitBeforeQuit = () => {
    const ev = { prevented: false, preventDefault() { this.prevented = true; } };
    for (const fn of listeners.get("before-quit") || []) fn(ev);
    return ev;
  };

  const firstQuit = emitBeforeQuit();
  assert.equal(mobileClosed, 1);
  assert.equal(firstQuit.prevented, true);
  assert.deepEqual(firstChild.signals, ["SIGTERM"]);

  // Second quit while first child is still draining MUST also be deferred.
  const secondQuit = emitBeforeQuit();
  assert.equal(mobileClosed, 1);
  await assert.rejects(() => mobile.invoke("workspace.ping", {}), /shutting down/i);
  assert.equal(secondQuit.prevented, true);

  // Renderer IPC invoke during graceful drain MUST NOT spawn a replacement bridge.
  const invokeHandler = ipcHandlers.get("lens:invoke");
  assert.equal(typeof invokeHandler, "function");
  const refused = await invokeHandler({}, "workspace.ping", {});
  assert.equal(refused.__lensInvokeResult, false);
  assert.match(refused.message, /shutting down/i);
  assert.equal(spawnedChildren.length, 1);

  // When the draining child exits cleanly, quit finishes once without restarting.
  firstChild.exitCode = 0;
  firstChild.emit("exit", 0, null);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(quitCalls, 1);
  assert.equal(spawnedChildren.length, 1);
});

test("stopChildGracefully lets a child send DELETE /providers/:id before exit on SIGTERM + stdin EOF", async () => {
  const received = [];
  const server = http.createServer((req, res) => {
    received.push({
      method: req.method,
      url: req.url,
      auth: req.headers.authorization,
    });
    res.writeHead(204);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  try {
    const childScript = `
      const http = require("node:http");
      let exiting = false;
      function shutdown() {
        if (exiting) return;
        exiting = true;
        const req = http.request({
          hostname: "127.0.0.1",
          port: ${port},
          path: "/providers/action_board?registrationId=reg_quit_1",
          method: "DELETE",
          headers: { Authorization: "Bearer nxprov_quit" },
        }, (res) => {
          res.resume();
          res.on("end", () => process.exit(0));
        });
        req.on("error", () => process.exit(1));
        req.end();
      }
      process.on("SIGTERM", shutdown);
      process.stdin.resume();
      process.stdin.on("end", shutdown);
      process.stdout.write("READY\\n");
    `;
    const child = spawn(process.execPath, ["-e", childScript], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    await new Promise((resolve, reject) => {
      child.stdout.once("data", () => resolve());
      child.once("error", reject);
    });

    const outcome = await stopChildGracefully(child, { timeoutMs: 2000 });
    assert.equal(outcome.forced, false);
    assert.equal(outcome.code, 0);
    assert.deepEqual(received, [
      {
        method: "DELETE",
        url: "/providers/action_board?registrationId=reg_quit_1",
        auth: "Bearer nxprov_quit",
      },
    ]);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("stopChildGracefully escalates to SIGKILL when a child ignores SIGTERM", async () => {
  const child = spawn(
    process.execPath,
    ["-e", 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000); process.stdout.write("READY\\n");'],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  await new Promise((resolve, reject) => {
    child.stdout.once("data", () => resolve());
    child.once("error", reject);
  });

  const outcome = await stopChildGracefully(child, { timeoutMs: 120 });
  assert.equal(outcome.forced, true);
});

test("a child that is only asked by the end of its input finishes what it is saving", async () => {
  const child = spawn(process.execPath,
    ["-e", 'process.stdin.resume(); process.stdin.on("end", () => setTimeout(() => { process.stdout.write("SAVED"); }, 100)); process.stdout.write("READY\\n");'],
    { stdio: ["pipe", "pipe", "pipe"] });
  let out = "";
  await new Promise((resolve) => child.stdout.on("data", (chunk) => { out += chunk; if (out.includes("READY")) resolve(); }));
  const outcome = await stopChildGracefully(child, { timeoutMs: 2000, ask: () => {} });
  assert.deepEqual([outcome.forced, outcome.code, outcome.signal], [false, 0, null]);
  assert.match(out, /SAVED/);
});
