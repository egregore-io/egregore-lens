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
