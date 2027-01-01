import { PROJECTS_CENTER_TITLE } from "./projectsDashboardNavigation";
import { useCallback, useLayoutEffect, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { ArrowUpDown, Plus, RefreshCw, Search } from "lucide-react";
import { Button } from "@/ui/design/primitives";
import { openOverlay, requestProjectsHomeRefresh, SubagentListPopover, useAgentHealthAlerts, useWaitingAgentRequests, type PersistedActionItem, type ProjectMeta } from "@/ui/extensions/host";
import type { ProjectActionItemsSource } from "@/ports/extensions/ProjectIntegrationPort";
import { isBackendTimeoutError } from "@/lib/backendTimeout";
import { useLensRuntime } from "@/runtime";
import { useFrameHolds } from "@/ui/workbench/frame/surfaceHeader";
import type { SessionMeta } from "@/runtime/types/sessions";
import { ProjectWelcome } from "./ProjectWelcome";
import { ProjectsHomeCards, type ProjectsHomeCardRow } from "./ProjectsHomeCards";
import { restoreProjectsHomeProject, useHomePins } from "./ProjectsHomeCardsModel";
import { machineSubagentsFromFleets } from "./ProjectsHomeFleet";
import { buildRequestNeeds, usePendingProjectsHomeKeys } from "./ProjectsHomeNeedsModel";
import { useNeedsYouQueue } from "./useNeedsYouQueue";
import {
  ProjectsHomeNeedDetail, ProjectsHomeNeeds, ProjectsHomeNeedsProvider,
} from "./ProjectsHomeNeeds";
import { ProjectsHomeItemPortal } from "./ProjectsHomeItem";
import { portfolioCovers } from "@/ui/design/ProjectLandscape";
import { ProjectsHomePreview } from "./ProjectsHomePreview";
import { healthMatters, usePublishProjectsHomeCounts } from "./projectsHomeCounts";
import { useProjectsHomeNow, useProjectsHomeProjection } from "./ProjectsHomeProjection";
import {
  presentWaitingRequests,
  usePublishWaitingRequestProjects,
  type InventoryWitness,
  type WaitingRequestCatalogSnapshot,
} from "./projectWaitingRequests";
import { usePhonePage } from "@/lib/phoneHistory";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import { useLensDesign } from "./projectDesign";
import { ProjectsRoom } from "./ProjectsRoom";
import "./ProjectsHome.css";

const filters = { all: "All", blocked: "Blocked", review: "In review", progress: "In progress", done: "Done · 7d" };
const sorts = { attention: "Needs attention", recent: "Recent first", name: "Name", team: "Team size" };
type Sort = keyof typeof sorts;
type Filter = keyof typeof filters;
export type ProjectReturn = {
  query: string; filter: Filter; sort?: Sort; top: number; project: string;
  /** The project whose page stood beside the list; null or absent is Today. */
  page?: string | null;
};

function buildHomeCardRow(
  card: ProjectsHomeCardRow,
  cover: string | undefined,
  count: number,
  pinned: boolean,
  togglePin: (id: string) => void,
) {
  return {
    ...card,
    cover,
    done: card.completions?.reduce((a, n) => a + n, 0),
    attention: count * 10000 + (card.blocked ?? 0) * 100 + (card.review ?? 0) * 2 + (card.progress ?? 0),
    needs: card.needs === null && !count ? null : count,
    pinned,
    togglePin: () => togglePin(card.project.id),
  };
}

function projectScrollArea(home: HTMLElement | null) {
  const cards = home?.querySelector(".ph-cards-section, [data-list-scroll]");
  return cards && getComputedStyle(cards).overflowY === "auto"
    ? cards : home?.closest(".lens-projects-dashboard");
}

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
  const design = useLensDesign();
  const [expandedId, setExpandedId] = useState<string | null>(returnTo?.current?.page ?? null);
  const phone = usePhoneLayout();
  // Today and one project's page are two steps for Back.
  usePhonePage("projects-room", phone && homeActive !== false ? expandedId ?? "" : null, key => setExpandedId(key || null));
  const home = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState(returnTo?.current?.query ?? "");
  const [filter, setFilter] = useState<Filter>(returnTo?.current?.filter ?? "all");
  const [sort, setSort] = useState<Sort>(returnTo?.current?.sort ?? "attention");
  const clear = useCallback(() => { setQuery(""); setFilter("all"); }, []);
  const coversRef = useRef<ReadonlyMap<string, string>>(new Map());
  const queryRef = useRef(query);
  queryRef.current = query;
  const filterRef = useRef(filter);
  filterRef.current = filter;
  const sortRef = useRef(sort);
  sortRef.current = sort;
  const pageRef = useRef<string | null>(null);
  pageRef.current = design === "deco" ? expandedId : null;
  // Obsidian Deco lists the projects in the rail.
  const listOf = useCallback(() => design === "deco"
    ? Array.from(document.querySelectorAll<HTMLElement>("[data-projects-rail]")).find(list => list.dataset.projectsRail === homePaneId) ?? null
    : home.current, [design, homePaneId]);
  const enter = useCallback((project: string) => {
    if (returnTo) {
      returnTo.current = {
        query: queryRef.current,
        filter: filterRef.current,
        sort: sortRef.current,
        project,
        page: pageRef.current,
        top: projectScrollArea(listOf())?.scrollTop ?? 0,
      };
    }
    onOpenProject(project, coversRef.current);
  }, [listOf, onOpenProject, returnTo]);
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
  const { readers, projections, results, rows: boardRows, counts, fleets } = useProjectsHomeProjection({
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
  const queue = useNeedsYouQueue();
  const requestRows = useMemo(() => buildRequestNeeds(queue, projects), [projects, queue]);
  const rows = useMemo(() => [...boardRows, ...requestRows], [boardRows, requestRows]);
  const answered = usePendingProjectsHomeKeys();
  const asked = useMemo(() => requestRows.filter(row => !answered.has(row.key)), [answered, requestRows]);
  const allCounts = useMemo(() => Object.fromEntries(active.map(({ id }) => [
    id, (counts[id] ?? 0) + (byProject.get(id)?.length ?? 0) + asked.filter(row => row.project.id === id).length,
  ])), [active, asked, byProject, counts]);
  const boardCount = Object.values(counts).reduce((total, count) => total + count, 0);
  const pending = !projectsLoaded || projections.length < active.length;
  const partial = pending || actionsUnavailable || projections.some(p => p.partial);
  usePublishProjectsHomeCounts(homePaneId, allCounts, fleets, boardCount + asked.length + requests.length + healthMatters(alerts, design), boardCount, !partial, actionItemsSource);
  const { pins, togglePin } = useHomePins();
  const covers = useMemo(() => portfolioCovers(active.map(project => ({
    id: project.id, cover: results.get(project.id)?.card.cover,
  }))), [active, results]);
  coversRef.current = covers;
  const cardRowsByIdRef = useRef<Map<string, {
    card: (typeof projections)[number]["card"];
    cover: string | undefined;
    count: number;
    pinned: boolean;
    row: ReturnType<typeof buildHomeCardRow>;
  }>>(new Map());
  const cards = useMemo(() => {
    const cache = cardRowsByIdRef.current;
    const nextIds = new Set<string>();
    const list = projections.map(({ card }) => {
      const id = card.project.id;
      nextIds.add(id);
      const count = allCounts[id] ?? 0;
      const cover = covers.get(id);
      const pinned = pins.has(id);
      const prev = cache.get(id);
      if (prev && prev.card === card && prev.cover === cover && prev.count === count && prev.pinned === pinned) {
        return prev.row;
      }
      const row = buildHomeCardRow(card, cover, count, pinned, togglePin);
      cache.set(id, { card, cover, count, pinned, row });
      return row;
    });
    for (const id of cache.keys()) {
      if (!nextIds.has(id)) cache.delete(id);
    }
    return list.sort((a, b) => {
      const pin = Number(b.pinned) - Number(a.pinned);
      if (pin) return pin;
      if (sort === "name") return a.project.name.localeCompare(b.project.name);
      if (sort === "team") return (b.team ?? 0) - (a.team ?? 0);
      if (sort === "attention" && b.attention !== a.attention) return b.attention - a.attention;
      return (b.lastActivity ?? 0) - (a.lastActivity ?? 0);
    });
  }, [allCounts, covers, pins, projections, sort, togglePin]);
  const needle = query.trim().toLocaleLowerCase();
  const matching = useMemo(() => {
    if (!needle) return cards;
    return cards.filter(card =>
      `${card.project.name} ${card.project.description ?? ""}`.toLocaleLowerCase().includes(needle)
      || card.terms?.toLocaleLowerCase().includes(needle),
    );
  }, [cards, needle]);
  const shownCards = useMemo(
    () => (filter === "all" ? matching : matching.filter(card => (card[filter] ?? 0) > 0)),
    [filter, matching],
  );
  const shownArchived = useMemo(() => {
    if (filter !== "all") return [];
    if (!needle) return archived;
    return archived.filter(project =>
      `${project.name} ${project.description ?? ""}`.toLocaleLowerCase().includes(needle),
    );
  }, [archived, filter, needle]);
  const filterTotals = useMemo(() => {
    const out: Record<Filter, string | number> = { all: "–", blocked: "–", review: "–", progress: "–", done: "–" };
    if (pending) return out;
    out.all = matching.length;
    for (const key of ["blocked", "review", "progress", "done"] as const) {
      out[key] = matching.some(card => card[key] == null)
        ? "–"
        : matching.reduce((sum, card) => sum + (card[key] ?? 0), 0);
    }
    return out;
  }, [matching, pending]);
  const total = (key: Filter) => filterTotals[key];
  /** Back from a project: its line in the list has the focus again, where it stood. */
  const comeBack = (list: HTMLElement | null) => {
    const place = returnTo?.current;
    if (!place || !returnTo || !homeActive || pending || !list) return;
    const opener = Array.from(list.querySelectorAll<HTMLButtonElement>("[data-project-open]"))
      .find(el => el.dataset.projectOpen === place.project);
    if (!opener && cards.some(card => card.project.id === place.project && !card.terms)) return;
    const parent = projectScrollArea(list);
    if (parent) parent.scrollTop = place.top;
    opener?.focus({ preventScroll: true });
    returnTo.current = null;
  };
  useLayoutEffect(() => {
    if (design !== "deco") comeBack(home.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cards, design, homeActive, pending, returnTo]);
  useFrameHolds("projects");
  const activeCard = shownCards.some(card => card.project.id === expandedId) ? expandedId : null;
  // C-125/C-131 / Refresh re-reads what the home shows (projects,
  // sessions, and tickets) via the owning host invalidation seam and source.
  const refresh = () => {
    if (refreshing) return;
    setRefreshing(true);
    requestProjectsHomeRefresh();
    void Promise.resolve(actionItemsSource?.refresh())
      .catch(() => undefined)
      .finally(() => setRefreshing(false));
  };

  const searchKeys = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter" && !event.nativeEvent.isComposing && shownCards.length) enter(shownCards[0].project.id);
    if (event.key === "Escape" && query) { event.preventDefault(); setQuery(""); }
  };

  const empty = projectsLoaded && projects.length === 0;
  const itemPortal = <ProjectsHomeItemPortal homePaneId={homePaneId} renderItem={key => <ProjectsHomeNeedDetail itemKey={key} />} />;
  const openItem = (key: string) => { const row = rows.find(r => r.key === key); if (row) onOpenItem(key, row.title); };
  if (design === "deco") return <div className="lens-projects-home" ref={home}>
    {readers}
    <ProjectsHomeNeedsProvider rows={rows} onOpenItem={openItem}>
      <ProjectsRoom paneId={homePaneId} drawn={comeBack} first={empty && homeActive !== false && <ProjectWelcome quiet projects={projects} onOpenProject={enter} />} cards={cards} shown={shownCards} archived={shownArchived} loading={projectsLoading} partial={partial}
        search={{ query, set: setQuery, keys: searchKeys, refresh, refreshing }}
        filter={{ value: filter, choose: key => setFilter(key as Filter), labels: filters, all: "all", totals: filterTotals, clear }}
        sort={{ value: sort, choose: key => setSort(key as Sort), labels: sorts }}
        page={expandedId} choose={setExpandedId} enter={enter} restore={restoreProjectsHomeProject}
        requests={requests} requestsByProject={byProject} alerts={alerts}
        fleets={fleets} tickets={actions} subagents={machineSubagents} now={now} />
      {itemPortal}
    </ProjectsHomeNeedsProvider>
  </div>;
  return <div className="lens-projects-home" ref={home}>
    {readers}
    <ProjectsHomeNeedsProvider rows={rows} resetKey={activeCard}
      onExpand={scope => { if (scope === "queue") setExpandedId(null); }}
      onOpenItem={openItem}>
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
            onKeyDown={searchKeys} />
          <button type="button" onClick={refresh} disabled={refreshing} aria-busy={refreshing || undefined}
            title="Read projects, sessions and tickets again" aria-label="Refresh">
            {refreshing ? <RefreshCw size={18} aria-hidden="true" data-spinning /> : <Search size={18} aria-hidden="true" />}
          </button>
        </div>
        <Button className="ph-new" onClick={() => openOverlay({ kind: "create-project" })}><Plus size={17} />New project</Button>
      </header>}
      {empty && homeActive !== false && <ProjectWelcome projects={projects} onOpenProject={enter} />}
      {(!empty || partial || rows.length || requests.length || alerts.length) ? <ProjectsHomeNeeds scope="queue" portfolio
        unknown={partial} requests={requests} alerts={alerts} /> : null}
      {cards.length > 0 && <div className="pc-filters" role="group" aria-label="Filter by project activity">
        {(Object.keys(filters) as Filter[]).map(key => <button key={key} type="button" data-work={key}
          aria-pressed={filter === key} onClick={() => setFilter(key)}>
          {filters[key]} <strong>{total(key)}</strong></button>)}
        <label className="ph-sort"><ArrowUpDown aria-hidden="true" size={15} />
          <select value={sort} aria-label="Sort projects" onChange={event => setSort(event.target.value as Sort)}>
            {Object.entries(sorts).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
          </select>
        </label>
      </div>}
      <ProjectsHomeCards rows={shownCards} archived={shownArchived} loading={projectsLoading} expandedId={activeCard}
        onExpand={setExpandedId} onGo={enter} onRestore={restoreProjectsHomeProject}
        filter={needle || filter !== "all" ? { query: query.trim() || filters[filter], clear } : undefined}
        renderPreview={project => <ProjectsHomePreview project={project} items={actions} unavailable={actionsUnavailable} />}
        renderNeeds={id => <ProjectsHomeNeeds scope="card" projectId={id} unknown={results.get(id)?.partial} requests={byProject.get(id)} />} />
      {itemPortal}
    </ProjectsHomeNeedsProvider>
  </div>;
}
