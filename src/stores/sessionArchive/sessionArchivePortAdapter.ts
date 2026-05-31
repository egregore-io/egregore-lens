import { useMemo } from "react";

import {
  addProjectResource,
  archiveSession,
  createProject,
  deleteSession,
  generateSessionTitle,
  getContextExplorerSnapshot,
  listProjects,
  listSessions,
  renameSession,
  setSessionProject,
  updateProject,
} from "@/transport/bridge/sessionBridge";
import type { SessionArchivePort } from "@/ports/SessionArchivePort";

export function useSessionArchivePort(): SessionArchivePort {
  return useMemo(
    () => ({
      addProjectResource,
      archiveSession,
      createProject,
      deleteSession,
      generateSessionTitle,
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
      renameSession,
      setSessionProject,
      updateProject,
    }),
    [],
  );
}
