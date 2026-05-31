import { useMemo } from "react";
import type { ExplorerPort } from "@/ports/ExplorerPort";
import {
  getFileManagerTree,
  readWorkspaceFile,
} from "@/transport/bridge/explorerBridge";
import { useWorkspace } from "@/workspace/WorkspaceProvider";

export function useExplorerPortImpl(): ExplorerPort {
  const { sessionId } = useWorkspace();
  const currentSessionId = sessionId ?? null;

  return useMemo(
    () => ({
      useCurrentSessionId: () => currentSessionId,
      getFileTree: (requestedSessionId) =>
        getFileManagerTree(requestedSessionId ?? currentSessionId),
      readFile: (path, options = {}) =>
        readWorkspaceFile(path, options.cwd ?? null),
    }),
    [currentSessionId],
  );
}
