// The Roles tab's seat into Nexus: set an agent's Lens job role,
// send the one role-switch note, read the skill library and the project's
// jobs. Role assignment is agent metadata only (metadata.role, the neutral key
// the Gateway's MCP ACL reads; Lens writes it, null clears); a
// role never touches permissions or Gateway auth roles.
import type {
  ProjectJobRow,
  RoleAgentAccessSummaryResult,
  RoleAgentConfigLibraryResult,
  RoleAgentConfigReadResult,
  RoleAgentDriver,
  RoleAgentRef,
  RoleAgentToolRequirementsResult,
  RoleMcpGrantEffectiveResult,
  RoleNoteOutcome,
  RoleSkillEntry,
} from "@/stores/roles";
import { RoleChangedElsewhereError, bootLine, readProjectRoles } from "@/stores/roles";
import {
  generateMcpGrantCallId,
  type BridgeMcpGrantsClient,
  type BridgeMcpGrantsTargetScope,
} from "./bridgeMcpGrants";
import type { SessionSkillsResult } from "./composerCommands";
import { loopSchedule, type LoopsList } from "./loopsApi";
import { subscribeMcpHubChanged } from "./mcpGrantsApi";
import type { NexusAgentAvatarMetadata } from "./model";
import type { NexusSnapshot } from "./store";

export type RoleDriverUi = {
  store: { getSnapshot(): NexusSnapshot; refresh(): Promise<unknown> };
  ctx: { backend: { invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> } };
  bridgeMcpGrants?: BridgeMcpGrantsClient;
  isLocalBridgeMcpGrantsReadReady?(scope?: BridgeMcpGrantsTargetScope): boolean;
  isLocalBridgeMcpGrantsWriteReady?(scope?: BridgeMcpGrantsTargetScope): boolean;
  shouldBlockGatewayMcpGrantsFallback?(scope?: BridgeMcpGrantsTargetScope): boolean;
  setAgentJobRole(agentRef: string, jobRole: string | null, expectedGatewayUrl?: string): Promise<void>;
  sendAgentDm(input: {
    agentId: string;
    name: string;
    message: string;
    idempotencyKey: string;
    gatewayUrl: string;
  }): Promise<unknown>;
  listLocalSkills?: (harness?: string, cwd?: string | null) => Promise<SessionSkillsResult>;
  readAgentAccessSummary?: (args: {
    agentId: string;
    harness?: string | null;
    cwd?: string | null;
    project?: string | null;
    expectedGatewayUrl?: string | null;
  }) => Promise<RoleAgentAccessSummaryResult>;
  setAgentAvatarOverSdk?: (args: {
    agentRef: string;
    avatar: NexusAgentAvatarMetadata | null;
    expectedGatewayUrl?: string | null;
  }) => Promise<unknown>;
};

function connectedGateway(snapshot: NexusSnapshot): string | null {
  return snapshot.status?.connected === true ? snapshot.status.gatewayUrl?.trim() || null : null;
}

/** The roster row of exactly this agent on exactly its captured Gateway, or
 *  a refusal: a call is never redirected to whatever Gateway is current. */
type PinnedMember = NexusSnapshot["members"][number];

function pinned(snapshot: NexusSnapshot, agent: RoleAgentRef): { refused: string } | { member: PinnedMember } {
  if (!agent.gatewayUrl || connectedGateway(snapshot) !== agent.gatewayUrl) {
    return { refused: `${agent.name} is linked on another Gateway than the one Nexus is connected to; nothing was changed.` };
  }
  const member = snapshot.members.find((row) => row.agentId === agent.agentId);
  if (!member) return { refused: `${agent.name} is not on this Gateway's roster; nothing was changed.` };
  return { member };
}

const NOTE_LOST = "Nexus did not confirm the note";

export function createNexusRoleDriver(ui: RoleDriverUi): RoleAgentDriver {
  return {
    async setJobRole(agent, roleId, fence) {
      // Fence: verify the agent is still pinned to its exact Gateway.
      await ui.store.refresh();
      const found = pinned(ui.store.getSnapshot(), agent);
      if ("refused" in found) throw new Error(found.refused);
      const projectId = fence.projectId?.trim();
      if (projectId) {
        // Persist per-project `(projectId, agentId)` role assignment without mutating
        // global fleet `metadata.role`, other projects, or Gateway authorization.
        try {
          await ui.ctx.backend.invoke("agent_config_set_project_member", {
            projectId,
            agentId: agent.agentId,
            roleId,
            ...(fence.expectedMemberPresent !== undefined
              ? { expectedMemberPresent: fence.expectedMemberPresent }
              : {}),
            ...(fence.expectedMemberPresent === true
              ? { expectedRoleId: fence.expected?.trim() || null }
              : {}),
          });
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          if (/changed elsewhere/i.test(msg)) {
            throw new RoleChangedElsewhereError(msg);
          }
          throw error;
        }
        return;
      }
      // Legacy non-project fallback: re-read roster and write only if global jobRole matches.
      const stored = found.member.jobRole?.trim() || null;
      if (stored !== (fence.expected?.trim() || null)) {
        throw new RoleChangedElsewhereError(
          `${agent.name}'s role was changed elsewhere since this page read it; nothing was written.`,
        );
      }
      await ui.setAgentJobRole(agent.agentId, roleId, agent.gatewayUrl);
    },
    async sendNote(agent, message, idempotencyKey): Promise<RoleNoteOutcome> {
      const found = pinned(ui.store.getSnapshot(), agent);
      if ("refused" in found) return { status: "refused", reason: found.refused };
      const input = { agentId: agent.agentId, name: found.member.name, message, idempotencyKey, gatewayUrl: agent.gatewayUrl };
      // An unknown answer may have been sent; the same key makes one retry
      // safe. Uncertainty is sticky: once any attempt may have been sent,
      // only an accepted receipt settles it. A refusal is authoritative only
      // for the first attempt; a refused retry proves nothing about the
      // attempt before it, so the outcome stays unknown (never undone).
      let last = NOTE_LOST;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const uncertain = attempt > 0;
        let raw: unknown;
        try {
          raw = await ui.sendAgentDm(input);
        } catch (error) {
          last = error instanceof Error ? error.message : String(error);
          continue;
        }
        const answer = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
        const reason = typeof answer.reason === "string" && answer.reason.trim() ? answer.reason : null;
        if (answer.status === "accepted") return { status: "accepted" };
        if (answer.status === "refused") {
          if (!uncertain) return { status: "refused", reason: reason ?? "Nexus did not send the note" };
          return { status: "unknown", reason: `${last}; the retry was refused (${reason ?? "no reason"}), so the first attempt may still have arrived` };
        }
        last = reason ?? NOTE_LOST;
      }
      return { status: "unknown", reason: last };
    },
    async listSkills(): Promise<readonly RoleSkillEntry[]> {
      const result =
        typeof ui.listLocalSkills === "function"
          ? await ui.listLocalSkills("claude")
          : await ui.ctx.backend.invoke<SessionSkillsResult>("session_skills", { harness: "claude" });
      const seen = new Set<string>();
      const out: RoleSkillEntry[] = [];
      for (const skill of Array.isArray(result?.skills) ? result.skills : []) {
        if (!skill?.name || seen.has(skill.name)) continue;
        seen.add(skill.name);
        out.push({
          name: skill.name,
          description: skill.description ?? "",
          ...(skill.source !== undefined ? { source: skill.source } : {}),
          ...(Array.isArray(skill.allowedTools) && skill.allowedTools.length > 0
            ? { allowedTools: skill.allowedTools }
            : {}),
          ...(Array.isArray(skill.requiredMcpServers) && skill.requiredMcpServers.length > 0
            ? { requiredMcpServers: skill.requiredMcpServers }
            : {}),
        });
      }
      return out.sort((a, b) => a.name.localeCompare(b.name));
    },
    async listProjectJobs(projectId, agentNames): Promise<readonly ProjectJobRow[]> {
      const gatewayUrl = connectedGateway(ui.store.getSnapshot());
      const list = await ui.ctx.backend.invoke<LoopsList>("loops_list", {
        project: projectId,
        targets: [...agentNames],
        ...(gatewayUrl ? { gatewayUrl } : {}),
      });
      return (Array.isArray(list?.loops) ? list.loops : []).map((loop) => ({
        name: loop.name,
        kind: loop.kind === "watcher" ? "notice" : "routine",
        when: loop.kind === "watcher" ? "Continuous watcher" : loopSchedule(loop.schedule),
        summary: "",
        target: loop.target,
      }));
    },
    async readAgentConfig(args): Promise<RoleAgentConfigReadResult> {
      return ui.ctx.backend.invoke<RoleAgentConfigReadResult>("agent_config_read", {
        harness: args.harness ?? "claude",
        ...(args.project ? { project: args.project } : {}),
        ...(args.role ? { role: args.role } : {}),
        ...(args.agentId ? { agentId: args.agentId } : {}),
        ...(args.cwd ? { cwd: args.cwd } : {}),
        ...(args.expectedGatewayUrl ? { expectedGatewayUrl: args.expectedGatewayUrl } : {}),
      });
    },
    async readAgentConfigLibrary(args = {}): Promise<RoleAgentConfigLibraryResult> {
      return ui.ctx.backend.invoke<RoleAgentConfigLibraryResult>("agent_config_library", {
        harness: args.harness ?? "claude",
        ...(args.cwd ? { cwd: args.cwd } : {}),
        ...(args.project ? { project: args.project } : {}),
        ...(args.agentId ? { agentId: args.agentId } : {}),
        ...(args.expectedGatewayUrl ? { expectedGatewayUrl: args.expectedGatewayUrl } : {}),
      });
    },
    async readAgentAccessSummary(args): Promise<RoleAgentAccessSummaryResult> {
      if (typeof ui.readAgentAccessSummary === "function") {
        return ui.readAgentAccessSummary(args);
      }
      return ui.ctx.backend.invoke<RoleAgentAccessSummaryResult>("agent_access_summary", {
        agentId: args.agentId,
        ...(args.harness ? { harness: args.harness } : {}),
        ...(args.cwd ? { cwd: args.cwd } : {}),
        ...(args.project ? { project: args.project } : {}),
        ...(args.expectedGatewayUrl ? { expectedGatewayUrl: args.expectedGatewayUrl } : {}),
      });
    },
    async setAgentConfigScope(args): Promise<unknown> {
      // Hub grants are owned exclusively by Nexus MCP Hub (`nexus.mcp_grants_*`)
      // and must never be written to agentConfig scopes.
      return ui.ctx.backend.invoke("agent_config_set_scope", {
        scope: args.scope,
        ...(args.mcpServers !== undefined ? { mcpServers: args.mcpServers } : {}),
        ...(args.skills !== undefined ? { skills: args.skills } : {}),
        ...(args.instructions !== undefined ? { instructions: args.instructions } : {}),
        ...(args.clearInstructions ? { clearInstructions: true } : {}),
        ...(args.instructionsAuthor !== undefined
          ? { instructionsAuthor: args.instructionsAuthor }
          : {}),
        ...(args.expectedInstructionsVersion !== undefined
          ? { expectedInstructionsVersion: args.expectedInstructionsVersion }
          : {}),
        ...(args.reset ? { reset: true } : {}),
      });
    },
    async readMcpGrantsEffective(agentId, opts): Promise<RoleMcpGrantEffectiveResult> {
      if (ui.bridgeMcpGrants && ui.isLocalBridgeMcpGrantsReadReady?.(opts?.expectedGatewayUrl)) {
        return (await ui.bridgeMcpGrants.effective(agentId, opts?.expectedGatewayUrl)) as unknown as RoleMcpGrantEffectiveResult;
      }
      if (ui.shouldBlockGatewayMcpGrantsFallback?.(opts?.expectedGatewayUrl)) {
        throw new Error("Local Nexus MCP access is unavailable while switching sources.");
      }
      return ui.ctx.backend.invoke<RoleMcpGrantEffectiveResult>("mcp_grants_effective", {
        agent: agentId,
        ...(opts?.expectedGatewayUrl?.trim()
          ? { expectedGatewayUrl: opts.expectedGatewayUrl.trim() }
          : {}),
      });
    },
    async grantMcpAccess(args): Promise<unknown> {
      if (ui.bridgeMcpGrants && ui.isLocalBridgeMcpGrantsWriteReady?.(args.expectedGatewayUrl)) {
        return ui.bridgeMcpGrants.grant(
          generateMcpGrantCallId("mcp-grant"),
          {
            agent: args.agent,
            target: args.target,
            note: args.note,
            expectedRevision: args.expectedRevision,
          },
          args.expectedGatewayUrl,
        );
      }
      if (ui.shouldBlockGatewayMcpGrantsFallback?.(args.expectedGatewayUrl)) {
        throw new Error("Enable bridge sending to change MCP access without the Gateway.");
      }
      return ui.ctx.backend.invoke("mcp_grants_grant", {
        agent: args.agent,
        target: args.target,
        ...(args.note?.trim() ? { note: args.note.trim() } : {}),
        ...(args.expectedRevision !== undefined ? { expectedRevision: args.expectedRevision } : {}),
        ...(args.expectedGatewayUrl?.trim()
          ? { expectedGatewayUrl: args.expectedGatewayUrl.trim() }
          : {}),
      });
    },
    async revokeMcpAccess(args): Promise<unknown> {
      if (ui.bridgeMcpGrants && ui.isLocalBridgeMcpGrantsWriteReady?.(args.expectedGatewayUrl)) {
        return ui.bridgeMcpGrants.revoke(
          generateMcpGrantCallId("mcp-revoke"),
          {
            agent: args.agent,
            target: args.target,
            note: args.note,
            expectedRevision: args.expectedRevision,
          },
          args.expectedGatewayUrl,
        );
      }
      if (ui.shouldBlockGatewayMcpGrantsFallback?.(args.expectedGatewayUrl)) {
        throw new Error("Enable bridge sending to change MCP access without the Gateway.");
      }
      return ui.ctx.backend.invoke("mcp_grants_revoke", {
        agent: args.agent,
        target: args.target,
        ...(args.note?.trim() ? { note: args.note.trim() } : {}),
        ...(args.expectedRevision !== undefined ? { expectedRevision: args.expectedRevision } : {}),
        ...(args.expectedGatewayUrl?.trim()
          ? { expectedGatewayUrl: args.expectedGatewayUrl.trim() }
          : {}),
      });
    },
    async resetMcpAccess(args): Promise<unknown> {
      if (ui.bridgeMcpGrants && ui.isLocalBridgeMcpGrantsWriteReady?.(args.expectedGatewayUrl)) {
        return ui.bridgeMcpGrants.reset(
          generateMcpGrantCallId("mcp-reset"),
          {
            agent: args.agent,
            target: args.target,
            expectedRevision: args.expectedRevision,
          },
          args.expectedGatewayUrl,
        );
      }
      if (ui.shouldBlockGatewayMcpGrantsFallback?.(args.expectedGatewayUrl)) {
        throw new Error("Enable bridge sending to change MCP access without the Gateway.");
      }
      return ui.ctx.backend.invoke("mcp_grants_reset", {
        agent: args.agent,
        ...(args.target?.trim() ? { target: args.target.trim() } : {}),
        ...(args.expectedRevision !== undefined ? { expectedRevision: args.expectedRevision } : {}),
        ...(args.expectedGatewayUrl?.trim()
          ? { expectedGatewayUrl: args.expectedGatewayUrl.trim() }
          : {}),
      });
    },
    async readAgentToolRequirements(args): Promise<RoleAgentToolRequirementsResult> {
      return ui.ctx.backend.invoke<RoleAgentToolRequirementsResult>("agent_tool_requirements", {
        agentId: args.agentId,
        ...(args.projectId?.trim() ? { projectId: args.projectId.trim() } : {}),
        ...(args.harness?.trim() ? { harness: args.harness.trim() } : {}),
        ...(args.cwd?.trim() ? { cwd: args.cwd.trim() } : {}),
        ...(args.role?.trim() ? { role: args.role.trim() } : {}),
        ...(args.expectedGatewayUrl?.trim()
          ? { expectedGatewayUrl: args.expectedGatewayUrl.trim() }
          : {}),
      });
    },
    subscribeMcpHubChanged(listener): () => void {
      return subscribeMcpHubChanged(() => listener());
    },
    async setProjectMember(args): Promise<unknown> {
      try {
        return await ui.ctx.backend.invoke("agent_config_set_project_member", {
          projectId: args.projectId,
          agentId: args.agentId,
          ...(args.roleId !== undefined ? { roleId: args.roleId } : {}),
          ...(args.setDefaultProject ? { setDefaultProject: true } : {}),
          ...(args.expectedMemberPresent !== undefined
            ? { expectedMemberPresent: args.expectedMemberPresent }
            : {}),
          ...(args.expectedRoleId !== undefined ? { expectedRoleId: args.expectedRoleId } : {}),
          ...(args.remove ? { remove: true } : {}),
          ...(args.clearOverrides ? { clearOverrides: true } : {}),
        });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        if (/changed elsewhere/i.test(msg)) {
          throw new RoleChangedElsewhereError(msg);
        }
        throw error;
      }
    },
    supportsAgentAvatar(gatewayUrl?: string | null): boolean {
      const st = ui.store.getSnapshot().status;
      if (!st || st.connected !== true || st.agentAvatarAvailable !== true) return false;
      const target = gatewayUrl?.trim().replace(/\/+$/, "");
      if (target && st.gatewayUrl?.trim().replace(/\/+$/, "") !== target) return false;
      return true;
    },
    async setAgentAvatar(agent, avatar): Promise<unknown> {
      const found = pinned(ui.store.getSnapshot(), agent);
      if ("refused" in found) throw new Error(found.refused);
      if (typeof ui.setAgentAvatarOverSdk === "function") {
        return ui.setAgentAvatarOverSdk({
          agentRef: agent.agentId,
          avatar,
          expectedGatewayUrl: agent.gatewayUrl,
        });
      }
      const res = await ui.ctx.backend.invoke("set_agent_avatar", {
        agentRef: agent.agentId,
        avatar,
        expectedGatewayUrl: agent.gatewayUrl,
      });
      await ui.store.refresh();
      return res;
    },
  };
}

/**
 * The one line an agent is sent at launch (R-012): its project's base skill,
 * the project's always-preloaded skills and, with a role, the role's skills.
 * Names only: no prompt text and no skill bodies.
 */
export function launchBootLine(projectId: string | null | undefined, jobRoleId?: string | null): string {
  const project = projectId?.trim();
  return bootLine(readProjectRoles(project || ""), project ? jobRoleId?.trim() || null : null);
}

/**
 * The launch's one first prompt: the boot line, then (after a blank line) the
 * operator's own prompt when one was typed. Both ride the exact launch, so
 * the prompt can never reach another agent or be lost after a successful
 * launch.
 */
export function launchFirstPrompt(bootLineText: string, operatorPrompt: string | null | undefined): string {
  return [bootLineText.trim(), operatorPrompt?.trim()].filter(Boolean).join("\n\n");
}
