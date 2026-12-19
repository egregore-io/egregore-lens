"use strict";

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const http = require("node:http");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const {
  createNexusSupervisor,
  resolveBundledNexusRuntime,
} = require("./nexusSupervisor.cjs");

const repoRoot = path.resolve(__dirname, "..");
const repoPackageJson = JSON.parse(
  fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"),
);
const repoVersionLock = JSON.parse(
  fs.readFileSync(path.join(repoRoot, "nexus-version-lock.json"), "utf8"),
);

async function createFakeNexusSource(baseDir, { version = repoVersionLock.nexusVersion, script } = {}) {
  const srcDir = path.join(baseDir, "nexus-src");
  await fsp.mkdir(path.join(srcDir, "bin"), { recursive: true });
  await fsp.mkdir(path.join(srcDir, "gateway"), { recursive: true });
  await fsp.writeFile(
    path.join(srcDir, "gateway", "package.json"),
    JSON.stringify({ name: "nexus-gateway", version }, null, 2),
  );
  await fsp.writeFile(path.join(srcDir, "SOURCE-COMMIT"), "deadbeef1234\n");
  const nexusBin = path.join(srcDir, "bin", "nexus");
  await fsp.writeFile(
    nexusBin,
    script || `#!/usr/bin/env bash\necho "nexus ${version}"\n`,
    { mode: 0o755 },
  );
  return srcDir;
}

function readJsonl(filePath) {
  return fs
    .readFileSync(filePath, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

async function waitFor(predicate, { timeoutMs = 5000, intervalMs = 25, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

test("bundler: bundles version-locked Nexus runtime, verifies SHA-256, and audits relocatability", async () => {
  const { bundleElectronNexus, auditRelocatableNexus } = await import(
    path.join(repoRoot, "scripts", "bundle-electron-nexus.mjs")
  );
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "t1895-bundle-"));
  try {
    const srcDir = await createFakeNexusSource(tmp);
    const outDir = path.join(tmp, "out");
    await fsp.mkdir(outDir, { recursive: true });

    const result = await bundleElectronNexus({
      root: repoRoot,
      outDir,
      packageJson: repoPackageJson,
      env: { ...process.env, LENS_BUNDLE_NEXUS_DIR: srcDir },
    });

    assert.equal(result.nexusVersion, repoVersionLock.nexusVersion);
    assert.equal(result.lensVersion, repoVersionLock.lensVersion);
    assert.equal(result.relativeDir, path.join("resources", "nexus"));
    assert.match(result.binarySha256, /^[0-9a-f]{64}$/);

    // Clean audit passes
    const audited = await auditRelocatableNexus({
      destDir: result.destDir,
      hostRoot: repoRoot,
      versionLock: repoVersionLock,
    });
    assert.equal(audited.nexusVersion, repoVersionLock.nexusVersion);

    // Absolute symlink fails audit
    const absLink = path.join(result.destDir, "bin", "abs-link");
    await fsp.symlink("/usr/bin/env", absLink);
    await assert.rejects(
      () => auditRelocatableNexus({ destDir: result.destDir, hostRoot: repoRoot, versionLock: repoVersionLock }),
      /Non-relocatable absolute symlink/,
    );
    await fsp.rm(absLink);

    // Escaping relative symlink fails audit
    const escLink = path.join(result.destDir, "bin", "esc-link");
    await fsp.symlink("../../../../etc/hosts", escLink);
    await assert.rejects(
      () => auditRelocatableNexus({ destDir: result.destDir, hostRoot: repoRoot, versionLock: repoVersionLock }),
      /Symlink escapes bundled Nexus root/,
    );
    await fsp.rm(escLink);

    // Tampered binary fails SHA-256 check
    await fsp.appendFile(result.nexusBin, "# tampered\n");
    await assert.rejects(
      () => auditRelocatableNexus({ destDir: result.destDir, hostRoot: repoRoot, versionLock: repoVersionLock }),
      /SHA-256 does not match manifest/,
    );
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true });
  }
});

test("bundler: rejects mismatched Nexus version against nexus-version-lock.json", async () => {
  const { bundleElectronNexus } = await import(
    path.join(repoRoot, "scripts", "bundle-electron-nexus.mjs")
  );
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "t1895-mismatch-"));
  try {
    const srcDir = await createFakeNexusSource(tmp, { version: "9.9.9-wrong" });
    const outDir = path.join(tmp, "out");
    await fsp.mkdir(outDir, { recursive: true });

    await assert.rejects(
      () =>
        bundleElectronNexus({
          root: repoRoot,
          outDir,
          packageJson: repoPackageJson,
          env: { ...process.env, LENS_BUNDLE_NEXUS_DIR: srcDir },
        }),
      /Bundled Nexus version mismatch/,
    );
    assert.equal(fs.existsSync(path.join(outDir, "resources", "nexus")), false);
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true });
  }
});

test("packaging scripts: prealpha and AppImage wire bundleElectronNexus and export LENS_BUNDLED_NEXUS_DIR", () => {
  const prealpha = fs.readFileSync(
    path.join(repoRoot, "scripts", "build-electron-prealpha.mjs"),
    "utf8",
  );
  const appImage = fs.readFileSync(
    path.join(repoRoot, "scripts", "build-electron-appimage.mjs"),
    "utf8",
  );
  assert.match(prealpha, /bundleElectronNexus/);
  assert.match(prealpha, /NEXUS_VERSION_LOCK_FILE/);
  assert.match(prealpha, /LENS_BUNDLED_NEXUS_DIR/);
  assert.match(appImage, /resources", "nexus"/);
  assert.match(appImage, /LENS_BUNDLED_NEXUS_DIR/);
});

test("supervisor: refuses version-mismatched or checksum-tampered bundle and logs structured error", async () => {
  const { bundleElectronNexus } = await import(
    path.join(repoRoot, "scripts", "bundle-electron-nexus.mjs")
  );
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "t1895-sup-lock-"));
  try {
    const srcDir = await createFakeNexusSource(tmp);
    const outDir = path.join(tmp, "out");
    await fsp.mkdir(outDir, { recursive: true });
    const bundled = await bundleElectronNexus({
      root: repoRoot,
      outDir,
      packageJson: repoPackageJson,
      env: { ...process.env, LENS_BUNDLE_NEXUS_DIR: srcDir },
    });

    // Mutate manifest nexusVersion to trigger version_mismatch
    const manifestPath = path.join(bundled.destDir, "nexus-bundle-manifest.json");
    const badManifest = JSON.parse(await fsp.readFile(manifestPath, "utf8"));
    badManifest.nexusVersion = "0.0.1-stale";
    await fsp.writeFile(manifestPath, JSON.stringify(badManifest, null, 2));

    let spawned = 0;
    const dataHome = path.join(tmp, "lens-data");
    const sup = createNexusSupervisor({
      rootDir: repoRoot,
      dataHome,
      nexusHome: path.join(tmp, "nexus-home"),
      env: { ...process.env, LENS_BUNDLED_NEXUS_DIR: bundled.destDir },
      writeStderr: null,
      spawn: () => {
        spawned += 1;
        throw new Error("must not spawn mismatched version");
      },
      probeIpc: async () => ({ ok: false, reason: "endpoint_missing" }),
    });

    const status = await sup.start();
    assert.equal(status.state, "version_mismatch");
    assert.equal(status.ownership, "none");
    assert.equal(spawned, 0);

    const events = readJsonl(path.join(dataHome, "logs", "lens-nexus.jsonl"));
    assert.ok(events.some((e) => e.event === "lens.nexus.supervisor.version_mismatch"));

    // Restore version, tamper binary -> checksum_mismatch refusal
    badManifest.nexusVersion = repoVersionLock.nexusVersion;
    await fsp.writeFile(manifestPath, JSON.stringify(badManifest, null, 2));
    await fsp.appendFile(bundled.nexusBin, "# corrupted\n");
    const resolved = resolveBundledNexusRuntime({
      rootDir: repoRoot,
      env: { ...process.env, LENS_BUNDLED_NEXUS_DIR: bundled.destDir },
    });
    assert.equal(resolved.ok, false);
    assert.equal(resolved.reason, "checksum_mismatch");
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true });
  }
});

test("supervisor: adopts already-healthy external daemon and never kills it on stop", async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "t1895-adopt-"));
  try {
    const dataHome = path.join(tmp, "lens-data");
    let spawned = 0;
    const sup = createNexusSupervisor({
      rootDir: repoRoot,
      dataHome,
      nexusHome: path.join(tmp, "nexus-home"),
      env: { PATH: "/usr/bin:/bin" },
      writeStderr: null,
      healthIntervalMs: 60_000,
      resolveRuntime: () => ({
        ok: true,
        bundleDir: tmp,
        binaryPath: path.join(tmp, "bin", "nexus"),
        manifest: {
          schemaVersion: 1,
          lensVersion: repoVersionLock.lensVersion,
          nexusVersion: repoVersionLock.nexusVersion,
          binary: "bin/nexus",
        },
        versionLock: repoVersionLock,
      }),
      probeIpc: async () => ({
        ok: true,
        socketPath: path.join(tmp, "nexus-home", "daemon-ipc.sock"),
        daemonBootId: "boot_external_1",
        pid: 424242,
      }),
      spawn: () => {
        spawned += 1;
        throw new Error("must not spawn when adopting");
      },
    });

    const status = await sup.start();
    assert.equal(status.state, "healthy");
    assert.equal(status.ownership, "adopted");
    assert.equal(status.daemonBootId, "boot_external_1");
    assert.equal(status.pid, 424242);
    assert.equal(spawned, 0);
    assert.equal(sup.isRunning(), false);

    // Calling restart() while adopted MUST NOT spawn a second daemon!
    const restartRes = await sup.restart({ reason: "renderer_restart" });
    assert.equal(spawned, 0);
    assert.equal(restartRes.ownership, "adopted");
    assert.equal(restartRes.restartRefused, "adopted_external_service");
    assert.match(restartRes.lastError || "", /externally managed/i);

    const stopOutcome = await sup.stop();
    assert.equal(stopOutcome.adoptedLeftRunning, true);
    assert.equal(sup.getStatus().state, "stopped");

    const events = readJsonl(path.join(dataHome, "logs", "lens-nexus.jsonl"));
    assert.deepEqual(
      events.map((e) => e.event),
      [
        "lens.nexus.supervisor.adopted",
        "lens.nexus.supervisor.restart_refused_adopted",
        "lens.nexus.supervisor.stopped",
      ],
    );
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true });
  }
});

test("supervisor: auto-restarts on unhealthy threshold, caps crash loops, and recovers on manual restart", async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "t1895-policy-"));
  try {
    const dataHome = path.join(tmp, "lens-data");
    const children = [];
    let healthy = true;

    const makeFakeChild = (pid) => {
      const child = new EventEmitter();
      child.pid = pid;
      child.exitCode = null;
      child.signalCode = null;
      child.stderr = new EventEmitter();
      child.kill = (sig) => {
        child.signalCode = sig || "SIGTERM";
        setImmediate(() => child.emit("exit", null, child.signalCode));
      };
      return child;
    };

    const sup = createNexusSupervisor({
      rootDir: repoRoot,
      dataHome,
      nexusHome: path.join(tmp, "nexus-home"),
      env: { PATH: "/usr/bin:/bin" },
      forceSupervise: true,
      writeStderr: null,
      startupPollMs: 10,
      startupTimeoutMs: 500,
      healthIntervalMs: 60_000,
      unhealthyThreshold: 2,
      initialBackoffMs: 15,
      maxBackoffMs: 40,
      crashLoopWindowMs: 10_000,
      maxCrashLoopRestarts: 2,
      resolveRuntime: () => ({
        ok: true,
        bundleDir: tmp,
        binaryPath: path.join(tmp, "bin", "nexus"),
        manifest: {
          schemaVersion: 1,
          lensVersion: repoVersionLock.lensVersion,
          nexusVersion: repoVersionLock.nexusVersion,
          binary: "bin/nexus",
        },
        versionLock: repoVersionLock,
      }),
      probeIpc: async () =>
        healthy
          ? { ok: true, socketPath: "/tmp/mock.sock", daemonBootId: `boot_${children.length}` }
          : { ok: false, reason: "ipc_down" },
      spawn: () => {
        const c = makeFakeChild(1000 + children.length);
        children.push(c);
        return c;
      },
    });

    await sup.start();
    assert.equal(sup.getStatus().state, "healthy");
    assert.equal(children.length, 1);

    // 1. Trigger 2 consecutive health check failures -> unhealthy -> auto-restart
    healthy = false;
    await sup.checkHealth();
    assert.equal(sup.getStatus().consecutiveFailures, 1);
    const unhealthyTrigger = sup.checkHealth();
    await waitFor(() => children[0].signalCode === "SIGTERM", {
      label: "unhealthy child killed",
    });
    healthy = true;
    await unhealthyTrigger;
    await waitFor(() => children.length === 2 && sup.getStatus().state === "healthy", {
      label: "restart after health failure",
    });

    // 2. Two rapid unexpected crashes exceed maxCrashLoopRestarts=2 -> failed
    children[1].exitCode = 1;
    children[1].emit("exit", 1, null);
    await waitFor(() => children.length === 3 && sup.getStatus().state === "healthy", {
      label: "second restart",
    });
    children[2].exitCode = 1;
    children[2].emit("exit", 1, null);
    await waitFor(() => sup.getStatus().state === "failed", {
      label: "crash_loop failed state",
    });
    assert.equal(children.length, 3);

    // 3. Explicit manual restart clears crash loop and recovers to healthy
    const recovered = await sup.restart({ reason: "operator_clicked_restart" });
    assert.equal(recovered.state, "healthy");
    assert.equal(children.length, 4);

    await sup.stop();
    const events = readJsonl(path.join(dataHome, "logs", "lens-nexus.jsonl")).map((e) => e.event);
    assert.ok(events.includes("lens.nexus.supervisor.unhealthy"));
    assert.ok(events.includes("lens.nexus.supervisor.crash_loop"));
    assert.ok(events.includes("lens.nexus.supervisor.restart_requested"));
    assert.ok(events.includes("lens.nexus.supervisor.stopped"));
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true });
  }
});

test("supervisor e2e: real spawned bundled Nexus daemon over AF_UNIX + HTTP health, SIGKILL auto-restart, graceful SIGTERM stop", async () => {
  const { bundleElectronNexus } = await import(
    path.join(repoRoot, "scripts", "bundle-electron-nexus.mjs")
  );
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "t1895-e2e-"));
  try {
    // Pick an ephemeral free loopback port for the mock Gateway HTTP health endpoint.
    const probeServer = http.createServer();
    await new Promise((resolve) => probeServer.listen(0, "127.0.0.1", resolve));
    const httpPort = probeServer.address().port;
    await new Promise((resolve) => probeServer.close(resolve));

    const nodeBin = process.execPath;
    const mockDaemonScript = `#!${nodeBin}
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const path = require("node:path");

if (process.argv.includes("--version")) {
  process.stdout.write("nexus ${repoVersionLock.nexusVersion}\\n");
  process.exit(0);
}

const nexusHome = process.env.NEXUS_HOME;
const httpPort = Number(process.env.MOCK_NEXUS_HTTP_PORT);
fs.mkdirSync(nexusHome, { recursive: true });
const sockPath = path.join(nexusHome, "daemon-" + process.pid + ".sock");
try { fs.unlinkSync(sockPath); } catch {}

const ipcServer = net.createServer((socket) => {
  socket.end();
});
const httpServer = http.createServer((req, res) => {
  if (req.url === "/api/v1/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, pid: process.pid }));
    return;
  }
  res.writeHead(404);
  res.end();
});

ipcServer.listen(sockPath, () => {
  httpServer.listen(httpPort, "127.0.0.1", () => {
    const endpoint = {
      version: 1,
      path: sockPath,
      token: "tok_mock_" + process.pid,
      daemonBootId: "boot_" + process.pid,
      createdAt: Date.now(),
    };
    fs.writeFileSync(
      path.join(nexusHome, "daemon-ipc-endpoint.json"),
      JSON.stringify(endpoint),
    );
  });
});

function shutdown() {
  ipcServer.close(() => {
    httpServer.close(() => {
      try { fs.unlinkSync(sockPath); } catch {}
      process.exit(0);
    });
  });
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
`;

    const srcDir = await createFakeNexusSource(tmp, { script: mockDaemonScript });
    const outDir = path.join(tmp, "out");
    await fsp.mkdir(outDir, { recursive: true });
    const bundled = await bundleElectronNexus({
      root: repoRoot,
      outDir,
      packageJson: repoPackageJson,
      env: { ...process.env, LENS_BUNDLE_NEXUS_DIR: srcDir },
    });

    const nexusHome = path.join(tmp, "sandbox-nexus-home");
    const dataHome = path.join(tmp, "sandbox-lens-data");
    const observedStates = [];

    const sup = createNexusSupervisor({
      rootDir: repoRoot,
      dataHome,
      nexusHome,
      gatewayUrl: `http://127.0.0.1:${httpPort}`,
      forceSupervise: true,
      env: {
        PATH: process.env.PATH || "/usr/bin:/bin",
        LENS_BUNDLED_NEXUS_DIR: bundled.destDir,
        MOCK_NEXUS_HTTP_PORT: String(httpPort),
      },
      writeStderr: null,
      startupPollMs: 40,
      startupTimeoutMs: 5000,
      healthIntervalMs: 250,
      initialBackoffMs: 60,
      maxBackoffMs: 200,
      onStatusChange: (s) => observedStates.push(s.state),
    });

    try {
      const started = await sup.start();
      assert.equal(started.state, "healthy");
      assert.equal(started.ownership, "supervised");
      assert.equal(started.nexusVersion, repoVersionLock.nexusVersion);
      const firstPid = started.pid;
      const firstBootId = started.daemonBootId;
      assert.ok(typeof firstPid === "number" && firstPid > 0);
      assert.equal(firstBootId, `boot_${firstPid}`);

      // Crash the supervised Nexus daemon with SIGKILL and verify automatic restart
      process.kill(firstPid, "SIGKILL");
      await waitFor(
        () => {
          const s = sup.getStatus();
          return s.state === "healthy" && s.pid !== firstPid && s.daemonBootId !== firstBootId;
        },
        { timeoutMs: 5000, label: "auto-restart after SIGKILL" },
      );

      const restarted = sup.getStatus();
      assert.equal(restarted.restartCount, 1);
      assert.notEqual(restarted.pid, firstPid);
      assert.equal(restarted.daemonBootId, `boot_${restarted.pid}`);

      // Graceful stop via SIGTERM
      const stopOutcome = await sup.stop(3000);
      assert.equal(stopOutcome.forced, false);
      assert.equal(stopOutcome.adoptedLeftRunning, false);
      assert.equal(sup.getStatus().state, "stopped");

      // Verify structured JSONL logs captured the full lifecycle
      const events = readJsonl(path.join(dataHome, "logs", "lens-nexus.jsonl"));
      const names = events.map((e) => e.event);
      assert.ok(names.includes("lens.nexus.supervisor.start"));
      assert.ok(names.includes("lens.nexus.supervisor.healthy"));
      assert.ok(names.includes("lens.nexus.supervisor.exit"));
      assert.ok(names.includes("lens.nexus.supervisor.restart_scheduled"));
      assert.ok(names.includes("lens.nexus.supervisor.stopped"));
      assert.ok(observedStates.includes("restarting"));
    } finally {
      await sup.stop(1500);
    }
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true });
  }
});

test("supervisor: disabled mode logs structured event and never spawns", async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "t1895-disabled-"));
  try {
    const dataHome = path.join(tmp, "lens-data");
    let spawned = 0;
    const sup = createNexusSupervisor({
      rootDir: repoRoot,
      dataHome,
      nexusHome: path.join(tmp, "nexus-home"),
      env: { PATH: "/usr/bin:/bin", LENS_NEXUS_SUPERVISOR_DISABLED: "1" },
      writeStderr: null,
      spawn: () => {
        spawned += 1;
        throw new Error("must not spawn when disabled");
      },
    });
    const status = await sup.start();
    assert.equal(status.state, "disabled");
    assert.equal(status.ownership, "none");
    assert.equal(spawned, 0);
    const events = readJsonl(path.join(dataHome, "logs", "lens-nexus.jsonl"));
    assert.equal(events.length, 1);
    assert.equal(events[0].event, "lens.nexus.supervisor.disabled");
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true });
  }
});

test("shutdown: installGracefulBridgeQuit awaits both bridge and Nexus supervisor before app.quit", async () => {
  const { installGracefulBridgeQuit } = require("./bridgeShutdown.cjs");
  let beforeQuit = null;
  let quitCalls = 0;
  let bridgeStopped = false;
  let nexusStopped = false;
  let releaseNexus;
  const nexusDrain = new Promise((resolve) => {
    releaseNexus = resolve;
  });

  const app = {
    on(event, fn) {
      if (event === "before-quit") beforeQuit = fn;
    },
    quit() {
      quitCalls += 1;
      const ev = { prevented: false, preventDefault() { this.prevented = true; } };
      beforeQuit(ev);
    },
  };
  const bridge = {
    isRunning: () => !bridgeStopped,
    stopGracefully: async () => {
      bridgeStopped = true;
    },
  };
  const supervisor = {
    isRunning: () => !nexusStopped,
    stop: async () => {
      await nexusDrain;
      nexusStopped = true;
    },
  };

  installGracefulBridgeQuit({ app, bridge, extraStoppers: [supervisor], timeoutMs: 500 });
  const ev = { prevented: false, preventDefault() { this.prevented = true; } };
  beforeQuit(ev);
  assert.equal(ev.prevented, true);
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(bridgeStopped, true);
  assert.equal(nexusStopped, false);
  assert.equal(quitCalls, 0);

  releaseNexus();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(nexusStopped, true);
  assert.equal(quitCalls, 1);
});

function findInstalledNexusBin() {
  const override = process.env.LENS_TEST_NEXUS_BIN;
  if (override && fs.existsSync(override)) return override;
  const homes = new Set([os.homedir()]);
  try {
    homes.add(os.userInfo().homedir);
  } catch {
    // ignore
  }
  for (const home of homes) {
    const stateRoot = path.join(home, ".local", "state", "nexus");
    const current = path.join(stateRoot, "current", "runtime", "bin", "nexus");
    if (fs.existsSync(current)) return current;
    if (!fs.existsSync(stateRoot)) continue;
    const candidates = fs
      .readdirSync(stateRoot)
      .map((entry) => path.join(stateRoot, entry, "runtime", "bin", "nexus"))
      .filter((bin) => {
        try {
          fs.accessSync(bin, fs.constants.X_OK);
          return true;
        } catch {
          return false;
        }
      })
      .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
    if (candidates[0]) return candidates[0];
  }
  return null;
}

test("supervisor real-daemon adoption: adopts real Rust nexus daemon via real daemon-ipc-endpoint.json {version,path,token,daemonBootId} with spawned===0 and refuses restart", async (t) => {
  const { spawn } = require("node:child_process");
  const nexusBin = findInstalledNexusBin();
  if (!nexusBin) {
    t.skip("No installed Nexus binary found on host");
    return;
  }

  // Short /tmp path keeps AF_UNIX socket well under SUN_LEN (108 bytes).
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "nx-adopt-"));
  const nexusHome = path.join(tmp, "nx");
  const dataHome = path.join(tmp, "lens");
  await fsp.mkdir(nexusHome, { recursive: true, mode: 0o700 });

  const daemonEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.startsWith("NEXUS_")) daemonEnv[k] = v;
  }
  daemonEnv.NEXUS_HOME = nexusHome;

  const realDaemon = spawn(nexusBin, ["daemon", "run"], {
    env: daemonEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });

  try {
    const epPath = path.join(nexusHome, "daemon-ipc-endpoint.json");
    await waitFor(() => fs.existsSync(epPath), {
      timeoutMs: 10_000,
      intervalMs: 40,
      label: "real nexus daemon-ipc-endpoint.json",
    });

    const manifest = JSON.parse(await fsp.readFile(epPath, "utf8"));
    assert.equal(manifest.version, 1);
    assert.equal(typeof manifest.path, "string");
    assert.ok(manifest.path.startsWith("/"));
    assert.equal(typeof manifest.daemonBootId, "string");

    let spawned = 0;
    const sup = createNexusSupervisor({
      rootDir: repoRoot,
      dataHome,
      nexusHome,
      env: { PATH: process.env.PATH || "/usr/bin:/bin" },
      writeStderr: null,
      healthIntervalMs: 60_000,
      resolveRuntime: () => ({
        ok: true,
        bundleDir: tmp,
        binaryPath: nexusBin,
        manifest: {
          schemaVersion: 1,
          lensVersion: repoVersionLock.lensVersion,
          nexusVersion: repoVersionLock.nexusVersion,
          binary: "bin/nexus",
        },
        versionLock: repoVersionLock,
      }),
      spawn: () => {
        spawned += 1;
        throw new Error("CRITICAL: must never spawn a second daemon on an active nexusHome");
      },
    });

    const started = await sup.start();
    assert.equal(started.state, "healthy");
    assert.equal(started.ownership, "adopted");
    assert.equal(started.daemonBootId, manifest.daemonBootId);
    assert.equal(spawned, 0);

    // Explicit restart() on an adopted real daemon MUST refuse and spawn nothing.
    const restartRes = await sup.restart({ reason: "renderer_restart" });
    assert.equal(spawned, 0);
    assert.equal(restartRes.ownership, "adopted");
    assert.equal(restartRes.restartRefused, "adopted_external_service");

    // stop() MUST leave the adopted real Nexus daemon running.
    const stopOutcome = await sup.stop(1500);
    assert.equal(stopOutcome.adoptedLeftRunning, true);
    assert.equal(realDaemon.exitCode, null);
    assert.equal(realDaemon.signalCode, null);
  } finally {
    if (realDaemon.exitCode === null && realDaemon.signalCode === null) {
      realDaemon.kill("SIGTERM");
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          try { realDaemon.kill("SIGKILL"); } catch {}
          resolve();
        }, 4000);
        realDaemon.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    await fsp.rm(tmp, { recursive: true, force: true });
  }
});

test("supervisor systemd adopt-only: never spawns when systemd unit exists even if daemon is down at startup, and recovers read-only when daemon returns", async () => {
  const { bundleElectronNexus } = await import(
    path.join(repoRoot, "scripts", "bundle-electron-nexus.mjs")
  );
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "nx-systemd-adopt-"));
  const srcDir = await createFakeNexusSource(root);
  const outDir = path.join(root, "out");
  await fsp.mkdir(outDir, { recursive: true });
  const bundled = await bundleElectronNexus({
    root: repoRoot,
    outDir,
    packageJson: repoPackageJson,
    env: { ...process.env, LENS_BUNDLE_NEXUS_DIR: srcDir },
  });
  const fakeHome = path.join(root, "user-home");
  const nexusHome = path.join(fakeHome, ".nexus");
  const systemdDir = path.join(fakeHome, ".config", "systemd", "user");
  await fsp.mkdir(nexusHome, { recursive: true });
  await fsp.mkdir(systemdDir, { recursive: true });
  await fsp.writeFile(
    path.join(systemdDir, "nexus-daemon.service"),
    "[Unit]\nDescription=Nexus Daemon\n",
  );

  let spawned = 0;
  let daemonHealthy = false;
  const sup = createNexusSupervisor({
    rootDir: repoRoot,
    nexusHome,
    dataHome: path.join(root, "data"),
    env: {
      PATH: "/usr/bin:/bin",
      HOME: fakeHome,
      LENS_BUNDLED_NEXUS_DIR: bundled.destDir,
    },
    writeStderr: () => {},
    healthIntervalMs: 5000,
    spawn: () => {
      spawned += 1;
      throw new Error("adopt-only systemd install must never spawn");
    },
    probeIpc: async () =>
      daemonHealthy
        ? { ok: true, socketPath: "/tmp/systemd-nexus.sock", daemonBootId: "boot_systemd_1", pid: 4242 }
        : { ok: false, reason: "missing_endpoint_file" },
  });

  // 1. Startup while systemd daemon is momentarily down: MUST NOT spawn, waits read-only.
  const started = await sup.start();
  assert.equal(spawned, 0);
  assert.equal(started.ownership, "adopted");
  assert.equal(started.state, "unhealthy");

  // 2. Manual restart() also MUST refuse and NEVER spawn.
  const restarted = await sup.restart({ reason: "renderer_restart" });
  assert.equal(spawned, 0);
  assert.equal(restarted.ownership, "adopted");
  assert.equal(restarted.restartRefused, "adopted_external_service");

  // 3. When systemd brings nexus-daemon back up, read-only health check recovers to healthy.
  daemonHealthy = true;
  const recovered = await sup.checkHealth();
  assert.equal(spawned, 0);
  assert.equal(recovered.ownership, "adopted");
  assert.equal(recovered.state, "healthy");

  const stopOutcome = await sup.stop(500);
  assert.equal(stopOutcome.adoptedLeftRunning, true);
  assert.equal(spawned, 0);
  await fsp.rm(root, { recursive: true, force: true });
});
