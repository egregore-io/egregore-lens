"use strict";

const { execFile: defaultExecFile, spawn: defaultSpawn } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const https = require("node:https");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { bundledPluginEnv, ensureBundledPlugins } = require("./bundledPlugins.cjs");
const { stopChildGracefully } = require("./bridgeShutdown.cjs");
const {
  createWindowsServiceController,
  resolveRuntimeRoot,
} = require("./nexusRuntimeStore.cjs");

const MAX_STDERR_TAIL_BYTES = 8192;
const MAX_HEALTH_BODY_BYTES = 8192;

const KNOWN_STDERR_SIGNATURES = [
  {
    code: "recording_hotcache_permissions_invalid",
    pattern: /recording_hotcache_permissions_invalid/i,
    text: "recording_hotcache_permissions_invalid: Nexus recording folder permissions are not private to your Windows account.",
    includeSid: true,
  },
  {
    code: "recording_permissions_invalid",
    pattern: /recording_permissions_invalid|windows_acl/i,
    text: "recording_permissions_invalid: Nexus private folder permissions check failed.",
    includeSid: true,
  },
  {
    code: "history_content_conflict",
    pattern: /history[\s_-]+content[\s_-]+conflict/i,
    text: "history content conflict: Nexus found a conflict in older chat history.",
  },
  {
    code: "incompatible_store_schema",
    pattern: /unsupported nexus database schema|unrecognized non-empty nexus database|pre-release migration ladder/i,
    text: "unsupported Nexus database schema: Nexus cannot open the older database format in this store.",
  },
  {
    code: "corrupt_store_database",
    pattern: /database disk image is malformed|file is not a database/i,
    text: "corrupt_store_database: Nexus database file is unreadable or corrupt.",
  },
  {
    code: "proxy_unavailable",
    pattern: /proxy_unavailable/i,
    text: "proxy_unavailable: Nexus local proxy could not start.",
    includeProxyReason: true,
  },
  {
    code: "port_in_use",
    pattern: /\bEADDRINUSE\b|address already in use/i,
    text: "port_in_use: Another process is already using the Nexus port.",
  },
  {
    code: "permission_denied",
    pattern: /\b(?:EACCES|EPERM)\b|access is denied/i,
    text: "permission_denied: Nexus did not have permission to access its local files or port.",
  },
  {
    code: "missing_runtime_file",
    pattern: /\bENOENT\b|cannot find the file/i,
    text: "missing_runtime_file: A required Nexus runtime file was missing.",
  },
  {
    code: "database_locked",
    pattern: /\bSQLITE_BUSY\b|database is locked/i,
    text: "database_locked: Nexus database is locked by another running process.",
  },
  {
    code: "runtime_sqlite_unavailable",
    pattern: /node:sqlite|\bERR_UNKNOWN_BUILTIN_MODULE\b/i,
    text: "runtime_sqlite_unavailable: Bundled Node runtime lacks built-in SQLite support.",
  },
  {
    code: "gateway_schema_parity_failed",
    pattern: /Gateway plugin\.db schema parity check failed/i,
    text: "gateway_schema_parity_failed: Gateway database schema does not match the running version.",
  },
  {
    code: "missing_db_column",
    pattern: /\bno such column\b/i,
    text: "missing_db_column: Nexus database is missing a required column after upgrade.",
  },
  {
    code: "missing_db_table",
    pattern: /\bno such table\b/i,
    text: "missing_db_table: Nexus database is missing a required table after upgrade.",
  },
  {
    code: "plugin_digest_mismatch",
    pattern: /SHA-256 mismatch/i,
    text: "plugin_digest_mismatch: A bundled plugin or Gateway file failed integrity verification.",
  },
];

const KNOWN_PROXY_REASONS = [
  "port_in_use",
  "timeout",
  "acl_invalid",
  "permission_denied",
  "spawn_failed",
  "bind_failed",
  "not_ready",
  "connection_refused",
];

/**
 * Strict allowlist classifier for child stderr. Raw stderr is NEVER logged,
 * displayed, or copied: only known Nexus/Gateway error codes with fixed text
 * (plus safe Windows SIDs or known proxy reason codes) leave memory. Any
 * unrecognized stderr is summarized solely by its line count.
 */
function summarizeKnownDiagnostics(raw) {
  if (typeof raw !== "string" || !raw) return "";
  const lines = raw.split(/\r?\n/).filter((line) => line.trim().length > 0);
  if (lines.length === 0) return "";
  const matched = [];
  for (const sig of KNOWN_STDERR_SIGNATURES) {
    if (!sig.pattern.test(raw)) continue;
    let entry = sig.text;
    if (sig.includeSid) {
      const sids = Array.from(new Set(raw.match(/\bS-1-\d+(?:-\d+){1,15}\b/g) || [])).slice(0, 4);
      if (sids.length > 0) entry = `${entry} (SID: ${sids.join(", ")})`;
    }
    if (sig.includeProxyReason) {
      const proxyReason = KNOWN_PROXY_REASONS.find((code) => new RegExp(`\\b${code}\\b`, "i").test(raw));
      if (proxyReason) entry = `${entry} (${proxyReason})`;
    }
    matched.push(entry);
  }
  if (matched.length > 0) {
    return matched.join("; ");
  }
  return `unknown error, ${lines.length} ${lines.length === 1 ? "line" : "lines"}, kept only in memory`;
}

function sanitizeDiagnosticText(raw) {
  return summarizeKnownDiagnostics(raw);
}

function appendStderrTail(existing, chunk) {
  const next = `${existing}${typeof chunk === "string" ? chunk : chunk.toString("utf8")}`;
  return next.length > MAX_STDERR_TAIL_BYTES * 2
    ? next.slice(next.length - MAX_STDERR_TAIL_BYTES * 2)
    : next;
}

function parseSemverTuple(raw) {
  if (typeof raw !== "string") return null;
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(raw.trim());
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] || null,
  };
}

function isVersionOlder(detected, expected) {
  const a = parseSemverTuple(detected);
  const b = parseSemverTuple(expected);
  if (!a || !b) return false;
  if (a.major !== b.major) return a.major < b.major;
  if (a.minor !== b.minor) return a.minor < b.minor;
  if (a.patch !== b.patch) return a.patch < b.patch;
  return Boolean(a.prerelease && !b.prerelease);
}

function isOurGatewayHealthPayload(rawBody) {
  if (typeof rawBody !== "string" || !rawBody.trim()) return false;
  try {
    const parsed = JSON.parse(rawBody);
    return Boolean(
      parsed
      && typeof parsed === "object"
      && !Array.isArray(parsed)
      && parsed.store === "gateway"
      && typeof parsed.status === "string",
    );
  } catch {
    return false;
  }
}

function isIncompatibleStoreText(raw) {
  if (typeof raw !== "string" || !raw) return false;
  return /unsupported nexus database schema|unrecognized non-empty nexus database|pre-release migration ladder|database disk image is malformed|file is not a database/i.test(raw);
}

const NEXUS_VERSION_LOCK_FILE = "nexus-version-lock.json";
const NEXUS_BUNDLE_MANIFEST_FILE = "nexus-bundle-manifest.json";

const DEFAULT_HEALTH_PATH = "/api/v1/health";
const DEFAULT_STARTUP_POLL_MS = 150;
const DEFAULT_STARTUP_TIMEOUT_MS = process.platform === "win32" ? 45_000 : 15_000;
const DEFAULT_WIN32_FIRST_START_TIMEOUT_MS = 120_000;
const DEFAULT_HEALTH_INTERVAL_MS = 5_000;
const DEFAULT_HEALTH_TIMEOUT_MS = 2_000;
const DEFAULT_UNHEALTHY_THRESHOLD = 3;
// A process that ends is replaced at once. One that still runs and does not answer
// may be working: it is stopped only after a minute without any answer.
const DEFAULT_SILENT_THRESHOLD = 12;
const DEFAULT_INITIAL_BACKOFF_MS = 500;
const DEFAULT_MAX_BACKOFF_MS = 15_000;
const DEFAULT_CRASH_LOOP_WINDOW_MS = 60_000;
const DEFAULT_MAX_CRASH_LOOP_RESTARTS = 5;
const DEFAULT_HEALTHY_RESET_MS = 10_000;
// Nexus gives itself five seconds to shut down in order.
const DEFAULT_STOP_TIMEOUT_MS = 8_000;
const GATEWAY_STOP_TIMEOUT_MS = 1_500;
const PREVIOUS_STOP_MS = 6_500;

function readJsonFileSync(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

// The packaged child publishes a numeric loopback origin. Never copy the
// discovery record (which carries credentials) or use this hint for routing.
function bundledOrigin(value) {
  const match = typeof value === "string" && /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/.exec(value);
  return match && Number(match[1]) <= 65535 ? value : null;
}

function isExecutableSync(filePath) {
  try {
    const mode = process.platform === "win32" ? fs.constants.F_OK : fs.constants.X_OK;
    fs.accessSync(filePath, mode);
    return true;
  } catch {
    return false;
  }
}

function isValidIpcEndpointPath(socketPath, platform = process.platform) {
  if (!socketPath || typeof socketPath !== "string" || socketPath.includes("\0")) {
    return false;
  }
  if (platform === "win32") {
    if (/^\\\\\.\\pipe\\/i.test(socketPath)) {
      return /^\\\\\.\\pipe\\[^\\]+/i.test(socketPath);
    }
    return path.win32.isAbsolute(socketPath);
  }
  return path.isAbsolute(socketPath);
}

function sha256FileSync(filePath) {
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("hex");
}

function readVersionLock(rootDir) {
  const candidates = [
    path.join(rootDir, NEXUS_VERSION_LOCK_FILE),
    path.join(path.dirname(rootDir), "app", NEXUS_VERSION_LOCK_FILE),
  ];
  for (const lockPath of candidates) {
    const parsed = readJsonFileSync(lockPath);
    if (
      parsed &&
      typeof parsed === "object" &&
      parsed.schemaVersion === 1 &&
      typeof parsed.lensVersion === "string" &&
      parsed.lensVersion.trim() &&
      typeof parsed.nexusVersion === "string" &&
      parsed.nexusVersion.trim()
    ) {
      return { lock: parsed, lockPath };
    }
  }
  return null;
}

function candidateBundledNexusDirs(rootDir, env = process.env) {
  const list = [];
  if (env.LENS_BUNDLED_NEXUS_DIR && String(env.LENS_BUNDLED_NEXUS_DIR).trim()) {
    list.push(path.resolve(String(env.LENS_BUNDLED_NEXUS_DIR).trim()));
  }
  // Packaged Electron layout: `<outDir>/resources/app` -> `<outDir>/resources/nexus`
  list.push(path.join(path.dirname(rootDir), "nexus"));
  // Dev / unpacked layout: `<rootDir>/resources/nexus`
  list.push(path.join(rootDir, "resources", "nexus"));
  return Array.from(new Set(list));
}

/**
 * Resolve and verify the version-locked bundled Nexus runtime.
 *
 * Returns one of:
 * - `{ ok: true, bundleDir, binaryPath, manifest, versionLock }`
 * - `{ ok: false, reason: "unbundled", versionLock }`
 * - `{ ok: false, reason: "version_mismatch" | "manifest_invalid" | "binary_missing" | "checksum_mismatch", detail, bundleDir, versionLock, manifest }`
 */
function resolveBundledNexusRuntime({ rootDir, env = process.env, verifyChecksum = true } = {}) {
  const lockInfo = readVersionLock(rootDir);
  const versionLock = lockInfo ? lockInfo.lock : null;

  let bundleDir = null;
  for (const candidate of candidateBundledNexusDirs(rootDir, env)) {
    if (fs.existsSync(candidate)) {
      bundleDir = candidate;
      break;
    }
  }
  if (!bundleDir) {
    return {
      ok: false,
      reason: "unbundled",
      detail: "No bundled Nexus runtime directory found",
      bundleDir: null,
      versionLock,
      manifest: null,
    };
  }

  const manifestPath = path.join(bundleDir, NEXUS_BUNDLE_MANIFEST_FILE);
  const manifest = readJsonFileSync(manifestPath);
  if (!manifest || typeof manifest !== "object" || manifest.schemaVersion !== 1) {
    return {
      ok: false,
      reason: "manifest_invalid",
      detail: `Missing or invalid ${NEXUS_BUNDLE_MANIFEST_FILE} in ${bundleDir}`,
      bundleDir,
      versionLock,
      manifest: null,
    };
  }

  if (versionLock) {
    if (manifest.lensVersion !== versionLock.lensVersion) {
      return {
        ok: false,
        reason: "version_mismatch",
        detail: `Bundled Nexus lensVersion (${manifest.lensVersion}) does not match lock (${versionLock.lensVersion})`,
        bundleDir,
        versionLock,
        manifest,
      };
    }
    if (manifest.nexusVersion !== versionLock.nexusVersion) {
      return {
        ok: false,
        reason: "version_mismatch",
        detail: `Bundled Nexus version (${manifest.nexusVersion}) does not match lock (${versionLock.nexusVersion})`,
        bundleDir,
        versionLock,
        manifest,
      };
    }
  }

  const defaultRelBin = path.join("bin", process.platform === "win32" ? "nexus.exe" : "nexus");
  const relBin = typeof manifest.binary === "string" && manifest.binary.trim()
    ? manifest.binary.trim()
    : defaultRelBin;
  const binaryPath = path.resolve(bundleDir, relBin);
  let realBundle;
  try {
    realBundle = fs.realpathSync(bundleDir);
  } catch {
    realBundle = path.resolve(bundleDir);
  }
  if (
    !binaryPath.startsWith(path.resolve(bundleDir) + path.sep) ||
    !isExecutableSync(binaryPath)
  ) {
    return {
      ok: false,
      reason: "binary_missing",
      detail: `Bundled Nexus binary is missing or not executable at ${binaryPath}`,
      bundleDir: realBundle,
      versionLock,
      manifest,
    };
  }
  try {
    const realBin = fs.realpathSync(binaryPath);
    if (!realBin.startsWith(realBundle + path.sep)) {
      return {
        ok: false,
        reason: "binary_missing",
        detail: `Bundled Nexus binary escapes bundle root: ${binaryPath} -> ${realBin}`,
        bundleDir: realBundle,
        versionLock,
        manifest,
      };
    }
  } catch {
    return {
      ok: false,
      reason: "binary_missing",
      detail: `Bundled Nexus binary could not be resolved at ${binaryPath}`,
      bundleDir: realBundle,
      versionLock,
      manifest,
    };
  }

  if (verifyChecksum && typeof manifest.binarySha256 === "string" && manifest.binarySha256.trim()) {
    const actualSha = sha256FileSync(binaryPath);
    if (actualSha !== manifest.binarySha256.trim()) {
      return {
        ok: false,
        reason: "checksum_mismatch",
        detail: "Bundled Nexus binary SHA-256 does not match nexus-bundle-manifest.json",
        bundleDir: realBundle,
        versionLock,
        manifest,
      };
    }
  }

  return {
    ok: true,
    bundleDir: realBundle,
    binaryPath,
    manifest,
    versionLock,
  };
}

/** Windows has no SIGTERM: a signal ends the daemon at once. So it is asked over its own local connection. */
async function askDaemonToStop(nexusHome, pid) {
  const info = readJsonFileSync(path.join(nexusHome, "daemon-ipc-endpoint.json"));
  if (!info || info.pid !== pid || typeof info.path !== "string" || !isValidIpcEndpointPath(info.path)) {
    return Promise.reject(new Error("No connection to this daemon"));
  }
  const { askNexus } = require("./sharedDiscussionsHost.bundle.cjs");
  const { result } = await askNexus(info,
    { mode: "query", method: "local.daemon.shutdown", params: { processId: pid } }, undefined, 2_000);
  if (result?.accepted !== true) throw new Error("The daemon did not take the request");
}

/**
 * Probe the Nexus daemon AF_UNIX IPC endpoint declared in `$NEXUS_HOME/daemon-ipc-endpoint.json`.
 */
function probeDaemonIpcEndpoint(nexusHome, timeoutMs = DEFAULT_HEALTH_TIMEOUT_MS) {
  const endpointPath = path.join(nexusHome, "daemon-ipc-endpoint.json");
  let rawText;
  try {
    rawText = fs.readFileSync(endpointPath, "utf8");
  } catch (err) {
    const code = err && typeof err.code === "string" ? err.code : "";
    if (code === "ENOENT") {
      return Promise.resolve({ ok: false, reason: "endpoint_missing" });
    }
    if (code === "EACCES" || code === "EPERM") {
      return Promise.resolve({
        ok: false,
        reason: code,
        indeterminate: true,
        manifestUnreadable: true,
      });
    }
    return Promise.resolve({
      ok: false,
      reason: code || "endpoint_read_error",
      indeterminate: true,
    });
  }
  let info;
  try {
    info = JSON.parse(rawText);
  } catch {
    return Promise.resolve({
      ok: false,
      reason: "endpoint_malformed",
      indeterminate: true,
    });
  }
  if (!info || typeof info !== "object") {
    return Promise.resolve({
      ok: false,
      reason: "endpoint_malformed",
      indeterminate: true,
    });
  }
  // Real Nexus `daemon-ipc-endpoint.json` (revision 1) uses `path`; accept legacy
  // `socketPath` / `socket_path` and Windows `pipe` / `pipePath` / `pipe_path` as fallbacks.
  const rawPath =
    typeof info.path === "string" && info.path.trim()
      ? info.path.trim()
      : typeof info.socketPath === "string" && info.socketPath.trim()
        ? info.socketPath.trim()
        : typeof info.socket_path === "string" && info.socket_path.trim()
          ? info.socket_path.trim()
          : typeof info.pipe === "string" && info.pipe.trim()
            ? info.pipe.trim()
            : typeof info.pipePath === "string" && info.pipePath.trim()
              ? info.pipePath.trim()
              : typeof info.pipe_path === "string" && info.pipe_path.trim()
                ? info.pipe_path.trim()
                : "";
  const socketPath = rawPath;
  if (!isValidIpcEndpointPath(socketPath)) {
    return Promise.resolve({ ok: false, reason: "endpoint_invalid", indeterminate: true });
  }

  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try {
        socket.destroy();
      } catch {
        // ignore
      }
      resolve(result);
    };

    const socket = net.createConnection({ path: socketPath });
    const timer = setTimeout(() => {
      finish({
        ok: false,
        reason: "ipc_timeout",
        indeterminate: true,
        socketPath,
        daemonBootId: info.daemonBootId || info.daemon_boot_id || null,
        pid: typeof info.pid === "number" ? info.pid : null,
      });
    }, timeoutMs);
    if (typeof timer.unref === "function") timer.unref();

    socket.once("connect", () => {
      finish({
        ok: true,
        socketPath,
        daemonBootId: info.daemonBootId || info.daemon_boot_id || null,
        pid: typeof info.pid === "number" ? info.pid : null,
        nexusHome:
          typeof info.nexusHome === "string" && info.nexusHome.trim()
            ? info.nexusHome.trim()
            : typeof info.nexus_home === "string" && info.nexus_home.trim()
              ? info.nexus_home.trim()
              : null,
        user:
          typeof info.user === "string" && info.user.trim()
            ? info.user.trim()
            : typeof info.ownerUser === "string" && info.ownerUser.trim()
              ? info.ownerUser.trim()
              : typeof info.owner === "string" && info.owner.trim()
                ? info.owner.trim()
                : null,
      });
    });
    socket.once("error", (err) => {
      const code = err?.code || "ipc_connect_failed";
      const confirmedDown = code === "ENOENT" || code === "ECONNREFUSED";
      finish({
        ok: false,
        reason: code,
        indeterminate: !confirmedDown && code !== "EACCES" && code !== "EPERM",
        socketPath,
      });
    });
  });
}

/**
 * Probe the running daemon's version over its local IPC endpoint (falling back to legacy `instance.json`).
 */
async function probeDaemonVersion(nexusHome, timeoutMs = DEFAULT_HEALTH_TIMEOUT_MS) {
  const instance = readJsonFileSync(path.join(nexusHome, "instance.json"));
  const instanceVersion =
    typeof instance?.version === "string" && instance.version.trim()
      ? instance.version.trim()
      : null;
  const instancePid = Number.isSafeInteger(instance?.pid) && instance.pid > 0 ? instance.pid : null;

  const info = readJsonFileSync(path.join(nexusHome, "daemon-ipc-endpoint.json"));
  const rawPath =
    typeof info?.path === "string" && info.path.trim()
      ? info.path.trim()
      : typeof info?.socketPath === "string" && info.socketPath.trim()
        ? info.socketPath.trim()
        : typeof info?.socket_path === "string" && info.socket_path.trim()
          ? info.socket_path.trim()
          : "";
  const endpointPid = Number.isSafeInteger(info?.pid) && info.pid > 0 ? info.pid : instancePid;
  if (!info || !rawPath || !isValidIpcEndpointPath(rawPath) || typeof info.token !== "string" || !info.token) {
    return Promise.resolve({ version: instanceVersion, pid: endpointPid });
  }

  try {
    const { askNexus } = require("./sharedDiscussionsHost.bundle.cjs");
    const { result } = await askNexus({ ...info, path: rawPath },
      { mode: "query", method: "agent.doctor", params: {} }, undefined, timeoutMs);
    const version = result?.daemonVersion ?? result?.daemon_version;
    if (typeof version === "string" && version.trim()) return { version: version.trim(), pid: endpointPid };
  } catch {
    // Older daemons may only provide the instance file.
  }
  return { version: instanceVersion, pid: endpointPid };
}

/**
 * Optional HTTP health probe against the Nexus Gateway `/api/v1/health` endpoint.
 * Rejects non-Nexus HTTP servers (e.g. a foreign process holding port 4101).
 */
function probeGatewayHttpHealth(gatewayUrl, healthPath = DEFAULT_HEALTH_PATH, timeoutMs = DEFAULT_HEALTH_TIMEOUT_MS) {
  if (!gatewayUrl) {
    return Promise.resolve({ ok: true, skipped: true });
  }
  let target;
  try {
    target = new URL(healthPath || DEFAULT_HEALTH_PATH, gatewayUrl);
  } catch {
    return Promise.resolve({ ok: false, reason: "invalid_gateway_url" });
  }
  if (target.protocol !== "http:" && target.protocol !== "https:") {
    return Promise.resolve({ ok: false, reason: "unsupported_protocol" });
  }
  const client = target.protocol === "https:" ? https : http;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const req = client.request(
      {
        hostname: target.hostname,
        port: target.port,
        path: `${target.pathname}${target.search}`,
        method: "GET",
        timeout: timeoutMs,
      },
      (res) => {
        const statusCode = res.statusCode || 0;
        let body = "";
        let truncated = false;
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          if (truncated) return;
          if (body.length + chunk.length > MAX_HEALTH_BODY_BYTES) {
            body += chunk.slice(0, MAX_HEALTH_BODY_BYTES - body.length);
            truncated = true;
          } else {
            body += chunk;
          }
        });
        res.on("end", () => {
          if (statusCode >= 200 && statusCode < 300) {
            if (!truncated && isOurGatewayHealthPayload(body)) {
              finish({ ok: true, statusCode });
            } else {
              finish({ ok: false, reason: "gateway_not_ours", statusCode });
            }
          } else {
            finish({ ok: false, reason: `http_${statusCode}`, statusCode });
          }
        });
      },
    );
    req.on("timeout", () => {
      req.destroy();
      finish({ ok: false, reason: "http_timeout" });
    });
    req.on("error", (err) => {
      finish({ ok: false, reason: err?.code || "http_error" });
    });
    req.end();
  });
}

function createJsonlLogger(logFilePath, writeStderr) {
  let dirReady = false;
  return function logEvent(record) {
    const entry = {
      ts: new Date().toISOString(),
      v: 1,
      component: "lens.nexus.supervisor",
      ...record,
    };
    const line = `${JSON.stringify(entry)}\n`;
    if (logFilePath) {
      try {
        if (!dirReady) {
          fs.mkdirSync(path.dirname(logFilePath), { recursive: true, mode: 0o700 });
          dirReady = true;
        }
        fs.appendFileSync(logFilePath, line, { encoding: "utf8", mode: 0o600 });
      } catch {
        // Best-effort log sink; never break supervision if disk is read-only.
      }
    }
    if (writeStderr) {
      try {
        writeStderr(`[lens-nexus-supervisor] ${entry.event} state=${entry.state} ownership=${entry.ownership}${entry.reason ? ` reason=${entry.reason}` : ""}\n`);
      } catch {
        // ignore
      }
    }
    return entry;
  };
}

/**
 * Detect whether `nexusHome` belongs to an externally managed systemd Nexus install
 * (e.g. `~/.config/systemd/user/nexus-daemon.service` or `~/.local/state/nexus/current`).
 *
 * Scoped to the home directory that owns `nexusHome` (so isolated tests with a temporary
 * `nexusHome` under `/tmp/...` are not affected unless their own `HOME` has systemd markers).
 */
function detectExternalSystemdInstall({ env = process.env, nexusHome } = {}) {
  const candidateHome =
    env && typeof env.HOME === "string" && env.HOME.trim()
      ? path.resolve(env.HOME.trim())
      : os.homedir();
  const defaultHomeNexus = path.resolve(candidateHome, ".nexus");
  if (!nexusHome || path.resolve(nexusHome) !== defaultHomeNexus) {
    return { detected: false, marker: null };
  }
  const markers = [
    path.join(candidateHome, ".config", "systemd", "user", "nexus-daemon.service"),
    path.join(candidateHome, ".config", "systemd", "user", "nexus-gateway.service"),
    path.join(candidateHome, ".local", "state", "nexus", "current"),
  ];
  for (const marker of markers) {
    try {
      if (fs.existsSync(marker)) {
        return { detected: true, marker };
      }
    } catch {
      // ignore
    }
  }
  return { detected: false, marker: null };
}

/**
 * Supervise the bundled, version-locked Nexus runtime for Lens desktop.
 *
 * Lifecycle states:
 * - `idle` -> `starting` -> `healthy`
 * - `healthy` -> `unhealthy` -> `restarting` -> `starting` -> `healthy`
 * - `failed` (crash-loop cap hit; manual `restart()` recovers)
 * - `version_mismatch` (bundle does not match `nexus-version-lock.json`)
 * - `unbundled` (no bundled runtime present and no external daemon running)
 * - `disabled` (`LENS_NEXUS_SUPERVISOR_DISABLED=1`)
 * - `stopped`
 */
function createNexusSupervisor(options = {}) {
  const rootDir = options.rootDir || path.resolve(__dirname, "..");
  const resourcesPath = options.resourcesPath ?? process.resourcesPath ?? "";
  const env = options.env || process.env;
  const dataHome = options.dataHome || null;
  const nexusHome = path.resolve(
    options.nexusHome ||
      env.LENS_NEXUS_HOME ||
      env.NEXUS_HOME ||
      path.join(os.homedir(), ".nexus"),
  );
  const gatewayUrl = options.gatewayUrl ?? env.LENS_NEXUS_GATEWAY_URL ?? "";
  const forceSupervise =
    options.forceSupervise === true || env.LENS_NEXUS_SUPERVISE_ALWAYS === "1";
  const disabled =
    options.disabled === true || env.LENS_NEXUS_SUPERVISOR_DISABLED === "1";
  const externalSystemd = detectExternalSystemdInstall({ env, nexusHome });
  const adoptOnly =
    !forceSupervise &&
    options.adoptOnly !== false &&
    (options.adoptOnly === true ||
      env.LENS_NEXUS_ADOPT_ONLY === "1" ||
      externalSystemd.detected);

  const spawnFn = options.spawn || defaultSpawn;
  const execFileFn = options.execFile || defaultExecFile;
  const probeIpcFn = options.probeIpc || probeDaemonIpcEndpoint;
  const probeHttpFn = options.probeHttp || probeGatewayHttpHealth;
  const probeDaemonVersionFn = options.probeDaemonVersion || probeDaemonVersion;
  const resolveRuntimeFn = options.resolveRuntime || resolveBundledNexusRuntime;
  const connectOlder = options.olderDaemonConnection || ((home, boot, pid) =>
    require("./sharedDiscussionsHost.bundle.cjs").olderDaemonConnection(home, boot, pid));
  const injectedWindowsService = options.windowsServiceController || null;
  const queryWorkingAgentsFn =
    typeof options.queryWorkingAgents === "function" ? options.queryWorkingAgents : null;
  const confirmUpgradeWithActiveAgentsFn =
    typeof options.confirmUpgradeWithActiveAgents === "function"
      ? options.confirmUpgradeWithActiveAgents
      : null;
  const windowsRuntimeRoot = options.windowsRuntimeRoot || null;
  const onStatusChange =
    typeof options.onStatusChange === "function" ? options.onStatusChange : null;

  const platform = options.platform ?? process.platform;
  const startupPollMs = options.startupPollMs ?? DEFAULT_STARTUP_POLL_MS;
  const startupTimeoutMs = options.startupTimeoutMs ?? (platform === "win32" ? 45_000 : 15_000);
  const firstStartTimeoutMs =
    options.firstStartTimeoutMs
    ?? (options.startupTimeoutMs === undefined && platform === "win32"
      ? DEFAULT_WIN32_FIRST_START_TIMEOUT_MS
      : startupTimeoutMs);
  const healthIntervalMs = options.healthIntervalMs ?? DEFAULT_HEALTH_INTERVAL_MS;
  const healthTimeoutMs = options.healthTimeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS;
  const unhealthyThreshold = options.unhealthyThreshold ?? DEFAULT_UNHEALTHY_THRESHOLD;
  const silentThreshold = options.silentThreshold ?? DEFAULT_SILENT_THRESHOLD;
  const initialBackoffMs = options.initialBackoffMs ?? DEFAULT_INITIAL_BACKOFF_MS;
  const maxBackoffMs = options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
  const crashLoopWindowMs = options.crashLoopWindowMs ?? DEFAULT_CRASH_LOOP_WINDOW_MS;
  const maxCrashLoopRestarts = options.maxCrashLoopRestarts ?? DEFAULT_MAX_CRASH_LOOP_RESTARTS;
  const healthyResetMs = options.healthyResetMs ?? DEFAULT_HEALTHY_RESET_MS;
  const askFirst = options.askFirst ?? process.platform === "win32";
  const defaultStopTimeoutMs = options.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;
  const requireGateway = options.requireGateway !== undefined ? Boolean(options.requireGateway) : true;

  const logFilePath =
    options.logFilePath !== undefined
      ? options.logFilePath
      : dataHome
        ? path.join(dataHome, "logs", "lens-nexus.jsonl")
        : null;
  const writeStderr =
    options.writeStderr !== undefined
      ? options.writeStderr
      : (msg) => process.stderr.write(msg);
  const log = createJsonlLogger(logFilePath, writeStderr);

  let state = "idle";
  let ownership = "none"; // "none" | "adopted" | "supervised" | "service"
  let windowsService = injectedWindowsService;
  let serviceRuntimeInfo = null;
  let serviceUpgradeDeferred = false;
  let serviceForeignRefused = false;
  let child = null;
  let gatewayChild = null;
  let gatewayDrain = null;
  let pluginsReady = false;
  let daemonEnv = null;
  let stopping = false;
  let stopPromise = null;
  let startedOnce = false;
  let generation = 0;

  let healthTimer = null;
  let restartTimer = null;
  let healthySinceMs = null;
  let daemonStartedAtMs = null;
  let startupAttemptStartedAtMs = null;
  let firstStart = false;
  let consecutiveFailures = 0;
  let restartCount = 0;
  let backoffAttempt = 0;
  let crashTimestamps = [];

  let resolvedRuntime = null;
  let lastError = null;
  let lastFailureDetail = null;
  let daemonStderrTail = "";
  let gatewayStderrTail = "";
  let olderDaemon = null;
  let olderBoot = null;
  let switchingDaemon = false;
  let incompatibleStore = null;
  let lastHealth = null;
  let daemonBootId = null;
  let adoptedPid = null;
  let healthCheckInFlight = null;
  let busy = false;

  const handoffFile = path.join(nexusHome, ".lens-bundled-gateway.json");
  const previous = readJsonFileSync(handoffFile);
  let bundledGatewayUrl = bundledOrigin(previous?.url);
  // The IPC boot ID changes on every daemon start. An origin alone cannot
  // distinguish a surviving bundled daemon from an external replacement.
  let bundledBootId = typeof previous?.daemonBootId === "string" && previous.daemonBootId.trim()
    ? previous.daemonBootId : null;

  function saveHandoff(stoppingChildren = {}) {
    const temp = handoffFile + "." + crypto.randomUUID();
    try {
      fs.writeFileSync(temp, JSON.stringify({ url: bundledGatewayUrl, daemonBootId: bundledBootId, ...stoppingChildren }),
        { flag: "wx", mode: 0o600 });
      const retryable = new Set(["EPERM", "EACCES", "EBUSY"]);
      const maxAttempts = process.platform === "win32" ? 5 : 1;
      for (let attempt = 1; ; attempt++) {
        try {
          fs.renameSync(temp, handoffFile);
          break;
        } catch (err) {
          if (attempt >= maxAttempts || !retryable.has(err?.code)) throw err;
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * attempt);
        }
      }
    } catch {
      try { fs.unlinkSync(temp); } catch { /* best effort */ }
    }
  }

  // A second Lens can start while the first is closing its Gateway, then
  // daemon. Let those specific children exit before the normal adoption
  // probes. Never signal them or use this file to authorize a daemon spawn.
  async function waitForPreviousStop(gen) {
    const { stoppingAt, daemonPid, gatewayPid } = previous;
    const alive = pid => {
      if (!Number.isSafeInteger(pid) || pid <= 0) return false;
      try { process.kill(pid, 0); return true; } catch { return false; }
    };
    while (!stopping && gen === generation && Date.now() >= stoppingAt &&
           Date.now() - stoppingAt < PREVIOUS_STOP_MS &&
           (alive(daemonPid) || alive(gatewayPid))) {
      await new Promise(resolve => setTimeout(resolve, startupPollMs));
    }
  }

  function statusSnapshot() {
    const manifest = resolvedRuntime?.manifest || null;
    const lock = resolvedRuntime?.versionLock || null;
    return {
      state,
      ownership,
      nexusHome,
      bundleDir: serviceRuntimeInfo?.activeDir || resolvedRuntime?.bundleDir || null,
      binaryPath: serviceRuntimeInfo?.binaryPath || resolvedRuntime?.binaryPath || null,
      lensVersion: manifest?.lensVersion || lock?.lensVersion || null,
      nexusVersion:
        state === "older_daemon"
          ? (olderDaemon?.detectedVersion ?? null)
          : (serviceRuntimeInfo?.activeVersion ||
            serviceRuntimeInfo?.version ||
            manifest?.nexusVersion ||
            lock?.nexusVersion ||
            null),
      expectedNexusVersion: lock?.nexusVersion || null,
      pid: ownership === "supervised" ? (child?.pid ?? null) : adoptedPid,
      daemonBootId,
      gatewayPid: gatewayChild?.pid ?? null,
      bundledGatewayUrl,
      firstStart,
      startedAt: daemonStartedAtMs,
      startupAttemptStartedAt: startupAttemptStartedAtMs,
      restartCount,
      consecutiveFailures,
      lastError,
      failureDetail: lastFailureDetail,
      olderDaemon,
      incompatibleStore,
      upgradeDeferred: serviceUpgradeDeferred,
      lastHealth,
      ownerNotice: daemonBootId && lastHealth?.ipc?.daemonBootId === daemonBootId ? lastHealth.ipc.ownerNotice ?? null : null,
      logFilePath,
    };
  }

  function emitLog(event, extra = {}) {
    const snap = statusSnapshot();
    const record = log({
      event,
      state: snap.state,
      ownership: snap.ownership,
      nexusVersion: snap.nexusVersion,
      lensVersion: snap.lensVersion,
      pid: snap.pid,
      restartCount: snap.restartCount,
      ...extra,
    });
    return record;
  }

  function setState(nextState, event, extra = {}) {
    const prev = state;
    state = nextState;
    if (event) {
      emitLog(event, { prevState: prev, ...extra });
    }
    if (onStatusChange) {
      try {
        onStatusChange(statusSnapshot());
      } catch {
        // Never allow observer errors to disrupt supervision.
      }
    }
  }

  function clearTimers() {
    if (healthTimer) {
      clearInterval(healthTimer);
      healthTimer = null;
    }
    if (restartTimer) {
      clearTimeout(restartTimer);
      restartTimer = null;
    }
  }

  function buildDaemonEnv(runtime) {
    const binDir = path.join(runtime.bundleDir, "bin");
    const winPathKey = process.platform === "win32"
      ? Object.keys(env).find(key => key.toLowerCase() === "path" && env[key])
        ?? Object.keys(env).find(key => key.toLowerCase() === "path")
      : undefined;
    const existingPath = (winPathKey ? env[winPathKey] : env.PATH)
      || (process.platform === "win32" ? "" : "/usr/bin:/bin");
    // A desktop install can create this directory after the daemon starts.
    const installBin = process.platform === "linux" && env.HOME
      ? path.join(env.HOME, ".opencode", "bin") : null;
    const nodeRuntime = path.join(runtime.bundleDir, "node-runtime");
    // lens-cmd of this Lens for its agents, last: one the person installed wins.
    // Read at each start, as an AppImage is mounted at another place each time.
    const commands = path.join(rootDir, "scripts");
    const hasLensCmd = fs.existsSync(path.join(commands, "lens-cmd"))
      || (process.platform === "win32" && fs.existsSync(path.join(commands, "lens-cmd.cmd")));
    const nextEnv = {
      ...env,
      ...bundledPluginEnv({ runtimeDir: runtime.bundleDir, nexusHome, env }),
      NEXUS_HOME: nexusHome,
      NEXUS_RUNTIME_DIR: runtime.bundleDir,
      LENS_BUNDLED_NEXUS_DIR: runtime.bundleDir,
      LENS_SUPERVISED_NEXUS: "1",
    };
    if (process.platform === "win32") {
      for (const key of Object.keys(nextEnv)) {
        if (key.toLowerCase() === "path" && key !== "PATH") delete nextEnv[key];
      }
    }
    // Gateway lifecycle scripts use /usr/bin/env node. An older system
    // Node cannot run them, even when Gateway itself runs under Electron.
    nextEnv.PATH = [
      binDir,
      ...(fs.existsSync(nodeRuntime) ? [nodeRuntime] : []),
      ...(existingPath ? [existingPath] : []),
      ...(installBin && !existingPath.split(path.delimiter).includes(installBin) ? [installBin] : []),
      ...(hasLensCmd ? [commands] : []),
    ].join(path.delimiter);
    return nextEnv;
  }

  function healthPathForRuntime() {
    return (
      resolvedRuntime?.manifest?.healthPath ||
      resolvedRuntime?.versionLock?.healthPath ||
      DEFAULT_HEALTH_PATH
    );
  }

  function buildFailureDetail(primaryError, extraReason, meta = {}) {
    const parts = [`Time: ${new Date().toISOString()}`];
    if (meta.program) parts.push(`Program: ${meta.program}`);
    if (meta.code !== undefined || meta.signal !== undefined) {
      parts.push(`Exit: code=${meta.code ?? "null"}, signal=${meta.signal ?? "null"}`);
    }
    if (primaryError) parts.push(`Summary: ${String(primaryError).trim()}`);
    if (extraReason) parts.push(`Reason: ${String(extraReason).trim()}`);
    if (meta.storePath) parts.push(`Store folder: ${meta.storePath}`);
    const gwDiag = summarizeKnownDiagnostics(gatewayStderrTail);
    const daemonDiag = summarizeKnownDiagnostics(daemonStderrTail);
    if (gwDiag) parts.push(`Gateway diagnostic: ${gwDiag}`);
    if (daemonDiag) parts.push(`Nexus diagnostic: ${daemonDiag}`);
    return parts.join("\n") || null;
  }

  function removeStaleGatewayDiscovery() {
    if (gatewayChild) return;
    try {
      fs.unlinkSync(path.join(nexusHome, "gateway.json"));
    } catch {
      // Best effort: file may already be absent.
    }
  }

  // Gateway owns port selection and publishes discovery only after readiness.
  // An old discovery file must never stand in for a replacement process.
  function gatewayRecord() {
    const record = readJsonFileSync(path.join(nexusHome, "gateway.json"));
    if (!Number.isSafeInteger(record?.pid) || record.pid <= 0 || !record.url) return null;
    if (gatewayChild) return record.pid === gatewayChild.pid ? record : null;
    try {
      process.kill(record.pid, 0);
    } catch (error) {
      if (error.code !== "EPERM") return null;
    }
    return record;
  }

  /** Verify whether a pre-existing `gateway.json` actually belongs to a live Nexus Gateway of ours. */
  async function verifyExistingGatewayDiscovery() {
    const record = gatewayRecord();
    if (!record) {
      // Dead or malformed gateway.json never counts.
      removeStaleGatewayDiscovery();
      return { valid: false, record: null, http: { ok: false, reason: "gateway_pid_dead" } };
    }
    const httpRes = await probeHttpFn(record.url, healthPathForRuntime(), healthTimeoutMs);
    if (httpRes && httpRes.ok) {
      return { valid: true, record, http: httpRes };
    }
    // Foreign PID or non-Nexus HTTP server on that port never counts.
    removeStaleGatewayDiscovery();
    return { valid: false, record: null, http: httpRes || { ok: false, reason: "gateway_not_ours" } };
  }

  /** Ends Lens's own daemon, in order. The limit is longer than the daemon's own. */
  function stopDaemon(daemon, timeoutMs = defaultStopTimeoutMs) {
    return stopChildGracefully(daemon, {
      timeoutMs,
      ...(askFirst ? { ask: () => { askDaemonToStop(nexusHome, daemon.pid).catch(() => daemon.kill("SIGTERM")); } } : {}),
    });
  }

  function stopGateway(timeoutMs = GATEWAY_STOP_TIMEOUT_MS) {
    if (!gatewayChild) return gatewayDrain;
    const old = gatewayChild;
    gatewayChild = null;
    gatewayDrain = stopChildGracefully(old, { timeoutMs }).finally(() => { gatewayDrain = null; });
    return gatewayDrain;
  }

  function connectUnixOrPipe(endpointPath, timeoutMs) {
    return new Promise((resolve) => {
      let settled = false;
      const done = (ok) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { sock.destroy(); } catch { /* ignore */ }
        resolve(ok);
      };
      const sock = net.createConnection({ path: endpointPath });
      const timer = setTimeout(() => done(false), Math.max(50, timeoutMs));
      if (typeof timer.unref === "function") timer.unref();
      sock.once("connect", () => done(true));
      sock.once("error", () => done(false));
    });
  }

  async function probeBridgeEndpoint(ipc) {
    if (gatewayUrl || !ipc?.ok) return false;
    const manifest = readJsonFileSync(path.join(nexusHome, "lens-bridge", "lens-bridge-endpoint.json"));
    if (!manifest || typeof manifest !== "object" || (manifest.version ?? 1) !== 1) return false;
    if (typeof manifest.path !== "string" || !manifest.path) return false;
    if (!Array.isArray(manifest.capabilities) || manifest.capabilities.length === 0) return false;
    if (manifest.capabilities.some((cap) => typeof cap !== "string" || !cap.trim())) return false;
    const hasBootId = typeof manifest.daemonBootId === "string" && manifest.daemonBootId.length > 0;
    const hasPid = typeof manifest.pid === "number" && Number.isSafeInteger(manifest.pid) && manifest.pid > 1;
    if (!hasBootId && !hasPid) return false;
    if (hasBootId) {
      if (typeof ipc.daemonBootId !== "string" || !ipc.daemonBootId || manifest.daemonBootId !== ipc.daemonBootId) {
        return false;
      }
    }
    if (hasPid && platform !== "win32") {
      try {
        process.kill(manifest.pid, 0);
      } catch (err) {
        if (err?.code === "ESRCH") return false;
      }
    }
    if (platform === "win32") {
      if (!/^\\\\\.\\pipe\\/.test(manifest.path)) return false;
    } else {
      if (!path.isAbsolute(manifest.path)) return false;
      let stat;
      try {
        stat = fs.lstatSync(manifest.path);
      } catch {
        return false;
      }
      if (!stat.isSocket()) return false;
    }
    return connectUnixOrPipe(manifest.path, Math.min(500, healthTimeoutMs));
  }

  async function gatewayOptionalFor(ipc) {
    if (!ipc?.ok || gatewayUrl) return false;
    if (!requireGateway) return true;
    return probeBridgeEndpoint(ipc);
  }

  async function failedGatewayExit(worker, activeDaemon, error, meta) {
    if (gatewayChild !== worker || child !== activeDaemon || stopping || genRef() !== meta.gen) return;
    gatewayChild = null;
    const diagnostic = summarizeKnownDiagnostics(gatewayStderrTail);
    lastError = diagnostic ? `${error}: ${diagnostic}` : error;
    const optional = await gatewayOptionalFor(lastHealth?.ipc);
    if (child !== activeDaemon || stopping || genRef() !== meta.gen) return;
    if (optional) {
      lastHealth = {
        ...lastHealth,
        ok: true,
        http: { ok: false, reason: "gateway_exit" },
        gatewayDegraded: true,
        reason: null,
      };
      emitLog("lens.nexus.supervisor.gateway_exit", {
        gatewayPid: worker.pid ?? null,
        code: meta.code ?? null,
        signal: meta.signal ?? null,
        error,
        diagnostic: diagnostic || null,
        gatewayDegraded: true,
      });
      setState("healthy", "lens.nexus.supervisor.gateway_degraded", {
        daemonBootId,
        gatewayDegraded: true,
        reason: "gateway_exit",
      });
      if (!healthTimer) startHealthLoop(meta.gen);
      return;
    }
    lastFailureDetail = buildFailureDetail(lastError, "gateway_exit", {
      program: "gateway",
      code: meta.code ?? null,
      signal: meta.signal ?? null,
    });
    emitLog("lens.nexus.supervisor.gateway_exit", {
      gatewayPid: worker.pid ?? null,
      code: meta.code ?? null,
      signal: meta.signal ?? null,
      error,
      diagnostic: diagnostic || null,
    });
    clearTimers();
    scheduleRestart(meta.gen, "gateway_exit", true);
  }

  function genRef() {
    return generation;
  }

  function launchGateway(gen, activeDaemon) {
    const script = path.join(resolvedRuntime.bundleDir, "gateway", "scripts", "gateway-serve.mjs");
    gatewayStderrTail = "";
    const worker = spawnFn(process.execPath, [script, "--api-only"], {
      cwd: resolvedRuntime.bundleDir,
      env: {
        ...daemonEnv,
        ELECTRON_RUN_AS_NODE: "1",
        NEXUS_GATEWAY_DISCOVERY: "write",
        NEXUS_GATEWAY_BIND: "127.0.0.1",
        HOST: "127.0.0.1",
      },
      stdio: ["ignore", "ignore", "pipe"],
      windowsHide: true,
    });
    gatewayChild = worker;
    emitLog("lens.nexus.supervisor.gateway_start", { gatewayPid: worker.pid });
    worker.stderr?.on("data", chunk => {
      // Keep child stderr strictly in memory for allowlist classification; never forward raw chunks.
      gatewayStderrTail = appendStderrTail(gatewayStderrTail, chunk);
    });
    function failed(error, meta = {}) {
      void failedGatewayExit(worker, activeDaemon, error, { ...meta, gen });
    }
    worker.once("error", err => failed(err.message, { code: null, signal: null }));
    worker.once("exit", (code, signal) => failed(`Gateway exited (code=${code}, signal=${signal})`, { code, signal }));
  }

  function matchesBundledDaemon(ipc) {
    return Boolean(ipc?.ok && bundledGatewayUrl && bundledBootId && ipc.daemonBootId === bundledBootId);
  }

  // Local presentation only. Never let an old daemon's notice affect this boot.
  async function readOwnerNotice(bootId) {
    if (!bootId) return null;
    try {
      const raw = await fs.promises.readFile(path.join(nexusHome, "daemon-keyring-status.json"), "utf8");
      const notice = JSON.parse(raw);
      if (notice.daemonBootId !== bootId) return null;
      // The advisory file selects fixed copy. Never display arbitrary file contents.
      switch (notice.ownerNotice) {
        case "locked": return "Unlock the login keyring to start agents — your saved agents and messages are safe.";
        case "unlocked": return "The login keyring is unlocked. You can try starting agents again without restarting Nexus.";
        case "relocked": return "The login keyring locked again. Unlock it to retry this action.";
        case "file": return "Nexus stores your owner key in a file. Any program running as you can read it. To use the login keyring, unlock it before setting up a new Nexus home. This key stays in the file.";
        default: return null;
      }
    } catch {
      return null;
    }
  }

  async function runHealthProbe() {
    const endpoint = await probeIpcFn(nexusHome, healthTimeoutMs);
    const ipc = endpoint?.ok
      ? { ...endpoint, ownerNotice: await readOwnerNotice(endpoint.daemonBootId) }
      : endpoint;
    if (!ipc || !ipc.ok) {
      const result = {
        ok: false,
        checkedAt: new Date().toISOString(),
        ipc,
        http: { ok: false, skipped: true },
        reason: ipc?.reason || "ipc_unhealthy",
      };
      lastHealth = result;
      return result;
    }
    const worker = gatewayChild;
    const url = gatewayUrl || gatewayRecord()?.url;
    const gatewayOptional = await gatewayOptionalFor(ipc);
    const httpProbe = !url && (gatewayChild || !requireGateway)
      ? { ok: false, reason: "gateway_not_published", ...(!gatewayChild && !requireGateway ? { skipped: true } : {}) }
      : await probeHttpFn(url || "", healthPathForRuntime(), healthTimeoutMs);
    const ok = ownership === "service" || gatewayOptional
      ? Boolean(ipc.ok)
      : Boolean(ipc.ok && httpProbe && httpProbe.ok);
    if (ok && !stopping && !gatewayUrl && worker && worker === gatewayChild &&
        bundledOrigin(url) && gatewayRecord()?.url === url &&
        (child || matchesBundledDaemon(ipc))) {
      const bootId = typeof ipc.daemonBootId === "string" && ipc.daemonBootId.trim() ? ipc.daemonBootId : null;
      if (bundledGatewayUrl !== url || bundledBootId !== bootId) {
        bundledGatewayUrl = url;
        bundledBootId = bootId;
        saveHandoff();
      }
    }
    const result = {
      ok,
      checkedAt: new Date().toISOString(),
      ipc,
      http: httpProbe,
      gatewayDegraded: ownership === "service" || gatewayOptional ? !Boolean(httpProbe && httpProbe.ok) : false,
      reason: ok ? null : httpProbe?.reason || "http_unhealthy",
    };
    if (ipc.daemonBootId) daemonBootId = ipc.daemonBootId;
    if ((ownership === "adopted" || ownership === "service") && typeof ipc.pid === "number") {
      adoptedPid = ipc.pid;
    }
    lastHealth = result;
    return result;
  }

  /** Nexus runs and its Gateway answers, only not that all is well: it is busy, not dead. */
  function answersBusy(probe) {
    return Boolean(!probe.ok && probe.ipc?.ok && probe.http?.statusCode);
  }

  /** Bundled Gateway process is still alive and setting up before publishing gateway.json. */
  function gatewayStillSettingUp(probe) {
    return Boolean(
      !probe.ok
      && probe.ipc?.ok
      && gatewayChild
      && gatewayChild.exitCode === null
      && gatewayChild.signalCode === null
      && probe.reason === "gateway_not_published",
    );
  }

  async function waitForStartupHealth(gen, activeChild) {
    const effectiveStartupTimeoutMs =
      firstStart && platform === "win32" ? firstStartTimeoutMs : startupTimeoutMs;
    const deadline = Date.now() + effectiveStartupTimeoutMs;
    while (!stopping && gen === generation) {
      if (
        child !== activeChild ||
        (activeChild ? activeChild.exitCode !== null || activeChild.signalCode !== null : ownership !== "adopted")
      ) {
        return false;
      }
      const probe = await runHealthProbe();
      if (stopping || gen !== generation || child !== activeChild || restartTimer || state === "failed") return false;
      // A null child is a Gateway-only repair. Recheck the same daemon
      // before every spawn, including retries after a Gateway exit.
      if (!activeChild && !matchesBundledDaemon(probe.ipc)) {
        await stopGateway();
        if (!stopping && gen === generation) waitForExternalDaemon(gen, "daemon_changed", probe);
        return false;
      }
      if (activeChild && probe.ipc?.ok && !pluginsReady) {
        try {
          const ensure = options.ensureBundledPlugins || ensureBundledPlugins;
          await ensure({ resourcesPath: path.dirname(resolvedRuntime.bundleDir), env: daemonEnv });
        } catch (error) {
          if (child !== activeChild) return false;
          // IPC opens before the daemon finishes installing default plugins.
          // Keep the same daemon alive while its registry fills in.
          if (Date.now() < deadline) {
            await new Promise(resolve => setTimeout(resolve, Math.max(250, startupPollMs)));
            continue;
          }
          lastError = error.message;
          lastFailureDetail = buildFailureDetail(lastError, "plugin_setup_failed");
          emitLog("lens.nexus.supervisor.plugin_setup_failed", { reason: lastError });
          await handleUnhealthySupervisor(gen, "plugin_setup_failed");
          return false;
        }
        if (stopping || gen !== generation || child !== activeChild) return false;
        pluginsReady = true;
      }
      if (requireGateway && probe.ipc?.ok && !gatewayUrl && !gatewayChild && !gatewayRecord()
          && fs.existsSync(path.join(resolvedRuntime.bundleDir, "gateway", "scripts", "gateway-serve.mjs"))) {
        try {
          launchGateway(gen, activeChild);
        } catch (error) {
          lastError = error.message;
          lastFailureDetail = buildFailureDetail(lastError, "gateway_spawn_failed");
          scheduleRestart(gen, "gateway_spawn_failed", true);
          return false;
        }
        continue;
      }
      if (probe.ok && (activeChild || !probe.http?.skipped)) {
        consecutiveFailures = 0;
        lastError = null;
        lastFailureDetail = null;
        olderDaemon = null;
        firstStart = false;
        startupAttemptStartedAtMs = null;
        healthySinceMs = Date.now();
        setState("healthy", "lens.nexus.supervisor.healthy", {
          daemonBootId,
          socketPath: probe.ipc?.socketPath || null,
          ...(probe.gatewayDegraded ? { gatewayDegraded: true } : {}),
        });
        startHealthLoop(gen);
        return true;
      }
      if (Date.now() >= deadline) {
        lastError = `Nexus did not become healthy within ${effectiveStartupTimeoutMs}ms (${probe.reason || "unknown"})`;
        lastFailureDetail = buildFailureDetail(lastError, probe.reason || "timeout");
        emitLog("lens.nexus.supervisor.startup_timeout", {
          reason: probe.reason || "timeout",
          timeoutMs: effectiveStartupTimeoutMs,
        });
        if (answersBusy(probe) || gatewayStillSettingUp(probe)) {
          consecutiveFailures = 0;
          setState(
            "unhealthy",
            gatewayStillSettingUp(probe) ? "lens.nexus.supervisor.gateway_setting_up" : "lens.nexus.supervisor.gateway_busy",
            { reason: probe.reason },
          );
          startHealthLoop(gen);
          return false;
        }
        await handleUnhealthySupervisor(gen, "startup_timeout", probe.ipc?.ok && gatewayChild);
        return false;
      }
      await new Promise((resolve) => {
        setTimeout(resolve, startupPollMs);
      });
    }
    return false;
  }

  function startHealthLoop(gen) {
    if (healthTimer) {
      clearInterval(healthTimer);
      healthTimer = null;
    }
    healthTimer = setInterval(() => {
      if (stopping || gen !== generation) return;
      void checkHealthInternal(gen);
    }, healthIntervalMs);
    if (typeof healthTimer.unref === "function") healthTimer.unref();
  }

  async function checkHealthInternal(gen = generation) {
    if (stopping || gen !== generation) return statusSnapshot();
    if (healthCheckInFlight) return healthCheckInFlight;
    healthCheckInFlight = (async () => {
      const daemon = child;
      const gateway = gatewayChild;
      const prevBootId = daemonBootId;
      const previousNotice = statusSnapshot().ownerNotice;
      const probe = await runHealthProbe();
      if (stopping || gen !== generation || child !== daemon || gateway !== gatewayChild) return statusSnapshot();

      if (!daemon && gateway && probe.ipc?.ok && !matchesBundledDaemon(probe.ipc)) {
        await stopGateway();
        if (!stopping && gen === generation) waitForExternalDaemon(gen, "daemon_changed", probe);
        return statusSnapshot();
      }
      if (probe.ok) {
        if (
          healthySinceMs !== null &&
          Date.now() - healthySinceMs >= healthyResetMs
        ) {
          backoffAttempt = 0;
        }
        const wasUnhealthy = state !== "healthy";
        const nextBootId = probe.ipc?.daemonBootId ?? null;
        const bootChanged = Boolean(
          nextBootId && prevBootId && nextBootId !== prevBootId,
        );
        if (nextBootId) daemonBootId = nextBootId;
        if (probe.ipc?.pid != null) adoptedPid = probe.ipc.pid;
        consecutiveFailures = 0;
        busy = false;
        lastError = null;
        firstStart = false;
        if (!wasUnhealthy && !bootChanged && previousNotice !== statusSnapshot().ownerNotice) setState(state);
        if (wasUnhealthy || bootChanged) {
          healthySinceMs = Date.now();
          setState("healthy", "lens.nexus.supervisor.recovered", {
            daemonBootId,
            ...(bootChanged ? { bootChanged: true } : {}),
          });
        }
        return statusSnapshot();
      }

      if (answersBusy(probe) || gatewayStillSettingUp(probe)) {
        consecutiveFailures = 0;
        if (!busy) {
          emitLog(
            gatewayStillSettingUp(probe) ? "lens.nexus.supervisor.gateway_setting_up" : "lens.nexus.supervisor.gateway_busy",
            { reason: probe.reason },
          );
        }
        busy = true;
        return statusSnapshot();
      }
      busy = false;
      consecutiveFailures += 1;
      lastError = `Health check failed (${probe.reason || "unknown"})`;
      emitLog("lens.nexus.supervisor.health_check_failed", {
        reason: probe.reason || "unknown",
        consecutiveFailures,
        threshold: unhealthyThreshold,
      });

      if (consecutiveFailures === unhealthyThreshold) {
        healthySinceMs = null;
        setState("unhealthy", "lens.nexus.supervisor.unhealthy", {
          reason: probe.reason || "unknown",
          consecutiveFailures,
        });
      }
      if (consecutiveFailures >= silentThreshold && (ownership === "supervised" || gatewayChild)) {
        await handleUnhealthySupervisor(gen, "health_check_failed", probe.ipc?.ok && gatewayChild);
      }
      return statusSnapshot();
    })().finally(() => {
      healthCheckInFlight = null;
    });
    return healthCheckInFlight;
  }

  async function handleUnhealthySupervisor(gen, reason, gatewayOnly = false) {
    if (stopping || gen !== generation) return;
    if (ownership !== "supervised" && !gatewayChild) return;
    clearTimers();
    const activeChild = child;
    await stopGateway();
    if (stopping || gen !== generation || child !== activeChild) return;
    if (gatewayOnly || ownership === "adopted") {
      scheduleRestart(gen, reason, true);
      return;
    }
    child = null;
    if (activeChild) {
      try {
        await stopDaemon(activeChild);
      } catch {
        // ignore
      }
    }
    if (stopping || gen !== generation) return;
    scheduleRestart(gen, reason);
  }

  function scheduleRestart(gen, reason, gatewayOnly = false) {
    if (stopping || gen !== generation) return;
    const now = Date.now();
    crashTimestamps = crashTimestamps.filter((ts) => now - ts <= crashLoopWindowMs);
    crashTimestamps.push(now);

    if (crashTimestamps.length > maxCrashLoopRestarts) {
      const priorError = lastError || "";
      const diagnostic = summarizeKnownDiagnostics(gatewayStderrTail || daemonStderrTail);
      const loopSummary = `Nexus exceeded ${maxCrashLoopRestarts} restarts within ${crashLoopWindowMs}ms`;
      lastError = priorError && !priorError.includes("exceeded")
        ? `${priorError} (${loopSummary})`
        : diagnostic
          ? `${diagnostic} (${loopSummary})`
          : loopSummary;
      lastFailureDetail = buildFailureDetail(lastError, reason);
      clearTimers();
      setState("failed", "lens.nexus.supervisor.crash_loop", {
        reason,
        priorError: priorError || null,
        diagnostic: diagnostic || null,
        restartsInWindow: crashTimestamps.length,
        windowMs: crashLoopWindowMs,
      });
      return;
    }

    const delayMs = Math.min(
      maxBackoffMs,
      initialBackoffMs * Math.pow(2, backoffAttempt),
    );
    backoffAttempt += 1;
    restartCount += 1;

    setState("restarting", "lens.nexus.supervisor.restart_scheduled", {
      reason,
      delayMs,
      attempt: backoffAttempt,
    });

    if (restartTimer) clearTimeout(restartTimer);
    restartTimer = setTimeout(() => {
      restartTimer = null;
      if (stopping || gen !== generation) return;
      if (gatewayOnly && (child || ownership === "adopted")) {
        setState("starting", "lens.nexus.supervisor.gateway_restart");
        void waitForStartupHealth(gen, child);
      } else {
        void spawnSupervised(gen, reason);
      }
    }, delayMs);
    if (typeof restartTimer.unref === "function") restartTimer.unref();
  }

  function adoptRunningDaemon(gen, existing, extra = {}) {
    ownership = "adopted";
    consecutiveFailures = 0;
    lastError = extra.lastError !== undefined ? extra.lastError : null;
    healthySinceMs = Date.now();
    adoptedPid = existing.ipc?.pid ?? null;
    daemonBootId = existing.ipc?.daemonBootId ?? null;
    setState("healthy", "lens.nexus.supervisor.adopted", {
      daemonBootId,
      socketPath: existing.ipc?.socketPath || null,
      ...extra.logExtra,
    });
    startHealthLoop(gen);
    return statusSnapshot();
  }

  function waitForExternalDaemon(gen, reason, probe) {
    ownership = "adopted";
    consecutiveFailures = Math.max(consecutiveFailures, 1);
    healthySinceMs = null;
    lastError = `External systemd-managed Nexus (${externalSystemd.marker || "adopt-only"}) is not healthy yet (${probe?.reason || reason}); waiting read-only without spawning.`;
    setState("unhealthy", "lens.nexus.supervisor.adopt_only_waiting", {
      reason: probe?.reason || reason,
      adoptOnly: true,
      externalMarker: externalSystemd.marker || null,
    });
    startHealthLoop(gen);
    return statusSnapshot();
  }

  function isOlderOrUnversionedLegacy(existing, versionInfo, expectedVersion) {
    const isProvenOlder = Boolean(
      versionInfo?.version && expectedVersion && isVersionOlder(versionInfo.version, expectedVersion),
    );
    const hasNoGateway = !gatewayRecord() && (!existing.http || existing.http.skipped || !existing.http.ok);
    const isUnversionedLegacy = !versionInfo?.version && hasNoGateway;
    return isProvenOlder || isUnversionedLegacy;
  }

  // Older releases put the PID in the singleton files, not in the endpoint.
  function olderProcessId() {
    try {
      const pid = Number(fs.readFileSync(path.join(nexusHome, "daemon.pid"), "utf8").trim());
      const lock = Number(fs.readFileSync(path.join(nexusHome, "daemon.lock"), "utf8").trim());
      return Number.isSafeInteger(pid) && pid > 1 && pid === lock ? pid : null;
    } catch { return null; }
  }

  async function useBundledNexus(confirm) {
    const target = olderDaemon;
    const boot = olderBoot;
    const gen = generation;
    const current = () => !disabled && !stopping && gen === generation &&
      state === "older_daemon" && olderDaemon === target && ownership === "none" &&
      resolvedRuntime?.ok && !adoptOnly && !windowsService && !child && !gatewayChild;
    if (switchingDaemon || !target?.pid || !boot || !current()) return "unverified";
    switchingDaemon = true;
    let failure = "unverified";
    try {
      const { pid, socketPath, detectedVersion, expectedVersion } = target;
      const pinned = () => {
        if (!current() || olderProcessId() !== pid || detectExternalSystemdInstall({ env, nexusHome }).detected) return false;
        const endpoint = readJsonFileSync(path.join(nexusHome, "daemon-ipc-endpoint.json"));
        return endpoint?.daemonBootId === boot && endpoint.path === socketPath &&
          (endpoint.pid == null || endpoint.pid === pid);
      };
      if (!pinned() || socketPath !== path.join(nexusHome, "daemon-ipc.sock")) return failure;
      const connection = await connectOlder(nexusHome, boot, pid);
      const roster = async () => {
        const probe = await runHealthProbe();
        const version = await probeDaemonVersionFn(nexusHome, healthTimeoutMs);
        if (!pinned() || !probe.ipc?.ok || probe.ipc.daemonBootId !== boot ||
            probe.ipc.socketPath !== socketPath || (version?.pid != null && version.pid !== pid) ||
            (version?.version || null) !== detectedVersion ||
            !isOlderOrUnversionedLegacy(probe, version, expectedVersion)) return null;
        const members = await connection.members(pinned);
        if (!Array.isArray(members)) return null;
        const sessions = [];
        for (const member of members) {
          if (!member || typeof member.sessionId !== "string" || !member.sessionId ||
              typeof member.presence !== "string" || !member.presence ||
              !["local", "external", "trusted"].includes(member.locality)) return null;
          if (member.locality === "local" && member.presence !== "offline") sessions.push(member.sessionId);
        }
        return sessions.sort();
      };
      const before = await roster();
      if (!before || !pinned()) return failure;
      if (await confirm(before.length) !== true) return "cancelled";
      if (!pinned() || JSON.stringify(before) !== JSON.stringify(await roster()) || !pinned()) return "changed";
      failure = "stop_failed";
      await connection.stop(pinned);
      // An acknowledgement starts shutdown. Wait for the process and its
      // singleton to go away before allowing normal startup in the same home.
      const until = Date.now() + defaultStopTimeoutMs;
      while (current() && Date.now() < until) {
        let gone = false;
        try { process.kill(pid, 0); } catch (err) { gone = err.code === "ESRCH"; }
        if (gone && !fs.existsSync(path.join(nexusHome, "daemon.pid")) &&
            !fs.existsSync(path.join(nexusHome, "daemon.lock")) &&
            !fs.existsSync(path.join(nexusHome, "daemon-ipc-endpoint.json"))) {
          failure = "start_failed";
          const started = await restart({ reason: "confirmed_older_replacement" });
          return started.ownership === "supervised" && started.state === "healthy" ? "started" : failure;
        }
        await new Promise(resolve => setTimeout(resolve, startupPollMs));
      }
      return failure;
    } catch {
      return failure;
    } finally {
      switchingDaemon = false;
    }
  }

  function enterOlderDaemon(gen, existing, versionInfo, reason) {
    ownership = "none";
    consecutiveFailures = 0;
    healthySinceMs = null;
    startupAttemptStartedAtMs = null;
    clearTimers();
    const expectedVersion =
      resolvedRuntime?.versionLock?.nexusVersion
      || resolvedRuntime?.manifest?.nexusVersion
      || null;
    const detectedVersion = versionInfo?.version || null;
    olderBoot = existing?.ipc?.daemonBootId ?? null;
    const detectedPid = existing?.ipc?.pid ?? versionInfo?.pid ?? olderProcessId();
    const summary = detectedVersion
      ? `An older Nexus (${detectedVersion}) is running. Update it, or let Lens use its own.`
      : "An older Nexus is running. Update it, or let Lens use its own.";
    olderDaemon = {
      pid: detectedPid,
      detectedVersion,
      expectedVersion,
      socketPath: existing?.ipc?.socketPath || null,
      reason: existing?.reason || reason || "older_daemon",
      details: sanitizeDiagnosticText(
        [
          summary,
          expectedVersion ? `Expected Nexus: ${expectedVersion}` : "",
          detectedPid ? `PID: ${detectedPid}` : "",
          existing?.reason ? `Health probe: ${existing.reason}` : "",
        ].filter(Boolean).join("\n"),
        600,
      ),
    };
    lastError = summary;
    lastFailureDetail = olderDaemon.details;
    setState("older_daemon", "lens.nexus.supervisor.older_daemon", {
      pid: detectedPid,
      detectedVersion,
      expectedVersion,
      reason: olderDaemon.reason,
    });
    return statusSnapshot();
  }

  async function spawnSupervised(gen, reason) {
    if (stopping || gen !== generation) return statusSnapshot();

    // Belt-and-suspenders guard: never spawn a bundled daemon on a systemd-managed
    // or adopt-only install, even if the external daemon is momentarily restarting.
    if (adoptOnly) {
      const existing = await runHealthProbe();
      if (stopping || gen !== generation) return statusSnapshot();
      if (existing.ok) {
        return adoptRunningDaemon(gen, existing, {
          logExtra: { avoidedDuplicateSpawn: true, adoptOnly: true, trigger: reason },
        });
      }
      return waitForExternalDaemon(gen, reason, existing);
    }

    // Belt-and-suspenders guard: unless explicitly forced to supervise (isolated
    // tests), never spawn a second daemon on a nexusHome that already has a
    // live Nexus daemon or verified Nexus Gateway. Dead/foreign gateway.json never counts.
    if (!forceSupervise) {
      const existing = await runHealthProbe();
      if (stopping || gen !== generation) return statusSnapshot();
      if (existing.ipc?.ok) {
        const expectedVersion =
          resolvedRuntime?.versionLock?.nexusVersion
          || resolvedRuntime?.manifest?.nexusVersion
          || null;
        if (resolvedRuntime?.ok && !matchesBundledDaemon(existing.ipc)) {
          const versionInfo = await probeDaemonVersionFn(nexusHome, healthTimeoutMs);
          if (stopping || gen !== generation) return statusSnapshot();
          if (isOlderOrUnversionedLegacy(existing, versionInfo, expectedVersion)) {
            return enterOlderDaemon(gen, existing, versionInfo, reason);
          }
        }
        if (existing.ok) {
          return adoptRunningDaemon(gen, existing, {
            logExtra: { avoidedDuplicateSpawn: true, trigger: reason },
          });
        }
        return waitForExternalDaemon(gen, reason, existing);
      }
      const existingGw = await verifyExistingGatewayDiscovery();
      if (stopping || gen !== generation) return statusSnapshot();
      if (existingGw.valid) {
        return waitForExternalDaemon(gen, reason, existing);
      }
    }

    const runtime = resolveRuntimeFn({ rootDir, env });
    resolvedRuntime = runtime;

    if (!runtime.ok) {
      ownership = "none";
      lastError = runtime.detail || runtime.reason;
      lastFailureDetail = buildFailureDetail(lastError, runtime.reason);
      const event =
        runtime.reason === "unbundled"
          ? "lens.nexus.supervisor.unbundled"
          : "lens.nexus.supervisor.version_mismatch";
      const nextState =
        runtime.reason === "unbundled" ? "unbundled" : "version_mismatch";
      setState(nextState, event, {
        reason: runtime.reason,
        detail: runtime.detail,
        expectedNexusVersion: runtime.versionLock?.nexusVersion || null,
        actualNexusVersion: runtime.manifest?.nexusVersion || null,
      });
      return statusSnapshot();
    }

    ownership = "supervised";
    olderDaemon = null;
    // A stale gateway.json from an older Nexus install must never suppress the first-start budget.
    firstStart =
      !fs.existsSync(handoffFile)
      && !fs.existsSync(path.join(nexusHome, ".lens-default-plugins-installed"));
    if (startupAttemptStartedAtMs === null) {
      startupAttemptStartedAtMs = Date.now();
    }
    try {
      fs.mkdirSync(nexusHome, { recursive: true, mode: 0o700 });
    } catch {
      // ignore in mocked environments
    }

    const daemonArgs = Array.isArray(options.daemonArgs)
      ? options.daemonArgs
      : ["daemon", "run"];
    pluginsReady = false;
    daemonStderrTail = "";
    gatewayStderrTail = "";
    daemonEnv = buildDaemonEnv(runtime);

    let spawned;
    try {
      spawned = spawnFn(runtime.binaryPath, daemonArgs, {
        cwd: runtime.bundleDir,
        env: daemonEnv,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      lastError = err?.message || String(err);
      lastFailureDetail = buildFailureDetail(lastError, "spawn_error");
      emitLog("lens.nexus.supervisor.spawn_error", {
        reason: lastError,
      });
      scheduleRestart(gen, "spawn_error");
      return statusSnapshot();
    }

    child = spawned;
    daemonStartedAtMs = Date.now();
    setState("starting", "lens.nexus.supervisor.start", {
      reason,
      binaryPath: runtime.binaryPath,
      args: daemonArgs,
      firstStart,
    });

    if (spawned.stderr && typeof spawned.stderr.on === "function") {
      spawned.stderr.on("data", (chunk) => {
        // Keep child stderr strictly in memory for allowlist classification; never forward raw chunks.
        daemonStderrTail = appendStderrTail(daemonStderrTail, chunk);
      });
    }

    spawned.once("error", (err) => {
      if (child !== spawned || stopping || gen !== generation) return;
      child = null;
      lastError = err?.message || String(err);
      lastFailureDetail = buildFailureDetail(lastError, "process_error", { program: "nexus" });
      emitLog("lens.nexus.supervisor.error", {
        reason: lastError,
      });
      clearTimers();
      void Promise.resolve(stopGateway()).then(() => scheduleRestart(gen, "process_error"));
    });

    spawned.once("exit", (code, signal) => {
      if (child !== spawned) return;
      child = null;
      clearTimers();
      if (stopping || gen !== generation) {
        return;
      }
      healthySinceMs = null;
      const diagnostic = summarizeKnownDiagnostics(daemonStderrTail);
      if (isIncompatibleStoreText(daemonStderrTail)) {
        // Read-only reporting: Lens never moves or deletes store files.
        const reasonText = diagnostic || "Nexus cannot open the older store on this computer.";
        incompatibleStore = {
          storePath: nexusHome,
          reason: reasonText,
          summary: `Nexus cannot open the older store in ${nexusHome} (${reasonText}).`,
          details: buildFailureDetail(reasonText, "incompatible_store", {
            program: "nexus",
            code,
            signal,
            storePath: nexusHome,
          }) || reasonText,
        };
        lastError = incompatibleStore.summary;
        lastFailureDetail = incompatibleStore.details;
        startupAttemptStartedAtMs = null;
        emitLog("lens.nexus.supervisor.incompatible_store", {
          code,
          signal,
          storePath: nexusHome,
          reason: reasonText,
          diagnostic: diagnostic || null,
        });
        setState("incompatible_store", "lens.nexus.supervisor.incompatible_store", {
          storePath: nexusHome,
          reason: reasonText,
        });
        void stopGateway();
        return;
      }
      lastError = diagnostic
        ? `Nexus daemon exited unexpectedly (code=${code}, signal=${signal}): ${diagnostic}`
        : `Nexus daemon exited unexpectedly (code=${code}, signal=${signal})`;
      lastFailureDetail = buildFailureDetail(lastError, "unexpected_exit", {
        program: "nexus",
        code,
        signal,
      });
      emitLog("lens.nexus.supervisor.exit", {
        code,
        signal,
        reason: "unexpected_exit",
        diagnostic: diagnostic || null,
      });
      void Promise.resolve(stopGateway()).then(() => scheduleRestart(gen, "unexpected_exit"));
    });

    await waitForStartupHealth(gen, spawned);
    return statusSnapshot();
  }

  async function probeExistingRuntime(gen, reason, { isRestart = false } = {}) {
    const existing = await runHealthProbe();
    if (stopping || gen !== generation) return { handled: true, result: statusSnapshot() };
    if (
      !isRestart &&
      resolvedRuntime?.ok &&
      !adoptOnly &&
      !externalSystemd.detected &&
      !gatewayUrl &&
      matchesBundledDaemon(existing.ipc) &&
      !gatewayRecord() &&
      fs.existsSync(path.join(resolvedRuntime.bundleDir, "gateway", "scripts", "gateway-serve.mjs"))
    ) {
      ownership = "adopted";
      daemonEnv = buildDaemonEnv(resolvedRuntime);
      setState("starting", "lens.nexus.supervisor.gateway_repair");
      await waitForStartupHealth(gen, null);
      return { handled: true, result: statusSnapshot() };
    }
    if (existing.ipc?.ok) {
      if (resolvedRuntime?.ok && !adoptOnly && !externalSystemd.detected && !matchesBundledDaemon(existing.ipc)) {
        const expectedVersion =
          resolvedRuntime.versionLock?.nexusVersion
          || resolvedRuntime.manifest?.nexusVersion
          || null;
        const versionInfo = await probeDaemonVersionFn(nexusHome, healthTimeoutMs);
        if (stopping || gen !== generation) return { handled: true, result: statusSnapshot() };
        if (isOlderOrUnversionedLegacy(existing, versionInfo, expectedVersion)) {
          return { handled: true, result: enterOlderDaemon(gen, existing, versionInfo, reason) };
        }
      }
      if (existing.ok) {
        if (isRestart) {
          const msg =
            "Nexus is already running externally (adopted); restart the external Nexus service instead.";
          const adopted = adoptRunningDaemon(gen, existing, {
            lastError: msg,
            logExtra: { avoidedDuplicateSpawn: true, trigger: reason },
          });
          emitLog("lens.nexus.supervisor.restart_refused_adopted", {
            reason,
            detail: msg,
          });
          return {
            handled: true,
            result: { ...adopted, restartRefused: "adopted_external_service" },
          };
        }
        return { handled: true, result: adoptRunningDaemon(gen, existing) };
      }
      return { handled: true, result: waitForExternalDaemon(gen, reason, existing) };
    }
    if (adoptOnly) {
      return { handled: true, result: waitForExternalDaemon(gen, reason, existing) };
    }
    const existingGw = await verifyExistingGatewayDiscovery();
    if (stopping || gen !== generation) return { handled: true, result: statusSnapshot() };
    if (existingGw.valid) {
      return { handled: true, result: waitForExternalDaemon(gen, reason, existing) };
    }
    return { handled: false, result: null };
  }

  async function start() {
    if (disabled) {
      ownership = "none";
      setState("disabled", "lens.nexus.supervisor.disabled", {
        reason: "LENS_NEXUS_SUPERVISOR_DISABLED",
      });
      return statusSnapshot();
    }
    if (stopping) {
      return statusSnapshot();
    }
    if (startedOnce && (state === "starting" || state === "healthy" || state === "restarting")) {
      return statusSnapshot();
    }
    startedOnce = true;
    generation += 1;
    const gen = generation;
    startupAttemptStartedAtMs = Date.now();

    // Resolve version lock + bundle metadata up front so even adopted runs record version context.
    resolvedRuntime = resolveRuntimeFn({ rootDir, env });
    if (
      !resolvedRuntime.ok &&
      resolvedRuntime.reason !== "unbundled"
    ) {
      // Hard refusal on tampered / version-mismatched bundled Nexus binary.
      ownership = "none";
      lastError = resolvedRuntime.detail || resolvedRuntime.reason;
      lastFailureDetail = buildFailureDetail(lastError, resolvedRuntime.reason);
      setState("version_mismatch", "lens.nexus.supervisor.version_mismatch", {
        reason: resolvedRuntime.reason,
        detail: resolvedRuntime.detail,
        expectedNexusVersion: resolvedRuntime.versionLock?.nexusVersion || null,
        actualNexusVersion: resolvedRuntime.manifest?.nexusVersion || null,
      });
      return statusSnapshot();
    }

    if (resolvedRuntime.ok && !adoptOnly && !forceSupervise && !gatewayUrl && previous?.stoppingAt) {
      await waitForPreviousStop(gen);
      if (stopping || gen !== generation) return statusSnapshot();
    }

    // On Windows with a bundled native nexus-tray.exe (or injected service controller), manage
    // Nexus as the user's persistent Task Scheduler background service outside Lens's program dir.
    const bundledLauncherPath = resolvedRuntime.ok && resolvedRuntime.bundleDir
      ? path.join(resolvedRuntime.bundleDir, "bin", "nexus-tray.exe")
      : "";
    const shouldUseWindowsService = Boolean(
      !adoptOnly &&
        !forceSupervise &&
        resolvedRuntime.ok &&
        (injectedWindowsService || (platform === "win32" && bundledLauncherPath && fs.existsSync(bundledLauncherPath))),
    );
    if (shouldUseWindowsService) {
      return ensureWindowsService(gen, "initial_start");
    }

    // Adopt an already-healthy daemon in `nexusHome` unless forced to supervise.
    // A dead or foreign PID in gateway.json, or a Gateway that does not answer like ours, never counts.
    if (!forceSupervise) {
      const checked = await probeExistingRuntime(gen, "initial_start", { isRestart: false });
      if (checked.handled) return checked.result;
    }

    return spawnSupervised(gen, "initial_start");
  }

  async function ensureWindowsService(gen, triggerReason = "initial_start") {
    if (!windowsService) {
      const inferredInstallDir = resourcesPath
        ? path.dirname(path.resolve(resourcesPath))
        : "";
      windowsService = createWindowsServiceController({
        runtimeRoot: windowsRuntimeRoot || resolveRuntimeRoot({ platform, env }),
        nexusHome,
        installDir: inferredInstallDir,
        platform,
        env,
        execFileFn,
        spawnFn,
        probeHealth: () => probeIpcFn(nexusHome, healthTimeoutMs),
        queryWorkingAgents: queryWorkingAgentsFn,
        confirmUpgradeWithActiveAgents: confirmUpgradeWithActiveAgentsFn,
        healthTimeoutMs: startupTimeoutMs,
        healthPollMs: startupPollMs,
        log: (event, extra) => emitLog(event, extra),
      });
    }
    ownership = "service";
    setState("starting", "lens.nexus.supervisor.service_ensure", {
      bundleDir: resolvedRuntime.bundleDir,
      trigger: triggerReason,
    });
    const rawVersion =
      resolvedRuntime.manifest?.nexusVersion ||
      resolvedRuntime.versionLock?.nexusVersion ||
      "current";
    const rawCommit = String(
      resolvedRuntime.manifest?.sourceCommit ||
      resolvedRuntime.versionLock?.sourceCommit ||
      "",
    ).trim().slice(0, 12);
    const version = rawCommit ? `${rawVersion}-${rawCommit}` : rawVersion;
    let outcome;
    try {
      outcome = await windowsService.installOrUpdate({
        sourceBundleDir: resolvedRuntime.bundleDir,
        version,
      });
    } catch (err) {
      if (stopping || gen !== generation) return statusSnapshot();
      serviceUpgradeDeferred = false;
      lastError = `Nexus Windows service setup failed: ${err && err.message ? err.message : String(err)}`;
      setState("unhealthy", "lens.nexus.supervisor.service_setup_error", {
        error: lastError,
      });
      startHealthLoop(gen);
      return statusSnapshot();
    }
    if (stopping || gen !== generation) return statusSnapshot();
    serviceRuntimeInfo = outcome;
    if (outcome.ok) {
      serviceUpgradeDeferred = false;
      serviceForeignRefused = false;
      daemonBootId = outcome.probe?.daemonBootId || outcome.probe?.bootId || daemonBootId;
      adoptedPid = outcome.probe?.pid || null;
      lastError = outcome.autostartWarning || null;
      lastFailureDetail = null;
      healthySinceMs = Date.now();
      setState("healthy", "lens.nexus.supervisor.service_healthy", {
        action: outcome.action,
        version: outcome.version,
        activeDir: outcome.activeDir,
        autostartRegistered: outcome.autostartRegistered !== false,
        autostartWarning: outcome.autostartWarning || null,
      });
      startHealthLoop(gen);
      return statusSnapshot();
    }
    if (outcome.deferred) {
      serviceUpgradeDeferred = true;
      serviceForeignRefused = false;
      daemonBootId = outcome.probe?.daemonBootId || outcome.probe?.bootId || daemonBootId;
      adoptedPid = outcome.probe?.pid || null;
      lastError =
        outcome.message ||
        "Nexus update postponed while agents are working; restart Nexus when ready.";
      lastFailureDetail = null;
      healthySinceMs = Date.now();
      setState("healthy", "lens.nexus.supervisor.service_upgrade_deferred", {
        reason: outcome.reason || "upgrade_deferred_active_agents",
        workingAgents: outcome.workingAgents || [],
        unknownActivity: Boolean(outcome.unknownActivity),
      });
      startHealthLoop(gen);
      return statusSnapshot();
    }
    if (
      outcome.foreignTaskDetected ||
      outcome.taskQueryUnverified ||
      outcome.foreignDaemonDetected ||
      outcome.daemonOwnerUnverified
    ) {
      serviceUpgradeDeferred = false;
      serviceForeignRefused = true;
      ownership = "none";
      lastError =
        outcome.message ||
        `A Nexus instance outside this Lens installation was left untouched (${outcome.reason || "foreign"}).`;
      lastFailureDetail = buildFailureDetail(lastError, outcome.reason || "foreign_nexus");
      setState("unhealthy", "lens.nexus.supervisor.service_foreign_refused", {
        reason: outcome.reason || "foreign_nexus",
        foreignTaskDetected: Boolean(outcome.foreignTaskDetected),
        taskQueryUnverified: Boolean(outcome.taskQueryUnverified),
        foreignDaemonDetected: Boolean(outcome.foreignDaemonDetected),
        daemonOwnerUnverified: Boolean(outcome.daemonOwnerUnverified),
      });
      startHealthLoop(gen);
      return statusSnapshot();
    }
    if (outcome.rolledBack && outcome.rollbackHealthy) {
      serviceUpgradeDeferred = false;
      serviceForeignRefused = false;
      lastError = outcome.autostartWarning
        ? `Nexus ${outcome.failedVersion} failed health check; rolled back to ${outcome.activeVersion}. ${outcome.autostartWarning}`
        : `Nexus ${outcome.failedVersion} failed health check; rolled back to ${outcome.activeVersion}.`;
      healthySinceMs = Date.now();
      setState("healthy", "lens.nexus.supervisor.service_rolled_back", {
        failedVersion: outcome.failedVersion,
        activeVersion: outcome.activeVersion,
        autostartWarning: outcome.autostartWarning || null,
      });
      startHealthLoop(gen);
      return statusSnapshot();
    }
    serviceUpgradeDeferred = false;
    serviceForeignRefused = false;
    lastError = `Nexus Windows service failed to become healthy (${outcome.reason || "unknown"}).`;
    setState("unhealthy", "lens.nexus.supervisor.service_unhealthy", {
      reason: outcome.reason || "unknown",
      rolledBack: Boolean(outcome.rolledBack),
    });
    startHealthLoop(gen);
    return statusSnapshot();
  }

  async function restart(opts = {}) {
    const reason = (opts && typeof opts.reason === "string" && opts.reason.trim())
      ? opts.reason.trim()
      : "manual_restart";
    if (disabled) {
      return statusSnapshot();
    }

    if ((ownership === "service" || serviceForeignRefused) && windowsService) {
      stopping = false;
      generation += 1;
      const gen = generation;
      clearTimers();
      consecutiveFailures = 0;
      healthySinceMs = null;
      restartCount += 1;
      if ((serviceUpgradeDeferred || serviceForeignRefused) && resolvedRuntime?.ok) {
        return ensureWindowsService(gen, reason);
      }
      setState("restarting", "lens.nexus.supervisor.service_restart", { reason });
      const res = await windowsService.restartService({
        sourceBundleDir: resolvedRuntime?.bundleDir || "",
      });
      if (stopping || gen !== generation) return statusSnapshot();
      if (
        res &&
        (res.foreignTaskDetected ||
          res.taskQueryUnverified ||
          res.foreignDaemonDetected ||
          res.daemonOwnerUnverified)
      ) {
        serviceUpgradeDeferred = false;
        serviceForeignRefused = true;
        ownership = "none";
        lastError =
          res.message ||
          `A Nexus instance outside this Lens installation was left untouched (${res.reason || "foreign"}).`;
        lastFailureDetail = buildFailureDetail(lastError, res.reason || "foreign_nexus");
        setState("unhealthy", "lens.nexus.supervisor.service_foreign_refused", {
          reason: res.reason || "foreign_nexus",
        });
        startHealthLoop(gen);
        return statusSnapshot();
      }
      if (res && res.ok) {
        daemonBootId = res.probe?.daemonBootId || res.probe?.bootId || daemonBootId;
        lastError = null;
        healthySinceMs = Date.now();
        setState("healthy", "lens.nexus.supervisor.service_restarted", { reason });
      } else {
        lastError = "Nexus Windows service did not become healthy after restart.";
        setState("unhealthy", "lens.nexus.supervisor.service_restart_unhealthy", { reason });
      }
      startHealthLoop(gen);
      return statusSnapshot();
    }

    // Never spawn a second Nexus daemon on top of an adopted external service
    // (such as a user systemd unit). Report the refusal clearly and keep
    // monitoring the adopted daemon.
    if (ownership === "adopted") {
      lastError =
        "Nexus is externally managed (adopted); restart the external Nexus service instead.";
      emitLog("lens.nexus.supervisor.restart_refused_adopted", {
        reason,
        detail: lastError,
      });
      if (onStatusChange) {
        try {
          onStatusChange(statusSnapshot());
        } catch {
          // ignore
        }
      }
      return {
        ...statusSnapshot(),
        restartRefused: "adopted_external_service",
      };
    }

    stopping = false;
    generation += 1;
    const gen = generation;
    clearTimers();
    crashTimestamps = [];
    backoffAttempt = 0;
    consecutiveFailures = 0;
    healthySinceMs = null;
    startupAttemptStartedAtMs = Date.now();
    lastFailureDetail = null;
    olderDaemon = null;
    incompatibleStore = null;

    if (!resolvedRuntime) {
      resolvedRuntime = resolveRuntimeFn({ rootDir, env });
    }

    emitLog("lens.nexus.supervisor.restart_requested", { reason });
    await stopGateway();
    if (stopping || gen !== generation) return statusSnapshot();

    if (ownership === "supervised" && child) {
      const oldChild = child;
      child = null;
      await stopDaemon(oldChild);
    } else if (!forceSupervise) {
      const checked = await probeExistingRuntime(gen, reason, { isRestart: true });
      if (checked.handled) return checked.result;
    }

    restartCount += 1;
    return spawnSupervised(gen, reason);
  }

  async function checkHealth() {
    if (disabled || stopping || ["stopped", "starting", "restarting", "failed"].includes(state)) {
      return statusSnapshot();
    }
    return checkHealthInternal(generation);
  }

  function isRunning() {
    return Boolean(
      stopPromise || gatewayChild || gatewayDrain ||
        (ownership === "supervised" &&
          child &&
          child.exitCode === null &&
          child.signalCode === null),
    );
  }

  async function stop(timeoutMs = defaultStopTimeoutMs) {
    if (stopPromise) return stopPromise;
    stopping = true;
    generation += 1;
    clearTimers();

    const activeChild = ownership === "supervised" ? child : null;
    const wasAdopted = ownership === "adopted";
    const wasService = ownership === "service";
    if (activeChild && !gatewayUrl) {
      saveHandoff({ stoppingAt: Date.now(), daemonPid: activeChild.pid, gatewayPid: gatewayChild?.pid });
    }
    child = null;

    const run = (async () => {
      const gateway = await stopGateway(Math.min(timeoutMs, GATEWAY_STOP_TIMEOUT_MS));
      let outcome = { forced: false, alreadyExited: true };
      if (activeChild) {
        outcome = await stopDaemon(activeChild, timeoutMs);
      }
      if (gateway?.forced) outcome.forced = true;
      setState("stopped", "lens.nexus.supervisor.stopped", {
        forced: Boolean(outcome.forced),
        adoptedLeftRunning: wasAdopted,
        serviceLeftRunning: wasService,
      });
      return {
        ...outcome,
        adoptedLeftRunning: wasAdopted,
        serviceLeftRunning: wasService,
      };
    })().finally(() => {
      if (stopPromise === run) {
        stopPromise = null;
      }
    });

    stopPromise = run;
    return run;
  }

  async function stopService() {
    if (serviceForeignRefused) {
      return {
        ...statusSnapshot(),
        ok: false,
        stoppedService: false,
        foreignRefused: true,
      };
    }
    if (ownership === "service" && windowsService) {
      clearTimers();
      const res = await windowsService.stopService({
        sourceBundleDir: resolvedRuntime?.bundleDir || "",
      });
      if (
        res &&
        (res.foreignTaskDetected ||
          res.taskQueryUnverified ||
          res.foreignDaemonDetected ||
          res.daemonOwnerUnverified)
      ) {
        serviceUpgradeDeferred = false;
        serviceForeignRefused = true;
        ownership = "none";
        lastError =
          res.message ||
          `A Nexus instance outside this Lens installation was left untouched (${res.reason || "foreign"}).`;
        lastFailureDetail = buildFailureDetail(lastError, res.reason || "foreign_nexus");
        setState("unhealthy", "lens.nexus.supervisor.service_foreign_refused", {
          reason: res.reason || "foreign_nexus",
        });
        return {
          ...statusSnapshot(),
          ok: false,
          stoppedService: false,
          foreignRefused: true,
        };
      }
      setState("stopped", "lens.nexus.supervisor.service_stopped", {});
      return { ok: true, stoppedService: true };
    }
    return stop();
  }

  return {
    start,
    useBundledNexus,
    restart,
    stop,
    stopService,
    checkHealth,
    isRunning,
    getStatus: statusSnapshot,
  };
}

module.exports = {
  NEXUS_VERSION_LOCK_FILE,
  NEXUS_BUNDLE_MANIFEST_FILE,
  summarizeKnownDiagnostics,
  sanitizeDiagnosticText,
  isValidIpcEndpointPath,
  isVersionOlder,
  isOurGatewayHealthPayload,
  isIncompatibleStoreText,
  detectExternalSystemdInstall,
  readVersionLock,
  resolveBundledNexusRuntime,
  probeDaemonIpcEndpoint,
  probeDaemonVersion,
  probeGatewayHttpHealth,
  createNexusSupervisor,
};
