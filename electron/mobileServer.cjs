"use strict";

const { once } = require("node:events");
const { createHash, randomUUID } = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { pipeline } = require("node:stream/promises");
const { createMobilePeer, MAX_FRAME } = require("./mobilePeer.cjs");

// Public application identity only. The Gateway reads one owner-only JSON
// file per application. Closing a window is not opting out of mobile.
const androidApp = [
  {
    packageName: "io.egregorelabs.lens.phone",
    sha256CertFingerprint: "90:EF:57:C9:A5:F0:A6:E3:50:9A:82:87:C8:84:4A:71:07:A4:FF:AA:C1:0D:AC:6C:9E:5A:BC:2E:CE:24:41:0D",
  },
  {
    packageName: "io.egregorelabs.lens.phone",
    sha256CertFingerprint: "46:F8:59:B2:97:DC:F4:52:3F:A7:84:A7:42:D8:B7:D5:6B:5F:87:50:B7:CE:46:D6:9E:04:70:3C:AC:E3:46:34",
  },
];

function syncAndroidAppLink(env, enabled) {
  if (process.platform === "win32") return;
  const home = env.NEXUS_HOME?.trim() || path.join(env.HOME || os.homedir(), ".nexus");
  const dir = path.join(home, "android-app-links.d");
  const file = path.join(dir, "lens.json");
  const unsafe = () => { throw new Error("Lens Android app link requires a private, non-symlinked Nexus registration path."); };
  if (!path.isAbsolute(home) || home.split("/").includes("..") || dir === "/android-app-links.d") unsafe();
  const uid = process.getuid();
  // Walk from the root so even a broken link is rejected before mkdir.
  const stat = name => fs.lstatSync(name, { throwIfNoEntry: false });
  let parent = "/";
  for (const component of dir.slice(1).split("/")) {
    parent = path.join(parent, component);
    const existing = stat(parent);
    if (!existing) {
      if (!enabled) return;
      fs.mkdirSync(parent, { mode: 0o700 });
    } else if (!existing.isDirectory()) unsafe();
  }
  const folder = stat(dir);
  if (!folder?.isDirectory() || folder.uid !== uid || (folder.mode & 0o777) !== 0o700 ||
      fs.realpathSync(dir) !== dir) unsafe();
  const old = stat(file);
  if (old && (!old.isFile() || old.uid !== uid || old.nlink !== 1)) unsafe();
  if (!enabled) {
    if (old) fs.unlinkSync(file);
    return;
  }
  // The Gateway scans *.json concurrently. Publish only a complete entry.
  const temp = path.join(dir, `.lens-${randomUUID()}.tmp`);
  const fd = fs.openSync(temp, "wx", 0o600);
  try {
    try {
      fs.writeFileSync(fd, JSON.stringify(androidApp) + "\n");
      fs.fchmodSync(fd, 0o600);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temp, file);
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  }
}

const types = {
  ".webmanifest": "application/manifest+json",
  ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".mjs": "text/javascript",
  ".css": "text/css", ".json": "application/json", ".wasm": "application/wasm",
  ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".webp": "image/webp", ".gif": "image/gif", ".ico": "image/x-icon",
  ".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf", ".otf": "font/otf",
};

// The gateway validates the browser session and Origin. Only its fixed local
// request shape is accepted here; the private socket is the trust boundary.
function isGateway(req) {
  return req.headers.host === "localhost" && req.headers.origin === undefined;
}

// Same immutable namespace as Android's Relay.asset. Never recover an entry
// document, a data file, or an arbitrary file from another release.
const hashedAsset = /^[A-Za-z0-9_-][A-Za-z0-9_.-]*-[A-Za-z0-9_-]{8}\.(?:js|mjs|css|woff2|wasm|png|svg|webp)$/;
const graceMs = 24 * 60 * 60 * 1000;

// The socket owner rotates the snapshot. A packager upgrading a pre-snapshot
// host can also seed this once from the outgoing renderer while Lens is down.
async function seedMobileAssets(dist, socketPath) {
  const io = fs.promises;
  const entry = path.join(dist, "index.html");
  if (await io.realpath(entry) !== entry || !(await io.lstat(entry)).isFile()) {
    throw new Error("Invalid mobile renderer entry.");
  }
  const root = socketPath + ".assets";
  for (const dir of [path.dirname(socketPath), root]) {
    if (dir === root) await io.mkdir(dir, { recursive: true, mode: 0o700 });
    const stat = await io.lstat(dir);
    if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o700 ||
        await io.realpath(dir) !== dir) throw new Error("Invalid mobile asset cache.");
  }
  const source = path.join(dist, "assets");
  const files = [];
  if (fs.lstatSync(source, { throwIfNoEntry: false })?.isDirectory()) {
    for (const file of await io.readdir(source, { withFileTypes: true })) {
      if (file.isFile() && hashedAsset.test(file.name)) files.push(file.name);
    }
  }
  if (files.length > 4096) throw new Error("Too many mobile assets.");
  const id = createHash("sha256").update(await io.readFile(entry))
    .update(JSON.stringify(files.sort())).digest("hex");
  const active = path.join(root, "active-" + id);
  const stage = path.join(root, "staging");
  let old, previous;
  for (const name of await io.readdir(root)) {
    const file = path.join(root, name);
    if (/^active-[a-f0-9]{64}$/.test(name)) old = file;
    if (/^previous-\d{13}$/.test(name)) {
      previous = { dir: file, expires: Number(name.slice(9)) };
    }
  }
  if (previous && (old !== active || previous.expires <= Date.now())) {
    await io.rm(previous.dir, { recursive: true, force: true });
    previous = null;
  }
  if (old === active) return previous;
  await io.rm(stage, { recursive: true, force: true });
  await io.mkdir(stage, { mode: 0o700 });
  try {
    let bytes = 0;
    for (const name of files) {
      const file = path.join(source, name);
      const stat = await io.lstat(file);
      bytes += stat.size;
      if (bytes > 64 * 1024 * 1024) throw new Error("Mobile assets exceed snapshot limit.");
      if (!stat.isFile() || await io.realpath(file) !== file) continue;
      await io.copyFile(file, path.join(stage, name), fs.constants.COPYFILE_FICLONE);
    }
    if (old) {
      const expires = Date.now() + graceMs;
      previous = { dir: path.join(root, "previous-" + expires), expires };
      await io.rename(old, previous.dir);
    }
    await io.rename(stage, active);
    return previous;
  } finally {
    await io.rm(stage, { recursive: true, force: true });
  }
}

// Observe completion of the desktop-to-Gateway hop only. Neither the request
// path nor the query string is safe to emit, even for a fingerprinted asset.
function traceStaticTransfer(relative, res) {
  let asset;
  if (relative === "index.html") asset = "entry";
  else if (relative === "needs-you-worker.js") asset = "worker";
  else if (relative.startsWith("assets/") && hashedAsset.test(relative.slice(7))) {
    const name = relative.slice(7);
    const kind = /^(main|index|mobileEntry)-[A-Za-z0-9_-]{8}\./.exec(name)?.[1] ?? "chunk";
    asset = kind + path.extname(name);
  } else return;

  const start = performance.now();
  // close also fires after finish. Report exactly once, including early aborts.
  res.once("close", () => {
    const complete = res.writableFinished;
    const expectedBytes = Number(res.getHeader("content-length") ?? 0);
    try {
      console.info("lens-static", JSON.stringify({
        hop: "desktop", asset, at: Date.now(), status: res.headersSent ? res.statusCode : null,
        event: complete ? "finish" : "premature_close", durationMs: Math.round(performance.now() - start),
        bytes: complete ? expectedBytes : null, expectedBytes,
      }));
    } catch { /* Diagnostics cannot interrupt delivery. */ }
  });
}

async function serve(dist, grace, req, res) {
  if (!isGateway(req)) return res.writeHead(403).end();
  if (req.method !== "GET" && req.method !== "HEAD") return res.writeHead(405).end();
  try {
    const { prefix, serveMockup } = require("./mobileMockups.cjs");
    if (req.url.startsWith(prefix)) return await serveMockup(req, res);
    const url = decodeURIComponent(req.url.split("?")[0]);
    if (!url.startsWith("/lens/")) return res.writeHead(404).end();
    const relative = url.slice(6) || "index.html";
    if (req.method === "GET") traceStaticTransfer(relative, res);
    const type = types[path.extname(relative)];
    if (!type || relative.includes("\\") || relative.split("/").some(p => !p || p.startsWith("."))) {
      return res.writeHead(404).end();
    }
    let file = path.join(dist, relative);
    try {
      if (await fs.promises.realpath(file) !== file) return res.writeHead(404).end();
    } catch (error) {
      const name = relative.slice(7);
      if (error.code !== "ENOENT" || !relative.startsWith("assets/") || !hashedAsset.test(name)) throw error;
      const previous = await grace;
      if (!previous || Date.now() >= previous.expires) throw error;
      file = path.join(previous.dir, name);
      if (await fs.promises.realpath(file) !== file) throw error;
    }
    const stat = await fs.promises.stat(file);
    if (!stat.isFile()) return res.writeHead(404).end();
    res.setHeader("Content-Length", stat.size);
    res.writeHead(200, {
      "Content-Type": type, "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
    });
    if (req.method === "HEAD") return res.end();
    await pipeline(fs.createReadStream(file), res);
  } catch {
    if (!res.headersSent) res.writeHead(404).end();
    else res.destroy();
  }
}

// The daily launcher moves dist beside host in the same fingerprinted
// release. Never substitute a sibling for a present (even broken) dist.
function mobileDist(dist) {
  const host = path.dirname(dist);
  const release = path.dirname(host);
  if (path.basename(dist) === "dist" && path.basename(host) === "host" &&
      /^[a-f0-9]{64}$/.test(path.basename(release)) &&
      !fs.lstatSync(dist, { throwIfNoEntry: false })) {
    const renderer = path.join(release, "renderer");
    if (!fs.lstatSync(host).isDirectory() || !fs.lstatSync(renderer).isDirectory()) {
      throw new Error("Invalid Lens release layout.");
    }
    return fs.realpathSync(renderer);
  }
  return fs.realpathSync(dist);
}

function bindUnixSocketOnce(server, socketPath) {
  return new Promise((resolve, reject) => {
    const onListening = () => {
      server.removeListener("error", onError);
      resolve();
    };
    const onError = (error) => {
      server.removeListener("listening", onListening);
      reject(error);
    };
    server.once("listening", onListening);
    server.once("error", onError);
    server.listen({ path: socketPath });
  });
}

function probeUnixSocket(socketPath, timeoutMs = 1000) {
  return new Promise((resolve) => {
    let settled = false;
    const probe = net.createConnection({ path: socketPath });
    const finish = (status) => {
      if (settled) return;
      settled = true;
      probe.removeAllListeners();
      probe.destroy();
      resolve(status);
    };
    probe.setTimeout(timeoutMs, () => finish("timeout"));
    probe.once("connect", () => finish("active"));
    probe.once("error", (error) => {
      if (error && error.code === "ECONNREFUSED") finish("stale");
      else if (error && error.code === "ENOENT") finish("gone");
      else finish("error");
    });
  });
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists under another user; treat as alive (fail closed).
    return Boolean(error && error.code === "EPERM");
  }
}

function acquireSocketRecoveryLock(socketPath, uid) {
  const lockPath = socketPath + ".lock";
  const tryCreate = () => {
    const fd = fs.openSync(lockPath, "wx", 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }) + "\n");
      fs.fchmodSync(fd, 0o600);
    } finally {
      fs.closeSync(fd);
    }
    return () => {
      try {
        fs.unlinkSync(lockPath);
      } catch {
        // Best-effort cleanup; lock is already released or gone.
      }
    };
  };
  try {
    return tryCreate();
  } catch (error) {
    if (!error || error.code !== "EEXIST") return null;
    // Only clear a stale lockfile if it is a regular owner-only file whose holder PID is dead.
    const stat = fs.lstatSync(lockPath, { throwIfNoEntry: false });
    if (!stat || !stat.isFile() || stat.uid !== uid || stat.nlink !== 1) return null;
    let holderPid = 0;
    try {
      const parsed = JSON.parse(fs.readFileSync(lockPath, "utf8"));
      holderPid = Number(parsed?.pid);
    } catch {
      // Unparseable lockfile: only treat as stale if older than 10s.
      if (Date.now() - stat.mtimeMs < 10_000) return null;
    }
    if (holderPid > 0 && isProcessAlive(holderPid)) return null;
    try {
      fs.unlinkSync(lockPath);
    } catch {
      return null;
    }
    try {
      return tryCreate();
    } catch {
      return null;
    }
  }
}

function sameSocketIdentity(before, after) {
  return (
    after.isSocket() &&
    after.uid === before.uid &&
    after.dev === before.dev &&
    after.ino === before.ino &&
    after.ctimeNs === before.ctimeNs &&
    after.mtimeNs === before.mtimeNs
  );
}

async function listenUnixSocket(server, socketPath, options = {}) {
  try {
    await bindUnixSocketOnce(server, socketPath);
    return;
  } catch (error) {
    if (!error || error.code !== "EADDRINUSE") throw error;
    const uid = process.getuid();
    const uidBig = BigInt(uid);
    const releaseLock = acquireSocketRecoveryLock(socketPath, uid);
    if (!releaseLock) throw error;
    try {
      const before = fs.lstatSync(socketPath, { bigint: true, throwIfNoEntry: false });
      if (!before) {
        await bindUnixSocketOnce(server, socketPath);
        return;
      }
      // Fail closed on non-sockets (regular files, symlinks, dirs) or foreign-owned paths.
      if (!before.isSocket() || before.uid !== uidBig) throw error;
      const probeTimeoutMs =
        typeof options.probeTimeoutMs === "number" && options.probeTimeoutMs > 0
          ? options.probeTimeoutMs
          : 1000;
      const probeFn = typeof options._probeUnixSocket === "function" ? options._probeUnixSocket : probeUnixSocket;
      const status = await probeFn(socketPath, probeTimeoutMs);
      if (status === "gone") {
        await bindUnixSocketOnce(server, socketPath);
        return;
      }
      if (status !== "stale") {
        // Active listener, timeout, or ambiguous error: never displace the existing endpoint.
        throw error;
      }
      // Re-check socket identity (dev/ino/ctimeNs/mtimeNs) before unlinking to prevent TOCTOU races.
      const after = fs.lstatSync(socketPath, { bigint: true, throwIfNoEntry: false });
      if (!after) {
        await bindUnixSocketOnce(server, socketPath);
        return;
      }
      if (!sameSocketIdentity(before, after)) throw error;
      try {
        fs.unlinkSync(socketPath);
      } catch (unlinkError) {
        if (!unlinkError || unlinkError.code !== "ENOENT") throw error;
      }
      console.warn("Recovered stale mobile socket:", socketPath);
      await bindUnixSocketOnce(server, socketPath);
    } finally {
      releaseLock();
    }
  }
}

async function startMobileServer(options) {
  const env = options.env ?? process.env;
  // The private listener must exist before the first paired request. The
  // Gateway checks remote access and owner authorization before forwarding.
  const automatic = process.platform === "linux" && options.phoneChat && options.verifyPeer;
  if (env.LENS_MOBILE_ENABLED === "0" || (!automatic && env.LENS_MOBILE_ENABLED !== "1")) {
    syncAndroidAppLink(env, false);
    return null;
  }
  const { WebSocketServer } = require("ws");
  const socketPath = env.LENS_MOBILE_SOCKET ??
    path.join(os.homedir(), ".local", "state", "egregore-lens", "mobile", "lens.sock");
  if (process.platform === "win32" || !path.isAbsolute(socketPath) || Buffer.byteLength(socketPath) > 103) {
    throw new Error("Lens mobile requires an absolute Unix socket path of at most 103 bytes.");
  }
  const dir = path.dirname(socketPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o700 ||
      fs.realpathSync(dir) !== dir) {
    throw new Error("Lens mobile requires a private, owner-only directory (0700).");
  }
  const dist = mobileDist(options.dist);
  if (!fs.lstatSync(path.join(dist, "index.html")).isFile()) throw new Error("Missing Lens build.");
  let grace;
  const server = http.createServer((req, res) => void serve(dist, grace, req, res));
  server.maxConnections = 32;
  server.setTimeout(30_000);
  const sockets = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME, perMessageDeflate: false });
  const peers = new Map();
  const budget = { count: 0, bytes: 0 };
  const pendingPeers = new Set();
  server.on("upgrade", async (req, socket, head) => {
    if (!isGateway(req) || req.url !== "/lens/socket" || peers.size + pendingPeers.size >= 8) return socket.destroy();
    pendingPeers.add(socket);
    socket.on("error", () => socket.destroy());
    try {
      const current = await options.verifyPeer(socket);
      if (!current() || socket.destroyed || !server.listening) return socket.destroy();
      const watch = setInterval(() => { if (!current()) socket.destroy(); }, 500);
      socket.once("close", () => clearInterval(watch));
    } catch {
      return socket.destroy();
    } finally {
      pendingPeers.delete(socket);
    }
    socket.setTimeout(0);
    sockets.handleUpgrade(req, socket, head, ws => {
      peers.set(ws, createMobilePeer(ws, options, budget, options.phoneDiscussions));
      ws.once("close", () => peers.delete(ws));
    });
  });

  // Recover only a verified stale owned Unix socket (ECONNREFUSED + unchanged inode);
  // never displace an active listener, symlink, regular file, or foreign-owned path.
  await listenUnixSocket(server, socketPath, options);
  try {
    fs.chmodSync(socketPath, 0o600);
    syncAndroidAppLink(env, true);
    grace = seedMobileAssets(dist, socketPath).catch(error => {
      console.warn("Mobile asset retention unavailable:", error.code ?? error.message);
      return null;
    });
    await grace;
  } catch (error) {
    server.close();
    throw error;
  }
  return {
    publish(event, payload) {
      for (const peer of peers.values()) peer.publish(event, payload);
    },
    close() {
      if (!server.listening) return;
      server.close();
      server.closeAllConnections();
      for (const socket of pendingPeers) socket.destroy();
      for (const [ws, peer] of peers) {
        peer.close();
        ws.terminate();
      }
      sockets.close();
    },
  };
}

module.exports = { startMobileServer, seedMobileAssets };
