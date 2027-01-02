const { contextBridge, ipcRenderer, webUtils } = require("electron");

ipcRenderer.setMaxListeners(100);

const lensEventHandlers = new Map();
ipcRenderer.on("lens:event", (_ipcEvent, message) => {
  if (!message || typeof message.event !== "string") return;
  const handlers = lensEventHandlers.get(message.event);
  if (!handlers || handlers.size === 0) return;
  for (const entry of [...handlers]) {
    entry.fn(message.payload);
  }
});

const discussionWatches = new Map();
let discussionWatch = 0;
ipcRenderer.on("lens:discussions-changed", (_event, id) => discussionWatches.get(id)?.());

const pluginRegistryListeners = new Set();
ipcRenderer.on("lens:plugins-changed", (_event, snapshot) => {
  for (const listener of [...pluginRegistryListeners]) {
    try { listener(snapshot); } catch {}
  }
});

const bridgeLiveListeners = new Set();
ipcRenderer.on("lens:bridge-live-event", (_event, payload) => {
  for (const listener of [...bridgeLiveListeners]) {
    try { listener(payload); } catch {}
  }
});

// Forward transferred MessagePort directly into the renderer's main world so
// raw agent streams bypass ipcRenderer and contextBridge cloning.
if (process.isMainFrame) {
  ipcRenderer.on("lens:stream-port", (ipcEvent) => {
    const port = ipcEvent.ports && ipcEvent.ports[0];
    if (!port) return;
    window.postMessage({ type: "lens:stream-port" }, "*", [port]);
  });
}

// Coalesce all synchronous renderer boot reads into one IPC roundtrip so startup
// avoids seven sequential sendSync stalls before the app entry module executes.
const rawPreloadBoot = process.isMainFrame ? ipcRenderer.sendSync("lens:preload-boot") : null;
const preloadBoot = rawPreloadBoot && typeof rawPreloadBoot === "object" ? rawPreloadBoot : null;
const discussionOperations = preloadBoot ? preloadBoot.discussionOperations : null;

const projectWatches = new Map();
let projectWatch = 0;
ipcRenderer.on("lens:projects-changed", (_event, id, change) => projectWatches.get(id)?.(change));
const projectOperations = preloadBoot ? preloadBoot.projectOperations : null;
const coreSettingsWatches = new Map();
let coreSettingsWatch = 0;
ipcRenderer.on("lens:core-settings-changed", (_event, id, payload) => coreSettingsWatches.get(id)?.(payload));

const coreSettingsOperations = preloadBoot ? preloadBoot.coreSettingsOperations : null;
const pluginRegistryEnabled = Boolean(preloadBoot && preloadBoot.pluginRegistryEnabled === true);

const discussionCapabilityListeners = new Set();
ipcRenderer.on("lens:discussions-capabilities", (_event, caps) => {
  if (!caps || typeof caps !== "object") return;
  for (const listener of discussionCapabilityListeners) {
    try { listener({ deliveryStates: caps.deliveryStates === true }); } catch { /* ignore listener errors */ }
  }
});

contextBridge.exposeInMainWorld("lensElectron", {
  reviewedUI: {
    request: (action, id, arg) => ipcRenderer.invoke("lens:reviewed-ui", action, id, arg),
    watch(listener) {
      const send = (_, id) => listener(id);
      ipcRenderer.on("lens:reviewed-changed", send);
      return () => ipcRenderer.removeListener("lens:reviewed-changed", send);
    },
  },
  retireNexus: () => ipcRenderer.send("lens:nexus-retire"),
  connectNexus: () => ipcRenderer.invoke("lens:nexus-connect"),
  openNexus: (generation, bytes) => ipcRenderer.invoke("lens:nexus", generation, bytes),
  // Only there when the shared discussions are on (electron/sharedDiscussions.cjs).
  discussions: Array.isArray(discussionOperations) ? {
    localAgentRepliesOnly: process.platform === "win32",
    deliveryStates: Boolean(preloadBoot && preloadBoot.deliveryStates === true),
    onCapabilities(changed) {
      if (typeof changed !== "function") return () => {};
      discussionCapabilityListeners.add(changed);
      void ipcRenderer.invoke("lens:discussions-capabilities").then((caps) => {
        if (!discussionCapabilityListeners.has(changed)) return;
        if (caps && typeof caps === "object") {
          changed({ deliveryStates: caps.deliveryStates === true });
        }
      }).catch(() => {});
      return () => {
        discussionCapabilityListeners.delete(changed);
      };
    },
    operations: discussionOperations,
    call: (operation, args) => ipcRenderer.invoke("lens:discussions", operation, args),
    watch(subject, changed) {
      const id = ++discussionWatch;
      discussionWatches.set(id, changed);
      ipcRenderer.send("lens:discussions-watch", id, subject);
      return () => {
        if (discussionWatches.delete(id)) ipcRenderer.send("lens:discussions-unwatch", id);
      };
    },
    boardChanged: id => ipcRenderer.send("lens:discussions-board", id),
    setReplyInstruction: config => ipcRenderer.send("lens:discussions-reply-instruction-set", config),
  } : undefined,
  commentFiles: Array.isArray(discussionOperations) ? {
    limits: preloadBoot ? preloadBoot.commentFilesLimits : null,
    call: (operation, args) => ipcRenderer.invoke("lens:comment-files", operation, args),
    onState(told) {
      ipcRenderer.on("lens:comment-files-state", (_event, { id, state }) => told(id, state));
    },
  } : undefined,
  // Only there when core projects over the bridge are active (electron/sharedProjects.cjs).
  projects: Array.isArray(projectOperations) ? {
    operations: projectOperations,
    call: (operation, args) => ipcRenderer.invoke("lens:projects", operation, args),
    watch(projectId, changed) {
      const id = ++projectWatch;
      projectWatches.set(id, changed);
      ipcRenderer.send("lens:projects-watch", id, projectId ?? null);
      return () => {
        if (projectWatches.delete(id)) ipcRenderer.send("lens:projects-unwatch", id);
      };
    },
  } : undefined,
  // Only there when core settings & profiles bridge is active (electron/coreSettings.cjs).
  coreSettings: Array.isArray(coreSettingsOperations) ? {
    operations: coreSettingsOperations,
    call: (operation, args) => ipcRenderer.invoke("lens:core-settings", operation, args),
    watch(scope, changed) {
      const id = `settings:${++coreSettingsWatch}`;
      coreSettingsWatches.set(id, changed);
      ipcRenderer.send("lens:core-settings-watch", id, scope ?? null);
      return () => {
        if (coreSettingsWatches.delete(id)) ipcRenderer.send("lens:core-settings-unwatch", id);
      };
    },
  } : undefined,
  // Core plugin registry over the bridge (electron/pluginRegistry.cjs).
  plugins: pluginRegistryEnabled ? {
    snapshot: () => ipcRenderer.invoke("lens:plugins-snapshot"),
    list: () => ipcRenderer.invoke("lens:plugins-list"),
    get: (pluginId) => ipcRenderer.invoke("lens:plugins-get", pluginId),
    enable: (pluginId, opts) => ipcRenderer.invoke("lens:plugins-enable", pluginId, opts),
    disable: (pluginId, opts) => ipcRenderer.invoke("lens:plugins-disable", pluginId, opts),
    forProject: (enabledPlugins) => ipcRenderer.invoke("lens:plugins-for-project", enabledPlugins),
    grantAccess: (args) => ipcRenderer.invoke("lens:plugins-grant-access", args),
    revokeAccess: (args) => ipcRenderer.invoke("lens:plugins-revoke-access", args),
    canAccess: (args) => ipcRenderer.invoke("lens:plugins-can-access", args),
    listGrants: (pluginId) => ipcRenderer.invoke("lens:plugins-list-grants", pluginId),
    onChanged(listener) {
      if (typeof listener !== "function") return () => {};
      pluginRegistryListeners.add(listener);
      return () => { pluginRegistryListeners.delete(listener); };
    },
  } : undefined,
  // Bridge live stream over the local bridge socket (electron/bridgeLiveHost.cjs).
  bridgeLive: process.isMainFrame ? {
    status: () => ipcRenderer.invoke("lens:bridge-live-status"),
    request: (method, params) => ipcRenderer.invoke("lens:bridge-live-request", { method, params }),
    resetOffsets: (sessionId) => ipcRenderer.send("lens:bridge-live-reset-offsets", sessionId),
    onEvent(listener) {
      if (typeof listener !== "function") return () => {};
      const wasEmpty = bridgeLiveListeners.size === 0;
      bridgeLiveListeners.add(listener);
      if (wasEmpty) ipcRenderer.send("lens:bridge-live-subscribe");
      return () => {
        bridgeLiveListeners.delete(listener);
        if (bridgeLiveListeners.size === 0) ipcRenderer.send("lens:bridge-live-unsubscribe");
      };
    },
  } : undefined,
  initialAppLoad: Boolean(preloadBoot && preloadBoot.initialAppLoad === true),
  draftUnsafe(key, unsafe) {
    ipcRenderer.send("lens:draft-unsafe", key, unsafe);
  },
  durableDraftUnsafe(unsafe) {
    ipcRenderer.send("lens:durable-draft-unsafe", Boolean(unsafe));
  },
  // Plain-data transport envelope: Electron's contextBridge strips custom
  // Error properties (such as `.code`) when copying rejected promises across
  // contextIsolation boundaries, so renderer transport unwraps the envelope
  // and constructs `BackendTimeoutError` inside the renderer world.
  async invokeEnvelope(command, args) {
    const response = await ipcRenderer.invoke("lens:invoke", command, args || {});
    // Untyped bridge failures travel as plain-data envelopes (no `code`) so
    // ipcMain.handle never wraps them in "Error invoking remote method ...".
    // Re-throw them as ordinary untyped Errors here so callers get a clean message.
    if (
      response &&
      typeof response === "object" &&
      response.__lensInvokeResult === false &&
      !response.code
    ) {
      throw new Error(
        typeof response.message === "string" && response.message
          ? response.message
          : "The request failed.",
      );
    }
    return response;
  },
  // Plain invoke: the value, or a rejection. EVERY failure envelope rejects
  // (BACKEND_TIMEOUT, NOT_ADMITTED and any later code); it is never fulfilled
  // as if it were a result. A rejection crossing contextBridge keeps only its
  // message, so plain invoke carries no typed evidence: callers that need the
  // code (invokeBackend) use invokeEnvelope and type it in the renderer world.
  async invoke(command, args) {
    const response = await ipcRenderer.invoke("lens:invoke", command, args || {});
    if (response && typeof response === "object" && response.__lensInvokeResult === false) {
      throw new Error(
        typeof response.message === "string" && response.message
          ? response.message
          : "The request failed.",
      );
    }
    if (response && typeof response === "object" && response.__lensInvokeResult === true) {
      return response.value;
    }
    return response;
  },
  on(event, handler) {
    let handlers = lensEventHandlers.get(event);
    if (!handlers) {
      handlers = new Set();
      lensEventHandlers.set(event, handlers);
    }
    const entry = { fn: handler };
    handlers.add(entry);
    return () => {
      const current = lensEventHandlers.get(event);
      if (!current) return;
      current.delete(entry);
      if (current.size === 0) lensEventHandlers.delete(event);
    };
  },
  openExternal(url) {
    return ipcRenderer.invoke("lens:open-external", url);
  },
  openPath(filePath) {
    return ipcRenderer.invoke("lens:open-path", filePath);
  },
  windowCommand(command) {
    return ipcRenderer.invoke("lens:window-command", command);
  },
  // pop-outs are real OS windows; tabs move between them as data. Every channel
  // below is answered only for a registered Lens window's main frame and validated in
  // electron/nativePaneWindow.cjs.
  moveTabsToWindow(payload) {
    return ipcRenderer.invoke("lens:window-move-tabs", payload || {});
  },
  takeWindowInbox() {
    return ipcRenderer.invoke("lens:window-take-inbox");
  },
  onWindowInbox(handler) {
    const wrapped = (_event, delivery) => handler(delivery);
    ipcRenderer.on("lens:window-inbox", wrapped);
    return () => ipcRenderer.removeListener("lens:window-inbox", wrapped);
  },
  ackWindowInbox(ack) {
    ipcRenderer.send("lens:window-inbox-ack", ack || {});
  },
  publishWindow(snapshot) {
    return ipcRenderer.invoke("lens:window-publish", snapshot || {});
  },
  saveWindowLayout(serialized) {
    return ipcRenderer.invoke("lens:window-save-layout", typeof serialized === "string" ? serialized : "");
  },
  onWindowsChanged(handler) {
    const wrapped = (_event, list) => handler(Array.isArray(list) ? list : []);
    ipcRenderer.on("lens:windows-changed", wrapped);
    return () => ipcRenderer.removeListener("lens:windows-changed", wrapped);
  },
  focusWindowTab(input) {
    return ipcRenderer.invoke("lens:window-focus-tab", input || {});
  },
  onFocusWindowTab(handler) {
    const wrapped = (_event, input) => handler(input || {});
    ipcRenderer.on("lens:window-focus-tab", wrapped);
    return () => ipcRenderer.removeListener("lens:window-focus-tab", wrapped);
  },
  focusWindow(windowId) {
    return ipcRenderer.invoke("lens:window-focus", windowId);
  },
  closeWindowSelf() {
    return ipcRenderer.invoke("lens:window-close-self");
  },
  onWindowCloseRequested(handler) {
    const wrapped = (_event, payload) => handler(payload || {});
    ipcRenderer.on("lens:window-close-requested", wrapped);
    return () => ipcRenderer.removeListener("lens:window-close-requested", wrapped);
  },
  ackWindowClose() {
    ipcRenderer.send("lens:window-close-ack");
  },
  pickFolderPath() {
    return ipcRenderer.invoke("lens:pick-folder-path");
  },
  pickFilePath() {
    return ipcRenderer.invoke("lens:pick-file-path");
  },
  createLocalFile(startDirectory) {
    return ipcRenderer.invoke("lens:new-file", startDirectory);
  },
  pickImageFilePath() {
    return ipcRenderer.invoke("lens:pick-image-file-path");
  },
  getUserHomePath() {
    return ipcRenderer.invoke("lens:get-user-home-path");
  },
  flushStorage() {
    return ipcRenderer.invoke("lens:flush-storage");
  },
  getPathForFile(file) {
    return webUtils.getPathForFile(file);
  },
  writeImageAttachment(input) {
    return ipcRenderer.invoke("lens:write-image-attachment", input || {});
  },
  writeFileAttachment(input) {
    return ipcRenderer.invoke("lens:write-file-attachment", input || {});
  },
  convertFileSrc(filePath) {
    const url = new URL(`file://${filePath}`);
    return url.href;
  },
  readImageDataUrl(filePath, mimeType) {
    return ipcRenderer.invoke("lens:read-image-data-url", filePath, mimeType);
  },
  captureReviewHtml(input) {
    return ipcRenderer.invoke("lens:capture-review-html", input);
  },
  captureReviewSnapshot(bounds) {
    return ipcRenderer.invoke("lens:capture-review-snapshot", bounds);
  },
  mockupOpen(input) {
    return ipcRenderer.invoke("lens:mockup-open", input || {});
  },
  mockupClose(token) {
    return ipcRenderer.invoke("lens:mockup-close", token);
  },
  mockupPick(input) {
    return ipcRenderer.invoke("lens:mockup-pick", input || {});
  },
  setWindowAppearance(input) {
    return ipcRenderer.invoke("lens:set-window-appearance", input || {});
  },
  graphicsGetStatus() {
    return ipcRenderer.invoke("lens:graphics-get-status");
  },
  graphicsSetCard(cardId) {
    return ipcRenderer.invoke("lens:graphics-set-card", cardId);
  },
  graphicsNotifyPainted(info) {
    const renderer =
      info && typeof info === "object" && typeof info.renderer === "string"
        ? info.renderer.slice(0, 512)
        : null;
    return ipcRenderer.invoke("lens:graphics-painted", renderer ? { renderer } : undefined);
  },
  graphicsAckFallback() {
    return ipcRenderer.invoke("lens:graphics-ack-fallback");
  },
  onGraphicsStatus(callback) {
    const wrapped = (_event, status) => callback(status);
    ipcRenderer.on("lens:graphics-status", wrapped);
    return () => ipcRenderer.removeListener("lens:graphics-status", wrapped);
  },
  updateGetStatus() {
    return ipcRenderer.invoke("lens:update-get-status");
  },
  updateCheck() {
    return ipcRenderer.invoke("lens:update-check");
  },
  updateDownload() {
    return ipcRenderer.invoke("lens:update-download");
  },
  updateInstall(options) {
    return ipcRenderer.invoke("lens:update-install", options || {});
  },
  updateDismissOutcome() {
    return ipcRenderer.invoke("lens:update-dismiss-outcome");
  },
  onUpdateStatus(callback) {
    const wrapped = (_event, status) => callback(status);
    ipcRenderer.on("lens:update-status", wrapped);
    return () => ipcRenderer.removeListener("lens:update-status", wrapped);
  },
  restartApp() {
    return ipcRenderer.invoke("lens:restart-app");
  },
  onMockupReport(callback) {
    const wrapped = (_event, report) => callback(report);
    ipcRenderer.on("lens:mockup-report", wrapped);
    return () => ipcRenderer.removeListener("lens:mockup-report", wrapped);
  },
  exportSlidesPdf(input) {
    return ipcRenderer.invoke("lens:export-slides-pdf", input || {});
  },
  readWorkspaceImageDataUrl(filePath) {
    return ipcRenderer.invoke("lens:read-workspace-image-data-url", filePath);
  },
  readToolImageThumbnail(filePath, expectedPath, projectId) {
    return ipcRenderer.invoke("lens:read-tool-image-thumbnail", filePath, expectedPath, projectId);
  },
  registerArtifactRoot(scope, rootPath, options) {
    return ipcRenderer.invoke("lens:artifact-server-register-root", scope, rootPath, options);
  },
  artifactUrlForPath(scope, filePath, rootPath, options) {
    return ipcRenderer.invoke("lens:artifact-server-url-for-path", scope, filePath, rootPath, options);
  },
  listArtifactRoots(scope) {
    return ipcRenderer.invoke("lens:artifact-server-list-roots", scope);
  },
  watchFile(filePath, on) {
    ipcRenderer.send("lens:file-watch", filePath, on === true);
  },
  registerLocalhost(entry) {
    return ipcRenderer.invoke("lens:localhost-tracker-register", entry || {});
  },
  unregisterLocalhost(port) {
    return ipcRenderer.invoke("lens:localhost-tracker-unregister", port);
  },
  listLocalhost() {
    return ipcRenderer.invoke("lens:localhost-tracker-list");
  },
  // Whether this computer can start the person's own shell (electron/terminalPtyHost.cjs).
  localShells: Boolean(preloadBoot && preloadBoot.localShells === true),
  terminalAttach(input) {
    // Main resolves the program, argv and env from the profile; nothing else is forwarded.
    const request = input || {};
    return ipcRenderer.invoke("lens:terminal-attach", {
      endpointId: request.endpointId,
      profile: request.profile,
      cwd: request.cwd,
      operatorDrawer: request.operatorDrawer === true,
      importToken: request.importToken,
      cols: request.cols,
      rows: request.rows,
    });
  },
  terminalInput(attachId, data) {
    return ipcRenderer.invoke("lens:terminal-input", attachId, data);
  },
  terminalResize(attachId, cols, rows) {
    return ipcRenderer.invoke("lens:terminal-resize", attachId, cols, rows);
  },
  terminalDetach(attachId) {
    return ipcRenderer.invoke("lens:terminal-detach", attachId);
  },
  terminalClose(endpointId) {
    return ipcRenderer.invoke("lens:terminal-close", endpointId);
  },
  terminalPrepareSessionShell(input) {
    const request = input || {};
    return ipcRenderer.invoke("lens:terminal-prepare-session-shell", {
      endpointId: request.endpointId,
      cwd: request.cwd,
    });
  },
  terminalFinishSessionShell(input) {
    const request = input || {};
    return ipcRenderer.invoke("lens:terminal-finish-session-shell", {
      endpointId: request.endpointId,
      preparationId: request.preparationId,
      accept: request.accept,
    });
  },
  terminalRunBlock(input) {
    const request = input || {};
    return ipcRenderer.invoke("lens:terminal-run-block", {
      command: request.command,
      language: request.language,
      endpointId: request.endpointId,
      attachId: request.attachId,
    });
  },
  onBrowserAddressShortcut(callback) {
    const wrapped = (_event, guestId) => callback(guestId);
    ipcRenderer.on("lens:browser-address-shortcut", wrapped);
    return () => ipcRenderer.removeListener("lens:browser-address-shortcut", wrapped);
  },
  onBrowserWalkShortcut(callback) {
    const wrapped = (_event, guestId, direction) => callback(guestId, direction);
    ipcRenderer.on("lens:browser-walk-shortcut", wrapped);
    return () => ipcRenderer.removeListener("lens:browser-walk-shortcut", wrapped);
  },
  browserResolveGuest(input) {
    return ipcRenderer.invoke("lens:browser-resolve-guest", input || {});
  },
  browserTypedAddress(input) {
    return ipcRenderer.invoke("lens:browser-typed-address", input || {});
  },
  browserDisposeGuest(input) {
    return ipcRenderer.invoke("lens:browser-dispose-guest", input || {});
  },
  openVendorView(input) { return ipcRenderer.invoke("lens:vendor-view-open", input); },
  resizeVendorView(input) { return ipcRenderer.invoke("lens:vendor-view-bounds", input); },
  closeVendorView(id) { return ipcRenderer.invoke("lens:vendor-view-close", id); },
  onVendorViewStatus(callback) {
    const wrapped = (_event, { id, state }) => callback({ id, state });
    ipcRenderer.on("lens:vendor-view-status", wrapped);
    return () => ipcRenderer.removeListener("lens:vendor-view-status", wrapped);
  },
  ...(process.platform === "linux" || process.platform === "win32" ? {
    firstPrograms: () => ipcRenderer.invoke("lens:first-programs"),
  } : {}),
  getNexusStatus() {
    return ipcRenderer.invoke("lens:nexus-status");
  },
  checkNexusHealth() {
    return ipcRenderer.invoke("lens:nexus-health");
  },
  useBundledNexus() {
    return ipcRenderer.invoke("lens:nexus-use-bundled");
  },
  restartNexus(reason) {
    return ipcRenderer.invoke("lens:nexus-restart", reason ? { reason } : {});
  },
  quitApp() {
    return ipcRenderer.invoke("lens:app-quit");
  },
  onNexusStatus(callback) {
    const wrapped = (_event, status) => callback(status);
    ipcRenderer.on("lens:nexus-status", wrapped);
    return () => ipcRenderer.removeListener("lens:nexus-status", wrapped);
  },
  onBridgeRestarted(callback) {
    const wrapped = (_event, info) => callback(info || {});
    ipcRenderer.on("lens:bridge-restarted", wrapped);
    return () => ipcRenderer.removeListener("lens:bridge-restarted", wrapped);
  },
  onBridgeAnswers(callback) {
    const wrapped = () => callback();
    ipcRenderer.on("lens:bridge-answers", wrapped);
    return () => ipcRenderer.removeListener("lens:bridge-answers", wrapped);
  },
  getLogMode() {
    return ipcRenderer.invoke("lens:log-mode-get");
  },
  onLogModeChanged(callback) {
    const wrapped = (_event, snap) => callback(snap || {});
    ipcRenderer.on("lens:log-mode-changed", wrapped);
    return () => ipcRenderer.removeListener("lens:log-mode-changed", wrapped);
  },
  ...(process.isMainFrame ? {
    attachStreamPort() {
      ipcRenderer.send("lens:stream-port-attach");
    },
    detachStreamPort() {
      ipcRenderer.send("lens:stream-port-detach");
    },
  } : {}),
});

// Heartbeats run on the renderer thread, independently of Python IPC.
if (process.isMainFrame) {
  let beats = 0;
  const beat = () => {
    let sample;
    // Electron exposes this isolate's statistics in KiB, including in sandboxed preloads.
    // Sample every two seconds. Diagnostics must never interrupt the watchdog.
    if (beats++ % 4 === 0) {
      try {
        const frame = document.activeElement?.closest(".lens-tile-frame") ??
          document.querySelector(".lens-tile-frame-active[data-surface-kind]");
        const pane = frame?.querySelector(".mockups-stage") ? "mockups" : frame?.dataset.surfaceKind;
        const { usedHeapSize, totalHeapSize, heapSizeLimit } = process.getHeapStatistics?.() ?? {};
        // What stands in the window, so that a freeze can be told from its log. Kinds only, never a name.
        const open = [...document.querySelectorAll(".lens-tile-frame[data-surface-kind]")]
          .filter((tile) => tile.checkVisibility())
          .map((tile) => tile.querySelector(".pdf-editor-root") ? "pdf" : tile.dataset.surfaceKind);
        sample = { pane, open, usedHeapSize, totalHeapSize, heapSizeLimit };
      } catch {}
    }
    ipcRenderer.send("lens:renderer-heartbeat", document.visibilityState === "visible", sample);
  };
  document.addEventListener("visibilitychange", beat);
  beat();
  const timer = setInterval(beat, 500);
  window.addEventListener("unload", () => clearInterval(timer), { once: true });
}
