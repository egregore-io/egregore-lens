// Where a skill or a custom server is assigned, read from the stored scopes.
// A config read without a project resolves the agent's default project, so its
// effective state mixes that project in. Assignments are never read from it.
//
// The backend applies scopes in this order, later wins:
//   defaults, role, project/role, group, agent, project, project/agent.
import { BASE_SKILL, readProjectRoles, roleSetup, roleSkillFile, type RoleAgentConfigReadResult } from "@/stores/roles";

type Entry = Readonly<{ enabled?: boolean; content?: string; spec?: unknown }>;
type Field = "skills" | "mcpServers";
export type ScopeValue = Readonly<{ enabled: boolean }> | null;

const entryIn = (config: RoleAgentConfigReadResult, scope: string, field: Field, name: string): Entry | undefined =>
  config.scopes?.[scope]?.[field]?.[name];

/** The last word of these entries. One that only carries content keeps what was decided, else it is on. */
function resolve(entries: readonly (Entry | undefined)[]): boolean | undefined {
  let value: boolean | undefined;
  for (const entry of entries) if (entry) value = entry.enabled ?? value ?? true;
  return value;
}

function groupScopes(config: RoleAgentConfigReadResult, agentId: string): string[] {
  const groups = config.agentGroups?.[agentId] ?? [];
  return (config.multiGroupMode ? groups : groups.slice(0, 1)).map((id) => `group:${id}`);
}

/** The project an unscoped read mixed in, or null when it holds only the agent's own state. */
function mixedProject(config: RoleAgentConfigReadResult, agentId: string): string | null {
  return config.effective?.projectId ?? config.agentDefaultProject?.[agentId] ?? null;
}

/** On for the agent everywhere: machine defaults, its group, then the agent itself. */
function agentValue(config: RoleAgentConfigReadResult, agentId: string, field: Field, name: string, own = true): boolean | undefined {
  const scopes = ["defaults", ...groupScopes(config, agentId), ...(own ? [`agent:${agentId}`] : [])];
  return resolve(scopes.map((s) => entryIn(config, s, field, name)));
}

/** The same config with only agent-wide assignments in effect, for the agent-wide switches. */
export function agentWideConfig(config: RoleAgentConfigReadResult | null, agentId: string): RoleAgentConfigReadResult | null {
  if (!config?.effective || !mixedProject(config, agentId)) return config;
  const provenance = (field: Field) => {
    const names = new Set(
      ["defaults", ...groupScopes(config, agentId), `agent:${agentId}`].flatMap((s) => Object.keys(config.scopes?.[s]?.[field] ?? {})));
    return Object.fromEntries([...names].map((name) => [name, {
      source: `agent:${agentId}`,
      enabled: agentValue(config, agentId, field, name) === true,
      overridden: false,
    }]));
  };
  return {
    ...config,
    effective: {
      ...config.effective,
      // These were worked out for the default project, and their fixes write there.
      skillWarnings: undefined,
      provenance: { ...config.effective.provenance, skills: provenance("skills"), mcpServers: provenance("mcpServers") },
    },
  };
}

/** Clears an entry when that alone gives the wanted state, so other sources keep their say.
 *  An entry that holds a definition is switched instead: clearing would delete it. */
function change(entry: Entry | undefined, without: boolean, next: boolean): ScopeValue {
  const holds = entry?.content !== undefined || entry?.spec !== undefined;
  return !holds && without === next ? null : { enabled: next };
}

/** The write for an agent-wide switch. */
export function agentWideWrite(
  config: RoleAgentConfigReadResult | null,
  agentId: string,
  field: Field,
  name: string,
  next: boolean,
): ScopeValue {
  if (!config) return { enabled: next };
  const own = entryIn(config, `agent:${agentId}`, field, name);
  const without = agentValue(config, agentId, field, name, false) === true;
  // Nothing stored here, yet it is on: something this page does not list turned it on.
  return own || next || without ? change(own, without, next) : { enabled: false };
}

export type ProjectSkill = Readonly<{
  name: string;
  /** The project itself assigns it: base skill, role, the whole project, or this member there. */
  on: boolean;
  source: "base" | "role" | "project" | "member" | null;
  /** What the agent gets when it works in this project, every source counted. */
  effective: boolean;
  /** Why the project's row differs from what another source says. */
  note: "off-here" | "off-agent-wide" | "follows-agent" | null;
}>;

export type ProjectSkillContext = Readonly<{
  /** Read with this project named, so its role bundle is this project's. */
  config: RoleAgentConfigReadResult;
  agentId: string;
  projectId: string;
  roleId: string | null;
}>;

function roleBundle({ config, projectId, roleId }: ProjectSkillContext) {
  const roles = readProjectRoles(projectId);
  const bundle = config.effective?.roleBundle;
  return {
    base: new Set([BASE_SKILL, ...(bundle?.baseSkills ?? roles.baseSkills)]),
    role: new Set(roleId ? [roleSkillFile(roleId), ...(bundle?.effectiveSkills ?? roleSetup(roles, roleId).skills)] : []),
    dropped: new Set(roleId ? bundle?.disabledSkills ?? roleSetup(roles, roleId).disabledSkills ?? [] : []),
  };
}

function resolveInProject(ctx: ProjectSkillContext, bundle: ReturnType<typeof roleBundle>, name: string, own = true): ProjectSkill {
  const { config, agentId, projectId, roleId } = ctx;
  const at = (scope: string) => entryIn(config, scope, "skills", name);
  const member = own ? at(`project:${projectId}/agent:${agentId}`) : undefined;
  const here = resolve([at(`project:${projectId}`), member]);
  const role = roleId
    ? resolve([
        bundle.role.has(name) ? { enabled: true } : undefined,
        at(`role:${roleId}`),
        bundle.dropped.has(name) ? { enabled: false } : undefined,
        at(`project:${projectId}/role:${roleId}`),
      ])
    : undefined;
  // Group and agent entries outrank the role; machine defaults do not.
  const agent = resolve([...groupScopes(config, agentId), `agent:${agentId}`].map(at));
  const effective = here ?? agent ?? role ?? resolve([at("defaults")]) ?? false;
  if (bundle.base.has(name)) return { name, on: true, source: "base", effective: true, note: null };
  if (here !== undefined)
    return {
      name,
      on: here,
      source: member ? "member" : "project",
      effective,
      note: !here && (agent ?? role ?? resolve([at("defaults")])) ? "off-here" : null,
    };
  if (role) return { name, on: agent !== false, source: "role", effective, note: agent === false ? "off-agent-wide" : null };
  return { name, on: false, source: null, effective, note: effective ? "follows-agent" : null };
}

/** Every skill this project says something about. */
export function projectSkills(ctx: ProjectSkillContext): ProjectSkill[] {
  const bundle = roleBundle(ctx);
  const { config, agentId, projectId, roleId } = ctx;
  const scopes = [`project:${projectId}`, `project:${projectId}/agent:${agentId}`, ...(roleId ? [`role:${roleId}`, `project:${projectId}/role:${roleId}`] : [])];
  const names = new Set([...bundle.base, ...bundle.role, ...scopes.flatMap((s) => Object.keys(config.scopes?.[s]?.skills ?? {}))]);
  return [...names].map((name) => resolveInProject(ctx, bundle, name));
}

export function projectSkill(ctx: ProjectSkillContext, name: string): ProjectSkill {
  return resolveInProject(ctx, roleBundle(ctx), name);
}

/** The write for one project's switch, always on this member in this project. */
export function projectSkillWrite(ctx: ProjectSkillContext, name: string, next: boolean): ScopeValue {
  const own = entryIn(ctx.config, `project:${ctx.projectId}/agent:${ctx.agentId}`, "skills", name);
  return change(own, resolveInProject(ctx, roleBundle(ctx), name, false).on, next);
}
