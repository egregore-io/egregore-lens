import { useEffect, useMemo, useState } from "react";
import type { ProjectFleetCompaction } from "@/ports";
import { useLensRuntime } from "@/runtime";
import type { ProjectManagerState, ProjectRuntimeLink } from "@/runtime/types/projects";
import {
  dedupeMachineSubagents,
  type RunningSubagentItem,
  type SubagentParentSource,
} from "@/ui/extensions/host";
import { getCachedProjectManagerSafe, readProjectManagerCachedSafe } from "./projectReadCacheAccess";
import { ProjectManagerAvatar } from "./ProjectIndicators";
import { useProjectLinkedFleetAndLinks } from "./useProjectLinkedFleet";

/** A designation only identifies today's agent when every part of its link still matches. */
export function useProjectsHomeFleet(projectId: string, showManager = true) {
  const runtime = useLensRuntime();
  const { detail, links, members, open, loaded, failed, isCurrent, refreshLinks, hasFleetProvider } = useProjectLinkedFleetAndLinks(projectId);
  const [designation, setDesignation] = useState<{
    links: readonly ProjectRuntimeLink[];
    isCurrent(): boolean;
    state: ProjectManagerState;
  } | null>(() => {
    if (!showManager || !loaded || !links.length) return null;
    const cached = getCachedProjectManagerSafe(runtime.projects, projectId);
    return cached ? { links, isCurrent, state: cached } : null;
  });
  useEffect(() => {
    let current = true;
    if (showManager && loaded && links.length) {
      readProjectManagerCachedSafe(runtime.projects, projectId).then(
        state => {
          if (current && isCurrent()) {
            setDesignation((previous) => {
              if (
                previous &&
                previous.links === links &&
                previous.isCurrent === isCurrent &&
                previous.state.project_id === state?.project_id &&
                previous.state.status === state?.status &&
                previous.state.revision === state?.revision &&
                previous.state.link?.link_row_id === state?.link?.link_row_id
              ) {
                return previous;
              }
              return { links, isCurrent, state };
            });
          }
        },
        () => { if (current) setDesignation(null); },
      );
    }
    return () => { current = false; };
  }, [isCurrent, links, loaded, projectId, runtime, showManager]);

  return useMemo(() => {
    const state = loaded && designation?.links === links && designation.isCurrent === isCurrent ? designation.state : null;
    const ref = state?.project_id === projectId && state.status === "set" ? state.link : null;
    const link = ref && links.find(row =>
      row.project_id === projectId && row.id === ref.link_row_id &&
      row.kind === ref.kind && row.source === ref.source && row.target_id === ref.target_id,
    );
    const manager = members.find(member => member.linkId === link?.id) ?? null;
    const unknown = !loaded || (links.length > 0 && !hasFleetProvider) || members.some(member => member.state === "unavailable" || member.state === "unresolved");
    const confirmed = loaded ? members.filter(member => member.state === "online" && member.activity === "working").length : 0;
    const working = unknown && !confirmed ? null : confirmed;
    return { ...(detail && { detail }), members, links, open, manager, working, refreshLinks, loaded, ...(failed ? { failed: true } : {}), isCurrent };
  }, [detail, designation, failed, hasFleetProvider, isCurrent, links, loaded, members, open, projectId, refreshLinks]);
}

export type ProjectsHomeFleet = ReturnType<typeof useProjectsHomeFleet>;

export function machineSubagentsFromFleets(
  fleets: Iterable<Pick<ProjectsHomeFleet, "members" | "links">>,
): RunningSubagentItem[] {
  const sources: SubagentParentSource[] = [];
  for (const fleet of fleets) {
    const linksById = new Map(fleet.links.map((link) => [link.id, link]));
    for (const member of fleet.members) {
      if (!member.live || member.state !== "online" || !member.subagents?.length) {
        continue;
      }
      const link = linksById.get(member.linkId);
      sources.push({
        agentId: member.agentId ?? link?.target_id ?? null,
        sessionId: member.sessionId ?? null,
        parentAgent: member.label,
        subagents: member.subagents,
      });
    }
  }
  return dedupeMachineSubagents(sources);
}

export function fleetCompactingTooltip(compacting: ProjectFleetCompaction): string {
  const base = compacting.trigger
    ? `Compacting context · ${compacting.trigger}`
    : "Compacting context";
  return compacting.waitingCount && compacting.waitingCount > 0
    ? `${base} · ${compacting.waitingCount} waiting`
    : base;
}

export function ProjectsFleetCompactingBadge({
  compacting,
}: {
  compacting: ProjectFleetCompaction;
}) {
  return (
    <span
      className="lens-projects-compacting"
      data-testid="projects-fleet-compacting"
      title={fleetCompactingTooltip(compacting)}
    >
      <span className="lens-projects-compacting-spin" aria-hidden="true" />
      <span>Compacting</span>
    </span>
  );
}

export function ProjectsHomeManagerAvatar({ fleet, projectName, compact = false }: {
  fleet: ProjectsHomeFleet;
  projectName: string;
  compact?: boolean;
}) {
  const manager = fleet.manager;
  if (!manager) return null;
  const available = manager.openable && (manager.state === "online" || manager.state === "offline");
  return <ProjectManagerAvatar name={manager.label} projectName={projectName} compact={compact}
    unavailableTitle={`${manager.label} · ${manager.statusLabel}`}
    onOpen={available ? event => { event.stopPropagation(); fleet.open(manager); } : undefined} />;
}
