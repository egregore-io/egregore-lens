// Pure projections behind the agent profile: project memberships, where each
// skill is assigned, and what the MCP Hub says about each tool. Nothing here
// decides access. The Hub's effective response is the only authority.
import { humanProjectName } from "@/lib/humanLabels";
import type { RoleAgentConfigReadResult } from "@/stores/roles";
import type { GrantsView, ServerTool, ServerView, SkillView } from "../../agentProfileModel";
import { NEXUS_BUS } from "../../agentProfileModel";
import type { AgentToolRequirementsResponse } from "../../mcpGrantsApi";
import type { ProjectSkill } from "./skillScopes";

export type ProfileTab = "overview" | "projects" | "skills" | "tools" | "access" | "activity";

const TABS: readonly ProfileTab[] = ["overview", "projects", "skills", "tools", "access", "activity"];

/** A deep link's tab; anything else opens Overview. */
export function profileTab(raw: unknown): ProfileTab {
  return TABS.find((tab) => tab === raw) ?? "overview";
}

/** `skill:<name>`, `tool:<provider>/<tool>` or `server:<name>`. */
export type CatalogId = `skill:${string}` | `tool:${string}` | `server:${string}`;

export function catalogTab(id: CatalogId): "skills" | "tools" {
  return id.startsWith("skill:") ? "skills" : "tools";
}

export function catalogId(raw: unknown): CatalogId | null {
  return typeof raw === "string" && /^(skill|tool|server):.+/.test(raw) ? (raw as CatalogId) : null;
}

/* ---------- Memberships ---------- */

export type Membership = Readonly<{
  projectId: string;
  /** The project's name, or null when the projects list does not have it. */
  name: string | null;
  roleId: string | null;
  joinedAt: number | null;
  current: boolean;
}>;

export type ProjectName = Readonly<{ id: string; name: string }>;

export function memberships(
  config: RoleAgentConfigReadResult | null,
  agentId: string,
  projects: readonly ProjectName[],
  memberProject: string | null,
): Membership[] {
  const names = new Map(projects.map((p) => [p.id, p.name]));
  const main = config?.agentDefaultProject?.[agentId] ?? null;
  const items = Object.entries(config?.projectMembers ?? {}).flatMap(([projectId, members]) => {
    const entry = members[agentId];
    if (!entry) return [];
    const name = names.get(projectId) ?? null;
    return [{
      projectId,
      name,
      roleId: entry.roleId ?? null,
      joinedAt: entry.joinedAt ?? null,
      current: main ? main === projectId : memberProject === projectId || (name !== null && memberProject === name),
    }];
  });
  return items.sort((a, b) =>
    Number(b.current) - Number(a.current) ||
    humanProjectName(a.name, a.projectId).localeCompare(humanProjectName(b.name, b.projectId)));
}

export function membershipLabel(m: Membership): string {
  return m.name ?? "Unknown project";
}

/* ---------- Skill assignments ---------- */

export type ProjectSkills = Readonly<{
  membership: Membership;
  /** Null while the project's config is being read, or when it cannot be read. */
  items: readonly ProjectSkill[] | null;
  /** One skill's state here, listed or not. Null while unknown. */
  find: (name: string) => ProjectSkill | null;
  failed: boolean;
  /** What this project's role and skills ask for. Null while unknown. */
  requirements: AgentToolRequirementsResponse | null;
}>;

export type SkillAssignment = Readonly<{
  /** "agent" or a project id. */
  scope: string;
  label: string;
  on: boolean;
  /** Why the switch is fixed here, or null when it can be changed. */
  lock: string | null;
  detail: string | null;
  known: boolean;
}>;

/** Where a project's row comes from, or why it is off. */
export function projectSkillDetail(item: ProjectSkill | null): string | null {
  if (!item) return null;
  if (item.note === "off-here") return "Turned off in this project";
  if (item.note === "off-agent-wide") return "In the role, but turned off agent-wide";
  if (item.note === "follows-agent") return "Follows agent-wide";
  if (!item.on) return null;
  return item.source === "role" ? "From the role" : item.source === "project" ? "From the project" : null;
}

export function skillAssignments(
  skill: SkillView,
  projects: readonly ProjectSkills[],
  roleLabel: (membership: Membership) => string,
): SkillAssignment[] {
  const agentWide: SkillAssignment = {
    scope: "agent",
    label: "Agent-wide",
    on: skill.on,
    lock: skill.name === NEXUS_BUS ? "Required by Nexus" : skill.locked ? "Required" : null,
    detail: null,
    known: true,
  };
  if (skill.name === NEXUS_BUS) return [agentWide];
  return [
    agentWide,
    ...projects.map(({ membership, find }): SkillAssignment => {
      const item = find(skill.name);
      return {
        scope: membership.projectId,
        label: `${membershipLabel(membership)} · ${roleLabel(membership)}`,
        on: item?.on ?? false,
        lock: item?.source === "base" ? "Required by the project" : null,
        detail: projectSkillDetail(item),
        known: item !== null,
      };
    }),
  ];
}

/* ---------- What a skill asks for ---------- */

export type ToolTarget = Readonly<{ server: string; tool: string | null }>;

/** A skill's exact targets, by the backend's own rule: every required server,
 *  and each `mcp__<server>__<tool>` it may use. */
export function skillTargets(skill: Pick<SkillView, "needs" | "tools">): ToolTarget[] {
  const out = new Map<string, ToolTarget>();
  const add = (server: string, tool: string | null) => {
    if (server.toLowerCase() !== NEXUS_BUS) out.set(tool ? `${server}/${tool}` : server, { server, tool });
  };
  for (const server of skill.needs) add(server, null);
  for (const entry of skill.tools) {
    const match = /^mcp__([A-Za-z0-9._-]+)__([A-Za-z0-9._*-]+)$/.exec(entry.trim());
    if (match) add(match[1], match[2] === "*" ? null : match[2]);
  }
  return [...out.values()];
}

/** One thing a skill needs, with what is known about it now. */
export type SkillNeed = Readonly<{
  id: CatalogId;
  target: string;
  server: string;
  tool: string | null;
  /** Null when nothing by that name is offered, or that cannot be told. */
  card: ToolCard | null;
  state: ToolState | "missing";
}>;

export function skillNeed({ server: name, tool: toolName }: ToolTarget, view: GrantsView, hubKnown: boolean): SkillNeed {
  const target = toolName ? `${name}/${toolName}` : name;
  const base = { target, server: name, tool: toolName, id: (toolName ? `tool:${target}` : `server:${name}`) as CatalogId };
  const server = view.servers.find((s) => s.name === name);
  // Without an answer from the Hub, a name it may well offer cannot be called missing.
  if (!server) return { ...base, card: null, state: hubKnown ? "missing" : "unknown" };
  if (!toolName) {
    const card = serverCard(server, hubKnown);
    return { ...base, card, state: card.state };
  }
  const tool = server.tools.find((t) => t.name === toolName);
  if (tool && server.kind === "hub") {
    const card = toolCard(server, tool, hubKnown);
    return { ...base, card, state: card.state };
  }
  // A custom server has one switch for all its tools; its own list may not have been read.
  const card = serverCard(server, hubKnown);
  const listed = Boolean(tool) || (server.kind !== "hub" && !server.tools.length);
  return { ...base, card, state: listed ? card.state : server.kind === "hub" && !hubKnown ? "unknown" : "missing" };
}

export type SkillCard = Readonly<{
  id: CatalogId;
  skill: SkillView;
  assignments: readonly SkillAssignment[];
  needs: readonly SkillNeed[];
  state: "required" | "needs-access" | "access-unknown" | "assigned" | "unassigned";
}>;

export function skillCards(
  view: GrantsView,
  projects: readonly ProjectSkills[],
  roleLabel: (membership: Membership) => string,
  hubKnown: boolean,
): SkillCard[] {
  // A project can assign a skill file this machine's library does not list,
  // such as its role's own. Both tabs show the same assignments, so it is here too.
  const listed = new Set(view.skills.map((s) => s.name));
  const extra = new Map<string, SkillView>();
  for (const item of projects.flatMap((p) => p.items ?? []))
    if (!listed.has(item.name) && item.on)
      extra.set(item.name, {
        name: item.name,
        description: "",
        source: item.source === "role" ? "role" : "project",
        locked: false,
        on: false,
        tools: [],
        needs: [],
        missing: [],
      });
  return [...view.skills, ...extra.values()].map((skill) => {
    const assignments = skillAssignments(skill, projects, roleLabel);
    // The backend reads the same skill files, and may know a target this library entry lacks.
    const targets = new Map(skillTargets(skill).map((t) => [`${t.server}/${t.tool ?? ""}`, t]));
    for (const r of projects.flatMap((p) => p.requirements?.requirements ?? []))
      if (r.sources.some((s) => s.kind === "skill" && s.id === skill.name))
        targets.set(`${r.providerId}/${r.toolId ?? ""}`, { server: r.providerId, tool: r.toolId ?? null });
    const needs = [...targets.values()].map((t) => skillNeed(t, view, hubKnown));
    const on = assignments.some((a) => a.on);
    return {
      id: `skill:${skill.name}`,
      skill,
      assignments,
      needs,
      state: !on ? "unassigned"
        : needs.some((n) => n.state !== "allowed" && n.state !== "unknown") ? "needs-access"
          : needs.some((n) => n.state === "unknown") ? "access-unknown"
            : skill.locked ? "required" : "assigned",
    };
  });
}

/** Assigned skills that ask for this tool, or for its whole server. A server's page counts all its tools. */
export function skillsUsing(card: ToolCard, skills: readonly SkillCard[]): SkillCard[] {
  return skills.filter((s) =>
    s.assignments.some((a) => a.on) &&
    s.needs.some((n) => n.server === card.server.name && (!card.tool || !n.tool || n.tool === card.tool.name)));
}

/* ---------- Tools ---------- */

export type ToolState =
  | "allowed"
  | "not-granted"
  | "disabled"
  | "blocked"
  | "unknown";

export type ToolCard = Readonly<{
  id: CatalogId;
  server: ServerView;
  /** Null for a card that stands for a whole server. */
  tool: ServerTool | null;
  name: string;
  wire: string;
  description: string;
  source: string;
  state: ToolState;
}>;

/** `browser_take_screenshot` reads "Browser take screenshot"; the wire name stays on the detail page. */
export function toolTitle(name: string): string {
  const words = name.replace(/^mcp__/, "").replace(/[_-]+/g, " ").trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : name;
}

function accessState(
  item: Readonly<{ allowed: boolean; globalEnabled?: boolean; canGrantForAgent?: boolean; blockedBy?: string | null }>,
): ToolState {
  if (item.globalEnabled === false || item.blockedBy === "global_provider" || item.blockedBy === "global_tool") return "disabled";
  if (item.allowed) return "allowed";
  return item.canGrantForAgent === false ? "blocked" : "not-granted";
}

/** A Hub server's own display name, else its id in words. */
export function serverTitle(server: ServerView): string {
  if (server.kind === "nexus") return "Nexus";
  return server.kind === "hub" && server.summary ? server.summary : toolTitle(server.name);
}

/** The card for a whole server: every custom server, and any Hub server opened from a skill or a tool. */
export function serverCard(server: ServerView, hubKnown: boolean): ToolCard {
  const custom = server.kind === "stdio" || server.kind === "http";
  return {
    id: `server:${server.name}`,
    server,
    tool: null,
    name: serverTitle(server),
    wire: server.name,
    description: custom ? server.summary : "",
    source: custom ? "Custom server" : serverTitle(server),
    state: serverState(server, hubKnown),
  };
}

export function serverState(server: ServerView, hubKnown: boolean): ToolState {
  if (server.kind === "hub" && !hubKnown) return "unknown";
  if (server.kind !== "hub") return server.on ? "allowed" : "not-granted";
  return accessState({ ...server, allowed: server.on });
}

export function toolCards(view: GrantsView, hubKnown: boolean): ToolCard[] {
  return view.servers.flatMap((server): ToolCard[] => {
    const perTool = server.kind === "hub" || server.kind === "nexus";
    if (!perTool || !server.tools.length) return [serverCard(server, hubKnown)];
    return server.tools.map((tool) => toolCard(server, tool, hubKnown));
  });
}

function toolCard(server: ServerView, tool: ServerTool, hubKnown: boolean): ToolCard {
  return {
    id: `tool:${server.name}/${tool.name}`,
    server,
    tool,
    name: toolTitle(tool.name),
    wire: `${server.name}/${tool.name}`,
    description: tool.description ?? "",
    source: serverTitle(server),
    state: server.kind === "nexus" ? "allowed" : !hubKnown ? "unknown" : accessState({ ...tool, allowed: tool.allowed === true }),
  };
}

/** The project roles that ask for this tool or its whole server, each with its project. */
export function rolesNeeding(card: ToolCard, projects: readonly ProjectSkills[]): string[] {
  return projects.flatMap(({ membership, requirements }) => {
    const labels = new Set(
      (requirements?.requirements ?? [])
        // lens-id-allow: non-display tool filter predicate
        .filter((r) => r.providerId === card.server.name && (!card.tool || !r.toolId || r.toolId === card.tool.name))
        .flatMap((r) => r.sources.filter((x) => x.kind === "role").map((x) => x.label)));
    return [...labels].map((label) => `${label} in ${membershipLabel(membership)}`);
  });
}

/* ---------- Filters ---------- */

export type CatalogFilter = Readonly<{ query: string; scope: string; onlyOn: boolean }>;
export const NO_FILTER: CatalogFilter = { query: "", scope: "", onlyOn: false };

const matches = (query: string, parts: readonly (string | null | undefined)[]) =>
  !query.trim() || parts.filter(Boolean).join(" ").toLowerCase().includes(query.trim().toLowerCase());

export function filterSkills(cards: readonly SkillCard[], f: CatalogFilter): SkillCard[] {
  return cards.filter((c) => {
    const on = c.assignments.filter((a) => a.on);
    if (f.onlyOn && !on.length) return false;
    if (f.scope && !on.some((a) => a.scope === f.scope)) return false;
    return matches(f.query, [c.skill.name, toolTitle(c.skill.name), c.skill.description, ...on.map((a) => a.label), ...c.needs.flatMap((n) => [n.target, n.card?.name])]);
  });
}

export function filterTools(cards: readonly ToolCard[], f: CatalogFilter): ToolCard[] {
  return cards.filter((c) => {
    if (f.onlyOn && c.state !== "allowed") return false;
    if (f.scope && c.source !== f.scope) return false;
    return matches(f.query, [c.name, c.wire, c.description, c.source]);
  });
}
