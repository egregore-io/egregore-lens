import { useEffect, useMemo, useState } from "react";
import { useLensRuntime } from "@/runtime";
import type { ProjectDashboardScope } from "@/ui/extensions/host";
import type { ProjectDetail } from "@/runtime/types/projects";
import {
  activityEventMatchesScope,
  activityItemFromSessionEvent,
  loadBusActivityBackfill,
  mergeActivityItems,
  type ProjectActivityItem,
  type ProjectActivityState,
} from "./projectActivity";

const INITIAL_VISIBLE_COUNT = 6;
const VISIBLE_COUNT_STEP = 8;

export function useBusActivity(
  scope: ProjectDashboardScope,
  detail: ProjectDetail | null,
): ProjectActivityState {
  const runtime = useLensRuntime();
  const [items, setItems] = useState<ProjectActivityItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [visibleCount, setVisibleCount] = useState(INITIAL_VISIBLE_COUNT);
  const projectId = scope.kind === "project" ? scope.projectId : null;
  const scopeKey = projectId ? `project:${projectId}` : "home";
  const sessionIds = useMemo(
    () => new Set((detail?.sessions ?? []).map((session) => session.id)),
    [detail?.sessions],
  );

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setVisibleCount(INITIAL_VISIBLE_COUNT);
    loadBusActivityBackfill({ detail, runtime, scope })
      .then((next) => {
        if (!cancelled) setItems(next);
      })
      .catch(() => {
        if (!cancelled) setItems([]);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [detail, projectId, runtime, scopeKey]);

  useEffect(() => {
    let cancelled = false;
    let unsubscribe: (() => void) | null = null;
    runtime.events
      .onSessionEvent((event) => {
        if (cancelled) return;
        if (!activityEventMatchesScope({ event, projectId, sessionIds })) return;
        setItems((current) =>
          mergeActivityItems(current, activityItemFromSessionEvent(event)),
        );
      })
      .then((dispose) => {
        if (cancelled) dispose();
        else unsubscribe = dispose;
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, [projectId, runtime, sessionIds]);

  return {
    items,
    loading,
    visibleCount,
    showMore: () => setVisibleCount((current) => current + VISIBLE_COUNT_STEP),
  };
}
