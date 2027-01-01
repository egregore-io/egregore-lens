import { timeOfDay } from "@/ui/design/utils/dayClock";
import { useState, type ReactNode } from "react";
import { useThemeScopeProps } from "@/ui/design/ThemeScope";
import { DecoOverview } from "./DecoOverview";
import { OverviewDial, type OverviewDialProps } from "./overview-dial/OverviewDial";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import { PhoneProjectOverview } from "./PhoneProjects";
import { ControlLayouts } from "./ControlLayouts";
import type { Appearance, GlanceWidget } from "./projectAppearance";
import { countedActionItems, knownActionItemKind, useActionColumns, type ProjectActivityEntry } from "@/ui/extensions/host";
import { CurrentWork, LinkedAgents, RecentActivity, RecentlyClosed } from "./HorizonCards";
import type { ProjectDashboardTab } from "./projectDashboardTabs";
import "./project-sections.css";
import type { ProjectOverviewProps } from "./ProjectOverview";
import { OverviewNeeds, useOverviewNeeds } from "./OverviewNeeds";
import { OverviewManagerAvatar, OverviewTrackRows, useOverviewFleet } from "./OverviewRightColumn";
import { OverviewActiveWork, OverviewActivityFold, OverviewOutcomes, OverviewTiles } from "./OverviewGlance";
import { ProjectMetricsSection } from "./ProjectMetricsSection";
import { isWorkspaceResource, ProjectReposPanel } from "./projectWorkspaces";
import "./project-glance.css";
import { ProjectHorizon } from "./ProjectHorizon";
import { ProjectReports } from "./ProjectReports";

export type GlanceHeaderContent = { manager: ReactNode; working: boolean };

type Props = Pick<ProjectOverviewProps,
  "projectId" | "detail" | "detailWitness" | "sessions" | "statusDigest" | "actions" | "actionsUnavailable" |
  "decisions" | "integrations" | "discussionThreads" | "onOpenSession" | "onOpenPlan" | "onOpenDecision" | "onOpenThread" |
  "onBrowseFolder" | "onDetachFolder" | "onLinkFolder"
> & {
  widgets?: GlanceWidget[];
  /** Which of the covers is the project's. */
  cover: number;
  layout: Appearance["control"]["layout"];
  renderHeader(content: GlanceHeaderContent): ReactNode;
  navigate?(tab: ProjectDashboardTab): void;
  showAgents?(): void;
  editing?: boolean;
  onStatistics?(): void;
  onOpenReport?(slug: string): void;
  onOpenTicket(id: string): void;
  threads?: OverviewDialProps["threads"];
} & Pick<OverviewDialProps, "onThread" | "onSection" | "onPage">;

const NO_TRACK_NAMES: ReadonlyMap<string, string> = new Map();

export function ProjectOverviewAtAGlance(props: Props) {
  const { projectId, detail, actions, actionsUnavailable } = props;
  const fleet = useOverviewFleet({ projectId, detail, sessions: props.sessions, onOpenSession: props.onOpenSession });
  const needs = useOverviewNeeds(props);
  useActionColumns(projectId);
  const [foldersOpen, setFoldersOpen] = useState(false);
  const projectActions = actionsUnavailable ? [] : actions.filter(t => t.egregoreProjectId === projectId);
  const tickets = countedActionItems(projectActions)
    .sort((a, b) => b.updatedAt - a.updatedAt);
  const current = tickets.filter(t => {
    const kind = knownActionItemKind(t);
    return kind === "active" || kind === "waiting" || kind === "review";
  });
  const closed = tickets.filter(t => knownActionItemKind(t) === "done");
  const included = tickets.filter(ticket => knownActionItemKind(ticket) !== "dropped");
  const partial = included.some(ticket => knownActionItemKind(ticket) === null);
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone.split("/").pop()?.replaceAll("_", " ");
  const stamp = new Date(needs.now);
  const queue = props.navigate && (() => props.navigate?.("action-board"));
  const content = {
    tiles: <OverviewTiles fleet={fleet} projectId={projectId} tickets={actions}
        ticketsUnavailable={actionsUnavailable} onOpenTicket={props.onOpenTicket} />,
    needs: <OverviewNeeds needs={needs} />,
    reports: props.onOpenReport && <ProjectReports projectId={projectId} open={props.onOpenReport} />,
    folders: <ProjectReposPanel
        workspaces={detail?.resources.filter(isWorkspaceResource) ?? null}
        onBrowse={props.onBrowseFolder}
        onDetach={props.onDetachFolder}
        onLinkPath={props.onLinkFolder}
        showEmptyLinkLabel
      />,
    metrics: <ProjectMetricsSection onStatistics={props.onStatistics} sessionCount={props.sessions?.length ?? null} />,
    work: <div className="lens-glance-work-group">
        <OverviewActiveWork projectId={projectId} tickets={actions} ticketsUnavailable={actionsUnavailable}
          trackNames={NO_TRACK_NAMES} onOpenTicket={props.onOpenTicket} now={needs.now} />
        <OverviewOutcomes projectId={projectId} tickets={actionsUnavailable ? [] : actions}
          decided={props.decisions.decided} onOpenTicket={props.onOpenTicket} />

      </div>,
    activity: <OverviewActivityFold projectId={projectId} onOpenDecision={props.onOpenDecision}
        onOpenThread={props.onOpenThread} />,
  };
  const header = props.renderHeader({
    working: Boolean(fleet.working),
    manager: <OverviewManagerAvatar fleet={fleet} projectName={detail?.project.name ?? "project"} />,
  });
  const agents = <LinkedAgents fleet={fleet} all={props.showAgents} />;
  const openActivity = (entry: ProjectActivityEntry) => {
    if (entry.target_kind === "decision") props.onOpenDecision?.(entry.target_ref ?? entry.target_id);
    else if (entry.target_kind === "thread") props.onOpenThread?.(entry.target_id);
    else {
      const ticket = tickets.find(t => t.id === entry.target_id || (entry.ticket_ref && entry.ticket_ref === t.ref));
      if (ticket) props.onOpenTicket(ticket.id);
      else queue?.();
    }
  };
  const activity = <RecentActivity projectId={projectId} actions={projectActions} open={openActivity} />;
  const deco = useThemeScopeProps()["data-pc-design"] === "deco";
  const phone = usePhoneLayout();
  const tracks = <OverviewTrackRows projectId={projectId} actions={actions} actionsUnavailable={actionsUnavailable}
    integrations={props.integrations} />;
  if (phone && !props.editing) return <PhoneProjectOverview projectId={projectId} needs={(needs.count > 0 || needs.receipts.length > 0) && <OverviewNeeds needs={needs} phone />}
    current={current} closed={closed} tickets={projectActions} unavailable={actionsUnavailable} fleet={fleet}
    onOpen={props.onOpenTicket} onPage={props.onPage} onTeam={props.showAgents} onChange={openActivity} />;
  if (deco && !phone && props.layout === "horizon" && !props.widgets) {
    return <div className="lens-glance pc-workspace">
      <OverviewDial projectId={projectId} cover={props.cover} tickets={tickets} current={current} closed={closed}
        total={partial || actionsUnavailable ? null : included.length} unavailable={actionsUnavailable}
        fleet={fleet} needs={needs} threads={props.threads ?? null} tracks={tracks} folders={content.folders}
        onOpen={props.onOpenTicket} onActivity={openActivity} onQueue={queue} onStatistics={props.onStatistics} onTeam={props.showAgents}
        onJobs={props.navigate && (() => props.navigate?.("jobs"))} onThreads={props.navigate && (() => props.navigate?.("threads"))}
        onThread={props.onThread} onSection={props.onSection} onPage={props.onPage} />
      {header}
    </div>;
  }
  if (deco && props.layout === "horizon" && !props.widgets) {
    return <div className="lens-glance pc-workspace">
      <DecoOverview projectId={projectId} name={detail?.project.name ?? "Project"}
        tickets={projectActions} unavailable={actionsUnavailable} current={current} closed={closed}
        total={partial || actionsUnavailable ? null : included.length} fleet={fleet}
        onOpen={props.onOpenTicket} onActivity={openActivity} onQueue={queue} onTeam={props.showAgents}
        onStatistics={props.onStatistics} now={needs.now}
        needs={(needs.count > 0 || needs.receipts.length > 0) && content.needs}
        folders={content.folders}
        tracks={tracks} />
      {header}
    </div>;
  }
  return <div className="lens-glance pc-workspace" data-horizon={props.layout === "horizon" || undefined}>
    {props.layout !== "horizon" ? <ControlLayouts layout={props.layout} projectId={projectId}
      name={detail?.project.name ?? "Project"} actions={actions} unavailable={actionsUnavailable}
      current={current} closed={closed} linked={fleet.sourceUnknown && !fleet.linked?.length ? undefined : fleet.linked?.length}
      decisions={"openTotal" in props.decisions.view ? props.decisions.view.openTotal : undefined}
      integrations={props.integrations} agents={agents} activity={activity} folders={detail?.resources.filter(isWorkspaceResource)}
      open={props.onOpenTicket} queue={queue} files={() => props.navigate?.("coding-files")} showAgents={props.showAgents} />
      : <ProjectHorizon projectId={projectId} name={detail?.project.name ?? "Project"}
      tickets={actions} unavailable={actionsUnavailable} onOpen={props.onOpenTicket} onQueue={queue}
      tracks={<section className="progress" aria-label="Tracks">
        <OverviewTrackRows dial projectId={projectId} actions={actions} actionsUnavailable={actionsUnavailable}
          integrations={props.integrations} />
      </section>}>
      <CurrentWork tickets={current} unavailable={actionsUnavailable} open={props.onOpenTicket} all={queue} />
      {activity}
      {agents}
    </ProjectHorizon>}
    {header}
    {props.widgets ? <div className="lens-glance-stack lens-glance-page" data-arranged>
      {props.widgets.map(({id, size}) => <div key={id} data-pc-width={size}>{content[id]}</div>)}
    </div> : <>
      {props.layout === "horizon" && <div className="pc-under">
        {!actionsUnavailable && <RecentlyClosed tickets={closed} open={props.onOpenTicket} />}
        <details onToggle={event => setFoldersOpen(event.currentTarget.open)}>
          <summary>Folders</summary>
          {(foldersOpen || (detail && !detail.resources.some(isWorkspaceResource))) && content.folders}
        </details>
      </div>}
      {(needs.count > 0 || needs.receipts.length > 0) && content.needs}
      <footer className="pc-project-details">
        <span>{detail?.project.name} · {stamp.toLocaleDateString("en-GB", {day: "numeric", month: "short", year: "numeric"})}
          {" · "}{timeOfDay(stamp)} {zone}</span>
        {!actionsUnavailable && !partial && <span>{closed.length} of {included.length} tickets closed overall.</span>}
      </footer>
    </>}
  </div>;
}
