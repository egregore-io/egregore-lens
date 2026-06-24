// src/stores/bus/busRouter.ts
// Pure, transport-free routing for the app bus endpoint. `useBusChannel` opens the
// native `bus:<id>` channel and calls `dispatchBusFact`; consumers (stores/surfaces)
// register by `kind` via `subscribeBusKind`. Mirrors controlRequests.ts: this module
// owns routing, not transport.

type BusConsumer = (payload: unknown) => void;

const consumers = new Map<string, Set<BusConsumer>>();

export function subscribeBusKind(kind: string, cb: BusConsumer): () => void {
  let set = consumers.get(kind);
  if (!set) {
    set = new Set();
    consumers.set(kind, set);
  }
  set.add(cb);
  return () => {
    const current = consumers.get(kind);
    if (!current) return;
    current.delete(cb);
    if (current.size === 0) consumers.delete(kind);
  };
}

export function dispatchBusFact(kind: string, payload: unknown): void {
  const set = consumers.get(kind);
  if (!set) return;
  for (const cb of [...set]) cb(payload);
}
