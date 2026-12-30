import { Agent, type AgentHealth } from "@egregore/nexus-sdk/objects";
import { parseRuntimeModelReport, type RuntimeModelReport } from "./runtimeTelemetry";
import { normalizeNexusSubagents, type NexusSubagent } from "@/ui/features/subagents";

export type RuntimeSupervisionReport = {
  state?: string;
  reason?: string;
  detail?: string;
};

export type RuntimeSnapshotIncarnation = {
  id: string;
  startedAt: number;
};

export type RuntimeSnapshotRow = {
  runtimeId: string; agentId: string; harness: string;
  cwd?: string; transport?: string;
  presence: "online" | "busy" | "offline" | "needs_setup" | "not_responding"; active: boolean;
  startedAt: number; stoppedAt?: number; lastHeartbeat?: number;
  incarnation?: RuntimeSnapshotIncarnation;
  incarnationRevision?: number;
  modelReport?: RuntimeModelReport;
  accountLoginHandle?: string | null;
  accountLoginName?: string | null;
  supervisionReport?: RuntimeSupervisionReport;
  health?: AgentHealth;
  subagents?: NexusSubagent[];
};
export type RuntimeUnavailableReason = "unauthorized" | "notFound" | "unavailable" | "invalidSnapshot";
type Envelope = { subscriptionId: string; agentId: string; sequence: number };
export type RuntimeSnapshotFrame = Envelope & (
  | { t: "runtime.snapshot"; runtimes: RuntimeSnapshotRow[] }
  | { t: "runtime.unavailable"; reason: RuntimeUnavailableReason }
);

const invalid = (field: string): never => { throw new Error(`Invalid runtime snapshot ${field}`); };
const object = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return invalid("object");
  return value as Record<string, unknown>;
};
const text = (value: unknown, field: string): string =>
  typeof value === "string" && !/\p{Cs}/u.test(value) ? value : invalid(field);
const identity = (value: unknown, field: string, maxBytes = 1024): string => {
  const parsed = text(value, field);
  if (/^\p{White_Space}*$/u.test(parsed) || /\p{Cc}/u.test(parsed)
    || new TextEncoder().encode(parsed).length > maxBytes) return invalid(field);
  return parsed;
};
// Lifecycle timestamps retain their existing canonical row contract. Only transport sequence
// and nested model/telemetry numbers have the separately specified safe-integer bounds.
const number = (value: unknown, field: string): number =>
  typeof value === "number" && Number.isFinite(value) ? value : invalid(field);
const oneOf = <T extends string>(value: unknown, choices: readonly T[], field: string): T =>
  typeof value === "string" && choices.includes(value as T) ? value as T : invalid(field);

function row(value: unknown): RuntimeSnapshotRow {
  const wire = object(value);
  if (typeof wire.active !== "boolean") return invalid("active");
  const parsed: RuntimeSnapshotRow = {
    runtimeId: identity(wire.runtimeId, "runtimeId"), agentId: identity(wire.agentId, "agentId"),
    harness: identity(wire.harness, "harness"), active: wire.active,
    presence: oneOf(wire.presence, ["online", "busy", "offline", "needs_setup", "not_responding"], "presence"),
    startedAt: number(wire.startedAt, "startedAt"),
  };
  for (const key of ["cwd", "transport", "accountLoginHandle"] as const)
    if (wire[key] != null) parsed[key] = text(wire[key], key);
  if ("accountLoginName" in wire) {
    parsed.accountLoginName =
      wire.accountLoginName === null
        ? null
        : wire.accountLoginName === undefined
          ? undefined
          : text(wire.accountLoginName, "accountLoginName");
  }
  for (const key of ["stoppedAt", "lastHeartbeat"] as const)
    if (wire[key] != null) parsed[key] = number(wire[key], key);
  if (wire.incarnation != null) {
    const inc = object(wire.incarnation);
    const incId = text(inc.id, "incarnation.id");
    const incStartedAt = number(inc.startedAt, "incarnation.startedAt");
    if (
      !/^ri_[0-9a-f]{64}$/.test(incId) ||
      !Number.isSafeInteger(incStartedAt) ||
      incStartedAt < 0
    ) {
      return invalid("incarnation");
    }
    parsed.incarnation = { id: incId, startedAt: incStartedAt };
  }
  if (wire.incarnationRevision != null) {
    const rev = number(wire.incarnationRevision, "incarnationRevision");
    if (!Number.isSafeInteger(rev) || rev < 0) return invalid("incarnationRevision");
    parsed.incarnationRevision = rev;
  }
  if (wire.modelReport != null) parsed.modelReport = parseRuntimeModelReport(wire.modelReport);
  if (wire.supervisionReport != null) {
    const sup = object(wire.supervisionReport);
    const parsedSup: RuntimeSupervisionReport = {};
    for (const key of ["state", "reason", "detail"] as const) {
      if (sup[key] != null) parsedSup[key] = text(sup[key], `supervisionReport.${key}`);
    }
    parsed.supervisionReport = parsedSup;
  }
  if (wire.health != null) {
    parsed.health = Agent.decodeHealth(wire.health);
  }
  if (wire.subagents != null) {
    const subagents = normalizeNexusSubagents(wire.subagents);
    if (subagents) parsed.subagents = subagents;
  }
  return parsed;
}

/** Canonical /api/agui/ws server envelope, matching runtime_snapshot.rs and the Gateway's
 * bounded row/owner checks. This validates one complete frame, not a connection's ordering.
 * Invalid rows reject the whole snapshot; unavailable never becomes an empty success.
 */
export function parseRuntimeSnapshotFrame(value: unknown): RuntimeSnapshotFrame {
  const wire = object(value);
  const tag = oneOf(wire.t, ["runtime.snapshot", "runtime.unavailable"], "tag");
  const allowed = ["t", "subscriptionId", "agentId", "sequence", tag === "runtime.snapshot" ? "runtimes" : "reason"];
  if (Object.keys(wire).some(key => !allowed.includes(key))) return invalid("extra field");
  const sequence = number(wire.sequence, "sequence");
  if (!Number.isSafeInteger(sequence) || sequence < 1) return invalid("sequence");
  const envelope = {
    subscriptionId: identity(wire.subscriptionId, "subscriptionId", 128),
    agentId: identity(wire.agentId, "agentId"), sequence,
  };
  if (tag === "runtime.unavailable") return {
    ...envelope, t: tag,
    reason: oneOf(wire.reason, ["unauthorized", "notFound", "unavailable", "invalidSnapshot"], "reason"),
  };
  if (!Array.isArray(wire.runtimes)) return invalid("runtimes");
  const runtimes = wire.runtimes.map(row);
  const seen = new Set<string>();
  for (const runtime of runtimes) {
    if (runtime.agentId !== envelope.agentId || seen.has(runtime.runtimeId)) return invalid("runtime ownership");
    seen.add(runtime.runtimeId);
  }
  return { ...envelope, t: tag, runtimes };
}
