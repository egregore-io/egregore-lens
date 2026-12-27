// The five calls of the Lens plugin, over the local Nexus.
import { LensStoreError, type LensRow } from "@/threads/storage/transport";
import { askNexus, nexusEndpoint, object, type Endpoint } from "./nexusSocket";

type Method = "read" | "batch" | "receipt" | "changes" | "tables";
const malformed = () => new LensStoreError("invalid_response", "Unexpected local storage response");
const KINDS: Record<number, string> = { [-32003]: "plugin_required", [-32015]: "forbidden", [-32001]: "unauthorized", [-32602]: "invalid_params" };

/** Create once per source visit. Never replay a write after a failed or uncertain exchange. */
export function lensPluginIpc(home: string) {
  let bound: Endpoint | undefined;
  async function current() {
    const live = await nexusEndpoint(home);
    bound ??= live;
    if (bound.daemonBootId !== live.daemonBootId || bound.path !== live.path || bound.token !== live.token) {
      throw new LensStoreError("conflict", "Local Nexus changed");
    }
    return live;
  }
  return async (method: Method, args: LensRow): Promise<unknown> => {
    const answer = await askNexus(await current(), { mode: "query", method: "plugin.mcp.call_tool",
      params: { tool: "lens__" + method, arguments: args } }).catch(error => {
      throw error instanceof LensStoreError && error.kind !== "not_sent" ? error
        : new LensStoreError("unavailable", "The local Nexus did not answer");
    });
    await current();
    if (answer.error) throw new LensStoreError(KINDS[answer.error.code] ?? "unavailable", "Nexus could not run the local storage request");
    const { result } = object(answer.result) ? answer.result : { result: undefined };
    if (!object(result)) throw malformed();
    if ("refused" in result) {
      if (typeof result.refused !== "string" || typeof result.kind !== "string") throw malformed();
      throw new LensStoreError(result.kind, result.refused);
    }
    return result;
  };
}
