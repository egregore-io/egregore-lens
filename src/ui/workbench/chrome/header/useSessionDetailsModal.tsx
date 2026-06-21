import { useCallback } from "react";
import { openOverlay } from "@/stores/workbench/overlays/overlayStore";
import { useSessionChromePort } from "@/stores/session/sessionChrome";

export function useSessionDetailsModal() {
  const { sessionId } = useSessionChromePort();

  const openSessionDetails = useCallback(() => {
    openOverlay({
      kind: "session-details",
      sessionId: sessionId ?? "",
    });
  }, [sessionId]);

  return { openSessionDetails };
}
