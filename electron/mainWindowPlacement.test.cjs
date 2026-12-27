const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { placement, mainWindowPlacement } = require("./mainWindowPlacement.cjs");

const left = { x: -1600, y: -100, width: 1600, height: 1000 };
const right = { x: 0, y: 30, width: 1920, height: 1010 };
const bounds = { x: -1400, y: 0, width: 1100, height: 750 };

test("new, corrupt and disconnected placements maximize on the active display", () => {
  for (const saved of [null, { bounds: {}, maximized: false }, { bounds, maximized: false },
    { bounds: { ...bounds, x: -1099 }, maximized: false }]) {
    const { options, maximized } = placement([right], right, saved);
    assert.equal(maximized, true);
    assert.equal(options.show, false);
    assert.ok(Math.abs(2 * options.x + options.width - right.width) <= 1);
    assert.ok(Math.abs(2 * (options.y - right.y) + options.height - right.height) <= 1);
    assert.ok(options.height < right.height && options.width < right.width);
  }
});

test("keeps normal size and negative coordinates independently of the maximize flag", () => {
  for (const maximized of [true, false]) {
    const next = placement([left, right], right, { bounds, maximized });
    assert.equal(next.maximized, maximized);
    assert.deepEqual(next.options, { ...bounds, show: false, minWidth: 800, minHeight: 600 });
  }
});

test("smaller work areas keep the title bar and edges accessible", () => {
  const area = { x: 0, y: 32, width: 720, height: 540 };
  const saved = { bounds: { ...bounds, x: -50 }, maximized: false };
  assert.deepEqual(placement([area], area, saved).options,
    { ...area, minWidth: 720, minHeight: 540, show: false });
});

test("restores normal bounds after closing maximized and minimized, then closing restored", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lens-window-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const app = { getPath: () => dir };
  const screen = {
    getAllDisplays: () => [{ workArea: left }, { workArea: right }],
    getCursorScreenPoint: () => { throw new Error("pointer unavailable"); },
    getPrimaryDisplay: () => ({ workArea: right }),
  };
  const open = () => mainWindowPlacement(app, screen, "win32");
  fs.writeFileSync(path.join(dir, "lens-main-window.json"), "{bad");
  assert.ok(open().options.x > 0);
  function launch(maximized) {
    const win = Object.assign(new EventEmitter(), {
      isDestroyed: () => false, isFullScreen: () => false, isMinimized: () => false,
      isMaximized: () => maximized, getNormalBounds: () => bounds,
      maximize: () => { win.didMaximize = true; },
      show: () => win.emit("show"), focus() {},
    });
    const state = open();
    state.attach(win);
    win.emit("ready-to-show");
    return win;
  }
  const first = launch(true);
  assert.equal(first.didMaximize, true);
  first.isMinimized = () => true;
  first.emit("close");
  assert.equal(open().options.x, bounds.x);
  const second = launch(false);
  assert.equal(second.didMaximize, true);
  second.emit("unmaximize");
  second.emit("close");
  assert.equal(launch(false).didMaximize, undefined);
});

test("Linux covers the work area before mapping and retries a missed maximize", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lens-linux-window-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const state = mainWindowPlacement({ getPath: () => dir }, {
    getAllDisplays: () => [{ workArea: left }],
    getCursorScreenPoint: () => ({ x: -200, y: 0 }),
    getDisplayNearestPoint: () => ({ workArea: left }),
  }, "linux");
  assert.deepEqual(state.options, { ...left, minWidth: 800, minHeight: 600, show: false });
  const calls = [];
  const win = Object.assign(new EventEmitter(), {
    isDestroyed: () => false, isFullScreen: () => false, isMinimized: () => false,
    isMaximized: () => false, getNormalBounds: () => left,
    maximize: () => calls.push("maximize"), show: () => calls.push("show"),
    focus: () => calls.push("focus"), setBounds: rect => calls.push(rect),
  });
  state.attach(win);
  win.emit("ready-to-show");
  assert.deepEqual(calls, ["maximize", "show", "maximize", "focus"]);
  win.emit("unmaximize");
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls.at(-1), { x: -1456, y: -20, width: 1312, height: 840 });
});

test("Linux keeps the last normal rectangle when maximizing again and reopening", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lens-linux-window-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const open = () => mainWindowPlacement({ getPath: () => dir }, {
    getAllDisplays: () => [{ workArea: left }, { workArea: right }],
    getCursorScreenPoint: () => ({ x: 50, y: 50 }),
    getDisplayNearestPoint: () => ({ workArea: right }),
  }, "linux");
  const file = path.join(dir, "lens-main-window.json");
  fs.writeFileSync(file, JSON.stringify({ bounds, maximized: false }));
  function launch() {
    const state = open();
    const win = Object.assign(new EventEmitter(), {
      rect: state.options, maximized: false,
      isDestroyed: () => false, isFullScreen: () => false, isMinimized: () => false,
      isMaximized: () => win.maximized, getNormalBounds: () => win.rect,
      setBounds: rect => { win.rect = rect; win.emit("resize"); },
      maximize: () => { win.setBounds(left); win.maximized = true; win.emit("maximize"); },
      show: () => win.emit("show"), focus() {},
    });
    state.attach(win);
    win.emit("ready-to-show");
    return win;
  }
  const win = launch();
  const resized = { x: -1513, y: -38, width: 930, height: 690 };
  win.setBounds(resized);
  win.maximize();
  win.emit("close");
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { bounds: resized, maximized: true });
  const reopened = launch();
  assert.equal(reopened.maximized, true);
  reopened.maximized = false;
  reopened.emit("unmaximize");
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(reopened.rect, resized);
  reopened.maximize();
  reopened.emit("close");
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { bounds: resized, maximized: true });
});
