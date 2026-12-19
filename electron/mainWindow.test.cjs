const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const vm = require("node:vm");

// Execute the actual main entry point with inert Electron/host dependencies.
// No app, Python process, IPC server, window or Browser guest is started.
function host(production = false, showOpenDialog = async () => {
  throw new Error("must not open a file chooser");
}, showSaveDialog = async () => { throw new Error("must not open a save chooser"); }, opts = {}) {
  const handlers = new Map();
  const windows = [];
  const openedExternal = [];
  const guestGuarded = [];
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
      this.ctorOptions = options;
      this.backgroundColor = options.backgroundColor;
      this.backgroundUpdates = [];
      this.webContents = new EventEmitter();
      this.webContents.setWindowOpenHandler = (handler) => {
        this.windowOpenHandler = handler;
      };
      this.webContents.id = windows.length + 1;
      this.webContents.mainFrame = { url: "about:blank" };
      this.webContents.isDestroyed = () => this.destroyed;
      this.destroyed = false;
      windows.push(this);
    }
    static fromWebContents(contents) {
      return windows.find((win) => win.webContents === contents) ?? null;
    }
    commitDocument(url) {
      this.webContents.mainFrame = { url };
      this.webContents.emit("did-navigate", {}, url);
    }
    loadURL(url) {
      this.url = url;
      this.loadCalls = (this.loadCalls || 0) + 1;
      return loading.then(() => this.commitDocument(url));
    }
    loadFile(file, options) {
      this.file = file;
      this.options = options;
      this.loadCalls = (this.loadCalls || 0) + 1;
      return loading.then(() => this.commitDocument(pathToFileURL(file).href));
    }
    isDestroyed() {
      return this.destroyed;
    }
    setBackgroundColor(color) {
      this.backgroundColor = color;
      this.backgroundUpdates.push(color);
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
    nativeTheme: { shouldUseDarkColors: opts.shouldUseDarkColors ?? true },
    ipcMain: { handle: (id, handler) => handlers.set(id, handler) },
    dialog: { showOpenDialog, showSaveDialog },
    session: {},
    shell: {
      openExternal: async (url) => {
        openedExternal.push(url);
        return true;
      },
    },
  };
  const inert = {
    "./artifactServer.cjs": { createArtifactServerRegistry: () => ({}) },
    "./browserGuestHost.cjs": { createBrowserGuestHost: () => ({}) },
    "./browserGuestSecurity.cjs": { installBrowserGuestSecurity() {} },
    "./browserGuestSecurity.cjs": {
      installBrowserGuestSecurity(win) {
        guestGuarded.push(win);
      },
    },
    // T-332's mock-up host needs a real Electron session; it is inert here.
    "./mockupHost.cjs": {
      installMockupHost: () => ({ isPartition: () => false, guardGuest() {} }),
    },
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
    openedExternal,
    guestGuarded,
    triggerReady: () => readyCallback?.(),
    resolveLoad,
    rejectLoad,
  };
}

test("retires lens:open-pane-window IPC handler", () => {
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

test("Open file uses the invoking Lens window and returns the exact selected path or null", async () => {
  const selected = "/workspace/my file.txt ";
  let result = { canceled: false, filePaths: [selected] };
  const calls = [];
  const h = host(false, async (win, options) => {
    calls.push({ win, title: options.title, properties: [...options.properties] });
    return result;
  });
  h.triggerReady();
  const win = h.windows[0];
  const pick = h.handlers.get("lens:pick-file-path");
  const event = () => ({ sender: win.webContents, senderFrame: win.webContents.mainFrame });
  await assert.rejects(() => pick(event()), /Only the Lens workbench/);
  assert.equal(calls.length, 0);
  h.resolveLoad();
  await Promise.resolve();
  assert.equal(await pick(event()), selected);
  assert.deepEqual(calls[0], { win, title: "Open file", properties: ["openFile"] });
  result = { canceled: true, filePaths: [selected] };
  assert.equal(await pick(event()), null);
  result = { canceled: false, filePaths: ["relative.txt"] };
  assert.equal(await pick(event()), null);
});

test("Open file refuses subframes and does not return a path across a document change", async () => {
  let choose;
  const h = host(true, () => new Promise((resolve) => { choose = resolve; }));
  h.triggerReady();
  h.resolveLoad();
  await Promise.resolve();
  const win = h.windows[0];
  const pick = h.handlers.get("lens:pick-file-path");
  const contents = win.webContents;
  const url = contents.mainFrame.url;
  await assert.rejects(
    () => pick({ sender: contents, senderFrame: { url } }),
    /Only the Lens workbench/,
  );
  const pending = pick({ sender: contents, senderFrame: contents.mainFrame });
  win.commitDocument(url);
  choose({ canceled: false, filePaths: ["/workspace/notes.md"] });
  assert.equal(await pending, null);
});

test("New file creates only the confirmed path, never overwrites, and cancel has no side effect", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "lens-new-file-test-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const selected = path.join(directory, "real name.txt ");
  const cancelled = path.join(directory, "cancel.txt");
  let choice = { canceled: false, filePath: selected };
  const seen = [];
  const h = host(false, undefined, async (win, options) => {
    seen.push({ win, defaultPath: options.defaultPath });
    return choice;
  });
  h.triggerReady();
  h.resolveLoad();
  await Promise.resolve();
  const win = h.windows[0];
  const event = { sender: win.webContents, senderFrame: win.webContents.mainFrame };
  const create = h.handlers.get("lens:new-file");
  assert.equal((await create(event, directory)).path, selected);
  assert.equal(seen[0].win, win);
  assert.equal(seen[0].defaultPath, path.join(directory, "untitled.txt"));
  assert.equal(fs.readFileSync(selected, "utf8"), "");
  fs.writeFileSync(selected, "keep me");
  assert.equal((await create(event)).status, "exists");
  assert.equal(seen[1].defaultPath, path.join(os.homedir(), "untitled.txt"));
  assert.equal(fs.readFileSync(selected, "utf8"), "keep me");
  const link = path.join(directory, "link.txt");
  fs.symlinkSync(selected, link);
  choice = { canceled: false, filePath: link };
  assert.equal((await create(event)).status, "exists");
  assert.equal(fs.readFileSync(selected, "utf8"), "keep me");
  choice = { canceled: true, filePath: cancelled };
  assert.equal((await create(event)).status, "cancelled");
  assert.ok(!fs.existsSync(cancelled));
});

test("New file ignores a subframe and a native dialog that returns after a reload", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "lens-new-file-test-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const selected = path.join(directory, "never.txt");
  let finish;
  const h = host(true, undefined, () => new Promise((resolve) => { finish = resolve; }));
  h.triggerReady();
  h.resolveLoad();
  await Promise.resolve();
  const win = h.windows[0];
  const contents = win.webContents;
  const create = h.handlers.get("lens:new-file");
  assert.equal((await create({ sender: contents, senderFrame: { url: contents.mainFrame.url } })).status, "unavailable");
  assert.equal(finish, undefined);
  const pending = create({ sender: contents, senderFrame: contents.mainFrame });
  win.commitDocument(contents.mainFrame.url);
  finish({ canceled: false, filePath: selected });
  assert.equal((await pending).status, "cancelled");
  assert.ok(!fs.existsSync(selected));
});

for (const production of [false, true]) {
  test(`main Lens window prevents reload on local file navigation in ${production ? "packaged" : "dev"} mode`, async () => {
    const h = host(production);
    h.triggerReady();
    h.resolveLoad();
    await Promise.resolve();
    const win = h.windows[0];
    const contents = win.webContents;

    const emitNav = (eventName, url, isMainFrame = true) => {
      const event = {
        url,
        isMainFrame,
        defaultPrevented: false,
        preventDefault() {
          this.defaultPrevented = true;
        },
      };
      if (eventName === "will-navigate") {
        contents.emit("will-navigate", event, url, false, isMainFrame);
      } else {
        contents.emit("will-frame-navigate", event);
      }
      return event;
    };

    if (!production) {
      const devLocal = emitNav("will-navigate", "http://localhost:1421/home/developer/repo/tickets.md");
      assert.equal(devLocal.defaultPrevented, true);

      const frameLocal = emitNav("will-frame-navigate", "http://localhost:1421/home/developer/repo/tickets.md", true);
      assert.equal(frameLocal.defaultPrevented, true);
    }

    const fileLocal = emitNav("will-navigate", "file:///home/developer/repo/tickets.md");
    assert.equal(fileLocal.defaultPrevented, true);

    const fileFrameLocal = emitNav("will-frame-navigate", "file:///home/developer/repo/tickets.md", true);
    assert.equal(fileFrameLocal.defaultPrevented, true);

    const extNav = emitNav("will-navigate", "https://example.com/docs");
    assert.equal(extNav.defaultPrevented, true);
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(h.openedExternal, ["https://example.com/docs"]);

    const entryUrl = contents.mainFrame.url;
    assert.equal(emitNav("will-navigate", `${entryUrl}#contents`).defaultPrevented, false);
  });
}

// T-1806 (re-ported from T-910 story 4): pop-outs are real OS windows made by the main window's own creator, so a
// pop-out gets exactly the main window's hardening: webPreferences (context isolation,
// sandbox setting, no node integration, the same preload), the external-link (window.open)
// guard, the guest and permission guards, and T-975 document tracking for its terminals.
for (const production of [false, true]) {
  test(`a pop-out window gets the main window's hardening (${production ? "packaged" : "development"})`, async () => {
    const h = host(production);
    h.triggerReady();
    h.resolveLoad();
    await new Promise((resolve) => setImmediate(resolve));
    const main = h.windows[0];
    const move = h.handlers.get("lens:window-move-tabs");
    assert.equal(typeof move, "function");
    const moving = move(
      { sender: main.webContents, senderFrame: main.webContents.mainFrame },
      {
        target: { kind: "new" },
        tabs: [{ surfaceId: "s1", input: { kind: "chat", title: "Timber", sessionId: "x", surfaceId: "s1" }, state: {} }],
      },
    );
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(h.windows.length, 2);
    const popout = h.windows[1];
    assert.deepEqual(popout.ctorOptions.webPreferences, main.ctorOptions.webPreferences);
    assert.equal(popout.ctorOptions.webPreferences.contextIsolation, true);
    assert.equal(popout.ctorOptions.webPreferences.nodeIntegration, false);
    assert.equal(popout.ctorOptions.webPreferences.preload, path.join(__dirname, "preload.cjs"));
    assert.equal(popout.ctorOptions.frame, false);
    assert.equal(typeof popout.windowOpenHandler, "function");
    assert.deepEqual(popout.windowOpenHandler({ url: "file:///etc/passwd" }), { action: "deny" });
    assert.deepEqual(h.guestGuarded, [main, popout]);
    // The same pinned app entry, told which window it is.
    if (production) {
      assert.equal(popout.file, main.file);
      assert.match(popout.options.query.lensWindow, /^popout-[0-9a-f-]+$/);
    } else {
      const url = new URL(popout.url);
      assert.equal(url.origin + url.pathname, new URL(main.url).origin + new URL(main.url).pathname);
      assert.match(url.searchParams.get("lensWindow"), /^popout-[0-9a-f-]+$/);
    }
    // T-975: the pop-out's committed Lens document is admitted to terminal access.
    const pick = h.handlers.get("lens:pick-file-path");
    assert.notEqual(
      await pick({ sender: popout.webContents, senderFrame: popout.webContents.mainFrame }).catch((error) => error.message),
      "Only the Lens workbench can open the file chooser.",
    );
    void moving.catch(() => undefined);
  });
}

test("initial Electron window follows system light/dark fallback and syncs via lens:set-window-appearance", async () => {
  const lightHost = host(false, undefined, undefined, { shouldUseDarkColors: false });
  lightHost.triggerReady();
  lightHost.resolveLoad();
  await Promise.resolve();
  assert.equal(lightHost.windows[0].ctorOptions.backgroundColor, "#f6f3ec");

  const darkHost = host(false, undefined, undefined, { shouldUseDarkColors: true });
  darkHost.triggerReady();
  darkHost.resolveLoad();
  await Promise.resolve();
  const win = darkHost.windows[0];
  assert.equal(win.ctorOptions.backgroundColor, "#000000");

  const setAppearance = darkHost.handlers.get("lens:set-window-appearance");
  assert.equal(typeof setAppearance, "function");
  const event = { sender: win.webContents, senderFrame: win.webContents.mainFrame };
  await setAppearance(event, { theme: "light", backgroundColor: "#f6f3ec" });
  assert.deepEqual(win.backgroundUpdates, ["#f6f3ec"]);

  // Invalid colors or unknown themes are ignored cleanly.
  await setAppearance(event, { theme: "light", backgroundColor: "javascript:alert(1)" });
  await setAppearance(event, { theme: "system", backgroundColor: "#ffffff" });
  assert.deepEqual(win.backgroundUpdates, ["#f6f3ec"]);

  // Subframes are refused.
  await assert.rejects(
    () => setAppearance({ sender: win.webContents, senderFrame: { url: "https://evil.example" } }, { theme: "light", backgroundColor: "#ffffff" }),
    /Only the Lens window can set window appearance/,
  );
});

test("render-process-gone auto-reloads crashed windows with crash-loop guard and ignores clean-exit", async () => {
  const h = host(false);
  h.triggerReady();
  h.resolveLoad();
  await Promise.resolve();
  const win = h.windows[0];
  assert.equal(win.loadCalls, 1);

  // clean-exit must NOT trigger an auto-reload.
  win.webContents.emit("render-process-gone", {}, { reason: "clean-exit", exitCode: 0 });
  await Promise.resolve();
  assert.equal(win.loadCalls, 1);

  // Up to 3 crashes in the window trigger auto-reload of the pinned app entry.
  win.webContents.emit("render-process-gone", {}, { reason: "oom", exitCode: 134 });
  await Promise.resolve();
  assert.equal(win.loadCalls, 2);

  win.webContents.emit("render-process-gone", {}, { reason: "crashed", exitCode: 11 });
  await Promise.resolve();
  assert.equal(win.loadCalls, 3);

  win.webContents.emit("render-process-gone", {}, { reason: "killed", exitCode: 9 });
  await Promise.resolve();
  assert.equal(win.loadCalls, 4);

  // 4th crash within 60s is suppressed to prevent an infinite reload loop.
  win.webContents.emit("render-process-gone", {}, { reason: "oom", exitCode: 134 });
  await Promise.resolve();
  assert.equal(win.loadCalls, 4);
});
