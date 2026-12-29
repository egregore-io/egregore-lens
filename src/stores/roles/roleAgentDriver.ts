import { useSyncExternalStore } from "react";
import {
  clearProjectMemberRoleEntry,
  readProjectRoles,
  recordRoleChange,
  resolveEffectiveProjectMemberRole,
  setProjectMemberRole,
  type ProjectRolesState,
  type RoleChange,
  type RoleJobKind,
} from "./projectRoles";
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

export type RoleSkillEntry = Readonly<{
  name: string;
  description: string;
  /** Where the skill lives on disk: project, user or plugin (session_skills). */
  source?: string;
  allowedTools?: readonly string[];
  requiredMcpServers?: readonly string[];
}>;

export type RoleSkillWarningAction = Readonly<{
  scope: string;
  field: "hubGrants" | "mcpServers";
  target: string;
  value: "allow" | Readonly<{ enabled: true }>;
}>;

export type RoleSkillWarning = Readonly<{
  skill: string;
  server: string;
  kind: "hub_provider" | "custom_mcp" | "unknown";
  reason: "denied_by_hub_grant" | "disabled_in_scope" | "not_enabled" | "not_configured";
  action: RoleSkillWarningAction | null;
}>;

/** The one scope write a skill warning's Turn on makes for custom MCP servers.
 *  Hub grants are owned exclusively by Nexus MCP Hub (`mcp_grants_grant`), never
 *  written to agentConfig scopes. */
export function skillWarningWrite(action: RoleSkillWarningAction): RoleAgentConfigSetScopeInput | null {
  if (action.field === "hubGrants") return null;
  return { scope: action.scope, mcpServers: { [action.target]: { enabled: true } } };
}

export type RoleMcpGrantEffectiveTool = Readonly<{
  toolId: string;
  wireName: string;
  allowed: boolean;
  effect: "allow" | "deny";
  reason: string;
  matchedTarget?: string | null;
  isOverride: boolean;
  globalEnabled?: boolean;
  blockedBy?: string | null;
  canGrantForAgent?: boolean;
}>;

export type RoleMcpGrantEffectiveProvider = Readonly<{
  providerId: string;
  displayName: string;
  online: boolean;
  allowed: boolean;
  effect: "allow" | "deny";
  reason: string;
  matchedTarget?: string | null;
  isOverride: boolean;
  globalEnabled?: boolean;
  blockedBy?: string | null;
  canGrantForAgent?: boolean;
  tools: readonly RoleMcpGrantEffectiveTool[];
}>;

export type RoleMcpGrantEntry = Readonly<{
  agentId: string;
  agentName?: string | null;
  target: string;
  effect: "allow" | "deny";
  updatedAt: number;
  updatedBy: string;
  note?: string | null;
}>;

export type RoleMcpGrantEffectiveResult = Readonly<{
  revision: number;
  agentId: string;
  agentName?: string | null;
  origin: string;
  defaultPolicy: string;
  overrides: readonly RoleMcpGrantEntry[];
  providers: readonly RoleMcpGrantEffectiveProvider[];
}>;

export type RoleAgentToolRequirementSource = Readonly<{
  kind: "role" | "skill";
  id: string;
  label: string;
}>;

export type RoleAgentToolRequirement = Readonly<{
  target: string;
  providerId: string;
  toolId?: string | null;
  sources: readonly RoleAgentToolRequirementSource[];
}>;

export type RoleAgentToolRequirementsResult = Readonly<{
  agentId: string;
  requirements: readonly RoleAgentToolRequirement[];
}>;

export type RoleLibrarySkillEntry = Readonly<{
  name: string;
  description: string;
  source: "project" | "user" | "plugin" | "scope" | "role";
  argument?: string | null;
  locked: boolean;
  allowedTools: readonly string[];
  requiredMcpServers: readonly string[];
}>;

export type RoleLibraryHubToolEntry = Readonly<{
  name: string;
  description?: string;
}>;

export type RoleLibraryHubProviderEntry = Readonly<{
  id: string;
  label?: string;
  connected: boolean;
  locked: boolean;
  tools: readonly RoleLibraryHubToolEntry[];
}>;

export type RoleLibraryCustomMcpEntry = Readonly<{
  name: string;
  type: "stdio" | "http";
  summary: string;
  definedInScopes: readonly string[];
  locked: boolean;
  tools?: readonly RoleLibraryHubToolEntry[];
}>;

export type RoleAgentConfigLibraryResult = Readonly<{
  harness: string;
  skills: readonly RoleLibrarySkillEntry[];
  hubProviders: readonly RoleLibraryHubProviderEntry[];
  customMcpServers: readonly RoleLibraryCustomMcpEntry[];
}>;

export type RoleAgentConfigSetProjectMemberInput = Readonly<{
  projectId: string;
  agentId: string;
  roleId?: string | null;
  setDefaultProject?: boolean;
  expectedMemberPresent?: boolean;
  expectedRoleId?: string | null;
  remove?: boolean;
  clearOverrides?: boolean;
}>;

export type RoleAgentAccessFolder = Readonly<{
  path: string;
  label: string;
  mode: "r" | "rw";
  kind: "session_workdir" | "workspace" | "additional_dir";
  source: "nexus" | "runtime" | "agent_config" | "harness_default";
  locked: boolean;
  note?: string;
}>;

export type RoleAgentAccessPermissions = Readonly<{
  mode: string;
  modeLabel: string;
  sandboxMode?: string | null;
  approvalPolicy?: string | null;
  network: "unrestricted" | "sandboxed" | "unreported";
  networkNote?: string;
  autoApprove: boolean | null;
  source: "nexus_harness" | "agent_config" | "unreported";
  note?: string;
}>;

export type RoleAgentAccessBridgeHook = Readonly<{
  name: string;
  source: "nexus";
  locked: boolean;
}>;

export type RoleAgentAccessCapabilities = Readonly<{
  readOnlyFolders: boolean;
  customFolders: boolean;
  networkRules: boolean;
  permissionModeEdit: boolean;
  autoApproveToggle: boolean;
}>;

export type RoleAgentAvatarMetadata =
  | Readonly<{
      kind: "identicon";
      seed: string;
      palette?: string | null;
    }>
  | Readonly<{
      kind: "image";
      mime: "image/png" | "image/jpeg" | "image/webp";
      data: string;
    }>;

export type RoleAgentAccessSummaryResult = Readonly<{
  agentId: string;
  harness: string;
  readOnly: boolean;
  enforcedNotice: string;
  folders: readonly RoleAgentAccessFolder[];
  permissions: RoleAgentAccessPermissions;
  bridgeHooks: readonly RoleAgentAccessBridgeHook[];
  capabilities: RoleAgentAccessCapabilities;
}>;

/** A job the agent runtime already runs in this project. */
export type ProjectJobRow = Readonly<{
  name: string;
  kind: RoleJobKind;
  when: string;
  summary: string;
  /** The agent it runs for, by name; null when it has none. */
  target: string | null;
}>;

export type RoleAgentConfigScope = Readonly<{
  settings?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  mcpServers?: Readonly<Record<string, Readonly<{ enabled?: boolean; spec?: Readonly<Record<string, unknown>> }>>>;
  hubGrants?: Readonly<Record<string, "allow" | "deny">>;
  /** `from`: where Lens took the page from, an address or a few words. */
  skills?: Readonly<Record<string, Readonly<{ enabled?: boolean; content?: string; from?: string }>>>;
  instructions?: string;
}>;

export type RoleInstructionsSource = Readonly<{
  tier: string;
  path?: string;
  scope?: string;
  bytes: number;
  sha256: string;
}>;

export type RoleConfigSourceKind =
  | "shipped"
  | "defaults"
  | "role"
  | "project_role"
  | "group"
  | "agent"
  | "project"
  | "project_agent"
  | "unknown";

export type RoleConfigProvenanceState =
  | "inherited"
  | "agent_off"
  | "added_here"
  | "removed_here"
  | "disabled";

export type RoleConfigProjectDelta = Readonly<{
  added: Readonly<{
    skills: readonly string[];
    mcpServers: readonly string[];
    hubGrants: readonly string[];
    settings: readonly string[];
  }>;
  removed: Readonly<{
    skills: readonly string[];
    mcpServers: readonly string[];
    hubGrants: readonly string[];
    settings: readonly string[];
  }>;
  addedCount: number;
  removedCount: number;
}>;

export type RoleMemberInstructionsVersion = Readonly<{
  id: string;
  seq: number;
  at: number;
  by: string;
  size: number;
  body: string;
}>;

export type RoleMemberInstructionsMeta = Readonly<{
  versionId: string;
  seq: number;
  at: number;
  by: string;
  size: number;
  versionCount: number;
}>;

export type RoleMemberAccountSummary = Readonly<{
  id: string;
  label: string;
  harness: string;
  profileMode?: "host_default" | "isolated" | null;
  expectedHandle?: string | null;
  status?: string | null;
}>;

export type RoleAgentConfigReadResult = Readonly<{
  version: number;
  multiGroupMode: boolean;
  groups: Readonly<Record<string, Readonly<{ id: string; label: string }>>>;
  agentGroups: Readonly<Record<string, readonly string[]>>;
  agentRoles?: Readonly<Record<string, string>>;
  agentProjects?: Readonly<Record<string, string>>;
  projectMembers?: Readonly<
    Record<string, Readonly<Record<string, Readonly<{ roleId: string | null; joinedAt?: number | null }>>>>
  >;
  agentDefaultProject?: Readonly<Record<string, string>>;
  migrations?: Readonly<Record<string, unknown>>;
  scopes: Readonly<Record<string, RoleAgentConfigScope>>;
  effective: Readonly<{
    harness: string;
    cascade: readonly string[];
    roleId?: string | null;
    projectId?: string | null;
    memberSince?: number | null;
    memberAccount?: RoleMemberAccountSummary | null;
    hasMemberOverrides?: boolean;
    memberInstructions?: string | null;
    memberInstructionsMeta?: RoleMemberInstructionsMeta | null;
    memberInstructionsHistory?: readonly RoleMemberInstructionsVersion[];
    effectiveSkillNames?: readonly string[];
    launchConfig: Readonly<Record<string, unknown>> | null;
    roleBundle?: Readonly<{
      baseSkills: readonly string[];
      globalSkills: readonly string[];
      projectSkills: readonly string[];
      disabledSkills: readonly string[];
      effectiveSkills: readonly string[];
      jobs: readonly Readonly<{ name: string; run: "each" | "one" }>[];
    }>;
    roleDelivery?: Readonly<{
      harness: string;
      mode: string;
      instructions: Readonly<{
        support: "native" | "workaround" | "unsupported";
        mechanism: string;
        survivesCompaction: boolean;
        note?: string;
      }>;
      skills: Readonly<{
        support: "native" | "workaround" | "unsupported";
        mechanism: string;
        survivesCompaction: boolean;
        note?: string;
      }>;
      mcpTools: Readonly<{
        support: "native" | "workaround" | "unsupported";
        mechanism: string;
        survivesCompaction: boolean;
        note?: string;
      }>;
      builtinTools: Readonly<{
        support: "native" | "workaround" | "unsupported";
        mechanism: string;
        survivesCompaction: boolean;
        note?: string;
      }>;
      liveUpdateApplied: boolean;
      restartRequired: boolean;
      limitations?: readonly string[];
      missingRoleSkills?: readonly string[];
    }>;
    projectDelta?: RoleConfigProjectDelta;
    skillWarnings?: readonly RoleSkillWarning[];
    provenance: Readonly<{
      hubGrants?: Readonly<Record<string, Readonly<{
        source: string;
        sourceKind?: RoleConfigSourceKind;
        effect: "allow" | "deny";
        overridden: boolean;
        state?: RoleConfigProvenanceState;
        originSource?: string;
        preProjectSource?: string;
        preProjectEffect?: "allow" | "deny";
        reEnabledHere?: boolean;
        layers?: readonly Readonly<{ scope: string; kind: RoleConfigSourceKind; effect: "allow" | "deny" }>[];
      }>>>;
      mcpServers?: Readonly<Record<string, Readonly<{
        source: string;
        sourceKind?: RoleConfigSourceKind;
        enabled: boolean;
        overridden: boolean;
        state?: RoleConfigProvenanceState;
        originSource?: string;
        preProjectSource?: string;
        preProjectEnabled?: boolean;
        reEnabledHere?: boolean;
        layers?: readonly Readonly<{ scope: string; kind: RoleConfigSourceKind; enabled: boolean }>[];
      }>>>;
      skills?: Readonly<Record<string, Readonly<{
        source: string;
        sourceKind?: RoleConfigSourceKind;
        enabled: boolean;
        overridden: boolean;
        state?: RoleConfigProvenanceState;
        originSource?: string;
        preProjectSource?: string;
        preProjectEnabled?: boolean;
        reEnabledHere?: boolean;
        layers?: readonly Readonly<{ scope: string; kind: RoleConfigSourceKind; enabled: boolean }>[];
      }>>>;
      instructions?: Readonly<{
        sources?: readonly RoleInstructionsSource[];
        sha256?: string | null;
        bytes?: number;
        roleId?: string | null;
        projectId?: string | null;
        hasMemberInstructions?: boolean;
      }>;
    }>;
  }>;
}>;

export type RoleAgentConfigSetScopeInput = Readonly<{
  scope: string;
  hubGrants?: Readonly<Record<string, "allow" | "deny" | null>>;
  mcpServers?: Readonly<Record<string, Readonly<{ enabled?: boolean; spec?: Readonly<Record<string, unknown>> }> | null>>;
  skills?: Readonly<Record<string, Readonly<{ enabled?: boolean; content?: string }> | null>>;
  instructions?: string | null;
  clearInstructions?: boolean;
  instructionsAuthor?: string;
  expectedInstructionsVersion?: string | null;
  reset?: boolean;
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
   * nothing written). When `fence.projectId` is provided, writes the
   * per-project `(projectId, agentId)` assignment without touching other
   * projects, global fleet `metadata.role`, or authorization.
   */
  setJobRole(
    agent: RoleAgentRef,
    roleId: string | null,
    fence: Readonly<{
      expected: string | null;
      projectId?: string;
      expectedMemberPresent?: boolean;
    }>,
  ): Promise<void>;
  /** One message to the agent on `agent.gatewayUrl`. The runtime delivers it
   *  now when the agent is idle, after its current turn when it is working.
   *  Never throws for a delivery answer: the outcome says what happened. */
  sendNote(agent: RoleAgentRef, message: string, idempotencyKey: string): Promise<RoleNoteOutcome>;
  /** The skills available on this machine, for the Add skill picker. */
  listSkills?(): Promise<readonly RoleSkillEntry[]>;
  /** This project's jobs as the runtime knows them. */
  listProjectJobs?(projectId: string, agentNames: readonly string[]): Promise<readonly ProjectJobRow[]>;
  /** Read hierarchical agent/role launchConfig and compiled next-boot standing instructions (D-115/D-116). */
  readAgentConfig?(args: Readonly<{
    harness?: string;
    project?: string | null;
    role?: string | null;
    agentId?: string | null;
    cwd?: string | null;
    expectedGatewayUrl?: string | null;
  }>): Promise<RoleAgentConfigReadResult>;
  /** Read full available library of skills, Hub MCP providers, and custom MCP servers. */
  readAgentConfigLibrary?(args?: Readonly<{
    harness?: string;
    cwd?: string | null;
    project?: string | null;
    agentId?: string | null;
    expectedGatewayUrl?: string | null;
  }>): Promise<RoleAgentConfigLibraryResult>;
  /** Read honest, read-only folder access and permission summary enforced for an agent (D-119a). */
  readAgentAccessSummary?(args: Readonly<{
    agentId: string;
    harness?: string | null;
    cwd?: string | null;
    project?: string | null;
    expectedGatewayUrl?: string | null;
  }>): Promise<RoleAgentAccessSummaryResult>;
  /** Update or reset one config scope (`role:<id>`, `agent:<id>`, `project:<pid>/agent:<aid>`) for non-Hub config (skills, custom MCP servers, instructions). */
  setAgentConfigScope?(args: RoleAgentConfigSetScopeInput): Promise<unknown>;
  /** Read authoritative live MCP Hub effective grants for one agent. */
  readMcpGrantsEffective?(
    agentId: string,
    opts?: Readonly<{ expectedGatewayUrl?: string | null }>,
  ): Promise<RoleMcpGrantEffectiveResult>;
  /** Grant an agent access to a live MCP Hub provider or tool. */
  grantMcpAccess?(
    args: Readonly<{
      agent: string;
      target: string;
      note?: string;
      expectedRevision?: number;
      expectedGatewayUrl?: string | null;
    }>,
  ): Promise<unknown>;
  /** Revoke (deny) an agent's access to a live MCP Hub provider or tool. */
  revokeMcpAccess?(
    args: Readonly<{
      agent: string;
      target: string;
      note?: string;
      expectedRevision?: number;
      expectedGatewayUrl?: string | null;
    }>,
  ): Promise<unknown>;
  /** Reset one or all live MCP Hub overrides for an agent back to default policy. */
  resetMcpAccess?(
    args: Readonly<{
      agent: string;
      target?: string;
      expectedRevision?: number;
      expectedGatewayUrl?: string | null;
    }>,
  ): Promise<unknown>;
  /** Read-only advisory tool requirements from roles and enabled skills. */
  readAgentToolRequirements?(
    args: Readonly<{
      agentId: string;
      projectId?: string | null;
      harness?: string | null;
      cwd?: string | null;
      role?: string | null;
      expectedGatewayUrl?: string | null;
    }>,
  ): Promise<RoleAgentToolRequirementsResult>;
  /** Subscribe to live `mcp_hub.changed` invalidation pushes. */
  subscribeMcpHubChanged?(listener: () => void): () => void;
  /** Assign, update, or remove one agent's per-project role membership. */
  setProjectMember?(args: RoleAgentConfigSetProjectMemberInput): Promise<unknown>;
  /** True only when the connected Gateway advertises avatar metadata support. */
  supportsAgentAvatar?(gatewayUrl?: string | null): boolean;
  /** Persist or clear optional custom avatar metadata on static Nexus agent identity (D-118a). */
  setAgentAvatar?(
    agent: RoleAgentRef,
    avatar: RoleAgentAvatarMetadata | null,
  ): Promise<unknown>;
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
export type RoleSwitchLocalCommit = Readonly<{
  memberRole: { action: "set"; roleId: string | null } | { action: "clear" };
  change?: Omit<RoleChange, "id">;
}>;

export async function switchAgentRole(input: {
  projectId: string;
  agent: RoleAgentRef;
  /** The raw stored value the operator saw: the fence for the write and the
   *  value a compensation restores. */
  fromRaw: string | null;
  /** True when an explicit per-project member record existed before this switch,
   *  false when membership was absent (legacy fallback). Derived from project store when omitted. */
  fromMemberPresent?: boolean;
  from: RoleSide;
  to: RoleSide;
  by: string;
  ownJobs?: readonly string[];
  /** Authoritative effective project roles state (e.g. from team-roles.json). Falls back to legacy store when omitted. */
  state?: ProjectRolesState;
  /** Custom durable sink for memberRole + change log when callers manage team-roles.json directly instead of legacy roles.json. */
  onCommitLocal?: (commit: RoleSwitchLocalCommit) => Promise<void> | void;
  driver: RoleAgentDriver;
  now?: () => number;
}): Promise<RoleSwitchResult> {
  const { projectId, driver } = input;
  const agent: RoleAgentRef = Object.freeze({ ...input.agent });
  if (!agent.gatewayUrl) throw new Error(`${agent.name} has no Gateway on its project link; nothing was changed.`);
  const state = input.state ?? readProjectRoles(projectId);
  const resolvedBefore = resolveEffectiveProjectMemberRole(state, agent.agentId, input.fromRaw);
  const fromMemberPresent = input.fromMemberPresent ?? resolvedBefore.memberPresent;
  const expectedBeforeWrite = fromMemberPresent
    ? (input.fromRaw?.trim() || null)
    : (input.fromRaw?.trim() || null);
  const plan = planRoleSwitch({
    state,
    fromRoleId: input.from?.id ?? null,
    toRoleId: input.to?.id ?? null,
    toLabel: input.to?.label ?? null,
    ownJobs: input.ownJobs,
  });
  const written = input.to?.id ?? null;
  const at = (input.now ?? Date.now)();
  await driver.setJobRole(agent, written, {
    expected: expectedBeforeWrite,
    projectId,
    expectedMemberPresent: fromMemberPresent,
  });
  if (input.onCommitLocal) {
    await input.onCommitLocal({ memberRole: { action: "set", roleId: written } });
  } else {
    setProjectMemberRole(projectId, agent.agentId, written);
  }
  let outcome: RoleNoteOutcome;
  try {
    outcome = await driver.sendNote(agent, plan.note, `lens-role-switch:${projectId}:${agent.agentId}:${at}`);
  } catch (error) {
    // A throw is not a refusal: the note may have gone.
    outcome = { status: "unknown", reason: message(error) };
  }
  if (outcome.status === "refused") {
    try {
      if (!fromMemberPresent && driver.setProjectMember) {
        // Restore absent membership cleanly when no explicit per-project record existed before,
        // fenced on the exact role we just wrote so concurrent edits are never overwritten.
        await driver.setProjectMember({
          projectId,
          agentId: agent.agentId,
          remove: true,
          expectedMemberPresent: true,
          expectedRoleId: written,
        });
        if (input.onCommitLocal) {
          await input.onCommitLocal({ memberRole: { action: "clear" } });
        } else {
          clearProjectMemberRoleEntry(projectId, agent.agentId);
        }
      } else {
        await driver.setJobRole(agent, input.fromRaw, {
          expected: written,
          projectId,
          expectedMemberPresent: true,
        });
        if (input.onCommitLocal) {
          await input.onCommitLocal(
            fromMemberPresent
              ? { memberRole: { action: "set", roleId: input.fromRaw } }
              : { memberRole: { action: "clear" } },
          );
        } else if (fromMemberPresent) {
          setProjectMemberRole(projectId, agent.agentId, input.fromRaw);
        } else {
          clearProjectMemberRoleEntry(projectId, agent.agentId);
        }
      }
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
  const changeData: Omit<RoleChange, "id"> = {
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
  };
  let change: RoleChange;
  if (input.onCommitLocal) {
    await input.onCommitLocal({ memberRole: { action: "set", roleId: written }, change: changeData });
    change = { ...changeData, id: `${at}-${agent.agentId}` };
  } else {
    change = recordRoleChange(projectId, changeData);
  }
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
