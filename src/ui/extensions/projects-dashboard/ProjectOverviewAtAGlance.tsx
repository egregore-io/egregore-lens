import type { ReactNode } from "react";
import { Ban, Eye, MessageSquareWarning, UserRound } from "lucide-react";
import { Cluster } from "@/ui/design/primitives";
import { ProjectCount } from "./ProjectIndicators";
import { useActionColumns } from "@/ui/extensions/host";
import type { ProjectOverviewProps } from "./ProjectOverview";
import { OverviewActivity } from "./OverviewActivity";
import { OverviewNeeds, useOverviewNeeds } from "./OverviewNeeds";
import { OverviewManagerAvatar, OverviewRightColumn, useOverviewFleet } from "./OverviewRightColumn";
import { projectOverviewTicketCounts } from "./projectOverviewCounts";
import { ProjectMetricsSection } from "./ProjectMetricsSection";
import "./project-glance.css";

export type GlanceHeaderContent = { counts: ReactNode; manager: ReactNode; working: boolean };

type Props = Pick<ProjectOverviewProps,
  "projectId" | "detail" | "detailWitness" | "sessions" | "statusDigest" | "actions" | "actionsUnavailable" |
  "decisions" | "integrations" | "discussionThreads" | "onOpenSession" | "onOpenPlan" | "onOpenDecision" | "onOpenThread"
> & { renderHeader(content: GlanceHeaderContent): ReactNode };

export function ProjectOverviewAtAGlance(props: Props) {
  const { projectId, detail, actions, actionsUnavailable } = props;
  const fleet = useOverviewFleet({ projectId, detail, sessions: props.sessions, onOpenSession: props.onOpenSession });
  const needs = useOverviewNeeds(props);
  useActionColumns(projectId);
  const { blocked, review, partial } = projectOverviewTicketCounts(projectId, actions);
  const counts = <Cluster className="lens-glance-counts" role="group" aria-label="Project counts">
    <ProjectCount value={fleet.working} partial={fleet.partial} label="agents working" Icon={UserRound} tone="working" />
    <ProjectCount value={needs.count} partial={needs.unknown} label="need your action" Icon={MessageSquareWarning} tone="needs" />
    <ProjectCount value={actionsUnavailable ? null : blocked} partial={partial} label="blocked" Icon={Ban} tone="blocked" />
    <ProjectCount value={actionsUnavailable ? null : review} partial={partial} label="in review" Icon={Eye} tone="review" />
  </Cluster>;
  return <div className="lens-glance">
    {props.renderHeader({
      counts, working: Boolean(fleet.working),
      manager: <OverviewManagerAvatar fleet={fleet} projectName={detail?.project.name ?? "project"} />,
    })}
    <div className="lens-glance-columns">
      <div className="lens-glance-stack">
        <OverviewNeeds needs={needs} />
        <ProjectMetricsSection sessionCount={props.sessions?.length ?? null} />
        <OverviewActivity projectId={projectId} onOpenDecision={props.onOpenDecision} onOpenThread={props.onOpenThread} />
      </div>
      <div className="lens-glance-stack">
        <OverviewRightColumn projectId={projectId} fleet={fleet} actions={actions}
          actionsUnavailable={actionsUnavailable} integrations={props.integrations} statusDigest={props.statusDigest} onOpenPlan={props.onOpenPlan} />
      </div>
    </div>
  </div>;
}
