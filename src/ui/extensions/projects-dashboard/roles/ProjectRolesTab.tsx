import { useMemo } from "react";
import { useRoleAgentDriver } from "@/ui/extensions/host";
import type { ProjectRuntimeLink } from "@/runtime/types/projects";
import { useProjectLinkedFleetAndLinks } from "../useProjectLinkedFleet";
import type { ProjectFleetLinkMember } from "../projectFleet";
import { RolesView } from "./RolesView";
import type { RolesAgent } from "./RolesAgents";

/**
 * The agents of one project that can hold a role: its linked agents, each
 * pinned to its project link's exact target id and Gateway (the link's
 * source). A link with no source is listed but cannot be switched.
 */
export function rolesAgentsFromFleet(
  members: readonly ProjectFleetLinkMember[],
  links: readonly ProjectRuntimeLink[],
): RolesAgent[] {
  const byId = new Map(links.map((link) => [link.id, link]));
  const seen = new Set<string>();
  const out: RolesAgent[] = [];
  for (const member of members) {
    const link = byId.get(member.linkId);
    const agentId = (link?.target_id ?? member.agentId)?.trim();
    if (!agentId || seen.has(agentId)) continue;
    seen.add(agentId);
    out.push({
      agentId,
      name: member.label,
      gatewayUrl: link?.source?.trim() || null,
      jobRole: member.jobRole?.trim() || null,
      activity: member.activity ?? null,
      online: member.state === "online",
      harness: member.detail,
      ...(member.detailMark ? { harnessMark: member.detailMark } : {}),
      sessionId: member.sessionId ?? null,
      ...(member.avatar ? { avatar: member.avatar } : {}),
    });
  }
  return out;
}

/**
 * The Control Center's Roles tab (T-646). Mount it in the project page's tab
 * panel with the project it shows.
 */
export function ProjectRolesTab({ projectId, projectName }: { projectId: string; projectName?: string }) {
  const fleet = useProjectLinkedFleetAndLinks(projectId);
  const driver = useRoleAgentDriver();
  const agents = useMemo(() => rolesAgentsFromFleet(fleet.members, fleet.links), [fleet.members, fleet.links]);
  return <RolesView projectId={projectId} projectName={projectName ?? "this project"} agents={agents} driver={driver} />;
}
