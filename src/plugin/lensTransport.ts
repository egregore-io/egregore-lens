import { toast } from "@/stores/toasts";
import type { Transport } from "@egregore/nexus-sdk";

import { Thread, type ObjectBinding } from "@egregore/nexus-sdk/objects";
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
  if (!host?.openNexus || !host.observeNexus || !host.bridgeLive) return;
  const { openNexus, observeNexus, connectNexus, bridgeLive } = host;
  let binding: ObjectBinding | undefined, generation: string;
  let controller: AbortController;
  const arrivals = new Map<string, number>();
  function bind(grant: Grant): ObjectBinding {
    if (!binding || binding.signal.aborted || generation !== grant.generation) {
      controller?.abort();
      generation = grant.generation;
      controller = new AbortController();
      const active = controller, { signal } = active;
      const off = bridgeLive.onEvent(event => {
        if (event.type === "gap" || (event.type === "status" &&
            (!event.status.available || event.status.daemonBootId !== grant.daemonBootId))) active.abort();
      });
      signal.addEventListener("abort", off, { once: true });
      binding = { ...grant, signal, current: () => !signal.aborted,
        transport: new LensTransport(openNexus, generation),
        observe: (id, receive) => observeNexus(grant.generation, id, event => {
          arrivals.set(id, performance.now());
          receive(event);
        }) };
    }
    return binding;
  }
  return {
    async connect(): Promise<ObjectBinding> {
      const grant = await connectNexus?.();
      if (!grant) throw new Error("Local Nexus is unavailable.");
      return bind(grant);
    },
    completedAt(id: string) {
      const at = arrivals.get(id);
      arrivals.delete(id);
      return at;
    },
    renamed(name: string, accepted: number | null, completed: number) {
      toast({ kind: "success", durationMs: 8000,
        message: accepted === null ? `Renamed to #${name} in ${completed.toFixed(1)} ms.` : `Renamed to #${name}. Accepted in ${accepted.toFixed(1)} ms. Completed in ${completed.toFixed(1)} ms.` });
    },
    retire() { controller?.abort(); binding = undefined; },
    thread(grant: Grant, snapshot: { threadId: string; name: string }, current: () => boolean) {
      return new Thread({ ...bind(grant), current }, snapshot);
    },
  };
}
