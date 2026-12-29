// Project Team (Settings / Team): one member's layered skills and MCP tools in
// this project, read from the agent-config cascade and written to the
// member-in-project scope `project:<pid>/agent:<aid>` only.
import { humanAccountName } from "@/lib/humanLabels";
import {
  BASE_SKILL,
  roleSetup,
  roleSkillFile,
  skillWarningWrite,
  type ProjectRolesState,
  type RoleAgentAccessSummaryResult,
  type RoleAgentConfigLibraryResult,
  type RoleAgentConfigReadResult,
  type RoleAgentConfigSetScopeInput,
  type RoleAgentDriver,
  type RoleMcpGrantEffectiveResult,
} from "@/ui/extensions/host";

/** Where an item comes from, as its tag reads. */
export type TeamTag = "project" | "role" | "agent" | "here" | "default" | "library";
/** on: inherited and on. added/removed: changed in this project.
 *  agentoff: the agent turned a role default off. off: present but off. */
export type TeamItemState = "on" | "added" | "removed" | "agentoff" | "off";
export type TeamChannel = "skills" | "mcpServers" | "hubGrants";

export type TeamItem = Readonly<{
  name: string;
  channel: TeamChannel;
  tag: TeamTag;
  state: TeamItemState;
  on: boolean;
  /** Always on or locked by global/wildcard MCP Hub policy. */
  locked: boolean;
  /** Optional Hub block explanation when locked by live MCP Hub. */
  blockedBy?: string | null;
}>;

// --- Library, access and identity ------------------------------------------

/** The library a member can turn on: `agent_config_library`. */
export type TeamConfigLibrary = Omit<RoleAgentConfigLibraryResult, "harness">;

/** The member's access as the Access tab shows it, read-only (D-119a). */
export type TeamAccessSummary = Readonly<{
  notice: string | null;
  folders: readonly Readonly<{ path: string; mode: "r" | "rw"; tag: TeamTag; state: TeamItemState; locked?: boolean; note?: string }>[];
  permissions: readonly Readonly<{ name: string; tag: TeamTag; state: TeamItemState; locked?: boolean; note?: string }>[];
}>;

export type TeamDriver = RoleAgentDriver;

export const EMPTY_LIBRARY: TeamConfigLibrary = { skills: [], hubProviders: [], customMcpServers: [] };

/** The library of skills and tools a member can turn on (agent_config_library,
 * ). An older backend without it gets this machine's skills
 *  (session_skills) and no extra MCP tools. */
export async function loadTeamLibrary(
  driver: TeamDriver | null,
  args: Readonly<{ harness: string; project?: string; gatewayUrl?: string }>,
): Promise<TeamConfigLibrary> {
  if (!driver) return EMPTY_LIBRARY;
  if (driver.readAgentConfigLibrary) {
    const lib = await driver.readAgentConfigLibrary({
      harness: args.harness,
      ...(args.project ? { project: args.project } : {}),
      ...(args.gatewayUrl ? { expectedGatewayUrl: args.gatewayUrl } : {}),
    });
    return { skills: lib.skills, hubProviders: lib.hubProviders, customMcpServers: lib.customMcpServers };
  }
  const skills = driver.listSkills ? await driver.listSkills() : [];
  return {
    skills: skills.map((s) => ({
      name: s.name,
      description: s.description,
      source: "user" as const,
      locked: false,
      allowedTools: s.allowedTools ?? [],
      requiredMcpServers: s.requiredMcpServers ?? [],
    })),
    hubProviders: [],
    customMcpServers: [],
  };
}

/** The Access tab's rows from agent_access_summary. Everything is
 *  read-only; nothing here is changed per project, so no row is added or
 *  removed here. */
export function teamAccess(result: RoleAgentAccessSummaryResult): TeamAccessSummary {
  const p = result.permissions;
  const permTag: TeamTag = p.source === "agent_config" ? "agent" : "default";
  const permissions: TeamAccessSummary["permissions"][number][] = [];
  if (p.source !== "unreported") permissions.push({ name: `Permission mode · ${p.modeLabel}`, tag: permTag, state: "on", locked: true, ...(p.note ? { note: p.note } : {}) });
  if (p.network !== "unreported") {
    permissions.push({
      name: p.network === "unrestricted" ? "Network" : "Network · sandboxed",
      tag: permTag, state: p.network === "unrestricted" ? "on" : "off", locked: true,
      ...(p.networkNote ? { note: p.networkNote } : {}),
    });
  }
  if (p.autoApprove !== null) permissions.push({ name: "Auto-approve", tag: permTag, state: p.autoApprove ? "on" : "off", locked: true });
  if (result.bridgeHooks.length) permissions.push({ name: "Nexus hooks", tag: "default", state: "on", locked: true, note: result.bridgeHooks.map((h) => h.name).join(", ") });
  return {
    notice: result.enforcedNotice || null,
    folders: result.folders.map((f) => ({
      path: f.path,
      mode: f.mode,
      tag: f.kind === "workspace" ? "project" : f.source === "agent_config" ? "agent" : "default",
      state: "on",
      locked: true,
      ...(f.note ? { note: f.note } : {}),
    })),
    permissions,
  };
}

/** The member's access, or null when the backend has no access summary. */
export async function loadTeamAccess(
  driver: TeamDriver | null,
  args: Readonly<{ harness: string; project: string; agentId: string; gatewayUrl?: string }>,
): Promise<TeamAccessSummary | null> {
  if (!driver?.readAgentAccessSummary) return null;
  return teamAccess(await driver.readAgentAccessSummary({
    agentId: args.agentId,
    harness: args.harness,
    project: args.project,
    ...(args.gatewayUrl ? { expectedGatewayUrl: args.gatewayUrl } : {}),
  }));
}

// --- Cascade to rows --------------------------------------------------------

export function memberScope(projectId: string, agentId: string): string {
  return `project:${projectId}/agent:${agentId}`;
}

/** The harness key the config store uses, from the fleet's harness label. */
export function harnessKey(label: string | null | undefined): string {
  const word = (label ?? "").trim().toLowerCase().split(/\s+/)[0] ?? "";
  if (word === "antigravity") return "agy";
  return word || "claude";
}

function scopeKindOf(scope: string | undefined): TeamTag {
  if (!scope) return "default";
  if (/^project:[^/]+\/agent:/.test(scope)) return "here";
  if (/^project:[^/]+\/role:/.test(scope) || scope.startsWith("role:")) return "role";
  if (scope.startsWith("agent:")) return "agent";
  if (scope.startsWith("project:")) return "project";
  return "default";
}

function tagOfKind(kind: string | undefined, fallbackScope?: string): TeamTag {
  switch (kind) {
    case "role":
    case "project_role":
      return "role";
    case "agent":
      return "agent";
    case "project_agent":
      return "here";
    case "project":
      return "project";
    case "defaults":
    case "shipped":
    case "group":
      return "default";
    default:
      return scopeKindOf(fallbackScope);
  }
}

type Prov = Readonly<{
  source: string;
  sourceKind?: string;
  state?: string;
  originSource?: string;
  preProjectSource?: string;
  on: boolean;
}>;

function rowFromProv(name: string, channel: TeamChannel, prov: Prov, roleItem: boolean): TeamItem {
  // Only the member-in-project scope is "here". A project-wide add or remove
  // (`project:<pid>`) is inherited from the project, so the member can still
  // override it with an explicit write.
  const here = prov.sourceKind ? prov.sourceKind === "project_agent" : scopeKindOf(prov.source) === "here";
  const fromProject = !here && (prov.sourceKind ? prov.sourceKind === "project" : scopeKindOf(prov.source) === "project");
  if (fromProject && (prov.state === "added_here" || prov.state === "removed_here")) {
    const state: TeamItemState = prov.on ? "on" : "off";
    return { name, channel, tag: "project", state, on: prov.on, locked: false };
  }
  let state: TeamItemState;
  switch (prov.state) {
    case "added_here": state = here ? "added" : prov.on ? "on" : "off"; break;
    case "removed_here": state = here ? "removed" : prov.on ? "on" : "off"; break;
    case "agent_off": state = "agentoff"; break;
    case "disabled": state = roleItem && here ? "removed" : "off"; break;
    case "inherited": state = "on"; break;
    default: state = prov.on ? (here && !roleItem ? "added" : "on") : (roleItem && here ? "removed" : "off");
  }
  // An added item reads "here"; anything else names where it came from.
  const tag: TeamTag = roleItem
    ? "role"
    : state === "added"
      ? "here"
      : state === "removed"
        ? scopeKindOf(prov.preProjectSource ?? prov.originSource)
        : state === "agentoff"
          ? scopeKindOf(prov.originSource ?? prov.preProjectSource)
        : tagOfKind(prov.sourceKind, prov.source);
  return { name, channel, tag, state, on: state === "on" || state === "added", locked: false };
}

/** A member's skills in this project: project base skills (locked), the
 *  role's skill file and preloads, then the cascade's skills, then the rest
 *  of the library switched off. */
export function teamSkills(
  roles: ProjectRolesState,
  roleId: string | null,
  read: RoleAgentConfigReadResult | null,
  library: TeamConfigLibrary,
): TeamItem[] {
  const out: TeamItem[] = [];
  const seen = new Set<string>();
  const prov = read?.effective.provenance.skills ?? {};
  const base = [BASE_SKILL, ...roles.baseSkills];
  const roleSkills = roleId ? [roleSkillFile(roleId), ...roleSetup(roles, roleId).skills] : [];
  const lockedLib = new Set(library.skills.filter((s) => s.locked).map((s) => s.name));
  const push = (item: TeamItem) => {
    if (seen.has(item.name)) return;
    seen.add(item.name);
    out.push(item);
  };
  for (const name of base) push({ name, channel: "skills", tag: "project", state: "on", on: true, locked: true });
  for (const name of roleSkills) {
    const p = prov[name];
    push(p ? rowFromProv(name, "skills", { ...p, on: p.enabled }, true)
      : { name, channel: "skills", tag: "role", state: "on", on: true, locked: false });
  }
  for (const [name, p] of Object.entries(prov)) push(rowFromProv(name, "skills", { ...p, on: p.enabled }, false));
  for (const skill of library.skills) {
    push({ name: skill.name, channel: "skills", tag: "library", state: "off", on: false, locked: false });
  }
  return out.map((item) => (lockedLib.has(item.name) ? { ...item, locked: true, on: true } : item));
}

/** A member's MCP tools: custom MCP servers from the config cascade and live
 *  MCP Hub providers from authoritative `mcp_grants_effective`. Never reads
 *  agentConfig `hubGrants` as authority. */
export function teamTools(
  read: RoleAgentConfigReadResult | null,
  library: TeamConfigLibrary,
  liveEffective?: RoleMcpGrantEffectiveResult | null,
): TeamItem[] {
  const out: TeamItem[] = [];
  const seen = new Set<string>();
  const push = (item: TeamItem) => {
    if (seen.has(item.name)) return;
    seen.add(item.name);
    out.push(item);
  };
  const servers = read?.effective.provenance.mcpServers ?? {};
  for (const [name, p] of Object.entries(servers)) push(rowFromProv(name, "mcpServers", { ...p, on: p.enabled }, false));
  const locked = new Set(library.customMcpServers.filter((s) => s.locked).map((s) => s.name));
  for (const server of library.customMcpServers) push({ name: server.name, channel: "mcpServers", tag: "library", state: "off", on: false, locked: false });

  const liveByProvider = new Map(
    (liveEffective?.providers ?? []).map((p) => [p.providerId, p]),
  );
  const hubIds = new Set<string>();
  for (const provider of library.hubProviders) {
    hubIds.add(provider.id);
    const live = liveByProvider.get(provider.id);
    const isLocked = Boolean(provider.locked) || live?.globalEnabled === false || live?.canGrantForAgent === false;
    const on = Boolean(provider.locked) || Boolean(live?.allowed);
    push({
      name: provider.id,
      channel: "hubGrants",
      tag: live?.isOverride ? "agent" : live ? "default" : "library",
      state: on ? "on" : "off",
      on,
      locked: isLocked,
      ...(live?.blockedBy ? { blockedBy: live.blockedBy } : {}),
    });
  }
  for (const live of liveEffective?.providers ?? []) {
    if (hubIds.has(live.providerId)) continue;
    const isLocked = live.providerId === "nexus-bus" || live.globalEnabled === false || live.canGrantForAgent === false;
    push({
      name: live.providerId,
      channel: "hubGrants",
      tag: live.isOverride ? "agent" : "default",
      state: live.allowed ? "on" : "off",
      on: live.allowed,
      locked: isLocked,
      ...(live.blockedBy ? { blockedBy: live.blockedBy } : {}),
    });
  }
  return out.map((item) => (locked.has(item.name) ? { ...item, locked: true, on: true } : item));
}

/** Items changed for this member in this project only. The backend's
 * hasMemberOverrides settles it when there is no override at all. */
export function changedHere(items: readonly TeamItem[], read?: RoleAgentConfigReadResult | null): TeamItem[] {
  if (read?.effective.hasMemberOverrides === false) return [];
  return items.filter((item) => item.channel !== "hubGrants" && (item.state === "added" || item.state === "removed"));
}

/** The one config scope write that flips a skill or custom MCP server in this
 *  project only. Hub providers (`hubGrants`) never write to agentConfig; they
 *  mutate live Nexus MCP Hub directly via `grantMcpAccess` / `revokeMcpAccess`. */
export function flipWrite(projectId: string, agentId: string, item: TeamItem): RoleAgentConfigSetScopeInput | null {
  if (item.channel === "hubGrants") return null;
  const scope = memberScope(projectId, agentId);
  const clear = item.state === "added" || item.state === "removed";
  const turnOn = !item.on;
  const value = clear ? null : { enabled: turnOn };
  return item.channel === "skills" ? { scope, skills: { [item.name]: value } } : { scope, mcpServers: { [item.name]: value } };
}

/** A skill that needs an MCP tool that is off here; custom servers write to
 *  agentConfig while Hub servers grant live via `nexus.mcp_grants_grant`. */
export type ToolWarning = Readonly<{
  skill: string;
  tool: string;
  write: RoleAgentConfigSetScopeInput | null;
  hubGrantTarget?: string;
  canGrantForAgent?: boolean;
  blockedBy?: string | null;
}>;

function neededTools(skill: TeamConfigLibrary["skills"][number]): string[] {
  const out = new Set(skill.requiredMcpServers);
  for (const tool of skill.allowedTools) {
    const match = /^mcp__([^_]+(?:_[^_]+)*?)__/.exec(tool);
    if (match) out.add(match[1]);
  }
  return [...out];
}

/** D-120a: an on skill whose tools need an MCP tool that is off here. */
export function toolWarnings(
  read: RoleAgentConfigReadResult | null,
  skills: readonly TeamItem[],
  tools: readonly TeamItem[],
  library: TeamConfigLibrary,
  projectId: string,
  agentId: string,
): ToolWarning[] {
  const on = new Set(skills.filter((s) => s.on).map((s) => s.name));
  const toolByName = new Map(tools.map((t) => [t.name, t]));
  const out: ToolWarning[] = [];
  const seen = new Set<string>();
  const addWarning = (skill: string, toolName: string, actionWrite: RoleAgentConfigSetScopeInput | null) => {
    const key = `${skill}:${toolName}`;
    if (seen.has(key)) return;
    const item = toolByName.get(toolName) ?? null;
    if (item?.on) return;
    seen.add(key);
    if (item?.channel === "hubGrants") {
      out.push({
        skill,
        tool: toolName,
        write: null,
        hubGrantTarget: item.name,
        canGrantForAgent: !item.locked,
        blockedBy: item.blockedBy ?? null,
      });
    } else {
      out.push({
        skill,
        tool: toolName,
        write: actionWrite ?? (item ? flipWrite(projectId, agentId, item) : null),
      });
    }
  };
  const reported = read?.effective.skillWarnings;
  if (reported) {
    for (const w of reported) {
      addWarning(w.skill, w.server, w.action ? skillWarningWrite(w.action) : null);
    }
  }
  for (const skill of library.skills) {
    if (!on.has(skill.name)) continue;
    for (const tool of neededTools(skill)) {
      addWarning(skill.name, tool, null);
    }
  }
  return out;
}

// --- Extra instructions ---------------------------------------------

/** The description line and body of a SKILL.md. */
export function splitSkillFile(text: string): { description: string; body: string } {
  const match = /^---\n([\s\S]*?)\n---\n?/.exec(text);
  if (!match) return { description: "", body: text };
  const description = /^description:\s*(.*)$/m.exec(match[1])?.[1]?.trim() ?? "";
  return { description, body: text.slice(match[0].length) };
}

/** The member's extra instructions in this project: the text, null when
 *  there are none, undefined when the backend does not report them. */
export function memberInstructions(read: RoleAgentConfigReadResult): string | null | undefined {
  const value = read.effective.memberInstructions;
  if (value === undefined) return undefined;
  return value?.trim() ? value : null;
}

type Effective = RoleAgentConfigReadResult["effective"];
export type InstructionsMeta = NonNullable<Effective["memberInstructionsMeta"]>;
export type InstructionsVersion = NonNullable<Effective["memberInstructionsHistory"]>[number];

/** The latest version of the member's extra instructions: the meta,
 *  null when nothing was ever saved, undefined on an older backend. */
export function instructionsMeta(read: RoleAgentConfigReadResult): InstructionsMeta | null | undefined {
  return read.effective.memberInstructionsMeta;
}

/** Every saved version, newest first; empty on an older backend. */
export function instructionsHistory(read: RoleAgentConfigReadResult): readonly InstructionsVersion[] {
  return read.effective.memberInstructionsHistory ?? [];
}

// --- Identity --------------------------------------------------------

/** The member's account and join date in this project, as the prior implementation reports them.
 *  account: the attached account's label, null when none is attached (or it
 *  is mismatched or offline), undefined when unknown (older backend, or the
 *  read has not landed). since: epoch ms, null for a legacy membership,
 *  undefined when unknown. */
export function memberIdentity(read: RoleAgentConfigReadResult | null): {
  account: string | null | undefined;
  since: number | null | undefined;
} {
  const effective = read?.effective;
  const acct = effective?.memberAccount;
  const since = effective?.memberSince;
  return {
    account: acct === undefined ? undefined : acct === null ? null : humanAccountName(acct.label, acct.id),
    since: typeof since === "number" && Number.isFinite(since) ? since : since === null ? null : undefined,
  };
}

/** A join date as this page writes dates: locale day and short month, with the year. */
export function sinceDate(at: number): string {
  return new Date(at).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
}

/** True when a save failed because the instructions changed since the
 * editor opened (expectedInstructionsVersion guard). */
export function isInstructionsConflict(error: unknown): boolean {
  const text = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return /instructions changed since you opened them/i.test(text);
}

/** The one write that saves or clears a member's extra instructions in this
 * project only; null when the draft changes nothing. With `guard` (a
 *  backend) the write names the version it replaces and who wrote it. */
export function instructionsWrite(
  projectId: string, agentId: string, original: string, draft: string,
  guard?: { expected: string | null; author?: string },
): RoleAgentConfigSetScopeInput | null {
  const text = draft.trim();
  if (text === original.trim()) return null;
  const scope = memberScope(projectId, agentId);
  const base: RoleAgentConfigSetScopeInput = text ? { scope, instructions: text } : { scope, clearInstructions: true };
  if (!guard) return base;
  // "" names "no version yet", so a first save also refuses to overwrite one made elsewhere.
  return { ...base, expectedInstructionsVersion: guard.expected ?? "", ...(guard.author ? { instructionsAuthor: guard.author } : {}) };
}

// --- Skills preview -------------------------------------------------------------

/** The Skills card shows this many rows until Show all. */
export const SKILL_PREVIEW = 5;

/** The Skills rows to draw: the first five of the (already filtered) list
 *  unless expanded, the rest as `hidden`, and the toggle's words. */
export function skillsShown(items: readonly TeamItem[], expanded: boolean, filtered: boolean): {
  shown: readonly TeamItem[];
  hidden: readonly TeamItem[];
  overflow: boolean;
  toggle: string;
} {
  const overflow = items.length > SKILL_PREVIEW;
  const shown = overflow && !expanded ? items.slice(0, SKILL_PREVIEW) : items;
  return {
    shown,
    hidden: items.slice(shown.length),
    overflow,
    toggle: expanded ? "Show fewer" : filtered ? `Show ${items.length - SKILL_PREVIEW} more` : `Show all ${items.length}`,
  };
}

// --- Work ---------------------------------------------------------------------

/** The ticket fields the Work tab reads. */
export type TeamTicket = Readonly<{
  id: string;
  title: string;
  status: string;
  assignee?: Readonly<{ id: string }> | null;
  updatedAt: number;
  sessionId?: string | null;
  lastAgentError?: string | null;
  lastAgentEventAt?: number | null;
}>;

export type WorkState = "work" | "review" | "todo" | "done" | "blocked";

export function workState(status: string): WorkState | null {
  switch (status) {
    case "in_progress": return "work";
    case "in_review": return "review";
    case "todo":
    case "backlog": return "todo";
    case "done": return "done";
    case "blocked": return "blocked";
    case "cancelled": return null;
    default: return "todo";
  }
}

export const WORK_LABEL: Record<WorkState, string> = {
  work: "In progress",
  review: "In review",
  todo: "To do",
  done: "Done",
  blocked: "Blocked",
};
