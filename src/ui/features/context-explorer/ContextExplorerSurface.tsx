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
import { PanelSurface } from "@/ui/design/patterns";
import { useSettings } from "@/stores/workbench/appChrome";
import { useChatPort } from "@/stores/session/sessions";
import {
  useContextExplorerPort,
  type ActiveProfileResult,
  type OverseerEvent,
  type RewindSnapshotMeta,
  type SessionMeta,
} from "@/ports";
import {
  setContextExplorerDetached,
  useWindowPort,
} from "@/stores/workbench/windows";
import type { ContextSnapshot } from "@/lib/types";
import {
  OverseerLifecycleContent,
  annotateActualRequestWithTokenCounts,
  appendOverseerEvent,
  buildContextDashboardStats,
  buildDebugReport,
  buildRequestTokenTimeline,
  buildTraditionalSnapshotPayload,
  extractComponentProjectionStats,
  extractOverseerRequests,
  extractPactComparableMessages,
  extractRequestComparableMessages,
  extractScaffoldTokenStats,
  extractTransactionTraceStats,
  formatComparisonDebugValue,
  formatComponentProjectionText,
  formatDashboardText,
  formatDebugValue,
  formatNumber,
  formatOverseerLifecycleText,
  formatOverseerTime,
  formatPactDebugValue,
  formatTokenCount,
  formatTokenTimelineText,
  formatTransactionTraceText,
  latestOutboundRequestMetrics,
  normalizeWireRequest,
  numberValue,
  objectValue,
  overseerEventKey,
  overseerPhaseClass,
  providerPayloadFromRecord,
  shortSessionLabel,
  stringValue,
  summarizeActualRequestTokens,
  summarizeCurrentTextTokens,
  type ComponentProjectionStat,
  type ContextDashboardStats,
  type ContextExplorerRuntime,
  type CurrentTextTokenSummary,
  type RequestMessageTokenStat,
  type RequestTokenSummary,
  type ScaffoldTokenStat,
  type TokenTimelinePoint,
  type TransactionTraceStat,
  type WireRequestSnapshot,
} from "./ContextExplorerSurface.helpers";
import {
  ComparisonDebugContent,
  DebugPane,
  PactDebugContent,
  ProviderRequestLogContent,
  RequestJsonDebugContent,
  TokenTimelineContent,
} from "./debugViews";
import {
  BusMessagesContent,
  RuntimeVariablesContent,
  buildBusMessageRows,
  buildRuntimeVariableRows,
  formatBusMessagesText,
  formatRuntimeVariablesText,
} from "./runtimeViews";

export function ContextExplorerSurface() {
  const chat = useChatPort();

  return (
    <ContextExplorerView
      runtime={{
        snapshot: chat.snapshot,
        inFlight: chat.inFlight,
        sessionId: chat.sessionId,
        messageCount: chat.messages.length,
        toolCallCount: chat.toolCalls.length,
        pendingCount: chat.pendingMessages.length,
        queuedAddCount: chat.queuedAgentContextAddCount,
        queuedRemovalCount: chat.queuedAgentContextRemovalCount,
        activeProfileId: chat.activeProfile?.profile_id ?? null,
        overseerStatus: chat.overseerStatus,
        refreshContext: chat.refreshContext,
      }}
      windowMode={false}
    />
  );
}

export function ContextExplorerWindow() {
  const contextExplorer = useContextExplorerPort();
  const [snapshot, setSnapshot] = useState<ContextSnapshot | null>(null);
  const [inFlight, setInFlight] = useState(false);
  const [activeProfile, setActiveProfile] = useState<ActiveProfileResult | null>(
    null,
  );
  const [sessionId, setSessionId] = useState<string | null>(null);

  const refreshCurrentSessionId = useCallback(async () => {
    const result = await contextExplorer.listSessions();
    setSessionId(result.currentSessionId);
    return result.currentSessionId;
  }, [contextExplorer]);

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
      const next = await contextExplorer.getSnapshot("current", activeSessionId);
      setSnapshot(next);
      return next;
    },
    [contextExplorer, refreshCurrentSessionId, sessionId],
  );

  useEffect(() => {
    void refreshCurrentSessionId().then(() => refreshContext());
    void contextExplorer.getActiveProfile()
      .then(setActiveProfile)
      .catch(() => {});
  }, [contextExplorer, refreshContext, refreshCurrentSessionId]);

  useEffect(() => {
    let cleanup: (() => void) | undefined;
    contextExplorer.subscribe("sessions_changed", () => {
      void refreshCurrentSessionId();
    }).then((unlisten) => {
      cleanup = unlisten;
    });
    return () => cleanup?.();
  }, [contextExplorer, refreshCurrentSessionId]);

  useEffect(() => {
    let cleanupSnapshot: (() => void) | undefined;
    let cleanupTurn: (() => void) | undefined;
    contextExplorer.onSnapshot((snap, meta) => {
      if (meta?.session_id && sessionId && meta.session_id !== sessionId) return;
      setSnapshot(snap);
      setInFlight(true);
      if (meta?.session_id) setSessionId(meta.session_id);
    }).then((unlisten) => {
      cleanupSnapshot = unlisten;
    });
    contextExplorer.onTurnComplete((payload) => {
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
  }, [contextExplorer, sessionId]);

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
  const contextExplorer = useContextExplorerPort();
  const { experimental } = useSettings();
  const windows = useWindowPort();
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
  const requestPayload = providerRequest
    ? providerRequest.request ?? providerPayloadFromRecord(providerRequest as Record<string, unknown>)
    : null;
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
        scaffoldTokenStats,
      }),
    [
      dashboardStats,
      displayedSnapshot,
      effectiveSessionId,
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
    windows.canOpenContextExplorerWindow();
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
    contextExplorer.onOverseerEvent((event) => {
      setOverseerEvents((previous) => appendOverseerEvent(previous, event));
    }).then((unlisten) => {
      cleanup = unlisten;
    });
    return () => cleanup?.();
  }, [contextExplorer]);

  useEffect(() => {
    let cancelled = false;
    setHistorySnapshots([]);
    setInspectedIndex(null);
    setInspectedSnapshot(null);
    const sessionId = effectiveSessionId;
    if (!sessionId) return;
    void contextExplorer.listRewindSnapshots(sessionId)
      .then((snapshots) => {
        if (!cancelled) setHistorySnapshots(snapshots);
      })
      .catch((e) => {
        console.warn("[context-explorer] snapshot history unavailable", e);
      });
    return () => {
      cancelled = true;
    };
  }, [contextExplorer, effectiveSessionId]);

  useEffect(() => {
    let cancelled = false;
    let cleanup: (() => void) | undefined;
    const refreshSessions = () => {
      void contextExplorer.listSessions()
        .then((result) => {
          if (cancelled) return;
          setSessionOptions(result.sessions);
        })
        .catch((e) => {
          console.warn("[context-explorer] session list unavailable", e);
        });
    };
    refreshSessions();
    contextExplorer.subscribe("sessions_changed", refreshSessions).then((unlisten) => {
      cleanup = unlisten;
    });
    return () => {
      cancelled = true;
      cleanup?.();
    };
  }, [contextExplorer]);

  useEffect(() => {
    let cancelled = false;
    if (!effectiveSessionId || inspectedIndex != null) return;
    void contextExplorer.getSnapshot("current", effectiveSessionId)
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
  }, [
    contextExplorer,
    effectiveSessionId,
    runtime.snapshot,
    inspectedIndex,
    runtime.refreshContext,
  ]);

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
        const snapshot = await contextExplorer.getSnapshot(
          inspectedIndex,
          effectiveSessionId,
        );
        setInspectedSnapshot(snapshot);
      } else {
        const fallbackSnapshot = followsCurrentSession
          ? await runtime.refreshContext()
          : null;
        try {
          const snapshot = await contextExplorer.getSnapshot(
            "current",
            effectiveSessionId,
          );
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
          const snapshots = await contextExplorer.listRewindSnapshots(effectiveSessionId);
          setHistorySnapshots(snapshots);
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
      const snapshot = await contextExplorer.getSnapshot(index, effectiveSessionId);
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
      await windows.openContextExplorerWindow();
    } catch (e) {
      setContextExplorerDetached(false);
      setRefreshError(String(e));
    }
  };

  const attachToPanel = async () => {
    setContextExplorerDetached(false);
    try {
      await windows.runNativeWindowCommand("close");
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
              transactionTraces={transactionTraces}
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

function ContextDashboard({
  copied,
  inFlight,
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
  copied: boolean;
  inFlight: boolean;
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
            Session runtime, request volume, token movement, and auxiliary supervision.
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

      <div className="grid gap-3">
        <DashboardPanel title="Tokens Over Time" subtitle="Captured request payload estimates">
          <MiniTokenChart points={tokenTimeline} />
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
