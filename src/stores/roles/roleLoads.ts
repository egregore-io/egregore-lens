import {
  roleSetup,
  type ProjectRolesState,
  type RoleJob,
  type RoleJobLink,
} from "./projectRoles";

/** The base skill every agent in a Lens project loads, with or without a role. */
export const BASE_SKILL = "lens-projects";

/** A role's own skill file in a project: `role-<role id>/SKILL.md`. The id is
 *  stable through a rename, so the file keeps its name. */
export function roleSkillFile(roleId: string): string {
  return `role-${roleId}`;
}

/**
 * Exactly what an agent loads at boot in this project: the base skill, the
 * skills every agent preloads here, then (with a role) the role's own skill
 * file and the skills the role preloads here. No role: no role skills.
 */
export function skillsLoadedFor(state: ProjectRolesState, roleId: string | null): string[] {
  const out: string[] = [];
  const push = (name: string) => {
    if (!out.includes(name)) out.push(name);
  };
  push(BASE_SKILL);
  state.baseSkills.forEach(push);
  if (roleId) {
    push(roleSkillFile(roleId));
    roleSetup(state, roleId).skills.forEach(push);
  }
  return out;
}

/** The one boot line the Lens Nexus plugin sends at launch. It names skills
 *  and nothing else: no prompt text, no skill bodies. */
export function bootLine(state: ProjectRolesState, roleId: string | null): string {
  return `Load skills: ${skillsLoadedFor(state, roleId).join(", ")}`;
}

/** The one note an agent gets when its role changes. */
export function roleSwitchNote(state: ProjectRolesState, toRoleId: string | null, toLabel: string | null): string {
  return toRoleId && toLabel
    ? `You're now ${toLabel}. ${bootLine(state, toRoleId)}`
    : `You no longer have a role. ${bootLine(state, null)}`;
}

export type JobInfo = RoleJob & Readonly<{ known: boolean }>;

/** A job's details from the project's job list, or a bare entry by name. */
export function jobInfo(jobs: readonly RoleJob[], name: string): JobInfo {
  const found = jobs.find((job) => job.name === name);
  return found ? { ...found, known: true } : { name, kind: "routine", when: "", summary: "", known: false };
}

export type RoleSwitchPlan = Readonly<{
  unload: readonly string[];
  load: readonly string[];
  keep: readonly string[];
  detach: readonly RoleJobLink[];
  attach: readonly RoleJobLink[];
  keepJobs: readonly RoleJobLink[];
  /** The agent's own jobs: never touched by a role change. */
  ownJobs: readonly string[];
  note: string;
}>;

/**
 * What switching an agent from one role to another changes: only preloaded
 * skills and role jobs. Skills and jobs both roles share stay; the agent's
 * own jobs stay. Nothing about what the agent may do changes.
 */
export function planRoleSwitch(input: {
  state: ProjectRolesState;
  fromRoleId: string | null;
  toRoleId: string | null;
  toLabel: string | null;
  ownJobs?: readonly string[];
}): RoleSwitchPlan {
  const { state, fromRoleId, toRoleId } = input;
  const was = skillsLoadedFor(state, fromRoleId);
  const now = skillsLoadedFor(state, toRoleId);
  const fromJobs = fromRoleId ? roleSetup(state, fromRoleId).jobs : [];
  const toJobs = toRoleId ? roleSetup(state, toRoleId).jobs : [];
  const has = (list: readonly RoleJobLink[], name: string) => list.some((job) => job.name === name);
  const roleJobNames = new Set([...fromJobs, ...toJobs].map((job) => job.name));
  return {
    unload: was.filter((s) => !now.includes(s)),
    load: now.filter((s) => !was.includes(s)),
    keep: now.filter((s) => was.includes(s)),
    detach: fromJobs.filter((job) => !has(toJobs, job.name)),
    attach: toJobs.filter((job) => !has(fromJobs, job.name)),
    keepJobs: toJobs.filter((job) => has(fromJobs, job.name)),
    ownJobs: (input.ownJobs ?? []).filter((name) => !roleJobNames.has(name)),
    note: roleSwitchNote(state, toRoleId, input.toLabel),
  };
}
