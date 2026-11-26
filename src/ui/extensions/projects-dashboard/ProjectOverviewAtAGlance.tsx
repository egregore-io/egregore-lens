import type { ReactNode } from "react";
import { Ban, Eye, MessageSquareWarning, UserRound, type LucideIcon } from "lucide-react";
import { useActionColumns } from "@/ui/extensions/host";
import type { ProjectOverviewProps } from "./ProjectOverview";
import { OverviewActivity } from "./OverviewActivity";
import { OverviewNeeds, useOverviewNeeds } from "./OverviewNeeds";
import { OverviewManagerAvatar, OverviewRightColumn, useOverviewFleet } from "./OverviewRightColumn";
import { projectOverviewTicketCounts } from "./projectOverviewCounts";
import "./project-glance.css";

export type GlanceHeaderContent = { counts: ReactNode; manager: ReactNode; working: boolean };

type Props = Pick<ProjectOverviewProps,
  "projectId" | "detail" | "sessions" | "statusDigest" | "actions" | "actionsUnavailable" |
  "decisions" | "integrations" | "discussionThreads" | "onOpenSession" | "onOpenPlan" | "onOpenDecision" | "onOpenThread"
> & { renderHeader(content: GlanceHeaderContent): ReactNode };

function Count({ value, label, Icon, tone, partial = false }: {
  value: number | null; label: string; Icon: LucideIcon; tone?: string; partial?: boolean;
}) {
  const display = value === null || (partial && !value) ? "–" : String(value) + (partial ? "+" : "");
  const description = display === "–" ? `${label} unavailable` : `${display} ${label}`;
  return <span data-tone={value ? tone : undefined} title={description} aria-label={description}>
    <Icon size={15} aria-hidden="true" />{display}
  </span>;
}

export function ProjectOverviewAtAGlance(props: Props) {
  const { projectId, detail, actions, actionsUnavailable } = props;
  const fleet = useOverviewFleet({ projectId, detail, sessions: props.sessions, onOpenSession: props.onOpenSession });
  const needs = useOverviewNeeds(props);
  useActionColumns(projectId);
  const { blocked, review, partial } = projectOverviewTicketCounts(projectId, actions);
  const counts = <div className="lens-glance-counts" role="group" aria-label="Project counts">
    <Count value={fleet.working} partial={fleet.partial} label="agents working" Icon={UserRound} tone="working" />
    <Count value={needs.count} partial={needs.unknown} label="need your action" Icon={MessageSquareWarning} tone="needs" />
    <Count value={actionsUnavailable ? null : blocked} partial={partial} label="blocked" Icon={Ban} tone="blocked" />
    <Count value={actionsUnavailable ? null : review} partial={partial} label="in review" Icon={Eye} />
  </div>;
  return <div className="lens-glance">
    {props.renderHeader({
      counts, working: Boolean(fleet.working),
      manager: <OverviewManagerAvatar fleet={fleet} projectName={detail?.project.name ?? "project"} />,
    })}
    <div className="lens-glance-columns">
      <div className="lens-glance-stack">
        <OverviewNeeds needs={needs} />
        <OverviewActivity projectId={projectId} onOpenDecision={props.onOpenDecision} onOpenThread={props.onOpenThread} />
      </div>
      <div className="lens-glance-stack">
        <OverviewRightColumn projectId={projectId} fleet={fleet} actions={actions}
          actionsUnavailable={actionsUnavailable} integrations={props.integrations} statusDigest={props.statusDigest} onOpenPlan={props.onOpenPlan} />
      </div>
    </div>
  </div>;
}
