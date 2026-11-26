import { Chip, SectionHeaderCount } from "@/ui/design/patterns";
import { IconButton } from "@/ui/design/primitives";
import { PROJECTS_CENTER_TITLE } from "./projectsDashboardNavigation";
import { memo, useCallback, useEffect, useMemo, useState } from "react";
import { Folder, MessageSquareWarning, PanelRight } from "lucide-react";
import {
  TaskDiscussionSummaries, projectActionables, useActionColumnScopes, useActionColumnsRevision, useLayoutMax,
  type PersistedActionItem, type ProjectMeta,
} from "@/ui/extensions/host";
import { useLensRuntime } from "@/runtime";
import type { SessionMeta } from "@/runtime/types/sessions";
import { ProjectsHomeCards, ProjectsHomeCardStyles, useProjectsHomeCardStyle, type ProjectsHomeCardRow } from "./ProjectsHomeCards";
import { projectsHomeArchivePrompt, projectsHomeTicketCounts, restoreProjectsHomeProject, useProjectsHomeArchiveDeferral } from "./ProjectsHomeCardsModel";
import { ProjectsHomeManagerAvatar, useProjectsHomeFleet, type ProjectsHomeFleet } from "./ProjectsHomeFleet";
import {
  buildProjectsHomeNeeds, ProjectsHomeNeedDetail, ProjectsHomeNeeds, ProjectsHomeNeedsProvider, usePendingProjectsHomeKeys, type ProjectsHomeNeed,
} from "./ProjectsHomeNeeds";
import { ProjectsHomeItemPortal } from "./ProjectsHomeItem";
import { usePublishProjectsHomeCounts } from "./projectsHomeCounts";
import { useProjectActivity } from "./useProjectActivity";
import { useProjectOpenDecisions } from "./useProjectOpenDecisions";
import "./ProjectsHome.css";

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
      activityTimes: activity.loading || activity.error ? undefined : activityTimes,
      manager: fleet.manager ? <ProjectsHomeManagerAvatar fleet={fleet} projectName={project.name} /> : null,
    };
    return { card, rows, partial, fleet };
  }, [archiveDeferral, activity.error, activity.items, activity.loading, actionsUnavailable, columnsRevision, decisions, discussions.threads,
    fleet, now, project, sessions, tickets]);
  useEffect(() => { publish(project.id, projection); }, [project.id, projection, publish]);
  return null;
});

export function ProjectsHome({ projects, actions, actionsUnavailable, projectsLoaded, homePaneId, onOpenProject, onOpenItem }: {
  projects: readonly ProjectMeta[];
  actions: readonly PersistedActionItem[];
  actionsUnavailable: boolean;
  projectsLoaded: boolean;
  homePaneId: string;
  onOpenProject(id: string): void;
  onOpenItem(key: string, title: string): void;
}) {
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [style, setStyle] = useProjectsHomeCardStyle();
  const { sideOpen, toggleSide } = useLayoutMax();
  const [now, setNow] = useState(Date.now);
  const [sessions, setSessions] = useState<SessionMeta[] | null>(null);
  const runtime = useLensRuntime();
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  useEffect(() => {
    let request = 0;
    const refresh = () => {
      const current = ++request;
      void runtime.sessions.list({ fallback: false }).then(
        result => { if (current === request) setSessions(result.sessions); },
        () => { if (current === request) setSessions(null); },
      );
    };
    refresh();
    window.addEventListener("lens:sessions-refresh", refresh);
    return () => { ++request; window.removeEventListener("lens:sessions-refresh", refresh); };
  }, [runtime]);
  const [active, archived] = useMemo(() => [
    projects.filter(p => p.status !== "archived"), projects.filter(p => p.status === "archived"),
  ], [projects]);
  useActionColumnScopes(active.map(p => p.id));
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
    const ids = new Set(active.map(p => p.id));
    setResults(prev => [...prev.keys()].some(id => !ids.has(id)) ? new Map([...prev].filter(([id]) => ids.has(id))) : prev);
  }, [active]);
  const projections = useMemo(() => active.flatMap(p => results.get(p.id) ?? []), [active, results]);
  const rows = useMemo(() => projections.flatMap(p => p.rows), [projections]);
  const pendingKeys = usePendingProjectsHomeKeys();
  const counts = useMemo(() => Object.fromEntries(projections.map(p => [
    p.card.project.id, p.rows.filter(row => !pendingKeys.has(row.key)).length,
  ])), [projections, pendingKeys]);
  const needsCount = Object.values(counts).reduce((sum, value) => sum + value, 0);
  const fleets = useMemo(() => new Map(projections.map(p => [p.card.project.id, p.fleet])), [projections]);
  usePublishProjectsHomeCounts(homePaneId, counts, fleets);
  const pending = !projectsLoaded || projections.length < active.length;
  const partial = pending || projections.some(p => p.partial);
  const cards = projections.map(({ card }) => ({
    ...card, needs: card.needs === null ? null : counts[card.project.id] ?? 0,
  })).sort((a, b) => Number(!!b.working) - Number(!!a.working));
  const working = cards.filter(card => !!card.working).length;
  const workingUnknown = pending || cards.some(card => card.working === null);
  const activeCard = active.some(p => p.id === expandedId) ? expandedId : null;

  return <div className="lens-projects-home">
    {active.map(project => <ProjectReader key={project.id} project={project} now={now} publish={publish}
      tickets={byProject.get(project.id) ?? EMPTY_TICKETS} sessions={sessions} actionsUnavailable={actionsUnavailable} />)}
    <ProjectsHomeNeedsProvider rows={rows} resetKey={activeCard}
      onExpand={scope => { if (scope === "queue") setExpandedId(null); }}
      onOpenItem={key => { const row = rows.find(r => r.key === key); if (row) onOpenItem(key, row.title); }}>
      <SectionHeaderCount as="header" className="ph-header" title={PROJECTS_CENTER_TITLE} titleAs="h1" countClassName="ph-chips" count={<>
        <Chip title="Active projects" aria-label={`${active.length} active projects`}><Folder />{projectsLoaded ? active.length : "–"}</Chip>
        <Chip title="Projects with agents working" aria-label={`${working} projects with agents working`}>
          <i data-working={working > 0} />{workingUnknown ? working ? `${working}+` : "–" : working}</Chip>
        <Chip title="Needs you" data-needs={needsCount > 0}><MessageSquareWarning />{partial ? needsCount ? `${needsCount}+` : "–" : needsCount}</Chip>
      </>}>
        <ProjectsHomeCardStyles style={style} onChange={setStyle} />
        <IconButton size="icon-sm" variant="outline" className="ph-side-toggle" aria-label="Side panel" aria-pressed={sideOpen}
          title={sideOpen ? "Close side panel" : "Open side panel"} onClick={toggleSide}><PanelRight size={14} /></IconButton>
      </SectionHeaderCount>
      <ProjectsHomeNeeds scope="queue" unknown={partial} />
      <ProjectsHomeCards style={style} rows={cards} archived={archived} expandedId={activeCard}
        onExpand={setExpandedId} onGo={onOpenProject} onRestore={restoreProjectsHomeProject}
        renderNeeds={id => <ProjectsHomeNeeds scope="card" projectId={id} unknown={results.get(id)?.partial} />} />
      <SectionHeaderCount as="section" className="ph-usage" aria-label="Usage" titleAs="h2" title="Usage" count="Harness quotas coming soon" />
      <ProjectsHomeItemPortal homePaneId={homePaneId} renderItem={key => <ProjectsHomeNeedDetail itemKey={key} />} />
    </ProjectsHomeNeedsProvider>
  </div>;
}

const EMPTY_TICKETS: readonly PersistedActionItem[] = [];
