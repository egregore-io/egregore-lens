import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { stageWin32NexusRuntime } from "./stage-win32-nexus-runtime.mjs";

function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function tarGz(srcDir, archivePath) {
  const tarCmd = process.platform === "win32" ? "tar.exe" : "tar";
  const res = spawnSync(tarCmd, ["-czf", archivePath, "-C", srcDir, "."], {
    encoding: "utf8",
  });
  assert.equal(res.status, 0, `tar failed: ${res.stderr}`);
}

async function writePluginDir(dir, id, binaryRel, content = `stub-${id}`) {
  const binPath = path.join(dir, binaryRel);
  await fs.mkdir(path.dirname(binPath), { recursive: true });
  await fs.writeFile(binPath, content, "utf8");
  const digest = sha256(Buffer.from(content, "utf8"));
  await fs.writeFile(
    path.join(dir, "nexus-plugin.json"),
    JSON.stringify(
      {
        schemaVersion: 2,
        id,
        binary: binaryRel,
        files: { [binaryRel]: digest },
      },
      null,
      2,
    ),
    "utf8",
  );
}

async function createSyntheticPack(root, proxyBinary = "bin/nexus-proxy.exe") {
  const packDir = path.join(root, "pack");
  await fs.mkdir(path.join(packDir, "npm"), { recursive: true });
  await fs.mkdir(path.join(packDir, "plugins"), { recursive: true });

  // Native win32 npm tarball
  const nativeSrc = path.join(root, "src-native");
  const nativePkg = path.join(nativeSrc, "package");
  await fs.mkdir(path.join(nativePkg, "bin"), { recursive: true });
  await fs.mkdir(path.join(nativePkg, "acp", "bin"), { recursive: true });
  for (const exe of ["nexus.exe", "nexus-identities.exe", "nexus-mcp-hub.exe"]) {
    await fs.writeFile(path.join(nativePkg, "bin", exe), `MZ-${exe}`, "utf8");
  }
  await fs.writeFile(path.join(nativePkg, "acp", "manifest.json"), '{"schemaVersion":1}\n', "utf8");
  await fs.writeFile(path.join(nativePkg, "acp", "bin", "claude-agent-acp.mjs"), "// acp\n", "utf8");
  await writePluginDir(path.join(nativePkg, "plugins", "identities"), "identities", "bin/nexus-identities.exe");
  await writePluginDir(path.join(nativePkg, "plugins", "mcp-hub"), "mcp-hub", "bin/nexus-mcp-hub.exe");
  await writePluginDir(path.join(nativePkg, "plugins", "proxy"), "proxy", proxyBinary);
  tarGz(nativeSrc, path.join(packDir, "npm", "egregore-nexus-cli-win32-x64-msvc-0.3.0.tgz"));

  // Gateway npm tarball
  const gwSrc = path.join(root, "src-gateway");
  const gwPkg = path.join(gwSrc, "package");
  await fs.mkdir(path.join(gwPkg, "scripts"), { recursive: true });
  await fs.writeFile(path.join(gwPkg, "package.json"), JSON.stringify({ name: "@egregore/nexus-gateway", version: "0.3.0" }), "utf8");
  await fs.writeFile(path.join(gwPkg, "scripts", "gateway-serve.mjs"), "// gw\n", "utf8");
  tarGz(gwSrc, path.join(packDir, "npm", "egregore-nexus-gateway-0.3.0.tgz"));

  // Native @libsql/win32-x64-msvc npm tarball
  const libsqlSrc = path.join(root, "src-libsql");
  const libsqlPkg = path.join(libsqlSrc, "package");
  await fs.mkdir(libsqlPkg, { recursive: true });
  await fs.writeFile(
    path.join(libsqlPkg, "package.json"),
    JSON.stringify({ name: "@libsql/win32-x64-msvc", version: "0.5.0" }),
    "utf8",
  );
  await fs.writeFile(path.join(libsqlPkg, "index.node"), "stub-libsql-node", "utf8");
  tarGz(libsqlSrc, path.join(packDir, "npm", "libsql-win32-x64-msvc-0.5.0.tgz"));

  // Accounts & pact-recorder plugin archives
  const accSrc = path.join(root, "src-accounts");
  await writePluginDir(accSrc, "accounts", "bin/nexus-accounts.exe");
  tarGz(accSrc, path.join(packDir, "plugins", "nexus-accounts-0.3.3-win32-x64.tar.gz"));

  const recSrc = path.join(root, "src-recorder");
  await writePluginDir(recSrc, "pact-recorder", "bin/nexus-pact-recorder.exe");
  tarGz(recSrc, path.join(packDir, "plugins", "nexus-pact-recorder-0.1.0-win32-x64.tar.gz"));

  return packDir;
}

test("stages win32 runtime with allowMissingPact and refuses missing pact by default", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "stage-win32-test-"));
  try {
    const packDir = await createSyntheticPack(tmp);
    const outDir = path.join(tmp, "out");

    await assert.rejects(
      () => stageWin32NexusRuntime({ packDir, outDir, allowMissingPact: false }),
      /Missing win32 pact memory plugin/,
    );

    const res = await stageWin32NexusRuntime({ packDir, outDir, allowMissingPact: true });
    assert.equal(res.nexusVersion, "0.3.0");
    assert.equal(res.hasPact, false);
    assert.deepEqual(res.plugins, ["identities", "mcp-hub", "proxy", "accounts", "pact-recorder"]);
    assert.equal((await fs.readFile(path.join(outDir, "NEXUS-VERSION"), "utf8")).trim(), "0.3.0");
    await fs.access(path.join(outDir, "acp", "manifest.json"));
    await fs.access(path.join(outDir, "nexus-proxy", "bin", "nexus-proxy.exe"));
    await fs.access(path.join(outDir, "gateway", "node_modules", "@libsql", "win32-x64-msvc", "index.node"));
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("stages win32 runtime with pact plugin and PACT-MEMORY-COMMIT", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "stage-win32-pact-test-"));
  try {
    const packDir = await createSyntheticPack(tmp);
    const pactSrc = path.join(tmp, "src-pact");
    await writePluginDir(pactSrc, "pact", "bin/pact-memory-mcp.exe");
    const pactArchive = path.join(tmp, "nexus-pact-memory-0.1.0-win32-x64.tar.gz");
    tarGz(pactSrc, pactArchive);

    const outDir = path.join(tmp, "out");
    const commit = "04abc8feca297e502a45b6a154c5d172bc4f3194";
    const res = await stageWin32NexusRuntime({
      packDir,
      outDir,
      pactPlugin: pactArchive,
      pactCommit: commit,
      allowMissingPact: false,
    });
    assert.equal(res.hasPact, true);
    assert.ok(res.plugins.includes("pact"));
    assert.equal((await fs.readFile(path.join(outDir, "PACT-MEMORY-COMMIT"), "utf8")).trim(), commit);
    await fs.access(path.join(outDir, "plugins", "pact", "bin", "pact-memory-mcp.exe"));
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("Windows staging refuses a JS-only proxy even with matching hashes", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "stage-win32-js-"));
  try {
    const packDir = await createSyntheticPack(tmp, "bin/nexus-proxy.mjs");
    await assert.rejects(
      stageWin32NexusRuntime({ packDir, outDir: path.join(tmp, "out"), allowMissingPact: true }),
      /nexus-proxy\.exe/,
    );
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
