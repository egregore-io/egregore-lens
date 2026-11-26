import { useEffect, useMemo, useState } from "react";
import { useLensRuntime } from "@/runtime";
import type { ProjectManagerState, ProjectRuntimeLink } from "@/runtime/types/projects";
import { Identicon } from "@/ui/design/primitives/display/Identicon";
import { useProjectLinkedFleetAndLinks } from "./useProjectLinkedFleet";
import "./ProjectsHomeFleet.css";

/** A designation only identifies today's agent when every part of its link still matches. */
export function useProjectsHomeFleet(projectId: string) {
  const runtime = useLensRuntime();
  const { links, members, open, loaded, isCurrent, refreshLinks, hasFleetProvider } = useProjectLinkedFleetAndLinks(projectId);
  const [designation, setDesignation] = useState<{
    links: readonly ProjectRuntimeLink[];
    isCurrent(): boolean;
    state: ProjectManagerState;
  } | null>(null);
  useEffect(() => {
    let current = true;
    if (loaded) {
      runtime.projects.getManager(projectId).then(
        state => {
          if (current && isCurrent()) setDesignation({ links, isCurrent, state });
        },
        () => { if (current) setDesignation(null); },
      );
    }
    return () => { current = false; };
  }, [isCurrent, links, loaded, projectId, runtime]);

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
    return { members, links, open, manager, working, refreshLinks, loaded, isCurrent };
  }, [designation, hasFleetProvider, isCurrent, links, loaded, members, open, projectId, refreshLinks]);
}

export type ProjectsHomeFleet = ReturnType<typeof useProjectsHomeFleet>;

export function ProjectsHomeManagerAvatar({ fleet, projectName, compact = false }: {
  fleet: ProjectsHomeFleet;
  projectName: string;
  compact?: boolean;
}) {
  const manager = fleet.manager;
  if (!manager) return null;
  const available = manager.openable && (manager.state === "online" || manager.state === "offline");
  const label = `Chat with ${manager.label}, project manager of ${projectName}`;
  return (
    <button
      type="button"
      className="lens-projects-home-pm"
      data-compact={compact}
      disabled={!available}
      title={available ? label : `${manager.label} · ${manager.statusLabel}`}
      aria-label={label}
      onClick={event => { event.stopPropagation(); fleet.open(manager); }}
    >
      <Identicon seed={manager.label} />
      {!compact && <small aria-hidden="true">PM</small>}
    </button>
  );
}
