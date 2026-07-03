import type { ProjectDashboardScope } from "@/ui/extensions/host";
import type {
  ProjectDetail,
  ProjectMeta,
  ProjectResource,
} from "@/runtime/types/projects";
import type { SessionMeta } from "@/runtime/types/sessions";

export type ProjectFleetMember = {
  id: string;
  title: string;
  agentLabel: string;
  contextLabel: string;
  profileLabel: string;
  repoLabel: string;
  status: "running" | "waiting" | "idle" | "concierge";
  statusLabel: string;
  taskId: string | null;
  updatedAt: number;
  concierge: boolean;
  /** Source session meta, so widgets can resolve the member's project/profile. */
  session: SessionMeta;
};

export type ProjectFleetSummary = {
  members: ProjectFleetMember[];
  runningCount: number;
  idleCount: number;
};

export function buildProjectFleetSummary({
  activeInFlight,
  activeSessionMeta,
  detail,
  projects,
  scope,
  sessions,
}: {
  activeInFlight: boolean;
  activeSessionMeta: SessionMeta | null;
  detail: ProjectDetail | null;
  projects: ProjectMeta[];
  scope: ProjectDashboardScope;
  sessions: SessionMeta[];
}): ProjectFleetSummary {
  const activeSessionId = activeSessionMeta?.id ?? null;
  const projected = sessions
    .map((session) =>
      activeSessionId === session.id && activeSessionMeta
        ? {
            ...session,
            ...activeSessionMeta,
            is_running: activeInFlight || activeSessionMeta.is_running,
          }
        : session,
    )
    .filter((session) => !session.archived_at)
    .filter((session) =>
      scope.kind === "project" ? session.project_id === scope.projectId : true,
    );

  const members = projected
    .map((session) =>
      fleetMemberFromSession({
        detail,
        projects,
        scope,
        session,
      }),
    )
    .sort((a, b) => {
      const statusDelta = statusWeight(b.status) - statusWeight(a.status);
      return statusDelta || b.updatedAt - a.updatedAt;
    });

  return {
    members,
    runningCount: members.filter((member) => member.status === "running").length,
    idleCount: members.filter((member) => member.status === "idle").length,
  };
}

function fleetMemberFromSession({
  detail,
  projects,
  scope,
  session,
}: {
  detail: ProjectDetail | null;
  projects: ProjectMeta[];
  scope: ProjectDashboardScope;
  session: SessionMeta;
}): ProjectFleetMember {
  const status = fleetStatus(session);
  const concierge = isConciergeSession(session);
  const profileLabel = profileLabelForSession(session);
  const repoLabel = repoLabelForSession({ detail, projects, scope, session });
  return {
    id: session.id,
    title: session.title || session.id,
    agentLabel: fleetPrimaryLabel(session),
    contextLabel: joinUniqueLabels(repoLabel, profileLabel),
    profileLabel,
    repoLabel,
    status: concierge ? "concierge" : status,
    statusLabel: concierge ? "concierge" : statusLabel(status, session),
    taskId: session.active_task_id ?? null,
    updatedAt: session.updated_at || session.created_at || 0,
    concierge,
    session,
  };
}

function fleetPrimaryLabel(session: SessionMeta): string {
  if (session.agent_name?.trim()) return session.agent_name.trim();
  const title = usefulSessionTitle(session.title);
  if (title) return title;
  if (session.profile_name?.trim()) return session.profile_name.trim();
  const model = modelLabel(session.provider);
  if (model) return model;
  if (session.agent_id?.trim()) return session.agent_id.trim();
  if (session.runtime_source?.trim()) return session.runtime_source.trim();
  return `Session ${session.id.slice(0, 8)}`;
}

function usefulSessionTitle(title: string | null | undefined): string {
  const value = (title ?? "").trim();
  if (!value) return "";
  const generic = value.toLowerCase();
  if (generic === "new conversation" || generic === "new session") return "";
  return value;
}

function profileLabelForSession(session: SessionMeta): string {
  if (session.profile_name?.trim()) return session.profile_name.trim();
  const model = modelLabel(session.provider);
  if (model) return model;
  if (session.profile_id?.trim()) return session.profile_id.trim();
  return "";
}

function fleetStatus(session: SessionMeta): ProjectFleetMember["status"] {
  if (session.is_running) return "running";
  if (session.awaiting_assistant) return "waiting";
  return "idle";
}

function isConciergeSession(session: SessionMeta): boolean {
  return (
    session.terminal_chat_kind === "concierge" ||
    session.terminal_chat_role === "concierge" ||
    String(session.profile_id ?? "").startsWith("project-concierge:")
  );
}

function statusLabel(status: ProjectFleetMember["status"], session: SessionMeta) {
  if (status === "running") {
    return session.active_task_id ? `running · ${session.active_task_id}` : "running";
  }
  if (status === "waiting") return "waiting";
  return "idle";
}

function repoLabelForSession({
  detail,
  projects,
  scope,
  session,
}: {
  detail: ProjectDetail | null;
  projects: ProjectMeta[];
  scope: ProjectDashboardScope;
  session: SessionMeta;
}) {
  if (scope.kind === "project") {
    return repoResourceLabel(detail?.resources.find((resource) => resource.kind === "repo"));
  }
  const project = session.project_id
    ? projects.find((item) => item.id === session.project_id)
    : null;
  return project?.name ?? (session.project_id ? session.project_id : "No project");
}

function repoResourceLabel(resource?: ProjectResource) {
  if (!resource) return "No repo";
  return resource.label || resource.path || resource.uri || "Repo";
}

function statusWeight(status: ProjectFleetMember["status"]) {
  if (status === "running") return 3;
  if (status === "waiting") return 2;
  if (status === "concierge") return 0;
  return 1;
}

function modelLabel(provider: string | null | undefined): string {
  const value = (provider ?? "").trim();
  if (!value) return "";
  return value.split(":").pop() || value;
}

function joinUniqueLabels(...labels: string[]): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const label of labels) {
    const value = label.trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out.join(" · ");
}
