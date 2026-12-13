import { useEffect, useState } from "react";
import { LENS_ACTION_ITEMS_REFRESH_EVENT } from "@/lib/protocol";
import { useLensRuntimeOptional } from "@/runtime";
import type { BoardLink, BoardEvent, BoardReviewRound } from "@/runtime/types/projects";

// These are existing board.* commands. The board lane invalidates them with
// the same event as the legacy item cache; don't add another polling loop.
function useBoardRows<Row, Field extends string>(
  itemId: string,
  read: ((id: string) => Promise<Record<Field, Row[]>>) | undefined,
  field: Field,
) {
  const [result, setResult] = useState<{
    itemId: string;
    rows: Row[];
    error: string | null;
  }>();
  const [refreshKey, setRefreshKey] = useState(0);
  useEffect(() => {
    if (!itemId || !read) return;
    let stopped = false;
    let reading = false;
    let pending = false;
    const refresh = async () => {
      if (reading) {
        pending = true;
        return;
      }
      reading = true;
      do {
        pending = false;
        try {
          const response = await read(itemId);
          if (!stopped) setResult({ itemId, rows: response[field], error: null });
        } catch {
          if (!stopped) setResult({ itemId, rows: [], error: `Could not load ticket ${field}.` });
        }
      } while (pending && !stopped);
      reading = false;
    };
    void refresh();
    window.addEventListener(LENS_ACTION_ITEMS_REFRESH_EVENT, refresh);
    window.addEventListener("focus", refresh);
    return () => {
      stopped = true;
      window.removeEventListener(LENS_ACTION_ITEMS_REFRESH_EVENT, refresh);
      window.removeEventListener("focus", refresh);
    };
  }, [itemId, read, field, refreshKey]);
  const current = result?.itemId === itemId && read ? result : undefined;
  return {
    rows: current?.rows ?? [],
    loading: Boolean(itemId && read && !current),
    error: current?.error ?? null,
    refresh: () => setRefreshKey(key => key + 1),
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
