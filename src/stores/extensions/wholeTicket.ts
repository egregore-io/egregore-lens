import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { LENS_ACTION_ITEMS_REFRESH_EVENT } from "@/lib/protocol";
import type { PersistedActionItem } from "@/runtime/types/projects";
import {
  getTicketByIdOrRef,
  isTicketStale,
  subscribeTicketEntity,
  upsertTicketEntity,
} from "@/stores/entities/boardEntityStore";
import { currentActionItemsDoor } from "./extensionRuntime";

type Ticket = Pick<PersistedActionItem, "id" | "lean"> &
  Partial<Pick<PersistedActionItem, "title" | "status" | "updatedAt">>;
const reading = new Map<string, Promise<PersistedActionItem>>();

/** One ticket with everything that a lean list left out. Readers of the same ticket share one read and upgrade the shared entity store. */
export function readWholeTicket(id: string): Promise<PersistedActionItem> {
  const known = reading.get(id);
  if (known) return known;
  const read = Promise.resolve().then(() => {
    const door = currentActionItemsDoor();
    if (!door.get) throw new Error("This ticket cannot be read here.");
    return door.get(id);
  }).then((ticket) => upsertTicketEntity(ticket))
    .finally(() => { if (reading.get(id) === read) reading.delete(id); });
  reading.set(id, read);
  return read;
}

export type WholeTicket<T> = {
  /** `loading` and `failed`: the long parts are not known. They must not be shown, or saved, as empty. */
  state: "whole" | "loading" | "failed";
  ticket: T | null;
  again(): void;
};

/**
 * The ticket itself where the list or entity store already holds all of it,
 * else the ticket read by itself. While a newer one is on its way, the last whole one stays.
 */
export function useWholeTicket<T extends Ticket>(item: T | null, take: (read: PersistedActionItem) => T | null): WholeTicket<T> {
  const itemId = item?.id ?? null;
  const subscribeEntity = useCallback(
    (listener: () => void) => (itemId ? subscribeTicketEntity(itemId, listener) : () => undefined),
    [itemId],
  );
  const readEntity = useCallback(() => (itemId ? getTicketByIdOrRef(itemId) : null), [itemId]);
  const storedEntity = useSyncExternalStore(subscribeEntity, readEntity, readEntity);
  const [read, setRead] = useState<{ of: T; ticket: T | null } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const last = useRef<T | null>(null);
  const convert = useRef(take);
  convert.current = take;

  // If the unified entity store already holds a fresh, matching non-lean copy of this ticket,
  // use it immediately without an extra RPC.
  const storedWhole =
    storedEntity &&
    !storedEntity.lean &&
    !isTicketStale(storedEntity.id) &&
    (typeof item?.updatedAt !== "number" || storedEntity.updatedAt >= item.updatedAt) &&
    (item?.title === undefined || storedEntity.title === item.title) &&
    (item?.status === undefined || storedEntity.status === item.status)
      ? storedEntity
      : null;
  const lean = item?.lean && !storedWhole ? item : null;

  useEffect(() => {
    if (!lean) return;
    let current = true;
    const settle = (ticket: T | null) => { if (current) setRead({ of: lean, ticket }); };
    readWholeTicket(lean.id).then(ticket => settle(convert.current(ticket)), () => settle(null));
    return () => { current = false; };
  }, [lean, attempt]);
  const failed = !!lean && read?.of === lean && !read.ticket;
  // A line that comes back tells of a change: then what failed is asked for again.
  useEffect(() => {
    if (!failed) return;
    const retry = () => setAttempt(n => n + 1);
    window.addEventListener(LENS_ACTION_ITEMS_REFRESH_EVENT, retry);
    return () => window.removeEventListener(LENS_ACTION_ITEMS_REFRESH_EVENT, retry);
  }, [failed]);
  const again = () => { setRead(null); setAttempt(n => n + 1); };
  const fromStored = storedWhole && item?.lean ? convert.current(storedWhole) : null;
  const ticket = !item?.lean
    ? item
    : fromStored ?? (read?.of === lean && read.ticket ? read.ticket : last.current?.id === item.id ? last.current : null);
  useEffect(() => { last.current = ticket; });
  return { state: ticket || !item ? "whole" : failed ? "failed" : "loading", ticket, again };
}
