import type { ProjectMeta, SessionMeta } from "@/ports";
import type { SurfaceInstance } from "@/ui/workbench/protocol";

export type ActiveProjectRailScope = {
  project: ProjectMeta;
  sessions: SessionMeta[];
  runningSessions: SessionMeta[];
};

export function projectDashboardProjectId(
  surface: SurfaceInstance | null,
): string | null {
  // Any project-scoped extension surface (dashboard, coding mode, wiki, …)
  // declares its project through params.projectId — the rail follows that
  // generically instead of allow-listing surface ids.
  if (surface?.kind !== "extension") return null;
  const projectId = surface.params?.projectId;
  return typeof projectId === "string" && projectId.trim()
    ? projectId.trim()
    : null;
}

export function projectsDashboardHomeActive(
  surface: SurfaceInstance | null,
): boolean {
  return Boolean(
    surface?.kind === "extension" &&
      surface.extensionId === "lens.projects" &&
      surface.extensionSurfaceId === "projects-dashboard" &&
      !projectDashboardProjectId(surface),
  );
}

export function recentProjectSessionsForRail(
  sessions: readonly SessionMeta[],
): { limit: number; total: number; visible: SessionMeta[] } {
  const limit = 5;
  const all = sessions
    .filter((session) => Boolean(session.project_id) && !session.archived_at)
    .sort((left, right) => right.updated_at - left.updated_at);
  return { limit, total: all.length, visible: all.slice(0, limit) };
}

/** The project "view" is sticky: it holds while the active main surface is
 * a project-scoped extension surface (dashboard, coding mode) OR a chat on
 * one of the project's sessions, so diving into a session keeps the rail
 * scoped to that project. */
export function activeProjectIdForRail({
  currentSessionId,
  sessions,
  surface,
}: {
  currentSessionId: string | null;
  sessions: SessionMeta[];
  surface: SurfaceInstance | null;
}): string | null {
  const fromDashboard = projectDashboardProjectId(surface);
  if (fromDashboard) return fromDashboard;
  if (surface?.kind !== "chat") return null;
  const sessionId = surface.sessionId ?? currentSessionId;
  if (!sessionId) return null;
  const session = sessions.find((candidate) => candidate.id === sessionId);
  return session?.project_id ?? null;
}

export function buildActiveProjectRailScope({
  projectId,
  projects,
  sessions,
}: {
  projectId: string | null;
  projects: ProjectMeta[];
  sessions: SessionMeta[];
}): ActiveProjectRailScope | null {
  if (!projectId) return null;
  const project = projects.find((candidate) => candidate.id === projectId);
  if (!project) return null;
  const scopedSessions = sessions
    .filter(
      (session) => session.project_id === projectId && !session.archived_at,
    )
    .sort((left, right) => {
      const runningDelta = Number(Boolean(right.is_running)) - Number(Boolean(left.is_running));
      return runningDelta || right.updated_at - left.updated_at;
    });
  return {
    project,
    sessions: scopedSessions,
    runningSessions: scopedSessions.filter((session) => session.is_running),
  };
}
