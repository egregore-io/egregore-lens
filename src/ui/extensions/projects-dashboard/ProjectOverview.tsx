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
  Clock,
  Columns3,
  FileText,
  FolderGit2,
  Gauge,
  GitBranch,
  ListChecks,
  MessageSquare,
  Plus,
  Users,
  X,
  type LucideIcon,
} from "lucide-react";
import { ResizeHandle } from "@/ui/design/patterns";
import { Button, Identicon, TooltipProvider } from "@/ui/design/primitives";
import { formatRelativeTime } from "@/ui/design/utils/relativeTime";
import { actionItemKind, countedActionItems, createExtensionStorage, isActionItemDone, useActionColumns } from "@/ui/extensions/host";
import type {
  ExtensionSurfaceRenderProps,
  PersistedActionItem,
  ProjectDetail,
  ProjectIntegrationOpenTarget,
  ProjectStatusDigestResult,
} from "@/ui/extensions/host";
import { OverviewWidgetFrame } from "./OverviewWidgetFrame";
import { ProjectIntegrationBento } from "./ProjectIntegrationBento";
import { OverviewActionablesBlock, useOverviewActionables, type OverviewActionables } from "./OverviewActionables";
import type { ProjectTaskCommentThread } from "@/ports/comments/CommentsPort";
import { ProjectManagerControl } from "./ProjectManagerControl";
import { DecisionNoticeLine, EmptyNeedsYou, NeedsYouAdornment, NeedsYouBody } from "./ProjectNeedsYouPanel";
import { renderDecisionDiscuss, useDecisionCardSender } from "./DecisionDiscussSlot";
import { buildProjectFleetSummary, type ProjectFleetSessionMember } from "./projectFleet";
import { officialProjectIntegration, type OwnedProjectIntegration } from "./projectDependencyState";
import {
  isHiddenByDefault,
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
  detail: ProjectDetail | null;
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
  const drag = useRef<{ pointer: number; x: number; width: number } | null>(null);
  const save = (next: number) => {
    const bounded = clampRailWidth(next);
    setWidth(bounded);
    try {
      overviewStorage.writeJson(RAIL_WIDTH_KEY, bounded);
    } catch {
      // Keep the current width when storage is unavailable.
    }
  };
  return (
    <div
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
            save(width + (event.key === "ArrowLeft" ? 16 : -16));
          }}
          onDoubleClick={() => save(RAIL_DEFAULT)}
          onPointerDown={(event) => {
            if (event.button !== 0 || drag.current) return;
            event.currentTarget.setPointerCapture(event.pointerId);
            drag.current = { pointer: event.pointerId, x: event.clientX, width };
          }}
          onPointerMove={(event) => {
            const start = drag.current;
            if (!start || start.pointer !== event.pointerId) return;
            setWidth(clampRailWidth(start.width + start.x - event.clientX));
          }}
          onPointerUp={(event) => {
            const start = drag.current;
            if (!start || start.pointer !== event.pointerId) return;
            drag.current = null;
            if (start.x !== event.clientX) save(start.width + start.x - event.clientX);
            else setWidth(start.width);
          }}
          onLostPointerCapture={(event) => {
            const start = drag.current;
            if (!start || start.pointer !== event.pointerId) return;
            drag.current = null;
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
    [detail, projectId, session, sessions, statusDigest],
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
        members={fleet.members}
        knownIdle={sessions !== null && running === 0}
        onOpenSession={props.onOpenSession}
        control={control}
      />
    ),
    "needs-you": (control) => <NeedsYouWidget decisions={props.decisions} control={control} />,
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
    metrics: (control) => <MetricsWidget control={control} />,
  };
  const slot = (name: ProjectOverviewSlot) => {
    const shown = projectOverviewSlotWidgets(name).filter((widget) => isShown(widget.id));
    // A widget hidden by default because it lives in the Projects bar still
    // shows when the page is narrow, where that bar is squeezed (CSS decides).
    const narrowOnly = props.editing
      ? []
      : projectOverviewSlotWidgets(name).filter((widget) => !isShown(widget.id) && isHiddenByDefault(widget.id));
    if (shown.length === 0 && narrowOnly.length === 0) return null;
    return (
      <div className={`lens-projects-overview-${name}`} data-slot={name} id={name === "rail" ? railId : undefined}>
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
    <section className="lens-projects-widget-tray" aria-labelledby={headingId}>
      <h2 id={headingId} className="lens-projects-widget-title">
        Add widget
      </h2>
      {removed.length === 0 ? (
        <p className="lens-projects-widget-empty">All shown</p>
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
    </section>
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
    <section className="lens-projects-widget-frame lens-projects-stats-widget" data-widget="stats" aria-label="Stats">
      <ul className="lens-projects-stats">
        {cells.map((cell) => (
          <li key={cell.label} data-zero={cell.value === 0 || undefined} data-unknown={cell.value === null || undefined}>
            <strong title={cell.value === null ? "Not available" : undefined}>{cell.value ?? "—"}</strong>{" "}
            <span>{cell.label}</span>
          </li>
        ))}
      </ul>
      {control ? <div className="lens-projects-widget-controls">{control}</div> : null}
    </section>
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

function NeedsYouWidget({ decisions, control }: { decisions: ProjectOpenDecisions; control: ReactNode }) {
  const baseId = useId();
  if (decisions.view.state === "current" && decisions.view.openTotal === 0) {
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
        title="Needs you"
        adornment={<NeedsYouAdornment decisions={decisions} baseId={baseId} />}
        controls={control}
      >
        <NeedsYouBody
          decisions={decisions}
          baseId={baseId}
          discuss={renderDecisionDiscuss}
          useNoteSender={useDecisionCardSender}
        />
      </OverviewWidgetFrame>
    </TooltipProvider>
  );
}

/** The runtime currently supplies none of the three project metrics. */
function MetricsWidget({ control }: { control: ReactNode }) {
  return (
    <OverviewWidgetFrame
      widgetId="metrics"
      title="Metrics"
      count={{ text: "—", name: "Metrics unavailable" }}
      emptyMessage="Tokens (24h), Tool calls and Context budget are not reported."
      controls={control}
    />
  );
}

export type ProjectTracker = Readonly<{
  slug: string;
  title: string;
  status: string;
  openComments: number;
  /** Ticked of total task boxes, when the plan has any. */
  progress: { done: number; total: number } | null;
}>;

/**
 * The project's trackers: its plans, as the status digest already reads
 * them (kind `plans`: slug, title, status, open comment count; at most
 * eight). Rows that are not well formed are dropped.
 */
export function projectTrackers(digest: ProjectStatusDigestResult | null): ProjectTracker[] {
  const docs = Array.isArray(digest?.docs) ? digest.docs : [];
  const trackers: ProjectTracker[] = [];
  for (const doc of docs) {
    if (!doc || typeof doc !== "object") continue;
    const {
      kind, slug, title, status, open_comments: openComments,
      checklist_done: done, checklist_total: total,
    } = doc as Record<string, unknown>;
    if (kind !== "plans" || typeof slug !== "string" || !slug.trim()) continue;
    trackers.push({
      slug,
      title: typeof title === "string" && title.trim() ? title : slug,
      status: typeof status === "string" ? status : "",
      openComments: typeof openComments === "number" && openComments > 0 ? Math.floor(openComments) : 0,
      progress: typeof total === "number" && total > 0
        ? { done: typeof done === "number" ? Math.min(Math.max(0, done), total) : 0, total }
        : null,
    });
  }
  return trackers;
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
            <button
              type="button"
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
              {tracker.status ? <span className="lens-projects-stage-chip">{tracker.status}</span> : null}
              <ProgressTracker progress={tracker.progress} />
            </button>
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

function isSubagent(member: ProjectFleetSessionMember): boolean {
  const { parent_id: parent, branch_kind: branch } = member.session;
  return Boolean(parent) || branch === "worker" || branch === "auxiliary";
}

function ActivityWidget({
  members,
  knownIdle,
  onOpenSession,
  control,
}: {
  members: readonly { kind: string }[];
  knownIdle: boolean;
  onOpenSession(sessionId: string): void;
  control: ReactNode;
}) {
  const working = workingMembers(members);
  const unavailable = working.length === 0 && !knownIdle;
  const emptyLabel = knownIdle ? "No agents working" : "Session activity unavailable";
  return (
    <OverviewWidgetFrame
      widgetId="activity"
      title="Activity"
      count={unavailable ? { text: "—", name: emptyLabel } : undefined}
      emptyMessage={working.length === 0 ? emptyLabel : undefined}
      controls={control}
    >
      <ul className="lens-projects-widget-rows" aria-label="Agents working now">
        {working.map((member) => {
          const what = member.title !== member.agentLabel ? member.title : member.contextLabel;
          const subagent = isSubagent(member);
          const age = formatRelativeTime(member.updatedAt);
          return (
            <li key={member.id}>
              <button
                type="button"
                className="lens-projects-activity-row"
                aria-label={[`${member.agentLabel}${subagent ? " (subagent)" : ""}`, what, age].filter(Boolean).join(", ")}
                onClick={() => onOpenSession(member.id)}
              >
                <Identicon seed={member.agentLabel} className="lens-projects-avatar" />
                <span className="lens-projects-activity-name">{member.agentLabel}</span>
                {subagent ? <GitBranch aria-hidden="true" className="lens-projects-row-glyph" /> : null}
                <span className="lens-projects-row-title">{what}</span>
                <span className="lens-projects-row-age">
                  <Clock aria-hidden="true" className="lens-projects-row-glyph" />
                  {age}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </OverviewWidgetFrame>
  );
}
