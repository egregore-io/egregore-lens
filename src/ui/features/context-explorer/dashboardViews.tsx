import type { ReactNode } from "react";
import { Copy } from "lucide-react";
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
    <section className="min-w-0 space-y-3">
      <div className="flex min-h-10 items-center justify-between gap-3 rounded-lg border bg-card px-3 py-2">
        <div className="min-w-0">
          <h2 className="text-sm font-medium">Context Dashboard</h2>
          <p className="truncate text-[11px] text-muted-foreground">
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
          className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          {copied ? (
            <span className="text-[10px] text-[var(--lens-accent)]">OK</span>
          ) : (
            <Copy className="size-3.5" />
          )}
        </IconButton>
      </div>

      <div className="grid grid-cols-[repeat(auto-fit,minmax(10rem,1fr))] gap-2 text-xs">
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

      <div className="grid gap-3">
        <DashboardPanel
          title="Tokens Over Time"
          subtitle="Captured request payload estimates"
        >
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

      <div className="grid grid-cols-1 gap-3 xl:grid-cols-2">
        <DashboardPanel
          title="Overseer"
          subtitle="Auxiliary request and intervention surface"
        >
          <div className="space-y-2 text-xs">
            <div className="rounded-md border border-amber-300/25 bg-amber-300/10 px-3 py-2">
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium text-amber-100">
                  {overseerStatus?.label ?? "No active overseer"}
                </span>
                <span className="font-mono text-[10px] text-amber-100/70">
                  {overseerStatus
                    ? formatOverseerTime(overseerStatus.timestamp)
                    : "-"}
                </span>
              </div>
              {overseerStatus?.detail ? (
                <div className="mt-1 text-[11px] text-amber-100/75">
                  {overseerStatus.detail}
                </div>
              ) : null}
            </div>
            <div className="grid grid-cols-[repeat(auto-fit,minmax(6rem,1fr))] gap-2">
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
            <span className="truncate text-muted-foreground">
              {trace.phase}
            </span>
            <span className="font-mono text-[10px] text-muted-foreground">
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
              ]
                .filter(Boolean)
                .join(" · ") || "-"}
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

export function ComponentProjectionTable({
  stats,
}: {
  stats: ComponentProjectionStat[];
}) {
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
          <span
            className="min-w-0 truncate font-mono text-foreground"
            title={stat.id}
          >
            {stat.id}
          </span>
          <span
            className="truncate font-mono text-muted-foreground"
            title={stat.kind}
          >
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
      <div className="grid grid-cols-[repeat(auto-fit,minmax(8rem,1fr))] gap-2 text-xs">
        {points.slice(-4).map((point) => (
          <div
            key={`legend-${point.index}-${point.turnId ?? "turn"}`}
            className="rounded-md border border-border/60 bg-background/40 px-2 py-1"
          >
            <div className="truncate font-mono text-[11px] text-foreground">
              {point.label}
            </div>
            <div className="truncate text-[10px] text-muted-foreground">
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
      <div className="flex min-h-28 items-center justify-center rounded-md border border-border/60 bg-background/40 text-xs text-muted-foreground">
        No scaffold token counts are available for this snapshot.
      </div>
    );
  }

  const total = stats.reduce((sum, stat) => sum + stat.tokens, 0);
  const maxTokens = Math.max(1, ...stats.map((stat) => stat.tokens));

  return (
    <div className="space-y-2 text-xs">
      <div className="grid grid-cols-[repeat(auto-fit,minmax(7rem,1fr))] gap-2">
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
      <div className="max-h-64 space-y-1.5 overflow-auto rounded-md border border-border/60 bg-background/35 p-2">
        {stats.map((stat) => {
          const width = `${Math.max(2, Math.round((stat.tokens / maxTokens) * 100))}%`;
          const percent =
            total > 0 ? Math.round((stat.tokens / total) * 100) : 0;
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
                    {stat.id} {stat.coord ? `· ${stat.coord}` : ""} ·{" "}
                    {stat.source}
                  </div>
                </div>
                <div className="shrink-0 text-right font-mono text-[11px]">
                  <div>{formatTokenCount(stat.tokens)} est</div>
                  <div className="text-[10px] text-muted-foreground">
                    {percent}%
                  </div>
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

export function RuntimeSummary({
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
    <div className="mb-3 grid grid-cols-[repeat(auto-fit,minmax(10rem,1fr))] gap-2 text-xs">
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
    <div className="mb-3 grid grid-cols-[repeat(auto-fit,minmax(10rem,1fr))] gap-2 text-xs">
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
    <div className="min-w-0 rounded-md border bg-card px-2 py-1.5">
      <div className="text-[10px] uppercase tracking-wide text-muted-foreground">
        {label}
      </div>
      <div className="mt-0.5 truncate font-mono text-[11px]">{value}</div>
    </div>
  );
}
