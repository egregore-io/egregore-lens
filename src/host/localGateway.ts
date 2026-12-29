// The Gateway on this computer and the local operator's token, as Lens's Python
// side asks for them (plugins/lens.nexus/lens_nexus_plugin/daemon_ipc.py). The
// token is handed to the caller only and never kept, logged or put in an error.
import { watch } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { askNexus, nexusEndpoint, object } from "./nexusSocket";

const FILES = ["gateway.json", "daemon-ipc-endpoint.json"];
const LOCAL_BRIDGE_URL = "bridge://local";
const unavailable = () => new Error("The local Nexus did not answer");

async function readGatewayWithToken(endpoint: Awaited<ReturnType<typeof nexusEndpoint>>, url: unknown) {
  // Verify loopback HTTP before ever asking the daemon for the operator token.
  const { protocol, hostname } = new URL(String(url));
  if (protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(hostname)) throw unavailable();
  const { result, error } = await askNexus(endpoint, { mode: "query", method: "local.operator.token", params: null });
  // Nexus answered, and says no: that is not a moment without it.
  if (error) return null;
  const token = object(result) ? result.token : undefined;
  if (typeof token !== "string" || !token) throw unavailable();
  return { url: String(url), token, daemonBootId: endpoint.daemonBootId };
}

export function localGateway(nexusHome: string) {
  return async () => {
    try {
      const [{ url }, endpoint] = await Promise.all([
        readFile(join(nexusHome, FILES[0]), "utf8").then(JSON.parse), nexusEndpoint(nexusHome)]);
      return await readGatewayWithToken(endpoint, url);
    } catch {
      throw unavailable();
    }
  };
}

/**
 * The discussions host's source: Gateway + operator token when `gateway.json`
 * is present, or `bridge://local` when `gateway.json` is absent and the local
 * Nexus daemon IPC endpoint is reachable. A refused token or corrupt/non-local
 * `gateway.json` never silently downgrades to `bridge://local`.
 */
export function localDiscussionsSource(nexusHome: string) {
  return async (): Promise<{ url: string; token: string | null; daemonBootId?: string } | null> => {
    let rawGateway: string | null = null;
    try {
      rawGateway = await readFile(join(nexusHome, FILES[0]), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw unavailable();
    }
    try {
      const endpoint = await nexusEndpoint(nexusHome);
      if (rawGateway === null) {
        return { url: LOCAL_BRIDGE_URL, token: null, daemonBootId: endpoint.daemonBootId };
      }
      const parsed = JSON.parse(rawGateway) as { url?: unknown };
      return await readGatewayWithToken(endpoint, parsed.url);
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
