// The Roles tab's seat into Nexus (T-646): set an agent's Lens job role,
// send the one role-switch note, read the skill library and the project's
// jobs. Role assignment is Lens metadata only (metadata.lens.jobRole); a
// role never touches permissions or Gateway auth roles.
import type {
  ProjectJobRow,
  RoleAgentDriver,
  RoleAgentRef,
  RoleSkillEntry,
} from "@/stores/roles";
import { bootLine, readProjectRoles } from "@/stores/roles";
import type { SessionSkillsResult } from "./composerCommands";
import { loopSchedule, type LoopsList } from "./loopsApi";
import type { NexusSnapshot } from "./store";

export type RoleDriverUi = {
  store: { getSnapshot(): NexusSnapshot };
  ctx: { backend: { invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> } };
  setAgentJobRole(agentRef: string, jobRole: string | null, expectedGatewayUrl?: string): Promise<void>;
  sendAgentDm(input: {
    agentId: string;
    name: string;
    message: string;
    idempotencyKey: string;
    gatewayUrl: string;
  }): Promise<unknown>;
};

function connectedGateway(snapshot: NexusSnapshot): string | null {
  return snapshot.status?.connected === true ? snapshot.status.gatewayUrl?.trim() || null : null;
}

function rosterName(snapshot: NexusSnapshot, agent: RoleAgentRef): string {
  return snapshot.members.find((member) => member.agentId === agent.agentId)?.name ?? agent.name;
}

export function createNexusRoleDriver(ui: RoleDriverUi): RoleAgentDriver {
  return {
    async setJobRole(agent, roleId) {
      const gateway = connectedGateway(ui.store.getSnapshot());
      await ui.setAgentJobRole(agent.agentId, roleId, gateway ?? undefined);
    },
    async sendNote(agent, message, idempotencyKey) {
      const snapshot = ui.store.getSnapshot();
      const gatewayUrl = connectedGateway(snapshot);
      if (!gatewayUrl) throw new Error("Nexus is not connected; nothing was sent.");
      const input = { agentId: agent.agentId, name: rosterName(snapshot, agent), message, idempotencyKey, gatewayUrl };
      // An unknown answer may have been sent; the same key makes one retry safe.
      for (let attempt = 0; attempt < 2; attempt += 1) {
        let raw: unknown;
        try {
          raw = await ui.sendAgentDm(input);
        } catch (error) {
          if (attempt === 1) throw error;
          continue;
        }
        const answer = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
        if (answer.status === "accepted") return;
        if (answer.status === "refused") {
          throw new Error(typeof answer.reason === "string" && answer.reason ? answer.reason : "Nexus did not send the note.");
        }
      }
      throw new Error("Nexus did not confirm the note.");
    },
    async listSkills(): Promise<readonly RoleSkillEntry[]> {
      const result = await ui.ctx.backend.invoke<SessionSkillsResult>("session_skills", { harness: "claude" });
      const seen = new Set<string>();
      const out: RoleSkillEntry[] = [];
      for (const skill of Array.isArray(result?.skills) ? result.skills : []) {
        if (!skill?.name || seen.has(skill.name)) continue;
        seen.add(skill.name);
        out.push({ name: skill.name, description: skill.description ?? "" });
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
        when: loop.kind === "watcher" ? loop.command : loopSchedule(loop.schedule),
        summary: "",
        target: loop.target,
      }));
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
