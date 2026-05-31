import { useCallback, useEffect, useMemo, useState } from "react";
import type { SessionDetailsResult } from "@/ports";
import type { SessionMeta } from "@/ports";
import { SessionDetailsModal } from "./SessionDetailsModal";

type UseSessionDetailsModalOptions = {
  activeSessionMeta: SessionMeta | null;
  loadSessionDetails: (sessionId?: string | null) => Promise<SessionDetailsResult>;
  sessionId: string | null;
};

export function useSessionDetailsModal({
  activeSessionMeta,
  loadSessionDetails,
  sessionId,
}: UseSessionDetailsModalOptions) {
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [sessionDetails, setSessionDetails] =
    useState<SessionDetailsResult | null>(null);
  const sessionDirectory = sessionId
    ? `~/.local/share/egregore-lens/sessions/${sessionId}`
    : "No active session";
  const fallbackSessionMeta = useMemo(
    () =>
      activeSessionMeta
        ? ({ ...activeSessionMeta } as Record<string, unknown>)
        : null,
    [activeSessionMeta],
  );
  const displayedSessionMeta =
    sessionDetails?.meta && Object.keys(sessionDetails.meta).length > 0
      ? sessionDetails.meta
      : fallbackSessionMeta;

  useEffect(() => {
    if (!detailsOpen) return;
    let cancelled = false;

    setSessionDetails(
      fallbackSessionMeta
        ? {
            session_id: sessionId,
            directory: sessionId ? sessionDirectory : null,
            exists: false,
            meta: fallbackSessionMeta,
          }
        : null,
    );
    loadSessionDetails(sessionId)
      .then((details) => {
        if (!cancelled) {
          setSessionDetails({
            ...details,
            meta:
              details.meta && Object.keys(details.meta).length > 0
                ? details.meta
                : fallbackSessionMeta,
          });
        }
      })
      .catch(() => {
        if (!cancelled) {
          setSessionDetails({
            session_id: sessionId,
            directory: sessionId ? sessionDirectory : null,
            exists: false,
            meta: fallbackSessionMeta,
          });
        }
      });

    return () => {
      cancelled = true;
    };
  }, [
    detailsOpen,
    fallbackSessionMeta,
    loadSessionDetails,
    sessionDirectory,
    sessionId,
  ]);

  const openSessionDetails = useCallback(() => {
    setDetailsOpen(true);
  }, []);

  const sessionDetailsModal = (
    <SessionDetailsModal
      open={detailsOpen}
      onClose={() => setDetailsOpen(false)}
      sessionId={sessionDetails?.session_id ?? sessionId}
      sessionDirectory={sessionDetails?.directory ?? sessionDirectory}
      sessionMeta={displayedSessionMeta}
      rawRequestCount={sessionDetails?.raw_request_count ?? null}
      rawRequestsPath={sessionDetails?.raw_requests_path ?? null}
    />
  );

  return {
    openSessionDetails,
    sessionDetailsModal,
  };
}
