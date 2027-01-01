import "../context-explorer.css";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { egregoreChatEnabled } from "@/lib/buildFeatures";
import { PanelSurface } from "@/ui/design/patterns";
import { ContextExplorerHeader } from "./header";
import { useSettings } from "@/stores/workbench/appChrome";
import { useChatPort } from "@/stores/session/sessions";
import type { PaneContributionRenderProps } from "@/ui/workbench/protocol";
import {
  buildContextDashboardStats,
  buildDebugReport,
  buildTraditionalSnapshotPayload,
  extractComponentProjectionStats,
  extractScaffoldTokenStats,
  extractTransactionTraceStats,
  formatComponentProjectionText,
  formatDashboardText,
  formatDebugValue,
  formatTransactionTraceText,
  normalizeWireRequest,
  numberValue,
  objectValue,
  type ContextExplorerRuntime,
} from "../helpers";
import {
  annotateActualRequestWithTokenCounts,
  buildRequestTokenTimeline,
  extractPactComparableMessages,
  extractRequestComparableMessages,
  formatComparisonDebugValue,
  formatPactDebugValue,
  formatTokenCount,
  formatTokenTimelineText,
  latestOutboundRequestMetrics,
  providerPayloadFromRecord,
  summarizeActualRequestTokens,
  summarizeCurrentTextTokens,
} from "../analysis";
import {
  OverseerLifecycleContent,
  extractOverseerRequests,
  formatOverseerLifecycleText,
} from "../overseerViews";
import {
  ComparisonDebugContent,
  DebugPane,
  PactDebugContent,
  ProviderRequestLogContent,
  RequestJsonDebugContent,
  TokenTimelineContent,
} from "../debugViews";
import {
  ComponentProjectionTable,
  ContextDashboard,
  DashboardPanel,
  RuntimeSummary,
  ScaffoldTokenBreakdown,
  TransactionTraceContent,
  WireRequestSummary,
} from "../dashboardViews";
import {
  BusMessagesContent,
  RuntimeVariablesContent,
  buildBusMessageRows,
  buildRuntimeVariableRows,
  formatBusMessagesText,
  formatRuntimeVariablesText,
} from "../runtimeViews";
import {
  ContextExplorerTabBar,
  type ContextExplorerTab,
  type PactViewMode,
} from "./tabs";
import { useContextExplorerState } from "./state";
import {
  AnalyticsChecker,
  ContextSourceSwitch,
} from "@/ui/features/analytics/AnalyticsChecker";
import {
  CONTEXT_EXPLORER_SOURCE_KEY as SOURCE_KEY,
  resolveContextExplorerSource,
  type ContextSource,
} from "../contextSource";
import {
  hasPendingAnalyticsFocus,
  onAnalyticsFocus,
} from "@/ui/features/analytics/analyticsLink";

export function ContextExplorerSurface({ pane }: PaneContributionRenderProps) {
  const chat = useChatPort();

  return (
    <ContextExplorerView
      pane={pane}
      runtime={{
        snapshot: chat.snapshot,
        inFlight: chat.inFlight,
        sessionId: chat.sessionId,
        messageCount: chat.messages.length,
        toolCallCount: chat.toolCalls.length,
        pendingCount: chat.pendingMessages.length,
        activeProfileId: chat.activeProfile?.profile_id ?? null,
        overseerStatus: chat.overseerStatus,
        refreshContext: chat.refreshContext,
      }}
      windowMode={false}
    />
  );
}

function storedSource(): ContextSource {
  if (hasPendingAnalyticsFocus()) return "analytics";
  try {
    return resolveContextExplorerSource(window.localStorage.getItem(SOURCE_KEY));
  } catch {
    return "analytics";
  }
}

/** the explorer reads either Analytics (Proxy + All) or the Egregore Context. */
function ContextExplorerView(props: {
  pane: PaneContributionRenderProps["pane"];
  runtime: ContextExplorerRuntime;
  windowMode: boolean;
}) {
  const [source, setSourceState] = useState<ContextSource>(storedSource);
  const setSource = (next: ContextSource) => {
    const value = resolveContextExplorerSource(next);
    setSourceState(value);
    try {
      window.localStorage.setItem(SOURCE_KEY, value);
    } catch {
      // best-effort preference
    }
  };
  // A deep link (ticket, project, team, agent usage) always lands on Analytics.
  useEffect(() => onAnalyticsFocus(() => setSourceState("analytics")), []);
  if (source === "analytics" || resolveContextExplorerSource(source) !== source) {
    return (
      <PanelSurface className="lens-an-surface">
        <AnalyticsChecker
          onSource={setSource}
          windowMode={props.windowMode || props.pane.chrome === "floating"}
        />
      </PanelSurface>
    );
  }
  return (
    <EgregoreContextView
      {...props}
      sourceSwitch={<ContextSourceSwitch source="egregore" onChange={setSource} />}
    />
  );
}

function EgregoreContextView({
  pane,
  runtime,
  windowMode,
  sourceSwitch,
}: {
  pane: PaneContributionRenderProps["pane"];
  runtime: ContextExplorerRuntime;
  windowMode: boolean;
  sourceSwitch: ReactNode;
}) {
  const { experimental } = useSettings();
  const {
    copied,
    copyText,
    displayedSnapshot,
    effectiveSessionId,
    explicitSessionId,
    floatingMode,
    followsCurrentSession,
    inspectLiveSnapshot,
    inspectSnapshotIndex,
    inspectedIndex,
    latestHistoryIndex,
    navigationIndex,
    refresh,
    refreshError,
    refreshing,
    selectSession,
    sessionOptions,
    snapshotLabel,
    visibleOverseerEvents,
  } = useContextExplorerState({ pane, runtime, windowMode });
  const debug = displayedSnapshot?.context_debug;
  const maxChars = experimental.contextExplorerMaxChars;
  const providerRequest = normalizeWireRequest(debug?.provider_request);
  const pactTree = debug?.pact ?? null;
  const overseerSnapshot = debug?.overseer ?? null;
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
    ? (providerRequest.request ??
      providerPayloadFromRecord(providerRequest as Record<string, unknown>))
    : null;
  const selectedRequestIndex = numberValue(
    objectValue(debug?.provider_request_source)?.selected_request_index,
  );
  const requestTokenSummary = useMemo(
    () =>
      summarizeActualRequestTokens(
        requestPayload,
        latestOutboundRequestMetrics(
          debug?.provider_request_log,
          selectedRequestIndex,
        ),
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
    () =>
      buildRuntimeVariableRows(debug?.argument_values, debug?.argument_sources),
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
    () =>
      annotateActualRequestWithTokenCounts(requestPayload, requestTokenSummary),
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
  const traditionalPactText = formatDebugValue(
    traditionalPactPayload,
    maxChars,
  );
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
    [dashboardStats, displayedSnapshot, effectiveSessionId, scaffoldTokenStats],
  );
  const requestMessages = useMemo(
    () => extractRequestComparableMessages(requestPayload),
    [requestPayload],
  );
  const comparisonText = useMemo(
    () => formatComparisonDebugValue(pactMessages, requestMessages, maxChars),
    [maxChars, pactMessages, requestMessages],
  );
  const [activeTab, setActiveTab] = useState<ContextExplorerTab>("dashboard");
  const [pactViewMode, setPactViewMode] = useState<PactViewMode>("realtime");
  const [expandAllTrees, setExpandAllTrees] = useState(false);
  const pactPaneTitle =
    pactViewMode === "realtime" ? "Realtime PACT" : "Traditional Snapshot";
  const pactPaneSubtitle =
    pactViewMode === "realtime"
      ? "The live XML-shaped context substrate Lens is holding."
      : "The classic ContextSnapshot shape used by the app shell.";
  const pactPaneText =
    pactViewMode === "realtime" ? pactText : traditionalPactText;
  const report = buildDebugReport({
    snapshot: displayedSnapshot,
    sessionId: effectiveSessionId,
    inFlight: runtime.inFlight,
    messages: displayedSnapshot?.messages?.length ?? runtime.messageCount,
    toolCalls: runtime.toolCallCount,
    pending: runtime.pendingCount,
    activeProfile: runtime.activeProfileId,
    windowMode: floatingMode,
  });

  return (
    <PanelSurface className="min-w-0 overflow-hidden">
      <ContextExplorerHeader
        copied={copied}
        explicitSessionId={explicitSessionId}
        followsCurrentSession={followsCurrentSession}
        inspectedIndex={inspectedIndex}
        latestHistoryIndex={latestHistoryIndex}
        navigationIndex={navigationIndex}
        onCopyText={copyText}
        onInspectLiveSnapshot={inspectLiveSnapshot}
        onInspectSnapshotIndex={inspectSnapshotIndex}
        onRefresh={refresh}
        onSelectSession={selectSession}
        refreshError={refreshError}
        refreshing={refreshing}
        report={report}
        runtime={runtime}
        sessionOptions={sessionOptions}
        snapshotLabel={snapshotLabel}
        sourceSwitch={sourceSwitch}
        windowMode={floatingMode}
      />

      {!experimental.contextExplorerEnabled ? (
        <div className="lens-explorer-disabled-notice">
          Context comparison is disabled in Settings.
        </div>
      ) : (
        <div className="lens-explorer-scroll-body">
          <RuntimeSummary
            snapshot={displayedSnapshot}
            sessionId={effectiveSessionId}
            inFlight={runtime.inFlight}
            messageCount={
              displayedSnapshot?.messages?.length ?? runtime.messageCount
            }
            toolCallCount={runtime.toolCallCount}
            pendingCount={runtime.pendingCount}
            activeProfileId={runtime.activeProfileId}
            currentTextTokenSummary={currentTextTokenSummary}
            artifactSource={debug?.source ?? null}
            copied={copied === "report"}
            windowMode={floatingMode}
          />

          {experimental.contextExplorerShowMetadata && (
            <WireRequestSummary
              request={providerRequest}
              tokenSummary={requestTokenSummary}
            />
          )}

          <ContextExplorerTabBar
            activeTab={activeTab}
            expandAllTrees={expandAllTrees}
            onSelectTab={setActiveTab}
            onToggleExpandAll={() => setExpandAllTrees((expanded) => !expanded)}
            pactViewMode={pactViewMode}
            onPactViewModeChange={setPactViewMode}
          />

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
            <div className="lens-explorer-context-grid">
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
                subtitle={
                  requestTokenSummary
                    ? `The redacted post-interceptor provider payload · ${formatTokenCount(requestTokenSummary.totalTokens)} tokens est`
                    : "The redacted post-interceptor provider payload."
                }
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
            <div className="lens-explorer-tokens-outer lens-explorer-stack-3">
              <div className="lens-explorer-tokens-grid">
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
                {egregoreChatEnabled && (
                  <DashboardPanel
                    title="Scaffold Tokens"
                    subtitle="Rendered scaffold XML contribution to current context"
                  >
                    <ScaffoldTokenBreakdown stats={scaffoldTokenStats} />
                  </DashboardPanel>
                )}
              </div>
              {transactionTraces.length > 0 && (
                <DebugPane
                  title="Transaction Trace"
                  subtitle="Authored, preflight, provider, response, post-response, and final PACT phases."
                  text={transactionTraceText}
                  empty="No transaction trace rows captured yet."
                  onCopy={(text) => copyText("trace", text)}
                  copied={copied === "trace"}
                  renderContent={
                    <TransactionTraceContent traces={transactionTraces} />
                  }
                />
              )}
            </div>
          ) : activeTab === "components" ? (
            <div className="lens-explorer-tokens-outer lens-explorer-stack-3">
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
                      components:
                        objectValue(debug?.component_projection)?.components ??
                        [],
                      component_transactions:
                        debug?.component_transactions ?? [],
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
              renderContent={
                <RuntimeVariablesContent rows={runtimeVariables} />
              }
            />
          ) : activeTab === "bus" && egregoreChatEnabled ? (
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
            <div className="lens-explorer-overseer-grid">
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
