// What the profile shows about the running session: the exact runtime's
// pushed report, its model evidence, usage and login. A value the report does
// not carry stays unreported; a configured value is never shown as observed.
import { useCallback, useMemo, useSyncExternalStore } from "react";
import type { NexusUi } from "../../runtime";
import type { NexusSnapshot } from "../../store";
import { isRemoteMember, remoteNodeOf, type NexusMember, type NexusRuntime } from "../../model";
import type { AccountView } from "../../nexusManagerApi";
import { resolveBriefModelFact, type BriefModelFact } from "../../briefLiveFacts";
import { EMPTY_SESSION_MODEL_SNAPSHOT } from "../../sessionModelState";
import { buildComposerTelemetry, buildTelemetrySummary } from "../../telemetryBrief";
import { useRuntimeSnapshot } from "../../useRuntimeSnapshot";
import { viewerCacheKey } from "../../nexusStatusCache";
import { findExactRuntimeForMember } from "../CompactingStrip";
import { accountMeterLabel } from "../NexusUsageStrip";

const NO_SUB = () => () => {};

export type ProfileSession = Readonly<{
  runtime: NexusRuntime | null;
  connected: boolean;
  model: BriefModelFact;
  telemetry: ReturnType<typeof buildComposerTelemetry>;
  output: Readonly<{ value: string; scope: string }> | null;
  /** The login the process says it is using, or null when it does not say. */
  loginHandle: string | null;
}>;

export function useProfileSession(ui: NexusUi, snapshot: NexusSnapshot, member: NexusMember): ProfileSession {
  const remote = isRemoteMember(member);
  const gatewayUrl = snapshot.status?.gatewayUrl ?? "";
  const connected = snapshot.status?.connected === true && !snapshot.gatewayOffline;
  const watch = useRuntimeSnapshot(
    ui.ctx,
    !remote && connected && gatewayUrl && member.agentId && member.sessionId
      ? { gatewayUrl, agentId: member.agentId, runtimeId: member.sessionId }
      : undefined,
    snapshot.sourceEpoch,
    snapshot.status ? viewerCacheKey(snapshot.status) : undefined,
  );
  const fleet = findExactRuntimeForMember(snapshot.runtimes, member);
  const pushed = watch?.phase === "ready" ? (watch.runtime as NexusRuntime | undefined) ?? null : null;
  const runtime = pushed ?? fleet;
  const authority = useMemo(() => {
    const node = remoteNodeOf(member);
    return member.agentId && member.sessionId
      ? { agentId: member.agentId, sessionId: member.sessionId, ...(node ? { node } : {}) }
      : undefined;
  }, [member]);
  const readModel = useCallback(
    () =>
      connected && authority && typeof ui.sessionModelSnapshot === "function"
        ? ui.sessionModelSnapshot(member.name, authority)
        : EMPTY_SESSION_MODEL_SNAPSHOT,
    [ui, connected, authority, member.name],
  );
  const modelSnapshot = useSyncExternalStore(ui.subscribeSessionModel ?? NO_SUB, readModel, readModel);
  const model = resolveBriefModelFact({
    member,
    runtime,
    runtimePhase: watch?.phase === "ready" ? "ready" : undefined,
    runtimeInvalid: watch?.report.invalid,
    modelSnapshot,
    connected,
  });
  return {
    runtime,
    connected,
    model,
    telemetry: buildComposerTelemetry(watch, connected && !remote),
    output: outputReading(watch),
    loginHandle: connected ? fleet?.accountLoginHandle?.trim() || null : null,
  };
}

function outputReading(watch: ReturnType<typeof useRuntimeSnapshot>): ProfileSession["output"] {
  if (watch?.phase !== "ready" || watch.report.invalid) return null;
  const row = buildTelemetrySummary(watch.runtime?.modelReport?.telemetry).rows.find((r) => r.id === "usage");
  const value = row?.status === "observed" ? row.details.find((d) => d.label === "Output")?.value : null;
  if (!value) return null;
  const scope = /session/i.test(row?.summary ?? "") ? "This session" : /turn/i.test(row?.summary ?? "") ? "This turn" : "As reported";
  return { value: /token/i.test(value) ? value : `${value} tokens`, scope };
}

export type LoginView = Readonly<{
  /** The observed login, in the usage strip's words. */
  running: string | null;
  /** The account the agent is set to use. */
  configured: string | null;
  mismatch: boolean;
}>;

/** Keeps the observed login and the configured account apart; neither fills in for the other. */
export function loginView(
  loginHandle: string | null,
  accounts: readonly AccountView[] | null | undefined,
  attached: AccountView | undefined,
): LoginView {
  const same = (a: AccountView) => a.expectedHandle?.trim().toLowerCase() === loginHandle?.toLowerCase();
  const observed = loginHandle ? accounts?.find(same) : undefined;
  const known = Boolean(loginHandle && attached?.expectedHandle?.trim());
  return {
    running: loginHandle ? (observed ? accountMeterLabel(observed, true) : loginHandle) : null,
    configured: attached ? accountMeterLabel(attached, true) : null,
    mismatch: known && !same(attached!),
  };
}

export function stamp(at: number | null | undefined): string | null {
  if (!at) return null;
  const date = new Date(at < 1e11 ? at * 1000 : at);
  return `${date.toLocaleDateString([], { month: "short", day: "numeric" })}, ${date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`;
}
