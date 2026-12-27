"use strict";

const { randomUUID } = require("node:crypto");

// A maker's download page in Lens. A sign-in is never shown here: providers refuse
// one inside another program, so it opens in the person's own browser.
const makerHosts = {
  claude: ["claude.ai", "anthropic.com", "claude.com"],
  codex: ["openai.com", "chatgpt.com"],
  agy: ["antigravity.google"],
  hermes: ["nousresearch.com"],
  opencode: ["opencode.ai"],
};
const sites = {
  claude: "https://code.claude.com/docs/en/setup",
  codex: "https://developers.openai.com/codex/cli/",
  agy: "https://antigravity.google/download",
  opencode: "https://opencode.ai/docs/",
  hermes: "https://hermes-agent.nousresearch.com/docs/getting-started/installation",
};
const matches = (url, domains) => domains.some(d => url.hostname === d || url.hostname.endsWith("." + d));

function parse(raw) {
  if (typeof raw !== "string" || raw.length > 32768) return null;
  try {
    const url = new URL(raw);
    return url.username || url.password ? null : url;
  } catch {
    return null;
  }
}

function navigationPolicy({ kind, url }) {
  const start = parse(url);
  if (kind === "antigravity") kind = "agy";
  if (!start || !Object.hasOwn(sites, kind) || start.href !== sites[kind]) return null;
  return target => target.protocol === "https:" && !target.port &&
    (target.origin === start.origin || matches(target, makerHosts[kind]));
}

function position(view, owner, bounds) {
  const { x, y, width, height } = bounds ?? {};
  if (![x,y,width,height].every(Number.isFinite) || width < 0 || height < 0) return false;
  const scale = owner.webContents.getZoomFactor();
  const [w, h] = owner.getContentSize();
  const clip = (val, max) => Math.max(0, Math.min(max, Math.round(val * scale)));
  const left = clip(x, w);
  const top = clip(y, h);
  view.setBounds({ x: left, y: top, width: clip(x + width, w) - left, height: clip(y + height, h) - top });
  return true;
}

function registerVendorView({ ipcMain, BrowserWindow, WebContentsView, session, assertTrusted }) {
  const active = new Map();
  ipcMain.handle("lens:vendor-view-bounds", (event, input) => {
    assertTrusted(event);
    const entry = active.get(event.sender);
    return !!entry && entry.id === input?.id && position(entry.view, entry.owner, input.bounds);
  });
  ipcMain.handle("lens:vendor-view-close", (event, id) => {
    assertTrusted(event);
    const entry = active.get(event.sender);
    return entry && entry.id === id ? entry.close() : false;
  });
  ipcMain.handle("lens:vendor-view-open", (event, input) => {
    assertTrusted(event);
    const sender = event.sender;
    const owner = BrowserWindow.fromWebContents(sender);
    const { id, url, bounds } = input ?? {};
    const allows = navigationPolicy(input ?? {});
    if (!owner || owner.webContents !== sender || !allows || typeof id !== "string" || !/^[\w:-]{1,128}$/.test(id)) return false;
    const previous = active.get(sender);
    if (previous?.id === id) return false;
    void previous?.close();

    const isolated = session.fromPartition("lens-vendor-" + randomUUID(), { cache: false });
    isolated.setPermissionRequestHandler((_wc, _permission, done) => done(false));
    isolated.setPermissionCheckHandler(() => false);
    isolated.setDisplayMediaRequestHandler((_request, done) => done({}));
    isolated.on("will-download", event => event.preventDefault());

    const view = new WebContentsView({ webPreferences: {
      session: isolated, sandbox: true, contextIsolation: true, nodeIntegration: false,
      nodeIntegrationInSubFrames: false, nodeIntegrationInWorker: false, webviewTag: false,
      webSecurity: true, devTools: false, disableDialogs: true, navigateOnDragDrop: false,
      spellcheck: false, allowRunningInsecureContent: false, safeDialogs: true,
    } });
    const web = view.webContents;
    let attached = false;
    const current = () => active.get(sender)?.view === view;
    const status = state => {
      if (!current()) return;
      if (!sender.isDestroyed()) sender.send("lens:vendor-view-status", { id, state });
      if (state === "failed") void close();
    };
    const navigate = details => {
      if (details.isMainFrame && !details.isSameDocument) void close();
    };
    async function close() {
      if (!current()) return false;
      active.delete(sender);
      sender.off("did-start-navigation", navigate);
      sender.off("destroyed", close);
      sender.off("render-process-gone", close);
      isolated.webRequest.onBeforeRequest(null);
      if (!owner.isDestroyed() && attached) owner.contentView.removeChildView(view);
      if (!web.isDestroyed()) web.close({ waitForBeforeUnload: false });
      await Promise.allSettled([isolated.closeAllConnections(), isolated.clearAuthCache(), isolated.clearData()]);
      return true;
    }
    active.set(sender, { id, owner, view, close });
    sender.on("did-start-navigation", navigate);
    sender.once("destroyed", close);
    sender.once("render-process-gone", close);
    web.once("destroyed", close);
    web.once("render-process-gone", () => { status("failed"); void close(); });
    web.setWindowOpenHandler(() => ({ action: "deny" }));
    web.on("will-attach-webview", e => e.preventDefault());
    web.on("login", (event, _details, _authInfo, callback) => {
      event.preventDefault();
      callback();
    });
    const guard = e => {
      const target = parse(e.url);
      if (!target || (e.isMainFrame ? !allows(target) : target.protocol !== "https:")) {
        e.preventDefault();
        if (e.isMainFrame) queueMicrotask(() => status("failed"));
      }
    };
    web.on("will-frame-navigate", guard);
    web.on("will-redirect", guard);
    // Do not let a document issue requests to HTTP services, this computer's own least of all.
    isolated.webRequest.onBeforeRequest({ urls: ["http://*/*", "ws://*/*"] }, (_details, done) => done({ cancel: true }));

    web.on("did-fail-load", (_event, code, _reason, _url, main) => {
      if (main && code !== -3) queueMicrotask(() => status("failed"));
    });
    web.on("did-finish-load", () => {
      if (!current()) return;
      view.setVisible(true);
      status("loaded");
    });
    if (!position(view, owner, bounds)) {
      void close();
      return false;
    }
    view.setVisible(false);
    owner.contentView.addChildView(view);
    attached = true;
    status("loading");
    void web.loadURL(url).catch(error => {
      if (error.code !== "ERR_ABORTED") status("failed");
    });
    return true;
  });
}

module.exports = { registerVendorView };
