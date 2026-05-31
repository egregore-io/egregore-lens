import { useMemo } from "react";

import { getSessionDetails } from "@/transport/bridge/sessionBridge";
import type { SessionChromePort } from "@/ports";
import { useSessionStore } from "@/stores/session/sessions";

export function useSessionChromePort(): SessionChromePort {
  const session = useSessionStore();

  return useMemo(
    () => ({
      activeSessionMeta: session.activeSessionMeta,
      continueSession: session.actions.continueSession,
      getSessionDetails,
      inFlight: session.inFlight,
      loadSession: session.actions.selectSession,
      sessionEpisode: session.snapshot?.episode ?? null,
      sessionId: session.sessionId,
    }),
    [
      session.activeSessionMeta,
      session.actions.continueSession,
      session.actions.selectSession,
      session.inFlight,
      session.sessionId,
      session.snapshot?.episode,
    ],
  );
}
