import type { SessionBriefTelemetry } from "@/ui/features/sessionBrief/telemetryContract";
import type { ChatTelemetryAddOnCapability } from "@/ui/workbench/contracts";
import type { RuntimeSnapshotState } from "./runtimeSnapshotState";
import type { RuntimeTelemetry, TokenUsageObservation, ContextObservation, AccountQuotaObservation } from "./runtimeTelemetry";

export type TelemetryFreshness = SessionBriefTelemetry["rows"][number]["freshness"];
type Row = SessionBriefTelemetry["rows"][number];
type Details = { label: string; value: string }[];
const count = (value: number) => value.toLocaleString("en-US", { maximumFractionDigits: 20 });
const detail = (rows: Details, label: string, value: string | number | undefined) => {
  if (value !== undefined) rows.push({ label, value: typeof value === "number" ? count(value) : value });
};
function evidence(value: TokenUsageObservation | ContextObservation | AccountQuotaObservation): Details {
  const rows: Details = [
    { label: "Source", value: value.metadata.source },
    { label: "Native session", value: value.metadata.nativeSessionId },
  ];
  if (value.metadata.nativeReportedAt !== undefined) detail(rows, "Native reported", telemetryTimestamp(value.metadata.nativeReportedAt));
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
  if (value.totalTokens !== undefined) parts.push(`${count(value.totalTokens)} tokens`);
  else {
    if (value.inputTokens !== undefined) parts.push(`${count(value.inputTokens)} in`);
    if (value.outputTokens !== undefined) parts.push(`${count(value.outputTokens)} out`);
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
    if (value[key] !== undefined) detail(details, label, `${count(value[key])} tokens`);
  }
  detail(details, "Accounting", "Native snapshot · overlapping counters are not added");
  return { summary: parts.join(" · "), details };
}
function contextRow(value: ContextObservation) {
  let summary = "Context reported";
  let meter: Row["meter"];
  // Consistent visual scale across every harness: fill represents USED context
  // (0% empty -> 100% full, warning at >= 80%, danger at >= 90%).
  if (value.usedPercent) {
    meter = {
      value: Math.max(0, value.usedPercent.value),
      max: 100,
      label: `Used context · ${value.usedPercent.provenance}`,
    };
  } else if (value.remainingPercent) {
    meter = {
      value: Math.max(0, 100 - value.remainingPercent.value),
      max: 100,
      label: `Used context · ${value.remainingPercent.provenance}`,
    };
  } else if (value.effectiveCapacityTokens && value.effectiveCapacityTokens.value > 0) {
    const cap = value.effectiveCapacityTokens.value;
    if (value.usedTokens) {
      meter = {
        value: Math.max(0, value.usedTokens.value),
        max: cap,
        label: `Used context · ${value.usedTokens.provenance} · capacity ${value.effectiveCapacityTokens.provenance}`,
      };
    } else if (value.remainingTokens) {
      meter = {
        value: Math.max(0, cap - value.remainingTokens.value),
        max: cap,
        label: `Used context · ${value.remainingTokens.provenance} · capacity ${value.effectiveCapacityTokens.provenance}`,
      };
    }
  }
  const priorities = [
    ["remainingPercent", "% remaining"], ["remainingTokens", " tokens remaining"],
    ["usedPercent", "% used"], ["usedTokens", " tokens used"], ["effectiveCapacityTokens", " tokens capacity"],
  ] as const;
  for (const [key, suffix] of priorities) {
    const metric = value[key];
    if (metric) { summary = `${count(metric.value)}${suffix} · ${metric.provenance}`; break; }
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
    const summary = window.remainingPercent !== undefined ? `${count(window.remainingPercent)}% remaining`
      : window.usedPercent !== undefined ? `${count(window.usedPercent)}% used`
      : window.remaining !== undefined ? `${count(window.remaining)} ${window.units} remaining`
      : window.used !== undefined ? `${count(window.used)} ${window.units} used`
      : `${count(window.limit!)} ${window.units} limit`;
    summaries.push(`${window.windowId}: ${summary}`);
    for (const [key, label, unit] of [["used", "Used", ` ${window.units}`], ["remaining", "Remaining", ` ${window.units}`],
      ["limit", "Limit", ` ${window.units}`], ["usedPercent", "Used percentage", "%"], ["remainingPercent", "Remaining percentage", "%"]] as const) {
      if (window[key] !== undefined) detail(details, `${window.windowId} · ${label}`, `${count(window[key])}${unit}`);
    }
    if (window.resetsAt !== undefined) detail(details, `${window.windowId} · Resets`, telemetryTimestamp(window.resetsAt));
    if (window.windowSeconds !== undefined) detail(details, `${window.windowId} · Window`, `${count(window.windowSeconds)} seconds`);
  }
  let meter: Row["meter"];
  const primary = value.windows[0];
  if (primary) {
    if (primary.usedPercent !== undefined) {
      meter = {
        value: Math.max(0, primary.usedPercent),
        max: 100,
        label: `Used allowance · ${primary.windowId}`,
      };
    } else if (primary.remainingPercent !== undefined) {
      meter = {
        value: Math.max(0, 100 - primary.remainingPercent),
        max: 100,
        label: `Used allowance · ${primary.windowId}`,
      };
    } else if (primary.limit !== undefined && primary.limit > 0) {
      if (primary.used !== undefined) {
        meter = {
          value: Math.max(0, primary.used),
          max: primary.limit,
          label: `Used allowance · ${primary.windowId}`,
        };
      } else if (primary.remaining !== undefined) {
        meter = {
          value: Math.max(0, primary.limit - primary.remaining),
          max: primary.limit,
          label: `Used allowance · ${primary.windowId}`,
        };
      }
    }
  }
  return {
    summary: `${summaries[0]}${summaries.length > 1 ? ` · +${summaries.length - 1} window${summaries.length > 2 ? "s" : ""}` : ""}`,
    details,
    ...(meter ? { meter } : {}),
  };
}
export function buildTelemetrySummary(
  telemetry: RuntimeTelemetry | undefined,
  freshness: TelemetryFreshness | Record<keyof RuntimeTelemetry, TelemetryFreshness> = "snapshot",
): SessionBriefTelemetry {
  const labels = { context: "Context", usage: "Usage", quota: "Account allowance" };
  // A row the runtime report says no harness provides (unsupported, or
  // unverified with nothing observed) is absent, not shown as Unverified
  // (Earl, 2026-11-23: Account allowance returns when an adapter reports it).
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

/** Composer status is a view of one exact runtime, not a provider-wide poll.
 * Usage means native allowance windows here, never the cumulative token counter. */
export function buildComposerTelemetry(
  snapshot: RuntimeSnapshotState | undefined,
  connected: boolean,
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
  if (!runtime.active || runtime.presence === "offline" || runtime.stoppedAt != null || report?.observerActive === false) return unavailable("Stale");
  const telemetry = report?.telemetry;
  const result = unavailable("Not reported");
  const context = telemetry?.context;
  if (context?.status === "observed") {
    const value = context.observation;
    // Preserve the harness display percentage, which may differ from used/capacity.
    const remaining = value.remainingPercent;
    const used = value.usedPercent;
    const remainingPercent = remaining?.value ?? (used && used.value <= 100 ? 100 - used.value : undefined);
    const metric = remaining ?? used ?? value.remainingTokens ?? value.usedTokens ?? value.effectiveCapacityTokens;
    const provenance = metric?.provenance;
    result.context = {
      state: provenance === "estimated" ? "Estimated" : provenance === "derived" || (!remaining && used) ? "Derived" : "Live",
      ...(remainingPercent !== undefined ? { remainingPercent } : {}),
      summary: remainingPercent !== undefined ? `${count(remainingPercent)}% remaining · ${!remaining && used && provenance === "native" ? "derived" : provenance}` : contextRow(value).summary,
      note: [metric?.basis, value.metadata.source, `Reported ${telemetryTimestamp(value.metadata.observedAt)}`].filter(Boolean).join(" · "),
    };
  } else if (context?.status === "invalid") result.context.state = "Unavailable";
  else if (context?.capability === "unsupported") result.context.state = "Not supported";
  const quota = telemetry?.quota;
  if (quota?.status === "observed") {
    const value = quota.observation;
    result.usage = {
      state: "Live",
      scopeLabel: "Account",
      scope: `Account limits · ${value.providerId} · ${value.accountId ?? "identity not reported"}`,
      note: `${value.metadata.source} · Reported ${telemetryTimestamp(value.metadata.observedAt)}`,
      windows: value.windows.map(window => {
        const remainingPercent = window.remainingPercent ?? (window.usedPercent !== undefined && window.usedPercent <= 100 ? 100 - window.usedPercent : undefined);
        const duration = window.windowSeconds;
        const durationLabel = duration === undefined ? undefined : duration % 86400 === 0 ? `${duration / 86400}-day`
          : duration % 3600 === 0 ? `${duration / 3600}-hour` : duration % 60 === 0 ? `${duration / 60}-minute` : `${duration}-second`;
        const summary = remainingPercent !== undefined ? `${count(remainingPercent)}% remaining`
          : window.usedPercent !== undefined ? `${count(window.usedPercent)}% used`
          : window.remaining !== undefined ? `${count(window.remaining)}${window.limit !== undefined ? ` of ${count(window.limit)}` : ""} ${window.units} remaining`
          : window.used !== undefined ? `${count(window.used)}${window.limit !== undefined ? ` of ${count(window.limit)}` : ""} ${window.units} used` : `${count(window.limit!)} ${window.units} limit`;
        return {
          id: window.windowId,
          label: duration === 604800 ? "Weekly" : duration === 86400 ? "Daily" : durationLabel ?? window.windowId,
          summary,
          ...(remainingPercent !== undefined ? { remainingPercent } : {}),
          ...(window.usedPercent !== undefined ? { usedPercent: window.usedPercent } : {}),
          ...(window.resetsAt !== undefined ? { resetsAt: telemetryTimestamp(window.resetsAt) } : {}),
        };
      }),
    };
  } else if (quota?.status === "invalid") result.usage.state = "Unavailable";
  else if (quota?.capability === "unsupported") result.usage.state = "Not supported";
  return result;
}
