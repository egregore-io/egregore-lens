import { createContext, useContext } from "react";
import { openAgentChatFromAgentsPage } from "./agentsPageCommands";
import type { NexusUi } from "./runtime";

/** Set where the page of the agents stands beside the main area: a chat then opens there too. */
export const AgentChatBeside = createContext<((agentKey: string) => void) | null>(null);

export function useOpenAgentChat(ui: NexusUi): (agentKey: string) => void {
  return useContext(AgentChatBeside) ?? ((agentKey) => openAgentChatFromAgentsPage(ui, agentKey));
}
