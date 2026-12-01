const { app, BrowserWindow, ipcMain, dialog, session, shell } = require("electron");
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
const { createTerminalPtyHost } = require("./terminalPtyHost.cjs");
const { PendingInvokeRegistry } = require("./pendingInvokes.cjs");
const { installStorageFlush } = require("./storageFlush.cjs");
const { openExternalWebUrl } = require("./openExternal.cjs");
const { exportSlidesPdf } = require("./exportSlidesPdf.cjs");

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
  }

  start() {
    if (this.child) return;
    const python = resolvePython();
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
    };
    this.child = spawn(
      python,
      ["-m", "lens.electron_bridge"],
      {
        cwd: rootDir,
        env,
        stdio: ["pipe", "pipe", "pipe"],
      },
    );

    const stdout = readline.createInterface({ input: this.child.stdout });
    stdout.on("line", (line) => this.#handleLine(line));
    this.child.stderr.on("data", (chunk) => {
      process.stderr.write(`[lens-python] ${chunk}`);
    });
    this.child.on("exit", (code, signal) => {
      this.pending.rejectAll(new Error(`Python bridge exited (${code ?? signal})`));
      this.child = null;
    });
    this.child.on("error", (error) => {
      process.stderr.write(`[lens-python] failed to start bridge: ${error.message}\n`);
      this.pending.rejectAll(error);
      this.child = null;
    });
  }

  stop() {
    if (!this.child) return;
    this.pending.rejectAll(new Error("Python bridge stopped"));
    this.child.kill();
    this.child = null;
  }

  invoke(command, args) {
    this.start();
    const id = this.nextId++;
    const payload = JSON.stringify({ type: "invoke", id, command, args });
    return new Promise((resolve, reject) => {
      if (!this.pending.register(id, command, resolve, reject)) return;
      this.child.stdin.write(`${payload}\n`, "utf8", (error) => {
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
      else this.pending.reject(message.id, new Error(message.error || "Python bridge error"));
      return;
    }
    if (message.type === "event") {
      for (const win of BrowserWindow.getAllWindows()) {
        sendToWindow(win, "lens:event", {
          event: message.event,
          payload: message.payload,
        });
      }
    }
  }
}

const bridge = new PythonBridge();
const artifactServers = createArtifactServerRegistry({
  allowedOrigins: allowedArtifactOrigins(),
});
let terminalHost = null;
const terminalAttachHandles = new Map();
const browserGuestHost = createBrowserGuestHost({
  artifactRoots: {},
  electronSession: session,
});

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

function resolvePython() {
  const candidates = [
    process.env.LENS_PYTHON,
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

function loadAppWindow(win, routeSearch = "", fragment = "") {
  const params = new URLSearchParams(
    routeSearch.startsWith("?") ? routeSearch.slice(1) : routeSearch,
  );
  if (legacyChat) params.set("legacyChat", "1");
  const search = params.toString() ? `?${params.toString()}` : "";
  if (isDev) {
    return win.loadURL(`${devUrl}${search}${fragment ? `#${fragment}` : ""}`);
  } else {
    const query = search
      ? Object.fromEntries(new URLSearchParams(search.slice(1)))
      : undefined;
    return win.loadFile(path.join(rootDir, "dist", "index.html"), { query, hash: fragment });
  }
}

const workbenchWindows = new WeakSet();

async function createWindow(routeSearch = "", bounds = null, fragment = "") {
  const win = new BrowserWindow({
    title: "Egregore Lens",
    icon: path.join(iconDir, "lens-icon.png"),
    width: bounds?.width || 1200,
    height: bounds?.height || 800,
    // Sized pane windows (detached surfaces) may be narrower than the main
    // window's floor — match the Tauri pane-window minimums for those.
    minWidth: bounds ? 560 : 800,
    minHeight: bounds ? 420 : 600,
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
  installBrowserGuestSecurity(win, session, {
    isKnownPartition: (partition) => browserGuestHost.isKnownPartition(partition),
  });

  try {
    await loadAppWindow(win, routeSearch, fragment);
    return win;
  } catch (error) {
    if (!win.isDestroyed()) win.destroy();
    throw error;
  }
}

ipcMain.handle("lens:invoke", async (_event, command, args) => {
  try {
    const value = await bridge.invoke(command, args || {});
    return { __lensInvokeResult: true, value };
  } catch (error) {
    if (error && error.code === "BACKEND_TIMEOUT") {
      return {
        __lensInvokeResult: false,
        code: "BACKEND_TIMEOUT",
        label: error.label || command || "Python bridge invoke",
        timeoutMs: typeof error.timeoutMs === "number" ? error.timeoutMs : bridge.pending.timeoutMs,
        message: error.message || `${command || "Python bridge invoke"} timed out`,
      };
    }
    throw error;
  }
});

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

ipcMain.handle("lens:terminal-attach", (event, input) => {
  terminalHost ??= createTerminalPtyHost();
  const attachId = `pty-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  const sender = event.sender;
  const handle = terminalHost.attach({
    ...(input || {}),
    attachId,
    onFrame: (frame) => {
      if (sender.isDestroyed()) return;
      sender.send("lens:event", {
        event: "terminal:frame",
        payload: {
          attachId,
          ...frame,
        },
      });
    },
  });
  const onDestroyed = () => {
    const entry = terminalAttachHandles.get(attachId);
    if (!entry) return;
    terminalAttachHandles.delete(attachId);
    entry.handle.detach();
  };
  terminalAttachHandles.set(attachId, { handle, sender, onDestroyed });
  sender.once("destroyed", onDestroyed);
  return { attachId };
});

ipcMain.handle("lens:terminal-input", (_event, attachId, data) => {
  terminalAttachHandles.get(attachId)?.handle.write(data);
});

ipcMain.handle("lens:terminal-resize", (_event, attachId, cols, rows) => {
  terminalAttachHandles.get(attachId)?.handle.resize(cols, rows);
});

ipcMain.handle("lens:terminal-detach", (_event, attachId) => {
  const entry = terminalAttachHandles.get(attachId);
  if (!entry) return;
  terminalAttachHandles.delete(attachId);
  if (entry.sender && !entry.sender.isDestroyed()) {
    entry.sender.removeListener("destroyed", entry.onDestroyed);
  }
  entry.handle.detach();
});

ipcMain.handle("lens:terminal-close", (_event, endpointId) => {
  terminalHost?.close(endpointId);
});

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

ipcMain.handle("lens:open-pane-window", async (_event, args) => {
  const paneId = typeof args?.paneId === "string" ? args.paneId : "";
  if (!paneId) throw new Error("Missing native pane identity.");
  const { nativeSurfaceStateFragment } = require("./nativePaneWindow.cjs");
  const fragment = nativeSurfaceStateFragment(args?.surfaceState);
  const title =
    typeof args?.title === "string" && args.title.trim()
      ? args.title.trim()
      : "Lens";
  const search = new URLSearchParams({ window: "pane", pane: paneId, title });
  if (typeof args?.sessionId === "string" && args.sessionId) {
    search.set("session", args.sessionId);
  }
  if (args?.chatBinding) search.set("chatBinding", JSON.stringify(args.chatBinding));
  if (args?.params && typeof args.params === "object") {
    try {
      search.set("params", JSON.stringify(args.params));
    } catch {
      // skip un-serializable params
    }
  }
  if (Array.isArray(args?.associations) && args.associations.length > 0) {
    try {
      search.set("assoc", JSON.stringify(args.associations));
    } catch {
      // skip un-serializable associations
    }
  }
  const width = Number(args?.bounds?.width);
  const height = Number(args?.bounds?.height);
  const bounds =
    Number.isFinite(width) && Number.isFinite(height) && width >= 400 && height >= 300
      ? { width: Math.round(width), height: Math.round(height) }
      : null;
  await createWindow(`?${search.toString()}`, bounds, fragment);
  return { stateTransferVersion: 1 };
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
  bridge.start();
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
  bridge.stop();
});

app.on("will-quit", () => {
  void artifactServers.stopAll();
});
