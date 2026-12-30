"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");

const run = promisify(execFile);
const marker = home => path.join(home, ".lens-default-plugins-installed");

// Nexus registers and enables missing entries from its plugins directory
// before IPC readiness. Give it an empty directory after setup so a later
// uninstall stays uninstalled. Gateway discovery remains daemon-owned.
function bundledPluginEnv({ runtimeDir, nexusHome, env }) {
  if (env.NEXUS_BUNDLED_PLUGINS_AUTO_REGISTER === "0") return {};
  const refreshEnv =
    fs.existsSync(marker(nexusHome)) && env.NEXUS_BUNDLED_PLUGINS_REFRESH_ONLY === undefined
      ? { NEXUS_BUNDLED_PLUGINS_REFRESH_ONLY: "1" }
      : {};
  if (env.NEXUS_BUNDLED_PLUGINS_DIR) return refreshEnv;
  return {
    NEXUS_BUNDLED_PLUGINS_DIR: path.join(runtimeDir, "plugins"),
    ...refreshEnv,
  };
}

async function ensureBundledPlugins({ env, resourcesPath }, execute = run) {
  const root = env.NEXUS_RUNTIME_DIR || path.join(resourcesPath, "nexus");
  if (env.NEXUS_BUNDLED_PLUGINS_AUTO_REGISTER === "0" ||
      env.NEXUS_BUNDLED_PLUGINS_REFRESH_ONLY === "1" ||
      env.NEXUS_BUNDLED_PLUGINS_DIR !== path.join(root, "plugins")) return;
  const file = path.join(root, "nexus-bundle-manifest.json");
  if (!fs.existsSync(file)) return;
  const { defaultPlugins } = JSON.parse(await fs.promises.readFile(file, "utf8"));
  if (!defaultPlugins?.length) return;
  const { stdout } = await execute(path.join(root, "bin", process.platform === "win32" ? "nexus.exe" : "nexus"),
    ["plugins", "list", "--json"], { env, timeout: 10000, windowsHide: true });
  // Existing disabled entries are an operator choice. Never enable them here.
  const registered = new Set(JSON.parse(stdout).map(row => row.id));
  const missing = defaultPlugins.filter(id => !registered.has(id));
  if (missing.length) throw new Error(`Nexus did not register bundled plugins: ${missing.join(", ")}`);
  await fs.promises.writeFile(marker(env.NEXUS_HOME), "installed\n", { mode: 0o600 });
}

module.exports = { bundledPluginEnv, ensureBundledPlugins };

const { createHash } = require("node:crypto");
const hash = data => createHash("sha256").update(data).digest("hex");
const canonical = value => Array.isArray(value) ? value.map(canonical) :
  value && typeof value === "object" ?
    Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;

async function bundledLens(runtime) {
  if (!runtime?.ok || !runtime.manifest?.defaultPlugins?.includes("lens")) return null;
  const dir = path.join(runtime.bundleDir, "plugins", "lens");
  const read = async file => {
    if (await fs.promises.realpath(file) !== file) throw new Error("Unexpected plugin path");
    return fs.promises.readFile(file);
  };
  try {
    const known = JSON.parse(await read(path.join(dir, "..", "known-bundled-digests.json")));
    const plugin = JSON.parse(await read(path.join(dir, "nexus-plugin.json")));
    const digest = hash(JSON.stringify(canonical(plugin)));
    if (known.schemaVersion !== 1 || !Array.isArray(known.digests?.lens) ||
        !known.digests.lens.includes(digest) || plugin.id !== "lens" ||
        !plugin.version || !Object.hasOwn(plugin.files, plugin.binary)) return null;
    for (const [relative, expected] of Object.entries(plugin.files)) {
      const file = path.resolve(dir, relative);
      if (!file.startsWith(dir + path.sep) || hash(await read(file)) !== expected) return null;
    }
    return { dir, version: plugin.version, digest };
  } catch { return null; }
}

// Only the daemon can distinguish absent, deliberately disabled and temporarily disconnected.
function lensPluginControl({ runtime, home, host, confirm, execute = run }) {
  let busy = false;
  async function inspect(verify = false) {
    const nexusHome = home();
    const { askNexus, nexusEndpoint } = host();
    const endpoint = await nexusEndpoint(nexusHome);
    const reply = await askNexus(endpoint, { mode: "query", method: "plugin.list", params: {} });
    const entries = reply.result?.plugins;
    if (!Array.isArray(entries) || entries.some(p => typeof p?.record?.id !== "string")) {
      throw new Error("Nexus did not return its plugin list");
    }
    const item = entries.find(p => p.record.id === "lens");
    if (item && !["installed", "disabled", "enabled"].includes(item.desiredState)) {
      throw new Error("Unrecognized plugin state");
    }
    const off = ["installed", "disabled"].includes(item?.desiredState);
    const bundle = runtime(verify);
    const copy = await bundledLens(bundle);
    const older = item && copy && require("./nexusSupervisor.cjs").isVersionOlder(item.record.manifest?.version, copy.version);
    const reason = !item ? "missing" : off ? "disabled" : older ? "old" : null;
    if (!reason) return null;
    return { reason, copy, nexusHome, nodeId: endpoint.nodeId, boot: endpoint.daemonBootId, binary: bundle?.binaryPath };
  }
  return async requested => {
    const before = await inspect();
    if (!before) return null;
    const { reason, copy, nexusHome, binary } = before;
    const issue = { reason, bundled: !!copy, nodeId: before.nodeId };
    if (!requested || !copy || busy || requested !== reason) return issue;
    if (typeof before.boot !== "string" || !before.boot.trim()) throw new Error("Unknown Nexus boot");
    busy = true;
    try {
      if (!await confirm(reason)) return issue;
      const check = await inspect(true);
      if (check?.reason !== reason || check?.boot !== before.boot || check.nexusHome !== nexusHome ||
          check.nodeId !== before.nodeId || check.binary !== binary || check.copy?.digest !== copy.digest) throw new Error("Nexus changed");
      const args = reason === "disabled" ? ["enable", "lens"] :
        reason === "old" ? ["upgrade", "lens", copy.dir] : ["add", copy.dir];
      await execute(binary, ["plugins", ...args], {
        env: { ...process.env, NEXUS_HOME: nexusHome, NEXUS_NO_AUTOSTART: "1" },
        timeout: 60000, windowsHide: true,
      });
      const after = await inspect();
      return after && { reason: after.reason, bundled: !!after.copy, nodeId: after.nodeId };
    } finally { busy = false; }
  };
}
module.exports.lensPluginControl = lensPluginControl;
