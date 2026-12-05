"use strict";

// App windows never spawn child BrowserWindows for web links. Renderer
// `window.open` (e.g. Streamdown's link-safety "Open link") and `_blank`
// navigations reach the system browser for http(s); every other scheme is
// refused. The in-app browser surface is opened explicitly, never through
// `window.open`. The open goes through `openExternalWebUrl` (the same path as
// `lens:open-external`), so on Linux it reaches the desktop's own browser via
// xdg-open with the account's real HOME and XDG settings.

const { openExternalWebUrl } = require("./openExternal.cjs");

function externalUrl(raw) {
  let parsed;
  try {
    parsed = new URL(String(raw));
  } catch {
    return null;
  }
  return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.href : null;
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

function installExternalLinkHandler(win, shell, log, openExternal = openExternalWebUrl) {
  win.webContents.setWindowOpenHandler?.(
    externalLinkWindowOpenHandler((href) => openExternal(href, shell), log),
  );
}

module.exports = { externalUrl, externalLinkWindowOpenHandler, installExternalLinkHandler };
