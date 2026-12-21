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

contextBridge.exposeInMainWorld("lensElectron", {
  draftUnsafe(key, unsafe) {
    ipcRenderer.send("lens:draft-unsafe", key, unsafe);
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
  registerLocalhost(entry) {
    return ipcRenderer.invoke("lens:localhost-tracker-register", entry || {});
  },
  unregisterLocalhost(port) {
    return ipcRenderer.invoke("lens:localhost-tracker-unregister", port);
  },
  listLocalhost() {
    return ipcRenderer.invoke("lens:localhost-tracker-list");
  },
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
  browserResolveGuest(input) {
    return ipcRenderer.invoke("lens:browser-resolve-guest", input || {});
  },
  browserDisposeGuest(input) {
    return ipcRenderer.invoke("lens:browser-dispose-guest", input || {});
  },
  getNexusStatus() {
    return ipcRenderer.invoke("lens:nexus-status");
  },
  checkNexusHealth() {
    return ipcRenderer.invoke("lens:nexus-health");
  },
  restartNexus(reason) {
    return ipcRenderer.invoke("lens:nexus-restart", reason ? { reason } : {});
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
});

// Heartbeats run on the renderer thread, independently of Python IPC.
if (process.isMainFrame) {
  const beat = () => ipcRenderer.send("lens:renderer-heartbeat", document.visibilityState === "visible");
  document.addEventListener("visibilitychange", beat);
  beat();
  const timer = setInterval(beat, 500);
  window.addEventListener("unload", () => clearInterval(timer), { once: true });
}
