import type { BridgeLiveHub } from "./bridgeChatReader";
// Feed the existing recorded roster responses to the real SDK decoder.
export function rosterFixture(hub?: BridgeLiveHub) {
  return {
    retire() {},
    async connect() {
      return {
        signal: new AbortController().signal,
        current: () => true,
        capabilities: [],
        daemonBootId: "ipc-boot",
        observe(): never { throw new Error("Unexpected deferred call"); },
        transport: {
          async write(bytes: Uint8Array) {
            const call = JSON.parse(new TextDecoder().decode(bytes));
            if (call.method === "live.command") {
              const reply = hub ? { ok: true, result: await hub.request(call.method, call.params) }
                : await window.lensElectron?.bridgeLive?.request?.(call.method, call.params);
              if (!reply?.ok) throw new Error("Command unavailable");
              const result = reply.result;
              return new TextEncoder().encode(JSON.stringify({ callId: call.params.callId, ...(result as object) }));
            }
            if (call.method !== "agents.roster") throw new Error("Unexpected fixture request");
            const reply = await window.lensElectron?.bridgeLive?.request?.("core.query", call);
            if (!reply?.ok) throw new Error("Roster unavailable");
            const roster = reply.result as { livePosition?: { bootId: string } };
            return new TextEncoder().encode(JSON.stringify({ daemonBootId: roster.livePosition?.bootId, ...roster }));
          },
        },
      };
    },
  };
}
