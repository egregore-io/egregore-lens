// What a person chose for a new agent beside its name, program, project, role and model.
// The new-chat page keeps it, so a card that is closed loses nothing.
import { readProjectRoles, roleSetup } from "@/stores/roles";
import type { NexusAgentLaunchArgs } from "./model";
import type { NexusSessionLaneAuthority, NexusUi } from "./runtime";
import { createMcpGrantsClient } from "./mcpGrantsApi";
import { toolId, type SetupTool, type SetupTools } from "./setupTools";

export type AgentSetup = Readonly<{
  /** Another folder than the program's usual one. */
  folder: string;
  /** With a terminal that can be opened. Otherwise in the background, where the program can do both. */
  terminal: boolean;
  channels: readonly string[];
  /** Switched by hand; everything else follows the role and the settings for all agents. */
  switched: Readonly<Record<string, boolean>>;
  /** Kept in mind in every chat. */
  rules: string;
}>;
export const NO_SETUP: AgentSetup = { folder: "", terminal: false, channels: [], switched: {}, rules: "" };

export const isChanged = (setup: AgentSetup) => setup.terminal || !!setup.folder.trim() || !!setup.rules.trim() ||
  setup.channels.length > 0 || Object.keys(setup.switched).length > 0;

const SKILL_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** What the role and the project bring along. */
function broughtBy(projectId: string, role: string | null): Record<string, boolean> {
  const state = readProjectRoles(projectId);
  const { skills, disabledSkills = [], mcpServers = {}, hubGrants = {} } = roleSetup(state, role);
  return Object.fromEntries([
    ...[...state.baseSkills, ...skills].map(name => [toolId("skill", name), true]),
    ...disabledSkills.map(name => [toolId("skill", name), false]),
    ...Object.entries(mcpServers).map(([name, entry]) => [toolId("server", name), entry.enabled]),
    ...Object.entries(hubGrants).map(([name, effect]) => [toolId("hub", name), effect === "allow"]),
  ]) as Record<string, boolean>;
}

export type ChosenTool = SetupTool & { on: boolean; fromRole: boolean };
export function chosenTools(tools: SetupTools, setup: AgentSetup, projectId: string, role: string | null): ChosenTool[] {
  const brought = broughtBy(projectId, role);
  const plain = broughtBy(projectId, null);
  return (tools ?? []).map(tool => ({
    ...tool,
    on: tool.fixed ? tool.given : setup.switched[tool.id] ?? brought[tool.id] ?? tool.given,
    fromRole: !tool.fixed && brought[tool.id] === true && plain[tool.id] !== true,
  }));
}

/** What cannot go with the start, because it needs the agent. */
export type AfterStart = Readonly<{
  channels: readonly string[];
  hub: readonly Readonly<{ name: string; id: string; on: boolean }>[];
}>;

/** The chosen setup in the parts a start is made of. */
export function startParts(setup: AgentSetup, tools: readonly ChosenTool[]): {
  args: Pick<NexusAgentLaunchArgs, "cwd" | "setup">; skills: string[]; after: AfterStart;
} {
  const changed = tools.filter(tool => !tool.fixed && tool.on !== tool.given);
  const map = (kind: SetupTool["kind"]) => Object.fromEntries(changed
    .filter(tool => tool.kind === kind && (kind !== "skill" || SKILL_NAME.test(tool.name))).map(tool => [tool.name, tool.on]));
  const skills = map("skill"), mcpServers = map("server"), instructions = setup.rules.trim();
  const own = {
    ...(Object.keys(skills).length && { skills }),
    ...(Object.keys(mcpServers).length && { mcpServers }),
    ...(instructions && { instructions }),
  };
  return {
    args: {
      ...(setup.folder.trim() && { cwd: setup.folder.trim() }),
      ...(Object.keys(own).length && { setup: own }),
    },
    skills: tools.filter(tool => tool.kind === "skill" && tool.on).map(tool => tool.name),
    after: {
      channels: setup.channels,
      hub: changed.filter(tool => tool.kind === "hub").map(({ id, name, on }) => ({ name, id: id.slice(4), on })),
    },
  };
}

/** Best effort, one by one: what fails is reported, and never costs a running agent. */
export async function finishStart(ui: NexusUi, name: string, authority: NexusSessionLaneAuthority | null, after: AfterStart) {
  const grants = createMcpGrantsClient(ui.ctx.backend, { expectedGatewayUrl: authority?.gatewayUrl });
  for (const tool of after.hub) {
    try {
      if (!authority) throw new Error(`${name} could not be found to set up ${tool.name}.`);
      await grants[tool.on ? "grant" : "revoke"]({ agent: authority.agentId, target: tool.id });
    } catch (err) {
      ui.ctx.fail("nexus.mcp_grants", err);
    }
  }
  for (const channel of after.channels) {
    // It reports its own failure.
    try { await ui.addThreadMember(channel, name); } catch { /* The next one. */ }
  }
}
