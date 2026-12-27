import { hydrateProjectRoles } from "@/stores/roles";
import { DEFAULT_JOB_ROLES, isProjectRetiredJobRoleId, readProjectJobRoles } from "@/stores/workbench/appChrome/jobRolesSettings";
import { launchFirstPrompt } from "./roleDriver";
import type { NexusUi } from "./runtime";
import { isRosterCurrentForAuthority } from "./store";

export type ChatProject = {id: string; name: string};

export async function firstChatPrompt(project: ChatProject | undefined, role: string | null, text: string, skills: readonly string[] = []) {
  if (project) await hydrateProjectRoles(project.id);
  const label = [...DEFAULT_JOB_ROLES, ...readProjectJobRoles(project?.id)].find(item => item.id === role)?.label;
  if (role && (!label || isProjectRetiredJobRoleId(project?.id, role))) {
    throw new Error("This role is no longer available. Choose another role.");
  }
  const before = [
    ...(label ? [`Your role is ${label}.`] : []),
    ...(skills.length ? [`Load skills: ${skills.join(", ")}`] : []),
  ];
  return {
    ...(project && { project: project.name }),
    ...(role && { role, displayRoleOnly: true }),
    // Only skills this program is known to have here; configured ones may be absent.
    initialPrompt: before.length ? launchFirstPrompt(before.join("\n"), text) : text.trim(),
  };
}

/** The agent list as Nexus has it now, never a cached one. */
export async function freshAgents(ui: NexusUi, gateway: string) {
  const since = ui.store.refreshSequence();
  await ui.store.refresh();
  const snapshot = ui.store.getSnapshot();
  if (ui.store.provedStatusSince(since)?.gatewayUrl !== gateway ||
      !isRosterCurrentForAuthority(snapshot)) throw new Error("Could not verify the agent list. Check again before sending.");
  return snapshot;
}

// A failed response may hide an accepted launch. Never use a cached list
// or a refresh already in flight when deciding whether a retry is safe.
export async function checkAfterLaunch(ui: NexusUi, name: string, gateway: string) {
  const snapshot = await freshAgents(ui, gateway);
  return [...snapshot.members, ...snapshot.runtimes].some(row => row.name?.toLowerCase() === name.toLowerCase());
}
