// Feed the existing recorded roster responses to the real SDK decoder.
export function rosterFixture() {
  return {
    retire() {},
    async connect() {
      return {
        signal: new AbortController().signal,
        current: () => true,
        capabilities: [],
        daemonBootId: "ipc-boot",
        transport: {
          async write(bytes: Uint8Array) {
            const call = JSON.parse(new TextDecoder().decode(bytes));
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
