/**
 * Commands for the Agent Brief — strictly separate from serializable facts.
 */

import type { AgentChatTarget } from "./agentSessionFacts";
import { selectAgentMember } from "./agentSessionSelectors";
import { openAgentTerminal } from "./agentBrief";
import { openChatFile } from "./chatHeaderCardCommands";
import { compactLane } from "./composerCompact";
import { memberBinding } from "./components/AgentActionsMenu";
import { openAgentPage, openProfile } from "./components/NexusDirectory";
import { openMcpAccessSettings } from "./nexusSettingsCommands";
import { isRemoteMember, remoteNodeOf } from "./model";
import type { NexusSessionLaneAuthority, NexusUi } from "./runtime";

export { openChatFile as openBriefFile };

function resolveMemberAndAuthority(ui: NexusUi, target: AgentChatTarget) {
  const snapshot =
    typeof ui.store?.getSnapshot === "function" ? ui.store.getSnapshot() : null;
  const member = selectAgentMember(snapshot, target);
  const gatewayUrl = snapshot?.status?.gatewayUrl ?? target.gatewayUrl ?? undefined;
  const agentId = member?.agentId ?? target.agentId ?? undefined;
  const sessionId = member?.sessionId ?? target.sessionId ?? undefined;
  const node = remoteNodeOf(member) ?? target.node ?? undefined;
  const authority: NexusSessionLaneAuthority | undefined =
    agentId && sessionId
      ? {
          agentId,
          sessionId,
          ...(gatewayUrl ? { gatewayUrl } : {}),
          ...(node ? { node } : {}),
        }
      : undefined;
  return { snapshot, member, authority, gatewayUrl };
}

export function openBriefConversation(ui: NexusUi, target: AgentChatTarget): void {
  const { member, authority } = resolveMemberAndAuthority(ui, target);
  const name = member?.name ?? target.name;
  if (!name) return;
  const binding = member?.agentId ? memberBinding(member) : authority;
  ui.openAgentSession(name, binding);
}

/** The page of the agent; `tab` opens it where its skills, tools or access stand, `item` on one of them. */
export function openBriefProfile(
  ui: NexusUi,
  target: AgentChatTarget,
  place: Readonly<{ tab?: string; item?: string; group?: string; from?: string }> = {},
): void {
  const { member, gatewayUrl } = resolveMemberAndAuthority(ui, target);
  if (!member?.agentId) return;
  if (!place.tab && !place.item && !place.group) {
    openProfile(ui, member);
    return;
  }
  if (!gatewayUrl) return;
  ui.ctx.nav.openSurface(
    "nexus",
    { view: "profile", gatewayUrl, ...memberBinding(member), ...place },
    { title: "Nexus" },
  );
}

export function openBriefMemory(ui: NexusUi, target: AgentChatTarget): void {
  const { member } = resolveMemberAndAuthority(ui, target);
  if (!member?.agentId || isRemoteMember(member)) return;
  openAgentPage(ui, "agent-memory", member);
}

export function openBriefTerminal(ui: NexusUi, target: AgentChatTarget): void {
  const { member, authority, gatewayUrl } = resolveMemberAndAuthority(ui, target);
  const name = member?.name ?? target.name;
  if (!name) return;
  const exact =
    gatewayUrl && authority?.agentId && authority?.sessionId
      ? {
          gatewayUrl,
          agentId: authority.agentId,
          sessionId: authority.sessionId,
          ...(authority.node ? { node: authority.node } : {}),
        }
      : undefined;
  openAgentTerminal(ui, name, exact);
}

/** The chat in a window of its own, apart from Lens. */
export function openBriefOwnWindow(ui: NexusUi, target: AgentChatTarget): void {
  const { member, authority } = resolveMemberAndAuthority(ui, target);
  const name = member?.name ?? target.name;
  if (!name) return;
  ui.openAgentSessionInRail(name, member?.agentId ? memberBinding(member) : authority, "float");
}

export function openBriefMcpAccess(
  ui: NexusUi,
  target: AgentChatTarget,
  view: "by-agent" | "by-tool" | "history" = "by-agent",
): void {
  const { member, snapshot } = resolveMemberAndAuthority(ui, target);
  const agentId = member?.agentId ?? target.agentId ?? "";
  openMcpAccessSettings(ui, {
    tab: view,
    ...(agentId ? { agentId } : {}),
    ...(snapshot?.status?.gatewayUrl ? { gatewayUrl: snapshot.status.gatewayUrl } : {}),
  });
}

export async function compactBriefSession(
  ui: NexusUi,
  target: AgentChatTarget,
  signal?: AbortSignal,
): Promise<void> {
  const { member, authority, gatewayUrl } = resolveMemberAndAuthority(ui, target);
  const name = member?.name ?? target.name;
  if (!name || !gatewayUrl || !authority?.agentId || !authority?.sessionId) {
    throw new Error("Session identity is unavailable for compaction");
  }
  await compactLane(
    ui,
    name,
    {
      agentId: authority.agentId,
      sessionId: authority.sessionId,
      ...(authority.node ? { node: authority.node } : {}),
    },
    gatewayUrl,
    undefined,
    { signal, node: authority.node ?? null },
  );
}

/** Interrupts the step under way in exactly this session; the agent and its conversation stay. */
export async function stopBriefStep(ui: NexusUi, target: AgentChatTarget): Promise<void> {
  const { member, authority } = resolveMemberAndAuthority(ui, target);
  const name = member?.name ?? target.name;
  if (!name || !authority) return;
  await ui.interruptSession(name, ui.createSessionMessageId(name), authority);
}

/** Starts the process anew, ends it, or starts one that was ended. The chat is kept every time. */
export async function runBriefLifecycle(ui: NexusUi, target: AgentChatTarget, action: "restart" | "stop" | "resume"): Promise<void> {
  const { member } = resolveMemberAndAuthority(ui, target);
  if (!member?.agentId) throw new Error("The agent is not listed in Nexus right now.");
  await ui.runAgentLifecycleAction(member, action);
}

export function openBriefHarness(ui: NexusUi, harness: string): void {
  ui.ctx.nav.openSurface("nexus", { view: "harness-status", harness }, { title: "Nexus" });
}
