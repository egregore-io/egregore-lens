"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const EventEmitter = require("node:events");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");

const {
  PENDING_UPDATE_FILE,
  STATIC_USER_AGENT,
  compareVersions,
  createAppUpdater,
  parseExpectedSha256,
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
          result: rosterResponse,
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
    assert.equal(spawned[0].opts.env.__NV_PRIME_RENDER_OFFLOAD, undefined);
    assert.equal(flushed, true);
    assert.equal(quitCalled, true);

    const pending = JSON.parse(fs.readFileSync(path.join(tmp, PENDING_UPDATE_FILE), "utf8"));
    assert.equal(pending.fromVersion, "0.1.20");
    assert.equal(pending.targetVersion, "0.1.21-canary.1");
    assert.equal(pending.status, "installing");

    // 3. Startup reconciliation when new version starts reports updated and cleans staging
    const nextUpdater = createAppUpdater({
      currentVersion: "0.1.21",
      userDataDir: tmp,
      platform: "win32",
      arch: "x64",
      isPackaged: true,
    });
    const okOutcome = nextUpdater.reconcilePendingUpdateOnStartup();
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
    assert.match(ps, /OldExePath/);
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

    // 2. AppImage swap rolls back cleanly to old AppImage if relaunching new binary fails
    let quitCalled = false;
    const rollbackUpdater = createAppUpdater({
      currentVersion: "0.1.20",
      userDataDir: path.join(tmp, "user-data-rollback"),
      platform: "linux",
      arch: "x64",
      isPackaged: true,
      env: { APPIMAGE: appImagePath },
      feedUrl: `${srv.baseUrl}/releases`,
      allowInsecureLocalhost: true,
      checkWorkingAgentsFn: async () => ({ ok: true, unknown: false, workingAgents: [] }),
      quitApp: () => {
        quitCalled = true;
      },
      spawnFn: () => {
        const emitter = new EventEmitter();
        process.nextTick(() => emitter.emit("error", new Error("ENOEXEC")));
        return emitter;
      },
    });
    await rollbackUpdater.downloadAndVerifyUpdate();
    const rollbackRes = await rollbackUpdater.installReadyUpdate();
    assert.equal(rollbackRes.ok, false);
    assert.match(rollbackRes.error, /restored/i);
    assert.equal(quitCalled, false);
    assert.equal(fs.readFileSync(appImagePath, "utf8"), "#!/bin/sh\necho old-appimage\n");
  } finally {
    await srv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
