const { app, BrowserWindow, ipcMain, dialog, screen, session, shell, webContents } = require("electron");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const readline = require("node:readline");

// Isolate Chromium state without changing the desktop environment inherited by
// shell.openExternal, file openers, or the Python bridge. This must precede any
// session/host setup, not merely the first window's creation.
if (process.env.LENS_ELECTRON_USER_DATA_DIR) {
  const userDataDir = path.resolve(process.env.LENS_ELECTRON_USER_DATA_DIR);
  fs.mkdirSync(userDataDir, { recursive: true });
  app.setPath("userData", userDataDir);
  app.setPath("sessionData", userDataDir);
}

const { writeImageAttachmentTemp } = require("./imageAttachmentTemp.cjs");
const {
  readImageDataUrl,
  readWorkspaceImageDataUrl,
} = require("./imageDataUrl.cjs");
const { createArtifactServerRegistry } = require("./artifactServer.cjs");
const { createBrowserGuestHost } = require("./browserGuestHost.cjs");
const { installBrowserGuestSecurity } = require("./browserGuestSecurity.cjs");
const { createTerminalIpc } = require("./terminalIpc.cjs");
const { installExternalLinkHandler } = require("./externalLinks.cjs");
const { PendingInvokeRegistry } = require("./pendingInvokes.cjs");
const { answerInvoke, errorFromBridgeResponse } = require("./invokeErrors.cjs");
const { installStorageFlush } = require("./storageFlush.cjs");
const {
  stopChildGracefully,
  installGracefulBridgeQuit,
} = require("./bridgeShutdown.cjs");
const { openExternalWebUrl, openExternalPath } = require("./openExternal.cjs");
const { exportSlidesPdf } = require("./exportSlidesPdf.cjs");
const { createReviewSnapshotHandler } = require("./reviewSnapshot.cjs");
const { installMockupHost } = require("./mockupHost.cjs");
const { resolveMockupRoot, readMockupVersion, hardenMockupWebviewPreferences } = require("./mockupHostCore.cjs");
const { createMockupPicking } = require("./mockupPicker.cjs");

const rootDir = path.resolve(__dirname, "..");
const devUrl = process.env.VITE_DEV_SERVER_URL || "http://localhost:1421";
const isDev = process.env.NODE_ENV !== "production";
const iconDir = path.join(rootDir, isDev ? "public" : "dist");
const maxBridgeLineChars = Number(process.env.LENS_ELECTRON_MAX_LINE_CHARS || 32_000_000);
const bridgeInvokeTimeoutMs = Number(
  process.env.LENS_ELECTRON_INVOKE_TIMEOUT_MS || 35_000,
);
const maxPendingBridgeInvokes = Number(
  process.env.LENS_ELECTRON_MAX_PENDING_INVOKES || 96,
);
const maxImageDataUrlBytes = Number(
  process.env.LENS_ELECTRON_IMAGE_DATA_URL_MAX_BYTES || 25_000_000,
);

function resolveLensDataHome() {
  const override = process.env.LENS_DATA_HOME || process.env.EGREGORE_LENS_DATA_HOME;
  if (override) return path.resolve(override);
  const xdgDataHome = process.env.XDG_DATA_HOME;
  if (xdgDataHome) return path.resolve(xdgDataHome, "egregore-lens");
  return path.join(os.homedir(), ".local", "share", "egregore-lens");
}

function lensTempRoot() {
  return path.join(app.getPath("temp"), "egregore-lens");
}

function imageAttachmentTempRoot() {
  return path.join(lensTempRoot(), "attachments");
}

function lensSessionsRoot() {
  return path.join(resolveLensDataHome(), "sessions");
}

class PythonBridge {
  constructor() {
    this.nextId = 1;
    this.pending = new PendingInvokeRegistry({
      timeoutMs: bridgeInvokeTimeoutMs,
      maxPending: maxPendingBridgeInvokes,
    });
    this.child = null;
    this.shuttingDown = false;
    this.drainingPromise = null;
  }

  beginShutdown() {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    this.pending.rejectAll(new Error("Python bridge shutting down"));
  }

  start() {
    if (this.shuttingDown || this.child) return false;
    const python = resolvePython();
    const bundledRoot = bundledPythonRoot(rootDir);
    const usingBundledPython =
      python !== "python3" &&
      path.resolve(python).startsWith(path.resolve(bundledRoot) + path.sep);
    const env = {
      ...process.env,
      MALLOC_ARENA_MAX: process.env.MALLOC_ARENA_MAX || "2",
      // Prevent multi-MB transcript/JSON buffers from raising glibc's dynamic
      // mmap threshold to 32 MiB and pinning freed buffers on the main heap.
      MALLOC_MMAP_THRESHOLD_: process.env.MALLOC_MMAP_THRESHOLD_ || "131072",
      PYTHONPATH: [
        path.join(rootDir, "src-tauri", "src-python"),
        process.env.PYTHONPATH || "",
      ]
        .filter(Boolean)
        .join(path.delimiter),
      ...(usingBundledPython ? { PYTHONNOUSERSITE: "1" } : {}),
    };
    if (usingBundledPython) {
      delete env.PYTHONHOME;
      delete env.VIRTUAL_ENV;
    }
    const child = spawn(
      python,
      ["-m", "lens.electron_bridge"],
      {
        cwd: rootDir,
        env,
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    this.child = child;

    const stdout = readline.createInterface({ input: child.stdout });
    stdout.on("line", (line) => {
      if (this.child !== child) return;
      this.#handleLine(line);
    });
    child.stderr.on("data", (chunk) => {
      process.stderr.write(`[lens-python] ${chunk}`);
    });
    child.on("exit", (code, signal) => {
      if (this.child !== child) return;
      this.pending.rejectAll(new Error(`Python bridge exited (${code ?? signal})`));
      this.child = null;
    });
    child.on("error", (error) => {
      if (this.child !== child) return;
      process.stderr.write(`[lens-python] failed to start bridge: ${error.message}\n`);
      this.pending.rejectAll(error);
      this.child = null;
    });
    return true;
  }

  isRunning() {
    return Boolean(
      this.drainingPromise ||
        (this.child &&
          this.child.exitCode === null &&
          this.child.signalCode === null),
    );
  }

  stop() {
    this.shuttingDown = true;
    const child = this.child;
    if (!child) return;
    this.child = null;
    this.pending.rejectAll(new Error("Python bridge stopped"));
    child.kill();
  }

  async stopGracefully(timeoutMs = 1500) {
    this.shuttingDown = true;
    if (this.drainingPromise) return this.drainingPromise;
    const child = this.child;
    this.child = null;
    this.pending.rejectAll(new Error("Python bridge stopped"));
    if (!child) return { forced: false, alreadyExited: true };
    const drain = stopChildGracefully(child, { timeoutMs }).finally(() => {
      if (this.drainingPromise === drain) {
        this.drainingPromise = null;
      }
    });
    this.drainingPromise = drain;
    return drain;
  }

  invoke(command, args, readSignal) {
    if (this.shuttingDown) {
      return Promise.reject(new Error("Python bridge is shutting down"));
    }
    this.start();
    const child = this.child;
    if (!child) {
      return Promise.reject(new Error("Python bridge is not running"));
    }
    const id = this.nextId++;
    const payload = JSON.stringify({ type: "invoke", id, command, args, cancellableRead: readSignal ? true : undefined });
    return new Promise((resolve, reject) => {
      const cancel = () => {
        if (child.stdin.writable && child === this.child) {
          child.stdin.write(JSON.stringify({ type: "cancelRead", id }) + "\n");
        }
      };
      const finish = done => value => {
        readSignal?.removeEventListener("abort", cancel);
        done(value);
      };
      if (readSignal?.aborted) return reject(new Error("Mobile peer closed"));
      if (!this.pending.register(id, command, finish(resolve), finish(reject))) return;
      readSignal?.addEventListener("abort", cancel, { once: true });
      child.stdin.write(`${payload}\n`, "utf8", (error) => {
        if (!error) return;
        this.pending.reject(id, error);
      });
    });
  }

  #handleLine(line) {
    if (line.length > maxBridgeLineChars) {
      const error = new Error(
        `Python bridge produced an oversized transport line (${line.length} chars > ${maxBridgeLineChars})`,
      );
      process.stderr.write(
        `[lens-python] ${error.message}; resetting pending invokes\n`,
      );
      this.pending.rejectAll(error);
      return;
    }
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      process.stderr.write(`[lens-python] ${line}\n`);
      return;
    }
    if (message.type === "response") {
      if (message.ok) this.pending.resolve(message.id, message.result);
      else this.pending.reject(message.id, errorFromBridgeResponse(message));
      return;
    }
    if (message.type === "event") {
      for (const win of BrowserWindow.getAllWindows()) {
        sendToWindow(win, "lens:event", {
          event: message.event,
          payload: message.payload,
        });
      }
      mobileServer?.publish(message.event, message.payload);
    }
  }
}

const bridge = new PythonBridge();
let mobileServer = null;
let signalQuitRequested = false;
const artifactServers = createArtifactServerRegistry({
  allowedOrigins: allowedArtifactOrigins(),
});
const browserGuestHost = createBrowserGuestHost({
  artifactRoots: {},
  electronSession: session,
});
// T-332: Lens serves mock-ups itself on a private session; installed once the app is ready.
let mockups = null;
const mockupOwners = new Set();
const mockupPicking = createMockupPicking({ randomNonce: () => require("node:crypto").randomBytes(16).toString("hex") });

function allowedArtifactOrigins() {
  const origins = new Set(["file://"]);
  try {
    origins.add(new URL(devUrl).origin);
  } catch {
    // devUrl is controlled by the launcher; ignore malformed overrides here.
  }
  return Array.from(origins);
}

function sendToWindow(win, channel, payload) {
  if (!win || win.isDestroyed()) return;
  const contents = win.webContents;
  if (!contents || contents.isDestroyed()) return;
  try {
    contents.send(channel, payload);
  } catch (error) {
    const message = error && typeof error.message === "string"
      ? error.message
      : String(error);
    if (message.includes("Render frame was disposed")) return;
    process.stderr.write(`[electron] failed to send ${channel}: ${message}\n`);
  }
}

function bundledPythonRoot(baseRootDir = rootDir) {
  return path.join(path.dirname(baseRootDir), "python");
}

function resolveBundledPython(baseRootDir = rootDir) {
  const pyRoot = bundledPythonRoot(baseRootDir);
  const candidates = process.platform === "win32"
    ? [path.join(pyRoot, "python.exe")]
    : [path.join(pyRoot, "bin", "python3"), path.join(pyRoot, "bin", "python")];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function resolvePython() {
  const bundled = resolveBundledPython(rootDir);
  const candidates = [
    process.env.LENS_PYTHON,
    bundled,
    process.env.VIRTUAL_ENV ? path.join(process.env.VIRTUAL_ENV, "bin", "python") : null,
    path.join(rootDir, ".venv", "bin", "python"),
    "python3",
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (candidate === "python3" || fs.existsSync(candidate)) return candidate;
  }
  return "python3";
}

// CLI flag: `--legacy-chat` (or env LENS_LEGACY_CHAT=1) opts out of the default
// AG-UI chat to the legacy chat. Surfaced to the renderer as `?legacyChat=1`.
const legacyChat =
  process.argv.includes("--legacy-chat") || process.env.LENS_LEGACY_CHAT === "1";

// The one Lens app document a workbench window loads: the configured dev server URL in dev,
// the packaged index.html otherwise. The terminal IPC pins the same entry (T-975 L1).
const lensAppEntry = isDev
  ? { devUrl }
  : { packagedEntry: path.join(rootDir, "dist", "index.html") };

function loadAppWindow(win) {
  const params = new URLSearchParams();
  if (legacyChat) params.set("legacyChat", "1");
  const search = params.toString() ? `?${params.toString()}` : "";
  if (lensAppEntry.devUrl) {
    return win.loadURL(`${lensAppEntry.devUrl}${search}`);
  } else {
    const query = search
      ? Object.fromEntries(new URLSearchParams(search.slice(1)))
      : undefined;
    return win.loadFile(lensAppEntry.packagedEntry, query ? { query } : undefined);
  }
}

const workbenchWindows = new WeakSet();

async function createWindow() {
  const win = new BrowserWindow({
    title: "Egregore Lens",
    icon: path.join(iconDir, "lens-icon.png"),
    width: 1200,
    height: 800,
    minWidth: 800,
    minHeight: 600,
    frame: false,
    backgroundColor: "#111111",
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      webviewTag: true,
    },
  });

  workbenchWindows.add(win.webContents);
  // Before the app entry loads, so its commit is witnessed for terminal admission (T-975 L1).
  terminalIpc.trackWindow(win.webContents);

  // Forward renderer console + load/crash diagnostics to the terminal so frontend
  // logs (incl. the [lens:agui] chat path) stream alongside the python bridge.
  win.webContents.on("console-message", (_event, levelOrDetails, maybeMessage) => {
    const message =
      maybeMessage !== undefined
        ? maybeMessage
        : (levelOrDetails && levelOrDetails.message) || "";
    process.stdout.write(`[renderer] ${message}\n`);
  });
  win.webContents.on("did-fail-load", (_e, code, desc, url) => {
    process.stdout.write(`[renderer:did-fail-load] ${code} ${desc} ${String(url).split("#", 1)[0]}\n`);
  });
  win.webContents.on("render-process-gone", (_e, details) => {
    process.stdout.write(`[renderer:gone] ${JSON.stringify(details)}\n`);
  });
  // Web links that ask for a new window (Streamdown "Open link", _blank) open in the
  // system browser; the app never spawns a child window for them, and main-frame
  // navigations away from the pinned app entry are refused (T-1101).
  installExternalLinkHandler(
    win,
    shell,
    (line) => process.stderr.write(`${line}\n`),
    undefined,
    { appEntry: lensAppEntry },
  );
  installBrowserGuestSecurity(win, session, {
    isKnownPartition: (partition) =>
      Boolean(mockups?.isPartition(partition)) || browserGuestHost.isKnownPartition(partition),
  });
  // T-332: a mock-up's own scripts may run (MOCKUP_SCRIPTS); they get no alert/confirm/prompt.
  win.webContents.on("will-attach-webview", (_event, webPreferences, params) => {
    if (mockups?.isPartition(params?.partition)) hardenMockupWebviewPreferences(webPreferences);
  });
  win.webContents.on("did-attach-webview", (_event, guest) => {
    mockups?.guardGuest(guest);
    if (guest.session === mockups?.partition) return;
    // A focused website consumes keystrokes outside the React window.
    guest.on("before-input-event", (event, input) => {
      if (input.type !== "keyDown" || input.alt || input.shift || !(input.control || input.meta)
        || input.key?.toLowerCase() !== "l" || win.isDestroyed()) return;
      event.preventDefault();
      win.webContents.send("lens:browser-address-shortcut", guest.id);
    });
  });

  try {
    await loadAppWindow(win);
    return win;
  } catch (error) {
    if (!win.isDestroyed()) win.destroy();
    throw error;
  }
}

ipcMain.handle("lens:invoke", (_event, command, args) =>
  answerInvoke(
    (name, payload) => bridge.invoke(name, payload),
    command,
    args,
    bridge.pending.timeoutMs,
  ),
);

ipcMain.handle("lens:window-command", (event, command) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win) return;
  if (command === "minimize") win.minimize();
  if (command === "maximize") {
    if (win.isMaximized()) win.unmaximize();
    else win.maximize();
  }
  if (command === "close") win.close();
});

ipcMain.handle("lens:get-user-home-path", () => app.getPath("home"));
installStorageFlush({ ipcMain, app, session });

ipcMain.handle("lens:read-image-data-url", async (_event, filePath, mimeType) => {
  return readImageDataUrl(filePath, {
    attachmentsRoot: imageAttachmentTempRoot(),
    maxBytes: maxImageDataUrlBytes,
    mimeType,
    sessionsRoot: lensSessionsRoot(),
  });
});

ipcMain.handle("lens:capture-review-html", async (event, input) => {
  if (!workbenchWindows.has(event.sender) || event.senderFrame !== event.sender.mainFrame) {
    throw new Error("Only the Files window can capture a review.");
  }
  const { getReviewRendition, authorizedReviewRoot } = require("./reviewHtmlCapture.cjs");
  const root = await authorizedReviewRoot(input.filePath, artifactServers.listRoots("project"));
  const prefix = "data:text/html;base64,";
  if (typeof input.dataUrl !== "string" || !input.dataUrl.startsWith(prefix) || input.dataUrl.length > 23 * 1024 * 1024) {
    throw new Error("Invalid HTML review snapshot.");
  }
  const html = Buffer.from(input.dataUrl.slice(prefix.length), "base64");
  return getReviewRendition(path.join(resolveLensDataHome(), "review-renditions"), { filePath: input.filePath, root, html });
});

function assertWorkbenchMainFrame(event, what) {
  if (!workbenchWindows.has(event.sender) || event.senderFrame !== event.sender.mainFrame) {
    throw new Error(`Only the Lens window can ${what}.`);
  }
}

// T-332: register a mock-up with Lens's own host and get the address its <webview> loads. The
// address never leaves the pane; the person sees the file and its ticket.
ipcMain.handle("lens:mockup-open", async (event, input) => {
  assertWorkbenchMainFrame(event, "open a mock-up");
  if (!mockups) throw new Error("Mock-ups are not ready yet.");
  const projectRoots = artifactServers.listRoots("project").map((entry) => entry.root);
  const resolved = await resolveMockupRoot(input?.filePath, projectRoots);
  if (!resolved) throw new Error("This file can't be shown as a mock-up.");
  const sender = event.sender;
  const html = input?.review === undefined ? input?.html : await readMockupVersion(
    resolved.file, input.review, (command, args) => bridge.invoke(command, args), resolveLensDataHome(),
  );
  if (sender.isDestroyed()) throw new Error("This Lens window closed.");
  assertWorkbenchMainFrame(event, "open a mock-up");
  const { token, url } = mockups.host.open({ root: resolved.root, file: resolved.file, html, owner: sender.id });
  if (!mockupOwners.has(sender.id)) {
    mockupOwners.add(sender.id);
    sender.once("destroyed", () => {
      mockupOwners.delete(sender.id);
      mockups?.host.closeOwner(sender.id);
    });
  }
  return { token, url, partition: mockups.partitionName, scripts: mockups.host.scripts };
});

// T-332: arm a mock-up guest this window hosts. Reports come back as lens:mockup-report
// {webContentsId, type: "size", width, height} and, while picking, {..., type: "pick", key, label, quote, rect}.
ipcMain.handle("lens:mockup-pick", (event, input) => {
  assertWorkbenchMainFrame(event, "pick in a mock-up");
  const guest = webContents.fromId(Number(input?.webContentsId));
  if (!guest || guest.isDestroyed() || guest.hostWebContents !== event.sender || guest.session !== mockups?.partition) {
    throw new Error("That view is not a mock-up in this window.");
  }
  const sender = event.sender;
  return mockupPicking.set(guest, input?.picking === true, (report) => {
    if (!sender.isDestroyed()) sender.send("lens:mockup-report", { webContentsId: guest.id, ...report });
  }, input?.targets, input?.focusKey, input?.texts, input?.edit);
});

ipcMain.handle("lens:mockup-close", (event, token) => {
  assertWorkbenchMainFrame(event, "close a mock-up");
  if (typeof token === "string") mockups?.host.close(token, event.sender.id);
});

ipcMain.handle("lens:read-workspace-image-data-url", async (_event, filePath) => {
  return readWorkspaceImageDataUrl(filePath, { maxBytes: maxImageDataUrlBytes });
});

ipcMain.handle("lens:read-tool-image-thumbnail", async (_event, filePath, expectedPath, projectId) => {
  const result = await bridge.invoke("workspace.read_image_thumbnail", {
    path: filePath, expected_path: expectedPath ?? null, max_bytes: maxImageDataUrlBytes, preview_project_id: projectId ?? null,
  });
  return result.data_url;
});

ipcMain.handle("lens:artifact-server-register-root", async (_event, scope, rootPath, options) => {
  const registration = artifactServers.registerRoot(scope, rootPath, options);
  const started = await artifactServers.start(scope);
  return { ...registration, port: started.port };
});

ipcMain.handle("lens:artifact-server-url-for-path", (_event, scope, filePath, rootPath, options) => {
  return artifactServers.urlForPath(scope, filePath, rootPath, options);
});

ipcMain.handle("lens:artifact-server-list-roots", (_event, scope) => {
  return artifactServers.listRoots(scope);
});

ipcMain.handle("lens:localhost-tracker-register", (_event, entry) => {
  return artifactServers.registerLocalhost(entry || {});
});

ipcMain.handle("lens:localhost-tracker-unregister", (_event, port) => {
  artifactServers.unregisterLocalhost(port);
});

ipcMain.handle("lens:localhost-tracker-list", () => {
  return artifactServers.listLocalhost();
});

const browserGuestDestroyListeners = new Map();

function browserGuestKey(identity, surfaceId) {
  return `${identity ?? ""}\0${surfaceId ?? ""}`;
}

function detachBrowserGuestDestroyListener(key) {
  const entry = browserGuestDestroyListeners.get(key);
  if (!entry) return;
  browserGuestDestroyListeners.delete(key);
  if (entry.sender && !entry.sender.isDestroyed()) {
    entry.sender.removeListener("destroyed", entry.onDestroyed);
  }
}

// Local shells answer only the main frame of a Lens workbench window whose committed document
// is the pinned Lens app entry (T-975 L1); createWindow tracks each window before loading it.
const terminalIpc = createTerminalIpc({
  isWorkbench: (contents) => workbenchWindows.has(contents),
  appEntry: lensAppEntry,
});
terminalIpc.install(ipcMain);

ipcMain.handle("lens:capture-review-snapshot", createReviewSnapshotHandler({
  captureTrustedDocument: terminalIpc.captureTrustedDocument,
  getWindow: (contents) => BrowserWindow.fromWebContents(contents),
  getDisplayScale: (bounds) => screen.getDisplayMatching(bounds).scaleFactor,
  dataHome: resolveLensDataHome,
}));

ipcMain.handle("lens:browser-resolve-guest", (event, input) => {
  const surfaceId = typeof input?.surfaceId === "string" ? input.surfaceId : "";
  const handle = browserGuestHost.resolveGuest(input?.binding);
  handle.attach(surfaceId, null);
  const key = browserGuestKey(handle.identity, surfaceId);
  detachBrowserGuestDestroyListener(key);
  const sender = event.sender;
  const onDestroyed = () => {
    browserGuestDestroyListeners.delete(key);
    browserGuestHost.dispose(handle.identity, surfaceId);
  };
  browserGuestDestroyListeners.set(key, { sender, onDestroyed });
  sender.once("destroyed", onDestroyed);
  return { identity: handle.identity, partition: handle.partition };
});

ipcMain.handle("lens:browser-dispose-guest", (_event, input) => {
  detachBrowserGuestDestroyListener(browserGuestKey(input?.identity, input?.surfaceId));
  browserGuestHost.dispose(input?.identity, input?.surfaceId);
});

ipcMain.handle("lens:write-image-attachment", async (_event, input) => {
  return writeImageAttachmentTemp(input, {
    allowedRoot: lensTempRoot(),
    baseDir: imageAttachmentTempRoot(),
  });
});

ipcMain.handle("lens:open-external", async (_event, url) => {
  await openExternalWebUrl(url, shell);
  return { ok: true };
});

ipcMain.handle("lens:open-path", async (_event, filePath) => {
  return openExternalPath(filePath, shell);
});

ipcMain.handle("lens:pick-folder-path", async (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const result = await dialog.showOpenDialog(win ?? undefined, {
    title: "Choose folder",
    properties: ["openDirectory", "createDirectory"],
  });
  if (result.canceled || result.filePaths.length === 0) return null;
  return result.filePaths[0] || null;
});

ipcMain.handle("lens:pick-file-path", async (event) => {
  const stillTrusted = terminalIpc.captureTrustedDocument(event);
  if (!stillTrusted) throw new Error("Only the Lens workbench can open the file chooser.");
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win || win.isDestroyed()) return null;
  const result = await dialog.showOpenDialog(win, {
    title: "Open file",
    properties: ["openFile"],
  });
  if (result.canceled || !stillTrusted()) return null;
  // Selection grants no file access; the renderer must send this same path
  // through the normal workspace read and (if editing) admission flow.
  const selected = result.filePaths[0];
  return typeof selected === "string" && path.isAbsolute(selected) ? selected : null;
});

const pendingNewFileDialogs = new WeakSet();
ipcMain.handle("lens:new-file", async (event, startDirectory) => {
  const stillTrusted = terminalIpc.captureTrustedDocument(event);
  if (!stillTrusted) return { status: "unavailable" };
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win || win.isDestroyed() || pendingNewFileDialogs.has(win)) return { status: "unavailable" };
  pendingNewFileDialogs.add(win);
  try {
    // This is a starting location only. Only the native dialog can supply the
    // final path, and no renderer input can turn this into a write/overwrite.
    const directory = typeof startDirectory === "string" && startDirectory.length < 4096 &&
      !startDirectory.includes("\0") && path.isAbsolute(startDirectory)
      ? startDirectory : null;
    const result = await dialog.showSaveDialog(win, {
      title: "New file",
      buttonLabel: "Create file",
      defaultPath: path.join(directory || os.homedir(), "untitled.txt"),
    });
    if (result.canceled || !stillTrusted()) return { status: "cancelled" };
    const selected = result.filePath;
    if (typeof selected !== "string" || !path.isAbsolute(selected) || selected.includes("\0")) {
      return { status: "failed" };
    }
    // Exclusive creation refuses a real file, directory or symlink at the
    // destination, even when it appeared between selection and this call.
    const file = await fs.promises.open(selected, "wx", 0o666);
    await file.close();
    return stillTrusted() ? { status: "created", path: selected } : { status: "cancelled" };
  } catch (error) {
    return { status: error?.code === "EEXIST" ? "exists" : "failed" };
  } finally {
    pendingNewFileDialogs.delete(win);
  }
});

ipcMain.handle("lens:pick-image-file-path", async (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const result = await dialog.showOpenDialog(win ?? undefined, {
    title: "Choose image",
    properties: ["openFile"],
    filters: [
      {
        name: "Images",
        extensions: ["png", "jpg", "jpeg", "webp", "gif", "bmp", "avif"],
      },
    ],
  });
  if (result.canceled || result.filePaths.length === 0) return null;
  return result.filePaths[0] || null;
});

ipcMain.handle("lens:export-slides-pdf", async (event, input) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  return exportSlidesPdf(input || {}, win ?? undefined);
});

app.whenReady().then(() => {
  mockups = installMockupHost(session);
  bridge.start();
  // Disabled startup also reconciles the Lens Android registration; it
  // never opens a socket or starts a second bridge.
  void Promise.resolve().then(() => {
    const { startMobileServer } = require("./mobileServer.cjs");
    return startMobileServer({
      dist: path.join(rootDir, "dist"),
      tempRoot: lensTempRoot(),
      sessionsRoot: lensSessionsRoot(),
      dataHome: resolveLensDataHome(),
      maxImageBytes: maxImageDataUrlBytes,
      invoke: (command, args, readSignal) => bridge.invoke(command, args, readSignal),
      timeoutMs: bridge.pending.timeoutMs,
    });
  }).then(server => {
    if (bridge.shuttingDown || signalQuitRequested) server?.close();
    else mobileServer = server;
  }).catch(error => console.error("Lens mobile unavailable:", error.message));
  void createWindow().catch((error) => console.error("Could not open Lens window", error));
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

app.on("activate", () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    void createWindow().catch((error) => console.error("Could not open Lens window", error));
  }
});

app.on("before-quit", () => {
  mobileServer?.close();
  mobileServer = null;
});
installGracefulBridgeQuit({ app, bridge });

// Systemd unit restarts send SIGTERM; route through graceful quit so mobileServer
// closes and unlinks lens.sock cleanly before exit.
if (typeof process.once === "function") {
  const quitOnSignal = () => {
    if (signalQuitRequested) return;
    signalQuitRequested = true;
    mobileServer?.close();
    mobileServer = null;
    app.quit();
  };
  process.once("SIGTERM", quitOnSignal);
  process.once("SIGINT", quitOnSignal);
}

app.on("will-quit", () => {
  void artifactServers.stopAll();
});
