import { Rings } from "@/ui/design/motion/Rings";
import { humanSessionName } from "@/lib/humanLabels";
import { TrackDial } from "./ProjectHorizon";
import { useEffect, useState, type ReactNode } from "react";
import { egregoreChatEnabled } from "@/lib/buildFeatures";
import { ChevronDown, ChevronUp, FileText, Folder, UserRound } from "lucide-react";
import { useLensRuntimeOptional } from "@/runtime";
import type { ProjectFleetCompaction } from "@/ports";
import type { PersistedActionItem, ProjectDetail, ProjectManagerState, ProjectRuntimeLink, ProjectStatusDigestResult } from "@/runtime/types/projects";
import type { SessionMeta } from "@/runtime/types/sessions";
import { ProjectManagerAvatar } from "./ProjectIndicators";
import { ProjectsFleetCompactingBadge } from "./ProjectsHomeFleet";
import { Identicon } from "@/ui/design/primitives/display/Identicon";
import { Chip, EmptyState, PanelSurface, SectionHeaderCount, StyledRow, activityTone } from "@/ui/design/patterns";
import { Button } from "@/ui/design/primitives";
import { useActionColumns } from "@/ui/extensions/host";
import { getCachedProjectManagerSafe, readProjectManagerCachedSafe } from "./projectReadCacheAccess";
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
  compacting?: ProjectFleetCompaction;
  open: (() => void) | null;
};
export type OverviewFleet = {
  rows: AgentRow[];
  linked?: (AgentRow & { role?: string | null })[];
  manager: AgentRow | null;
  working: number | null;
  partial: boolean;
  /**
   * Every row listed: the project's linked agents with a live presence and
   * its running or waiting sessions, the same sources whose live dots the
   * Projects bar's Fleet draws. Null only while those sources are unknown.
   */
  active: number | null;
  /** True when the sources themselves are unknown (no detail, no session
   *  list, or links with no Fleet provider): then the bar draws no live dots. */
  sourceUnknown: boolean;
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
  const [designation, setDesignation] = useState<{ links: readonly ProjectRuntimeLink[]; state: ProjectManagerState } | null>(() => {
    if (!runtime || !links.length) return null;
    const cached = getCachedProjectManagerSafe(runtime.projects, projectId);
    return cached ? { links, state: cached } : null;
  });
  useEffect(() => {
    if (!runtime || !links.length) return;
    let live = true;
    readProjectManagerCachedSafe(runtime.projects, projectId).then(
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
  const linked: NonNullable<OverviewFleet["linked"]> = [];
  let manager: AgentRow | null = null;
  for (const member of members) {
    const connected = member.state === "online";
    const row: AgentRow = {
      id: member.id,
      name: member.label,
      text: connected ? member.currentWork ?? null : null,
      state: member.activity ?? "online",
      ...(connected && member.compacting ? { compacting: member.compacting } : {}),
      open: member.openable && (connected || member.state === "offline") ? () => open(member) : null,
    };
    if (member.linkId === managerLink?.id) manager = row;
    if (manager === row) linked.unshift({ ...row, role: "Project manager" });
    else linked.push({ ...row, role: member.jobRole });
    if (connected) rows.push(row);
  }
  // A saved conversation alone makes no claim about an idle agent.
  for (const session of egregoreChatEnabled ? sessions ?? [] : []) {
    if (session.project_id !== projectId || session.archived_at || (!session.is_running && !session.awaiting_assistant)) continue;
    const label = humanSessionName(session.agent_name?.trim() || session.profile_name?.trim() || session.title?.trim(), session.id);
    rows.push({ id: session.id, name: label, text: session.title !== label ? session.title || null : null,
      taskId: session.active_task_id, state: session.is_running ? "working" : "waiting", open: () => onOpenSession(session.id) });
  }
  if (manager) rows.sort((a, b) => Number(b === manager) - Number(a === manager));
  const working = rows.filter(row => row.state === "working").length;
  const sourceUnknown = !project || (egregoreChatEnabled && sessions === null) || (links.length > 0 && !hasFleetProvider);
  const partial = sourceUnknown || members.some(member =>
    member.state === "unavailable" || member.state === "unresolved" || (member.state === "online" && !member.activity),
  );
  return {
    rows, linked, manager, working: working || (partial ? null : 0), partial,
    active: rows.length || (sourceUnknown ? null : 0), sourceUnknown,
  };
}

export function OverviewManagerAvatar({ fleet, projectName }: { fleet: OverviewFleet; projectName: string }) {
  const manager = fleet.manager;
  if (!manager) return null;
  return <ProjectManagerAvatar name={manager.name} projectName={projectName} onOpen={manager.open ?? undefined} />;
}

const trackStatus = { done: "done", review: "in_review", active: "in_progress" } as const;
const trackLegend = [["done", "done"], ["review", "in review"], ["active", "in progress"]] as const;

function Panel({ name, count, partial, icon, children }: { name: string; count?: number | null; partial?: boolean; icon: ReactNode; children: ReactNode }) {
  return <PanelSurface variant="flush" className="overview-side-panel" role="region" aria-label={name}>
    <SectionHeaderCount variant="widget" as="header" titleAs="h3" title={name} leading={icon}
      count={count !== undefined && <Chip aria-label={count === null ? "Count unavailable" : partial ? `At least ${count}` : String(count)}>
        {count ?? "–"}{partial && count != null ? "+" : ""}
      </Chip>} />
    {children}
  </PanelSurface>;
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
        <StyledRow as="button" density="compact" className="overview-worker" data-state={row.state} type="button" disabled={!row.open} onClick={() => row.open?.()}
          title={[row.name, row.state, row.text, ticket?.ref].filter(Boolean).join(" · ")}>
          <Identicon tone="neutral" seed={row.name} /><b>{row.name}</b><i data-activity-tone={activityTone(row.state)} data-work-status={row.state} aria-label={row.state}><Rings when={row.state} /></i>
          <span className="overview-worker-work">{row.text ?? (row.state === "working" ? "" : row.state)}</span>
          {row.compacting && <ProjectsFleetCompactingBadge compacting={row.compacting} />}
          {row.id === fleet.manager?.id && <Chip>PM</Chip>}
          {ticket?.ref && <Chip>{ticket.ref}</Chip>}
        </StyledRow>
      </li>;
    })}</ul>
    {!fleet.working && <EmptyState body={fleet.partial ? "Work status unavailable." : "No agents working."} />}
    {others.length > 0 && <Button variant="ghost" size="sm" className="overview-other-workers" type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      {others.length} {extraLabel}{expanded ? <ChevronUp /> : <ChevronDown />}
    </Button>}
  </Panel>;
}

export function OverviewRightColumn({ projectId, fleet, actions, actionsUnavailable, integrations = [], statusDigest, onOpenPlan }: {
  projectId: string; fleet: OverviewFleet; actions: readonly PersistedActionItem[];
  actionsUnavailable: boolean; integrations?: readonly OwnedProjectIntegration[]; statusDigest: ProjectStatusDigestResult | null;
  onOpenPlan(slug: string): void;
}) {
  useActionColumns(projectId);
  const digest = statusDigest?.project_id === projectId ? statusDigest : null;
  const docs = projectTrackers(digest);
  return <>
    <Workers key={projectId} fleet={fleet} actions={actions.filter(item => item.egregoreProjectId === projectId)} />
    <Panel name="Tracks" icon={<Folder />}>
      <OverviewTrackRows projectId={projectId} actions={actions} actionsUnavailable={actionsUnavailable} integrations={integrations} />
    </Panel>
    <Panel name="Trackers" count={digest ? docs.length : null} icon={<FileText />}>
      {docs.length ? <ul>{docs.map(doc => <li key={doc.slug}>
        <StyledRow as="button" density="compact" className="overview-tracker" type="button" title={doc.title} onClick={() => onOpenPlan(doc.slug)}>
          <FileText /><span>{doc.title}</span>{doc.status && <Chip>{doc.status}</Chip>}
        </StyledRow>
      </li>)}</ul> : <EmptyState body={digest ? "No trackers." : "Tracker data unavailable."} />}
    </Panel>
  </>;
}

/** A project's tracks with their progress (Overview's Tracks panel, and the
 *  tracks under Active work & tracks at a glance). */
export function OverviewTrackRows({ projectId, actions, actionsUnavailable, integrations = [], dial }: {
  dial?: boolean;
  projectId: string; actions: readonly PersistedActionItem[]; actionsUnavailable: boolean;
  integrations?: readonly OwnedProjectIntegration[];
}) {
  const TrackData = officialProjectIntegration(integrations, "action-board")?.integration.TrackData;
  const empty = (message: string) => <>{dial && <h2>Tracked tickets</h2>}<EmptyState body={message} /></>;
  return <>
      {TrackData && !actionsUnavailable ? <TrackData>{({ tracks, status }) => {
        if (status.state !== "current") return empty("Track data unavailable.");
        const groups = overviewTracks(projectId, tracks, actions);
        if (!groups.length) return empty("No tracks.");
        if (dial) return <TrackDial groups={groups} />;
        return <><ul>{groups.map(group => {
          const known = `${group.done} done, ${group.review} in review, ${group.active} in progress, ${group.remaining} remaining`;
          const breakdown = group.unknown
            ? `${group.name}: ${known} confirmed, ${group.unknown} unknown`
            : `${group.name}: ${known}`;
          return <li key={group.id ?? "unassigned"} className="overview-track-row" title={breakdown} aria-label={breakdown}>
            <span>{group.name}</span>
            {!group.unknown && <span className="overview-track-bar" aria-hidden="true">{(["done", "review", "active"] as const).map(bucket =>
              group[bucket] > 0 && <i key={bucket} data-kind={bucket} data-activity-tone={activityTone(trackStatus[bucket])} data-work-status={trackStatus[bucket]} style={{ width: `${group[bucket] / group.total * 100}%` }} />)}</span>}
            <small>{group.unknown ? "Partial" : `${group.done}/${group.total}`}</small>
          </li>;
        })}</ul>
        <div className="overview-track-legend">{trackLegend.map(([bucket, word]) =>
          <span key={bucket}><i data-kind={bucket} data-activity-tone={activityTone(trackStatus[bucket])} data-work-status={trackStatus[bucket]} aria-hidden="true" />{word}</span>)}</div></>;
      }}</TrackData> : empty("Track data unavailable.")}
  </>;
}
