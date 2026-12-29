import { humanSessionName } from "@/lib/humanLabels";
import type { ProjectDashboardScope } from "@/ui/extensions/host";
import type {
  PresentationMark,
  ProjectFleetAvatar,
  ProjectFleetCompaction,
  ProjectFleetDeclaration,
  ProjectFleetLinkActivity,
  ProjectFleetLinkRow,
  ProjectFleetLinkState,
  ProjectIntegrationId,
} from "@/ports";
import { validatePresentationMark } from "@/ui/workbench/chrome/header/PresentationMark";
import type { NexusSubagent } from "@/runtime/nexus/contract/types";
import type {
  ProjectDetail,
  ProjectMeta,
  ProjectResource,
  ProjectRuntimeLink,
} from "@/runtime/types/projects";
import type { SessionMeta } from "@/runtime/types/sessions";
import {
  liveSubagentsOf,
  normalizeNexusSubagents,
} from "@/runtime/nexus/contract/subagents";

/** A native Lens session in the Fleet. */
export type ProjectFleetSessionMember = {
  kind: "session";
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

/**
 * A provider-linked target in the Fleet (e.g. a linked agent). It is NOT a
 * session: it has no SessionMeta, never reaches native focus/launch/profile
 * controls, and opens only through its integration's `open` seat with
 * `linkId`. `online` is presence, not work: it never counts as running.
 */
export type ProjectFleetLinkMember = {
  kind: "link";
  /** Unique row key. */
  id: string;
  linkId: string;
  extensionId: string;
  integrationId: ProjectIntegrationId;
  label: string;
  /** Declared label of the link kind, e.g. "Linked agent". */
  kindLabel: string;
  /** Registered provider title (the plugin's registered name). */
  providerTitle: string;
  state: ProjectFleetLinkState;
  agentId?: string;
  sessionId?: string;
  subagents?: readonly NexusSubagent[];
  /** Optional provider-reported live work state (working / waiting / idle). */
  activity?: ProjectFleetLinkActivity;
  currentWork?: string;
  /** The state as a word; rows show it only when the state is not online. */
  statusLabel: string;
  /** Provider-supplied detail of a live row (rendered instead of kindLabel). */
  detail: string | null;
  /**
   * Host-validated mark that replaces the detail text (C35 Amendment 1); the
   * detail (else kindLabel) stays its fallback text. Live rows only.
   */
  detailMark?: PresentationMark;
  /** Live compaction state when the exact bound target is compacting. */
  compacting?: ProjectFleetCompaction;
  /** Optional Lens metadata job role id or label. */
  jobRole?: string | null;
  /** The provider's avatar for this member. */
  avatar?: ProjectFleetAvatar;
  /** True only for a row reported by a ready provider. */
  live: boolean;
  /** Unresolved links (no source) are listed but not opened. */
  openable: boolean;
};

export type ProjectFleetMember = ProjectFleetSessionMember | ProjectFleetLinkMember;

export type ProjectFleetSummary = {
  members: ProjectFleetMember[];
  /** Native sessions only; linked targets never count as running or idle. */
  runningCount: number;
  idleCount: number;
  linkedCount: number;
};

/** One registered integration that declares Fleet link kinds. */
export type ProjectFleetProvider = {
  extensionId: string;
  integrationId: ProjectIntegrationId;
  providerTitle: string;
  declaration: ProjectFleetDeclaration;
  /** The provider's rows, or null when it is not ready, failing or absent. */
  rows: readonly ProjectFleetLinkRow[] | null;
};

const LINK_STATES: ReadonlySet<string> = new Set<ProjectFleetLinkState>([
  "online",
  "offline",
  "unavailable",
  "unresolved",
]);
const LINK_ACTIVITIES: ReadonlySet<string> = new Set<ProjectFleetLinkActivity>([
  "working",
  "waiting",
  "idle",
]);
const FLEET_TEXT_MAX = 128;

/** Runtime links of `projectId` whose kind `declaration` lists. */
export function projectFleetLinks(
  links: readonly ProjectRuntimeLink[],
  projectId: string,
  declaration: ProjectFleetDeclaration,
): ProjectRuntimeLink[] {
  const kinds = new Set(declaration.kinds);
  return links.filter((link) => link.project_id === projectId && kinds.has(link.kind));
}

function boundedText(value: unknown): string | null {
  if (typeof value !== "string" || value.trim().length === 0) return null;
  const chars = Array.from(value);
  return chars.length > FLEET_TEXT_MAX ? chars.slice(0, FLEET_TEXT_MAX).join("") : value;
}

/**
 * Admits provider Fleet rows for ONE project. Only rows whose `linkId` is a
 * link of this project with a declared Fleet kind are used; unknown or
 * foreign ids are ignored. Read visibility does not depend on the owner
 * stamp: links written through the trusted Projects path are listed too. A
 * null source is always `unresolved`. When a provider cannot project (not
 * ready, failing, absent), its links are listed from their stored label,
 * marked "<provider title> unavailable" and not live. A link claimed by an
 * earlier provider is not listed twice.
 */
export function buildProjectFleetLinkMembers({
  projectId,
  links,
  providers,
}: {
  projectId: string;
  links: readonly ProjectRuntimeLink[];
  providers: readonly ProjectFleetProvider[];
}): ProjectFleetLinkMember[] {
  const claimed = new Set<string>();
  const members: ProjectFleetLinkMember[] = [];
  for (const provider of providers) {
    const own = projectFleetLinks(links, projectId, provider.declaration).filter(
      (link) => !claimed.has(link.id),
    );
    const ownIds = new Set(own.map((link) => link.id));
    const reported = new Map<string, ProjectFleetLinkRow>();
    for (const row of Array.isArray(provider.rows) ? provider.rows : []) {
      if (typeof row !== "object" || row === null) continue;
      const linkId = (row as { linkId?: unknown }).linkId;
      if (typeof linkId !== "string" || !ownIds.has(linkId) || reported.has(linkId)) continue;
      reported.set(linkId, row);
    }
    const unavailable = `${provider.providerTitle} unavailable`;
    for (const link of own) {
      claimed.add(link.id);
      const stored =
        boundedText((link.metadata as Record<string, unknown> | undefined)?.label) ??
        provider.declaration.label;
      const base = {
        kind: "link" as const,
        id: `link:${provider.extensionId}:${provider.integrationId}:${link.id}`,
        linkId: link.id,
        extensionId: provider.extensionId,
        integrationId: provider.integrationId,
        kindLabel: provider.declaration.label,
        providerTitle: provider.providerTitle,
      };
      if (link.source === null || link.source === undefined) {
        members.push({
          ...base,
          label: stored,
          state: "unresolved",
          statusLabel: "unresolved",
          detail: null,
          live: false,
          openable: false,
        });
        continue;
      }
      const row = provider.rows === null ? undefined : reported.get(link.id);
      if (!row) {
        members.push({
          ...base,
          label: stored,
          state: "unavailable",
          statusLabel: unavailable,
          detail: null,
          live: false,
          openable: true,
        });
        continue;
      }
      const state: ProjectFleetLinkState = LINK_STATES.has(row.state as string)
        ? row.state
        : "unavailable";
      const activity = readLinkActivity(row);
      const currentWork = state === "online" ? readCurrentWork(row) : null;
      const agentId = readRowIdentity(row, "agentId");
      const sessionId = readRowIdentity(row, "sessionId");
      const subagents = state === "online" ? readRowSubagents(row) : [];
      const compacting = state === "online" ? readCompacting(row) : undefined;
      const jobRole = readRowIdentity(row, "jobRole");
      const avatar = readAvatar(row);
      members.push({
        ...base,
        label: boundedText(row.label) ?? stored,
        state,
        ...(agentId ? { agentId } : {}),
        ...(sessionId ? { sessionId } : {}),
        ...(subagents.length > 0 ? { subagents } : {}),
        ...(activity ? { activity } : {}),
        ...(currentWork ? { currentWork } : {}),
        ...(compacting ? { compacting } : {}),
        ...(jobRole ? { jobRole } : {}),
        ...(avatar ? { avatar } : {}),
        statusLabel: state,
        detail: boundedText(row.detail),
        // Read once and validated inside the containment; a malformed or
        // throwing mark is dropped on its own, the row and detail stay.
        ...withDetailMark(row),
        live: true,
        openable: state !== "unresolved",
      });
    }
  }
  return members.sort((a, b) => {
    const delta = linkStateWeight(b.state) - linkStateWeight(a.state);
    return (
      delta ||
      a.label.localeCompare(b.label, undefined, { sensitivity: "base" }) ||
      a.linkId.localeCompare(b.linkId)
    );
  });
}

function readCurrentWork(row: ProjectFleetLinkRow): string | null {
  try {
    return boundedText(row.currentWork)?.trim() || null;
  } catch {
    return null;
  }
}

function readRowIdentity(
  row: ProjectFleetLinkRow,
  key: "agentId" | "sessionId" | "jobRole",
): string | undefined {
  try {
    return boundedText((row as Record<string, unknown>)[key])?.trim() || undefined;
  } catch {
    return undefined;
  }
}

const AVATAR_DATA_URL = /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+=*$/;
const AVATAR_DATA_URL_MAX = 2_000_000;

/** A well-formed avatar, else none: a bounded seed, and an image only as a
 *  base64 PNG, JPEG or WebP data URL. */
function readAvatar(row: ProjectFleetLinkRow): ProjectFleetAvatar | undefined {
  let raw: unknown;
  try {
    raw = (row as { avatar?: unknown }).avatar;
  } catch {
    return undefined;
  }
  if (!raw || typeof raw !== "object") return undefined;
  const { kind, seed, dataUrl } = raw as { kind?: unknown; seed?: unknown; dataUrl?: unknown };
  const bounded = boundedText(seed)?.trim();
  if (!bounded) return undefined;
  if (kind === "identicon") return { kind, seed: bounded };
  if (kind === "image" && typeof dataUrl === "string" && dataUrl.length <= AVATAR_DATA_URL_MAX && AVATAR_DATA_URL.test(dataUrl)) {
    return { kind, seed: bounded, dataUrl };
  }
  return { kind: "identicon", seed: bounded };
}

function readRowSubagents(row: ProjectFleetLinkRow): NexusSubagent[] {
  try {
    return liveSubagentsOf(normalizeNexusSubagents((row as { subagents?: unknown }).subagents));
  } catch {
    return [];
  }
}

function readLinkActivity(row: ProjectFleetLinkRow): ProjectFleetLinkActivity | undefined {
  let raw: unknown;
  try {
    raw = (row as { activity?: unknown }).activity;
  } catch {
    return undefined;
  }
  return typeof raw === "string" && LINK_ACTIVITIES.has(raw)
    ? (raw as ProjectFleetLinkActivity)
    : undefined;
}

function withDetailMark(row: ProjectFleetLinkRow): { detailMark?: PresentationMark } {
  let raw: unknown;
  try {
    raw = (row as { detailMark?: unknown }).detailMark;
  } catch {
    return {};
  }
  const mark = validatePresentationMark(raw);
  return mark ? { detailMark: mark } : {};
}

function readCompacting(row: ProjectFleetLinkRow): ProjectFleetCompaction | undefined {
  let raw: unknown;
  try {
    raw = (row as { compacting?: unknown }).compacting;
  } catch {
    return undefined;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as { trigger?: unknown; waitingCount?: unknown };
  const trigger =
    record.trigger === "auto" || record.trigger === "manual"
      ? record.trigger
      : undefined;
  const waitingCount =
    typeof record.waitingCount === "number" &&
    Number.isSafeInteger(record.waitingCount) &&
    record.waitingCount > 0
      ? record.waitingCount
      : undefined;
  return Object.freeze({
    ...(trigger ? { trigger } : {}),
    ...(waitingCount !== undefined ? { waitingCount } : {}),
  });
}

function linkStateWeight(state: ProjectFleetLinkState): number {
  if (state === "online") return 3;
  if (state === "offline") return 2;
  if (state === "unavailable") return 1;
  return 0;
}

export function buildProjectFleetSummary({
  activeInFlight,
  activeSessionMeta,
  detail,
  linkMembers = [],
  projects,
  scope,
  sessions,
}: {
  activeInFlight: boolean;
  activeSessionMeta: SessionMeta | null;
  detail: ProjectDetail | null;
  /** Admitted provider-linked members (see buildProjectFleetLinkMembers). */
  linkMembers?: readonly ProjectFleetLinkMember[];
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
    members: [...members, ...linkMembers],
    runningCount: members.filter((member) => member.status === "running").length,
    idleCount: members.filter((member) => member.status === "idle").length,
    linkedCount: linkMembers.length,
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
}): ProjectFleetSessionMember {
  const status = fleetStatus(session);
  const concierge = isConciergeSession(session);
  const profileLabel = profileLabelForSession(session);
  const repoLabel = repoLabelForSession({ detail, projects, scope, session });
  return {
    kind: "session",
    id: session.id,
    title: humanSessionName(session.title, session.id),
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

function fleetStatus(session: SessionMeta): ProjectFleetSessionMember["status"] {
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

function statusLabel(status: ProjectFleetSessionMember["status"], session: SessionMeta) {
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

function statusWeight(status: ProjectFleetSessionMember["status"]) {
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
