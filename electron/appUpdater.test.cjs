"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const crypto = require("node:crypto");
const EventEmitter = require("node:events");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");

const { profileOf } = require("./closingLens.cjs");

const {
  PENDING_UPDATE_CONFIRM_FILE,
  PENDING_UPDATE_FILE,
  STATIC_USER_AGENT,
  compareVersions,
  createAppUpdater,
  parseExpectedSha256,
  renderLinuxAppImageApplyScript,
  renderWindowsApplyScript,
  selectBestUpdateRelease,
  summarizeReleaseNotes,
  validateRemoteUrl,
} = require("./appUpdater.cjs");

function makeTempDir(prefix = "lens-updater-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sha256Hex(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

async function startTestHttpServer(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function startFakeDaemonIpc(nexusHome, rosterResponse) {
  const sockPath = path.join(nexusHome, "daemon-ipc.sock");
  fs.writeFileSync(
    path.join(nexusHome, "daemon-ipc-endpoint.json"),
    JSON.stringify({
      version: 1,
      path: sockPath,
      token: "ipc-test-token",
      daemonBootId: "boot-test",
    }),
  );
  const server = net.createServer((socket) => {
    let buf = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (buf.length < 4) return;
      const len = buf.readUInt32BE(0);
      if (buf.length < 4 + len) return;
      const req = JSON.parse(buf.subarray(4, 4 + len).toString("utf8"));
      const body = Buffer.from(
        JSON.stringify({
          version: 1,
          requestId: req.requestId,
          result: req.call.method === "local.operator.proof.register" ? {
            daemonBootId: "boot-test",
            attestation: {
              daemonBootId: "boot-test", pid: process.pid, pubkey: req.call.params.pubkey,
              issuedAtMs: Date.now(), expiresAtMs: Date.now() + 600_000, sig: "fixture",
            },
          } : rosterResponse,
        }),
      );
      const head = Buffer.alloc(4);
      head.writeUInt32BE(body.length);
      socket.write(Buffer.concat([head, body]));
      socket.end();
    });
  });
  await new Promise((resolve) => server.listen(sockPath, resolve));
  return () => new Promise((resolve) => server.close(resolve));
}

test("semver comparison, channel filtering, asset matching, and plain release notes", () => {
  assert.equal(compareVersions("0.1.19", "0.1.20-canary.1"), -1);
  assert.equal(compareVersions("0.1.20-canary.1", "0.1.20-canary.2"), -1);
  assert.equal(compareVersions("0.1.20-canary.2", "0.1.20"), -1);
  assert.equal(compareVersions("0.1.20", "0.1.21-canary.1"), -1);
  assert.equal(compareVersions("0.1.20", "0.1.20-canary.1"), 1);

  const releases = [
    {
      tag_name: "v0.1.22-canary.1",
      draft: true,
      prerelease: true,
      assets: [
        { name: "Egregore_Lens-0.1.22-win32-x64-setup.exe", size: 100, browser_download_url: "https://github.com/a" },
        { name: "Egregore_Lens-0.1.22-win32-x64-setup.exe.sha256", size: 80, browser_download_url: "https://github.com/b" },
      ],
    },
    {
      tag_name: "v0.1.21-canary.1",
      draft: false,
      prerelease: true,
      name: "Egregore Lens 0.1.21 (Windows Canary 1)",
      body: "A canary build.\n\n**Closing Lens no longer stops your agents.**\n\n## Install\n\nRun setup.exe",
      assets: [
        { name: "TRIAL-NOT-FOR-DISTRIBUTION-Egregore_Lens-0.1.21-win32-x64-setup.exe", size: 100, browser_download_url: "https://github.com/trial" },
        { name: "Egregore_Lens-0.1.21-win32-x64-setup.exe", size: 200, browser_download_url: "https://github.com/real.exe" },
        { name: "Egregore_Lens-0.1.21-win32-x64-setup.exe.sha256", size: 90, browser_download_url: "https://github.com/real.sha256" },
      ],
    },
  ];

  // Pre-1.0 accepts prerelease canaries, skips draft and TRIAL assets, strips ## Install
  const pick = selectBestUpdateRelease(releases, {
    currentVersion: "0.1.20",
    installKind: "windows_nsis",
    arch: "x64",
  });
  assert.equal(pick.version, "0.1.21-canary.1");
  assert.equal(pick.assetName, "Egregore_Lens-0.1.21-win32-x64-setup.exe");
  assert.equal(pick.assetUrl, "https://github.com/real.exe");
  assert.ok(pick.notes.includes("Closing Lens no longer stops your agents."));
  assert.ok(!pick.notes.includes("Run setup.exe"));

  // Stable 1.0+ ignores prereleases by default
  const stablePick = selectBestUpdateRelease(
    [{ ...releases[1], tag_name: "v1.1.0-canary.1", assets: releases[1].assets.map((a) => ({ ...a, name: a.name.replace("0.1.21", "1.1.0") })) }],
    { currentVersion: "1.0.0", installKind: "windows_nsis", arch: "x64" },
  );
  assert.equal(stablePick, null);

  // Checksum parsing requires exact match and rejects conflicting duplicates
  const goodDigest = "a".repeat(64);
  assert.equal(
    parseExpectedSha256(`${goodDigest}  Egregore_Lens-0.1.21-win32-x64-setup.exe\n`, "Egregore_Lens-0.1.21-win32-x64-setup.exe"),
    goodDigest,
  );
  assert.equal(
    parseExpectedSha256(
      `${goodDigest}  Egregore_Lens-0.1.21-win32-x64-setup.exe\n${"b".repeat(64)}  Egregore_Lens-0.1.21-win32-x64-setup.exe\n`,
      "Egregore_Lens-0.1.21-win32-x64-setup.exe",
    ),
    null,
  );

  // URL validator blocks plain HTTP and untrusted hosts
  assert.throws(() => validateRemoteUrl("http://github.com/egregore-io/egregore-lens"), /HTTPS/);
  assert.throws(() => validateRemoteUrl("https://evil.example.com/setup.exe"), /Untrusted/);
  assert.equal(validateRemoteUrl("https://api.github.com/repos/egregore-io/egregore-lens/releases").hostname, "api.github.com");

  assert.equal(summarizeReleaseNotes("### New\n- [Faster chat](https://example.com)\n```sh\ncurl x\n```\n## Checksums\nabcd"), "New\n• Faster chat");
});

test("version check sends zero identifying headers and download verifies SHA-256 and Ed25519 signature", async () => {
  const tmp = makeTempDir();
  const payload = Buffer.from("MZ-fake-windows-installer-payload-0.1.21");
  const digest = sha256Hex(payload);
  const assetName = "Egregore_Lens-0.1.21-win32-x64-setup.exe";
  const checksumLine = `${digest}  ${assetName}\n`;
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const publicPem = publicKey.export({ type: "spki", format: "pem" }).toString("utf8");
  const validSig = crypto.sign(null, Buffer.from(checksumLine, "utf8"), privateKey);
  const observedHeaders = [];

  const srv = await startTestHttpServer((req, res) => {
    observedHeaders.push({ url: req.url, headers: { ...req.headers } });
    if (req.url === "/releases") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify([
          {
            tag_name: "v0.1.21-canary.1",
            name: "Egregore Lens 0.1.21",
            draft: false,
            prerelease: true,
            body: "One-click updates now work cleanly.",
            assets: [
              { name: assetName, size: payload.length, browser_download_url: `${srv.baseUrl}/download/setup.exe` },
              { name: `${assetName}.sha256`, size: checksumLine.length, browser_download_url: `${srv.baseUrl}/download/setup.sha256` },
              { name: `${assetName}.sha256.sig`, size: validSig.length, browser_download_url: `${srv.baseUrl}/download/setup.sig` },
            ],
          },
        ]),
      );
      return;
    }
    if (req.url === "/download/setup.sha256") {
      res.writeHead(200);
      res.end(checksumLine);
      return;
    }
    if (req.url === "/download/setup.sig") {
      res.writeHead(200);
      res.end(validSig.toString("base64"));
      return;
    }
    if (req.url === "/download/setup.exe") {
      res.writeHead(200, { "content-length": String(payload.length) });
      res.end(payload);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    const updater = createAppUpdater({
      currentVersion: "0.1.20",
      userDataDir: tmp,
      platform: "win32",
      arch: "x64",
      isPackaged: true,
      execPath: "C:\\Users\\demo\\AppData\\Local\\Programs\\Egregore Lens\\egregore-lens.exe",
      feedUrl: `${srv.baseUrl}/releases`,
      allowInsecureLocalhost: true,
      trustedPublicKeysPem: [publicPem],
      requireSignature: true,
    });

    const checked = await updater.checkForUpdates();
    assert.equal(checked.status, "available");
    assert.equal(checked.available.version, "0.1.21-canary.1");
    // Privacy: only static User-Agent and Accept header; zero cookies, auth, or machine IDs
    const checkReq = observedHeaders[0];
    assert.equal(checkReq.headers["user-agent"], STATIC_USER_AGENT);
    assert.equal(checkReq.headers.cookie, undefined);
    assert.equal(checkReq.headers.authorization, undefined);

    const downloaded = await updater.downloadAndVerifyUpdate();
    assert.equal(downloaded.status, "ready");
    assert.equal(downloaded.ready, true);
    assert.equal(downloaded.signatureStatus, "verified");
    assert.equal(downloaded.error, null);
  } finally {
    await srv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("corrupted download, bad signature, and untrusted redirect fail closed and clean staged files", async () => {
  const tmp = makeTempDir();
  const goodPayload = Buffer.from("MZ-good-payload-for-checksum");
  const badPayload = Buffer.from("MZ-tampered-payload-not-same");
  const digest = sha256Hex(goodPayload);
  const assetName = "Egregore_Lens-0.1.21-win32-x64-setup.exe";
  const checksumLine = `${digest}  ${assetName}\n`;
  const { publicKey } = crypto.generateKeyPairSync("ed25519");
  const publicPem = publicKey.export({ type: "spki", format: "pem" }).toString("utf8");
  let mode = "corrupt";

  const srv = await startTestHttpServer((req, res) => {
    if (req.url === "/releases") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify([
          {
            tag_name: "v0.1.21-canary.1",
            draft: false,
            prerelease: true,
            assets: [
              { name: assetName, size: goodPayload.length, browser_download_url: `${srv.baseUrl}/download/setup.exe` },
              { name: `${assetName}.sha256`, size: checksumLine.length, browser_download_url: `${srv.baseUrl}/download/setup.sha256` },
              { name: `${assetName}.sha256.sig`, size: 64, browser_download_url: `${srv.baseUrl}/download/setup.sig` },
            ],
          },
        ]),
      );
      return;
    }
    if (req.url === "/download/setup.sha256") {
      res.writeHead(200);
      res.end(checksumLine);
      return;
    }
    if (req.url === "/download/setup.sig") {
      res.writeHead(200);
      res.end(Buffer.alloc(64, 0x42).toString("base64")); // invalid signature
      return;
    }
    if (req.url === "/download/setup.exe") {
      if (mode === "redirect_untrusted") {
        res.writeHead(302, { location: "https://evil.example.com/setup.exe" });
        res.end();
        return;
      }
      if (mode === "corrupt") {
        res.writeHead(200, { "content-length": String(badPayload.length) });
        res.end(badPayload);
        return;
      }
      res.writeHead(200, { "content-length": String(goodPayload.length) });
      res.end(goodPayload);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    const updater = createAppUpdater({
      currentVersion: "0.1.20",
      userDataDir: tmp,
      platform: "win32",
      arch: "x64",
      isPackaged: true,
      execPath: "C:\\Lens\\egregore-lens.exe",
      feedUrl: `${srv.baseUrl}/releases`,
      allowInsecureLocalhost: true,
      trustedPublicKeysPem: [publicPem],
      requireSignature: true,
    });

    // 1. Corrupted bytes fail SHA-256 check and leave no .part or final installer
    const corruptRes = await updater.downloadAndVerifyUpdate();
    assert.equal(corruptRes.status, "failed");
    assert.equal(corruptRes.ready, false);
    assert.match(corruptRes.error, /SHA-256|incomplete/i);
    const stagedFiles = fs.readdirSync(path.join(tmp, "updates", "0.1.21-canary.1"));
    assert.deepEqual(stagedFiles, []);

    // 2. Valid SHA-256 but invalid Ed25519 signature fails closed and removes .part
    mode = "bad_sig";
    const badSigRes = await updater.downloadAndVerifyUpdate();
    assert.equal(badSigRes.status, "failed");
    assert.equal(badSigRes.ready, false);
    assert.match(badSigRes.error, /signature/i);
    assert.deepEqual(fs.readdirSync(path.join(tmp, "updates", "0.1.21-canary.1")), []);

    // 3. Untrusted redirect host is refused
    mode = "redirect_untrusted";
    const redirRes = await updater.downloadAndVerifyUpdate();
    assert.equal(redirRes.status, "failed");
    assert.match(redirRes.error, /Untrusted/i);
  } finally {
    await srv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("install never interrupts active agent work without confirmation, checks TOCTOU, and writes Windows handoff", async () => {
  const tmp = makeTempDir();
  const nexusHome = path.join(tmp, "nexus-home");
  fs.mkdirSync(nexusHome, { recursive: true });
  const payload = Buffer.from("MZ-verified-setup-exe-bytes");
  const digest = sha256Hex(payload);
  const assetName = "Egregore_Lens-0.1.21-win32-x64-setup.exe";
  const checksumLine = `${digest}  ${assetName}\n`;

  const srv = await startTestHttpServer((req, res) => {
    if (req.url === "/releases") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify([
          {
            tag_name: "v0.1.21-canary.1",
            draft: false,
            prerelease: true,
            assets: [
              { name: assetName, size: payload.length, browser_download_url: `${srv.baseUrl}/setup.exe` },
              { name: `${assetName}.sha256`, size: checksumLine.length, browser_download_url: `${srv.baseUrl}/setup.sha256` },
            ],
          },
        ]),
      );
      return;
    }
    if (req.url === "/setup.sha256") {
      res.writeHead(200);
      res.end(checksumLine);
      return;
    }
    res.writeHead(200, { "content-length": String(payload.length) });
    res.end(payload);
  });

  let stopDaemon = await startFakeDaemonIpc(nexusHome, {
    agents: [{ kind: "agent", computer: "local", agentId: "a_worker", name: "builder", turnActive: true, backgroundTasks: 0 }],
  });

  const spawned = [];
  let flushed = false;
  let quitCalled = false;

  try {
    const updater = createAppUpdater({
      currentVersion: "0.1.20",
      userDataDir: tmp,
      nexusHome,
      platform: "win32",
      arch: "x64",
      isPackaged: true,
      execPath: "C:\\Users\\demo\\AppData\\Local\\Programs\\Egregore Lens\\egregore-lens.exe",
      env: { __NV_PRIME_RENDER_OFFLOAD: "1", LENS_GRAPHICS_ENV_APPLIED: "1" },
      feedUrl: `${srv.baseUrl}/releases`,
      allowInsecureLocalhost: true,
      flushStorage: () => {
        flushed = true;
      },
      quitApp: () => {
        quitCalled = true;
      },
      spawnFn: (cmd, args, opts) => {
        spawned.push({ cmd, args, opts });
        const emitter = new EventEmitter();
        emitter.unref = () => {};
        process.nextTick(() => emitter.emit("spawn"));
        return emitter;
      },
    });

    await updater.downloadAndVerifyUpdate();

    // 1. Active agent working -> refuses immediate install without asking
    const busyRes = await updater.installReadyUpdate({ force: false });
    assert.equal(busyRes.ok, false);
    assert.equal(busyRes.needsConfirmation, true);
    assert.equal(busyRes.reason, "agents_working");
    assert.equal(busyRes.activeAgents.length, 1);
    assert.equal(spawned.length, 0);
    assert.equal(quitCalled, false);

    // 2. Explicit user confirmation (force: true) launches Windows handoff script, writes pending-update.json, flushes and quits
    const forcedRes = await updater.installReadyUpdate({ force: true });
    assert.equal(forcedRes.ok, true);
    assert.equal(spawned.length, 1);
    assert.equal(spawned[0].cmd, "powershell.exe");
    assert.ok(spawned[0].args.includes("-File"));
    assert.ok(spawned[0].args.includes("-InstallerPath"));
    assert.equal(spawned[0].opts.cwd, path.dirname(spawned[0].args[spawned[0].args.indexOf("-File") + 1]));
    assert.equal(spawned[0].opts.env.__NV_PRIME_RENDER_OFFLOAD, undefined);
    assert.equal(flushed, true);
    assert.equal(quitCalled, true);

    const pending = JSON.parse(fs.readFileSync(path.join(tmp, PENDING_UPDATE_FILE), "utf8"));
    assert.equal(pending.fromVersion, "0.1.20");
    assert.equal(pending.targetVersion, "0.1.21-canary.1");
    assert.equal(pending.status, "installing");

    // 3. Early startup reconciliation holds off until workbench readiness confirms update
    const nextUpdater = createAppUpdater({
      currentVersion: "0.1.21",
      userDataDir: tmp,
      platform: "win32",
      arch: "x64",
      isPackaged: true,
    });
    assert.equal(nextUpdater.reconcilePendingUpdateOnStartup(), null);
    assert.equal(fs.existsSync(path.join(tmp, PENDING_UPDATE_FILE)), true);
    const okOutcome = nextUpdater.confirmUpdateStartup();
    assert.equal(okOutcome.kind, "updated");
    assert.equal(fs.existsSync(path.join(tmp, PENDING_UPDATE_FILE)), false);

    // 4. Startup reconciliation when installer failed and old version relaunched surfaces plain error
    fs.writeFileSync(
      path.join(tmp, PENDING_UPDATE_FILE),
      JSON.stringify({
        fromVersion: "0.1.20",
        targetVersion: "0.1.21-canary.1",
        status: "failed",
        error: "The installer could not finish updating Egregore Lens (code 2). Your previous version stayed installed.",
      }),
    );
    const oldUpdater = createAppUpdater({
      currentVersion: "0.1.20",
      userDataDir: tmp,
      platform: "win32",
      arch: "x64",
      isPackaged: true,
    });
    const failOutcome = oldUpdater.reconcilePendingUpdateOnStartup();
    assert.equal(failOutcome.kind, "failed");
    assert.match(failOutcome.message, /code 2/);
    assert.equal(oldUpdater.dismissOutcome(), true);
    assert.equal(oldUpdater.getStatus().lastOutcome, null);

    // Ensure apply-update.ps1 contains silent NSIS /S /D= handoff and old-exe relaunch on failure
    const ps = renderWindowsApplyScript();
    assert.match(ps, /\/S \/D=/);
    assert.match(ps, /if \(\$exitCode -eq 0\)[^}]*Start-Process -FilePath \$OldExePath/);
  } finally {
    await stopDaemon();
    await srv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("TOCTOU disk tamper before install is rejected and Linux AppImage swap rolls back on relaunch failure", async () => {
  const tmp = makeTempDir();
  const payload = Buffer.from("#!/bin/sh\necho new-appimage\n");
  const digest = sha256Hex(payload);
  const assetName = "Egregore_Lens-0.1.21-linux-x86_64.AppImage";
  const checksumLine = `${digest}  ${assetName}\n`;
  const appImagePath = path.join(tmp, "Egregore_Lens.AppImage");
  fs.writeFileSync(appImagePath, "#!/bin/sh\necho old-appimage\n", { mode: 0o755 });

  const srv = await startTestHttpServer((req, res) => {
    if (req.url === "/releases") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify([
          {
            tag_name: "v0.1.21-canary.1",
            draft: false,
            prerelease: true,
            assets: [
              { name: assetName, size: payload.length, browser_download_url: `${srv.baseUrl}/app.AppImage` },
              { name: `${assetName}.sha256`, size: checksumLine.length, browser_download_url: `${srv.baseUrl}/app.sha256` },
            ],
          },
        ]),
      );
      return;
    }
    if (req.url === "/app.sha256") {
      res.writeHead(200);
      res.end(checksumLine);
      return;
    }
    res.writeHead(200, { "content-length": String(payload.length) });
    res.end(payload);
  });

  try {
    // 1. TOCTOU tamper detection
    const tamperUpdater = createAppUpdater({
      currentVersion: "0.1.20",
      userDataDir: path.join(tmp, "user-data-tamper"),
      platform: "linux",
      arch: "x64",
      isPackaged: true,
      env: { APPIMAGE: appImagePath },
      feedUrl: `${srv.baseUrl}/releases`,
      allowInsecureLocalhost: true,
      checkWorkingAgentsFn: async () => ({ ok: true, unknown: false, workingAgents: [] }),
    });
    await tamperUpdater.downloadAndVerifyUpdate();
    fs.writeFileSync(path.join(tmp, "user-data-tamper", "updates", "0.1.21-canary.1", assetName), "tampered-after-download");
    const tamperRes = await tamperUpdater.installReadyUpdate();
    assert.equal(tamperRes.ok, false);
    assert.match(tamperRes.error, /changed on disk/i);
    assert.equal(fs.readFileSync(appImagePath, "utf8"), "#!/bin/sh\necho old-appimage\n");

    // 2. AppImage swap rolls back cleanly on spawn error, synchronous throw, and early non-zero exit
    for (const mode of ["async_error", "sync_throw", "early_exit"]) {
      fs.writeFileSync(appImagePath, "#!/bin/sh\necho old-appimage\n", { mode: 0o755 });
      let quitCalled = false;
      const rollbackUpdater = createAppUpdater({
        currentVersion: "0.1.20",
        userDataDir: path.join(tmp, `user-data-rollback-${mode}`),
        platform: "linux",
        arch: "x64",
        isPackaged: true,
        env: { APPIMAGE: appImagePath },
        feedUrl: `${srv.baseUrl}/releases`,
        allowInsecureLocalhost: true,
        handoffGraceMs: 40,
        checkWorkingAgentsFn: async () => ({ ok: true, unknown: false, workingAgents: [] }),
        quitApp: () => {
          quitCalled = true;
        },
        spawnFn: () => {
          if (mode === "sync_throw") {
            throw new Error("EACCES");
          }
          const emitter = new EventEmitter();
          emitter.unref = () => {};
          process.nextTick(() => {
            if (mode === "async_error") {
              emitter.emit("error", new Error("ENOEXEC"));
            } else {
              emitter.emit("spawn");
              setTimeout(() => emitter.emit("exit", 1, null), 10);
            }
          });
          return emitter;
        },
      });
      await rollbackUpdater.downloadAndVerifyUpdate();
      const rollbackRes = await rollbackUpdater.installReadyUpdate();
      assert.equal(rollbackRes.ok, false, `mode=${mode}`);
      assert.match(rollbackRes.error, /restored/i, `mode=${mode}`);
      assert.equal(quitCalled, false, `mode=${mode}`);
      assert.equal(fs.readFileSync(appImagePath, "utf8"), "#!/bin/sh\necho old-appimage\n", `mode=${mode}`);
    }

    // 2b. Helper spawn failure + failed backup restore rename: reports restore failure accurately,
    //     preserves pending-update.json + original backup bytes across both same-process retry
    //     and restart reconciliation.
    {
      const spawnRestoreDir = path.join(tmp, "user-data-spawn-restore-fail");
      const targetApp = path.join(tmp, "SpawnRestoreFail.AppImage");
      const originalBytes = "#!/bin/sh\necho original-good-v0.1.20\n";
      fs.writeFileSync(targetApp, originalBytes, { mode: 0o755 });
      let quitCalled = false;
      let blockRestore = true;
      const failRestoreFs = {
        ...fs,
        renameSync: (src, dst) => {
          if (blockRestore && src.startsWith(`${targetApp}.bak-`) && dst === targetApp) {
            throw Object.assign(new Error("EPERM"), { code: "EPERM" });
          }
          return fs.renameSync(src, dst);
        },
      };
      const updater = createAppUpdater({
        currentVersion: "0.1.20",
        userDataDir: spawnRestoreDir,
        platform: "linux",
        arch: "x64",
        isPackaged: true,
        env: { APPIMAGE: targetApp },
        feedUrl: `${srv.baseUrl}/releases`,
        allowInsecureLocalhost: true,
        checkWorkingAgentsFn: async () => ({ ok: true, unknown: false, workingAgents: [] }),
        fsMod: failRestoreFs,
        quitApp: () => {
          quitCalled = true;
        },
        spawnFn: () => {
          throw new Error("ENOENT");
        },
      });
      await updater.downloadAndVerifyUpdate();
      const res = await updater.installReadyUpdate();
      assert.equal(res.ok, false);
      assert.equal(quitCalled, false);
      assert.match(res.error, /could not be restored automatically/i);
      assert.doesNotMatch(res.error, /previous version was restored/i);
      const savedPending = JSON.parse(
        fs.readFileSync(path.join(spawnRestoreDir, PENDING_UPDATE_FILE), "utf8"),
      );
      const bakPath = savedPending.backupPath;
      assert.ok(bakPath.startsWith(`${targetApp}.bak-`));
      assert.equal(savedPending.status, "failed");
      assert.equal(savedPending.appImagePath, targetApp);
      assert.equal(fs.readFileSync(bakPath, "utf8"), originalBytes);

      // Same-process retry (recheck -> download -> install) must NOT overwrite original backup bytes.
      await updater.checkForUpdates();
      await updater.downloadAndVerifyUpdate();
      assert.equal(updater.getStatus().status, "ready");
      const retryRes = await updater.installReadyUpdate();
      assert.equal(retryRes.ok, false);
      assert.match(retryRes.error, /could not be restored automatically/i);
      const pendingAfterRetry = JSON.parse(
        fs.readFileSync(path.join(spawnRestoreDir, PENDING_UPDATE_FILE), "utf8"),
      );
      assert.equal(pendingAfterRetry.backupPath, bakPath);
      assert.equal(
        fs.readFileSync(bakPath, "utf8"),
        originalBytes,
        "same-process retry must preserve original backup bytes rather than overwriting with unconfirmed binary",
      );

      // Restart reconciliation surfaces failure while retaining pending-update.json and original backup.
      const restartedUpdater = createAppUpdater({
        currentVersion: "0.1.20",
        userDataDir: spawnRestoreDir,
        platform: "linux",
        arch: "x64",
        isPackaged: true,
        env: { APPIMAGE: targetApp },
        feedUrl: `${srv.baseUrl}/releases`,
        allowInsecureLocalhost: true,
        checkWorkingAgentsFn: async () => ({ ok: true, unknown: false, workingAgents: [] }),
        fsMod: failRestoreFs,
        spawnFn: () => {
          throw new Error("ENOENT");
        },
      });
      const restartOutcome = restartedUpdater.reconcilePendingUpdateOnStartup();
      assert.equal(restartOutcome?.kind, "failed");
      assert.equal(
        fs.existsSync(path.join(spawnRestoreDir, PENDING_UPDATE_FILE)),
        true,
        "startup reconciliation must retain pending recovery record while unresolved backup exists",
      );
      assert.equal(fs.readFileSync(bakPath, "utf8"), originalBytes);

      // Subsequent retry after restart when restore succeeds restores the ORIGINAL good bytes.
      blockRestore = false;
      await restartedUpdater.checkForUpdates();
      await restartedUpdater.downloadAndVerifyUpdate();
      const postRestartRetry = await restartedUpdater.installReadyUpdate();
      assert.equal(postRestartRetry.ok, false);
      assert.match(postRestartRetry.error, /previous version was restored/i);
      assert.equal(fs.readFileSync(targetApp, "utf8"), originalBytes);
      assert.equal(fs.existsSync(bakPath), false);
    }

    // 2c. Swap failure (second rename fails after backup created) + failed backup restore rename:
    //     reports restore failure accurately and preserves pending recovery paths on disk.
    {
      const swapRestoreDir = path.join(tmp, "user-data-swap-restore-fail");
      const targetApp = path.join(tmp, "SwapRestoreFail.AppImage");
      const originalBytes = "#!/bin/sh\necho original-swap-v0.1.20\n";
      fs.writeFileSync(targetApp, originalBytes, { mode: 0o755 });
      let quitCalled = false;
      const failSwapAndRestoreFs = {
        ...fs,
        renameSync: (src, dst) => {
          if (src.startsWith(`${targetApp}.new-`) && dst === targetApp) {
            throw Object.assign(new Error("EXDEV"), { code: "EXDEV" });
          }
          if (src.startsWith(`${targetApp}.bak-`) && dst === targetApp) {
            throw Object.assign(new Error("EPERM"), { code: "EPERM" });
          }
          return fs.renameSync(src, dst);
        },
      };
      const updater = createAppUpdater({
        currentVersion: "0.1.20",
        userDataDir: swapRestoreDir,
        platform: "linux",
        arch: "x64",
        isPackaged: true,
        env: { APPIMAGE: targetApp },
        feedUrl: `${srv.baseUrl}/releases`,
        allowInsecureLocalhost: true,
        checkWorkingAgentsFn: async () => ({ ok: true, unknown: false, workingAgents: [] }),
        fsMod: failSwapAndRestoreFs,
        quitApp: () => {
          quitCalled = true;
        },
      });
      await updater.downloadAndVerifyUpdate();
      const res = await updater.installReadyUpdate();
      assert.equal(res.ok, false);
      assert.equal(quitCalled, false);
      assert.match(res.error, /could not be restored automatically/i);
      assert.doesNotMatch(res.error, /stayed intact/i);
      const savedPending = JSON.parse(
        fs.readFileSync(path.join(swapRestoreDir, PENDING_UPDATE_FILE), "utf8"),
      );
      const bakPath = savedPending.backupPath;
      assert.ok(bakPath.startsWith(`${targetApp}.bak-`));
      assert.equal(savedPending.status, "failed");
      assert.equal(savedPending.appImagePath, targetApp);
      assert.equal(fs.readFileSync(bakPath, "utf8"), originalBytes);
    }

    // 3. Delayed flush + held single-instance profile lock: markClosing runs BEFORE exit-aware
    //    handoff spawns, backup is retained on disk until new version confirms startup.
    fs.writeFileSync(appImagePath, "#!/bin/sh\necho old-appimage\n", { mode: 0o755 });
    const handoffUserData = path.join(tmp, "user-data-handoff");
    fs.mkdirSync(handoffUserData, { recursive: true });
    const fakeProfile = profileOf({
      getPath: () => handoffUserData,
      requestSingleInstanceLock: () => false, // simulates lock still held by exiting Lens
    });
    assert.equal(fakeProfile.take(), "open");

    const order = [];
    const spawnedHandoffs = [];
    let handoffQuit = false;
    const handoffUpdater = createAppUpdater({
      currentVersion: "0.1.20",
      userDataDir: handoffUserData,
      platform: "linux",
      arch: "x64",
      isPackaged: true,
      env: { APPIMAGE: appImagePath },
      feedUrl: `${srv.baseUrl}/releases`,
      allowInsecureLocalhost: true,
      handoffGraceMs: 15,
      checkWorkingAgentsFn: async () => ({ ok: true, unknown: false, workingAgents: [] }),
      flushStorage: async () => {
        await new Promise((r) => setTimeout(r, 20));
        order.push("flushed");
      },
      markClosing: () => {
        fakeProfile.markClosing();
        order.push("marked");
      },
      quitApp: () => {
        order.push("quit");
        handoffQuit = true;
      },
      spawnFn: (cmd, args, opts) => {
        order.push("spawn");
        // Profile must already report "closing" (not "open") before the handoff helper spawns.
        assert.equal(fakeProfile.take(), "closing");
        spawnedHandoffs.push({ cmd, args, opts });
        const emitter = new EventEmitter();
        emitter.unref = () => {};
        process.nextTick(() => emitter.emit("spawn"));
        return emitter;
      },
    });
    await handoffUpdater.downloadAndVerifyUpdate();
    const handoffRes = await handoffUpdater.installReadyUpdate();
    assert.equal(handoffRes.ok, true);
    assert.equal(handoffQuit, true);
    assert.deepEqual(order, ["flushed", "marked", "spawn", "quit"]);
    assert.equal(spawnedHandoffs.length, 1);
    assert.equal(spawnedHandoffs[0].cmd, "/bin/sh");
    const backupPath = spawnedHandoffs[0].args[3];
    assert.ok(backupPath.startsWith(`${appImagePath}.bak-`));
    assert.equal(fs.existsSync(backupPath), true, "backup must remain on disk until new version confirms startup");

    // Early startup reconciliation before createWindow must NOT delete backup or confirm success.
    const nextVersionUpdater = createAppUpdater({
      currentVersion: "0.1.21-canary.1",
      userDataDir: handoffUserData,
      platform: "linux",
      arch: "x64",
      isPackaged: true,
      env: { APPIMAGE: appImagePath },
    });
    assert.equal(nextVersionUpdater.reconcilePendingUpdateOnStartup(), null);
    assert.equal(fs.existsSync(backupPath), true, "backup must remain on disk until workbench readiness");
    assert.equal(
      fs.existsSync(path.join(handoffUserData, PENDING_UPDATE_FILE)),
      true,
      "pending record must remain until workbench readiness",
    );

    // Only workbench readiness confirmation writes confirmPath and cleans up backup & pending.
    const startupOutcome = nextVersionUpdater.confirmUpdateStartup();
    assert.equal(startupOutcome?.kind, "updated");
    assert.equal(fs.existsSync(path.join(handoffUserData, PENDING_UPDATE_CONFIRM_FILE)), true);
    assert.equal(fs.existsSync(backupPath), false, "backup must be removed after workbench readiness");
  } finally {
    await srv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Linux AppImage helper restores on failure after 1s, restores on timeout, and succeeds on slow launch (>1s)", async (t) => {
  if (process.platform === "win32") {
    t.skip("POSIX /bin/sh helper test");
    return;
  }
  const tmp = makeTempDir();
  const scriptPath = path.join(tmp, "apply-appimage-update.sh");
  fs.writeFileSync(scriptPath, renderLinuxAppImageApplyScript(), { mode: 0o700 });

  const runHelper = (args) =>
    new Promise((resolve) => {
      const child = spawn("/bin/sh", [scriptPath, ...args], { stdio: "ignore" });
      child.once("exit", (code) => resolve(code));
    });

  const waitForFile = async (filePath, timeoutMs = 4000) => {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      if (fs.existsSync(filePath)) return true;
      await new Promise((r) => setTimeout(r, 50));
    }
    return false;
  };

  try {
    // 1. Failure AFTER the first second (1.4s -> exit 42 without workbench confirmation):
    //    helper waits past 1s, observes exit, restores backup, records failure, relaunches old AppImage.
    const caseFailDir = path.join(tmp, "fail-after-1s");
    fs.mkdirSync(caseFailDir, { recursive: true });
    const app1 = path.join(caseFailDir, "Lens.AppImage");
    const bak1 = `${app1}.bak-101`;
    const pend1 = path.join(caseFailDir, PENDING_UPDATE_FILE);
    const conf1 = path.join(caseFailDir, PENDING_UPDATE_CONFIRM_FILE);
    const restoredMarker1 = path.join(caseFailDir, "old-relaunched");
    fs.writeFileSync(bak1, `#!/bin/sh\necho old > "${restoredMarker1}"\n`, { mode: 0o755 });
    fs.writeFileSync(app1, "#!/bin/sh\nsleep 1.4\nexit 42\n", { mode: 0o755 });
    fs.writeFileSync(pend1, JSON.stringify({ status: "installing", fromVersion: "0.1.20", targetVersion: "0.1.21" }));

    const rc1 = await runHelper(["99999999", app1, bak1, pend1, conf1, "6"]);
    assert.equal(rc1, 1);
    assert.equal(await waitForFile(restoredMarker1), true, "restored previous AppImage must relaunch");
    assert.equal(fs.existsSync(bak1), false);
    assert.match(fs.readFileSync(app1, "utf8"), /old-relaunched/);
    const pend1After = JSON.parse(fs.readFileSync(pend1, "utf8"));
    assert.equal(pend1After.status, "failed");
    assert.match(pend1After.error, /code 42/);

    // 2. Timeout before workbench confirmation (child hangs >2s without confirmPath):
    //    helper kills hung child, restores backup, records failure, relaunches old AppImage.
    const caseTimeoutDir = path.join(tmp, "timeout-unconfirmed");
    fs.mkdirSync(caseTimeoutDir, { recursive: true });
    const app2 = path.join(caseTimeoutDir, "Lens.AppImage");
    const bak2 = `${app2}.bak-102`;
    const pend2 = path.join(caseTimeoutDir, PENDING_UPDATE_FILE);
    const conf2 = path.join(caseTimeoutDir, PENDING_UPDATE_CONFIRM_FILE);
    const restoredMarker2 = path.join(caseTimeoutDir, "old-relaunched");
    fs.writeFileSync(bak2, `#!/bin/sh\necho old > "${restoredMarker2}"\n`, { mode: 0o755 });
    fs.writeFileSync(app2, "#!/bin/sh\nsleep 30\n", { mode: 0o755 });
    fs.writeFileSync(pend2, JSON.stringify({ status: "installing", fromVersion: "0.1.20", targetVersion: "0.1.21" }));

    const rc2 = await runHelper(["99999999", app2, bak2, pend2, conf2, "2"]);
    assert.equal(rc2, 1);
    assert.equal(await waitForFile(restoredMarker2), true);
    assert.match(fs.readFileSync(app2, "utf8"), /old-relaunched/);
    const pend2After = JSON.parse(fs.readFileSync(pend2, "utf8"));
    assert.equal(pend2After.status, "failed");

    // 3. Slow successful launch (>1s before workbench confirms readiness):
    //    helper keeps waiting past 1s, sees confirmPath at 1.4s, exits 0 without restoring backup.
    const caseSlowDir = path.join(tmp, "slow-success");
    fs.mkdirSync(caseSlowDir, { recursive: true });
    const app3 = path.join(caseSlowDir, "Lens.AppImage");
    const bak3 = `${app3}.bak-103`;
    const pend3 = path.join(caseSlowDir, PENDING_UPDATE_FILE);
    const conf3 = path.join(caseSlowDir, PENDING_UPDATE_CONFIRM_FILE);
    const newAliveMarker = path.join(caseSlowDir, "new-confirmed");
    fs.writeFileSync(bak3, "#!/bin/sh\necho old\n", { mode: 0o755 });
    fs.writeFileSync(
      app3,
      `#!/bin/sh\nsleep 1.4\necho confirmed > "${conf3}"\necho ok > "${newAliveMarker}"\n`,
      { mode: 0o755 },
    );
    fs.writeFileSync(pend3, JSON.stringify({ status: "installing", fromVersion: "0.1.20", targetVersion: "0.1.21" }));

    const rc3 = await runHelper(["99999999", app3, bak3, pend3, conf3, "6"]);
    assert.equal(rc3, 0);
    assert.equal(fs.existsSync(newAliveMarker), true);
    assert.match(fs.readFileSync(app3, "utf8"), /new-confirmed/, "new AppImage must remain installed");
    assert.equal(fs.existsSync(conf3), false, "helper cleans up confirmation marker on exit 0");

    // 4. Failed confirm marker rename preserves pending state + backup (no success outcome),
    //    allowing the real handoff helper to time out and roll back to the previous AppImage.
    const caseMarkerFailDir = path.join(tmp, "marker-rename-fail");
    fs.mkdirSync(caseMarkerFailDir, { recursive: true });
    const app4 = path.join(caseMarkerFailDir, "Lens.AppImage");
    const bak4 = `${app4}.bak-104`;
    const pend4 = path.join(caseMarkerFailDir, PENDING_UPDATE_FILE);
    const conf4 = path.join(caseMarkerFailDir, PENDING_UPDATE_CONFIRM_FILE);
    const restoredMarker4 = path.join(caseMarkerFailDir, "old-relaunched");
    fs.writeFileSync(bak4, `#!/bin/sh\necho old > "${restoredMarker4}"\n`, { mode: 0o755 });
    fs.writeFileSync(app4, "#!/bin/sh\nsleep 30\n", { mode: 0o755 });
    fs.writeFileSync(
      pend4,
      JSON.stringify({
        status: "installing",
        fromVersion: "0.1.20",
        targetVersion: "0.1.21-canary.1",
        appImagePath: app4,
        backupPath: bak4,
        confirmPath: conf4,
      }),
    );
    const failRenameFs = {
      ...fs,
      renameSync: (src, dst) => {
        if (dst === conf4) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
        return fs.renameSync(src, dst);
      },
    };
    const markerFailUpdater = createAppUpdater({
      currentVersion: "0.1.21-canary.1",
      userDataDir: caseMarkerFailDir,
      platform: "linux",
      arch: "x64",
      isPackaged: true,
      env: { APPIMAGE: app4 },
      fsMod: failRenameFs,
    });
    assert.equal(markerFailUpdater.confirmUpdateStartup(), null);
    assert.equal(markerFailUpdater.getStatus().lastOutcome, null);
    assert.equal(fs.existsSync(pend4), true, "pending record must stay on disk if marker write fails");
    assert.equal(fs.existsSync(bak4), true, "backup must stay on disk if marker write fails");
    assert.equal(fs.existsSync(conf4), false);

    // Real helper now times out waiting for confirmPath and rolls back cleanly using retained backup.
    const rc4 = await runHelper(["99999999", app4, bak4, pend4, conf4, "2"]);
    assert.equal(rc4, 1);
    assert.equal(await waitForFile(restoredMarker4), true, "helper must restore and relaunch retained backup");
    assert.match(fs.readFileSync(app4, "utf8"), /old-relaunched/);
    const pend4After = JSON.parse(fs.readFileSync(pend4, "utf8"));
    assert.equal(pend4After.status, "failed");
    assert.match(pend4After.error, /previous version was restored/i);

    // 5. Failed backup restore (missing/unmovable backup) reports restore failure accurately
    //    and does not claim the previous version was restored or relaunch the broken binary.
    const caseRestoreFailDir = path.join(tmp, "restore-fail");
    fs.mkdirSync(caseRestoreFailDir, { recursive: true });
    const app5 = path.join(caseRestoreFailDir, "Lens.AppImage");
    const missingBak5 = `${app5}.bak-105`;
    const pend5 = path.join(caseRestoreFailDir, PENDING_UPDATE_FILE);
    const conf5 = path.join(caseRestoreFailDir, PENDING_UPDATE_CONFIRM_FILE);
    const runCount5 = path.join(caseRestoreFailDir, "runs");
    fs.writeFileSync(app5, `#!/bin/sh\necho x >> "${runCount5}"\nexit 17\n`, { mode: 0o755 });
    fs.writeFileSync(pend5, JSON.stringify({ status: "installing", fromVersion: "0.1.20", targetVersion: "0.1.21" }));

    const rc5 = await runHelper(["99999999", app5, missingBak5, pend5, conf5, "3"]);
    assert.equal(rc5, 1);
    const pend5After = JSON.parse(fs.readFileSync(pend5, "utf8"));
    assert.equal(pend5After.status, "failed");
    assert.match(pend5After.error, /could not be restored automatically/i);
    assert.doesNotMatch(pend5After.error, /previous version was restored/i);
    assert.equal(fs.readFileSync(runCount5, "utf8").trim().split(/\r?\n/).length, 1, "broken binary must not be relaunched when restore fails");

    // 6. Real helper with EXISTING backup + failed restore mv (read-only AppImage directory):
    //    preserves appImagePath + backupPath + failed status through startup reconciliation
    //    and subsequent retry, keeping original backup bytes intact.
    const caseExistingBakDir = path.join(tmp, "existing-backup-mv-fail");
    const existingBakAppDir = path.join(caseExistingBakDir, "apps");
    const existingBakUserDataDir = path.join(caseExistingBakDir, "user-data");
    fs.mkdirSync(existingBakAppDir, { recursive: true });
    fs.mkdirSync(existingBakUserDataDir, { recursive: true });
    const existingBakApp = path.join(existingBakAppDir, "Lens.AppImage");
    const existingBakFile = `${existingBakApp}.bak-106`;
    const existingBakPending = path.join(existingBakUserDataDir, PENDING_UPDATE_FILE);
    const existingBakConfirm = path.join(existingBakUserDataDir, PENDING_UPDATE_CONFIRM_FILE);
    const existingBakOriginalBytes = "#!/bin/sh\necho original-good-shell-case\n";
    fs.writeFileSync(existingBakFile, existingBakOriginalBytes, { mode: 0o755 });
    fs.writeFileSync(existingBakApp, "#!/bin/sh\nexit 19\n", { mode: 0o755 });
    fs.writeFileSync(
      existingBakPending,
      JSON.stringify({
        status: "installing",
        fromVersion: "0.1.20",
        targetVersion: "0.1.21-canary.1",
        appImagePath: existingBakApp,
        backupPath: existingBakFile,
        confirmPath: existingBakConfirm,
      }),
    );

    const existingBakPayload = Buffer.from("#!/bin/sh\necho unconfirmed-retry\n");
    const existingBakDigest = sha256Hex(existingBakPayload);
    const existingBakAsset = "Egregore_Lens-0.1.21-canary.1-linux-x86_64.AppImage";
    const existingBakSum = `${existingBakDigest}  ${existingBakAsset}\n`;
    const existingBakServer = await startTestHttpServer((req, res) => {
      if (req.url === "/releases") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify([
            {
              tag_name: "v0.1.21-canary.1",
              draft: false,
              prerelease: true,
              html_url: "https://github.com/egregore-io/egregore-lens/releases/tag/v0.1.21-canary.1",
              assets: [
                {
                  name: existingBakAsset,
                  size: existingBakPayload.length,
                  browser_download_url: `${existingBakServer.baseUrl}/lens.AppImage`,
                },
                {
                  name: `${existingBakAsset}.sha256`,
                  size: existingBakSum.length,
                  browser_download_url: `${existingBakServer.baseUrl}/lens.AppImage.sha256`,
                },
              ],
            },
          ]),
        );
        return;
      }
      if (req.url === "/lens.AppImage.sha256") {
        res.writeHead(200);
        res.end(existingBakSum);
        return;
      }
      if (req.url === "/lens.AppImage") {
        res.writeHead(200);
        res.end(existingBakPayload);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    try {
      // Make AppImage directory read-only so real `/bin/sh` `mv -f "$backup_path" "$appimage_path"` fails.
      fs.chmodSync(existingBakAppDir, 0o555);
      const existingBakExitCode = await runHelper([
        "99999999",
        existingBakApp,
        existingBakFile,
        existingBakPending,
        existingBakConfirm,
        "3",
      ]);
      assert.equal(existingBakExitCode, 1);
      fs.chmodSync(existingBakAppDir, 0o755);

      assert.equal(fs.existsSync(existingBakFile), true, "original backup must remain on disk when mv fails");
      assert.equal(fs.readFileSync(existingBakFile, "utf8"), existingBakOriginalBytes);
      const existingBakPendingAfter = JSON.parse(fs.readFileSync(existingBakPending, "utf8"));
      assert.equal(existingBakPendingAfter.status, "failed");
      assert.equal(existingBakPendingAfter.appImagePath, existingBakApp);
      assert.equal(existingBakPendingAfter.backupPath, existingBakFile);
      assert.match(existingBakPendingAfter.error, /could not be restored automatically/i);

      // Startup reconciliation retains pending-update.json and original backup bytes.
      let blockExistingBakRestore = true;
      const existingBakRetryFs = {
        ...fs,
        renameSync: (src, dst) => {
          if (blockExistingBakRestore && src === existingBakFile && dst === existingBakApp) {
            throw Object.assign(new Error("EPERM"), { code: "EPERM" });
          }
          return fs.renameSync(src, dst);
        },
      };
      const existingBakUpdater = createAppUpdater({
        currentVersion: "0.1.20-canary.1",
        userDataDir: existingBakUserDataDir,
        platform: "linux",
        arch: "x64",
        isPackaged: true,
        env: { APPIMAGE: existingBakApp },
        feedUrl: `${existingBakServer.baseUrl}/releases`,
        allowInsecureLocalhost: true,
        includePrerelease: true,
        checkWorkingAgentsFn: async () => ({ ok: true, unknown: false, workingAgents: [] }),
        fsMod: existingBakRetryFs,
        spawnFn: () => {
          throw new Error("ENOENT");
        },
      });
      const existingBakOutcome = existingBakUpdater.reconcilePendingUpdateOnStartup();
      assert.equal(existingBakOutcome?.kind, "failed");
      assert.equal(
        fs.existsSync(existingBakPending),
        true,
        "startup reconciliation must preserve pending record after shell mv failure",
      );
      assert.equal(fs.readFileSync(existingBakFile, "utf8"), existingBakOriginalBytes);

      // Retry while restore is still blocked preserves original backup path & bytes.
      const firstCheck = await existingBakUpdater.checkForUpdates();
      assert.equal(firstCheck.status, "available");
      const firstDownload = await existingBakUpdater.downloadAndVerifyUpdate();
      assert.equal(firstDownload.status, "ready");
      const firstRetry = await existingBakUpdater.installReadyUpdate();
      assert.equal(firstRetry.ok, false);
      assert.match(firstRetry.error, /could not be restored automatically/i);
      const pendingAfterFirstRetry = JSON.parse(fs.readFileSync(existingBakPending, "utf8"));
      assert.equal(pendingAfterFirstRetry.backupPath, existingBakFile);
      assert.equal(fs.readFileSync(existingBakFile, "utf8"), existingBakOriginalBytes);

      // Subsequent retry when restore succeeds restores the ORIGINAL good bytes.
      blockExistingBakRestore = false;
      const secondCheck = await existingBakUpdater.checkForUpdates();
      assert.ok(secondCheck.status === "available" || secondCheck.status === "ready");
      const secondDownload = await existingBakUpdater.downloadAndVerifyUpdate();
      assert.equal(secondDownload.status, "ready");
      const secondRetry = await existingBakUpdater.installReadyUpdate();
      assert.equal(secondRetry.ok, false);
      assert.match(secondRetry.error, /previous version was restored/i);
      assert.equal(fs.readFileSync(existingBakApp, "utf8"), existingBakOriginalBytes);
      assert.equal(fs.existsSync(existingBakFile), false);
    } finally {
      try {
        fs.chmodSync(existingBakAppDir, 0o755);
      } catch {
        // ignore
      }
      await existingBakServer.close();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("concurrent installReadyUpdate calls reserve before awaiting roster and linux_deb is manual-only", async () => {
  const tmp = makeTempDir();
  const payload = Buffer.from("MZ-concurrent-test-payload");
  const digest = sha256Hex(payload);
  const winAsset = "Egregore_Lens-0.1.21-win32-x64-setup.exe";
  const winSum = `${digest}  ${winAsset}\n`;
  const debAsset = "egregore-lens_0.1.21_amd64.deb";
  const debSum = `${digest}  ${debAsset}\n`;

  const srv = await startTestHttpServer((req, res) => {
    if (req.url === "/releases") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify([
          {
            tag_name: "v0.1.21-canary.1",
            draft: false,
            prerelease: true,
            html_url: "https://github.com/egregore-io/egregore-lens/releases/tag/v0.1.21-canary.1",
            assets: [
              { name: winAsset, size: payload.length, browser_download_url: `${srv.baseUrl}/setup.exe` },
              { name: `${winAsset}.sha256`, size: winSum.length, browser_download_url: `${srv.baseUrl}/setup.sha256` },
              { name: debAsset, size: payload.length, browser_download_url: `${srv.baseUrl}/lens.deb` },
              { name: `${debAsset}.sha256`, size: debSum.length, browser_download_url: `${srv.baseUrl}/lens.deb.sha256` },
            ],
          },
        ]),
      );
      return;
    }
    if (req.url === "/setup.sha256") {
      res.writeHead(200);
      res.end(winSum);
      return;
    }
    if (req.url === "/lens.deb.sha256") {
      res.writeHead(200);
      res.end(debSum);
      return;
    }
    res.writeHead(200, { "content-length": String(payload.length) });
    res.end(payload);
  });

  try {
    // 1. Concurrent installReadyUpdate calls with delayed roster inspection
    let rosterCalls = 0;
    let releaseFirstRoster = null;
    let releaseSecondRoster = null;
    let spawns = 0;
    const updater = createAppUpdater({
      currentVersion: "0.1.20",
      userDataDir: path.join(tmp, "win-user"),
      platform: "win32",
      arch: "x64",
      isPackaged: true,
      execPath: "C:\\Users\\demo\\AppData\\Local\\Programs\\Egregore Lens\\egregore-lens.exe",
      feedUrl: `${srv.baseUrl}/releases`,
      allowInsecureLocalhost: true,
      handoffGraceMs: 0,
      checkWorkingAgentsFn: () => {
        rosterCalls += 1;
        if (rosterCalls === 1) {
          return new Promise((resolve) => {
            releaseFirstRoster = resolve;
          });
        }
        return new Promise((resolve) => {
          releaseSecondRoster = resolve;
        });
      },
      spawnFn: () => {
        spawns += 1;
        const emitter = new EventEmitter();
        emitter.unref = () => {};
        process.nextTick(() => emitter.emit("spawn"));
        return emitter;
      },
    });
    await updater.downloadAndVerifyUpdate();

    // Start call 1 (blocks on delayed roster), immediately issue call 2 -> rejected as already installing
    const call1 = updater.installReadyUpdate({ force: false });
    const call2 = await updater.installReadyUpdate({ force: false });
    assert.equal(call2.ok, false);
    assert.equal(call2.error, "update_already_installing");
    assert.equal(rosterCalls, 1);

    // Resolve roster as busy -> call 1 asks for confirmation and releases the reservation
    releaseFirstRoster({ ok: true, unknown: false, workingAgents: [{ name: "worker" }] });
    const res1 = await call1;
    assert.equal(res1.ok, false);
    assert.equal(res1.needsConfirmation, true);
    assert.equal(spawns, 0);

    // Now two concurrent calls while roster resolves idle -> only ONE installer launches
    const call3 = updater.installReadyUpdate({ force: false });
    const call4 = await updater.installReadyUpdate({ force: false });
    assert.equal(call4.ok, false);
    assert.equal(call4.error, "update_already_installing");
    releaseSecondRoster({ ok: true, unknown: false, workingAgents: [] });
    const res3 = await call3;
    assert.equal(res3.ok, true);
    assert.equal(spawns, 1);

    // 2. linux_deb is manual-only: never advertises supported or reaches ready/install
    const debUpdater = createAppUpdater({
      currentVersion: "0.1.20",
      userDataDir: path.join(tmp, "deb-user"),
      platform: "linux",
      arch: "x64",
      isPackaged: true,
      execPath: "/opt/egregore-lens/egregore-lens",
      env: {},
      feedUrl: `${srv.baseUrl}/releases`,
      allowInsecureLocalhost: true,
    });
    assert.equal(debUpdater.getStatus().supported, false);
    assert.equal(debUpdater.getStatus().manualOnly, true);
    const checked = await debUpdater.checkForUpdates();
    assert.equal(checked.status, "available");
    assert.equal(checked.ready, false);
    const downloaded = await debUpdater.downloadAndVerifyUpdate();
    assert.equal(downloaded.ready, false);
    assert.notEqual(downloaded.status, "ready");
    assert.match(downloaded.error || "", /manually/i);
    const debInstall = await debUpdater.installReadyUpdate({ force: true });
    assert.equal(debInstall.ok, false);
    assert.match(debInstall.error || "", /manually/i);
  } finally {
    await srv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("terminal update checks only, asks before download and separately confirms interruptions", async () => {
  const { terminalUpdateMode, terminalUpdater } = require("./terminalUpdate.cjs");
  assert.equal(terminalUpdateMode(["app.exe", "--force"]), null);
  assert.equal(terminalUpdateMode(["app.exe", "--nexus-update", "--nexus-update-check"]), "check");
  const mode = terminalUpdateMode(["app.exe", "--nexus-update", "--force"]);
  const available = { version: "1.2.3" };
  for (const reason of ["agents_working", "agents_unknown"]) {
    const calls = [];
    const replies = [0, 0, 1, 0, 1, 1];
    const ready = { status: "ready", available };
    const request = terminalUpdater({
      checkForUpdates: async () => ({ status: "available", available }),
      downloadAndVerifyUpdate: async () => { calls.push("download"); return ready; },
      getStatus: () => ready,
      installReadyUpdate: async ({ force }) => {
        calls.push(force);
        return force ? { ok: true } : { needsConfirmation: true, reason };
      },
    }, {
      showMessageBox: async options => {
        if (options.buttons) assert.equal(options.defaultId, 0);
        return { response: replies.shift() };
      },
    });
    await request("check");
    await request(mode);
    assert.deepEqual(calls, []);
    await request(mode);
    assert.deepEqual(calls, ["download", false]);
    await request(mode);
    assert.deepEqual(calls, ["download", false, "download", false, true]);
    assert.equal(replies.length, 0);
  }
});
