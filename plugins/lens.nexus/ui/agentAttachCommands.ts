/**
 * Commands for the Obsidian Deco Attach sub-pages (Skills, Tools, Projects) —
 * strictly separate from serializable facts.
 */

import type { RoleAgentDriver } from "@/stores/roles";
import { openPluginsPagePart } from "@/ui/features/app-pages/plugin-access/pluginAccessStore";
import { getAgentGrantsStore, makeAgentSessionStamp } from "./agentGrantsStore";
import {
  getAgentProjectsStore,
  type ProjectsListFn,
} from "./agentProjectsStore";
import type { NexusUi } from "./runtime";

export async function toggleAgentWideSkillCommand(
  ui: NexusUi,
  driver: RoleAgentDriver | null,
  input: {
    agentId: string;
    skillName: string;
    enabled: boolean;
    sessionId: string | null;
    startedAt: number | null;
  },
): Promise<void> {
  const store = getAgentGrantsStore(ui, driver);
  await store.writeSkillScope(
    input.agentId,
    {
      scope: `agent:${input.agentId}`,
      skills: { [input.skillName]: { enabled: input.enabled } },
    },
    makeAgentSessionStamp(input.sessionId, input.startedAt),
  );
}

export async function bulkToggleSkillsCommand(
  ui: NexusUi,
  driver: RoleAgentDriver | null,
  input: {
    agentId: string;
    skillNames: readonly string[];
    enabled: boolean;
    sessionId: string | null;
    startedAt: number | null;
  },
): Promise<void> {
  if (input.skillNames.length === 0) return;
  const skills: Record<string, { enabled: boolean }> = {};
  for (const name of input.skillNames) {
    skills[name] = { enabled: input.enabled };
  }
  const store = getAgentGrantsStore(ui, driver);
  await store.writeSkillScope(
    input.agentId,
    { scope: `agent:${input.agentId}`, skills },
    makeAgentSessionStamp(input.sessionId, input.startedAt),
  );
}

export async function toggleToolGrantCommand(
  ui: NexusUi,
  driver: RoleAgentDriver | null,
  input: {
    agentId: string;
    wireName: string;
    allow: boolean;
    expectedRevision?: number;
  },
): Promise<void> {
  const store = getAgentGrantsStore(ui, driver);
  await store.writeMcpGrant(
    input.agentId,
    input.wireName,
    input.allow ? "allow" : "deny",
  );
}

export async function toggleProjectMembershipCommand(
  ui: NexusUi,
  driver: RoleAgentDriver | null,
  listProjects: ProjectsListFn | null,
  input:
    | {
        mode: "add";
        agentId: string;
        projectId: string;
        roleId: string | null;
      }
    | {
        mode: "remove";
        agentId: string;
        projectId: string;
        expectedRoleId: string | null;
      },
): Promise<void> {
  const store = getAgentProjectsStore(ui, driver, listProjects);
  if (input.mode === "add") {
    await store.addMember({
      agentId: input.agentId,
      projectId: input.projectId,
      roleId: input.roleId,
    });
    return;
  }
  await store.removeMember({
    agentId: input.agentId,
    projectId: input.projectId,
    expectedRoleId: input.expectedRoleId,
  });
}

export async function setProjectRoleCommand(
  ui: NexusUi,
  driver: RoleAgentDriver | null,
  listProjects: ProjectsListFn | null,
  input: {
    agentId: string;
    agentName: string;
    gatewayUrl: string;
    projectId: string;
    fromRoleId: string | null;
    toRoleId: string | null;
    operatorName: string;
  },
): Promise<string | null> {
  const store = getAgentProjectsStore(ui, driver, listProjects);
  return store.setRole(input);
}

export async function setDefaultProjectCommand(
  ui: NexusUi,
  driver: RoleAgentDriver | null,
  listProjects: ProjectsListFn | null,
  input: {
    agentId: string;
    projectId: string;
    roleId: string | null;
  },
): Promise<void> {
  const store = getAgentProjectsStore(ui, driver, listProjects);
  await store.setDefaultProject(input);
}

export async function toggleProjectSkillCommand(
  ui: NexusUi,
  driver: RoleAgentDriver | null,
  listProjects: ProjectsListFn | null,
  input: {
    agentId: string;
    projectId: string;
    roleId: string | null;
    skillName: string;
    enabled: boolean;
  },
): Promise<void> {
  const store = getAgentProjectsStore(ui, driver, listProjects);
  await store.setProjectSkill(input);
}

export function openInPluginsCatalogCommand(
  kind: "skills" | "mcps",
  item?: string,
): void {
  openPluginsPagePart(kind, item);
}
