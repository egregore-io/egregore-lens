// Shared reader component that populates the per-visit ticket owner name cache
// from each project's linked targets and project people so both Action Board and
// Projects surfaces resolve opaque agent and person ids cleanly.
import { useEffect } from "react";
import { LENS_ACTION_ITEMS_REFRESH_EVENT } from "@/lib/protocol";
import { currentActionItemsDoor, useProjectLinkedTargets } from "@/ui/extensions/host";
import { publishProjectPeopleNames, publishTicketOwnerNames, useTicketOwnerDisplay } from "@/lib/ticketOwnerNamesCache";
import { linkedTicketOwners, type TicketOwnerChoice } from "@/lib/ticketOwnerDisplay";

export { useTicketOwnerDisplay };

function ProjectOwnerNames({ projectId }: { projectId: string }) {
  // Read only: names, never the delivery hook's relinks or roster.
  const { runtime, loading, targets } = useProjectLinkedTargets(projectId);
  const loaded = Boolean(runtime && !loading);
  useEffect(() => {
    if (loaded) publishTicketOwnerNames(projectId, linkedTicketOwners(targets ?? []));
  }, [loaded, projectId, targets]);

  useEffect(() => {
    let live = true;
    const loadPeople = () => {
      let door: ReturnType<typeof currentActionItemsDoor> | undefined;
      try {
        door = currentActionItemsDoor();
      } catch {
        return;
      }
      if (!door?.jiraListPeople) return;
      void Promise.resolve(door.jiraListPeople({ projectId }))
        .then((res) => {
          if (!live || !res?.ok || !Array.isArray(res.people)) return;
          const choices: TicketOwnerChoice[] = res.people
            .filter((p) => p && typeof p.personId === "string" && typeof p.name === "string" && p.personId && p.name)
            .map((p) => ({
              id: p.personId,
              label: p.name,
              kind: "person" as const,
              jiraLinked: Boolean(p.jiraLinked),
              ...(p.jiraAvatarUrl ? { avatarUrl: p.jiraAvatarUrl } : {}),
            }));
          publishProjectPeopleNames(projectId, choices);
        })
        .catch(() => {});
    };
    loadPeople();
    const onRefresh = (event: Event) => {
      const detail = (event as CustomEvent).detail as Record<string, unknown> | null | undefined;
      if (!detail || detail.kind === "jira" || detail.jira === true) loadPeople();
    };
    window.addEventListener(LENS_ACTION_ITEMS_REFRESH_EVENT, onRefresh);
    return () => {
      live = false;
      window.removeEventListener(LENS_ACTION_ITEMS_REFRESH_EVENT, onRefresh);
    };
  }, [projectId]);

  return null;
}

/** Reads the linked agents' and project people's names of `projectIds` for the owners a view shows. */
export function TicketOwnerNamesSource({ projectIds }: { projectIds: readonly (string | null | undefined)[] }) {
  const unique = [...new Set(projectIds.filter((id): id is string => Boolean(id)))].sort();
  return <>{unique.map((projectId) => <ProjectOwnerNames key={projectId} projectId={projectId} />)}</>;
}
