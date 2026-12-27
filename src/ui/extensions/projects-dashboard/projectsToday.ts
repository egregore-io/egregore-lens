// What Today says beside Needs you, from what Lens already reads: the projects'
// fleets and their tickets. Where something is not known, nothing is said.
import { actionItemKind, countedActionItems, type PersistedActionItem, type ProjectMeta } from "@/ui/extensions/host";
import { isOpaqueAgentId } from "@/lib/humanLabels";
import type { ProjectsHomeFleet } from "./ProjectsHomeFleet";

const DAY = 86_400_000;
const WORDS = ["no", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"];

export const inWords = (n: number) => WORDS[n] ?? String(n);
export const sentenceCase = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** "3 blocked", "one thing needs", "two things need". */
export function counted(n: number, one: string, many: string) {
  return `${inWords(n)} ${n === 1 ? one : many}`;
}

/** How long something has waited, in words: 20 min, 5 h, 7 days. */
export function waited(ms: number) {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)} h`;
  const days = Math.floor(minutes / 1440);
  return days === 1 ? "1 day" : `${days} days`;
}

type Fleets = ReadonlyMap<string, Pick<ProjectsHomeFleet, "members" | "links" | "loaded" | "open">>;
type Member = ProjectsHomeFleet["members"][number];
type Project = Pick<ProjectMeta, "id" | "name">;

/** Every way a ticket can name this agent. */
function idsOf(member: Member, links: ProjectsHomeFleet["links"]) {
  return [member.agentId, links.find(link => link.id === member.linkId)?.target_id, member.label].filter(Boolean) as string[];
}

/** An agent's name for a stored id. An id nobody here has is never shown. */
export function agentNames(fleets: Fleets) {
  const names = new Map<string, string>();
  for (const { members, links } of fleets.values()) {
    for (const member of members) for (const id of idsOf(member, links)) names.set(id, member.label);
  }
  return (id: string) => names.get(id) ?? (isOpaqueAgentId(id) ? "An agent" : id);
}

export type AtWork = { key: string; name: string; seed: string; text: string; project: Project; open(): void };

/**
 * Every agent that works now, once. Its line is its own word for what it does,
 * else the one ticket it has in progress, else nothing but its name.
 */
export function agentsAtWork(projects: readonly Project[], fleets: Fleets, tickets: readonly PersistedActionItem[]): AtWork[] {
  const seen = new Map<string, AtWork>();
  const active = tickets.filter(ticket => actionItemKind(ticket) === "active");
  for (const project of projects) {
    const fleet = fleets.get(project.id);
    for (const member of fleet?.members ?? []) {
      if (member.state !== "online" || member.activity !== "working") continue;
      const key = member.agentId ?? member.label;
      if (seen.has(key)) continue;
      const own = member.currentWork?.trim();
      const ids = idsOf(member, fleet!.links);
      const ref = own?.match(/\bT-\d+\b/i)?.[0].toUpperCase();
      const mine = active.filter(ticket => ids.includes(ticket.assignee?.id));
      const ticket = ref ? tickets.find(item => item.ref === ref) : mine.length === 1 ? mine[0] : undefined;
      const text = own && own.toUpperCase() !== ref ? own : ticket?.title ?? member.label;
      seen.set(key, {
        key, name: member.label, seed: member.avatar?.seed ?? member.label, text, open: () => fleet!.open(member),
        project: projects.find(item => item.id === ticket?.egregoreProjectId) ?? project,
      });
    }
  }
  return [...seen.values()];
}

export type StandsStill = { key: string; text: string; project: Project; since: number; ticket: PersistedActionItem | null };

/**
 * One rule: a ticket that was begun (in progress, in review, blocked) stands
 * still when nobody works on it and nothing has changed in it for a day.
 * Left out: what waits for the person already, what was paused on purpose, and
 * a ticket whose agent's state cannot be read.
 */
export function standingStill({ projects, fleets, tickets, waiting, now }: {
  projects: readonly Project[]; fleets: Fleets; tickets: readonly PersistedActionItem[];
  /** Tickets that stand in Needs you. */
  waiting: ReadonlySet<string>; now: number;
}): StandsStill[] {
  const states = new Map<string, "working" | "resting" | "unknown">();
  for (const { members, links } of fleets.values()) {
    for (const link of links) if (link.target_id && !states.has(link.target_id)) states.set(link.target_id, "unknown");
    for (const member of members) {
      // Nexus names work and waiting. An agent that is online and says neither rests.
      const state = member.state === "unavailable" || member.state === "unresolved" ? "unknown" : member.state === "online" && member.activity === "working" ? "working" : "resting";
      for (const id of idsOf(member, links)) if (states.get(id) !== "working") states.set(id, state);
    }
  }
  const out: StandsStill[] = [];
  for (const project of projects) {
    if (!fleets.get(project.id)?.loaded) continue;
    const still = countedActionItems(tickets.filter(ticket => ticket.egregoreProjectId === project.id)).filter(ticket => {
      const kind = actionItemKind(ticket);
      const begun = kind === "active" || kind === "review" || kind === "waiting" || (ticket.blocked && kind !== "done" && kind !== "dropped");
      return begun && ticket.status !== "paused" && !waiting.has(ticket.id)
        && now - changedAt(ticket) >= DAY && (states.get(ticket.assignee?.id) ?? "resting") === "resting";
    });
    const nobody = still.filter(ticket => !ticket.assignee?.id || ticket.assignee.id === "unassigned");
    const together = nobody.length > 1;
    if (together) out.push({
      key: project.id, project, ticket: null, since: Math.min(...nobody.map(changedAt)),
      text: `${sentenceCase(inWords(nobody.length))} tickets, and nobody on them`,
    });
    for (const ticket of still) {
      if (together && nobody.includes(ticket)) continue;
      const blocked = ticket.blocked || actionItemKind(ticket) === "waiting";
      out.push({ key: ticket.id, project, ticket, since: changedAt(ticket), text: blocked ? `${ticket.title} is blocked` : ticket.title });
    }
  }
  return out.sort((a, b) => a.since - b.since || a.key.localeCompare(b.key));
}

const changedAt = (ticket: PersistedActionItem) =>
  Math.max(ticket.updatedAt || 0, ticket.statusChangedAt || 0, ticket.latestUpdate?.createdAt || 0);
