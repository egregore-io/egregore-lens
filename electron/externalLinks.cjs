"use strict";

// App windows never spawn child BrowserWindows for web links. Renderer
// `window.open` (e.g. Streamdown's link-safety "Open link") and `_blank`
// navigations reach the system browser for http(s); every other scheme is
// refused. The in-app browser surface is opened explicitly, never through
// `window.open`. The open goes through `openExternalWebUrl` (the same path as
// `lens:open-external`), so on Linux it reaches the desktop's own browser via
// xdg-open with the account's real HOME and XDG settings.

const { openExternalWebUrl } = require("./openExternal.cjs");
const { isLensAppDocumentUrl } = require("./terminalIpc.cjs");

function externalUrl(raw) {
  let parsed;
  try {
    parsed = new URL(String(raw));
  } catch {
    return null;
  }
  return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.href : null;
}

function isSameDevOrigin(raw, appEntry) {
  if (!appEntry || typeof appEntry.devUrl !== "string") return false;
  try {
    return new URL(String(raw)).origin === new URL(appEntry.devUrl).origin;
  } catch {
    return false;
  }
}

function externalLinkWindowOpenHandler(openExternal, log = () => {}) {
  return ({ url }) => {
    const href = externalUrl(url);
    if (href) {
      Promise.resolve()
        .then(() => openExternal(href))
        .catch((error) => log(`[lens:open-external] ${error?.message ?? error}`));
    } else {
      log(`[lens:open-external] refused non-http(s) window.open: ${String(url).slice(0, 80)}`);
    }
    return { action: "deny" };
  };
}

function mainFrameNavigationHandler(appEntry, openExternal, log = () => {}) {
  return (event, url, _isInPlace, isMainFrame) => {
    const mainFrame =
      typeof isMainFrame === "boolean"
        ? isMainFrame
        : typeof event?.isMainFrame === "boolean"
          ? event.isMainFrame
          : true;
    if (!mainFrame) return;

    const targetUrl = typeof url === "string" ? url : event?.url;
    if (isLensAppDocumentUrl(targetUrl, appEntry)) return;

    event?.preventDefault?.();
    const href = externalUrl(targetUrl);
    if (href && !isSameDevOrigin(href, appEntry)) {
      Promise.resolve()
        .then(() => openExternal(href))
        .catch((error) => log(`[lens:open-external] ${error?.message ?? error}`));
    } else {
      log(`[lens:navigation] refused main-frame navigation: ${String(targetUrl).slice(0, 80)}`);
    }
  };
}

function installExternalLinkHandler(
  win,
  shell,
  log = () => {},
  openExternal = openExternalWebUrl,
  options = {},
) {
  const openInSystemBrowser = (href) => openExternal(href, shell);
  win?.webContents?.setWindowOpenHandler?.(
    externalLinkWindowOpenHandler(openInSystemBrowser, log),
  );
  if (typeof win?.webContents?.on === "function") {
    const guardNavigation = mainFrameNavigationHandler(
      options.appEntry,
      openInSystemBrowser,
      log,
    );
    win.webContents.on("will-navigate", guardNavigation);
    win.webContents.on("will-frame-navigate", guardNavigation);
  }
}

module.exports = {
  externalUrl,
  externalLinkWindowOpenHandler,
  mainFrameNavigationHandler,
  installExternalLinkHandler,
};
