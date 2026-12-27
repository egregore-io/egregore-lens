import { isLivePresence, type LaunchableHarness } from "./model";
import type { NexusSnapshot } from "./store";
import type { NexusUi } from "./runtime";
import type { FirstMessage } from "./firstMessage";
import { unwrapPastedContent } from "./pastedContent";

export type LateLaunch = {
  kind: LaunchableHarness;
  first: FirstMessage;
  deadline: number;
  source: string;
};

// A name alone cannot identify a launch whose response was lost.
export function liveCandidate(roster: NexusSnapshot, name: string, kind: LaunchableHarness) {
  const matches = roster.members.filter(m => m.name.toLowerCase() === name.toLowerCase());
  const member = matches[0];
  if (matches.length !== 1 || !member?.agentId || !member.sessionId || member.remote ||
      member.agent !== kind || !isLivePresence(member.presence)) return null;
  const live = roster.runtimes.filter(r => r.active && !r.remote &&
    (r.agentId === member.agentId || r.runtimeId === member.sessionId));
  if (live.length !== 1 || live[0]?.agentId !== member.agentId ||
      live[0].runtimeId !== member.sessionId || live[0].harness !== kind) return null;
  return { agentId: member.agentId, sessionId: member.sessionId };
}

export async function confirmedLateLaunch(ui: NexusUi, name: string, gateway: string, late: LateLaunch) {
  const ids = liveCandidate(ui.store.getSnapshot(), name, late.kind);
  if (!ids) return null;
  const result = await ui.ctx.backend.invoke<{
    live?: boolean;
    events?: { role: string; text: string }[];
  }>("observe_tail", { name, ...ids, expectedGatewayUrl: gateway });
  const first = result?.events?.find(event => event.role === "operator");
  if (!result?.live || !first?.text || unwrapPastedContent(first.text).trim() !== late.first.prompt.trim()) return null;
  const current = liveCandidate(ui.store.getSnapshot(), name, late.kind);
  return current?.agentId === ids.agentId && current.sessionId === ids.sessionId
    ? { ...ids, gatewayUrl: gateway } : null;
}
