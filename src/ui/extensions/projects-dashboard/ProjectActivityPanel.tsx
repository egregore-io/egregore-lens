import "./ProjectActivityPanel.css";
import { useMemo, useState } from "react";
import {
  Ban,
  Check,
  CheckCircle2,
  CircleHelp,
  Clock,
  Eye,
  FilePlus2,
  GitBranch,
  GitMerge,
  Info,
  Link2,
  MessageSquare,
  Pause,
  Play,
  PlusCircle,
  RefreshCw,
  RotateCcw,
  XCircle,
  type LucideIcon,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { Identicon } from "@/ui/design/primitives";
import { formatRelativeTime } from "@/ui/design/utils/relativeTime";
import {
  PeekFor,
  ProjectReferenceScope,
  actionItemKind,
  isActionItemDone,
  useOpenTaskTabOptional,
  type PersistedActionItem,
  type ProjectActivityEntry,
} from "@/ui/extensions/host";
import type {
  ProjectFleetLinkMember,
  ProjectFleetMember,
  ProjectFleetSessionMember,
} from "./projectFleet";
import { useProjectActivity, type ProjectActivityFetcher } from "./useProjectActivity";

export type WorkingNowMember = Readonly<{
  key: string;
  kind: "session" | "link";
  name: string;
  state: "working" | "waiting";
  stateLabel: "working" | "waiting on Earl";
  subagent: boolean;
  what: string;
  updatedAt: number | null;
  ticketRef: string | null;
  ticketTitle: string | null;
  openable: boolean;
  sessionMember?: ProjectFleetSessionMember;
  linkMember?: ProjectFleetLinkMember;
}>;

type ActivityKindSpec = Readonly<{
  label: string;
  className: string;
  Icon: LucideIcon;
  auto?: boolean;
}>;

const ACTIVITY_KIND_SPECS: Record<string, ActivityKindSpec> = {
  started: { label: "Started", className: "lens-act-k-start", Icon: Play },
  sent_to_review: { label: "Sent to review", className: "lens-act-k-review", Icon: Eye },
  held: { label: "Held", className: "lens-act-k-held", Icon: Pause },
  passed: { label: "Passed", className: "lens-act-k-pass", Icon: Check },
  shipped: { label: "Shipped", className: "lens-act-k-ship", Icon: GitMerge },
  blocked: { label: "Blocked", className: "lens-act-k-block", Icon: Ban },
  note: { label: "Note", className: "lens-act-k-created", Icon: Info },
  status_change: { label: "Status changed", className: "lens-act-k-auto", Icon: RefreshCw, auto: true },
  assignee_change: { label: "Assignee changed", className: "lens-act-k-auto", Icon: RefreshCw, auto: true },
  ticket_created: { label: "Ticket created", className: "lens-act-k-created", Icon: PlusCircle },
  ticket_closed: { label: "Ticket closed", className: "lens-act-k-closed", Icon: CheckCircle2 },
  decision_asked: { label: "Decision asked", className: "lens-act-k-decision", Icon: CircleHelp },
  decision_answered: { label: "Decision answered", className: "lens-act-k-pass", Icon: Check },
  decision_changed: { label: "Decision changed", className: "lens-act-k-decision", Icon: RefreshCw },
  decision_reopened: { label: "Decision reopened", className: "lens-act-k-held", Icon: RotateCcw },
  decision_withdrawn: { label: "Decision withdrawn", className: "lens-act-k-block", Icon: XCircle },
  discussion_opened: { label: "Discussion opened", className: "lens-act-k-discussion", Icon: MessageSquare },
  document_added: { label: "Document added", className: "lens-act-k-doc", Icon: FilePlus2 },
  link_added: { label: "Link added", className: "lens-act-k-link", Icon: Link2 },
};

export function activityKindSpec(kind: string): ActivityKindSpec {
  return ACTIVITY_KIND_SPECS[kind] ?? { label: kind.replace(/_/g, " "), className: "lens-act-k-created", Icon: Info };
}

export function formatExactActivityTime(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  try {
    return new Intl.DateTimeFormat(undefined, {
      weekday: "short",
      day: "2-digit",
      month: "short",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(new Date(ms));
  } catch {
    return new Date(ms).toISOString();
  }
}

export function formatActivityDayLabel(ms: number, nowMs: number = Date.now()): string {
  const date = new Date(ms);
  const now = new Date(nowMs);
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfEntry = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const dayDiff = Math.round((startOfToday - startOfEntry) / 86_400_000);
  if (dayDiff === 0) return "Today";
  if (dayDiff === 1) return "Yesterday";
  try {
    return new Intl.DateTimeFormat(undefined, {
      month: "short",
      day: "numeric",
      ...(date.getFullYear() !== now.getFullYear() ? { year: "numeric" } : {}),
    }).format(date);
  } catch {
    return date.toDateString();
  }
}

function normalizeName(value: string | null | undefined): string {
  return (value ?? "").trim().toLowerCase();
}

function actionWeight(item: PersistedActionItem): number {
  const kind = actionItemKind(item);
  if (kind === "active") return 4;
  if (kind === "waiting") return 3;
  if (kind === "review") return 2;
  if (kind === "not_started") return 1;
  return 0;
}

function findTicketForMember(
  name: string,
  taskId: string | null,
  actions: readonly PersistedActionItem[],
): PersistedActionItem | null {
  if (taskId) {
    const exact = actions.find((item) => item.id === taskId || item.ref === taskId);
    if (exact) return exact;
  }
  const target = normalizeName(name);
  if (!target) return null;
  const open = actions.filter((item) => {
    if (isActionItemDone(item) || actionItemKind(item) === "dropped") return false;
    const assigneeRecord = item.assignee as { id?: string; label?: string; name?: string } | undefined;
    return (
      normalizeName(assigneeRecord?.id) === target ||
      normalizeName(assigneeRecord?.label) === target ||
      normalizeName(assigneeRecord?.name) === target
    );
  });
  if (open.length === 0) return null;
  open.sort((a, b) => actionWeight(b) - actionWeight(a) || (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  return open[0] ?? null;
}

function isSessionSubagent(member: ProjectFleetSessionMember): boolean {
  const { parent_id: parent, branch_kind: branch } = member.session;
  return Boolean(parent) || branch === "worker" || branch === "auxiliary";
}

/**
 * Resolves who is working right now across BOTH native Egregore sessions and
 * provider-linked agents (such as Nexus agents). Idle, offline, unavailable,
 * unresolved, and concierge members are never returned.
 */
export function resolveWorkingNowMembers(
  members: readonly ProjectFleetMember[],
  actions: readonly PersistedActionItem[],
): WorkingNowMember[] {
  const result: WorkingNowMember[] = [];
  for (const member of members) {
    if (member.kind === "session") {
      if (member.status !== "running" && member.status !== "waiting") continue;
      const state = member.status === "waiting" ? "waiting" : "working";
      const ticket = findTicketForMember(member.agentLabel, member.taskId, actions);
      const what = member.title !== member.agentLabel ? member.title : member.contextLabel;
      result.push({
        key: `session:${member.id}`,
        kind: "session",
        name: member.agentLabel,
        state,
        stateLabel: state === "waiting" ? "waiting on Earl" : "working",
        subagent: isSessionSubagent(member),
        what,
        updatedAt: member.updatedAt || null,
        ticketRef: ticket?.ref ?? null,
        ticketTitle: ticket?.title ?? null,
        openable: true,
        sessionMember: member,
      });
      continue;
    }

    if (member.kind === "link") {
      if (member.state !== "online") continue;
      const ticket = findTicketForMember(member.label, null, actions);
      let state: "working" | "waiting" | null = null;
      if (member.activity === "working") {
        state = "working";
      } else if (member.activity === "waiting") {
        state = "waiting";
      } else if (member.activity === "idle") {
        state = null;
      } else if (ticket) {
        const kind = actionItemKind(ticket);
        if (kind === "waiting" || `${ticket.metadata?.waiting_on ?? ""}` === "user") {
          state = "waiting";
        } else if (kind === "active") {
          state = "working";
        }
      }
      if (!state) continue;
      result.push({
        key: member.id,
        kind: "link",
        name: member.label,
        state,
        stateLabel: state === "waiting" ? "waiting on Earl" : "working",
        subagent: false,
        what: ticket?.title ?? member.detail ?? member.kindLabel,
        updatedAt: null,
        ticketRef: ticket?.ref ?? null,
        ticketTitle: ticket?.title ?? null,
        openable: member.openable,
        linkMember: member,
      });
    }
  }
  return result;
}

export type ProjectActivityPanelProps = {
  projectId: string;
  members: readonly ProjectFleetMember[];
  actions: readonly PersistedActionItem[];
  onOpenSession(sessionId: string): void;
  onOpenLinkMember?(member: ProjectFleetLinkMember): void;
  onOpenDecision?(decisionRef: string): void;
  onOpenThread?(threadId: string): void;
  onOpenTask?(taskRef: string): void;
  fetcher?: ProjectActivityFetcher;
  nowMs?: number;
};

export function ProjectActivityPanel({
  projectId,
  members,
  actions,
  onOpenSession,
  onOpenLinkMember,
  onOpenDecision,
  onOpenThread,
  onOpenTask,
  fetcher,
  nowMs,
}: ProjectActivityPanelProps) {
  const openTaskTabFromHost = useOpenTaskTabOptional();
  const openTask = onOpenTask ?? openTaskTabFromHost;

  const [actorFilter, setActorFilter] = useState("");
  const [kindFilter, setKindFilter] = useState("");

  const { items, actors, kinds, hasMore, loading, loadingMore, error, loadOlder } =
    useProjectActivity(projectId, {
      actor: actorFilter || null,
      kind: kindFilter || null,
      fetcher,
    });

  const workingNow = useMemo(
    () => resolveWorkingNowMembers(members, actions),
    [actions, members],
  );

  const grouped = useMemo(() => {
    const groups: Array<{ label: string; entries: ProjectActivityEntry[] }> = [];
    for (const entry of items) {
      const label = formatActivityDayLabel(entry.created_at, nowMs);
      const current = groups[groups.length - 1];
      if (current && current.label === label) {
        current.entries.push(entry);
      } else {
        groups.push({ label, entries: [entry] });
      }
    }
    return groups;
  }, [items, nowMs]);

  const handleEntryClick = (entry: ProjectActivityEntry) => {
    if (entry.target_kind === "ticket" || entry.ticket_ref) {
      const ref = entry.ticket_ref ?? entry.target_ref;
      if (ref && openTask) {
        openTask(ref);
      }
      return;
    }
    if (entry.target_kind === "decision") {
      onOpenDecision?.(entry.target_ref ?? entry.target_id);
      return;
    }
    if (entry.target_kind === "thread") {
      onOpenThread?.(entry.target_id);
    }
  };

  const hasFilters = actors.length > 0 || kinds.length > 0 || Boolean(actorFilter || kindFilter);

  const panel = (
    <div className="lens-act-panel" data-activity-panel="true">
      {workingNow.length > 0 ? (
        <div className="lens-act-working" data-activity-section="working-now">
          <h3 className="lens-act-section-label">Working now</h3>
          <ul className="lens-act-working-list" aria-label="Agents working now">
            {workingNow.map((member) => {
              const age = member.updatedAt ? formatRelativeTime(member.updatedAt) : "";
              const ariaName = [
                `${member.name}${member.subagent ? " (subagent)" : ""}`,
                member.what,
                age,
              ]
                .filter(Boolean)
                .join(", ");
              return (
                <li key={member.key} className="lens-act-working-item">
                  <PeekFor person={member.linkMember ? { name: member.name, role: member.linkMember.kindLabel, projectId } : undefined}>
                    <button
                      type="button"
                      className="lens-act-working-main"
                      aria-label={ariaName}
                      disabled={!member.openable}
                      onClick={() => {
                        if (member.sessionMember) {
                          onOpenSession(member.sessionMember.id);
                        } else if (member.linkMember) {
                          onOpenLinkMember?.(member.linkMember);
                        }
                      }}
                    >
                      <Identicon seed={member.name} className="lens-projects-avatar" />
                      <span className="lens-projects-activity-name">{member.name}</span>
                      {member.subagent ? (
                        <GitBranch aria-hidden="true" className="lens-projects-row-glyph" />
                      ) : null}
                      <span
                        className={cn(
                          "lens-act-state-pill",
                          member.state === "waiting"
                            ? "lens-act-state-waiting"
                            : "lens-act-state-working",
                        )}
                      >
                        {member.stateLabel}
                      </span>
                      <span className="lens-act-working-what" title={member.what}>
                        {member.what}
                      </span>
                      {age ? (
                        <span className="lens-projects-row-age">
                          <Clock aria-hidden="true" className="lens-projects-row-glyph" />
                          {age}
                        </span>
                      ) : null}
                    </button>
                  </PeekFor>
                  {member.ticketRef ? (
                    <button
                      type="button"
                      className="lens-act-ticket-btn"
                      aria-label={`Open ${member.ticketRef}`}
                      title={member.ticketTitle ? `${member.ticketRef} · ${member.ticketTitle}` : member.ticketRef}
                      onClick={(event) => {
                        event.stopPropagation();
                        openTask?.(member.ticketRef!);
                      }}
                    >
                      {member.ticketRef}
                    </button>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}

      <div className="lens-act-stream" data-activity-section="recent-stream">
        {hasFilters ? (
          <div className="lens-act-filters">
            <select
              className="lens-act-select"
              aria-label="Filter by agent"
              value={actorFilter}
              onChange={(event) => setActorFilter(event.target.value)}
            >
              <option value="">All agents</option>
              {actors.map((actor) => (
                <option key={actor} value={actor}>
                  {actor}
                </option>
              ))}
            </select>

            <select
              className="lens-act-select"
              aria-label="Filter by kind"
              value={kindFilter}
              onChange={(event) => setKindFilter(event.target.value)}
            >
              <option value="">All kinds</option>
              {kinds.map((kind) => (
                <option key={kind} value={kind}>
                  {activityKindSpec(kind).label}
                </option>
              ))}
            </select>
          </div>
        ) : null}

        {loading && items.length === 0 ? (
          <p className="lens-act-status" role="status">
            Loading activity
          </p>
        ) : error && items.length === 0 ? (
          <p className="lens-act-empty">{error}</p>
        ) : items.length === 0 ? (
          <p className="lens-act-empty">
            {actorFilter || kindFilter ? "No matching activity" : "No activity yet"}
          </p>
        ) : (
          <div className="lens-act-groups">
            {grouped.map((group) => (
              <div key={group.label} className="lens-act-day">
                <h3 className="lens-act-day-head">{group.label}</h3>
                <ul className="lens-act-list" aria-label={`Activity for ${group.label}`}>
                  {group.entries.map((entry) => {
                    const spec = activityKindSpec(entry.kind);
                    const Icon = spec.Icon;
                    const isAuto = Boolean(entry.auto || spec.auto);
                    const chip = entry.ticket_ref ?? entry.target_ref;
                    const age = formatRelativeTime(entry.created_at);
                    const exact = formatExactActivityTime(entry.created_at);
                    return (
                      <li
                        key={entry.id}
                        className={cn("lens-act-item", isAuto && "lens-act-item-auto")}
                        data-activity-kind={entry.kind}
                        data-activity-auto={isAuto ? "true" : undefined}
                      >
                        <PeekFor openOnClick person={entry.actor ? { name: entry.actor, role: "Activity author", projectId } : undefined}>
                          <span className="lens-act-avatar" title={entry.actor}>
                            <Identicon seed={entry.actor} className="lens-act-avatar-svg" />
                          </span>
                        </PeekFor>
                        <button
                          type="button"
                          className="lens-act-row"
                          onClick={() => handleEntryClick(entry)}
                        >
                          <span
                            className={cn("lens-act-mark", spec.className)}
                            title={spec.label}
                            aria-label={spec.label}
                          >
                            <Icon aria-hidden="true" className="lens-act-mark-icon" />
                          </span>
                          <span className="lens-act-line" title={entry.summary}>
                            {entry.summary}
                          </span>
                          {chip ? <span className="lens-act-chip">{chip}</span> : null}
                          <span className="lens-act-age" title={exact || age}>
                            {age}
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </div>
            ))}
          </div>
        )}

        {hasMore ? (
          <button
            type="button"
            className="lens-act-more"
            disabled={loadingMore}
            onClick={() => void loadOlder()}
          >
            {loadingMore ? "Loading..." : "Load older"}
          </button>
        ) : null}
      </div>
    </div>
  );
  return <ProjectReferenceScope projectId={projectId}>{panel}</ProjectReferenceScope>;
}
