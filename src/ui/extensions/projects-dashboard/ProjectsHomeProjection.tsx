import { memo, useCallback, useEffect, useMemo, useState } from "react";
import {
  TaskDiscussionSummaries, projectActionables, useActionColumnScopes, useActionColumnsRevision,
  type PersistedActionItem, type ProjectMeta,
} from "@/ui/extensions/host";
import type { SessionMeta } from "@/runtime/types/sessions";
import type { ProjectsHomeCardRow } from "./ProjectsHomeCards";
import { projectsHomeArchivePrompt, projectsHomeTicketCounts, useProjectsHomeArchiveDeferral } from "./ProjectsHomeCardsModel";
import { ProjectsHomeManagerAvatar, useProjectsHomeFleet, type ProjectsHomeFleet } from "./ProjectsHomeFleet";
import { buildProjectsHomeNeeds, usePendingProjectsHomeKeys, type ProjectsHomeNeed } from "./ProjectsHomeNeedsModel";
import { useProjectActivity } from "./useProjectActivity";
import { useProjectOpenDecisions, type ProjectOpenDecisions } from "./useProjectOpenDecisions";

type Projection = { fleet: ProjectsHomeFleet; card: ProjectsHomeCardRow; rows: ProjectsHomeNeed[]; partial: boolean };
type ProjectReaderProps = {
  project: ProjectMeta;
  tickets: readonly PersistedActionItem[];
  actionsUnavailable: boolean;
  now: number;
  sessions: readonly SessionMeta[] | null;
  publish(projectId: string, projection: Projection): void;
};

// Each keyed reader owns its project's subscriptions and can retire independently.
const ProjectReader = memo(function ProjectReader({ project, tickets, now, sessions, actionsUnavailable, publish }: ProjectReaderProps) {
  const decisions = useProjectOpenDecisions({ kind: "project", projectId: project.id }, true);
  const discussions = TaskDiscussionSummaries.useProject(project.id, tickets);
  const activity = useProjectActivity(project.id, { limit: 100 });
  const fleet = useProjectsHomeFleet(project.id);
  const archiveDeferral = useProjectsHomeArchiveDeferral(project.id);
  const columnsRevision = useActionColumnsRevision();
  const projection = useMemo(() => {
    const view = decisions.view;
    const open = view.state === "current" || view.state === "stale" ? view.decisions : [];
    const items = projectActionables({
      projectId: project.id, now, tickets, decisions: open, discussions: discussions.threads ?? [],
    });
    const activityTimes = activity.items.map(entry => entry.created_at);
    const localSessions = sessions?.filter(s => s.project_id === project.id && !s.archived_at);
    const sessionActivityKnown = localSessions !== undefined || project.session_count === 0;
    const archive = !activity.loading && !activity.error && !actionsUnavailable && sessionActivityKnown
      && !localSessions?.some(s => s.is_running || s.active_task_id)
      ? projectsHomeArchivePrompt(project, [
        ...activityTimes, ...tickets.map(t => t.updatedAt),
        ...open.map(d => d.createdAt), ...(localSessions ?? []).map(s => s.updated_at),
      ], fleet.working, now, archiveDeferral)
      : null;
    const rows = buildProjectsHomeNeeds({ project, items, tickets, decisions, archive });
    const partial = actionsUnavailable || view.state !== "current" || discussions.threads === null;
    const card: ProjectsHomeCardRow = {
      project, working: fleet.working, needs: partial && !rows.length ? null : rows.length,
      ...(!actionsUnavailable ? projectsHomeTicketCounts(project.id, tickets) : { blocked: null, review: null }),
      manager: fleet.manager ? <ProjectsHomeManagerAvatar fleet={fleet} projectName={project.name} /> : null,
    };
    return { card, rows, partial, fleet };
  }, [archiveDeferral, activity.error, activity.items, activity.loading, actionsUnavailable, columnsRevision, decisions, discussions.threads,
    fleet, now, project, sessions, tickets]);
  useEffect(() => { publish(project.id, projection); }, [project.id, projection, publish]);
  return null;
});

/** Projects Center and its spine badge share the same actionability rules and readers. */
export function useProjectsHomeProjection({
  projects, actions, actionsUnavailable, now, sessions,
}: {
  projects: readonly ProjectMeta[];
  actions: readonly PersistedActionItem[];
  actionsUnavailable: boolean;
  now: number;
  sessions: readonly SessionMeta[] | null;
}) {
  // "" is the board scope of tickets with no project: Owner's own tickets (installs,
  // tests, sign-ins) usually have none, and they need him all the same (T-480).
  useActionColumnScopes([...projects.map(p => p.id), UNSCOPED.id]);
  const columnsRevision = useActionColumnsRevision();
  const byProject = useMemo(() => {
    const grouped = new Map<string, PersistedActionItem[]>();
    for (const ticket of actions) {
      const id = ticket.egregoreProjectId;
      if (!id) continue;
      const group = grouped.get(id);
      if (group) group.push(ticket);
      else grouped.set(id, [ticket]);
    }
    return grouped;
  }, [actions]);
  const [results, setResults] = useState<ReadonlyMap<string, Projection>>(new Map());
  const publish = useCallback((id: string, value: Projection) => {
    setResults(previous => previous.get(id) === value ? previous : new Map(previous).set(id, value));
  }, []);
  useEffect(() => {
    const ids = new Set(projects.map(p => p.id));
    setResults(prev => [...prev.keys()].some(id => !ids.has(id)) ? new Map([...prev].filter(([id]) => ids.has(id))) : prev);
  }, [projects]);
  const projections = useMemo(() => projects.flatMap(p => results.get(p.id) ?? []), [projects, results]);
  // Tickets assigned to the person with no project, read straight from the board.
  const unscopedRows = useMemo(() => {
    if (actionsUnavailable) return [];
    const items = projectActionables({ projectId: UNSCOPED.id, now, tickets: actions, decisions: [], discussions: [] });
    return buildProjectsHomeNeeds({
      project: UNSCOPED, items, tickets: actions.filter(t => !t.egregoreProjectId), decisions: NO_DECISIONS,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [actions, actionsUnavailable, now, columnsRevision]);
  const rows = useMemo(() => [...unscopedRows, ...projections.flatMap(p => p.rows)], [projections, unscopedRows]);
  const pendingKeys = usePendingProjectsHomeKeys();
  const counts = useMemo(() => ({
    ...Object.fromEntries(projections.map(p => [
      p.card.project.id, p.rows.filter(row => !pendingKeys.has(row.key)).length,
    ])),
    ...(unscopedRows.length ? { [UNSCOPED.id]: unscopedRows.filter(row => !pendingKeys.has(row.key)).length } : {}),
  }), [projections, pendingKeys, unscopedRows]);
  const fleets = useMemo(() => new Map(projections.map(p => [p.card.project.id, p.fleet])), [projections]);
  const readers = projects.map(project => (
    <ProjectReader key={project.id} project={project} now={now} publish={publish}
      tickets={byProject.get(project.id) ?? EMPTY_TICKETS} sessions={sessions} actionsUnavailable={actionsUnavailable} />
  ));
  return { readers, projections, results, rows, counts, fleets };
}

export function useProjectsHomeNow() {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  return now;
}

const EMPTY_TICKETS: readonly PersistedActionItem[] = [];

/** The board's no-project scope, as Needs you names it. */
export const UNSCOPED: Pick<ProjectMeta, "id" | "name" | "icon" | "color"> = { id: "", name: "Action Board", icon: null, color: null };
const NO_DECISIONS: ProjectOpenDecisions = {
  view: { state: "current", decisions: [], openTotal: 0, readAt: 0 }, retry: null, answer: null, reopen: null,
  remove: null, decided: { state: "unavailable" }, retryDecided: null, notice: null, setNotice: () => {},
};
