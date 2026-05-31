import { useMemo } from "react";
import type { ContextExplorerPort } from "@/ports/ExplorerPort";
import { getActiveProfile } from "@/transport/bridge/profileBridge";
import {
  getContextExplorerSnapshot,
  listRewindSnapshots,
  listSessions,
  onOverseerEvent,
  onSnapshot,
  onTurnComplete,
  subscribe,
} from "@/transport/bridge/sessionBridge";

export function useContextExplorerPortImpl(): ContextExplorerPort {
  return useMemo(
    () => ({
      getActiveProfile,
      getSnapshot: getContextExplorerSnapshot,
      listRewindSnapshots: async (sessionId) => {
        const result = await listRewindSnapshots(sessionId);
        return result.snapshots;
      },
      listSessions: async () => {
        const result = await listSessions();
        return {
          currentSessionId: result.current_session_id ?? null,
          sessions: result.sessions,
        };
      },
      onOverseerEvent,
      onSnapshot,
      onTurnComplete,
      subscribe,
    }),
    [],
  );
}
