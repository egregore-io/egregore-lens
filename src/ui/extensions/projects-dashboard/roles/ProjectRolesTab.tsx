import { useMemo } from "react";
import { useRoleAgentDriver } from "@/stores/roles";
import { useProjectLinkedFleetForProject } from "../useProjectLinkedFleet";
import type { ProjectFleetLinkMember } from "../projectFleet";
import { RolesView } from "./RolesView";
import type { RolesAgent } from "./RolesAgents";

/** The agents of one project that can hold a role: its linked agents with a
 *  stable agent id. */
export function rolesAgentsFromFleet(members: readonly ProjectFleetLinkMember[]): RolesAgent[] {
  const seen = new Set<string>();
  const out: RolesAgent[] = [];
  for (const member of members) {
    const agentId = member.agentId?.trim();
    if (!agentId || seen.has(agentId)) continue;
    seen.add(agentId);
    out.push({
      agentId,
      name: member.label,
      jobRole: member.jobRole?.trim() || null,
      activity: member.activity ?? null,
      online: member.state === "online",
    });
  }
  return out;
}

/**
 * The Control Center's Roles tab (T-646). Mount it in the project page's tab
 * panel with the project it shows.
 */
export function ProjectRolesTab({ projectId, projectName }: { projectId: string; projectName?: string }) {
  const fleet = useProjectLinkedFleetForProject(projectId);
  const driver = useRoleAgentDriver();
  const agents = useMemo(() => rolesAgentsFromFleet(fleet.members), [fleet.members]);
  return <RolesView projectId={projectId} projectName={projectName ?? "this project"} agents={agents} driver={driver} />;
}
