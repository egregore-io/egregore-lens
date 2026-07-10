import { useEffect, useState } from "react";
import { useLensRuntime } from "@/runtime";
import type { ProjectDashboardScope } from "@/ui/extensions/host";
import type { ProjectDetail } from "@/runtime/types/projects";
import {
  loadBusActivityBackfill,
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

  return {
    items,
    loading,
    visibleCount,
    showMore: () => setVisibleCount((current) => current + VISIBLE_COUNT_STEP),
  };
}
