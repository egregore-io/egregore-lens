import { createContext, useContext, useMemo, type ReactNode } from "react";
import * as registry from "@/stores/extensions/extensionHost";
import { useProjectFleetSeats } from "@/ui/extensions/projects-dashboard/projectFleetSeats";
import type { ReferenceScope, ReferenceScopeLink } from "./references";
import { useReferenceProjectLinks } from "./useProjectReferenceScope";

type StoredActor = { id?: string; label: string; namedByScript: boolean; createdAt: number };
export type FleetIdentity =
  | { author: StoredActor }
  | { name: string; links?: readonly ReferenceScopeLink[] };
type Lane = {
  open(): boolean;
  name: string;
  preview: { provider: string; scope: ReferenceScope } | null;
};
type ProjectLanes = { projectId: string; resolve(identity: FleetIdentity): Lane | undefined };
const FleetContext = createContext<ProjectLanes | null>(null);

/** Board rows and comment threads within one project surface share its Fleet subscription. */
export function ProjectFleetLanes({ projectId, children }: { projectId: string | null; children: ReactNode }) {
  const inherited = useContext(FleetContext);
  const ownedProjectId = projectId && inherited?.projectId !== projectId ? projectId : null;
  const links = useReferenceProjectLinks(ownedProjectId);
  const { members, open } = useProjectFleetSeats({ projectId: ownedProjectId, links }, registry);
  const ownedValue = useMemo<ProjectLanes | null>(() => {
    if (!ownedProjectId) return null;
    const activeProjectId = ownedProjectId;
    const linksById = new Map(links.map((link) => [link.id, link]));
    const candidates = members.flatMap((member) => {
      const link = linksById.get(member.linkId);
      if (!link || (link.provider_id != null && link.provider_id !== member.extensionId)
        || (link.integration_id != null && link.integration_id !== member.integrationId)) return [];
      return [{ link, member }];
    });
    function resolve(identity: FleetIdentity): Lane | undefined {
      const matches = candidates.filter(({ member, link }) => {
        if ("name" in identity) {
          // An explicitly narrowed scope (a stored recipient) can only
          // confirm one of its exact link tuples, even if a namesake is live.
          const allowed = identity.links;
          return member.label === identity.name && (allowed === undefined || allowed.some((row) =>
            row.kind === link.kind && row.source === link.source && row.targetId === link.target_id &&
            row.provider === (link.provider_id ?? null)));
        }
        const actor = identity.author;
        if (!actor.id) return false;
        return actor.namedByScript && actor.id === actor.label
          ? link.metadata?.label === actor.id || member.label === actor.id
          : link.target_id === actor.id;
      });
      // Count competing sources before testing connectivity. A disconnected
      // link still makes an unqualified actor identity ambiguous.
      if (matches.length !== 1) return;
      const [{ link, member }] = matches;
      if (!member.live || (member.state !== "online" && member.state !== "offline")) return;
      if ("author" in identity) {
        const actor = identity.author;
        if (!(link.created_at > 0 && link.created_at <= actor.createdAt)) return;
        if (actor.namedByScript && actor.id === actor.label &&
          (member.label !== actor.id || link.metadata?.label !== actor.id)) return;
      }
      return {
        name: member.label,
        // Only the stamped owner may provide rich data, and only for this
        // exact link. Trusted unstamped links stay entirely on the Fleet path.
        preview: link.provider_id ? { provider: link.provider_id, scope: { projectId: activeProjectId, links: [{
          kind: link.kind, source: link.source, targetId: link.target_id, provider: link.provider_id,
        }] } } : null,
        open() {
          const result = open(member);
          return Boolean(result && "status" in result);
        },
      };
    }
    return { projectId: activeProjectId, resolve };
  }, [ownedProjectId, links, members, open]);
  const value = !projectId ? null : inherited?.projectId === projectId ? inherited : ownedValue;
  return <FleetContext.Provider value={value}>{children}</FleetContext.Provider>;
}

export function useFleetLane(identity: FleetIdentity) {
  return useContext(FleetContext)?.resolve(identity);
}
