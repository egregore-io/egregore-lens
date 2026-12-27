/**
 * Door for the pages at the foot of the left rail. Whoever owns a page may say
 * how much stands there and whether something waits for the person. It is asked
 * only while the rail shows it, and told again by its own events.
 */
import { useSyncExternalStore } from "react";
import type { RailPageFacts, RailPageSource } from "@/ports";

const NOTHING: RailPageFacts = Object.freeze({ count: null, waiting: false });
const sources = new Map<string, RailPageSource>();
const listeners = new Set<() => void>();
const stops = new Map<string, () => void>();
let facts: ReadonlyMap<string, RailPageFacts> = new Map();

function gather() {
  const next = new Map([...sources].map(([id, source]) => [id, source.read()] as const));
  if (next.size === facts.size && [...next].every(([id, fact]) => facts.get(id) === fact)) return;
  facts = next;
  for (const listener of listeners) listener();
}

const listen = (id: string, source: RailPageSource) => stops.set(id, source.subscribe(gather));
const hush = (id: string) => { stops.get(id)?.(); stops.delete(id); };

/** `id`: "extension:<plugin>:<surface>". */
export function registerRailPageFacts(id: string, source: RailPageSource): () => void {
  hush(id);
  sources.set(id, source);
  if (listeners.size) { listen(id, source); gather(); }
  return () => {
    if (sources.get(id) !== source) return;
    hush(id);
    sources.delete(id);
    if (listeners.size) gather();
  };
}

function subscribe(listener: () => void) {
  if (!listeners.size) { for (const [id, source] of sources) listen(id, source); }
  listeners.add(listener);
  gather();
  return () => {
    listeners.delete(listener);
    if (!listeners.size) for (const id of [...stops.keys()]) hush(id);
  };
}

const read = () => facts;
export const useRailPageFacts = () => useSyncExternalStore(subscribe, read, read);
export const noRailPageFacts = NOTHING;
