import { useId, useMemo, type MutableRefObject, type ReactNode } from "react";
import { Clock, FileText, GitBranch, MessageSquare } from "lucide-react";
import { Identicon, TooltipProvider } from "@/ui/design/primitives";
import { formatRelativeTime } from "@/ui/design/utils/relativeTime";
import type {
  ExtensionSurfaceRenderProps,
  PersistedActionItem,
  ProjectDetail,
  ProjectIntegrationOpenTarget,
  ProjectStatusDigestResult,
} from "@/ui/extensions/host";
import { ProjectIntegrationBento } from "./ProjectIntegrationBento";
import { NeedsYouAdornment, NeedsYouBody } from "./ProjectNeedsYouPanel";
import { buildProjectFleetSummary, type ProjectFleetSessionMember } from "./projectFleet";
import { officialProjectIntegration, type OwnedProjectIntegration } from "./projectDependencyState";
import {
  projectOverviewSlotWidgets,
  type ProjectOverviewSlot,
  type ProjectOverviewWidgetId,
} from "./projectOverviewWidgets";
import { useProjectRuntimeLinkActions } from "./projectRuntimeLinkActions";
import {
  isWorkspaceResource,
  ProjectReposPanel,
  type FolderLinkOutcome,
  type WorkspaceResource,
} from "./projectWorkspaces";
import { useProjectDependency } from "./useProjectDependency";
import type { ProjectOpenDecisions } from "./useProjectOpenDecisions";

type DashboardSessionCapability = ExtensionSurfaceRenderProps["contract"]["capabilities"]["session"];

export type ProjectOverviewProps = {
  projectId: string;
  detail: ProjectDetail | null;
  statusDigest: ProjectStatusDigestResult | null;
  /** This project's action items, from the official Action Board source. */
  actions: readonly PersistedActionItem[];
  actionsUnavailable: boolean;
  session: DashboardSessionCapability;
  decisions: ProjectOpenDecisions;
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
  onOpenActionBoardTab(selectedId: string | null): void;
  onOpenSession(sessionId: string): void;
  onOpenPlan(slug: string): void;
  onBrowseFolder(): Promise<FolderLinkOutcome | null>;
  onDetachFolder(resourceId: string): void;
  onLinkFolder(path: string): Promise<FolderLinkOutcome>;
};

/**
 * The project page's Overview: a widget dashboard (prototype C, "focus +
 * rail"). A stat strip; the Action Board as the main area with Trackers and
 * Activity below it; a slim rail of compact widgets (Needs you, Agents and
 * threads, Repos, Metrics) that drops below the main area in a narrow pane.
 * The dashboard owns the layout and the frames; the Action Board and Agents
 * and threads draw their insides through the project integration port.
 */
export function ProjectOverview(props: ProjectOverviewProps) {
  const { projectId, detail, session } = props;
  const fleet = useMemo(
    () =>
      buildProjectFleetSummary({
        activeInFlight: session.available ? Boolean(session.inFlight) : false,
        activeSessionMeta: session.available ? session.activeSessionMeta ?? null : null,
        detail,
        projects: [],
        scope: { kind: "project", projectId },
        sessions: detail?.sessions ?? [],
      }),
    [detail, projectId, session],
  );
  const widgets: Record<ProjectOverviewWidgetId, () => ReactNode> = {
    stats: () => <StatsWidget {...props} running={detail ? fleet.runningCount : null} />,
    "action-board": () => <ActionBoardWidget {...props} />,
    trackers: () => <TrackersWidget statusDigest={props.statusDigest} onOpenPlan={props.onOpenPlan} />,
    activity: () => <ActivityWidget members={fleet.members} onOpenSession={props.onOpenSession} />,
    "needs-you": () => <NeedsYouWidget decisions={props.decisions} />,
    agents: () => <AgentsWidget {...props} />,
    repos: () => (
      <ReposWidget
        workspaces={detail?.resources.filter(isWorkspaceResource) ?? []}
        onBrowse={props.onBrowseFolder}
        onDetach={props.onDetachFolder}
        onLinkPath={props.onLinkFolder}
      />
    ),
    metrics: () => <MetricsWidget />,
  };
  const slot = (name: ProjectOverviewSlot) => {
    const shown = projectOverviewSlotWidgets(name);
    if (shown.length === 0) return null;
    return (
      <div className={`lens-projects-overview-${name}`} data-slot={name}>
        {shown.map((widget) => (
          <WidgetSeat key={widget.id} render={widgets[widget.id]} />
        ))}
      </div>
    );
  };
  return (
    <div className="lens-projects-overview">
      {slot("top")}
      <div className="lens-projects-overview-grid">
        {slot("main")}
        {slot("rail")}
        {slot("below")}
      </div>
    </div>
  );
}

/** One keyed seat per widget, so each widget keeps its own hooks and state. */
function WidgetSeat({ render }: { render: () => ReactNode }) {
  return <>{render()}</>;
}

/** Count beside a widget's heading: a short visible text and its accessible name. */
export type OverviewWidgetCount = Readonly<{ text: string; name: string }>;

/**
 * One widget of the Overview: a section named by its heading, the heading
 * hard left with an optional count, controls hard right, then the body. No
 * border of its own: widgets sit on the page and are kept apart by thin
 * rules (the rail) and spacing.
 */
export function OverviewWidgetFrame({
  widgetId,
  title,
  count,
  adornment,
  controls,
  children,
}: {
  widgetId: ProjectOverviewWidgetId;
  title: string;
  count?: OverviewWidgetCount | null;
  adornment?: ReactNode;
  controls?: ReactNode;
  children: ReactNode;
}) {
  const headingId = useId();
  return (
    <section className="lens-projects-widget-frame" data-widget={widgetId} aria-labelledby={headingId}>
      <header className="lens-projects-widget-head">
        <h2 id={headingId} className="lens-projects-widget-title">
          {title}
        </h2>
        {count ? (
          <span className="lens-projects-widget-count" role="img" aria-label={count.name}>
            {count.text}
          </span>
        ) : null}
        {adornment}
        {controls ? <div className="lens-projects-widget-controls">{controls}</div> : null}
      </header>
      <div className="lens-projects-widget-body">{children}</div>
    </section>
  );
}

type StatCell = Readonly<{ label: string; value: number | null }>;

/**
 * One row of project numbers, label hard left and number hard right in each
 * cell; zero is muted, an unknown value is a muted dash. It replaces the
 * old header sentence and the NOW section (the same sentence twice).
 */
function StatsWidget({
  actions,
  actionsUnavailable,
  statusDigest,
  running,
}: ProjectOverviewProps & { running: number | null }) {
  const live = actions.filter((item) => item.status !== "cancelled");
  const cells: StatCell[] = [
    { label: "Running sessions", value: running ?? statusDigest?.running_sessions ?? null },
    {
      label: "Open actions",
      value: actionsUnavailable ? null : live.filter((item) => item.status !== "done").length,
    },
    { label: "Draft plans", value: statusDigest?.draft_plans ?? null },
    { label: "Actions total", value: actionsUnavailable ? null : live.length },
  ];
  return (
    <section className="lens-projects-widget-frame lens-projects-stats-widget" data-widget="stats" aria-label="Stats">
      <dl className="lens-projects-stats">
        {cells.map((cell) => (
          <div key={cell.label} data-zero={cell.value === 0 || undefined} data-unknown={cell.value === null || undefined}>
            <dt>{cell.label}</dt>
            <dd title={cell.value === null ? "Not available" : undefined}>{cell.value ?? "—"}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

function ActionBoardWidget(props: ProjectOverviewProps) {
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
      {...(hasTab ? { onGoTo: props.onOpenActionBoardTab } : {})}
    />
  );
}

function AgentsWidget(props: ProjectOverviewProps) {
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
    />
  );
}

function NeedsYouWidget({ decisions }: { decisions: ProjectOpenDecisions }) {
  const baseId = useId();
  return (
    <TooltipProvider>
      <OverviewWidgetFrame
        widgetId="needs-you"
        title="Needs you"
        adornment={<NeedsYouAdornment decisions={decisions} baseId={baseId} />}
      >
        <NeedsYouBody decisions={decisions} baseId={baseId} />
      </OverviewWidgetFrame>
    </TooltipProvider>
  );
}

function ReposWidget({
  workspaces,
  onBrowse,
  onDetach,
  onLinkPath,
}: {
  workspaces: readonly WorkspaceResource[];
  onBrowse(): Promise<FolderLinkOutcome | null>;
  onDetach(resourceId: string): void;
  onLinkPath(path: string): Promise<FolderLinkOutcome>;
}) {
  return (
    <OverviewWidgetFrame
      widgetId="repos"
      title="Repos"
      count={{ text: String(workspaces.length), name: `${workspaces.length} linked` }}
    >
      <ProjectReposPanel workspaces={workspaces} onBrowse={onBrowse} onDetach={onDetach} onLinkPath={onLinkPath} />
    </OverviewWidgetFrame>
  );
}

/** Metrics the runtime reports for the project; none of them is reported yet, so each is a muted dash. */
function MetricsWidget() {
  const rows = ["Tokens (24h)", "Tool calls", "Context budget"];
  return (
    <OverviewWidgetFrame widgetId="metrics" title="Metrics">
      <dl className="lens-projects-metric-rows">
        {rows.map((label) => (
          <div key={label} data-unknown="true">
            <dt>{label}</dt>
            <dd title="Not reported">—</dd>
          </div>
        ))}
      </dl>
    </OverviewWidgetFrame>
  );
}

export type ProjectTracker = Readonly<{
  slug: string;
  title: string;
  status: string;
  openComments: number;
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
    const { kind, slug, title, status, open_comments: openComments } = doc as Record<string, unknown>;
    if (kind !== "plans" || typeof slug !== "string" || !slug.trim()) continue;
    trackers.push({
      slug,
      title: typeof title === "string" && title.trim() ? title : slug,
      status: typeof status === "string" ? status : "",
      openComments: typeof openComments === "number" && openComments > 0 ? Math.floor(openComments) : 0,
    });
  }
  return trackers;
}

function TrackersWidget({
  statusDigest,
  onOpenPlan,
}: {
  statusDigest: ProjectStatusDigestResult | null;
  onOpenPlan(slug: string): void;
}) {
  const trackers = projectTrackers(statusDigest);
  return (
    <OverviewWidgetFrame widgetId="trackers" title="Trackers">
      {trackers.length === 0 ? (
        <p className="lens-projects-widget-empty">No trackers</p>
      ) : (
        <ul className="lens-projects-widget-rows" aria-label="Project trackers">
          {trackers.map((tracker) => (
            <li key={tracker.slug}>
              <button
                type="button"
                className="lens-projects-tracker-row"
                title={`Open ${tracker.title} in the Project Wiki`}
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
              </button>
            </li>
          ))}
        </ul>
      )}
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
  onOpenSession,
}: {
  members: readonly { kind: string }[];
  onOpenSession(sessionId: string): void;
}) {
  const working = workingMembers(members);
  return (
    <OverviewWidgetFrame widgetId="activity" title="Activity">
      {working.length === 0 ? (
        <p className="lens-projects-widget-empty">No agents working</p>
      ) : (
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
      )}
    </OverviewWidgetFrame>
  );
}
