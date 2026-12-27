/**
 * Commands for the Obsidian Deco Agent Page — strictly separate from
 * serializable facts.
 */

import { requestExplorerFileOpen } from "@/stores/workbench/explorer";
import { FILES_SURFACE_ID } from "@/ui/features/files/filesSurface";
import { requestPaneActivation } from "@/ui/workbench/routing";
import { attachAgentAccountCommand } from "./agentAccountStore";
import { getAgentGrantsStore, makeAgentSessionStamp } from "./agentGrantsStore";
import { saveAgentRamSettingsCommand } from "./agentRamStore";
import type { EndedAgentSession } from "./agentSessionsHistoryStore";
import { openEarlierSession } from "./components/profile/EarlierSession";
import type { RoleAgentDriver } from "@/stores/roles";
import type { HookRequestAnswer, LaneHookRequest } from "./hookRequestTypes";
import { isRemoteMember, remoteNodeOf, type NexusMember } from "./model";
import type { NexusUi } from "./runtime";

export { attachAgentAccountCommand, saveAgentRamSettingsCommand };

export function openAgentsDirectoryFromAgentPage(ui: NexusUi): void {
  ui.ctx.nav.openSurface("nexus-agents", {}, { title: "Agents" });
}

export function openChatFromAgentPage(ui: NexusUi, member: NexusMember): void {
  const node = remoteNodeOf(member);
  const openMode =
    !isRemoteMember(member) || ui.isOwnerRemoteNode?.(node) ? "session" : "dm";
  ui.openConversation(
    openMode,
    member.name,
    member.agentId && member.sessionId
      ? {
          agentId: member.agentId,
          sessionId: member.sessionId,
          ...(node ? { node } : {}),
        }
      : undefined,
  );
}

export function openTerminalFromAgentPage(
  ui: NexusUi,
  member: NexusMember,
): void {
  const node = remoteNodeOf(member);
  ui.openConversation(
    "session",
    member.name,
    member.agentId && member.sessionId
      ? ({
          agentId: member.agentId,
          sessionId: member.sessionId,
          ...(node ? { node } : {}),
          openTerminal: true,
        } as Parameters<NexusUi["openConversation"]>[2])
      : undefined,
  );
}

export function openHarnessFromAgentPage(ui: NexusUi, harness: string): void {
  ui.ctx.nav.openSurface(
    "nexus",
    { view: "harness-status", harness },
    { title: "Nexus" },
  );
}

export function openProviderManagementFromAgentPage(
  ui: NexusUi,
  agentId: string | null,
): void {
  ui.ctx.nav.openSurface(
    "nexus",
    { view: "manager", section: "accounts", ...(agentId ? { agentId } : {}) },
    { title: "Nexus" },
  );
}

export function openMcpAccessFromAgentPage(
  ui: NexusUi,
  agentId: string,
  tab: "global" | "by-agent" | "history",
  gatewayUrl?: string | null,
): void {
  ui.ctx.nav.openSurface(
    "nexus",
    {
      view: "mcp-access",
      agentId,
      tab,
      ...(gatewayUrl ? { gatewayUrl } : {}),
    },
    { title: "Nexus" },
  );
}

export function openFileFromAgentPage(filePath: string): void {
  requestPaneActivation(FILES_SURFACE_ID);
  requestExplorerFileOpen(filePath);
}

export function openEarlierSessionFromAgentPage(
  ui: NexusUi,
  gatewayUrl: string | null | undefined,
  member: NexusMember,
  session: EndedAgentSession,
): void {
  openEarlierSession(ui, gatewayUrl, member, session);
}

/** Answers one permission request, for this one time only. Never picks reject_always; questions stay in the chat. */
export async function replyToPermissionFromAgentPage(
  ui: NexusUi,
  request: LaneHookRequest,
  decision: "allow" | "deny",
): Promise<void> {
  if (!ui.hookRequests?.reply || request.method !== "session/request_permission") {
    return;
  }
  const option = request.options.find(
    ({ kind }) => kind === (decision === "allow" ? "allow_once" : "reject_once"),
  );
  if (!option && decision === "allow") return;
  const answer: HookRequestAnswer = {
    outcome: option
      ? { outcome: "selected", optionId: option.optionId }
      : { outcome: "cancelled" },
  };
  await ui.hookRequests.reply(request, answer);
}

export type InitialPromptSaveResult =
  | Readonly<{ kind: "saved" }>
  | Readonly<{ kind: "conflict"; latest: string }>;

export async function saveInitialPromptFromAgentPage(
  ui: NexusUi,
  driver: RoleAgentDriver | null,
  input: Readonly<{
    agentId: string;
    harness: string;
    cwd: string | null;
    gatewayUrl: string | null;
    instructions: string;
    expectedInstructions: string;
    force?: boolean;
    sessionId: string | null;
    startedAt: number | null;
  }>,
): Promise<InitialPromptSaveResult> {
  const trimmed = input.instructions.trim();
  const expected = input.expectedInstructions.trim();
  const store = getAgentGrantsStore(ui, driver);

  if (!input.force) {
    let latest: string | null = null;
    if (typeof driver?.readAgentConfig === "function") {
      const fresh = await driver.readAgentConfig({
        agentId: input.agentId,
        harness: input.harness,
        cwd: input.cwd,
        expectedGatewayUrl: input.gatewayUrl,
      });
      latest = (
        fresh.scopes?.[`agent:${input.agentId}`]?.instructions ?? ""
      ).trim();
    } else {
      const cached = store.getSnapshot(input.agentId);
      if (cached.config) {
        latest = (
          cached.config.scopes?.[`agent:${input.agentId}`]?.instructions ?? ""
        ).trim();
      }
    }
    if (latest !== null && latest !== expected && latest !== trimmed) {
      return { kind: "conflict", latest };
    }
  }

  await store.writeSkillScope(
    input.agentId,
    {
      scope: `agent:${input.agentId}`,
      ...(trimmed ? { instructions: trimmed } : { clearInstructions: true }),
    },
    makeAgentSessionStamp(input.sessionId, input.startedAt),
  );
  return { kind: "saved" };
}
