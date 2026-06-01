import type {
  AgentDefinition,
  AgentDefinitionInput,
  AgentDirective,
  AgentListResult,
  AgentMeta,
  AgentResolvedRuntime,
  AgentTestRunResult,
  ProfileListResult,
} from "@/transport/bridge/agentBridge";

export type {
  AgentDefinition,
  AgentDefinitionInput,
  AgentDirective,
  AgentListResult,
  AgentMeta,
  AgentResolvedRuntime,
  AgentTestRunResult,
  ProfileListResult,
};

export type AgentPort = {
  deleteAgent(agentId: string): Promise<boolean>;
  getAgent(agentId: string): Promise<AgentDefinition>;
  listAgents(): Promise<AgentListResult>;
  listProfiles(): Promise<ProfileListResult>;
  resolveAgent(
    agentId?: string | null,
    draft?: Partial<AgentDefinition> | null,
  ): Promise<AgentResolvedRuntime>;
  saveAgent(agent: AgentDefinitionInput): Promise<AgentMeta>;
  startAgentTestRun(
    agentId: string,
    input: string,
  ): Promise<AgentTestRunResult>;
};
