/**
 * Commands for the Obsidian Deco Agents page — strictly separate from
 * serializable facts.
 */

import { saveAgentRamSettingsCommand } from "./agentRamStore";
import { openChatFromAgentPage } from "./agentPageCommands";
import { openAgentPage, openProfile } from "./components/NexusDirectory";
import type { HookRequestAnswer, LaneHookRequest } from "./hookRequests";
import { isRemoteMember, remoteNodeOf, type NexusMember } from "./model";
import type { NexusUi } from "./runtime";

export { saveAgentRamSettingsCommand };

function findMemberByKey(ui: NexusUi, agentKey: string): NexusMember | null {
  const snapshot =
    typeof ui.store?.getSnapshot === "function" ? ui.store.getSnapshot() : null;
  if (!snapshot) return null;
  for (const member of snapshot.members) {
    const key = agentKeyForMember(member);
    if (key === agentKey) return member;
  }
  return null;
}

export function agentKeyForMember(member: NexusMember): string {
  const node = remoteNodeOf(member) ?? "local";
  return `${node}:${member.agentId ?? ""}:${member.sessionId ?? ""}:${member.name}`;
}

export function openAgentChatFromAgentsPage(ui: NexusUi, agentKey: string): void {
  const member = findMemberByKey(ui, agentKey);
  if (member) openChatFromAgentPage(ui, member);
}

/** The same agent's chat, beside the main area. */
export function openAgentChatBeside(ui: NexusUi, agentKey: string): void {
  const member = findMemberByKey(ui, agentKey);
  if (!member) return;
  const node = remoteNodeOf(member);
  ui.openAgentSessionInRail(member.name, member.agentId && member.sessionId
    ? { agentId: member.agentId, sessionId: member.sessionId, ...(node ? { node } : {}) }
    : undefined);
}

/** Alias kept for compatibility with callers opening an agent's chat. */
export const openAgentFromAgentsPage = openAgentChatFromAgentsPage;

export function openAgentProfileFromAgentsPage(ui: NexusUi, agentKey: string): void {
  const member = findMemberByKey(ui, agentKey);
  if (!member?.agentId) return;
  openProfile(ui, member);
}

export function openAgentMemoryFromAgentsPage(ui: NexusUi, agentKey: string): void {
  const member = findMemberByKey(ui, agentKey);
  if (!member?.agentId || isRemoteMember(member)) return;
  openAgentPage(ui, "agent-memory", member);
}

export async function restartAgentFromAgentsPage(ui: NexusUi, agentKey: string): Promise<void> {
  const member = findMemberByKey(ui, agentKey);
  if (!member || typeof ui.runAgentLifecycleAction !== "function") return;
  await ui.runAgentLifecycleAction(member, "restart");
}

export async function stopAgentFromAgentsPage(ui: NexusUi, agentKey: string): Promise<void> {
  const member = findMemberByKey(ui, agentKey);
  if (!member || typeof ui.runAgentLifecycleAction !== "function") return;
  await ui.runAgentLifecycleAction(member, "stop");
}

/** Answers one permission request, for this one time only. What it has no such answer for is left to the chat. */
export async function replyAgentPermissionFromAgentsPage(
  ui: NexusUi,
  request: LaneHookRequest,
  decision: "allow" | "deny",
): Promise<void> {
  if (!ui.hookRequests?.reply || request.method !== "session/request_permission") return;
  const option = request.options.find(({ kind }) => kind === (decision === "allow" ? "allow_once" : "reject_once"));
  if (!option && decision === "allow") return;
  const answer: HookRequestAnswer = {
    outcome: option ? { outcome: "selected", optionId: option.optionId } : { outcome: "cancelled" },
  };
  await ui.hookRequests.reply(request, answer);
}

export function openNewAgentFromAgentsPage(ui: NexusUi, harness?: string): void {
  ui.ctx.nav.openSurface(
    "nexus",
    { view: "new-agent", ...(harness ? { harness } : {}) },
    { title: "New agent" },
  );
}

export function openHarnessFromAgentsPage(ui: NexusUi, harness: string): void {
  ui.ctx.nav.openSurface(
    "nexus",
    { view: "harness-status", harness },
    { title: "Nexus" },
  );
}

export function openProviderManagementFromAgentsPage(
  ui: NexusUi,
  agentId?: string | null,
): void {
  ui.ctx.nav.openSurface(
    "nexus",
    {
      view: "manager",
      section: "accounts",
      ...(agentId ? { agentId } : {}),
    },
    { title: "Nexus" },
  );
}

export function refreshAgentsPage(ui: NexusUi): void {
  void ui.store?.refresh?.();
}
