import type { SessionBriefTelemetry } from "@/ui/features/sessionBrief/telemetryContract";
import type { ChatTelemetryAddOnCapability } from "@/ui/workbench/contracts";
import { newestProxyQuota } from "./usageRuntimeQuota";
import { isLivePresence, type NexusRuntime } from "./model";
import type { RuntimeSnapshotState } from "./runtimeSnapshotState";
import type { RuntimeTelemetry, TokenUsageObservation, ContextObservation, AccountQuotaObservation } from "./runtimeTelemetry";

export type TelemetryFreshness = SessionBriefTelemetry["rows"][number]["freshness"];
type Row = SessionBriefTelemetry["rows"][number];
type Details = { label: string; value: string }[];
const count = (value: number) => value.toLocaleString("en-US", { maximumFractionDigits: 20 });
const detail = (rows: Details, label: string, value: string | number | null | undefined) => {
  if (value != null) rows.push({ label, value: typeof value === "number" ? count(value) : value });
};
function evidence(value: TokenUsageObservation | ContextObservation | AccountQuotaObservation): Details {
  const rows: Details = [
    { label: "Source", value: value.metadata.source },
    { label: "Native session", value: value.metadata.nativeSessionId },
  ];
  if (value.metadata.nativeReportedAt != null) detail(rows, "Native reported", telemetryTimestamp(value.metadata.nativeReportedAt));
  if ("model" in value && value.model) {
    detail(rows, "Model", value.model.modelId);
    detail(rows, "Model provider", value.model.providerId);
  }
  return rows;
}
const usageScopeLabels: Record<TokenUsageObservation["scope"], string> = {
  turn: "turn",
  sessionCumulative: "session cumulative",
  lastResponse: "Last response",
  lastPrompt: "Last prompt",
};
function usageRow(value: TokenUsageObservation) {
  const scope = usageScopeLabels[value.scope];
  const parts: string[] = [];
  if (value.totalTokens != null) parts.push(`${count(value.totalTokens)} tokens`);
  else {
    if (value.inputTokens != null) parts.push(`${count(value.inputTokens)} in`);
    if (value.outputTokens != null) parts.push(`${count(value.outputTokens)} out`);
  }
  if (!parts.length) parts.push("Native breakdown reported");
  parts.push(scope);
  const details = evidence(value);
  detail(details, "Scope", scope);
  detail(details, "Counter", value.counterId);
  detail(details, "Reset", value.resetId);
  detail(details, "Turn", value.nativeTurnId);
  for (const [key, label] of [["inputTokens", "Input"], ["outputTokens", "Output"], ["cacheReadTokens", "Cache read"],
    ["cacheWriteTokens", "Cache write"], ["reasoningTokens", "Reasoning"], ["totalTokens", "Reported total"]] as const) {
    if (value[key] != null) detail(details, label, `${count(value[key])} tokens`);
  }
  detail(details, "Accounting", "Native snapshot · overlapping counters are not added");
  return { summary: parts.join(" · "), details };
}
function contextRow(value: ContextObservation) {
  let summary = "Context reported";
  let meter: Row["meter"];
  const derivedRemaining = !value.remainingPercent && value.usedPercent && value.usedPercent.value <= 100
    ? {
        value: 100 - value.usedPercent.value,
        provenance: value.usedPercent.provenance === "native" ? "derived" : value.usedPercent.provenance,
      }
    : null;
  if (value.remainingPercent) meter = { value: value.remainingPercent.value, max: 100, label: `Remaining context · ${value.remainingPercent.provenance}` };
  else if (derivedRemaining) meter = { value: derivedRemaining.value, max: 100, label: `Remaining context · ${derivedRemaining.provenance}` };
  else if (value.usedPercent) meter = { value: value.usedPercent.value, max: 100, label: `Used context · ${value.usedPercent.provenance}` };
  else if (value.effectiveCapacityTokens) {
    const metric = value.remainingTokens ?? value.usedTokens;
    if (metric) meter = { value: metric.value, max: value.effectiveCapacityTokens.value,
      label: `${value.remainingTokens ? "Remaining" : "Used"} context · ${metric.provenance} · capacity ${value.effectiveCapacityTokens.provenance}` };
  }
  if (value.remainingPercent) {
    summary = `${count(value.remainingPercent.value)}% remaining · ${value.remainingPercent.provenance}`;
  } else if (derivedRemaining) {
    summary = `${count(derivedRemaining.value)}% remaining · ${derivedRemaining.provenance}`;
  } else {
    const priorities = [
      ["remainingTokens", " tokens remaining"],
      ["usedPercent", "% used"], ["usedTokens", " tokens used"], ["effectiveCapacityTokens", " tokens capacity"],
    ] as const;
    for (const [key, suffix] of priorities) {
      const metric = value[key];
      if (metric) { summary = `${count(metric.value)}${suffix} · ${metric.provenance}`; break; }
    }
  }
  const details = evidence(value);
  for (const [key, label, unit] of [["effectiveCapacityTokens", "Effective capacity", " tokens"],
    ["usedTokens", "Used", " tokens"], ["remainingTokens", "Remaining", " tokens"],
    ["usedPercent", "Used percentage", "%"], ["remainingPercent", "Remaining percentage", "%"],
    ["outputReserveTokens", "Output reserve", " tokens"]] as const) {
    const metric = value[key];
    if (metric) detail(details, label, `${count(metric.value)}${unit} · ${metric.provenance}${metric.basis ? ` · ${metric.basis}` : ""}`);
  }
  detail(details, "Compactions", value.compactionCount);
  detail(details, "Reset", value.resetId);
  return { summary, details, meter };
}
function quotaRow(value: AccountQuotaObservation) {
  const details = evidence(value);
  detail(details, "Provider", value.providerId);
  detail(details, "Account", value.accountId ?? "Not reported · no cross-session aggregation");
  const summaries: string[] = [];
  for (const window of value.windows) {
    const summary = window.remainingPercent != null ? `${count(window.remainingPercent)}% remaining`
      : window.usedPercent != null ? `${count(window.usedPercent)}% used`
      : window.remaining != null ? `${count(window.remaining)} ${window.units} remaining`
      : window.used != null ? `${count(window.used)} ${window.units} used`
      : window.limit != null ? `${count(window.limit)} ${window.units} limit`
      : window.windowId;
    summaries.push(`${window.windowId}: ${summary}`);
    for (const [key, label, unit] of [["used", "Used", ` ${window.units}`], ["remaining", "Remaining", ` ${window.units}`],
      ["limit", "Limit", ` ${window.units}`], ["usedPercent", "Used percentage", "%"], ["remainingPercent", "Remaining percentage", "%"]] as const) {
      if (window[key] != null) detail(details, `${window.windowId} · ${label}`, `${count(window[key])}${unit}`);
    }
    if (window.resetsAt != null) detail(details, `${window.windowId} · Resets`, telemetryTimestamp(window.resetsAt));
    if (window.windowSeconds != null) detail(details, `${window.windowId} · Window`, `${count(window.windowSeconds)} seconds`);
  }
  return { summary: `${summaries[0]}${summaries.length > 1 ? ` · +${summaries.length - 1} window${summaries.length > 2 ? "s" : ""}` : ""}`, details };
}
export function buildTelemetrySummary(
  telemetry: RuntimeTelemetry | undefined,
  freshness: TelemetryFreshness | Record<keyof RuntimeTelemetry, TelemetryFreshness> = "snapshot",
): SessionBriefTelemetry {
  const labels = { context: "Context", usage: "Usage", quota: "Account allowance" };
  // A row the runtime report says no harness provides (unsupported, or
  // unverified with nothing observed) is absent, not shown as Unverified
  // (Account allowance returns when an adapter reports it).
  const reported = (["context", "usage", "quota"] as const).filter((id) => {
    const slot = telemetry?.[id];
    return !slot || slot.status === "observed" || slot.capability === "supported";
  });
  const rows = reported.map((id): Row => {
    const slot = telemetry?.[id];
    const base: Row = { id, label: labels[id], status: slot?.status ?? "unknown", capability: slot?.capability ?? "unverified",
      freshness: typeof freshness === "string" ? freshness : freshness[id], details: [] };
    if (!slot || slot.status !== "observed") return base;
    const projected = id === "context" ? contextRow(slot.observation as ContextObservation)
      : id === "usage" ? usageRow(slot.observation as TokenUsageObservation) : quotaRow(slot.observation as AccountQuotaObservation);
    return { ...base, ...projected, observedAt: telemetryTimestamp(slot.observation.metadata.observedAt) };
  });
  return { rows };
}
export function telemetryTimestamp(value: number): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? `${value} ms since Unix epoch` : date.toISOString();
}

function composerUsageVendor(harness: string): ChatTelemetryAddOnCapability["usageVendor"] {
  switch (harness.trim().toLowerCase()) {
    case "claude":
      return "claude";
    case "codex":
      return "codex";
    case "agy":
    case "antigravity":
      return "agy";
    case "opencode-go":
      return "opencode-go";
    case "glm":
      return "glm";
    default:
      return undefined;
  }
}

/** Composer status is a view of one exact runtime, not a provider-wide poll.
 * Usage means native allowance windows here, never the cumulative token counter. */
export function buildComposerTelemetry(
  snapshot: RuntimeSnapshotState | undefined,
  connected: boolean,
  localRuntimes?: readonly NexusRuntime[],
): ChatTelemetryAddOnCapability {
  const unavailable = (state: string): ChatTelemetryAddOnCapability => ({
    context: { state }, usage: { state, windows: [] },
  });
  if (!connected || snapshot?.phase === "disconnected") return unavailable("Disconnected");
  if (!snapshot || snapshot.phase === "awaitingSnapshot") return unavailable("Awaiting snapshot");
  if (snapshot.phase === "unavailable" || snapshot.report.invalid) return unavailable("Unavailable");
  const runtime = snapshot.runtime;
  if (!runtime) return unavailable("Not reported");
  const report = runtime.modelReport;
  if (!runtime.active || !isLivePresence(runtime.presence) || runtime.stoppedAt != null || report?.observerActive === false) return unavailable("Stale");
  const telemetry = report?.telemetry;
  const result = unavailable("Not reported");
  const usageVendor = runtime.agentId === snapshot.report.binding.agentId
    && runtime.runtimeId === snapshot.report.binding.runtimeId
    ? composerUsageVendor(runtime.harness)
    : undefined;
  if (usageVendor) result.usageVendor = usageVendor;
  const context = telemetry?.context;
  if (context?.status === "observed" && context.observation != null) {
    const value = context.observation;
    // Preserve the harness display percentage, which may differ from used/capacity.
    // When omitted, derive clamped [0, 100] remaining% from usedPercent or used/remaining + effectiveCapacityTokens.
    const remaining = value.remainingPercent ?? undefined;
    const used = value.usedPercent ?? undefined;
    const remainingTokens = value.remainingTokens ?? undefined;
    const usedTokens = value.usedTokens ?? undefined;
    const capTokens = value.effectiveCapacityTokens?.value;
    const derivedFromTokens =
      capTokens != null && capTokens > 0
        ? remainingTokens != null
          ? Math.min(100, Math.max(0, Math.round((remainingTokens.value / capTokens) * 100)))
          : usedTokens != null
            ? Math.min(100, Math.max(0, Math.round((Math.max(0, capTokens - usedTokens.value) / capTokens) * 100)))
            : undefined
        : undefined;
    const remainingPercent =
      remaining?.value ??
      (used != null ? Math.min(100, Math.max(0, 100 - used.value)) : undefined) ??
      derivedFromTokens;
    const derived = !remaining && (used != null || derivedFromTokens !== undefined);
    const metric = remaining ?? used ?? remainingTokens ?? usedTokens ?? value.effectiveCapacityTokens ?? undefined;
    const provenance = metric?.provenance;
    result.context = {
      state: provenance === "estimated" ? "Estimated" : provenance === "derived" || derived ? "Derived" : "Live",
      ...(remainingPercent !== undefined ? { remainingPercent } : {}),
      summary: remainingPercent !== undefined ? `${count(remainingPercent)}% remaining · ${derived && provenance === "native" ? "derived" : provenance}` : contextRow(value).summary,
      note: [metric?.basis, value.metadata.source, `Reported ${telemetryTimestamp(value.metadata.observedAt)}`].filter(Boolean).join(" · "),
    };
  } else if (context?.status === "invalid") result.context.state = "Unavailable";
  else if (context?.capability === "unsupported") result.context.state = "Not supported";
  const quota = newestProxyQuota(telemetry?.quota, localRuntimes);
  if (quota?.status === "observed" && quota.observation != null) {
    const value = quota.observation;
    result.usage = {
      state: "Live",
      scopeLabel: "Account",
      observedAtMs: value.metadata.nativeReportedAt ?? value.metadata.observedAt,
      scope: `Account limits · ${value.providerId} · ${value.accountId ?? "identity not reported"}`,
      note: `${value.metadata.source} · Reported ${telemetryTimestamp(value.metadata.observedAt)}`,
      windows: value.windows.map(window => {
        const remainingPercent = window.remainingPercent ?? (window.usedPercent != null && window.usedPercent <= 100 ? 100 - window.usedPercent : undefined);
        const duration = window.windowSeconds;
        const durationLabel = duration == null ? undefined : duration % 86400 === 0 ? `${duration / 86400}-day`
          : duration % 3600 === 0 ? `${duration / 3600}-hour` : duration % 60 === 0 ? `${duration / 60}-minute` : `${duration}-second`;
        const summary = remainingPercent != null ? `${Math.round(remainingPercent)}% remaining`
          : window.usedPercent != null ? `${Math.round(window.usedPercent)}% used`
          : window.remaining != null ? `${count(window.remaining)}${window.limit != null ? ` of ${count(window.limit)}` : ""} ${window.units} remaining`
          : window.used != null ? `${count(window.used)}${window.limit != null ? ` of ${count(window.limit)}` : ""} ${window.units} used`
          : window.limit != null ? `${count(window.limit)} ${window.units} limit`
          : window.windowId;
        return {
          id: window.windowId,
          label: window.windowId.includes(" · ") ? window.windowId
            : duration === 604800 ? "Weekly" : duration === 86400 ? "Daily" : durationLabel ?? window.windowId,
          summary,
          ...(remainingPercent != null ? { remainingPercent } : {}),
          ...(window.usedPercent != null ? { usedPercent: window.usedPercent } : {}),
          ...(window.resetsAt != null ? { resetsAt: telemetryTimestamp(window.resetsAt) } : {}),
        };
      }),
    };
  } else if (quota?.status === "invalid") result.usage.state = "Unavailable";
  else if (quota?.capability === "unsupported") result.usage.state = "Not supported";
  return result;
}
