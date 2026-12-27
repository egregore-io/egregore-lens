/**
 * Commands for the chat header card — strictly separate from serializable facts.
 */

import { openTicketAnywhere } from "@/plugin/ticketOpenDoor";
import type { LayoutPort } from "@/ports/layout/LayoutPort";
import { requestExplorerFileOpen } from "@/stores/workbench/explorer";
import { FILES_SURFACE_ID } from "@/ui/features/files/filesSurface";
import {
  openChatOperatorShell,
  operatorSessionShellKey,
} from "@/ui/scaffolds/shell/operatorSessionSelection";
import { requestPaneActivation } from "@/ui/workbench/routing";
import type { AgentChatTarget, AgentTicketFact } from "./agentSessionFacts";
import { selectAgentMember } from "./agentSessionSelectors";
import { openProfile } from "./components/NexusDirectory";
import { openLaneInbox } from "./inboxHeaderSlot";
import type { NexusUi } from "./runtime";

export function openChatFile(path: string): void {
  requestPaneActivation(FILES_SURFACE_ID);
  requestExplorerFileOpen(path);
}

export function openChatTicket(
  ui: NexusUi,
  ticket: AgentTicketFact,
  anchor: HTMLElement,
): void {
  if (openTicketAnywhere(ticket.id, "rail", anchor) === "fallback") {
    ui.ctx.nav.openSurface("lens.action-board:action-board-task", {
      taskRef: ticket.ref,
    });
  }
}

export function openChatProfile(ui: NexusUi, target: AgentChatTarget): void {
  const snapshot = typeof ui.store?.getSnapshot === "function" ? ui.store.getSnapshot() : null;
  const member = selectAgentMember(snapshot, target);
  if (!member) return;
  openProfile(ui, member);
}

export function openChatAccount(ui: NexusUi, target: AgentChatTarget): void {
  const snapshot = typeof ui.store?.getSnapshot === "function" ? ui.store.getSnapshot() : null;
  const member = selectAgentMember(snapshot, target);
  const agentId = member?.agentId ?? target.agentId ?? undefined;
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

export function openChatBrief(
  ui: NexusUi,
  target: AgentChatTarget,
  fallback?: () => void,
): void {
  if (fallback) {
    fallback();
    return;
  }
  const snapshot = typeof ui.store?.getSnapshot === "function" ? ui.store.getSnapshot() : null;
  const member = selectAgentMember(snapshot, target);
  const gatewayUrl = snapshot?.status?.gatewayUrl ?? target.gatewayUrl;
  const agentId = member?.agentId ?? target.agentId;
  const sessionId = member?.sessionId ?? target.sessionId;
  const name = member?.name ?? target.name;
  if (!name || !gatewayUrl || !agentId || !sessionId) return;
  ui.openAgentBrief(name, {
    gatewayUrl,
    agentId,
    sessionId,
    ...(target.node ? { node: target.node } : {}),
  });
}

export function openChatInbox(owner: string): void {
  openLaneInbox(owner);
}

export function openChatShell(
  layout: LayoutPort | null,
  frameKey: string | null | undefined,
  target: AgentChatTarget,
): void {
  if (!layout || !frameKey || !target.gatewayUrl || !target.agentId || !target.sessionId) {
    return;
  }
  const shellKey = operatorSessionShellKey({
    kind: "linked",
    gatewayUrl: target.gatewayUrl,
    agentId: target.agentId,
    sessionId: target.sessionId,
    ...(target.node ? { node: target.node } : {}),
  });
  if (!shellKey) return;
  openChatOperatorShell(layout, frameKey, shellKey);
}
