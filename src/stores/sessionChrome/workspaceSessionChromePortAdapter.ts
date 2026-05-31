import { useCallback, useMemo } from "react";

import { getSessionDetails } from "@/transport/bridge/sessionBridge";
import type { SessionChromePort } from "@/ports/SessionChromePort";
import { useWorkspace } from "@/workspace/WorkspaceProvider";

export function useSessionChromePort(): SessionChromePort {
  const { activeSessionMeta, actions, inFlight, sessionId, snapshot } =
    useWorkspace();

  const loadSession = useCallback(
    async (nextSessionId: string) => {
      await actions.loadSession(nextSessionId);
    },
    [actions.loadSession],
  );

  const continueSession = useCallback(async () => {
    await actions.continueSession();
  }, [actions.continueSession]);

  return useMemo(
    () => ({
      activeSessionMeta,
      continueSession,
      getSessionDetails,
      inFlight,
      loadSession,
      sessionEpisode: snapshot?.episode ?? null,
      sessionId,
    }),
    [
      activeSessionMeta,
      continueSession,
      inFlight,
      loadSession,
      sessionId,
      snapshot?.episode,
    ],
  );
}
