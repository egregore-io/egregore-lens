import { useMemo } from "react";
import {
  resolveEffectiveProjectMemberRole,
  useProjectRoles,
  useRoleAgentDriver,
  type ProjectRolesState,
} from "@/ui/extensions/host";
import type { ProjectRuntimeLink } from "@/runtime/types/projects";
import { useProjectLinkedFleetAndLinks } from "../useProjectLinkedFleet";
import type { ProjectFleetLinkMember } from "../projectFleet";
import { RolesView } from "./RolesView";
import type { RolesAgent } from "./RolesAgents";

/**
 * The agents of one project that can hold a role: its linked agents, each
 * pinned to its project link's exact target id and Gateway (the link's
 * source). Effective role assignment follows three-state project semantics
 * (T-1770): explicit project assignment (including explicit `null`) overrides
 * legacy fleet `jobRole`; absent membership falls back to fleet `jobRole`.
 */
export function rolesAgentsFromFleet(
  members: readonly ProjectFleetLinkMember[],
  links: readonly ProjectRuntimeLink[],
  rolesState?: ProjectRolesState | null,
): RolesAgent[] {
  const byId = new Map(links.map((link) => [link.id, link]));
  const seen = new Set<string>();
  const out: RolesAgent[] = [];
  for (const member of members) {
    const link = byId.get(member.linkId);
    const agentId = (link?.target_id ?? member.agentId)?.trim();
    if (!agentId || seen.has(agentId)) continue;
    seen.add(agentId);
    const resolved = resolveEffectiveProjectMemberRole(rolesState, agentId, member.jobRole);
    out.push({
      agentId,
      name: member.label,
      gatewayUrl: link?.source?.trim() || null,
      jobRole: resolved.effectiveRoleId,
      memberPresent: resolved.memberPresent,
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
  const rolesState = useProjectRoles(projectId);
  const driver = useRoleAgentDriver();
  const agents = useMemo(
    () => rolesAgentsFromFleet(fleet.members, fleet.links, rolesState),
    [fleet.members, fleet.links, rolesState],
  );
  return <RolesView projectId={projectId} projectName={projectName ?? "this project"} agents={agents} driver={driver} />;
}
