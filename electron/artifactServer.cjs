const fs = require("node:fs");
const fsp = require("node:fs/promises");
const http = require("node:http");
const path = require("node:path");

const ARTIFACT_PORTS = Object.freeze({
  lens: 17631,
  project: 17632,
});

function stableArtifactPort(scope) {
  const port = ARTIFACT_PORTS[scope];
  if (!port) throw new Error(`Unknown artifact server scope: ${scope}`);
  return port;
}

function createArtifactServerRegistry(options = {}) {
  const ports = {
    lens: options.lensPort || ARTIFACT_PORTS.lens,
    project: options.projectPort || ARTIFACT_PORTS.project,
  };
  const allowedOrigins = new Set(options.allowedOrigins || []);
  const roots = {
    lens: [],
    project: [],
  };
  const servers = new Map();
  const localhost = new Map();

  function registerRoot(scope, rootPath) {
    assertScope(scope);
    const resolved = fs.realpathSync(path.resolve(rootPath));
    if (!roots[scope].includes(resolved)) roots[scope].push(resolved);
    return { scope, root: resolved, port: ports[scope] };
  }

  function listRoots(scope) {
    assertScope(scope);
    return roots[scope].map((root) => ({ scope, root, port: ports[scope] }));
  }

  function urlForPath(scope, filePath) {
    assertScope(scope);
    const resolved = fs.realpathSync(path.resolve(filePath));
    assertInsideRoots(scope, resolved);
    return `http://127.0.0.1:${ports[scope]}/files/${encodeURIComponent(resolved)}`;
  }

  async function start(scope) {
    assertScope(scope);
    if (servers.has(scope)) return { scope, port: ports[scope] };
    const server = http.createServer((request, response) => {
      void handleRequest(scope, request, response);
    });
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(ports[scope], "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    servers.set(scope, server);
    return { scope, port: ports[scope] };
  }

  async function stop(scope) {
    assertScope(scope);
    const server = servers.get(scope);
    if (!server) return;
    await new Promise((resolve) => server.close(resolve));
    servers.delete(scope);
  }

  function registerLocalhost(entry) {
    const normalized = normalizeLocalhostEntry(entry);
    localhost.set(normalized.port, normalized);
    return normalized;
  }

  function unregisterLocalhost(port) {
    localhost.delete(Number(port));
  }

  function listLocalhost() {
    return Array.from(localhost.values()).sort((a, b) => a.port - b.port);
  }

  async function handleRequest(scope, request, response) {
    try {
      const url = new URL(request.url || "/", `http://127.0.0.1:${ports[scope]}`);
      if (request.method !== "GET" && request.method !== "HEAD") {
        response.writeHead(405);
        response.end("Method not allowed");
        return;
      }
      if (!url.pathname.startsWith("/files/")) {
        response.writeHead(404);
        response.end("Not found");
        return;
      }
      const requested = decodeURIComponent(url.pathname.slice("/files/".length));
      const resolved = await fsp.realpath(path.resolve(requested));
      assertInsideRoots(scope, resolved);
      const stat = await fsp.stat(resolved);
      if (!stat.isFile()) {
        response.writeHead(404);
        response.end("Not found");
        return;
      }
      response.writeHead(200, {
        ...corsHeadersFor(request),
        "content-type": mimeForPath(resolved),
        "content-length": stat.size,
        "x-content-type-options": "nosniff",
      });
      if (request.method === "HEAD") {
        response.end();
        return;
      }
      fs.createReadStream(resolved).pipe(response);
    } catch (error) {
      response.writeHead(error && error.code === "ENOENT" ? 404 : 403);
      response.end("Forbidden");
    }
  }

  function assertInsideRoots(scope, resolvedPath) {
    if (roots[scope].some((root) => isInside(root, resolvedPath))) return;
    throw new Error(`Artifact path is outside registered ${scope} roots.`);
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
    listRoots,
    urlForPath,
    start,
    stop,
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

function isInside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === "" || (relative && !relative.startsWith("..") && !path.isAbsolute(relative));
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
  return "application/octet-stream";
}

module.exports = {
  createArtifactServerRegistry,
  stableArtifactPort,
};
