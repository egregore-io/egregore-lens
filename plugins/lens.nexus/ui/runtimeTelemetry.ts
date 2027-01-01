/** Consumer decoder for Nexus's runtime.telemetry.json contract (9c08136).
 * Numbers are snapshots, never increments or inferred billing/context allowance.
 */
type Parser<T> = (value: unknown, path: string) => T;
type Shape = Record<string, Parser<unknown>>;
type Fields<S extends Shape> = {
  [K in keyof S as undefined extends ReturnType<S[K]> ? never : K]: ReturnType<S[K]>;
} & {
  [K in keyof S as undefined extends ReturnType<S[K]> ? K : never]?: Exclude<ReturnType<S[K]>, undefined>;
};
const fail = (path: string, reason: string): never => { throw new Error(`${path}: ${reason}`); };
const object = <S extends Shape>(shape: S): Parser<Fields<S>> => (value, path) => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return fail(path, "expected object");
  const result: Record<string, unknown> = {};
  for (const [key, parser] of Object.entries(shape)) {
    const parsed = parser((value as Record<string, unknown>)[key], `${path}.${key}`);
    if (parsed !== undefined) result[key] = parsed;
  }
  return result as Fields<S>;
};
const optional = <T>(parser: Parser<T>): Parser<T | undefined> => (value, path) =>
  value == null ? undefined : parser(value, path);
const choice = <T extends string>(...values: T[]): Parser<T> => (value, path) =>
  typeof value === "string" && values.includes(value as T) ? value as T : fail(path, "unexpected value");
const checked = <T>(parser: Parser<T>, valid: (value: T) => boolean, reason: string): Parser<T> => (value, path) => {
  const parsed = parser(value, path);
  return valid(parsed) ? parsed : fail(path, reason);
};
const number = (integer: boolean, min = 0, max = Number.MAX_SAFE_INTEGER): Parser<number> => (value, path) =>
  typeof value === "number" && Number.isFinite(value) && (!integer || Number.isInteger(value)) && value >= min && value <= max
    ? value : fail(path, "expected bounded native number");
const counter = number(true);
const quantity = number(false);
const timestamp = number(true, -Number.MAX_SAFE_INTEGER);
// Rust trim uses Unicode White_Space, not ECMAScript's FEFF-inclusive whitespace.
const identity = (bytes: number): Parser<string> => (value, path) => {
  if (typeof value !== "string" || /^\p{White_Space}*$/u.test(value)
      || /[\p{Cc}\p{Cs}]/u.test(value) || new TextEncoder().encode(value).length > bytes) {
    return fail(path, "expected nonblank, control-free bounded UTF-8 identity");
  }
  return value;
};
const id = identity(1024);
const metadata = object({ nativeSessionId: id, source: identity(128), observedAt: timestamp, nativeReportedAt: optional(timestamp) });
const model = object({ modelId: id, providerId: optional(id) });
const hasMetric = (value: object, names: readonly string[]) => names.some((name) => (value as Record<string, unknown>)[name] !== undefined);
const usage = checked(object({
  metadata, scope: choice("turn", "sessionCumulative", "lastResponse", "lastPrompt"), counterId: id,
  resetId: optional(id), nativeTurnId: optional(id), model: optional(model),
  inputTokens: optional(counter), outputTokens: optional(counter), cacheReadTokens: optional(counter),
  cacheWriteTokens: optional(counter), reasoningTokens: optional(counter), totalTokens: optional(counter),
}), (v) => (v.scope !== "turn" || v.nativeTurnId !== undefined) && hasMetric(v,
  ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "reasoningTokens", "totalTokens"]),
"usage requires a metric and turn usage requires nativeTurnId");
const contextValue = (value: Parser<number>) => checked(object({
  value, provenance: choice("native", "derived", "estimated"), basis: optional(id),
}), (v) => v.provenance === "native" || v.basis !== undefined, "non-native value requires basis");
const context = checked(object({
  metadata, model: optional(model),
  effectiveCapacityTokens: optional(contextValue(checked(counter, (v) => v > 0, "capacity must be positive"))),
  usedTokens: optional(contextValue(counter)), remainingTokens: optional(contextValue(counter)),
  usedPercent: optional(contextValue(quantity)), remainingPercent: optional(contextValue(number(false, 0, 100))),
  outputReserveTokens: optional(contextValue(counter)), compactionCount: optional(counter), resetId: optional(id),
}), (v) => hasMetric(v, ["effectiveCapacityTokens", "usedTokens", "remainingTokens", "usedPercent", "remainingPercent"]), "context requires a metric");
const quotaWindow = checked(object({
  windowId: id, units: id, used: optional(quantity), remaining: optional(quantity), limit: optional(quantity),
  usedPercent: optional(quantity), remainingPercent: optional(number(false, 0, 100)),
  resetsAt: optional(timestamp), windowSeconds: optional(checked(counter, (v) => v > 0, "window must be positive")),
}), (v) => hasMetric(v, ["used", "remaining", "limit", "usedPercent", "remainingPercent"]), "quota window requires a metric");
const windows: Parser<ReturnType<typeof quotaWindow>[]> = (value, path) => {
  if (!Array.isArray(value) || value.length < 1 || value.length > 16) return fail(path, "expected 1–16 quota windows");
  const parsed = value.map((entry, i) => quotaWindow(entry, `${path}[${i}]`));
  if (new Set(parsed.map((entry) => entry.windowId)).size !== parsed.length) return fail(path, "duplicate windowId");
  return parsed;
};
const quota = object({ metadata, providerId: id, accountId: optional(id), windows });
export type TelemetryCapability = "supported" | "unsupported" | "unverified";
export type TelemetrySlot<T> =
  | { status: "observed"; capability: "supported"; observation: T }
  | { status: "unknown" | "invalid"; capability: TelemetryCapability; observation?: never };
const slot = <T>(observation: Parser<T>): Parser<TelemetrySlot<T>> => (value, path) => {
  const parsed = object({
    status: choice("observed", "unknown", "invalid"),
    capability: choice("supported", "unsupported", "unverified"),
  })(value, path);
  const observed = optional(observation)((value as Record<string, unknown>).observation, `${path}.observation`);
  if (parsed.status === "observed") {
    if (parsed.capability !== "supported" || observed === undefined) return fail(path, "observed requires supported capability and observation");
    return { status: parsed.status, capability: parsed.capability, observation: observed };
  }
  if (observed !== undefined) return fail(path, "unavailable slot cannot carry observation");
  return { status: parsed.status, capability: parsed.capability };
};
const quotaSlot = (value: unknown, path: string) => {
  const parsed = slot(quota)(value, path);
  const raw = value as Record<string, unknown>;
  const accountRef = optional(id)(raw.accountRef ?? raw.account_ref, path + ".accountRef");
  return { ...parsed, ...(accountRef ? { accountRef } : {}) };
};
const telemetry = object({ usage: slot(usage), context: slot(context), quota: quotaSlot });
export type RuntimeTelemetry = ReturnType<typeof telemetry>;
export type TokenUsageObservation = ReturnType<typeof usage>;
export type ContextObservation = ReturnType<typeof context>;
export type AccountQuotaObservation = ReturnType<typeof quota>;

export function parseRuntimeTelemetry(value: unknown): RuntimeTelemetry {
  return telemetry(value, "telemetry");
}

const nonblank: Parser<string> = (value, path) => typeof value === "string" && !/^\p{White_Space}*$/u.test(value) && !/\p{Cs}/u.test(value)
  ? value : fail(path, "expected nonblank Unicode model identity");
const modelObservation = object({
  modelId: nonblank, providerId: optional(nonblank), source: identity(128), observedAt: timestamp,
  nativeSessionId: optional(nonblank), nativeTurnId: optional(nonblank), nativeMessageId: optional(nonblank), nativeReportedAt: optional(timestamp),
});
const unknownReason = choice("awaitingNativeMetadata", "notInCurrentConfiguration", "observerReplaced");
const invalidReason = choice("corruptStoredMetadata", "malformedNativeMetadata", "ambiguousModelSelection", "conflictingNativeMetadata");
export type ModelEvidence =
  | { status: "observed"; capability: "supported"; observation: ReturnType<typeof modelObservation> }
  | { status: "unknown"; capability: TelemetryCapability; reason?: ReturnType<typeof unknownReason> }
  | { status: "invalid"; capability: TelemetryCapability; reason: ReturnType<typeof invalidReason> };
const modelEvidence: Parser<ModelEvidence> = (value, path) => {
  const base = object({ status: choice("observed", "unknown", "invalid"), capability: choice("supported", "unsupported", "unverified") })(value, path);
  const wire = value as Record<string, unknown>;
  const allowed = base.status === "observed" ? ["status", "capability", "observation"] : ["status", "capability", "reason"];
  if (Object.keys(wire).some((key) => !allowed.includes(key))) return fail(path, "unexpected model evidence field");
  if (base.status === "observed") {
    if (base.capability !== "supported") return fail(path, "observed model requires supported capability");
    return { ...base, status: "observed", capability: "supported", observation: modelObservation(wire.observation, `${path}.observation`) };
  }
  if (base.status === "invalid") return { ...base, status: "invalid", reason: invalidReason(wire.reason, `${path}.reason`) };
  const reason = optional(unknownReason)(wire.reason, `${path}.reason`);
  return { ...base, status: "unknown", ...(reason !== undefined ? { reason } : {}) };
};
const boolean: Parser<boolean> = (value, path) => typeof value === "boolean" ? value : fail(path, "expected boolean");
const runtimeReport = checked(object({
  backend: identity(128), observerActive: boolean, reportRevision: checked(counter, (v) => v > 0, "revision must be positive"),
  configured: modelEvidence, turnSelected: modelEvidence, responseReported: modelEvidence, telemetry: optional(telemetry),
}), (v) => v.backend !== "unknown" || (!v.observerActive && !v.telemetry && [v.configured, v.turnSelected, v.responseReported]
  .every((s) => s.status === "invalid" && s.capability === "unverified" && s.reason === "corruptStoredMetadata")),
"unknown backend requires an inactive corrupt-storage tombstone");
export type RuntimeModelReport = ReturnType<typeof runtimeReport>;
export function parseRuntimeModelReport(value: unknown): RuntimeModelReport {
  return runtimeReport(value, "modelReport");
}

function stripNullFields(value: unknown): unknown {
  if (value === null || value === undefined) return undefined;
  if (Array.isArray(value)) {
    return value.map(stripNullFields).filter((entry) => entry !== undefined);
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const cleaned = stripNullFields(v);
      if (cleaned !== undefined) out[k] = cleaned;
    }
    return out;
  }
  return value;
}

function normalizeLenientTelemetrySlot(raw: unknown): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const cleaned = stripNullFields(raw) as Record<string, unknown>;
  if (cleaned.status === "observed") {
    const obs = cleaned.observation;
    if (!obs || typeof obs !== "object" || Array.isArray(obs)) {
      return { status: "unknown", capability: typeof cleaned.capability === "string" ? cleaned.capability : "unverified" };
    }
  }
  return cleaned;
}

/**
 * Normalize a fleet-runtime ``modelReport`` without dropping valid telemetry
 * when optional or newer top-level fields are omitted.
 *
 * Uses strict ``parseRuntimeModelReport`` first; if a partial/older fleet
 * payload fails strict validation, strips JSON ``null`` fields recursively and
 * guards ``observed`` slots whose ``observation`` is missing so downstream
 * telemetry views keep every valid field and never dereference ``null``.
 */
export function normalizeFleetModelReport(value: unknown): RuntimeModelReport | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  try {
    return parseRuntimeModelReport(value);
  } catch {
    const cleaned = stripNullFields(value) as Record<string, unknown>;
    const rawTelemetry = cleaned.telemetry;
    if (rawTelemetry && typeof rawTelemetry === "object" && !Array.isArray(rawTelemetry)) {
      const t = rawTelemetry as Record<string, unknown>;
      const nextTelemetry: Record<string, unknown> = {};
      for (const key of ["context", "usage", "quota"] as const) {
        const slotVal = normalizeLenientTelemetrySlot(t[key]);
        if (slotVal !== undefined) nextTelemetry[key] = slotVal;
      }
      cleaned.telemetry = nextTelemetry;
    }
    return cleaned as unknown as RuntimeModelReport;
  }
}

/**
 * How many tokens the reported percent counts against. A harness can be set to
 * compact earlier than the model's window: it then reports the percent of that
 * limit, beside the size of the whole window. Null when the figures do not say.
 */
export function countedCapacity(used: number, percent: number | undefined, capacity: number | undefined): number | null {
  if (capacity && (percent === undefined || Math.abs((used / capacity) * 100 - percent) <= 2)) return capacity;
  if (percent === undefined || percent < 1 || percent >= 100) return null;
  const rounded = (share: number) => Number(((used / share) * 100).toPrecision(2));
  const limit = rounded(percent + 0.5);
  return limit === rounded(percent - 0.5) ? limit : null;
}
