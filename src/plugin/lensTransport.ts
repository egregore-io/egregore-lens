import { dismissToast, toast } from "@/stores/toasts";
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
    active?.abort();
    active = undefined;
    pending = undefined;
    retireNexus();
  }

  // Lens owns the status check and the decision to offer a manual resend.
  function withConfirmation(signal: AbortSignal): Open {
    return async (generation, bytes) => {
      const reply = await openNexus(generation, bytes).catch(() => "unknown" as const);
      if (reply !== "unknown" || signal.aborted) return reply;
      const call = JSON.parse(new TextDecoder().decode(bytes));
      const callId = call.params?.callId;
      if (call.method !== "live.command" || !callId) return reply;
      async function confirmed() {
        const status = await bridgeLive.request?.("live.command.status", { callId }).catch(() => undefined);
        if (signal.aborted || !status?.ok) return;
        const result = status.result as { callId?: string; found?: boolean; outcome?: { callId?: string } };
        if (result?.callId === callId && result.found === true && result.outcome?.callId === callId)
          return new TextEncoder().encode(JSON.stringify(result.outcome));
      }
      const outcome = await confirmed();
      if (outcome || signal.aborted) return outcome ?? reply;
      const resend = await new Promise<boolean>(resolve => {
        const id = toast({ message: "Nexus couldn’t confirm delivery.", actionLabel: "Resend", durationMs: 15000,
          onAction: () => finish(true), onExpire: () => finish(false) });
        const cancel = () => dismissToast(id, { expire: true });
        function finish(answer: boolean) {
          signal.removeEventListener("abort", cancel);
          resolve(answer);
        }
        signal.addEventListener("abort", cancel, { once: true });
      });
      if (!resend || signal.aborted) return reply;
      const retry = await openNexus(generation, bytes).catch(() => "unknown" as const);
      if (retry === "unknown" && !signal.aborted) return (await confirmed()) ?? "unknown";
      return retry === "not_reached" ? "unknown" : retry;
    };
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
      transport: new LensTransport(withConfirmation(signal), grant.generation),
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
