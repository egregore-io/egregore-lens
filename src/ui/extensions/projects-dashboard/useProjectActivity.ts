import { useCallback, useLayoutEffect, useRef, useState } from "react";
import {
  LENS_ACTION_ITEMS_REFRESH_EVENT,
  LENS_COMMENT_THREADS_REFRESH_EVENT,
} from "@/lib/protocol";
import { useLensRuntimeOptional } from "@/runtime";
import {
  listProjectActivity,
  type ProjectActivityEntry,
  type ProjectActivityListInput,
  type ProjectActivityListResult,
} from "@/ui/extensions/host";
import {
  evictProjectActivityCacheSafe,
  getCachedProjectActivitySafe,
  readProjectActivityCachedSafe,
} from "./projectReadCacheAccess";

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
  includeFacets?: boolean;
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

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function sameActivityItems(
  a: readonly ProjectActivityEntry[],
  b: readonly ProjectActivityEntry[],
): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i];
    const y = b[i];
    if (
      x.id !== y.id ||
      x.created_at !== y.created_at ||
      x.kind !== y.kind ||
      x.actor !== y.actor ||
      x.summary !== y.summary ||
      x.batch_id !== y.batch_id ||
      x.batch_size !== y.batch_size
    ) {
      return false;
    }
  }
  return true;
}

type ActivityView = Omit<UseProjectActivityResult, "refresh" | "loadOlder">;

function initialView(projectId: string, cached?: ProjectActivityListResult | null): ActivityView {
  if (projectId && cached) {
    return {
      items: cached.items,
      actors: cached.actors,
      kinds: cached.kinds,
      hasMore: cached.has_more && Boolean(cached.next_cursor),
      loading: false,
      loadingMore: false,
      olderError: null,
      error: null,
    };
  }
  return {
    items: [], actors: [], kinds: [], hasMore: false, loading: Boolean(projectId),
    loadingMore: false, olderError: null, error: null,
  };
}

export function useProjectActivity(
  projectId: string,
  options: UseProjectActivityOptions = {},
): UseProjectActivityResult {
  const runtime = useLensRuntimeOptional();
  const projectsSource = runtime?.projects ?? null;
  const actor = options.actor?.trim() || null;
  const kind = options.kind?.trim() || null;
  const limit = options.limit ?? DEFAULT_PAGE_SIZE;
  const { overview, batchId, includeFacets } = options;
  const customFetcher = options.fetcher;
  const fetcher = customFetcher ?? listProjectActivity;
  const useCache = !customFetcher && projectsSource !== null;

  const buildInput = (): ProjectActivityListInput => ({
    project_id: projectId,
    limit,
    ...(overview ? { overview } : {}),
    ...(batchId ? { batch_id: batchId } : {}),
    ...(actor ? { actor } : {}),
    ...(kind ? { kind } : {}),
    ...(includeFacets === false ? { include_facets: false } : {}),
  });

  const [view, setView] = useState(() => {
    const cached = useCache && projectId
      ? getCachedProjectActivitySafe(projectsSource, buildInput())
      : null;
    return initialView(projectId, cached);
  });
  const facets = useRef<{ projectId: string; actors: readonly string[]; kinds: readonly string[] } | null>(null);
  const reads = useRef<Pick<UseProjectActivityResult, "refresh" | "loadOlder"> | null>(null);

  useLayoutEffect(() => {
    const input: ProjectActivityListInput = {
      project_id: projectId, limit,
      ...(overview ? { overview } : {}),
      ...(batchId ? { batch_id: batchId } : {}),
      ...(actor ? { actor } : {}),
      ...(kind ? { kind } : {}),
      ...(includeFacets === false ? { include_facets: false } : {}),
    };
    const cached = useCache && projectId
      ? getCachedProjectActivitySafe(projectsSource, input)
      : null;
    let current = initialView(projectId, cached);
    // The feed's filter choices describe the entire project, including while
    // a different actor or kind is loading.
    if (!cached && facets.current?.projectId === projectId) {
      current = { ...current, actors: facets.current.actors, kinds: facets.current.kinds };
    } else if (cached) {
      facets.current = { projectId, actors: cached.actors, kinds: cached.kinds };
    } else {
      facets.current = null;
    }
    setView((previous) => {
      if (
        previous.loading === current.loading &&
        previous.loadingMore === current.loadingMore &&
        previous.hasMore === current.hasMore &&
        previous.error === current.error &&
        previous.olderError === current.olderError &&
        sameActivityItems(previous.items, current.items) &&
        sameStringList(previous.actors, current.actors) &&
        sameStringList(previous.kinds, current.kinds)
      ) {
        return previous;
      }
      return current;
    });
    if (!projectId) return;
    let active = true;
    let nextCursor: string | null = cached?.next_cursor ?? null;
    let paged = false;
    let queue = Promise.resolve();
    let queuedRefresh: Promise<void> | null = null;
    let olderRead: Promise<void> | null = null;

    function publish(patch: Partial<ActivityView>) {
      if (!active) return;
      const next = { ...current, ...patch };
      if (
        next.loading === current.loading &&
        next.loadingMore === current.loadingMore &&
        next.hasMore === current.hasMore &&
        next.error === current.error &&
        next.olderError === current.olderError &&
        sameActivityItems(next.items, current.items) &&
        sameStringList(next.actors, current.actors) &&
        sameStringList(next.kinds, current.kinds)
      ) {
        return;
      }
      current = next;
      facets.current = { projectId, actors: current.actors, kinds: current.kinds };
      setView(current);
    }

    async function readVisible() {
      if (!active) return;
      // Preserve the oldest expanded evidence when inserts shift the page boundaries.
      const boundary = paged ? current.items[current.items.length - 1] : undefined;
      try {
        const first = useCache
          ? await readProjectActivityCachedSafe(projectsSource, input, fetcher)
          : await fetcher(input);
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
    function refresh(evict = false, event?: Event | null) {
      if (evict && useCache) {
        evictProjectActivityCacheSafe(projectsSource, projectId, event);
      }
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
      void refresh(true, event);
    }

    reads.current = { refresh: () => refresh(true), loadOlder };
    void refresh(false);
    window.addEventListener(LENS_ACTION_ITEMS_REFRESH_EVENT, onQuietRefresh);
    window.addEventListener(LENS_COMMENT_THREADS_REFRESH_EVENT, onQuietRefresh);
    return () => {
      active = false;
      reads.current = null;
      window.removeEventListener(LENS_ACTION_ITEMS_REFRESH_EVENT, onQuietRefresh);
      window.removeEventListener(LENS_COMMENT_THREADS_REFRESH_EVENT, onQuietRefresh);
    };
  }, [actor, batchId, overview, fetcher, includeFacets, kind, limit, projectId, projectsSource, useCache]);

  const refresh = useCallback(() => reads.current?.refresh() ?? Promise.resolve(), []);
  const loadOlder = useCallback(() => reads.current?.loadOlder() ?? Promise.resolve(), []);
  return { ...view, loadOlder, refresh };
}
