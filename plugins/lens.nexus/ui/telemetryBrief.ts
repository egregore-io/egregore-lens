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
const ANONYMOUS_SUFFIX_WINDOW_RE = /^(?:5h|7d|weekly|daily|primary|secondary|quota)-\d+$/i;

function normalizeModelTokenString(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^(?:us\.anthropic\.|eu\.anthropic\.|anthropic\/|anthropic:|google\/|google:|openai\/|openai:|models\/|vertex\/|bedrock\/)/, "")
    .replace(/(?:@\d{8}|-\d{8})$/, "")
    .replace(/-(?:xhigh|high|medium|low|max|minimal)$/, "");
}

function alphaTokens(raw: string): string[] {
  return raw
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function scopeMatchesActiveModel(scopeText: string, activeModel: string): boolean {
  const normScope = normalizeModelTokenString(scopeText);
  const normModel = normalizeModelTokenString(activeModel);
  if (!normScope || !normModel) return false;
  if (normScope === normModel) return true;
  const scopeToks = alphaTokens(normScope);
  const modelToks = alphaTokens(normModel);
  for (const qualifier of [
    "flash",
    "pro",
    "ultra",
    "lite",
    "opus",
    "sonnet",
    "haiku",
    "mini",
    "nano",
    "codex",
    "neon",
    "carbon",
    "helium",
    "hydrogen",
  ]) {
    if (scopeToks.includes(qualifier) && !modelToks.includes(qualifier)) {
      return false;
    }
  }
  for (const family of ["gemini", "claude", "gpt", "o1", "o3", "o4", "opus", "sonnet", "haiku"]) {
    if (scopeToks.includes(family) && modelToks.includes(family)) {
      return true;
    }
  }
  return false;
}

function isGenericVendorPrefix(prefix: string): boolean {
  const lower = prefix.trim().toLowerCase();
  return (
    lower === "claude" ||
    lower === "codex" ||
    lower === "google" ||
    lower === "antigravity" ||
    lower === "agy" ||
    lower === "openai" ||
    lower === "anthropic"
  );
}

function formatWindowPeriodLabel(rawPeriod: string, windowSeconds?: number): string {
  if (windowSeconds === 604800) return "Weekly";
  if (windowSeconds === 86400) return "Daily";
  if (windowSeconds === 18000) return "5-hour";
  const lower = rawPeriod.trim().toLowerCase();
  if (lower === "5h" || lower === "five_hour" || lower === "five-hour" || lower === "5-hour") return "5-hour";
  if (lower === "7d" || lower === "weekly" || lower === "seven_day" || lower === "week") return "Weekly";
  if (lower === "daily" || lower === "1d" || lower === "24h" || lower === "day") return "Daily";
  if (lower === "extra_usage") return "Extra usage";
  if (lower === "primary") return "Primary";
  if (lower === "secondary") return "Secondary";
  if (windowSeconds != null) {
    if (windowSeconds % 86400 === 0) return `${windowSeconds / 86400}-day`;
    if (windowSeconds % 3600 === 0) return `${windowSeconds / 3600}-hour`;
    if (windowSeconds % 60 === 0) return `${windowSeconds / 60}-minute`;
    return `${windowSeconds}-second`;
  }
  return rawPeriod.trim();
}

function titleCaseSegment(raw: string): string {
  const cleaned = raw.trim().replace(/[_-]+/g, " ").replace(/\s+/g, " ");
  if (!cleaned) return "";
  return cleaned
    .split(" ")
    .map((word) => (word.length > 0 && /^[a-z]/.test(word) ? word[0]!.toUpperCase() + word.slice(1) : word))
    .join(" ");
}

export function formatQuotaWindowLabel(windowId: string, windowSeconds?: number): string {
  const trimmed = windowId.trim();
  const lower = trimmed.toLowerCase();
  if (lower === "extra_usage") return "Extra usage";
  if (lower === "7d_oauth_apps") return "Weekly · OAuth apps";

  const prefixed = /^(5h|7d)_(.+)$/i.exec(trimmed);
  if (prefixed) {
    const period = formatWindowPeriodLabel(prefixed[1]!, windowSeconds);
    const modelLabel = titleCaseSegment(prefixed[2]!);
    return modelLabel ? `${period} · ${modelLabel}` : period;
  }

  const dotIdx = trimmed.indexOf(" · ");
  if (dotIdx > 0) {
    const prefix = trimmed.slice(0, dotIdx).trim();
    const rest = trimmed.slice(dotIdx + 3).trim();
    const period = formatWindowPeriodLabel(rest, windowSeconds);
    return isGenericVendorPrefix(prefix) ? period : `${prefix} · ${period}`;
  }

  const slashIdx = trimmed.indexOf("/");
  if (slashIdx > 0) {
    const prefix = trimmed.slice(0, slashIdx).trim();
    const rest = trimmed.slice(slashIdx + 1).trim();
    const period = formatWindowPeriodLabel(rest, windowSeconds);
    return isGenericVendorPrefix(prefix) ? period : `${prefix} · ${period}`;
  }

  const legacyMatch = /^(5h|7d|weekly|daily|primary|secondary|quota)-\d+$/i.exec(trimmed);
  if (legacyMatch) {
    return formatWindowPeriodLabel(legacyMatch[1]!, windowSeconds);
  }

  return formatWindowPeriodLabel(trimmed, windowSeconds);
}

function windowModelScope(windowId: string): string | null {
  const trimmed = windowId.trim();
  const lower = trimmed.toLowerCase();
  if (lower === "7d_oauth_apps" || lower === "extra_usage") return null;
  const prefixed = /^(?:5h|7d)_(.+)$/i.exec(trimmed);
  if (prefixed) return prefixed[1]!.trim();
  const dotIdx = trimmed.indexOf(" · ");
  if (dotIdx > 0) {
    const prefix = trimmed.slice(0, dotIdx).trim();
    return isGenericVendorPrefix(prefix) ? null : prefix;
  }
  const slashIdx = trimmed.indexOf("/");
  if (slashIdx > 0) {
    const prefix = trimmed.slice(0, slashIdx).trim();
    return isGenericVendorPrefix(prefix) ? null : prefix;
  }
  return null;
}

function selectGatingQuotaWindows(
  windows: AccountQuotaObservation["windows"],
  activeModel: string | undefined,
): AccountQuotaObservation["windows"] {
  const hasNamed = windows.some((w) => !ANONYMOUS_SUFFIX_WINDOW_RE.test(w.windowId.trim()));
  const withoutUnnamedDuplicates = hasNamed
    ? windows.filter((w) => !ANONYMOUS_SUFFIX_WINDOW_RE.test(w.windowId.trim()))
    : windows;

  if (!activeModel) return withoutUnnamedDuplicates;
  return withoutUnnamedDuplicates.filter((w) => {
    const scope = windowModelScope(w.windowId);
    if (!scope) return true;
    return scopeMatchesActiveModel(scope, activeModel);
  });
}

function activeModelIdFromReport(
  report: NonNullable<RuntimeSnapshotState["runtime"]>["modelReport"] | undefined,
): string | undefined {
  if (!report) return undefined;
  for (const slot of [report.responseReported, report.turnSelected, report.configured]) {
    if (slot?.status === "observed" && slot.observation?.modelId?.trim()) {
      return slot.observation.modelId.trim();
    }
  }
  return undefined;
}

function normalizeResetHint(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return trimmed.replace(/^resets?\s+/i, "").trim() || trimmed;
}

function quotaRow(value: AccountQuotaObservation) {
  const details = evidence(value);
  detail(details, "Provider", value.providerId);
  detail(details, "Account", value.accountId ?? "Not reported · no cross-session aggregation");
  const visibleWindows = selectGatingQuotaWindows(value.windows, undefined);
  const summaries: string[] = [];
  for (const window of visibleWindows) {
    const label = formatQuotaWindowLabel(window.windowId, window.windowSeconds);
    const exhausted =
      (window.remainingPercent != null && window.remainingPercent <= 0) ||
      (window.usedPercent != null && window.usedPercent >= 100);
    const summary = exhausted
      ? "Exhausted"
      : window.remainingPercent != null ? `${count(window.remainingPercent)}% remaining`
      : window.usedPercent != null ? `${count(window.usedPercent)}% used`
      : window.remaining != null ? `${count(window.remaining)} ${window.units} remaining`
      : window.used != null ? `${count(window.used)} ${window.units} used`
      : window.limit != null ? `${count(window.limit)} ${window.units} limit`
      : label;
    summaries.push(`${label}: ${summary}`);
    for (const [key, metricLabel, unit] of [["used", "Used", ` ${window.units}`], ["remaining", "Remaining", ` ${window.units}`],
      ["limit", "Limit", ` ${window.units}`], ["usedPercent", "Used percentage", "%"], ["remainingPercent", "Remaining percentage", "%"]] as const) {
      if (window[key] != null) detail(details, `${label} · ${metricLabel}`, `${count(window[key])}${unit}`);
    }
    if (window.resetsAt != null) detail(details, `${label} · Resets`, telemetryTimestamp(window.resetsAt));
    if (window.windowSeconds != null) detail(details, `${label} · Window`, `${count(window.windowSeconds)} seconds`);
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
  options?: { quotaResetAt?: string | null },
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
  const activeModel = activeModelIdFromReport(report);
  const runtimeExhausted = runtime.presence === "quota_exhausted";
  const explicitResetHint = normalizeResetHint(options?.quotaResetAt);
  if (quota?.status === "observed" && quota.observation != null) {
    const value = quota.observation;
    const gatingRaw = selectGatingQuotaWindows(value.windows, activeModel);
    const projectedWindows = gatingRaw.map((window) => {
      const remainingPercent =
        window.remainingPercent ??
        (window.usedPercent != null && window.usedPercent <= 100
          ? Math.max(0, Math.round((100 - window.usedPercent) * 100) / 100)
          : undefined);
      const isExhausted =
        (remainingPercent != null && remainingPercent <= 0) ||
        (window.usedPercent != null && window.usedPercent >= 100);
      const label = formatQuotaWindowLabel(window.windowId, window.windowSeconds);
      const summary = isExhausted
        ? explicitResetHint
          ? `Exhausted · resets ${explicitResetHint}`
          : "Exhausted"
        : remainingPercent != null
          ? `${Math.round(remainingPercent)}% remaining`
          : window.usedPercent != null
            ? `${Math.round(window.usedPercent)}% used`
            : window.remaining != null
              ? `${count(window.remaining)}${window.limit != null ? ` of ${count(window.limit)}` : ""} ${window.units} remaining`
              : window.used != null
                ? `${count(window.used)}${window.limit != null ? ` of ${count(window.limit)}` : ""} ${window.units} used`
                : window.limit != null
                  ? `${count(window.limit)} ${window.units} limit`
                  : label;
      return {
        id: window.windowId,
        label,
        summary,
        ...(remainingPercent != null ? { remainingPercent } : {}),
        ...(window.usedPercent != null ? { usedPercent: window.usedPercent } : {}),
        ...(window.resetsAt != null ? { resetsAt: telemetryTimestamp(window.resetsAt) } : {}),
      };
    });
    const exhaustedWindows = projectedWindows.filter(
      (w) =>
        (w.remainingPercent != null && w.remainingPercent <= 0) ||
        (w.usedPercent != null && w.usedPercent >= 100),
    );
    const isExhausted = runtimeExhausted || exhaustedWindows.length > 0;
    const finalWindows = isExhausted
      ? exhaustedWindows.length > 0
        ? exhaustedWindows
        : [
            {
              id: "quota_exhausted",
              label: activeModel ? `${activeModel} · Quota` : "Active model quota",
              remainingPercent: 0,
              usedPercent: 100,
              summary: explicitResetHint
                ? `Exhausted · resets ${explicitResetHint}`
                : "Exhausted",
            },
          ]
      : projectedWindows;
    result.usage = {
      state: isExhausted ? "Exhausted" : "Live",
      ...(isExhausted ? { exhausted: true } : {}),
      ...(isExhausted && explicitResetHint ? { resetHint: explicitResetHint } : {}),
      ...(activeModel ? { activeModel } : {}),
      scopeLabel: activeModel ? activeModel : "Account",
      observedAtMs: value.metadata.nativeReportedAt ?? value.metadata.observedAt,
      scope: `Account limits · ${value.providerId} · ${value.accountId ?? "identity not reported"}`,
      note: `${value.metadata.source} · Reported ${telemetryTimestamp(value.metadata.observedAt)}`,
      windows: finalWindows,
    };
  } else if (runtimeExhausted) {
    result.usage = {
      state: "Exhausted",
      exhausted: true,
      ...(explicitResetHint ? { resetHint: explicitResetHint } : {}),
      ...(activeModel ? { activeModel } : {}),
      scopeLabel: activeModel ? activeModel : "Account",
      scope: activeModel ? `Active model · ${activeModel}` : "Active model quota",
      note: "quota_exhausted attribution",
      windows: [
        {
          id: "quota_exhausted",
          label: activeModel ? `${activeModel} · Quota` : "Active model quota",
          remainingPercent: 0,
          usedPercent: 100,
          summary: explicitResetHint
            ? `Exhausted · resets ${explicitResetHint}`
            : "Exhausted",
        },
      ],
    };
  } else if (quota?.status === "invalid") result.usage.state = "Unavailable";
  else if (quota?.capability === "unsupported") result.usage.state = "Not supported";
  return result;
}
