import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { renderPrermScript } from "./build-electron-deb.mjs";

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
