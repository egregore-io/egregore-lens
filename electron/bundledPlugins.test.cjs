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
  await assert.rejects(ensureBundledPlugins(boot(), async () => []), /pact-recorder/);
  let reads = 0;
  await ensureBundledPlugins(boot(), async (home, call) => {
    reads++;
    assert.equal(home, tmp);
    assert.deepEqual(call, { mode: "query", method: "plugin.list", params: {} });
    return ids.map(id => ({ record: { id, state: id === "proxy" ? "disabled" : "enabled" } }));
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
