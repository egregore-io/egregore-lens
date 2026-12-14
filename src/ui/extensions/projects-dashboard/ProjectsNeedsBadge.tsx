import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore, type ReactNode } from "react";
import type { ProjectMeta, SessionMeta } from "@/ports";
import type { ProjectActionItemsSource } from "@/ports/extensions/ProjectIntegrationPort";
import {
  listRegisteredProjectIntegrations,
  registeredExtensionsRevision,
  subscribeRegisteredExtensions,
  useAgentHealthAlerts,
  useWaitingAgentRequests,
} from "@/ui/extensions/host";
import { officialProjectIntegration } from "./projectDependencyState";
import { useProjectsHomeRail } from "./projectsHomeCounts";
import {
  usePublishWaitingRequestProjects,
  type InventoryWitness,
} from "./projectWaitingRequests";
import { useProjectsHomeNow, useProjectsHomeProjection } from "./ProjectsHomeProjection";
import { useProjectActionItems } from "./useProjectActionItems";

type Props = {
  homePaneId: string | null;
  projects: readonly ProjectMeta[];
  projectsInventoryWitness?: InventoryWitness;
  sessions: readonly SessionMeta[] | null;
  children(count: number): ReactNode;
};

type RetainedBoardCount = {
  source: ProjectActionItemsSource;
  boardCount: number;
};

/** Follow the visible Center when present, otherwise project the same queue beside the icon. */
export function ProjectsNeedsBadge({
  homePaneId,
  projects,
  projectsInventoryWitness,
  sessions,
  children,
}: Props) {
  useSyncExternalStore(subscribeRegisteredExtensions, registeredExtensionsRevision, registeredExtensionsRevision);
  const source = officialProjectIntegration(listRegisteredProjectIntegrations(), "action-board")?.integration.actionItems;
  // Everything that needs the person: agent requests, health alerts, then the board.
  const requestCount = useWaitingAgentRequests().length + useAgentHealthAlerts().length;
  const rail = useProjectsHomeRail(homePaneId);
  const retainedRef = useRef<RetainedBoardCount | null>(null);
  const onBoardKnown = useCallback((next: RetainedBoardCount | null) => { retainedRef.current = next; }, []);
  const stale = !source || source.readStatus?.()?.state === "stale";
  const railMatchesSource = rail.boardKnown && rail.source === (source ?? null);
  if (stale) {
    retainedRef.current = null;
  } else if (homePaneId && railMatchesSource) {
    retainedRef.current = { source, boardCount: rail.boardCount };
  } else if (retainedRef.current && retainedRef.current.source !== source) {
    retainedRef.current = null;
  }
  const openBoardCount = railMatchesSource
    ? rail.boardCount
    : !stale && source && retainedRef.current?.source === source
      ? retainedRef.current.boardCount
      : 0;
  if (homePaneId) return children(openBoardCount + requestCount);
  return <ProjectsNeedsBadgeReader
    projects={projects}
    projectsInventoryWitness={projectsInventoryWitness}
    sessions={sessions}
    source={source}
    retained={retainedRef.current}
    onBoardKnown={onBoardKnown}
  >
    {(count) => children(count + requestCount)}
  </ProjectsNeedsBadgeReader>;
}

function ProjectsNeedsBadgeReader({
  projects,
  projectsInventoryWitness,
  sessions,
  source,
  retained,
  onBoardKnown,
  children,
}: Omit<Props, "homePaneId"> & {
  source: ProjectActionItemsSource | undefined;
  retained: RetainedBoardCount | null;
  onBoardKnown(next: RetainedBoardCount | null): void;
}) {
  const { actions, actionsUnavailable, loadedActionSource } = useProjectActionItems(source);
  const active = useMemo(() => projects.filter((project) => project.status !== "archived"), [projects]);
  const now = useProjectsHomeNow();
  const boardStaleOrFailed = !source || actionsUnavailable || source.readStatus?.()?.state === "stale";
  const { counts, readers, fleets, projections } = useProjectsHomeProjection({
    projects: active,
    showCards: false,
    actions,
    actionsUnavailable: boardStaleOrFailed || loadedActionSource !== source,
    now,
    sessions,
  });
  usePublishWaitingRequestProjects(projects, fleets, projectsInventoryWitness);
  const liveCount = Object.values(counts).reduce((total, value) => total + value, 0);
  const settled = !boardStaleOrFailed
    && loadedActionSource === source
    && projections.length >= active.length
    && !projections.some((projection) => projection.partial);
  useEffect(() => {
    if (boardStaleOrFailed) onBoardKnown(null);
    else if (settled) onBoardKnown({ source, boardCount: liveCount });
  }, [boardStaleOrFailed, liveCount, onBoardKnown, settled, source]);
  const displayCount = !boardStaleOrFailed && !settled && retained?.source === source
    ? retained.boardCount
    : liveCount;
  return <>{readers}{children(displayCount)}</>;
}
