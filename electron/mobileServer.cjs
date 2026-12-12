"use strict";

const { once } = require("node:events");
const { randomUUID } = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { pipeline } = require("node:stream/promises");
const { createMobilePeer, MAX_FRAME } = require("./mobilePeer.cjs");

// Public application identity only. The Gateway reads one owner-only JSON
// file per application. Closing a window is not opting out of mobile.
const androidApp = {
  packageName: "io.egregorelabs.lens.phone",
  sha256CertFingerprint: "90:EF:57:C9:A5:F0:A6:E3:50:9A:82:87:C8:84:4A:71:07:A4:FF:AA:C1:0D:AC:6C:9E:5A:BC:2E:CE:24:41:0D",
};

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

async function serve(dist, req, res) {
  if (!isGateway(req)) return res.writeHead(403).end();
  if (req.method !== "GET" && req.method !== "HEAD") return res.writeHead(405).end();
  try {
    const url = decodeURIComponent(req.url.split("?")[0]);
    if (!url.startsWith("/lens/")) return res.writeHead(404).end();
    const relative = url.slice(6) || "index.html";
    const type = types[path.extname(relative)];
    if (!type || relative.includes("\\") || relative.split("/").some(p => !p || p.startsWith("."))) {
      return res.writeHead(404).end();
    }
    const file = path.join(dist, relative);
    if (await fs.promises.realpath(file) !== file) return res.writeHead(404).end();
    const stat = await fs.promises.stat(file);
    if (!stat.isFile()) return res.writeHead(404).end();
    res.writeHead(200, {
      "Content-Type": type, "Content-Length": stat.size, "X-Content-Type-Options": "nosniff",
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

async function startMobileServer(options) {
  const env = options.env ?? process.env;
  if (env.LENS_MOBILE_ENABLED !== "1") {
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
  const server = http.createServer((req, res) => void serve(dist, req, res));
  server.maxConnections = 32;
  server.setTimeout(30_000);
  const sockets = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME, perMessageDeflate: false });
  const peers = new Map();
  const budget = { count: 0, bytes: 0 };
  server.on("upgrade", (req, socket, head) => {
    if (!isGateway(req) || req.url !== "/lens/socket" || peers.size >= 8) return socket.destroy();
    socket.setTimeout(0);
    sockets.handleUpgrade(req, socket, head, ws => {
      peers.set(ws, createMobilePeer(ws, options, budget));
      ws.once("close", () => peers.delete(ws));
    });
  });

  // Never remove an existing path (including another running Lens's socket).
  server.listen({ path: socketPath });
  await once(server, "listening");
  try {
    fs.chmodSync(socketPath, 0o600);
    syncAndroidAppLink(env, true);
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
      for (const [ws, peer] of peers) {
        peer.close();
        ws.terminate();
      }
      sockets.close();
    },
  };
}

module.exports = { startMobileServer };
