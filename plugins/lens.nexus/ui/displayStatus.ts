// A chat pane that opens before the shared store has a status reads it so the
// composer can tell whether writing is allowed. Several panes can mount at
// once and a pane can remount on every view change, so the read is shared and
// an answer that found no Gateway is held briefly instead of asked again.
import type { NexusStatus } from "./model";

type BackendLike = {
  invoke<T = unknown>(command: string, args?: Record<string, unknown>): Promise<T>;
};

type Entry = {
  inFlight: Promise<NexusStatus | null> | null;
  value: NexusStatus | null;
  at: number;
  wasOffline: boolean;
};

const FRESH_MS = 5_000;
const OFFLINE_FRESH_MS = 15_000;
let entries = new WeakMap<object, Entry>();

function entryFor(backend: object): Entry {
  let entry = entries.get(backend);
  if (!entry) {
    entry = { inFlight: null, value: null, at: 0, wasOffline: false };
    entries.set(backend, entry);
  }
  return entry;
}

function looksLikeGatewayOutage(status: NexusStatus | null, error?: unknown): boolean {
  if (error) {
    const text = error instanceof Error ? error.message : String(error);
    if (/no healthy nexus gateway|candidates tried|nexus gateway (?:unreachable|not configured)/i.test(text)) {
      return true;
    }
  }
  if (!status) return false;
  if (status.connected === false) return true;
  return /no healthy nexus gateway|candidates tried/i.test(status.error ?? "");
}

export function readDisplayStatus(backend: BackendLike | null | undefined): Promise<NexusStatus | null> {
  if (!backend || typeof backend.invoke !== "function") return Promise.resolve(null);
  const entry = entryFor(backend);
  const now = Date.now();
  const freshFor = entry.wasOffline ? OFFLINE_FRESH_MS : FRESH_MS;
  if (!entry.inFlight && entry.at > 0 && now - entry.at < freshFor) {
    return Promise.resolve(entry.value);
  }
  if (entry.inFlight) return entry.inFlight;
  const inFlight = backend
    .invoke<NexusStatus>("status", {})
    .then((value) => {
      entry.value = value ?? null;
      entry.at = Date.now();
      entry.wasOffline = looksLikeGatewayOutage(entry.value);
      return entry.value;
    })
    .catch((error) => {
      entry.value = null;
      entry.at = Date.now();
      entry.wasOffline = looksLikeGatewayOutage(null, error);
      return null;
    })
    .finally(() => {
      if (entry.inFlight === inFlight) entry.inFlight = null;
    });
  entry.inFlight = inFlight;
  return inFlight;
}

export function resetDisplayStatusCacheForTest(): void {
  entries = new WeakMap();
}
