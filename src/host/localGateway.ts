import { watch } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { nexusEndpoint } from "./nexusSocket";

const FILES = ["gateway.json", "daemon-ipc-endpoint.json"];
const LOCAL_BRIDGE_URL = "bridge://local";
const unavailable = () => new Error("The local Nexus did not answer");

// Discovery supplies an alias for existing comment recipients only.
// Local discussions always use process-signed daemon IPC.
export function localDiscussionsSource(nexusHome: string) {
  return async () => {
    try {
      const endpoint = await nexusEndpoint(nexusHome);
      if (!endpoint.daemonBootId) throw unavailable();
      const source = { url: LOCAL_BRIDGE_URL, token: null, daemonBootId: endpoint.daemonBootId };
      const raw = await readFile(join(nexusHome, FILES[0]), "utf8").catch(error => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (raw === null) return source;
      const { url } = JSON.parse(raw);
      const parsed = new URL(url);
      if (parsed.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname)
          || parsed.username || parsed.password || parsed.search || parsed.hash) throw unavailable();
      return { ...source, localGateway: parsed.href };
    } catch {
      throw unavailable();
    }
  };
}

const isWin = () => process.platform === "win32";
const sameName = (a: string, b: string) => (isWin() ? a.toLowerCase() === b.toLowerCase() : a === b);
const isGatewayFile = (name: string) => FILES.some(file => sameName(name, file));

/** Nexus writes one of its two files anew when it starts, stops or moves. */
export function onLocalGatewayChange(nexusHome: string, listener: () => void) {
  let registry: ReturnType<typeof watch> | undefined;
  function watchPlugins() {
    if (registry) return;
    try {
      registry = watch(join(nexusHome, "plugins"), { persistent: false }, (_, name) => {
        if (name === null || sameName(name, "registry.json")) listener();
      });
      registry.on("error", () => { registry?.close(); registry = undefined; });
    } catch { /* First plugin installation may create this folder later. */ }
  }
  try {
    const watcher = watch(nexusHome, { persistent: false }, (_event, name) => {
      if (name === null || sameName(name, "plugins")) watchPlugins();
      if (name === null || sameName(name, "plugins") || isGatewayFile(name)) listener();
    });
    watcher.on("error", () => watcher.close());
    watchPlugins();
    return () => { watcher.close(); registry?.close(); };
  } catch {
    // A later request can also wake the host.
    return () => {};
  }
}
