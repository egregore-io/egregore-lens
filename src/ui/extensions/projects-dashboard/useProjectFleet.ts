import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { LENS_PROJECTS_REFRESH_EVENT } from "@/lib/protocol";
import { reportRendererFailure } from "@/lib/rendererLog";
import { useLensRuntime } from "@/runtime";
import type {
  ProjectDashboardScope,
  ProjectDashboardWidgetRenderProps,
} from "@/ui/extensions/host";
import { evictProjectDetailCacheSafe, readProjectDetailCachedSafe } from "./projectReadCacheAccess";
import type { ProjectDetail, ProjectMeta } from "@/runtime/types/projects";
import type { SessionMeta } from "@/runtime/types/sessions";
import {
  buildProjectFleetSummary,
  type ProjectFleetLinkMember,
  type ProjectFleetSummary,
} from "./projectFleet";
import {
  projectRefreshConcerns,
  useProjectLinkedFleet,
  useProjectRuntimeLinks,
} from "./useProjectLinkedFleet";

export type ProjectFleetState = ProjectFleetSummary & {
  loading: boolean;
  /** Opens a provider-linked member through its integration's open seat. */
  openLink(member: ProjectFleetLinkMember): void;
};

export function useProjectFleet({
  detail,
  projects,
  scope,
  session,
}: {
  detail: ProjectDetail | null;
  projects: ProjectMeta[];
  scope: ProjectDashboardScope;
  session: ProjectDashboardWidgetRenderProps["session"];
}): ProjectFleetState {
  const runtime = useLensRuntime();
  const activeSessionMeta = session.available
    ? session.activeSessionMeta ?? null
    : null;
  const inFlight = session.available ? Boolean(session.inFlight) : false;
  const projectId = scope.kind === "project" ? scope.projectId : null;
  const [sessions, setSessions] = useState<SessionMeta[]>(() =>
    scope.kind === "project" ? detail?.sessions ?? [] : [],
  );
  const [loading, setLoading] = useState(false);
  // Late-result fence: a read applies only if it is the newest one started
  // for the scope still shown.
  const request = useRef(0);
  const links = useProjectRuntimeLinks(projectId);
  const linked = useProjectLinkedFleet({ projectId, links });

  const refresh = useCallback(async () => {
    const sequence = ++request.current;
    const isCurrent = () => sequence === request.current;
    setLoading(true);
    try {
      if (projectId) {
        const next = await readProjectDetailCachedSafe(runtime.projects, projectId);
        if (isCurrent()) setSessions(next.sessions ?? []);
      } else {
        const next = await runtime.sessions.list({ fallback: false });
        if (isCurrent()) setSessions(next.sessions ?? []);
      }
    } catch (error) {
      reportRendererFailure(
        "projects.fleet.refresh_failed",
        "lens.projects.fleet",
        "project fleet session refresh failed",
        { error, details: { projectId: projectId ?? null } },
      );
      if (projectId && isCurrent()) setSessions(detail?.sessions ?? []);
    } finally {
      if (isCurrent()) setLoading(false);
    }
  }, [detail?.sessions, projectId, runtime]);

  useEffect(() => {
    if (projectId && detail?.sessions) setSessions(detail.sessions);
  }, [detail?.sessions, projectId]);

  useEffect(() => {
    void refresh();
    return () => {
      request.current += 1;
    };
  }, [refresh]);

  useEffect(() => {
    let disposed = false;
    const unsubscribes: Array<() => void> = [];
    runtime.events
      .subscribe("sessions_changed", () => {
        if (!disposed) {
          if (projectId) evictProjectDetailCacheSafe(runtime.projects, projectId);
          void refresh();
        }
      })
      .then((dispose) => {
        if (disposed) dispose();
        else unsubscribes.push(dispose);
      })
      .catch((error: unknown) => {
        reportRendererFailure(
          "projects.fleet.refresh_failed",
          "lens.projects.fleet",
          "sessions_changed event subscription failed",
          { error, details: { projectId: projectId ?? null } },
        );
      });
    const refreshFromWindow = (event: Event) => {
      if (!disposed) {
        if (projectId) evictProjectDetailCacheSafe(runtime.projects, projectId, event);
        void refresh();
      }
    };
    // Project changes arrive only through the global AG-UI consumer's
    // window event (see useProjectRuntimeLinks).
    const refreshFromProjects = (event: Event) => {
      if (!disposed && (!projectId || projectRefreshConcerns(event, projectId))) {
        if (projectId) evictProjectDetailCacheSafe(runtime.projects, projectId, event);
        void refresh();
      }
    };
    window.addEventListener("lens:sessions-refresh", refreshFromWindow);
    window.addEventListener(LENS_PROJECTS_REFRESH_EVENT, refreshFromProjects);
    return () => {
      disposed = true;
      for (const unsubscribe of unsubscribes) unsubscribe();
      window.removeEventListener("lens:sessions-refresh", refreshFromWindow);
      window.removeEventListener(LENS_PROJECTS_REFRESH_EVENT, refreshFromProjects);
    };
  }, [projectId, refresh, runtime]);

  const summary = useMemo(
    () =>
      buildProjectFleetSummary({
        activeInFlight: inFlight,
        activeSessionMeta,
        detail,
        linkMembers: linked.members,
        projects,
        scope,
        sessions,
      }),
    [activeSessionMeta, detail, inFlight, linked.members, projects, scope, sessions],
  );

  return {
    ...summary,
    loading,
    openLink: linked.open,
  };
}
