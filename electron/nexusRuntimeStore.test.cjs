"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  WINDOWS_TASK_NAME,
  createWindowsServiceController,
  expectedWindowsDaemonPipePath,
  isOwnedWindowsTaskXml,
  queryDaemonWorkingAgents,
  readCurrentState,
  resolveRuntimeRoot,
  stageVersionedRuntime,
  windowsServiceTaskXml,
  writeCurrentState,
} = require("./nexusRuntimeStore.cjs");
const net = require("node:net");
const { createNexusSupervisor, probeDaemonIpcEndpoint } = require("./nexusSupervisor.cjs");

function mockAbsentTaskLookup(bin, args, cb) {
  if (bin !== "powershell.exe" || !args.at(-1).includes("Schedule.Service")) return false;
  cb(null, "-2147024894", "");
  return true;
}

function makeTempDir(prefix = "lens-win-svc-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeBundle(rootDir, version, platform = "win32") {
  const dir = path.join(rootDir, `bundle-${version}`);
  const binDir = path.join(dir, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  const suffix = platform === "win32" ? ".exe" : "";
  fs.writeFileSync(path.join(binDir, `nexus${suffix}`), `nexus-${version}`);
  fs.writeFileSync(path.join(binDir, `nexus-tray${suffix}`), `tray-${version}`);
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ nexusVersion: version }));
  return dir;
}

test("resolveRuntimeRoot places Windows runtime outside Lens program dir", () => {
  const winRoot = resolveRuntimeRoot({
    platform: "win32",
    env: { LOCALAPPDATA: "C:\\Users\\operator\\AppData\\Local" },
  });
  assert.equal(winRoot.includes("Programs"), false);
  assert.match(winRoot.replaceAll("\\", "/"), /Egregore\/nexus\/runtime$/);
});

test("windowsServiceTaskXml targets nexus-tray.exe with LeastPrivilege, Hidden, and zero PowerShell/VBS", () => {
  const xml = windowsServiceTaskXml({
    launcherPath: "C:\\Users\\op\\AppData\\Local\\Egregore\\nexus\\runtime\\versions\\0.3.8\\bin\\nexus-tray.exe",
    nexusHome: "C:\\Users\\op\\.nexus",
    userId: "WORKSTATION\\op",
  });
  assert.match(xml, /<LogonTrigger>/);
  assert.match(xml, /<RunLevel>LeastPrivilege<\/RunLevel>/);
  assert.match(xml, /<Hidden>true<\/Hidden>/);
  assert.match(xml, /<DisallowStartIfOnBatteries>false<\/DisallowStartIfOnBatteries>/);
  assert.match(xml, /<StopIfGoingOnBatteries>false<\/StopIfGoingOnBatteries>/);
  assert.match(xml, /<ExecutionTimeLimit>PT0S<\/ExecutionTimeLimit>/);
  assert.match(xml, /<Interval>PT1M<\/Interval>/);
  assert.match(xml, /<Count>999<\/Count>/);
  assert.match(xml, /nexus-tray\.exe<\/Command>/);
  assert.match(xml, /--nexus-home &quot;C:\\Users\\op\\\.nexus&quot;/);
  assert.equal(/powershell|\.vbs|daemon-task\.ps1/i.test(xml), false);
});

test("isOwnedWindowsTaskXml matches Lens runtime/install tasks and refuses unrelated npm tasks", () => {
  const runtimeRoot = "C:\\Users\\op\\AppData\\Local\\Egregore\\nexus\\runtime";
  const installDir = "C:\\Users\\op\\AppData\\Local\\Programs\\Egregore Lens";
  const nexusHome = "C:\\Users\\op\\.nexus";

  const ownedNew = windowsServiceTaskXml({
    launcherPath: `${runtimeRoot}\\versions\\0.3.8\\bin\\nexus-tray.exe`,
    nexusHome,
  });
  assert.equal(isOwnedWindowsTaskXml(ownedNew, { runtimeRoot, installDir, nexusHome }), true);

  const foreignNpm = windowsServiceTaskXml({
    launcherPath: "C:\\Users\\op\\AppData\\Roaming\\npm\\nexus-tray.exe",
    nexusHome,
  });
  assert.equal(isOwnedWindowsTaskXml(foreignNpm, { runtimeRoot, installDir, nexusHome }), false);

  const legacyPsXml = `<Task><Actions><Exec><Command>powershell.exe</Command><Arguments>-File "${nexusHome}\\daemon-task.ps1"</Arguments></Exec></Actions></Task>`;
  assert.equal(
    isOwnedWindowsTaskXml(legacyPsXml, {
      runtimeRoot,
      installDir,
      nexusHome,
      readFileFn: () => `& '${installDir}\\resources\\nexus\\bin\\nexus.exe' daemon run`,
    }),
    true,
  );
  assert.equal(
    isOwnedWindowsTaskXml(legacyPsXml, {
      runtimeRoot,
      installDir,
      nexusHome,
      readFileFn: () => `& 'C:\\Users\\op\\AppData\\Roaming\\npm\\nexus.exe' daemon run`,
    }),
    false,
  );
});

test("Windows service controller installs versioned runtime, upgrades with pruning after healthy, and rolls back when new version is unhealthy", async () => {
  const tmp = makeTempDir();
  const runtimeRoot = path.join(tmp, "runtime");
  const nexusHome = path.join(tmp, "nexus-home");
  fs.mkdirSync(nexusHome, { recursive: true });
  // Leave a legacy 0.3.6 PowerShell wrapper to verify takeover cleans it up.
  fs.writeFileSync(path.join(nexusHome, "daemon-task.ps1"), "# legacy");

  const bundleA = makeFakeBundle(tmp, "0.3.8", "win32");
  const bundleB = makeFakeBundle(tmp, "0.3.9", "win32");
  const bundleBad = makeFakeBundle(tmp, "0.3.10-bad", "win32");

  let registeredTaskXml = "";
  let runningVersion = null;
  const unhealthyVersions = new Set(["0.3.10-bad"]);
  const commands = [];

  const ctrl = createWindowsServiceController({
    runtimeRoot,
    nexusHome,
    platform: "win32",
    env: { USERNAME: "op", USERDOMAIN: "BOX" },
    healthTimeoutMs: 60,
    healthPollMs: 10,
    sleepFn: async () => {},
    queryWorkingAgents: async () => ({ ok: true, workingAgents: [] }),
    execFileFn: (bin, args, _opts, cb) => {
      if (mockAbsentTaskLookup(bin, args, cb)) return;
      commands.push({ bin, args: [...args] });
      if (bin === "schtasks.exe" && args[0] === "/Query") {
        if (!registeredTaskXml) {
          cb(new Error("not found"), "", "ERROR: The system cannot find the file specified.");
          return;
        }
        cb(null, registeredTaskXml, "");
        return;
      }
      if (bin === "schtasks.exe" && args[0] === "/Create") {
        const xmlPath = args[args.indexOf("/XML") + 1];
        const buf = fs.readFileSync(xmlPath);
        assert.equal(buf[0], 0xff);
        assert.equal(buf[1], 0xfe);
        registeredTaskXml = buf.subarray(2).toString("utf16le");
        cb(null, "SUCCESS", "");
        return;
      }
      if (bin === "schtasks.exe" && args[0] === "/Run") {
        const m = registeredTaskXml.match(/versions[\\/]+([^\\/]+)[\\/]+bin[\\/]+nexus-tray\.exe/i);
        runningVersion = m ? m[1] : null;
        cb(null, "SUCCESS", "");
        return;
      }
      if (bin === "schtasks.exe" && args[0] === "/End") {
        runningVersion = null;
        cb(null, "SUCCESS", "");
        return;
      }
      cb(null, "", "");
    },
    probeHealth: async () => {
      if (!runningVersion || unhealthyVersions.has(runningVersion)) {
        return { ok: false, reason: "unhealthy" };
      }
      return { ok: true, bootId: `boot-${runningVersion}`, pid: 4242 };
    },
  });

  try {
    // 1. Fresh install takes over legacy daemon-task.ps1 and starts healthy
    const first = await ctrl.installOrUpdate({ sourceBundleDir: bundleA, version: "0.3.8" });
    assert.equal(first.ok, true);
    assert.equal(first.action, "installed");
    assert.equal(runningVersion, "0.3.8");
    assert.equal(fs.existsSync(path.join(nexusHome, "daemon-task.ps1")), false);
    assert.equal(readCurrentState(runtimeRoot).activeVersion, "0.3.8");

    // 2. Second start on same version connects without restarting
    const connect = await ctrl.installOrUpdate({ sourceBundleDir: bundleA, version: "0.3.8" });
    assert.equal(connect.ok, true);
    assert.equal(connect.action, "connected");

    // 3. Upgrade to healthy 0.3.9 swaps task, verifies healthy, and prunes 0.3.8
    const upgrade = await ctrl.installOrUpdate({ sourceBundleDir: bundleB, version: "0.3.9" });
    assert.equal(upgrade.ok, true);
    assert.equal(upgrade.action, "upgraded");
    assert.equal(runningVersion, "0.3.9");
    assert.equal(readCurrentState(runtimeRoot).activeVersion, "0.3.9");
    assert.equal(fs.existsSync(path.join(runtimeRoot, "versions", "0.3.8")), false);
    assert.equal(fs.existsSync(path.join(runtimeRoot, "versions", "0.3.9")), true);

    // 4. Upgrade to unhealthy 0.3.10-bad rolls back cleanly to healthy 0.3.9
    const rollback = await ctrl.installOrUpdate({ sourceBundleDir: bundleBad, version: "0.3.10-bad" });
    assert.equal(rollback.ok, false);
    assert.equal(rollback.rolledBack, true);
    assert.equal(rollback.rollbackHealthy, true);
    assert.equal(rollback.activeVersion, "0.3.9");
    assert.equal(runningVersion, "0.3.9");
    assert.equal(readCurrentState(runtimeRoot).activeVersion, "0.3.9");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("nexusSupervisor in Windows service mode allows restart, leaves service running on Lens close, and stops on explicit stopService", async () => {
  const tmp = makeTempDir("lens-svc-sup-");
  const nexusHome = path.join(tmp, "nexus-home");
  const bundleDir = makeFakeBundle(tmp, "0.3.8", "win32");
  let restarts = 0;
  let stops = 0;

  const fakeController = {
    async installOrUpdate({ version }) {
      return {
        ok: true,
        action: "installed",
        version,
        activeDir: bundleDir,
        binaryPath: path.join(bundleDir, "bin", "nexus.exe"),
        launcherPath: path.join(bundleDir, "bin", "nexus-tray.exe"),
        probe: { ok: true, bootId: "boot-svc-1", pid: 9001 },
      };
    },
    async restartService() {
      restarts += 1;
      return { ok: true, probe: { ok: true, bootId: `boot-svc-${restarts + 1}`, pid: 9002 } };
    },
    async stopService() {
      stops += 1;
      return { ok: true };
    },
  };

  const supervisor = createNexusSupervisor({
    rootDir: tmp,
    nexusHome,
    platform: "win32",
    healthIntervalMs: 60_000,
    writeStderr: () => {},
    resolveRuntime: () => ({
      ok: true,
      bundleDir,
      binaryPath: path.join(bundleDir, "bin", "nexus.exe"),
      manifest: { nexusVersion: "0.3.8" },
      versionLock: { nexusVersion: "0.3.8" },
    }),
    windowsServiceController: fakeController,
    probeIpc: async () => ({ ok: true, bootId: "boot-svc-1", pid: 9001 }),
  });

  try {
    const started = await supervisor.start();
    assert.equal(started.ownership, "service");
    assert.equal(started.state, "healthy");

    // Unlike adopted external units, Lens CAN restart the managed Windows service
    const restarted = await supervisor.restart({ reason: "user_click" });
    assert.equal(restarts, 1);
    assert.equal(restarted.state, "healthy");
    assert.equal(restarted.restartRefused, undefined);

    // Closing Lens (`stop()`) leaves the background service running
    const onClose = await supervisor.stop();
    assert.equal(onClose.serviceLeftRunning, true);
    assert.equal(stops, 0);

    // Explicit `stopService()` stops the Windows service
    const stopped = await supervisor.stopService();
    assert.equal(stopped.stoppedService, true);
    assert.equal(stops, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("nexusSupervisor in Windows service mode uses commit-qualified versions and stays healthy when Gateway is degraded", async () => {
  const tmp = makeTempDir("lens-svc-gw-degraded-");
  try {
    const bundleDir = path.join(tmp, "bundle");
    makeFakeBundle(bundleDir, "0.3.8", "win32");
    const nexusHome = path.join(tmp, ".nexus");
    fs.mkdirSync(nexusHome, { recursive: true });

    let capturedVersion = null;
    let currentPid = 4100;
    const supervisor = createNexusSupervisor({
      platform: "win32",
      env: { ...process.env, NEXUS_HOME: nexusHome },
      nexusHome,
      rootDir: tmp,
      resourcesPath: tmp,
      healthIntervalMs: 60_000,
      resolveRuntime: () => ({
        ok: true,
        bundleDir,
        manifest: {
          nexusVersion: "0.3.8",
          sourceCommit: "16e05af1c1234567890abcdef",
        },
        versionLock: { nexusVersion: "0.3.8" },
      }),
      windowsServiceController: {
        installOrUpdate: async ({ version }) => {
          capturedVersion = version;
          return {
            ok: true,
            action: "installed",
            version,
            activeDir: path.join(tmp, "runtime", "versions", version),
            binaryPath: path.join(tmp, "runtime", "versions", version, "bin", "nexus.exe"),
            launcherPath: path.join(tmp, "runtime", "versions", version, "bin", "nexus-tray.exe"),
            probe: { ok: true, pid: currentPid, daemonBootId: "boot-gw-1" },
          };
        },
        restartService: async () => ({ ok: true, probe: { ok: true, pid: currentPid, daemonBootId: "boot-gw-1" } }),
        stopService: async () => ({ ok: true }),
      },
      probeIpc: async () => ({ ok: true, pid: currentPid, daemonBootId: "boot-gw-2" }),
      probeHttp: async () => ({ ok: false, reason: "gateway_crashed" }),
    });

    const started = await supervisor.start();
    assert.equal(started.state, "healthy");
    assert.equal(capturedVersion, "0.3.8-16e05af1c123");

    // Simulate nexus.exe force-killed and restarted with a new PID while Gateway is still degraded
    currentPid = 4999;
    const checked = await supervisor.checkHealth();
    assert.equal(checked.state, "healthy");
    assert.equal(checked.pid, 4999);
    assert.equal(checked.lastHealth.gatewayDegraded, true);
    await supervisor.stop();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("stageVersionedRuntime rejects invalid version tokens", () => {
  const tmp = makeTempDir("lens-stage-bad-");
  try {
    assert.throws(
      () => stageVersionedRuntime({ runtimeRoot: tmp, sourceBundleDir: tmp, version: "../escape" }),
      /Invalid Nexus runtime version/,
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Windows service falls back to launching nexus-tray directly when Task Scheduler denies /Create", async () => {
  const tmp = makeTempDir("lens-svc-denied-");
  const runtimeRoot = path.join(tmp, "runtime");
  const nexusHome = path.join(tmp, "nexus-home");
  const bundleA = makeFakeBundle(tmp, "0.3.8", "win32");
  let spawnedTray = null;
  let unrefCalled = false;

  const ctrl = createWindowsServiceController({
    runtimeRoot,
    nexusHome,
    platform: "win32",
    healthTimeoutMs: 500,
    healthPollMs: 10,
    execFileFn: (file, args, _opts, cb) => {
      if (mockAbsentTaskLookup(file, args, cb)) return;
      if (file === "schtasks.exe" && args[0] === "/Create") {
        cb(new Error("ERROR: Access is denied."), "", "ERROR: Access is denied.");
        return;
      }
      if (file === "schtasks.exe" && args[0] === "/Query") {
        cb(new Error("not found"), "", "ERROR: The system cannot find the file specified.");
        return;
      }
      cb(null, "", "");
    },
    spawnFn: (exe, args, opts) => {
      spawnedTray = { exe, args, opts };
      return {
        unref() {
          unrefCalled = true;
        },
      };
    },
    probeHealth: async () =>
      spawnedTray ? { ok: true, bootId: "boot-direct-1", pid: 7777 } : { ok: false },
  });

  try {
    const res = await ctrl.installOrUpdate({ sourceBundleDir: bundleA, version: "0.3.8" });
    assert.equal(res.ok, true);
    assert.equal(res.action, "started_without_task");
    assert.equal(res.autostartRegistered, false);
    assert.match(res.autostartWarning, /logon task/i);
    assert.ok(spawnedTray, "must spawn nexus-tray directly when Task Scheduler denies /Create");
    assert.equal(spawnedTray.opts.detached, true);
    assert.equal(spawnedTray.opts.windowsHide, true);
    assert.equal(unrefCalled, true);
    assert.equal(readCurrentState(runtimeRoot).autostartRegistered, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Windows service refuses to /End or overwrite an unrelated same-name EgregoreNexusDaemon task", async () => {
  const tmp = makeTempDir("lens-svc-foreign-");
  const runtimeRoot = path.join(tmp, "runtime");
  const nexusHome = path.join(tmp, "nexus-home");
  const bundleA = makeFakeBundle(tmp, "0.3.8", "win32");
  const schtasksCalls = [];
  const foreignXml = `<?xml version="1.0" encoding="UTF-16"?>
<Task><Actions><Exec><Command>C:\\Users\\operator\\AppData\\Roaming\\npm\\nexus.cmd</Command><Arguments>daemon run</Arguments></Exec></Actions></Task>`;

  const ctrl = createWindowsServiceController({
    runtimeRoot,
    nexusHome,
    installDir: "C:\\Users\\operator\\AppData\\Local\\Programs\\Egregore Lens",
    platform: "win32",
    healthTimeoutMs: 200,
    healthPollMs: 10,
    execFileFn: (file, args, _opts, cb) => {
      if (file === "schtasks.exe") {
        schtasksCalls.push(args[0]);
        if (args[0] === "/Query") {
          cb(null, foreignXml, "");
          return;
        }
      }
      cb(null, "", "");
    },
    probeHealth: async () => ({ ok: false }),
  });

  try {
    const res = await ctrl.installOrUpdate({ sourceBundleDir: bundleA, version: "0.3.8" });
    assert.equal(res.ok, false);
    assert.equal(res.foreignTaskDetected, true);
    assert.equal(res.reason, "foreign_task_exists");
    assert.deepEqual(schtasksCalls, ["/Query"]);
    assert.equal(readCurrentState(runtimeRoot), null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Windows service upgrade refuses to commit or prune when stop fails and old IPC identity stays alive", async () => {
  const tmp = makeTempDir("lens-svc-stale-ipc-");
  const runtimeRoot = path.join(tmp, "runtime");
  const nexusHome = path.join(tmp, "nexus-home");
  const bundleA = makeFakeBundle(tmp, "0.3.8", "win32");
  const bundleB = makeFakeBundle(tmp, "0.3.9", "win32");
  let taskXml = "";
  let currentBootId = "boot-0.3.8";
  let currentPid = 4242;
  let running = false;
  let refuseStops = false;

  const ctrl = createWindowsServiceController({
    runtimeRoot,
    nexusHome,
    platform: "win32",
    healthTimeoutMs: 120,
    healthPollMs: 10,
    queryWorkingAgents: async () => ({ ok: true, workingAgents: [] }),
    execFileFn: (file, args, _opts, cb) => {
      if (mockAbsentTaskLookup(file, args, cb)) return;
      if (file === "schtasks.exe" && args[0] === "/Query") {
        if (!taskXml) {
          cb(new Error("not found"), "", "ERROR: The system cannot find the file specified.");
          return;
        }
        cb(null, taskXml, "");
        return;
      }
      if (file === "schtasks.exe" && args[0] === "/Create") {
        const xmlPath = args[args.indexOf("/XML") + 1];
        taskXml = fs.readFileSync(xmlPath).toString("utf16le").replace(/^\uFEFF/, "");
        cb(null, "SUCCESS", "");
        return;
      }
      if (file === "schtasks.exe" && args[0] === "/Run") {
        running = true;
        cb(null, "SUCCESS", "");
        return;
      }
      if (refuseStops && (args.includes("--stop") || args.includes("stop") || args[0] === "/End")) {
        cb(new Error("stop denied"), "", "stop denied");
        return;
      }
      cb(null, "", "");
    },
    probeHealth: async () =>
      running ? { ok: true, daemonBootId: currentBootId, pid: currentPid } : { ok: false },
  });

  try {
    const first = await ctrl.installOrUpdate({ sourceBundleDir: bundleA, version: "0.3.8" });
    assert.equal(first.ok, true);
    assert.equal(readCurrentState(runtimeRoot).activeVersion, "0.3.8");

    // Upgrade to 0.3.9 while every stop fails and the old 0.3.8 daemon stays answering on IPC
    refuseStops = true;
    const upgrade = await ctrl.installOrUpdate({ sourceBundleDir: bundleB, version: "0.3.9" });
    assert.equal(upgrade.ok, false);
    assert.equal(upgrade.rolledBack, true);
    assert.equal(upgrade.reason, "replacement_not_verified_rolled_back");
    // Must NOT commit 0.3.9 or prune 0.3.8 while old 0.3.8 daemon is still running
    assert.equal(readCurrentState(runtimeRoot).activeVersion, "0.3.8");
    assert.equal(fs.existsSync(path.join(runtimeRoot, "versions", "0.3.8")), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Windows service surfaces autostartWarning when schtasks /Run is denied and falls back to detached tray", async () => {
  const tmp = makeTempDir("lens-svc-run-denied-");
  const runtimeRoot = path.join(tmp, "runtime");
  const nexusHome = path.join(tmp, "nexus-home");
  const bundleA = makeFakeBundle(tmp, "0.3.8", "win32");
  let taskXml = "";
  let spawnedTray = null;

  const ctrl = createWindowsServiceController({
    runtimeRoot,
    nexusHome,
    platform: "win32",
    healthTimeoutMs: 300,
    healthPollMs: 10,
    execFileFn: (file, args, _opts, cb) => {
      if (mockAbsentTaskLookup(file, args, cb)) return;
      if (file === "schtasks.exe" && args[0] === "/Query") {
        if (!taskXml) {
          cb(new Error("not found"), "", "ERROR: The system cannot find the file specified.");
          return;
        }
        cb(null, taskXml, "");
        return;
      }
      if (file === "schtasks.exe" && args[0] === "/Create") {
        const xmlPath = args[args.indexOf("/XML") + 1];
        taskXml = fs.readFileSync(xmlPath).toString("utf16le").replace(/^\uFEFF/, "");
        cb(null, "SUCCESS", "");
        return;
      }
      if (file === "schtasks.exe" && args[0] === "/Run") {
        cb(new Error("ERROR: Access is denied."), "", "ERROR: Access is denied.");
        return;
      }
      cb(null, "", "");
    },
    spawnFn: (exe, args, opts) => {
      spawnedTray = { exe, args, opts };
      return { unref() {} };
    },
    probeHealth: async () =>
      spawnedTray ? { ok: true, daemonBootId: "boot-run-fallback", pid: 8888 } : { ok: false },
  });

  try {
    const res = await ctrl.installOrUpdate({ sourceBundleDir: bundleA, version: "0.3.8" });
    assert.equal(res.ok, true);
    assert.equal(res.action, "started_without_task");
    assert.equal(res.autostartRegistered, false);
    assert.match(res.autostartWarning, /scheduled task/i);
    assert.ok(spawnedTray);
    const saved = readCurrentState(runtimeRoot);
    assert.equal(saved.autostartRegistered, false);
    assert.match(saved.autostartWarning, /scheduled task/i);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Windows task lookup distinguishes missing tasks and paths from denied or unavailable service", async () => {
  for (const [result, missing] of [
    ["-2147024894", true], // file not found
    ["-2147024893", true], // path not found
    ["-2147024891", false], // access denied
    ["-2147023174", false], // RPC server unavailable
    ["", false], // task exists but XML could not be read
  ]) {
    const ctrl = createWindowsServiceController({
      platform: "win32",
      execFileFn: (file, args, opts, cb) => {
        if (file === "schtasks.exe") return cb(new Error("Fehler"), "", "Fehler");
        cb(null, result + "\r\n", "");
      },
    });
    const info = await ctrl.queryTaskXml();
    assert.equal(info.confirmedMissing, missing, result);
    assert.equal(info.queryError === null, missing, result);
  }
});

test("Windows service refuses /Create and /Run when schtasks /Query returns Access is denied", async () => {
  const tmp = makeTempDir("lens-svc-query-denied-");
  const runtimeRoot = path.join(tmp, "runtime");
  const nexusHome = path.join(tmp, "nexus-home");
  const bundleA = makeFakeBundle(tmp, "0.3.8", "win32");
  const schtasksCalls = [];

  const ctrl = createWindowsServiceController({
    runtimeRoot,
    nexusHome,
    platform: "win32",
    healthTimeoutMs: 200,
    healthPollMs: 10,
    execFileFn: (file, args, _opts, cb) => {
      if (file === "schtasks.exe") {
        schtasksCalls.push(args[0]);
        if (args[0] === "/Query") {
          cb(new Error("ERROR: Access is denied."), "", "ERROR: Access is denied.");
          return;
        }
      }
      cb(null, "", "");
    },
    probeHealth: async () => ({ ok: false }),
  });

  try {
    const res = await ctrl.installOrUpdate({ sourceBundleDir: bundleA, version: "0.3.8" });
    assert.equal(res.ok, false);
    assert.equal(res.taskQueryUnverified, true);
    assert.equal(res.reason, "task_query_unverified");
    assert.deepEqual(schtasksCalls, ["/Query"]);
    assert.equal(readCurrentState(runtimeRoot), null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Windows service rollback restores scheduled task to A when /Create B succeeds, /Run is denied, and fallback B is unhealthy", async () => {
  const tmp = makeTempDir("lens-svc-run-denied-rollback-");
  const runtimeRoot = path.join(tmp, "runtime");
  const nexusHome = path.join(tmp, "nexus-home");
  const bundleA = makeFakeBundle(tmp, "0.3.8", "win32");
  const bundleB = makeFakeBundle(tmp, "0.3.9-bad", "win32");
  let registeredTaskXml = "";
  let runningVersion = null;
  let denyRun = false;

  const ctrl = createWindowsServiceController({
    runtimeRoot,
    nexusHome,
    platform: "win32",
    env: { USERNAME: "op", USERDOMAIN: "BOX" },
    healthTimeoutMs: 120,
    healthPollMs: 10,
    sleepFn: async () => {},
    queryWorkingAgents: async () => ({ ok: true, workingAgents: [] }),
    execFileFn: (file, args, _opts, cb) => {
      if (mockAbsentTaskLookup(file, args, cb)) return;
      if (file === "schtasks.exe" && args[0] === "/Query") {
        if (!registeredTaskXml) {
          cb(new Error("not found"), "", "ERROR: The system cannot find the file specified.");
          return;
        }
        cb(null, registeredTaskXml, "");
        return;
      }
      if (file === "schtasks.exe" && args[0] === "/Create") {
        const xmlPath = args[args.indexOf("/XML") + 1];
        registeredTaskXml = fs.readFileSync(xmlPath).toString("utf16le").replace(/^\uFEFF/, "");
        cb(null, "SUCCESS", "");
        return;
      }
      if (file === "schtasks.exe" && args[0] === "/Run") {
        if (denyRun) {
          cb(new Error("ERROR: Access is denied."), "", "ERROR: Access is denied.");
          return;
        }
        const m = registeredTaskXml.match(/versions[\\/]+([^\\/]+)[\\/]+bin[\\/]+nexus-tray\.exe/i);
        runningVersion = m ? m[1] : null;
        cb(null, "SUCCESS", "");
        return;
      }
      if (file === "schtasks.exe" && args[0] === "/End") {
        runningVersion = null;
        cb(null, "SUCCESS", "");
        return;
      }
      cb(null, "", "");
    },
    spawnFn: (exe) => {
      const m = String(exe).match(/versions[\\/]+([^\\/]+)[\\/]+bin[\\/]+nexus-tray\.exe/i);
      const ver = m ? m[1] : null;
      runningVersion = ver === "0.3.9-bad" ? null : ver;
      return { unref() {} };
    },
    probeHealth: async () =>
      runningVersion ? { ok: true, daemonBootId: `boot-${runningVersion}`, pid: 5151 } : { ok: false },
  });

  try {
    const first = await ctrl.installOrUpdate({ sourceBundleDir: bundleA, version: "0.3.8" });
    assert.equal(first.ok, true);
    assert.match(registeredTaskXml, /0\.3\.8/);

    denyRun = true;
    const rollback = await ctrl.installOrUpdate({ sourceBundleDir: bundleB, version: "0.3.9-bad" });
    assert.equal(rollback.ok, false);
    assert.equal(rollback.rolledBack, true);
    assert.equal(rollback.rollbackHealthy, true);
    assert.equal(rollback.activeVersion, "0.3.8");
    assert.equal(runningVersion, "0.3.8");
    assert.match(registeredTaskXml, /0\.3\.8/, "scheduled task must be restored back to version A");
    assert.doesNotMatch(registeredTaskXml, /0\.3\.9-bad/, "broken version B must not remain in scheduled task");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Windows service upgrade refuses to commit or prune when prior healthy daemon lacks identity fields and survives failed stop", async () => {
  const tmp = makeTempDir("lens-svc-idless-survive-");
  const runtimeRoot = path.join(tmp, "runtime");
  const nexusHome = path.join(tmp, "nexus-home");
  const bundleA = makeFakeBundle(tmp, "0.3.8", "win32");
  const bundleB = makeFakeBundle(tmp, "0.3.9", "win32");
  let registeredTaskXml = "";
  let running = false;
  let refuseStops = false;

  const ctrl = createWindowsServiceController({
    runtimeRoot,
    nexusHome,
    platform: "win32",
    healthTimeoutMs: 120,
    healthPollMs: 10,
    sleepFn: async () => {},
    queryWorkingAgents: async () => ({ ok: true, workingAgents: [] }),
    execFileFn: (file, args, _opts, cb) => {
      if (mockAbsentTaskLookup(file, args, cb)) return;
      if (file === "schtasks.exe" && args[0] === "/Query") {
        if (!registeredTaskXml) {
          cb(new Error("not found"), "", "ERROR: The system cannot find the file specified.");
          return;
        }
        cb(null, registeredTaskXml, "");
        return;
      }
      if (file === "schtasks.exe" && args[0] === "/Create") {
        const xmlPath = args[args.indexOf("/XML") + 1];
        registeredTaskXml = fs.readFileSync(xmlPath).toString("utf16le").replace(/^\uFEFF/, "");
        cb(null, "SUCCESS", "");
        return;
      }
      if (file === "schtasks.exe" && args[0] === "/Run") {
        running = true;
        cb(null, "SUCCESS", "");
        return;
      }
      if (refuseStops && (args.includes("--stop") || args.includes("stop") || args[0] === "/End")) {
        cb(new Error("stop denied"), "", "stop denied");
        return;
      }
      cb(null, "", "");
    },
    probeHealth: async () => (running ? { ok: true } : { ok: false }),
  });

  try {
    const first = await ctrl.installOrUpdate({ sourceBundleDir: bundleA, version: "0.3.8" });
    assert.equal(first.ok, true);
    assert.equal(readCurrentState(runtimeRoot).activeVersion, "0.3.8");

    refuseStops = true;
    const upgrade = await ctrl.installOrUpdate({ sourceBundleDir: bundleB, version: "0.3.9" });
    assert.equal(upgrade.ok, false);
    assert.equal(upgrade.rolledBack, true);
    assert.equal(upgrade.reason, "replacement_not_verified_rolled_back");
    assert.equal(readCurrentState(runtimeRoot).activeVersion, "0.3.8");
    assert.equal(fs.existsSync(path.join(runtimeRoot, "versions", "0.3.8")), true);
    assert.match(registeredTaskXml, /0\.3\.8/, "scheduled task must roll back to A when replacement is unverified");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Windows service rollback launches A directly with stale autostart warning when restoring task from broken B is denied", async () => {
  const tmp = makeTempDir("lens-svc-rollback-create-denied-");
  const runtimeRoot = path.join(tmp, "runtime");
  const nexusHome = path.join(tmp, "nexus-home");
  const bundleA = makeFakeBundle(tmp, "0.3.8", "win32");
  const bundleB = makeFakeBundle(tmp, "0.3.9-bad", "win32");
  let registeredTaskXml = "";
  let runningVersion = null;
  let createCalls = 0;
  let runCallsAfterCreateB = 0;
  let spawnedExes = [];

  const ctrl = createWindowsServiceController({
    runtimeRoot,
    nexusHome,
    platform: "win32",
    env: { USERNAME: "op", USERDOMAIN: "BOX" },
    healthTimeoutMs: 120,
    healthPollMs: 10,
    sleepFn: async () => {},
    queryWorkingAgents: async () => ({ ok: true, workingAgents: [] }),
    execFileFn: (file, args, _opts, cb) => {
      if (mockAbsentTaskLookup(file, args, cb)) return;
      if (file === "schtasks.exe" && args[0] === "/Query") {
        if (!registeredTaskXml) {
          cb(new Error("not found"), "", "ERROR: The system cannot find the file specified.");
          return;
        }
        cb(null, registeredTaskXml, "");
        return;
      }
      if (file === "schtasks.exe" && args[0] === "/Create") {
        createCalls += 1;
        // 1st /Create: A succeeds. 2nd /Create: B succeeds. 3rd /Create (rollback to A): denied!
        if (createCalls === 3) {
          cb(new Error("ERROR: Access is denied."), "", "ERROR: Access is denied.");
          return;
        }
        const xmlPath = args[args.indexOf("/XML") + 1];
        registeredTaskXml = fs.readFileSync(xmlPath).toString("utf16le").replace(/^\uFEFF/, "");
        cb(null, "SUCCESS", "");
        return;
      }
      if (file === "schtasks.exe" && args[0] === "/Run") {
        if (createCalls >= 2) runCallsAfterCreateB += 1;
        const m = registeredTaskXml.match(/versions[\\/]+([^\\/]+)[\\/]+bin[\\/]+nexus-tray\.exe/i);
        runningVersion = m ? m[1] : null;
        cb(null, "SUCCESS", "");
        return;
      }
      if (file === "schtasks.exe" && args[0] === "/End") {
        runningVersion = null;
        cb(null, "SUCCESS", "");
        return;
      }
      cb(null, "", "");
    },
    spawnFn: (exe) => {
      spawnedExes.push(String(exe));
      const m = String(exe).match(/versions[\\/]+([^\\/]+)[\\/]+bin[\\/]+nexus-tray\.exe/i);
      runningVersion = m ? m[1] : null;
      return { unref() {} };
    },
    probeHealth: async () => {
      if (!runningVersion || runningVersion === "0.3.9-bad") {
        return { ok: false, reason: "unhealthy" };
      }
      return { ok: true, daemonBootId: `boot-${runningVersion}`, pid: 6161 };
    },
  });

  try {
    const first = await ctrl.installOrUpdate({ sourceBundleDir: bundleA, version: "0.3.8" });
    assert.equal(first.ok, true);
    assert.equal(runningVersion, "0.3.8");

    const rollback = await ctrl.installOrUpdate({ sourceBundleDir: bundleB, version: "0.3.9-bad" });
    assert.equal(rollback.ok, false);
    assert.equal(rollback.rolledBack, true);
    assert.equal(rollback.rollbackHealthy, true);
    assert.equal(rollback.taskRestoreFailed, true);
    assert.equal(rollback.autostartRegistered, false);
    assert.match(rollback.autostartWarning, /restoring the logon task/i);
    assert.equal(rollback.activeVersion, "0.3.8");
    assert.equal(runningVersion, "0.3.8");
    // Only the initial /Run for B occurred; rollback must NOT call /Run against the stale B task
    assert.equal(runCallsAfterCreateB, 1);
    assert.equal(spawnedExes.length, 1);
    assert.match(spawnedExes[0], /0\.3\.8/);
    const saved = readCurrentState(runtimeRoot);
    assert.equal(saved.activeVersion, "0.3.8");
    assert.equal(saved.autostartRegistered, false);
    assert.match(saved.autostartWarning, /restoring the logon task/i);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Windows bundled service upgrades running 0.3.7 child of old Lens cleanly and asks before interrupting active turns", async () => {
  const tmp = makeTempDir("lens-svc-old-child-");
  const runtimeRoot = path.join(tmp, "runtime");
  const nexusHome = path.join(tmp, "nexus-home");
  fs.mkdirSync(nexusHome, { recursive: true });
  const bundleNew = makeFakeBundle(tmp, "0.3.8", "win32");

  let registeredTaskXml = "";
  let runningVersion = "0.3.7";
  let runningBootId = "boot-0.3.7-child";
  let runningPid = 3700;
  let workingAgents = [{ agentId: "a_1", name: "builder", currentWork: "running build" }];
  let confirmCalls = [];
  let allowConfirm = false;
  const commandLog = [];

  const supervisor = createNexusSupervisor({
    rootDir: tmp,
    nexusHome,
    windowsRuntimeRoot: runtimeRoot,
    platform: "win32",
    env: { USERNAME: "op", USERDOMAIN: "BOX", NEXUS_HOME: nexusHome },
    healthIntervalMs: 60_000,
    startupTimeoutMs: 250,
    startupPollMs: 10,
    writeStderr: () => {},
    resolveRuntime: () => ({
      ok: true,
      bundleDir: bundleNew,
      binaryPath: path.join(bundleNew, "bin", "nexus.exe"),
      manifest: { nexusVersion: "0.3.8" },
      versionLock: { nexusVersion: "0.3.8" },
    }),
    probeIpc: async () =>
      runningVersion
        ? { ok: true, daemonBootId: runningBootId, pid: runningPid, nexusHome }
        : { ok: false, reason: "ipc_down" },
    probeDaemonVersion: async () => ({ version: runningVersion, pid: runningPid }),
    queryWorkingAgents: async () => ({ ok: true, workingAgents }),
    confirmUpgradeWithActiveAgents: async (info) => {
      confirmCalls.push(info);
      return allowConfirm;
    },
    execFile: (bin, args, _opts, cb) => {
      if (mockAbsentTaskLookup(bin, args, cb)) return;
      commandLog.push({ bin, args: [...args] });
      if (bin === "schtasks.exe" && args[0] === "/Query") {
        if (!registeredTaskXml) {
          cb(new Error("not found"), "", "ERROR: The system cannot find the file specified.");
          return;
        }
        cb(null, registeredTaskXml, "");
        return;
      }
      if (bin === "schtasks.exe" && args[0] === "/Create") {
        const xmlPath = args[args.indexOf("/XML") + 1];
        registeredTaskXml = fs.readFileSync(xmlPath).toString("utf16le").replace(/^\uFEFF/, "");
        cb(null, "SUCCESS", "");
        return;
      }
      if (bin === "schtasks.exe" && args[0] === "/Run") {
        runningVersion = "0.3.8";
        runningBootId = "boot-0.3.8-service";
        runningPid = 3800;
        cb(null, "SUCCESS", "");
        return;
      }
      if (args[0] === "daemon" && args[1] === "stop") {
        runningVersion = null;
        runningBootId = null;
        runningPid = null;
        cb(null, "stopped", "");
        return;
      }
      cb(null, "", "");
    },
  });

  try {
    // 1. Opening Lens while 0.3.7 child has a working agent must NOT enter older_daemon and must NOT stop without confirmation.
    const deferred = await supervisor.start();
    assert.notEqual(deferred.state, "older_daemon");
    assert.equal(deferred.state, "healthy");
    assert.equal(deferred.ownership, "service");
    assert.equal(deferred.upgradeDeferred, true);
    assert.equal(confirmCalls.length, 1);
    assert.equal(confirmCalls[0].workingAgents.length, 1);
    assert.equal(runningVersion, "0.3.7");
    assert.equal(commandLog.some((c) => c.args[0] === "daemon" && c.args[1] === "stop"), false);
    assert.equal(commandLog.some((c) => c.bin === "schtasks.exe" && c.args[0] === "/Create"), false);

    // 2. Once the agent finishes (or operator confirms), restart applies the deferred upgrade orderly via `daemon stop`.
    workingAgents = [];
    const upgraded = await supervisor.restart({ reason: "operator_upgrade" });
    assert.equal(upgraded.state, "healthy");
    assert.equal(upgraded.upgradeDeferred, false);
    assert.equal(runningVersion, "0.3.8");
    assert.equal(upgraded.daemonBootId, "boot-0.3.8-service");
    assert.equal(commandLog.some((c) => c.args[0] === "daemon" && c.args[1] === "stop"), true);
    assert.equal(readCurrentState(runtimeRoot).activeVersion, "0.3.8");
    await supervisor.stop();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Windows bundled service upgrades running 0.3.7 from legacy EgregoreNexusDaemon PowerShell task cleanly", async () => {
  const tmp = makeTempDir("lens-svc-old-task-");
  const runtimeRoot = path.join(tmp, "runtime");
  const installDir = path.join(tmp, "Programs", "Egregore Lens");
  const bundleNew = path.join(installDir, "resources", "nexus");
  fs.mkdirSync(path.join(bundleNew, "bin"), { recursive: true });
  fs.writeFileSync(path.join(bundleNew, "bin", "nexus.exe"), "nexus-0.3.8");
  fs.writeFileSync(path.join(bundleNew, "bin", "nexus-tray.exe"), "tray-0.3.8");
  fs.writeFileSync(path.join(bundleNew, "manifest.json"), JSON.stringify({ nexusVersion: "0.3.8" }));

  const nexusHome = path.join(tmp, "nexus-home");
  fs.mkdirSync(nexusHome, { recursive: true });
  const legacyScriptPath = path.join(nexusHome, "daemon-task.ps1");
  fs.writeFileSync(
    legacyScriptPath,
    `$env:NEXUS_HOME = '${nexusHome}'\n& '${installDir}\\resources\\nexus\\bin\\nexus.exe' daemon run\n`,
  );

  let registeredTaskXml = `<Task><Principals><Principal><UserId>BOX\\op</UserId></Principal></Principals><Actions><Exec><Command>powershell.exe</Command><Arguments>-File "${legacyScriptPath}"</Arguments></Exec></Actions></Task>`;
  let runningVersion = "0.3.7";
  let runningBootId = "boot-0.3.7-task";
  const events = [];

  const ctrl = createWindowsServiceController({
    runtimeRoot,
    nexusHome,
    installDir,
    platform: "win32",
    env: { USERNAME: "op", USERDOMAIN: "BOX", NEXUS_HOME: nexusHome },
    healthTimeoutMs: 250,
    healthPollMs: 10,
    sleepFn: async () => {},
    queryWorkingAgents: async () => ({ ok: true, workingAgents: [] }),
    execFileFn: (bin, args, _opts, cb) => {
      if (bin === "schtasks.exe" && args[0] === "/Query") {
        cb(null, registeredTaskXml, "");
        return;
      }
      if (args[0] === "daemon" && args[1] === "stop") {
        events.push("daemon_stop");
        runningVersion = null;
        runningBootId = null;
        cb(null, "stopped", "");
        return;
      }
      if (bin === "schtasks.exe" && args[0] === "/End") {
        events.push("schtasks_end");
        cb(null, "SUCCESS", "");
        return;
      }
      if (bin === "schtasks.exe" && args[0] === "/Create") {
        events.push("schtasks_create");
        const xmlPath = args[args.indexOf("/XML") + 1];
        registeredTaskXml = fs.readFileSync(xmlPath).toString("utf16le").replace(/^\uFEFF/, "");
        cb(null, "SUCCESS", "");
        return;
      }
      if (bin === "schtasks.exe" && args[0] === "/Run") {
        events.push("schtasks_run");
        runningVersion = "0.3.8";
        runningBootId = "boot-0.3.8-new";
        cb(null, "SUCCESS", "");
        return;
      }
      cb(null, "", "");
    },
    probeHealth: async () =>
      runningVersion ? { ok: true, daemonBootId: runningBootId, pid: 3801, nexusHome } : { ok: false },
  });

  try {
    const res = await ctrl.installOrUpdate({ sourceBundleDir: bundleNew, version: "0.3.8" });
    assert.equal(res.ok, true);
    assert.equal(res.version, "0.3.8");
    assert.equal(runningVersion, "0.3.8");
    assert.equal(fs.existsSync(legacyScriptPath), false, "obsolete daemon-task.ps1 must be removed");
    assert.match(registeredTaskXml, /nexus-tray\.exe/i);
    // Orderly daemon stop must precede schtasks /End and /Create
    assert.ok(events.indexOf("daemon_stop") >= 0);
    assert.ok(events.indexOf("daemon_stop") < events.indexOf("schtasks_end"));
    assert.ok(events.indexOf("schtasks_end") < events.indexOf("schtasks_create"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Windows bundled service leaves foreign Nexus (another home or another user) untouched with a clear message", async () => {
  const tmp = makeTempDir("lens-svc-foreign-owner-");
  const runtimeRoot = path.join(tmp, "runtime");
  const nexusHome = path.join(tmp, "nexus-home-a");
  const otherHome = path.join(tmp, "nexus-home-other");
  fs.mkdirSync(nexusHome, { recursive: true });
  const bundleNew = makeFakeBundle(tmp, "0.3.8", "win32");

  // 1. Foreign task targeting another --nexus-home or another Windows user
  const otherHomeTaskXml = windowsServiceTaskXml({
    launcherPath: path.join(runtimeRoot, "versions", "0.3.7", "bin", "nexus-tray.exe"),
    nexusHome: otherHome,
    userId: "BOX\\op",
  });
  assert.equal(
    isOwnedWindowsTaskXml(otherHomeTaskXml, {
      runtimeRoot,
      nexusHome,
      env: { USERNAME: "op", USERDOMAIN: "BOX" },
    }),
    false,
  );
  const otherUserTaskXml = windowsServiceTaskXml({
    launcherPath: path.join(runtimeRoot, "versions", "0.3.7", "bin", "nexus-tray.exe"),
    nexusHome,
    userId: "BOX\\otheruser",
  });
  assert.equal(
    isOwnedWindowsTaskXml(otherUserTaskXml, {
      runtimeRoot,
      nexusHome,
      env: { USERNAME: "op", USERDOMAIN: "BOX" },
    }),
    false,
  );

  // 2. Foreign live daemon answering for another home/user through nexusSupervisor
  const commands = [];
  const supervisor = createNexusSupervisor({
    rootDir: tmp,
    nexusHome,
    windowsRuntimeRoot: runtimeRoot,
    platform: "win32",
    env: { USERNAME: "op", USERDOMAIN: "BOX", NEXUS_HOME: nexusHome },
    healthIntervalMs: 60_000,
    startupTimeoutMs: 200,
    startupPollMs: 10,
    writeStderr: () => {},
    resolveRuntime: () => ({
      ok: true,
      bundleDir: bundleNew,
      binaryPath: path.join(bundleNew, "bin", "nexus.exe"),
      manifest: { nexusVersion: "0.3.8" },
      versionLock: { nexusVersion: "0.3.8" },
    }),
    probeIpc: async () => ({
      ok: true,
      daemonBootId: "boot-foreign-other-home",
      pid: 9999,
      nexusHome: otherHome,
      user: "BOX\\otheruser",
    }),
    execFile: (bin, args, _opts, cb) => {
      if (mockAbsentTaskLookup(bin, args, cb)) return;
      commands.push({ bin, args: [...args] });
      if (bin === "schtasks.exe" && args[0] === "/Query") {
        cb(new Error("not found"), "", "ERROR: The system cannot find the file specified.");
        return;
      }
      cb(null, "", "");
    },
  });

  try {
    const snap = await supervisor.start();
    assert.equal(snap.state, "unhealthy");
    assert.match(snap.lastError || "", /another home|another user/i);
    assert.equal(commands.some((c) => c.args[0] === "daemon" && c.args[1] === "stop"), false);
    assert.equal(commands.some((c) => c.bin === "schtasks.exe" && c.args[0] === "/Create"), false);
    assert.equal(commands.some((c) => c.bin === "schtasks.exe" && c.args[0] === "/End"), false);
    assert.equal(readCurrentState(runtimeRoot), null);
    await supervisor.stop();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Windows bundled service fails closed and asks before stopping when active-agent roster query fails", async () => {
  const tmp = makeTempDir("lens-svc-unknown-agents-");
  const runtimeRoot = path.join(tmp, "runtime");
  const nexusHome = path.join(tmp, "nexus-home");
  fs.mkdirSync(nexusHome, { recursive: true });
  const bundleNew = makeFakeBundle(tmp, "0.3.8", "win32");
  const commands = [];
  let askedUnknown = false;

  const ctrl = createWindowsServiceController({
    runtimeRoot,
    nexusHome,
    platform: "win32",
    env: { USERNAME: "op", USERDOMAIN: "BOX" },
    healthTimeoutMs: 120,
    healthPollMs: 10,
    queryWorkingAgents: async () => ({ ok: false, unknown: true, workingAgents: [], reason: "ipc_timeout" }),
    confirmUpgradeWithActiveAgents: async (info) => {
      askedUnknown = Boolean(info.unknownActivity);
      return false;
    },
    execFileFn: (bin, args, _opts, cb) => {
      if (mockAbsentTaskLookup(bin, args, cb)) return;
      commands.push({ bin, args: [...args] });
      if (bin === "schtasks.exe" && args[0] === "/Query") {
        cb(new Error("not found"), "", "ERROR: The system cannot find the file specified.");
        return;
      }
      cb(null, "", "");
    },
    probeHealth: async () => ({ ok: true, daemonBootId: "boot-0.3.7", pid: 3705 }),
  });

  try {
    const res = await ctrl.installOrUpdate({ sourceBundleDir: bundleNew, version: "0.3.8" });
    assert.equal(res.ok, false);
    assert.equal(res.deferred, true);
    assert.equal(res.unknownActivity, true);
    assert.equal(askedUnknown, true);
    assert.equal(commands.some((c) => c.args[0] === "daemon" && c.args[1] === "stop"), false);
    assert.equal(commands.some((c) => c.bin === "schtasks.exe" && c.args[0] === "/Create"), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("queryDaemonWorkingAgents reads real framed agents.roster IPC and excludes waiting or remote agents", async () => {
  const tmp = makeTempDir("lens-svc-ipc-roster-");
  const nexusHome = path.join(tmp, "nexus-home");
  fs.mkdirSync(nexusHome, { recursive: true });
  const sockPath = path.join(tmp, "daemon.sock");
  let nextReply = {
    ok: true,
    result: {
      agents: [
        { kind: "agent", computer: "local", active: true, presence: "working", turnActive: true, agentId: "a_1", name: "builder", currentWork: "building" },
        { kind: "agent", computer: "local", active: true, presence: "waiting", turnActive: true, openQuestions: [{ title: "Confirm?" }], agentId: "a_2", name: "waiter" },
        { kind: "agent", computer: "remote", computerName: "box2", active: true, presence: "working", turnActive: true, agentId: "a_3", name: "remote-worker" },
        { kind: "human", active: true, presence: "working", agentId: "h_1", name: "operator" },
      ],
    },
  };

  const server = net.createServer((conn) => {
    let buf = Buffer.alloc(0);
    conn.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (buf.length < 4) return;
      const len = buf.readUInt32BE(0);
      if (buf.length < 4 + len) return;
      const req = JSON.parse(buf.subarray(4, 4 + len).toString("utf8"));
      const registering = req.call.method === "local.operator.proof.register";
      if (!registering) {
        assert.equal(req.operatorProof.action, "daemon.ipc");
        assert.ok(["agents.roster", "agent.doctor"].includes(req.call.method));
      }
      assert.equal(req.token, "tok-roster-test");
      const response = registering ? { result: { daemonBootId: "boot", attestation: {
        daemonBootId: "boot", pid: process.pid, pubkey: req.call.params.pubkey,
        issuedAtMs: Date.now(), expiresAtMs: Date.now() + 600_000, sig: "fixture",
      } } } : req.call.method === "agent.doctor" ? { result: { daemonVersion: "1.2.3" } } : nextReply;
      const payload = Buffer.from(JSON.stringify({ version: 1, requestId: req.requestId, ...response }));
      const head = Buffer.alloc(4);
      head.writeUInt32BE(payload.length);
      conn.end(Buffer.concat([head, payload]));
    });
  });

  await new Promise((resolve) => server.listen(sockPath, resolve));
  fs.writeFileSync(
    path.join(nexusHome, "daemon-ipc-endpoint.json"),
    JSON.stringify({ version: 1, path: sockPath, token: "tok-roster-test", daemonBootId: "boot", pid: process.pid }),
  );

  try {
    const { probeDaemonVersion } = require("./nexusSupervisor.cjs");
    assert.equal((await probeDaemonVersion(nexusHome, 1000)).version, "1.2.3");
    const res = await queryDaemonWorkingAgents(nexusHome, 1000);
    assert.equal(res.ok, true);
    assert.equal(res.workingAgents.length, 1);
    assert.equal(res.workingAgents[0].name, "builder");

    // Malformed / error roster response fails closed as unknown activity
    nextReply = { ok: false, error: { message: "denied" } };
    const errRes = await queryDaemonWorkingAgents(nexusHome, 1000);
    assert.equal(errRes.ok, false);
    assert.equal(errRes.unknown, true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Windows bundled service defers indeterminate ipc_timeout health probe and still requires verified replacement if confirmed", async () => {
  const tmp = makeTempDir("lens-svc-indeterminate-");
  const runtimeRoot = path.join(tmp, "runtime");
  const nexusHome = path.join(tmp, "nexus-home");
  fs.mkdirSync(nexusHome, { recursive: true });
  const bundleNew = makeFakeBundle(tmp, "0.3.8", "win32");

  // 1. Declined/default: first probe is ipc_timeout, subsequent probes return live 0.3.7 -> MUST defer with zero mutations
  let probeCount = 0;
  let prompted = null;
  const commands = [];
  const ctrlDefer = createWindowsServiceController({
    runtimeRoot,
    nexusHome,
    platform: "win32",
    env: { USERNAME: "op", USERDOMAIN: "BOX" },
    healthTimeoutMs: 120,
    healthPollMs: 10,
    sleepFn: async () => {},
    queryWorkingAgents: async () => ({ ok: true, workingAgents: [] }),
    confirmUpgradeWithActiveAgents: async (info) => {
      prompted = info;
      return false;
    },
    execFileFn: (bin, args, _opts, cb) => {
      if (mockAbsentTaskLookup(bin, args, cb)) return;
      commands.push({ bin, args: [...args] });
      if (bin === "schtasks.exe" && args[0] === "/Query") {
        cb(new Error("not found"), "", "ERROR: The system cannot find the file specified.");
        return;
      }
      cb(null, "", "");
    },
    probeHealth: async () => {
      probeCount += 1;
      if (probeCount === 1) return { ok: false, reason: "ipc_timeout" };
      return { ok: true, daemonBootId: "boot-0.3.7", pid: 3705 };
    },
  });

  // 2. Even if explicitly confirmed, surviving old 0.3.7 without confirmed post-stop absence must NOT commit 0.3.8
  let probeCount2 = 0;
  const ctrlConfirm = createWindowsServiceController({
    runtimeRoot,
    nexusHome,
    platform: "win32",
    env: { USERNAME: "op", USERDOMAIN: "BOX" },
    healthTimeoutMs: 120,
    healthPollMs: 10,
    sleepFn: async () => {},
    queryWorkingAgents: async () => ({ ok: true, workingAgents: [] }),
    confirmUpgradeWithActiveAgents: async () => true,
    execFileFn: (bin, args, _opts, cb) => {
      if (mockAbsentTaskLookup(bin, args, cb)) return;
      if (bin === "schtasks.exe" && args[0] === "/Query") {
        cb(new Error("not found"), "", "ERROR: The system cannot find the file specified.");
        return;
      }
      cb(null, "", "");
    },
    probeHealth: async () => {
      probeCount2 += 1;
      if (probeCount2 === 1) return { ok: false, reason: "ipc_timeout" };
      return { ok: true, daemonBootId: "boot-0.3.7", pid: 3705 };
    },
  });

  try {
    const deferred = await ctrlDefer.installOrUpdate({ sourceBundleDir: bundleNew, version: "0.3.8" });
    assert.equal(deferred.ok, false);
    assert.equal(deferred.deferred, true);
    assert.equal(deferred.indeterminateHealth, true);
    assert.equal(deferred.reason, "upgrade_deferred_unverified_daemon");
    assert.equal(prompted?.indeterminateHealth, true);
    assert.equal(commands.some((c) => c.args[0] === "daemon" && c.args[1] === "stop"), false);
    assert.equal(commands.some((c) => c.bin === "schtasks.exe" && c.args[0] === "/Create"), false);
    assert.equal(commands.some((c) => c.bin === "schtasks.exe" && c.args[0] === "/Run"), false);
    assert.equal(readCurrentState(runtimeRoot), null);

    const rejected = await ctrlConfirm.installOrUpdate({ sourceBundleDir: bundleNew, version: "0.3.8" });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.reason, "replacement_not_verified");
    assert.equal(readCurrentState(runtimeRoot), null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("nexusSupervisor foreign refusal drops service ownership so restart and stopService issue zero mutations even with current.json", async () => {
  const tmp = makeTempDir("lens-svc-foreign-post-refusal-");
  const runtimeRoot = path.join(tmp, "runtime");
  const nexusHome = path.join(tmp, "nexus-home");
  fs.mkdirSync(nexusHome, { recursive: true });
  const bundleNew = makeFakeBundle(tmp, "0.3.8", "win32");

  // Pre-seed a valid current.json pointing to an existing versioned binary and launcher
  const stagedPrior = stageVersionedRuntime({
    runtimeRoot,
    sourceBundleDir: bundleNew,
    version: "0.3.7",
    platform: "win32",
  });
  writeCurrentState(runtimeRoot, {
    activeVersion: "0.3.7",
    activeDir: stagedPrior.versionDir,
    activeBinaryPath: stagedPrior.binaryPath,
    activeLauncherPath: stagedPrior.launcherPath,
  });

  const foreignXml = `<Task><Actions><Exec><Command>C:\\Users\\other\\AppData\\Roaming\\npm\\nexus.cmd</Command><Arguments>daemon run</Arguments></Exec></Actions></Task>`;
  const mutations = [];

  const supervisor = createNexusSupervisor({
    rootDir: tmp,
    nexusHome,
    windowsRuntimeRoot: runtimeRoot,
    platform: "win32",
    env: { USERNAME: "op", USERDOMAIN: "BOX", NEXUS_HOME: nexusHome },
    healthIntervalMs: 60_000,
    startupTimeoutMs: 150,
    startupPollMs: 10,
    writeStderr: () => {},
    resolveRuntime: () => ({
      ok: true,
      bundleDir: bundleNew,
      binaryPath: path.join(bundleNew, "bin", "nexus.exe"),
      manifest: { nexusVersion: "0.3.8" },
      versionLock: { nexusVersion: "0.3.8" },
    }),
    probeIpc: async () => ({ ok: false, reason: "endpoint_missing" }),
    execFile: (bin, args, _opts, cb) => {
      if (bin === "schtasks.exe" && args[0] === "/Query") {
        cb(null, foreignXml, "");
        return;
      }
      if (bin !== "whoami.exe" && bin !== "tasklist.exe") {
        mutations.push({ bin, args: [...args] });
      }
      cb(null, "", "");
    },
  });

  try {
    const started = await supervisor.start();
    assert.equal(started.state, "unhealthy");
    assert.equal(started.ownership, "none");
    assert.equal(mutations.length, 0);

    const restarted = await supervisor.restart({ reason: "user_retry" });
    assert.equal(restarted.state, "unhealthy");
    assert.equal(restarted.ownership, "none");
    assert.equal(mutations.length, 0, "restart after foreign refusal must issue zero mutations");

    const stopped = await supervisor.stopService();
    assert.equal(stopped.stoppedService, false);
    assert.equal(stopped.foreignRefused, true);
    assert.equal(mutations.length, 0, "stopService after foreign refusal must issue zero mutations");
    await supervisor.stop();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Windows ownership verifies real SIDs, production home-specific FNV pipe names, and tasklist process owners", async () => {
  // 1. Pin exact daemon_ipc.rs FNV-1a Windows pipe vectors
  assert.equal(
    expectedWindowsDaemonPipePath("C:\\Users\\Example\\.nexus"),
    "\\\\.\\pipe\\nexus-daemon-ipc-8fcd70d133e61d67",
  );
  assert.equal(
    expectedWindowsDaemonPipePath("\\\\?\\C:\\Users\\Example\\.nexus"),
    "\\\\.\\pipe\\nexus-daemon-ipc-8fcd70d133e61d67",
  );
  assert.equal(
    expectedWindowsDaemonPipePath("c:/users/example/.nexus/"),
    "\\\\.\\pipe\\nexus-daemon-ipc-8fcd70d133e61d67",
  );
  // Non-ASCII path must use ASCII-only lowercasing matching Rust daemon_ipc.rs:695 (not Unicode toLowerCase)
  assert.equal(
    expectedWindowsDaemonPipePath("C:\\Users\\Élodie\\.nexus"),
    "\\\\.\\pipe\\nexus-daemon-ipc-342653e5c1f1cf6e",
  );

  const tmp = makeTempDir("lens-svc-sid-pipe-");
  const runtimeRoot = path.join(tmp, "runtime");
  const nexusHome = "C:\\Users\\Example\\.nexus";
  const otherHome = "C:\\Users\\Other\\.nexus";
  const bundleNew = makeFakeBundle(tmp, "0.3.8", "win32");

  // 2. SID comparison: accept matching SID, refuse foreign SID, refuse unknown current SID
  const sidXml = windowsServiceTaskXml({
    launcherPath: path.join(runtimeRoot, "versions", "0.3.8", "bin", "nexus-tray.exe"),
    nexusHome,
    userId: "S-1-5-21-111-222-333-1001",
  });
  assert.equal(
    isOwnedWindowsTaskXml(sidXml, {
      runtimeRoot,
      nexusHome,
      currentSid: "S-1-5-21-111-222-333-1001",
    }),
    true,
  );
  assert.equal(
    isOwnedWindowsTaskXml(sidXml, {
      runtimeRoot,
      nexusHome,
      currentSid: "S-1-5-21-999-999-999-1002",
    }),
    false,
    "foreign SID must be refused",
  );
  assert.equal(
    isOwnedWindowsTaskXml(sidXml, {
      runtimeRoot,
      nexusHome,
      currentSid: null,
    }),
    false,
    "SID task must be refused when current SID is unknown",
  );

  // 3. End-to-end controller refusal on foreign SID via whoami /user /fo csv /nh
  const sidMutations = [];
  const foreignSidXml = windowsServiceTaskXml({
    launcherPath: path.join(runtimeRoot, "versions", "0.3.8", "bin", "nexus-tray.exe"),
    nexusHome: path.join(tmp, "home-own"),
    userId: "S-1-5-21-999-999-999-1002",
  });
  const ownHomeDir = path.join(tmp, "home-own");
  fs.mkdirSync(ownHomeDir, { recursive: true });
  const ctrlSid = createWindowsServiceController({
    runtimeRoot,
    nexusHome: ownHomeDir,
    platform: "win32",
    env: { USERNAME: "op", USERDOMAIN: "BOX" },
    healthTimeoutMs: 120,
    healthPollMs: 10,
    execFileFn: (bin, args, _opts, cb) => {
      if (bin === "whoami.exe" && args[0] === "/user") {
        cb(null, '"BOX\\op","S-1-5-21-111-222-333-1001"\r\n', "");
        return;
      }
      if (bin === "schtasks.exe" && args[0] === "/Query") {
        cb(null, foreignSidXml, "");
        return;
      }
      sidMutations.push({ bin, args: [...args] });
      cb(null, "", "");
    },
    probeHealth: async () => ({ ok: false, reason: "endpoint_missing" }),
  });

  // 4. Production-shaped endpoint (no nexusHome/user fields) pointing to another home's pipe
  const pipeMutations = [];
  const otherPipe = expectedWindowsDaemonPipePath(otherHome);
  const ctrlPipe = createWindowsServiceController({
    runtimeRoot,
    nexusHome: ownHomeDir,
    platform: "win32",
    env: { USERNAME: "op", USERDOMAIN: "BOX" },
    healthTimeoutMs: 120,
    healthPollMs: 10,
    execFileFn: (bin, args, _opts, cb) => {
      if (mockAbsentTaskLookup(bin, args, cb)) return;
      if (bin === "schtasks.exe" && args[0] === "/Query") {
        cb(new Error("not found"), "", "ERROR: The system cannot find the file specified.");
        return;
      }
      if (bin !== "whoami.exe" && bin !== "tasklist.exe") {
        pipeMutations.push({ bin, args: [...args] });
      }
      cb(null, "", "");
    },
    probeHealth: async () => ({
      ok: true,
      socketPath: otherPipe,
      daemonBootId: "boot-other-home",
      pid: 4242,
    }),
  });

  // 5. Production-shaped endpoint with matching pipe, but tasklist /V reports another user owning the PID
  const ownerMutations = [];
  const ownPipe = expectedWindowsDaemonPipePath(ownHomeDir);
  const ctrlOwner = createWindowsServiceController({
    runtimeRoot,
    nexusHome: ownHomeDir,
    platform: "win32",
    env: { USERNAME: "op", USERDOMAIN: "BOX" },
    healthTimeoutMs: 120,
    healthPollMs: 10,
    execFileFn: (bin, args, _opts, cb) => {
      if (mockAbsentTaskLookup(bin, args, cb)) return;
      if (bin === "whoami.exe" && args[0] === "/user") {
        cb(null, '"BOX\\op","S-1-5-21-111-222-333-1001"\r\n', "");
        return;
      }
      if (bin === "tasklist.exe") {
        cb(
          null,
          '"nexus.exe","4242","Console","1","45,000 K","Running","BOX\\otheruser","0:00:05","N/A"\r\n',
          "",
        );
        return;
      }
      if (bin === "schtasks.exe" && args[0] === "/Query") {
        cb(new Error("not found"), "", "ERROR: The system cannot find the file specified.");
        return;
      }
      if (bin !== "powershell.exe") {
        ownerMutations.push({ bin, args: [...args] });
      }
      cb(null, "", "");
    },
    probeHealth: async () => ({
      ok: true,
      socketPath: ownPipe,
      daemonBootId: "boot-other-user",
      pid: 4242,
    }),
  });

  try {
    const sidRes = await ctrlSid.installOrUpdate({ sourceBundleDir: bundleNew, version: "0.3.8" });
    assert.equal(sidRes.ok, false);
    assert.equal(sidRes.foreignTaskDetected, true);
    assert.equal(sidRes.reason, "foreign_task_exists");
    assert.equal(sidMutations.length, 0);

    const pipeRes = await ctrlPipe.installOrUpdate({ sourceBundleDir: bundleNew, version: "0.3.8" });
    assert.equal(pipeRes.ok, false);
    assert.equal(pipeRes.foreignDaemonDetected, true);
    assert.equal(pipeRes.reason, "foreign_daemon_running");
    assert.match(pipeRes.message, /IPC pipe/i);
    assert.equal(pipeMutations.length, 0);

    const ownerRes = await ctrlOwner.installOrUpdate({ sourceBundleDir: bundleNew, version: "0.3.8" });
    assert.equal(ownerRes.ok, false);
    assert.equal(ownerRes.foreignDaemonDetected, true);
    assert.equal(ownerRes.reason, "foreign_daemon_running");
    assert.match(ownerRes.message, /otheruser/i);
    assert.equal(ownerMutations.length, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("real probeDaemonIpcEndpoint distinguishes malformed and unreadable manifests from ENOENT with zero mutations", async () => {
  const tmp = makeTempDir("lens-svc-manifest-err-");
  const runtimeRoot = path.join(tmp, "runtime");
  const nexusHomeMalformed = path.join(tmp, "home-malformed");
  const nexusHomeUnreadable = path.join(tmp, "home-unreadable");
  fs.mkdirSync(nexusHomeMalformed, { recursive: true });
  fs.mkdirSync(nexusHomeUnreadable, { recursive: true });
  const bundleNew = makeFakeBundle(tmp, "0.3.8", "win32");

  const malformedManifest = path.join(nexusHomeMalformed, "daemon-ipc-endpoint.json");
  fs.writeFileSync(malformedManifest, "{");

  const unreadableManifest = path.join(nexusHomeUnreadable, "daemon-ipc-endpoint.json");
  fs.writeFileSync(unreadableManifest, '{"version":1,"path":"/tmp/x"}');
  fs.chmodSync(unreadableManifest, 0o000);

  const malformedMutations = [];
  let malformedProbeCalls = 0;
  const ctrlMalformed = createWindowsServiceController({
    runtimeRoot,
    nexusHome: nexusHomeMalformed,
    platform: "win32",
    env: { USERNAME: "op", USERDOMAIN: "BOX" },
    healthTimeoutMs: 120,
    healthPollMs: 10,
    sleepFn: async () => {},
    queryWorkingAgents: async () => ({ ok: true, workingAgents: [] }),
    execFileFn: (bin, args, _opts, cb) => {
      if (mockAbsentTaskLookup(bin, args, cb)) return;
      if (bin === "schtasks.exe" && args[0] === "/Query") {
        cb(new Error("not found"), "", "ERROR: The system cannot find the file specified.");
        return;
      }
      if (bin !== "whoami.exe" && bin !== "tasklist.exe") {
        malformedMutations.push({ bin, args: [...args] });
      }
      cb(null, "", "");
    },
    probeHealth: async () => {
      malformedProbeCalls += 1;
      if (malformedProbeCalls === 1) {
        return probeDaemonIpcEndpoint(nexusHomeMalformed, 100);
      }
      return { ok: true, daemonBootId: "boot-0.3.7", pid: 3705 };
    },
  });

  const unreadableMutations = [];
  const ctrlUnreadable = createWindowsServiceController({
    runtimeRoot,
    nexusHome: nexusHomeUnreadable,
    platform: "win32",
    env: { USERNAME: "op", USERDOMAIN: "BOX" },
    healthTimeoutMs: 120,
    healthPollMs: 10,
    execFileFn: (bin, args, _opts, cb) => {
      if (mockAbsentTaskLookup(bin, args, cb)) return;
      if (bin === "schtasks.exe" && args[0] === "/Query") {
        cb(new Error("not found"), "", "ERROR: The system cannot find the file specified.");
        return;
      }
      if (bin !== "whoami.exe" && bin !== "tasklist.exe") {
        unreadableMutations.push({ bin, args: [...args] });
      }
      cb(null, "", "");
    },
    probeHealth: () => probeDaemonIpcEndpoint(nexusHomeUnreadable, 100),
  });

  try {
    const rawMalformed = await probeDaemonIpcEndpoint(nexusHomeMalformed, 100);
    assert.equal(rawMalformed.ok, false);
    assert.equal(rawMalformed.reason, "endpoint_malformed");
    assert.equal(rawMalformed.indeterminate, true);

    const malRes = await ctrlMalformed.installOrUpdate({ sourceBundleDir: bundleNew, version: "0.3.8" });
    assert.equal(malRes.ok, false);
    assert.equal(malRes.deferred, true);
    assert.equal(malRes.indeterminateHealth, true);
    assert.equal(malRes.reason, "upgrade_deferred_unverified_daemon");
    assert.equal(malformedMutations.length, 0);

    // Skip EACCES assertion only if running as root (uid 0 bypasses mode 0000)
    if (typeof process.getuid !== "function" || process.getuid() !== 0) {
      const rawUnreadable = await probeDaemonIpcEndpoint(nexusHomeUnreadable, 100);
      assert.equal(rawUnreadable.ok, false);
      assert.ok(rawUnreadable.reason === "EACCES" || rawUnreadable.reason === "EPERM");
      assert.equal(rawUnreadable.indeterminate, true);

      const unreadRes = await ctrlUnreadable.installOrUpdate({ sourceBundleDir: bundleNew, version: "0.3.8" });
      assert.equal(unreadRes.ok, false);
      assert.equal(unreadRes.foreignDaemonDetected, true);
      assert.equal(unreadRes.reason, "foreign_daemon_running");
      assert.equal(unreadableMutations.length, 0);
    }
  } finally {
    try {
      fs.chmodSync(unreadableManifest, 0o600);
    } catch {
      // ignore
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Windows production-shaped endpoint without pid/user verifies pipe server owner and refuses foreign or unverifiable servers", async () => {
  const tmp = makeTempDir("lens-svc-pipe-server-owner-");
  const runtimeRoot = path.join(tmp, "runtime");
  const nexusHome = path.join(tmp, "home-prod");
  fs.mkdirSync(nexusHome, { recursive: true });
  const bundleNew = makeFakeBundle(tmp, "0.3.8", "win32");
  const ownPipe = expectedWindowsDaemonPipePath(nexusHome);

  // 1. Production-shaped endpoint (no pid, no user) with unverifiable pipe server owner -> refused, zero mutations
  const unverifiedMutations = [];
  const ctrlUnverified = createWindowsServiceController({
    runtimeRoot,
    nexusHome,
    platform: "win32",
    env: { USERNAME: "op", USERDOMAIN: "BOX" },
    healthTimeoutMs: 120,
    healthPollMs: 10,
    queryWorkingAgents: async () => ({ ok: true, workingAgents: [] }),
    execFileFn: (bin, args, _opts, cb) => {
      if (mockAbsentTaskLookup(bin, args, cb)) return;
      if (bin === "schtasks.exe" && args[0] === "/Query") {
        cb(new Error("not found"), "", "ERROR: The system cannot find the file specified.");
        return;
      }
      if (bin === "powershell.exe" || bin === "whoami.exe" || bin === "tasklist.exe") {
        cb(null, "", "");
        return;
      }
      unverifiedMutations.push({ bin, args: [...args] });
      cb(null, "", "");
    },
    probeHealth: async () => ({
      ok: true,
      socketPath: ownPipe,
      daemonBootId: "boot-prod-no-pid",
    }),
  });

  // 2. Production-shaped endpoint (no pid, no user) with foreign SID pipe server -> refused, zero mutations
  const foreignMutations = [];
  const ctrlForeign = createWindowsServiceController({
    runtimeRoot,
    nexusHome,
    platform: "win32",
    env: { USERNAME: "op", USERDOMAIN: "BOX" },
    healthTimeoutMs: 120,
    healthPollMs: 10,
    queryWorkingAgents: async () => ({ ok: true, workingAgents: [] }),
    execFileFn: (bin, args, _opts, cb) => {
      if (mockAbsentTaskLookup(bin, args, cb)) return;
      if (bin === "whoami.exe" && args[0] === "/user") {
        cb(null, '"BOX\\op","S-1-5-21-111-222-333-1001"\r\n', "");
        return;
      }
      if (bin === "powershell.exe") {
        cb(null, "PID=9090;SID=S-1-5-21-999-999-999-1002\r\n", "");
        return;
      }
      if (bin === "schtasks.exe" && args[0] === "/Query") {
        cb(new Error("not found"), "", "ERROR: The system cannot find the file specified.");
        return;
      }
      if (bin !== "tasklist.exe") {
        foreignMutations.push({ bin, args: [...args] });
      }
      cb(null, "", "");
    },
    probeHealth: async () => ({
      ok: true,
      socketPath: ownPipe,
      daemonBootId: "boot-prod-foreign-server",
    }),
  });

  // 3. Production-shaped endpoint (no pid, no user) with verified matching SID pipe server -> upgrades cleanly
  let runningBoot = "boot-prod-0.3.7";
  let taskXml = "";
  const ctrlOwned = createWindowsServiceController({
    runtimeRoot,
    nexusHome,
    platform: "win32",
    env: { USERNAME: "op", USERDOMAIN: "BOX" },
    healthTimeoutMs: 120,
    healthPollMs: 10,
    sleepFn: async () => {},
    queryWorkingAgents: async () => ({ ok: true, workingAgents: [] }),
    execFileFn: (bin, args, _opts, cb) => {
      if (mockAbsentTaskLookup(bin, args, cb)) return;
      if (bin === "whoami.exe" && args[0] === "/user") {
        cb(null, '"BOX\\op","S-1-5-21-111-222-333-1001"\r\n', "");
        return;
      }
      if (bin === "powershell.exe") {
        cb(null, "PID=3700;SID=S-1-5-21-111-222-333-1001\r\n", "");
        return;
      }
      if (bin === "schtasks.exe" && args[0] === "/Query") {
        if (!taskXml) {
          cb(new Error("not found"), "", "ERROR: The system cannot find the file specified.");
          return;
        }
        cb(null, taskXml, "");
        return;
      }
      if (bin === "schtasks.exe" && args[0] === "/Create") {
        const xmlPath = args[args.indexOf("/XML") + 1];
        taskXml = fs.readFileSync(xmlPath).toString("utf16le").replace(/^\uFEFF/, "");
        cb(null, "SUCCESS", "");
        return;
      }
      if (args[0] === "daemon" && args[1] === "stop") {
        runningBoot = null;
        cb(null, "stopped", "");
        return;
      }
      if (bin === "schtasks.exe" && args[0] === "/Run") {
        runningBoot = "boot-prod-0.3.8";
        cb(null, "SUCCESS", "");
        return;
      }
      cb(null, "", "");
    },
    probeHealth: async () =>
      runningBoot
        ? { ok: true, socketPath: ownPipe, daemonBootId: runningBoot }
        : { ok: false, reason: "endpoint_missing" },
  });

  try {
    const unvRes = await ctrlUnverified.installOrUpdate({ sourceBundleDir: bundleNew, version: "0.3.8" });
    assert.equal(unvRes.ok, false);
    assert.equal(unvRes.daemonOwnerUnverified, true);
    assert.equal(unvRes.reason, "daemon_owner_unverified");
    assert.equal(unverifiedMutations.length, 0);

    const forRes = await ctrlForeign.installOrUpdate({ sourceBundleDir: bundleNew, version: "0.3.8" });
    assert.equal(forRes.ok, false);
    assert.equal(forRes.foreignDaemonDetected, true);
    assert.equal(forRes.reason, "foreign_daemon_running");
    assert.equal(foreignMutations.length, 0);

    const ownRes = await ctrlOwned.installOrUpdate({ sourceBundleDir: bundleNew, version: "0.3.8" });
    assert.equal(ownRes.ok, true);
    assert.equal(ownRes.version, "0.3.8");
    assert.equal(readCurrentState(runtimeRoot).activeVersion, "0.3.8");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
