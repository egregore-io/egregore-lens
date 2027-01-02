import { useEffect, useMemo, useRef, useState } from "react";
import { subscribeActionItemsRefresh } from "@/lib/actionItemsRefresh";
import { useLensRuntimeOptional, type LensRuntimeContract } from "@/runtime";
import { boardEventMayAffectItem } from "./actionBoardStore";
import type { BoardLink, BoardEvent, BoardReviewRound, BoardActivityEvent } from "@/runtime/types/projects";

// Hook activity can arrive without a board-lane change. Only that feed needs
// a timer; other board.* reads are invalidated by the lane as before.
const ACTIVITY_POLL_MS = 5000;
const activityKey = (row: BoardActivityEvent) => row.eventId;

type CachedBoardRows = {
  rows: unknown[];
  cursor?: string | null;
};

const MAX_CACHED_TICKETS_PER_READER = 64;
const boardRowsCache = new WeakMap<object, Map<string, CachedBoardRows>>();

function readCachedBoardRows<Row>(owner: object | undefined, key: string): { rows: Row[]; cursor?: string | null } | undefined {
  if (!owner || !key) return undefined;
  const hit = boardRowsCache.get(owner)?.get(key);
  if (!hit) return undefined;
  return { rows: hit.rows as Row[], cursor: hit.cursor };
}

function writeCachedBoardRows<Row>(owner: object | undefined, key: string, rows: Row[], cursor?: string | null): void {
  if (!owner || !key) return;
  let map = boardRowsCache.get(owner);
  if (!map) {
    map = new Map();
    boardRowsCache.set(owner, map);
  }
  if (map.has(key)) map.delete(key);
  map.set(key, { rows, cursor });
  while (map.size > MAX_CACHED_TICKETS_PER_READER) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

type BoardReads = NonNullable<LensRuntimeContract["actionItems"]>;
const workOf = (list: NonNullable<BoardReads["listBoardActivity"]>, itemId: string, cursor?: string) =>
  list({ itemId, limit: 30, ...(cursor ? { cursor } : {}) });

/** Reads what a ticket's window shows first, so that it stands there at the first look. What is known is not read again:
 * the window asks anew for itself when it opens. */
export async function readTicketHistoryAhead(reads: BoardReads, itemId: string): Promise<void> {
  const ahead = async <Field extends string>(owner: object | undefined, field: Field,
    read: () => Promise<Record<Field, unknown[]> & { nextCursor?: string | null }>) => {
    if (!owner || readCachedBoardRows(owner, `${field}:${itemId}`)) return;
    const page = await read();
    // Opened meanwhile, it has newer rows, and maybe older pages with them.
    if (!readCachedBoardRows(owner, `${field}:${itemId}`)) writeCachedBoardRows(owner, `${field}:${itemId}`, page[field], page.nextCursor ?? null);
  };
  const { listBoardEvents: events, listReviewRounds: rounds, listBoardActivity: work } = reads;
  await Promise.allSettled([
    ahead(events, "events", () => events!(itemId)),
    ahead(rounds, "rounds", () => rounds!(itemId)),
    ahead(work, "events", () => workOf(work!, itemId)),
  ]);
}

function useBoardRows<Row, Field extends string>(
  itemId: string,
  read: ((id: string, cursor?: string) => Promise<Record<Field, Row[]> & { nextCursor?: string | null }>) | undefined,
  field: Field,
  label: string = field,
  liveKey?: (row: Row) => string,
  cacheOwner: object | undefined = read,
) {
  const cacheKey = itemId ? `${field}:${itemId}` : "";
  const [result, setResult] = useState<{
    itemId: string;
    read: typeof read;
    rows: Row[];
    cursor?: string | null;
    paging?: boolean;
    headFailed?: boolean;
    error: string | null;
  }>(() => {
    const cached = readCachedBoardRows<Row>(cacheOwner, cacheKey);
    if (cached && read && itemId) {
      return { itemId, read, rows: cached.rows, cursor: cached.cursor ?? null, error: null };
    }
    return undefined as never;
  });
  const nextPage = useRef<(() => void) | null>(null);
  const requestRefresh = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (!itemId || !read) return;
    let stopped = false;
    let reading = false;
    let pending = false;
    let olderRequested = false;
    let timer: number | undefined;
    let delay = ACTIVITY_POLL_MS;
    const paused = () => !!liveKey && document.visibilityState !== "visible";
    const initialCached = readCachedBoardRows<Row>(cacheOwner, `${field}:${itemId}`);
    let rows: Row[] = initialCached ? [...initialCached.rows] : [];
    let cursor: string | null = initialCached?.cursor ?? null;
    const load = async (append: boolean) => {
      if (stopped || paused()) return;
      if (reading) {
        if (append) olderRequested = true;
        else pending = true;
        return;
      }
      if (append && !cursor) return;
      window.clearTimeout(timer);
      reading = true;
      do {
        if (append) {
          olderRequested = false;
          setResult({ itemId, read, rows, cursor, paging: true, error: null });
        } else pending = false;
        try {
          const response = append && cursor ? await read(itemId, cursor) : await read(itemId);
          const page = response[field];
          const next = response.nextCursor ?? null;
          if (append) {
            const seen = liveKey && new Set(rows.map(liveKey));
            rows = rows.concat(liveKey && seen ? page.filter(row => !seen.has(liveKey(row))) : page);
            cursor = next === cursor ? null : next;
          } else {
            // Newest first, exclusive producer cursor. Stitch only at a known
            // event ID. Never carry the old cursor across a gap or a full reset.
            const last = page[page.length - 1];
            const overlap = liveKey && last && next ? rows.findIndex(row => liveKey(row) === liveKey(last)) : -1;
            if (overlap >= 0 && overlap < rows.length - 1) {
              rows = page.concat(rows.slice(overlap + 1));
            } else {
              rows = page;
              cursor = next;
            }
          }
          delay = ACTIVITY_POLL_MS;
          writeCachedBoardRows(cacheOwner, `${field}:${itemId}`, rows, cursor);
          if (!stopped) setResult({ itemId, read, rows, cursor, error: null });
        } catch {
          pending = olderRequested = false;
          delay = Math.min(60000, delay * 2);
          if (!stopped) setResult({ itemId, read, rows, cursor, headFailed: !append, error: `Could not load ticket ${label}.` });
        }
        append = olderRequested && !!cursor;
        if (!cursor) olderRequested = false;
      } while ((pending || append) && !stopped && !paused());
      reading = false;
      if (liveKey && !stopped && !paused()) timer = window.setTimeout(refresh, delay);
    };
    const refresh = () => void load(false);
    const visibility = () => {
      if (paused()) window.clearTimeout(timer);
      else refresh();
    };
    const changed = (event: Event) => { if (boardEventMayAffectItem(event, itemId)) refresh(); };
    // What is being read just now needs no second look.
    const back = () => { if (!reading) refresh(); };
    requestRefresh.current = refresh;
    nextPage.current = () => void load(true);
    refresh();
    if (liveKey) document.addEventListener("visibilitychange", visibility);
    const unsubscribeRefresh = subscribeActionItemsRefresh(changed);
    window.addEventListener("focus", back);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      requestRefresh.current = null;
      nextPage.current = null;
      if (liveKey) document.removeEventListener("visibilitychange", visibility);
      unsubscribeRefresh();
      window.removeEventListener("focus", back);
    };
  }, [itemId, read, field, label, liveKey, cacheOwner]);
  const liveCurrent = result?.itemId === itemId && read && read === result.read ? result : undefined;
  const cachedFallback = !liveCurrent && itemId && read ? readCachedBoardRows<Row>(cacheOwner, cacheKey) : undefined;
  const current = liveCurrent ?? (cachedFallback ? { rows: cachedFallback.rows, cursor: cachedFallback.cursor ?? null, error: null, paging: false, headFailed: false } : undefined);
  return {
    rows: current?.rows ?? [],
    loading: Boolean(itemId && read && !current),
    error: current?.error ?? null,
    paging: current?.paging ?? false,
    more: current?.cursor && !current.headFailed ? () => nextPage.current?.() : null,
    refresh: () => requestRefresh.current?.(),
  };
}

export function useBoardLinks(itemId: string) {
  return useBoardRows<BoardLink, "links">(itemId, useLensRuntimeOptional()?.actionItems?.listBoardLinks, "links");
}

export function useReviewRounds(itemId: string) {
  return useBoardRows<BoardReviewRound, "rounds">(itemId, useLensRuntimeOptional()?.actionItems?.listReviewRounds, "rounds");
}

export function useBoardEvents(itemId: string) {
  return useBoardRows<BoardEvent, "events">(itemId, useLensRuntimeOptional()?.actionItems?.listBoardEvents, "events");
}

export function useBoardActivity(itemId: string) {
  const list = useLensRuntimeOptional()?.actionItems?.listBoardActivity;
  const read = useMemo(() => list && ((id: string, cursor?: string) => workOf(list, id, cursor)), [list]);
  return useBoardRows<BoardActivityEvent, "events">(itemId, read, "events", "activity", activityKey, list);
}
