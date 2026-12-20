const { app, BrowserWindow, ipcMain, dialog, nativeTheme, screen, session, shell, webContents } = require("electron");
const { spawn } = require("node:child_process");
const crypto = require("node:crypto");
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

// T-662: Bound V8 old-space headroom so Chromium triggers incremental/major GC
// proactively instead of letting dead JS objects expand toward the 4 GiB default
// ceiling before collecting. Overridable via LENS_RENDERER_MAX_OLD_SPACE_MB.
if (app && app.commandLine && typeof app.commandLine.appendSwitch === "function") {
  const feature = "DocumentPolicyIncludeJSCallStacksInCrashReports";
  const existing = app.commandLine.getSwitchValue?.("enable-features") || "";
  if (!existing.split(",").includes(feature)) {
    app.commandLine.appendSwitch("enable-features", [existing, feature].filter(Boolean).join(","));
  }
  const rawMaxOldSpace = Number(process.env.LENS_RENDERER_MAX_OLD_SPACE_MB || 512);
  const maxOldSpaceMb =
    Number.isFinite(rawMaxOldSpace) && rawMaxOldSpace >= 256
      ? Math.round(rawMaxOldSpace)
      : 512;
  const existingJsFlags =
    typeof app.commandLine.getSwitchValue === "function"
      ? String(app.commandLine.getSwitchValue("js-flags") || "").trim()
      : "";
  if (!existingJsFlags.includes("--max-old-space-size")) {
    const mergedFlags = existingJsFlags
      ? `${existingJsFlags} --max-old-space-size=${maxOldSpaceMb}`
      : `--max-old-space-size=${maxOldSpaceMb}`;
    app.commandLine.appendSwitch("js-flags", mergedFlags);
  }
}

const { writeImageAttachmentTemp } = require("./imageAttachmentTemp.cjs");
const {
  DEFAULT_MAX_AGE_MS,
  DEFAULT_MAX_TOTAL_BYTES,
  DEFAULT_PRUNE_INTERVAL_MS,
  DEFAULT_STARTUP_DELAY_MS,
  pruneAttachments,
} = require("./attachmentRetention.cjs");
const {
  ensurePrivateSubdir,
  getActiveUploadPaths,
} = require("./mobileDesktop.cjs");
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
const { installRendererWatchdog } = require("./rendererWatchdog.cjs");
const { openExternalWebUrl, openExternalPath } = require("./openExternal.cjs");
const { exportSlidesPdf } = require("./exportSlidesPdf.cjs");
const { createReviewSnapshotHandler } = require("./reviewSnapshot.cjs");
const { installMockupHost } = require("./mockupHost.cjs");
const { resolveMockupRoot, readMockupVersion, hardenMockupWebviewPreferences } = require("./mockupHostCore.cjs");
const { createMockupPicking } = require("./mockupPicker.cjs");
const { createWorkbenchWindows } = require("./workbenchWindows.cjs");
const { createNexusSupervisor } = require("./nexusSupervisor.cjs");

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

function lensAttachmentsRoot() {
  return path.join(resolveLensDataHome(), "attachments");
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
    this.bridgeEpoch = 0;
    this.startedAtMs = 0;
    this.pendingExitRecord = null;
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
    this.bridgeEpoch += 1;
    this.startedAtMs = Date.now();
    const epoch = this.bridgeEpoch;
    const startedAtMs = this.startedAtMs;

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
      const uptimeMs = Math.max(0, Date.now() - startedAtMs);
      this.pending.rejectAll(new Error(`Python bridge exited (${code ?? signal})`));
      this.child = null;
      if (!this.shuttingDown) {
        const record = {
          epoch,
          pid: typeof child.pid === "number" ? child.pid : null,
          code: code ?? null,
          signal: signal ?? null,
          uptimeMs,
        };
        process.stderr.write(`[lens-python] bridge exited unexpectedly: ${JSON.stringify(record)}\n`);
        this.pendingExitRecord = record;
        if (typeof BrowserWindow.getAllWindows === "function") {
          for (const win of BrowserWindow.getAllWindows()) {
            sendToWindow(win, "lens:bridge-restarted", record);
          }
        }
      }
    });
    child.on("error", (error) => {
      if (this.child !== child) return;
      process.stderr.write(`[lens-python] failed to start bridge: ${error.message}\n`);
      this.pending.rejectAll(error);
      this.child = null;
    });
    if (this.pendingExitRecord) {
      const prevExit = this.pendingExitRecord;
      this.pendingExitRecord = null;
      Promise.resolve().then(() => {
        if (this.child !== child || this.shuttingDown) return;
        void this.invoke("logs.append_nexus_events", {
          entries: [
            {
              event: "lens.bridge.exited_unexpectedly",
              summary: `Python bridge exited unexpectedly (code=${prevExit.code}, signal=${prevExit.signal}, uptime_ms=${prevExit.uptimeMs})`,
              level: "error",
              component: "lens.electron",
              outcome: "restarted",
              data: { ...prevExit, nextEpoch: epoch },
            },
          ],
        }).catch(() => {});
      });
    }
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
const nexusSupervisor = createNexusSupervisor({
  rootDir,
  dataHome: resolveLensDataHome(),
  env: process.env,
  onStatusChange(status) {
    for (const win of BrowserWindow.getAllWindows()) {
      sendToWindow(win, "lens:nexus-status", status);
    }
  },
});
let mobileServer = null;
let signalQuitRequested = false;
let attachmentRetentionStartupTimer = null;
let attachmentRetentionIntervalTimer = null;
let attachmentRetentionInFlight = false;

function runAttachmentRetentionPrune() {
  if (attachmentRetentionInFlight || bridge.shuttingDown || signalQuitRequested) return;
  attachmentRetentionInFlight = true;
  const roots = [
    { rootDir: lensAttachmentsRoot(), allowedParent: resolveLensDataHome() },
    { rootDir: imageAttachmentTempRoot(), allowedParent: lensTempRoot() },
  ];
  const maxAgeDays = Math.round(DEFAULT_MAX_AGE_MS / (24 * 60 * 60 * 1000));
  void pruneAttachments({
    roots,
    maxAgeMs: DEFAULT_MAX_AGE_MS,
    maxTotalBytes: DEFAULT_MAX_TOTAL_BYTES,
    activePartPaths: getActiveUploadPaths,
    onBatch: (batch) => {
      if (!bridge.child || bridge.shuttingDown || signalQuitRequested) return;
      try {
        bridge
          .invoke("logs.append_nexus_events", {
            entries: [
              {
                event: "lens.attachments.pruned",
                summary: `Pruned ${batch.deletedCount} chat attachment(s) (${batch.deletedBytes} bytes, reason=${batch.reason})`,
                level: "info",
                component: "lens.electron",
                outcome: "ok",
                data: {
                  reason: batch.reason,
                  deletedCount: batch.deletedCount,
                  deletedBytes: batch.deletedBytes,
                  remainingBytes: batch.remainingBytes,
                  maxAgeDays,
                  maxTotalBytes: batch.maxTotalBytes,
                },
              },
            ],
          })
          .catch(() => {});
      } catch {
        // Best-effort structured logging; never fail retention prune.
      }
    },
  })
    .catch((error) => {
      console.error("Attachment retention prune failed:", error?.message || error);
    })
    .finally(() => {
      attachmentRetentionInFlight = false;
    });
}

function scheduleAttachmentRetention() {
  if (typeof setTimeout === "function") {
    attachmentRetentionStartupTimer = setTimeout(() => {
      attachmentRetentionStartupTimer = null;
      runAttachmentRetentionPrune();
    }, DEFAULT_STARTUP_DELAY_MS);
    attachmentRetentionStartupTimer?.unref?.();
  }
  if (typeof setInterval === "function") {
    attachmentRetentionIntervalTimer = setInterval(() => {
      runAttachmentRetentionPrune();
    }, DEFAULT_PRUNE_INTERVAL_MS);
    attachmentRetentionIntervalTimer?.unref?.();
  }
}

function stopAttachmentRetention() {
  if (attachmentRetentionStartupTimer && typeof clearTimeout === "function") {
    clearTimeout(attachmentRetentionStartupTimer);
    attachmentRetentionStartupTimer = null;
  }
  if (attachmentRetentionIntervalTimer && typeof clearInterval === "function") {
    clearInterval(attachmentRetentionIntervalTimer);
    attachmentRetentionIntervalTimer = null;
  }
}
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

function loadAppWindow(win, windowId = null) {
  const params = new URLSearchParams();
  if (legacyChat) params.set("legacyChat", "1");
  // T-1806: a pop-out loads the same app entry and learns which window it is.
  if (windowId) params.set("lensWindow", windowId);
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

let quittingWorkbench = false;
const workbenchWindows = new WeakSet();

/** The one hardening every Lens workbench window gets: the main window and every pop-out
 * (T-1806) use exactly these preferences and this preload. */
function workbenchWebPreferences() {
  return {
    preload: path.join(__dirname, "preload.cjs"),
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: false,
    webviewTag: true,
  };
}

const DARK_WINDOW_BG = "#000000";
const LIGHT_WINDOW_BG = "#f6f3ec";
let resolvedWindowBackgroundColor = null;

function initialWindowBackgroundColor() {
  if (resolvedWindowBackgroundColor) return resolvedWindowBackgroundColor;
  return nativeTheme && nativeTheme.shouldUseDarkColors === false
    ? LIGHT_WINDOW_BG
    : DARK_WINDOW_BG;
}

/**
 * Create and load a Lens workbench window: the main window (no `windowId`) or a pop-out
 * (`windowId`, T-1806). Both run through here, so a pop-out gets the same webPreferences,
 * preload, navigation, external-link, guest and permission guards, and the same T-975
 * document tracking as the main window; it loads the same app entry (same CSP).
 */
async function createWindow({ windowId = null, bounds = null, onCreated } = {}) {
  const popout = Boolean(windowId);
  const win = new BrowserWindow({
    title: "Egregore Lens",
    icon: path.join(iconDir, "lens-icon.png"),
    width: bounds?.width || (popout ? 980 : 1200),
    height: bounds?.height || (popout ? 720 : 800),
    ...(popout && Number.isFinite(bounds?.x) && Number.isFinite(bounds?.y) ? { x: bounds.x, y: bounds.y } : {}),
    minWidth: popout ? 560 : 800,
    minHeight: popout ? 420 : 600,
    frame: false,
    backgroundColor: initialWindowBackgroundColor(),
    webPreferences: workbenchWebPreferences(),
  });

  workbenchWindows.add(win.webContents);
  require("./rendererWatch.cjs").watchRenderer(win, bridge, {
    appEntry: lensAppEntry,
    getContents: () => webContents.getAllWebContents(),
    quitting: () => signalQuitRequested || quittingWorkbench,
  });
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
  const RENDERER_CRASH_WINDOW_MS = 60_000;
  const RENDERER_CRASH_MAX_RELOADS = 3;
  const rendererCrashTimestamps = [];
  win.webContents.on("render-process-gone", (_e, details) => {
    const reason = (details && details.reason) || "unknown";
    const exitCode = details && typeof details.exitCode === "number" ? details.exitCode : null;
    const now = Date.now();
    while (
      rendererCrashTimestamps.length > 0 &&
      now - rendererCrashTimestamps[0] > RENDERER_CRASH_WINDOW_MS
    ) {
      rendererCrashTimestamps.shift();
    }
    const shouldIgnore =
      reason === "clean-exit" || bridge.shuttingDown || win.isDestroyed();
    let action = "ignored";
    let attempt = rendererCrashTimestamps.length;
    if (!shouldIgnore) {
      if (rendererCrashTimestamps.length < RENDERER_CRASH_MAX_RELOADS) {
        rendererCrashTimestamps.push(now);
        attempt = rendererCrashTimestamps.length;
        action = "auto_reload";
      } else {
        action = "reload_suppressed_crash_loop";
      }
    }
    const record = {
      reason,
      exitCode,
      windowId: windowId || "main",
      action,
      attempt,
      maxAttempts: RENDERER_CRASH_MAX_RELOADS,
      windowMs: RENDERER_CRASH_WINDOW_MS,
    };
    process.stdout.write(`[renderer:gone] ${JSON.stringify(record)}\n`);
    if (bridge.child && !bridge.shuttingDown) {
      try {
        void bridge
          .invoke("logs.append_nexus_events", {
            entries: [
              {
                event: "lens.renderer.process_gone",
                summary: `Renderer process gone (${reason}, exit=${exitCode}): ${action}`,
                level: action === "ignored" ? "info" : "error",
                component: "lens.electron",
                outcome: action === "auto_reload" ? "recovered" : action,
                data: record,
              },
            ],
          })
          .catch(() => {});
      } catch {
        // Best-effort structured logging; never block crash recovery.
      }
    }
    if (action === "auto_reload") {
      Promise.resolve(loadAppWindow(win, windowId)).catch((err) => {
        process.stdout.write(
          `[renderer:gone-reload-failed] ${JSON.stringify({
            windowId: windowId || "main",
            reason,
            error: err && err.message ? err.message : String(err),
          })}\n`,
        );
      });
    }
  });
  installRendererWatchdog(win, {
    windowId: windowId || "main",
    reportEvent: (entry) => {
      if (!bridge.child || bridge.shuttingDown) return;
      void bridge
        .invoke("logs.append_nexus_events", { entries: [entry] })
        .catch(() => {});
    },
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

  if (popout) onCreated?.(win);
  else osWindows.attachMain(win);

  try {
    await loadAppWindow(win, windowId);
    return win;
  } catch (error) {
    if (!win.isDestroyed()) win.destroy();
    throw error;
  }
}

const OBSERVER_CLIENT_SCOPED_COMMANDS = new Set([
  "nexus.observe_tail",
  "nexus.observe_park",
  "nexus.observe_stop",
]);
const desktopObserverClients = new Set();

ipcMain.handle("lens:invoke", (event, command, args) => {
  if (command === "nexus.observe_release_client") {
    return answerInvoke(
      () => Promise.reject(new Error("Observer client release is host-managed.")),
      command,
      args,
      bridge.pending.timeoutMs,
    );
  }
  let invokeArgs = args;
  if (
    (command === "nexus.prompt" || command === "nexus.steer") &&
    args &&
    typeof args === "object" &&
    !Array.isArray(args) &&
    Object.prototype.hasOwnProperty.call(args, "observerClientId")
  ) {
    const cleaned = { ...args };
    delete cleaned.observerClientId;
    invokeArgs = cleaned;
  } else if (
    OBSERVER_CLIENT_SCOPED_COMMANDS.has(command) &&
    args &&
    typeof args === "object" &&
    !Array.isArray(args) &&
    event?.sender &&
    typeof event.sender.id === "number"
  ) {
    const observerClientId = `desktop-${event.sender.id}`;
    invokeArgs = { ...args, observerClientId };
    if (
      command === "nexus.observe_tail" &&
      !desktopObserverClients.has(observerClientId)
    ) {
      desktopObserverClients.add(observerClientId);
      if (typeof event.sender.once === "function") {
        event.sender.once("destroyed", () => {
          desktopObserverClients.delete(observerClientId);
          if (!bridge.shuttingDown && !signalQuitRequested) {
            bridge.invoke("nexus.observe_release_client", { observerClientId }).catch(() => {});
          }
        });
      }
    }
  }
  return answerInvoke(
    (name, payload) => bridge.invoke(name, payload),
    command,
    invokeArgs,
    bridge.pending.timeoutMs,
  );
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
    attachmentsRoots: [lensAttachmentsRoot(), imageAttachmentTempRoot()],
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
  }, input?.targets, input?.focusKey, input?.texts, input?.edit, input?.theme);
});

ipcMain.handle("lens:mockup-close", (event, token) => {
  assertWorkbenchMainFrame(event, "close a mock-up");
  if (typeof token === "string") mockups?.host.close(token, event.sender.id);
});

// T-1726: keep Electron window background aligned with resolved Lens Appearance.
ipcMain.handle("lens:set-window-appearance", async (event, input) => {
  assertWorkbenchMainFrame(event, "set window appearance");
  const bg = typeof input?.backgroundColor === "string" ? input.backgroundColor.trim() : "";
  const theme = input?.theme;
  if ((theme !== "light" && theme !== "dark") || !/^#[0-9a-f]{6}$/i.test(bg)) return;
  resolvedWindowBackgroundColor = bg;
  const win = BrowserWindow.fromWebContents(event.sender);
  if (win && !win.isDestroyed() && typeof win.setBackgroundColor === "function") {
    win.setBackgroundColor(bg);
  }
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

// T-1806: pop-outs are real OS windows; tabs (and a terminal tab's PTY) move between
// them. The pop-out list (ids, bounds, mirrored layouts) lives beside Chromium's own
// state in userData; an older build never reads it.
function popoutStorePath() {
  return path.join(app.getPath("userData"), "lens-windows.json");
}
const osWindows = createWorkbenchWindows({
  createWindow,
  send: sendToWindow,
  terminal: { handOff: terminalIpc.handOff },
  store: {
    read() {
      return JSON.parse(fs.readFileSync(popoutStorePath(), "utf8"));
    },
    write(value) {
      const target = popoutStorePath();
      const temp = `${target}.tmp`;
      fs.writeFileSync(temp, JSON.stringify(value));
      fs.renameSync(temp, target);
    },
  },
  newWindowId: () => `popout-${require("node:crypto").randomUUID()}`,
});
osWindows.install(ipcMain);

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
  // T-1893: Persist chat image attachments in durable LENS_DATA_HOME/attachments
  // instead of ephemeral /tmp so thumbnails survive reboots and tmpfiles sweeps.
  const dataHome = resolveLensDataHome();
  const baseDir = lensAttachmentsRoot();
  const filePath = await writeImageAttachmentTemp(input, {
    allowedRoot: dataHome,
    baseDir,
  });
  const byteLength =
    Buffer.isBuffer(input?.bytes)
      ? input.bytes.length
      : input?.bytes?.byteLength ?? (Array.isArray(input?.bytes) ? input.bytes.length : null);
  if (bridge.child && !bridge.shuttingDown) {
    try {
      void bridge
        .invoke("logs.append_nexus_events", {
          entries: [
            {
              event: "lens.attachments.written",
              summary: `Saved durable chat image attachment (${byteLength ?? "?"} bytes)`,
              level: "info",
              component: "lens.electron",
              outcome: "ok",
              data: {
                kind: "image",
                durable: true,
                mime_type: typeof input?.mimeType === "string" ? input.mimeType : null,
                bytes: byteLength,
              },
            },
          ],
        })
        .catch(() => {});
    } catch {
      // Best-effort structured logging; never fail attachment writes.
    }
  }
  return filePath;
});

ipcMain.handle("lens:write-file-attachment", async (event, input) => {
  assertWorkbenchMainFrame(event, "write file attachment");
  const raw = input?.bytes;
  const bytes = Buffer.isBuffer(raw)
    ? raw
    : raw instanceof Uint8Array
      ? Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength)
      : raw instanceof ArrayBuffer
        ? Buffer.from(raw)
        : null;
  const MAX_LOCAL_FILE_BYTES = 100 * 1024 * 1024;
  if (!bytes || !bytes.length) throw new Error("Expected a non-empty file attachment.");
  if (bytes.length > MAX_LOCAL_FILE_BYTES) {
    throw new Error("File is too large. Uploads are limited to 100 MB.");
  }
  const storageRoot = resolveLensDataHome();
  const baseDir = await ensurePrivateSubdir(storageRoot, ["attachments", "files"]);
  const safe = path.basename(typeof input?.name === "string" && input.name.trim() ? input.name.trim() : "upload")
    .replace(/[^A-Za-z0-9._-]/g, "-")
    .slice(-160) || "upload";
  const file = path.join(baseDir, `${crypto.randomUUID()}-${safe === "." || safe === ".." ? "upload" : safe}`);
  await fs.promises.writeFile(file, bytes, { mode: 0o600, flag: "wx" });
  if (bridge.child && !bridge.shuttingDown) {
    try {
      void bridge
        .invoke("logs.append_nexus_events", {
          entries: [
            {
              event: "lens.attachments.written",
              summary: `Saved durable chat file attachment (${bytes.length} bytes)`,
              level: "info",
              component: "lens.electron",
              outcome: "ok",
              data: { kind: "file", durable: true, bytes: bytes.length },
            },
          ],
        })
        .catch(() => {});
    } catch {
      // Best-effort structured logging; never fail attachment writes.
    }
  }
  return file;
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

ipcMain.handle("lens:nexus-status", (event) => {
  assertWorkbenchMainFrame(event, "read Nexus supervisor status");
  return nexusSupervisor.getStatus();
});

ipcMain.handle("lens:nexus-health", async (event) => {
  assertWorkbenchMainFrame(event, "check Nexus supervisor health");
  return nexusSupervisor.checkHealth();
});

ipcMain.handle("lens:nexus-restart", async (event, input) => {
  assertWorkbenchMainFrame(event, "restart supervised Nexus");
  const reason =
    typeof input?.reason === "string" && input.reason.trim()
      ? input.reason.trim().slice(0, 120)
      : "renderer_restart";
  return nexusSupervisor.restart({ reason });
});

app.whenReady().then(() => {
  const readyAt = Date.now();
  mockups = installMockupHost(session);
  void nexusSupervisor.start().catch((error) => {
    console.error("Lens Nexus supervisor start error:", error?.message || error);
  });
  bridge.start();
  const createStartAt = Date.now();
  // T-1875: Start creating and loading the main window immediately before requiring
  // and booting mobileServer.cjs so synchronous module loading never delays first paint.
  void createWindow()
    .then((win) => {
      const loadedAt = Date.now();
      const record = {
        whenReadyToCreateMs: createStartAt - readyAt,
        loadWindowMs: loadedAt - createStartAt,
        totalToLoadMs: loadedAt - readyAt,
        mobileDeferredMs: 150,
      };
      process.stdout.write(`[electron:window-boot] ${JSON.stringify(record)}\n`);
      if (bridge.child && !bridge.shuttingDown) {
        try {
          void bridge
            .invoke("logs.append_nexus_events", {
              entries: [
                {
                  event: "lens.electron.window_boot",
                  summary: `Main Electron window loaded in ${record.totalToLoadMs}ms (create=${record.whenReadyToCreateMs}ms, load=${record.loadWindowMs}ms)`,
                  level: "info",
                  component: "lens.electron",
                  outcome: "ok",
                  duration_ms: record.totalToLoadMs,
                  data: record,
                },
              ],
            })
            .catch(() => {});
        } catch {
          // Best-effort boot telemetry; never block startup.
        }
      }
      // T-1806: pop-outs of the last run come back one at a time, after the main window.
      return osWindows.restore();
    })
    .catch((error) => console.error("Could not open Lens window", error));
  scheduleAttachmentRetention();
  // Disabled startup also reconciles the Lens Android registration; it
  // never opens a socket or starts a second bridge.
  const startMobileDeferred = () => {
    if (bridge.shuttingDown || signalQuitRequested) return;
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
  };
  if (typeof setTimeout === "function") {
    setTimeout(startMobileDeferred, 150);
  } else {
    void Promise.resolve().then(startMobileDeferred);
  }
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
  // T-1806: quitting keeps every pop-out (and its tabs) for the next start.
  quittingWorkbench = true;
  osWindows.beginQuit();
  stopAttachmentRetention();
  mobileServer?.close();
  mobileServer = null;
});
installGracefulBridgeQuit({
  app,
  bridge,
  extraStoppers: [nexusSupervisor],
});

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
