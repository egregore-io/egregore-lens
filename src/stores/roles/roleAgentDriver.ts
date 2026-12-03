import { useSyncExternalStore } from "react";
import { readProjectRoles, recordRoleChange, type RoleChange, type RoleJobKind } from "./projectRoles";
import { planRoleSwitch, type RoleSwitchPlan } from "./roleLoads";

/**
 * One agent, pinned at admission: its stable id, its name, and the Gateway
 * its project link was made on. Every call of a role switch (the role write,
 * the note, a compensation) uses this same captured identity; nothing
 * re-resolves "the current Gateway".
 */
export type RoleAgentRef = Readonly<{ agentId: string; name: string; gatewayUrl: string }>;

/** A note's delivery, read once: "accepted" (Nexus gave a receipt),
 *  "refused" (nothing was sent), "unknown" (it may have been sent). */
export type RoleNoteOutcome =
  | Readonly<{ status: "accepted" }>
  | Readonly<{ status: "refused" | "unknown"; reason: string }>;

/** Thrown by a fenced role write when the stored role is no longer the one
 *  the write was decided against. Nothing was written. */
export class RoleChangedElsewhereError extends Error {}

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
 * (`metadata.role`, a neutral key the Gateway's MCP ACL reads; null clears);
 * nothing here touches permissions or Gateway
 * auth roles.
 */
export type RoleAgentDriver = Readonly<{
  /**
   * Writes the agent's Lens job role on `agent.gatewayUrl` only, and only if
   * the stored value is still `fence.expected` (else RoleChangedElsewhereError,
   * nothing written).
   */
  setJobRole(agent: RoleAgentRef, roleId: string | null, fence: Readonly<{ expected: string | null }>): Promise<void>;
  /** One message to the agent on `agent.gatewayUrl`. The runtime delivers it
   *  now when the agent is idle, after its current turn when it is working.
   *  Never throws for a delivery answer: the outcome says what happened. */
  sendNote(agent: RoleAgentRef, message: string, idempotencyKey: string): Promise<RoleNoteOutcome>;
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

export type RoleSwitchResult = Readonly<{
  change: RoleChange;
  plan: RoleSwitchPlan;
  /** "accepted", or "unknown" when the role changed but Nexus could not
   *  confirm the note: it may have arrived. */
  note: "accepted" | "unknown";
  /** Plain words for the operator when the note is unconfirmed. */
  warning: string | null;
}>;

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Switches one agent's role in one project. The agent identity and Gateway
 * are captured once by the caller (`agent`) and used for every call. The
 * role write is fenced on the value the operator saw (`fromRaw`). Then
 * exactly one note is sent:
 * - accepted: the change is recorded;
 * - refused (nothing was sent): the role is put back, fenced on the value
 *   just written, so a later change by someone else is never overwritten;
 * - unknown (it may have been sent): nothing is undone; the change is
 *   recorded as unconfirmed and the operator is told.
 */
export async function switchAgentRole(input: {
  projectId: string;
  agent: RoleAgentRef;
  /** The raw stored value the operator saw: the fence for the write and the
   *  value a compensation restores. */
  fromRaw: string | null;
  from: RoleSide;
  to: RoleSide;
  by: string;
  ownJobs?: readonly string[];
  driver: RoleAgentDriver;
  now?: () => number;
}): Promise<RoleSwitchResult> {
  const { projectId, driver } = input;
  const agent: RoleAgentRef = Object.freeze({ ...input.agent });
  if (!agent.gatewayUrl) throw new Error(`${agent.name} has no Gateway on its project link; nothing was changed.`);
  const state = readProjectRoles(projectId);
  const plan = planRoleSwitch({
    state,
    fromRoleId: input.from?.id ?? null,
    toRoleId: input.to?.id ?? null,
    toLabel: input.to?.label ?? null,
    ownJobs: input.ownJobs,
  });
  const written = input.to?.id ?? null;
  const at = (input.now ?? Date.now)();
  await driver.setJobRole(agent, written, { expected: input.fromRaw });
  let outcome: RoleNoteOutcome;
  try {
    outcome = await driver.sendNote(agent, plan.note, `lens-role-switch:${projectId}:${agent.agentId}:${at}`);
  } catch (error) {
    // A throw is not a refusal: the note may have gone.
    outcome = { status: "unknown", reason: message(error) };
  }
  if (outcome.status === "refused") {
    try {
      await driver.setJobRole(agent, input.fromRaw, { expected: written });
    } catch (error) {
      throw new Error(
        error instanceof RoleChangedElsewhereError
          ? `The note was refused (${outcome.reason}). ${agent.name}'s role was changed again meanwhile, so it was left as it is now.`
          : `The note was refused (${outcome.reason}) and the old role could not be put back: ${message(error)}`,
      );
    }
    throw new Error(`The note was refused, so ${agent.name} keeps its old role. ${outcome.reason}`);
  }
  const unknown = outcome.status === "unknown";
  const change = recordRoleChange(projectId, {
    agentId: agent.agentId,
    agentName: agent.name,
    fromRoleId: input.from?.id ?? null,
    fromLabel: input.from?.label ?? "No role",
    toRoleId: written,
    toLabel: input.to?.label ?? "No role",
    at,
    by: input.by,
    note: plan.note,
    noteStatus: unknown ? "unknown" : "accepted",
  });
  return {
    change,
    plan,
    note: unknown ? "unknown" : "accepted",
    warning: unknown
      ? `${agent.name}'s role changed, but Nexus could not confirm the note (${outcome.status === "unknown" ? outcome.reason : ""}). It may have arrived; check ${agent.name}'s session before sending it again.`
      : null,
  };
}

export function resetRoleAgentDriverForTest(): void {
  current = null;
  for (const listener of [...listeners]) listener();
}
