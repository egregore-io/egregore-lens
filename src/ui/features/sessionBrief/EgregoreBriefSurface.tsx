import { useEffect, useMemo, useState } from "react";
import { EmptyState } from "@/ui/design/patterns";
import { useSessionChromePort } from "@/stores/session/sessionChrome";
import { useSessionStore } from "@/stores/session/sessions";
import { useScaffoldStateStore } from "@/stores/ai/scaffolds";
import { useLensRuntime, type SessionToolInfo } from "@/runtime";
import { useSessionAgentLanes } from "@/stores/session/agentLanes";
import { SessionBrief } from "./SessionBrief";
import {
  buildEgregoreBriefContract,
  useEgregoreSessionDetails,
} from "./egregoreBrief";
import "./session-brief.css";

// The kernel session brief — THE ⓘ pane (right-rail inspector, never a modal,
// never floating). Opened by AppHeader's inspect gesture; follows the active
// session. Fills the contract from REAL sources only: get_session_details
// meta + the live scaffold-state store for this session.
export function EgregoreBriefSurface() {
  const { activeSessionMeta } = useSessionChromePort();
  const scaffoldState = useScaffoldStateStore();
  // The runtime's sessionId is canonical (set on every open path, including
  // fleet-row opens); the chrome meta id only exists after a details refresh.
  const { sessionId: runtimeSessionId } = useSessionStore();
  const sessionId =
    runtimeSessionId ??
    (activeSessionMeta as { id?: string } | null)?.id ??
    null;
  const { details, directory, meta } = useEgregoreSessionDetails(sessionId);
  const runtime = useLensRuntime();
  const lanesMap = useSessionAgentLanes(sessionId ?? "");
  const lanes = useMemo(() => Object.values(lanesMap), [lanesMap]);
  // Live tool registry — real when a runtime is up, honest-empty otherwise.
  const [tools, setTools] = useState<readonly SessionToolInfo[] | null>(null);
  useEffect(() => {
    if (!sessionId) {
      setTools(null);
      return;
    }
    let cancelled = false;
    runtime.scaffolds
      .listSessionTools(sessionId)
      .then((result) => {
        if (!cancelled) setTools(result.tools);
      })
      .catch(() => {
        if (!cancelled) setTools(null);
      });
    return () => {
      cancelled = true;
    };
  }, [runtime, sessionId]);
  const scaffoldRecords = useMemo(
    () =>
      sessionId
        ? Object.values(scaffoldState.records).filter(
            (record) => record.sessionId === sessionId,
          )
        : [],
    [scaffoldState.records, sessionId],
  );
  const contract = useMemo(
    () =>
      buildEgregoreBriefContract({
        directory,
        meta,
        rawRequestCount: details?.raw_request_count,
        scaffolds: scaffoldRecords,
        sessionId: details?.session_id ?? sessionId,
        tools,
        lanes,
      }),
    [details, directory, meta, scaffoldRecords, sessionId, tools, lanes],
  );
  // A DRAFT chat has no session yet (sessions mint on first send): the brief
  // stays unpopulated — one quiet line, no hero/tabs scaffold (Owner).
  if (!sessionId) {
    return (
      <section
        className="lens-session-brief"
        data-testid="egregore-session-brief"
      >
        <EmptyState
          className="lens-brief-blank"
          body="No session yet — the brief fills in on the first send."
        />
      </section>
    );
  }
  return <SessionBrief contract={contract} testId="egregore-session-brief" />;
}
