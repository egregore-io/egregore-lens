// T-981 r2.1: the names a board view shows for task owners. The Owner picker stores a linked
// agent by its exact target id; every view that shows an owner reads it through the one
// resolver, `ticketOwnerDisplay`, with each project's linked agents (`linkedTicketOwners`, the
// picker's own list). A view mounts `TicketOwnerNamesSource` for the projects it shows; the
// names are kept per runtime visit and project, so views of the same project share them.
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { lensRuntimeVisit } from "@/runtime";
import { useProjectLinkedTargets } from "@/ui/extensions/host";
import { linkedTicketOwners, ticketOwnerDisplay, type TicketOwnerChoice, type TicketOwnerDisplay } from "./actionBoardModel";

const names = new Map<string, readonly TicketOwnerChoice[]>();
const listeners = new Set<() => void>();
let revision = 0;

function keyOf(projectId: string): string {
  return `${lensRuntimeVisit()}\u0000${projectId}`;
}

function publish(projectId: string, owners: readonly TicketOwnerChoice[]): void {
  const key = keyOf(projectId);
  const before = names.get(key);
  if (before && JSON.stringify(before) === JSON.stringify(owners)) return;
  names.set(key, owners);
  revision += 1;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function ProjectOwnerNames({ projectId }: { projectId: string }) {
  // Read only (prism's note, T-981 r3): names, never the delivery hook's relinks or roster.
  const { runtime, loading, targets } = useProjectLinkedTargets(projectId);
  const loaded = Boolean(runtime && !loading);
  useEffect(() => {
    if (loaded) publish(projectId, linkedTicketOwners(targets ?? []));
  }, [loaded, projectId, targets]);
  return null;
}

/** Reads the linked agents' names of `projectIds` for the owners a view shows. */
export function TicketOwnerNamesSource({ projectIds }: { projectIds: readonly (string | null | undefined)[] }) {
  const unique = [...new Set(projectIds.filter((id): id is string => Boolean(id)))].sort();
  return <>{unique.map((projectId) => <ProjectOwnerNames key={projectId} projectId={projectId} />)}</>;
}

/** How an owner reads in a project: `(projectId, assignee id) → name, hover text, unknown`. */
export function useTicketOwnerDisplay(): (projectId: string | null | undefined, id: string) => TicketOwnerDisplay {
  const seen = useSyncExternalStore(subscribe, () => revision, () => revision);
  return useMemo(
    () => (projectId, id) => ticketOwnerDisplay(projectId ? names.get(keyOf(projectId)) ?? null : [], id),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [seen],
  );
}
