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

interface WireRequestSnapshot {
  provider?: unknown;
  captured_at?: unknown;
  message_count?: unknown;
  tool_count?: unknown;
  request?: unknown;
}

interface RequestMessageTokenStat {
  index: number;
  role: string;
  label: string;
  source: "system" | "messages" | "contents";
  chars: number;
  tokens: number;
  parts: number;
}

interface RequestTokenSummary {
  messages: RequestMessageTokenStat[];
  totalChars: number;
  totalTokens: number;
  note: string;
  source?: string;
}

interface CurrentTextTokenSummary {
  source: string;
  messages: number;
  totalChars: number;
  totalTokens: number;
}

interface ScaffoldTokenStat {
  id: string;
  type: string;
  label: string;
  summary: string;
  coord: string;
  tokens: number;
  source: "rendered" | "estimated";
}

interface TokenTimelinePoint {
  index: number;
  label: string;
  turnId: string | null;
  cycle: number | null;
  provider: string | null;
  model: string | null;
  capturedAt: number | null;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  chars: number;
  messages: number;
  estimated: boolean;
}

interface ContextDashboardStats {
  coreRequestCount: number;
  coreProviderCalls: number | null;
  coreOutboundCalls: number | null;
  overseerRequestCount: number;
  overseerWakeCount: number;
  overseerInterventionCount: number;
  overseerBreakpointCount: number;
  overseerErrorCount: number;
  totalTimelineTokens: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  peakRequest: TokenTimelinePoint | null;
  requestCaptured: boolean;
  lastOverseerEvent: OverseerEvent | null;
}

interface NormalizedPactStats {
  nodeCount: number;
  blobCount: number;
  originalBytes: number;
  normalizedBytes: number;
}

interface ComparableContextMessage {
  index: number;
  label: string;
  role: string;
  id?: string | null;
  text: string;
  chars: number;
  tokens: number;
  source: "pact" | "request";
}

interface ContextExplorerRuntime {
  snapshot: ContextSnapshot | null;
  inFlight: boolean;
  sessionId: string | null;
  messageCount: number;
  toolCallCount: number;
  pendingCount: number;
  queuedAddCount: number;
  queuedRemovalCount: number;
  activeProfileId: string | null;
  overseerStatus?: {
    phase: string;
    label: string;
    detail: string | null;
    active: boolean;
    error: string | null;
    timestamp: number;
    durationMs: number | null;
    taskId: string | null;
    result: Record<string, unknown> | null;
  } | null;
  refreshContext: () => Promise<ContextSnapshot | null>;
}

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
    () => extractOverseerRequests(overseerSnapshot, visibleOverseerEvents),
    [overseerSnapshot, visibleOverseerEvents],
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
    "dashboard" | "context" | "compare" | "tokens" | "overseer"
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
            <div className="grid min-w-[760px] grid-cols-[minmax(0,1.2fr)_minmax(320px,0.8fr)] gap-3">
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
    <div className="min-h-0 flex-1 overflow-auto bg-background/40 p-2 font-mono text-[11px] leading-5">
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

function appendOverseerEvent(
  previous: OverseerEvent[],
  event: OverseerEvent,
): OverseerEvent[] {
  const key = overseerEventKey(event);
  const withoutExisting = previous.filter((item) => overseerEventKey(item) !== key);
  return [...withoutExisting, event].slice(-80);
}

function overseerEventKey(event: OverseerEvent): string {
  return [
    event.session_id ?? "",
    event.task_id ?? "",
    event.trigger_id ?? "",
    event.phase ?? "",
    event.timestamp_ms ?? "",
  ].join(":");
}

function formatOverseerLifecycleText(
  events: OverseerEvent[],
  status: ContextExplorerRuntime["overseerStatus"],
  maxChars: number,
): string {
  const lines: string[] = [];
  if (status) {
    lines.push(
      `current ${status.label}${status.detail ? ` — ${status.detail}` : ""}`,
    );
  }
  for (const event of events) {
    const parts = [
      formatOverseerTime(event.timestamp_ms),
      event.phase || "event",
      event.kind || "wake",
      event.reason ? `reason=${event.reason}` : null,
      event.branch_id ? `branch=${event.branch_id}` : null,
      event.run_id ? `run=${event.run_id}` : null,
      event.duration_ms != null ? `${event.duration_ms}ms` : null,
      event.error ? `error=${event.error}` : null,
    ].filter(Boolean);
    lines.push(parts.join(" · "));
  }
  return truncateDebugText(lines.join("\n"), maxChars);
}

function formatOverseerTime(value: unknown): string {
  const timestamp = typeof value === "number" && Number.isFinite(value) ? value : null;
  if (timestamp == null) return "-";
  return new Date(timestamp).toLocaleTimeString();
}

function overseerPhaseClass(phase: string): string {
  if (phase === "error") {
    return "rounded bg-destructive/15 px-1.5 py-0.5 font-mono text-[10px] text-destructive";
  }
  if (phase === "start") {
    return "rounded bg-amber-300/15 px-1.5 py-0.5 font-mono text-[10px] text-amber-200";
  }
  if (phase === "end") {
    return "rounded bg-emerald-400/15 px-1.5 py-0.5 font-mono text-[10px] text-emerald-200";
  }
  return "rounded bg-accent px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground";
}

function extractOverseerRequests(
  snapshot: unknown,
  events: OverseerEvent[],
): unknown[] {
  const found: unknown[] = [];
  collectOverseerRequestValues(snapshot, found, 0);
  for (const event of events) {
    collectOverseerRequestValues(event.result, found, 0);
  }
  return found;
}

function collectOverseerRequestValues(
  value: unknown,
  found: unknown[],
  depth: number,
): void {
  if (value == null || depth > 7) return;
  if (Array.isArray(value)) {
    for (const item of value) collectOverseerRequestValues(item, found, depth + 1);
    return;
  }
  if (typeof value !== "object") return;
  const record = value as Record<string, unknown>;
  for (const [key, child] of Object.entries(record)) {
    const lowered = key.toLowerCase();
    const looksLikeRequestLog =
      lowered.includes("provider_request") ||
      lowered.includes("request_log") ||
      lowered.includes("outbound_ai_request") ||
      lowered.includes("wire_request");
    if (looksLikeRequestLog) {
      if (Array.isArray(child)) found.push(...child);
      else if (child != null) found.push(child);
      continue;
    }
    collectOverseerRequestValues(child, found, depth + 1);
  }
}

function OverseerLifecycleContent({
  events,
  status,
  snapshot,
  fallbackText,
}: {
  events: OverseerEvent[];
  status: ContextExplorerRuntime["overseerStatus"];
  snapshot: unknown;
  fallbackText: string;
}) {
  if (events.length === 0 && !status && !snapshot) {
    return (
      <pre className="min-h-0 flex-1 overflow-auto p-3 font-mono text-[11px] leading-5 text-muted-foreground">
        {fallbackText}
      </pre>
    );
  }

  return (
    <div className="min-h-0 flex-1 overflow-auto bg-background/40 p-3 text-xs">
      {status ? (
        <div className="mb-3 rounded-md border border-amber-300/30 bg-amber-300/10 px-3 py-2 text-amber-100">
          <div className="flex items-center justify-between gap-3">
            <span className="font-medium">{status.label}</span>
            <span className="font-mono text-[10px] text-amber-100/70">
              {formatOverseerTime(status.timestamp)}
            </span>
          </div>
          {status.detail ? (
            <div className="mt-1 text-[11px] text-amber-100/75">{status.detail}</div>
          ) : null}
        </div>
      ) : null}
      {events.length > 0 ? (
        <div className="space-y-2">
          {events.map((event, index) => (
            <div
              key={`${event.trigger_id ?? "overseer"}:${event.phase}:${event.timestamp_ms ?? index}:${index}`}
              className="rounded-md border border-border/70 bg-card/70 px-3 py-2"
            >
              <div className="flex items-center gap-2">
                <span className={overseerPhaseClass(event.phase)}>
                  {event.phase || "event"}
                </span>
                <span className="font-medium text-foreground">
                  {event.kind || "wake"}
                </span>
                <span className="ml-auto font-mono text-[10px] text-muted-foreground">
                  {formatOverseerTime(event.timestamp_ms)}
                </span>
              </div>
              <div className="mt-1 grid gap-1 font-mono text-[11px] text-muted-foreground">
                {event.reason ? <span>reason: {event.reason}</span> : null}
                {event.branch_id ? <span>branch: {event.branch_id}</span> : null}
                {event.run_id ? <span>run: {event.run_id}</span> : null}
                {event.trigger_id ? <span>trigger: {event.trigger_id}</span> : null}
                {event.duration_ms != null ? (
                  <span>duration: {event.duration_ms}ms</span>
                ) : null}
                {event.error ? <span className="text-destructive">{event.error}</span> : null}
              </div>
              {event.result ? (
                <details className="mt-2 rounded border border-border/60 bg-background/50">
                  <summary className="cursor-pointer px-2 py-1 text-[11px] text-muted-foreground">
                    result
                  </summary>
                  <div className="border-t border-border/60 p-2 font-mono text-[11px] leading-5">
                    <JsonValueNode
                      value={event.result}
                      depth={0}
                      root
                      expandAll={false}
                    />
                  </div>
                </details>
              ) : null}
            </div>
          ))}
        </div>
      ) : (
        <div className="text-sm text-muted-foreground">
          No lifecycle events have arrived in this Context Explorer view yet.
        </div>
      )}
    </div>
  );
}

function JsonValueNode({
  expandAll,
  name,
  value,
  depth,
  root = false,
}: {
  expandAll: boolean;
  name?: string;
  value: unknown;
  depth: number;
  root?: boolean;
}) {
  const paddingLeft = depth * 14;
  if (!isJsonBranch(value)) {
    const readableString = isReadableJsonString(name, value);
    return (
      <div
        className={`rounded px-1 py-0.5 hover:bg-accent/30 ${
          readableString ? "whitespace-normal" : "whitespace-nowrap"
        }`}
        style={{ paddingLeft }}
      >
        <JsonPropertyName name={name} />
        <JsonPrimitive value={value} readable={readableString} />
      </div>
    );
  }

  const entries = jsonEntries(value);
  const empty = entries.length === 0;
  const openToken = Array.isArray(value) ? "[" : "{";
  const closeToken = Array.isArray(value) ? "]" : "}";
  const summary = jsonBranchSummary(value, entries.length);

  if (empty) {
    return (
      <div
        className="whitespace-nowrap rounded px-1 py-0.5 hover:bg-accent/30"
        style={{ paddingLeft }}
      >
        <JsonPropertyName name={name} />
        <span className="text-muted-foreground">{openToken}{closeToken}</span>
      </div>
    );
  }

  return (
    <details className="group rounded" open={expandAll || root || depth < 1}>
      <summary
        className="cursor-pointer list-none whitespace-nowrap rounded px-1 py-0.5 hover:bg-accent/30"
        style={{ paddingLeft }}
      >
        <span className="mr-1 inline-block w-3 text-muted-foreground transition-transform group-open:rotate-90">
          ›
        </span>
        <JsonPropertyName name={name} />
        <span className="text-muted-foreground">{openToken}</span>
        <span className="ml-2 text-[10px] text-muted-foreground">{summary}</span>
      </summary>
      <div className="py-0.5">
        {entries.map(([key, child], index) => (
          <JsonValueNode
            key={`${key}-${index}`}
            expandAll={expandAll}
            name={Array.isArray(value) ? undefined : key}
            value={child}
            depth={depth + 1}
          />
        ))}
      </div>
      <div
        className="whitespace-nowrap px-1 py-0.5 text-muted-foreground"
        style={{ paddingLeft }}
      >
        {closeToken}
      </div>
    </details>
  );
}

function JsonPropertyName({ name }: { name?: string }) {
  if (name == null) return null;
  return (
    <>
      <span className="text-sky-300">"{name}"</span>
      <span className="text-muted-foreground">: </span>
    </>
  );
}

function JsonPrimitive({
  value,
  readable = false,
}: {
  value: unknown;
  readable?: boolean;
}) {
  if (typeof value === "string") {
    if (readable) {
      return (
        <pre className="mt-1 max-w-[84ch] whitespace-pre-wrap break-words rounded-md border border-border/70 bg-background/70 px-2 py-1.5 font-mono text-[11px] leading-5 text-foreground/85">
          {value}
        </pre>
      );
    }
    return <span className="text-emerald-300">"{escapeJsonString(value)}"</span>;
  }
  if (typeof value === "number") {
    return <span className="text-amber-300">{String(value)}</span>;
  }
  if (typeof value === "boolean") {
    return <span className="text-violet-300">{String(value)}</span>;
  }
  if (value == null) {
    return <span className="text-muted-foreground">null</span>;
  }
  return <span className="text-muted-foreground">{String(value)}</span>;
}

function isReadableJsonString(name: string | undefined, value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (value.length >= 96 || /[\n\r]/.test(value)) return true;
  const key = name?.toLowerCase() ?? "";
  return (
    value.length >= 48 &&
    (key.includes("content") ||
      key.includes("text") ||
      key.includes("message") ||
      key.includes("prompt") ||
      key.includes("instruction"))
  );
}

function isJsonBranch(value: unknown): value is Record<string, unknown> | unknown[] {
  return value != null && typeof value === "object";
}

function jsonEntries(value: Record<string, unknown> | unknown[]): Array<[string, unknown]> {
  if (Array.isArray(value)) {
    return value.map((child, index) => [String(index), child]);
  }
  return Object.entries(value);
}

function jsonBranchSummary(
  value: Record<string, unknown> | unknown[],
  count: number,
): string {
  const label = Array.isArray(value)
    ? count === 1 ? "item" : "items"
    : count === 1 ? "property" : "properties";
  return `${count} ${label}`;
}

function objectValue(value: unknown): Record<string, unknown> | null {
  return value != null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function arrayValue(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function escapeJsonString(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/\t/g, "\\t");
}

function PactXmlNode({
  expandAll,
  node,
  depth,
  root = false,
}: {
  expandAll: boolean;
  node: Record<string, unknown>;
  depth: number;
  root?: boolean;
}) {
  const name = pactElementName(node, root);
  const attrs = pactAttributeEntries(node);
  const children = orderedPactChildrenForDisplay(
    Array.isArray(node.children) ? node.children : [],
  );
  const content = typeof node.content === "string" ? node.content : "";
  const org = typeof node.org === "string" ? node.org : "";
  const truncatedChildren =
    typeof node.children_truncated === "number" ? node.children_truncated : 0;
  const hasBody =
    children.length > 0 || Boolean(content) || Boolean(org) || truncatedChildren > 0;
  const color = pactNameColor(name);
  const cycleTone = pactCycleTone(node.cycle);
  const summaryMeta = summarizePactNode(
    node,
    children.length,
    content,
    org,
    truncatedChildren,
  );
  const paddingLeft = depth * 14;

  if (!hasBody) {
    return (
      <div
        className={`whitespace-nowrap rounded border-l px-1 py-0.5 hover:bg-accent/30 ${cycleTone.border}`}
        style={{ paddingLeft }}
      >
        <span className="text-muted-foreground">&lt;</span>
        <span className={color}>{name}</span>
        <PactAttrList attrs={attrs} />
        <span className="text-muted-foreground"> /&gt;</span>
        {cycleTone.label && (
          <span className={`ml-2 rounded px-1 text-[10px] ${cycleTone.badge}`}>
            {cycleTone.label}
          </span>
        )}
      </div>
    );
  }

  return (
    <details
      className={`group rounded border-l ${cycleTone.border}`}
      open={expandAll || depth < 2}
    >
      <summary
        className="cursor-pointer list-none whitespace-nowrap rounded px-1 py-0.5 hover:bg-accent/30"
        style={{ paddingLeft }}
      >
        <span className="mr-1 inline-block w-3 text-muted-foreground transition-transform group-open:rotate-90">
          ›
        </span>
        <span className="text-muted-foreground">&lt;</span>
        <span className={color}>{name}</span>
        <PactAttrList attrs={attrs} />
        <span className="text-muted-foreground">&gt;</span>
        {cycleTone.label && (
          <span className={`ml-2 rounded px-1 text-[10px] ${cycleTone.badge}`}>
            {cycleTone.label}
          </span>
        )}
        {summaryMeta && (
          <span className="ml-2 text-[10px] text-muted-foreground">
            {summaryMeta}
          </span>
        )}
      </summary>
      <div className="py-0.5">
        {org && (
          <PactTextBlock depth={depth + 1} name="Org" text={org} />
        )}
        {content && (
          <PactContentBlock depth={depth + 1} text={content} />
        )}
        {children.map((child, index) => {
          if (!child || typeof child !== "object") {
            return null;
          }
          return (
            <PactXmlNode
              key={pactNodeKey(child as Record<string, unknown>, index)}
              expandAll={expandAll}
              node={child as Record<string, unknown>}
              depth={depth + 1}
            />
          );
        })}
        {truncatedChildren > 0 && (
          <div
            className="px-1 py-0.5 text-muted-foreground"
            style={{ paddingLeft: (depth + 1) * 14 }}
          >
            &lt;!-- {truncatedChildren} children omitted from snapshot --&gt;
          </div>
        )}
      </div>
      <div
        className="whitespace-nowrap px-1 py-0.5"
        style={{ paddingLeft }}
      >
        <span className="text-muted-foreground">&lt;/</span>
        <span className={color}>{name}</span>
        <span className="text-muted-foreground">&gt;</span>
      </div>
    </details>
  );
}

function orderedPactChildrenForDisplay(children: unknown[]): unknown[] {
  const ordered: unknown[] = [];
  let messageRun: unknown[] = [];

  const flushMessageRun = () => {
    if (messageRun.length === 0) return;
    ordered.push(
      ...messageRun.sort((left, right) => {
        const leftRecord = objectValue(left);
        const rightRecord = objectValue(right);
        const leftDepth = leftRecord ? pactTurnDepth(leftRecord) : null;
        const rightDepth = rightRecord ? pactTurnDepth(rightRecord) : null;
        if (leftDepth == null || rightDepth == null) return 0;
        return rightDepth - leftDepth;
      }),
    );
    messageRun = [];
  };

  for (const child of children) {
    const record = objectValue(child);
    if (record && isPactMessageTurnNode(record)) {
      messageRun.push(child);
      continue;
    }
    flushMessageRun();
    ordered.push(child);
  }
  flushMessageRun();
  return ordered;
}

function PactAttrList({ attrs }: { attrs: Array<[string, string]> }) {
  if (attrs.length === 0) return null;
  return (
    <>
      {attrs.map(([key, value]) => (
        <span key={key}>
          {" "}
          <span className="text-amber-300/90">{key}</span>
          <span className="text-muted-foreground">=</span>
          <span className="text-emerald-300/90">"{value}"</span>
        </span>
      ))}
    </>
  );
}

function PactTextBlock({
  depth,
  name,
  text,
}: {
  depth: number;
  name: string;
  text: string;
}) {
  const paddingLeft = depth * 14;
  return (
    <div className="py-0.5">
      <div className="whitespace-nowrap px-1" style={{ paddingLeft }}>
        <span className="text-muted-foreground">&lt;</span>
        <span className="text-sky-300">{name}</span>
        <span className="text-muted-foreground">&gt;</span>
      </div>
      <pre
        className="overflow-x-auto whitespace-pre-wrap px-1 text-muted-foreground"
        style={{ paddingLeft: (depth + 1) * 14 }}
      >
        {text}
      </pre>
      <div className="whitespace-nowrap px-1" style={{ paddingLeft }}>
        <span className="text-muted-foreground">&lt;/</span>
        <span className="text-sky-300">{name}</span>
        <span className="text-muted-foreground">&gt;</span>
      </div>
    </div>
  );
}

function PactContentBlock({
  depth,
  text,
}: {
  depth: number;
  text: string;
}) {
  return (
    <pre
      className="overflow-x-auto whitespace-pre-wrap px-1 py-0.5 text-foreground/80"
      style={{ paddingLeft: depth * 14 }}
    >
      {text}
    </pre>
  );
}

function normalizeWireRequest(value: unknown): WireRequestSnapshot | null {
  if (!value || typeof value !== "object") return null;
  return value as WireRequestSnapshot;
}

function buildTraditionalSnapshotPayload(snapshot: ContextSnapshot | null): unknown {
  if (!snapshot) return null;
  return {
    episode: snapshot.episode,
    provider: snapshot.provider ?? null,
    usage: snapshot.usage ?? null,
    messages: snapshot.messages ?? [],
    active: snapshot.active ?? null,
    history: snapshot.history ?? [],
    scaffolds: snapshot.scaffolds ?? [],
  };
}

function extractPactComparableMessages(value: unknown): ComparableContextMessage[] {
  const root = objectValue(value);
  if (!root) return [];
  const turns: Record<string, unknown>[] = [];

  const visit = (node: unknown) => {
    const record = objectValue(node);
    if (!record) return;
    if (isPactMessageTurnNode(record)) turns.push(record);
    for (const child of arrayValue(record.children)) visit(child);
    const content = record.content;
    if (Array.isArray(content)) {
      for (const child of content) visit(child);
    }
  };

  visit(root);

  const chronologicalTurns = [...turns].sort((left, right) => {
    const leftDepth = pactTurnDepth(left);
    const rightDepth = pactTurnDepth(right);
    if (leftDepth == null || rightDepth == null) return 0;
    // PACT depth 0 is the present message. Chronological transcript order is
    // oldest history first, then newer history, then d0 last.
    return rightDepth - leftDepth;
  });

  return chronologicalTurns
    .map((turn) => {
      const text = collectPactMessageText(turn);
      if (!text) return null;
      const role = stringValue(turn.role) ?? stringValue(turn.author) ?? "message";
      const id = stringValue(turn.id);
      return {
        turn,
        role,
        id,
        text,
      };
    })
    .filter((message): message is {
      turn: Record<string, unknown>;
      role: string;
      id: string | null;
      text: string;
    } => message != null)
    .map((message, index) => ({
      index,
      label: `${index + 1}. ${pactElementName(message.turn, false)}`,
      role: message.role,
      id: message.id,
      text: message.text,
      chars: message.text.length,
      tokens: estimateTokenCountFromChars(message.text.length),
      source: "pact",
    }));
}

function pactTurnDepth(turn: Record<string, unknown>): number | null {
  const rawDepth = turn.depth ?? turn.pactDepth ?? turn.pact_depth;
  if (typeof rawDepth === "number" && Number.isFinite(rawDepth)) return rawDepth;
  if (typeof rawDepth === "string" && rawDepth.trim() !== "") {
    const parsed = Number(rawDepth);
    if (Number.isFinite(parsed)) return parsed;
  }
  const nodeType = stringValue(turn.nodeType) ?? stringValue(turn.type);
  if (nodeType === "^ah") return 0;
  return null;
}

function extractRequestComparableMessages(value: unknown): ComparableContextMessage[] {
  const root = objectValue(value);
  if (!root) return [];
  const messages: ComparableContextMessage[] = [];

  const pushMessage = (
    label: string,
    role: string,
    payload: unknown,
  ) => {
    const text = requestComparableText(payload);
    messages.push({
      index: messages.length,
      label,
      role,
      id: null,
      text,
      chars: text.length,
      tokens: estimateTokenCountFromChars(text.length),
      source: "request",
    });
  };

  const system = root.system ?? root.system_instruction ?? root.systemInstruction;
  if (system != null) {
    pushMessage("system", "system", system);
  }

  const requestMessages = arrayValue(root.messages);
  if (requestMessages.length > 0) {
    requestMessages.forEach((message, index) => {
      pushMessage(
        `#${index}`,
        requestMessageRole(message),
        requestMessagePayload(message),
      );
    });
    return messages;
  }

  const contents = arrayValue(root.contents);
  if (contents.length > 0) {
    contents.forEach((content, index) => {
      pushMessage(
        `content ${index}`,
        requestMessageRole(content),
        requestMessagePayload(content),
      );
    });
    return messages;
  }

  const nestedRequest = objectValue(root.request);
  const nestedMessages = arrayValue(nestedRequest?.messages);
  if (nestedMessages.length > 0) {
    nestedMessages.forEach((message, index) => {
      pushMessage(
        `request #${index}`,
        requestMessageRole(message),
        requestMessagePayload(message),
      );
    });
  }

  const nestedContents = arrayValue(nestedRequest?.contents);
  nestedContents.forEach((content, index) => {
    pushMessage(
      `request content ${index}`,
      requestMessageRole(content),
      requestMessagePayload(content),
    );
  });

  return messages;
}

function isPactMessageTurnNode(node: Record<string, unknown>): boolean {
  const nodeType = stringValue(node.nodeType) ?? stringValue(node.type);
  return nodeType === "message_turn" || nodeType === "^ah" || nodeType === "MessageTurn";
}

function isPactComparableSkipNode(node: Record<string, unknown>): boolean {
  const nodeType = stringValue(node.nodeType) ?? stringValue(node.type) ?? "";
  if (
    [
      "tool_call",
      "ToolCall",
      "scaffold_call",
      "tool_result",
      "ToolResult",
      "scaffold_result",
    ].includes(nodeType)
  ) {
    return true;
  }
  const scaffold = stringValue(node.scaffold);
  if (scaffold) return true;
  const metadata = objectValue(node.metadata);
  const aux = objectValue(metadata?.aux);
  return aux?.scaffold === "true";
}

function collectPactMessageText(turn: Record<string, unknown>): string {
  const parts: string[] = [];
  const visit = (node: unknown) => {
    const record = objectValue(node);
    if (!record || isPactComparableSkipNode(record)) return;

    const content = record.content;
    if (typeof content === "string") {
      parts.push(content);
      return;
    }

    const org = record.org;
    if (typeof org === "string") {
      parts.push(org);
    } else {
      const orgObject = objectValue(org);
      const orgText = orgObject?.text;
      if (typeof orgText === "string") parts.push(orgText);
    }

    for (const child of arrayValue(record.children)) visit(child);
    if (Array.isArray(content)) {
      for (const child of content) visit(child);
    }
  };

  visit(turn);
  return parts.join("").trim();
}

function requestComparableText(value: unknown): string {
  if (value == null) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) {
    return value.map(requestComparableText).filter(Boolean).join("\n");
  }

  const record = objectValue(value);
  if (!record) return "";

  const textLike = record.text ?? record.input ?? record.output;
  if (typeof textLike === "string") return textLike;

  const content = record.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return requestComparableText(content);

  const parts = record.parts ?? record.contents;
  if (Array.isArray(parts)) return requestComparableText(parts);

  try {
    return JSON.stringify(record, null, 2);
  } catch {
    return String(record);
  }
}

function normalizeComparableText(text: string): string {
  return text.replace(/\r\n/g, "\n").trim();
}

function formatComparisonDebugValue(
  pactMessages: ComparableContextMessage[],
  requestMessages: ComparableContextMessage[],
  maxChars: number,
): string {
  const rowCount = Math.max(pactMessages.length, requestMessages.length);
  if (rowCount === 0) return "";
  const lines: string[] = [];
  lines.push("PACT TEXT VS PROVIDER REQUEST");
  lines.push(`PACT messages: ${pactMessages.length}`);
  lines.push(`Request messages: ${requestMessages.length}`);
  lines.push("");
  for (let index = 0; index < rowCount; index += 1) {
    const pact = pactMessages[index];
    const request = requestMessages[index];
    lines.push(`--- Pair ${index + 1} ---`);
    lines.push(`[PACT] ${pact ? `${pact.role} ${pact.id ?? ""}`.trim() : "(missing)"}`);
    lines.push(pact?.text ?? "");
    lines.push(`[REQUEST] ${request ? request.role : "(missing)"}`);
    lines.push(request?.text ?? "");
    lines.push("");
  }
  return truncateDebugText(lines.join("\n"), maxChars);
}

function latestOutboundRequestMetrics(
  recordsValue: unknown,
  selectedRequestIndex: number | null = null,
): {
  chars: number;
  tokens: number;
  messages: number;
  bodyChars: number | null;
  messageMetrics: RequestMessageTokenStat[];
} | null {
  const records = arrayValue(recordsValue);
  const preferred =
    selectedRequestIndex == null
      ? null
      : records.find((item) => numberValue(objectValue(item)?.request_index) === selectedRequestIndex);
  if (preferred) {
    const metrics = requestMetricsFromRecord(preferred);
    if (metrics) return metrics;
  }
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const metrics = requestMetricsFromRecord(records[index]);
    if (metrics) return metrics;
  }
  return null;
}

function requestMetricsFromRecord(value: unknown): {
  chars: number;
  tokens: number;
  messages: number;
  bodyChars: number | null;
  messageMetrics: RequestMessageTokenStat[];
} | null {
  const record = objectValue(value);
  if (!record) return null;
  const tokens =
    numberValue(record.request_tokens_estimate) ??
    numberValue(record.request_tokens) ??
    numberValue(record.input_tokens) ??
    numberValue(record.prompt_tokens);
  const chars =
    numberValue(record.request_visible_chars) ??
    numberValue(record.request_chars) ??
    numberValue(record.request_body_chars);
  if (tokens == null && chars == null) return null;
  const resolvedChars = chars ?? (tokens != null ? tokens * 4 : 0);
  return {
    chars: resolvedChars,
    tokens: tokens ?? estimateTokenCountFromChars(resolvedChars),
    messages: numberValue(record.request_message_count) ?? 0,
    bodyChars: numberValue(record.request_body_chars),
    messageMetrics: normalizeRequestMessageMetrics(record.request_message_metrics),
  };
}

function summarizeActualRequestTokens(
  value: unknown,
  actualEgress: ReturnType<typeof latestOutboundRequestMetrics> = null,
): RequestTokenSummary | null {
  const messages = extractActualRequestMessages(value);
  const accountingMessages =
    actualEgress?.messageMetrics && actualEgress.messageMetrics.length > 0
      ? actualEgress.messageMetrics
      : messages;
  const previewChars = messages.reduce((sum, message) => sum + message.chars, 0);
  const previewTokens = messages.reduce((sum, message) => sum + message.tokens, 0);
  if (messages.length === 0 && !actualEgress) return null;
  const totalChars = actualEgress?.chars ?? previewChars;
  const totalTokens = actualEgress?.tokens ?? previewTokens;
  const requestMessages =
    accountingMessages.length > 0
      ? accountingMessages
      : [
          {
            index: 0,
            label: "egress",
            source: "messages" as const,
            role: "request",
            chars: totalChars,
            tokens: totalTokens,
            parts: actualEgress?.messages ?? 0,
          },
        ];
  return {
    messages: requestMessages,
    totalChars,
    totalTokens,
    note: actualEgress
      ? `Estimated from the full outbound HTTP payload Lens counted at send time; preview below may be redacted/truncated. ${
          actualEgress.bodyChars != null
            ? `serialized body ${formatNumber(actualEgress.bodyChars)} chars.`
            : ""
        }`
      : "Estimated from the redacted outbound request Lens captured, using chars/4 so every provider shape works.",
    source: actualEgress ? "outbound_http_payload" : "redacted_preview",
  };
}

function buildRequestTokenTimeline(
  recordsValue: unknown,
  currentRequestPayload: unknown,
  currentSummary: RequestTokenSummary | null,
): TokenTimelinePoint[] {
  const records = arrayValue(recordsValue);
  const points = records
    .map((record, index) => buildTokenTimelinePoint(record, index))
    .filter((point): point is TokenTimelinePoint => point != null);

  if (points.length > 0) return points;

  if (!currentSummary) return [];
  const root = objectValue(currentRequestPayload);
  return [
    {
      index: 0,
      label: "current",
      turnId: null,
      cycle: null,
      provider: stringValue(root?.provider),
      model: stringValue(root?.model),
      capturedAt: null,
      inputTokens: currentSummary.totalTokens,
      outputTokens: 0,
      totalTokens: currentSummary.totalTokens,
      chars: currentSummary.totalChars,
      messages: currentSummary.messages.length,
      estimated: true,
    },
  ];
}

function buildContextDashboardStats({
  events,
  overseerRequests,
  providerRequest,
  snapshot,
  tokenTimeline,
}: {
  events: OverseerEvent[];
  overseerRequests: unknown[];
  providerRequest: WireRequestSnapshot | null;
  snapshot: ContextSnapshot | null;
  tokenTimeline: TokenTimelinePoint[];
}): ContextDashboardStats {
  const totalInputTokens = tokenTimeline.reduce(
    (sum, point) => sum + point.inputTokens,
    0,
  );
  const totalOutputTokens = tokenTimeline.reduce(
    (sum, point) => sum + point.outputTokens,
    0,
  );
  const peakRequest = tokenTimeline.reduce<TokenTimelinePoint | null>(
    (best, point) => (!best || point.totalTokens > best.totalTokens ? point : best),
    null,
  );
  return {
    coreRequestCount: tokenTimeline.length,
    coreProviderCalls: snapshot?.usage?.provider_requests ?? null,
    coreOutboundCalls: snapshot?.usage?.outbound_ai_requests ?? null,
    overseerRequestCount: overseerRequests.length,
    overseerWakeCount: events.filter(isOverseerWakeEvent).length,
    overseerInterventionCount: events.filter(isOverseerInterventionEvent).length,
    overseerBreakpointCount: events.filter(isOverseerBreakpointEvent).length,
    overseerErrorCount: events.filter((event) => event.phase === "error" || Boolean(event.error)).length,
    totalTimelineTokens: totalInputTokens + totalOutputTokens,
    totalInputTokens,
    totalOutputTokens,
    peakRequest,
    requestCaptured: providerRequest?.request != null || tokenTimeline.length > 0,
    lastOverseerEvent: events.length > 0 ? events[events.length - 1] : null,
  };
}

function extractScaffoldTokenStats(snapshot: ContextSnapshot | null): ScaffoldTokenStat[] {
  const scaffolds = snapshot?.scaffolds ?? [];
  const stats = scaffolds.map((scaffold): ScaffoldTokenStat => {
    const state = objectValue(scaffold.state);
    const explicitTokens = numberValue(state?.tokens);
    const tokens =
      explicitTokens != null
        ? Math.max(0, Math.round(explicitTokens))
        : estimateTokenCountFromChars(JSON.stringify(scaffold).length);
    return {
      id: scaffold.id || "?",
      type: scaffold.type || "scaffold",
      label: scaffold.type || scaffold.id || "scaffold",
      summary: scaffold.summary || "",
      coord: scaffold.coord || "",
      tokens,
      source: explicitTokens != null ? "rendered" : "estimated",
    };
  });

  stats.sort((a, b) => {
    if (b.tokens !== a.tokens) return b.tokens - a.tokens;
    return a.label.localeCompare(b.label);
  });
  return stats;
}

function isOverseerWakeEvent(event: OverseerEvent): boolean {
  const text = overseerEventSearchText(event);
  return (
    event.phase === "start" ||
    event.phase === "end" ||
    text.includes("wake") ||
    text.includes("cadence") ||
    text.includes("complete")
  );
}

function isOverseerInterventionEvent(event: OverseerEvent): boolean {
  const text = overseerEventSearchText(event);
  if (text.includes("intervention") || text.includes("steer")) return true;
  const result = objectValue(event.result);
  if (!result) return false;
  return Boolean(
    hasNonEmptyValue(result.applied_interventions) ||
      hasNonEmptyValue(result.interventions) ||
      hasNonEmptyValue(result.applied_notes) ||
      hasNonEmptyValue(result.applied_goals) ||
      hasNonEmptyValue(result.cleared_tool_calls) ||
      hasNonEmptyValue(result.cleared_notifications),
  );
}

function isOverseerBreakpointEvent(event: OverseerEvent): boolean {
  const text = overseerEventSearchText(event);
  const result = objectValue(event.result);
  return (
    text.includes("break") ||
    text.includes("pause") ||
    text.includes("block") ||
    text.includes("boundary") ||
    Boolean(result?.blocked)
  );
}

function overseerEventSearchText(event: OverseerEvent): string {
  return [
    event.phase,
    event.kind,
    event.reason,
    event.error,
    event.trigger_id,
    event.run_id,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
}

function hasNonEmptyValue(value: unknown): boolean {
  if (value == null) return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "object") return Object.keys(value).length > 0;
  if (typeof value === "boolean") return value;
  return Boolean(value);
}

function formatDashboardText({
  normalizedPactStats,
  scaffoldTokenStats,
  sessionId,
  snapshot,
  stats,
}: {
  normalizedPactStats: NormalizedPactStats | null;
  scaffoldTokenStats: ScaffoldTokenStat[];
  sessionId: string | null;
  snapshot: ContextSnapshot | null;
  stats: ContextDashboardStats;
}): string {
  const scaffoldTotal = scaffoldTokenStats.reduce((sum, stat) => sum + stat.tokens, 0);
  const lines = [
    "CONTEXT DASHBOARD",
    `session=${sessionId ?? "-"}`,
    `cycle=${stringValue(snapshot?.episode) ?? "-"}`,
    `provider=${snapshot?.provider ?? "-"}`,
    `core_requests=${stats.coreRequestCount}`,
    `provider_calls=${stats.coreProviderCalls ?? "-"}`,
    `outbound_calls=${stats.coreOutboundCalls ?? "-"}`,
    `overseer_requests=${stats.overseerRequestCount}`,
    `overseer_wakes=${stats.overseerWakeCount}`,
    `interventions=${stats.overseerInterventionCount}`,
    `breakpoints=${stats.overseerBreakpointCount}`,
    `timeline_tokens=${stats.totalTimelineTokens}`,
    `timeline_input=${stats.totalInputTokens}`,
    `timeline_output=${stats.totalOutputTokens}`,
    snapshot?.usage
      ? `session_tokens=${snapshot.usage.total} input=${snapshot.usage.input} output=${snapshot.usage.output} loaded=${snapshot.usage.loaded}`
      : "session_tokens=-",
    normalizedPactStats
      ? `pact_nodes=${normalizedPactStats.nodeCount} pact_blobs=${normalizedPactStats.blobCount} normalized_bytes=${normalizedPactStats.normalizedBytes} original_bytes=${normalizedPactStats.originalBytes}`
      : "pact_stats=-",
    `scaffold_tokens_total=${scaffoldTotal}`,
    ...scaffoldTokenStats.map(
      (stat) =>
        `scaffold_tokens ${stat.type} id=${stat.id} coord=${stat.coord || "-"} tokens=${stat.tokens} source=${stat.source}`,
    ),
    stats.lastOverseerEvent
      ? `last_overseer=${stats.lastOverseerEvent.phase} ${stats.lastOverseerEvent.reason ?? stats.lastOverseerEvent.kind ?? ""}`.trim()
      : "last_overseer=-",
  ];
  return lines.join("\n");
}

function buildTokenTimelinePoint(
  value: unknown,
  fallbackIndex: number,
): TokenTimelinePoint | null {
  const record = objectValue(value);
  if (!record) return null;

  const requestEnvelope = objectValue(record.provider_request) ?? record;
  const requestPayload = providerPayloadFromRecord(requestEnvelope);
  const summary = summarizeActualRequestTokens(requestPayload);
  const usage = objectValue(record.usage) ?? objectValue(requestEnvelope.usage);
  const requestIndex = numberValue(record.request_index) ?? fallbackIndex;
  const inputTokens =
    numberValue(record.request_tokens_estimate) ??
    numberValue(record.input_tokens) ??
    numberValue(record.request_tokens) ??
    numberValue(record.prompt_tokens) ??
    numberValue(usage?.input_tokens) ??
    numberValue(usage?.input) ??
    summary?.totalTokens ??
    0;
  const outputTokens =
    numberValue(record.output_tokens) ??
    numberValue(record.completion_tokens) ??
    numberValue(usage?.output_tokens) ??
    numberValue(usage?.output) ??
    0;
  const totalTokens =
    numberValue(record.total_tokens) ??
    numberValue(record.tokens) ??
    numberValue(usage?.total_tokens) ??
    numberValue(usage?.total) ??
    inputTokens + outputTokens;
  const chars =
    numberValue(record.request_visible_chars) ??
    numberValue(record.request_chars) ??
    numberValue(record.request_body_chars) ??
    summary?.totalChars ??
    countProviderVisibleChars(requestPayload);
  const messages =
    numberValue(record.request_message_count) ??
    summary?.messages.length ??
    extractActualRequestMessages(requestPayload).length;
  const capturedAt = requestTimestamp(record, requestEnvelope);
  const cycle =
    numberValue(record.cycle) ??
    numberValue(record.episode) ??
    numberValue(record.message_cycle) ??
    numberValue(requestEnvelope.cycle) ??
    numberValue(requestEnvelope.episode) ??
    null;

  if (totalTokens <= 0 && chars <= 0 && messages <= 0) return null;

  return {
    index: requestIndex,
    label: `req ${requestIndex + 1}`,
    turnId:
      stringValue(record.turn_id) ??
      stringValue(requestEnvelope.turn_id) ??
      stringValue(record.turnId) ??
      null,
    cycle,
    provider:
      stringValue(record.provider) ??
      stringValue(requestEnvelope.provider) ??
      null,
    model:
      stringValue(record.model) ??
      stringValue(requestEnvelope.model) ??
      modelFromPayload(requestPayload),
    capturedAt,
    inputTokens,
    outputTokens,
    totalTokens: Math.max(totalTokens, inputTokens + outputTokens),
    chars,
    messages,
    estimated: summary != null || outputTokens === 0,
  };
}

function providerPayloadFromRecord(record: Record<string, unknown>): unknown {
  if ("request" in record) return record.request;
  if ("payload" in record) return record.payload;
  if ("body" in record) return record.body;
  if ("messages" in record || "contents" in record || "system" in record) {
    return record;
  }
  return null;
}

function modelFromPayload(value: unknown): string | null {
  const root = objectValue(value);
  if (!root) return null;
  return stringValue(root.model) ?? stringValue(root.model_name);
}

function requestTimestamp(
  record: Record<string, unknown>,
  requestEnvelope: Record<string, unknown>,
): number | null {
  const raw =
    numberValue(record.at) ??
    numberValue(record.captured_at) ??
    numberValue(record.created_at) ??
    numberValue(requestEnvelope.captured_at) ??
    numberValue(requestEnvelope.created_at);
  if (raw == null) return null;
  return raw < 10_000_000_000 ? raw * 1000 : raw;
}

function formatTimelineMeta(point: TokenTimelinePoint): string {
  const parts = [
    point.cycle != null ? `cycle ${point.cycle}` : null,
    point.turnId ? `turn ${point.turnId.slice(0, 8)}` : null,
    point.provider,
    point.model,
    point.capturedAt != null ? new Date(point.capturedAt).toLocaleTimeString() : null,
  ].filter(Boolean);
  return parts.join(" · ") || "-";
}

function formatTokenTimelineText(
  points: TokenTimelinePoint[],
  snapshot: ContextSnapshot | null,
  maxChars: number,
): string {
  if (points.length === 0) return "";
  const totalInput = points.reduce((sum, point) => sum + point.inputTokens, 0);
  const totalOutput = points.reduce((sum, point) => sum + point.outputTokens, 0);
  const lines = [
    "TOKENS OVER TIME",
    `requests: ${points.length}`,
    `timeline input/output: ${totalInput}/${totalOutput}`,
    snapshot?.usage
      ? `session input/output/total: ${snapshot.usage.input}/${snapshot.usage.output}/${snapshot.usage.total}`
      : null,
    "",
  ].filter((line): line is string => line != null);

  for (const point of points) {
    lines.push(
      [
        point.label,
        point.cycle != null ? `cycle=${point.cycle}` : null,
        point.turnId ? `turn=${point.turnId}` : null,
        `input=${point.inputTokens}`,
        `output=${point.outputTokens}`,
        `total=${point.totalTokens}`,
        `messages=${point.messages}`,
        `chars=${point.chars}`,
        point.estimated ? "estimated=true" : null,
      ]
        .filter(Boolean)
        .join(" "),
    );
  }

  return truncateDebugText(lines.join("\n"), maxChars);
}

function summarizeCurrentTextTokens(
  snapshot: ContextSnapshot | null,
  pactMessages: ComparableContextMessage[],
): CurrentTextTokenSummary | null {
  const chatMessages = snapshot?.messages ?? [];
  if (chatMessages.length > 0) {
    const totalChars = chatMessages.reduce(
      (sum, message) => sum + countProviderVisibleChars(message.content),
      0,
    );
    return {
      source: "chat text",
      messages: chatMessages.length,
      totalChars,
      totalTokens: estimateTokenCountFromChars(totalChars),
    };
  }

  if (pactMessages.length > 0) {
    const totalChars = pactMessages.reduce(
      (sum, message) => sum + message.chars,
      0,
    );
    return {
      source: "PACT text",
      messages: pactMessages.length,
      totalChars,
      totalTokens: estimateTokenCountFromChars(totalChars),
    };
  }

  const loaded = snapshot?.usage?.loaded;
  if (typeof loaded === "number" && Number.isFinite(loaded) && loaded > 0) {
    return {
      source: "loaded estimate",
      messages: 0,
      totalChars: loaded * 4,
      totalTokens: loaded,
    };
  }

  return null;
}

function extractActualRequestMessages(value: unknown): RequestMessageTokenStat[] {
  const root = objectValue(value);
  if (!root) return [];

  const messages: RequestMessageTokenStat[] = [];
  const system = root.system ?? root.system_instruction ?? root.systemInstruction;
  if (system != null) {
    messages.push(buildRequestMessageTokenStat({
      index: -1,
      label: "system",
      source: "system",
      role: "system",
      value: system,
    }));
  }

  const requestMessages = arrayValue(root.messages);
  if (requestMessages.length > 0) {
    requestMessages.forEach((message, index) => {
      messages.push(buildRequestMessageTokenStat({
        index,
        label: `#${index}`,
        source: "messages",
        role: requestMessageRole(message),
        value: requestMessagePayload(message),
      }));
    });
    return messages;
  }

  const contents = arrayValue(root.contents);
  if (contents.length > 0) {
    contents.forEach((content, index) => {
      messages.push(buildRequestMessageTokenStat({
        index,
        label: `content ${index}`,
        source: "contents",
        role: requestMessageRole(content),
        value: requestMessagePayload(content),
      }));
    });
    return messages;
  }

  const nestedRequest = objectValue(root.request);
  const nestedContents = arrayValue(nestedRequest?.contents);
  nestedContents.forEach((content, index) => {
    messages.push(buildRequestMessageTokenStat({
      index,
      label: `content ${index}`,
      source: "contents",
      role: requestMessageRole(content),
      value: requestMessagePayload(content),
    }));
  });

  return messages;
}

function buildRequestMessageTokenStat({
  index,
  label,
  source,
  role,
  value,
}: {
  index: number;
  label: string;
  source: RequestMessageTokenStat["source"];
  role: string;
  value: unknown;
}): RequestMessageTokenStat {
  const chars = countProviderVisibleChars(value);
  return {
    index,
    label,
    source,
    role,
    chars,
    tokens: estimateTokenCountFromChars(chars),
    parts: countRequestParts(value),
  };
}

function normalizeRequestMessageMetrics(value: unknown): RequestMessageTokenStat[] {
  const items = arrayValue(value);
  return items
    .map((item, fallbackIndex): RequestMessageTokenStat | null => {
      const record = objectValue(item);
      if (!record) return null;
      const index = numberValue(record.index) ?? fallbackIndex;
      const source = stringValue(record.source);
      if (
        source !== "system" &&
        source !== "messages" &&
        source !== "contents"
      ) {
        return null;
      }
      const chars = numberValue(record.chars);
      const tokens = numberValue(record.tokens);
      if (chars == null && tokens == null) return null;
      const resolvedChars = chars ?? (tokens != null ? tokens * 4 : 0);
      return {
        index,
        label:
          stringValue(record.label) ??
          (source === "system" ? "system" : `#${index}`),
        source,
        role: stringValue(record.role) ?? "message",
        chars: resolvedChars,
        tokens: tokens ?? estimateTokenCountFromChars(resolvedChars),
        parts: numberValue(record.parts) ?? 1,
      };
    })
    .filter((item): item is RequestMessageTokenStat => item != null);
}

function requestMessageRole(value: unknown): string {
  const record = objectValue(value);
  const role = record?.role ?? record?.author ?? record?.speaker;
  return typeof role === "string" && role.trim() ? role : "message";
}

function requestMessagePayload(value: unknown): unknown {
  const record = objectValue(value);
  if (!record) return value;
  const payload: Record<string, unknown> = {};
  for (const key of [
    "content",
    "contents",
    "parts",
    "text",
    "input",
    "output",
    "tool_calls",
    "toolCalls",
    "tool_call_id",
    "name",
    "function_call",
  ]) {
    const child = record[key];
    if (child != null) payload[key] = child;
  }
  return Object.keys(payload).length > 0 ? payload : record;
}

function countProviderVisibleChars(value: unknown): number {
  if (value == null) return 0;
  if (typeof value === "string") return value.length;
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value).length;
  }
  if (Array.isArray(value)) {
    return value.reduce((sum, child) => sum + countProviderVisibleChars(child), 0);
  }
  const record = objectValue(value);
  if (!record) return 0;

  const textLike = record.text ?? record.content ?? record.input ?? record.output;
  const parts = record.parts ?? record.content ?? record.contents;
  const toolCalls = record.tool_calls ?? record.toolCalls ?? record.function_call;
  let counted = 0;
  if (typeof textLike === "string") counted += textLike.length;
  if (Array.isArray(parts)) counted += countProviderVisibleChars(parts);
  if (toolCalls != null) counted += countProviderVisibleChars(toolCalls);
  if (counted > 0) return counted;

  try {
    return JSON.stringify(record).length;
  } catch {
    return String(record).length;
  }
}

function countRequestParts(value: unknown): number {
  if (value == null) return 0;
  if (typeof value === "string") return value.trim() ? 1 : 0;
  if (Array.isArray(value)) return Math.max(1, value.length);
  const record = objectValue(value);
  if (!record) return 1;
  const parts = record.parts ?? record.content ?? record.contents;
  return Array.isArray(parts) ? Math.max(1, parts.length) : 1;
}

function estimateTokenCountFromChars(chars: number): number {
  if (chars <= 0) return 0;
  return Math.max(1, Math.ceil(chars / 4));
}

function annotateActualRequestWithTokenCounts(
  value: unknown,
  summary: RequestTokenSummary | null,
): unknown {
  if (!summary) return value;
  const root = objectValue(value);
  if (!root) return value;
  const annotated: Record<string, unknown> = {
    _lens_request_tokens_estimate: summary.totalTokens,
    _lens_request_chars: summary.totalChars,
    _lens_request_token_note: summary.note,
    _lens_request_token_source: summary.source ?? "redacted_preview",
    ...root,
  };

  const systemStat = summary.messages.find((message) => message.source === "system");
  if (systemStat) {
    annotated._lens_system_tokens_estimate = systemStat.tokens;
    annotated._lens_system_chars = systemStat.chars;
  }

  if (Array.isArray(root.messages)) {
    annotated.messages = root.messages.map((message, index) =>
      annotateRequestMessageObject(
        message,
        summary.messages.find(
          (stat) => stat.source === "messages" && stat.index === index,
        ),
      ),
    );
  }

  if (Array.isArray(root.contents)) {
    annotated.contents = root.contents.map((content, index) =>
      annotateRequestMessageObject(
        content,
        summary.messages.find(
          (stat) => stat.source === "contents" && stat.index === index,
        ),
      ),
    );
  }

  const nestedRequest = objectValue(root.request);
  if (nestedRequest && Array.isArray(nestedRequest.contents)) {
    annotated.request = {
      ...nestedRequest,
      contents: nestedRequest.contents.map((content, index) =>
        annotateRequestMessageObject(
          content,
          summary.messages.find(
            (stat) => stat.source === "contents" && stat.index === index,
          ),
        ),
      ),
    };
  }

  return annotated;
}

function annotateRequestMessageObject(
  value: unknown,
  stat: RequestMessageTokenStat | undefined,
): unknown {
  if (!stat) return value;
  const record = objectValue(value);
  if (!record) {
    return {
      _lens_tokens_estimate: stat.tokens,
      _lens_chars: stat.chars,
      value,
    };
  }
  return {
    _lens_tokens_estimate: stat.tokens,
    _lens_chars: stat.chars,
    _lens_parts: stat.parts,
    ...record,
  };
}

function formatDebugValue(value: unknown, _maxChars: number): string {
  if (value == null) return "";
  let text: string;
  try {
    text = JSON.stringify(value, null, 2);
  } catch {
    text = String(value);
  }
  return text;
}

function formatTokenCount(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 10_000) return `${(tokens / 1_000).toFixed(1)}k`;
  return formatNumber(tokens);
}

function formatNumber(value: number): string {
  return new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 }).format(value);
}

function formatByteCount(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes >= 1_000_000) return `${(bytes / 1_000_000).toFixed(1)} MB`;
  if (bytes >= 1_000) return `${(bytes / 1_000).toFixed(1)} KB`;
  return `${formatNumber(bytes)} B`;
}

function numberValue(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function extractNormalizedPactStats(value: unknown): NormalizedPactStats | null {
  if (!value || typeof value !== "object") return null;
  const stats = (value as { stats?: unknown }).stats;
  if (!stats || typeof stats !== "object") return null;
  const record = stats as Record<string, unknown>;
  const nodeCount = numberValue(record.node_count);
  const blobCount = numberValue(record.blob_count);
  const originalBytes = numberValue(record.original_bytes);
  const normalizedBytes = numberValue(record.normalized_bytes);
  if (nodeCount == null || blobCount == null) {
    return null;
  }
  return {
    nodeCount,
    blobCount,
    originalBytes: originalBytes ?? 0,
    normalizedBytes: normalizedBytes ?? 0,
  };
}

function formatPactDebugValue(
  debug: ContextSnapshot["context_debug"],
  maxChars: number,
): string {
  if (!debug) return "";
  if (typeof debug.pact_xml === "string" && debug.pact_xml.trim()) {
    return truncateDebugText(debug.pact_xml, maxChars);
  }
  if (debug.pact == null) return "";
  return truncateDebugText(renderPactXml(debug.pact), maxChars);
}

function truncateDebugText(text: string, _maxChars: number): string {
  return text;
}

function renderPactXml(value: unknown, root = true): string {
  if (!value || typeof value !== "object") return "";
  const lines: string[] = [];
  renderPactXmlNode(value as Record<string, unknown>, lines, 0, root);
  return lines.join("\n");
}

function renderPactXmlNode(
  node: Record<string, unknown>,
  lines: string[],
  depth: number,
  root = false,
) {
  const indent = "  ".repeat(depth);
  const name = pactElementName(node, root);
  const attrs = pactAttributes(node);
  const children = orderedPactChildrenForDisplay(
    Array.isArray(node.children) ? node.children : [],
  );
  const content = typeof node.content === "string" ? node.content : "";
  const org = typeof node.org === "string" ? node.org : "";
  const truncatedChildren =
    typeof node.children_truncated === "number" ? node.children_truncated : 0;

  if (children.length === 0 && !content && !org && truncatedChildren === 0) {
    lines.push(`${indent}<${name}${attrs} />`);
    return;
  }

  lines.push(`${indent}<${name}${attrs}>`);
  if (org) {
    lines.push(`${indent}  <Org>${escapeXmlText(org)}</Org>`);
  }
  if (content) {
    for (const line of escapeXmlText(content).split("\n")) {
      lines.push(`${indent}  ${line}`);
    }
  }
  for (const child of children) {
    if (child && typeof child === "object") {
      renderPactXmlNode(child as Record<string, unknown>, lines, depth + 1);
    }
  }
  if (truncatedChildren > 0) {
    lines.push(`${indent}  <!-- ${truncatedChildren} children omitted from snapshot -->`);
  }
  lines.push(`${indent}</${name}>`);
}

function pactElementName(node: Record<string, unknown>, root: boolean): string {
  if (root) return "ContextRoot";
  const nodeType = stringValue(node.nodeType);
  if (nodeType) return pactNameFromType(nodeType);
  const scaffold = stringValue(node.scaffold);
  if (scaffold) {
    const base = pactNameFromType(scaffold);
    return base.endsWith("Scaffold") ? base : `${base}Scaffold`;
  }
  const type = stringValue(node.type);
  if (type) return pactNameFromType(type);
  return "Component";
}

function pactNameFromType(raw: string): string {
  const normalized = raw.replace(/^\^/, "");
  const mapped: Record<string, string> = {
    root: "ContextRoot",
    pact_root: "ContextRoot",
    Context: "ContextRoot",
    sys: "SystemHeader",
    system_header: "SystemHeader",
    seq: "ConversationHistory",
    ah: "ActiveMessage",
    message_turn: "MessageTurn",
    MessageTurn: "MessageTurn",
    message_container: "MessageContainer",
    MessageContainer: "MessageContainer",
    text: "TextContext",
    text_content: "TextContext",
    TextContent: "TextContext",
    tool_call: "ToolCall",
    ToolCall: "ToolCall",
    tool_result: "ToolResult",
    ToolResult: "ToolResult",
    overseer: "Overseer",
    overseer_section: "Section",
    overseer_field: "Field",
  };
  if (mapped[normalized]) return mapped[normalized];
  return toPascalCase(normalized);
}

function toPascalCase(value: string): string {
  const cleaned = value
    .replace(/Component$/, "")
    .replace(/[^A-Za-z0-9]+/g, " ")
    .trim();
  if (!cleaned) return "Component";
  const compact = cleaned
    .split(/\s+/)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join("");
  const safe = compact.replace(/[^A-Za-z0-9_]/g, "");
  return /^[A-Za-z_]/.test(safe) ? safe : `Component${safe}`;
}

function pactAttributes(node: Record<string, unknown>): string {
  const attrs = pactAttributeEntries(node)
    .map(([key, value]) => `${key}="${escapeXmlAttribute(value)}"`);
  return attrs.length ? ` ${attrs.join(" ")}` : "";
}

function pactAttributeEntries(node: Record<string, unknown>): Array<[string, string]> {
  const attrKeys = [
    "nodeType",
    "type",
    "id",
    "index",
    "parent_id",
    "coord",
    "offset",
    "relative_offset",
    "depth",
    "pact_depth",
    "message_sequence",
    "role",
    "configured",
    "enabled",
    "mounted",
    "provider",
    "model",
    "provider_string",
    "reasoning_effort",
    "root_id",
    "peer_id",
    "editable_prompt_path",
    "count",
    "kind",
    "event_id",
    "branch_id",
    "session_id",
    "run_id",
    "target_branch_id",
    "target_session_id",
    "target_run_id",
    "goal_id",
    "scaffold_id",
    "operation",
    "scaffold",
    "ttl",
    "cad",
    "cycle",
    "cycle_age",
    "message_cycle",
    "active",
    "priority",
    "key",
    "tags",
    "created_at_iso",
    "created_at_ns",
    "creation_index",
    "content_chars",
  ];
  return attrKeys
    .map((key) => {
      const value = xmlAttributeValue(node[key]);
      return value == null ? null : ([key, value] as [string, string]);
    })
    .filter((entry): entry is [string, string] => Boolean(entry));
}

function xmlAttributeValue(value: unknown): string | null {
  if (value == null || value === "" || value === false) return null;
  let text: string;
  if (Array.isArray(value)) {
    if (value.length === 0) return null;
    text = value.map(String).join(",");
  } else if (typeof value === "object") {
    try {
      text = JSON.stringify(value);
    } catch {
      text = String(value);
    }
  } else {
    text = String(value);
  }
  text = text.replace(/\s+/g, " ").trim();
  return text.length > 120 ? `${text.slice(0, 117)}...` : text;
}

function pactNameColor(name: string): string {
  const lower = name.toLowerCase();
  if (lower.includes("system")) return "text-sky-300";
  if (lower.includes("scaffold") || lower.includes("notes")) return "text-violet-300";
  if (lower.includes("tool")) return "text-orange-300";
  if (lower.includes("message") || lower.includes("conversation")) {
    return "text-emerald-300";
  }
  if (lower.includes("text") || lower.includes("content")) return "text-teal-300";
  return "text-blue-300";
}

function summarizePactNode(
  node: Record<string, unknown>,
  childCount: number,
  content: string,
  org: string,
  truncatedChildren: number,
): string {
  const parts: string[] = [];
  const age = stringValue(node.cycle_age);
  const ttl = stringValue(node.ttl);
  const cad = stringValue(node.cad);
  const messageCycle = stringValue(node.message_cycle);
  if (age && age !== "0") {
    parts.push(`age ${age}`);
  }
  if (ttl) {
    parts.push(`ttl ${ttl}`);
  }
  if (cad) {
    parts.push(`cad ${cad}`);
  }
  if (messageCycle && messageCycle !== "0") {
    parts.push(`m${messageCycle}`);
  }
  if (childCount > 0) {
    parts.push(`${childCount} ${childCount === 1 ? "child" : "children"}`);
  }
  if (content) {
    parts.push(`${content.length} chars`);
  }
  if (org) {
    parts.push("org");
  }
  if (truncatedChildren > 0) {
    parts.push(`+${truncatedChildren} hidden`);
  }
  return parts.join(" · ");
}

function pactCycleTone(cycleValue: unknown): {
  border: string;
  badge: string;
  label: string | null;
} {
  const parsed =
    typeof cycleValue === "number"
      ? cycleValue
      : typeof cycleValue === "string" && cycleValue.trim()
        ? Number(cycleValue)
        : NaN;
  if (!Number.isFinite(parsed)) {
    return {
      border: "border-transparent",
      badge: "bg-secondary text-muted-foreground",
      label: null,
    };
  }
  const cycle = Math.trunc(parsed);
  const tones = [
    {
      border: "border-sky-500/40",
      badge: "bg-sky-500/15 text-sky-200",
    },
    {
      border: "border-emerald-500/40",
      badge: "bg-emerald-500/15 text-emerald-200",
    },
    {
      border: "border-amber-500/40",
      badge: "bg-amber-500/15 text-amber-200",
    },
    {
      border: "border-violet-500/40",
      badge: "bg-violet-500/15 text-violet-200",
    },
    {
      border: "border-rose-500/40",
      badge: "bg-rose-500/15 text-rose-200",
    },
  ];
  return {
    ...tones[Math.abs(cycle) % tones.length],
    label: `c${cycle}`,
  };
}

function pactNodeKey(node: Record<string, unknown>, index: number): string {
  return (
    stringValue(node.id) ??
    `${stringValue(node.type) ?? stringValue(node.nodeType) ?? "node"}-${index}`
  );
}

function escapeXmlAttribute(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escapeXmlText(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function stringValue(value: unknown): string | null {
  if (value == null) return null;
  return String(value);
}

function buildDebugReport(input: {
  snapshot: ContextSnapshot | null;
  sessionId: string | null;
  inFlight: boolean;
  messages: number;
  toolCalls: number;
  pending: number;
  queuedAdds: number;
  queuedRemovals: number;
  activeProfile: string | null;
  windowMode: boolean;
}): string {
  return formatDebugValue(
    {
      captured_at: new Date().toISOString(),
      lens_runtime: {
        surface: input.windowMode ? "window" : "side_panel",
        session_id: input.sessionId,
        profile_id: input.activeProfile,
        in_flight: input.inFlight,
        messages: input.messages,
        tool_calls: input.toolCalls,
        queued_messages: input.pending,
        queued_context_adds: input.queuedAdds,
        queued_context_removals: input.queuedRemovals,
      },
      snapshot: input.snapshot,
    },
    100_000,
  );
}

function shortSessionLabel(sessionId: string): string {
  return sessionId.length > 10 ? `${sessionId.slice(0, 10)}…` : sessionId;
}
