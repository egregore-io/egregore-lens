import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createRequire } from "node:module";
import { renderLauncherScript, renderPrermScript } from "./build-electron-deb.mjs";
import { renderAppRunScript } from "./build-electron-appimage.mjs";

const require = createRequire(import.meta.url);
const { installLinuxTrayAutostart } = require("../electron/linuxTray.cjs");

async function waitForExit(child, timeoutMs = 4000) {
  if (child.exitCode !== null || child.signalCode !== null) return true;
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

test("prerm stops owned processes under install root and leaves unrelated processes running", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "lens-deb-prerm-"));
  const installDir = path.join(tmp, "opt", "egregore-lens");
  const otherDir = path.join(tmp, "other");
  const scriptPath = path.join(tmp, "prerm");
  await fs.mkdir(installDir, { recursive: true });
  await fs.mkdir(otherDir, { recursive: true });

  const systemSleep = "/bin/sleep";
  const ownedExe = path.join(installDir, "egregore-lens");
  const otherExe = path.join(otherDir, "standalone-tool");
  await fs.copyFile(systemSleep, ownedExe);
  await fs.copyFile(systemSleep, otherExe);
  await fs.chmod(ownedExe, 0o755);
  await fs.chmod(otherExe, 0o755);

  await fs.writeFile(scriptPath, renderPrermScript(), { mode: 0o755 });

  const owned = spawn(ownedExe, ["60"], { stdio: "ignore" });
  const unrelated = spawn(otherExe, ["60"], { stdio: "ignore" });
  try {
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(owned.exitCode, null);
    assert.equal(unrelated.exitCode, null);

    const res = spawnSync("/bin/sh", [scriptPath, "upgrade", "0.1.16"], {
      env: { ...process.env, LENS_DEB_INSTALL_DIR: installDir },
      encoding: "utf8",
      timeout: 15000,
    });
    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.equal(await waitForExit(owned), true, "owned process must be stopped");
    assert.equal(unrelated.exitCode, null, "unrelated process must stay alive");
    assert.equal(unrelated.signalCode, null, "unrelated process must stay alive");
  } finally {
    owned.kill("SIGKILL");
    unrelated.kill("SIGKILL");
    await waitForExit(owned, 1000);
    await waitForExit(unrelated, 1000);
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("prerm escalates to SIGKILL when an owned process ignores SIGTERM", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "lens-deb-prerm-kill-"));
  const installDir = path.join(tmp, "opt", "egregore-lens");
  const scriptPath = path.join(tmp, "prerm");
  await fs.mkdir(installDir, { recursive: true });

  const ownedExe = path.join(installDir, "stubborn-worker");
  await fs.copyFile(process.execPath, ownedExe);
  await fs.chmod(ownedExe, 0o755);
  await fs.writeFile(scriptPath, renderPrermScript(), { mode: 0o755 });

  const owned = spawn(
    ownedExe,
    ["-e", "process.on('SIGTERM', () => {}); console.log('READY'); setInterval(() => {}, 1000);"],
    { stdio: ["ignore", "pipe", "ignore"] },
  );
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("worker did not become ready")), 4000);
      owned.stdout.on("data", (chunk) => {
        if (chunk.toString().includes("READY")) {
          clearTimeout(timer);
          resolve();
        }
      });
    });

    const res = spawnSync("/bin/sh", [scriptPath, "remove"], {
      env: { ...process.env, LENS_DEB_INSTALL_DIR: installDir },
      encoding: "utf8",
      timeout: 15000,
    });
    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.equal(await waitForExit(owned), true, "stubborn owned process must be force-stopped");
    assert.equal(owned.signalCode, "SIGKILL");
  } finally {
    owned.kill("SIGKILL");
    await waitForExit(owned, 1000);
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

function makeStatLine(pid, comm, startTime) {
  // Fields: 1=pid, 2=(comm), 3..21=dummy, 22=starttime
  const fields = ["S", ...Array.from({ length: 18 }, () => "0"), String(startTime)];
  return `${pid} (${comm}) ${fields.join(" ")}\n`;
}

test("prerm skips KILL when executable is replaced during the final wait", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "lens-deb-prerm-swap-exe-"));
  const installDir = path.join(tmp, "opt", "egregore-lens");
  const procDir = path.join(tmp, "proc");
  const pidDir = path.join(procDir, "4242");
  const binDir = path.join(tmp, "bin");
  const signalLog = path.join(tmp, "signals.log");
  const countFile = path.join(tmp, "sleep-count");
  const scriptPath = path.join(tmp, "prerm");
  await fs.mkdir(pidDir, { recursive: true });
  await fs.mkdir(binDir, { recursive: true });
  await fs.symlink(path.join(installDir, "egregore-lens"), path.join(pidDir, "exe"));
  await fs.writeFile(path.join(pidDir, "stat"), makeStatLine(4242, "egregore (lens)", 123456));
  await fs.writeFile(countFile, "0\n");

  // Fake sleep mutates exe on the 10th (final) wait iteration.
  await fs.writeFile(
    path.join(binDir, "sleep"),
    `#!/bin/sh
c="$(cat "${countFile}")"
c=$((c + 1))
echo "$c" > "${countFile}"
if [ "$c" -eq 10 ]; then
  ln -sfn /unrelated/app "${pidDir}/exe"
fi
exit 0
`,
    { mode: 0o755 },
  );

  // Wrap prerm with a shell function shadowing builtin kill so every signal is recorded.
  const wrapped = `kill() {
  if [ "$1" = "-0" ]; then return 0; fi
  echo "$1 $2" >> "${signalLog}"
  return 0
}
` + renderPrermScript().replace("#!/bin/sh\n", "#!/bin/sh\n");
  await fs.writeFile(scriptPath, `#!/bin/sh\n${wrapped.replace(/^#!\/bin\/sh\n/, "")}`, {
    mode: 0o755,
  });

  try {
    const res = spawnSync("/bin/sh", [scriptPath, "remove"], {
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH}`,
        LENS_DEB_INSTALL_DIR: installDir,
        LENS_DEB_PROC_DIR: procDir,
      },
      encoding: "utf8",
      timeout: 10000,
    });
    assert.equal(res.status, 0, res.stderr || res.stdout);
    const log = await fs.readFile(signalLog, "utf8");
    assert.equal(log.trim(), "-TERM 4242", `expected only TERM before exe swap, got:\n${log}`);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("prerm skips TERM and KILL when process starttime changes (PID reuse)", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "lens-deb-prerm-swap-start-"));
  const installDir = path.join(tmp, "opt", "egregore-lens");
  const procDir = path.join(tmp, "proc");
  const pidDir = path.join(procDir, "5151");
  const binDir = path.join(tmp, "bin");
  const signalLog = path.join(tmp, "signals.log");
  const scriptPath = path.join(tmp, "prerm");
  await fs.mkdir(pidDir, { recursive: true });
  await fs.mkdir(binDir, { recursive: true });
  await fs.symlink(path.join(installDir, "egregore-lens"), path.join(pidDir, "exe"));
  await fs.writeFile(path.join(pidDir, "stat"), makeStatLine(5151, "egregore-lens", 11111));
  await fs.writeFile(path.join(binDir, "sleep"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });

  // Simulate PID reuse right between scan and first TERM.
  const wrapped = `read_count=0
kill() {
  if [ "$1" = "-0" ]; then return 0; fi
  echo "$1 $2" >> "${signalLog}"
  return 0
}
` + renderPrermScript().replace(
    'if matches_owned_process "$pid" "$start_time"; then\n      kill -TERM "$pid"',
    `printf '%s' '${makeStatLine(5151, "egregore-lens", 99999).trim()}' > "${pidDir}/stat"\n    if matches_owned_process "$pid" "$start_time"; then\n      kill -TERM "$pid"`,
  ).replace(/^#!\/bin\/sh\n/, "");
  await fs.writeFile(scriptPath, `#!/bin/sh\n${wrapped}`, { mode: 0o755 });

  try {
    const res = spawnSync("/bin/sh", [scriptPath, "upgrade", "0.1.16"], {
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH}`,
        LENS_DEB_INSTALL_DIR: installDir,
        LENS_DEB_PROC_DIR: procDir,
      },
      encoding: "utf8",
      timeout: 10000,
    });
    assert.equal(res.status, 0, res.stderr || res.stdout);
    const exists = await fs.access(signalLog).then(() => true).catch(() => false);
    assert.equal(exists, false, "must send no signals when starttime changed");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("deb launcher and AppRun load allowlisted launcher.env keys safely, honor caller env, and ignore symlinks", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "lens-launcher-env-"));
  try {
    const fakeHome = path.join(tmp, "home");
    const configDir = path.join(fakeHome, ".config", "egregore-lens");
    await fs.mkdir(configDir, { recursive: true });

    const debRoot = path.join(tmp, "opt", "egregore-lens");
    await fs.mkdir(path.join(debRoot, "resources", "python", "bin"), { recursive: true });
    await fs.writeFile(path.join(debRoot, "resources", "python", "bin", "python3"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const dumpScript = '#!/bin/sh\nprintf "DATA=%s\\nUSER=%s\\nMOBILE=%s\\nPRELOAD=%s\\n" "${LENS_DATA_HOME:-}" "${LENS_ELECTRON_USER_DATA_DIR:-}" "${LENS_MOBILE_ENABLED:-}" "${LD_PRELOAD:-}"\n';
    await fs.writeFile(path.join(debRoot, "egregore-lens"), dumpScript, { mode: 0o755 });
    const debLauncher = path.join(debRoot, "launcher.sh");
    await fs.writeFile(
      debLauncher,
      renderLauncherScript().replace('HERE="/opt/egregore-lens"', `HERE="${debRoot}"`),
      { mode: 0o755 },
    );

    const appDir = path.join(tmp, "AppDir");
    const appPayload = path.join(appDir, "usr", "lib", "egregore-lens");
    await fs.mkdir(path.join(appPayload, "resources", "python", "bin"), { recursive: true });
    await fs.writeFile(path.join(appPayload, "resources", "python", "bin", "python3"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    await fs.writeFile(path.join(appPayload, "egregore-lens"), dumpScript, { mode: 0o755 });
    const appRun = path.join(appDir, "AppRun");
    await fs.writeFile(appRun, renderAppRunScript(), { mode: 0o755 });

    const envFile = path.join(configDir, "launcher.env");
    await fs.writeFile(
      envFile,
      [
        "# Comment line",
        "LENS_DATA_HOME=/existing/data/folder\r",
        "LENS_ELECTRON_USER_DATA_DIR=/existing/data/folder/electron",
        "LENS_MOBILE_ENABLED=1",
        "LD_PRELOAD=/tmp/evil.so",
      ].join("\n") + "\n",
      { mode: 0o600 },
    );

    for (const launcherPath of [debLauncher, appRun]) {
      const res = spawnSync(launcherPath, [], {
        env: { HOME: fakeHome, PATH: "/usr/bin:/bin" },
        encoding: "utf8",
      });
      assert.equal(res.status, 0, res.stderr);
      assert.match(res.stdout, /DATA=\/existing\/data\/folder\n/);
      assert.match(res.stdout, /USER=\/existing\/data\/folder\/electron\n/);
      assert.match(res.stdout, /MOBILE=1\n/);
      assert.match(res.stdout, /PRELOAD=\n/);

      // Caller environment must take precedence over launcher.env.
      const overrideRes = spawnSync(launcherPath, [], {
        env: { HOME: fakeHome, PATH: "/usr/bin:/bin", LENS_DATA_HOME: "/caller/override" },
        encoding: "utf8",
      });
      assert.equal(overrideRes.status, 0, overrideRes.stderr);
      assert.match(overrideRes.stdout, /DATA=\/caller\/override\n/);
    }

    // Symlink launcher.env must be refused.
    const realTarget = path.join(tmp, "external.env");
    await fs.writeFile(realTarget, "LENS_DATA_HOME=/symlink/target\n");
    await fs.rm(envFile);
    await fs.symlink(realTarget, envFile);
    const symRes = spawnSync(debLauncher, [], {
      env: { HOME: fakeHome, PATH: "/usr/bin:/bin" },
      encoding: "utf8",
    });
    assert.equal(symRes.status, 0, symRes.stderr);
    assert.match(symRes.stdout, /DATA=\n/);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("switch-desktop-install.sh preserves prior tray state, refuses repeat rollback, and recovers failed installs", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "lens-switch-install-"));
  try {
    const fakeHome = path.join(tmp, "home");
    const dataHome = path.join(fakeHome, ".local", "state", "lens-data");
    const appsDir = path.join(fakeHome, ".local", "share", "applications");
    const autostartDir = path.join(fakeHome, ".config", "autostart");
    const trayBinDir = path.join(fakeHome, ".local", "share", "egregore-lens", "bin");
    const backupDir = path.join(tmp, "backup-appimage");
    await fs.mkdir(dataHome, { recursive: true });
    await fs.mkdir(appsDir, { recursive: true });
    await fs.mkdir(autostartDir, { recursive: true });
    await fs.mkdir(trayBinDir, { recursive: true });

    const sentinel = path.join(dataHome, "state.db");
    await fs.writeFile(sentinel, "unchanged-data");
    const prevDesktop = path.join(appsDir, "egregore-lens.desktop");
    const prevDesktopContent = "[Desktop Entry]\nName=Old Lens\nExec=/old/launcher.sh\n";
    await fs.writeFile(prevDesktop, prevDesktopContent);

    // Pre-existing managed tray autostart and staged tray binary must survive install + rollback.
    const prevAutostart = path.join(autostartDir, "egregore-nexus-tray.desktop");
    const prevAutostartContent = "[Desktop Entry]\nName=Nexus Tray\nHidden=true\nX-Egregore-Lens-Managed=true\n";
    await fs.writeFile(prevAutostart, prevAutostartContent);
    const prevTrayBin = path.join(trayBinDir, "nexus-tray");
    const prevTrayBinContent = "prior-tray-binary-v1";
    await fs.writeFile(prevTrayBin, prevTrayBinContent, { mode: 0o755 });

    const fakeAppImage = path.join(tmp, "Egregore_Lens-0.1.20-linux-x86_64.AppImage");
    await fs.writeFile(fakeAppImage, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

    const scriptPath = path.resolve(
      path.dirname(new URL(import.meta.url).pathname),
      "linux",
      "switch-desktop-install.sh",
    );

    const installRes = spawnSync(
      "bash",
      [
        scriptPath,
        "install",
        "--package",
        fakeAppImage,
        "--data-home",
        dataHome,
        "--backup-dir",
        backupDir,
        "--no-launch",
      ],
      {
        env: { HOME: fakeHome, PATH: "/usr/bin:/bin" },
        encoding: "utf8",
      },
    );
    assert.equal(installRes.status, 0, installRes.stderr || installRes.stdout);

    const envFile = path.join(fakeHome, ".config", "egregore-lens", "launcher.env");
    const envContent = await fs.readFile(envFile, "utf8");
    assert.match(envContent, new RegExp(`LENS_DATA_HOME=${dataHome.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
    const installedDesktop = await fs.readFile(prevDesktop, "utf8");
    assert.match(installedDesktop, /Egregore_Lens\.AppImage %U/);
    assert.equal(await fs.readFile(sentinel, "utf8"), "unchanged-data");

    // Simulate Lens launching after install: pre-existing Hidden=true autostart stayed
    // in place during install so linuxTray.cjs preserves the user's opt-out!
    assert.equal(await fs.readFile(prevAutostart, "utf8"), prevAutostartContent);
    const trayAutostartWritten = await installLinuxTrayAutostart({
      trayPath: prevTrayBin,
      env: { HOME: fakeHome },
      platform: "linux",
    });
    assert.equal(trayAutostartWritten, true);
    const autostartDuringInstall = await fs.readFile(prevAutostart, "utf8");
    assert.match(autostartDuringInstall, /^Hidden=true$/m);
    assert.match(autostartDuringInstall, /^X-Egregore-Lens-Managed=true$/m);
    await fs.writeFile(prevTrayBin, "new-tray-binary-v2", { mode: 0o755 });

    // First rollback restores desktop, prior tray autostart, and prior tray binary verbatim.
    const rollbackRes = spawnSync(
      "bash",
      [scriptPath, "rollback", "--backup", backupDir, "--no-launch"],
      {
        env: { HOME: fakeHome, PATH: "/usr/bin:/bin" },
        encoding: "utf8",
      },
    );
    assert.equal(rollbackRes.status, 0, rollbackRes.stderr || rollbackRes.stdout);
    assert.equal(await fs.readFile(prevDesktop, "utf8"), prevDesktopContent);
    assert.equal(await fs.readFile(prevAutostart, "utf8"), prevAutostartContent);
    assert.equal(await fs.readFile(prevTrayBin, "utf8"), prevTrayBinContent);
    assert.equal(await fs.access(envFile).then(() => true).catch(() => false), false);
    assert.equal(await fs.readFile(sentinel, "utf8"), "unchanged-data");

    // Second rollback on the same consumed backup MUST fail closed without touching restored files.
    const repeatRes = spawnSync(
      "bash",
      [scriptPath, "rollback", "--backup", backupDir, "--no-launch"],
      {
        env: { HOME: fakeHome, PATH: "/usr/bin:/bin" },
        encoding: "utf8",
      },
    );
    assert.notEqual(repeatRes.status, 0, "repeat rollback must fail closed");
    assert.equal(await fs.readFile(prevDesktop, "utf8"), prevDesktopContent);
    assert.equal(await fs.readFile(prevAutostart, "utf8"), prevAutostartContent);
    assert.equal(await fs.readFile(prevTrayBin, "utf8"), prevTrayBinContent);

    // Partial backup (BACKUP_COMPLETE=0) restores backed-up files and never deletes unbacked live originals.
    const partialBackupDir = path.join(tmp, "backup-partial");
    await fs.mkdir(path.join(partialBackupDir, "files", "applications"), { recursive: true });
    await fs.rename(prevDesktop, path.join(partialBackupDir, "files", "applications", "egregore-lens.desktop"));
    await fs.writeFile(
      path.join(partialBackupDir, "backed-up.tsv"),
      `applications/egregore-lens.desktop\t${prevDesktop}\n`,
    );
    await fs.writeFile(
      path.join(partialBackupDir, "manifest.env"),
      [
        "PACKAGE_KIND=appimage",
        `DATA_HOME=${dataHome}`,
        "USER_DATA_DIR=",
        "SERVICE_UNIT=",
        `INSTALLED_EXEC=${path.join(fakeHome, ".local", "share", "egregore-lens", "Egregore_Lens.AppImage")}`,
        "INSTALLED_ICON=0",
        "BACKUP_COMPLETE=0",
        "ENV_WRITTEN=0",
        "PACKAGE_INSTALLED=0",
        "HAD_PRIOR_TRAY_AUTOSTART=1",
        "HAD_PRIOR_TRAY_BIN=1",
      ].join("\n") + "\n",
    );
    // Unbacked live files that must NOT be deleted when BACKUP_COMPLETE=0.
    const unbackedEnv = "LENS_DATA_HOME=/preexisting/unbacked\n";
    await fs.mkdir(path.dirname(envFile), { recursive: true });
    await fs.writeFile(envFile, unbackedEnv);
    const partialRollbackRes = spawnSync(
      "bash",
      [scriptPath, "rollback", "--backup", partialBackupDir, "--no-launch"],
      {
        env: { HOME: fakeHome, PATH: "/usr/bin:/bin" },
        encoding: "utf8",
      },
    );
    assert.equal(partialRollbackRes.status, 0, partialRollbackRes.stderr || partialRollbackRes.stdout);
    assert.equal(await fs.readFile(prevDesktop, "utf8"), prevDesktopContent);
    assert.equal(await fs.readFile(envFile, "utf8"), unbackedEnv);
    await fs.rm(envFile);

    // Missing backed-up.tsv must fail closed before deleting any live files.
    const missingInvDir = path.join(tmp, "backup-missing-inventory");
    await fs.mkdir(missingInvDir, { recursive: true });
    await fs.writeFile(
      path.join(missingInvDir, "manifest.env"),
      "PACKAGE_KIND=appimage\nBACKUP_COMPLETE=1\nENV_WRITTEN=1\nPACKAGE_INSTALLED=1\n",
    );
    const missingInvRes = spawnSync(
      "bash",
      [scriptPath, "rollback", "--backup", missingInvDir, "--no-launch"],
      {
        env: { HOME: fakeHome, PATH: "/usr/bin:/bin" },
        encoding: "utf8",
      },
    );
    assert.notEqual(missingInvRes.status, 0, "missing backed-up.tsv must fail closed");
    assert.equal(await fs.readFile(prevDesktop, "utf8"), prevDesktopContent);
    assert.equal(await fs.readFile(prevAutostart, "utf8"), prevAutostartContent);

    const fakeDeb = path.join(tmp, "egregore-lens_0.1.20_amd64.deb");
    await fs.writeFile(fakeDeb, "not-a-real-deb");

    // Pre-existing .deb in installed OR unpacked state must be refused BEFORE creating any backup or mutating files.
    for (const [label, statusLine] of [
      ["installed", "install ok installed"],
      ["unpacked", "install ok unpacked"],
    ]) {
      const fakeBinExistingDeb = path.join(tmp, `fake-bin-existing-deb-${label}`);
      const existingDebAptLog = path.join(tmp, `existing-deb-apt-${label}.log`);
      await fs.mkdir(fakeBinExistingDeb, { recursive: true });
      await fs.writeFile(
        path.join(fakeBinExistingDeb, "dpkg-query"),
        `#!/bin/sh\necho '${statusLine}'\nexit 0\n`,
        { mode: 0o755 },
      );
      await fs.writeFile(
        path.join(fakeBinExistingDeb, "sudo"),
        '#!/bin/sh\nexec "$@"\n',
        { mode: 0o755 },
      );
      await fs.writeFile(
        path.join(fakeBinExistingDeb, "apt-get"),
        `#!/bin/sh\necho "$*" >> "${existingDebAptLog}"\nexit 42\n`,
        { mode: 0o755 },
      );
      const refusedBackupDir = path.join(tmp, `backup-refused-existing-deb-${label}`);
      const refusedInstallRes = spawnSync(
        "bash",
        [
          scriptPath,
          "install",
          "--package",
          fakeDeb,
          "--data-home",
          dataHome,
          "--backup-dir",
          refusedBackupDir,
          "--no-launch",
        ],
        {
          env: { HOME: fakeHome, PATH: `${fakeBinExistingDeb}:/usr/bin:/bin` },
          encoding: "utf8",
        },
      );
      assert.notEqual(refusedInstallRes.status, 0, `pre-existing ${label} deb must be refused`);
      assert.match(refusedInstallRes.stderr, /already installed/);
      assert.equal(await fs.access(refusedBackupDir).then(() => true).catch(() => false), false);
      assert.equal(await fs.access(existingDebAptLog).then(() => true).catch(() => false), false);
      assert.equal(await fs.readFile(prevDesktop, "utf8"), prevDesktopContent);
      assert.equal(await fs.readFile(prevAutostart, "utf8"), prevAutostartContent);
    }

    // Unexpected dpkg-query error (exit 2) must fail closed before mutating any files.
    const fakeBinDpkgErr = path.join(tmp, "fake-bin-dpkg-err");
    await fs.mkdir(fakeBinDpkgErr, { recursive: true });
    await fs.writeFile(
      path.join(fakeBinDpkgErr, "dpkg-query"),
      "#!/bin/sh\necho 'dpkg-query: error: corrupt status file' >&2\nexit 2\n",
      { mode: 0o755 },
    );
    const dpkgErrBackupDir = path.join(tmp, "backup-dpkg-err");
    const dpkgErrRes = spawnSync(
      "bash",
      [
        scriptPath,
        "install",
        "--package",
        fakeDeb,
        "--data-home",
        dataHome,
        "--backup-dir",
        dpkgErrBackupDir,
        "--no-launch",
      ],
      {
        env: { HOME: fakeHome, PATH: `${fakeBinDpkgErr}:/usr/bin:/bin` },
        encoding: "utf8",
      },
    );
    assert.notEqual(dpkgErrRes.status, 0, "unexpected dpkg-query error must fail closed");
    assert.match(dpkgErrRes.stderr, /dpkg-query failed/);
    assert.equal(await fs.access(dpkgErrBackupDir).then(() => true).catch(() => false), false);

    // Failed .deb install on a clean system (absent -> apt fails without unpacking)
    // under a non-English caller locale (LANGUAGE=fr LC_ALL=C.UTF-8) must still
    // run dpkg-query under LC_ALL=C, leave a usable rollback backup, and never invoke apt-get remove.
    const fakeBin = path.join(tmp, "fake-bin");
    const failedDebAptLog = path.join(tmp, "failed-deb-apt.log");
    await fs.mkdir(fakeBin, { recursive: true });
    await fs.writeFile(
      path.join(fakeBin, "dpkg-query"),
      `#!/bin/sh
if [ "\${LC_ALL:-}" = "C" ] && [ -z "\${LANGUAGE:-}" ]; then
  echo 'dpkg-query: no packages found matching egregore-lens' >&2
else
  echo 'dpkg-query: aucun paquet ne correspond à egregore-lens' >&2
fi
exit 1
`,
      { mode: 0o755 },
    );
    await fs.writeFile(path.join(fakeBin, "sudo"), '#!/bin/sh\nexec "$@"\n', { mode: 0o755 });
    await fs.writeFile(
      path.join(fakeBin, "apt-get"),
      `#!/bin/sh\necho "$*" >> "${failedDebAptLog}"\nexit 42\n`,
      { mode: 0o755 },
    );
    const failedBackupDir = path.join(tmp, "backup-failed-deb");

    const failInstallRes = spawnSync(
      "bash",
      [
        scriptPath,
        "install",
        "--package",
        fakeDeb,
        "--data-home",
        dataHome,
        "--backup-dir",
        failedBackupDir,
        "--no-launch",
      ],
      {
        env: { HOME: fakeHome, PATH: `${fakeBin}:/usr/bin:/bin`, LANGUAGE: "fr", LC_ALL: "C.UTF-8" },
        encoding: "utf8",
      },
    );
    assert.notEqual(failInstallRes.status, 0, "failed apt-get must fail install");
    assert.doesNotMatch(failInstallRes.stderr, /dpkg-query failed/);

    // A dpkg-query error during rollback MUST abort BEFORE deleting launcher.env or any live file.
    const rollbackDpkgErrRes = spawnSync(
      "bash",
      [scriptPath, "rollback", "--backup", failedBackupDir, "--no-launch"],
      {
        env: { HOME: fakeHome, PATH: `${fakeBinDpkgErr}:/usr/bin:/bin` },
        encoding: "utf8",
      },
    );
    assert.notEqual(rollbackDpkgErrRes.status, 0, "dpkg-query error during rollback must abort");
    assert.match(rollbackDpkgErrRes.stderr, /dpkg-query failed/);
    assert.equal(await fs.access(envFile).then(() => true).catch(() => false), true, "launcher.env must stay intact when rollback dpkg-query fails");

    // Rollback recovers backed-up desktop/tray files and removes launcher.env without invoking apt-get remove.
    const recoverRes = spawnSync(
      "bash",
      [scriptPath, "rollback", "--backup", failedBackupDir, "--no-launch"],
      {
        env: { HOME: fakeHome, PATH: `${fakeBin}:/usr/bin:/bin`, LANGUAGE: "fr", LC_ALL: "C.UTF-8" },
        encoding: "utf8",
      },
    );
    assert.equal(recoverRes.status, 0, recoverRes.stderr || recoverRes.stdout);
    const aptLogContent = await fs.readFile(failedDebAptLog, "utf8");
    assert.doesNotMatch(aptLogContent, /\bremove\b/);
    assert.equal(await fs.readFile(prevDesktop, "utf8"), prevDesktopContent);
    assert.equal(await fs.readFile(prevAutostart, "utf8"), prevAutostartContent);
    assert.equal(await fs.access(envFile).then(() => true).catch(() => false), false);
    assert.equal(await fs.readFile(sentinel, "utf8"), "unchanged-data");

    // Failed .deb install that leaves an unpacked package MUST trigger apt-get remove during rollback.
    const fakeBinUnpacked = path.join(tmp, "fake-bin-unpacked-after-apt");
    const unpackedStateFile = path.join(tmp, "unpacked-deb.state");
    const unpackedAptLog = path.join(tmp, "unpacked-deb-apt.log");
    await fs.mkdir(fakeBinUnpacked, { recursive: true });
    await fs.writeFile(
      path.join(fakeBinUnpacked, "dpkg-query"),
      `#!/bin/sh
if [ -f "${unpackedStateFile}" ]; then
  cat "${unpackedStateFile}"
  exit 0
fi
echo 'dpkg-query: no packages found matching egregore-lens' >&2
exit 1
`,
      { mode: 0o755 },
    );
    await fs.writeFile(path.join(fakeBinUnpacked, "sudo"), '#!/bin/sh\nexec "$@"\n', { mode: 0o755 });
    await fs.writeFile(
      path.join(fakeBinUnpacked, "apt-get"),
      `#!/bin/sh
echo "$*" >> "${unpackedAptLog}"
case "$1" in
  install)
    echo 'install ok unpacked' > "${unpackedStateFile}"
    exit 100
    ;;
  remove)
    rm -f "${unpackedStateFile}"
    exit 0
    ;;
esac
exit 1
`,
      { mode: 0o755 },
    );
    const unpackedBackupDir = path.join(tmp, "backup-unpacked-after-apt");
    const unpackedInstallRes = spawnSync(
      "bash",
      [
        scriptPath,
        "install",
        "--package",
        fakeDeb,
        "--data-home",
        dataHome,
        "--backup-dir",
        unpackedBackupDir,
        "--no-launch",
      ],
      {
        env: { HOME: fakeHome, PATH: `${fakeBinUnpacked}:/usr/bin:/bin` },
        encoding: "utf8",
      },
    );
    assert.notEqual(unpackedInstallRes.status, 0, "apt-get leaving unpacked package must fail install");
    const unpackedRollbackRes = spawnSync(
      "bash",
      [scriptPath, "rollback", "--backup", unpackedBackupDir, "--no-launch"],
      {
        env: { HOME: fakeHome, PATH: `${fakeBinUnpacked}:/usr/bin:/bin` },
        encoding: "utf8",
      },
    );
    assert.equal(unpackedRollbackRes.status, 0, unpackedRollbackRes.stderr || unpackedRollbackRes.stdout);
    const unpackedAptLogContent = await fs.readFile(unpackedAptLog, "utf8");
    assert.match(unpackedAptLogContent, /remove -y egregore-lens/);
    assert.equal(await fs.access(unpackedStateFile).then(() => true).catch(() => false), false);
    assert.equal(await fs.readFile(prevDesktop, "utf8"), prevDesktopContent);
    assert.equal(await fs.readFile(prevAutostart, "utf8"), prevAutostartContent);
    assert.equal(await fs.access(envFile).then(() => true).catch(() => false), false);

    // Failed cp during tray snapshot must abort immediately without appending a missing entry or moving live files.
    const fakeBinBadCp = path.join(tmp, "fake-bin-bad-cp");
    await fs.mkdir(fakeBinBadCp, { recursive: true });
    await fs.writeFile(path.join(fakeBinBadCp, "cp"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const badCpBackupDir = path.join(tmp, "backup-bad-cp");
    const badCpRes = spawnSync(
      "bash",
      [
        scriptPath,
        "install",
        "--package",
        fakeAppImage,
        "--data-home",
        dataHome,
        "--backup-dir",
        badCpBackupDir,
        "--no-launch",
      ],
      {
        env: { HOME: fakeHome, PATH: `${fakeBinBadCp}:/usr/bin:/bin` },
        encoding: "utf8",
      },
    );
    assert.notEqual(badCpRes.status, 0, "failed cp snapshot must abort install");
    assert.match(badCpRes.stderr, /failed to snapshot/);
    assert.equal(await fs.readFile(path.join(badCpBackupDir, "backed-up.tsv"), "utf8"), "");
    assert.equal(await fs.readFile(prevDesktop, "utf8"), prevDesktopContent);
    assert.equal(await fs.readFile(prevAutostart, "utf8"), prevAutostartContent);
    assert.equal(await fs.access(envFile).then(() => true).catch(() => false), false);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
