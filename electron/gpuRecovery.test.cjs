"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const {
  GPU_CRASH_WINDOW_MS,
  GPU_RECOVERY_WAIT_MS,
  GPU_RELOAD_WAIT_MS,
  createCrashMarkerStore,
  createGpuRecovery,
} = require("./gpuRecovery.cjs");
const { createDeathLog, watchHelpers } = require("./processDeaths.cjs");
const { watchRenderer } = require("./rendererWatch.cjs");

function fakeClock() {
  let nowMs = 10_000;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => nowMs,
    setTimer(fn, delay) {
      const id = nextId++;
      timers.set(id, { at: nowMs + delay, fn });
      return { id, unref() {} };
    },
    clearTimer(handle) {
      if (handle) timers.delete(handle.id);
    },
    advance(ms) {
      const target = nowMs + ms;
      for (;;) {
        let soonest = null;
        for (const [id, item] of timers.entries()) {
          if (item.at <= target && (!soonest || item.at < soonest.at)) {
            soonest = { id, ...item };
          }
        }
        if (!soonest) break;
        timers.delete(soonest.id);
        nowMs = soonest.at;
        soonest.fn();
      }
      nowMs = target;
    },
  };
}

function makeWindow(id, { visible = true, minimized = false, unsafe = false } = {}) {
  const wc = Object.assign(new EventEmitter(), {
    id,
    destroyed: false,
    isDestroyed() { return this.destroyed; },
  });
  const win = Object.assign(new EventEmitter(), {
    webContents: wc,
    destroyed: false,
    visible,
    minimized,
    reloads: 0,
    unsafe,
    isDestroyed() { return this.destroyed; },
    isVisible() { return this.visible; },
    isMinimized() { return this.minimized; },
  });
  return win;
}

const flushMicrotasks = () => new Promise((resolve) => setImmediate(resolve));

test("single GPU crash recovers within 2s when all visible windows resume heartbeats, with zero reload or restart", () => {
  const clock = fakeClock();
  const entries = [], lines = [], relaunches = [];
  let flushed = 0;
  const log = createDeathLog({ report: (e) => entries.push(e), write: (l) => lines.push(l) });
  const deferred = [];
  const recovery = createGpuRecovery({
    log,
    flushStorage: () => { flushed += 1; },
    relaunchApp: (opts) => relaunches.push(opts),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    defer: (fn) => deferred.push(fn),
  });

  const mainWin = makeWindow(1);
  const popoutWin = makeWindow(2);
  const hiddenWin = makeWindow(3, { visible: false });
  recovery.registerWindow(mainWin, { windowId: "main", reload: () => { mainWin.reloads += 1; } });
  recovery.registerWindow(popoutWin, { windowId: "popout-1", reload: () => { popoutWin.reloads += 1; } });
  recovery.registerWindow(hiddenWin, { windowId: "hidden", reload: () => { hiddenWin.reloads += 1; } });

  recovery.onGpuGone({ reason: "abnormal-exit", exitCode: 512 });
  assert.equal(recovery.isRecovering(), true);

  // Same-millisecond heartbeat before GPU exit settles must not count as post-exit recovery.
  recovery.noteHeartbeat(1, clock.now());
  assert.equal(recovery.isRecovering(), true);

  clock.advance(450);
  recovery.noteHeartbeat(1, clock.now());
  assert.equal(recovery.isRecovering(), true);

  clock.advance(450);
  recovery.noteHeartbeat(2, clock.now());
  assert.equal(recovery.isRecovering(), false);

  clock.advance(5_000);
  assert.deepEqual([mainWin.reloads, popoutWin.reloads, hiddenWin.reloads], [0, 0, 0]);
  assert.equal(deferred.length, 0);
  assert.equal(flushed, 0);
  assert.deepEqual(relaunches, []);
  assert.equal(entries.at(-1).outcome, "recovered");
  assert.equal(entries.at(-1).data.elapsedMs, 900);
  assert.equal(entries.at(-1).data.crashesInWindow, 1);
  assert.match(lines[0], /^\[gpu:recovery\]/);
});

test("stalled windows past 2s reload out of band and recover without restarting whole Lens", () => {
  const clock = fakeClock();
  const entries = [], relaunches = [], deferred = [];
  let flushed = 0;
  const log = createDeathLog({ report: (e) => entries.push(e), write: () => {} });
  const recovery = createGpuRecovery({
    log,
    flushStorage: () => { flushed += 1; },
    relaunchApp: (opts) => relaunches.push(opts),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    defer: (fn) => deferred.push(fn),
  });

  const mainWin = makeWindow(1);
  const popoutWin = makeWindow(2);
  recovery.registerWindow(mainWin, { windowId: "main", reload: () => { mainWin.reloads += 1; } });
  recovery.registerWindow(popoutWin, { windowId: "popout-1", reload: () => { popoutWin.reloads += 1; } });

  recovery.onGpuGone({ reason: "abnormal-exit", exitCode: 512 });
  clock.advance(500);
  recovery.noteHeartbeat(1, clock.now());

  // At 2000ms only popoutWin is still stalled; its reload must be deferred, not synchronous.
  clock.advance(GPU_RECOVERY_WAIT_MS - 500);
  assert.equal(mainWin.reloads, 0);
  assert.equal(popoutWin.reloads, 0);
  assert.equal(deferred.length, 1);
  deferred.shift()();
  assert.equal(mainWin.reloads, 0);
  assert.equal(popoutWin.reloads, 1);

  clock.advance(600);
  recovery.noteHeartbeat(2, clock.now());
  assert.equal(recovery.isRecovering(), false);

  clock.advance(5_000);
  assert.equal(flushed, 0);
  assert.deepEqual(relaunches, []);
  assert.equal(entries.at(-1).outcome, "recovered");
  assert.equal(entries.at(-1).data.phase, "reloading_windows");
});

test("last-resort relaunch flushes storage first and uses --disable-gpu only on second GPU crash within 60s", async () => {
  // First crash in 60s -> relaunch keeps hardware graphics.
  {
    const clock = fakeClock();
    const order = [], entries = [], relaunches = [], deferred = [];
    const log = createDeathLog({ report: (e) => entries.push(e), write: () => {} });
    const recovery = createGpuRecovery({
      log,
      argv: ["electron", "electron/main.cjs"],
      flushStorage: () => { order.push("flush"); },
      relaunchApp: (opts) => { order.push("relaunch"); relaunches.push(opts); },
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      defer: (fn) => deferred.push(fn),
    });
    const mainWin = makeWindow(1);
    recovery.registerWindow(mainWin, { windowId: "main", reload: () => { mainWin.reloads += 1; } });

    recovery.onGpuGone({ reason: "abnormal-exit", exitCode: 512 });
    clock.advance(GPU_RECOVERY_WAIT_MS);
    while (deferred.length) deferred.shift()();
    clock.advance(GPU_RELOAD_WAIT_MS);
    await flushMicrotasks();

    assert.deepEqual(order, ["flush", "relaunch"]);
    assert.deepEqual(relaunches, [{ disableGpu: false }]);
    assert.equal(entries.at(-1).outcome, "relaunch");
    assert.equal(entries.at(-1).data.disableGpu, false);
  }

  // Second crash within 60s that fails to recover -> relaunch without GPU with explicit log line.
  {
    const clock = fakeClock();
    const order = [], entries = [], lines = [], relaunches = [], deferred = [];
    const log = createDeathLog({ report: (e) => entries.push(e), write: (l) => lines.push(l) });
    const recovery = createGpuRecovery({
      log,
      argv: ["electron", "electron/main.cjs"],
      flushStorage: () => { order.push("flush"); },
      relaunchApp: (opts) => { order.push("relaunch"); relaunches.push(opts); },
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      defer: (fn) => deferred.push(fn),
    });
    const mainWin = makeWindow(1);
    recovery.registerWindow(mainWin, { windowId: "main", reload: () => { mainWin.reloads += 1; } });

    // Crash 1 recovers quickly.
    recovery.onGpuGone({ reason: "abnormal-exit", exitCode: 512 });
    clock.advance(400);
    recovery.noteHeartbeat(1, clock.now());
    assert.equal(recovery.isRecovering(), false);

    // Crash 2 within 60s fails to recover -> last-resort restart without hardware graphics.
    clock.advance(10_000);
    recovery.onGpuGone({ reason: "abnormal-exit", exitCode: 512 });
    clock.advance(GPU_RECOVERY_WAIT_MS);
    while (deferred.length) deferred.shift()();
    clock.advance(GPU_RELOAD_WAIT_MS);
    await flushMicrotasks();

    assert.deepEqual(order, ["flush", "relaunch"]);
    assert.deepEqual(relaunches, [{ disableGpu: true }]);
    assert.equal(entries.at(-1).outcome, "relaunch_without_gpu");
    assert.equal(entries.at(-1).data.disableGpu, true);
    assert.equal(entries.at(-1).data.crashesInWindow, 2);
    assert.match(lines.at(-1), /"outcome":"relaunch_without_gpu"/);
  }

  // Second crash AFTER 60s window expires resets count to 1 -> keeps hardware graphics.
  {
    const clock = fakeClock();
    const relaunches = [], deferred = [];
    const log = createDeathLog({ report: () => {}, write: () => {} });
    const recovery = createGpuRecovery({
      log,
      argv: ["electron", "electron/main.cjs"],
      relaunchApp: (opts) => relaunches.push(opts),
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      defer: (fn) => deferred.push(fn),
    });
    const mainWin = makeWindow(1);
    recovery.registerWindow(mainWin, { windowId: "main", reload: () => { mainWin.reloads += 1; } });

    recovery.onGpuGone({ reason: "abnormal-exit", exitCode: 512 });
    clock.advance(400);
    recovery.noteHeartbeat(1, clock.now());
    clock.advance(GPU_CRASH_WINDOW_MS + 1);
    recovery.onGpuGone({ reason: "abnormal-exit", exitCode: 512 });
    clock.advance(GPU_RECOVERY_WAIT_MS);
    while (deferred.length) deferred.shift()();
    clock.advance(GPU_RELOAD_WAIT_MS);
    await flushMicrotasks();

    assert.deepEqual(relaunches, [{ disableGpu: false }]);
  }
});

test("unsent unsafe draft in any window blocks destructive reload of that window and refuses whole-Lens restart", async () => {
  const clock = fakeClock();
  const entries = [], relaunches = [], deferred = [];
  let flushed = 0;
  const log = createDeathLog({ report: (e) => entries.push(e), write: () => {} });
  const recovery = createGpuRecovery({
    log,
    flushStorage: () => { flushed += 1; },
    relaunchApp: (opts) => relaunches.push(opts),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    defer: (fn) => deferred.push(fn),
  });

  const mainWin = makeWindow(1, { unsafe: false });
  const popoutWin = makeWindow(2, { unsafe: true });
  recovery.registerWindow(mainWin, {
    windowId: "main",
    hasUnsafeDraft: () => mainWin.unsafe,
    reload: () => { mainWin.reloads += 1; },
  });
  recovery.registerWindow(popoutWin, {
    windowId: "popout-1",
    hasUnsafeDraft: () => popoutWin.unsafe,
    reload: () => { popoutWin.reloads += 1; },
  });

  recovery.onGpuGone({ reason: "abnormal-exit", exitCode: 512 });
  clock.advance(GPU_RECOVERY_WAIT_MS);
  while (deferred.length) deferred.shift()();
  assert.equal(mainWin.reloads, 1);
  assert.equal(popoutWin.reloads, 0, "window with unsafe draft must not be destructively reloaded");

  clock.advance(GPU_RELOAD_WAIT_MS);
  await flushMicrotasks();

  assert.equal(flushed, 0);
  assert.deepEqual(relaunches, [], "whole-Lens restart must be refused while any window holds an unsafe draft");
  assert.equal(entries.at(-1).outcome, "relaunch_blocked_unsent_draft");
  assert.equal(recovery.isRecovering(), false);
});

test("watchRenderer pauses forceful renderer crash while GPU recovery is active and resumes when recovered", () => {
  const clock = fakeClock();
  const actions = [];
  const url = "file:///fixture/index.html";
  const mainFrame = { url };
  const wc = Object.assign(new EventEmitter(), {
    mainFrame,
    id: 11,
    isDestroyed: () => false,
    getOSProcessId: () => 42,
    reload: () => actions.push("reload"),
    forcefullyCrashRenderer: () => actions.push("restart"),
  });
  const win = Object.assign(new EventEmitter(), {
    webContents: wc,
    isDestroyed: () => false,
    isVisible: () => true,
    isMinimized: () => false,
  });
  let tickCb;
  let watchTime = 0;
  const bridge = { pending: new Map(), child: {}, invoke: async () => {} };
  const recovery = createGpuRecovery({
    log: createDeathLog({ report: () => {}, write: () => {} }),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    defer: (fn) => fn(),
  });
  const diagnostics = watchRenderer(win, bridge, {
    appEntry: { packagedEntry: "/fixture/index.html" },
    getContents: () => [wc],
    gpuRecovery: recovery,
    now: () => watchTime,
    schedule(fn) { tickCb = fn; return { unref() {} }; },
  });
  recovery.registerWindow(win, {
    windowId: "main",
    hasUnsafeDraft: () => diagnostics.hasUnsafeDraft(),
    reload: () => actions.push("gpu-reload"),
  });
  wc.emit("did-start-navigation", {}, url, false, true);
  wc.emit("did-navigate", {}, url);
  wc.emit("ipc-message", { senderFrame: mainFrame }, "lens:renderer-heartbeat", true);

  const app = new EventEmitter();
  watchHelpers(app, createDeathLog({ report: () => {}, write: () => {} }), {
    onGpuGone: (death) => recovery.onGpuGone(death),
  });

  app.emit("child-process-gone", {}, { type: "GPU", reason: "abnormal-exit", exitCode: 512 });
  assert.equal(recovery.isRecovering(), true);

  // Even across 1500ms of silent renderer, watchRenderer must NOT crash it during GPU recovery.
  for (let i = 0; i < 3; i += 1) {
    watchTime += 500;
    clock.advance(500);
    tickCb();
  }
  assert.deepEqual(actions, []);

  // Returning heartbeat completes GPU recovery cleanly.
  wc.emit("ipc-message", { senderFrame: mainFrame }, "lens:renderer-heartbeat", true);
  assert.equal(recovery.isRecovering(), false);
  assert.deepEqual(actions, []);
});

test("main.cjs defers render-process-gone auto_reload out of the event with setImmediate and gates relaunch on packaged mode", () => {
  const source = fs.readFileSync(require.resolve("./main.cjs"), "utf8");
  const idx = source.indexOf('if (action === "auto_reload")');
  assert.ok(idx > 0, "expected auto_reload branch in electron/main.cjs");
  const slice = source.slice(idx, idx + 420);
  assert.match(slice, /setImmediate\(\(\)\s*=>\s*\{/);
  assert.match(slice, /loadAppWindow\(win,\s*windowId\)/);
  assert.match(source, /const canSelfRestart = detectCanSelfRestart\(\{[\s\S]*?isPackaged:\s*Boolean\(app\?\.isPackaged\)/);
  assert.match(source, /canRelaunch:\s*canSelfRestart/);
});

test("deferred reload rechecks episode, pending state, window liveness, and draft safety before reloading", () => {
  // 1. Healthy heartbeat arrives after reload is queued but before defer drains.
  {
    const clock = fakeClock();
    const deferred = [];
    const recovery = createGpuRecovery({
      log: createDeathLog({ report: () => {}, write: () => {} }),
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      defer: (fn) => deferred.push(fn),
    });
    const win = makeWindow(1);
    recovery.registerWindow(win, { windowId: "main", reload: () => { win.reloads += 1; } });

    recovery.onGpuGone({ reason: "abnormal-exit", exitCode: 512 });
    clock.advance(GPU_RECOVERY_WAIT_MS);
    assert.equal(deferred.length, 1);

    clock.advance(10);
    recovery.noteHeartbeat(1, clock.now());
    assert.equal(recovery.isRecovering(), false);
    deferred.shift()();
    assert.equal(win.reloads, 0);
  }

  // 2. Draft becomes unsafe after reload is queued but before defer drains.
  {
    const clock = fakeClock();
    const deferred = [];
    const recovery = createGpuRecovery({
      log: createDeathLog({ report: () => {}, write: () => {} }),
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      defer: (fn) => deferred.push(fn),
    });
    const win = makeWindow(1, { unsafe: false });
    recovery.registerWindow(win, {
      windowId: "main",
      hasUnsafeDraft: () => win.unsafe,
      reload: () => { win.reloads += 1; },
    });

    recovery.onGpuGone({ reason: "abnormal-exit", exitCode: 512 });
    clock.advance(GPU_RECOVERY_WAIT_MS);
    assert.equal(deferred.length, 1);

    win.unsafe = true;
    deferred.shift()();
    assert.equal(win.reloads, 0);
  }

  // 3. New GPU episode starts before stale defer callback from previous episode drains.
  {
    const clock = fakeClock();
    const deferred = [];
    const recovery = createGpuRecovery({
      log: createDeathLog({ report: () => {}, write: () => {} }),
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      defer: (fn) => deferred.push(fn),
    });
    const win = makeWindow(1);
    recovery.registerWindow(win, { windowId: "main", reload: () => { win.reloads += 1; } });

    recovery.onGpuGone({ reason: "abnormal-exit", exitCode: 512 });
    clock.advance(GPU_RECOVERY_WAIT_MS);
    assert.equal(deferred.length, 1);

    clock.advance(50);
    recovery.onGpuGone({ reason: "abnormal-exit", exitCode: 512 });
    deferred.shift()();
    assert.equal(win.reloads, 0);
  }

  // 4. Window closes before defer drains.
  {
    const clock = fakeClock();
    const deferred = [];
    const recovery = createGpuRecovery({
      log: createDeathLog({ report: () => {}, write: () => {} }),
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      defer: (fn) => deferred.push(fn),
    });
    const win = makeWindow(1);
    recovery.registerWindow(win, { windowId: "main", reload: () => { win.reloads += 1; } });

    recovery.onGpuGone({ reason: "abnormal-exit", exitCode: 512 });
    clock.advance(GPU_RECOVERY_WAIT_MS);
    assert.equal(deferred.length, 1);

    win.destroyed = true;
    win.emit("closed");
    deferred.shift()();
    assert.equal(win.reloads, 0);
  }
});

test("rechecks all-window safety after async flushStorage and fails closed when flushStorage fails", async () => {
  // 1. Sibling window becomes unsafe while flushStorage is awaiting.
  {
    const clock = fakeClock();
    const entries = [], relaunches = [], deferred = [];
    let resolveFlush;
    const recovery = createGpuRecovery({
      log: createDeathLog({ report: (e) => entries.push(e), write: () => {} }),
      flushStorage: () => new Promise((r) => { resolveFlush = r; }),
      relaunchApp: (opts) => relaunches.push(opts),
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      defer: (fn) => deferred.push(fn),
    });
    const stalled = makeWindow(1, { unsafe: false });
    const sibling = makeWindow(2, { unsafe: false });
    recovery.registerWindow(stalled, {
      windowId: "main",
      hasUnsafeDraft: () => stalled.unsafe,
      reload: () => { stalled.reloads += 1; },
    });
    recovery.registerWindow(sibling, {
      windowId: "popout-1",
      hasUnsafeDraft: () => sibling.unsafe,
      reload: () => { sibling.reloads += 1; },
    });

    recovery.onGpuGone({ reason: "abnormal-exit", exitCode: 512 });
    clock.advance(300);
    recovery.noteHeartbeat(2, clock.now());
    clock.advance(GPU_RECOVERY_WAIT_MS - 300);
    while (deferred.length) deferred.shift()();
    clock.advance(GPU_RELOAD_WAIT_MS);

    // While flush is in flight, the healthy sibling acquires an unsafe draft.
    sibling.unsafe = true;
    resolveFlush(true);
    await flushMicrotasks();

    assert.deepEqual(relaunches, []);
    assert.equal(entries.at(-1).outcome, "relaunch_blocked_unsent_draft");
  }

  // 2. flushStorage returns false -> fail closed without relaunch.
  {
    const clock = fakeClock();
    const entries = [], relaunches = [], deferred = [];
    const recovery = createGpuRecovery({
      log: createDeathLog({ report: (e) => entries.push(e), write: () => {} }),
      flushStorage: () => false,
      relaunchApp: (opts) => relaunches.push(opts),
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      defer: (fn) => deferred.push(fn),
    });
    const win = makeWindow(1);
    recovery.registerWindow(win, { windowId: "main", reload: () => { win.reloads += 1; } });

    recovery.onGpuGone({ reason: "abnormal-exit", exitCode: 512 });
    clock.advance(GPU_RECOVERY_WAIT_MS);
    while (deferred.length) deferred.shift()();
    clock.advance(GPU_RELOAD_WAIT_MS);
    await flushMicrotasks();

    assert.deepEqual(relaunches, []);
    assert.equal(entries.at(-1).outcome, "relaunch_blocked_flush_failed");
    assert.equal(recovery.isRecovering(), false);
  }

  // 3. flushStorage throws -> fail closed without relaunch.
  {
    const clock = fakeClock();
    const entries = [], relaunches = [], deferred = [];
    const recovery = createGpuRecovery({
      log: createDeathLog({ report: (e) => entries.push(e), write: () => {} }),
      flushStorage: () => { throw new Error("disk full"); },
      relaunchApp: (opts) => relaunches.push(opts),
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      defer: (fn) => deferred.push(fn),
    });
    const win = makeWindow(1);
    recovery.registerWindow(win, { windowId: "main", reload: () => { win.reloads += 1; } });

    recovery.onGpuGone({ reason: "abnormal-exit", exitCode: 512 });
    clock.advance(GPU_RECOVERY_WAIT_MS);
    while (deferred.length) deferred.shift()();
    clock.advance(GPU_RELOAD_WAIT_MS);
    await flushMicrotasks();

    assert.deepEqual(relaunches, []);
    assert.equal(entries.at(-1).outcome, "relaunch_blocked_flush_failed");
  }
});

test("durable localStorage veto on a healthy sibling blocks whole-Lens restart while still allowing stalled-window reload", async () => {
  const clock = fakeClock();
  const entries = [], relaunches = [], deferred = [];
  const url = "file:///fixture/index.html";
  const bridge = { pending: new Map(), child: {}, invoke: async () => {} };
  const recovery = createGpuRecovery({
    log: createDeathLog({ report: (e) => entries.push(e), write: () => {} }),
    flushStorage: () => true,
    relaunchApp: (opts) => relaunches.push(opts),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    defer: (fn) => deferred.push(fn),
  });

  function attachWatchedWindow(id, windowId) {
    const mainFrame = { url };
    const wc = Object.assign(new EventEmitter(), {
      id,
      mainFrame,
      isDestroyed: () => false,
      getOSProcessId: () => 100 + id,
      reload: () => {},
      forcefullyCrashRenderer: () => {},
    });
    const win = Object.assign(new EventEmitter(), {
      webContents: wc,
      reloads: 0,
      isDestroyed: () => false,
      isVisible: () => true,
      isMinimized: () => false,
    });
    const diag = watchRenderer(win, bridge, {
      appEntry: { packagedEntry: "/fixture/index.html" },
      getContents: () => [wc],
      gpuRecovery: recovery,
      now: clock.now,
      schedule: () => ({ unref() {} }),
    });
    recovery.registerWindow(win, {
      windowId,
      hasUnsafeDraft: () => diag.hasUnsafeDraft(),
      hasRestartVeto: () => diag.hasRestartVeto(),
      reload: () => { win.reloads += 1; },
    });
    wc.emit("did-start-navigation", {}, url, false, true);
    wc.emit("did-navigate", {}, url);
    return { win, wc, mainFrame, diag };
  }

  const healthySibling = attachWatchedWindow(1, "main");
  const stalledPopout = attachWatchedWindow(2, "popout-1");

  // Sibling's localStorage.setItem failed -> renderer emits lens:durable-draft-unsafe(true).
  // Both reload and restart vetoes are active on that sibling, while the stalled popout without
  // any unsafe draft can still reload at 2s; whole-Lens restart at 7s stays refused.
  healthySibling.wc.emit("ipc-message", { senderFrame: healthySibling.mainFrame }, "lens:durable-draft-unsafe", true);
  assert.equal(healthySibling.diag.hasUnsafeDraft(), true);
  assert.equal(healthySibling.diag.hasRestartVeto(), true);

  recovery.onGpuGone({ reason: "abnormal-exit", exitCode: 512 });
  clock.advance(400);
  healthySibling.wc.emit("ipc-message", { senderFrame: healthySibling.mainFrame }, "lens:renderer-heartbeat", true);

  clock.advance(GPU_RECOVERY_WAIT_MS - 400);
  while (deferred.length) deferred.shift()();
  assert.equal(healthySibling.win.reloads, 0);
  assert.equal(stalledPopout.win.reloads, 1);

  clock.advance(GPU_RELOAD_WAIT_MS);
  await flushMicrotasks();

  assert.deepEqual(relaunches, [], "whole-Lens restart must be refused when any sibling has an unsaved durable draft");
  assert.equal(entries.at(-1).outcome, "relaunch_blocked_unsent_draft");
});

test("stalled window holding a durable-only draft (review note under quota) vetoes GPU 2s reload, ordinary 8s watchdog, and 7s restart", async () => {
  const clock = fakeClock();
  const entries = [], relaunches = [], deferred = [], actions = [], watchdogReports = [];
  const url = "file:///fixture/index.html";
  const mainFrame = { url };
  const wc = Object.assign(new EventEmitter(), {
    id: 31,
    mainFrame,
    isDestroyed: () => false,
    getOSProcessId: () => 331,
    reload: () => actions.push("reload"),
    forcefullyCrashRenderer: () => actions.push("crash"),
  });
  const win = Object.assign(new EventEmitter(), {
    webContents: wc,
    reloads: 0,
    isDestroyed: () => false,
    isVisible: () => true,
    isMinimized: () => false,
  });
  let tickCb;
  let watchTime = 0;
  const bridge = {
    pending: new Map(),
    child: {},
    invoke: async (_cmd, payload) => {
      for (const e of payload?.entries ?? []) watchdogReports.push(e.data?.phase);
    },
  };
  const recovery = createGpuRecovery({
    log: createDeathLog({ report: (e) => entries.push(e), write: () => {} }),
    flushStorage: () => true,
    relaunchApp: (opts) => relaunches.push(opts),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    defer: (fn) => deferred.push(fn),
  });
  const diag = watchRenderer(win, bridge, {
    appEntry: { packagedEntry: "/fixture/index.html" },
    getContents: () => [wc],
    gpuRecovery: recovery,
    now: () => watchTime,
    schedule(fn) { tickCb = fn; return { unref() {} }; },
  });
  recovery.registerWindow(win, {
    windowId: "main",
    hasUnsafeDraft: () => diag.hasUnsafeDraft(),
    hasRestartVeto: () => diag.hasRestartVeto(),
    reload: () => { win.reloads += 1; },
  });
  wc.emit("did-start-navigation", {}, url, false, true);
  wc.emit("did-navigate", {}, url);
  wc.emit("ipc-message", { senderFrame: mainFrame }, "lens:renderer-heartbeat", true);

  // Review note write fails localStorage quota (no sessionStorage copy, no draft-unsafe).
  wc.emit("ipc-message", { senderFrame: mainFrame }, "lens:durable-draft-unsafe", true);
  assert.equal(diag.hasUnsafeDraft(), true);

  // GPU crash + 2s + 5s: neither GPU reload nor whole-Lens restart may touch the stalled note.
  recovery.onGpuGone({ reason: "abnormal-exit", exitCode: 512 });
  clock.advance(GPU_RECOVERY_WAIT_MS);
  while (deferred.length) deferred.shift()();
  assert.equal(win.reloads, 0);
  clock.advance(GPU_RELOAD_WAIT_MS);
  await flushMicrotasks();
  assert.deepEqual(relaunches, []);
  assert.equal(entries.at(-1).outcome, "relaunch_blocked_unsent_draft");
  assert.equal(recovery.isRecovering(), false);

  // Ordinary rendererWatch past 8s must also refuse destructive recovery (draft_at_risk).
  for (let i = 0; i < 18; i += 1) {
    watchTime += 500;
    tickCb();
  }
  await flushMicrotasks();
  assert.deepEqual(actions, []);
  assert.ok(watchdogReports.includes("draft_at_risk"));
});

test("two-window reload followed by GPU stall keeps durable restart veto after navigation re-establishes it", async () => {
  const clock = fakeClock();
  const entries = [], relaunches = [], deferred = [];
  const url = "file:///fixture/index.html";
  const bridge = { pending: new Map(), child: {}, invoke: async () => {} };
  const recovery = createGpuRecovery({
    log: createDeathLog({ report: (e) => entries.push(e), write: () => {} }),
    flushStorage: () => true,
    relaunchApp: (opts) => relaunches.push(opts),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    defer: (fn) => deferred.push(fn),
  });

  function attach(id, windowId) {
    const mainFrame = { url };
    const wc = Object.assign(new EventEmitter(), {
      id,
      mainFrame,
      isDestroyed: () => false,
      getOSProcessId: () => 400 + id,
      reload: () => {},
      forcefullyCrashRenderer: () => {},
    });
    const win = Object.assign(new EventEmitter(), {
      webContents: wc,
      reloads: 0,
      isDestroyed: () => false,
      isVisible: () => true,
      isMinimized: () => false,
    });
    const diag = watchRenderer(win, bridge, {
      appEntry: { packagedEntry: "/fixture/index.html" },
      getContents: () => [wc],
      gpuRecovery: recovery,
      now: clock.now,
      schedule: () => ({ unref() {} }),
    });
    recovery.registerWindow(win, {
      windowId,
      hasUnsafeDraft: () => diag.hasUnsafeDraft(),
      hasRestartVeto: () => diag.hasRestartVeto(),
      reload: () => { win.reloads += 1; },
    });
    wc.emit("did-start-navigation", {}, url, false, true);
    wc.emit("did-navigate", {}, url);
    return { win, wc, mainFrame, diag };
  }

  const reloadedChatWin = attach(1, "main");
  const hungWin = attach(2, "popout-1");

  // Window 1 reloads (did-navigate clears durableUnsafe), then draftRecovery restores its
  // sessionStorage copy and re-emits lens:durable-draft-unsafe(true) under localStorage quota.
  reloadedChatWin.wc.emit("ipc-message", { senderFrame: reloadedChatWin.mainFrame }, "lens:durable-draft-unsafe", true);
  reloadedChatWin.wc.emit("did-start-navigation", {}, url, false, true);
  reloadedChatWin.wc.emit("did-navigate", {}, url);
  assert.equal(reloadedChatWin.diag.hasRestartVeto(), false);
  reloadedChatWin.wc.emit("ipc-message", { senderFrame: reloadedChatWin.mainFrame }, "lens:durable-draft-unsafe", true);
  assert.equal(reloadedChatWin.diag.hasRestartVeto(), true);

  // GPU crash: window 1 answers; window 2 stays hung past 2s reload + 5s -> relaunch stays blocked.
  recovery.onGpuGone({ reason: "abnormal-exit", exitCode: 512 });
  clock.advance(300);
  reloadedChatWin.wc.emit("ipc-message", { senderFrame: reloadedChatWin.mainFrame }, "lens:renderer-heartbeat", true);
  clock.advance(GPU_RECOVERY_WAIT_MS - 300);
  while (deferred.length) deferred.shift()();
  assert.equal(reloadedChatWin.win.reloads, 0);
  assert.equal(hungWin.win.reloads, 1);

  clock.advance(GPU_RELOAD_WAIT_MS);
  await flushMicrotasks();

  assert.deepEqual(relaunches, []);
  assert.equal(entries.at(-1).outcome, "relaunch_blocked_unsent_draft");
});

test("hidden or other-workspace window sending heartbeat with visible=false counts as alive after GPU crash", () => {
  const clock = fakeClock();
  const entries = [], relaunches = [], deferred = [];
  const url = "file:///fixture/index.html";
  const mainFrame = { url };
  const wc = Object.assign(new EventEmitter(), {
    id: 21,
    mainFrame,
    isDestroyed: () => false,
    getOSProcessId: () => 221,
    reload: () => {},
    forcefullyCrashRenderer: () => {},
  });
  const win = Object.assign(new EventEmitter(), {
    webContents: wc,
    reloads: 0,
    isDestroyed: () => false,
    isVisible: () => true,
    isMinimized: () => false,
  });
  const bridge = { pending: new Map(), child: {}, invoke: async () => {} };
  const recovery = createGpuRecovery({
    log: createDeathLog({ report: (e) => entries.push(e), write: () => {} }),
    relaunchApp: (opts) => relaunches.push(opts),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    defer: (fn) => deferred.push(fn),
  });
  watchRenderer(win, bridge, {
    appEntry: { packagedEntry: "/fixture/index.html" },
    getContents: () => [wc],
    gpuRecovery: recovery,
    now: clock.now,
    schedule: () => ({ unref() {} }),
  });
  recovery.registerWindow(win, { windowId: "main", reload: () => { win.reloads += 1; } });
  wc.emit("did-start-navigation", {}, url, false, true);
  wc.emit("did-navigate", {}, url);

  recovery.onGpuGone({ reason: "abnormal-exit", exitCode: 512 });
  assert.equal(recovery.isRecovering(), true);

  // Page is occluded / on another workspace, so preload sends visible = false.
  clock.advance(500);
  wc.emit("ipc-message", { senderFrame: mainFrame }, "lens:renderer-heartbeat", false);
  assert.equal(recovery.isRecovering(), false);

  clock.advance(GPU_RECOVERY_WAIT_MS + GPU_RELOAD_WAIT_MS);
  assert.equal(win.reloads, 0);
  assert.equal(deferred.length, 0);
  assert.deepEqual(relaunches, []);
  assert.equal(entries.at(-1).outcome, "recovered");
});

test("unpackaged / unmanaged launch mode (canRelaunch=false) never quits and returns control to rendererWatch", async () => {
  const clock = fakeClock();
  const entries = [], relaunches = [], deferred = [];
  let flushed = 0;
  const recovery = createGpuRecovery({
    log: createDeathLog({ report: (e) => entries.push(e), write: () => {} }),
    flushStorage: () => { flushed += 1; return true; },
    relaunchApp: (opts) => relaunches.push(opts),
    canRelaunch: false,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    defer: (fn) => deferred.push(fn),
  });
  const win = makeWindow(1);
  recovery.registerWindow(win, { windowId: "main", reload: () => { win.reloads += 1; } });

  recovery.onGpuGone({ reason: "abnormal-exit", exitCode: 512 });
  clock.advance(GPU_RECOVERY_WAIT_MS);
  while (deferred.length) deferred.shift()();
  assert.equal(win.reloads, 1);

  clock.advance(GPU_RELOAD_WAIT_MS);
  await flushMicrotasks();

  assert.deepEqual(relaunches, []);
  assert.equal(flushed, 0);
  assert.equal(recovery.isRecovering(), false, "must yield back to rendererWatch once unmanaged relaunch is skipped");
  assert.equal(entries.at(-1).outcome, "relaunch_skipped_unmanaged");
});

test("bounded crash marker carries GPU crash count across app.relaunch to trigger --disable-gpu on the second failure", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lens-gpu-marker-"));
  const markerPath = path.join(dir, "lens-gpu-crashes.json");
  try {
    const clock = fakeClock();

    // Process 1: unrecovered GPU crash #1 -> relaunches keeping hardware graphics, writes marker.
    const relaunches1 = [];
    const deferred1 = [];
    const firstRecovery = createGpuRecovery({
      log: createDeathLog({ report: () => {}, write: () => {} }),
      argv: ["electron", "electron/main.cjs"],
      flushStorage: () => true,
      relaunchApp: (opts) => relaunches1.push(opts),
      crashStore: createCrashMarkerStore(markerPath),
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      defer: (fn) => deferred1.push(fn),
    });
    const w1 = makeWindow(1);
    firstRecovery.registerWindow(w1, { windowId: "main", reload: () => { w1.reloads += 1; } });
    firstRecovery.onGpuGone({ reason: "abnormal-exit", exitCode: 512 });
    clock.advance(GPU_RECOVERY_WAIT_MS);
    while (deferred1.length) deferred1.shift()();
    clock.advance(GPU_RELOAD_WAIT_MS);
    await flushMicrotasks();
    assert.deepEqual(relaunches1, [{ disableGpu: false }]);

    // Process 2 starts 15s later (same 60s window) and hits another unrecovered GPU crash -> --disable-gpu.
    clock.advance(15_000);
    const entries2 = [], relaunches2 = [], deferred2 = [];
    const secondRecovery = createGpuRecovery({
      log: createDeathLog({ report: (e) => entries2.push(e), write: () => {} }),
      argv: ["electron", "electron/main.cjs"],
      flushStorage: () => true,
      relaunchApp: (opts) => relaunches2.push(opts),
      crashStore: createCrashMarkerStore(markerPath),
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      defer: (fn) => deferred2.push(fn),
    });
    const w2 = makeWindow(1);
    secondRecovery.registerWindow(w2, { windowId: "main", reload: () => { w2.reloads += 1; } });
    secondRecovery.onGpuGone({ reason: "abnormal-exit", exitCode: 512 });
    clock.advance(GPU_RECOVERY_WAIT_MS);
    while (deferred2.length) deferred2.shift()();
    clock.advance(GPU_RELOAD_WAIT_MS);
    await flushMicrotasks();

    assert.deepEqual(relaunches2, [{ disableGpu: true }]);
    assert.equal(entries2.at(-1).outcome, "relaunch_without_gpu");
    assert.equal(entries2.at(-1).data.crashesInWindow, 2);

    // Corrupt marker degrades cleanly without throwing.
    fs.writeFileSync(markerPath, "{bad-json");
    assert.deepEqual(createCrashMarkerStore(markerPath).load(), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("external GPU kills (killed / SIGTERM / SIGKILL) never write crash markers or trigger --disable-gpu", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lens-gpu-extkill-"));
  const markerPath = path.join(dir, "gpu-crashes.json");
  const clock = fakeClock();
  const entries = [], relaunches = [], deferred = [];

  try {
    const recovery = createGpuRecovery({
      log: createDeathLog({ report: (e) => entries.push(e), write: () => {} }),
      argv: ["electron", "electron/main.cjs"],
      flushStorage: () => true,
      relaunchApp: (opts) => relaunches.push(opts),
      crashStore: createCrashMarkerStore(markerPath),
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      defer: (fn) => deferred.push(fn),
    });
    const w = makeWindow(1);
    recovery.registerWindow(w, { windowId: "main", reload: () => { w.reloads += 1; } });

    for (let i = 0; i < 8; i += 1) {
      clock.advance(500);
      recovery.onGpuGone({ reason: "killed", exitCode: i % 2 === 0 ? 15 : 9 });
    }
    assert.deepEqual(createCrashMarkerStore(markerPath).load(), []);

    clock.advance(GPU_RECOVERY_WAIT_MS);
    while (deferred.length) deferred.shift()();
    clock.advance(GPU_RELOAD_WAIT_MS);
    await flushMicrotasks();

    assert.deepEqual(relaunches, [{ disableGpu: false }]);
    assert.equal(entries.at(-1).outcome, "relaunch");
    assert.equal(entries.at(-1).data.crashesInWindow, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("external GPU kills never trigger --disable-gpu even when prior real crashes are in the window", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lens-gpu-extkill-seeded-"));
  const markerPath = path.join(dir, "gpu-crashes.json");
  const clock = fakeClock();
  const entries = [], relaunches = [], deferred = [];

  try {
    createCrashMarkerStore(markerPath).save([clock.now() - 2000, clock.now() - 1000]);
    const recovery = createGpuRecovery({
      log: createDeathLog({ report: (e) => entries.push(e), write: () => {} }),
      argv: ["electron", "electron/main.cjs"],
      flushStorage: () => true,
      relaunchApp: (opts) => relaunches.push(opts),
      crashStore: createCrashMarkerStore(markerPath),
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      defer: (fn) => deferred.push(fn),
    });
    const w = makeWindow(1);
    recovery.registerWindow(w, { windowId: "main", reload: () => { w.reloads += 1; } });

    recovery.onGpuGone({ reason: "killed", exitCode: 15 });
    clock.advance(GPU_RECOVERY_WAIT_MS);
    while (deferred.length) deferred.shift()();
    clock.advance(GPU_RELOAD_WAIT_MS);
    await flushMicrotasks();

    assert.deepEqual(relaunches, [{ disableGpu: false }]);
    assert.equal(entries.at(-1).outcome, "relaunch");
    assert.equal(entries.at(-1).data.externalTermination, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
