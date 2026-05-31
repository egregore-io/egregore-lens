export {
  deleteAgent,
  getAgent,
  listAgents,
  listProfiles,
  resolveAgent,
  saveAgent,
  startAgentTestRun,
} from "@/lib/ipc";

export type {
  AgentDefinition,
  AgentDefinitionInput,
  AgentDirective,
  AgentListResult,
  AgentMeta,
  AgentResolvedRuntime,
  AgentTestRunResult,
  ProfileListResult,
} from "@/lib/ipc";
