"use strict";

const fs = require("node:fs");
const path = require("node:path");

async function readPlugins(home, call) {
  const { askNexus, nexusEndpoint } = require("./sharedDiscussionsHost.bundle.cjs");
  const { result, error } = await askNexus(await nexusEndpoint(home), call);
  if (error || !Array.isArray(result?.plugins)) throw new Error("Nexus plugin list unavailable");
  return result.plugins;
}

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

async function ensureBundledPlugins({ env, resourcesPath }, query = readPlugins) {
  const root = env.NEXUS_RUNTIME_DIR || path.join(resourcesPath, "nexus");
  if (env.NEXUS_BUNDLED_PLUGINS_AUTO_REGISTER === "0" ||
      env.NEXUS_BUNDLED_PLUGINS_REFRESH_ONLY === "1" ||
      env.NEXUS_BUNDLED_PLUGINS_DIR !== path.join(root, "plugins")) return;
  const file = path.join(root, "nexus-bundle-manifest.json");
  if (!fs.existsSync(file)) return;
  const { defaultPlugins } = JSON.parse(await fs.promises.readFile(file, "utf8"));
  if (!defaultPlugins?.length) return;
  const plugins = await query(env.NEXUS_HOME, { mode: "query", method: "plugin.list", params: {} });
  // Existing disabled entries are an operator choice. Never enable them here.
  const registered = new Set(plugins.map(row => row.record.id));
  const missing = defaultPlugins.filter(id => !registered.has(id));
  if (missing.length) throw new Error(`Nexus did not register bundled plugins: ${missing.join(", ")}`);
  await fs.promises.writeFile(marker(env.NEXUS_HOME), "installed\n", { mode: 0o600 });
}

module.exports = { bundledPluginEnv, ensureBundledPlugins };
