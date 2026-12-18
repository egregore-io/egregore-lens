import { useState } from "react";
import { egregoreChatEnabled } from "@/lib/buildFeatures";
import {
  Activity,
  BarChart3,
  FolderKanban,
  MessageSquarePlus,
  Users,
} from "lucide-react";
import { LoadingPlaceholder } from "@/ui/design/patterns";
import { formatRelativeTime } from "@/ui/design/utils/relativeTime";
import { useProjectProfileNavigation } from "@/ui/extensions/host";
import type {
  ExtensionHost,
  ProjectDashboardWidgetRenderProps,
} from "@/ui/extensions/host";
import type { ProjectMeta } from "@/ui/extensions/host";
import { recentProjectSessions, sessionDisplayTitle } from "./projectSessions";
import { useBusActivity } from "./useBusActivity";
import { useFleetActivity } from "./useFleetActivity";
import type { ProjectFleetSessionMember } from "./projectFleet";
import { ProjectsFleetCompactingBadge } from "./ProjectsHomeFleet";
import { useProjectFleet } from "./useProjectFleet";
import { PresentationMarkView } from "@/ui/workbench/chrome/header/PresentationMark";
import "./projects-dashboard.css";

export function registerProjectDashboardWidgets(host: ExtensionHost): void {
  host.dashboardWidgets.register({
    id: "projects",
    title: "Projects",
    defaultSpan: "half",
    Icon: FolderKanban,
    Render: ProjectsWidget,
  });
  if (egregoreChatEnabled) {
    host.dashboardWidgets.register({
      id: "sessions",
      title: "Sessions",
      defaultSpan: "half",
      Icon: MessageSquarePlus,
      Render: SessionsWidget,
    });
  }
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

export function ProjectsWidget({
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

export function SessionsWidget({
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
            {formatRelativeTime(session.updated_at)}
          </span>
        </button>
      ))}
      {sessions.length === 0 ? (
        <div className="lens-projects-empty">No sessions linked to this project.</div>
      ) : null}
    </div>
  );
}

export function FleetWidget({
  detail,
  projects,
  scope,
  session,
}: ProjectDashboardWidgetRenderProps) {
  const { openProjectProfile } = useProjectProfileNavigation();
  const fleet = useProjectFleet({ detail, projects, scope, session });
  const visible = fleet.members.slice(0, 5);
  // A linked row owns the focus; its mark's tooltip follows that focus.
  const [focusedLinkId, setFocusedLinkId] = useState<string | null>(null);
  const openSessionMember = (member: ProjectFleetSessionMember) => {
    const projectId =
      scope.kind === "project" ? scope.projectId : member.session.project_id;
    void openProjectProfile({
      fallbackProfileId: projectId ? null : member.session.profile_id,
      projectDetail: detail,
      projectId,
    });
  };
  return (
    <div className="lens-projects-list">
      <div className="lens-projects-metric">
        <Users className="lens-projects-metric-icon" />
        <span>
          {fleet.runningCount} running · {fleet.idleCount} idle
          {fleet.linkedCount ? ` · ${fleet.linkedCount} linked` : ""}
        </span>
      </div>
      {visible.map((member) =>
        member.kind === "link" ? (
          // Linked targets open through their integration with the link id;
          // they never reach the native profile or session controls.
          <button
            key={member.id}
            type="button"
            className="lens-projects-list-row lens-projects-session-row"
            data-fleet-link={member.linkId}
            data-live={member.live ? "true" : "false"}
            disabled={!member.openable}
            // One accessible state, as in the rail row: the mark's own label
            // and the visible state word would otherwise both be read.
            aria-label={[member.label, member.detail ?? member.kindLabel, member.statusLabel].join(", ")}
            title={`Open in ${member.providerTitle}`}
            onClick={() => fleet.openLink(member)}
            onFocus={() => setFocusedLinkId(member.linkId)}
            onBlur={() => setFocusedLinkId(null)}
          >
            <span className="lens-projects-status-dot" data-status={member.state} aria-hidden="true" />
            <span className="lens-projects-row-title">{member.label}</span>
            <span className="lens-projects-where">
              {member.detailMark ? (
                <PresentationMarkView
                  mark={member.detailMark}
                  fallbackText={member.detail ?? member.kindLabel}
                  focusable={false}
                  open={focusedLinkId === member.linkId}
                />
              ) : (
                member.detail ?? member.kindLabel
              )}
            </span>
            {member.compacting ? (
              <ProjectsFleetCompactingBadge compacting={member.compacting} />
            ) : null}
            {member.state === "online" ? null : (
              <span className="lens-projects-tail" data-status={member.state}>
                {member.statusLabel}
              </span>
            )}
          </button>
        ) : (
          <button
            key={member.id}
            type="button"
            className="lens-projects-list-row lens-projects-session-row"
            title="Open profile"
            onClick={() => openSessionMember(member)}
          >
            <span
              className="lens-projects-status-dot"
              data-status={member.status}
            />
            <span className="lens-projects-row-title">{member.agentLabel}</span>
            <span className="lens-projects-where">{member.contextLabel}</span>
            <span className="lens-projects-tail" data-status={member.status}>
              {member.statusLabel}
            </span>
          </button>
        ),
      )}
      {!fleet.loading && visible.length === 0 ? (
        <div className="lens-projects-empty">No fleet sessions in this scope.</div>
      ) : null}
      {fleet.loading ? (
        <LoadingPlaceholder
          className="lens-projects-empty"
          label="Loading fleet sessions..."
        />
      ) : null}
    </div>
  );
}

export function FleetActivityWidget({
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
    <LoadingPlaceholder
      className="lens-projects-empty"
      label="Loading fleet activity..."
    />
  ) : (
    <div className="lens-projects-empty">No fleet activity in the last day.</div>
  );
}

export function ActivityWidget({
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
            {formatRelativeTime(item.timestamp)}
          </span>
        </div>
      ))}
      {!activity.loading && visible.length === 0 ? (
        <div className="lens-projects-empty">No runtime activity captured yet.</div>
      ) : null}
      {activity.loading ? (
        <LoadingPlaceholder
          className="lens-projects-empty"
          label="Loading runtime activity..."
        />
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
