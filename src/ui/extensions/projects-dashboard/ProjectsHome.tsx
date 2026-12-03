import { Chip, SectionHeaderCount } from "@/ui/design/patterns";
import { PROJECTS_CENTER_TITLE } from "./projectsDashboardNavigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { Folder, RefreshCw, Search } from "lucide-react";
import { Button, Input } from "@/ui/design/primitives";
import { LENS_PROJECTS_REFRESH_EVENT } from "@/lib/protocol";
import { SubagentListPopover, useAgentHealthAlerts, useWaitingAgentRequests, type PersistedActionItem, type ProjectMeta } from "@/ui/extensions/host";
import type { ProjectActionItemsSource } from "@/ports/extensions/ProjectIntegrationPort";
import { isBackendTimeoutError } from "@/lib/backendTimeout";
import { useLensRuntime } from "@/runtime";
import type { SessionMeta } from "@/runtime/types/sessions";
import { ProjectsHomeCards } from "./ProjectsHomeCards";
import { restoreProjectsHomeProject } from "./ProjectsHomeCardsModel";
import { machineSubagentsFromFleets } from "./ProjectsHomeFleet";
import {
  ProjectsHomeNeedDetail, ProjectsHomeNeeds, ProjectsHomeNeedsProvider,
} from "./ProjectsHomeNeeds";
import { ProjectsHomeItemPortal } from "./ProjectsHomeItem";
import { ProjectsHomePreview } from "./ProjectsHomePreview";
import { usePublishProjectsHomeCounts } from "./projectsHomeCounts";
import { useProjectsHomeNow, useProjectsHomeProjection } from "./ProjectsHomeProjection";
import {
  presentWaitingRequests,
  usePublishWaitingRequestProjects,
  type InventoryWitness,
  type WaitingRequestCatalogSnapshot,
} from "./projectWaitingRequests";
import "./ProjectsHome.css";

export function ProjectsHome({ projects, actions, actionsUnavailable, actionItemsSource = null, projectsLoaded, projectsLoading = !projectsLoaded, projectsInventoryWitness, homePaneId, homeActive, onOpenProject, onOpenItem }: {
  projects: readonly ProjectMeta[];
  actions: readonly PersistedActionItem[];
  actionsUnavailable: boolean;
  actionItemsSource?: ProjectActionItemsSource | null;
  projectsLoaded: boolean;
  projectsLoading?: boolean;
  projectsInventoryWitness?: InventoryWitness;
  homePaneId: string;
  homeActive?: boolean;
  onOpenProject(id: string): void;
  onOpenItem(key: string, title: string): void;
}) {
  const [expandedId, setExpandedId] = useState<string | null>(null);
  // C-125: filter the project cards by name or purpose.
  const [query, setQuery] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const now = useProjectsHomeNow();
  const [sessions, setSessions] = useState<SessionMeta[] | null>(null);
  const runtime = useLensRuntime();
  useEffect(() => {
    let request = 0;
    let retryTimer: number | null = null;
    let timeoutAttempts = 0;
    const clearRetry = () => {
      if (retryTimer !== null) {
        window.clearTimeout(retryTimer);
        retryTimer = null;
      }
    };
    const refresh = () => {
      clearRetry();
      const current = ++request;
      void runtime.sessions.list({ fallback: false }).then(
        result => {
          if (current !== request) return;
          timeoutAttempts = 0;
          setSessions(result.sessions);
        },
        err => {
          if (current !== request) return;
          setSessions(null);
          if (isBackendTimeoutError(err)) {
            const delayMs = Math.min(1000 * (timeoutAttempts + 1), 3000);
            timeoutAttempts += 1;
            retryTimer = window.setTimeout(() => {
              retryTimer = null;
              if (current === request) refresh();
            }, delayMs);
          }
        },
      );
    };
    refresh();
    window.addEventListener("lens:sessions-refresh", refresh);
    return () => {
      ++request;
      clearRetry();
      window.removeEventListener("lens:sessions-refresh", refresh);
    };
  }, [runtime]);
  const [active, archived] = useMemo(() => [
    projects.filter(p => p.status !== "archived"), projects.filter(p => p.status === "archived"),
  ], [projects]);
  const { readers, projections, results, rows, counts, fleets } = useProjectsHomeProjection({
    projects: active, actions, actionsUnavailable, now, sessions,
  });
  const machineSubagents = useMemo(() => machineSubagentsFromFleets(fleets.values()), [fleets]);
  const waiting = useWaitingAgentRequests();
  const alerts = useAgentHealthAlerts();
  const inventoryWitness = useMemo<InventoryWitness>(
    () => projectsInventoryWitness ?? { current: projectsLoaded },
    [projectsInventoryWitness, projectsLoaded],
  );
  usePublishWaitingRequestProjects(projects, fleets, inventoryWitness);
  const latestCatalog = useRef<WaitingRequestCatalogSnapshot>({
    projects,
    fleets,
    inventoryWitness,
  });
  latestCatalog.current = { projects, fleets, inventoryWitness };
  const { requests, byProject } = useMemo(
    () => presentWaitingRequests(
      waiting,
      projects,
      fleets,
      () => latestCatalog.current,
      inventoryWitness,
    ),
    [fleets, inventoryWitness, projects, waiting],
  );
  const allCounts = useMemo(() => Object.fromEntries(active.map(({ id }) => [
    id, (counts[id] ?? 0) + (byProject.get(id)?.length ?? 0),
  ])), [active, byProject, counts]);
  const boardCount = Object.values(counts).reduce((total, count) => total + count, 0);
  const pending = !projectsLoaded || projections.length < active.length;
  const partial = pending || actionsUnavailable || projections.some(p => p.partial);
  usePublishProjectsHomeCounts(homePaneId, allCounts, fleets, boardCount + requests.length + alerts.length, boardCount, !partial, actionItemsSource);
  const cards = projections.map(({ card }) => {
    const count = allCounts[card.project.id] ?? 0;
    return { ...card, needs: card.needs === null && !count ? null : count };
  }).sort((a, b) => Number(!!b.working) - Number(!!a.working));
  const needle = query.trim().toLocaleLowerCase();
  const matches = (project: ProjectMeta) =>
    !needle || `${project.name} ${project.description ?? ""}`.toLocaleLowerCase().includes(needle);
  const shownCards = needle ? cards.filter(card => matches(card.project)) : cards;
  const shownArchived = needle ? archived.filter(matches) : archived;
  const activeCard = shownCards.some(card => card.project.id === expandedId) ? expandedId : null;
  // C-125/C-131: Refresh re-reads what the home shows: projects and their
  // details, sessions, and the tickets.
  const refresh = () => {
    if (refreshing) return;
    setRefreshing(true);
    window.dispatchEvent(new CustomEvent(LENS_PROJECTS_REFRESH_EVENT));
    window.dispatchEvent(new CustomEvent("lens:sessions-refresh"));
    void Promise.resolve(actionItemsSource?.refresh())
      .catch(() => undefined)
      .finally(() => setRefreshing(false));
  };

  return <div className="lens-projects-home">
    {readers}
    <ProjectsHomeNeedsProvider rows={rows} resetKey={activeCard}
      onExpand={scope => { if (scope === "queue") setExpandedId(null); }}
      onOpenItem={key => { const row = rows.find(r => r.key === key); if (row) onOpenItem(key, row.title); }}>
      <SectionHeaderCount as="header" className="ph-header" title={PROJECTS_CENTER_TITLE} titleAs="h1" countClassName="ph-chips"
        count={<>
        <Chip title="Active projects" aria-label={`${active.length} active projects`}><Folder />{projectsLoaded ? active.length : "–"}</Chip>
        {machineSubagents.length > 0 ? (
          <SubagentListPopover
            items={machineSubagents}
            showParentAgent
            triggerVariant="chip"
            testId="projects-home-subagents"
          />
        ) : null}
      </>}>
        <div className="ph-header-tools">
          <label className="ph-search">
            <Search aria-hidden="true" />
            <Input type="search" value={query} placeholder="Filter projects…" aria-label="Filter projects"
              onChange={event => setQuery(event.target.value)}
              onKeyDown={event => { if (event.key === "Escape" && query) { event.preventDefault(); setQuery(""); } }} />
          </label>
          <Button size="xs" variant="outline" onClick={refresh} disabled={refreshing} aria-busy={refreshing || undefined}
            title="Read projects, sessions and tickets again">
            <RefreshCw aria-hidden="true" data-spinning={refreshing || undefined} /> Refresh
          </Button>
        </div>
      </SectionHeaderCount>
      <ProjectsHomeNeeds scope="queue" unknown={partial} requests={requests} alerts={alerts} active={homeActive} />
      <ProjectsHomeCards rows={shownCards} archived={shownArchived} loading={projectsLoading} expandedId={activeCard}
        onExpand={setExpandedId} onGo={onOpenProject} onRestore={restoreProjectsHomeProject}
        filter={needle ? { query: query.trim(), clear: () => setQuery("") } : undefined}
        renderPreview={project => <ProjectsHomePreview project={project} items={actions} unavailable={actionsUnavailable} />}
        renderNeeds={id => <ProjectsHomeNeeds scope="card" projectId={id} unknown={results.get(id)?.partial} requests={byProject.get(id)} />} />
      <ProjectsHomeItemPortal homePaneId={homePaneId} renderItem={key => <ProjectsHomeNeedDetail itemKey={key} />} />
    </ProjectsHomeNeedsProvider>
  </div>;
}
