import { useCallback, useEffect, useMemo, useState } from "react";
import { EmptyState } from "@/ui/design/patterns";
import { useSessionChromePort } from "@/stores/session/sessionChrome";
import { useSessionStore } from "@/stores/session/sessions";
import { useScaffoldStateStore } from "@/stores/ai/scaffolds";
import { useLensRuntime, type SessionToolInfo } from "@/runtime";
import type { SessionArtifactGroup } from "@/runtime/implementations/tauriCommands";
import { useSessionAgentLanes } from "@/stores/session/agentLanes";
import { useControlRequests } from "@/stores/controlRequests/controlRequests";
import { RUNTIME_TURN_REFRESH_EVENT } from "@/stores/session/sessions/runtime/turnStatusEvents";
import { requestExplorerFileOpen } from "@/stores/workbench/explorer";
import { requestPaneActivation } from "@/ui/workbench/routing";
import { FILES_SURFACE_ID } from "@/ui/features/files/filesSurface";
import type { PaneContributionRenderProps } from "@/ui/workbench/protocol";
import { SessionBrief } from "./SessionBrief";
import { resolveSessionBrief } from "./provider";
import {
  buildEgregoreBriefContract,
  useEgregoreSessionDetails,
  type EgregoreBriefArtifacts,
} from "./egregoreBrief";
import "./session-brief.css";

// The kernel session brief — THE ⓘ pane (right-rail inspector, never a modal,
// never floating). Opened by AppHeader's inspect gesture with the target
// session stamped onto the surface; legacy opens still fall back to the active
// runtime/chrome session. Fills the contract from REAL sources only:
// get_session_details meta + the live scaffold-state store for this session.
export function EgregoreBriefSurface({ pane }: PaneContributionRenderProps) {
  // Provider seam (Track D): plugin lanes claim their targets FIRST — the
  // nexus plugin claims agent sessions; unclaimed targets take the kernel
  // egregore path below. The claimed lane renders the SAME shared renderer.
  const paneAgentName =
    typeof pane.params?.agentName === "string" && pane.params.agentName.trim()
      ? pane.params.agentName
      : undefined;
  const claimedSessionId = resolveBriefPaneSessionId(pane) ?? undefined;
  const ClaimedLane = resolveSessionBrief({
    sessionId: claimedSessionId,
    agentName: paneAgentName,
  });
  const { activeSessionMeta } = useSessionChromePort();
  const scaffoldState = useScaffoldStateStore();
  // The runtime's sessionId is canonical (set on every open path, including
  // fleet-row opens); the chrome meta id only exists after a details refresh.
  const { sessionId: runtimeSessionId } = useSessionStore();
  const sessionId =
    resolveBriefPaneSessionId(pane) ??
    runtimeSessionId ??
    (activeSessionMeta as { id?: string } | null)?.id ??
    null;
  const { details, directory, meta } = useEgregoreSessionDetails(sessionId);
  const runtime = useLensRuntime();
  const lanesMap = useSessionAgentLanes(sessionId ?? "");
  const lanes = useMemo(() => Object.values(lanesMap), [lanesMap]);
  // Live tool registry — real when a runtime is up, honest-empty otherwise.
  // The same call carries the system_control surface block (Session tab fold).
  const [tools, setTools] = useState<readonly SessionToolInfo[] | null>(null);
  const [systemControl, setSystemControl] = useState<{
    ops: readonly string[];
    granted: readonly string[];
  } | null>(null);
  useEffect(() => {
    if (!sessionId) {
      setTools(null);
      setSystemControl(null);
      return;
    }
    let cancelled = false;
    runtime.scaffolds
      .listSessionTools(sessionId)
      .then((result) => {
        if (cancelled) return;
        setTools(result.tools);
        setSystemControl(result.system_control ?? null);
      })
      .catch(() => {
        if (cancelled) return;
        setTools(null);
        setSystemControl(null);
      });
    return () => {
      cancelled = true;
    };
  }, [runtime, sessionId]);
  // Pending control request for THIS session — warn-colored in the fold. The
  // store already ingests control.request/control.resolved facts.
  const controlEntries = useControlRequests();
  const controlRequest = useMemo(() => {
    const pending = controlEntries.find(
      (entry) => entry.sessionId === sessionId && entry.resolution === null,
    );
    return pending
      ? { purpose: pending.purpose, instructions: pending.instructions }
      : null;
  }, [controlEntries, sessionId]);
  const scaffoldRecords = useMemo(
    () =>
      sessionId
        ? Object.values(scaffoldState.records).filter(
            (record) => record.sessionId === sessionId,
          )
        : [],
    [scaffoldState.records, sessionId],
  );
  // Artifact feed (Drill down): fetched from the committed PACT projection and
  // re-fetched on every turn completion for THIS session — artifacts land in
  // the brief tray, never as end-of-reply transcript cards (spec ruling #5).
  const [artifactGroups, setArtifactGroups] = useState<{
    groups: readonly SessionArtifactGroup[];
    total: number;
  } | null>(null);
  useEffect(() => {
    if (!sessionId) {
      setArtifactGroups(null);
      return;
    }
    let cancelled = false;
    const fetchArtifacts = () => {
      runtime.scaffolds
        .listSessionArtifacts(sessionId)
        .then((result) => {
          if (!cancelled) {
            setArtifactGroups({ groups: result.groups, total: result.total });
          }
        })
        .catch(() => {
          if (!cancelled) setArtifactGroups(null);
        });
    };
    fetchArtifacts();
    const onTurnRefresh = (event: Event) => {
      const detail = (event as CustomEvent).detail as
        | { sessionId?: unknown }
        | undefined;
      if (detail?.sessionId === sessionId) fetchArtifacts();
    };
    window.addEventListener(RUNTIME_TURN_REFRESH_EVENT, onTurnRefresh);
    return () => {
      cancelled = true;
      window.removeEventListener(RUNTIME_TURN_REFRESH_EVENT, onTurnRefresh);
    };
  }, [runtime, sessionId]);
  // Artifact opens ride the SAME explorer gesture tool-call rows use — files
  // open in the Lens file pane, never OS-level.
  const openArtifact = useCallback((path: string) => {
    requestPaneActivation(FILES_SURFACE_ID);
    requestExplorerFileOpen(path);
  }, []);
  const artifacts = useMemo<EgregoreBriefArtifacts | null>(() => {
    if (!sessionId || !artifactGroups) return null;
    return {
      groups: artifactGroups.groups,
      total: artifactGroups.total,
      open: openArtifact,
      search: async (query: string) => {
        const result = await runtime.scaffolds.listSessionArtifacts(sessionId, {
          query,
        });
        return result.groups.flatMap((group) =>
          group.artifacts.map((artifact) => ({
            id: artifact.id,
            name: artifact.name,
            kind: artifact.kind,
            ...(artifact.turn != null ? { turn: artifact.turn } : {}),
            ...(artifact.sub ? { sub: artifact.sub } : {}),
            actions: {
              primary: "open" as const,
              revealPath: artifact.path,
              open: () => openArtifact(artifact.path),
            },
          })),
        );
      },
    };
  }, [artifactGroups, openArtifact, runtime, sessionId]);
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
        artifacts,
        systemControl,
        controlRequest,
      }),
    [
      details,
      directory,
      meta,
      scaffoldRecords,
      sessionId,
      tools,
      lanes,
      artifacts,
      systemControl,
      controlRequest,
    ],
  );
  // Claimed target → the plugin lane renders (after hooks: rules-of-hooks).
  if (ClaimedLane) {
    return (
      <ClaimedLane
        target={{ sessionId: claimedSessionId, agentName: paneAgentName }}
      />
    );
  }
  // A DRAFT chat has no session yet (sessions mint on first send): the brief
  // stays unpopulated — one quiet line, no hero/tabs scaffold (Earl).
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

export function resolveBriefPaneSessionId(
  pane: PaneContributionRenderProps["pane"],
): string | null {
  const direct = normalizeSessionId(pane.sessionId);
  if (direct) return direct;
  const paramSessionId = normalizeSessionId(pane.params?.sessionId);
  if (paramSessionId) return paramSessionId;
  for (const association of pane.associations ?? []) {
    if (association.type !== "session") continue;
    const associatedSessionId = normalizeSessionId(association.sessionId);
    if (associatedSessionId) return associatedSessionId;
  }
  return null;
}

function normalizeSessionId(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}
