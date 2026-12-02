import { useSyncExternalStore } from "react";
import { readProjectRoles, recordRoleChange, type RoleChange, type RoleJobKind } from "./projectRoles";
import { planRoleSwitch, type RoleSwitchPlan } from "./roleLoads";

export type RoleAgentRef = Readonly<{ agentId: string; name: string }>;

export type RoleSkillEntry = Readonly<{ name: string; description: string }>;

/** A job the agent runtime already runs in this project. */
export type ProjectJobRow = Readonly<{
  name: string;
  kind: RoleJobKind;
  when: string;
  summary: string;
  /** The agent it runs for, by name; null when it has none. */
  target: string | null;
}>;

/**
 * The seat an agent runtime (the Lens Nexus plugin) fills so the Roles tab
 * can act on its agents. Role assignment is Lens metadata only
 * (`metadata.lens.jobRole`); nothing here touches permissions or Gateway
 * auth roles.
 */
export type RoleAgentDriver = Readonly<{
  setJobRole(agent: RoleAgentRef, roleId: string | null): Promise<void>;
  /** One message to the agent. The runtime delivers it now when the agent
   *  is idle, after its current turn when it is working. */
  sendNote(agent: RoleAgentRef, message: string, idempotencyKey: string): Promise<void>;
  /** The skills available on this machine, for the Add skill picker. */
  listSkills?(): Promise<readonly RoleSkillEntry[]>;
  /** This project's jobs as the runtime knows them. */
  listProjectJobs?(projectId: string, agentNames: readonly string[]): Promise<readonly ProjectJobRow[]>;
}>;

const listeners = new Set<() => void>();
let current: RoleAgentDriver | null = null;

export function registerRoleAgentDriver(driver: RoleAgentDriver): () => void {
  current = driver;
  for (const listener of [...listeners]) listener();
  return () => {
    if (current !== driver) return;
    current = null;
    for (const listener of [...listeners]) listener();
  };
}

export function readRoleAgentDriver(): RoleAgentDriver | null {
  return current;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useRoleAgentDriver(): RoleAgentDriver | null {
  return useSyncExternalStore(subscribe, readRoleAgentDriver, () => null);
}

export type RoleSide = Readonly<{ id: string; label: string }> | null;

export type RoleSwitchResult = Readonly<{ change: RoleChange; plan: RoleSwitchPlan }>;

/**
 * Switches one agent's role in one project. The role and the note go
 * together: the role is set, then exactly one note is sent; if the note
 * cannot be sent the previous role is put back, so the agent is never left
 * between two roles. The project records who changed what and when.
 */
export async function switchAgentRole(input: {
  projectId: string;
  agent: RoleAgentRef;
  /** The raw stored value, restored as-is if the note fails. */
  fromRaw: string | null;
  from: RoleSide;
  to: RoleSide;
  by: string;
  ownJobs?: readonly string[];
  driver: RoleAgentDriver;
  now?: () => number;
}): Promise<RoleSwitchResult> {
  const { projectId, agent, driver } = input;
  const state = readProjectRoles(projectId);
  const plan = planRoleSwitch({
    state,
    fromRoleId: input.from?.id ?? null,
    toRoleId: input.to?.id ?? null,
    toLabel: input.to?.label ?? null,
    ownJobs: input.ownJobs,
  });
  const at = (input.now ?? Date.now)();
  await driver.setJobRole(agent, input.to?.id ?? null);
  try {
    await driver.sendNote(agent, plan.note, `lens-role-switch:${projectId}:${agent.agentId}:${at}`);
  } catch (error) {
    let restored = true;
    try {
      await driver.setJobRole(agent, input.fromRaw);
    } catch {
      restored = false;
    }
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      restored
        ? `The note could not be sent, so ${agent.name} keeps its old role. ${reason}`
        : `The note could not be sent and the old role could not be put back. ${reason}`,
    );
  }
  const change = recordRoleChange(projectId, {
    agentId: agent.agentId,
    agentName: agent.name,
    fromRoleId: input.from?.id ?? null,
    fromLabel: input.from?.label ?? "No role",
    toRoleId: input.to?.id ?? null,
    toLabel: input.to?.label ?? "No role",
    at,
    by: input.by,
    note: plan.note,
  });
  return { change, plan };
}

export function resetRoleAgentDriverForTest(): void {
  current = null;
  for (const listener of [...listeners]) listener();
}
