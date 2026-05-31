import { useMemo } from "react";

import {
  archiveSession,
  deleteSession,
  getContextExplorerSnapshot,
  listProjects,
  listSessions,
} from "@/lib/ipc";
import type { SessionArchivePort } from "@/ports/SessionArchivePort";

export function useSessionArchivePort(): SessionArchivePort {
  return useMemo(
    () => ({
      archiveSession,
      deleteSession,
      getSessionTranscript: async (sessionId: string) => {
        const snapshot = await getContextExplorerSnapshot("current", sessionId);
        return snapshot.messages ?? [];
      },
      listProjects: async () => {
        const result = await listProjects();
        return result.projects;
      },
      listSessions: async () => {
        const result = await listSessions();
        return result.sessions;
      },
    }),
    [],
  );
}
