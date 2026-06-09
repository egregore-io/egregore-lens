import type {
  AgentDefinition,
  AgentDefinitionInput,
  AgentDirective,
  AgentListResult,
  AgentMeta,
  AgentResolvedRuntime,
  AgentTestRunResult,
} from "@/runtime/types/agents";
import type { ProfileListResult } from "@/runtime/types/profiles";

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
