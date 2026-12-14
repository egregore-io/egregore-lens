import { projectTrackers } from "./overviewTrackers";
export { projectTrackers, type ProjectTracker } from "./overviewTrackers";
import {
  Fragment,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type MutableRefObject,
  type ReactNode,
} from "react";
import {
  Activity,
  BarChart3,
  CircleHelp,
  Columns3,
  FileText,
  FolderGit2,
  Gauge,
  ListChecks,
  MessageSquare,
  Plus,
  Users,
  X,
  type LucideIcon,
} from "lucide-react";
import { Chip, EmptyState, PanelSurface, ResizeHandle, SectionHeaderCount, StyledRow } from "@/ui/design/patterns";
import { Button, TooltipProvider } from "@/ui/design/primitives";
import { setPanelDragActive } from "@/ui/extensions/host";
import {
  actionItemKind, countedActionItems, createExtensionStorage, isActionItemDone, NeedsYouGroupHeading,
  useActionColumns, WaitingAgentGroup,
} from "@/ui/extensions/host";
import type {
  ExtensionSurfaceRenderProps,
  PersistedActionItem,
  ProjectDetail,
  ProjectIntegrationOpenTarget,
  ProjectStatusDigestResult,
} from "@/ui/extensions/host";
import { OverviewWidgetFrame } from "./OverviewWidgetFrame";
import { ProjectActivityPanel } from "./ProjectActivityPanel";
import { ProjectIntegrationBento } from "./ProjectIntegrationBento";
import { OverviewActionablesBlock, useOverviewActionables, type OverviewActionables } from "./OverviewActionables";
import { useProjectWaitingRequests, type ProjectDetailWitness } from "./projectWaitingRequests";
import type { ProjectTaskCommentThread } from "@/ports/comments/CommentsPort";
import { ProjectManagerControl } from "./ProjectManagerControl";
import { DecisionNoticeLine, EmptyNeedsYou, NeedsYouAdornment, NeedsYouBody } from "./ProjectNeedsYouPanel";
import { renderDecisionDiscuss, useDecisionCardSender } from "./DecisionDiscussSlot";
import {
  buildProjectFleetSummary,
  type ProjectFleetLinkMember,
  type ProjectFleetMember,
  type ProjectFleetSessionMember,
} from "./projectFleet";
import { useProjectLinkedFleet } from "./useProjectLinkedFleet";
import { officialProjectIntegration, type OwnedProjectIntegration } from "./projectDependencyState";
import {
  isHiddenByDefault,
  isInProjectsBar,
  isProjectOverviewWidgetId,
  PROJECT_OVERVIEW_WIDGETS,
  projectOverviewSlotWidgets,
  projectOverviewWidget,
  type ProjectOverviewSlot,
  type ProjectOverviewWidgetId,
} from "./projectOverviewWidgets";
import { useProjectRuntimeLinkActions } from "./projectRuntimeLinkActions";
import {
  isWorkspaceResource,
  ProjectReposPanel,
  type FolderLinkOutcome,
} from "./projectWorkspaces";
import { useProjectDependency } from "./useProjectDependency";
import { ProgressTracker } from "../project-wiki/ProjectDocumentHeader";
import type { ProjectOpenDecisions } from "./useProjectOpenDecisions";

type DashboardSessionCapability = ExtensionSurfaceRenderProps["contract"]["capabilities"]["session"];

export type ProjectOverviewProps = {
  projectId: string;
  projectName?: string;
  onStatistics?(): void;
  detail: ProjectDetail | null;
  detailWitness?: ProjectDetailWitness;
  sessions: ProjectDetail["sessions"] | null;
  statusDigest: ProjectStatusDigestResult | null;
  /** This project's action items, from the official Action Board source. */
  actions: readonly PersistedActionItem[];
  actionsUnavailable: boolean;
  session: DashboardSessionCapability;
  decisions: ProjectOpenDecisions;
  /** The project's ticket comment threads (the Threads tab's read); null while unread or unavailable. */
  discussionThreads?: readonly ProjectTaskCommentThread[] | null;
  integrations: readonly OwnedProjectIntegration[];
  /** The shown project visit and the surface's commit-time ref to it (runtime link writers retire on a switch). */
  visit: object;
  currentVisit: MutableRefObject<object | null>;
  refreshProjectDetail(projectId: string): Promise<unknown>;
  selectedActionId: string | null;
  selectedThreadId: string | null;
  onSelectAction(id: string): void;
  onSelectThread(id: string): void;
  onNavigate(target: ProjectIntegrationOpenTarget): void;
  /** With a comment thread: the ticket opens at that thread. */
  onOpenActionBoardTab(selectedId: string | null, threadId?: string): void;
  onOpenSession(sessionId: string): void;
  onOpenPlan(slug: string): void;
  onOpenDecision?(decisionRef: string): void;
  onOpenThread?(threadId: string): void;
  onBrowseFolder(): Promise<FolderLinkOutcome | null>;
  onDetachFolder(resourceId: string): void;
  onLinkFolder(path: string): Promise<FolderLinkOutcome>;
  /** Edit mode (the page's "Edit widgets"): each widget shows Remove, and the Add widget tray lists the removed ones. */
  editing: boolean;
};

/** A widget's glyph in the Add widget tray. */
const WIDGET_GLYPHS: Record<ProjectOverviewWidgetId, LucideIcon> = {
  stats: Gauge,
  "action-board": Columns3,
  trackers: ListChecks,
  activity: Activity,
  "needs-you": CircleHelp,
  agents: Users,
  repos: FolderGit2,
  metrics: BarChart3,
};

type PendingFocus = Readonly<{ control: "add" | "remove"; id: ProjectOverviewWidgetId }>;

const overviewStorage = createExtensionStorage("projects-dashboard");
const RAIL_WIDTH_KEY = "overview:rail-width:v1";
const RAIL_MIN = 256;
const RAIL_DEFAULT = 416;
const RAIL_MAX = 560;

function clampRailWidth(width: number) {
  return Math.max(RAIL_MIN, Math.min(RAIL_MAX, Math.round(width)));
}

function readRailWidth() {
  try {
    const saved = overviewStorage.readJson<unknown>(RAIL_WIDTH_KEY, null);
    if (typeof saved === "number" && Number.isFinite(saved)) return clampRailWidth(saved);
  } catch {
    // A blocked store still allows resizing for this visit.
  }
  return RAIL_DEFAULT;
}

function OverviewGrid({ main, below, rail, railId }: {
  main: ReactNode;
  below: ReactNode;
  rail: ReactNode;
  railId: string;
}) {
  const [width, setWidth] = useState(readRailWidth);
  const gridRef = useRef<HTMLDivElement | null>(null);
  const drag = useRef<{
    pointer: number;
    x: number;
    lastX: number;
    width: number;
    handle: HTMLElement | null;
    rafId: number | null;
  } | null>(null);
  const applyLiveRailWidth = (next: number, handle?: HTMLElement | null) => {
    gridRef.current?.style.setProperty("--overview-rail-width", `${next}px`);
    if (handle) {
      handle.setAttribute("aria-valuenow", String(next));
      handle.setAttribute("aria-valuetext", `${next} pixels`);
    }
  };
  useEffect(() => {
    return () => {
      const active = drag.current;
      if (!active) return;
      if (active.rafId != null) window.cancelAnimationFrame(active.rafId);
      setPanelDragActive(false, "vertical");
      drag.current = null;
    };
  }, []);
  const save = (next: number, handle?: HTMLElement | null) => {
    const bounded = clampRailWidth(next);
    applyLiveRailWidth(bounded, handle);
    setWidth(bounded);
    try {
      overviewStorage.writeJson(RAIL_WIDTH_KEY, bounded);
    } catch {
      // Keep the current width when storage is unavailable.
    }
  };
  return (
    <div
      ref={gridRef}
      className="lens-projects-overview-grid"
      data-rail={rail ? undefined : "none"}
      style={{ "--overview-rail-width": `${width}px` } as CSSProperties}
    >
      {(main || below) && (
        <div className="lens-projects-overview-column">
          {main}
          {below}
        </div>
      )}
      {rail && (main || below) ? (
        <ResizeHandle
          className="lens-projects-overview-handle"
          role="separator"
          tabIndex={0}
          aria-label="Resize Overview rail"
          aria-controls={railId}
          aria-orientation="vertical"
          aria-valuemin={RAIL_MIN}
          aria-valuemax={RAIL_MAX}
          aria-valuenow={width}
          aria-valuetext={`${width} pixels`}
          title="Drag or use arrow keys to resize. Double-click to reset."
          onKeyDown={(event) => {
            if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
            event.preventDefault();
            save(width + (event.key === "ArrowLeft" ? 16 : -16), event.currentTarget);
          }}
          onDoubleClick={(event) => save(RAIL_DEFAULT, event.currentTarget)}
          onPointerDown={(event) => {
            if (event.button !== 0 || drag.current) return;
            event.currentTarget.setPointerCapture(event.pointerId);
            setPanelDragActive(true, "vertical");
            drag.current = {
              pointer: event.pointerId,
              x: event.clientX,
              lastX: event.clientX,
              width,
              handle: event.currentTarget,
              rafId: null,
            };
          }}
          onPointerMove={(event) => {
            const start = drag.current;
            if (!start || start.pointer !== event.pointerId) return;
            start.lastX = event.clientX;
            if (start.rafId != null) return;
            start.rafId = window.requestAnimationFrame(() => {
              const live = drag.current;
              if (!live) return;
              live.rafId = null;
              const next = clampRailWidth(live.width + live.x - live.lastX);
              applyLiveRailWidth(next, live.handle);
            });
          }}
          onPointerUp={(event) => {
            const start = drag.current;
            if (!start || start.pointer !== event.pointerId) return;
            if (start.rafId != null) window.cancelAnimationFrame(start.rafId);
            setPanelDragActive(false, "vertical");
            drag.current = null;
            if (start.x !== event.clientX) {
              save(start.width + start.x - event.clientX, start.handle);
            } else {
              applyLiveRailWidth(start.width, start.handle);
              setWidth(start.width);
            }
          }}
          onLostPointerCapture={(event) => {
            const start = drag.current;
            if (!start || start.pointer !== event.pointerId) return;
            if (start.rafId != null) window.cancelAnimationFrame(start.rafId);
            setPanelDragActive(false, "vertical");
            drag.current = null;
            applyLiveRailWidth(start.width, start.handle);
            setWidth(start.width);
          }}
        />
      ) : null}
      {rail}
    </div>
  );
}

function readHiddenWidgets(key: string): ProjectOverviewWidgetId[] {
  try {
    const saved = overviewStorage.readJson<unknown>(key, []);
    return Array.isArray(saved) ? [...new Set(saved.filter(isProjectOverviewWidgetId))] : [];
  } catch {
    return [];
  }
}

/**
 * The project page's Overview: a widget dashboard (prototype C, "focus +
 * rail"). A stat strip; the Action Board as the main area with Trackers and
 * Activity below it; a slim rail of compact widgets (Needs you, Agents and
 * channels, Repos, Metrics) that drops below the main area in a narrow pane.
 * The dashboard owns the layout and the frames; the Action Board and Agents
 * and channels draw their insides through the project integration port.
 */
export function ProjectOverview(props: ProjectOverviewProps) {
  const { projectId, detail, session, statusDigest } = props;
  const sessions = props.sessions ?? (detail?.sessions.length ? detail.sessions : null);
  const linkedFleet = useProjectLinkedFleet({
    projectId,
    links: detail?.runtime_links ?? [],
  });
  const fleet = useMemo(
    () => {
      const detailsById = new Map(detail?.sessions.map((row) => [row.id, row]));
      const runningIds = new Set(
        statusDigest?.sessions.filter((row) => row.status === "running").map((row) => row.id),
      );
      return buildProjectFleetSummary({
        activeInFlight: session.available ? Boolean(session.inFlight) : false,
        activeSessionMeta: session.available ? session.activeSessionMeta ?? null : null,
        detail,
        linkMembers: linkedFleet.members,
        projects: [],
        scope: { kind: "project", projectId },
        sessions: (sessions ?? []).map((row) => {
          const details = detailsById.get(row.id);
          return {
            ...row,
            ...details,
            project_id: row.project_id,
            is_running: Boolean(row.is_running || details?.is_running || runningIds.has(row.id)),
          };
        }),
      });
    },
    [detail, linkedFleet.members, projectId, session, sessions, statusDigest],
  );
  // The archive supplies membership. The digest counts every running session,
  // including those beyond its eight named rows. The active lane can be newer.
  const hasRunningEvidence = Boolean(
    statusDigest || detail?.sessions.length || fleet.runningCount || sessions?.length === 0,
  );
  const running = hasRunningEvidence
    ? Math.max(fleet.runningCount, statusDigest?.running_sessions ?? 0)
    : null;
  // Saved layouts list the widgets a person removed; a widget hidden by
  // default (Agents and channels, now in the Projects bar) is listed in a
  // second key only once a person adds it back. A saved layout from before
  // therefore keeps every choice it recorded and simply has no such widget.
  const layoutKey = `overview:hidden:v1:${projectId}`;
  const shownKey = `overview:shown:v1:${projectId}`;
  const [removed, setRemoved] = useState(() => readHiddenWidgets(layoutKey));
  const [added, setAdded] = useState(() => readHiddenWidgets(shownKey));
  const railId = useId();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const pendingFocus = useRef<PendingFocus | null>(null);
  const isShown = (id: ProjectOverviewWidgetId) =>
    isHiddenByDefault(id) ? added.includes(id) && !removed.includes(id) : !removed.includes(id);
  const hidden = PROJECT_OVERVIEW_WIDGETS.map((widget) => widget.id).filter((id) => !isShown(id));
  const save = (key: string, next: ProjectOverviewWidgetId[], set: (ids: ProjectOverviewWidgetId[]) => void) => {
    set(next);
    try {
      overviewStorage.writeJson(key, next);
    } catch {
      // The current layout remains editable when browser storage is unavailable.
    }
  };
  const remove = (id: ProjectOverviewWidgetId) => {
    pendingFocus.current = { control: "add", id };
    if (isHiddenByDefault(id)) save(shownKey, added.filter((entry) => entry !== id), setAdded);
    else save(layoutKey, [...removed, id], setRemoved);
  };
  const add = (id: ProjectOverviewWidgetId) => {
    pendingFocus.current = { control: "remove", id };
    if (isHiddenByDefault(id)) {
      save(shownKey, [...added, id], setAdded);
      if (removed.includes(id)) save(layoutKey, removed.filter((entry) => entry !== id), setRemoved);
    } else {
      save(layoutKey, removed.filter((entry) => entry !== id), setRemoved);
    }
  };
  // Focus follows the widget: to its Add button when it leaves, to its
  // Remove button when it comes back.
  useEffect(() => {
    const focus = pendingFocus.current;
    pendingFocus.current = null;
    if (!focus) return;
    rootRef.current
      ?.querySelector<HTMLElement>(`[data-widget-control="${focus.control}:${focus.id}"]`)
      ?.focus();
  }, [removed, added]);
  // Everything waiting on the person (Actionables): one list for the Action
  // Board widget's top block and the stats strip's count.
  const actionables = useOverviewActionables(props);
  const removeControl = (id: ProjectOverviewWidgetId) =>
    props.editing ? <WidgetRemoveButton id={id} onRemove={() => remove(id)} /> : null;
  const widgets: Record<ProjectOverviewWidgetId, (control: ReactNode) => ReactNode> = {
    stats: (control) => <StatsWidget {...props} running={running} needYou={actionables} control={control} />,
    "action-board": (control) => <ActionBoardWidget {...props} actionables={actionables} control={control} />,
    trackers: (control) => (
      <TrackersWidget statusDigest={props.statusDigest} onOpenPlan={props.onOpenPlan} control={control} />
    ),
    activity: (control) => (
      <ActivityWidget
        projectId={projectId}
        members={fleet.members}
        actions={props.actions}
        onOpenSession={props.onOpenSession}
        onOpenLinkMember={linkedFleet.open}
        onOpenDecision={props.onOpenDecision}
        onOpenThread={props.onOpenThread}
        control={control}
      />
    ),
    "needs-you": (control) => <NeedsYouWidget decisions={props.decisions} projectId={projectId} detail={detail} detailWitness={props.detailWitness} control={control} />,
    agents: (control) => <AgentsWidget {...props} control={control} />,
    repos: (control) => (
      <ProjectReposPanel
        workspaces={detail?.resources.filter(isWorkspaceResource) ?? null}
        onBrowse={props.onBrowseFolder}
        onDetach={props.onDetachFolder}
        onLinkPath={props.onLinkFolder}
        control={control}
      />
    ),
    metrics: (control) => <MetricsWidget control={control} onStatistics={props.onStatistics} />,
  };
  const slot = (name: ProjectOverviewSlot) => {
    const shown = projectOverviewSlotWidgets(name).filter((widget) => isShown(widget.id));
    // A widget hidden by default because it lives in the Projects bar still
    // shows when the page is narrow, where that bar is squeezed (CSS decides).
    const narrowOnly = props.editing
      ? []
      : projectOverviewSlotWidgets(name).filter((widget) => !isShown(widget.id) && isInProjectsBar(widget.id));
    if (shown.length === 0 && narrowOnly.length === 0) return null;
    return (
      <div
        className={`lens-projects-overview-${name}`}
        data-slot={name}
        data-fallback-only={name === "rail" && shown.length === 0 ? true : undefined}
        id={name === "rail" ? railId : undefined}
      >
        {shown.map((widget) => (
          <Fragment key={widget.id}>{widgets[widget.id](removeControl(widget.id))}</Fragment>
        ))}
        {narrowOnly.map((widget) => (
          <div key={widget.id} className="lens-projects-overview-narrow-only" data-narrow-only={widget.id}>
            {widgets[widget.id](null)}
          </div>
        ))}
      </div>
    );
  };
  return (
    <div ref={rootRef} className="lens-projects-overview" data-editing={props.editing || undefined}>
      {slot("top")}
      <OverviewGrid main={slot("main")} rail={slot("rail")} below={slot("below")} railId={railId} />
      {props.editing ? <AddWidgetTray hidden={hidden} onAdd={add} /> : null}
    </div>
  );
}

/** Edit mode's remove control, at the end of the widget's header. */
function WidgetRemoveButton({ id, onRemove }: { id: ProjectOverviewWidgetId; onRemove(): void }) {
  const name = `Remove ${projectOverviewWidget(id).title} widget`;
  return (
    <Button
      variant="ghost"
      size="icon-xs"
      className="lens-projects-widget-remove"
      aria-label={name}
      title={name}
      data-widget-control={`remove:${id}`}
      onClick={onRemove}
    >
      <X aria-hidden="true" className="lens-projects-button-icon" />
    </Button>
  );
}

/** Edit mode's tray: every removed widget, in page order, each added back with one press. */
function AddWidgetTray({
  hidden,
  onAdd,
}: {
  hidden: readonly ProjectOverviewWidgetId[];
  onAdd(id: ProjectOverviewWidgetId): void;
}) {
  const headingId = useId();
  const removed = PROJECT_OVERVIEW_WIDGETS.filter((widget) => hidden.includes(widget.id));
  return (
    <PanelSurface role="region" className="lens-projects-widget-tray" aria-labelledby={headingId}>
      <SectionHeaderCount titleAs="h2" titleClassName="lens-projects-widget-title"
        title={<span id={headingId}>Add widget</span>} count={null} />
      {removed.length === 0 ? (
        <EmptyState className="lens-projects-widget-empty" body="All shown" />
      ) : (
        <div className="lens-projects-widget-tray-items">
          {removed.map((widget) => {
            const Glyph = WIDGET_GLYPHS[widget.id];
            return (
              <Button
                key={widget.id}
                variant="ghost"
                size="sm"
                className="lens-projects-widget-add"
                aria-label={`Add ${widget.title} widget`}
                data-widget-control={`add:${widget.id}`}
                onClick={() => onAdd(widget.id)}
              >
                <Glyph aria-hidden="true" className="lens-projects-button-icon" />
                {widget.title}
                <Plus aria-hidden="true" className="lens-projects-button-icon" />
              </Button>
            );
          })}
        </div>
      )}
    </PanelSurface>
  );
}

type StatCell = Readonly<{ label: string; value: number | null }>;

function StatsWidget({
  actions,
  projectId,
  actionsUnavailable,
  statusDigest,
  running,
  control,
  needYou,
}: ProjectOverviewProps & { running: number | null; control: ReactNode; needYou: OverviewActionables }) {
  useActionColumns(projectId);
  const live = countedActionItems(actions).filter((item) => actionItemKind(item) !== "dropped");
  const cells: StatCell[] = [
    { label: "Running sessions", value: running ?? statusDigest?.running_sessions ?? null },
    {
      label: "Open actions",
      value: actionsUnavailable ? null : live.filter((item) => !isActionItemDone(item)).length,
    },
    { label: "Draft plans", value: statusDigest?.draft_plans ?? null },
    { label: "Actions total", value: actionsUnavailable ? null : live.length },
    // Everything waiting on the person, of every kind (Actionables).
    // Unknown (a source unread) with none known: a dash, as the other counts.
    { label: "need you", value: needYou.unknown && needYou.items.length === 0 ? null : needYou.items.length },
  ];
  return (
    <PanelSurface variant="flush" role="region" className="lens-projects-widget-frame lens-projects-stats-widget" data-widget="stats" aria-label="Stats">
      <ul className="lens-projects-stats lens-metrics-row">
        {cells.map((cell) => (
          <li key={cell.label} data-zero={cell.value === 0 || undefined} data-unknown={cell.value === null || undefined}>
            <strong title={cell.value === null ? "Not available" : undefined}>{cell.value ?? "—"}</strong>{" "}
            <span>{cell.label}</span>
          </li>
        ))}
      </ul>
      {control ? <div className="lens-projects-widget-controls">{control}</div> : null}
    </PanelSurface>
  );
}

function ActionBoardWidget(props: ProjectOverviewProps & { control: ReactNode; actionables: OverviewActionables }) {
  const { integrations, projectId, visit, currentVisit, refreshProjectDetail } = props;
  const state = useProjectDependency(integrations, "action-board");
  // With the provider's own project view, "Go to Action Board" selects the
  // page's Action Board tab instead of leaving the page.
  const hasTab = state.status === "ready" && Boolean(state.contract.ProjectView);
  // Built from the registry entry; undefined unless its manifest declared writes.
  const writer = useProjectRuntimeLinkActions({
    owned: officialProjectIntegration(integrations, "action-board"),
    projectId,
    visit,
    currentVisit,
    refreshDetail: refreshProjectDetail,
  });
  return (
    <ProjectIntegrationBento
      state={state}
      expanded
      projectId={projectId}
      projectName={props.projectName}
      runtimeLinks={props.detail?.runtime_links ?? []}
      selectedId={props.selectedActionId}
      runtimeLinkActions={writer}
      onSelect={props.onSelectAction}
      onNavigate={props.onNavigate}
      headerEnd={props.control}
      bodyTop={<OverviewActionablesBlock actionables={props.actionables} decisions={props.decisions} onOpenActionBoardTab={props.onOpenActionBoardTab} />}
      {...(hasTab ? { onGoTo: props.onOpenActionBoardTab } : {})}
    />
  );
}

function AgentsWidget(props: ProjectOverviewProps & { control: ReactNode }) {
  const { integrations, projectId, visit, currentVisit, refreshProjectDetail } = props;
  const state = useProjectDependency(integrations, "nexus");
  const writer = useProjectRuntimeLinkActions({
    owned: officialProjectIntegration(integrations, "nexus"),
    projectId,
    visit,
    currentVisit,
    refreshDetail: refreshProjectDetail,
  });
  return (
    <ProjectManagerControl
      key={projectId}
      projectId={projectId}
      links={props.detail?.runtime_links}
      provider={state.status === "ready" ? state : null}
    >
      <ProjectIntegrationBento
        state={state}
        expanded={false}
        projectId={projectId}
        runtimeLinks={props.detail?.runtime_links ?? []}
        selectedId={props.selectedThreadId}
        selection="runtime-link"
        runtimeLinkActions={writer}
        onSelect={props.onSelectThread}
        onNavigate={props.onNavigate}
        headerEnd={props.control}
      />
    </ProjectManagerControl>
  );
}

function NeedsYouWidget({ decisions, projectId, detail, detailWitness, control }: {
  decisions: ProjectOpenDecisions;
  projectId: string;
  detail: ProjectDetail | null;
  detailWitness?: ProjectDetailWitness;
  control: ReactNode;
}) {
  const baseId = useId();
  const requests = useProjectWaitingRequests(projectId, detail, detailWitness);
  const view = decisions.view;
  const count = view.state === "current" || view.state === "stale" ? view.openTotal : 0;
  const noneOpen = view.state === "current" && count === 0;
  const waiting = requests.length > 0;
  const total = count + requests.length;
  const partial = view.state !== "current";
  if (noneOpen && !waiting) {
    return (
      <>
        <DecisionNoticeLine decisions={decisions} />
        <EmptyNeedsYou controls={control} />
      </>
    );
  }
  return (
    <TooltipProvider>
      <OverviewWidgetFrame
        widgetId="needs-you"
        title={waiting ? "Needs you" : "Open decisions"}
        count={waiting ? { text: `${total}${partial ? "+" : ""}`, name: `${partial ? "At least " : ""}${total} need you` } : undefined}
        adornment={<NeedsYouAdornment decisions={decisions} baseId={baseId} showCount={!waiting} />}
        controls={control}
      >
        <WaitingAgentGroup requests={requests} />
        {waiting && count > 0 && <NeedsYouGroupHeading kind="decisions" count={count} />}
        {noneOpen ? <DecisionNoticeLine decisions={decisions} /> : <NeedsYouBody
          decisions={decisions}
          baseId={baseId}
          discuss={renderDecisionDiscuss}
          useNoteSender={useDecisionCardSender}
        />}
      </OverviewWidgetFrame>
    </TooltipProvider>
  );
}

/** The runtime currently supplies none of the three project metrics. */
function MetricsWidget({ control, onStatistics }: { control: ReactNode; onStatistics?(): void }) {
  return (
    <OverviewWidgetFrame
      widgetId="metrics"
      title="Metrics"
      adornment={onStatistics && <Button variant="quiet" size="sm" onClick={onStatistics}>Statistics ↗</Button>}
      count={{ text: "—", name: "Metrics unavailable" }}
      emptyMessage="Tokens (24h), Tool calls and Context budget are not reported."
      controls={control}
    />
  );
}

function TrackersWidget({
  statusDigest,
  onOpenPlan,
  control,
}: {
  statusDigest: ProjectStatusDigestResult | null;
  onOpenPlan(slug: string): void;
  control: ReactNode;
}) {
  const trackers = projectTrackers(statusDigest);
  const emptyLabel = statusDigest ? "No trackers" : "Tracker data unavailable.";
  return (
    <OverviewWidgetFrame
      widgetId="trackers"
      title="Trackers"
      count={statusDigest ? undefined : { text: "—", name: "Trackers unavailable" }}
      emptyMessage={trackers.length === 0 ? emptyLabel : undefined}
      controls={control}
    >
      <ul className="lens-projects-widget-rows" aria-label="Project trackers">
        {trackers.map((tracker) => (
          <li key={tracker.slug}>
            <StyledRow as="button" density="compact"
              className="lens-projects-tracker-row"
              title={`Open ${tracker.title}`}
              onClick={() => onOpenPlan(tracker.slug)}
            >
              <FileText aria-hidden="true" className="lens-projects-row-glyph" />
              <span className="lens-projects-row-title">{tracker.title}</span>
              {tracker.openComments > 0 ? (
                <span
                  className="lens-projects-row-comments"
                  role="img"
                  aria-label={`${tracker.openComments} open ${tracker.openComments === 1 ? "comment" : "comments"}`}
                >
                  <MessageSquare aria-hidden="true" className="lens-projects-row-glyph" />
                  {tracker.openComments}
                </span>
              ) : null}
              {tracker.status ? <Chip className="lens-projects-stage-chip">{tracker.status}</Chip> : null}
              <ProgressTracker progress={tracker.progress} />
            </StyledRow>
          </li>
        ))}
      </ul>
    </OverviewWidgetFrame>
  );
}

/** Who is working right now: the project's sessions that are running (or waiting on their model), never idle ones. */
export function workingMembers(members: readonly { kind: string }[]): ProjectFleetSessionMember[] {
  return members.filter(
    (member): member is ProjectFleetSessionMember =>
      member.kind === "session" &&
      ((member as ProjectFleetSessionMember).status === "running" ||
        (member as ProjectFleetSessionMember).status === "waiting"),
  );
}

function ActivityWidget({
  projectId,
  members,
  actions,
  onOpenSession,
  onOpenLinkMember,
  onOpenDecision,
  onOpenThread,
  control,
}: {
  projectId: string;
  members: readonly ProjectFleetMember[];
  actions: readonly PersistedActionItem[];
  onOpenSession(sessionId: string): void;
  onOpenLinkMember(member: ProjectFleetLinkMember): void;
  onOpenDecision?(decisionRef: string): void;
  onOpenThread?(threadId: string): void;
  control: ReactNode;
}) {
  return (
    <OverviewWidgetFrame
      widgetId="activity"
      title="Activity"
      controls={control}
    >
      <ProjectActivityPanel collapsedRows={6}
        projectId={projectId}
        members={members}
        actions={actions}
        onOpenSession={onOpenSession}
        onOpenLinkMember={onOpenLinkMember}
        onOpenDecision={onOpenDecision}
        onOpenThread={onOpenThread}
      />
    </OverviewWidgetFrame>
  );
}
