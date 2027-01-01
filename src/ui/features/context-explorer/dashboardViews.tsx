import { egregoreChatEnabled } from "@/lib/buildFeatures";
import { CopySign } from "@/ui/design/motion/CopyWords";
import type { ReactNode } from "react";
import type { OverseerEvent } from "@/ports";
import type { ContextSnapshot } from "@/lib/types";
import { IconButton } from "@/ui/design/primitives";
import {
  formatNumber,
  stringValue,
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
} from "./helpers";
import { formatTokenCount } from "./analysis";
import { humanDisplayName, humanizeEnumToken } from "@/lib/humanLabels";
import {
  formatOverseerTime,
  overseerEventKey,
  overseerPhaseClass,
} from "./overseerViews";

export function ContextDashboard({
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
    <section className="lens-explorer-dashboard">
      <div className="lens-explorer-dashboard-top-bar">
        <div className="lens-explorer-dashboard-top-title-block">
          <h2 className="lens-explorer-dashboard-top-title">Context Dashboard</h2>
          <p className="lens-explorer-dashboard-top-subtitle">
            Session runtime, request volume, token movement, and auxiliary
            supervision.
          </p>
        </div>
        <IconButton
          type="button"
          title="Copy dashboard report"
          aria-label="Copy dashboard report"
          variant="ghost"
          size="icon-sm"
          onClick={() => onCopy(text)}
          className="lens-explorer-dashboard-copy-btn"
        >
          <CopySign copied={copied} className="lens-explorer-glyph-sm" />
        </IconButton>
      </div>

      <div className="lens-explorer-metrics-grid">
        <DashboardMetric
          label="Runtime"
          value={inFlight ? "in flight" : "idle"}
          tone={inFlight ? "warn" : "good"}
        />
        <DashboardMetric label="Session" value={sessionId ?? "-"} />
        <DashboardMetric
          label="Cycle"
          value={stringValue(snapshot?.episode) ?? "-"}
        />
        <DashboardMetric label="Provider" value={snapshot?.provider ?? "-"} />
        <DashboardMetric
          label="Core requests"
          value={formatNumber(stats.coreRequestCount)}
          tone={stats.coreRequestCount > 1 ? "warn" : "neutral"}
        />
        <DashboardMetric
          label="Provider calls"
          value={
            stats.coreProviderCalls != null
              ? formatNumber(stats.coreProviderCalls)
              : "-"
          }
        />
        <DashboardMetric
          label="Outbound calls"
          value={
            stats.coreOutboundCalls != null
              ? formatNumber(stats.coreOutboundCalls)
              : "-"
          }
        />
        <DashboardMetric
          label="Request captured"
          value={stats.requestCaptured ? "yes" : "no"}
          tone={stats.requestCaptured ? "good" : "warn"}
        />
        <DashboardMetric
          label="Tokens timeline"
          value={`${formatTokenCount(stats.totalTimelineTokens)} est`}
        />
        <DashboardMetric
          label="Input / Output"
          value={`${formatTokenCount(stats.totalInputTokens)} ↑ / ${formatTokenCount(stats.totalOutputTokens)} ↓`}
        />
        <DashboardMetric
          label="Session total"
          value={
            snapshot?.usage
              ? `${formatTokenCount(snapshot.usage.total)} tokens`
              : "-"
          }
        />
        <DashboardMetric
          label="Loaded tokens"
          value={
            snapshot?.usage
              ? `${formatTokenCount(snapshot.usage.loaded)} est`
              : "-"
          }
        />
        <DashboardMetric
          label="Overseer requests"
          value={formatNumber(stats.overseerRequestCount)}
          tone={stats.overseerRequestCount > 0 ? "aux" : "neutral"}
        />
        <DashboardMetric
          label="Overseer wakes"
          value={formatNumber(stats.overseerWakeCount)}
          tone={stats.overseerWakeCount > 0 ? "aux" : "neutral"}
        />
        <DashboardMetric
          label="Interventions"
          value={formatNumber(stats.overseerInterventionCount)}
          tone={stats.overseerInterventionCount > 0 ? "warn" : "neutral"}
        />
        <DashboardMetric
          label="Breakpoints"
          value={formatNumber(stats.overseerBreakpointCount)}
          tone={stats.overseerBreakpointCount > 0 ? "warn" : "neutral"}
        />
      </div>

      <div>
        <DashboardPanel
          title="Tokens Over Time"
          subtitle="Captured request payload estimates"
        >
          <MiniTokenChart points={tokenTimeline} />
        </DashboardPanel>
      </div>

      {egregoreChatEnabled && (
        <DashboardPanel
          title="Scaffold Tokens"
          subtitle="Rendered scaffold XML contribution to the current context"
        >
          <ScaffoldTokenBreakdown stats={scaffoldTokenStats} />
        </DashboardPanel>
      )}

      <DashboardPanel
        title="Transaction Phases"
        subtitle="Committed trace rows behind this Context Explorer view"
      >
        <TransactionTraceMini traces={transactionTraces} />
      </DashboardPanel>

      <div className="lens-explorer-overseer-grid">
        <DashboardPanel
          title="Overseer"
          subtitle="Auxiliary request and intervention surface"
        >
          <div className="lens-explorer-scaffold-stack">
            <div className="lens-explorer-overseer-status">
              <div className="lens-explorer-overseer-status-row">
                <span className="lens-explorer-overseer-status-label">
                  {overseerStatus?.label ?? "No active overseer"}
                </span>
                <span className="lens-explorer-overseer-status-time">
                  {overseerStatus
                    ? formatOverseerTime(overseerStatus.timestamp)
                    : "-"}
                </span>
              </div>
              {overseerStatus?.detail ? (
                <div className="lens-explorer-overseer-status-detail">
                  {overseerStatus.detail}
                </div>
              ) : null}
            </div>
            <div className="lens-explorer-overseer-mini-metrics">
              <DashboardMetric
                label="Requests"
                value={formatNumber(stats.overseerRequestCount)}
                tone="aux"
              />
              <DashboardMetric
                label="Wakes"
                value={formatNumber(stats.overseerWakeCount)}
                tone="aux"
              />
              <DashboardMetric
                label="Errors"
                value={formatNumber(stats.overseerErrorCount)}
                tone={stats.overseerErrorCount > 0 ? "bad" : "neutral"}
              />
            </div>
          </div>
        </DashboardPanel>

        <DashboardPanel
          title="Breakpoints / Interventions"
          subtitle="Pause, block, boundary, and steering signals"
        >
          {overseerEvents.length === 0 ? (
            <div className="lens-explorer-bp-empty">
              No auxiliary lifecycle events captured yet.
            </div>
          ) : (
            <div className="lens-explorer-bp-list">
              {overseerEvents.slice(-6).map((event, index) => (
                <div
                  key={`${overseerEventKey(event)}-${index}`}
                  className="lens-explorer-bp-item"
                >
                  <div className="lens-explorer-bp-item-header">
                    <span className={overseerPhaseClass(event.phase)}>
                      {event.phase || "event"}
                    </span>
                    <span className="lens-explorer-bp-item-time">
                      {formatOverseerTime(event.timestamp_ms)}
                    </span>
                  </div>
                  <div className="lens-explorer-bp-item-reason">
                    {event.reason ||
                      event.kind ||
                      event.trigger_id ||
                      "auxiliary event"}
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
      <div className="lens-explorer-trace-mini-empty">
        No transaction trace rows captured yet.
      </div>
    );
  }
  const phaseCounts = traces.reduce<Record<string, number>>((acc, trace) => {
    acc[trace.phase] = (acc[trace.phase] ?? 0) + 1;
    return acc;
  }, {});
  return (
    <div className="lens-explorer-trace-mini-stack">
      <div className="lens-explorer-trace-mini-tags">
        {Object.entries(phaseCounts).map(([phase, count]) => (
          <span
            key={phase}
            className="lens-explorer-trace-mini-tag"
          >
            {phase} {count}
          </span>
        ))}
      </div>
      <div className="lens-explorer-trace-mini-table">
        {traces.slice(-8).map((trace) => (
          <div
            key={trace.id}
            className="lens-explorer-trace-mini-row"
          >
            <span className="lens-explorer-trace-index">
              #{trace.transactionIndex ?? "-"}
            </span>
            <span className="lens-explorer-muted u-truncate">
              {trace.phase}
            </span>
            <span className="lens-explorer-code-tiny-muted">
              {[
                trace.hasProviderRequest ? "req" : "",
                trace.hasProviderResponse ? "res" : "",
                trace.hasPact ? "pact" : "",
              ]
                .filter(Boolean)
                .join(" / ") || "-"}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

export function TransactionTraceContent({
  traces,
}: {
  traces: TransactionTraceStat[];
}) {
  if (traces.length === 0) {
    return (
      <div className="lens-explorer-empty-notice">
        No transaction trace rows captured yet.
      </div>
    );
  }
  return (
    <div className="lens-explorer-trace-body">
      <div className="lens-explorer-trace-table">
        <div className="lens-explorer-trace-thead">
          <span>Index</span>
          <span>Phase</span>
          <span>Turn</span>
          <span>Refs</span>
          <span>Created</span>
        </div>
        {traces.map((trace) => (
          <div
            key={trace.id}
            className="lens-explorer-trace-row"
          >
            <span className="lens-explorer-trace-index">
              {trace.transactionIndex ?? "-"}
            </span>
            <span className="lens-explorer-trace-phase">{trace.phase}</span>
            <span className="lens-explorer-code-muted u-truncate">
              {trace.turnId ?? "-"}
            </span>
            <span className="lens-explorer-code-muted u-truncate">
              {[
                trace.hasPact ? "PACT" : "",
                trace.hasProviderRequest ? "provider request" : "",
                trace.hasProviderResponse ? "provider response" : "",
                trace.eventCount ? `${trace.eventCount} events` : "",
                trace.mutationCount ? `${trace.mutationCount} mutations` : "",
              ]
                .filter(Boolean)
                .join(" · ") || "-"}
            </span>
            <span className="lens-explorer-code-tiny-muted u-truncate">
              {trace.createdAt ?? "-"}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

export function ComponentProjectionTable({
  stats,
}: {
  stats: ComponentProjectionStat[];
}) {
  if (stats.length === 0) {
    return (
      <div className="lens-explorer-proj-empty">
        No PACT component projection is available yet.
      </div>
    );
  }
  return (
    <div className="lens-explorer-proj-table">
      <div className="lens-explorer-proj-thead">
        <span>Component</span>
        <span>Kind</span>
        <span>Rev</span>
        <span>State</span>
        <span>Projection</span>
        <span>Total</span>
      </div>
      {stats.map((stat) => {
        const componentLabel = humanDisplayName(
          stat.view || (stat.kind ? humanizeEnumToken(stat.kind) : null),
          "Component",
        );
        return (
        <div
          key={stat.id}
          className="lens-explorer-proj-row"
        >
          <span
            className="lens-explorer-code-primary u-min-w-0 u-truncate"
            title={componentLabel}
          >
            {componentLabel}
          </span>
          <span
            className="lens-explorer-code-muted u-truncate"
            title={stat.kind}
          >
            {stat.kind}
          </span>
          <span className="lens-explorer-code-muted">
            {stat.revision ?? "-"}
          </span>
          <span className="lens-explorer-proj-state">
            {formatTokenCount(stat.stateTokens)}
          </span>
          <span className="lens-explorer-proj-projection">
            {formatTokenCount(stat.projectionTokens)}
          </span>
          <span className="lens-explorer-code-primary">
            {formatTokenCount(stat.totalTokens)}
          </span>
        </div>
        );
      })}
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
  const toneClass = `lens-explorer-tone-${tone}`;
  return (
    <div className="lens-explorer-metric-cell">
      <div className="lens-explorer-metric-label">
        {label}
      </div>
      <div className={`lens-explorer-metric-value ${toneClass}`}>
        {value}
      </div>
    </div>
  );
}

export function DashboardPanel({
  children,
  subtitle,
  title,
}: {
  children: ReactNode;
  subtitle: string;
  title: string;
}) {
  return (
    <section className="lens-explorer-panel">
      <div className="lens-explorer-panel-header">
        <h3 className="lens-explorer-panel-title">{title}</h3>
        <p className="lens-explorer-panel-subtitle">{subtitle}</p>
      </div>
      <div className="lens-explorer-panel-body">{children}</div>
    </section>
  );
}

function MiniTokenChart({ points }: { points: TokenTimelinePoint[] }) {
  if (points.length === 0) {
    return (
      <div className="lens-explorer-minichart-empty">
        No token timeline captured yet.
      </div>
    );
  }
  const maxTokens = Math.max(1, ...points.map((point) => point.totalTokens));
  return (
    <div className="lens-explorer-minichart-stack">
      <div className="lens-explorer-minichart-bars">
        {points.slice(-40).map((point) => {
          const height = `${Math.max(4, Math.round((point.totalTokens / maxTokens) * 100))}%`;
          return (
            <div
              key={`${point.index}-${point.turnId ?? "turn"}-${point.capturedAt ?? "time"}`}
              title={`${point.label}: ${formatTokenCount(point.totalTokens)} tokens`}
              className="lens-explorer-minichart-bar-col"
            >
              <div
                className="lens-explorer-minichart-bar-fill"
                style={{ height }}
              />
            </div>
          );
        })}
      </div>
      <div className="lens-explorer-minichart-legend">
        {points.slice(-4).map((point) => (
          <div
            key={`legend-${point.index}-${point.turnId ?? "turn"}`}
            className="lens-explorer-minichart-legend-cell"
          >
            <div className="lens-explorer-minichart-legend-label">
              {point.label}
            </div>
            <div className="lens-explorer-minichart-legend-io">
              {formatTokenCount(point.inputTokens)} ↑ /{" "}
              {formatTokenCount(point.outputTokens)} ↓
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

export function ScaffoldTokenBreakdown({
  stats,
}: {
  stats: ScaffoldTokenStat[];
}) {
  if (stats.length === 0) {
    return (
      <div className="lens-explorer-scaffold-empty">
        No scaffold token counts are available for this snapshot.
      </div>
    );
  }

  const total = stats.reduce((sum, stat) => sum + stat.tokens, 0);
  const maxTokens = Math.max(1, ...stats.map((stat) => stat.tokens));

  return (
    <div className="lens-explorer-scaffold-stack">
      <div className="lens-explorer-scaffold-metrics">
        <DashboardMetric
          label="Total"
          value={`${formatTokenCount(total)} est`}
        />
        <DashboardMetric label="Scaffolds" value={formatNumber(stats.length)} />
        <DashboardMetric
          label="Largest"
          value={`${stats[0]?.label ?? "-"} ${stats[0] ? formatTokenCount(stats[0].tokens) : ""}`.trim()}
          tone={stats[0]?.tokens > 8000 ? "warn" : "neutral"}
        />
      </div>
      <div className="lens-explorer-scaffold-list">
        {stats.map((stat) => {
          const width = `${Math.max(2, Math.round((stat.tokens / maxTokens) * 100))}%`;
          const percent =
            total > 0 ? Math.round((stat.tokens / total) * 100) : 0;
          return (
            <div
              key={`${stat.id}-${stat.type}-${stat.coord}`}
              title={`${stat.summary || stat.type} · ${stat.coord || "no coord"} · ${stat.source}`}
              className="lens-explorer-scaffold-item"
            >
              <div className="lens-explorer-scaffold-item-header">
                <div className="lens-explorer-scaffold-item-info">
                  <div className="lens-explorer-scaffold-item-label u-truncate">{stat.label}</div>
                  <div className="lens-explorer-scaffold-item-id">
                    {stat.id} {stat.coord ? `· ${stat.coord}` : ""} ·{" "}
                    {stat.source}
                  </div>
                </div>
                <div className="lens-explorer-scaffold-item-tokens">
                  <div>{formatTokenCount(stat.tokens)} est</div>
                  <div className="lens-explorer-scaffold-item-pct">
                    {percent}%
                  </div>
                </div>
              </div>
              <div className="lens-explorer-scaffold-bar-track">
                <div
                  className="lens-explorer-scaffold-bar-fill"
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

export function RuntimeSummary({
  snapshot,
  sessionId,
  inFlight,
  messageCount,
  toolCallCount,
  pendingCount,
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
  activeProfileId: string | null;
  currentTextTokenSummary: CurrentTextTokenSummary | null;
  artifactSource: string | null;
  copied: boolean;
  windowMode: boolean;
}) {
  return (
    <div className="lens-explorer-metrics-grid lens-explorer-mb-3">
      <SummaryCell
        label="Surface"
        value={windowMode ? "window" : "side panel"}
      />
      <SummaryCell label="Session" value={sessionId ?? "-"} />
      <SummaryCell label="Profile" value={activeProfileId ?? "-"} />
      <SummaryCell label="Provider" value={snapshot?.provider ?? "-"} />
      <SummaryCell
        label="Episode"
        value={stringValue(snapshot?.episode) ?? "-"}
      />
      <SummaryCell label="Runtime" value={inFlight ? "in flight" : "idle"} />
      <SummaryCell label="Messages" value={String(messageCount)} />
      <SummaryCell label="Tools" value={String(toolCallCount)} />
      <SummaryCell
        label="Current tokens"
        value={
          currentTextTokenSummary
            ? `${formatTokenCount(currentTextTokenSummary.totalTokens)} est`
            : "-"
        }
      />
      <SummaryCell
        label="Current chars"
        value={
          currentTextTokenSummary
            ? formatNumber(currentTextTokenSummary.totalChars)
            : "-"
        }
      />
      <SummaryCell label="Queued" value={String(pendingCount)} />
      <SummaryCell
        label="Current source"
        value={currentTextTokenSummary ? currentTextTokenSummary.source : "-"}
      />
      <SummaryCell label="Context source" value={artifactSource ?? "-"} />
      <SummaryCell label="Copied" value={copied ? "debug report" : "-"} />
    </div>
  );
}

export function WireRequestSummary({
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
  const largestMessage =
    tokenSummary?.messages.reduce<RequestMessageTokenStat | null>(
      (largest, message) =>
        !largest || message.tokens > largest.tokens ? message : largest,
      null,
    );

  return (
    <div className="lens-explorer-metrics-grid lens-explorer-mb-3">
      <SummaryCell
        label="Provider"
        value={stringValue(request?.provider) ?? "-"}
      />
      <SummaryCell
        label="Messages"
        value={stringValue(request?.message_count) ?? "-"}
      />
      <SummaryCell
        label="Tools"
        value={stringValue(request?.tool_count) ?? "-"}
      />
      <SummaryCell label="Captured" value={capturedAt ?? "-"} />
      <SummaryCell
        label="Req tokens"
        value={
          tokenSummary
            ? `${formatTokenCount(tokenSummary.totalTokens)} est`
            : "-"
        }
      />
      <SummaryCell
        label="Req chars"
        value={tokenSummary ? formatNumber(tokenSummary.totalChars) : "-"}
      />
      <SummaryCell
        label="Largest message"
        value={
          largestMessage
            ? `${largestMessage.label} ${formatTokenCount(largestMessage.tokens)}`
            : "-"
        }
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
    <div className="lens-explorer-summary-cell">
      <div className="lens-explorer-summary-cell-label">
        {label}
      </div>
      <div className="lens-explorer-summary-cell-value">{value}</div>
    </div>
  );
}
