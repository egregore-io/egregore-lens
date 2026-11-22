import { useMemo } from "react";

import type { SessionArchivePort } from "@/ports";
import { useLensRuntime } from "@/runtime";

export function useSessionArchivePort(): SessionArchivePort {
  const runtime = useLensRuntime();

  return useMemo(
    () => ({
      addProjectResource: runtime.projects.addResource,
      linkProjectFolder: runtime.projects.linkFolder,
      archiveSession: runtime.sessions.archive,
      createProject: runtime.projects.create,
      deleteSession: runtime.sessions.delete,
      generateSessionTitle: runtime.sessions.generateTitle,
      getSessionTranscript: async (sessionId: string) => {
        const snapshot = await runtime.chat.getContextExplorerSnapshot(
          "current",
          sessionId,
        );
        return snapshot.messages ?? [];
      },
      listProjects: async () => {
        const result = await runtime.projects.list();
        return result.projects;
      },
      listSessions: async () => {
        const result = await runtime.sessions.list();
        return result.sessions;
      },
      renameSession: runtime.sessions.rename,
      setSessionProject: runtime.projects.setSessionProject,
      updateProject: runtime.projects.update,
    }),
    [runtime],
  );
}
