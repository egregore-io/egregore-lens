// Shared reader component that populates the per-visit ticket owner name cache
// from each project's linked targets so both Action Board and Projects surfaces
// resolve opaque agent ids without crossing the Projects -> Action Board seam.
import { useEffect } from "react";
import { useProjectLinkedTargets } from "@/ui/extensions/host";
import { publishTicketOwnerNames, useTicketOwnerDisplay } from "@/lib/ticketOwnerNamesCache";
import { linkedTicketOwners } from "@/lib/ticketOwnerDisplay";

export { useTicketOwnerDisplay };

function ProjectOwnerNames({ projectId }: { projectId: string }) {
  // Read only: names, never the delivery hook's relinks or roster.
  const { runtime, loading, targets } = useProjectLinkedTargets(projectId);
  const loaded = Boolean(runtime && !loading);
  useEffect(() => {
    if (loaded) publishTicketOwnerNames(projectId, linkedTicketOwners(targets ?? []));
  }, [loaded, projectId, targets]);
  return null;
}

/** Reads the linked agents' names of `projectIds` for the owners a view shows. */
export function TicketOwnerNamesSource({ projectIds }: { projectIds: readonly (string | null | undefined)[] }) {
  const unique = [...new Set(projectIds.filter((id): id is string => Boolean(id)))].sort();
  return <>{unique.map((projectId) => <ProjectOwnerNames key={projectId} projectId={projectId} />)}</>;
}
