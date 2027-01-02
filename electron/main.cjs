const { app, BrowserWindow, ipcMain, dialog, nativeImage, nativeTheme, Notification, screen, session, shell, utilityProcess, webContents } = require("electron");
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

// Before anything touches the profile. Lens from source runs as often as one likes.
const { createQuitGuard, closeUnseen, comeForward, profileOf, startWhenAlone } = require("./closingLens.cjs");
const profile = app?.isPackaged ? profileOf(app) : null;
const place = profile?.take();
if (place === "open") app.exit(0);

// Apply any chosen graphics card BEFORE app.whenReady() so Chromium's GPU process
// inherits the selection, recording a trial marker that falls back to Automatic if
// the start never paints with hardware compositing.
const {
  GRAPHICS_STATE_FILE,
  clearAppliedGraphicsEnv,
  createGraphicsController,
  createGraphicsStateStore,
  detectCanSelfRestart,
  detectGraphicsCards,
  handleGraphicsPainted,
  handleGraphicsSetCard,
  prepareStartupGraphicsSelection,
  stripManagedGraphicsEnv,
} = require("./graphicsCard.cjs");
const canSelfRestart = detectCanSelfRestart({
  platform: process.platform,
  isPackaged: Boolean(app?.isPackaged),
  env: process.env,
});
const graphicsStateStore = createGraphicsStateStore(
  path.join(app.getPath("userData"), GRAPHICS_STATE_FILE),
);
const graphicsStartup = prepareStartupGraphicsSelection({
  stateStore: graphicsStateStore,
  cards: detectGraphicsCards(),
  platform: process.platform,
  env: process.env,
  getSwitchValue: (name) => app?.commandLine?.getSwitchValue?.(name) || "",
  appendSwitch: (sw, val) =>
    val === undefined
      ? app?.commandLine?.appendSwitch?.(sw)
      : app?.commandLine?.appendSwitch?.(sw, val),
});

if (app && app.commandLine && typeof app.commandLine.appendSwitch === "function") {
  const feature = "DocumentPolicyIncludeJSCallStacksInCrashReports";
  const existing = app.commandLine.getSwitchValue?.("enable-features") || "";
  if (!existing.split(",").includes(feature)) {
    app.commandLine.appendSwitch("enable-features", [existing, feature].filter(Boolean).join(","));
  }
}

const { createCommentFileService } = require("./commentFileService.cjs");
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
const { noteTypedAddress } = require("./browserGuestDownloads.cjs");
const { installBrowserGuestSecurity } = require("./browserGuestSecurity.cjs");
const { installBrowserGuestShortcuts } = require("./browserGuestShortcuts.cjs");
const { createTerminalIpc } = require("./terminalIpc.cjs");
const { installExternalLinkHandler } = require("./externalLinks.cjs");
const { PendingInvokeRegistry } = require("./pendingInvokes.cjs");
const { answerInvoke, errorFromBridgeResponse } = require("./invokeErrors.cjs");
const { installStorageFlush } = require("./storageFlush.cjs");
const {
  stopChildGracefully,
  installGracefulBridgeQuit,
} = require("./bridgeShutdown.cjs");
const { createDeathLog, createReloadGuard, watchHelpers, watchPage } = require("./processDeaths.cjs");
const { createCrashMarkerStore, createGpuRecovery } = require("./gpuRecovery.cjs");
const { keepSystemMenuAway } = require("./systemMenu.cjs");
const { installRendererWatchdog } = require("./rendererWatchdog.cjs");
const { browserOpener, openExternalWebUrl, openExternalPath } = require("./openExternal.cjs");
const { exportSlidesPdf } = require("./exportSlidesPdf.cjs");
const { createReviewSnapshotHandler } = require("./reviewSnapshot.cjs");
const { installMockupHost } = require("./mockupHost.cjs");
const { resolveMockupRoot, readMockupVersion, readSharedMockupVersion, hardenMockupWebviewPreferences } = require("./mockupHostCore.cjs");
const { createMockupPicking } = require("./mockupPicker.cjs");
const { readChoices, saveChoice } = require("./mockupChoices.cjs");
const { createWorkbenchWindows } = require("./workbenchWindows.cjs");
const { createNexusSupervisor } = require("./nexusSupervisor.cjs");
const { createAppUpdater } = require("./appUpdater.cjs");
const {
  parseOpenTargetFromArgv,
  recordLensInstallPath,
  resolvePersistentExecutablePath,
  showFirstCloseNoticeOnce,
} = require("./openTarget.cjs");
const { ensureLinuxTrayRunning } = require("./linuxTray.cjs");
const { answerThreadCli, createSharedDiscussions } = require("./sharedDiscussions.cjs");
const { answerBoardNotice, createBoardNoticeHost, readLocalMessageCommand } = require("./boardNoticeHost.cjs");
const { createSharedProjects } = require("./sharedProjects.cjs");
const { createCoreSettingsHost } = require("./coreSettings.cjs");
const { resolveCoreFeatureSwitches } = require("./coreFeatureSwitches.cjs");
const coreSwitches = resolveCoreFeatureSwitches(process.env);
const { createCoreBridgeHost } = require("./coreBridgeHost.cjs");
const { createBridgeLiveHost } = require("./bridgeLiveHost.cjs");
const { createStreamPortBridge } = require("./streamPortBridge.cjs");
const { registerPluginRegistryIpc } = require("./pluginRegistry.cjs");
const { dataHomeOf, prepareDataHome } = require("./dataHome.cjs");
const { createFileWatch } = require("./fileWatch.cjs");

const rootDir = path.resolve(__dirname, "..");
const devUrl = process.env.VITE_DEV_SERVER_URL || "http://localhost:1421";
const isDev =
  process.env.NODE_ENV === "development" ||
  (process.env.NODE_ENV !== "production" && !app?.isPackaged);
const iconDir = path.join(rootDir, isDev ? "public" : "dist");
const windowIconPath = path.join(
  iconDir,
  process.platform === "win32" ? "lens-icon.ico" : "lens-icon.png",
);
if (process.platform === "win32" && typeof app?.setAppUserModelId === "function") {
  app.setAppUserModelId("io.egregore.lens");
}
const maxBridgeLineChars = Number(process.env.LENS_ELECTRON_MAX_LINE_CHARS || 32_000_000);
const bridgeInvokeTimeoutMs = Number(
  process.env.LENS_ELECTRON_INVOKE_TIMEOUT_MS || 35_000,
);
const maxPendingBridgeInvokes = Number(
  process.env.LENS_ELECTRON_MAX_PENDING_INVOKES || 256,
);
const maxImageDataUrlBytes = Number(
  process.env.LENS_ELECTRON_IMAGE_DATA_URL_MAX_BYTES || 25_000_000,
);

function resolveLensDataHome() {
  return dataHomeOf(process.env).dir;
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
      onAnswersAgain: () => {
        for (const win of BrowserWindow.getAllWindows()) sendToWindow(win, "lens:bridge-answers");
      },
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
    const env = stripManagedGraphicsEnv({
      ...dataHomeOf(process.env).env,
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
      ...(coreBootToken ? { LENS_CORE_BOOT_TOKEN: coreBootToken } : {}),
    });
    const nexusDir = process.env.LENS_BUNDLED_NEXUS_DIR || path.join(path.dirname(rootDir), "nexus");
    const bin = path.join(nexusDir, "bin");
    if (fs.existsSync(path.join(bin, process.platform === "win32" ? "nexus.exe" : "nexus"))) {
      env.LENS_BUNDLED_NEXUS_DIR = nexusDir;
      env.PATH = [bin, env.PATH].filter(Boolean).join(path.delimiter);
    }
    if (usingBundledPython) {
      delete env.PYTHONHOME;
      delete env.VIRTUAL_ENV;
    }
    env.LENS_BRIDGE_LOG_MODE = logModeController.getMode();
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
          discussions.heard(null);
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
    // Windows has no SIGTERM: a kill there ends Python in the middle of a save. The end of its input asks it.
    const ask = process.platform === "win32" ? { ask: () => {} } : {};
    const drain = stopChildGracefully(child, { timeoutMs, ...ask }).finally(() => {
      if (this.drainingPromise === drain) {
        this.drainingPromise = null;
      }
    });
    this.drainingPromise = drain;
    return drain;
  }

  async invoke(command, args, readSignal, mobile = false) {
    if (this.desktopStartup) await this.desktopStartup;
    if (this.shuttingDown) {
      return Promise.reject(new Error("Python bridge is shutting down"));
    }
    this.start();
    const child = this.child;
    if (!child) {
      return Promise.reject(new Error("Python bridge is not running"));
    }
    const id = this.nextId++;
    const payload = JSON.stringify({ type: "invoke", id, command, args, mobile: mobile || undefined, cancellableRead: readSignal ? true : undefined });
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
      if (!this.pending.register(id, command, finish(resolve), finish(reject), { cancellableRead: Boolean(readSignal) })) return;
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
    if (message.type === "agentList") {
      const child = this.child;
      void nexusWindows.hostBinding().then(binding => objectMethods.Agent.list(binding))
        .then(answer => answer.state === "done" ? answer.value : null, () => null)
        .then(result => {
          if (this.child !== child || !child?.stdin.writable) return;
          const reply = { type: "agentListResult", id: message.id, ok: !!result, result };
          child.stdin.write(JSON.stringify(reply) + "\n", "utf8", () => {});
        });
      return;
    }
    if (message.type === "threadCli") {
      // Only the process that asked hears the answer, and nobody when it is gone.
      const child = this.child;
      void answerThreadCli(message, loadDiscussionsHost).then(answer => {
        if (this.child === child && child?.stdin.writable) child.stdin.write(`${JSON.stringify(answer)}\n`, "utf8", () => {});
      });
      return;
    }
    if (message.type === "boardNotice") {
      const child = this.child;
      void answerBoardNotice(message, boardNoticeHost).then(answer => {
        if (this.child === child && child?.stdin.writable) child.stdin.write(`${JSON.stringify(answer)}\n`, "utf8", () => {});
      });
      return;
    }
    if (message.type === "event") {
      discussions.heard({ channel: message.event, payload: message.payload });
      // The lanes that the main process asked for itself.
      if (message.event.startsWith("lanes:comments-")) return;
      if (message.event === "nexus:session-stream" && streamPortBridge.size() > 0) {
        streamPortBridge.forwardEvent(message.event, message.payload);
      }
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
const streamPortBridge = createStreamPortBridge({
  invoke: (cmd, args) => {
    if (bridge.shuttingDown || signalQuitRequested) {
      return Promise.reject(new Error("bridge_shutting_down"));
    }
    return bridge.invoke(cmd, args);
  },
});
ipcMain.on("lens:stream-port-attach", (event) => {
  if (event.senderFrame && event.sender.mainFrame && event.senderFrame !== event.sender.mainFrame) return;
  const win = BrowserWindow.fromWebContents(event.sender);
  if (win && !win.isDestroyed()) streamPortBridge.attach(win);
});
ipcMain.on("lens:stream-port-detach", (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (win) streamPortBridge.detach(win);
});
const commentFiles = createCommentFileService({
  root: path.join(resolveLensDataHome(), "comment-files"),
  fork: () => utilityProcess.fork(path.join(__dirname, "commentFileWorker.cjs"),
    [path.join(resolveLensDataHome(), "comment-files")], {
      serviceName: "Lens comment files",
      env: stripManagedGraphicsEnv(process.env),
    }),
  onState(id, state) {
    for (const win of BrowserWindow.getAllWindows()) sendToWindow(win, "lens:comment-files-state", { id, state });
  },
});
const loadDiscussionsHost = () => require("./sharedDiscussionsHost.bundle.cjs");
const invokePython = bridge.invoke.bind(bridge);
const { createLogModeController } = require("./logMode.cjs");
const { createLogSettingsHost } = require("./logSettingsHost.cjs");
const logModeController = createLogModeController({
  waitForSettings: true,
  version: typeof app.getVersion === "function" ? app.getVersion() : "0.0.0",
});
const logSettingsHost = createLogSettingsHost({
  nexusHome: () => nexusSupervisor.getStatus().nexusHome,
  load: loadDiscussionsHost,
  logModeController,
});
logModeController.subscribe((snap) => {
  for (const win of BrowserWindow.getAllWindows()) {
    sendToWindow(win, "lens:log-mode-changed", snap);
  }
  // Internal bridge control, never a renderer-invokable command.
  const input = bridge.child?.stdin;
  if (input?.writable && !bridge.shuttingDown) {
    input.write(JSON.stringify({ type: "logMode", mode: snap.mode }) + "\n");
  }
});
ipcMain.handle("lens:log-mode-get", () => logModeController.getState());

function appendMainLogEvents(entries) {
  const filtered = logModeController.filterEntries(entries);
  if (filtered.length === 0) return Promise.resolve({ inserted: 0 });
  const core = getCoreFilesAndLogs();
  if (core.logs && core.logs.handles("logs.append_nexus_events")) {
    return core.logs.invoke("logs.append_nexus_events", { entries: filtered });
  }
  return invokePython("logs.append_nexus_events", { entries: filtered });
}
const discussions = createSharedDiscussions({
  invoke: invokePython, load: loadDiscussionsHost,
  parts: {
    get nexusHome() { return nexusSupervisor.getStatus().nexusHome; },
    dataHome: resolveLensDataHome(),
    commentFiles,
    get boardManifest() { return require("../plugins/lens.action-board/lens-plugin.json"); },
    deliveryStatesEnabled: () => {
      const caps = bridgeLiveHost.getStatus?.()?.capabilities;
      return Array.isArray(caps) && caps.includes("delivery_states");
    },
  },
  warn(event) {
    void appendMainLogEvents([{ event, summary: event, level: "warn", component: "lens.electron" }]).catch(() => {});
  },
});
let themesHost;
/** Themes and snippets. Made when the first one is asked for. */
function themes() {
  themesHost ??= loadDiscussionsHost().createThemesHost({
    async openFolder(folder) { const refused = await shell.openPath(folder); if (refused) throw new Error(refused); },
    warn: (what) => void appendMainLogEvents([{ event: "lens.themes.left_out", summary: what.slice(0, 300), level: "warn", component: "lens.electron" }]).catch(() => {}),
  });
  return themesHost;
}
const isThemeCommand = (command) => typeof command === "string" && command.startsWith("themes.");
// Every window and the phone come through here.
bridge.invoke = (command, args, readSignal, mobile = false) => isThemeCommand(command)
  ? Promise.resolve().then(() => themes().invoke(command, args, "elsewhere")) : discussions.admit(command, () => invokePython(command, args, readSignal, mobile), args);
const shownTakeoverNotices = new Set();
const pendingTakeoverNotices = [];
const pendingOpenTargets = [];
const initialOpenTarget = parseOpenTargetFromArgv(process.argv);
if (initialOpenTarget && initialOpenTarget.target !== "focus") {
  pendingOpenTargets.push(initialOpenTarget);
}

function dispatchOpenTarget(target) {
  if (!target || target.target === "focus") return;
  const windows =
    typeof BrowserWindow.getAllWindows === "function"
      ? BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed?.())
      : [];
  const mainWin = windows.sort((a, b) => (a.id || 0) - (b.id || 0))[0];
  if (!mainWin || !mainWin.webContents || mainWin.webContents.isDestroyed?.()) {
    pendingOpenTargets.push(target);
    return;
  }
  sendToWindow(mainWin, "lens:event", { event: "lens.open_target", payload: target });
}
function emitTakeoverNotice(kind, notice) {
  if (typeof notice !== "string" || !notice.trim()) return;
  const key = `${kind}:${notice}`;
  if (shownTakeoverNotices.has(key)) return;
  shownTakeoverNotices.add(key);
  const payload = { kind, notice };
  const windows = BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed());
  if (windows.length === 0) {
    pendingTakeoverNotices.push(payload);
    return;
  }
  for (const win of windows) {
    sendToWindow(win, "lens:event", { event: "core.takeover_notice", payload });
  }
}
let coreBootToken = "";
const sharedProjects = createSharedProjects({
  load: loadDiscussionsHost,
  parts: {
    get nexusHome() { return nexusSupervisor.getStatus().nexusHome; },
    dataHome: resolveLensDataHome(),
    get bootToken() { return coreBootToken || null; },
    onTakeoverNotice: (notice) => emitTakeoverNotice("projects", notice),
  },
  warn(event) {
    void appendMainLogEvents([{ event, summary: event, level: "warn", component: "lens.electron" }]).catch(() => {});
  },
});
const coreSettings = createCoreSettingsHost({
  load: () => loadDiscussionsHost().localSettingsHost({
    nexusHome: nexusSupervisor.getStatus().nexusHome,
    dataHome: resolveLensDataHome(),
    bootToken: coreBootToken || null,
    onTakeoverNotice: (notice) => emitTakeoverNotice("settings", notice),
    warn(event) {
      void appendMainLogEvents([{ event, summary: event, level: "warn", component: "lens.electron" }]).catch(() => {});
    },
  }),
  warn(event) {
    void appendMainLogEvents([{ event, summary: event, level: "warn", component: "lens.electron" }]).catch(() => {});
  },
});

let objectMethods;
async function loadNexusObjects() {
  objectMethods ??= await import("@egregore/nexus-sdk/objects");
  return objectMethods;
}
const nexusWindows = require("./nexusPort.cjs").nexusWindows(async () => {
  const { Nexus } = await import("@egregore/nexus-sdk");
  await loadNexusObjects();
  const nexusHome = nexusSupervisor.getStatus().nexusHome;
  return Nexus.connect({ nexusHome, desktopProof: loadDiscussionsHost().sdkDesktopProof(nexusHome) });
}, () => objectMethods);
const readActiveNexusSource = () =>
  bridge.shuttingDown || signalQuitRequested
    ? Promise.resolve(null)
    : bridge.invoke("nexus.status", {}).catch(() => null);
const boardNoticeHost = createBoardNoticeHost({
  hostBinding: () => nexusWindows.hostBinding(),
  objects: loadNexusObjects,
  activeSource: readActiveNexusSource,
  commandStatus: (callId) => bridgeLiveHost.commandStatus(callId),
});
const LOCAL_MESSAGE_READ_COMMANDS = new Set([
  "nexus.dm_history",
  "nexus.dm_recency",
  "nexus.read_message",
  "nexus.search",
]);
ipcMain.handle("lens:nexus", nexusWindows.dispatch);
ipcMain.on("lens:nexus-retire", nexusWindows.revoke);
const bridgeLiveHost = createBridgeLiveHost({
  previousDismissals: (...args) =>
    require("./queueDismissals.cjs").previousDismissals(resolveLensDataHome(), ...args),
  windows: nexusWindows,
  onDeliveryReady(agentId) {
    const input = bridge.child?.stdin;
    if (input?.writable && !bridge.shuttingDown) {
      input.write(JSON.stringify({ type: "boardDeliveryReady", agentId }) + "\n", "utf8", () => {});
    }
  },
  load: loadDiscussionsHost,
  nexusHome: () => nexusSupervisor.getStatus().nexusHome,
  onDaemonConnected() {
    void logSettingsHost.syncFromDaemon();
  },
  onLogSettingsChanged(data) {
    logSettingsHost.handleChangedEvent(data);
  },
  warn(event) {
    void appendMainLogEvents([{ event, summary: event, level: "warn", component: "lens.electron" }]).catch(() => {});
  },
});

const pluginRegistryHost = createCoreBridgeHost({
  name: "plugins",
  load: loadDiscussionsHost,
  start: (bundle) =>
    bundle.localPluginRegistryHost({
      nexusHome: nexusSupervisor.getStatus().nexusHome,
      pluginsDir: path.join(rootDir, "plugins"),
      dataHome: resolveLensDataHome(),
      onTakeoverNotice: (notice) => emitTakeoverNotice("plugins", notice),
    }),
  warn(event) {
    void appendMainLogEvents([{ event, summary: event, level: "warn", component: "lens.electron" }]).catch(() => {});
  },
});
const nexusSupervisor = createNexusSupervisor({
  onGatewayUnavailable(reason) {
    const detail = {
      storage_refused: "Nexus refused the Gateway access to storage.",
      crash_loop: "The Gateway repeatedly stopped.",
      migrating: "The Gateway is still preparing its storage.",
      starting: "The Gateway is still starting.",
    }[reason] ?? "The Gateway is not responding.";
    void dialog.showMessageBox({
      type: "warning", title: "Egregore Lens", message: "Remote connections are unavailable",
      detail: detail + " You can keep chatting on this computer.", buttons: ["OK"],
    }).catch(() => {});
  },
  rootDir,
  logModeController,
  dataHome: resolveLensDataHome(),
  env: stripManagedGraphicsEnv(dataHomeOf(process.env).env),
  async confirmUpgradeWithActiveAgents({ workingAgents = [], unknownActivity = false }) {
    let message = "Update Nexus now?";
    let detail =
      "Lens could not confirm whether agents are still working in the running Nexus. Updating now restarts Nexus and may interrupt an active turn.";
    if (!unknownActivity && Array.isArray(workingAgents) && workingAgents.length > 0) {
      const names = workingAgents
        .slice(0, 3)
        .map((a) => (a && typeof a.name === "string" && a.name.trim() ? a.name.trim() : "agent"));
      const extra = workingAgents.length > 3 ? ` and ${workingAgents.length - 3} more` : "";
      const verb = workingAgents.length === 1 ? "is" : "are";
      message = "Agents are still working";
      detail = `${names.join(", ")}${extra} ${verb} working in an older Nexus. Updating now stops their current turn and restarts Nexus.`;
    }
    try {
      const { response } = await dialog.showMessageBox({
        type: "question",
        title: "Egregore Lens",
        message,
        detail,
        buttons: ["Keep current Nexus running", "Update Nexus now"],
        defaultId: 0,
        cancelId: 0,
      });
      return response === 1;
    } catch {
      return false;
    }
  },
  onStatusChange(status) {
    for (const win of BrowserWindow.getAllWindows()) {
      sendToWindow(win, "lens:nexus-status", status);
    }
    if (status && (status.state === "running" || status.state === "healthy" || status.ready === true)) {
      if (!bridge.desktopStartup && status.state === "healthy") {
        void loadDiscussionsHost().registerDesktop(status.nexusHome).catch(() => undefined);
      }
      if (coreSwitches.projects) void sharedProjects.retryPlugin?.();
      if (coreSwitches.settingsAndLook) void coreSettings.retryPlugin?.();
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
      if (!logModeController.shouldEmitEntry({ level: "info" })) return;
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
  onLocalhostChange: () => {
    for (const win of BrowserWindow.getAllWindows()) sendToWindow(win, "lens:event", { event: "lens:localhost-changed" });
  },
});
const downloadsFolder = () => app.getPath("downloads");
const browserGuestHost = createBrowserGuestHost({
  artifactRoots: {},
  downloadsFolder,
  electronSession: session,
});
// Lens serves mock-ups itself on a private session; installed once the app is ready.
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
// the packaged index.html otherwise. The terminal IPC pins the same entry (L1).
const lensAppEntry = isDev
  ? { devUrl }
  : { packagedEntry: path.join(rootDir, "dist", "index.html") };

function loadAppWindow(win, windowId = null) {
  const params = new URLSearchParams();
  if (legacyChat) params.set("legacyChat", "1");
  // a pop-out loads the same app entry and learns which window it is.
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
let restartingLens = false;
const deferQuit = createQuitGuard({
  platform: process.platform,
  getStatus: () => nexusSupervisor.getStatus(),
  query: (home, timeout) => require("./nexusRuntimeStore.cjs").queryDaemonWorkingAgents(home, timeout),
  dialog,
  quit: () => app.quit(),
  bypass: () => signalQuitRequested || restartingLens || quittingWorkbench,
});

/** One record for the structured log, while there is somebody to take it. */
function tellLogs(entry) {
  if (!logModeController.shouldEmitEntry(entry)) return;
  if (!bridge.child || bridge.shuttingDown) return;
  void bridge.invoke("logs.append_nexus_events", { entries: [entry] }).catch(() => {});
}
const logDeath = createDeathLog({ report: tellLogs });
function flushAllRendererStorage() {
  const sessions = new Set();
  if (session?.defaultSession) sessions.add(session.defaultSession);
  let openWindows = 0;
  for (const win of BrowserWindow.getAllWindows?.() ?? []) {
    if (!win.isDestroyed?.()) {
      openWindows += 1;
      if (win.webContents?.session) sessions.add(win.webContents.session);
    }
  }
  if (sessions.size === 0) return openWindows === 0;
  let ok = true;
  for (const target of sessions) {
    if (typeof target.flushStorageData !== "function") {
      ok = false;
      continue;
    }
    try {
      target.flushStorageData();
    } catch {
      ok = false;
    }
  }
  return ok;
}
const gpuCrashStore = createCrashMarkerStore(path.join(app.getPath("userData"), "lens-gpu-crashes.json"));
const graphicsController = createGraphicsController({
  stateStore: graphicsStateStore,
  startupResult: graphicsStartup,
  platform: process.platform,
  canSelfRestart,
  getGPUFeatureStatus: () => (typeof app.getGPUFeatureStatus === "function" ? app.getGPUFeatureStatus() : {}),
  getGPUInfo: (kind) => (typeof app.getGPUInfo === "function" ? app.getGPUInfo(kind) : Promise.resolve(null)),
  getAppMetrics: () => (typeof app.getAppMetrics === "function" ? app.getAppMetrics() : []),
  onStatusChange: (status) => {
    for (const win of BrowserWindow.getAllWindows()) {
      sendToWindow(win, "lens:graphics-status", status);
    }
  },
});
const appUpdater = createAppUpdater({
  currentVersion: typeof app.getVersion === "function" ? app.getVersion() : "0.0.0",
  userDataDir: app.getPath("userData"),
  nexusHome: nexusSupervisor.getStatus().nexusHome,
  platform: process.platform,
  arch: process.arch,
  isPackaged: Boolean(app?.isPackaged),
  execPath: process.execPath,
  env: process.env,
  flushStorage: flushAllRendererStorage,
  markClosing: () => {
    profile?.markClosing?.();
  },
  quitApp: () => {
    restartingLens = true;
    profile?.markClosing?.();
    app.quit();
  },
  onStatusChange: (status) => {
    for (const win of BrowserWindow.getAllWindows()) {
      sendToWindow(win, "lens:update-status", status);
    }
  },
});
const gpuRecovery = createGpuRecovery({
  log: logDeath,
  flushStorage: flushAllRendererStorage,
  canRelaunch: canSelfRestart,
  crashStore: gpuCrashStore,
  quitting: () => signalQuitRequested || quittingWorkbench || bridge.shuttingDown,
  relaunchApp: ({ disableGpu }) => {
    clearAppliedGraphicsEnv(process.env);
    const args = process.argv.slice(1).filter((arg) => arg !== "--disable-gpu");
    if (graphicsController.didRevertOnCrash()) {
      // Chosen card was reverted back to Automatic; give Automatic a clean hardware start.
      gpuCrashStore.save([]);
    } else if (disableGpu) {
      args.push("--disable-gpu");
    }
    profile?.markClosing?.();
    const execPath = resolvePersistentExecutablePath();
    restartingLens = true;
    app.relaunch(execPath ? { execPath, args } : { args });
    app.quit();
  },
});
watchHelpers(app, logDeath, {
  onGpuGone: (death) => {
    const crashRes = graphicsController.noteGpuCrash({
      reason: death?.reason,
      exitCode: death?.exitCode,
      recentCrashTimestamps: gpuCrashStore.load(),
    });
    if (crashRes.reverted) {
      const notice = graphicsController.getSyncSnapshot().fallbackNotice;
      tellLogs({
        event: "lens.graphics.fallback",
        summary: notice?.message || "Switched graphics card after startup GPU crashes",
        level: "warn",
        component: "lens.electron",
        outcome: "fallback",
        data: { reason: "startup_gpu_crash" },
      });
    }
    gpuRecovery.onGpuGone(death);
  },
});
/** The system's file window: until it closes, its Lens window gets no press and no key. */
async function whileFileWindowOpen(kind, ask) {
  const began = Date.now();
  const tell = (state, extra) => tellLogs({
    event: `lens.file_window.${state}`, summary: `The system's ${kind} window ${state}`,
    level: "info", component: "lens.electron", outcome: "ok", data: { kind, ...extra },
  });
  tell("opened");
  try {
    return await ask();
  } finally {
    tell("closed", { open_ms: Date.now() - began });
  }
}
const workbenchWindows = new WeakSet();
const mainWorkbenchWindows = new WeakSet();
// The first main window owns one opening for the lifetime of this process.
// A replacement renderer or window cannot acquire it again.
let openingWindow;
ipcMain.on("lens:take-opening", event => {
  const allowed = event.sender === openingWindow && event.senderFrame === event.sender.mainFrame;
  if (allowed) openingWindow = null;
  event.returnValue = allowed;
});

/** The one hardening every Lens workbench window gets: the main window and every pop-out
 * use exactly these preferences and this preload. */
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
 * (`windowId`). Both run through here, so a pop-out gets the same webPreferences,
 * preload, navigation, external-link, guest and permission guards, and the same
 * document tracking as the main window; it loads the same app entry (same CSP).
 */
async function createWindow({ windowId = null, bounds = null, onCreated } = {}) {
  const popout = Boolean(windowId);
  const main = popout ? null : require("./mainWindowPlacement.cjs").mainWindowPlacement(app, screen);
  const win = new BrowserWindow({
    title: "Egregore Lens",
    icon: windowIconPath,
    ...(main ? main.options : {
      width: bounds?.width || 980,
      height: bounds?.height || 720,
      ...(Number.isFinite(bounds?.x) && Number.isFinite(bounds?.y) ? { x: bounds.x, y: bounds.y } : {}),
      minWidth: 560,
      minHeight: 420,
    }),
    frame: false,
    backgroundColor: popout ? initialWindowBackgroundColor() : DARK_WINDOW_BG,
    webPreferences: workbenchWebPreferences(),
  });
  keepSystemMenuAway(win);

  workbenchWindows.add(win.webContents);
  if (!popout) {
    mainWorkbenchWindows.add(win.webContents);
  }
  win.webContents.once("did-finish-load", () => {
    while (pendingTakeoverNotices.length > 0) {
      const payload = pendingTakeoverNotices.shift();
      sendToWindow(win, "lens:event", { event: "core.takeover_notice", payload });
    }
    if (!popout) {
      while (pendingOpenTargets.length > 0) {
        const target = pendingOpenTargets.shift();
        sendToWindow(win, "lens:event", { event: "lens.open_target", payload: target });
      }
    }
  });
  if (!popout && openingWindow === undefined) {
    openingWindow = win.webContents;
    const expire = () => { openingWindow = null; };
    win.webContents.once("render-process-gone", expire);
    win.webContents.once("destroyed", expire);
  }
  const diagnostics = require("./rendererWatch.cjs").watchRenderer(win, bridge, {
    internal: isDev || process.env.NODE_ENV === "test",
    appEntry: lensAppEntry,
    getContents: () => webContents.getAllWebContents(),
    quitting: () => signalQuitRequested || quittingWorkbench,
    gpuRecovery,
  });
  gpuRecovery.registerWindow(win, {
    windowId: windowId || "main",
    hasUnsafeDraft: () => Boolean(diagnostics?.hasUnsafeDraft?.()),
    hasRestartVeto: () => Boolean(diagnostics?.hasRestartVeto?.()),
    reload: () => loadAppWindow(win, windowId),
  });
  // Before the app entry loads, so its commit is witnessed for terminal admission (L1).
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
    process.stdout.write(`[renderer:did-fail-load] ${code} ${desc} ${String(url).split(/[?#]/, 1)[0]}\n`);
  });
  const reloads = createReloadGuard();
  win.webContents.on("render-process-gone", (_e, details) => {
    const reason = (details && details.reason) || "unknown";
    const exitCode = details && typeof details.exitCode === "number" ? details.exitCode : null;
    const shouldIgnore =
      reason === "clean-exit" || bridge.shuttingDown || win.isDestroyed();
    const { allowed, attempt } = shouldIgnore ? { allowed: false, attempt: 0 } : reloads.next();
    const action = shouldIgnore ? "ignored" : allowed ? "auto_reload" : "reload_suppressed_crash_loop";
    const record = {
      reason,
      exitCode,
      windowId: windowId || "main",
      action,
      attempt,
      maxAttempts: reloads.max,
      windowMs: reloads.windowMs,
      renderer: diagnostics?.() ?? null,
    };
    process.stdout.write(`[renderer:gone] ${JSON.stringify(record)}\n`);
    tellLogs({
      event: "lens.renderer.process_gone",
      summary: `Renderer process gone (${reason}, exit=${exitCode}): ${action}`,
      level: action === "ignored" ? "info" : "error",
      component: "lens.electron",
      outcome: action === "auto_reload" ? "recovered" : action,
      data: record,
    });
    if (action === "auto_reload") {
      // Not from inside the event: its process is still being taken down.
      setImmediate(() => {
        if (win.isDestroyed() || bridge.shuttingDown || quittingWorkbench) return;
        Promise.resolve(loadAppWindow(win, windowId)).catch((err) => {
          process.stdout.write(
            `[renderer:gone-reload-failed] ${JSON.stringify({
              windowId: windowId || "main",
              reason,
              error: err && err.message ? err.message : String(err),
            })}\n`,
          );
        });
      });
    }
  });
  installRendererWatchdog(win, {
    windowId: windowId || "main",
    reportEvent: tellLogs,
  });
  // Web links that ask for a new window (Streamdown "Open link", _blank) open in the
  // system browser; the app never spawns a child window for them, and main-frame
  // navigations away from the pinned app entry are refused.
  installExternalLinkHandler(
    win,
    shell,
    (line) => process.stderr.write(`${line}\n`),
    undefined,
    { appEntry: lensAppEntry },
  );
  installBrowserGuestSecurity(win, session, {
    downloadsFolder,
    isKnownPartition: (partition) =>
      Boolean(mockups?.isPartition(partition)) || browserGuestHost.isKnownPartition(partition),
  });
  // a mock-up's own scripts may run (MOCKUP_SCRIPTS); they get no alert/confirm/prompt.
  win.webContents.on("will-attach-webview", (_event, webPreferences, params) => {
    if (mockups?.isPartition(params?.partition)) hardenMockupWebviewPreferences(webPreferences);
  });
  win.webContents.on("did-attach-webview", (_event, guest) => {
    watchPage(guest, {
      windowId: windowId || "main",
      part: guest.session === mockups?.partition ? "mock-up" : "site",
      log: logDeath,
      quitting: () => bridge.shuttingDown || quittingWorkbench,
    });
    mockups?.guardGuest(guest);
    if (guest.session === mockups?.partition) return;
    // A focused website consumes keystrokes outside the React window.
    installBrowserGuestShortcuts(win, guest);
  });

  if (popout) onCreated?.(win);
  else {
    main.attach(win);
    osWindows.attachMain(win);
  }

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

const WORKER_LOG_READ_COMMANDS = new Set([
  "logs.sources",
  "logs.search",
  "logs.facets",
  "logs.window",
]);
const WORKER_FILE_READ_COMMANDS = new Set([
  "workspace.read_workspace_tree",
  "workspace.read_workspace_file",
]);

let coreFilesAndLogs = null;
function getCoreFilesAndLogs() {
  if (coreFilesAndLogs) return coreFilesAndLogs;
  if (!coreSwitches.filesLogsSearch) {
    coreFilesAndLogs = { files: null, logs: null, ioWorker: null };
    return coreFilesAndLogs;
  }
  try {
    const hostBundle = require("./sharedDiscussionsHost.bundle.cjs");
    const { createCoreIoClient } = require("./coreIoClient.cjs");
    const dataHome = dataHomeOf(process.env).dir;
    const logsRoot = path.join(dataHome, "logs");
    const nexusHome = nexusSupervisor.getStatus().nexusHome;
    const ioWorker = createCoreIoClient({
      defaultCwd: process.cwd(),
      logsRoot,
      nexusHome,
    });
    const files = hostBundle.createCoreFilesService({
      defaultCwd: process.cwd(),
      encodeThumbnail(buf) {
        if (nativeImage && typeof nativeImage.createFromBuffer === "function") {
          const img = nativeImage.createFromBuffer(buf);
          if (!img.isEmpty()) {
            const size = img.getSize();
            const maxDim = Math.max(size.width, size.height);
            const resized = maxDim > 256
              ? (size.width >= size.height ? img.resize({ width: 256 }) : img.resize({ height: 256 }))
              : img;
            return resized.toDataURL();
          }
        }
        return `data:image/png;base64,${buf.toString("base64")}`;
      },
    });
    const logs = hostBundle.createCoreLogsService({
      logsRoot,
      nexusHome,
    });
    coreFilesAndLogs = { files, logs, ioWorker };
  } catch (err) {
    console.warn("Core files/logs host unavailable:", err instanceof Error ? err.message : String(err));
    coreFilesAndLogs = { files: null, logs: null, ioWorker: null };
  }
  return coreFilesAndLogs;
}

const NEEDS_YOU_COMMANDS = new Set([
  "projects.needs_you_list",
  "projects.needs_you_request",
  "projects.needs_you_resolve",
  "projects.needs_you_clear_for_reply",
]);

let needsYouHostPromise = null;
let needsYouFallbackWarned = false;
function getNeedsYouHost() {
  if (!coreSwitches.needsYou) {
    return Promise.reject(new Error("Core Needs you switch is off in this build."));
  }
  if (needsYouHostPromise) return needsYouHostPromise;
  const nexusHome = nexusSupervisor.getStatus().nexusHome;
  const dataHome = dataHomeOf(process.env).dir;
  needsYouHostPromise = (async () => {
    const hostBundle = require("./sharedDiscussionsHost.bundle.cjs");
    const service = await hostBundle.localNeedsYouHost({
      nexusHome,
      dataHome,
      onTakeoverNotice: (notice) => emitTakeoverNotice("needs_you", notice),
    });
    service.subscribe((ev) => {
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed()) {
          win.webContents.send("lens:needs-you-changed", ev);
        }
      }
    });
    if (typeof hostBundle.wireNeedsYouPushForwarder === "function") {
      hostBundle.wireNeedsYouPushForwarder(service, (payload) => {
        if (!bridge.shuttingDown && !signalQuitRequested) {
          return bridge.invoke("projects.needs_you_push_deliver", payload);
        }
      });
    }
    return service;
  })().catch((err) => {
    needsYouHostPromise = null;
    throw err;
  });
  return needsYouHostPromise;
}

function isLocalNexusGatewayUrl(rawUrl) {
  if (typeof rawUrl !== "string") return true;
  const clean = rawUrl.trim();
  if (!clean || clean === "bridge://local") return true;
  try {
    const parsed = new URL(clean);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

function normalizeScriptIdentityForUi(row) {
  const out = {
    agentId: row.agentId,
    name: row.name,
    owner: row.owner,
    state: row.state,
    fingerprint: row.fingerprint ? { path: row.fingerprint.path, sha256: row.fingerprint.sha256 } : null,
    lastSeenAt: row.lastSeenAt,
    createdAt: row.createdAt,
  };
  if (Array.isArray(row.activity)) {
    out.activity = row.activity.map((entry) => {
      const from =
        entry.event === "fingerprint_changed" && entry.from && typeof entry.from === "object"
          ? { path: entry.from.path, sha256: entry.from.sha256 }
          : undefined;
      return from ? { event: entry.event, at: entry.at, from } : { event: entry.event, at: entry.at };
    });
  }
  return out;
}

let storageService;
function getStorageService() {
  storageService ??= require("./sharedDiscussionsHost.bundle.cjs").createStorageService({
    data: resolveLensDataHome(),
    userData: app.getPath("userData"),
    plugins: path.join(rootDir, "plugins"),
    runtime: require("./nexusRuntimeStore.cjs").resolveRuntimeRoot(),
  });
  return storageService;
}
function readNexusStorage(event) {
  return async () => {
    const { Storage } = await loadNexusObjects();
    if (!Storage?.list) return { entries: [], unsupported: true };
    const answer = await nexusWindows.readLocal(event, binding => Storage.list(binding));
    if (answer.state === "refused" && /method not found|unknown method/i.test(answer.reason)) {
      return { entries: [], unsupported: true };
    }
    if (answer.state !== "done") throw new Error("Storage unavailable");
    return answer.value;
  };
}
ipcMain.handle("lens:invoke", (event, command, args) => {
  if (command === "storage.read") {
    return answerInvoke(async () => {
      assertWorkbenchMainFrame(event, "read storage");
      return getStorageService().read(readNexusStorage(event), args?.refresh === true);
    }, command, {}, bridge.pending.timeoutMs);
  }
  if (command === "storage.clearCache") {
    return answerInvoke(async () => {
      assertWorkbenchMainFrame(event, "clear storage cache");
      const defaultSession = session.defaultSession;
      return getStorageService().clearCache(args?.key, readNexusStorage(event), {
        getSessionStoragePath: () =>
          typeof defaultSession.getStoragePath === "function" ? defaultSession.getStoragePath() : null,
        clearHttpCache: () => defaultSession.clearCache(),
        clearCodeCache: () => defaultSession.clearCodeCaches({}),
      });
    }, command, {}, bridge.pending.timeoutMs);
  }
  if (typeof command === "string" && LOCAL_MESSAGE_READ_COMMANDS.has(command)) {
    const payload = args && typeof args === "object" && !Array.isArray(args) ? args : {};
    return answerInvoke(
      async () => {
        assertWorkbenchMainFrame(event, "read local Nexus messages");
        const local = await readLocalMessageCommand(
          command,
          payload,
          (read) => nexusWindows.readLocal(event, read),
          loadNexusObjects,
          readActiveNexusSource,
        );
        if (local.handled) return local.value;
        return bridge.invoke(command, args);
      },
      command,
      payload,
      bridge.pending.timeoutMs,
    );
  }
  if (command === "nexus.logs_settings_get") {
    return answerInvoke(
      () => logSettingsHost.get(),
      command,
      args,
      bridge.pending.timeoutMs,
    );
  }
  if (command === "nexus.logs_settings_set") {
    const payload = args && typeof args === "object" && !Array.isArray(args) ? args : {};
    const hasMode = typeof payload.mode === "string";
    const parsed = hasMode ? payload.mode : null;
    const reqBody = {};
    if (hasMode) {
      if (parsed !== "errors" && parsed !== "everything" && parsed !== "default") {
        return answerInvoke(
          () => Promise.reject(new Error(`Invalid log mode: ${payload.mode}`)),
          command,
          args,
          bridge.pending.timeoutMs,
        );
      }
      reqBody.mode = parsed;
    }
    if (typeof payload.archiveEnabled === "boolean") reqBody.archiveEnabled = payload.archiveEnabled;
    if (typeof payload.archiveRetentionDays === "number") reqBody.archiveRetentionDays = payload.archiveRetentionDays;
    if (typeof payload.archiveMaxSizeBytes === "number") reqBody.archiveMaxSizeBytes = payload.archiveMaxSizeBytes;
    return answerInvoke(
      async () => {
        assertWorkbenchMainFrame(event, "update log verbosity setting");
        return logSettingsHost.set(reqBody);
      },
      command,
      args,
      bridge.pending.timeoutMs,
    );
  }
  if (command === "nexus.logs_archive_run") {
    return answerInvoke(
      async () => {
        assertWorkbenchMainFrame(event, "run log archive");
        return logSettingsHost.runArchive();
      },
      command,
      args,
      bridge.pending.timeoutMs,
    );
  }
  if (command === "logs.append_nexus_events") {
    const payload = args && typeof args === "object" && !Array.isArray(args) ? args : {};
    const entries = Array.isArray(payload.entries) ? payload.entries : [];
    const filtered = logModeController.filterEntries(entries);
    if (filtered.length === 0) {
      return answerInvoke(
        () => Promise.resolve({ inserted: 0 }),
        command,
        { entries: [] },
        bridge.pending.timeoutMs,
      );
    }
    return answerInvoke(
      () => appendMainLogEvents(filtered),
      command,
      { ...payload, entries: filtered },
      bridge.pending.timeoutMs,
    );
  }
  if (command === "nexus.observe_release_client") {
    return answerInvoke(
      () => Promise.reject(new Error("Observer client release is host-managed.")),
      command,
      args,
      bridge.pending.timeoutMs,
    );
  }
  if (isThemeCommand(command)) {
    const from = workbenchWindows.has(event.sender) && event.senderFrame === event.sender.mainFrame ? "window" : "elsewhere";
    return answerInvoke(async () => themes().invoke(command, args, from), command, args, bridge.pending.timeoutMs);
  }
  if (command === "nexus.operator_profile_get") {
    const payload = args && typeof args === "object" && !Array.isArray(args) ? args : {};
    const rawExpectedUrl =
      typeof payload.expectedGatewayUrl === "string"
        ? payload.expectedGatewayUrl
        : typeof payload.expected_gateway_url === "string"
          ? payload.expected_gateway_url
          : "";
    const expectedUrl = rawExpectedUrl.trim();
    if (isLocalNexusGatewayUrl(expectedUrl)) {
      return answerInvoke(
        async () => {
          assertWorkbenchMainFrame(event, "read local operator profile");
          const answer = await nexusWindows.readLocal(event, (binding) =>
            objectMethods.Me.read(binding),
          );
          if (answer.state !== "done") {
            throw new Error(
              answer.state === "refused" && answer.reason
                ? answer.reason
                : "Local Nexus could not read operator profile.",
            );
          }
          const profile = answer.value;
          return {
            id: profile.ownerId,
            internalName: profile.name,
            displayName: profile.displayName,
            name: profile.displayName ?? profile.name,
            avatar: profile.avatar,
            email: profile.email ?? "",
            shareEmailWithPeers: profile.shareEmailWithPeers,
            emailSupported: profile.emailSupported,
            revision: profile.revision,
            source: expectedUrl || "bridge://local",
          };
        },
        command,
        payload,
        bridge.pending.timeoutMs,
      );
    }
  }
  if (command === "nexus.system_identities_list") {
    const payload = args && typeof args === "object" && !Array.isArray(args) ? args : {};
    const rawExpectedUrl =
      typeof payload.expectedGatewayUrl === "string"
        ? payload.expectedGatewayUrl
        : typeof payload.expected_gateway_url === "string"
          ? payload.expected_gateway_url
          : "";
    const expectedUrl = rawExpectedUrl.trim();
    return answerInvoke(
      async () => {
        assertWorkbenchMainFrame(event, "list local script identities");
        if (expectedUrl && !isLocalNexusGatewayUrl(expectedUrl)) {
          return { available: false };
        }
        const answer = await nexusWindows.readLocal(event, (binding) =>
          objectMethods.ScriptIdentity.list(binding),
        );
        if (answer.state === "done") {
          return {
            available: true,
            identities: answer.value.map(normalizeScriptIdentityForUi),
          };
        }
        if (answer.state === "refused") {
          return { available: false };
        }
        throw new Error("Local Nexus could not read script identities.");
      },
      command,
      payload,
      bridge.pending.timeoutMs,
    );
  }
  if (command === "nexus.system_identity_show") {
    const payload = args && typeof args === "object" && !Array.isArray(args) ? args : {};
    const rawExpectedUrl =
      typeof payload.expectedGatewayUrl === "string"
        ? payload.expectedGatewayUrl
        : typeof payload.expected_gateway_url === "string"
          ? payload.expected_gateway_url
          : "";
    const expectedUrl = rawExpectedUrl.trim();
    return answerInvoke(
      async () => {
        assertWorkbenchMainFrame(event, "read local script identity");
        if (expectedUrl && !isLocalNexusGatewayUrl(expectedUrl)) {
          return { available: false };
        }
        const name = typeof payload.name === "string" ? payload.name.trim() : "";
        if (!name) {
          throw new Error("Missing script identity name.");
        }
        const answer = await nexusWindows.readLocal(event, (binding) =>
          new objectMethods.ScriptIdentity(binding, { name, agentId: null }).show(),
        );
        if (answer.state === "done") {
          return {
            available: true,
            identity: normalizeScriptIdentityForUi(answer.value),
          };
        }
        if (answer.state === "refused") {
          return { available: false };
        }
        throw new Error("Local Nexus could not read script identity.");
      },
      command,
      payload,
      bridge.pending.timeoutMs,
    );
  }
  if (typeof command === "string" && (command.startsWith("workspace.") || command.startsWith("logs."))) {
    const core = getCoreFilesAndLogs();
    const payload = args && typeof args === "object" && !Array.isArray(args) ? args : {};
    if (core.ioWorker && WORKER_FILE_READ_COMMANDS.has(command)) {
      return answerInvoke(
        () => core.ioWorker.runFileRead(command, payload),
        command,
        payload,
        bridge.pending.timeoutMs,
      );
    }
    if (core.files && core.files.handles(command)) {
      return answerInvoke(
        () => core.files.invoke(command, payload),
        command,
        payload,
        bridge.pending.timeoutMs,
      );
    }
    if (core.ioWorker && WORKER_LOG_READ_COMMANDS.has(command)) {
      return answerInvoke(
        () => core.ioWorker.runLogQuery(command, payload),
        command,
        payload,
        bridge.pending.timeoutMs,
      );
    }
    if (core.logs && core.logs.handles(command)) {
      return answerInvoke(
        () => core.logs.invoke(command, payload),
        command,
        payload,
        bridge.pending.timeoutMs,
      );
    }
  }
  if (command === "search.text" && coreSwitches.filesLogsSearch) {
    const payload = args && typeof args === "object" && !Array.isArray(args) ? args : {};
    const core = getCoreFilesAndLogs();
    if (core.ioWorker && typeof core.ioWorker.runSearch === "function") {
      return answerInvoke(
        () => core.ioWorker.runSearch(command, payload),
        command,
        payload,
        bridge.pending.timeoutMs,
      );
    }
    return answerInvoke(
      async () => {
        const hostBundle = require("./sharedDiscussionsHost.bundle.cjs");
        return hostBundle.searchWorkspaceText(payload);
      },
      command,
      payload,
      bridge.pending.timeoutMs,
    );
  }
  if (NEEDS_YOU_COMMANDS.has(command)) {
    const payload = args && typeof args === "object" && !Array.isArray(args) ? args : {};
    return answerInvoke(
      async () => {
        let service = null;
        try {
          service = await getNeedsYouHost();
        } catch (err) {
          if (!needsYouFallbackWarned) {
            needsYouFallbackWarned = true;
            console.warn(
              "Needs you is using the previous store because the Lens bridge is unavailable:",
              err instanceof Error ? err.message : String(err),
            );
          }
          return bridge.invoke(command, args);
        }
        if (command === "projects.needs_you_list") return service.list(payload);
        if (command === "projects.needs_you_request") return service.request(payload);
        if (command === "projects.needs_you_resolve") return service.resolve(payload);
        if (command === "projects.needs_you_clear_for_reply") return service.clearForReply(payload);
        throw new Error(`Unhandled needs_you command: ${command}`);
      },
      command,
      payload,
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
  if (command === "close") {
    osWindows.noteWindowCommandClose(event.sender);
    win.close();
  }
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

/** One stored version of a mock-up, from the reviews that count now. */
async function storedMockup(file, review) {
  if (await discussions.on()) return readSharedMockupVersion(file, await discussions.reviewOf(file, review), discussions.reviewContent);
  return readMockupVersion(file, review, (command, args) => bridge.invoke(command, args), resolveLensDataHome());
}

// register a mock-up with Lens's own host and get the address its <webview> loads. The
// address never leaves the pane; the person sees the file and its ticket.
ipcMain.handle("lens:mockup-open", async (event, input) => {
  assertWorkbenchMainFrame(event, "open a mock-up");
  if (!mockups) throw new Error("Mock-ups are not ready yet.");
  const projectRoots = artifactServers.listRoots("project").map((entry) => entry.root);
  const resolved = await resolveMockupRoot(input?.filePath, projectRoots);
  if (!resolved) throw new Error("This file can't be shown as a mock-up.");
  const sender = event.sender;
  const html = input?.review === undefined ? input?.html : await storedMockup(resolved.file, input.review);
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

// arm a mock-up guest this window hosts. Reports come back as lens:mockup-report
// {webContentsId, type: "size", width, height} and, while picking, {..., type: "pick", key, label, quote, rect}.
ipcMain.handle("lens:mockup-pick", (event, input) => {
  assertWorkbenchMainFrame(event, "pick in a mock-up");
  const guest = webContents.fromId(Number(input?.webContentsId));
  if (!guest || guest.isDestroyed() || guest.hostWebContents !== event.sender || guest.session !== mockups?.partition) {
    throw new Error("That view is not a mock-up in this window.");
  }
  const sender = event.sender;
  const file = () => mockups?.host.fileOf(new URL(guest.getURL()).pathname.split("/")[1], sender.id) ?? null;
  const arm = () => mockupPicking.set(guest, input?.picking === true, (report) => {
    if (report.type === "choice") {
      const shown = file();
      const again = () => { if (!guest.isDestroyed()) void arm(); };
      // Not saved, or something else was chosen in another window meanwhile: the page shows what is saved.
      if (shown) saveChoice(shown, report).then((saved) => {
        if (saved[report.question] !== (report.chosen ? report.choice : undefined)) again();
      }, (error) => {
        console.warn("[lens:mockups] a choice was not saved:", error?.code ?? error?.message);
        again();
      });
      return;
    }
    if (!sender.isDestroyed()) sender.send("lens:mockup-report", { webContentsId: guest.id, ...report });
  }, input?.targets, input?.focusKey, input?.texts, input?.edit, input?.theme, async () => {
    const shown = file();
    return shown ? readChoices(shown) : {};
  });
  return arm();
});

ipcMain.handle("lens:mockup-close", (event, token) => {
  assertWorkbenchMainFrame(event, "close a mock-up");
  if (typeof token === "string") mockups?.host.close(token, event.sender.id);
});

// tell a window when a file it shows changes on the disk.
const fileWatch = createFileWatch({
  tell: (owner, file) => {
    const target = webContents.fromId(owner);
    if (target && !target.isDestroyed()) target.send("lens:event", { event: "lens:file-changed", payload: { path: file } });
  },
});
const fileWatchOwners = new Set();
ipcMain.on("lens:file-watch", (event, file, on) => {
  // Nobody waits for an answer, and a window that closes still says what it no longer shows: no error here.
  if (!workbenchWindows.has(event.sender) || event.senderFrame !== event.sender.mainFrame) return;
  const sender = event.sender;
  const owner = sender.id;
  if (!on) { fileWatch.remove(owner, file); return; }
  fileWatch.add(owner, file);
  if (fileWatchOwners.has(owner)) return;
  fileWatchOwners.add(owner);
  // A window that loads again starts without a word of what it showed before.
  sender.on("did-navigate", () => fileWatch.removeOwner(owner));
  sender.once("destroyed", () => {
    fileWatchOwners.delete(owner);
    fileWatch.removeOwner(owner);
  });
});

// keep Electron window background aligned with resolved Lens Appearance.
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

ipcMain.handle("lens:graphics-get-status", async (event) => {
  assertWorkbenchMainFrame(event, "read graphics card status");
  return graphicsController.getStatus();
});

ipcMain.handle("lens:graphics-set-card", async (event, cardId) => {
  assertWorkbenchMainFrame(event, "choose graphics card");
  return handleGraphicsSetCard(graphicsController, cardId);
});

ipcMain.handle("lens:graphics-painted", async (event, info) => {
  assertWorkbenchMainFrame(event, "confirm graphics first paint");
  if (!mainWorkbenchWindows.has(event.sender)) return false;
  const renderer =
    info && typeof info === "object" && typeof info.renderer === "string"
      ? info.renderer.trim().slice(0, 512)
      : null;
  const verifyRes = await handleGraphicsPainted(graphicsController, { renderer, tellLogs });
  const confirmedUpdate = appUpdater.confirmUpdateStartup();
  if (confirmedUpdate) {
    tellLogs({
      event: confirmedUpdate.kind === "updated" ? "lens.update.completed" : "lens.update.failed",
      summary: confirmedUpdate.message,
      level: confirmedUpdate.kind === "updated" ? "info" : "warn",
      component: "lens.electron",
      outcome: confirmedUpdate.kind,
      data: confirmedUpdate,
    });
  }
  return !verifyRes.reverted;
});

ipcMain.handle("lens:graphics-ack-fallback", async (event) => {
  assertWorkbenchMainFrame(event, "acknowledge graphics fallback notice");
  return graphicsController.acknowledgeFallbackNotice();
});

ipcMain.handle("lens:update-get-status", async (event) => {
  assertWorkbenchMainFrame(event, "read app update status");
  return appUpdater.getStatus();
});

ipcMain.handle("lens:update-check", async (event) => {
  assertWorkbenchMainFrame(event, "check for app updates");
  return appUpdater.checkForUpdates();
});

ipcMain.handle("lens:update-download", async (event) => {
  assertWorkbenchMainFrame(event, "download app update");
  return appUpdater.downloadAndVerifyUpdate();
});

ipcMain.handle("lens:update-install", async (event, options) => {
  assertWorkbenchMainFrame(event, "install app update");
  return appUpdater.installReadyUpdate({ force: options?.force === true });
});

ipcMain.handle("lens:update-dismiss-outcome", async (event) => {
  assertWorkbenchMainFrame(event, "dismiss app update outcome");
  return appUpdater.dismissOutcome();
});

ipcMain.handle("lens:restart-app", async (event) => {
  assertWorkbenchMainFrame(event, "restart Lens");
  flushAllRendererStorage();
  clearAppliedGraphicsEnv(process.env);
  if (canSelfRestart) {
    const args = process.argv.slice(1).filter((arg) => arg !== "--disable-gpu");
    profile?.markClosing?.();
    const execPath = resolvePersistentExecutablePath();
    restartingLens = true;
    app.relaunch(execPath ? { execPath, args } : { args });
  }
  app.quit();
  return true;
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
// is the pinned Lens app entry (L1); createWindow tracks each window before loading it.
const terminalIpc = createTerminalIpc({
  isWorkbench: (contents) => workbenchWindows.has(contents),
  appEntry: lensAppEntry,
});
terminalIpc.install(ipcMain);

// pop-outs are real OS windows; tabs (and a terminal tab's PTY) move between
// them. The pop-out list (ids, bounds, mirrored layouts) lives beside Chromium's own
// state in userData; an older build never reads it.
function popoutStorePath() {
  return path.join(app.getPath("userData"), "lens-windows.json");
}
const osWindows = createWorkbenchWindows({
  deferQuit,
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
  log: logDeath,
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

ipcMain.handle("lens:browser-typed-address", (event, input) => {
  const guest = Number.isInteger(input?.guestId) ? webContents.fromId(input.guestId) : null;
  const known = !guest && input?.guestId === undefined && browserGuestHost.isKnownPartition(input?.partition);
  if (!guest && !known) return false;
  return noteTypedAddress(event.sender, { url: input.url, guest, guestSession: known ? session.fromPartition(input.partition) : null });
});

ipcMain.handle("lens:browser-dispose-guest", (_event, input) => {
  detachBrowserGuestDestroyListener(browserGuestKey(input?.identity, input?.surfaceId));
  browserGuestHost.dispose(input?.identity, input?.surfaceId);
});

ipcMain.handle("lens:write-image-attachment", async (_event, input) => {
  // Persist chat image attachments in durable LENS_DATA_HOME/attachments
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
  if (bridge.child && !bridge.shuttingDown && logModeController.shouldEmitEntry({ level: "info" })) {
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

ipcMain.on("lens:comment-files-limits", (event) => { event.returnValue = commentFiles.limits; });
ipcMain.handle("lens:comment-files", (event, operation, args) => {
  assertWorkbenchMainFrame(event, "store a file of a comment");
  return commentFiles.fromWindow(operation, args);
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
  if (bridge.child && !bridge.shuttingDown && logModeController.shouldEmitEntry({ level: "info" })) {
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
  await openExternalWebUrl(url, browserOpener(shell));
  return { ok: true };
});

ipcMain.handle("lens:open-path", async (_event, filePath) => {
  return openExternalPath(filePath, shell);
});

ipcMain.handle("lens:pick-folder-path", async (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const result = await whileFileWindowOpen("folder", () => dialog.showOpenDialog(win ?? undefined, {
    title: "Choose folder",
    properties: ["openDirectory", "createDirectory"],
  }));
  if (result.canceled || result.filePaths.length === 0) return null;
  return result.filePaths[0] || null;
});

ipcMain.handle("lens:pick-file-path", async (event) => {
  const stillTrusted = terminalIpc.captureTrustedDocument(event);
  if (!stillTrusted) throw new Error("Only the Lens workbench can open the file chooser.");
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win || win.isDestroyed()) return null;
  const result = await whileFileWindowOpen("file", () => dialog.showOpenDialog(win, {
    title: "Open file",
    properties: ["openFile"],
  }));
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
    const result = await whileFileWindowOpen("new file", () => dialog.showSaveDialog(win, {
      title: "New file",
      buttonLabel: "Create file",
      defaultPath: path.join(directory || os.homedir(), "untitled.txt"),
    }));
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
  const result = await whileFileWindowOpen("image", () => dialog.showOpenDialog(win ?? undefined, {
    title: "Choose image",
    properties: ["openFile"],
    filters: [
      {
        name: "Images",
        extensions: ["png", "jpg", "jpeg", "webp", "gif", "bmp", "avif"],
      },
    ],
  }));
  if (result.canceled || result.filePaths.length === 0) return null;
  return result.filePaths[0] || null;
});

ipcMain.handle("lens:export-slides-pdf", async (event, input) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  return exportSlidesPdf(input || {}, win ?? undefined);
});

require("./vendorView.cjs").registerVendorView({
  ipcMain, BrowserWindow, WebContentsView: require("electron").WebContentsView, session,
  assertTrusted: event => assertWorkbenchMainFrame(event, "use a vendor page"),
});

const supportsFirstPrograms = process.platform === "linux" || process.platform === "win32";
let programPresence = supportsFirstPrograms
  ? require("./firstPrograms.cjs").firstPrograms().catch(() => null) : null;
ipcMain.handle("lens:first-programs", event => {
  assertWorkbenchMainFrame(event, "read local program availability");
  const first = programPresence;
  programPresence = null;
  return first ?? (supportsFirstPrograms ? require("./firstPrograms.cjs").firstPrograms() : null);
});

discussions.connect(ipcMain, event => assertWorkbenchMainFrame(event, "read discussions"));
bridgeLiveHost.onStatusChange?.(() => discussions.notifyCapabilities?.());
bridgeLiveHost.connect(ipcMain, event => assertWorkbenchMainFrame(event, "read bridge live"));
// Always connected: the window asks whether they are on while it loads and waits for the answer.
// Without one it stays frozen, also when the switch is off.
sharedProjects.connect(ipcMain, event => assertWorkbenchMainFrame(event, "read projects"));
coreSettings.connect(ipcMain, event => assertWorkbenchMainFrame(event, "read settings"));
ipcMain.on("lens:plugins-on", (event) => {
  event.returnValue = Boolean(coreSwitches.pluginRegistry);
});
// Single synchronous boot handshake for electron/preload.cjs so renderer startup
// pays one IPC roundtrip instead of seven sequential sendSync stalls.
ipcMain.on("lens:preload-boot", async (event) => {
  const isMainFrame = event.senderFrame === event.sender.mainFrame;
  if (!isMainFrame) {
    event.returnValue = {
      discussionOperations: null,
      deliveryStates: false,
      projectOperations: null,
      coreSettingsOperations: null,
      pluginRegistryEnabled: false,
      commentFilesLimits: null,
      initialAppLoad: false,
      localShells: false,
    };
    return;
  }
  const initialAppLoad = event.sender === openingWindow;
  if (initialAppLoad) openingWindow = null;
  let isWorkbench = false;
  try {
    assertWorkbenchMainFrame(event, "read preload boot");
    isWorkbench = true;
  } catch {
    isWorkbench = false;
  }
  const discussionOperations = isWorkbench ? await discussions.operationsWhenReady() : null;
  const deliveryStates = isWorkbench && Array.isArray(discussionOperations)
    ? await discussions.deliveryStatesWhenReady()
    : false;
  event.returnValue = {
    discussionOperations,
    deliveryStates,
    projectOperations: isWorkbench ? sharedProjects.currentOperations() : null,
    coreSettingsOperations: isWorkbench ? coreSettings.currentOperations() : null,
    pluginRegistryEnabled: Boolean(coreSwitches.pluginRegistry),
    commentFilesLimits: Array.isArray(discussionOperations) ? commentFiles.limits : null,
    initialAppLoad,
    localShells: Boolean(terminalIpc.localShellsSupported()),
  };
});

if (coreSwitches.pluginRegistry) {
  registerPluginRegistryIpc({
    ipcMain,
    getService: pluginRegistryHost.getService,
    broadcast(channel, payload) {
      for (const win of BrowserWindow.getAllWindows()) {
        sendToWindow(win, channel, payload);
      }
    },
  });
}

ipcMain.handle("lens:nexus-status", (event) => {
  assertWorkbenchMainFrame(event, "read Nexus supervisor status");
  return nexusSupervisor.getStatus();
});

ipcMain.handle("lens:nexus-health", async (event) => {
  assertWorkbenchMainFrame(event, "check Nexus supervisor health");
  return nexusSupervisor.checkHealth();
});

ipcMain.handle("lens:nexus-use-bundled", async event => {
  assertWorkbenchMainFrame(event, "switch Nexus");
  const parent = BrowserWindow.fromWebContents(event.sender);
  if (!parent || parent.isDestroyed()) return "cancelled";
  return nexusSupervisor.useBundledNexus(async count => {
    if (parent.isDestroyed()) return false;
    const { response } = await dialog.showMessageBox(parent, {
      type: "warning", buttons: ["Cancel", "Use Lens' Nexus"], defaultId: 0, cancelId: 0,
      message: "Switch to the Nexus included with Lens?",
      detail: `${count} ${count === 1 ? "agent is" : "agents are"} running on this computer. Switching stops the older Nexus and may interrupt work. Lens will use the same data folder and keep your agents and chats.`,
    });
    return response === 1 && !parent.isDestroyed() && event.senderFrame === event.sender.mainFrame;
  });
});

ipcMain.handle("lens:nexus-restart", async (event, input) => {
  assertWorkbenchMainFrame(event, "restart supervised Nexus");
  const reason =
    typeof input?.reason === "string" && input.reason.trim()
      ? input.reason.trim().slice(0, 120)
      : "renderer_restart";
  return nexusSupervisor.restart({ reason });
});

ipcMain.handle("lens:nexus-stop", async (event) => {
  assertWorkbenchMainFrame(event, "stop Nexus service");
  return nexusSupervisor.stopService();
});

ipcMain.handle("lens:app-quit", (event) => {
  assertWorkbenchMainFrame(event, "quit Lens");
  app.quit();
  return true;
});

const { terminalUpdateMode, terminalUpdater } = require("./terminalUpdate.cjs");
const requestUpdate = terminalUpdater(appUpdater, dialog);
const updateMode = argv => profile && process.platform === "win32" && terminalUpdateMode(argv);
let checkingOnly = false;
function startFromTerminal() {
  const mode = updateMode(process.argv);
  if (mode === "check") {
    // A check from a closed desktop must not start a bridge or a daemon.
    checkingOnly = true;
    void requestUpdate(mode).finally(() => { if (checkingOnly) app.exit(0); });
    return;
  }
  startLens();
  if (mode) void requestUpdate(mode);
}

app.whenReady().then(() => {
  if (place === "closing") return startWhenAlone({ app, profile, dialog, start: startFromTerminal });
  if (place !== "open") startFromTerminal();
});

function startLens() {
  const readyAt = Date.now();
  const updateOutcome = appUpdater.reconcilePendingUpdateOnStartup();
  if (updateOutcome) {
    tellLogs({
      event: updateOutcome.kind === "updated" ? "lens.update.completed" : "lens.update.failed",
      summary: updateOutcome.message,
      level: updateOutcome.kind === "updated" ? "info" : "warn",
      component: "lens.electron",
      outcome: updateOutcome.kind,
      data: updateOutcome,
    });
  }
  if (app?.isPackaged && process.env.LENS_DISABLE_AUTO_UPDATE !== "1" && process.env.NODE_ENV !== "test") {
    const initialUpdateTimer = setTimeout(() => {
      void appUpdater.checkForUpdates().catch(() => {});
    }, 30_000);
    if (typeof initialUpdateTimer.unref === "function") initialUpdateTimer.unref();
    const periodicUpdateTimer = setInterval(() => {
      void appUpdater.checkForUpdates().catch(() => {});
    }, 6 * 60 * 60 * 1000);
    if (typeof periodicUpdateTimer.unref === "function") periodicUpdateTimer.unref();
    app.once("will-quit", () => {
      clearTimeout(initialUpdateTimer);
      clearInterval(periodicUpdateTimer);
    });
  }
  let dataHomeNotice = null;
  try {
    const { dir, named } = dataHomeOf(process.env);
    dataHomeNotice = prepareDataHome(dir, { named });
  } catch (error) {
    if (error.refused) {
      dialog.showErrorBox("Egregore Lens cannot start", error.message);
      app.quit();
      return;
    }
    console.warn("Lens could not make its data folder private:", error.message);
  }
  if (process.platform === "linux" && process.env.APPIMAGE) {
    void require("./linuxLauncher.cjs").installLauncher(path.join(iconDir, "lens-icon.png"))
      .catch(error => console.warn("Lens launcher installation failed", error.message));
  }
  mockups = installMockupHost(session);
  if (app?.isPackaged && typeof process.execPath === "string" && process.execPath) {
    const nexusHome = nexusSupervisor.getStatus().nexusHome;
    const persistentExecutablePath = resolvePersistentExecutablePath();
    recordLensInstallPath({
      nexusHome,
      executablePath: persistentExecutablePath || process.execPath,
      userDataDir: process.env.LENS_ELECTRON_USER_DATA_DIR || undefined,
    });
    if (process.platform === "linux") {
      const bundledNexusDir =
        process.env.LENS_BUNDLED_NEXUS_DIR || path.join(path.dirname(rootDir), "nexus");
      void ensureLinuxTrayRunning({
        bundledTrayPath: path.join(bundledNexusDir, "bin", "nexus-tray"),
        nexusHome,
      }).catch((error) => {
        console.warn("Lens Linux tray start error:", error?.message || error);
      });
    }
  }
  bridge.desktopStartup = require("./desktopStartup.cjs").desktopStartup(
    nexusSupervisor,
    async home => {
      await loadDiscussionsHost().registerDesktop(home);
      // Also cover startup without a live event subscription.
      if (logModeController.getState().source === "pending") void logSettingsHost.syncFromDaemon();
    },
    error => console.error("Lens Nexus supervisor start error:", error?.message || error),
  ).finally(() => { bridge.desktopStartup = null; });
  // Stamp a fresh boot token for this Lens launch (kept out of process.env so external
  // processes opened by shell.openExternal stay isolated) and clear any stale core
  // projection files before starting hosts or Python so Python's one-time boot latch never
  // mistakes an old projection file from an earlier start for an active core.
  coreBootToken = crypto.randomUUID();
  clearStaleCoreProjectionFiles(resolveLensDataHome());
  // Settle where comments, core projects, and core settings live BEFORE starting Python
  // (`bridge.start()`) so Python sees fresh projection files when enabled and none when off/offline.
  const pending = [
    discussions.start(),
    coreSwitches.projects ? sharedProjects.start() : null,
    coreSwitches.settingsAndLook ? coreSettings.start() : null,
  ].filter(x => x && typeof x.then === "function");
  const startBackendAndWindow = () => {
    if (quittingWorkbench) return;
    // Keep the window responsive while a first install prepares the service.
    void Promise.resolve(bridge.desktopStartup).then(() => {
      if (!quittingWorkbench) bridge.start();
    });
    openLens(readyAt, dataHomeNotice);
  };
  if (pending.length) void Promise.all(pending).then(startBackendAndWindow);
  else startBackendAndWindow();
}

function clearStaleCoreProjectionFiles(dataHome) {
  if (!dataHome) return;
  for (const name of ["core-settings.json", "core-projects.json"]) {
    try {
      fs.rmSync(path.join(dataHome, name), { force: true });
    } catch {
      // Best-effort cleanup.
    }
  }
}

function openLens(readyAt, dataHomeNotice) {
  // Closed while that was being settled.
  if (quittingWorkbench) return;
  const createStartAt = Date.now();
  // Start creating and loading the main window immediately before requiring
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
      if (bridge.child && !bridge.shuttingDown && logModeController.shouldEmitEntry({ level: "info" })) {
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
      // pop-outs of the last run come back one at a time, after the main window.
      return osWindows.restore();
    })
    .catch((error) => console.error("Could not open Lens window", error));
  if (dataHomeNotice) {
    void dialog.showMessageBox({ type: "warning", title: "Egregore Lens", message: dataHomeNotice, buttons: ["OK"] })
      .catch(() => {});
  }
  scheduleAttachmentRetention();
  // Disabled startup also reconciles the Lens Android registration; it
  // never opens a socket or starts a second bridge.
  const startMobileDeferred = () => {
    if (bridge.shuttingDown || signalQuitRequested) return;
    void Promise.resolve().then(() => {
      const { startMobileServer } = require("./mobileServer.cjs");
      const { verifyGatewayPeer } = require("./mobileGatewayPeer.cjs");
      // A Lens run from its source carries no Python of its own: use the one its backend runs on.
      const python = app.isPackaged ? resolveBundledPython() : resolvePython();
      if (app.isPackaged && (!python || process.platform !== "linux")) return null;
      const { phoneQuestions } = require("./mobileChat.cjs");
      const roster = async (forWrite = false) => {
        const binding = await nexusWindows.hostBinding();
        const answer = await objectMethods.Agent.list(binding);
        if (!binding.current() || answer.state !== "done" ||
            (forWrite && (!binding.nodeId || answer.value.nodeId !== binding.nodeId ||
            binding.daemonBootId !== bridgeLiveHost.getStatus().daemonBootId))) {
          throw new Error("Could not read agents.");
        }
        return answer.value;
      };
      return startMobileServer({
        phoneChat: {
          status: () => bridgeLiveHost.getStatus(),
          subscribe: bridgeLiveHost.subscribePhone,
          request: bridgeLiveHost.phoneRequest,
          roster,
          questions: phoneQuestions({ bind: () => nexusWindows.hostBinding(), Question: () => objectMethods.Question, roster }),
        },
        verifyPeer: socket => verifyGatewayPeer(socket, python, nexusSupervisor.identifyGatewayPeer),
        dist: path.join(rootDir, "dist"),
        phoneDiscussions: discussions.phone,
        storedMockup,
        tempRoot: lensTempRoot(),
        sessionsRoot: lensSessionsRoot(),
        dataHome: resolveLensDataHome(),
        maxImageBytes: maxImageDataUrlBytes,
        // Caller identity comes from this listener, never from the request arguments.
        invoke: (command, args, readSignal) => bridge.invoke(command, args, readSignal, true),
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
}

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

if (profile) {
  app.on("second-instance", (_event, argv) => {
    if (quittingWorkbench) return;
    const mode = updateMode(argv);
    if (mode) {
      void requestUpdate(mode);
      return;
    }
    if (checkingOnly) {
      checkingOnly = false;
      startLens();
      return;
    }
    const windows = BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed?.());
    if (windows.length > 0) {
      comeForward(windows);
    } else {
      void createWindow().catch((error) => console.error("Could not open Lens window", error));
    }
    const target = parseOpenTargetFromArgv(argv);
    if (target) dispatchOpenTarget(target);
  });
}

app.on("activate", () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    void createWindow().catch((error) => console.error("Could not open Lens window", error));
  }
});

app.on("before-quit", (event) => {
  if (deferQuit(event)) return;
  // quitting keeps every pop-out (and its tabs) for the next start.
  quittingWorkbench = true;
  streamPortBridge.closeAll();
  if (!signalQuitRequested && nexusSupervisor.getStatus()?.ownership === "service") {
    showFirstCloseNoticeOnce({
      dataHome: resolveLensDataHome(),
      Notification,
      platform: process.platform,
      iconPath: windowIconPath,
    });
  }
  gpuRecovery.dispose();
  osWindows.beginQuit();
  stopAttachmentRetention();
  mobileServer?.close();
  mobileServer = null;
  discussions.stop();
  bridgeLiveHost.stop();
  void commentFiles.stop();
  void sharedProjects.stop?.();
  void coreSettings.stop?.();
  clearStaleCoreProjectionFiles(resolveLensDataHome());
});
const coreIoStopper = {
  isRunning: () => Boolean(coreFilesAndLogs?.ioWorker),
  stop: () => {
    const worker = coreFilesAndLogs?.ioWorker;
    if (!worker) return undefined;
    coreFilesAndLogs.ioWorker = null;
    return worker.close();
  },
};
installGracefulBridgeQuit({
  app,
  bridge,
  extraStoppers: [nexusSupervisor, coreIoStopper],
  onQuitting: () => closeUnseen(profile, BrowserWindow.getAllWindows()),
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
