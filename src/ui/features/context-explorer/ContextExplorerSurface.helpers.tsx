import type { OverseerEvent } from "@/ports";
import type { ContextSnapshot } from "@/lib/types";

export interface WireRequestSnapshot {
  provider?: unknown;
  captured_at?: unknown;
  message_count?: unknown;
  tool_count?: unknown;
  request?: unknown;
}

export interface RequestMessageTokenStat {
  index: number;
  role: string;
  label: string;
  source: "system" | "messages" | "contents";
  chars: number;
  tokens: number;
  parts: number;
}

export interface RequestTokenSummary {
  messages: RequestMessageTokenStat[];
  totalChars: number;
  totalTokens: number;
  note: string;
  source?: string;
}

export interface CurrentTextTokenSummary {
  source: string;
  messages: number;
  totalChars: number;
  totalTokens: number;
}

export interface ScaffoldTokenStat {
  id: string;
  type: string;
  label: string;
  summary: string;
  coord: string;
  tokens: number;
  source: "rendered" | "estimated";
}

export interface ComponentProjectionStat {
  id: string;
  kind: string;
  owner: string;
  lifecycle: string;
  revision: number | null;
  stateTokens: number;
  projectionTokens: number;
  totalTokens: number;
  stateChars: number;
  projectionChars: number;
  totalChars: number;
  view: string | null;
}

export interface TokenTimelinePoint {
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

export interface TransactionTraceStat {
  id: string;
  phase: string;
  transactionIndex: number | null;
  turnId: string | null;
  requestId: string | null;
  createdAt: string | null;
  hasPact: boolean;
  hasProviderRequest: boolean;
  hasProviderResponse: boolean;
  eventCount: number;
  mutationCount: number;
}

export interface ContextDashboardStats {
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

export interface ComparableContextMessage {
  index: number;
  label: string;
  role: string;
  id?: string | null;
  text: string;
  chars: number;
  tokens: number;
  source: "pact" | "request";
}

export interface ContextExplorerRuntime {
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

export function objectValue(value: unknown): Record<string, unknown> | null {
  return value != null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function arrayValue(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function escapeJsonString(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/\t/g, "\\t");
}

export function normalizeWireRequest(
  value: unknown,
): WireRequestSnapshot | null {
  if (!value || typeof value !== "object") return null;
  return value as WireRequestSnapshot;
}

export function buildTraditionalSnapshotPayload(
  snapshot: ContextSnapshot | null,
): unknown {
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

export function extractTransactionTraceStats(
  value: unknown,
): TransactionTraceStat[] {
  return arrayValue(value)
    .map((item, index) => {
      const record = objectValue(item);
      if (!record) return null;
      const phase = stringValue(record.phase) ?? "unknown";
      const pactRef =
        objectValue(record.pact_ref) ??
        objectValue(record.final_pact_ref) ??
        objectValue(record.pre_request_ref) ??
        objectValue(record.post_response_ref);
      const providerRequestRef =
        objectValue(record.provider_request_ref) ??
        objectValue(record.request_ref);
      const providerResponseRef =
        objectValue(record.provider_response_ref) ??
        objectValue(record.response_ref);
      const events = Array.isArray(record.events) ? record.events : [];
      const mutations = Array.isArray(record.mutations) ? record.mutations : [];
      return {
        id:
          stringValue(record.trace_id) ??
          stringValue(record.id) ??
          `trace-${index}`,
        phase,
        transactionIndex: numberValue(record.transaction_index),
        turnId: stringValue(record.turn_id),
        requestId: stringValue(record.request_id),
        createdAt:
          stringValue(record.created_at) ?? stringValue(record.timestamp),
        hasPact: Boolean(pactRef),
        hasProviderRequest: Boolean(providerRequestRef),
        hasProviderResponse: Boolean(providerResponseRef),
        eventCount: events.length,
        mutationCount: mutations.length,
      };
    })
    .filter((item): item is TransactionTraceStat => item != null);
}

export function formatTransactionTraceText(
  traces: TransactionTraceStat[],
): string {
  if (traces.length === 0) return "";
  const phaseCounts = traces.reduce<Record<string, number>>((acc, trace) => {
    acc[trace.phase] = (acc[trace.phase] ?? 0) + 1;
    return acc;
  }, {});
  const lines = [
    `transaction_traces=${traces.length}`,
    `phases=${Object.entries(phaseCounts)
      .map(([phase, count]) => `${phase}:${count}`)
      .join(" ")}`,
    "",
  ];
  for (const trace of traces.slice(-24)) {
    lines.push(
      [
        `#${trace.transactionIndex ?? "-"}`,
        trace.phase,
        trace.turnId ? `turn=${trace.turnId}` : "",
        trace.requestId ? `request=${trace.requestId}` : "",
        trace.hasPact ? "pact" : "",
        trace.hasProviderRequest ? "provider_request" : "",
        trace.hasProviderResponse ? "provider_response" : "",
        trace.eventCount ? `events=${trace.eventCount}` : "",
        trace.mutationCount ? `mutations=${trace.mutationCount}` : "",
      ]
        .filter(Boolean)
        .join(" "),
    );
  }
  return lines.join("\n");
}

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

export function estimateTokenCountFromChars(chars: number): number {
  if (chars <= 0) return 0;
  return Math.max(1, Math.ceil(chars / 4));
}

export function extractScaffoldTokenStats(
  snapshot: ContextSnapshot | null,
): ScaffoldTokenStat[] {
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

export function extractComponentProjectionStats(
  debug: ContextSnapshot["context_debug"],
): ComponentProjectionStat[] {
  const projection = objectValue(debug?.component_projection);
  const components = Array.isArray(projection?.components)
    ? projection.components
    : [];
  const stats = components.flatMap((component): ComponentProjectionStat[] => {
    const record = objectValue(component);
    if (!record) return [];
    const sizes = objectValue(record.sizes);
    const stateSize = objectValue(sizes?.state);
    const projectionSize = objectValue(sizes?.projection);
    const totalSize = objectValue(sizes?.total);
    const payload = objectValue(record.projection);
    return [
      {
        id: stringValue(record.component_id) ?? "?",
        kind: stringValue(record.kind) ?? "component",
        owner: stringValue(record.owner) ?? "-",
        lifecycle: stringValue(record.lifecycle) ?? "-",
        revision: numberValue(record.revision),
        stateTokens: numberValue(stateSize?.token_estimate) ?? 0,
        projectionTokens: numberValue(projectionSize?.token_estimate) ?? 0,
        totalTokens: numberValue(totalSize?.token_estimate) ?? 0,
        stateChars: numberValue(stateSize?.chars) ?? 0,
        projectionChars: numberValue(projectionSize?.chars) ?? 0,
        totalChars: numberValue(totalSize?.chars) ?? 0,
        view: stringValue(payload?.view),
      },
    ];
  });
  stats.sort((a, b) => {
    if (b.totalTokens !== a.totalTokens) return b.totalTokens - a.totalTokens;
    return a.id.localeCompare(b.id);
  });
  return stats;
}

export function formatComponentProjectionText(
  stats: ComponentProjectionStat[],
  transactions: unknown[],
): string {
  const lines = [
    `components=${stats.length}`,
    `component_transactions=${transactions.length}`,
    "",
  ];
  for (const stat of stats) {
    lines.push(
      `${stat.kind} ${stat.id} rev=${stat.revision ?? "-"} owner=${stat.owner} lifecycle=${stat.lifecycle}`,
    );
    lines.push(
      `  tokens total=${stat.totalTokens} state=${stat.stateTokens} projection=${stat.projectionTokens}`,
    );
    lines.push(
      `  chars total=${stat.totalChars} state=${stat.stateChars} projection=${stat.projectionChars}`,
    );
    if (stat.view) lines.push(`  view=${stat.view}`);
  }
  return lines.join("\n").trim();
}

export function isOverseerWakeEvent(event: OverseerEvent): boolean {
  const text = overseerEventSearchText(event);
  return (
    event.phase === "start" ||
    event.phase === "end" ||
    text.includes("wake") ||
    text.includes("cadence") ||
    text.includes("complete")
  );
}

export function isOverseerInterventionEvent(event: OverseerEvent): boolean {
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

export function isOverseerBreakpointEvent(event: OverseerEvent): boolean {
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

export function overseerEventSearchText(event: OverseerEvent): string {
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

export function hasNonEmptyValue(value: unknown): boolean {
  if (value == null) return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "object") return Object.keys(value).length > 0;
  if (typeof value === "boolean") return value;
  return Boolean(value);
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

export function truncateDebugText(text: string, _maxChars: number): string {
  return text;
}

export function formatDebugValue(value: unknown, _maxChars: number): string {
  if (value == null) return "";
  let text: string;
  try {
    text = JSON.stringify(value, null, 2);
  } catch {
    text = String(value);
  }
  return text;
}

export function formatNumber(value: number): string {
  return new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 }).format(
    value,
  );
}

export function formatByteCount(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes >= 1_000_000) return `${(bytes / 1_000_000).toFixed(1)} MB`;
  if (bytes >= 1_000) return `${(bytes / 1_000).toFixed(1)} KB`;
  return `${formatNumber(bytes)} B`;
}

export function numberValue(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function stringValue(value: unknown): string | null {
  if (value == null) return null;
  return String(value);
}

export function buildDebugReport(input: {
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

export function shortSessionLabel(sessionId: string): string {
  return sessionId.length > 10 ? `${sessionId.slice(0, 10)}…` : sessionId;
}
