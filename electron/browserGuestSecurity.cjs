const { guardBrowserGuestDownloads } = require("./browserGuestDownloads.cjs");

const BROWSER_GUEST_PARTITION = "persist:lens-browser";

function isAllowedBrowserGuestUrl(value) {
  if (typeof value !== "string" || !value.trim()) return false;
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

function hardenWebviewAttach(webPreferences, params, options = {}) {
  const source = params && typeof params.src === "string" ? params.src : "";
  if (!isAllowedBrowserGuestUrl(source)) return false;
  const partition = typeof params.partition === "string" ? params.partition : "";
  if (typeof options.isKnownPartition === "function") {
    if (!options.isKnownPartition(partition)) return false;
  } else {
    params.partition = BROWSER_GUEST_PARTITION;
  }
  delete webPreferences.preload;
  delete webPreferences.preloadURL;
  webPreferences.nodeIntegration = false;
  webPreferences.nodeIntegrationInSubFrames = false;
  webPreferences.contextIsolation = true;
  webPreferences.sandbox = true;
  webPreferences.webSecurity = true;
  webPreferences.allowRunningInsecureContent = false;
  return true;
}

function guardBrowserGuestNavigation(event, url) {
  if (isAllowedBrowserGuestUrl(url)) return true;
  event.preventDefault();
  return false;
}

function installBrowserGuestSecurity(win, electronSession, options = {}) {
  if (!win || !win.webContents) return;
  const guestSession = electronSession.fromPartition(BROWSER_GUEST_PARTITION);
  guestSession.setPermissionRequestHandler((_webContents, _permission, callback) => {
    callback(false);
  });
  guestSession.setPermissionCheckHandler?.(() => false);
  guestSession.setDevicePermissionHandler?.(() => false);
  guardBrowserGuestDownloads(guestSession, options.downloadsFolder);

  win.webContents.on("will-attach-webview", (event, webPreferences, params) => {
    if (hardenWebviewAttach(webPreferences, params, options)) return;
    event.preventDefault();
  });
  win.webContents.on("did-attach-webview", (_event, guestContents) => {
    attachBrowserGuestNavigationGuards(guestContents);
  });
}

function attachBrowserGuestNavigationGuards(guestContents) {
  if (!guestContents || guestContents.isDestroyed?.()) return;
  guestContents.on("will-navigate", guardBrowserGuestNavigation);
  guestContents.on("will-frame-navigate", guardBrowserGuestNavigation);
  guestContents.on("will-redirect", guardBrowserGuestNavigation);
  guestContents.on("will-attach-webview", (event) => event.preventDefault());
  guestContents.setWindowOpenHandler?.(() => ({ action: "deny" }));
}

module.exports = {
  BROWSER_GUEST_PARTITION,
  attachBrowserGuestNavigationGuards,
  guardBrowserGuestNavigation,
  hardenWebviewAttach,
  installBrowserGuestSecurity,
  isAllowedBrowserGuestUrl,
};
