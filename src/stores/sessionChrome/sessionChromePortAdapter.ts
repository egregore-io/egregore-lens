import { useMemo } from "react";

import { getSessionDetails } from "@/transport/bridge/sessionBridge";
import type { SessionChromePort } from "@/ports/SessionChromePort";
import { useWorkspaceChatPort } from "@/stores/sessions";

export function useSessionChromePort(): SessionChromePort {
  const chat = useWorkspaceChatPort();

  return useMemo(
    () => ({
      activeSessionMeta: chat.activeSessionMeta,
      continueSession: chat.continueSession,
      getSessionDetails,
      inFlight: chat.inFlight,
      loadSession: chat.selectSession,
      sessionEpisode: chat.snapshot?.episode ?? null,
      sessionId: chat.sessionId,
    }),
    [
      chat.activeSessionMeta,
      chat.continueSession,
      chat.inFlight,
      chat.selectSession,
      chat.sessionId,
      chat.snapshot?.episode,
    ],
  );
}
