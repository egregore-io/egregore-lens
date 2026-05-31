import { useMemo } from "react";

import {
  deleteAgent,
  getAgent,
  listAgents,
  listProfiles,
  resolveAgent,
  saveAgent,
  startAgentTestRun,
} from "@/lib/ipc";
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
