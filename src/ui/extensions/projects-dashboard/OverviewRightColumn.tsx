import { useEffect, useState, type ReactNode } from "react";
import { ChevronDown, ChevronUp, FileText, Folder, UserRound } from "lucide-react";
import { useLensRuntimeOptional } from "@/runtime";
import type { PersistedActionItem, ProjectDetail, ProjectManagerState, ProjectRuntimeLink, ProjectStatusDigestResult } from "@/runtime/types/projects";
import type { SessionMeta } from "@/runtime/types/sessions";
import { Identicon } from "@/ui/design/primitives/display/Identicon";
import { useActionColumns } from "@/ui/extensions/host";
import { officialProjectIntegration, type OwnedProjectIntegration } from "./projectDependencyState";
import { useProjectLinkedFleet } from "./useProjectLinkedFleet";
import { projectTrackers } from "./overviewTrackers";
import { overviewTracks } from "./overviewTracks";
import "./OverviewRightColumn.css";

type AgentRow = {
  id: string;
  name: string;
  text: string | null;
  taskId?: string | null;
  state: "working" | "waiting" | "idle" | "online";
  open: (() => void) | null;
};
export type OverviewFleet = {
  rows: AgentRow[];
  manager: AgentRow | null;
  working: number | null;
  partial: boolean;
};
const NO_LINKS: readonly ProjectRuntimeLink[] = [];

export function useOverviewFleet({ projectId, detail, sessions, onOpenSession }: {
  projectId: string;
  detail: ProjectDetail | null;
  sessions: readonly SessionMeta[] | null;
  onOpenSession(id: string): void;
}): OverviewFleet {
  const runtime = useLensRuntimeOptional();
  const project = detail?.project.id === projectId ? detail : null;
  const links = project?.runtime_links ?? NO_LINKS;
  const { members, open, hasFleetProvider } = useProjectLinkedFleet({ projectId, links });
  const [designation, setDesignation] = useState<{ links: readonly ProjectRuntimeLink[]; state: ProjectManagerState } | null>(null);
  useEffect(() => {
    if (!runtime || !links.length) return;
    let live = true;
    runtime.projects.getManager(projectId).then(
      state => { if (live) setDesignation({ state, links }); },
      () => { if (live) setDesignation(null); },
    );
    return () => { live = false; };
  }, [links, projectId, runtime]);
  const managerState = designation?.links === links && designation.state?.project_id === projectId ? designation.state : null;
  const ref = managerState?.status === "set" ? managerState.link : null;
  const managerLink = ref && links.find(link => link.project_id === projectId && link.id === ref.link_row_id &&
    link.kind === ref.kind && link.source === ref.source && link.target_id === ref.target_id);
  const rows: AgentRow[] = [];
  let manager: AgentRow | null = null;
  for (const member of members) {
    const connected = member.state === "online";
    const row: AgentRow = {
      id: member.id,
      name: member.label,
      text: connected ? member.currentWork ?? null : null,
      state: member.activity ?? "online",
      open: member.openable && (connected || member.state === "offline") ? () => open(member) : null,
    };
    if (member.linkId === managerLink?.id) manager = row;
    if (connected) rows.push(row);
  }
  // A saved conversation alone makes no claim about an idle agent.
  for (const session of sessions ?? []) {
    if (session.project_id !== projectId || session.archived_at || (!session.is_running && !session.awaiting_assistant)) continue;
    const label = session.agent_name?.trim() || session.profile_name?.trim() || session.title?.trim() || session.id;
    rows.push({ id: session.id, name: label, text: session.title !== label ? session.title || null : null,
      taskId: session.active_task_id, state: session.is_running ? "working" : "waiting", open: () => onOpenSession(session.id) });
  }
  if (manager) rows.sort((a, b) => Number(b === manager) - Number(a === manager));
  const working = rows.filter(row => row.state === "working").length;
  const partial = !project || sessions === null || (links.length > 0 && !hasFleetProvider) || members.some(member =>
    member.state === "unavailable" || member.state === "unresolved" || (member.state === "online" && !member.activity),
  );
  return { rows, manager, working: working || (partial ? null : 0), partial };
}

export function OverviewManagerAvatar({ fleet, projectName }: { fleet: OverviewFleet; projectName: string }) {
  const manager = fleet.manager;
  if (!manager) return null;
  const label = `Chat with ${manager.name}, project manager of ${projectName}`;
  return <button type="button" className="overview-manager-avatar" title={label} aria-label={label}
    disabled={!manager.open} onClick={() => manager.open?.()}>
    <Identicon seed={manager.name} /><small aria-hidden="true">PM</small>
  </button>;
}

function Panel({ name, count, partial, icon, children }: { name: string; count?: number | null; partial?: boolean; icon: ReactNode; children: ReactNode }) {
  return <section className="overview-side-panel" aria-label={name}>
    <h3>{icon}{name}{count !== undefined && <small aria-label={count === null ? "Count unavailable" : partial ? `At least ${count}` : String(count)}>{count ?? "–"}{partial && count != null ? "+" : ""}</small>}</h3>
    {children}
  </section>;
}

function Workers({ fleet, actions }: { fleet: OverviewFleet; actions: readonly PersistedActionItem[] }) {
  const [expanded, setExpanded] = useState(false);
  const others = fleet.rows.filter(row => row.state !== "working");
  const extraLabel = others.every(row => row.state === "idle") ? "idle" :
    others.every(row => row.state === "online") ? "online" : "other agents";
  return <Panel name="Working now" count={fleet.working} partial={fleet.partial} icon={<UserRound />}>
    <ul>{fleet.rows.filter(row => expanded || row.state === "working").map(row => {
      const refs = row.text?.match(/\bT-\d+\b/gi)?.map(ref => ref.toUpperCase());
      const ticket = actions.find(item => item.id === row.taskId || item.ref && refs?.includes(item.ref));
      return <li key={row.id}>
        <button className="overview-worker" data-state={row.state} type="button" disabled={!row.open} onClick={() => row.open?.()}
          title={[row.name, row.state, row.text, ticket?.ref].filter(Boolean).join(" · ")}>
          <Identicon seed={row.name} /><b>{row.name}</b><i aria-label={row.state} />
          <span>{row.text ?? (row.state === "working" ? "" : row.state)}</span>
          {row.id === fleet.manager?.id && <small>PM</small>}
          {ticket?.ref && <small>{ticket.ref}</small>}
        </button>
      </li>;
    })}</ul>
    {!fleet.working && <p>{fleet.partial ? "Work status unavailable." : "No agents working."}</p>}
    {others.length > 0 && <button className="overview-other-workers" type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      {others.length} {extraLabel}{expanded ? <ChevronUp /> : <ChevronDown />}
    </button>}
  </Panel>;
}

export function OverviewRightColumn({ projectId, fleet, actions, actionsUnavailable, integrations = [], statusDigest, onOpenPlan }: {
  projectId: string; fleet: OverviewFleet; actions: readonly PersistedActionItem[];
  actionsUnavailable: boolean; integrations?: readonly OwnedProjectIntegration[]; statusDigest: ProjectStatusDigestResult | null;
  onOpenPlan(slug: string): void;
}) {
  useActionColumns(projectId);
  const TrackData = officialProjectIntegration(integrations, "action-board")?.integration.TrackData;
  const digest = statusDigest?.project_id === projectId ? statusDigest : null;
  const docs = projectTrackers(digest);
  return <>
    <Workers key={projectId} fleet={fleet} actions={actions.filter(item => item.egregoreProjectId === projectId)} />
    <Panel name="Tracks" icon={<Folder />}>
      {TrackData && !actionsUnavailable ? <TrackData>{({ tracks, status }) => {
        if (status.state !== "current") return <p>Track data unavailable.</p>;
        const groups = overviewTracks(projectId, tracks, actions);
        if (!groups.length) return <p>No tracks.</p>;
        return <><ul>{groups.map(group => {
          const known = `${group.done} done, ${group.review} in review, ${group.active} in progress, ${group.remaining} remaining`;
          const breakdown = group.unknown
            ? `${group.name}: ${known} confirmed, ${group.unknown} unknown`
            : `${group.name}: ${known}`;
          return <li key={group.id ?? "unassigned"} className="overview-track-row" title={breakdown} aria-label={breakdown}>
            <span>{group.name}</span>
            {!group.unknown && <span className="overview-track-bar" aria-hidden="true">{(["done", "review", "active"] as const).map(bucket =>
              group[bucket] > 0 && <i key={bucket} data-kind={bucket} style={{ width: `${group[bucket] / group.total * 100}%` }} />)}</span>}
            <small>{group.unknown ? "Partial" : `${group.done}/${group.total}`}</small>
          </li>;
        })}</ul>
        <div className="overview-track-legend"><span><i data-kind="done" />done</span><span><i data-kind="review" />in review</span><span><i data-kind="active" />in progress</span></div></>;
      }}</TrackData> : <p>Track data unavailable.</p>}
    </Panel>
    <Panel name="Trackers" count={digest ? docs.length : null} icon={<FileText />}>
      {docs.length ? <ul>{docs.map(doc => <li key={doc.slug}>
        <button className="overview-tracker" type="button" title={doc.title} onClick={() => onOpenPlan(doc.slug)}>
          <FileText /><span>{doc.title}</span>{doc.status && <small>{doc.status}</small>}
        </button>
      </li>)}</ul> : <p>{digest ? "No trackers." : "Tracker data unavailable."}</p>}
    </Panel>
  </>;
}
