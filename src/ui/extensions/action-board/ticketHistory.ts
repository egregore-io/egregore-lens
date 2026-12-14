import { useEffect, useMemo, useRef, useState } from "react";
import { LENS_ACTION_ITEMS_REFRESH_EVENT } from "@/lib/protocol";
import { useLensRuntimeOptional } from "@/runtime";
import type { BoardLink, BoardEvent, BoardReviewRound, BoardActivityEvent } from "@/runtime/types/projects";

// Hook activity can arrive without a board-lane change. Only that feed needs
// a timer; other board.* reads are invalidated by the lane as before.
const ACTIVITY_POLL_MS = 5000;
const activityKey = (row: BoardActivityEvent) => row.eventId;

function useBoardRows<Row, Field extends string>(
  itemId: string,
  read: ((id: string, cursor?: string) => Promise<Record<Field, Row[]> & { nextCursor?: string | null }>) | undefined,
  field: Field,
  label: string = field,
  liveKey?: (row: Row) => string,
) {
  const [result, setResult] = useState<{
    itemId: string;
    read: typeof read;
    rows: Row[];
    cursor?: string | null;
    paging?: boolean;
    headFailed?: boolean;
    error: string | null;
  }>();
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
    let rows: Row[] = [];
    let cursor: string | null = null;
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
    requestRefresh.current = refresh;
    nextPage.current = () => void load(true);
    refresh();
    if (liveKey) document.addEventListener("visibilitychange", visibility);
    window.addEventListener(LENS_ACTION_ITEMS_REFRESH_EVENT, refresh);
    window.addEventListener("focus", refresh);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      requestRefresh.current = null;
      nextPage.current = null;
      if (liveKey) document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener(LENS_ACTION_ITEMS_REFRESH_EVENT, refresh);
      window.removeEventListener("focus", refresh);
    };
  }, [itemId, read, field, label, liveKey]);
  const current = result?.itemId === itemId && read && read === result.read ? result : undefined;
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
  const read = useMemo(() => list && ((id: string, cursor?: string) =>
    list({ itemId: id, limit: 30, ...(cursor ? { cursor } : {}) })), [list]);
  return useBoardRows<BoardActivityEvent, "events">(itemId, read, "events", "activity", activityKey);
}
