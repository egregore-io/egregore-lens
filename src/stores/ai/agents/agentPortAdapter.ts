import { useMemo } from "react";

import type { AgentPort } from "@/ports";
import { useLensRuntime } from "@/runtime";

export function useAgentPort(): AgentPort {
  const runtime = useLensRuntime();

  return useMemo(
    () => ({
      deleteAgent: runtime.agents.delete,
      getAgent: runtime.agents.get,
      listAgents: runtime.agents.list,
      listProfiles: runtime.profiles.list,
      resolveAgent: runtime.agents.resolve,
      saveAgent: runtime.agents.save,
      startAgentTestRun: runtime.agents.startTestRun,
    }),
    [runtime],
  );
}
