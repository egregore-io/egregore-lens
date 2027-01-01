const crypto = require("node:crypto");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { pipeline } = require("node:stream");

const ARTIFACT_PORTS = Object.freeze({
  lens: 17631,
  project: 17632,
});

const ALLOWED_IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/svg+xml",
  "image/gif",
  "image/avif",
  "image/apng",
  "image/x-icon",
  "image/bmp",
]);

const STATIC_FORBIDDEN_ROOTS = [
  "/",
  "/etc",
  "/var",
  "/usr",
  "/bin",
  "/sbin",
  "/lib",
  "/proc",
  "/sys",
  "/dev",
  "/root",
  "/tmp",
];

function buildForbiddenRoots() {
  const forbidden = new Set();
  const candidates = [
    ...STATIC_FORBIDDEN_ROOTS,
    os.homedir(),
    os.tmpdir(),
  ];
  for (const candidate of candidates) {
    if (!candidate) continue;
    const resolved = path.resolve(candidate);
    forbidden.add(resolved);
    try {
      forbidden.add(fs.realpathSync(resolved));
    } catch {
      // Path may not exist on this OS; keep its resolved form.
    }
  }
  return forbidden;
}

function stableArtifactPort(scope) {
  const port = ARTIFACT_PORTS[scope];
  if (!port) throw new Error(`Unknown artifact server scope: ${scope}`);
  return port;
}

function normalizeMode(options) {
  if (options && (options.mode === "images" || options.imagesOnly === true)) {
    return "images";
  }
  return "all";
}

function createArtifactServerRegistry(options = {}) {
  const { onLocalhostChange } = options;
  const requestedPorts = {
    lens: options.lensPort ?? 0,
    project: options.projectPort ?? 0,
  };
  const boundPorts = {
    lens: options.lensPort ?? 0,
    project: options.projectPort ?? 0,
  };
  const allowedOrigins = new Set(options.allowedOrigins || []);
  const forbiddenRoots = buildForbiddenRoots();
  const registrationsByKey = new Map();
  const registrationsByToken = new Map();
  const servers = new Map();
  const localhost = new Map();

  function assertSafeRoot(canonicalRoot) {
    if (forbiddenRoots.has(canonicalRoot)) {
      throw new Error(`Refusing to register broad or system artifact root: ${canonicalRoot}`);
    }
  }

  function registerRoot(scope, rootPath, regOptions) {
    assertScope(scope);
    const resolved = fs.realpathSync(path.resolve(rootPath));
    assertSafeRoot(resolved);
    const mode = normalizeMode(regOptions);
    const key = `${scope}\0${resolved}\0${mode}`;
    let entry = registrationsByKey.get(key);
    if (!entry) {
      const token = crypto.randomBytes(24).toString("hex");
      entry = { scope, root: resolved, mode, token };
      registrationsByKey.set(key, entry);
      registrationsByToken.set(`${scope}\0${token}`, entry);
    }
    return {
      scope,
      root: entry.root,
      mode: entry.mode,
      token: entry.token,
      port: boundPorts[scope],
    };
  }

  function unregisterRoot(scope, rootPath, regOptions) {
    assertScope(scope);
    let resolved;
    try {
      resolved = fs.realpathSync(path.resolve(rootPath));
    } catch {
      resolved = path.resolve(rootPath);
    }
    const specificMode =
      regOptions && (regOptions.mode !== undefined || regOptions.imagesOnly !== undefined)
        ? normalizeMode(regOptions)
        : null;
    const modesToRemove = specificMode ? [specificMode] : ["all", "images"];
    let removed = false;
    for (const mode of modesToRemove) {
      const key = `${scope}\0${resolved}\0${mode}`;
      const entry = registrationsByKey.get(key);
      if (!entry) continue;
      registrationsByKey.delete(key);
      registrationsByToken.delete(`${scope}\0${entry.token}`);
      removed = true;
    }
    return removed;
  }

  function listRoots(scope) {
    assertScope(scope);
    const results = [];
    for (const entry of registrationsByKey.values()) {
      if (entry.scope !== scope) continue;
      results.push({
        scope: entry.scope,
        root: entry.root,
        mode: entry.mode,
        port: boundPorts[scope],
      });
    }
    return results;
  }

  function urlForPath(scope, filePath, rootPath, urlOptions) {
    assertScope(scope);
    const port = boundPorts[scope];
    if (!port) {
      throw new Error(`Artifact server for ${scope} scope is not started.`);
    }
    const mode = normalizeMode(urlOptions);
    const resolved = fs.realpathSync(path.resolve(filePath));
    const stat = fs.statSync(resolved);
    if (!stat.isFile()) {
      throw new Error("Artifact path is not a file.");
    }

    let entry;
    if (rootPath !== undefined && rootPath !== null) {
      if (typeof rootPath !== "string" || !rootPath.trim()) {
        throw new Error("Artifact root path must be a non-empty string.");
      }
      const resolvedRoot = fs.realpathSync(path.resolve(rootPath));
      entry = registrationsByKey.get(`${scope}\0${resolvedRoot}\0${mode}`);
      if (!entry) {
        throw new Error(`Artifact root is not registered in ${scope} scope.`);
      }
      if (!isInside(entry.root, resolved)) {
        throw new Error(`Artifact path is outside root ${entry.root}.`);
      }
      if (
        hasDotSegment(entry.root, resolved) ||
        hasDotSegment(path.resolve(rootPath), path.resolve(filePath))
      ) {
        throw new Error(`Artifact path contains a hidden dot segment inside ${entry.root}.`);
      }
    } else {
      entry = findMatchingRegistration(scope, resolved, mode);
      if (!entry) {
        throw new Error(`Artifact path is outside registered ${scope} roots.`);
      }
      if (
        hasDotSegment(entry.root, resolved) ||
        hasDotSegment(entry.root, path.resolve(filePath))
      ) {
        throw new Error(`Artifact path contains a hidden dot segment inside ${entry.root}.`);
      }
    }

    if (entry.mode === "images" && !ALLOWED_IMAGE_MIMES.has(mimeForPath(resolved))) {
      throw new Error("Artifact MIME type is not allowed for image-only root.");
    }

    return `http://127.0.0.1:${port}/${entry.token}/files/${encodeURIComponent(resolved)}`;
  }

  function findMatchingRegistration(scope, resolvedPath, mode) {
    let best = null;
    for (const entry of registrationsByKey.values()) {
      if (entry.scope !== scope || entry.mode !== mode) continue;
      if (!isInside(entry.root, resolvedPath)) continue;
      if (!best || entry.root.length > best.root.length) {
        best = entry;
      }
    }
    return best;
  }

  async function start(scope) {
    assertScope(scope);
    if (servers.has(scope)) return { scope, port: boundPorts[scope] };
    const server = http.createServer((request, response) => {
      void handleRequest(scope, request, response);
    });
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(requestedPorts[scope], "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    const addr = server.address();
    boundPorts[scope] =
      addr && typeof addr === "object" && typeof addr.port === "number"
        ? addr.port
        : requestedPorts[scope];
    servers.set(scope, server);
    return { scope, port: boundPorts[scope] };
  }

  async function stop(scope) {
    assertScope(scope);
    const server = servers.get(scope);
    if (!server) return;
    if (typeof server.closeAllConnections === "function") {
      server.closeAllConnections();
    }
    await new Promise((resolve) => server.close(resolve));
    servers.delete(scope);
    boundPorts[scope] = requestedPorts[scope];
  }

  async function stopAll() {
    const activeScopes = Array.from(servers.keys());
    await Promise.all(activeScopes.map((scope) => stop(scope)));
  }

  function registerLocalhost(entry) {
    const normalized = normalizeLocalhostEntry(entry);
    localhost.set(normalized.port, normalized);
    onLocalhostChange?.();
    return normalized;
  }

  function unregisterLocalhost(port) {
    if (localhost.delete(Number(port))) onLocalhostChange?.();
  }

  function listLocalhost() {
    return Array.from(localhost.values()).sort((a, b) => a.port - b.port);
  }

  async function handleRequest(scope, request, response) {
    try {
      if (request.method !== "GET" && request.method !== "HEAD") {
        response.writeHead(405);
        response.end("Method not allowed");
        return;
      }
      const origin = request.headers.origin;
      if (origin !== undefined && origin !== "null" && !allowedOrigins.has(origin)) {
        response.writeHead(403);
        response.end("Forbidden");
        return;
      }
      const url = new URL(request.url || "/", `http://127.0.0.1:${boundPorts[scope] || 1}`);
      const match = /^\/([a-f0-9]{48})\/files\/(.+)$/.exec(url.pathname);
      if (!match) {
        response.writeHead(403);
        response.end("Forbidden");
        return;
      }
      const token = match[1];
      const entry = registrationsByToken.get(`${scope}\0${token}`);
      if (!entry) {
        response.writeHead(403);
        response.end("Forbidden");
        return;
      }
      const requested = decodeURIComponent(match[2]);
      const resolved = await fsp.realpath(path.resolve(requested));
      if (!isInside(entry.root, resolved)) {
        throw new Error(`Artifact path is outside root ${entry.root}.`);
      }
      if (
        hasDotSegment(entry.root, resolved) ||
        hasDotSegment(entry.root, path.resolve(requested))
      ) {
        throw new Error(`Artifact path contains a hidden dot segment inside ${entry.root}.`);
      }
      const stat = await fsp.stat(resolved);
      if (!stat.isFile()) {
        response.writeHead(403);
        response.end("Forbidden");
        return;
      }
      const contentType = mimeForPath(resolved);
      if (entry.mode === "images" && !ALLOWED_IMAGE_MIMES.has(contentType)) {
        response.writeHead(403);
        response.end("Forbidden");
        return;
      }
      const part = requestedPart(request.headers.range, stat.size);
      if (part === null) {
        response.writeHead(416, { "content-range": `bytes */${stat.size}` });
        response.end();
        return;
      }
      response.writeHead(part ? 206 : 200, {
        ...corsHeadersFor(request),
        "content-type": contentType,
        "content-length": part ? part.end - part.start + 1 : stat.size,
        "accept-ranges": "bytes",
        ...(part && { "content-range": `bytes ${part.start}-${part.end}/${stat.size}` }),
        "x-content-type-options": "nosniff",
        "content-security-policy": "default-src 'none'; sandbox",
        "cache-control": "no-store",
      });
      if (request.method === "HEAD") {
        response.end();
        return;
      }
      // A player that jumps drops the answer it was reading: the file is closed with it.
      if (response.destroyed) return;
      pipeline(fs.createReadStream(resolved, part), response, () => {});
    } catch (error) {
      if (response.headersSent) {
        response.destroy();
        return;
      }
      response.writeHead(error && error.code === "ENOENT" ? 404 : 403);
      response.end("Forbidden");
    }
  }

  function corsHeadersFor(request) {
    const origin = request.headers.origin;
    if (!origin || !allowedOrigins.has(origin)) return {};
    return {
      "access-control-allow-origin": origin,
      "vary": "Origin",
    };
  }

  return {
    registerRoot,
    unregisterRoot,
    listRoots,
    urlForPath,
    start,
    stop,
    stopAll,
    registerLocalhost,
    unregisterLocalhost,
    listLocalhost,
  };
}

function assertScope(scope) {
  if (scope !== "lens" && scope !== "project") {
    throw new Error(`Unknown artifact server scope: ${scope}`);
  }
}

/** The one part of a file that is asked for: undefined for all of it, null when the file does not reach that far. */
function requestedPart(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header ?? "");
  if (!match || (!match[1] && !match[2])) return undefined;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  return start > end ? null : { start, end };
}

function isInside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === "" || (relative && !relative.startsWith("..") && !path.isAbsolute(relative));
}

function hasDotSegment(root, candidate) {
  const relative = path.relative(root, candidate);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    return false;
  }
  return relative.split(path.sep).some((segment) => segment.startsWith("."));
}

function normalizeLocalhostEntry(entry) {
  const port = Number(entry && entry.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("Localhost tracker entry requires a valid port.");
  }
  return {
    port,
    owner: String(entry.owner || "unknown"),
    purpose: String(entry.purpose || "unspecified"),
    pid: entry.pid == null ? null : Number(entry.pid),
  };
}

function mimeForPath(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".html" || ext === ".htm") return "text/html; charset=utf-8";
  if (ext === ".css") return "text/css; charset=utf-8";
  if (ext === ".js" || ext === ".mjs") return "text/javascript; charset=utf-8";
  if (ext === ".json") return "application/json; charset=utf-8";
  if (ext === ".pdf") return "application/pdf";
  if (ext === ".png") return "image/png";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".webp") return "image/webp";
  if (ext === ".svg") return "image/svg+xml";
  if (ext === ".gif") return "image/gif";
  if (ext === ".avif") return "image/avif";
  if (ext === ".apng") return "image/apng";
  if (ext === ".ico") return "image/x-icon";
  if (ext === ".bmp") return "image/bmp";
  if (ext === ".mp4" || ext === ".m4v" || ext === ".mov") return "video/mp4";
  if (ext === ".webm" || ext === ".mkv") return "video/webm";
  if (ext === ".ogv") return "video/ogg";
  return "application/octet-stream";
}

module.exports = {
  createArtifactServerRegistry,
  stableArtifactPort,
};
