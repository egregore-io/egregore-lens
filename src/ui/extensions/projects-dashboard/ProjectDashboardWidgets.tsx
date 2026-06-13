import {
  Activity,
  BarChart3,
  FolderKanban,
  MessageSquarePlus,
  Users,
} from "lucide-react";
import { requestFleetChatWindow } from "@/ui/extensions/host";
import type {
  ExtensionHost,
  ProjectDashboardWidgetRenderProps,
} from "@/ui/extensions/host";
import type { ProjectMeta } from "@/ui/extensions/host";
import { recentProjectSessions, sessionDisplayTitle } from "./projectSessions";
import { useBusActivity } from "./useBusActivity";
import { useFleetActivity } from "./useFleetActivity";
import { useProjectFleet } from "./useProjectFleet";

export function registerProjectDashboardWidgets(host: ExtensionHost): void {
  host.dashboardWidgets.register({
    id: "projects",
    title: "Projects",
    defaultSpan: "half",
    Icon: FolderKanban,
    Render: ProjectsWidget,
  });
  host.dashboardWidgets.register({
    id: "sessions",
    title: "Sessions",
    defaultSpan: "half",
    Icon: MessageSquarePlus,
    Render: SessionsWidget,
  });
  host.dashboardWidgets.register({
    id: "fleet",
    title: "Fleet",
    defaultSpan: "half",
    Icon: Users,
    Render: FleetWidget,
  });
  host.dashboardWidgets.register({
    id: "fleetActivity",
    title: "Fleet Activity",
    defaultSpan: "half",
    Icon: BarChart3,
    Render: FleetActivityWidget,
  });
  host.dashboardWidgets.register({
    id: "activity",
    title: "Activity",
    defaultSpan: "full",
    Icon: Activity,
    Render: ActivityWidget,
  });
}

export function projectAccentColor(project: ProjectMeta | undefined): string {
  return project?.color || "var(--lens-accent)";
}

function ProjectsWidget({
  onOpenProject,
  projects,
}: ProjectDashboardWidgetRenderProps) {
  if (!projects.length) {
    return <div className="lens-projects-empty">No Lens projects yet.</div>;
  }
  return (
    <div className="lens-projects-tile-row">
      {projects.slice(0, 6).map((project) => (
        <button
          key={project.id}
          className="lens-projects-project-tile"
          type="button"
          onClick={() => onOpenProject(project.id)}
        >
          <span
            className="lens-projects-tile-glyph"
            style={{ color: projectAccentColor(project) }}
          >
            ▣
          </span>
          <span className="lens-projects-project-name">{project.name}</span>
          <span className="lens-projects-muted">
            {project.session_count}{" "}
            {project.session_count === 1 ? "session" : "sessions"}
          </span>
        </button>
      ))}
    </div>
  );
}

function SessionsWidget({
  detail,
  onOpenSession,
}: ProjectDashboardWidgetRenderProps) {
  const sessions = recentProjectSessions(detail?.sessions ?? []);
  // Sessions open into the project view: a chat tab in main next to the
  // dashboard; the rail stays scoped to the project (activeProjectIdForRail).
  return (
    <div className="lens-projects-list">
      {sessions.map((session) => (
        <button
          key={session.id}
          className="lens-projects-list-row lens-projects-session-row"
          type="button"
          onClick={() => onOpenSession(session.id, sessionDisplayTitle(session))}
        >
          <span
            className="lens-projects-status-dot"
            data-status={session.is_running ? "running" : "idle"}
          />
          <span className="lens-projects-row-title">
            {sessionDisplayTitle(session)}
          </span>
          <span className="lens-projects-tail">
            {relativeTime(session.updated_at)}
          </span>
        </button>
      ))}
      {sessions.length === 0 ? (
        <div className="lens-projects-empty">No sessions linked to this project.</div>
      ) : null}
    </div>
  );
}

function FleetWidget({
  detail,
  onOpenSession,
  projects,
  scope,
  session,
}: ProjectDashboardWidgetRenderProps) {
  const fleet = useProjectFleet({ detail, projects, scope, session });
  const visible = fleet.members.slice(0, 5);
  const projectName =
    scope.kind === "project"
      ? (detail?.project.name ??
        projects.find((project) => project.id === scope.projectId)?.name)
      : undefined;
  // Floating fleet chats are project-scoped (the shell dismisses them outside
  // their project), so home falls back to opening the session in main chat.
  const openMember = (member: (typeof visible)[number]) => {
    if (scope.kind === "project") {
      requestFleetChatWindow(member.session, {
        kind: member.concierge ? "concierge" : "fleet",
        projectName,
      });
      return;
    }
    onOpenSession(member.id, member.title);
  };
  return (
    <div className="lens-projects-list">
      <div className="lens-projects-metric">
        <Users className="lens-projects-metric-icon" />
        <span>
          {fleet.runningCount} running · {fleet.idleCount} idle
        </span>
      </div>
      {visible.map((member) => (
        <button
          key={member.id}
          type="button"
          className="lens-projects-list-row lens-projects-session-row"
          title={scope.kind === "project" ? "Open fleet chat" : "Open session"}
          onClick={() => openMember(member)}
        >
          <span
            className="lens-projects-status-dot"
            data-status={member.status}
          />
          <span className="lens-projects-row-title">{member.agentLabel}</span>
          <span className="lens-projects-where">{member.repoLabel}</span>
          <span className="lens-projects-tail" data-status={member.status}>
            {member.statusLabel}
          </span>
        </button>
      ))}
      {!fleet.loading && visible.length === 0 ? (
        <div className="lens-projects-empty">No fleet sessions in this scope.</div>
      ) : null}
      {fleet.loading ? (
        <div className="lens-projects-empty">Loading fleet sessions...</div>
      ) : null}
    </div>
  );
}

function FleetActivityWidget({
  detail,
  projects,
  scope,
}: ProjectDashboardWidgetRenderProps) {
  const activity = useFleetActivity({ detail, projects, scope });
  const buckets = activity.buckets;
  const maxCount = Math.max(1, ...buckets.map((bucket) => bucket.count));
  return buckets.length ? (
    <div className="lens-projects-chart">
      {buckets.map((bucket) => (
        <div key={bucket.id} className="lens-projects-chart-col">
          <span className="lens-projects-chart-val">{bucket.count}</span>
          <span
            className="lens-projects-chart-bar"
            style={{
              height: `${Math.max(4, Math.round((bucket.count / maxCount) * 100))}%`,
              background: projectAccentColor(
                projects.find((project) => project.id === bucket.id),
              ),
            }}
          />
          <span className="lens-projects-chart-label">{bucket.label}</span>
        </div>
      ))}
    </div>
  ) : activity.loading ? (
    <div className="lens-projects-empty">Loading fleet activity...</div>
  ) : (
    <div className="lens-projects-empty">No fleet activity in the last day.</div>
  );
}

function ActivityWidget({
  detail,
  scope,
}: ProjectDashboardWidgetRenderProps) {
  const activity = useBusActivity(scope, detail);
  const visible = activity.items.slice(0, activity.visibleCount);
  return (
    <div className="lens-projects-list">
      {visible.map((item) => (
        <div key={item.id} className="lens-projects-act-row">
          <span
            className="lens-projects-act-glyph"
            data-tone={activityTone(item.kind)}
          >
            ◆
          </span>
          <span className="lens-projects-act-text">
            {item.label}
            {item.detail ? (
              <span className="lens-projects-muted"> — {item.detail}</span>
            ) : null}
          </span>
          <span className="lens-projects-act-kind">{item.kind}</span>
          <span className="lens-projects-act-when">
            {relativeTime(item.timestamp)}
          </span>
        </div>
      ))}
      {!activity.loading && visible.length === 0 ? (
        <div className="lens-projects-empty">No runtime activity captured yet.</div>
      ) : null}
      {activity.loading ? (
        <div className="lens-projects-empty">Loading runtime activity...</div>
      ) : null}
      {activity.items.length > activity.visibleCount ? (
        <button
          type="button"
          className="lens-projects-act-more"
          onClick={activity.showMore}
        >
          Show more · {activity.items.length - activity.visibleCount} older events
        </button>
      ) : null}
    </div>
  );
}

function activityTone(kind: string): "good" | "warn" | "info" | "muted" {
  if (kind.includes("error")) return "warn";
  if (kind.includes("comment") || kind.includes("waiting")) return "warn";
  if (kind === "tool_end" || kind.includes("completed") || kind.includes("resolved")) {
    return "good";
  }
  if (kind === "assistant_message" || kind.includes("artifact")) return "info";
  return "muted";
}

export function relativeTime(timestamp: number): string {
  const deltaMs = Date.now() - timestamp;
  if (deltaMs < 60_000) return "now";
  const minutes = Math.floor(deltaMs / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}
