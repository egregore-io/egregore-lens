import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore, type ReactNode } from "react";
import type { ProjectMeta, SessionMeta } from "@/ports";
import type { ProjectActionItemsSource } from "@/ports/extensions/ProjectIntegrationPort";
import { useLensRuntimeOptional } from "@/runtime";
import {
  listRegisteredProjectIntegrations,
  projectActionables,
  registeredExtensionsRevision,
  subscribeRegisteredExtensions,
  useAgentHealthAlerts,
  useWaitingAgentRequests,
} from "@/ui/extensions/host";
import { officialProjectIntegration } from "./projectDependencyState";
import { useLensDesign } from "./projectDesign";
import { healthMatters, useProjectsHomeRail } from "./projectsHomeCounts";
import {
  usePublishWaitingRequestProjects,
  type InventoryWitness,
} from "./projectWaitingRequests";
import { UNSCOPED } from "./ProjectsHomeProjection";
import { usePendingProjectsHomeKeys } from "./ProjectsHomeNeedsModel";
import { decidedOnBoard } from "./needsYouRequest";
import { useNeedsYouQueue } from "./useNeedsYouQueue";
import { useProjectActionItems } from "./useProjectActionItems";
import { useProjectsNeedsBadgeCount } from "./useProjectsNeedsBadgeCount";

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

const EMPTY_FLEETS = new Map();

/**
 * Follow the visible Projects Center when open; otherwise subscribe to the
 * single backend-pushed badge count with zero per-project reader fan-out
 * and zero polling.
 */
export function ProjectsNeedsBadge({
  homePaneId,
  projects,
  projectsInventoryWitness,
  children,
}: Props) {
  useSyncExternalStore(subscribeRegisteredExtensions, registeredExtensionsRevision, registeredExtensionsRevision);
  const source = officialProjectIntegration(listRegisteredProjectIntegrations(), "action-board")?.integration.actionItems;
  // Everything that needs the person: agent requests, what they asked for outside the board, health alerts, then the board.
  const asked = useNeedsYouQueue().items.filter((item) => !decidedOnBoard(item)).length;
  const requestCount = useWaitingAgentRequests().length + asked + healthMatters(useAgentHealthAlerts(), useLensDesign());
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
  return (
    <ProjectsNeedsBadgeClosed
      projects={projects}
      projectsInventoryWitness={projectsInventoryWitness}
      source={source}
      retained={retainedRef.current}
      onBoardKnown={onBoardKnown}
    >
      {(count) => children(count + requestCount)}
    </ProjectsNeedsBadgeClosed>
  );
}

function ProjectsNeedsBadgeClosed({
  projects,
  projectsInventoryWitness,
  source,
  retained,
  onBoardKnown,
  children,
}: Omit<Props, "homePaneId" | "sessions"> & {
  source: ProjectActionItemsSource | undefined;
  retained: RetainedBoardCount | null;
  onBoardKnown(next: RetainedBoardCount | null): void;
}) {
  const runtime = useLensRuntimeOptional();
  const hasPushedDoor = Boolean(
    source?.pushedNeedsBadge && runtime?.actionItems?.getNeedsBadgeCount,
  );
  // Lend already-loaded project metadata to waiting-request toasts without mounting any ProjectReader.
  usePublishWaitingRequestProjects(projects, EMPTY_FLEETS, projectsInventoryWitness);

  if (hasPushedDoor && source) {
    return (
      <PushedProjectsNeedsBadge
        source={source}
        retained={retained}
        onBoardKnown={onBoardKnown}
      >
        {children}
      </PushedProjectsNeedsBadge>
    );
  }
  return (
    <LocalSourceProjectsNeedsBadge
      projects={projects}
      source={source}
      retained={retained}
      onBoardKnown={onBoardKnown}
    >
      {children}
    </LocalSourceProjectsNeedsBadge>
  );
}

function PushedProjectsNeedsBadge({
  source,
  retained,
  onBoardKnown,
  children,
}: {
  source: ProjectActionItemsSource;
  retained: RetainedBoardCount | null;
  onBoardKnown(next: RetainedBoardCount | null): void;
  children(count: number): ReactNode;
}) {
  const stale = source.readStatus?.()?.state === "stale";
  const badge = useProjectsNeedsBadgeCount(!stale);
  const settled = !stale && badge.state === "ready";
  const failed = stale || badge.state === "failed";

  useEffect(() => {
    if (failed) onBoardKnown(null);
    else if (settled) onBoardKnown({ source, boardCount: badge.count });
  }, [badge.count, failed, onBoardKnown, settled, source]);

  const displayCount = failed
    ? 0
    : !settled && retained?.source === source
      ? retained.boardCount
      : badge.count;
  return <>{children(displayCount)}</>;
}

/**
 * Fallback for custom in-memory `ProjectActionItemsSource` mocks (e.g., unit tests
 * that replace `integration.actionItems` without a backend pushed badge door).
 * Never mounts `useProjectsHomeProjection` or per-project readers.
 */
function LocalSourceProjectsNeedsBadge({
  projects,
  source,
  retained,
  onBoardKnown,
  children,
}: {
  projects: readonly ProjectMeta[];
  source: ProjectActionItemsSource | undefined;
  retained: RetainedBoardCount | null;
  onBoardKnown(next: RetainedBoardCount | null): void;
  children(count: number): ReactNode;
}) {
  const { actions, actionsUnavailable, loadedActionSource } = useProjectActionItems(source);
  const activeProjectIds = useMemo(
    () => new Set(projects.filter((project) => project.status !== "archived").map((project) => project.id)),
    [projects],
  );
  const pendingKeys = usePendingProjectsHomeKeys();
  const boardStaleOrFailed = !source || actionsUnavailable || source.readStatus?.()?.state === "stale";
  const settled = !boardStaleOrFailed && loadedActionSource === source;

  const liveCount = useMemo(() => {
    if (boardStaleOrFailed || loadedActionSource !== source) return 0;
    const now = Date.now();
    const scopes = new Set<string>([UNSCOPED.id, ...activeProjectIds]);
    let total = 0;
    for (const scope of scopes) {
      const items = projectActionables({
        projectId: scope,
        now,
        tickets: actions,
        decisions: [],
        discussions: [],
      });
      for (const item of items) {
        if (!pendingKeys.has(`${scope}/${item.key}`)) total += 1;
      }
    }
    return total;
  }, [actions, activeProjectIds, boardStaleOrFailed, loadedActionSource, pendingKeys, source]);

  useEffect(() => {
    if (boardStaleOrFailed) onBoardKnown(null);
    else if (settled) onBoardKnown({ source, boardCount: liveCount });
  }, [boardStaleOrFailed, liveCount, onBoardKnown, settled, source]);

  const displayCount = !boardStaleOrFailed && !settled && retained?.source === source
    ? retained.boardCount
    : liveCount;
  return <>{children(displayCount)}</>;
}
