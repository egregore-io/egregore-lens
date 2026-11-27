import { useCallback, useLayoutEffect, useRef, useState } from "react";
import {
  LENS_ACTION_ITEMS_REFRESH_EVENT,
  LENS_COMMENT_THREADS_REFRESH_EVENT,
} from "@/lib/protocol";
import {
  listProjectActivity,
  type ProjectActivityEntry,
  type ProjectActivityListInput,
  type ProjectActivityListResult,
} from "@/ui/extensions/host";

export type ProjectActivityFetcher = (
  input: ProjectActivityListInput,
) => Promise<ProjectActivityListResult>;

export type UseProjectActivityOptions = {
  actor?: string | null;
  kind?: string | null;
  limit?: number;
  fetcher?: ProjectActivityFetcher;
  overview?: ProjectActivityListInput["overview"];
  batchId?: string;
};

export type UseProjectActivityResult = {
  items: readonly ProjectActivityEntry[];
  actors: readonly string[];
  kinds: readonly string[];
  hasMore: boolean;
  loading: boolean;
  loadingMore: boolean;
  olderError: string | null;
  error: string | null;
  loadOlder: () => Promise<void>;
  refresh: () => Promise<void>;
};

const DEFAULT_PAGE_SIZE = 50;

function mergeUniqueById(
  existing: readonly ProjectActivityEntry[],
  incoming: readonly ProjectActivityEntry[],
): ProjectActivityEntry[] {
  const seen = new Set(existing.map((item) => item.id));
  const out = [...existing];
  for (const item of incoming) {
    if (!seen.has(item.id)) {
      seen.add(item.id);
      out.push(item);
    }
  }
  return out;
}

type ActivityView = Omit<UseProjectActivityResult, "refresh" | "loadOlder">;

function initialView(projectId: string): ActivityView {
  return {
    items: [], actors: [], kinds: [], hasMore: false, loading: Boolean(projectId),
    loadingMore: false, olderError: null, error: null,
  };
}

export function useProjectActivity(
  projectId: string,
  options: UseProjectActivityOptions = {},
): UseProjectActivityResult {
  const actor = options.actor?.trim() || null;
  const kind = options.kind?.trim() || null;
  const limit = options.limit ?? DEFAULT_PAGE_SIZE;
  const { overview, batchId } = options;
  const fetcher = options.fetcher ?? listProjectActivity;

  const [view, setView] = useState(() => initialView(projectId));
  const facets = useRef<{ projectId: string; actors: readonly string[]; kinds: readonly string[] } | null>(null);
  const reads = useRef<Pick<UseProjectActivityResult, "refresh" | "loadOlder"> | null>(null);

  useLayoutEffect(() => {
    let current = initialView(projectId);
    // The feed's filter choices describe the entire project, including while
    // a different actor or kind is loading.
    if (facets.current?.projectId === projectId) {
      current = { ...current, actors: facets.current.actors, kinds: facets.current.kinds };
    } else {
      facets.current = null;
    }
    setView(current);
    if (!projectId) return;
    const input: ProjectActivityListInput = {
      project_id: projectId, limit,
      ...(overview ? { overview } : {}),
      ...(batchId ? { batch_id: batchId } : {}),
      ...(actor ? { actor } : {}),
      ...(kind ? { kind } : {}),
    };
    let active = true;
    let nextCursor: string | null = null;
    let paged = false;
    let queue = Promise.resolve();
    let queuedRefresh: Promise<void> | null = null;
    let olderRead: Promise<void> | null = null;

    function publish(patch: Partial<ActivityView>) {
      if (!active) return;
      current = { ...current, ...patch };
      facets.current = { projectId, actors: current.actors, kinds: current.kinds };
      setView(current);
    }

    async function readVisible() {
      if (!active) return;
      // Preserve the oldest expanded evidence when inserts shift the page boundaries.
      const boundary = paged ? current.items[current.items.length - 1] : undefined;
      try {
        const first = await fetcher(input);
        if (!active) return;
        let last = first;
        const pages = [first.items];
        const seenCursors = new Set<string>();
        while (boundary && last.has_more && last.next_cursor && last.items.length &&
          !last.items.some(row => row.id === boundary.id || row.created_at < boundary.created_at)) {
          if (seenCursors.has(last.next_cursor)) throw new Error("Project activity cursor repeated.");
          seenCursors.add(last.next_cursor);
          last = await fetcher({ ...input, before_cursor: last.next_cursor });
          if (!active) return;
          pages.push(last.items);
        }
        nextCursor = last.next_cursor;
        publish({
          items: pages.length === 1 ? first.items : mergeUniqueById([], pages.flat()),
          actors: first.actors, kinds: first.kinds, hasMore: last.has_more && !!nextCursor,
          loading: false, error: null, olderError: null,
        });
      } catch (err) {
        if (current.loading || current.error) {
          publish({ loading: false, error: err instanceof Error ? err.message : "Could not load project activity." });
        }
      }
    }

    async function readOlder() {
      if (!active || !current.hasMore || !nextCursor) return;
      publish({ loadingMore: true, olderError: null });
      try {
        const result = await fetcher({ ...input, before_cursor: nextCursor });
        if (!active) return;
        nextCursor = result.next_cursor;
        paged = true;
        publish({
          items: mergeUniqueById(current.items, result.items),
          actors: result.actors.length ? result.actors : current.actors,
          kinds: result.kinds.length ? result.kinds : current.kinds,
          hasMore: result.has_more && !!nextCursor, loadingMore: false,
        });
      } catch (err) {
        publish({ loadingMore: false, olderError: err instanceof Error ? err.message : "Could not load older activity." });
      }
    }

    // Serialize cursor reads within this scope. Events during an active refresh
    // schedule one trailing read, and duplicate Load older clicks share one page.
    function refresh() {
      if (queuedRefresh) return queuedRefresh;
      queuedRefresh = queue = queue.then(() => {
        queuedRefresh = null;
        return readVisible();
      });
      return queuedRefresh;
    }
    function loadOlder() {
      if (olderRead) return olderRead;
      olderRead = queue = queue.then(readOlder).finally(() => { olderRead = null; });
      return olderRead;
    }
    function onQuietRefresh(event: Event) {
      const detail = (event as CustomEvent).detail;
      const scope = detail?.projectId ?? detail?.projectScope;
      if (typeof scope === "string" && scope !== projectId) return;
      void refresh();
    }

    reads.current = { refresh, loadOlder };
    void refresh();
    window.addEventListener(LENS_ACTION_ITEMS_REFRESH_EVENT, onQuietRefresh);
    window.addEventListener(LENS_COMMENT_THREADS_REFRESH_EVENT, onQuietRefresh);
    return () => {
      active = false;
      reads.current = null;
      window.removeEventListener(LENS_ACTION_ITEMS_REFRESH_EVENT, onQuietRefresh);
      window.removeEventListener(LENS_COMMENT_THREADS_REFRESH_EVENT, onQuietRefresh);
    };
  }, [actor, batchId, overview, fetcher, kind, limit, projectId]);

  const refresh = useCallback(() => reads.current?.refresh() ?? Promise.resolve(), []);
  const loadOlder = useCallback(() => reads.current?.loadOlder() ?? Promise.resolve(), []);
  return { ...view, loadOlder, refresh };
}
