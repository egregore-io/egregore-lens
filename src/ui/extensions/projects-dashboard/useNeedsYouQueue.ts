import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { LENS_NEEDS_YOU_NOTIFY_EVENT, LENS_NEEDS_YOU_REFRESH_EVENT } from "@/lib/protocol";
import { humanErrorMessage } from "@/lib/humanErrors";
import { useLensRuntimeOptional } from "@/runtime";
import type {
  NeedsYouCounts,
  NeedsYouItem,
  NeedsYouResolveInput,
  NeedsYouResolveResult,
} from "@/runtime/types/projects";

/** The most open items one read asks for; the count still comes from `counts.total`. */
export const NEEDS_YOU_BADGE_LIMIT = 50;

/** What a `lens:needs-you-notify` event names: a new or superseded item. */
export type NeedsYouNotice = Readonly<{ id: string; type: string; reason: string }>;

export type NeedsYouQueue = Readonly<{
  /** `unavailable`: this runtime has no Needs-you door. Unknown is never shown as zero items. */
  state: "unavailable" | "loading" | "ready" | "failed";
  items: readonly NeedsYouItem[];
  counts: NeedsYouCounts;
  error: string | null;
  refetch(): void;
  /** Done/dismiss for an item; Done on an action item is verified and tells the agent. Null without a door. */
  resolve: ((input: NeedsYouResolveInput) => Promise<NeedsYouResolveResult>) | null;
}>;

const NO_COUNTS: NeedsYouCounts = Object.freeze({ total: 0, decision: 0, conversation: 0, action: 0 });
const NO_ITEMS: readonly NeedsYouItem[] = Object.freeze([]);

function readNotice(detail: unknown): NeedsYouNotice | null {
  if (!detail || typeof detail !== "object") return null;
  const record = detail as Record<string, unknown>;
  const id = typeof record.id === "string" ? record.id : "";
  if (!id) return null;
  return {
    id,
    type: typeof record.type === "string" ? record.type : "",
    reason: typeof record.reason === "string" ? record.reason : "",
  };
}

/**
 * The cross-project Needs-you list, oldest first. Read once, then
 * again on every `lens:needs-you-refresh`; `onNotify` runs only for
 * `lens:needs-you-notify` (a new or superseded item), after the list it names
 * has been read again.
 */
export function useNeedsYouQueue(onNotify?: (notice: NeedsYouNotice) => void): NeedsYouQueue {
  const actionItems = useLensRuntimeOptional()?.actionItems;
  // Bound to the runtime, not to the call: one read for each runtime.
  const { list, resolveDoor } = useMemo(() => ({ list: actionItems?.listNeedsYou, resolveDoor: actionItems?.resolveNeedsYou }), [actionItems]);
  const [snapshot, setSnapshot] = useState<{
    state: NeedsYouQueue["state"];
    items: readonly NeedsYouItem[];
    counts: NeedsYouCounts;
    error: string | null;
  }>(() => ({ state: list ? "loading" : "unavailable", items: NO_ITEMS, counts: NO_COUNTS, error: null }));
  const generation = useRef(0);
  const notifyRef = useRef(onNotify);
  useEffect(() => {
    notifyRef.current = onNotify;
  }, [onNotify]);

  const read = useCallback(async (): Promise<boolean> => {
    if (!list) return false;
    const current = ++generation.current;
    try {
      const result = await list({ limit: NEEDS_YOU_BADGE_LIMIT });
      if (current !== generation.current) return false;
      setSnapshot({
        state: "ready",
        items: Object.freeze([...(result?.items ?? [])].filter((item) => item.status === "open")),
        counts: result?.counts ?? NO_COUNTS,
        error: null,
      });
      return true;
    } catch (error) {
      if (current !== generation.current) return false;
      // A failed re-read keeps the last known list (never a false zero).
      setSnapshot((previous) => ({
        ...previous,
        state: previous.state === "ready" ? "ready" : "failed",
        error: humanErrorMessage(error, "Couldn't read Needs you."),
      }));
      return false;
    }
  }, [list]);

  useEffect(() => {
    if (!list) {
      setSnapshot((previous) => previous.state === "unavailable" ? previous
        : { state: "unavailable", items: NO_ITEMS, counts: NO_COUNTS, error: null });
      return;
    }
    void read();
    const onRefresh = () => void read();
    const onNotifyEvent = (event: Event) => {
      const notice = readNotice((event as CustomEvent).detail);
      if (!notice) return;
      // The refresh for the same change is already on its way; read once more
      // so the cue names the item as listed.
      void read().then(() => notifyRef.current?.(notice));
    };
    window.addEventListener(LENS_NEEDS_YOU_REFRESH_EVENT, onRefresh);
    window.addEventListener(LENS_NEEDS_YOU_NOTIFY_EVENT, onNotifyEvent);
    return () => {
      generation.current += 1;
      window.removeEventListener(LENS_NEEDS_YOU_REFRESH_EVENT, onRefresh);
      window.removeEventListener(LENS_NEEDS_YOU_NOTIFY_EVENT, onNotifyEvent);
    };
  }, [list, read]);

  const resolve = useCallback(async (input: NeedsYouResolveInput) => {
    if (!resolveDoor) throw new Error("Needs you can't be cleared in this window.");
    const result = await resolveDoor({ resolved_by: "operator", ...input });
    await read();
    return result;
  }, [read, resolveDoor]);

  const refetch = useCallback(() => void read(), [read]);
  return useMemo(() => ({
    ...snapshot,
    refetch,
    resolve: resolveDoor ? resolve : null,
  }), [refetch, resolve, resolveDoor, snapshot]);
}
