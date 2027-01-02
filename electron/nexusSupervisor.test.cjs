"use strict";

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { execFileSync } = require("node:child_process");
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
  summarizeKnownDiagnostics,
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
  const sourceCommit = "deadbeef".repeat(5);
  await fsp.writeFile(path.join(srcDir, "SOURCE-COMMIT"), `${sourceCommit}\n`);
  await fsp.writeFile(path.join(srcDir, "NEXUS-VERSION"), `${version}\n`);
  for (const binary of repoVersionLock.requiredBinaries.slice(1)) {
    await fsp.writeFile(path.join(srcDir, binary), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  }
  await fsp.mkdir(path.join(srcDir, "gateway", "scripts"));
  await fsp.writeFile(path.join(srcDir, "gateway", "scripts", "gateway-serve.mjs"), "");
  const { gatewayLibsqlPackageFor } = await import(
    path.join(repoRoot, "scripts", "bundle-electron-nexus.mjs")
  );
  const libsqlPkg = gatewayLibsqlPackageFor(process.platform, process.arch);
  const libsqlDir = path.join(srcDir, "gateway", "node_modules", ...libsqlPkg.split("/"));
  await fsp.mkdir(libsqlDir, { recursive: true });
  await fsp.writeFile(path.join(libsqlDir, "index.node"), "stub-libsql-addon\n");
  await fsp.mkdir(path.join(srcDir, "acp"), { recursive: true });
  await fsp.mkdir(path.join(srcDir, "acp", "bin"), { recursive: true });
  await fsp.writeFile(path.join(srcDir, "acp", "bin", "claude-agent-acp.mjs"), "// fixture\n");
  const acpManifestText = JSON.stringify({ version });
  await fsp.writeFile(path.join(srcDir, "acp", "manifest.json"), acpManifestText);
  const acpSumsText = `${require("node:crypto").createHash("sha256").update(acpManifestText).digest("hex")}  manifest.json\n`;
  await fsp.writeFile(path.join(srcDir, "acp", "SHA256SUMS"), acpSumsText);
  await fsp.writeFile(path.join(srcDir, "PACT-MEMORY-COMMIT"), "a".repeat(40));
  const digests = {};
  for (const id of repoVersionLock.bundledPlugins) {
    const dir = path.join(srcDir, "plugins", id);
    await fsp.mkdir(path.join(dir, "bin"), { recursive: true });
    const binary = ["proxy", "mcp-hub", "pact-recorder"].includes(id) ? `bin/nexus-${id}` : "bin/test";
    await fsp.writeFile(path.join(dir, binary), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const digest = require("node:crypto").createHash("sha256").update(await fsp.readFile(path.join(dir, binary))).digest("hex");
    await fsp.writeFile(path.join(dir, "nexus-plugin.json"), JSON.stringify({ id, binary, files: { [binary]: digest } }));
    digests[id] = [digest];
  }
  await fsp.writeFile(
    path.join(srcDir, "plugins", "known-bundled-digests.json"),
    JSON.stringify({ schemaVersion: 1, digests }, null, 2),
  );
  const nexusBin = path.join(srcDir, "bin", "nexus");
  const baseScript = script || `#!/usr/bin/env bash\necho "nexus ${version}"\n`;
  const commentPrefix = baseScript.startsWith("#!") && baseScript.split("\n", 1)[0].includes("node") ? "//" : "#";
  await fsp.writeFile(
    nexusBin,
    `${baseScript}\n${commentPrefix} ${acpManifestText}\n`,
    { mode: 0o755 },
  );

  // Build matching SHA256SUMS and test-local nexus-version-lock.json so real Linux release verification runs end-to-end.
  const shaLines = [];
  const walkSums = async (rel) => {
    const entries = await fsp.readdir(path.join(srcDir, rel), { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const next = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await walkSums(next);
      } else if (next !== "SHA256SUMS" && next !== "acp/SHA256SUMS") {
        const digest = require("node:crypto").createHash("sha256").update(await fsp.readFile(path.join(srcDir, next))).digest("hex");
        shaLines.push(`${digest}  ${next}`);
      }
    }
  };
  await walkSums("");
  const sumsText = `${shaLines.join("\n")}\n`;
  await fsp.writeFile(path.join(srcDir, "SHA256SUMS"), sumsText);

  const lockRoot = path.join(baseDir, "lock-root");
  await fsp.mkdir(lockRoot, { recursive: true });
  const testLock = {
    ...repoVersionLock,
    linuxX64Release: {
      sourceCommit,
      checksumsSha256: require("node:crypto").createHash("sha256").update(sumsText).digest("hex"),
      acpChecksumsSha256: require("node:crypto").createHash("sha256").update(acpSumsText).digest("hex"),
    },
  };
  await fsp.writeFile(path.join(lockRoot, "nexus-version-lock.json"), JSON.stringify(testLock, null, 2));
  return srcDir;
}

function fakeLockRoot(baseDir) {
  return path.join(baseDir, "lock-root");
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
      root: fakeLockRoot(tmp),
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
    assert.deepEqual(audited.defaultPlugins, repoVersionLock.bundledPlugins);
    assert.equal(audited.memoryCommit, "a".repeat(40));
    if (process.platform === "linux") {
      await fsp.writeFile(path.join(outDir, "egregore-lens"), '#!/bin/sh\necho "$ELECTRON_RUN_AS_NODE $1"\n', { mode: 0o755 });
      const shim = path.join(result.destDir, "node-runtime", "node");
      assert.equal(require("node:child_process").execFileSync(shim, ["proxy.mjs"], { encoding: "utf8" }).trim(), "1 proxy.mjs");
    }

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
          root: fakeLockRoot(tmp),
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
      root: fakeLockRoot(tmp),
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
    const notices = [];
    const sup = createNexusSupervisor({
      onStatusChange: status => notices.push(status.ownerNotice),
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
      probeDaemonVersion: async () => ({ version: repoVersionLock.nexusVersion, pid: 424242 }),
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

    const home = path.join(tmp, "nexus-home");
    await fsp.mkdir(home, { recursive: true });
    const publish = (daemonBootId, ownerNotice) => fsp.writeFile(
      path.join(home, "daemon-keyring-status.json"), JSON.stringify({ daemonBootId, ownerNotice }),
    );
    await publish("previous-boot", "file");
    assert.equal((await sup.checkHealth()).ownerNotice, null);
    for (const mode of ["locked", "unlocked", "relocked", "file"]) {
      const before = notices.length;
      await publish(status.daemonBootId, mode);
      const current = await sup.checkHealth();
      assert.equal(current.state, "healthy");
      assert.ok(current.ownerNotice);
      assert.equal(notices.at(-1), current.ownerNotice);
      await sup.checkHealth();
      assert.equal(notices.length, before + 1);
    }
    await publish(status.daemonBootId, "unknown");
    assert.equal((await sup.checkHealth()).ownerNotice, null);
    assert.equal(spawned, 0);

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

test("supervisor: auto-restarts on unhealthy threshold, caps crash loops, and recovers on manual restart", async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "t1895-policy-"));
  try {
    const dataHome = path.join(tmp, "lens-data");
    const children = [];
    let healthy = true;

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
      unhealthyThreshold: 1,
      silentThreshold: 3,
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

    // 1. Without any answer: first only said, and restarted when it stays silent
    healthy = false;
    await sup.checkHealth();
    await sup.checkHealth();
    assert.equal(sup.getStatus().consecutiveFailures, 2);
    assert.equal(sup.getStatus().state, "unhealthy");
    assert.equal(children[0].signalCode, null);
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

    // The extensionless fake executable uses require even when TMPDIR is
    // under Lens's ES module package.
    await fsp.writeFile(path.join(tmp, "package.json"), JSON.stringify({ type: "commonjs" }));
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
    res.end(JSON.stringify({ status: "ok", store: "gateway", ok: true, pid: process.pid }));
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
      root: fakeLockRoot(tmp),
      outDir,
      packageJson: repoPackageJson,
      env: { ...process.env, LENS_BUNDLE_NEXUS_DIR: srcDir },
    });

    const nexusHome = path.join(tmp, "sandbox-nexus-home");
    const dataHome = path.join(tmp, "sandbox-lens-data");
    const observedStates = [];

    const logModeController = require("./logMode.cjs").createLogModeController({ channel: "canary" });
    const createSupervisor = () => createNexusSupervisor({
      logModeController,
      rootDir: repoRoot,
      dataHome,
      nexusHome,
      gatewayUrl: `http://127.0.0.1:${httpPort}`,
      forceSupervise: true,
      env: {
        PATH: process.env.PATH || "/usr/bin:/bin",
        LENS_BUNDLED_NEXUS_DIR: bundled.destDir,
        MOCK_NEXUS_HTTP_PORT: String(httpPort),
        NEXUS_BUNDLED_PLUGINS_AUTO_REGISTER: "0",
      },
      writeStderr: null,
      startupPollMs: 40,
      startupTimeoutMs: 5000,
      healthIntervalMs: 250,
      initialBackoffMs: 60,
      maxBackoffMs: 200,
      onStatusChange: (s) => observedStates.push(s.state),
    });

    const sup = createSupervisor();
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
      const exits = events.filter(event => event.event === "lens.nexus.supervisor.exit");
      assert.deepEqual(exits.map(event => event.pid), [firstPid, restarted.pid]);
      assert.equal(exits[0].signal, "SIGKILL");
      assert.equal(exits[0].level, "error");
      assert.equal(exits[1].reason, "detached_exit");
      assert.equal(exits[1].level, "info");

      logModeController.setMode("errors");
      const quiet = createSupervisor();
      try {
        assert.equal((await quiet.start()).state, "healthy");
        const file = path.join(dataHome, "logs", "lens-nexus.jsonl");
        const before = readJsonl(file);
        assert.equal((await quiet.stop(3000)).forced, false);
        assert.deepEqual(readJsonl(file), before);
      } finally {
        await quiet.stop(1500);
      }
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
      probeDaemonVersion: async () => ({ version: repoVersionLock.nexusVersion, pid: manifest.pid ?? null }),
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
    root: fakeLockRoot(root),
    outDir,
    packageJson: repoPackageJson,
    env: { ...process.env, LENS_BUNDLE_NEXUS_DIR: srcDir },
  });
  const fakeHome = path.join(root, "user-home");
  const nexusHome = path.join(fakeHome, ".nexus");
  const configHome = path.join(fakeHome, "desktop-config");
  const systemdDir = path.join(configHome, "systemd", "user");
  await fsp.mkdir(nexusHome, { recursive: true });
  await fsp.mkdir(systemdDir, { recursive: true });
  await fsp.writeFile(
    path.join(systemdDir, "nexus-daemon.service"),
    "[Unit]\nDescription=Nexus Daemon\n",
  );

  let spawned = 0;
  let daemonHealthy = false;
  let version = { pending: true };
  const sup = createNexusSupervisor({
    rootDir: repoRoot,
    nexusHome,
    dataHome: path.join(root, "data"),
    env: {
      PATH: "/usr/bin:/bin",
      XDG_CONFIG_HOME: configHome,
      HOME: fakeHome,
      LENS_BUNDLED_NEXUS_DIR: bundled.destDir,
    },
    writeStderr: () => {},
    healthIntervalMs: 5000,
    spawn: () => {
      spawned += 1;
      throw new Error("adopt-only systemd install must never spawn");
    },
    probeDaemonVersion: async () => version,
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
  assert.equal((await sup.checkHealth()).state, "unhealthy");
  version = { version: "0.1.8" };
  const incompatible = await sup.checkHealth();
  assert.equal(incompatible.state, "older_daemon");
  assert.equal(incompatible.olderDaemon.reason, "external_service");
  assert.equal(await sup.useBundledNexus(() => assert.fail("unexpected takeover")), "unverified");
  assert.equal((await sup.restart({ reason: "user-retry" })).state, "older_daemon");
  version = { version: repoVersionLock.nexusVersion };
  const recovered = await sup.restart({ reason: "user-retry" });
  assert.equal(spawned, 0);
  assert.equal(recovered.ownership, "adopted");
  assert.equal(recovered.state, "healthy");

  const stopOutcome = await sup.stop(500);
  assert.equal(stopOutcome.adoptedLeftRunning, true);
  assert.equal(spawned, 0);
  await fsp.rm(root, { recursive: true, force: true });
});

test("supervisor: bundled Linux waits for daemon Gateway discovery without launching a competitor", async t => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "lens-discovery-"));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const nexusHome = path.join(root, "home");
  const bundleDir = path.join(root, "resources", "nexus");
  for (const file of ["node-runtime/node", "gateway/scripts/nexus-gateway.mjs", "gateway/scripts/gateway-serve.mjs"]) {
    const target = path.join(bundleDir, file);
    await fsp.mkdir(path.dirname(target), { recursive: true });
    await fsp.writeFile(target, "");
  }
  let requests = 0;
  const server = http.createServer((_req, res) => {
    requests++;
    res.end(JSON.stringify({ status: "ok", store: "gateway" }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const children = [];
  let polls = 0;
  const sup = createNexusSupervisor({
    nexusHome, env: {}, platform: "linux", forceSupervise: true, writeStderr: null,
    startupPollMs: 10, startupTimeoutMs: 2000, healthIntervalMs: 60000,
    resolveRuntime: () => ({ ok: true, bundleDir, binaryPath: process.execPath }),
    ensureBundledPlugins: async () => {},
    spawn: () => {
      const child = makeFakeChild(5000 + children.length);
      children.push(child);
      return child;
    },
    probeIpc: async () => {
      if (!children.length) return { ok: false, reason: "endpoint_missing" };
      if (++polls === 2) {
        const url = "http://127.0.0.1:" + server.address().port;
        await fsp.writeFile(path.join(nexusHome, "gateway.json"), JSON.stringify({ url, pid: process.pid }));
      }
      return { ok: true, daemonBootId: "bundled" };
    },
  });
  t.after(() => sup.stop());
  assert.equal((await sup.start()).state, "healthy");
  assert.equal(children.length, 1);
  assert.ok(requests > 0);
});

test("unpublished Gateway ends automatic startup even when timeouts outlast the crash window", async t => {
  const nexusHome = await fsp.mkdtemp(path.join(os.tmpdir(), "lens-startup-"));
  const bundleDir = path.join(nexusHome, "runtime");
  for (const file of ["node-runtime/node", "gateway/scripts/nexus-gateway.mjs"]) {
    const target = path.join(bundleDir, file);
    await fsp.mkdir(path.dirname(target), { recursive: true });
    await fsp.writeFile(target, "");
  }
  let launches = 0;
  const sup = createNexusSupervisor({
    nexusHome, platform: "linux", env: {}, writeStderr: null, forceSupervise: true,
    startupPollMs: 5, startupTimeoutMs: 30, crashLoopWindowMs: 20,
    initialBackoffMs: 5, maxBackoffMs: 10, healthIntervalMs: 60000,
    resolveRuntime: () => ({ ok: true, bundleDir, binaryPath: process.execPath }),
    ensureBundledPlugins: async () => {},
    spawn: () => makeFakeChild(8000 + ++launches),
    probeIpc: async () => {
      if (launches === 5) {
        await fsp.writeFile(path.join(nexusHome, "gateway.json"),
          JSON.stringify({ url: "http://127.0.0.1:4100", pid: process.pid }));
      }
      return { ok: true, daemonBootId: "boot_" + launches };
    },
    probeHttp: async url => ({ ok: Boolean(url), statusCode: 200 }),
  });
  t.after(async () => {
    await sup.stop();
    await fsp.rm(nexusHome, { recursive: true, force: true });
  });
  await sup.start();
  await waitFor(() => sup.getStatus().state === "failed", { label: "bounded startup failure" });
  assert.equal(launches, 3);
  assert.match(sup.getStatus().failureDetail, /gateway_not_published/);
  assert.equal((await sup.checkHealth()).state, "failed");
  await sup.restart({ reason: "user-retry" });
  await waitFor(() => sup.getStatus().state === "healthy", { label: "fresh startup budget" });
  assert.equal(launches, 5);
  assert.equal(sup.getStatus().failureDetail, null);
});

test("supervisor: starts the bundled Gateway after IPC and plugin setup, restarts only the Gateway and drains both children", async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "lens-owned-"));
  const nexusHome = path.join(root, "home");
  const bundleDir = path.join(root, "resources", "nexus");
  const gateway = path.join(bundleDir, "gateway", "scripts", "gateway-serve.mjs");
  const events = [];
  await fsp.mkdir(path.dirname(gateway), { recursive: true });
  await fsp.mkdir(path.join(bundleDir, "node-runtime"), { recursive: true });
  await fsp.writeFile(gateway, `
    import fs from "node:fs";
    import http from "node:http";
    import path from "node:path";
    import assert from "node:assert/strict";
    assert.equal(process.env.ELECTRON_RUN_AS_NODE, "1");
    assert.equal(process.env.HOST, "127.0.0.1");
    assert.equal(process.env.NEXUS_GATEWAY_DISCOVERY, "write");
    assert.equal(process.argv[2], "--api-only");
    const home = process.env.NEXUS_HOME;
    assert.ok(fs.existsSync(path.join(home, "plugins-ready")));
    const server = http.createServer((req, res) => {
      if (fs.existsSync(path.join(home, "silent"))) return;
      if (req.url !== "/api/v1/health" || fs.existsSync(path.join(home, "busy"))) {
        res.statusCode = 503;
        res.end("busy");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "ok", store: "gateway" }));
    });
    server.listen(0, "127.0.0.1", () => {
      const url = "http://127.0.0.1:" + server.address().port;
      fs.writeFileSync(path.join(home, "gateway.json"), JSON.stringify({ url, pid: process.pid }));
    });
  `);
  const daemon = path.join(bundleDir, "daemon.cjs");
  await fsp.writeFile(daemon, `
    const home = process.env.NEXUS_HOME;
    const path = home + "/ipc-" + process.pid;
    require("node:net").createServer(s => s.end()).listen(path, () => {
      require("node:fs").writeFileSync(home + "/daemon-ipc-endpoint.json", JSON.stringify({ path, pid: process.pid, daemonBootId: "boot_" + process.pid }));
    });
  `);
  const options = {
    env: { PATH: path.join(root, "empty"), HOME: root },
    nexusHome,
    writeStderr: () => {},
    startupPollMs: 10,
    startupTimeoutMs: 4000,
    probeDaemonVersion: async () => ({ version: repoVersionLock.nexusVersion }),
    healthIntervalMs: 60000,
    healthTimeoutMs: 400,
    unhealthyThreshold: 2,
    silentThreshold: 2,
    initialBackoffMs: 20,
    maxBackoffMs: 40,
    maxCrashLoopRestarts: 2,
    resolveRuntime: () => ({ ok: true, bundleDir, binaryPath: process.execPath }),
    daemonArgs: [daemon],
    ensureBundledPlugins: async ({ resourcesPath, env }) => {
      assert.equal(resourcesPath, path.dirname(bundleDir));
      assert.equal(env.NEXUS_HOME, nexusHome);
      assert.equal(env.NEXUS_RUNTIME_DIR, bundleDir);
      if (process.platform === "linux") {
        const dirs = env.PATH.split(path.delimiter);
        assert.ok(dirs.includes(path.join(root, ".opencode/bin")));
        assert.equal(dirs[1], path.join(bundleDir, "node-runtime"));
      }
      assert.ok(fs.existsSync(path.join(nexusHome, "daemon-ipc-endpoint.json")));
      if (!events.length) {
        events.push("copying");
        throw new Error("registration pending");
      }
      events.push("registered");
      await fsp.writeFile(path.join(nexusHome, "plugins-ready"), "");
    },
  };
  const supervisor = createNexusSupervisor(options);
  t.after(async () => {
    await supervisor.stop();
    await fsp.rm(root, { recursive: true, force: true });
  });
  const started = await supervisor.start();
  assert.equal(started.state, "healthy");
  assert.deepEqual(events, ["copying", "registered"]);
  assert.equal(started.lastHealth.http.statusCode, 200);
  assert.ok(started.gatewayPid > 0);
  assert.equal(started.bundledGatewayUrl, JSON.parse(await fsp.readFile(path.join(nexusHome, "gateway.json"))).url);
  assert.equal(createNexusSupervisor(options).getStatus().bundledGatewayUrl, started.bundledGatewayUrl);
  process.kill(started.gatewayPid, "SIGKILL");
  const recovered = () => {
    const next = supervisor.getStatus();
    return next.state === "healthy" && next.gatewayPid !== started.gatewayPid;
  };
  await waitFor(recovered, { label: "Gateway crash recovery" });
  const second = supervisor.getStatus();
  assert.equal(second.pid, started.pid);
  assert.equal(second.restartCount, 1);
  const busyMarker = path.join(nexusHome, "busy");
  await fsp.writeFile(busyMarker, "");
  for (let i = 0; i < 30; i++) {
    const busy = await supervisor.checkHealth();
    assert.equal(busy.state, "healthy");
    assert.equal(busy.gatewayPid, second.gatewayPid);
    assert.equal(busy.consecutiveFailures, 0);
  }
  await fsp.unlink(busyMarker);
  const failMarker = path.join(nexusHome, "silent");
  await fsp.writeFile(failMarker, "");
  assert.equal((await supervisor.checkHealth()).consecutiveFailures, 1);
  await supervisor.checkHealth();
  await fsp.unlink(failMarker);
  await waitFor(() => recovered() && supervisor.getStatus().gatewayPid !== second.gatewayPid,
    { label: "Gateway HTTP health recovery" });
  const third = supervisor.getStatus();
  assert.equal(third.pid, started.pid);
  assert.equal(third.restartCount, 2);
  process.kill(third.gatewayPid, "SIGKILL");
  await waitFor(() => supervisor.getStatus().state === "failed", { label: "Gateway crash loop cap" });
  assert.deepEqual(events, ["copying", "registered"]);

  // The daemon survived but the Gateway and its owner are gone. A new
  // Lens can replace just its Gateway for this exact bundled boot.
  const repair = createNexusSupervisor(options);
  t.after(() => repair.stop());
  const repaired = await repair.start();
  assert.equal(repaired.ownership, "adopted");
  assert.equal(repaired.daemonBootId, started.daemonBootId);
  assert.equal(repaired.lastHealth.http.statusCode, 200);
  assert.ok(repaired.gatewayPid > 0);
  process.kill(repaired.gatewayPid, "SIGKILL");
  await waitFor(() => {
    const next = repair.getStatus();
    return next.state === "healthy" && next.gatewayPid && next.gatewayPid !== repaired.gatewayPid;
  }, { label: "adopted daemon Gateway recovery" });
  assert.equal(repair.getStatus().lastHealth.http.statusCode, 200);
  assert.equal((await repair.stop()).adoptedLeftRunning, true);
  assert.doesNotThrow(() => process.kill(started.pid, 0));
  assert.deepEqual(events, ["copying", "registered"]);

  const manual = await supervisor.restart();
  assert.equal(manual.state, "healthy");
  // Immediate relaunch must not adopt a daemon whose owner is draining it.
  const closing = supervisor.stop();
  const replacement = createNexusSupervisor(options);
  t.after(() => replacement.stop());
  assert.equal(replacement.getStatus().bundledGatewayUrl, manual.bundledGatewayUrl);
  const reopened = await replacement.start();
  await closing;
  assert.equal(reopened.ownership, "supervised");
  assert.equal(reopened.state, "healthy");
  assert.notEqual(reopened.pid, manual.pid);
  await replacement.stop();
  for (const pid of [manual.pid, manual.gatewayPid]) {
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  }
});

test("supervisor: Gateway repair requires the same bundled daemon boot and automatic ownership", async t => {
  const nexusHome = await fsp.mkdtemp(path.join(os.tmpdir(), "lens-boot-"));
  t.after(() => fsp.rm(nexusHome, { recursive: true, force: true }));
  const url = "http://127.0.0.1:4100";
  await fsp.mkdir(path.join(nexusHome, "gateway", "scripts"), { recursive: true });
  await fsp.writeFile(path.join(nexusHome, "gateway", "scripts", "gateway-serve.mjs"), "");
  await fsp.writeFile(path.join(nexusHome, ".lens-bundled-gateway.json"), JSON.stringify({ url, daemonBootId: "ours" }));
  for (const [daemonBootId, overrides] of [["external", {}], [null, {}], ["ours", { adoptOnly: true }], ["ours", { gatewayUrl: url }]]) {
    let spawned = 0;
    const sup = createNexusSupervisor({
      nexusHome, env: {}, writeStderr: null, ...overrides,
      resolveRuntime: () => ({ ok: true, bundleDir: nexusHome }),
      probeDaemonVersion: async () => ({ version: repoVersionLock.nexusVersion }),
      probeIpc: async () => ({ ok: true, daemonBootId }),
      probeHttp: async () => ({ ok: true }),
      spawn: () => { spawned++; throw new Error("unexpected spawn"); },
    });
    t.after(() => sup.stop());
    assert.equal((await sup.start()).ownership, "adopted");
    assert.equal(spawned, 0);
  }
});

test("supervisor: only a clean bundled loopback origin survives a restart", async t => {
  const nexusHome = await fsp.mkdtemp(path.join(os.tmpdir(), "lens-origin-"));
  t.after(() => fsp.rm(nexusHome, { recursive: true, force: true }));
  const file = path.join(nexusHome, ".lens-bundled-gateway.json");
  for (const url of ["http://example.org:4100", "http://user@127.0.0.1:4100",
    "http://127.0.0.1:4100/?token=private", "http://127.0.0.1:65536"]) {
    await fsp.writeFile(file, JSON.stringify({ url }));
    assert.equal(createNexusSupervisor({ nexusHome }).getStatus().bundledGatewayUrl, null);
  }
});

test("supervisor: a live external daemon with a recovering Gateway is read-only", async (t) => {
  const nexusHome = await fsp.mkdtemp(path.join(os.tmpdir(), "lens-external-"));
  t.after(() => fsp.rm(nexusHome, { recursive: true, force: true }));
  const url = "http://127.0.0.1:24739";
  await fsp.writeFile(path.join(nexusHome, "gateway.json"), JSON.stringify({ url, pid: process.pid }));
  let healthy = false;
  let spawned = 0;
  const sup = createNexusSupervisor({
    nexusHome,
    env: {},
    writeStderr: () => {},
    resolveRuntime: () => ({ ok: true, bundleDir: nexusHome }),
    probeDaemonVersion: async () => ({ version: repoVersionLock.nexusVersion }),
    probeIpc: async () => ({ ok: true, pid: process.pid }),
    probeHttp: async target => ({ ok: target === url && healthy }),
    spawn: () => { spawned += 1; throw new Error("unexpected spawn"); },
  });
  t.after(() => sup.stop());
  const initial = await sup.start();
  assert.equal(initial.ownership, "adopted");
  assert.equal(initial.state, "unhealthy");
  healthy = true;
  assert.equal((await sup.checkHealth()).state, "healthy");
  assert.equal(sup.getStatus().bundledGatewayUrl, null);
  assert.equal((await sup.restart()).restartRefused, "adopted_external_service");
  assert.equal(spawned, 0);
});

test("bundler requires the recorder and includes the separately staged memory plugin", async t => {
  const { bundleElectronNexus } = await import("../scripts/bundle-electron-nexus.mjs");
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "lens-pact-"));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const source = await createFakeNexusSource(root);
  await fsp.mkdir(path.join(source, "staged-plugins"));
  await fsp.rename(path.join(source, "plugins/pact"), path.join(source, "staged-plugins/pact"));
  const stage = () => bundleElectronNexus({
    root: fakeLockRoot(root), outDir: path.join(root, "out"), packageJson: repoPackageJson,
    env: { LENS_BUNDLE_NEXUS_DIR: source },
  });
  const result = await stage();
  await fsp.access(path.join(result.destDir, "plugins/pact/bin/test"), fs.constants.X_OK);
  await fsp.rename(path.join(source, "plugins/pact-recorder"), path.join(root, "withheld"));
  await assert.rejects(stage(), /Missing required Nexus component plugins\/pact-recorder/);
});

test("bundler refuses unrendered proxy hashes and changed plugin payloads", async t => {
  const { bundleElectronNexus } = await import("../scripts/bundle-electron-nexus.mjs");
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "lens-plugin-files-"));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const source = await createFakeNexusSource(root);
  const file = path.join(source, "plugins/proxy/nexus-plugin.json");
  const manifest = JSON.parse(await fsp.readFile(file, "utf8"));
  for (const digest of ["__REPLACE_WITH_64_HEX_SHA256__", "0".repeat(64)]) {
    manifest.files = { [manifest.binary]: digest };
    await fsp.writeFile(file, JSON.stringify(manifest));
    await assert.rejects(bundleElectronNexus({
      root: fakeLockRoot(root), outDir: path.join(root, "out"), packageJson: repoPackageJson,
      env: { LENS_BUNDLE_NEXUS_DIR: source },
    }), /proxy.*bin\/nexus-proxy.*SHA-256/);
  }
});

test("supervisor: agents find the lens-cmd of the package that runs now, after the person's own", { skip: process.platform === "win32" }, async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "lens-command-path-"));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const write = async (dir, said) => {
    await fsp.mkdir(dir, { recursive: true });
    await fsp.writeFile(path.join(dir, "lens-cmd"), `#!/bin/sh\necho ${said}\n`, { mode: 0o755 });
    return dir;
  };
  const own = path.join(root, "own");
  await fsp.mkdir(own);
  // An AppImage is mounted at another place at each start.
  const envFor = async (rootDir) => {
    let given = null;
    const supervisor = createNexusSupervisor({
      rootDir,
      dataHome: path.join(root, "data"),
      nexusHome: path.join(root, "nexus-home"),
      env: { PATH: `${own}:/usr/bin:/bin`, HOME: root },
      forceSupervise: true,
      writeStderr: null,
      startupPollMs: 5,
      startupTimeoutMs: 20,
      resolveRuntime: () => ({ ok: true, bundleDir: root, binaryPath: path.join(root, "bin", "nexus") }),
      probeIpc: async () => ({ ok: false, reason: "ipc_down" }),
      spawn: (_binary, _args, options) => {
        given ??= options.env;
        throw new Error("only the environment is wanted");
      },
    });
    await supervisor.start();
    await supervisor.stop();
    return given;
  };
  const said = (env) => execFileSync("/bin/sh", ["-c", "lens-cmd"], { env, encoding: "utf8" }).trim();

  const first = path.join(root, "mount-a", "app");
  const second = path.join(root, "mount-b", "app");
  await write(path.join(first, "scripts"), "first");
  await write(path.join(second, "scripts"), "second");
  assert.equal(said(await envFor(first)), "first");
  const env = await envFor(second);
  assert.equal(said(env), "second");
  assert.equal(env.PATH.split(":").at(-1), path.join(second, "scripts"));
  assert.ok(!env.PATH.includes("mount-a"));

  await write(own, "own");
  assert.equal(said(env), "own");

  // A Lens without the command adds nothing.
  assert.ok(!(await envFor(path.join(root, "bare"))).PATH.includes("scripts"));
});

test("supervisor: a Gateway that is still busy when the start time is over is kept, and is healthy once it says so", async t => {
  const nexusHome = await fsp.mkdtemp(path.join(os.tmpdir(), "lens-busy-"));
  t.after(() => fsp.rm(nexusHome, { recursive: true, force: true }));
  const children = [];
  let ok = false;
  const sup = createNexusSupervisor({
    nexusHome,
    env: { PATH: "/usr/bin:/bin" },
    gatewayUrl: "http://127.0.0.1:4100",
    adoptOnly: false,
    forceSupervise: true,
    writeStderr: null,
    startupPollMs: 5,
    startupTimeoutMs: 60,
    healthIntervalMs: 10,
    resolveRuntime: () => ({ ok: true, bundleDir: nexusHome, binaryPath: process.execPath }),
    ensureBundledPlugins: async () => {},
    probeIpc: async () => ({ ok: true, daemonBootId: "boot" }),
    probeHttp: async () => (ok ? { ok: true, statusCode: 200 } : { ok: false, reason: "http_503", statusCode: 503 }),
    spawn: () => { const c = makeFakeChild(2000 + children.length); children.push(c); return c; },
  });
  t.after(() => sup.stop());
  assert.equal((await sup.start()).state, "unhealthy");
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(children.length, 1);
  assert.equal(children[0].signalCode, null);
  ok = true;
  await waitFor(() => sup.getStatus().state === "healthy", { label: "busy Gateway answers well" });
  assert.equal(children.length, 1);
  assert.equal(sup.getStatus().restartCount, 0);
});

test("supervisor: a replacement that starts busy gets its own full time before it counts as silent", async t => {
  const nexusHome = await fsp.mkdtemp(path.join(os.tmpdir(), "lens-replaced-"));
  t.after(() => fsp.rm(nexusHome, { recursive: true, force: true }));
  const children = [];
  const well = { ok: true, statusCode: 200 };
  const silent = { ok: false, reason: "http_timeout" };
  let http = well;
  const sup = createNexusSupervisor({
    nexusHome,
    env: { PATH: "/usr/bin:/bin" },
    gatewayUrl: "http://127.0.0.1:4100",
    adoptOnly: false,
    forceSupervise: true,
    writeStderr: null,
    startupPollMs: 5,
    startupTimeoutMs: 60,
    healthIntervalMs: 60_000,
    unhealthyThreshold: 1,
    silentThreshold: 3,
    initialBackoffMs: 5,
    resolveRuntime: () => ({ ok: true, bundleDir: nexusHome, binaryPath: process.execPath }),
    ensureBundledPlugins: async () => {},
    probeIpc: async () => (http === silent ? { ok: false, reason: "ipc_timeout" } : { ok: true, daemonBootId: "boot" }),
    probeHttp: async () => http,
    spawn: () => { const c = makeFakeChild(3000 + children.length); children.push(c); return c; },
  });
  t.after(() => sup.stop());
  assert.equal((await sup.start()).state, "healthy");
  http = silent;
  for (let i = 0; i < 3; i++) await sup.checkHealth();
  http = { ok: false, reason: "http_503", statusCode: 503 };
  await waitFor(() => children.length === 2 && sup.getStatus().state === "unhealthy", { label: "busy replacement" });
  assert.equal(sup.getStatus().consecutiveFailures, 0);
  http = silent;
  assert.equal((await sup.checkHealth()).consecutiveFailures, 1);
  assert.equal(children[1].signalCode, null);
  http = well;
  assert.equal((await sup.checkHealth()).state, "healthy");
  assert.equal(children.length, 2);
  assert.equal(sup.getStatus().restartCount, 1);
});

test("supervisor: Windows first start uses the extended first-start budget and never kills a live Gateway still setting up", async t => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "lens-win-first-"));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const nexusHome = path.join(root, "nexus-home");
  const bundleDir = path.join(root, "bundle");
  await fsp.mkdir(path.join(bundleDir, "gateway", "scripts"), { recursive: true });
  await fsp.writeFile(path.join(bundleDir, "gateway", "scripts", "gateway-serve.mjs"), "");

  const daemonChildren = [];
  const gatewayChildren = [];
  const statuses = [];
  let publishGateway = false;

  const sup = createNexusSupervisor({
    nexusHome,
    env: { PATH: "/usr/bin:/bin" },
    platform: "win32",
    adoptOnly: false,
    forceSupervise: true,
    writeStderr: null,
    startupPollMs: 5,
    startupTimeoutMs: 25,
    firstStartTimeoutMs: 120,
    healthIntervalMs: 10,
    unhealthyThreshold: 1,
    silentThreshold: 2,
    resolveRuntime: () => ({ ok: true, bundleDir, binaryPath: process.execPath }),
    ensureBundledPlugins: async () => {},
    probeIpc: async () => ({ ok: true, daemonBootId: "boot-first" }),
    probeHttp: async (url) => (url ? { ok: true, statusCode: 200 } : { ok: false, reason: "no_url" }),
    onStatusChange: (status) => statuses.push({ state: status.state, firstStart: status.firstStart, startedAt: status.startedAt }),
    spawn: (_bin, args) => {
      if (args.some(a => String(a).includes("gateway-serve.mjs"))) {
        const gw = makeFakeChild(5100 + gatewayChildren.length);
        gatewayChildren.push(gw);
        return gw;
      }
      const d = makeFakeChild(5000 + daemonChildren.length);
      daemonChildren.push(d);
      return d;
    },
  });
  t.after(() => sup.stop());

  const startPromise = sup.start();
  // Past the ordinary 25ms timeout, first-start must still be starting (not timed out yet).
  await new Promise(resolve => setTimeout(resolve, 45));
  assert.equal(sup.getStatus().state, "starting");
  assert.equal(sup.getStatus().firstStart, true);
  assert.equal(typeof sup.getStatus().startedAt, "number");
  assert.equal(gatewayChildren.length, 1);
  assert.equal(gatewayChildren[0].signalCode, null);

  // Even past firstStartTimeoutMs (120ms) and several health ticks, the alive Gateway is never killed while setting up.
  const settled = await startPromise;
  assert.equal(settled.state, "unhealthy");
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(gatewayChildren.length, 1);
  assert.equal(gatewayChildren[0].signalCode, null);
  assert.equal(sup.getStatus().restartCount, 0);

  // Once Gateway publishes gateway.json, supervisor recovers cleanly without restarting it.
  publishGateway = true;
  if (publishGateway) {
    await fsp.writeFile(
      path.join(nexusHome, "gateway.json"),
      JSON.stringify({ pid: gatewayChildren[0].pid, url: "http://127.0.0.1:4100" }),
    );
  }
  await waitFor(() => sup.getStatus().state === "healthy", { label: "setting-up Gateway publishes and becomes healthy" });
  assert.equal(gatewayChildren.length, 1);
  assert.equal(sup.getStatus().firstStart, false);
  assert.equal(sup.getStatus().restartCount, 0);
  assert.ok(statuses.some(s => s.state === "starting" && s.firstStart === true));
});

test("supervisor: stale or foreign gateway.json on an old Nexus store never counts and starts our own runtime", async t => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "lens-stale-gw-"));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const nexusHome = path.join(root, "nexus-home");
  const bundleDir = path.join(root, "bundle");
  await fsp.mkdir(nexusHome, { recursive: true });
  await fsp.mkdir(path.join(bundleDir, "gateway", "scripts"), { recursive: true });
  await fsp.writeFile(path.join(bundleDir, "gateway", "scripts", "gateway-serve.mjs"), "");

  // Simulate an old Nexus 0.1.x store with stale gateway.json pointing at a foreign HTTP server
  // (alive PID = process.pid, non-Nexus HTTP response) plus legacy instance.json & gateway.db.
  const foreignServer = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("not-nexus-gateway");
  });
  await new Promise(resolve => foreignServer.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => foreignServer.close(resolve)));
  const foreignUrl = `http://127.0.0.1:${foreignServer.address().port}`;
  await fsp.writeFile(path.join(nexusHome, "gateway.json"), JSON.stringify({ pid: process.pid, url: foreignUrl }));
  await fsp.writeFile(path.join(nexusHome, "instance.json"), JSON.stringify({ version: "0.1.8", pid: 999999 }));
  await fsp.writeFile(path.join(nexusHome, "gateway.db"), "legacy-gateway-db");

  let spawnedDaemon = false;
  let spawnedGateway = false;
  const ownGateway = http.createServer((req, res) => {
    if (req.url === "/api/v1/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "ok", store: "gateway" }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise(resolve => ownGateway.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => ownGateway.close(resolve)));
  const ownUrl = `http://127.0.0.1:${ownGateway.address().port}`;

  const sup = createNexusSupervisor({
    nexusHome,
    env: { PATH: "/usr/bin:/bin" },
    platform: "win32",
    adoptOnly: false,
    writeStderr: null,
    startupPollMs: 5,
    startupTimeoutMs: 500,
    healthIntervalMs: 60_000,
    resolveRuntime: () => ({ ok: true, bundleDir, binaryPath: process.execPath, manifest: { nexusVersion: "0.3.6", lensVersion: "0.1.16" } }),
    ensureBundledPlugins: async () => {},
    probeIpc: async () => (spawnedDaemon ? { ok: true, daemonBootId: "boot-own" } : { ok: false, reason: "endpoint_missing" }),
    spawn: (_bin, args) => {
      if (args.some(a => String(a).includes("gateway-serve.mjs"))) {
        spawnedGateway = true;
        const gw = makeFakeChild(6200);
        fs.writeFileSync(path.join(nexusHome, "gateway.json"), JSON.stringify({ pid: gw.pid, url: ownUrl }));
        return gw;
      }
      spawnedDaemon = true;
      return makeFakeChild(6100);
    },
  });
  t.after(() => sup.stop());

  const statuses = [];
  const started = await sup.start();
  assert.equal(started.state, "healthy");
  assert.equal(started.ownership, "supervised");
  assert.equal(spawnedDaemon, true);
  assert.equal(spawnedGateway, true);
  assert.equal(statuses.length, 0);
});

test("a healthy Gateway cannot override missing desktop registration or a versionless reply", async t => {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), "lens-enrollment-"));
  const socketPath = path.join(home, "daemon-ipc.sock");
  const gateway = "http://127.0.0.1:4100";
  const daemonBootId = "boot_40611e21b56a4570a89c8a6a7f96dba9";
  const write = (name, data) => fs.writeFileSync(path.join(home, name), JSON.stringify(data));
  write("instance.json", { instanceId: "inst_existing" });
  write("daemon-ipc-endpoint.json", { version: 1, path: socketPath, token: "fixture", daemonBootId });
  write("gateway.json", { url: gateway, pid: process.pid });
  for (const file of ["daemon.pid", "daemon.lock"]) write(file, 584879);
  let mode = "missing";
  const server = net.createServer(socket => {
    let buf = Buffer.alloc(0);
    socket.on("data", chunk => {
      buf = Buffer.concat([buf, chunk]);
      if (buf.length < 4 || buf.length < 4 + buf.readUInt32BE()) return;
      const { call, requestId } = JSON.parse(buf.subarray(4));
      if (mode === "timeout" && call.method === "agent.doctor") return;
      const response = { version: 1, requestId };
      if (call.method === "local.operator.proof.register") {
        if (mode === "missing") response.error = { code: -32601, message: "method not found: local.operator.proof.register" };
        else if (mode === "refused") response.error = { code: -32001, message: "refused" };
        else response.result = { daemonBootId, attestation: {
          daemonBootId, pid: process.pid, pubkey: call.params.pubkey,
          issuedAtMs: Date.now(), expiresAtMs: Date.now() + 600000, sig: "fixture",
        } };
      } else {
        assert.equal(call.method, "agent.doctor");
        response.result = mode === "versionless" ? {} : { daemonVersion: repoVersionLock.nexusVersion };
      }
      const bytes = Buffer.from(JSON.stringify(response));
      const header = Buffer.alloc(4);
      header.writeUInt32BE(bytes.length);
      socket.end(Buffer.concat([header, bytes]));
    });
  });
  await new Promise(resolve => server.listen(socketPath, resolve));
  t.after(async () => { server.close(); await fsp.rm(home, { recursive: true, force: true }); });
  let spawns = 0;
  const make = (late = false) => {
    let ready = !late;
    const sup = createNexusSupervisor({
      nexusHome: home, env: {}, writeStderr: null, healthIntervalMs: 60000, healthTimeoutMs: 500,
      resolveRuntime: () => ({ ok: true, bundleDir: home, versionLock: repoVersionLock }),
      probeIpc: async () => {
        if (!ready) { ready = true; return { ok: false }; }
        return { ok: true, socketPath, daemonBootId };
      },
      probeHttp: async url => ({ ok: url === gateway, statusCode: 200 }),
      spawn: () => { spawns++; throw Error("unexpected spawn"); },
    });
    t.after(() => sup.stop());
    return sup;
  };
  for (const withMarker of [false, true]) {
    if (withMarker) write(".lens-bundled-gateway.json", { url: gateway, daemonBootId });
    for (const late of [false, true]) {
      const sup = make(late);
      let status = await sup.start();
      if (late) {
        assert.equal(status.state, "unhealthy");
        status = await sup.checkHealth();
      }
      assert.equal(status.state, "older_daemon");
      assert.equal(status.olderDaemon.pid, 584879);
      assert.equal((await sup.checkHealth()).state, "older_daemon");
      assert.equal(status.lastHealth.http.statusCode, 200);
    }
  }
  // Without a published Gateway, the same old boot is a repair candidate.
  await fsp.unlink(path.join(home, "gateway.json"));
  await fsp.mkdir(path.join(home, "gateway", "scripts"), { recursive: true });
  await fsp.writeFile(path.join(home, "gateway", "scripts", "gateway-serve.mjs"), "");
  const repair = make();
  assert.equal((await repair.start()).state, "older_daemon");
  assert.equal((await repair.restart()).state, "older_daemon");
  assert.equal(spawns, 0);
  write("gateway.json", { url: gateway, pid: process.pid });
  mode = "refused";
  const slow = make();
  assert.equal((await slow.start()).state, "unhealthy");
  mode = "timeout";
  assert.equal((await slow.checkHealth()).state, "unhealthy");
  assert.equal(slow.getStatus().olderDaemon, null);
  mode = "current";
  assert.equal((await slow.checkHealth()).state, "healthy");
  mode = "versionless";
  assert.equal((await make().start()).state, "older_daemon");
  await fsp.unlink(path.join(home, ".lens-bundled-gateway.json"));
  assert.equal((await make().start()).state, "older_daemon");
  assert.equal(spawns, 0);
});

test("switching requires the same older daemon, running roster and explicit confirmation", async t => {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), "lens-switch-"));
  t.after(() => fsp.rm(home, { recursive: true, force: true }));
  const socketPath = path.join(home, "daemon-ipc.sock");
  const pid = 99999999;
  const files = ["daemon.pid", "daemon.lock", "daemon-ipc-endpoint.json"];
  const record = boot => fs.writeFileSync(path.join(home, files[2]), JSON.stringify({ path: socketPath, daemonBootId: boot }));
  for (const file of files.slice(0, 2)) fs.writeFileSync(path.join(home, file), String(pid));
  record("old");
  fs.writeFileSync(path.join(home, "history"), "kept");
  let running = true, spawned = 0, attempts = 0, refused = true;
  const roster = [
    { sessionId: "busy", presence: "busy", locality: "local" },
    { sessionId: "ready", presence: "online", locality: "local" },
    { sessionId: "remote", presence: "online", locality: "external" },
    { sessionId: "away", presence: "offline", locality: "local" },
  ];
  const sup = createNexusSupervisor({
    nexusHome: home, env: { PATH: "/usr/bin:/bin" }, writeStderr: null, startupPollMs: 5, startupTimeoutMs: 500,
    resolveRuntime: () => ({ ok: true, binaryPath: process.execPath, bundleDir: home, versionLock: { nexusVersion: "1.0.0" } }),
    ensureBundledPlugins: async () => {},
    probeIpc: async () => running ? { ok: true, socketPath, daemonBootId: "old" }
      : spawned ? { ok: true, socketPath, daemonBootId: "new", pid: 7001 } : { ok: false, reason: "endpoint_missing" },
    probeHttp: async () => ({ ok: true, skipped: true }),
    probeDaemonVersion: async () => ({ version: null, pid: null }),
    olderDaemonConnection: async () => ({
      members: async () => roster,
      stop: async () => {
        attempts++;
        if (refused) throw new Error("refused");
        running = false;
        for (const file of files) fs.unlinkSync(path.join(home, file));
      },
    }),
    spawn: () => { spawned++; return makeFakeChild(7001); },
  });
  t.after(() => sup.stop());
  assert.equal((await sup.start()).state, "older_daemon");
  let seen;
  assert.equal(await sup.useBundledNexus(count => { seen = count; return false; }), "cancelled");
  assert.equal(seen, 2);
  assert.equal(await sup.useBundledNexus(() => { roster[0].sessionId = "other"; return true; }), "changed");
  assert.equal(await sup.useBundledNexus(() => { record("replacement"); return true; }), "changed");
  assert.equal(attempts, 0);
  record("old");
  assert.equal(await sup.useBundledNexus(() => true), "stop_failed");
  assert.equal(spawned, 0);
  refused = false;
  assert.equal(await sup.useBundledNexus(() => true), "started");
  assert.equal(attempts, 2);
  assert.equal(spawned, 1);
  assert.equal(fs.readFileSync(path.join(home, "history"), "utf8"), "kept");
});

test("supervisor: older daemon answering on IPC surfaces older_daemon read-only and restart rechecks version and ownership", async t => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "lens-older-daemon-"));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const nexusHome = path.join(root, "nexus-home");
  const bundleDir = path.join(root, "bundle");
  await fsp.mkdir(nexusHome, { recursive: true });
  await fsp.mkdir(bundleDir, { recursive: true });

  let olderRunning = true;
  let bundledSpawned = false;
  const stoppedPids = [];

  const sup = createNexusSupervisor({
    nexusHome,
    env: { PATH: "/usr/bin:/bin" },
    adoptOnly: false,
    writeStderr: null,
    startupPollMs: 5,
    startupTimeoutMs: 500,
    healthIntervalMs: 60_000,
    resolveRuntime: () => ({
      ok: true,
      bundleDir,
      binaryPath: process.execPath,
      versionLock: { nexusVersion: "0.3.6", lensVersion: "0.1.16" },
      manifest: { nexusVersion: "0.3.6", lensVersion: "0.1.16" },
    }),
    ensureBundledPlugins: async () => {},
    probeIpc: async () => {
      if (olderRunning) return { ok: true, daemonBootId: "old-boot", pid: 4242, socketPath: "/tmp/old.sock" };
      if (bundledSpawned) return { ok: true, daemonBootId: "new-boot", pid: 7001, socketPath: "/tmp/new.sock" };
      return { ok: false, reason: "endpoint_missing" };
    },
    probeHttp: async () => ({ ok: true, statusCode: 200 }),
    probeDaemonVersion: async () => olderRunning ? { version: "0.1.8", pid: 4242 } : { version: null, pid: null },
    stopExternalPid: async (pid) => {
      stoppedPids.push(pid);
      olderRunning = false;
    },
    spawn: () => {
      bundledSpawned = true;
      return makeFakeChild(7001);
    },
  });
  t.after(() => sup.stop());

  const initial = await sup.start();
  assert.equal(initial.state, "older_daemon");
  assert.equal(initial.nexusVersion, "0.1.8");
  assert.equal(initial.olderDaemon.detectedVersion, "0.1.8");
  assert.equal(initial.olderDaemon.expectedVersion, "0.3.6");
  assert.equal(initial.olderDaemon.pid, 4242);
  assert.match(initial.lastError, /An older Nexus \(0\.1\.8\) is running\. Update it, or let Lens use its own\./);
  assert.equal(bundledSpawned, false);
  assert.deepEqual(stoppedPids, [], "Lens must never kill a foreign process");

  // Unversioned older daemon answering IPC with no gateway.json (probeHttp skipped) must still enter older_daemon.
  const legacySup = createNexusSupervisor({
    nexusHome,
    env: { PATH: "/usr/bin:/bin" },
    adoptOnly: false,
    writeStderr: null,
    startupPollMs: 5,
    startupTimeoutMs: 500,
    healthIntervalMs: 60_000,
    resolveRuntime: () => ({
      ok: true,
      bundleDir,
      binaryPath: process.execPath,
      versionLock: { nexusVersion: "0.3.10", lensVersion: "0.1.21" },
      manifest: { nexusVersion: "0.3.10", lensVersion: "0.1.21" },
    }),
    ensureBundledPlugins: async () => {},
    probeIpc: async () => ({ ok: true, daemonBootId: "legacy-030", pid: 4976, socketPath: "/tmp/legacy.sock" }),
    probeHttp: async () => ({ ok: true, skipped: true }),
    probeDaemonVersion: async () => ({ version: null, pid: 4976 }),
    spawn: () => {
      bundledSpawned = true;
      return makeFakeChild(7009);
    },
  });
  t.after(() => legacySup.stop());
  const legacySnap = await legacySup.start();
  assert.equal(legacySnap.state, "older_daemon");
  assert.equal(legacySnap.nexusVersion, null);
  assert.equal(legacySnap.olderDaemon.detectedVersion, null);
  assert.equal(legacySnap.olderDaemon.expectedVersion, "0.3.10");
  assert.equal(legacySnap.olderDaemon.pid, 4976);
  assert.match(legacySnap.lastError, /An older Nexus is running\. Update it, or let Lens use its own\./);
  assert.equal(bundledSpawned, false);

  // Late IPC response on the second probe (first misses) must still go through the same legacy check.
  let lateProbes = 0;
  const lateLegacySup = createNexusSupervisor({
    nexusHome,
    env: { PATH: "/usr/bin:/bin" },
    adoptOnly: false,
    writeStderr: null,
    startupPollMs: 5,
    startupTimeoutMs: 500,
    healthIntervalMs: 60_000,
    resolveRuntime: () => ({
      ok: true,
      bundleDir,
      binaryPath: process.execPath,
      versionLock: { nexusVersion: "0.3.10", lensVersion: "0.1.21" },
      manifest: { nexusVersion: "0.3.10", lensVersion: "0.1.21" },
    }),
    ensureBundledPlugins: async () => {},
    probeIpc: async () => ++lateProbes === 1 ? { ok: false } : ({ ok: true, daemonBootId: "legacy-030", pid: 4976, socketPath: "/tmp/legacy.sock" }),
    probeHttp: async () => ({ ok: true, skipped: true }),
    probeDaemonVersion: async () => ({ version: null, pid: 4976 }),
    spawn: () => {
      bundledSpawned = true;
      return makeFakeChild(7010);
    },
  });
  t.after(() => lateLegacySup.stop());
  const lateSnap = await lateLegacySup.start();
  assert.equal(lateSnap.state, "older_daemon");
  assert.equal(lateSnap.nexusVersion, null);
  assert.equal(lateSnap.olderDaemon.pid, 4976);
  assert.equal(bundledSpawned, false);

  // Retrying while the older daemon is still running rechecks version and stays older_daemon without spawning.
  const stillOlder = await sup.restart({ reason: "user-retry" });
  assert.equal(stillOlder.state, "older_daemon");
  assert.equal(stillOlder.olderDaemon.detectedVersion, "0.1.8");
  assert.equal(bundledSpawned, false, "retry must recheck version and never spawn while older daemon is still running");

  // Once the user stops the older daemon, retry spawns our bundled runtime and becomes healthy.
  olderRunning = false;
  const recovered = await sup.restart({ reason: "user-retry" });
  assert.equal(bundledSpawned, true, "retry must start our bundled daemon once older daemon is gone");
  assert.equal(recovered.state, "healthy");

  // Equal or newer daemon with foreign HTTP (gateway_not_ours) must NEVER be classified as older_daemon.
  const sameSup = createNexusSupervisor({
    nexusHome,
    env: { PATH: "/usr/bin:/bin" },
    adoptOnly: false,
    writeStderr: null,
    startupPollMs: 5,
    startupTimeoutMs: 500,
    healthIntervalMs: 60_000,
    resolveRuntime: () => ({
      ok: true,
      bundleDir,
      binaryPath: process.execPath,
      versionLock: { nexusVersion: "0.3.6", lensVersion: "0.1.17" },
      manifest: { nexusVersion: "0.3.6", lensVersion: "0.1.17" },
    }),
    ensureBundledPlugins: async () => {},
    probeIpc: async () => ({ ok: true, daemonBootId: "equal-boot", pid: 4343, socketPath: "/tmp/equal.sock" }),
    probeHttp: async () => ({ ok: false, reason: "gateway_not_ours" }),
    probeDaemonVersion: async () => ({ version: "0.3.6", pid: 4343 }),
    spawn: () => makeFakeChild(7002),
  });
  t.after(() => sameSup.stop());
  const equalSnap = await sameSup.start();
  assert.notEqual(equalSnap.state, "older_daemon", "equal/newer daemon must never be classified as older_daemon on foreign HTTP");
  assert.equal(equalSnap.ownership, "adopted");
});

test("supervisor: crash loop preserves underlying Gateway stderr reason in lastError and failureDetail", async t => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "lens-crash-detail-"));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const nexusHome = path.join(root, "nexus-home");
  const bundleDir = path.join(root, "bundle");
  const logFilePath = path.join(root, "lens-nexus.jsonl");
  await fsp.mkdir(path.join(bundleDir, "gateway", "scripts"), { recursive: true });
  await fsp.writeFile(path.join(bundleDir, "gateway", "scripts", "gateway-serve.mjs"), "");

  let gwCount = 0;
  const forwardedStderr = [];
  const sup = createNexusSupervisor({
    nexusHome,
    env: { PATH: "/usr/bin:/bin" },
    adoptOnly: false,
    forceSupervise: true,
    logFilePath,
    writeStderr: (line) => forwardedStderr.push(String(line)),
    startupPollMs: 5,
    startupTimeoutMs: 500,
    initialBackoffMs: 5,
    maxBackoffMs: 10,
    maxCrashLoopRestarts: 2,
    crashLoopWindowMs: 60_000,
    healthIntervalMs: 60_000,
    resolveRuntime: () => ({ ok: true, bundleDir, binaryPath: process.execPath }),
    ensureBundledPlugins: async () => {},
    probeIpc: async () => ({ ok: true, daemonBootId: "boot-crash" }),
    probeHttp: async () => ({ ok: false, reason: "gateway_not_published" }),
    spawn: (_bin, args) => {
      if (args.some(a => String(a).includes("gateway-serve.mjs"))) {
        gwCount += 1;
        const gw = makeFakeChild(8200 + gwCount);
        setTimeout(() => {
          // Structured JSON secrets + split-chunk secrets must never leave memory on log, writeStderr, or Copy details.
          gw.stderr.emit("data", Buffer.from('{"Cookie":"nexus_human=json_cookie_secret","Authorization":"Bearer json_bearer_secret","access_token":"json_access_secret","password":"escaped \\"quoted\\" pass"}\n'));
          gw.stderr.emit("data", Buffer.from("split_tok"));
          gw.stderr.emit("data", Buffer.from("en_chunk_secret_999\nError: recording_hotcache_permissions_invalid SID S-1-5-21-12345-67890-1001\n"));
          gw.exitCode = 1;
          gw.emit("exit", 1, null);
        }, 5);
        return gw;
      }
      return makeFakeChild(8100);
    },
  });
  t.after(() => sup.stop());

  await sup.start();
  await waitFor(() => sup.getStatus().state === "failed", { label: "crash loop failed state" });
  const snap = sup.getStatus();
  assert.match(snap.lastError, /recording_hotcache_permissions_invalid/);
  assert.match(snap.failureDetail, /recording_hotcache_permissions_invalid/);
  assert.match(snap.failureDetail, /S-1-5-21-12345-67890-1001/);

  const rawLogText = fs.readFileSync(logFilePath, "utf8");
  const allOutputs = [snap.lastError, snap.failureDetail, rawLogText, forwardedStderr.join("\n")].join("\n");
  for (const leak of ["json_cookie_secret", "json_bearer_secret", "json_access_secret", 'escaped \\"quoted\\" pass', "quoted", "split_token_chunk_secret_999"]) {
    assert.equal(allOutputs.includes(leak), false, `leaked raw stderr secret "${leak}"`);
  }

  const entries = readJsonl(logFilePath);
  const gwExit = entries.find(e => e.event === "lens.nexus.supervisor.gateway_exit");
  assert.ok(gwExit, "gateway_exit event must be written to lens-nexus.jsonl");
  assert.equal(gwExit.code, 1);
  assert.match(gwExit.diagnostic, /recording_hotcache_permissions_invalid/);
  const crashEvent = entries.find(e => e.event === "lens.nexus.supervisor.crash_loop");
  assert.ok(crashEvent);
  assert.match(crashEvent.diagnostic, /recording_hotcache_permissions_invalid/);

  // Same for nexus.exe daemon crash loop: exit code + allowlisted diagnostic land in lens-nexus.jsonl and lastError,
  // and raw stderr is never forwarded via writeStderr.
  const daemonLog = path.join(root, "daemon-crash.jsonl");
  const daemonForwarded = [];
  let daemonCount = 0;
  const daemonSup = createNexusSupervisor({
    nexusHome: path.join(root, "daemon-home"),
    env: { PATH: "/usr/bin:/bin" },
    adoptOnly: false,
    forceSupervise: true,
    logFilePath: daemonLog,
    writeStderr: (line) => daemonForwarded.push(String(line)),
    startupPollMs: 5,
    startupTimeoutMs: 500,
    initialBackoffMs: 5,
    maxBackoffMs: 10,
    maxCrashLoopRestarts: 2,
    crashLoopWindowMs: 60_000,
    healthIntervalMs: 60_000,
    resolveRuntime: () => ({ ok: true, bundleDir, binaryPath: process.execPath }),
    ensureBundledPlugins: async () => {},
    probeIpc: async () => ({ ok: false, reason: "endpoint_missing" }),
    probeHttp: async () => ({ ok: false, reason: "no_url" }),
    spawn: () => {
      daemonCount += 1;
      const d = makeFakeChild(8300 + daemonCount);
      setTimeout(() => {
        d.stderr.emit("data", Buffer.from('{"access_token":"daemon_secret_tok"} store error: history content conflict\n'));
        d.exitCode = 1;
        d.emit("exit", 1, null);
      }, 5);
      return d;
    },
  });
  t.after(() => daemonSup.stop());
  await daemonSup.start();
  await waitFor(() => daemonSup.getStatus().state === "failed", { label: "daemon crash loop failed state" });
  assert.match(daemonSup.getStatus().lastError, /history content conflict/);
  assert.equal(daemonForwarded.join("\n").includes("daemon_secret_tok"), false);
  const daemonEntries = readJsonl(daemonLog);
  const daemonExit = daemonEntries.find(e => e.event === "lens.nexus.supervisor.exit");
  assert.ok(daemonExit);
  assert.equal(daemonExit.code, 1);
  assert.equal(daemonExit.pid, 8301);
  assert.match(daemonForwarded.join("\n"), /supervisor\.exit .*pid=8301 code=1 signal=null .*history content conflict/);
  assert.match(daemonExit.diagnostic, /history content conflict/);
  assert.equal(fs.readFileSync(daemonLog, "utf8").includes("daemon_secret_tok"), false);
});

test("supervisor: incompatible old store reports folder and reason read-only without moving any files", async t => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "lens-incompatible-store-"));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const nexusHome = path.join(root, "nexus-home");
  const bundleDir = path.join(root, "bundle");
  const logFilePath = path.join(root, "store-incompatible.jsonl");
  await fsp.mkdir(nexusHome, { recursive: true });
  await fsp.mkdir(bundleDir, { recursive: true });
  await fsp.writeFile(path.join(nexusHome, "nexus.db"), "corrupt-old-store");
  await fsp.writeFile(path.join(nexusHome, "gateway.db"), "old-gateway-db");

  let launches = 0;
  const sup = createNexusSupervisor({
    nexusHome,
    env: { PATH: "/usr/bin:/bin" },
    adoptOnly: false,
    forceSupervise: true,
    logFilePath,
    writeStderr: null,
    startupPollMs: 5,
    startupTimeoutMs: 500,
    healthIntervalMs: 60_000,
    resolveRuntime: () => ({ ok: true, bundleDir, binaryPath: process.execPath }),
    ensureBundledPlugins: async () => {},
    probeIpc: async () => ({ ok: false, reason: "endpoint_missing" }),
    probeHttp: async () => ({ ok: false, reason: "no_url" }),
    spawn: () => {
      launches += 1;
      const child = makeFakeChild(9100 + launches);
      setTimeout(() => {
        child.stderr.emit("data", Buffer.from("Error: unsupported Nexus database schema: pre-release migration ladder\n"));
        child.exitCode = 1;
        child.emit("exit", 1, null);
      }, 5);
      return child;
    },
  });
  t.after(() => sup.stop());

  await sup.start();
  await waitFor(() => sup.getStatus().state === "incompatible_store", { label: "incompatible_store surfaced read-only" });
  const waiting = sup.getStatus();
  assert.equal(launches, 1, "must not auto-restart or move store");
  assert.ok(waiting.incompatibleStore);
  assert.equal(waiting.incompatibleStore.storePath, nexusHome);
  assert.ok(waiting.incompatibleStore.summary.includes(nexusHome));
  assert.match(waiting.incompatibleStore.reason, /unsupported Nexus database schema/i);
  assert.equal(fs.existsSync(path.join(nexusHome, "nexus.db")), true, "must never move nexus.db");
  assert.equal(fs.existsSync(path.join(nexusHome, "gateway.db")), true, "must never move gateway.db");
  assert.equal("setAsideStoreAndStart" in sup, false, "supervisor must not expose store moving");
  assert.equal("stopOlderAndStart" in sup, false, "supervisor must not expose foreign process killing");
});

test("supervisor: diagnostics redactor allowlists known codes only and never leaks raw stderr or structured secrets", () => {
  const { summarizeKnownDiagnostics, sanitizeDiagnosticText } = require("./nexusSupervisor.cjs");
  const lines = [
    'login failed password="my quoted \\"escaped\\" secret pass" user=demo',
    "config error passphrase='single quoted secret value' host=localhost",
    '{"Cookie":"session=abc123; nexus_human=cookie_one_secret","Authorization":"Bearer json_bearer_secret","access_token":"json_access_secret","api_key":"sk-proj-secret123456789"}',
    "Set-Cookie: nexus_human=minted_cookie_secret; HttpOnly; SameSite=Strict",
    "Authorization: Basic dXNlcjpzZWNyZXRwYXNz",
    "Proxy-Authorization: Basic cHJveHk6c2VjcmV0",
    "x-nexus-operator-token: nx_op_supersecretvalue123456",
    "x-csrf-token: csrf_header_secret_value",
    "connect failed https://operator:urlsecretpass@relay.example.test/ws",
    "invite rejected nxinv_secretinvite123456 nxlink_secretlink123456",
  ];
  const forbidden = [
    "escaped",
    "my quoted",
    "single quoted secret value",
    "json_bearer_secret",
    "json_access_secret",
    "sk-proj-secret123456789",
    "abc123",
    "cookie_one_secret",
    "minted_cookie_secret",
    "dXNlcjpzZWNyZXRwYXNz",
    "cHJveHk6c2VjcmV0",
    "nx_op_supersecretvalue123456",
    "csrf_header_secret_value",
    "urlsecretpass",
    "nxinv_secretinvite123456",
    "nxlink_secretlink123456",
  ];
  const unknownOutput = sanitizeDiagnosticText(lines.join("\n"));
  assert.equal(unknownOutput, "unknown error, 10 lines, kept only in memory");
  for (const secret of forbidden) {
    assert.equal(unknownOutput.includes(secret), false, `diagnostic output leaked secret: ${secret}\n${unknownOutput}`);
  }
  const knownOutput = summarizeKnownDiagnostics(`${lines.join("\n")}\nproxy_unavailable: timeout\n`);
  assert.match(knownOutput, /proxy_unavailable.*timeout/);
  for (const secret of forbidden) {
    assert.equal(knownOutput.includes(secret), false, `known diagnostic output leaked secret: ${secret}\n${knownOutput}`);
  }
});

test("supervisor: keeps lens-cmd shims on agent PATH when lens-cmd.cmd is present on Windows", async () => {
  const src = await fsp.readFile(path.join(__dirname, "nexusSupervisor.cjs"), "utf8");
  assert.match(src, /const commands = path\.join\(rootDir, "scripts"\);/);
  assert.match(src, /lens-cmd\.cmd/);
  const cmdShim = await fsp.readFile(path.join(__dirname, "..", "scripts", "lens-cmd.cmd"), "utf8");
  assert.match(cmdShim, /python\.exe/);
  assert.match(cmdShim, /cli\.py/);
  const aliasShim = await fsp.readFile(path.join(__dirname, "..", "scripts", "lens.cmd"), "utf8");
  assert.match(aliasShim, /lens-cmd\.cmd/);
  const shShim = await fsp.readFile(path.join(__dirname, "..", "scripts", "lens-cli"), "utf8");
  assert.match(shShim, /\.\.\/python\/python\.exe/);
});

test("supervisor: classifies Gateway schema parity, missing column/table, and digest mismatch without leaking stderr", () => {
  const { summarizeKnownDiagnostics } = require("./nexusSupervisor.cjs");
  const secret = "nx_op_supersecretvalue999999";
  assert.match(
    summarizeKnownDiagnostics(`Gateway plugin.db schema parity check failed: ${secret}`),
    /gateway_schema_parity_failed/,
  );
  assert.match(
    summarizeKnownDiagnostics(`DaemonIpcError: no such column: g.chosen_at ${secret}`),
    /missing_db_column/,
  );
  assert.match(
    summarizeKnownDiagnostics(`Error: no such table: gateway_remote_access_policy ${secret}`),
    /missing_db_table/,
  );
  assert.match(
    summarizeKnownDiagnostics(`staged plugin file 'dist-gateway/headless.mjs' SHA-256 mismatch ${secret}`),
    /plugin_digest_mismatch/,
  );
  for (const line of [
    `Gateway plugin.db schema parity check failed: ${secret}`,
    `DaemonIpcError: no such column: g.chosen_at ${secret}`,
    `Error: no such table: gateway_remote_access_policy ${secret}`,
    `SHA-256 mismatch ${secret}`,
  ]) {
    assert.equal(summarizeKnownDiagnostics(line).includes(secret), false);
  }
});

test("supervisor: adopted daemonBootId change emits recovered even below unhealthyThreshold", async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "lens-sup-boot-change-"));
  const nexusHome = path.join(tmpDir, "nexus-home");
  await fsp.mkdir(nexusHome, { recursive: true });
  const logFilePath = path.join(tmpDir, "sup.log");
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {}));

  let bootId = "boot-initial";
  let ipcHealthy = true;
  const checkedBoots = [];
  const events = [];

  const sup = createNexusSupervisor({
    nexusHome,
    adoptOnly: true,
    logFilePath,
    writeStderr: null,
    probeDaemonVersion: async () => {
      checkedBoots.push(bootId);
      return { version: repoVersionLock.nexusVersion };
    },
    healthIntervalMs: 60_000,
    unhealthyThreshold: 3,
    probeIpc: async () =>
      ipcHealthy
        ? { ok: true, daemonBootId: bootId, pid: 4242, socketPath: path.join(nexusHome, "daemon.sock") }
        : { ok: false, reason: "endpoint_missing" },
    probeHttp: async () =>
      ipcHealthy ? { ok: true, status: 200 } : { ok: false, reason: "connection_refused" },
    onStatusChange: (snapshot) => {
      events.push({ state: snapshot.state, daemonBootId: snapshot.daemonBootId });
    },
  });
  t.after(() => sup.stop());

  await sup.start();
  assert.equal(sup.getStatus().ownership, "adopted");
  assert.equal(sup.getStatus().state, "healthy");
  assert.equal(sup.getStatus().daemonBootId, "boot-initial");

  // One failed probe (below unhealthyThreshold=3) keeps state === "healthy".
  ipcHealthy = false;
  await sup.checkHealth();
  assert.equal(sup.getStatus().state, "healthy");

  // Daemon returns with a new daemonBootId: supervisor must update daemonBootId and emit recovered.
  ipcHealthy = true;
  bootId = "boot-restarted";
  events.length = 0;
  await sup.checkHealth();
  assert.equal(sup.getStatus().state, "healthy");
  assert.equal(sup.getStatus().daemonBootId, "boot-restarted");
  await sup.checkHealth();
  assert.deepEqual(checkedBoots, ["boot-initial", "boot-restarted"]);
  assert.ok(
    events.some((entry) => entry.state === "healthy" && entry.daemonBootId === "boot-restarted"),
    `expected status push on daemonBootId change, got ${JSON.stringify(events)}`,
  );
});

async function listenUnixSocket(socketPath, t) {
  const net = require("node:net");
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  t.after(() => new Promise((resolve) => server.close(() => resolve())));
  return server;
}

test("supervisor: stays healthy with gatewayDegraded when local bridge endpoint is live and Gateway is absent", async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "lens-sup-bridge-ok-"));
  const nexusHome = path.join(tmpDir, "nexus-home");
  const bridgeDir = path.join(nexusHome, "lens-bridge");
  const bridgeSock = path.join(bridgeDir, "lens-bridge.sock");
  await fsp.mkdir(bridgeDir, { recursive: true });
  await listenUnixSocket(bridgeSock, t);
  await fsp.writeFile(
    path.join(bridgeDir, "lens-bridge-endpoint.json"),
    JSON.stringify({
      version: 1,
      path: bridgeSock,
      daemonBootId: "boot-bridge",
      pid: process.pid,
      capabilities: ["agents", "history", "live_wal", "send"],
    }),
  );
  const logFilePath = path.join(tmpDir, "sup.log");
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {}));

  const sup = createNexusSupervisor({
    nexusHome,
    adoptOnly: true,
    logFilePath,
    writeStderr: null,
    healthIntervalMs: 60_000,
    probeDaemonVersion: async () => ({ version: repoVersionLock.nexusVersion }),
    probeIpc: async () => ({ ok: true, daemonBootId: "boot-bridge", pid: process.pid, socketPath: path.join(nexusHome, "daemon.sock") }),
    probeHttp: async () => ({ ok: false, reason: "connection_refused" }),
  });
  t.after(() => sup.stop());

  const snap = await sup.start();
  assert.equal(snap.ownership, "adopted");
  assert.equal(snap.state, "healthy");
  assert.equal(snap.lastHealth?.ok, true);
  assert.equal(snap.lastHealth?.gatewayDegraded, true);
});

test("supervisor: supervised daemon does not crash-loop on Gateway exit when local bridge endpoint is live", async (t) => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "lens-sup-bridge-gwexit-"));
  const nexusHome = path.join(tmpDir, "nexus-home");
  const bridgeDir = path.join(nexusHome, "lens-bridge");
  const bridgeSock = path.join(bridgeDir, "lens-bridge.sock");
  const bundleDir = path.join(tmpDir, "bundle");
  const logFilePath = path.join(tmpDir, "sup.log");
  await fsp.mkdir(bridgeDir, { recursive: true });
  await listenUnixSocket(bridgeSock, t);
  await fsp.mkdir(path.join(bundleDir, "gateway", "scripts"), { recursive: true });
  await fsp.writeFile(path.join(bundleDir, "gateway", "scripts", "gateway-serve.mjs"), "");
  await fsp.writeFile(
    path.join(bridgeDir, "lens-bridge-endpoint.json"),
    JSON.stringify({
      version: 1,
      path: bridgeSock,
      daemonBootId: "boot-live",
      pid: process.pid,
      capabilities: ["agents", "history", "live_wal", "send"],
    }),
  );
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {}));

  let gwSpawns = 0;
  let daemonSpawns = 0;
  const sup = createNexusSupervisor({
    nexusHome,
    env: { PATH: "/usr/bin:/bin" },
    adoptOnly: false,
    forceSupervise: true,
    logFilePath,
    writeStderr: null,
    startupPollMs: 5,
    startupTimeoutMs: 500,
    initialBackoffMs: 5,
    maxBackoffMs: 10,
    maxCrashLoopRestarts: 1,
    healthIntervalMs: 60_000,
    resolveRuntime: () => ({ ok: true, bundleDir, binaryPath: process.execPath }),
    ensureBundledPlugins: async () => {},
    probeIpc: async () => ({ ok: true, daemonBootId: "boot-live" }),
    probeHttp: async () => ({ ok: false, reason: "gateway_not_published" }),
    spawn: (_bin, args) => {
      if (args.some((a) => String(a).includes("gateway-serve.mjs"))) {
        gwSpawns += 1;
        const gw = makeFakeChild(9200 + gwSpawns);
        setTimeout(() => {
          gw.exitCode = 1;
          gw.emit("exit", 1, null);
        }, 5);
        return gw;
      }
      daemonSpawns += 1;
      return makeFakeChild(9100);
    },
  });
  t.after(() => sup.stop());

  await sup.start();
  await waitFor(() => sup.getStatus().state === "healthy", { label: "healthy despite gateway exit" });
  const snap = sup.getStatus();
  assert.equal(snap.state, "healthy");
  assert.equal(snap.lastHealth?.gatewayDegraded, true);
  assert.equal(daemonSpawns, 1);
  assert.equal(snap.restartCount, 0);
});

test("supervisor: rejects root, pathless, empty-capability, regular-file, stale-socket, unattributed, and stale-boot bridge manifests", async (t) => {
  const cases = [
    {
      name: "root manifest instead of lens-bridge/",
      setup: async (nexusHome, caseTest) => {
        const sock = path.join(nexusHome, "lens-bridge.sock");
        await listenUnixSocket(sock, caseTest);
        await fsp.writeFile(
          path.join(nexusHome, "lens-bridge-endpoint.json"),
          JSON.stringify({ version: 1, path: sock, daemonBootId: "boot-new", pid: process.pid, capabilities: ["agents"] }),
        );
      },
    },
    {
      name: "pathless manifest",
      setup: async (nexusHome) => {
        const dir = path.join(nexusHome, "lens-bridge");
        await fsp.mkdir(dir, { recursive: true });
        await fsp.writeFile(
          path.join(dir, "lens-bridge-endpoint.json"),
          JSON.stringify({ version: 1, daemonBootId: "boot-new", pid: process.pid, capabilities: ["agents"] }),
        );
      },
    },
    {
      name: "empty capabilities",
      setup: async (nexusHome, caseTest) => {
        const dir = path.join(nexusHome, "lens-bridge");
        const sock = path.join(dir, "lens-bridge.sock");
        await fsp.mkdir(dir, { recursive: true });
        await listenUnixSocket(sock, caseTest);
        await fsp.writeFile(
          path.join(dir, "lens-bridge-endpoint.json"),
          JSON.stringify({ version: 1, path: sock, daemonBootId: "boot-new", pid: process.pid, capabilities: [] }),
        );
      },
    },
    {
      name: "missing socket path",
      setup: async (nexusHome) => {
        const dir = path.join(nexusHome, "lens-bridge");
        await fsp.mkdir(dir, { recursive: true });
        await fsp.writeFile(
          path.join(dir, "lens-bridge-endpoint.json"),
          JSON.stringify({ version: 1, path: path.join(dir, "absent.sock"), daemonBootId: "boot-new", pid: process.pid, capabilities: ["agents"] }),
        );
      },
    },
    {
      name: "ordinary regular file instead of socket",
      setup: async (nexusHome) => {
        const dir = path.join(nexusHome, "lens-bridge");
        const file = path.join(dir, "lens-bridge.sock");
        await fsp.mkdir(dir, { recursive: true });
        await fsp.writeFile(file, "");
        await fsp.writeFile(
          path.join(dir, "lens-bridge-endpoint.json"),
          JSON.stringify({ version: 1, path: file, daemonBootId: "boot-new", pid: process.pid, capabilities: ["agents"] }),
        );
      },
    },
    {
      name: "stale socket without listener",
      setup: async (nexusHome) => {
        const dir = path.join(nexusHome, "lens-bridge");
        const sock = path.join(dir, "lens-bridge.sock");
        const staleBackup = path.join(dir, "stale-copy.sock");
        await fsp.mkdir(dir, { recursive: true });
        const net = require("node:net");
        const srv = net.createServer();
        await new Promise((resolve, reject) => {
          srv.once("error", reject);
          srv.listen(sock, resolve);
        });
        await fsp.link(sock, staleBackup);
        await new Promise((resolve) => srv.close(() => resolve()));
        await fsp.writeFile(
          path.join(dir, "lens-bridge-endpoint.json"),
          JSON.stringify({ version: 1, path: staleBackup, daemonBootId: "boot-new", pid: process.pid, capabilities: ["agents"] }),
        );
      },
    },
    {
      name: "unattributed manifest without daemonBootId or pid",
      setup: async (nexusHome, caseTest) => {
        const dir = path.join(nexusHome, "lens-bridge");
        const sock = path.join(dir, "lens-bridge.sock");
        await fsp.mkdir(dir, { recursive: true });
        await listenUnixSocket(sock, caseTest);
        await fsp.writeFile(
          path.join(dir, "lens-bridge-endpoint.json"),
          JSON.stringify({ version: 1, path: sock, capabilities: ["agents"] }),
        );
      },
    },
    {
      name: "stale daemonBootId",
      setup: async (nexusHome, caseTest) => {
        const dir = path.join(nexusHome, "lens-bridge");
        const sock = path.join(dir, "lens-bridge.sock");
        await fsp.mkdir(dir, { recursive: true });
        await listenUnixSocket(sock, caseTest);
        await fsp.writeFile(
          path.join(dir, "lens-bridge-endpoint.json"),
          JSON.stringify({ version: 1, path: sock, daemonBootId: "boot-old", pid: process.pid, capabilities: ["agents"] }),
        );
      },
    },
  ];

  for (const tc of cases) {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "lens-sup-bridge-bad-"));
    const nexusHome = path.join(tmpDir, "nexus-home");
    await fsp.mkdir(nexusHome, { recursive: true });
    await tc.setup(nexusHome, t);
    const logFilePath = path.join(tmpDir, "sup.log");
    t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {}));

    const sup = createNexusSupervisor({
      nexusHome,
      adoptOnly: true,
      logFilePath,
      writeStderr: null,
      healthIntervalMs: 60_000,
      probeDaemonVersion: async () => ({ version: repoVersionLock.nexusVersion }),
      probeIpc: async () => ({ ok: true, daemonBootId: "boot-new", pid: process.pid, socketPath: path.join(nexusHome, "daemon.sock") }),
      probeHttp: async () => ({ ok: false, reason: "connection_refused" }),
    });
    t.after(() => sup.stop());

    const snap = await sup.start();
    assert.equal(snap.state, "unhealthy", `expected unhealthy for ${tc.name}`);
  }
});

test("gateway_exit stderr and JSONL include code, signal, startupElapsedMs, and sanitized diagnostic without leaking raw stderr", async (t) => {
  assert.match(
    summarizeKnownDiagnostics("Error: gateway did not become ready on port 4100 (health=fetch failed)"),
    /gateway_readiness_timeout/,
  );
  assert.match(
    summarizeKnownDiagnostics("Nexus Gateway shutdown exceeded its deadline"),
    /gateway_shutdown_timeout/,
  );
  assert.match(
    summarizeKnownDiagnostics("no free Nexus gateway port in range 4100-4110"),
    /gateway_port_exhausted/,
  );

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "lens-sup-gw-diag-"));
  const rootDir = path.join(tmpDir, "resources", "app");
  const bundleDir = path.join(tmpDir, "resources", "nexus");
  const gwScript = path.join(bundleDir, "gateway", "scripts", "gateway-serve.mjs");
  const nexusBin = path.join(bundleDir, "bin", "nexus");
  const nexusHome = path.join(tmpDir, "nexus-home");
  const logFilePath = path.join(tmpDir, "sup.log");
  await fsp.mkdir(rootDir, { recursive: true });
  await fsp.mkdir(path.dirname(gwScript), { recursive: true });
  await fsp.mkdir(path.dirname(nexusBin), { recursive: true });
  await fsp.mkdir(nexusHome, { recursive: true });
  await fsp.writeFile(gwScript, "// stub\n");
  await fsp.writeFile(nexusBin, "#!/bin/sh\n", { mode: 0o755 });
  await fsp.writeFile(
    path.join(rootDir, "nexus-version-lock.json"),
    JSON.stringify({ schemaVersion: 1, lensVersion: "0.1.21", nexusVersion: "0.3.10" }),
  );
  await fsp.writeFile(
    path.join(bundleDir, "nexus-bundle-manifest.json"),
    JSON.stringify({ schemaVersion: 1, lensVersion: "0.1.21", nexusVersion: "0.3.10", binary: "bin/nexus" }),
  );
  t.after(() => fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {}));

  const stderrLines = [];
  let gwChild = null;
  let daemonChild = null;
  const makeChild = (pid) => {
    const child = new EventEmitter();
    child.pid = pid;
    child.exitCode = null;
    child.signalCode = null;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = (sig) => {
      child.signalCode = sig;
      setImmediate(() => child.emit("exit", null, sig));
      return true;
    };
    return child;
  };

  const sup = createNexusSupervisor({
    rootDir,
    nexusHome,
    logFilePath,
    forceSupervise: true,
    verifyChecksum: false,
    requireGateway: true,
    healthIntervalMs: 60_000,
    startupPollMs: 10,
    startupTimeoutMs: 5_000,
    ensureBundledPlugins: async () => {},
    writeStderr: (line) => stderrLines.push(line),
    probeIpc: async () => ({ ok: true, daemonBootId: "boot-diag", pid: 4001, socketPath: path.join(nexusHome, "daemon.sock") }),
    probeHttp: async () => ({ ok: false, reason: "connection_refused" }),
    spawn: (_cmd, args) => {
      if (args.some((a) => String(a).endsWith("gateway-serve.mjs"))) {
        gwChild = makeChild(4002);
        setTimeout(() => {
          gwChild.stderr.emit("data", "Error: gateway did not become ready on port 4100 secret-token-XYZ\n");
          gwChild.exitCode = 1;
          gwChild.emit("exit", 1, null);
        }, 25);
        return gwChild;
      }
      daemonChild = makeChild(4001);
      return daemonChild;
    },
  });
  t.after(() => sup.stop());

  await sup.start();
  const exitLine = stderrLines.find((l) => l.includes("lens.nexus.supervisor.gateway_exit"));
  assert.ok(exitLine, `expected gateway_exit stderr line, got:\n${stderrLines.join("")}`);
  assert.match(exitLine, /\bcode=1\b/);
  assert.match(exitLine, /\bsignal=null\b/);
  assert.match(exitLine, /\bstartupElapsedMs=\d+\b/);
  assert.match(exitLine, /gateway_readiness_timeout/);
  assert.doesNotMatch(exitLine, /secret-token-XYZ/);

  const entries = (await fsp.readFile(logFilePath, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const exitEntry = entries.find((e) => e.event === "lens.nexus.supervisor.gateway_exit");
  assert.ok(exitEntry);
  assert.equal(exitEntry.code, 1);
  assert.equal(exitEntry.signal, null);
  assert.equal(typeof exitEntry.startupElapsedMs, "number");
  assert.match(exitEntry.diagnostic, /gateway_readiness_timeout/);
  assert.doesNotMatch(JSON.stringify(exitEntry), /secret-token-XYZ/);
});

test("mobile Gateway stays bound to the adopted daemon and its IPC endpoint", {
  skip: process.platform !== "linux",
}, async t => {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), "mobile-daemon-"));
  const worker = require("node:child_process").spawn(process.execPath, ["-e", "process.stdin.resume()"]);
  t.after(() => { worker.kill(); fs.rmSync(home, { recursive: true, force: true }); });
  const endpoint = path.join(home, "daemon-ipc-endpoint.json");
  const info = { path: path.join(home, "daemon.sock"), daemonBootId: "local", token: "fixture" };
  const publish = fields => fs.writeFileSync(endpoint, JSON.stringify({ ...info, ...fields }));
  publish({});
  let replace = false;
  const sup = createNexusSupervisor({
    rootDir: repoRoot, dataHome: home, nexusHome: home, writeStderr: null,
    resolveRuntime: () => ({ ok: true, bundleDir: home, binaryPath: process.execPath,
      manifest: { nexusVersion: repoVersionLock.nexusVersion }, versionLock: repoVersionLock }),
    probeIpc: async () => ({ ok: true, socketPath: info.path, daemonBootId: info.daemonBootId }),
    probeDaemonVersion: async () => ({ version: repoVersionLock.nexusVersion }),
    askGatewayStatus: async () => {
      if (replace) publish({ daemonBootId: "replacement" });
      return { result: { supervised: true, state: "healthy", pid: worker.pid } };
    },
  });
  t.after(() => sup.stop());
  await sup.start();
  const current = await sup.identifyGatewayPeer(worker.pid, false);
  assert.equal(current?.(), true);
  assert.equal(await sup.identifyGatewayPeer(process.pid, false), null);
  publish({ pid: worker.pid });
  assert.equal(current(), false);
  publish({});
  replace = true;
  assert.equal(await sup.identifyGatewayPeer(worker.pid, false), null);
});

test("Windows service warns once when Gateway storage is refused and keeps local chat available", async (t) => {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), "gateway-notice-"));
  t.after(() => fsp.rm(home, { recursive: true, force: true }));
  const ipc = { ok: true, daemonBootId: "boot", socketPath: "C:\\gateway.pipe" };
  await fsp.writeFile(path.join(home, "daemon-ipc-endpoint.json"),
    JSON.stringify({ daemonBootId: "boot", path: ipc.socketPath, token: "fixture" }));
  const warnings = [];
  const sup = createNexusSupervisor({
    nexusHome: home, platform: "win32", env: {}, healthIntervalMs: 60_000,
    gatewayNoticeMs: 25, writeStderr: null,
    resolveRuntime: () => ({ ok: true, bundleDir: home, binaryPath: process.execPath }),
    windowsServiceController: { installOrUpdate: async () => ({ ok: true, probe: ipc }) },
    probeIpc: async () => ipc,
    askGatewayStatus: async () => ({ result: {
      supervised: true, state: "degraded", lastError: "Nexus refused Gateway access to plugin storage",
    } }),
    onGatewayUnavailable: reason => warnings.push(reason),
  });
  t.after(() => sup.stop());
  await sup.start();
  await sup.checkHealth();
  assert.deepEqual(warnings, []);
  await new Promise(resolve => setTimeout(resolve, 40));
  await sup.checkHealth();
  await sup.checkHealth();
  assert.deepEqual(warnings, ["storage_refused"]);
  assert.equal(sup.getStatus().state, "healthy");
});

test("supervisor: older npm-managed service checks registry before recommending npm latest and points to bundled runtime when behind or unreachable", async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "older-npm-guidance-"));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const home = path.join(root, "home");
  const nexusHome = path.join(home, ".nexus");
  const unitDir = path.join(home, ".config", "systemd", "user");
  await fsp.mkdir(unitDir, { recursive: true });
  await fsp.writeFile(path.join(unitDir, "nexus-daemon.service"), "[Unit]\nDescription=Nexus\n");

  // Fake older npm-managed Nexus binary tree (required by npmManaged check).
  const npmRoot = path.join(root, "prefix", "lib", "node_modules", "@egregore", "nexus");
  const npmExe = path.join(npmRoot, "node_modules", "@egregore", "nexus-cli", "native", "linux-x64", "nexus");
  await fsp.mkdir(path.dirname(npmExe), { recursive: true });
  await fsp.writeFile(path.join(npmRoot, "package.json"), JSON.stringify({ name: "@egregore/nexus", version: "0.3.7" }));
  await fsp.writeFile(npmExe, "");

  // Fake permanent Lens bundled Nexus runtime whose path contains spaces.
  const bundleDir = path.join(root, "Egregore Lens", "resources", "nexus");
  const bundledBin = path.join(bundleDir, "bin", "nexus");
  const bundledGateway = path.join(bundleDir, "gateway", "scripts", "nexus-gateway.mjs");
  const bundledNodeDir = path.join(bundleDir, "node-runtime");
  await fsp.mkdir(path.dirname(bundledBin), { recursive: true });
  await fsp.mkdir(path.dirname(bundledGateway), { recursive: true });
  await fsp.mkdir(bundledNodeDir, { recursive: true });
  await fsp.writeFile(bundledBin, "");
  await fsp.writeFile(bundledGateway, "");

  // Stand-in npm registry serving /@egregore%2Fnexus/latest.
  let registryMode = "behind";
  const server = http.createServer((req, res) => {
    if (req.url === "/@egregore%2Fnexus/latest") {
      if (registryMode === "behind") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ name: "@egregore/nexus", version: "0.3.7" }));
        return;
      }
      if (registryMode === "compatible") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ name: "@egregore/nexus", version: "0.3.10" }));
        return;
      }
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unavailable" }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(() => resolve())));
  const registryUrl = `http://127.0.0.1:${server.address().port}`;

  let spawned = 0;
  const makeSup = (extraEnv = {}) => createNexusSupervisor({
    nexusHome,
    platform: "linux",
    env: { HOME: home, PATH: "/usr/bin:/bin", ...extraEnv },
    npmRegistryUrl: registryUrl,
    npmRegistryTimeoutMs: 1500,
    readProcessExePath: () => npmExe,
    healthIntervalMs: 60_000,
    resolveRuntime: () => ({
      ok: true,
      bundleDir,
      binaryPath: bundledBin,
      versionLock: { nexusVersion: "0.3.10", lensVersion: "0.1.21" },
      manifest: { nexusVersion: "0.3.10", lensVersion: "0.1.21" },
    }),
    probeIpc: async () => ({ ok: true, daemonBootId: "old-npm-boot", pid: 4242, socketPath: "/tmp/old.sock" }),
    probeHttp: async () => ({ ok: false, reason: "gateway_not_ours" }),
    probeDaemonVersion: async () => ({ version: "0.3.7", pid: 4242 }),
    spawn: () => {
      spawned += 1;
      return makeFakeChild(9999);
    },
  });

  // 1. Registry behind (0.3.7 < 0.3.10): never suggest @egregore/nexus@latest; quote spaces in bundled switch command.
  const behindSup = makeSup();
  t.after(() => behindSup.stop());
  const behindSnap = await behindSup.start();
  assert.equal(behindSnap.state, "older_daemon");
  assert.equal(behindSnap.olderDaemon.npmManaged, true);
  assert.equal(behindSnap.olderDaemon.npmUpdateAvailable, false);
  assert.equal(behindSnap.olderDaemon.npmLatestVersion, "0.3.7");
  assert.equal(behindSnap.olderDaemon.updateKind, "bundled");
  assert.equal(behindSnap.olderDaemon.updateCommand.includes("@egregore/nexus@latest"), false);
  assert.equal(
    behindSnap.olderDaemon.updateCommand,
    `'${bundledBin}' daemon install --binary '${bundledBin}' && NEXUS_GATEWAY_BIN='${bundledGateway}' PATH='${bundledNodeDir}':"$PATH" '${bundledBin}' gateway install`,
  );
  assert.match(behindSnap.olderDaemon.details, /PID: 4242/);
  assert.equal(spawned, 0);

  // 2. Registry unreachable / error: fail closed to bundled command.
  registryMode = "error";
  const errSup = makeSup();
  t.after(() => errSup.stop());
  const errSnap = await errSup.start();
  assert.equal(errSnap.olderDaemon.npmUpdateAvailable, false);
  assert.equal(errSnap.olderDaemon.npmLatestVersion, null);
  assert.equal(errSnap.olderDaemon.updateKind, "bundled");
  assert.equal(errSnap.olderDaemon.updateCommand.includes("@egregore/nexus@latest"), false);

  // 3. AppImage with registry behind: never emit ephemeral mount command.
  registryMode = "behind";
  const appImageSup = makeSup({ APPIMAGE: "/tmp/Egregore-Lens.AppImage" });
  t.after(() => appImageSup.stop());
  const appImageSnap = await appImageSup.start();
  assert.equal(appImageSnap.olderDaemon.npmUpdateAvailable, false);
  assert.equal(appImageSnap.olderDaemon.updateKind, "appimage");
  assert.equal(appImageSnap.olderDaemon.updateCommand, null);

  // 4. Registry compatible (0.3.10 >= 0.3.10): recommend npm install + nexus daemon install.
  registryMode = "compatible";
  const compatSup = makeSup();
  t.after(() => compatSup.stop());
  const compatSnap = await compatSup.start();
  assert.equal(compatSnap.state, "older_daemon");
  assert.equal(compatSnap.olderDaemon.npmManaged, true);
  assert.equal(compatSnap.olderDaemon.npmUpdateAvailable, true);
  assert.equal(compatSnap.olderDaemon.npmLatestVersion, "0.3.10");
  assert.equal(compatSnap.olderDaemon.updateKind, "npm");
  assert.equal(compatSnap.olderDaemon.updateCommand, "npm install -g @egregore/nexus@latest && nexus daemon install");
  assert.equal(spawned, 0);
});
