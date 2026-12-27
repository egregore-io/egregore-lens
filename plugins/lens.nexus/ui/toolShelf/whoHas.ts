// Who has a tool: everyone, or only some. One agent's own word counts most, then its place in a
// project, the project, its groups, its role, and last what everyone has.
import type { RoleAgentConfigReadResult } from "@/stores/roles";

export type PlaceKind = "project" | "role" | "agent" | "group";
export type Place = Readonly<{ kind: PlaceKind; name: string; says: string }>;
/** Somebody for whom it is not the same as for everyone. */
export type Exception = Readonly<{
  id: string;
  place: Place;
  on: boolean;
  /** Unset where it can only be changed somewhere else. */
  turn?: (on: boolean) => Promise<unknown>;
  /** Makes it the same as for everyone again. */
  drop?: () => Promise<unknown>;
}>;
export type Agent = Readonly<{ agentId: string; name: string }>;
export type Who = Readonly<{
  /** Every agent has it and nobody can take it away; the reason is said. */
  fixed?: string;
  all: boolean;
  /** Unset where "everyone" can not be changed here; `why` says why. */
  turnAll?: (on: boolean) => Promise<unknown>;
  why?: string;
  only: readonly Exception[];
  has: readonly Agent[];
  /** When a change counts. */
  counts: string;
  /** Others for whom it can be made different, and how. */
  others: readonly Readonly<{ id: string; place: Place; add: () => Promise<unknown> }>[];
}>;

export type Names = Readonly<{ project: (id: string) => string; role: (id: string) => string; agent: (id: string) => string }>;

const SAYS: Readonly<Record<PlaceKind, string>> = {
  project: "Everyone who works in this project.", role: "Every agent with this role.", agent: "Only this agent.", group: "Every agent in this group.",
};
export const place = (kind: PlaceKind, name: string, says = SAYS[kind]): Place => ({ kind, name, says });

/** "project:shop/agent:a_1" in words. */
export function scopePlace(scope: string, names: Names): Place | null {
  const [first, inner] = scope.split("/");
  const [kind, id] = [first.slice(0, first.indexOf(":")), first.slice(first.indexOf(":") + 1)];
  if (kind === "project" && inner) {
    const [innerKind, innerId] = [inner.slice(0, inner.indexOf(":")), inner.slice(inner.indexOf(":") + 1)];
    return innerKind === "role" ? place("role", names.role(innerId), `Only in ${names.project(id)}.`) : place("agent", names.agent(innerId), `Only in ${names.project(id)}.`);
  }
  if (kind === "project") return place("project", names.project(id));
  if (kind === "role") return place("role", names.role(id));
  if (kind === "agent") return place("agent", names.agent(id));
  return kind === "group" ? place("group", id) : null;
}

const said = ({ place: { kind, name } }: Exception) => (kind === "role" ? `Role: ${name}` : name);

/** Who has it, in one line. */
export function whoInWords({ fixed, all, only }: Who): string {
  if (fixed) return "Everyone";
  const different = only.filter((one) => one.on !== all).map(said);
  if (all) return different.length ? `All but ${different.join(", ")}` : "Everyone";
  return different.length ? different.join(", ") : "Nobody";
}
export const nobodyHasIt = (who: Who) => !who.fixed && !who.all && !who.only.some((one) => one.on);

/** The places that count for one agent, the last one most. */
export function scopesOf(config: RoleAgentConfigReadResult, agentId: string): string[] {
  const project = config.agentDefaultProject?.[agentId] ?? config.agentProjects?.[agentId] ?? null;
  const member = project ? config.projectMembers?.[project]?.[agentId] : undefined;
  const role = member ? member.roleId : config.agentRoles?.[agentId];
  const groups = config.agentGroups?.[agentId] ?? [];
  return [
    "defaults",
    ...(role ? [`role:${role}`, ...(project ? [`project:${project}/role:${role}`] : [])] : []),
    ...(config.multiGroupMode ? groups : groups.slice(0, 1)).map((id) => `group:${id}`),
    `agent:${agentId}`,
    ...(project ? [`project:${project}`, `project:${project}/agent:${agentId}`] : []),
  ];
}

/** "ticket_create" and "ticket-create" become "Ticket create": tools and skills bring such names. */
export const spoken = (name: string) => {
  const words = name.replace(/[_-]+/g, " ").trim();
  return words ? words[0].toUpperCase() + words.slice(1) : name;
};

/** What a place says about a thing: on or off, and `what` it is where it is kept there. */
export type Kept<T> = Readonly<{ enabled?: boolean; what?: T }>;
export type People = Readonly<{
  agents: readonly Agent[];
  projects: readonly Readonly<{ id: string; name: string }>[];
  roles: readonly Readonly<{ id: string; label: string }>[];
  names: Names;
}>;

/** Who has a thing that is kept for everyone, a project, a role or an agent. `elsewhere` are places that can not be changed here. */
export function whoInPlaces<T>({ kept, elsewhere = [], config, people, why, write }: {
  kept: Readonly<Record<string, Kept<T>>>;
  elsewhere?: readonly string[];
  config: RoleAgentConfigReadResult | null;
  people: People;
  /** Why it can not be given to somebody here. */
  why?: string;
  /** Null takes the entry away. */
  write: (scope: string, entry: Kept<T> | null) => Promise<unknown>;
}): Who {
  const { agents, projects, roles, names } = people;
  const base = kept.defaults;
  const what = Object.values(kept).find((entry) => entry.what !== undefined)?.what;
  const all = base?.what !== undefined && base.enabled !== false;
  // A place whose agents do not get it from everyone needs it kept there as well.
  const turn = (scope: string, enabled: boolean) => write(scope, enabled && base?.what === undefined && what !== undefined ? { enabled, what } : { enabled });
  const only = Object.entries(kept).flatMap(([scope, entry]): Exception[] => {
    const where = scope === "defaults" ? null : scopePlace(scope, names);
    return where ? [{ id: scope, place: where, on: entry.enabled !== false, turn: (on) => turn(scope, on), drop: entry.what !== undefined && base?.what === undefined ? undefined : () => write(scope, null) }] : [];
  });
  for (const scope of elsewhere) {
    const where = scopePlace(scope, names);
    if (where) only.push({ id: scope, place: where, on: true });
  }
  const taken = new Set(only.map((one) => one.id));
  return {
    all, only, why, counts: "A change counts when an agent starts again.",
    turnAll: what === undefined ? undefined : (on) => turn("defaults", on),
    has: agents.filter(({ agentId }) => {
      if (!config) return false;
      let on: boolean | undefined;
      let known = false;
      for (const scope of scopesOf(config, agentId)) {
        const entry = kept[scope];
        if (entry) { on = entry.enabled ?? on ?? true; known ||= entry.what !== undefined; }
        else if (elsewhere.includes(scope)) { on = true; known = true; }
      }
      return on === true && known;
    }),
    others: what === undefined ? [] : [
      ...projects.map(({ id, name }) => ({ id: `project:${id}`, place: place("project", name) })),
      ...roles.map(({ id, label }) => ({ id: `role:${id}`, place: place("role", label) })),
      ...agents.map(({ agentId, name }) => ({ id: `agent:${agentId}`, place: place("agent", name) })),
    ].filter(({ id }) => !taken.has(id)).map((other) => ({ ...other, add: () => turn(other.id, !all) })),
  };
}
