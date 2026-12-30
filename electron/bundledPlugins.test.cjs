"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { bundledPluginEnv, ensureBundledPlugins } = require("./bundledPlugins.cjs");
const lock = require("../nexus-version-lock.json");

test("first launch checks every default, retries incomplete setup and respects later removal", async t => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "lens-plugins-"));
  t.after(() => fs.rm(tmp, { force: true, recursive: true }));
  const runtimeDir = path.join(tmp, "runtime");
  await fs.mkdir(runtimeDir);
  const ids = ["identities", "mcp-hub", "proxy", "accounts", "pact-recorder", "pact"];
  assert.deepEqual(lock.bundledPlugins, ids);
  await fs.writeFile(path.join(runtimeDir, "nexus-bundle-manifest.json"), JSON.stringify({ defaultPlugins: ids }));
  function boot() {
    return { env: { NEXUS_HOME: tmp, NEXUS_RUNTIME_DIR: runtimeDir,
      ...bundledPluginEnv({ runtimeDir, nexusHome: tmp, env: {} }) } };
  }
  assert.equal(boot().env.NEXUS_BUNDLED_PLUGINS_DIR, path.join(runtimeDir, "plugins"));
  assert.equal(boot().env.NEXUS_BUNDLED_PLUGINS_REFRESH_ONLY, undefined);
  await assert.rejects(ensureBundledPlugins(boot(), async () => ({ stdout: "[]" })), /pact-recorder/);
  let reads = 0;
  await ensureBundledPlugins(boot(), async (_, args) => {
    reads++;
    assert.deepEqual(args, ["plugins", "list", "--json"]);
    return { stdout: JSON.stringify(ids.map(id => ({ id, state: id === "proxy" ? "disabled" : "enabled" }))) };
  });
  assert.equal(reads, 1);
  assert.equal(boot().env.NEXUS_BUNDLED_PLUGINS_DIR, path.join(runtimeDir, "plugins"));
  assert.equal(boot().env.NEXUS_BUNDLED_PLUGINS_REFRESH_ONLY, "1");
  // Even when the caller already set NEXUS_BUNDLED_PLUGINS_DIR on an initialized home,
  // refresh-only must still be set so removed plugins cannot be registered again.
  assert.deepEqual(
    bundledPluginEnv({
      runtimeDir,
      nexusHome: tmp,
      env: { NEXUS_BUNDLED_PLUGINS_DIR: path.join(runtimeDir, "plugins") },
    }),
    { NEXUS_BUNDLED_PLUGINS_REFRESH_ONLY: "1" },
  );
  await ensureBundledPlugins(boot(), assert.fail);
  assert.deepEqual(bundledPluginEnv({ runtimeDir, nexusHome: tmp, env: { NEXUS_BUNDLED_PLUGINS_AUTO_REGISTER: "0" } }), {});
});

test("only a confirmed current plugin.list decision can install, enable or renew the verified Lens copy", async t => {
  const { lensPluginControl } = require("./bundledPlugins.cjs");
  const hash = data => require("node:crypto").createHash("sha256").update(data).digest("hex");
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "lens-copy-"));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const dir = path.join(tmp, "plugins", "lens");
  await fs.mkdir(dir, { recursive: true });
  const manifest = JSON.stringify({ binary: "worker", files: { worker: hash("test") }, id: "lens", version: "2.0.0" });
  await fs.writeFile(path.join(dir, "worker"), "test");
  await fs.writeFile(path.join(dir, "nexus-plugin.json"), manifest);
  await fs.writeFile(path.join(dir, "..", "known-bundled-digests.json"),
    JSON.stringify({ schemaVersion: 1, digests: { lens: [hash(manifest)] } }));
  let entries = [], boot = "boot", approve = false;
  const calls = [];
  const check = lensPluginControl({
    runtime: () => ({ ok: true, binaryPath: "nexus", bundleDir: tmp, manifest: { defaultPlugins: ["lens"] } }),
    host: () => ({ nexusEndpoint: async () => ({ daemonBootId: boot, nodeId: "local" }),
      askNexus: async () => ({ result: { plugins: entries } }) }),
    home: () => tmp,
    confirm: async () => { if (approve === "swap") boot = "new"; return !!approve; },
    execute: async (_, args) => { calls.push(args); },
  });
  assert.deepEqual(await check(), { reason: "missing", nodeId: "local", bundled: true });
  await check("missing");
  approve = "swap";
  await assert.rejects(check("missing"));
  assert.deepEqual(calls, []);
  approve = true;
  boot = undefined;
  await assert.rejects(check("missing"));
  assert.deepEqual(calls, []);
  boot = "verified";
  await check("missing");
  entries = [{ record: { id: "lens", manifest: { version: "1.0.0" } }, desiredState: "disabled" }];
  await check("missing");
  await check("disabled");
  entries[0].desiredState = "enabled";
  await check("old");
  assert.deepEqual(calls, [["plugins", "add", dir], ["plugins", "enable", "lens"], ["plugins", "upgrade", "lens", dir]]);
  await fs.writeFile(path.join(dir, "worker"), "changed");
  entries = [];
  assert.deepEqual(await check("missing"), { reason: "missing", nodeId: "local", bundled: false });
  entries = [{}];
  await assert.rejects(check("missing"));
  assert.equal(calls.length, 3);
});
