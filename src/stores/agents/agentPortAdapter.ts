import { useMemo } from "react";

import {
  deleteAgent,
  getAgent,
  listAgents,
  listProfiles,
  resolveAgent,
  saveAgent,
  startAgentTestRun,
} from "@/transport/bridge/agentBridge";
import type { AgentPort } from "@/ports/AgentPort";

export function useAgentPort(): AgentPort {
  return useMemo(
    () => ({
      deleteAgent,
      getAgent,
      listAgents,
      listProfiles,
      resolveAgent,
      saveAgent,
      startAgentTestRun,
    }),
    [],
  );
}
