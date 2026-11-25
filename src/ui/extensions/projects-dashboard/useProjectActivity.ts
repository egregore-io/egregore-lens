import { useCallback, useEffect, useRef, useState } from "react";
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
};

export type UseProjectActivityResult = {
  items: readonly ProjectActivityEntry[];
  actors: readonly string[];
  kinds: readonly string[];
  hasMore: boolean;
  loading: boolean;
  loadingMore: boolean;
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

export function useProjectActivity(
  projectId: string,
  options: UseProjectActivityOptions = {},
): UseProjectActivityResult {
  const actor = options.actor?.trim() || null;
  const kind = options.kind?.trim() || null;
  const limit = options.limit ?? DEFAULT_PAGE_SIZE;
  const fetcher: ProjectActivityFetcher = options.fetcher ?? listProjectActivity;

  const [items, setItems] = useState<ProjectActivityEntry[]>([]);
  const [actors, setActors] = useState<string[]>([]);
  const [kinds, setKinds] = useState<string[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(Boolean(projectId));
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const generationRef = useRef(0);

  const loadFirstPage = useCallback(
    async (quiet = false) => {
      if (!projectId) {
        setItems([]);
        setActors([]);
        setKinds([]);
        setHasMore(false);
        setNextCursor(null);
        setLoading(false);
        setError(null);
        return;
      }
      const gen = ++generationRef.current;
      if (!quiet) {
        setLoading(true);
        setError(null);
      }
      try {
        const result = await fetcher({
          project_id: projectId,
          limit,
          ...(actor ? { actor } : {}),
          ...(kind ? { kind } : {}),
        });
        if (generationRef.current !== gen) return;
        setItems(Array.isArray(result.items) ? result.items : []);
        setActors(Array.isArray(result.actors) ? result.actors : []);
        setKinds(Array.isArray(result.kinds) ? result.kinds : []);
        setHasMore(Boolean(result.has_more));
        setNextCursor(result.next_cursor ?? null);
        setError(null);
      } catch (err) {
        if (generationRef.current !== gen) return;
        if (!quiet) {
          setError(err instanceof Error ? err.message : "Could not load project activity.");
        }
      } finally {
        if (generationRef.current === gen) {
          setLoading(false);
        }
      }
    },
    [actor, fetcher, kind, limit, projectId],
  );

  const loadOlder = useCallback(async () => {
    if (!projectId || !hasMore || !nextCursor || loadingMore) return;
    const gen = generationRef.current;
    setLoadingMore(true);
    try {
      const result = await fetcher({
        project_id: projectId,
        limit,
        before_cursor: nextCursor,
        ...(actor ? { actor } : {}),
        ...(kind ? { kind } : {}),
      });
      if (generationRef.current !== gen) return;
      const incoming = Array.isArray(result.items) ? result.items : [];
      setItems((prev) => mergeUniqueById(prev, incoming));
      if (Array.isArray(result.actors) && result.actors.length > 0) {
        setActors(result.actors);
      }
      if (Array.isArray(result.kinds) && result.kinds.length > 0) {
        setKinds(result.kinds);
      }
      setHasMore(Boolean(result.has_more));
      setNextCursor(result.next_cursor ?? null);
    } catch {
      // Quiet failure on load-older; keep existing stream intact.
    } finally {
      if (generationRef.current === gen) {
        setLoadingMore(false);
      }
    }
  }, [actor, fetcher, hasMore, kind, limit, loadingMore, nextCursor, projectId]);

  useEffect(() => {
    void loadFirstPage(false);
    return () => {
      generationRef.current += 1;
    };
  }, [loadFirstPage]);

  // Quiet live refresh on action_items_changed and comment_threads_changed — never raises notifications.
  useEffect(() => {
    if (!projectId) return;
    const onQuietRefresh = () => {
      void loadFirstPage(true);
    };
    window.addEventListener(LENS_ACTION_ITEMS_REFRESH_EVENT, onQuietRefresh);
    window.addEventListener(LENS_COMMENT_THREADS_REFRESH_EVENT, onQuietRefresh);
    return () => {
      window.removeEventListener(LENS_ACTION_ITEMS_REFRESH_EVENT, onQuietRefresh);
      window.removeEventListener(LENS_COMMENT_THREADS_REFRESH_EVENT, onQuietRefresh);
    };
  }, [loadFirstPage, projectId]);

  return {
    items,
    actors,
    kinds,
    hasMore,
    loading,
    loadingMore,
    error,
    loadOlder,
    refresh: () => loadFirstPage(true),
  };
}
