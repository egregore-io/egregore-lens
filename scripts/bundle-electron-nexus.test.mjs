import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  assertBundledPluginsComplete,
  assertGatewayLibsqlBundled,
  assertKnownBundledDigestsBundled,
  assertNoBundledClaudeBinary,
  assertPackagedCompleteness,
  assertRequiredRuntimeBinaries,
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

async function makeCompleteStubRuntime(root, pluginIds) {
  const mkExec = async (rel, content = "#!/bin/sh\nexit 0\n") => {
    const full = path.join(root, rel);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, content, { mode: 0o755 });
    await fs.chmod(full, 0o755);
  };
  await mkExec("bin/nexus-mcp-hub");
  await mkExec("plugins/proxy/bin/nexus-proxy");
  await mkExec("plugins/proxy/bin/nexus-proxy.mjs");
  await mkExec("plugins/mcp-hub/bin/nexus-mcp-hub");
  await mkExec("plugins/pact-recorder/bin/nexus-pact-recorder");
  await mkExec("acp/bin/claude-agent-acp.mjs");
  await fs.writeFile(path.join(root, "acp/LICENSE-@anthropic-ai-claude-agent-sdk"), "MIT\n");
  await fs.writeFile(path.join(root, "acp/manifest.json"), "{}\n");
  for (const id of pluginIds) {
    const binRel =
      id === "proxy"
        ? "bin/nexus-proxy"
        : id === "mcp-hub"
          ? "bin/nexus-mcp-hub"
          : id === "pact-recorder"
            ? "bin/nexus-pact-recorder"
            : `bin/nexus-${id}`;
    await mkExec(`plugins/${id}/${binRel}`);
    await fs.writeFile(
      path.join(root, `plugins/${id}/nexus-plugin.json`),
      JSON.stringify({ id, binary: binRel, files: { [binRel]: "a".repeat(64) } }),
    );
  }
}

test("assertPackagedCompleteness requires Rust proxy, mcp-hub, pact-recorder, plugins, and rejects Claude binary", async () => {
  const plugins = ["identities", "mcp-hub", "proxy", "accounts", "pact-recorder", "pact"];
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "lens-complete-gate-"));
  try {
    await makeCompleteStubRuntime(tmp, plugins);
    await assertPackagedCompleteness(tmp, { requiredPlugins: plugins, platform: "linux" });

    // Missing Rust nexus-proxy even when nexus-proxy.mjs exists
    await fs.rm(path.join(tmp, "plugins/proxy/bin/nexus-proxy"));
    await assert.rejects(
      () => assertRequiredRuntimeBinaries(tmp, { platform: "linux" }),
      /plugins\/proxy\/bin\/nexus-proxy/,
    );
    await fs.writeFile(path.join(tmp, "plugins/proxy/bin/nexus-proxy"), "#!/bin/sh\n", { mode: 0o755 });
    await fs.chmod(path.join(tmp, "plugins/proxy/bin/nexus-proxy"), 0o755);

    // Missing tools hub binary
    await fs.rm(path.join(tmp, "bin/nexus-mcp-hub"));
    await assert.rejects(
      () => assertRequiredRuntimeBinaries(tmp, { platform: "linux" }),
      /bin\/nexus-mcp-hub/,
    );
    await fs.writeFile(path.join(tmp, "bin/nexus-mcp-hub"), "#!/bin/sh\n", { mode: 0o755 });
    await fs.chmod(path.join(tmp, "bin/nexus-mcp-hub"), 0o755);

    // Missing pact-recorder binary
    await fs.rm(path.join(tmp, "plugins/pact-recorder/bin/nexus-pact-recorder"));
    await assert.rejects(
      () => assertRequiredRuntimeBinaries(tmp, { platform: "linux" }),
      /plugins\/pact-recorder\/bin\/nexus-pact-recorder/,
    );
    await fs.writeFile(path.join(tmp, "plugins/pact-recorder/bin/nexus-pact-recorder"), "#!/bin/sh\n", { mode: 0o755 });
    await fs.chmod(path.join(tmp, "plugins/pact-recorder/bin/nexus-pact-recorder"), 0o755);

    // Missing plugin manifest
    await fs.rm(path.join(tmp, "plugins/accounts/nexus-plugin.json"));
    await assert.rejects(
      () => assertBundledPluginsComplete(tmp, { requiredPlugins: plugins, platform: "linux" }),
      /Bundled plugin accounts/,
    );
    await fs.writeFile(
      path.join(tmp, "plugins/accounts/nexus-plugin.json"),
      JSON.stringify({ id: "accounts", binary: "bin/nexus-accounts" }),
    );

    // Forbidden Claude binary
    await fs.writeFile(path.join(tmp, "claude"), "forbidden", { mode: 0o755 });
    await assert.rejects(() => assertNoBundledClaudeBinary(tmp), /Forbidden Claude program/);
    await fs.rm(path.join(tmp, "claude"));

    await fs.writeFile(path.join(tmp, "acp/bin/claude-code"), "forbidden", { mode: 0o755 });
    await assert.rejects(() => assertNoBundledClaudeBinary(tmp), /Forbidden Claude program/);
    await fs.rm(path.join(tmp, "acp/bin/claude-code"));

    // Passes again cleanly with claude-agent-acp.mjs and SDK license still present
    await assertPackagedCompleteness(tmp, { requiredPlugins: plugins, platform: "linux" });
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("Windows requires the native proxy even alongside a valid JS entry", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "lens-win32-complete-"));
  try {
    const plugins = ["proxy", "mcp-hub", "pact-recorder"];
    await makeCompleteStubRuntime(root, plugins);
    const options = { requiredPlugins: plugins, platform: "win32" };
    const check = () => assertPackagedCompleteness(root, options);
    await fs.rename(path.join(root, "bin/nexus-mcp-hub"), path.join(root, "bin/nexus-mcp-hub.exe"));
    for (const id of plugins) {
      const dir = path.join(root, "plugins", id);
      const binary = "bin/nexus-" + id;
      await fs.rename(path.join(dir, binary), path.join(dir, binary + ".exe"));
      await fs.writeFile(path.join(dir, "nexus-plugin.json"), JSON.stringify({
        id, binary: binary + ".exe", files: { [binary + ".exe"]: "a".repeat(64) },
      }));
    }
    await check();
    const proxy = path.join(root, "plugins/proxy");
    const manifest = (binary, extra = {}) => fs.writeFile(path.join(proxy, "nexus-plugin.json"),
      JSON.stringify({ id: "proxy", binary, files: { [binary]: "a".repeat(64), ...extra } }));
    await manifest("bin/nexus-proxy.mjs");
    await assert.rejects(check, /nexus-proxy\.exe/);
    await manifest("bin/nexus-proxy.exe", { "missing.txt": "b".repeat(64) });
    await assert.rejects(check, /missing\.txt/);
    await manifest("bin/nexus-proxy.exe");
    const mirror = path.join(root, "nexus-proxy");
    await fs.cp(proxy, mirror, { recursive: true });
    await check();
    await fs.writeFile(path.join(mirror, "package.json"), JSON.stringify({ bin: { "nexus-proxy": "bin/nexus-proxy.mjs" } }));
    await assert.rejects(check, /package.json must select/);
    await fs.writeFile(path.join(mirror, "package.json"), JSON.stringify({ bin: { "nexus-proxy": "bin/nexus-proxy.exe" } }));
    await check();
    await fs.rm(path.join(mirror, "bin/nexus-proxy.exe"));
    await assert.rejects(check, /nexus-proxy\.exe/);
    await fs.rm(mirror, { recursive: true });
    await fs.rm(path.join(proxy, "bin/nexus-proxy.exe"));
    await assert.rejects(check, /nexus-proxy\.exe/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
