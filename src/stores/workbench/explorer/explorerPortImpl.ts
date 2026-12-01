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
        runtime.workspace.readFile(
          path,
          options.cwd ?? null,
          options.maxBytes ?? null,
          options.visitId ?? null,
          options.expectedPath ?? null,
        ),
      listFileVersions: (sessionId, path, options = {}) =>
        runtime.sessions.listFileVersions(sessionId, path, options),
      readFileVersion: (sessionId, path, ref, maxBytes) =>
        runtime.sessions.readFileVersion(sessionId, path, ref, maxBytes),
      prepareFileRestore: (sessionId, path, ref) =>
        runtime.sessions.prepareFileRestore(sessionId, path, ref),
      applyFileRestore: (sessionId, candidateId) =>
        runtime.sessions.applyFileRestore(sessionId, candidateId, true),
      readWorkspaceTree: (path, options = {}) =>
        runtime.workspace.readTree(path, options),
      beginWorkspaceFileEdit: (path, visitId) =>
        runtime.workspace.beginFileEdit(path, visitId),
      saveWorkspaceFileEdit: (input) => runtime.workspace.saveFileEdit(input),
      beginBinaryWorkspaceFileEdit: (path, visitId) =>
        runtime.workspace.beginStagedBinaryFileEdit(path, visitId),
      saveBinaryWorkspaceFileEdit: (input) =>
        runtime.workspace.saveStagedBinaryFileEdit(input),
      discardBinaryWorkspaceFileEdit: (grantId, visitId = null) =>
        runtime.workspace.discardBinaryFileEdit(grantId, visitId),
      probeNativeFileManager: async (sessionId) => {
        // Records exist only for a live agent's mounted scaffolds.
        const states = await runtime.scaffolds.listStates(sessionId);
        return states.scaffolds.some((record) => record.scaffold_key === "file_manager")
          ? "bound"
          : "absent";
      },
    }),
    [currentSessionId, runtime],
  );
}
