import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  assertGatewayLibsqlBundled,
  assertKnownBundledDigestsBundled,
  gatewayLibsqlPackageFor,
  matchesLinuxSourceCommit,
  parseSha256Sums,
  stageOptionalTrayBinary,
} from "./bundle-electron-nexus.mjs";

test("assertKnownBundledDigestsBundled fails closed when missing or invalid and passes when valid", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "lens-known-digests-"));
  try {
    await assert.rejects(() => assertKnownBundledDigestsBundled(tmp), /known-bundled-digests\.json/);
    const pluginsDir = path.join(tmp, "plugins");
    await fs.mkdir(pluginsDir, { recursive: true });
    await fs.writeFile(
      path.join(pluginsDir, "known-bundled-digests.json"),
      JSON.stringify({ schemaVersion: 1, digests: {} }),
    );
    await assert.rejects(() => assertKnownBundledDigestsBundled(tmp), /non-empty digests/);
    await fs.writeFile(
      path.join(pluginsDir, "known-bundled-digests.json"),
      JSON.stringify({ schemaVersion: 1, digests: { proxy: ["a".repeat(64)] } }),
    );
    await assertKnownBundledDigestsBundled(tmp);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("gatewayLibsqlPackageFor maps supported targets", () => {
  assert.equal(gatewayLibsqlPackageFor("linux", "x64"), "@libsql/linux-x64-gnu");
  assert.equal(gatewayLibsqlPackageFor("win32", "x64"), "@libsql/win32-x64-msvc");
  assert.equal(gatewayLibsqlPackageFor("darwin", "arm64"), "@libsql/darwin-arm64");
});

test("assertGatewayLibsqlBundled fails closed when index.node is missing and passes when present", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "lens-libsql-gate-"));
  try {
    await assert.rejects(
      () => assertGatewayLibsqlBundled(tmp, "linux", "x64"),
      /@libsql\/linux-x64-gnu\/index\.node/,
    );
    const addonDir = path.join(tmp, "gateway", "node_modules", "@libsql", "linux-x64-gnu");
    await fs.mkdir(addonDir, { recursive: true });
    await fs.writeFile(path.join(addonDir, "index.node"), "stub");
    assert.equal(await assertGatewayLibsqlBundled(tmp, "linux", "x64"), "@libsql/linux-x64-gnu");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("stageOptionalTrayBinary stages executable nexus-tray on linux and nexus-tray.exe on win32", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "lens-tray-stage-"));
  try {
    const srcDir = path.join(tmp, "src");
    const dstDir = path.join(tmp, "dst");
    await fs.mkdir(path.join(srcDir, "bin"), { recursive: true });
    await fs.writeFile(path.join(srcDir, "bin", "nexus-tray"), "linux-tray");
    await fs.writeFile(path.join(srcDir, "bin", "nexus-tray.exe"), "win-tray");

    const linuxRel = await stageOptionalTrayBinary({
      sourceRootDir: srcDir,
      destDir: dstDir,
      platform: "linux",
    });
    assert.equal(linuxRel, path.join("bin", "nexus-tray"));
    const linuxStat = await fs.stat(path.join(dstDir, "bin", "nexus-tray"));
    assert.equal((linuxStat.mode & 0o111) !== 0, true);

    const winRel = await stageOptionalTrayBinary({
      sourceRootDir: srcDir,
      destDir: dstDir,
      platform: "win32",
    });
    assert.equal(winRel, path.join("bin", "nexus-tray.exe"));
    assert.equal(await fs.readFile(path.join(dstDir, "bin", "nexus-tray.exe"), "utf8"), "win-tray");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("matchesLinuxSourceCommit accepts exact SHA and matching gateway-annotated SHA and rejects mismatches", () => {
  const sha = "16e56040416a7cd2c0ec71d37b3835a74fa16fa3";
  const other = "bc9749c6a293c8235bdf847180486a0aa95f6611";
  const gw = "e3e7bfebda7b40c81e3015854c7959159a8eebed";
  assert.equal(matchesLinuxSourceCommit(sha, sha), true);
  assert.equal(matchesLinuxSourceCommit(`${sha} (gateway: ${sha})`, sha), true);
  assert.equal(matchesLinuxSourceCommit(`${sha} (gateway: ${other})`, sha), false);
  assert.equal(matchesLinuxSourceCommit(`${sha} (gateway: ${gw})`, sha, gw), true);
  assert.equal(matchesLinuxSourceCommit(`${sha} (gateway: ${other})`, sha, gw), false);
  assert.equal(matchesLinuxSourceCommit(sha, sha, gw), false);
  assert.equal(matchesLinuxSourceCommit(`${sha} (gateway: ${gw})`, sha, "bad"), false);
  assert.equal(matchesLinuxSourceCommit(other, sha), false);
  assert.equal(matchesLinuxSourceCommit("", sha), false);
});

test("parseSha256Sums strips one leading ./ and rejects duplicate or malformed entries", () => {
  const d1 = "a".repeat(64);
  const d2 = "b".repeat(64);
  const d3 = "c".repeat(64);
  const parsed = parseSha256Sums(`${d1}  ./SOURCE-COMMIT\n${d2}  NEXUS-VERSION\n${d3}  ././nested\n`);
  assert.equal(parsed.get("SOURCE-COMMIT"), d1);
  assert.equal(parsed.get("NEXUS-VERSION"), d2);
  assert.equal(parsed.get("./nested"), d3);
  assert.equal(parsed.size, 3);

  assert.throws(() => parseSha256Sums(`${d1}  ./SOURCE-COMMIT\n${d2}  SOURCE-COMMIT\n`), /Duplicate SHA256SUMS entry: SOURCE-COMMIT/);
  assert.throws(() => parseSha256Sums(`${d1}  ./SOURCE-COMMIT\n${d1}  ./SOURCE-COMMIT\n`), /Duplicate SHA256SUMS entry: SOURCE-COMMIT/);
  assert.throws(() => parseSha256Sums(`${d1}  ./\n`), /Malformed SHA256SUMS entry name/);
  assert.throws(() => parseSha256Sums(`bad  ./SOURCE-COMMIT\n`), /Malformed SHA256SUMS line/);
});
