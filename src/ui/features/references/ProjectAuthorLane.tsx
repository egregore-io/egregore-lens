import { createContext, useContext, useMemo, type ReactElement, type ReactNode } from "react";
import * as registry from "@/stores/extensions/extensionHost";
import { useProjectFleetSeats } from "@/ui/extensions/projects-dashboard/projectFleetSeats";
import { AgentLaneOpened } from "./ReferenceScope";
import { ReferencePeek } from "./chips/ReferencePeek";
import { useReferenceProjectLinks } from "./useProjectReferenceScope";

export type StoredActor = { id?: string; label: string; namedByScript: boolean; createdAt: number };
type AuthorLane = (actor: StoredActor) => (() => boolean) | undefined;
const LaneContext = createContext<AuthorLane>(() => undefined);

/** Read trusted project links through the same official Fleet seat as the project rail. */
export function ProjectAuthorLanes({ projectId, children }: { projectId: string | null; children: ReactNode }) {
  const links = useReferenceProjectLinks(projectId);
  const fleet = useProjectFleetSeats({ projectId, links }, registry);
  const resolve = useMemo<AuthorLane>(() => {
    const linksById = new Map(links.map((link) => [link.id, link]));
    const candidates = fleet.members.flatMap((member) => {
      const link = linksById.get(member.linkId);
      if (!link || (link.provider_id != null && link.provider_id !== member.extensionId)
        || (link.integration_id != null && link.integration_id !== member.integrationId)) return [];
      return [{ link, member }];
    });
    return (actor) => {
      if (!actor.id) return;
      // An author ID has no source. Two links may share it, even when only
      // one source is currently connected. A local script stored a speaker name.
      const scriptName = actor.namedByScript && actor.id === actor.label;
      const matches = candidates.filter(({ link, member }) => scriptName
        ? link.metadata?.label === actor.id || member.label === actor.id
        : link.target_id === actor.id);
      if (matches.length !== 1) return;
      const [{ link, member }] = matches;
      if (!member.live || (member.state !== "online" && member.state !== "offline")) return;
      if (!(link.created_at > 0 && link.created_at <= actor.createdAt)) return;
      if (scriptName && (member.label !== actor.id || link.metadata?.label !== actor.id)) return;
      return () => {
        const result = fleet.open(member);
        return Boolean(result && "status" in result);
      };
    };
  }, [links, fleet.members, fleet.open]);
  return <LaneContext.Provider value={resolve}>{children}</LaneContext.Provider>;
}

export function StoredAuthorPeek({ actor, openOnClick, children }: {
  actor: StoredActor; openOnClick: boolean; children: ReactElement;
}) {
  const laneOpened = useContext(AgentLaneOpened);
  const lane = useContext(LaneContext)(actor);
  const open = lane ? () => { if (lane()) laneOpened?.(); } : undefined;
  return (
    <ReferencePeek target={{ kind: "person", name: actor.label, role: "Wrote this comment" }}
      actions={open ? { label: "Open chat", open } : {}} label={`${actor.label} preview`}>
      {open && openOnClick
        ? <button type="button" className="lens-agent-lane-trigger" aria-label={`Open ${actor.label}’s lane`}
            onClick={(event) => { event.preventDefault(); event.stopPropagation(); open(); }}>{children}</button>
        : children}
    </ReferencePeek>
  );
}
