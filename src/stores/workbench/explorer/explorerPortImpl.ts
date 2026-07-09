import { useMemo } from "react";
import type { ExplorerPort } from "@/ports";
import { useLensRuntime } from "@/runtime";
import { useSessionChromePort } from "@/stores/session/sessionChrome";

export function useExplorerPortImpl(): ExplorerPort {
  const runtime = useLensRuntime();
  const { sessionId } = useSessionChromePort();
  const currentSessionId = sessionId ?? null;

  return useMemo(
    () => ({
      useCurrentSessionId: () => currentSessionId,
      getUserHomePath: () => runtime.workspace.getUserHomePath(),
      readFile: (path, options = {}) =>
        runtime.workspace.readFile(path, options.cwd ?? null),
      readWorkspaceTree: (path, options = {}) =>
        runtime.workspace.readTree(path, options),
    }),
    [currentSessionId, runtime],
  );
}
