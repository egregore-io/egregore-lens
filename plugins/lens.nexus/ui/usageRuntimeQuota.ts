/**
 * Strict immutable `account_ref`-keyed merge of live local runtime
 * `modelReport.telemetry.quota` observations into Gateway `AccountView[]`.
 *
 * Invariants (Operator):
 * - Readings, resets, and stale states are keyed strictly by immutable `account_ref` (`acc_<ulid>`).
 * - Proxy / runtime bindings must be resolved to `accountRef` at observation time.
 * - Never guess or fall back from provider/harness, label, or current agent alone.
 * - Remote runtimes never merge into local host accounts.
 */
import type { NexusRuntime } from "./model";
import type { AccountView, AllowanceWindowView } from "./nexusManagerApi";
import { parseRuntimeModelReport, type RuntimeTelemetry } from "./runtimeTelemetry";

export function canonicalUsageProvider(raw: string | null | undefined): string {
  const clean = (raw ?? "").trim().toLowerCase();
  switch (clean) {
    case "agy":
    case "antigravity":
      return "antigravity";
    case "claude":
    case "claude-code":
      return "claude";
    case "codex":
    case "codex-oauth":
      return "codex";
    case "opencode":
    case "opencode-go":
      return "opencode";
    case "hermes":
      return "hermes";
    case "glm":
    case "z.ai":
    case "zai":
      return "glm";
    default:
      return clean;
  }
}

function toEpochMs(value: number | string | null | undefined): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.abs(value) < 1e12 ? value * 1000 : value;
  }
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : parsed;
  }
  return null;
}

function clampPercent(value: number): number {
  return Math.max(0, Math.min(100, value));
}

function isWeeklyWindow(windowId: string, windowSeconds?: number): boolean {
  if (typeof windowSeconds === "number" && Number.isFinite(windowSeconds)) {
    return windowSeconds >= 4 * 86_400;
  }
  const lower = windowId.trim().toLowerCase();
  return lower.includes("week") || lower.includes("7d") || lower.includes("seven");
}

function windowDisplayLabel(windowId: string, weekly: boolean, windowSeconds?: number): string {
  const lower = windowId.trim().toLowerCase();
  if (windowId.includes(" · ")) return windowId;
  if (weekly) return "Week";
  if (
    lower.includes("5h") ||
    lower.includes("five_hour") ||
    lower.includes("five-hour") ||
    (typeof windowSeconds === "number" && windowSeconds >= 14_400 && windowSeconds <= 21_600)
  ) {
    return "5-hour";
  }
  return windowId.trim() || "Allowance";
}

function extractExplicitAccountRef(modelReport: unknown): string | null {
  if (!modelReport || typeof modelReport !== "object") return null;
  const telemetry = (modelReport as Record<string, unknown>).telemetry;
  if (!telemetry || typeof telemetry !== "object") return null;
  const quota = (telemetry as Record<string, unknown>).quota;
  if (!quota || typeof quota !== "object") return null;
  const raw =
    (quota as Record<string, unknown>).accountRef ??
    (quota as Record<string, unknown>).account_ref;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

// Only the account allowance may be shared. Keep the observing session's
// provenance, and never infer a binding from a login, a name or a provider.
export function newestProxyQuota(
  current: RuntimeTelemetry["quota"] | undefined,
  runtimes?: readonly NexusRuntime[],
) {
  if (!current || current.status === "invalid") return current;
  if (current.observation?.metadata.source === "nexus.proxy.quota" && current.accountRef &&
      current.observation.accountId && current.observation.accountId !== current.accountRef) return undefined;
  if (!runtimes) return current;
  const ref = current.accountRef;
  if (typeof ref !== "string" || !ref || ref !== ref.trim()) return current;
  const own = current.observation;
  if (own && (own.metadata.source !== "nexus.proxy.quota" || own.accountId !== ref)) return current;
  let best = current;
  for (const row of runtimes) {
    if (row.remote || row.node || !row.active || row.stoppedAt != null ||
        extractExplicitAccountRef(row.modelReport) !== ref) continue;
    try {
      const report = parseRuntimeModelReport(row.modelReport);
      const candidate = report.telemetry?.quota;
      if (!report.observerActive || candidate?.status !== "observed" || candidate.accountRef !== ref) continue;
      const next = candidate.observation;
      if (next.metadata.source !== "nexus.proxy.quota" || next.accountId !== ref ||
          (own && canonicalUsageProvider(next.providerId) !== canonicalUsageProvider(own.providerId))) continue;
      if (!best.observation || next.metadata.observedAt > best.observation.metadata.observedAt) best = candidate;
    } catch {
      // An invalid peer report cannot displace the selected session.
    }
  }
  return best;
}

interface ObservedRuntimeQuota {
  accountRef: string;
  provider: string;
  observedAtMs: number;
  windows: AllowanceWindowView[];
}

function extractObservedRuntimeQuotas(
  runtimes: readonly NexusRuntime[] | null | undefined,
): Map<string, ObservedRuntimeQuota> {
  const freshestByAccountRef = new Map<string, ObservedRuntimeQuota>();
  if (!runtimes?.length) return freshestByAccountRef;

  for (const row of runtimes) {
    // Only local runtimes may contribute to local host accounts.
    if (row.remote || row.node) continue;
    if (row.modelReport == null) continue;

    // Require an explicit immutable accountRef resolved at observation time.
    const accountRef = extractExplicitAccountRef(row.modelReport);
    if (!accountRef) continue;

    let parsed;
    try {
      parsed = parseRuntimeModelReport(row.modelReport);
    } catch {
      continue;
    }

    const quotaSlot = parsed.telemetry?.quota;
    if (!quotaSlot || quotaSlot.status !== "observed") continue;

    const obs = quotaSlot.observation;
    if (obs.metadata.source === "nexus.proxy.quota" && obs.accountId && obs.accountId !== accountRef) continue;
    const observedAtMs =
      toEpochMs(obs.metadata.nativeReportedAt) ?? toEpochMs(obs.metadata.observedAt);
    if (observedAtMs === null) continue;

    const windows: AllowanceWindowView[] = [];
    for (const w of obs.windows) {
      let percentLeft: number | null = null;
      if (typeof w.remainingPercent === "number" && Number.isFinite(w.remainingPercent)) {
        percentLeft = clampPercent(w.remainingPercent);
      } else if (typeof w.usedPercent === "number" && Number.isFinite(w.usedPercent)) {
        percentLeft = clampPercent(100 - w.usedPercent);
      } else if (
        typeof w.remaining === "number" &&
        typeof w.limit === "number" &&
        w.limit > 0
      ) {
        percentLeft = clampPercent((w.remaining / w.limit) * 100);
      } else if (
        typeof w.used === "number" &&
        typeof w.limit === "number" &&
        w.limit > 0
      ) {
        percentLeft = clampPercent(((w.limit - w.used) / w.limit) * 100);
      }
      if (percentLeft === null) continue;

      const weekly = isWeeklyWindow(w.windowId, w.windowSeconds);
      const resetsMs = toEpochMs(w.resetsAt);
      windows.push({
        label: windowDisplayLabel(w.windowId, weekly, w.windowSeconds),
        weekly,
        percentLeft,
        resetsAt: resetsMs !== null ? new Date(resetsMs).toISOString() : null,
      });
    }

    if (windows.length === 0) continue;

    const provider = canonicalUsageProvider(row.harness || obs.providerId);
    const prev = freshestByAccountRef.get(accountRef);
    if (!prev || observedAtMs > prev.observedAtMs) {
      freshestByAccountRef.set(accountRef, {
        accountRef,
        provider,
        observedAtMs,
        windows,
      });
    }
  }

  return freshestByAccountRef;
}

/**
 * Overlay observed local runtime `modelReport.telemetry.quota` windows onto
 * `AccountView[]` strictly by immutable `account_ref` (`acc.id === accountRef`).
 *
 * When Gateway already provides a fresher, non-stale reading with at least one
 * numeric window, Gateway's reading is preserved. Accounts with no matching
 * `accountRef` observation remain untouched (never inferred from provider or agent).
 */
export function mergeRuntimeQuotaByAccountRef(
  accounts: readonly AccountView[],
  runtimes: readonly NexusRuntime[] | null | undefined,
): AccountView[] {
  if (accounts.length === 0) return [];
  const observed = extractObservedRuntimeQuotas(runtimes);
  if (observed.size === 0) return [...accounts];

  return accounts.map((acc) => {
    const candidate = observed.get(acc.id);
    if (!candidate) return acc;

    // Guard against cross-provider mismatch if a runtime reports an incompatible harness.
    if (
      candidate.provider &&
      acc.harness &&
      canonicalUsageProvider(acc.harness) !== candidate.provider
    ) {
      return acc;
    }

    const existingHasNumeric = acc.usage.windows.some(
      (w) => typeof w.percentLeft === "number" && Number.isFinite(w.percentLeft),
    );
    const existingObservedMs = toEpochMs(acc.usage.observedAt);
    if (
      existingHasNumeric &&
      existingObservedMs !== null &&
      (existingObservedMs > candidate.observedAtMs ||
        (!acc.usage.stale && existingObservedMs === candidate.observedAtMs))
    ) {
      return acc;
    }

    return {
      ...acc,
      usage: {
        windows: candidate.windows,
        observedAt: new Date(candidate.observedAtMs).toISOString(),
        stale: false,
      },
    };
  });
}
