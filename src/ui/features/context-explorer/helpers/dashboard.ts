import type { OverseerEvent } from "@/ports";
import type { ContextSnapshot } from "@/lib/types";
import {
  isOverseerBreakpointEvent,
  isOverseerInterventionEvent,
  isOverseerWakeEvent,
} from "./overseer";
import { stringValue } from "./values";
import type {
  ContextDashboardStats,
  ScaffoldTokenStat,
  TokenTimelinePoint,
  WireRequestSnapshot,
} from "./types";

export function buildContextDashboardStats({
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
    (best, point) =>
      !best || point.totalTokens > best.totalTokens ? point : best,
    null,
  );
  return {
    coreRequestCount: tokenTimeline.length,
    coreProviderCalls: snapshot?.usage?.provider_requests ?? null,
    coreOutboundCalls: snapshot?.usage?.outbound_ai_requests ?? null,
    overseerRequestCount: overseerRequests.length,
    overseerWakeCount: events.filter(isOverseerWakeEvent).length,
    overseerInterventionCount: events.filter(isOverseerInterventionEvent)
      .length,
    overseerBreakpointCount: events.filter(isOverseerBreakpointEvent).length,
    overseerErrorCount: events.filter(
      (event) => event.phase === "error" || Boolean(event.error),
    ).length,
    totalTimelineTokens: totalInputTokens + totalOutputTokens,
    totalInputTokens,
    totalOutputTokens,
    peakRequest,
    requestCaptured:
      providerRequest?.request != null || tokenTimeline.length > 0,
    lastOverseerEvent: events.length > 0 ? events[events.length - 1] : null,
  };
}

export function formatDashboardText({
  scaffoldTokenStats,
  sessionId,
  snapshot,
  stats,
}: {
  scaffoldTokenStats: ScaffoldTokenStat[];
  sessionId: string | null;
  snapshot: ContextSnapshot | null;
  stats: ContextDashboardStats;
}): string {
  const scaffoldTotal = scaffoldTokenStats.reduce(
    (sum, stat) => sum + stat.tokens,
    0,
  );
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
