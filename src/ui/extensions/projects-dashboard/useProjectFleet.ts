import { useCallback, useEffect, useMemo, useState } from "react";
import { useLensRuntime } from "@/runtime";
import {
  useExtensionSessionStore,
  type ProjectDashboardScope,
} from "@/ui/extensions/host";
import type { ProjectDetail, ProjectMeta } from "@/runtime/types/projects";
import type { SessionMeta } from "@/runtime/types/sessions";
import {
  buildProjectFleetSummary,
  type ProjectFleetSummary,
} from "./projectFleet";

export type ProjectFleetState = ProjectFleetSummary & {
  loading: boolean;
};

export function useProjectFleet({
  detail,
  projects,
  scope,
}: {
  detail: ProjectDetail | null;
  projects: ProjectMeta[];
  scope: ProjectDashboardScope;
}): ProjectFleetState {
  const runtime = useLensRuntime();
  const { activeSessionMeta, inFlight } = useExtensionSessionStore();
  const projectId = scope.kind === "project" ? scope.projectId : null;
  const [sessions, setSessions] = useState<SessionMeta[]>(() =>
    scope.kind === "project" ? detail?.sessions ?? [] : [],
  );
  const [loading, setLoading] = useState(false);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      if (projectId) {
        const next = await runtime.projects.get(projectId);
        setSessions(next.sessions ?? []);
      } else {
        const next = await runtime.sessions.list({ fallback: false });
        setSessions(next.sessions ?? []);
      }
    } catch {
      if (projectId) setSessions(detail?.sessions ?? []);
    } finally {
      setLoading(false);
    }
  }, [detail?.sessions, projectId, runtime]);

  useEffect(() => {
    if (projectId && detail?.sessions) setSessions(detail.sessions);
  }, [detail?.sessions, projectId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    let disposed = false;
    let unsubscribe: (() => void) | null = null;
    runtime.events
      .subscribe("sessions_changed", () => {
        if (!disposed) void refresh();
      })
      .then((dispose) => {
        if (disposed) dispose();
        else unsubscribe = dispose;
      })
      .catch(() => {});
    const refreshFromWindow = () => {
      if (!disposed) void refresh();
    };
    window.addEventListener("lens:sessions-refresh", refreshFromWindow);
    return () => {
      disposed = true;
      unsubscribe?.();
      window.removeEventListener("lens:sessions-refresh", refreshFromWindow);
    };
  }, [refresh, runtime]);

  const summary = useMemo(
    () =>
      buildProjectFleetSummary({
        activeInFlight: inFlight,
        activeSessionMeta,
        detail,
        projects,
        scope,
        sessions,
      }),
    [activeSessionMeta, detail, inFlight, projects, scope, sessions],
  );

  return {
    ...summary,
    loading,
  };
}
