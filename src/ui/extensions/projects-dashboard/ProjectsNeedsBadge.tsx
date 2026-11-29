import { useMemo, useSyncExternalStore, type ReactNode } from "react";
import type { ProjectMeta, SessionMeta } from "@/ports";
import {
  listRegisteredProjectIntegrations,
  registeredExtensionsRevision,
  subscribeRegisteredExtensions,
  useAgentHealthAlerts,
  useWaitingAgentRequests,
} from "@/ui/extensions/host";
import { officialProjectIntegration } from "./projectDependencyState";
import { useProjectsHomeRail } from "./projectsHomeCounts";
import { usePublishWaitingRequestProjects } from "./projectWaitingRequests";
import { useProjectsHomeNow, useProjectsHomeProjection } from "./ProjectsHomeProjection";
import { useProjectActionItems } from "./useProjectActionItems";

type Props = {
  homePaneId: string | null;
  projects: readonly ProjectMeta[];
  sessions: readonly SessionMeta[] | null;
  children(count: number): ReactNode;
};

/** Follow the visible Center when present, otherwise project the same queue beside the icon. */
export function ProjectsNeedsBadge({ homePaneId, projects, sessions, children }: Props) {
  // Everything that needs the person: agent requests, health alerts, then the board.
  const requestCount = useWaitingAgentRequests().length + useAgentHealthAlerts().length;
  const { boardCount } = useProjectsHomeRail(homePaneId);
  if (homePaneId) return children(boardCount + requestCount);
  return <ProjectsNeedsBadgeReader projects={projects} sessions={sessions}>
    {(count) => children(count + requestCount)}
  </ProjectsNeedsBadgeReader>;
}

function ProjectsNeedsBadgeReader({ projects, sessions, children }: Omit<Props, "homePaneId">) {
  useSyncExternalStore(subscribeRegisteredExtensions, registeredExtensionsRevision, registeredExtensionsRevision);
  const source = officialProjectIntegration(listRegisteredProjectIntegrations(), "action-board")?.integration.actionItems;
  const { actions, actionsUnavailable, loadedActionSource } = useProjectActionItems(source);
  const active = useMemo(() => projects.filter((project) => project.status !== "archived"), [projects]);
  const now = useProjectsHomeNow();
  const { counts, readers, fleets } = useProjectsHomeProjection({
    projects: active,
    actions,
    actionsUnavailable: !source || actionsUnavailable || loadedActionSource !== source || source.readStatus?.()?.state === "stale",
    now,
    sessions,
  });
  usePublishWaitingRequestProjects(projects, fleets);
  const count = Object.values(counts).reduce((total, value) => total + value, 0);
  return <>{readers}{children(count)}</>;
}
