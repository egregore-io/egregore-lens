import { useMemo } from "react";
import { useSessionChromePort } from "@/stores/session/sessionChrome";
import { SessionBrief } from "./SessionBrief";
import {
  buildEgregoreBriefContract,
  useEgregoreSessionDetails,
} from "./egregoreBrief";

// The kernel session brief as a RIGHT-RAIL INSPECTOR surface — the ⓘ chip's
// home (Earl: the brief is the rail inspector, not a modal). Opened by the
// kernel claimer on `lens:session-inspect` for plain chat sessions; follows
// the active session.
export function EgregoreBriefSurface() {
  const { activeSessionMeta } = useSessionChromePort();
  const sessionId =
    (activeSessionMeta as { id?: string } | null)?.id ?? null;
  const { details, directory, meta } = useEgregoreSessionDetails(sessionId);
  const contract = useMemo(
    () =>
      buildEgregoreBriefContract({
        directory,
        meta,
        rawRequestCount: details?.raw_request_count,
        sessionId: details?.session_id ?? sessionId,
      }),
    [details, directory, meta, sessionId],
  );
  return <SessionBrief contract={contract} testId="egregore-session-brief" />;
}
