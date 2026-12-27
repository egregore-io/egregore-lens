const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { guardBrowserGuestDownloads } = require("./browserGuestDownloads.cjs");

const DEFAULT_TTL_MS = 30_000;
const DEFAULT_ALLOWLIST_SCOPES = {
  "browser:url": {
    sourceKinds: ["url"],
    durable: true,
  },
  "browser:live": {
    sourceKinds: ["url"],
    durable: true,
  },
  "artifact:lens": {
    sourceKinds: ["artifact"],
    artifactScopes: ["lens"],
    durable: false,
  },
  "artifact:project": {
    sourceKinds: ["artifact"],
    artifactScopes: ["project"],
    durable: false,
  },
};

function createBrowserGuestHost(options = {}) {
  const allowedAllowlistScopes =
    options.allowedAllowlistScopes ?? DEFAULT_ALLOWLIST_SCOPES;
  const artifactRoots = options.artifactRoots ?? {};
  const ttlMs = positiveInteger(options.ttlMs) ?? DEFAULT_TTL_MS;
  const realpathSync = options.realpathSync ?? fs.realpathSync.native ?? fs.realpathSync;
  const createGuest = options.createGuest ?? defaultCreateGuest;
  const artifactUrlForPath = options.artifactUrlForPath ?? defaultArtifactUrlForPath;
  const setTimer = options.setTimeout ?? setTimeout;
  const clearTimer = options.clearTimeout ?? clearTimeout;
  const electronSession = options.electronSession ?? null;
  const downloadsFolder = options.downloadsFolder;
  const guests = new Map();

  function resolveGuest(binding) {
    const resolved = resolveBinding(binding, {
      allowedAllowlistScopes,
      artifactRoots,
      artifactUrlForPath,
      realpathSync,
    });
    let entry = guests.get(resolved.identity);
    if (!entry) {
      entry = createEntry({
        resolved,
        createGuest,
        remove: () => guests.delete(resolved.identity),
        clearTimer,
        downloadsFolder,
        electronSession,
        setTimer,
        ttlMs,
      });
      guests.set(resolved.identity, entry);
    } else {
      entry.cancelDestroy();
    }
    return entry.handle;
  }

  function dispose(identity, surfaceId) {
    const entry = guests.get(normalizeIdentity(identity));
    if (!entry) return;
    if (surfaceId) entry.handle.detach(surfaceId);
    entry.scheduleDestroyIfIdle();
  }

  return {
    resolveGuest,
    dispose,
    guestCount: () => guests.size,
    isKnownPartition(partition) {
      if (typeof partition !== "string" || partition.trim() === "") return false;
      for (const entry of guests.values()) {
        if (entry.handle.partition === partition) return true;
      }
      return false;
    },
  };
}

function createEntry({
  resolved,
  createGuest,
  downloadsFolder,
  electronSession,
  remove,
  clearTimer,
  setTimer,
  ttlMs,
}) {
  const surfaces = new Map();
  let destroyTimer = null;
  let destroyed = false;
  const guest = createGuest({
    identity: resolved.identity,
    partition: resolved.partition,
    url: resolved.url,
    webPreferences: hardenedWebPreferences(),
  });
  installDefaultDenyPermissions(electronSession, resolved.partition, downloadsFolder);
  attachNavigationGuards(guest.webContents);

  function cancelDestroy() {
    if (!destroyTimer) return;
    clearTimer(destroyTimer);
    destroyTimer = null;
  }

  function destroy() {
    if (destroyed || surfaces.size > 0) return;
    destroyed = true;
    destroyTimer = null;
    guest.destroy?.();
    guest.webContents?.destroy?.();
    remove();
  }

  const handle = {
    identity: resolved.identity,
    partition: resolved.partition,
    attach(surfaceId, host) {
      if (destroyed) throw new Error(`Browser guest is destroyed: ${resolved.identity}`);
      const id = normalizeSurfaceId(surfaceId);
      cancelDestroy();
      if (surfaces.has(id)) return;
      surfaces.set(id, host ?? null);
      if (host !== undefined) guest.attachTo?.(host);
    },
    detach(surfaceId) {
      const id = normalizeSurfaceId(surfaceId);
      if (!surfaces.has(id)) return;
      const host = surfaces.get(id);
      surfaces.delete(id);
      if (host !== null && host !== undefined) guest.detachFrom?.(host);
      scheduleDestroyIfIdle();
    },
  };

  function scheduleDestroyIfIdle() {
    if (destroyed || surfaces.size > 0 || destroyTimer) return;
    destroyTimer = setTimer(destroy, ttlMs);
  }

  return {
    handle,
    cancelDestroy,
    scheduleDestroyIfIdle,
  };
}

function installDefaultDenyPermissions(electronSession, partition, downloadsFolder) {
  if (!electronSession?.fromPartition) return;
  const guestSession = electronSession.fromPartition(partition);
  guestSession.setPermissionRequestHandler?.((_webContents, _permission, callback) => {
    callback(false);
  });
  guestSession.setPermissionCheckHandler?.(() => false);
  guestSession.setDevicePermissionHandler?.(() => false);
  guardBrowserGuestDownloads(guestSession, downloadsFolder);
}

function resolveBinding(binding, options) {
  const guest = binding?.guest;
  if (!guest || typeof guest !== "object") {
    throw new Error("BrowserGuestBinding.guest is required.");
  }
  const source = guest.source;
  const allowlistScope = normalizeAllowlistScope(guest.allowlistScope);
  const policy = options.allowedAllowlistScopes[allowlistScope];
  if (!policy) throw new Error(`Unknown allowlistScope: ${allowlistScope}`);

  if (!source || typeof source !== "object") {
    throw new Error("BrowserGuestBinding.guest.source is required.");
  }
  if (!policy.sourceKinds.includes(source.kind)) {
    throw new Error(`Mismatched source/scope for ${source.kind}:${allowlistScope}`);
  }

  if (source.kind === "url") {
    return resolveUrlSource(source, allowlistScope, policy);
  }
  if (source.kind === "artifact") {
    return resolveArtifactSource(source, allowlistScope, policy, options);
  }
  throw new Error(`Unsupported browser guest source kind: ${String(source.kind)}`);
}

function resolveUrlSource(source, allowlistScope, policy) {
  const url = normalizeHttpUrl(source.url);
  return {
    identity: `url:${url}`,
    // One session per site (scheme, host, port): a page's cookies must still
    // be there after a link, a redirect or a remount lands on another page
    // of the same site. A partition per address lost every login.
    partition: partitionFor(`origin:${new URL(url).origin}`, policy),
    url,
    allowlistScope,
  };
}

function resolveArtifactSource(source, allowlistScope, policy, options) {
  const scope = source.scope;
  if (scope !== "lens" && scope !== "project") {
    throw new Error(`Invalid artifact scope: ${String(scope)}`);
  }
  if (!policy.artifactScopes?.includes(scope)) {
    throw new Error(`Mismatched source/scope for artifact:${scope}:${allowlistScope}`);
  }
  const root = options.artifactRoots[scope];
  if (!root) throw new Error(`No ${scope} artifact root is registered.`);
  const rootRealpath = options.realpathSync(root);
  const fileRealpath = options.realpathSync(source.path);
  if (!isPathInside(fileRealpath, rootRealpath)) {
    throw new Error(`Artifact path is outside ${scope} artifact root: ${source.path}`);
  }
  const url = normalizeHttpUrl(options.artifactUrlForPath(scope, fileRealpath));
  if (!isLoopbackUrl(url)) throw new Error(`Non-loopback artifact URL: ${url}`);
  const identity = `artifact:${scope}:${fileRealpath}`;
  return {
    identity,
    partition: partitionFor(identity, policy),
    url,
    allowlistScope,
  };
}

function attachNavigationGuards(webContents) {
  if (!webContents || webContents.isDestroyed?.()) return;
  webContents.on("will-navigate", guardBrowserGuestNavigation);
  webContents.on("will-frame-navigate", guardBrowserGuestNavigation);
  webContents.on("will-redirect", guardBrowserGuestNavigation);
  webContents.setWindowOpenHandler?.(() => ({ action: "deny" }));
}

function guardBrowserGuestNavigation(event, url) {
  try {
    normalizeHttpUrl(url);
    return true;
  } catch {
    event?.preventDefault?.();
    return false;
  }
}

function hardenedWebPreferences() {
  return {
    nodeIntegration: false,
    nodeIntegrationInSubFrames: false,
    contextIsolation: true,
    sandbox: true,
    webSecurity: true,
    allowRunningInsecureContent: false,
  };
}

function normalizeHttpUrl(value) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error("Invalid URL source.");
  }
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`Invalid URL source: ${value}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`Invalid URL source protocol: ${url.protocol}`);
  }
  url.hash = "";
  return url.href;
}

function isLoopbackUrl(value) {
  const url = new URL(value);
  return (
    url.hostname === "localhost" ||
    url.hostname === "127.0.0.1" ||
    url.hostname === "::1" ||
    url.hostname === "[::1]"
  );
}

function isPathInside(filePath, rootPath) {
  const relative = path.relative(rootPath, filePath);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function partitionFor(identity, policy) {
  const digest = crypto.createHash("sha256").update(identity).digest("hex").slice(0, 16);
  return policy.durable === false
    ? `lens-browser:${digest}`
    : `persist:lens-browser:${digest}`;
}

function defaultArtifactUrlForPath() {
  throw new Error("artifactUrlForPath is required for artifact browser guests.");
}

function defaultCreateGuest(input) {
  return {
    input,
    webContents: {
      on() {},
      setWindowOpenHandler() {},
    },
  };
}

function normalizeAllowlistScope(value) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error("Browser guest allowlistScope is required.");
  }
  return value.trim();
}

function normalizeIdentity(value) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error("Browser guest identity is required.");
  }
  return value.trim();
}

function normalizeSurfaceId(value) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error("Browser guest surface id is required.");
  }
  return value.trim();
}

function positiveInteger(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return null;
  return Math.round(numeric);
}

module.exports = {
  createBrowserGuestHost,
  guardBrowserGuestNavigation,
};
