import { useCallback, useMemo } from "react";

import { upsertSessionUiState } from "@/lib/ipc";
import type { LayoutStatePort } from "@/ports/LayoutStatePort";
import { useWorkspace } from "@/workspace/WorkspaceProvider";

export function useLayoutStatePort(): LayoutStatePort {
  const { sessionId, sessionUiState } = useWorkspace();

  const persistSessionLayout = useCallback(
    async (layout: Record<string, unknown>) => {
      if (!sessionId) return;
      await upsertSessionUiState(sessionId, { layout });
    },
    [sessionId],
  );

  return useMemo(
    () => ({
      persistSessionLayout,
      sessionId,
      sessionLayout: sessionUiState?.layout ?? null,
    }),
    [persistSessionLayout, sessionId, sessionUiState],
  );
}
