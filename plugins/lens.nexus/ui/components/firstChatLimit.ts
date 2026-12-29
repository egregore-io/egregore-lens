import type { LaunchableHarness } from "../model";
import type { NexusSnapshot } from "../store";
import { limitText, usageLimit } from "../usageLimit";

export type LaunchLimit = {
  source: string;
  name: string;
  kind: LaunchableHarness;
  sessionId: string;
  agentId: string;
  message: string;
};

// Gateway 0.3.0 embeds the contract error in a JSON string and omits reset_hint.
// A generic HTTP 429 or an uncertain timeout does not prove that a launch failed.
export function launchLimit(error: unknown, source: string, name: string, kind: LaunchableHarness,
  previous?: LaunchLimit | null, onFreeModel = false): LaunchLimit | null {
  const raw = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  const match = /HarnessId\("([a-z]+)"\) provider limit for (s_[a-f0-9]{32}) \((RateLimit|UsageLimit|QuotaExhausted|Overloaded)\)/.exec(raw.replaceAll('\\"', '"'));
  if (!match || match[1] !== kind) return null;
  const sessionId = match[2]!;
  return {
    source, name, kind, sessionId, agentId: previous?.agentId ?? `a_${sessionId}`,
    message: limitText(usageLimit(raw, onFreeModel)!, kind, true),
  };
}

export function canRetryLimit(snapshot: NexusSnapshot, limit: LaunchLimit) {
  const matches = (row: { name?: string | null; agentId?: string | null }) =>
    // lens-id-allow: non-display identity match predicate
    row.name?.toLowerCase() === limit.name.toLowerCase() || row.agentId === limit.agentId;
  const members = snapshot.members.filter(matches);
  const member = members[0];
  return !snapshot.runtimes.some(row => matches(row) || row.runtimeId === limit.sessionId) &&
    (!members.length || (members.length === 1 && member?.name === limit.name &&
      !member.remote && member.agent === limit.kind && member.agentId === limit.agentId &&
      (!member.sessionId || member.sessionId === limit.sessionId) && member.presence === "offline"));
}
