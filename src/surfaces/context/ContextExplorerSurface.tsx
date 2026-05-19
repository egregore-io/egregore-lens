import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import {
  ChevronLeft,
  ChevronRight,
  Copy,
  ExternalLink,
  FileJson2,
  PanelRight,
  RefreshCw,
} from "lucide-react";
import { PanelSurface } from "@/shell/PanelSurface";
import { useSettings } from "@/shell/SettingsContext";
import { useWorkspace } from "@/workspace/WorkspaceProvider";
import {
  getActiveProfile,
  getContextExplorerSnapshot,
  listSessions,
  listRewindSnapshots,
  onOverseerEvent,
  onSnapshot,
  onTurnComplete,
  subscribe,
  type ActiveProfileResult,
  type OverseerEvent,
  type RewindSnapshotMeta,
  type SessionMeta,
} from "@/lib/ipc";
import type { ContextSnapshot } from "@/lib/types";
import { setContextExplorerDetached } from "./contextExplorerDock";
import {
  canOpenContextExplorerWindow,
  openContextExplorerWindow,
} from "./contextExplorerWindow";
import {
  JsonValueNode,
  OverseerLifecycleContent,
  PactXmlNode,
  annotateActualRequestWithTokenCounts,
  appendOverseerEvent,
  buildContextDashboardStats,
  buildDebugReport,
  buildRequestTokenTimeline,
  buildTraditionalSnapshotPayload,
  extractComponentProjectionStats,
  extractNormalizedPactStats,
  extractOverseerRequests,
  extractPactComparableMessages,
  extractRequestComparableMessages,
  extractScaffoldTokenStats,
  extractTransactionTraceStats,
  formatByteCount,
  formatComparisonDebugValue,
  formatComponentProjectionText,
  formatDashboardText,
  formatDebugValue,
  formatNumber,
  formatOverseerLifecycleText,
  formatOverseerTime,
  formatPactDebugValue,
  formatTimelineMeta,
  formatTokenCount,
  formatTokenTimelineText,
  formatTransactionTraceText,
  latestOutboundRequestMetrics,
  normalizeComparableText,
  normalizeWireRequest,
  numberValue,
  objectValue,
  overseerEventKey,
  overseerPhaseClass,
  shortSessionLabel,
  stringValue,
  summarizeActualRequestTokens,
  summarizeCurrentTextTokens,
  type ComparableContextMessage,
  type ComponentProjectionStat,
  type ContextDashboardStats,
  type ContextExplorerRuntime,
  type CurrentTextTokenSummary,
  type NormalizedPactStats,
  type RequestMessageTokenStat,
  type RequestTokenSummary,
  type ScaffoldTokenStat,
  type TokenTimelinePoint,
  type TransactionTraceStat,
  type WireRequestSnapshot,
} from "./ContextExplorerSurface.helpers";

export function ContextExplorerSurface() {
  const {
    snapshot,
    inFlight,
    sessionId,
    messages,
    toolCalls,
    pending,
    queuedAgentContextPaths,
    queuedAgentContextRemovalPaths,
    activeProfile,
    overseerStatus,
    actions,
  } = useWorkspace();

  return (
    <ContextExplorerView
      runtime={{
        snapshot,
        inFlight,
        sessionId,
        messageCount: messages.length,
        toolCallCount: toolCalls.length,
        pendingCount: pending.length,
        queuedAddCount: queuedAgentContextPaths.size,
        queuedRemovalCount: queuedAgentContextRemovalPaths.size,
        activeProfileId: activeProfile?.profile_id ?? null,
        overseerStatus,
        refreshContext: actions.refreshContext,
      }}
      windowMode={false}
    />
  );
}

export function ContextExplorerWindow() {
  const [snapshot, setSnapshot] = useState<ContextSnapshot | null>(null);
  const [inFlight, setInFlight] = useState(false);
  const [activeProfile, setActiveProfile] = useState<ActiveProfileResult | null>(
    null,
  );
  const [sessionId, setSessionId] = useState<string | null>(null);

  const refreshCurrentSessionId = useCallback(async () => {
    const result = await listSessions();
    setSessionId(result.current_session_id ?? null);
    return result.current_session_id ?? null;
  }, []);

  useEffect(() => {
    setContextExplorerDetached(true);
    const attachOnClose = () => setContextExplorerDetached(false);
    window.addEventListener("beforeunload", attachOnClose);
    return () => {
      window.removeEventListener("beforeunload", attachOnClose);
      setContextExplorerDetached(false);
    };
  }, []);

  const refreshContext = useMemo(
    () => async () => {
      const activeSessionId = sessionId ?? (await refreshCurrentSessionId());
      const next = await getContextExplorerSnapshot("current", activeSessionId);
      setSnapshot(next);
      return next;
    },
    [refreshCurrentSessionId, sessionId],
  );

  useEffect(() => {
    void refreshCurrentSessionId().then(() => refreshContext());
    void getActiveProfile()
      .then(setActiveProfile)
      .catch(() => {});
  }, [refreshContext, refreshCurrentSessionId]);

  useEffect(() => {
    let cleanup: (() => void) | undefined;
    subscribe("sessions_changed", () => {
      void refreshCurrentSessionId();
    }).then((unlisten) => {
      cleanup = unlisten;
    });
    return () => cleanup?.();
  }, [refreshCurrentSessionId]);

  useEffect(() => {
    let cleanupSnapshot: (() => void) | undefined;
    let cleanupTurn: (() => void) | undefined;
    onSnapshot((snap, meta) => {
      if (meta?.session_id && sessionId && meta.session_id !== sessionId) return;
      setSnapshot(snap);
      setInFlight(true);
      if (meta?.session_id) setSessionId(meta.session_id);
    }).then((unlisten) => {
      cleanupSnapshot = unlisten;
    });
    onTurnComplete((payload) => {
      if (payload.session_id && sessionId && payload.session_id !== sessionId) return;
      if (payload.snapshot) setSnapshot(payload.snapshot);
      setInFlight(false);
      if (payload.session_id) setSessionId(payload.session_id);
    }).then((unlisten) => {
      cleanupTurn = unlisten;
    });
    return () => {
      cleanupSnapshot?.();
      cleanupTurn?.();
    };
  }, [sessionId]);

  return (
    <ContextExplorerView
      runtime={{
        snapshot,
        inFlight,
        sessionId,
        messageCount: snapshot?.messages?.length ?? 0,
        toolCallCount: 0,
        pendingCount: 0,
        queuedAddCount: 0,
        queuedRemovalCount: 0,
        activeProfileId: activeProfile?.profile_id ?? null,
        overseerStatus: null,
        refreshContext,
      }}
      windowMode
    />
  );
}

function ContextExplorerView({
  runtime,
  windowMode,
}: {
  runtime: ContextExplorerRuntime;
  windowMode: boolean;
}) {
  const { experimental } = useSettings();
  const [refreshing, setRefreshing] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [historySnapshots, setHistorySnapshots] = useState<RewindSnapshotMeta[]>([]);
  const [inspectedIndex, setInspectedIndex] = useState<number | null>(null);
  const [inspectedSnapshot, setInspectedSnapshot] = useState<ContextSnapshot | null>(
    null,
  );
  const [sessionOptions, setSessionOptions] = useState<SessionMeta[]>([]);
  const [explicitSessionId, setExplicitSessionId] = useState<string | null>(null);
  const [overseerEvents, setOverseerEvents] = useState<OverseerEvent[]>([]);
  const effectiveSessionId = explicitSessionId ?? runtime.sessionId;
  const followsCurrentSession = explicitSessionId == null;
  const liveDisplayedSnapshot =
    inspectedSnapshot ?? (followsCurrentSession ? runtime.snapshot : null);
  const [stableSnapshot, setStableSnapshot] = useState<ContextSnapshot | null>(null);
  useEffect(() => {
    if (liveDisplayedSnapshot) {
      setStableSnapshot(liveDisplayedSnapshot);
    }
  }, [liveDisplayedSnapshot]);
  const displayedSnapshot = liveDisplayedSnapshot ?? stableSnapshot;
  const debug = displayedSnapshot?.context_debug;
  const maxChars = experimental.contextExplorerMaxChars;
  const providerRequest = normalizeWireRequest(debug?.provider_request);
  const pactTree = debug?.pact ?? null;
  const overseerSnapshot = debug?.overseer ?? null;
  const visibleOverseerEvents = useMemo(
    () =>
      overseerEvents.filter((event) => {
        const eventSessionId = stringValue(event.session_id);
        if (!effectiveSessionId || !eventSessionId) return followsCurrentSession;
        return eventSessionId === effectiveSessionId;
      }),
    [effectiveSessionId, followsCurrentSession, overseerEvents],
  );
  const overseerLifecycleText = formatOverseerLifecycleText(
    visibleOverseerEvents,
    runtime.overseerStatus ?? null,
    maxChars,
  );
  const overseerRequests = useMemo(
    () => extractOverseerRequests(overseerSnapshot, []),
    [overseerSnapshot],
  );
  const overseerRequestsText = overseerRequests.length
    ? formatDebugValue(overseerRequests, maxChars)
    : "";
  const requestPayload = providerRequest?.request ?? null;
  const selectedRequestIndex = numberValue(
    objectValue(debug?.provider_request_source)?.selected_request_index,
  );
  const requestTokenSummary = useMemo(
    () =>
      summarizeActualRequestTokens(
        requestPayload,
        latestOutboundRequestMetrics(debug?.provider_request_log, selectedRequestIndex),
      ),
    [debug?.provider_request_log, requestPayload, selectedRequestIndex],
  );
  const tokenTimeline = useMemo(
    () =>
      buildRequestTokenTimeline(
        debug?.provider_request_log,
        requestPayload,
        requestTokenSummary,
      ),
    [debug?.provider_request_log, requestPayload, requestTokenSummary],
  );
  const tokenTimelineText = useMemo(
    () => formatTokenTimelineText(tokenTimeline, displayedSnapshot, maxChars),
    [displayedSnapshot, maxChars, tokenTimeline],
  );
  const transactionTraces = useMemo(
    () => extractTransactionTraceStats(debug?.transaction_traces),
    [debug?.transaction_traces],
  );
  const transactionTraceText = useMemo(
    () => formatTransactionTraceText(transactionTraces),
    [transactionTraces],
  );
  const runtimeVariables = useMemo(
    () => buildRuntimeVariableRows(debug?.argument_values, debug?.argument_sources),
    [debug?.argument_sources, debug?.argument_values],
  );
  const runtimeVariablesText = useMemo(
    () => formatRuntimeVariablesText(runtimeVariables),
    [runtimeVariables],
  );
  const busMessages = useMemo(
    () => buildBusMessageRows(debug?.bus_messages),
    [debug?.bus_messages],
  );
  const busMessagesText = useMemo(
    () => formatBusMessagesText(busMessages),
    [busMessages],
  );
  const annotatedRequestPayload = useMemo(
    () => annotateActualRequestWithTokenCounts(requestPayload, requestTokenSummary),
    [requestPayload, requestTokenSummary],
  );
  const pactText = formatPactDebugValue(debug, maxChars);
  const requestText = formatDebugValue(
    annotatedRequestPayload ?? requestPayload,
    maxChars,
  );
  const traditionalPactPayload = useMemo(
    () => buildTraditionalSnapshotPayload(displayedSnapshot),
    [displayedSnapshot],
  );
  const traditionalPactText = formatDebugValue(traditionalPactPayload, maxChars);
  const pactMessages = useMemo(
    () => extractPactComparableMessages(pactTree),
    [pactTree],
  );
  const normalizedPactStats = useMemo(
    () => extractNormalizedPactStats(debug?.normalized_pact),
    [debug?.normalized_pact],
  );
  const currentTextTokenSummary = useMemo(
    () => summarizeCurrentTextTokens(displayedSnapshot, pactMessages),
    [displayedSnapshot, pactMessages],
  );
  const scaffoldTokenStats = useMemo(
    () => extractScaffoldTokenStats(displayedSnapshot),
    [displayedSnapshot],
  );
  const componentProjectionStats = useMemo(
    () => extractComponentProjectionStats(debug),
    [debug],
  );
  const componentProjectionText = useMemo(
    () =>
      formatComponentProjectionText(
        componentProjectionStats,
        debug?.component_transactions ?? [],
      ),
    [componentProjectionStats, debug?.component_transactions],
  );
  const dashboardStats = useMemo(
    () =>
      buildContextDashboardStats({
        events: visibleOverseerEvents,
        overseerRequests,
        providerRequest,
        snapshot: displayedSnapshot,
        tokenTimeline,
      }),
    [
      displayedSnapshot,
      overseerRequests,
      providerRequest,
      tokenTimeline,
      visibleOverseerEvents,
    ],
  );
  const dashboardText = useMemo(
    () =>
      formatDashboardText({
        stats: dashboardStats,
        snapshot: displayedSnapshot,
        sessionId: effectiveSessionId,
        normalizedPactStats,
        scaffoldTokenStats,
      }),
    [
      dashboardStats,
      displayedSnapshot,
      effectiveSessionId,
      normalizedPactStats,
      scaffoldTokenStats,
    ],
  );
  const requestMessages = useMemo(
    () => extractRequestComparableMessages(requestPayload),
    [requestPayload],
  );
  const comparisonText = useMemo(
    () => formatComparisonDebugValue(pactMessages, requestMessages, maxChars),
    [maxChars, pactMessages, requestMessages],
  );
  const [activeTab, setActiveTab] = useState<
    | "dashboard"
    | "context"
    | "compare"
    | "tokens"
    | "components"
    | "variables"
    | "bus"
    | "overseer"
  >("dashboard");
  const [pactViewMode, setPactViewMode] = useState<"realtime" | "traditional">(
    "realtime",
  );
  const [expandAllTrees, setExpandAllTrees] = useState(false);
  const pactPaneTitle =
    pactViewMode === "realtime" ? "Realtime PACT" : "Traditional Snapshot";
  const pactPaneSubtitle =
    pactViewMode === "realtime"
      ? "The live XML-shaped context substrate Lens is holding."
      : "The classic ContextSnapshot shape used by the app shell.";
  const pactPaneText =
    pactViewMode === "realtime" ? pactText : traditionalPactText;
  const canDetach =
    !windowMode &&
    typeof window !== "undefined" &&
    canOpenContextExplorerWindow();
  const latestHistoryIndex = historySnapshots.length > 0
    ? historySnapshots[historySnapshots.length - 1].index
    : null;
  const navigationIndex = inspectedIndex ?? latestHistoryIndex;
  const snapshotLabel = inspectedIndex == null
    ? "live"
    : `${inspectedIndex + 1}/${historySnapshots.length}`;
  const report = buildDebugReport({
    snapshot: displayedSnapshot,
    sessionId: effectiveSessionId,
    inFlight: runtime.inFlight,
    messages: displayedSnapshot?.messages?.length ?? runtime.messageCount,
    toolCalls: runtime.toolCallCount,
    pending: runtime.pendingCount,
    queuedAdds: runtime.queuedAddCount,
    queuedRemovals: runtime.queuedRemovalCount,
    activeProfile: runtime.activeProfileId,
    windowMode,
  });

  useEffect(() => {
    let cleanup: (() => void) | undefined;
    onOverseerEvent((event) => {
      setOverseerEvents((previous) => appendOverseerEvent(previous, event));
    }).then((unlisten) => {
      cleanup = unlisten;
    });
    return () => cleanup?.();
  }, []);

  useEffect(() => {
    let cancelled = false;
    setHistorySnapshots([]);
    setInspectedIndex(null);
    setInspectedSnapshot(null);
    const sessionId = effectiveSessionId;
    if (!sessionId) return;
    void listRewindSnapshots(sessionId)
      .then((result) => {
        if (!cancelled) setHistorySnapshots(result.snapshots);
      })
      .catch((e) => {
        console.warn("[context-explorer] snapshot history unavailable", e);
      });
    return () => {
      cancelled = true;
    };
  }, [effectiveSessionId]);

  useEffect(() => {
    let cancelled = false;
    let cleanup: (() => void) | undefined;
    const refreshSessions = () => {
      void listSessions()
        .then((result) => {
          if (cancelled) return;
          setSessionOptions(result.sessions);
        })
        .catch((e) => {
          console.warn("[context-explorer] session list unavailable", e);
        });
    };
    refreshSessions();
    subscribe("sessions_changed", refreshSessions).then((unlisten) => {
      cleanup = unlisten;
    });
    return () => {
      cancelled = true;
      cleanup?.();
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    if (!effectiveSessionId || inspectedIndex != null) return;
    void getContextExplorerSnapshot("current", effectiveSessionId)
      .then((snapshot) => {
        if (!cancelled) setInspectedSnapshot(snapshot);
      })
      .catch((e) => {
        console.warn("[context-explorer] live snapshot unavailable", e);
        void runtime.refreshContext()
          .then((snapshot) => {
            if (!cancelled && snapshot) {
              setInspectedSnapshot(snapshot);
            }
          })
          .catch((refreshError) => {
            console.warn("[context-explorer] live fallback unavailable", refreshError);
          });
      });
    return () => {
      cancelled = true;
    };
  }, [effectiveSessionId, runtime.snapshot, inspectedIndex, runtime.refreshContext]);

  useEffect(() => {
    if (inspectedIndex == null) {
      setInspectedSnapshot(null);
    }
  }, [effectiveSessionId, runtime.snapshot, inspectedIndex]);

  const copyText = (label: string, text: string) => {
    void navigator.clipboard?.writeText(text).then(() => {
      setCopied(label);
      window.setTimeout(() => setCopied(null), 1200);
    });
  };

  const refresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    setRefreshError(null);
    try {
      if (inspectedIndex != null) {
        const snapshot = await getContextExplorerSnapshot(
          inspectedIndex,
          effectiveSessionId,
        );
        setInspectedSnapshot(snapshot);
      } else {
        const fallbackSnapshot = followsCurrentSession
          ? await runtime.refreshContext()
          : null;
        try {
          const snapshot = await getContextExplorerSnapshot("current", effectiveSessionId);
          setInspectedSnapshot(snapshot);
        } catch (liveSnapshotError) {
          if (fallbackSnapshot) {
            setInspectedSnapshot(fallbackSnapshot);
            return;
          }
          throw liveSnapshotError;
        }
      }
      if (effectiveSessionId) {
        try {
          const result = await listRewindSnapshots(effectiveSessionId);
          setHistorySnapshots(result.snapshots);
        } catch (e) {
          console.warn("[context-explorer] snapshot history refresh failed", e);
        }
      }
    } catch (e) {
      setRefreshError(String(e));
    } finally {
      setRefreshing(false);
    }
  };

  const inspectSnapshotIndex = async (index: number) => {
    if (refreshing) return;
    setRefreshing(true);
    setRefreshError(null);
    try {
      const snapshot = await getContextExplorerSnapshot(index, effectiveSessionId);
      setInspectedIndex(index);
      setInspectedSnapshot(snapshot);
    } catch (e) {
      setRefreshError(String(e));
    } finally {
      setRefreshing(false);
    }
  };

  const inspectLiveSnapshot = () => {
    setInspectedIndex(null);
    setInspectedSnapshot(null);
  };

  const selectSession = (value: string) => {
    setExplicitSessionId(value === "__current__" ? null : value);
    setInspectedIndex(null);
    setInspectedSnapshot(null);
    setRefreshError(null);
  };

  const detachToWindow = async () => {
    try {
      await openContextExplorerWindow();
    } catch (e) {
      setContextExplorerDetached(false);
      setRefreshError(String(e));
    }
  };

  const attachToPanel = async () => {
    setContextExplorerDetached(false);
    try {
      if (window.lensElectron?.windowCommand) {
        await window.lensElectron.windowCommand("close");
      } else {
        window.close();
      }
    } catch (e) {
      setRefreshError(String(e));
    }
  };

  return (
    <PanelSurface className="min-w-0 overflow-hidden">
      <div className="flex h-10 shrink-0 items-center gap-2 border-b px-3">
        <FileJson2 className="size-4 text-muted-foreground" />
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-medium">
            Context Explorer{windowMode ? " Window" : ""}
          </div>
        </div>
        <label
          className="flex h-7 max-w-[280px] items-center gap-1 rounded-md border border-border/70 bg-background/60 px-2 text-[11px] text-muted-foreground"
          title={
            followsCurrentSession
              ? "Following the current Lens session"
              : "Pinned to a specific session"
          }
        >
          <span className="shrink-0 uppercase tracking-wide">
            {followsCurrentSession ? "Current" : "Pinned"}
          </span>
          <select
            value={explicitSessionId ?? "__current__"}
            onChange={(event) => selectSession(event.target.value)}
            className="h-6 min-w-0 max-w-48 cursor-pointer appearance-none bg-transparent font-mono text-foreground outline-none"
            aria-label="Context Explorer session"
          >
            <option value="__current__">
              Current session{runtime.sessionId ? ` · ${shortSessionLabel(runtime.sessionId)}` : ""}
            </option>
            {sessionOptions.map((session) => (
              <option key={session.id} value={session.id}>
                {session.title || shortSessionLabel(session.id)} · {shortSessionLabel(session.id)}
              </option>
            ))}
          </select>
        </label>
        {runtime.inFlight && (
          <span className="rounded-full bg-secondary px-2 py-0.5 text-[11px] text-muted-foreground">
            live
          </span>
        )}
        {refreshError && (
          <span
            title={refreshError}
            className="max-w-40 truncate rounded-full bg-destructive/10 px-2 py-0.5 text-[11px] text-destructive"
          >
            refresh failed
          </span>
        )}
        <button
          type="button"
          title="Refresh context snapshot"
          aria-label="Refresh context snapshot"
          onClick={() => void refresh()}
          className="flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50"
          disabled={refreshing}
        >
          <RefreshCw className={`size-3.5 ${refreshing ? "animate-spin" : ""}`} />
        </button>
        <div className="flex h-7 items-center rounded-md border border-border/70 bg-background/50 text-[11px] text-muted-foreground">
          <button
            type="button"
            title="Previous context snapshot"
            aria-label="Previous context snapshot"
            onClick={() => {
              if (navigationIndex != null) {
                void inspectSnapshotIndex(Math.max(0, navigationIndex - 1));
              }
            }}
            disabled={navigationIndex == null || navigationIndex <= 0 || refreshing}
            className="flex size-7 items-center justify-center rounded-l-md hover:bg-accent hover:text-foreground disabled:opacity-40"
          >
            <ChevronLeft className="size-3.5" />
          </button>
          <button
            type="button"
            title="Return Context Explorer to live context"
            aria-label="Return Context Explorer to live context"
            onClick={inspectLiveSnapshot}
            className="min-w-16 border-x border-border/70 px-2 font-mono hover:bg-accent hover:text-foreground"
          >
            {snapshotLabel}
          </button>
          <button
            type="button"
            title="Next context snapshot"
            aria-label="Next context snapshot"
            onClick={() => {
              if (navigationIndex != null && latestHistoryIndex != null) {
                const nextIndex = navigationIndex + 1;
                if (nextIndex > latestHistoryIndex) inspectLiveSnapshot();
                else void inspectSnapshotIndex(nextIndex);
              }
            }}
            disabled={
              inspectedIndex == null ||
              latestHistoryIndex == null ||
              inspectedIndex >= latestHistoryIndex ||
              refreshing
            }
            className="flex size-7 items-center justify-center rounded-r-md hover:bg-accent hover:text-foreground disabled:opacity-40"
          >
            <ChevronRight className="size-3.5" />
          </button>
        </div>
        {canDetach && (
          <button
            type="button"
            title="Detach Context Explorer to a separate window"
            aria-label="Detach Context Explorer to a separate window"
            onClick={() => void detachToWindow()}
            className="flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <ExternalLink className="size-3.5" />
          </button>
        )}
        {windowMode && (
          <button
            type="button"
            title="Attach Context Explorer back to the side panel"
            aria-label="Attach Context Explorer back to the side panel"
            onClick={() => void attachToPanel()}
            className="flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <PanelRight className="size-3.5" />
          </button>
        )}
        <button
          type="button"
          title="Copy debug report"
          aria-label="Copy debug report"
          onClick={() => copyText("report", report)}
          className="flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <Copy className="size-3.5" />
        </button>
      </div>

      {!experimental.contextExplorerEnabled ? (
        <div className="flex flex-1 items-center justify-center px-6 text-center text-sm text-muted-foreground">
          Context comparison is disabled in Settings.
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-auto p-3">
          <RuntimeSummary
            snapshot={displayedSnapshot}
            sessionId={effectiveSessionId}
            inFlight={runtime.inFlight}
            messageCount={displayedSnapshot?.messages?.length ?? runtime.messageCount}
            toolCallCount={runtime.toolCallCount}
            pendingCount={runtime.pendingCount}
            queuedAddCount={runtime.queuedAddCount}
            queuedRemovalCount={runtime.queuedRemovalCount}
            activeProfileId={runtime.activeProfileId}
            currentTextTokenSummary={currentTextTokenSummary}
            normalizedPactStats={normalizedPactStats}
            artifactSource={debug?.source ?? null}
            copied={copied === "report"}
            windowMode={windowMode}
          />

          {experimental.contextExplorerShowMetadata && (
            <WireRequestSummary
              request={providerRequest}
              tokenSummary={requestTokenSummary}
            />
          )}

          <div className="mb-3 flex min-w-[760px] items-end gap-2 border-b border-border/70">
            <div className="flex gap-1">
              <ContextExplorerTabButton
                active={activeTab === "dashboard"}
                onClick={() => setActiveTab("dashboard")}
              >
                Dashboard
              </ContextExplorerTabButton>
              <ContextExplorerTabButton
                active={activeTab === "context"}
                onClick={() => setActiveTab("context")}
              >
                PACT / Request
              </ContextExplorerTabButton>
              <ContextExplorerTabButton
                active={activeTab === "compare"}
                onClick={() => setActiveTab("compare")}
              >
                Compare
              </ContextExplorerTabButton>
              <ContextExplorerTabButton
                active={activeTab === "tokens"}
                onClick={() => setActiveTab("tokens")}
              >
                Tokens
              </ContextExplorerTabButton>
              <ContextExplorerTabButton
                active={activeTab === "components"}
                onClick={() => setActiveTab("components")}
              >
                Components
              </ContextExplorerTabButton>
              <ContextExplorerTabButton
                active={activeTab === "variables"}
                onClick={() => setActiveTab("variables")}
              >
                Variables
              </ContextExplorerTabButton>
              <ContextExplorerTabButton
                active={activeTab === "bus"}
                onClick={() => setActiveTab("bus")}
              >
                Bus
              </ContextExplorerTabButton>
              <ContextExplorerTabButton
                active={activeTab === "overseer"}
                onClick={() => setActiveTab("overseer")}
              >
                Overseer
              </ContextExplorerTabButton>
            </div>
            <button
              type="button"
              title={expandAllTrees ? "Compact context trees" : "Expand all context trees"}
              aria-label={expandAllTrees ? "Compact context trees" : "Expand all context trees"}
              onClick={() => setExpandAllTrees((expanded) => !expanded)}
              className={`mb-1 h-7 shrink-0 rounded-md border px-2 text-[11px] transition-colors ${
                expandAllTrees
                  ? "border-sky-500/50 bg-sky-500/10 text-sky-200"
                  : "border-border/70 text-muted-foreground hover:bg-accent/50 hover:text-foreground"
              }`}
            >
              {expandAllTrees ? "Compact" : "Expand all"}
            </button>
            {activeTab === "context" && (
              <div className="mb-1 ml-auto flex h-7 shrink-0 items-center rounded-md border border-border/70 bg-background/40 p-0.5 text-[11px]">
                <button
                  type="button"
                  onClick={() => setPactViewMode("realtime")}
                  className={`h-6 rounded px-2 transition-colors ${
                    pactViewMode === "realtime"
                      ? "bg-accent text-foreground"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  Realtime PACT
                </button>
                <button
                  type="button"
                  onClick={() => setPactViewMode("traditional")}
                  className={`h-6 rounded px-2 transition-colors ${
                    pactViewMode === "traditional"
                      ? "bg-accent text-foreground"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  Traditional
                </button>
              </div>
            )}
          </div>

          {activeTab === "dashboard" ? (
            <ContextDashboard
              stats={dashboardStats}
              snapshot={displayedSnapshot}
              sessionId={effectiveSessionId}
              inFlight={runtime.inFlight}
              tokenTimeline={tokenTimeline}
              overseerEvents={visibleOverseerEvents}
              overseerStatus={runtime.overseerStatus ?? null}
              scaffoldTokenStats={scaffoldTokenStats}
              normalizedPactStats={normalizedPactStats}
              transactionTraces={transactionTraces}
              artifactSource={debug?.source ?? null}
              text={dashboardText}
              copied={copied === "dashboard"}
              onCopy={(text) => copyText("dashboard", text)}
            />
          ) : activeTab === "context" ? (
            <div className="grid min-w-[760px] grid-cols-2 gap-3">
              <DebugPane
                title={pactPaneTitle}
                subtitle={pactPaneSubtitle}
                text={pactPaneText}
                empty={
                  pactViewMode === "realtime"
                    ? "No PACT snapshot is available yet."
                    : "No traditional snapshot is available yet."
                }
                onCopy={(text) => copyText("pact", text)}
                copied={copied === "pact"}
                renderContent={
                  pactViewMode === "realtime" ? (
                    <PactDebugContent
                      value={pactTree}
                      fallbackText={pactText}
                      expandAll={expandAllTrees}
                    />
                  ) : (
                    <RequestJsonDebugContent
                      value={traditionalPactPayload}
                      fallbackText={traditionalPactText}
                      tokenSummary={null}
                      expandAll={expandAllTrees}
                    />
                  )
                }
              />
              <DebugPane
                title="Actual Request"
                subtitle={requestTokenSummary
                  ? `The redacted post-interceptor provider payload · ${formatTokenCount(requestTokenSummary.totalTokens)} tokens est`
                  : "The redacted post-interceptor provider payload."}
                text={requestText}
                empty="No provider request captured yet. Send a message to populate this side."
                onCopy={(text) => copyText("request", text)}
                copied={copied === "request"}
                renderContent={
                  <RequestJsonDebugContent
                    value={annotatedRequestPayload ?? requestPayload}
                    fallbackText={requestText}
                    tokenSummary={requestTokenSummary}
                    expandAll={expandAllTrees}
                  />
                }
              />
            </div>
          ) : activeTab === "compare" ? (
            <DebugPane
              title="PACT Text vs Request"
              subtitle="Message-turn text from the PACT tree beside the provider payload text that was actually sent."
              text={comparisonText}
              empty="No comparable PACT messages or provider request messages are available yet."
              onCopy={(text) => copyText("compare", text)}
              copied={copied === "compare"}
              renderContent={
                <ComparisonDebugContent
                  pactMessages={pactMessages}
                  requestMessages={requestMessages}
                />
              }
            />
          ) : activeTab === "tokens" ? (
            <div className="min-w-[760px] space-y-3">
              <div className="grid grid-cols-[minmax(0,1.2fr)_minmax(320px,0.8fr)] gap-3">
                <DebugPane
                  title="Tokens Over Time"
                  subtitle="Per outbound provider request, estimated from captured payload text plus reported session usage when available."
                  text={tokenTimelineText}
                  empty="No request token timeline is available yet."
                  onCopy={(text) => copyText("tokens", text)}
                  copied={copied === "tokens"}
                  renderContent={
                    <TokenTimelineContent
                      points={tokenTimeline}
                      usage={displayedSnapshot?.usage ?? null}
                      fallbackText={tokenTimelineText}
                    />
                  }
                />
                <DashboardPanel
                  title="Scaffold Tokens"
                  subtitle="Rendered scaffold XML contribution to current context"
                >
                  <ScaffoldTokenBreakdown stats={scaffoldTokenStats} />
                </DashboardPanel>
              </div>
              {transactionTraces.length > 0 && (
              <DebugPane
                title="Transaction Trace"
                subtitle="Authored, preflight, provider, response, post-response, and final PACT phases."
                text={transactionTraceText}
                empty="No transaction trace rows captured yet."
                onCopy={(text) => copyText("trace", text)}
                copied={copied === "trace"}
                renderContent={<TransactionTraceContent traces={transactionTraces} />}
              />
              )}
            </div>
          ) : activeTab === "components" ? (
            <div className="min-w-[760px] space-y-3">
              <DashboardPanel
                title="Component Projection"
                subtitle="PACT-owned component state and projection sizes"
              >
                <ComponentProjectionTable stats={componentProjectionStats} />
              </DashboardPanel>
              <DebugPane
                title="Component Transactions"
                subtitle="Component mutations committed into the current PACT projection"
                text={componentProjectionText}
                empty="No PACT component projection is available yet."
                onCopy={(text) => copyText("components", text)}
                copied={copied === "components"}
                renderContent={
                  <RequestJsonDebugContent
                    value={{
                      components: objectValue(debug?.component_projection)?.components ?? [],
                      component_transactions: debug?.component_transactions ?? [],
                    }}
                    fallbackText={componentProjectionText}
                    tokenSummary={null}
                    expandAll={expandAllTrees}
                  />
                }
              />
            </div>
          ) : activeTab === "variables" ? (
            <DebugPane
              title="Resolved Variables"
              subtitle="Read-only runtime parameters and template variables, after profile defaults and inheritance."
              text={runtimeVariablesText}
              empty="No resolved runtime variables captured yet."
              onCopy={(text) => copyText("variables", text)}
              copied={copied === "variables"}
              renderContent={<RuntimeVariablesContent rows={runtimeVariables} />}
            />
          ) : activeTab === "bus" ? (
            <DebugPane
              title="Runtime Bus"
              subtitle="Derived Egregore runtime messages: tools, scaffolds, auxiliary wakes, and boundary-owned context mutations."
              text={busMessagesText}
              empty="No runtime bus messages captured yet."
              onCopy={(text) => copyText("bus", text)}
              copied={copied === "bus"}
              renderContent={<BusMessagesContent rows={busMessages} />}
            />
          ) : (
            <div className="grid min-w-[760px] grid-cols-2 gap-3">
              <DebugPane
                title="Overseer Lifecycle"
                subtitle="Wake, decision, intervention, skip, and error events for the auxiliary."
                text={overseerLifecycleText}
                empty="No Overseer lifecycle events captured yet."
                onCopy={(text) => copyText("overseer-lifecycle", text)}
                copied={copied === "overseer-lifecycle"}
                renderContent={
                  <OverseerLifecycleContent
                    events={visibleOverseerEvents}
                    status={runtime.overseerStatus ?? null}
                    snapshot={overseerSnapshot}
                    fallbackText={overseerLifecycleText}
                  />
                }
              />
              <DebugPane
                title="Overseer Requests"
                subtitle="Provider requests emitted by the auxiliary runtime, separate from core chat."
                text={overseerRequestsText}
                empty="No Overseer provider requests captured yet."
                onCopy={(text) => copyText("overseer-requests", text)}
                copied={copied === "overseer-requests"}
                renderContent={
                  <ProviderRequestLogContent
                    value={overseerRequests}
                    fallbackText={overseerRequestsText}
                    expandAll={expandAllTrees}
                  />
                }
              />
            </div>
          )}
        </div>
      )}
    </PanelSurface>
  );
}

function ContextExplorerTabButton({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`-mb-px rounded-t-md border border-transparent px-3 py-1.5 text-xs transition-colors ${
        active
          ? "border-border border-b-background bg-background text-foreground"
          : "text-muted-foreground hover:bg-accent/50 hover:text-foreground"
      }`}
    >
      {children}
    </button>
  );
}

interface RuntimeVariableRow {
  group: string;
  key: string;
  value: unknown;
  source: string;
  description?: string;
}

interface BusMessageRow {
  id: string;
  seq: number | null;
  kind: string;
  lane: string;
  source: string;
  target: string;
  boundary: string;
  title: string;
  status: string;
  summary: string;
}

function buildBusMessageRows(rawRows: unknown): BusMessageRow[] {
  if (!Array.isArray(rawRows)) return [];
  return rawRows
    .map((raw): BusMessageRow | null => {
      const row = objectValue(raw);
      if (!row) return null;
      return {
        id: stringValue(row.id) ?? "",
        seq: numberValue(row.seq),
        kind: stringValue(row.kind) ?? "runtime.message",
        lane: stringValue(row.lane) ?? "runtime",
        source: stringValue(row.source) ?? "-",
        target: stringValue(row.target) ?? "-",
        boundary: stringValue(row.boundary) ?? "-",
        title: stringValue(row.title) ?? stringValue(row.kind) ?? "message",
        status: stringValue(row.status) ?? "-",
        summary: stringValue(row.summary) ?? "",
      };
    })
    .filter((row): row is BusMessageRow => row != null)
    .sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
}

function formatBusMessagesText(rows: BusMessageRow[]): string {
  if (rows.length === 0) return "";
  return rows
    .map((row) =>
      [
        `#${row.seq ?? "-"}`,
        row.lane,
        row.kind,
        row.title,
        row.status !== "-" ? `status=${row.status}` : "",
        row.boundary !== "-" ? `boundary=${row.boundary}` : "",
        row.summary ? `summary=${row.summary}` : "",
      ]
        .filter(Boolean)
        .join(" · "),
    )
    .join("\n");
}

function BusMessagesContent({ rows }: { rows: BusMessageRow[] }) {
  if (rows.length === 0) {
    return (
      <div className="flex flex-1 items-center justify-center px-6 text-center text-sm text-muted-foreground">
        No runtime bus messages captured yet.
      </div>
    );
  }

  return (
    <div className="min-h-0 flex-1 overflow-auto bg-background/40 p-2 text-xs">
      <div className="min-w-[980px] overflow-hidden rounded-md border border-border/70">
        <div className="grid grid-cols-[76px_100px_220px_160px_120px_180px_1fr] gap-2 border-b border-border bg-card px-2 py-1.5 text-[10px] uppercase tracking-wide text-muted-foreground">
          <span>Seq</span>
          <span>Lane</span>
          <span>Kind</span>
          <span>Title</span>
          <span>Status</span>
          <span>Boundary</span>
          <span>Summary</span>
        </div>
        {rows.map((row) => (
          <div
            key={row.id || `${row.seq}:${row.kind}`}
            className="grid grid-cols-[76px_100px_220px_160px_120px_180px_1fr] gap-2 border-b border-border/50 px-2 py-1.5 last:border-b-0"
          >
            <span className="font-mono text-yellow-200">{row.seq ?? "-"}</span>
            <span className="font-mono text-sky-200">{row.lane}</span>
            <span className="truncate font-mono text-muted-foreground">{row.kind}</span>
            <span className="truncate font-mono text-foreground">{row.title}</span>
            <span className="truncate font-mono text-[10px] text-muted-foreground">
              {row.status}
            </span>
            <span className="truncate font-mono text-[10px] text-muted-foreground">
              {row.boundary}
            </span>
            <span className="truncate text-muted-foreground">{row.summary || "-"}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

function buildRuntimeVariableRows(
  rawValues: unknown,
  rawSources: unknown,
): RuntimeVariableRow[] {
  const values = objectValue(rawValues);
  const sources = objectValue(rawSources);
  if (!values) return [];

  const rows: RuntimeVariableRow[] = [];
  const pushRecord = (
    group: string,
    record: Record<string, unknown> | null,
    sourceFallback = "runtime",
  ) => {
    if (!record) return;
    for (const [key, value] of Object.entries(record)) {
      if (key === "model_surface" && value && typeof value === "object") continue;
      rows.push({
        group,
        key,
        value,
        source: stringValue(sources?.[group]) ?? sourceFallback,
      });
    }
  };

  pushRecord("agent", objectValue(values.agent), "agent.config");

  const auxiliaries = objectValue(objectValue(values.auxiliaries)?.auxiliaries);
  if (auxiliaries) {
    for (const [kind, rawAux] of Object.entries(auxiliaries)) {
      pushRecord(`auxiliary.${kind}`, objectValue(rawAux), "auxiliary.runtime");
    }
  }

  const scaffolds = objectValue(values.scaffolds)?.scaffolds;
  if (Array.isArray(scaffolds)) {
    for (const scaffold of scaffolds) {
      const record = objectValue(scaffold);
      const type = stringValue(record?.type) ?? stringValue(record?.name) ?? "scaffold";
      pushRecord(`scaffold.${type}`, record, "scaffold.runtime");
    }
  }

  const templateVariables = objectValue(values.overseer_template_variables);
  if (templateVariables) {
    for (const [key, raw] of Object.entries(templateVariables)) {
      const record = objectValue(raw);
      rows.push({
        group: "overseer.template",
        key,
        value: record ? record.value : raw,
        source:
          stringValue(record?.source) ??
          stringValue(sources?.overseer_template_variables) ??
          "agent.state",
        description: stringValue(record?.description) ?? "",
      });
    }
  }

  return rows;
}

function formatRuntimeVariablesText(rows: RuntimeVariableRow[]): string {
  if (rows.length === 0) return "";
  const groups = new Map<string, RuntimeVariableRow[]>();
  for (const row of rows) {
    groups.set(row.group, [...(groups.get(row.group) ?? []), row]);
  }
  const lines: string[] = [];
  for (const [group, groupRows] of groups) {
    lines.push(`[${group}]`);
    for (const row of groupRows) {
      const description = row.description ? ` # ${row.description}` : "";
      lines.push(`${row.key} = ${formatRuntimeVariableValue(row.value)} (${row.source})${description}`);
    }
    lines.push("");
  }
  return lines.join("\n").trim();
}

function formatRuntimeVariableValue(value: unknown): string {
  if (value == null || value === "") return "default";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function RuntimeVariablesContent({ rows }: { rows: RuntimeVariableRow[] }) {
  if (rows.length === 0) {
    return (
      <div className="flex flex-1 items-center justify-center px-6 text-center text-sm text-muted-foreground">
        No resolved runtime variables captured yet.
      </div>
    );
  }

  const groups = new Map<string, RuntimeVariableRow[]>();
  for (const row of rows) {
    groups.set(row.group, [...(groups.get(row.group) ?? []), row]);
  }

  return (
    <div className="min-h-0 flex-1 overflow-auto bg-background/40 p-3">
      <div className="grid gap-3 xl:grid-cols-2">
        {Array.from(groups.entries()).map(([group, groupRows]) => (
          <section key={group} className="min-w-0 rounded-lg border bg-card">
            <div className="border-b px-3 py-2">
              <h3 className="font-mono text-xs text-foreground">{group}</h3>
              <p className="text-[11px] text-muted-foreground">
                {groupRows.length} resolved value{groupRows.length === 1 ? "" : "s"}
              </p>
            </div>
            <div className="divide-y divide-border/70">
              {groupRows.map((row) => (
                <div
                  key={`${row.group}:${row.key}`}
                  className="grid grid-cols-[180px_minmax(0,1fr)] gap-3 px-3 py-2 text-xs"
                >
                  <div className="min-w-0">
                    <div className="truncate font-mono text-[11px] text-sky-200">
                      {row.key}
                    </div>
                    <div className="truncate text-[10px] text-muted-foreground">
                      {row.source}
                    </div>
                  </div>
                  <div className="min-w-0">
                    <div className="break-words font-mono text-[11px] leading-5 text-foreground">
                      {formatRuntimeVariableValue(row.value)}
                    </div>
                    {row.description ? (
                      <div className="mt-1 text-[11px] leading-4 text-muted-foreground">
                        {row.description}
                      </div>
                    ) : null}
                  </div>
                </div>
              ))}
            </div>
          </section>
        ))}
      </div>
    </div>
  );
}

function ContextDashboard({
  artifactSource,
  copied,
  inFlight,
  normalizedPactStats,
  onCopy,
  overseerEvents,
  overseerStatus,
  scaffoldTokenStats,
  sessionId,
  snapshot,
  stats,
  text,
  tokenTimeline,
  transactionTraces,
}: {
  artifactSource: string | null;
  copied: boolean;
  inFlight: boolean;
  normalizedPactStats: NormalizedPactStats | null;
  onCopy: (text: string) => void;
  overseerEvents: OverseerEvent[];
  overseerStatus: ContextExplorerRuntime["overseerStatus"];
  scaffoldTokenStats: ScaffoldTokenStat[];
  sessionId: string | null;
  snapshot: ContextSnapshot | null;
  stats: ContextDashboardStats;
  text: string;
  tokenTimeline: TokenTimelinePoint[];
  transactionTraces: TransactionTraceStat[];
}) {
  return (
    <section className="min-w-[760px] space-y-3">
      <div className="flex min-h-10 items-center justify-between gap-3 rounded-lg border bg-card px-3 py-2">
        <div className="min-w-0">
          <h2 className="text-sm font-medium">Context Dashboard</h2>
          <p className="truncate text-[11px] text-muted-foreground">
            Session runtime, request volume, token movement, PACT storage, and auxiliary supervision.
          </p>
        </div>
        <button
          type="button"
          title="Copy dashboard report"
          aria-label="Copy dashboard report"
          onClick={() => onCopy(text)}
          className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          {copied ? (
            <span className="text-[10px] text-[var(--lens-accent)]">OK</span>
          ) : (
            <Copy className="size-3.5" />
          )}
        </button>
      </div>

      <div className="grid grid-cols-4 gap-2 text-xs">
        <DashboardMetric label="Runtime" value={inFlight ? "in flight" : "idle"} tone={inFlight ? "warn" : "good"} />
        <DashboardMetric label="Session" value={sessionId ?? "-"} />
        <DashboardMetric label="Cycle" value={stringValue(snapshot?.episode) ?? "-"} />
        <DashboardMetric label="Provider" value={snapshot?.provider ?? "-"} />
        <DashboardMetric label="Core requests" value={formatNumber(stats.coreRequestCount)} tone={stats.coreRequestCount > 1 ? "warn" : "neutral"} />
        <DashboardMetric label="Provider calls" value={stats.coreProviderCalls != null ? formatNumber(stats.coreProviderCalls) : "-"} />
        <DashboardMetric label="Outbound calls" value={stats.coreOutboundCalls != null ? formatNumber(stats.coreOutboundCalls) : "-"} />
        <DashboardMetric label="Request captured" value={stats.requestCaptured ? "yes" : "no"} tone={stats.requestCaptured ? "good" : "warn"} />
        <DashboardMetric label="Tokens timeline" value={`${formatTokenCount(stats.totalTimelineTokens)} est`} />
        <DashboardMetric label="Input / Output" value={`${formatTokenCount(stats.totalInputTokens)} ↑ / ${formatTokenCount(stats.totalOutputTokens)} ↓`} />
        <DashboardMetric label="Session total" value={snapshot?.usage ? `${formatTokenCount(snapshot.usage.total)} tokens` : "-"} />
        <DashboardMetric label="Loaded tokens" value={snapshot?.usage ? `${formatTokenCount(snapshot.usage.loaded)} est` : "-"} />
        <DashboardMetric label="Overseer requests" value={formatNumber(stats.overseerRequestCount)} tone={stats.overseerRequestCount > 0 ? "aux" : "neutral"} />
        <DashboardMetric label="Overseer wakes" value={formatNumber(stats.overseerWakeCount)} tone={stats.overseerWakeCount > 0 ? "aux" : "neutral"} />
        <DashboardMetric label="Interventions" value={formatNumber(stats.overseerInterventionCount)} tone={stats.overseerInterventionCount > 0 ? "warn" : "neutral"} />
        <DashboardMetric label="Breakpoints" value={formatNumber(stats.overseerBreakpointCount)} tone={stats.overseerBreakpointCount > 0 ? "warn" : "neutral"} />
      </div>

      <div className="grid grid-cols-[minmax(0,1.2fr)_minmax(0,0.8fr)] gap-3">
        <DashboardPanel title="Tokens Over Time" subtitle="Captured request payload estimates">
          <MiniTokenChart points={tokenTimeline} />
        </DashboardPanel>
        <DashboardPanel title="PACT Footprint" subtitle={artifactSource ?? "snapshot artifact"}>
          <div className="grid grid-cols-2 gap-2 text-xs">
            <DashboardMetric label="Nodes" value={normalizedPactStats ? formatNumber(normalizedPactStats.nodeCount) : "-"} />
            <DashboardMetric label="Blobs" value={normalizedPactStats ? formatNumber(normalizedPactStats.blobCount) : "-"} />
            <DashboardMetric
              label="Normalized"
              value={normalizedPactStats ? formatByteCount(normalizedPactStats.normalizedBytes) : "-"}
            />
            <DashboardMetric
              label="Original"
              value={normalizedPactStats ? formatByteCount(normalizedPactStats.originalBytes) : "-"}
            />
          </div>
        </DashboardPanel>
      </div>

      <DashboardPanel
        title="Scaffold Tokens"
        subtitle="Rendered scaffold XML contribution to the current context"
      >
        <ScaffoldTokenBreakdown stats={scaffoldTokenStats} />
      </DashboardPanel>

      <DashboardPanel
        title="Transaction Phases"
        subtitle="Committed trace rows behind this Context Explorer view"
      >
        <TransactionTraceMini traces={transactionTraces} />
      </DashboardPanel>

      <div className="grid grid-cols-2 gap-3">
        <DashboardPanel title="Overseer" subtitle="Auxiliary request and intervention surface">
          <div className="space-y-2 text-xs">
            <div className="rounded-md border border-amber-300/25 bg-amber-300/10 px-3 py-2">
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium text-amber-100">
                  {overseerStatus?.label ?? "No active overseer"}
                </span>
                <span className="font-mono text-[10px] text-amber-100/70">
                  {overseerStatus ? formatOverseerTime(overseerStatus.timestamp) : "-"}
                </span>
              </div>
              {overseerStatus?.detail ? (
                <div className="mt-1 text-[11px] text-amber-100/75">
                  {overseerStatus.detail}
                </div>
              ) : null}
            </div>
            <div className="grid grid-cols-3 gap-2">
              <DashboardMetric label="Requests" value={formatNumber(stats.overseerRequestCount)} tone="aux" />
              <DashboardMetric label="Wakes" value={formatNumber(stats.overseerWakeCount)} tone="aux" />
              <DashboardMetric label="Errors" value={formatNumber(stats.overseerErrorCount)} tone={stats.overseerErrorCount > 0 ? "bad" : "neutral"} />
            </div>
          </div>
        </DashboardPanel>

        <DashboardPanel title="Breakpoints / Interventions" subtitle="Pause, block, boundary, and steering signals">
          {overseerEvents.length === 0 ? (
            <div className="flex min-h-28 items-center justify-center rounded-md border border-border/60 bg-background/40 text-xs text-muted-foreground">
              No auxiliary lifecycle events captured yet.
            </div>
          ) : (
            <div className="max-h-56 space-y-1.5 overflow-auto text-xs">
              {overseerEvents.slice(-6).map((event, index) => (
                <div
                  key={`${overseerEventKey(event)}-${index}`}
                  className="rounded-md border border-border/60 bg-background/45 px-2 py-1.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className={overseerPhaseClass(event.phase)}>
                      {event.phase || "event"}
                    </span>
                    <span className="font-mono text-[10px] text-muted-foreground">
                      {formatOverseerTime(event.timestamp_ms)}
                    </span>
                  </div>
                  <div className="mt-1 truncate text-muted-foreground">
                    {event.reason || event.kind || event.trigger_id || "auxiliary event"}
                  </div>
                </div>
              ))}
            </div>
          )}
        </DashboardPanel>
      </div>
    </section>
  );
}

function TransactionTraceMini({ traces }: { traces: TransactionTraceStat[] }) {
  if (traces.length === 0) {
    return (
      <div className="flex min-h-24 items-center justify-center rounded-md border border-border/60 bg-background/40 text-xs text-muted-foreground">
        No transaction trace rows captured yet.
      </div>
    );
  }
  const phaseCounts = traces.reduce<Record<string, number>>((acc, trace) => {
    acc[trace.phase] = (acc[trace.phase] ?? 0) + 1;
    return acc;
  }, {});
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap gap-1.5">
        {Object.entries(phaseCounts).map(([phase, count]) => (
          <span
            key={phase}
            className="rounded-full border border-border/70 bg-background/60 px-2 py-0.5 font-mono text-[10px] text-muted-foreground"
          >
            {phase} {count}
          </span>
        ))}
      </div>
      <div className="max-h-44 overflow-auto rounded-md border border-border/60 bg-background/40">
        {traces.slice(-8).map((trace) => (
          <div
            key={trace.id}
            className="grid grid-cols-[72px_minmax(0,1fr)_auto] gap-2 border-b border-border/50 px-2 py-1.5 text-xs last:border-b-0"
          >
            <span className="font-mono text-yellow-200">
              #{trace.transactionIndex ?? "-"}
            </span>
            <span className="truncate text-muted-foreground">{trace.phase}</span>
            <span className="font-mono text-[10px] text-muted-foreground">
              {[
                trace.hasProviderRequest ? "req" : "",
                trace.hasProviderResponse ? "res" : "",
                trace.hasPact ? "pact" : "",
              ].filter(Boolean).join(" / ") || "-"}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

function TransactionTraceContent({ traces }: { traces: TransactionTraceStat[] }) {
  if (traces.length === 0) {
    return (
      <div className="flex flex-1 items-center justify-center px-6 text-center text-sm text-muted-foreground">
        No transaction trace rows captured yet.
      </div>
    );
  }
  return (
    <div className="min-h-0 flex-1 overflow-auto bg-background/40 p-2 text-xs">
      <div className="min-w-[840px] overflow-hidden rounded-md border border-border/70">
        <div className="grid grid-cols-[88px_180px_180px_1fr_120px] gap-2 border-b border-border bg-card px-2 py-1.5 text-[10px] uppercase tracking-wide text-muted-foreground">
          <span>Index</span>
          <span>Phase</span>
          <span>Turn</span>
          <span>Refs</span>
          <span>Created</span>
        </div>
        {traces.map((trace) => (
          <div
            key={trace.id}
            className="grid grid-cols-[88px_180px_180px_1fr_120px] gap-2 border-b border-border/50 px-2 py-1.5 last:border-b-0"
          >
            <span className="font-mono text-yellow-200">
              {trace.transactionIndex ?? "-"}
            </span>
            <span className="font-mono text-foreground">{trace.phase}</span>
            <span className="truncate font-mono text-muted-foreground">
              {trace.turnId ?? "-"}
            </span>
            <span className="truncate font-mono text-muted-foreground">
              {[
                trace.hasPact ? "PACT" : "",
                trace.hasProviderRequest ? "provider request" : "",
                trace.hasProviderResponse ? "provider response" : "",
                trace.eventCount ? `${trace.eventCount} events` : "",
                trace.mutationCount ? `${trace.mutationCount} mutations` : "",
              ].filter(Boolean).join(" · ") || "-"}
            </span>
            <span className="truncate font-mono text-[10px] text-muted-foreground">
              {trace.createdAt ?? "-"}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

function ComponentProjectionTable({ stats }: { stats: ComponentProjectionStat[] }) {
  if (stats.length === 0) {
    return (
      <div className="flex min-h-32 items-center justify-center rounded-md border border-border/60 bg-background/40 text-xs text-muted-foreground">
        No PACT component projection is available yet.
      </div>
    );
  }
  return (
    <div className="overflow-hidden rounded-md border border-border/70 text-xs">
      <div className="grid grid-cols-[minmax(180px,1fr)_150px_90px_90px_90px_90px] gap-2 border-b border-border bg-background/50 px-2 py-1.5 text-[10px] uppercase tracking-wide text-muted-foreground">
        <span>Component</span>
        <span>Kind</span>
        <span>Rev</span>
        <span>State</span>
        <span>Projection</span>
        <span>Total</span>
      </div>
      {stats.map((stat) => (
        <div
          key={stat.id}
          className="grid grid-cols-[minmax(180px,1fr)_150px_90px_90px_90px_90px] gap-2 border-b border-border/50 px-2 py-1.5 last:border-b-0"
        >
          <span className="min-w-0 truncate font-mono text-foreground" title={stat.id}>
            {stat.id}
          </span>
          <span className="truncate font-mono text-muted-foreground" title={stat.kind}>
            {stat.kind}
          </span>
          <span className="font-mono text-muted-foreground">
            {stat.revision ?? "-"}
          </span>
          <span className="font-mono text-sky-200">
            {formatTokenCount(stat.stateTokens)}
          </span>
          <span className="font-mono text-amber-200">
            {formatTokenCount(stat.projectionTokens)}
          </span>
          <span className="font-mono text-foreground">
            {formatTokenCount(stat.totalTokens)}
          </span>
        </div>
      ))}
    </div>
  );
}

function DashboardMetric({
  label,
  tone = "neutral",
  value,
}: {
  label: string;
  tone?: "neutral" | "good" | "warn" | "bad" | "aux";
  value: string;
}) {
  const toneClass =
    tone === "good"
      ? "text-emerald-300"
      : tone === "warn"
        ? "text-amber-200"
        : tone === "bad"
          ? "text-destructive"
          : tone === "aux"
            ? "text-yellow-200"
            : "text-foreground";
  return (
    <div className="min-w-0 rounded-md border bg-card px-2 py-1.5">
      <div className="text-[10px] uppercase tracking-wide text-muted-foreground">
        {label}
      </div>
      <div className={`mt-0.5 truncate font-mono text-[11px] ${toneClass}`}>
        {value}
      </div>
    </div>
  );
}

function DashboardPanel({
  children,
  subtitle,
  title,
}: {
  children: ReactNode;
  subtitle: string;
  title: string;
}) {
  return (
    <section className="min-w-0 rounded-lg border bg-card">
      <div className="border-b px-3 py-2">
        <h3 className="text-sm font-medium">{title}</h3>
        <p className="truncate text-[11px] text-muted-foreground">{subtitle}</p>
      </div>
      <div className="p-3">{children}</div>
    </section>
  );
}

function MiniTokenChart({ points }: { points: TokenTimelinePoint[] }) {
  if (points.length === 0) {
    return (
      <div className="flex min-h-40 items-center justify-center rounded-md border border-border/60 bg-background/40 text-xs text-muted-foreground">
        No token timeline captured yet.
      </div>
    );
  }
  const maxTokens = Math.max(1, ...points.map((point) => point.totalTokens));
  return (
    <div className="space-y-2">
      <div className="flex h-40 items-end gap-1.5 rounded-md border border-border/60 bg-background/40 px-2 py-2">
        {points.slice(-40).map((point) => {
          const height = `${Math.max(4, Math.round((point.totalTokens / maxTokens) * 100))}%`;
          return (
            <div
              key={`${point.index}-${point.turnId ?? "turn"}-${point.capturedAt ?? "time"}`}
              title={`${point.label}: ${formatTokenCount(point.totalTokens)} tokens`}
              className="flex min-w-2 flex-1 items-end"
            >
              <div
                className="w-full rounded-t bg-[var(--lens-accent)] opacity-80"
                style={{ height }}
              />
            </div>
          );
        })}
      </div>
      <div className="grid grid-cols-2 gap-2 text-xs">
        {points.slice(-4).map((point) => (
          <div
            key={`legend-${point.index}-${point.turnId ?? "turn"}`}
            className="rounded-md border border-border/60 bg-background/40 px-2 py-1"
          >
            <div className="truncate font-mono text-[11px] text-foreground">
              {point.label}
            </div>
            <div className="truncate text-[10px] text-muted-foreground">
              {formatTokenCount(point.inputTokens)} ↑ / {formatTokenCount(point.outputTokens)} ↓
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

function ScaffoldTokenBreakdown({ stats }: { stats: ScaffoldTokenStat[] }) {
  if (stats.length === 0) {
    return (
      <div className="flex min-h-28 items-center justify-center rounded-md border border-border/60 bg-background/40 text-xs text-muted-foreground">
        No scaffold token counts are available for this snapshot.
      </div>
    );
  }

  const total = stats.reduce((sum, stat) => sum + stat.tokens, 0);
  const maxTokens = Math.max(1, ...stats.map((stat) => stat.tokens));

  return (
    <div className="space-y-2 text-xs">
      <div className="grid grid-cols-3 gap-2">
        <DashboardMetric label="Total" value={`${formatTokenCount(total)} est`} />
        <DashboardMetric label="Scaffolds" value={formatNumber(stats.length)} />
        <DashboardMetric
          label="Largest"
          value={`${stats[0]?.label ?? "-"} ${stats[0] ? formatTokenCount(stats[0].tokens) : ""}`.trim()}
          tone={stats[0]?.tokens > 8000 ? "warn" : "neutral"}
        />
      </div>
      <div className="max-h-64 space-y-1.5 overflow-auto rounded-md border border-border/60 bg-background/35 p-2">
        {stats.map((stat) => {
          const width = `${Math.max(2, Math.round((stat.tokens / maxTokens) * 100))}%`;
          const percent = total > 0 ? Math.round((stat.tokens / total) * 100) : 0;
          return (
            <div
              key={`${stat.id}-${stat.type}-${stat.coord}`}
              title={`${stat.summary || stat.type} · ${stat.coord || "no coord"} · ${stat.source}`}
              className="rounded-md border border-border/50 bg-card/60 px-2 py-1.5"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="truncate font-medium">{stat.label}</div>
                  <div className="truncate font-mono text-[10px] text-muted-foreground">
                    {stat.id} {stat.coord ? `· ${stat.coord}` : ""} · {stat.source}
                  </div>
                </div>
                <div className="shrink-0 text-right font-mono text-[11px]">
                  <div>{formatTokenCount(stat.tokens)} est</div>
                  <div className="text-[10px] text-muted-foreground">{percent}%</div>
                </div>
              </div>
              <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-muted/50">
                <div
                  className="h-full rounded-full bg-[var(--lens-accent)]"
                  style={{ width }}
                />
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function RuntimeSummary({
  snapshot,
  sessionId,
  inFlight,
  messageCount,
  toolCallCount,
  pendingCount,
  queuedAddCount,
  queuedRemovalCount,
  activeProfileId,
  currentTextTokenSummary,
  normalizedPactStats,
  artifactSource,
  copied,
  windowMode,
}: {
  snapshot: ContextSnapshot | null;
  sessionId: string | null;
  inFlight: boolean;
  messageCount: number;
  toolCallCount: number;
  pendingCount: number;
  queuedAddCount: number;
  queuedRemovalCount: number;
  activeProfileId: string | null;
  currentTextTokenSummary: CurrentTextTokenSummary | null;
  normalizedPactStats: NormalizedPactStats | null;
  artifactSource: string | null;
  copied: boolean;
  windowMode: boolean;
}) {
  return (
    <div className="mb-3 grid grid-cols-4 gap-2 text-xs">
      <SummaryCell label="Surface" value={windowMode ? "window" : "side panel"} />
      <SummaryCell label="Session" value={sessionId ?? "-"} />
      <SummaryCell label="Profile" value={activeProfileId ?? "-"} />
      <SummaryCell label="Provider" value={snapshot?.provider ?? "-"} />
      <SummaryCell label="Episode" value={stringValue(snapshot?.episode) ?? "-"} />
      <SummaryCell label="Runtime" value={inFlight ? "in flight" : "idle"} />
      <SummaryCell label="Messages" value={String(messageCount)} />
      <SummaryCell label="Tools" value={String(toolCallCount)} />
      <SummaryCell
        label="Current tokens"
        value={currentTextTokenSummary ? `${formatTokenCount(currentTextTokenSummary.totalTokens)} est` : "-"}
      />
      <SummaryCell
        label="Current chars"
        value={currentTextTokenSummary ? formatNumber(currentTextTokenSummary.totalChars) : "-"}
      />
      <SummaryCell label="Queued" value={String(pendingCount)} />
      <SummaryCell label="Context adds" value={`${queuedAddCount} pending`} />
      <SummaryCell
        label="Context removes"
        value={`${queuedRemovalCount} pending`}
      />
      <SummaryCell
        label="Current source"
        value={currentTextTokenSummary ? currentTextTokenSummary.source : "-"}
      />
      <SummaryCell label="Context source" value={artifactSource ?? "-"} />
      <SummaryCell
        label="PACT nodes"
        value={normalizedPactStats ? formatNumber(normalizedPactStats.nodeCount) : "-"}
      />
      <SummaryCell
        label="PACT blobs"
        value={normalizedPactStats ? formatNumber(normalizedPactStats.blobCount) : "-"}
      />
      <SummaryCell
        label="PACT bytes"
        value={normalizedPactStats
          ? `${formatByteCount(normalizedPactStats.normalizedBytes)} / ${formatByteCount(normalizedPactStats.originalBytes)}`
          : "-"}
      />
      <SummaryCell label="Copied" value={copied ? "debug report" : "-"} />
    </div>
  );
}

function WireRequestSummary({
  request,
  tokenSummary,
}: {
  request: WireRequestSnapshot | null;
  tokenSummary: RequestTokenSummary | null;
}) {
  const capturedAt =
    typeof request?.captured_at === "number"
      ? new Date(request.captured_at * 1000).toLocaleTimeString()
      : null;
  const largestMessage = tokenSummary?.messages.reduce<RequestMessageTokenStat | null>(
    (largest, message) => (!largest || message.tokens > largest.tokens ? message : largest),
    null,
  );

  return (
    <div className="mb-3 grid grid-cols-4 gap-2 text-xs">
      <SummaryCell label="Provider" value={stringValue(request?.provider) ?? "-"} />
      <SummaryCell label="Messages" value={stringValue(request?.message_count) ?? "-"} />
      <SummaryCell label="Tools" value={stringValue(request?.tool_count) ?? "-"} />
      <SummaryCell label="Captured" value={capturedAt ?? "-"} />
      <SummaryCell
        label="Req tokens"
        value={tokenSummary ? `${formatTokenCount(tokenSummary.totalTokens)} est` : "-"}
      />
      <SummaryCell
        label="Req chars"
        value={tokenSummary ? formatNumber(tokenSummary.totalChars) : "-"}
      />
      <SummaryCell
        label="Largest message"
        value={largestMessage ? `${largestMessage.label} ${formatTokenCount(largestMessage.tokens)}` : "-"}
      />
      <SummaryCell
        label="Token source"
        value={tokenSummary ? "actual request" : "-"}
      />
    </div>
  );
}

function SummaryCell({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0 rounded-md border bg-card px-2 py-1.5">
      <div className="text-[10px] uppercase tracking-wide text-muted-foreground">
        {label}
      </div>
      <div className="mt-0.5 truncate font-mono text-[11px]">{value}</div>
    </div>
  );
}

function DebugPane({
  title,
  subtitle,
  text,
  empty,
  copied,
  onCopy,
  renderContent,
}: {
  title: string;
  subtitle: string;
  text: string;
  empty: string;
  copied: boolean;
  onCopy: (text: string) => void;
  renderContent?: ReactNode;
}) {
  const hasText = text.trim().length > 0 && text !== "null";

  return (
    <section className="flex min-h-[520px] min-w-0 flex-col overflow-hidden rounded-lg border bg-card">
      <div className="flex min-h-12 shrink-0 items-center gap-2 border-b px-3">
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-sm font-medium">{title}</h2>
          <p className="truncate text-[11px] text-muted-foreground">{subtitle}</p>
        </div>
        {hasText && (
          <button
            type="button"
            title={`Copy ${title}`}
            aria-label={`Copy ${title}`}
            onClick={() => onCopy(text)}
            className="flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            {copied ? (
              <span className="text-[10px] text-[var(--lens-accent)]">OK</span>
            ) : (
              <Copy className="size-3.5" />
            )}
          </button>
        )}
      </div>
      {hasText ? (
        renderContent ?? (
          <pre className="min-h-0 flex-1 overflow-auto p-3 font-mono text-[11px] leading-5 text-muted-foreground">
            {text}
          </pre>
        )
      ) : (
        <div className="flex flex-1 items-center justify-center px-6 text-center text-sm text-muted-foreground">
          {empty}
        </div>
      )}
    </section>
  );
}

function PactDebugContent({
  expandAll,
  value,
  fallbackText,
}: {
  expandAll: boolean;
  value: unknown;
  fallbackText: string;
}) {
  if (!value || typeof value !== "object") {
    return (
      <pre className="min-h-0 flex-1 overflow-auto p-3 font-mono text-[11px] leading-5 text-muted-foreground">
        {fallbackText}
      </pre>
    );
  }

  return (
    <div className="min-h-0 flex-1 overflow-auto bg-background/40 p-2 font-mono text-[11px] leading-5">
      <PactXmlNode
        key={expandAll ? "expanded" : "default"}
        node={value as Record<string, unknown>}
        depth={0}
        root
        expandAll={expandAll}
      />
    </div>
  );
}

function RequestJsonDebugContent({
  expandAll,
  value,
  fallbackText,
  tokenSummary,
}: {
  expandAll: boolean;
  value: unknown;
  fallbackText: string;
  tokenSummary: RequestTokenSummary | null;
}) {
  if (value == null) {
    return (
      <pre className="min-h-0 flex-1 overflow-auto p-3 font-mono text-[11px] leading-5 text-muted-foreground">
        {fallbackText}
      </pre>
    );
  }

  return (
    <div className="min-h-0 flex-1 overflow-auto bg-background/40 p-2 font-mono text-[11px] leading-5">
      {tokenSummary && <RequestTokenBreakdown summary={tokenSummary} />}
      <JsonValueNode
        key={expandAll ? "expanded" : "default"}
        value={value}
        depth={0}
        root
        expandAll={expandAll}
      />
    </div>
  );
}

function ComparisonDebugContent({
  pactMessages,
  requestMessages,
}: {
  pactMessages: ComparableContextMessage[];
  requestMessages: ComparableContextMessage[];
}) {
  const rowCount = Math.max(pactMessages.length, requestMessages.length);
  if (rowCount === 0) {
    return (
      <div className="flex flex-1 items-center justify-center px-6 text-center text-sm text-muted-foreground">
        No comparable message text is available yet.
      </div>
    );
  }

  return (
    <div className="min-h-0 flex-1 overflow-auto bg-background/40 p-2 text-xs">
      <div className="grid min-w-[980px] grid-cols-2 gap-3">
        <ComparisonColumnHeader
          title="PACT Message Turns"
          count={pactMessages.length}
          subtitle="Text collected from MessageTurn nodes before provider adaptation."
        />
        <ComparisonColumnHeader
          title="Provider Request"
          count={requestMessages.length}
          subtitle="Text collected from the captured outbound request payload."
        />
        {Array.from({ length: rowCount }, (_, index) => (
          <ComparisonRow
            key={index}
            pact={pactMessages[index]}
            request={requestMessages[index]}
            index={index}
          />
        ))}
      </div>
    </div>
  );
}

function ComparisonColumnHeader({
  count,
  subtitle,
  title,
}: {
  count: number;
  subtitle: string;
  title: string;
}) {
  return (
    <div className="sticky top-0 z-10 rounded-md border border-border bg-card/95 px-3 py-2 shadow-sm">
      <div className="flex items-center justify-between gap-3">
        <span className="font-medium text-foreground">{title}</span>
        <span className="rounded bg-secondary px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
          {count}
        </span>
      </div>
      <div className="mt-0.5 text-[11px] text-muted-foreground">{subtitle}</div>
    </div>
  );
}

function ComparisonRow({
  index,
  pact,
  request,
}: {
  index: number;
  pact?: ComparableContextMessage;
  request?: ComparableContextMessage;
}) {
  const pactText = normalizeComparableText(pact?.text ?? "");
  const requestText = normalizeComparableText(request?.text ?? "");
  const exact = Boolean(pactText && requestText && pactText === requestText);
  const missing = !pact || !request;
  const tone = missing
    ? "border-amber-500/30"
    : exact
      ? "border-emerald-500/30"
      : "border-border/70";

  return (
    <>
      <ComparisonMessageCard
        message={pact}
        index={index}
        side="pact"
        tone={tone}
        exact={exact}
      />
      <ComparisonMessageCard
        message={request}
        index={index}
        side="request"
        tone={tone}
        exact={exact}
      />
    </>
  );
}

function ComparisonMessageCard({
  exact,
  index,
  message,
  side,
  tone,
}: {
  exact: boolean;
  index: number;
  message?: ComparableContextMessage;
  side: "pact" | "request";
  tone: string;
}) {
  if (!message) {
    return (
      <div className={`min-h-28 rounded-md border ${tone} bg-card/35 p-3 text-muted-foreground`}>
        <div className="font-mono text-[10px] uppercase tracking-wide">
          {side} #{index}
        </div>
        <div className="mt-6 text-center text-xs">No matching message.</div>
      </div>
    );
  }

  return (
    <div className={`min-h-28 rounded-md border ${tone} bg-card/70 p-3`}>
      <div className="mb-2 flex min-w-0 items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="truncate font-medium text-foreground">
            {message.label}
            <span className="ml-2 text-muted-foreground">{message.role}</span>
          </div>
          {message.id && (
            <div className="truncate font-mono text-[10px] text-muted-foreground">
              {message.id}
            </div>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1 font-mono text-[10px] text-muted-foreground">
          <span>{formatTokenCount(message.tokens)} tok</span>
          <span>·</span>
          <span>{formatNumber(message.chars)} ch</span>
          {exact && <span className="text-emerald-400">same</span>}
        </div>
      </div>
      <pre className="max-h-80 overflow-auto whitespace-pre-wrap rounded border border-border/60 bg-background/60 p-2 font-mono text-[11px] leading-5 text-foreground/85">
        {message.text || "(empty)"}
      </pre>
    </div>
  );
}

function RequestTokenBreakdown({ summary }: { summary: RequestTokenSummary }) {
  return (
    <details
      className="mb-2 rounded-md border border-border/70 bg-card/80 px-2 py-1.5"
      open
    >
      <summary className="cursor-pointer list-none text-[11px] text-muted-foreground">
        <span className="text-foreground">
          {formatTokenCount(summary.totalTokens)} tokens est
        </span>
        <span className="mx-1">·</span>
        <span>{summary.messages.length} request messages</span>
        <span className="mx-1">·</span>
        <span>{formatNumber(summary.totalChars)} chars</span>
      </summary>
      <div className="mt-1.5 max-h-40 overflow-auto rounded border border-border/60 bg-background/50">
        {summary.messages.map((message) => (
          <div
            key={`${message.source}-${message.index}`}
            className="grid grid-cols-[minmax(5rem,0.9fr)_minmax(4rem,0.7fr)_minmax(5rem,0.7fr)_minmax(4rem,0.7fr)] gap-2 border-b border-border/40 px-2 py-1 last:border-b-0"
          >
            <span className="truncate text-sky-300">{message.label}</span>
            <span className="truncate text-muted-foreground">{message.role}</span>
            <span className="truncate text-amber-300">
              {formatTokenCount(message.tokens)} tok
            </span>
            <span className="truncate text-muted-foreground">
              {message.parts} {message.parts === 1 ? "part" : "parts"}
            </span>
          </div>
        ))}
      </div>
      <div className="mt-1 text-[10px] text-muted-foreground">{summary.note}</div>
    </details>
  );
}

function TokenTimelineContent({
  fallbackText,
  points,
  usage,
}: {
  fallbackText: string;
  points: TokenTimelinePoint[];
  usage: ContextSnapshot["usage"] | null;
}) {
  if (points.length === 0) {
    return (
      <pre className="min-h-0 flex-1 overflow-auto p-3 font-mono text-[11px] leading-5 text-muted-foreground">
        {fallbackText}
      </pre>
    );
  }

  const maxTokens = Math.max(1, ...points.map((point) => point.totalTokens));
  const totalInput = points.reduce((sum, point) => sum + point.inputTokens, 0);
  const totalOutput = points.reduce((sum, point) => sum + point.outputTokens, 0);
  const total = totalInput + totalOutput;
  const peak = points.reduce((best, point) =>
    point.totalTokens > best.totalTokens ? point : best,
  points[0]);

  return (
    <div className="min-h-0 flex-1 overflow-auto bg-background/40 p-3 text-xs">
      <div className="mb-3 grid min-w-[760px] grid-cols-4 gap-2">
        <SummaryCell label="Requests" value={formatNumber(points.length)} />
        <SummaryCell
          label="Timeline tokens"
          value={`${formatTokenCount(total)} est`}
        />
        <SummaryCell
          label="Input / Output"
          value={`${formatTokenCount(totalInput)} ↑ / ${formatTokenCount(totalOutput)} ↓`}
        />
        <SummaryCell
          label="Peak request"
          value={`${peak.label} ${formatTokenCount(peak.totalTokens)}`}
        />
        <SummaryCell
          label="Session input"
          value={usage ? `${formatTokenCount(usage.input)} ↑` : "-"}
        />
        <SummaryCell
          label="Session output"
          value={usage ? `${formatTokenCount(usage.output)} ↓` : "-"}
        />
        <SummaryCell
          label="Session total"
          value={usage ? `${formatTokenCount(usage.total)} tokens` : "-"}
        />
        <SummaryCell
          label="Provider calls"
          value={usage?.provider_requests != null ? formatNumber(usage.provider_requests) : "-"}
        />
      </div>

      <div className="min-w-[760px] rounded-lg border border-border/70 bg-card/50">
        {points.map((point) => {
          const width = `${Math.max(3, Math.round((point.totalTokens / maxTokens) * 100))}%`;
          return (
            <div
              key={`${point.index}-${point.turnId ?? "turn"}-${point.capturedAt ?? "time"}`}
              className="grid grid-cols-[8rem_minmax(14rem,1fr)_9rem_8rem] items-center gap-3 border-b border-border/50 px-3 py-2 last:border-b-0"
            >
              <div className="min-w-0">
                <div className="truncate font-mono text-[11px] text-foreground">
                  {point.label}
                </div>
                <div className="truncate text-[10px] text-muted-foreground">
                  {formatTimelineMeta(point)}
                </div>
              </div>
              <div className="min-w-0">
                <div className="h-2 overflow-hidden rounded-full bg-muted">
                  <div
                    className="h-full rounded-full bg-[var(--lens-accent)]"
                    style={{ width }}
                  />
                </div>
                <div className="mt-1 truncate text-[10px] text-muted-foreground">
                  {point.messages} {point.messages === 1 ? "message" : "messages"}
                  <span className="mx-1">·</span>
                  {formatNumber(point.chars)} chars
                  {point.estimated && (
                    <>
                      <span className="mx-1">·</span>
                      estimated
                    </>
                  )}
                </div>
              </div>
              <div className="font-mono text-[11px]">
                <span className="text-emerald-300">
                  {formatTokenCount(point.inputTokens)} ↑
                </span>
                <span className="mx-1 text-muted-foreground">/</span>
                <span className="text-rose-300">
                  {formatTokenCount(point.outputTokens)} ↓
                </span>
              </div>
              <div className="text-right font-mono text-[11px] text-amber-200">
                {formatTokenCount(point.totalTokens)} tokens
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function ProviderRequestLogContent({
  expandAll,
  value,
  fallbackText,
}: {
  expandAll: boolean;
  value: unknown[];
  fallbackText: string;
}) {
  if (value.length === 0) {
    return (
      <pre className="min-h-0 flex-1 overflow-auto p-3 font-mono text-[11px] leading-5 text-muted-foreground">
        {fallbackText}
      </pre>
    );
  }

  return (
    <div className="min-h-0 flex-1 space-y-2 overflow-auto bg-background/40 p-2 text-xs">
      {value.map((request, index) => (
        <OverseerRequestCard
          key={`${index}-${expandAll ? "expanded" : "collapsed"}`}
          expandAll={expandAll}
          index={index}
          request={request}
        />
      ))}
    </div>
  );
}

function OverseerRequestCard({
  expandAll,
  index,
  request,
}: {
  expandAll: boolean;
  index: number;
  request: unknown;
}) {
  const envelope = objectValue(request);
  const payload = envelope ? providerPayloadForOverseerCard(envelope) ?? request : request;
  const payloadRoot = objectValue(payload);
  const messages = overseerRequestMessages(payload);
  const provider =
    stringValue(envelope?.provider) ??
    stringValue(payloadRoot?.provider) ??
    stringValue(payloadRoot?.model) ??
    "provider";
  const cycle =
    numberValue(envelope?.cycle) ??
    numberValue(envelope?.episode) ??
    numberValue(envelope?.message_cycle) ??
    numberValue(payloadRoot?.cycle) ??
    null;
  const messageLabel =
    messages.length === 1 ? "1 message" : `${messages.length} messages`;

  return (
    <details
      className="group overflow-hidden rounded-md border border-border/70 bg-card/70"
      open={expandAll}
    >
      <summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-2 text-xs">
        <span className="inline-block w-3 text-muted-foreground transition-transform group-open:rotate-90">
          ›
        </span>
        <span className="font-medium text-foreground">Request {index + 1}</span>
        <span className="rounded bg-amber-300/15 px-1.5 py-0.5 font-mono text-[10px] text-amber-200">
          Overseer
        </span>
        <span className="text-muted-foreground">{messageLabel}</span>
        <span className="ml-auto truncate font-mono text-[10px] text-muted-foreground">
          {cycle != null ? `cycle ${cycle} · ` : ""}
          {provider}
        </span>
      </summary>
      <div className="border-t border-border/70 p-2">
        {messages.length > 0 ? (
          <div className="space-y-2">
            {messages.map((message, messageIndex) => (
              <OverseerRequestMessage
                key={`${message.role}-${message.label}-${messageIndex}`}
                expandAll={expandAll}
                message={message}
              />
            ))}
          </div>
        ) : (
          <div className="rounded-md border border-border/60 bg-background/50 p-2 font-mono text-[11px] leading-5">
            <JsonValueNode
              value={payload}
              depth={0}
              root
              expandAll={expandAll}
            />
          </div>
        )}
        <details className="mt-2 rounded-md border border-border/60 bg-background/40">
          <summary className="cursor-pointer list-none px-2 py-1.5 font-mono text-[10px] text-muted-foreground hover:text-foreground">
            raw request
          </summary>
          <div className="border-t border-border/60 p-2 font-mono text-[11px] leading-5">
            <JsonValueNode
              value={request}
              depth={0}
              root
              expandAll={expandAll}
            />
          </div>
        </details>
      </div>
    </details>
  );
}

interface OverseerMessageView {
  label: string;
  role: string;
  text: string;
}

function OverseerRequestMessage({
  expandAll,
  message,
}: {
  expandAll: boolean;
  message: OverseerMessageView;
}) {
  const sections = splitXmlishSections(message.text);
  return (
    <details
      className="group overflow-hidden rounded-md border border-border/60 bg-background/45"
      open={expandAll}
    >
      <summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-2">
        <span className="inline-block w-3 text-muted-foreground transition-transform group-open:rotate-90">
          ›
        </span>
        <span className="font-medium text-foreground">{message.role}</span>
        <span className="font-mono text-[10px] text-muted-foreground">
          {message.label}
        </span>
        <span className="ml-auto font-mono text-[10px] text-muted-foreground">
          {message.text.length.toLocaleString()} chars
        </span>
      </summary>
      <div className="space-y-1.5 border-t border-border/60 p-2">
        {sections.length > 0 ? (
          sections.map((section, index) => (
            <XmlishSection
              key={`${section.label}-${index}`}
              expandAll={expandAll}
              section={section}
              depth={0}
            />
          ))
        ) : (
          <pre className="max-h-72 overflow-auto whitespace-pre-wrap rounded border border-border/50 bg-card/50 p-2 font-mono text-[11px] leading-5 text-muted-foreground">
            {message.text}
          </pre>
        )}
      </div>
    </details>
  );
}

interface XmlishSectionData {
  kind: "tag" | "text";
  label: string;
  attrs?: string;
  text: string;
}

function XmlishSection({
  depth,
  expandAll,
  section,
}: {
  depth: number;
  expandAll: boolean;
  section: XmlishSectionData;
}) {
  if (section.kind === "text") {
    return (
      <pre className="max-h-56 overflow-auto whitespace-pre-wrap rounded border border-border/50 bg-card/40 p-2 font-mono text-[11px] leading-5 text-muted-foreground">
        {section.text.trim()}
      </pre>
    );
  }

  const children = depth < 3 ? splitXmlishSections(section.text) : [];
  const hasChildren = children.length > 0;
  return (
    <details
      className="group overflow-hidden rounded-md border border-amber-300/20 bg-amber-300/[0.04]"
      open={expandAll}
    >
      <summary className="flex cursor-pointer list-none items-center gap-2 px-2 py-1.5">
        <span className="inline-block w-3 text-amber-200/70 transition-transform group-open:rotate-90">
          ›
        </span>
        <span className="font-mono text-[11px] font-medium text-amber-100">
          {section.label}
        </span>
        {section.attrs ? (
          <span className="truncate font-mono text-[10px] text-amber-100/50">
            {section.attrs.trim()}
          </span>
        ) : null}
        <span className="ml-auto font-mono text-[10px] text-muted-foreground">
          {section.text.length.toLocaleString()} chars
        </span>
      </summary>
      <div className="space-y-1.5 border-t border-amber-300/15 p-2">
        {hasChildren ? (
          children.map((child, index) => (
            <XmlishSection
              key={`${child.label}-${index}`}
              depth={depth + 1}
              expandAll={expandAll}
              section={child}
            />
          ))
        ) : (
          <pre className="max-h-72 overflow-auto whitespace-pre-wrap rounded border border-border/50 bg-card/50 p-2 font-mono text-[11px] leading-5 text-muted-foreground">
            {section.text.trim()}
          </pre>
        )}
      </div>
    </details>
  );
}

function overseerRequestMessages(request: unknown): OverseerMessageView[] {
  const root = objectValue(request);
  if (!root) return [];

  const messages: OverseerMessageView[] = [];
  const system = root.system ?? root.system_instruction ?? root.systemInstruction;
  const systemText = textFromRequestPayload(system);
  if (systemText.trim()) {
    messages.push({ label: "system", role: "system", text: systemText });
  }

  const requestMessages = arrayValueForOverseerCard(root.messages);
  if (requestMessages.length > 0) {
    requestMessages.forEach((message, index) => {
      const text = textFromRequestPayload(requestMessagePayloadForOverseerCard(message));
      if (text.trim()) {
        messages.push({
          label: `#${index}`,
          role: requestMessageRoleForOverseerCard(message),
          text,
        });
      }
    });
    return messages;
  }

  const contents = arrayValueForOverseerCard(root.contents);
  if (contents.length > 0) {
    contents.forEach((content, index) => {
      const text = textFromRequestPayload(requestMessagePayloadForOverseerCard(content));
      if (text.trim()) {
        messages.push({
          label: `content ${index}`,
          role: requestMessageRoleForOverseerCard(content),
          text,
        });
      }
    });
    return messages;
  }

  const nestedRequest = objectValue(root.request);
  if (nestedRequest) return overseerRequestMessages(nestedRequest);

  return messages;
}

function arrayValueForOverseerCard(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function providerPayloadForOverseerCard(record: Record<string, unknown>): unknown {
  return record.request ?? record.provider_request ?? record.payload ?? record.body ?? null;
}

function requestMessageRoleForOverseerCard(value: unknown): string {
  const record = objectValue(value);
  return stringValue(record?.role) ?? stringValue(record?.author) ?? "message";
}

function requestMessagePayloadForOverseerCard(value: unknown): unknown {
  const record = objectValue(value);
  if (!record) return value;
  return record.content ?? record.parts ?? record.message ?? record.text ?? value;
}

function textFromRequestPayload(value: unknown): string {
  if (value == null) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (Array.isArray(value)) {
    return value.map(textFromRequestPayload).filter(Boolean).join("\n");
  }
  const record = objectValue(value);
  if (!record) return "";
  const preferred = [
    record.text,
    record.content,
    record.input,
    record.output,
  ];
  for (const candidate of preferred) {
    const text = textFromRequestPayload(candidate);
    if (text.trim()) return text;
  }
  const parts = record.parts ?? record.contents;
  const partText = textFromRequestPayload(parts);
  if (partText.trim()) return partText;
  return "";
}

function splitXmlishSections(text: string): XmlishSectionData[] {
  const source = text.trim();
  if (!source) return [];
  const tagPattern = /<([A-Za-z][\w:-]*)(\s[^>]*)?>([\s\S]*?)<\/\1>/g;
  const sections: XmlishSectionData[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = tagPattern.exec(source)) !== null) {
    const [raw, tag, attrs = "", body] = match;
    const before = source.slice(lastIndex, match.index).trim();
    if (before) {
      sections.push({
        kind: "text",
        label: "text",
        text: before,
      });
    }
    sections.push({
      kind: "tag",
      label: tag,
      attrs,
      text: body,
    });
    lastIndex = match.index + raw.length;
  }
  const after = source.slice(lastIndex).trim();
  if (after) {
    sections.push({
      kind: "text",
      label: "text",
      text: after,
    });
  }
  if (sections.length === 1 && sections[0]?.kind === "text") return [];
  return sections;
}
