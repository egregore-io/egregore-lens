"use strict";

const { spawn: defaultSpawn } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const https = require("node:https");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { stopChildGracefully } = require("./bridgeShutdown.cjs");

const NEXUS_VERSION_LOCK_FILE = "nexus-version-lock.json";
const NEXUS_BUNDLE_MANIFEST_FILE = "nexus-bundle-manifest.json";

const DEFAULT_HEALTH_PATH = "/api/v1/health";
const DEFAULT_STARTUP_POLL_MS = 150;
const DEFAULT_STARTUP_TIMEOUT_MS = 15_000;
const DEFAULT_HEALTH_INTERVAL_MS = 5_000;
const DEFAULT_HEALTH_TIMEOUT_MS = 2_000;
const DEFAULT_UNHEALTHY_THRESHOLD = 3;
const DEFAULT_INITIAL_BACKOFF_MS = 500;
const DEFAULT_MAX_BACKOFF_MS = 15_000;
const DEFAULT_CRASH_LOOP_WINDOW_MS = 60_000;
const DEFAULT_MAX_CRASH_LOOP_RESTARTS = 5;
const DEFAULT_HEALTHY_RESET_MS = 10_000;
const DEFAULT_STOP_TIMEOUT_MS = 3_000;

function readJsonFileSync(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function isExecutableSync(filePath) {
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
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

  const relBin = typeof manifest.binary === "string" && manifest.binary.trim()
    ? manifest.binary.trim()
    : path.join("bin", "nexus");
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

/**
 * Probe the Nexus daemon AF_UNIX IPC endpoint declared in `$NEXUS_HOME/daemon-ipc-endpoint.json`.
 */
function probeDaemonIpcEndpoint(nexusHome, timeoutMs = DEFAULT_HEALTH_TIMEOUT_MS) {
  const endpointPath = path.join(nexusHome, "daemon-ipc-endpoint.json");
  const info = readJsonFileSync(endpointPath);
  if (!info || typeof info !== "object") {
    return Promise.resolve({ ok: false, reason: "endpoint_missing" });
  }
  // Real Nexus `daemon-ipc-endpoint.json` (revision 1) uses `path`; accept legacy
  // `socketPath` / `socket_path` only as fallbacks.
  const rawPath =
    typeof info.path === "string" && info.path.trim()
      ? info.path.trim()
      : typeof info.socketPath === "string" && info.socketPath.trim()
        ? info.socketPath.trim()
        : typeof info.socket_path === "string" && info.socket_path.trim()
          ? info.socket_path.trim()
          : "";
  const socketPath = rawPath;
  if (!socketPath || !path.isAbsolute(socketPath) || socketPath.includes("\0")) {
    return Promise.resolve({ ok: false, reason: "endpoint_invalid" });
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
      finish({ ok: false, reason: "ipc_timeout", socketPath });
    }, timeoutMs);
    if (typeof timer.unref === "function") timer.unref();

    socket.once("connect", () => {
      finish({
        ok: true,
        socketPath,
        daemonBootId: info.daemonBootId || info.daemon_boot_id || null,
        pid: typeof info.pid === "number" ? info.pid : null,
      });
    });
    socket.once("error", (err) => {
      finish({
        ok: false,
        reason: err?.code || "ipc_connect_failed",
        socketPath,
      });
    });
  });
}

/**
 * Optional HTTP health probe against the Nexus Gateway `/api/v1/health` endpoint.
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
        res.resume();
        const statusCode = res.statusCode || 0;
        res.on("end", () => {
          if (statusCode >= 200 && statusCode < 300) {
            finish({ ok: true, statusCode });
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
  const probeIpcFn = options.probeIpc || probeDaemonIpcEndpoint;
  const probeHttpFn = options.probeHttp || probeGatewayHttpHealth;
  const resolveRuntimeFn = options.resolveRuntime || resolveBundledNexusRuntime;
  const onStatusChange =
    typeof options.onStatusChange === "function" ? options.onStatusChange : null;

  const startupPollMs = options.startupPollMs ?? DEFAULT_STARTUP_POLL_MS;
  const startupTimeoutMs = options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
  const healthIntervalMs = options.healthIntervalMs ?? DEFAULT_HEALTH_INTERVAL_MS;
  const healthTimeoutMs = options.healthTimeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS;
  const unhealthyThreshold = options.unhealthyThreshold ?? DEFAULT_UNHEALTHY_THRESHOLD;
  const initialBackoffMs = options.initialBackoffMs ?? DEFAULT_INITIAL_BACKOFF_MS;
  const maxBackoffMs = options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
  const crashLoopWindowMs = options.crashLoopWindowMs ?? DEFAULT_CRASH_LOOP_WINDOW_MS;
  const maxCrashLoopRestarts = options.maxCrashLoopRestarts ?? DEFAULT_MAX_CRASH_LOOP_RESTARTS;
  const healthyResetMs = options.healthyResetMs ?? DEFAULT_HEALTHY_RESET_MS;
  const defaultStopTimeoutMs = options.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;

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
  let ownership = "none"; // "none" | "adopted" | "supervised"
  let child = null;
  let stopping = false;
  let stopPromise = null;
  let startedOnce = false;
  let generation = 0;

  let healthTimer = null;
  let restartTimer = null;
  let healthySinceMs = null;
  let consecutiveFailures = 0;
  let restartCount = 0;
  let backoffAttempt = 0;
  let crashTimestamps = [];

  let resolvedRuntime = null;
  let lastError = null;
  let lastHealth = null;
  let daemonBootId = null;
  let adoptedPid = null;
  let healthCheckInFlight = null;

  function statusSnapshot() {
    const manifest = resolvedRuntime?.manifest || null;
    const lock = resolvedRuntime?.versionLock || null;
    return {
      state,
      ownership,
      nexusHome,
      bundleDir: resolvedRuntime?.bundleDir || null,
      binaryPath: resolvedRuntime?.binaryPath || null,
      lensVersion: manifest?.lensVersion || lock?.lensVersion || null,
      nexusVersion: manifest?.nexusVersion || lock?.nexusVersion || null,
      expectedNexusVersion: lock?.nexusVersion || null,
      pid: ownership === "supervised" ? (child?.pid ?? null) : adoptedPid,
      daemonBootId,
      restartCount,
      consecutiveFailures,
      lastError,
      lastHealth,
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
    const existingPath = env.PATH || "/usr/bin:/bin";
    return {
      ...env,
      NEXUS_HOME: nexusHome,
      NEXUS_RUNTIME_DIR: runtime.bundleDir,
      LENS_BUNDLED_NEXUS_DIR: runtime.bundleDir,
      LENS_SUPERVISED_NEXUS: "1",
      PATH: `${binDir}${path.delimiter}${existingPath}`,
    };
  }

  function healthPathForRuntime() {
    return (
      resolvedRuntime?.manifest?.healthPath ||
      resolvedRuntime?.versionLock?.healthPath ||
      DEFAULT_HEALTH_PATH
    );
  }

  async function runHealthProbe() {
    const ipc = await probeIpcFn(nexusHome, healthTimeoutMs);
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
    const httpProbe = await probeHttpFn(
      gatewayUrl,
      healthPathForRuntime(),
      healthTimeoutMs,
    );
    const ok = Boolean(ipc.ok && httpProbe && httpProbe.ok);
    const result = {
      ok,
      checkedAt: new Date().toISOString(),
      ipc,
      http: httpProbe,
      reason: ok ? null : httpProbe?.reason || "http_unhealthy",
    };
    if (ipc.daemonBootId) daemonBootId = ipc.daemonBootId;
    if (ownership === "adopted" && typeof ipc.pid === "number") {
      adoptedPid = ipc.pid;
    }
    lastHealth = result;
    return result;
  }

  async function waitForStartupHealth(gen, activeChild) {
    const deadline = Date.now() + startupTimeoutMs;
    while (!stopping && gen === generation) {
      if (
        !activeChild ||
        child !== activeChild ||
        activeChild.exitCode !== null ||
        activeChild.signalCode !== null
      ) {
        return false;
      }
      const probe = await runHealthProbe();
      if (stopping || gen !== generation || child !== activeChild) return false;
      if (probe.ok) {
        consecutiveFailures = 0;
        lastError = null;
        healthySinceMs = Date.now();
        setState("healthy", "lens.nexus.supervisor.healthy", {
          daemonBootId,
          socketPath: probe.ipc?.socketPath || null,
        });
        startHealthLoop(gen);
        return true;
      }
      if (Date.now() >= deadline) {
        lastError = `Nexus did not become healthy within ${startupTimeoutMs}ms (${probe.reason || "unknown"})`;
        emitLog("lens.nexus.supervisor.startup_timeout", {
          reason: probe.reason || "timeout",
          timeoutMs: startupTimeoutMs,
        });
        await handleUnhealthySupervisor(gen, "startup_timeout");
        return false;
      }
      await new Promise((resolve) => {
        const t = setTimeout(resolve, startupPollMs);
        if (typeof t.unref === "function") t.unref();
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
      const probe = await runHealthProbe();
      if (stopping || gen !== generation) return statusSnapshot();

      if (probe.ok) {
        if (
          healthySinceMs !== null &&
          Date.now() - healthySinceMs >= healthyResetMs
        ) {
          backoffAttempt = 0;
        }
        const wasUnhealthy = state !== "healthy";
        consecutiveFailures = 0;
        lastError = null;
        if (wasUnhealthy) {
          healthySinceMs = Date.now();
          setState("healthy", "lens.nexus.supervisor.recovered", {
            daemonBootId,
          });
        }
        return statusSnapshot();
      }

      consecutiveFailures += 1;
      lastError = `Health check failed (${probe.reason || "unknown"})`;
      emitLog("lens.nexus.supervisor.health_check_failed", {
        reason: probe.reason || "unknown",
        consecutiveFailures,
        threshold: unhealthyThreshold,
      });

      if (consecutiveFailures >= unhealthyThreshold) {
        healthySinceMs = null;
        setState("unhealthy", "lens.nexus.supervisor.unhealthy", {
          reason: probe.reason || "unknown",
          consecutiveFailures,
        });
        if (ownership === "supervised") {
          await handleUnhealthySupervisor(gen, "health_check_failed");
        }
      }
      return statusSnapshot();
    })().finally(() => {
      healthCheckInFlight = null;
    });
    return healthCheckInFlight;
  }

  async function handleUnhealthySupervisor(gen, reason) {
    if (stopping || gen !== generation) return;
    if (ownership !== "supervised") return;
    clearTimers();
    const activeChild = child;
    child = null;
    if (activeChild) {
      try {
        await stopChildGracefully(activeChild, { timeoutMs: defaultStopTimeoutMs });
      } catch {
        // ignore
      }
    }
    if (stopping || gen !== generation) return;
    scheduleRestart(gen, reason);
  }

  function scheduleRestart(gen, reason) {
    if (stopping || gen !== generation) return;
    const now = Date.now();
    crashTimestamps = crashTimestamps.filter((ts) => now - ts <= crashLoopWindowMs);
    crashTimestamps.push(now);

    if (crashTimestamps.length > maxCrashLoopRestarts) {
      lastError = `Nexus exceeded ${maxCrashLoopRestarts} restarts within ${crashLoopWindowMs}ms`;
      clearTimers();
      setState("failed", "lens.nexus.supervisor.crash_loop", {
        reason,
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
      void spawnSupervised(gen, reason);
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
    // healthy external daemon (e.g. systemd user service).
    if (!forceSupervise) {
      const existing = await runHealthProbe();
      if (stopping || gen !== generation) return statusSnapshot();
      if (existing.ok) {
        return adoptRunningDaemon(gen, existing, {
          logExtra: { avoidedDuplicateSpawn: true, trigger: reason },
        });
      }
    }

    const runtime = resolveRuntimeFn({ rootDir, env });
    resolvedRuntime = runtime;

    if (!runtime.ok) {
      ownership = "none";
      lastError = runtime.detail || runtime.reason;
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
    try {
      fs.mkdirSync(nexusHome, { recursive: true, mode: 0o700 });
    } catch {
      // ignore in mocked environments
    }

    const daemonArgs = Array.isArray(options.daemonArgs)
      ? options.daemonArgs
      : ["daemon", "run"];
    const spawnEnv = buildDaemonEnv(runtime);

    let spawned;
    try {
      spawned = spawnFn(runtime.binaryPath, daemonArgs, {
        cwd: runtime.bundleDir,
        env: spawnEnv,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      lastError = err?.message || String(err);
      emitLog("lens.nexus.supervisor.spawn_error", {
        reason: lastError,
      });
      scheduleRestart(gen, "spawn_error");
      return statusSnapshot();
    }

    child = spawned;
    setState("starting", "lens.nexus.supervisor.start", {
      reason,
      binaryPath: runtime.binaryPath,
      args: daemonArgs,
    });

    if (spawned.stderr && typeof spawned.stderr.on === "function") {
      spawned.stderr.on("data", (chunk) => {
        if (writeStderr) {
          writeStderr(`[lens-nexus] ${chunk}`);
        }
      });
    }

    spawned.once("error", (err) => {
      if (child !== spawned || stopping || gen !== generation) return;
      child = null;
      lastError = err?.message || String(err);
      emitLog("lens.nexus.supervisor.error", {
        reason: lastError,
      });
      clearTimers();
      scheduleRestart(gen, "process_error");
    });

    spawned.once("exit", (code, signal) => {
      if (child !== spawned) return;
      child = null;
      clearTimers();
      if (stopping || gen !== generation) {
        return;
      }
      healthySinceMs = null;
      lastError = `Nexus daemon exited unexpectedly (code=${code}, signal=${signal})`;
      emitLog("lens.nexus.supervisor.exit", {
        code,
        signal,
        reason: "unexpected_exit",
      });
      scheduleRestart(gen, "unexpected_exit");
    });

    await waitForStartupHealth(gen, spawned);
    return statusSnapshot();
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

    // Resolve version lock + bundle metadata up front so even adopted runs record version context.
    resolvedRuntime = resolveRuntimeFn({ rootDir, env });
    if (
      !resolvedRuntime.ok &&
      resolvedRuntime.reason !== "unbundled"
    ) {
      // Hard refusal on tampered / version-mismatched bundled Nexus binary.
      ownership = "none";
      lastError = resolvedRuntime.detail || resolvedRuntime.reason;
      setState("version_mismatch", "lens.nexus.supervisor.version_mismatch", {
        reason: resolvedRuntime.reason,
        detail: resolvedRuntime.detail,
        expectedNexusVersion: resolvedRuntime.versionLock?.nexusVersion || null,
        actualNexusVersion: resolvedRuntime.manifest?.nexusVersion || null,
      });
      return statusSnapshot();
    }

    // Adopt an already-healthy daemon in `nexusHome` unless forced to supervise.
    if (!forceSupervise) {
      const existing = await runHealthProbe();
      if (stopping || gen !== generation) return statusSnapshot();
      if (existing.ok) {
        return adoptRunningDaemon(gen, existing);
      }
      if (adoptOnly) {
        return waitForExternalDaemon(gen, "initial_start", existing);
      }
    }

    return spawnSupervised(gen, "initial_start");
  }

  async function restart(opts = {}) {
    const reason = (opts && typeof opts.reason === "string" && opts.reason.trim())
      ? opts.reason.trim()
      : "manual_restart";
    if (disabled) {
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

    emitLog("lens.nexus.supervisor.restart_requested", { reason });

    if (ownership === "supervised" && child) {
      const oldChild = child;
      child = null;
      await stopChildGracefully(oldChild, { timeoutMs: defaultStopTimeoutMs });
    } else if (!forceSupervise) {
      const existing = await runHealthProbe();
      if (stopping || gen !== generation) return statusSnapshot();
      if (existing.ok) {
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
          ...adopted,
          restartRefused: "adopted_external_service",
        };
      }
    }

    restartCount += 1;
    return spawnSupervised(gen, reason);
  }

  async function checkHealth() {
    if (disabled || stopping || state === "stopped") {
      return statusSnapshot();
    }
    return checkHealthInternal(generation);
  }

  function isRunning() {
    return Boolean(
      stopPromise ||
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
    child = null;

    const run = (async () => {
      let outcome = { forced: false, alreadyExited: true };
      if (activeChild) {
        outcome = await stopChildGracefully(activeChild, { timeoutMs });
      }
      setState("stopped", "lens.nexus.supervisor.stopped", {
        forced: Boolean(outcome.forced),
        adoptedLeftRunning: wasAdopted,
      });
      return {
        ...outcome,
        adoptedLeftRunning: wasAdopted,
      };
    })().finally(() => {
      if (stopPromise === run) {
        stopPromise = null;
      }
    });

    stopPromise = run;
    return run;
  }

  return {
    start,
    restart,
    stop,
    checkHealth,
    isRunning,
    getStatus: statusSnapshot,
  };
}

module.exports = {
  NEXUS_VERSION_LOCK_FILE,
  NEXUS_BUNDLE_MANIFEST_FILE,
  detectExternalSystemdInstall,
  readVersionLock,
  resolveBundledNexusRuntime,
  probeDaemonIpcEndpoint,
  probeGatewayHttpHealth,
  createNexusSupervisor,
};
