import type { Transport } from "@egregore/nexus-sdk";

import type { ObjectBinding } from "@egregore/nexus-sdk/objects";
type Options = NonNullable<Parameters<Transport["write"]>[1]>;
export type Open = (generation: string, message: Uint8Array) =>
  Promise<Uint8Array | "not_reached" | "unknown" | { reason: string }>;

// Observation already uses the bridge subscription owned by the binding.
class LensTransport implements Pick<Transport, "write"> {
  constructor(private readonly open: Open, private readonly generation: string) {}
  async write(message: Uint8Array, options?: Options) {
    const current = () => !options?.signal?.aborted && (options?.current?.() ?? true);
    if (!current()) throw Object.assign(new Error("Grant expired"), { state: "not_reached" });
    const reply = await this.open(this.generation, message);
    if (!current()) throw new Error("Grant expired during dispatch");
    if (typeof reply === "string") throw Object.assign(new Error(reply), { state: reply });
    if ("reason" in reply) throw Object.assign(new Error(reply.reason), { state: "refused" });
    return reply;
  }
}

export type Grant = { nodeId: string | null; generation: string; daemonBootId: string; capabilities: readonly string[] };
export function nexusObjects() {
  const host = typeof window === "undefined" ? undefined : window.lensElectron;
  if (!host?.openNexus || !host.connectNexus || !host.retireNexus || !host.bridgeLive) return;
  const { openNexus, connectNexus, retireNexus, bridgeLive } = host;
  let active: AbortController | undefined;
  let pending: Promise<ObjectBinding> | undefined;

  function retire() {
    if (!active) return;
    active.abort();
    active = undefined;
    pending = undefined;
    retireNexus();
  }

  async function bind(controller: AbortController): Promise<ObjectBinding> {
    const { signal } = controller;
    let grant: Grant | undefined;
    const off = bridgeLive.onEvent(event => {
      if (active !== controller) return;
      if (event.type === "gap" || (grant && event.type === "status" &&
          (!event.status.available || event.status.daemonBootId !== grant.daemonBootId))) retire();
    });
    signal.addEventListener("abort", off, { once: true });
    grant = await connectNexus();
    if (!grant || signal.aborted) throw new Error("Local Nexus is unavailable.");
    return { ...grant, signal, current: () => !signal.aborted,
      transport: new LensTransport(openNexus, grant.generation),
      observe() { throw new Error("Deferred commands are unavailable."); } };
  }

  return {
    connect(): Promise<ObjectBinding> {
      if (pending) return pending;
      const controller = active = new AbortController();
      pending = bind(controller).catch(error => {
        if (controller === active) retire();
        throw error;
      });
      return pending;
    },
    retire,
  };
}
