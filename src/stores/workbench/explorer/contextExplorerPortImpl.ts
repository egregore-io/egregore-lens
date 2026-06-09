import { useMemo } from "react";
import type { ContextExplorerPort } from "@/ports";
import { useLensRuntime } from "@/runtime";

export function useContextExplorerPortImpl(): ContextExplorerPort {
  const runtime = useLensRuntime();

  return useMemo(
    () => ({
      getActiveProfile: runtime.profiles.getActive,
      getSnapshot: runtime.chat.getContextExplorerSnapshot,
      listRewindSnapshots: async (sessionId) => {
        const result = await runtime.sessions.listRewindSnapshots(sessionId);
        return result.snapshots;
      },
      listSessions: async () => {
        const result = await runtime.sessions.list();
        return {
          currentSessionId: result.current_session_id ?? null,
          sessions: result.sessions,
        };
      },
      onOverseerEvent: runtime.events.onOverseerEvent,
      onSnapshot: runtime.events.onSnapshot,
      onTurnComplete: runtime.events.onTurnComplete,
      subscribe: runtime.events.subscribe,
    }),
    [runtime],
  );
}
