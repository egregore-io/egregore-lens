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
  class BrowserWindow extends EventEmitter {
    constructor(options = {}) {
      super();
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
    maximize() { this.maximizedBeforeLoad = !this.loadCalls; }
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
  const display = { workArea: { x: -1600, y: 0, width: 1600, height: 1000 } };
  const electron = {
    screen: {
      getAllDisplays: () => [display],
      getCursorScreenPoint: () => ({ x: -400, y: 100 }),
      getDisplayNearestPoint: () => display,
    },
    app: {
      getPath: () => path.join(__dirname, "fixtures", "unused-profile"),
      whenReady: () => ({
        then(cb) {
          readyCallback = cb;
        },
      }),
      on() {},
      quit() { opts.began?.push("quit"); },
    },
    BrowserWindow,
    nativeTheme: { shouldUseDarkColors: opts.shouldUseDarkColors ?? true },
    ipcMain: { on: (id, handler) => handlers.set(id, handler), handle: (id, handler) => handlers.set(id, handler) },
    dialog: { showOpenDialog, showSaveDialog, showErrorBox: (title, text) => opts.boxes?.push({ title, text }),
      showMessageBox: async ({ message }) => { opts.boxes?.push({ text: message }); } },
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
    // 's mock-up host needs a real Electron session; it is inert here.
    "./mockupHost.cjs": {
      installMockupHost: () => ({ isPartition: () => false, guardGuest() {} }),
    },
    "./sharedDiscussions.cjs": require("./__tests__/quietDiscussions.cjs"),
    "./sharedProjects.cjs": require("./__tests__/quietProjects.cjs"),
    "./coreSettings.cjs": require("./__tests__/quietSettings.cjs"),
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
    "./dataHome.cjs": { ...require("./dataHome.cjs"), prepareDataHome: opts.prepareDataHome ?? (() => {}) },
    "./nexusSupervisor.cjs": {
      createNexusSupervisor: () => ({
        start: async () => { opts.began?.push("nexus"); return { state: "disabled", ownership: "none" }; },
        stop: async () => ({ forced: false, alreadyExited: true }),
        restart: async () => ({ state: "disabled", ownership: "none" }),
        checkHealth: async () => ({ state: "disabled", ownership: "none" }),
        isRunning: () => false,
        getStatus: () => ({ state: "disabled", ownership: "none" }),
      }),
    },
    "node:child_process": {
      spawn() {
        opts.began?.push("bridge");
        return {
          stdout: { on() {}, pipe() {}, setEncoding() {} },
          stderr: { on() {} },
          stdin: { write(line) { opts.sent?.push(String(line)); } },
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
      setImmediate,
      clearImmediate,
      setTimeout,
      clearTimeout,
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

test("the data folder is made ready before anything of Lens starts", async () => {
  const began = [];
  const h = host(false, undefined, undefined, { began, prepareDataHome: () => { began.push("data folder"); } });
  h.triggerReady();
  await Promise.resolve();
  assert.deepEqual(began.slice(0, 3), ["data folder", "nexus", "bridge"]);
  h.resolveLoad();
});

test("a data folder of somebody else is said in plain words, and nothing starts", async () => {
  const began = [];
  const boxes = [];
  const h = host(false, undefined, undefined, { began, boxes, prepareDataHome() {
    throw Object.assign(new Error("that folder belongs to another user"), { refused: true });
  } });
  h.triggerReady();
  await Promise.resolve();
  assert.deepEqual(boxes, [{ title: "Egregore Lens cannot start", text: "that folder belongs to another user" }]);
  assert.deepEqual(began, ["quit"]);
  assert.equal(h.windows.length, 0);
});

test("Lens starts in a shared data folder and says that agents cannot answer", async () => {
  const boxes = [];
  const h = host(false, undefined, undefined, { boxes, prepareDataHome: () => "Agents cannot answer comments" });
  h.triggerReady();
  await Promise.resolve();
  assert.deepEqual(boxes, [{ text: "Agents cannot answer comments" }]);
  assert.equal(h.windows.length, 1);
  h.resolveLoad();
});

test("a disk that cannot make the data folder private does not stop Lens", async () => {
  const boxes = [];
  const h = host(false, undefined, undefined, { boxes, prepareDataHome() {
    throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
  } });
  h.triggerReady();
  await Promise.resolve();
  assert.equal(boxes.length, 0);
  assert.equal(h.windows.length, 1);
  h.resolveLoad();
});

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

test("a file window is noted when it opens and when it closes, without what was chosen", async () => {
  let choose;
  const sent = [];
  const h = host(true, () => new Promise((resolve) => { choose = resolve; }), undefined, { sent });
  h.triggerReady();
  h.resolveLoad();
  await new Promise((resolve) => setImmediate(resolve));
  const contents = h.windows[0].webContents;
  const noted = () => sent.join("").match(/lens\.file_window\.\w+/g) ?? [];
  const pending = h.handlers.get("lens:pick-file-path")({ sender: contents, senderFrame: contents.mainFrame });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(noted(), ["lens.file_window.opened"]);
  choose({ canceled: false, filePaths: ["/workspace/private.md"] });
  assert.equal(await pending, "/workspace/private.md");
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(noted(), ["lens.file_window.opened", "lens.file_window.closed"]);
  assert.ok(!sent.join("").includes("private.md"));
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
      const devLocal = emitNav("will-navigate", "http://localhost:1421/home/user/repo/tickets.md");
      assert.equal(devLocal.defaultPrevented, true);

      const frameLocal = emitNav("will-frame-navigate", "http://localhost:1421/home/user/repo/tickets.md", true);
      assert.equal(frameLocal.defaultPrevented, true);
    }

    const fileLocal = emitNav("will-navigate", "file:///home/user/repo/tickets.md");
    assert.equal(fileLocal.defaultPrevented, true);

    const fileFrameLocal = emitNav("will-frame-navigate", "file:///home/user/repo/tickets.md", true);
    assert.equal(fileFrameLocal.defaultPrevented, true);

    const extNav = emitNav("will-navigate", "https://example.com/docs");
    assert.equal(extNav.defaultPrevented, true);
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(h.openedExternal, ["https://example.com/docs"]);

    const entryUrl = contents.mainFrame.url;
    assert.equal(emitNav("will-navigate", `${entryUrl}#contents`).defaultPrevented, false);
  });
}

// (shared window handling): pop-outs are real OS windows made by the main window's own creator, so a
// pop-out gets exactly the main window's hardening: webPreferences (context isolation,
// sandbox setting, no node integration, the same preload), the external-link (window.open)
// guard, the guest and permission guards, and document tracking for its terminals.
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
        tabs: [{ surfaceId: "s1", input: { kind: "chat", title: "Tech", sessionId: "x", surfaceId: "s1" }, state: {} }],
      },
    );
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(h.windows.length, 2);
    const popout = h.windows[1];
    assert.equal(takeOpening(h, popout), false);
    assert.equal(takeOpening(h, main), true);
    assert.deepEqual(popout.ctorOptions.webPreferences, main.ctorOptions.webPreferences);
    assert.equal(popout.ctorOptions.webPreferences.contextIsolation, true);
    assert.equal(popout.ctorOptions.webPreferences.nodeIntegration, false);
    assert.equal(popout.ctorOptions.webPreferences.preload, path.join(__dirname, "preload.cjs"));
    assert.equal(popout.ctorOptions.frame, false);
    // Neither window lets the window manager put its own menu over everything.
    for (const win of [main, popout]) {
      let refused = false;
      win.emit("system-context-menu", { preventDefault() { refused = true; } }, { x: 600, y: 40 });
      assert.equal(refused, process.platform === "linux");
    }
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
    // the pop-out's committed Lens document is admitted to terminal access.
    const pick = h.handlers.get("lens:pick-file-path");
    assert.notEqual(
      await pick({ sender: popout.webContents, senderFrame: popout.webContents.mainFrame }).catch((error) => error.message),
      "Only the Lens workbench can open the file chooser.",
    );
    void moving.catch(() => undefined);
  });
}

test("main Electron window starts black and syncs via lens:set-window-appearance", async () => {
  const lightHost = host(false, undefined, undefined, { shouldUseDarkColors: false });
  lightHost.triggerReady();
  lightHost.resolveLoad();
  await Promise.resolve();
  assert.equal(lightHost.windows[0].ctorOptions.backgroundColor, "#000000");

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
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(win.loadCalls, 1);

  // Up to 3 crashes in the window trigger auto-reload out of band (never synchronously inside the event).
  win.webContents.emit("render-process-gone", {}, { reason: "oom", exitCode: 134 });
  assert.equal(win.loadCalls, 1, "must not call loadURL synchronously inside render-process-gone");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(win.loadCalls, 2);

  win.webContents.emit("render-process-gone", {}, { reason: "crashed", exitCode: 11 });
  assert.equal(win.loadCalls, 2);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(win.loadCalls, 3);

  win.webContents.emit("render-process-gone", {}, { reason: "killed", exitCode: 9 });
  assert.equal(win.loadCalls, 3);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(win.loadCalls, 4);

  // 4th crash within 60s is suppressed to prevent an infinite reload loop.
  win.webContents.emit("render-process-gone", {}, { reason: "oom", exitCode: 134 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(win.loadCalls, 4);
});

test("first main window maximizes before showing and focusing the painted page", () => {
  const h = host(true);
  h.triggerReady();
  const [win] = h.windows;
  assert.equal(win.ctorOptions.show, false);
  assert.equal(win.ctorOptions.x, process.platform === "linux" ? -1600 : -1456);
  win.isMaximized = () => true;
  assert.equal(win.maximizedBeforeLoad, true);
  const actions = [];
  for (const key of ["show", "focus"]) win[key] = () => actions.push(key);
  win.emit("ready-to-show");
  win.emit("ready-to-show");
  assert.deepEqual(actions, ["show", "focus"]);
  h.resolveLoad();
});

function takeOpening(h, win) {
  const event = { sender: win.webContents, senderFrame: win.webContents.mainFrame };
  h.handlers.get("lens:take-opening")(event);
  return event.returnValue;
}

for (const cause of ["Ctrl+R", "reload command", "renderer crash"]) {
  test(`only the first document gets the opening across ${cause}`, async () => {
    const h = host(true);
    h.triggerReady();
    h.resolveLoad();
    await new Promise(resolve => setImmediate(resolve));
    const win = h.windows[0];
    assert.equal(takeOpening(h, win), true);
    if (cause === "renderer crash") {
      win.webContents.emit("render-process-gone", {}, { reason: "crashed", exitCode: 1 });
      await new Promise(resolve => setImmediate(resolve));
    } else {
      win.commitDocument(win.webContents.mainFrame.url);
    }
    assert.equal(takeOpening(h, win), false);
  });
}

test("everything the window waits for while it loads is answered with every switch off", async () => {
  const h = host(true);
  h.triggerReady();
  h.resolveLoad();
  await new Promise(resolve => setImmediate(resolve));
  const { webContents } = h.windows[0];
  // A question nobody answers leaves the window frozen for good.
  const { CHANNELS: PROJECTS } = require("./sharedProjects.cjs");
  const { CHANNELS: SETTINGS } = require("./coreSettings.cjs");
  for (const channel of [PROJECTS.ON, SETTINGS.ON, "lens:plugins-on"]) {
    const event = { sender: webContents, senderFrame: webContents.mainFrame, returnValue: "no answer" };
    assert.ok(h.handlers.has(channel), channel);
    h.handlers.get(channel)(event);
    assert.ok(event.returnValue === null || event.returnValue === false, `${channel} is off`);
  }
  const bootEvent = { sender: webContents, senderFrame: webContents.mainFrame, returnValue: "no answer" };
  assert.ok(h.handlers.has("lens:preload-boot"));
  await h.handlers.get("lens:preload-boot")(bootEvent);
  assert.equal(bootEvent.returnValue.discussionOperations, null);
  assert.equal(bootEvent.returnValue.projectOperations, null);
  assert.equal(bootEvent.returnValue.coreSettingsOperations, null);
  assert.equal(bootEvent.returnValue.pluginRegistryEnabled, false);
  assert.equal(bootEvent.returnValue.commentFilesLimits, null);
  assert.equal(bootEvent.returnValue.initialAppLoad, true);
  // Second call cannot re-acquire initialAppLoad.
  const secondBoot = { sender: webContents, senderFrame: webContents.mainFrame, returnValue: "no answer" };
  await h.handlers.get("lens:preload-boot")(secondBoot);
  assert.equal(secondBoot.returnValue.initialAppLoad, false);
  // Subframe receives safe false/null defaults.
  const subBoot = { sender: webContents, senderFrame: {}, returnValue: "no answer" };
  await h.handlers.get("lens:preload-boot")(subBoot);
  assert.deepEqual({ ...subBoot.returnValue }, {
    discussionOperations: null,
    projectOperations: null,
    coreSettingsOperations: null,
    pluginRegistryEnabled: false,
    commentFilesLimits: null,
    initialAppLoad: false,
    localShells: false,
  });
});
