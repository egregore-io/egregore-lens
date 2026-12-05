import type { ReactNode } from "react";
import { useActionColumns } from "@/ui/extensions/host";
import type { ProjectOverviewProps } from "./ProjectOverview";
import { OverviewNeeds, useOverviewNeeds } from "./OverviewNeeds";
import { OverviewManagerAvatar, OverviewTrackRows, useOverviewFleet } from "./OverviewRightColumn";
import { OverviewActiveWork, OverviewActivityFold, OverviewTiles } from "./OverviewGlance";
import { ProjectMetricsSection } from "./ProjectMetricsSection";
import { isWorkspaceResource, ProjectReposPanel } from "./projectWorkspaces";
import "./project-glance.css";

export type GlanceHeaderContent = { manager: ReactNode; working: boolean };

type Props = Pick<ProjectOverviewProps,
  "projectId" | "detail" | "detailWitness" | "sessions" | "statusDigest" | "actions" | "actionsUnavailable" |
  "decisions" | "integrations" | "discussionThreads" | "onOpenSession" | "onOpenPlan" | "onOpenDecision" | "onOpenThread" |
  "onBrowseFolder" | "onDetachFolder" | "onLinkFolder"
> & {
  renderHeader(content: GlanceHeaderContent): ReactNode;
  onOpenTicket(id: string): void;
};

const NO_TRACK_NAMES: ReadonlyMap<string, string> = new Map();

/**
 * Overview at a glance, in v27's order (C-011, Pliny 2 Dec): the hero, four
 * tiles (Working now folds into Active agents), Needs you, Folders, Metrics (folded),
 * Active work & tracks, and Activity last (folded, remembered per project).
 * Trackers (plans) live on the Nerve Center tab home.
 */
export function ProjectOverviewAtAGlance(props: Props) {
  const { projectId, detail, actions, actionsUnavailable } = props;
  const fleet = useOverviewFleet({ projectId, detail, sessions: props.sessions, onOpenSession: props.onOpenSession });
  const needs = useOverviewNeeds(props);
  useActionColumns(projectId);
  return <div className="lens-glance">
    {props.renderHeader({
      working: Boolean(fleet.working),
      manager: <OverviewManagerAvatar fleet={fleet} projectName={detail?.project.name ?? "project"} />,
    })}
    <div className="lens-glance-stack lens-glance-page">
      <OverviewTiles fleet={fleet} projectId={projectId} tickets={actions}
        ticketsUnavailable={actionsUnavailable} onOpenTicket={props.onOpenTicket} />
      <OverviewNeeds needs={needs} />
      <ProjectReposPanel
        workspaces={detail?.resources.filter(isWorkspaceResource) ?? null}
        onBrowse={props.onBrowseFolder}
        onDetach={props.onDetachFolder}
        onLinkPath={props.onLinkFolder}
        showEmptyLinkLabel
      />
      <ProjectMetricsSection sessionCount={props.sessions?.length ?? null} />
      <div className="lens-glance-work-group">
        <OverviewActiveWork projectId={projectId} tickets={actions} ticketsUnavailable={actionsUnavailable}
          trackNames={NO_TRACK_NAMES} onOpenTicket={props.onOpenTicket} />
        <section className="lens-glance-tracks" aria-label="Tracks">
          <OverviewTrackRows projectId={projectId} actions={actions} actionsUnavailable={actionsUnavailable}
            integrations={props.integrations} />
        </section>
      </div>
      <OverviewActivityFold projectId={projectId} onOpenDecision={props.onOpenDecision}
        onOpenThread={props.onOpenThread} />
    </div>
  </div>;
}
