import { PROJECTS_CENTER_TITLE } from "./projectsDashboardNavigation";
import { useLayoutEffect, useEffect, useMemo, useRef, useState } from "react";
import { ArrowUpDown, Plus, RefreshCw, Search } from "lucide-react";
import { Button } from "@/ui/design/primitives";
import { LENS_PROJECTS_REFRESH_EVENT } from "@/lib/protocol";
import { openOverlay, SubagentListPopover, useAgentHealthAlerts, useWaitingAgentRequests, type PersistedActionItem, type ProjectMeta } from "@/ui/extensions/host";
import type { ProjectActionItemsSource } from "@/ports/extensions/ProjectIntegrationPort";
import { isBackendTimeoutError } from "@/lib/backendTimeout";
import { useLensRuntime } from "@/runtime";
import type { SessionMeta } from "@/runtime/types/sessions";
import { ProjectWelcome } from "./ProjectWelcome";
import { ProjectsHomeCards } from "./ProjectsHomeCards";
import { restoreProjectsHomeProject, useHomePins } from "./ProjectsHomeCardsModel";
import { machineSubagentsFromFleets } from "./ProjectsHomeFleet";
import {
  ProjectsHomeNeedDetail, ProjectsHomeNeeds, ProjectsHomeNeedsProvider,
} from "./ProjectsHomeNeeds";
import { ProjectsHomeItemPortal } from "./ProjectsHomeItem";
import { portfolioCovers } from "@/ui/design/ProjectLandscape";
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

const filters = { all: "All", blocked: "Blocked", review: "In review", progress: "In progress", done: "Done · 7d" };
type Sort = "attention" | "recent" | "name" | "team";
type Filter = keyof typeof filters;
export type ProjectReturn = { query: string; filter: Filter; sort?: Sort; top: number; project: string };

export function ProjectsHome({ returnTo, projects, actions, actionsUnavailable, actionItemsSource = null, projectsLoaded, projectsLoading = !projectsLoaded, projectsInventoryWitness, homePaneId, homeActive, onOpenProject, onOpenItem }: {
  returnTo?: { current: ProjectReturn | null };
  projects: readonly ProjectMeta[];
  actions: readonly PersistedActionItem[];
  actionsUnavailable: boolean;
  actionItemsSource?: ProjectActionItemsSource | null;
  projectsLoaded: boolean;
  projectsLoading?: boolean;
  projectsInventoryWitness?: InventoryWitness;
  homePaneId: string;
  homeActive?: boolean;
  onOpenProject(id: string, covers: ReadonlyMap<string, string>): void;
  onOpenItem(key: string, title: string): void;
}) {
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const home = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState(returnTo?.current?.query ?? "");
  const [filter, setFilter] = useState<Filter>(returnTo?.current?.filter ?? "all");
  const [sort, setSort] = useState<Sort>(returnTo?.current?.sort ?? "attention");
  const clear = () => { setQuery(""); setFilter("all"); };
  function enter(project: string) {
    if (returnTo) returnTo.current = { query, filter, sort, project, top: home.current?.closest(".lens-projects-dashboard")?.scrollTop ?? 0 };
    onOpenProject(project, covers);
  }
  const [refreshing, setRefreshing] = useState(false);
  const now = useProjectsHomeNow();
  const runtime = useLensRuntime();
  const sessionSource = runtime.sessions;
  const [roster, setRoster] = useState<{ source: typeof sessionSource; sessions: SessionMeta[] } | null>(null);
  const sessions = roster?.source === sessionSource ? roster.sessions : null;
  const hasSessions = projects.some(project => project.status !== "archived" && project.session_count !== 0);
  useEffect(() => {
    let active = true;
    let reading = false;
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
      // Invalidate the old response immediately. A burst needs only one follow-up.
      if (reading) return;
      reading = true;
      void sessionSource.list({ fallback: false }).then(
        result => {
          if (current !== request) return;
          timeoutAttempts = 0;
          setRoster({ source: sessionSource, sessions: result.sessions });
        },
        err => {
          if (current !== request) return;
          setRoster(null);
          if (isBackendTimeoutError(err)) {
            const delayMs = Math.min(1000 * (timeoutAttempts + 1), 3000);
            timeoutAttempts += 1;
            retryTimer = window.setTimeout(() => {
              retryTimer = null;
              if (current === request) refresh();
            }, delayMs);
          }
        },
      ).finally(() => {
        reading = false;
        if (active && current !== request) refresh();
      });
    };
    // The inventory includes the non-archived session count. Keep the event
    // listener even for zero, since a newly created session may precede its count.
    if (hasSessions) refresh();
    else setRoster(null);
    window.addEventListener("lens:sessions-refresh", refresh);
    return () => {
      active = false;
      ++request;
      clearRetry();
      window.removeEventListener("lens:sessions-refresh", refresh);
    };
  }, [sessionSource, hasSessions]);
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
  const { pins, togglePin } = useHomePins();
  const covers = useMemo(() => portfolioCovers(active.map(project => ({
    id: project.id, cover: results.get(project.id)?.card.cover,
  }))), [active, results]);
  const cards = projections.map(({ card }) => {
    const count = allCounts[card.project.id] ?? 0;
    return { ...card, cover: covers.get(card.project.id), done: card.completions?.reduce((a, n) => a + n, 0),
      attention: count * 10000 + (card.blocked ?? 0) * 100 + (card.review ?? 0) * 2 + (card.progress ?? 0),
      needs: card.needs === null && !count ? null : count,
      pinned: pins.has(card.project.id), togglePin: () => togglePin(card.project.id) };
  }).sort((a, b) => {
    const pin = Number(b.pinned) - Number(a.pinned);
    if (pin) return pin;
    if (sort === "name") return a.project.name.localeCompare(b.project.name);
    if (sort === "team") return (b.team ?? 0) - (a.team ?? 0);
    if (sort === "attention" && b.attention !== a.attention) return b.attention - a.attention;
    return (b.lastActivity ?? 0) - (a.lastActivity ?? 0);
  });
  const needle = query.trim().toLocaleLowerCase();
  const matches = (project: ProjectMeta) =>
    !needle || `${project.name} ${project.description ?? ""}`.toLocaleLowerCase().includes(needle);
  const matching = cards.filter(card => matches(card.project) || card.terms?.toLocaleLowerCase().includes(needle));
  const byFilter = (key: Filter) => key === "all" ? matching : matching.filter(card => (card[key] ?? 0) > 0);
  const total = (key: Filter) => pending ? "–" : key === "all" ? matching.length :
    matching.some(card => card[key] == null) ? "–" : matching.reduce((sum, card) => sum + (card[key] ?? 0), 0);
  const shownCards = byFilter(filter);
  const shownArchived = filter === "all" ? archived.filter(matches) : [];
  useLayoutEffect(() => {
    const place = returnTo?.current;
    if (!place || !returnTo || !homeActive || pending || !home.current) return;
    const opener = Array.from(home.current.querySelectorAll<HTMLButtonElement>("[data-project-open]"))
      .find(el => el.dataset.projectOpen === place.project);
    if (!opener && cards.some(card => card.project.id === place.project && !card.terms)) return;
    const parent = home.current.closest(".lens-projects-dashboard");
    if (parent) parent.scrollTop = place.top;
    opener?.focus({ preventScroll: true });
    returnTo.current = null;
  }, [cards, homeActive, pending, returnTo]);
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

  const empty = projectsLoaded && projects.length === 0;
  return <div className="lens-projects-home" ref={home}>
    {readers}
    <ProjectsHomeNeedsProvider rows={rows} resetKey={activeCard}
      onExpand={scope => { if (scope === "queue") setExpandedId(null); }}
      onOpenItem={key => { const row = rows.find(r => r.key === key); if (row) onOpenItem(key, row.title); }}>
      {!empty && <header className="ph-header">
        <div className="ph-heading">
          <h1 aria-label={PROJECTS_CENTER_TITLE}>Projects</h1>
          <span title="Active projects" aria-label={`${active.length} active projects`}>{projectsLoaded ? active.length : "–"}</span>
        </div>
        {machineSubagents.length > 0 ? (
          <SubagentListPopover
            items={machineSubagents}
            showParentAgent
            triggerVariant="chip"
            testId="projects-home-subagents"
          />
        ) : null}
        <div className="ph-search">
          <input type="search" value={query} placeholder="Find a project, repo or agent" aria-label="Filter projects"
            onChange={event => setQuery(event.target.value)}
            onKeyDown={event => { if (event.key === "Enter" && !event.nativeEvent.isComposing && shownCards.length) enter(shownCards[0].project.id); if (event.key === "Escape" && query) { event.preventDefault(); setQuery(""); } }} />
          <button type="button" onClick={refresh} disabled={refreshing} aria-busy={refreshing || undefined}
            title="Read projects, sessions and tickets again" aria-label="Refresh">
            {refreshing ? <RefreshCw size={18} aria-hidden="true" data-spinning /> : <Search size={18} aria-hidden="true" />}
          </button>
        </div>
        <Button className="ph-new" onClick={() => openOverlay({ kind: "create-project" })}><Plus size={17} />New project</Button>
      </header>}
      {empty && homeActive !== false && <ProjectWelcome projects={projects} onOpenProject={enter} />}
      {(!empty || partial || rows.length || requests.length || alerts.length) ? <ProjectsHomeNeeds scope="queue" portfolio
        unknown={partial} requests={requests} alerts={alerts} active={homeActive} /> : null}
      {cards.length > 0 && <div className="pc-filters" role="group" aria-label="Filter by project activity">
        {(Object.keys(filters) as Filter[]).map(key => <button key={key} type="button" data-work={key}
          aria-pressed={filter === key} onClick={() => setFilter(key)}>
          {filters[key]} <strong>{total(key)}</strong></button>)}
        <label className="ph-sort"><ArrowUpDown aria-hidden="true" size={15} />
          <select value={sort} aria-label="Sort projects" onChange={event => setSort(event.target.value as Sort)}>
            <option value="attention">Needs attention</option>
            <option value="recent">Recent first</option>
            <option value="name">Name</option>
            <option value="team">Team size</option>
          </select>
        </label>
      </div>}
      <ProjectsHomeCards rows={shownCards} archived={shownArchived} loading={projectsLoading} expandedId={activeCard}
        onExpand={setExpandedId} onGo={enter} onRestore={restoreProjectsHomeProject}
        filter={needle || filter !== "all" ? { query: query.trim() || filters[filter], clear } : undefined}
        renderPreview={project => <ProjectsHomePreview project={project} items={actions} unavailable={actionsUnavailable} />}
        renderNeeds={id => <ProjectsHomeNeeds scope="card" projectId={id} unknown={results.get(id)?.partial} requests={byProject.get(id)} />} />
      <ProjectsHomeItemPortal homePaneId={homePaneId} renderItem={key => <ProjectsHomeNeedDetail itemKey={key} />} />
    </ProjectsHomeNeedsProvider>
  </div>;
}
