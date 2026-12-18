import { isWorkspaceResource } from "./projectWorkspaces";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  TaskDiscussionSummaries, actionColumnsFor, projectActionables, useActionColumnScopes, useActionColumnsRevision,
  type PersistedActionItem, type ProjectMeta,
} from "@/ui/extensions/host";
import type { SessionMeta } from "@/runtime/types/sessions";
import type { ProjectsHomeCardRow } from "./ProjectsHomeCards";
import { projectsHomeArchivePrompt, portfolioMetrics, useProjectsHomeArchiveDeferral } from "./ProjectsHomeCardsModel";
import { ProjectsHomeManagerAvatar, useProjectsHomeFleet, type ProjectsHomeFleet } from "./ProjectsHomeFleet";
import { buildProjectsHomeNeeds, usePendingProjectsHomeKeys, type ProjectsHomeNeed } from "./ProjectsHomeNeedsModel";
import { useProjectActivity } from "./useProjectActivity";
import { useProjectOpenDecisions, type ProjectOpenDecisions } from "./useProjectOpenDecisions";

type Projection = { fleet: ProjectsHomeFleet; card: ProjectsHomeCardRow; rows: ProjectsHomeNeed[]; partial: boolean };
type ProjectReaderProps = {
  project: ProjectMeta;
  showCards: boolean;
  tickets: readonly PersistedActionItem[];
  actionsUnavailable: boolean;
  now: number;
  sessions: readonly SessionMeta[] | null;
  publish(projectId: string, projection: Projection): void;
};

// Each keyed reader owns its project's subscriptions and can retire independently.
const ProjectReader = memo(function ProjectReader({ project, showCards, tickets, now, sessions, actionsUnavailable, publish }: ProjectReaderProps) {
  const decisions = useProjectOpenDecisions({ kind: "project", projectId: project.id }, true, false);
  const discussions = TaskDiscussionSummaries.useProject(project.id, tickets);
  // Activity is newest first. Both the last-change stamp and the archive
  // check need only its maximum timestamp, never the full feed or facets.
  const activity = useProjectActivity(project.id, { limit: 1, includeFacets: false });
  const latestActivityAt = useMemo(
    () =>
      activity.items.reduce(
        (latest, entry) => (Number.isFinite(entry.created_at) ? Math.max(latest, entry.created_at) : latest),
        0,
      ),
    [activity.items],
  );
  const fleet = useProjectsHomeFleet(project.id, showCards);
  const archiveDeferral = useProjectsHomeArchiveDeferral(project.id);
  // Column changes are signalled globally. Ignore other projects' publishes.
  useActionColumnsRevision();
  const columnPolicy = JSON.stringify(actionColumnsFor(project.id));
  // The Board and its column policy own these metrics. Fleet, comments and
  // project detail updates must not re-scan both weeks of ticket history.
  const metrics = useMemo(() => showCards && !actionsUnavailable
    ? portfolioMetrics(project.id, tickets, now, columnPolicy)
    : { blocked: null, review: null, progress: null, ready: null },
  [showCards, actionsUnavailable, project.id, tickets, now, columnPolicy]);
  const projection = useMemo(() => {
    const view = decisions.view;
    const open = view.state === "current" || view.state === "stale" ? view.decisions : [];
    const items = projectActionables({
      projectId: project.id, now, tickets, decisions: open, discussions: discussions.threads ?? [],
    });
    const localSessions = sessions;
    const activityTimes = [
      ...(latestActivityAt > 0 ? [latestActivityAt] : []), ...tickets.map(t => t.updatedAt),
      ...open.map(d => d.createdAt), ...(localSessions ?? []).map(s => s.updated_at),
    ];
    const sessionActivityKnown = localSessions !== null || project.session_count === 0;
    const archive = !activity.loading && !activity.error && !actionsUnavailable && sessionActivityKnown
      && !localSessions?.some(s => s.is_running || s.active_task_id)
      ? projectsHomeArchivePrompt(project, activityTimes, fleet.working, now, archiveDeferral)
      : null;
    const rows = buildProjectsHomeNeeds({ project, items, tickets, decisions, archive });
    const partial = actionsUnavailable || view.state !== "current" || discussions.threads === null;
    const sources = fleet.detail?.resources?.filter(isWorkspaceResource);
    const card: ProjectsHomeCardRow = {
      terms: [fleet.detail?.project.purpose, ...fleet.members.map(m => m.label),
        ...fleet.links.map(link => link.source), ...(sources ?? []).flatMap(r => [r.label, r.path])].join(" "),
      cover: fleet.detail?.project.metadata?.cover,
      sources: sources?.length,
      repos: sources?.filter(r => r.kind === "repo").length,
      team: fleet.loaded ? fleet.members.length : undefined,
      managerName: fleet.manager?.label,
      purpose: fleet.detail?.project.purpose,
      ...metrics,
      lastActivity: activityTimes.reduce((latest, time) => Number.isFinite(time) ? Math.max(latest, time) : latest,
        Math.max(project.updated_at || 0, project.created_at || 0)),
      online: fleet.loaded ? fleet.members.filter(member => member.state === "online").length : null,
      project, working: fleet.working, needs: partial && !rows.length ? null : rows.length,
      decisions: view.state === "current" ? view.openTotal : null,
      manager: fleet.manager ? <ProjectsHomeManagerAvatar compact fleet={fleet} projectName={project.name} /> : null,
    };
    return { card, rows, partial, fleet };
  }, [archiveDeferral, activity.error, activity.loading, actionsUnavailable, columnPolicy, decisions, discussions.threads,
    fleet, latestActivityAt, metrics, now, project, sessions, tickets]);
  useEffect(() => { publish(project.id, projection); }, [project.id, projection, publish]);
  return null;
});

/** Projects Center and its spine badge share the same actionability rules and readers. */
export function useProjectsHomeProjection({
  projects, actions, actionsUnavailable, now, sessions, showCards = true,
}: {
  projects: readonly ProjectMeta[];
  showCards?: boolean;
  actions: readonly PersistedActionItem[];
  actionsUnavailable: boolean;
  now: number;
  sessions: readonly SessionMeta[] | null;
}) {
  // Paint the first screen before requesting the rest. Every project still
  // mounts, even without a scroll, and global counts stay partial until then.
  const [budget, setBudget] = useState(6);
  useEffect(() => {
    if (budget >= projects.length) return;
    const timer = window.setTimeout(() => setBudget(n => n + 6), 48);
    return () => window.clearTimeout(timer);
  }, [budget, projects.length]);
  const reading = projects.slice(0, budget);
  useActionColumnScopes([...reading.map(p => p.id), UNSCOPED.id]);
  const columnsRevision = useActionColumnsRevision();
  const byProject = useProjectTickets(actions);
  const unscoped = byProject.get(UNSCOPED.id) ?? EMPTY_TICKETS;
  const rosters = useMemo(() => {
    if (!sessions) return null;
    const grouped = new Map<string, SessionMeta[]>();
    for (const session of sessions) {
      if (!session.project_id || session.archived_at) continue;
      const rows = grouped.get(session.project_id);
      if (rows) rows.push(session);
      else grouped.set(session.project_id, [session]);
    }
    return grouped;
  }, [sessions]);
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
    const items = projectActionables({ projectId: UNSCOPED.id, now, tickets: unscoped, decisions: [], discussions: [] });
    return buildProjectsHomeNeeds({
      project: UNSCOPED, items, tickets: unscoped, decisions: NO_DECISIONS,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [unscoped, actionsUnavailable, now, columnsRevision]);
  const rows = useMemo(() => [...unscopedRows, ...projections.flatMap(p => p.rows)], [projections, unscopedRows]);
  const pendingKeys = usePendingProjectsHomeKeys();
  const counts = useMemo(() => ({
    ...Object.fromEntries(projections.map(p => [
      p.card.project.id, p.rows.filter(row => !pendingKeys.has(row.key)).length,
    ])),
    ...(unscopedRows.length ? { [UNSCOPED.id]: unscopedRows.filter(row => !pendingKeys.has(row.key)).length } : {}),
  }), [projections, pendingKeys, unscopedRows]);
  const fleets = useMemo(() => new Map(projections.map(p => [p.card.project.id, p.fleet])), [projections]);
  const readers = reading.map(project => (
    <ProjectReader key={project.id} project={project} now={now} publish={publish}
      showCards={showCards} tickets={byProject.get(project.id) ?? EMPTY_TICKETS}
      sessions={rosters ? rosters.get(project.id) ?? EMPTY_SESSIONS : null} actionsUnavailable={actionsUnavailable} />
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

// Preserve immutable bucket identities across unrelated Board publishes.
// The previous snapshot is visit-local and only an optimization, never a
// fallback for missing rows.
function useProjectTickets(actions: readonly PersistedActionItem[]) {
  const previous = useRef(new Map<string, PersistedActionItem[]>());
  const grouped = useMemo(() => {
    const next = new Map<string, PersistedActionItem[]>();
    for (const ticket of actions) {
      const id = ticket.egregoreProjectId ?? UNSCOPED.id;
      const group = next.get(id);
      if (group) group.push(ticket);
      else next.set(id, [ticket]);
    }
    for (const [id, rows] of next) {
      const last = previous.current.get(id);
      if (last && last.length === rows.length && rows.every((row, i) => row === last[i])) next.set(id, last);
    }
    return next;
  }, [actions]);
  useEffect(() => { previous.current = grouped; }, [grouped]);
  return grouped;
}

const EMPTY_SESSIONS: readonly SessionMeta[] = [];
const EMPTY_TICKETS: readonly PersistedActionItem[] = [];

/** The board's no-project scope, as Needs you names it. */
export const UNSCOPED: Pick<ProjectMeta, "id" | "name" | "icon" | "color"> = { id: "", name: "Action Board", icon: null, color: null };
const NO_DECISIONS: ProjectOpenDecisions = {
  view: { state: "current", decisions: [], openTotal: 0, readAt: 0 }, retry: null, answer: null, reopen: null,
  remove: null, decided: { state: "unavailable" }, retryDecided: null, notice: null, setNotice: () => {},
};
