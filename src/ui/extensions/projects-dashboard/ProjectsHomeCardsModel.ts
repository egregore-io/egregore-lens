import { useCallback, useMemo, useSyncExternalStore } from "react";
import { needsOversight } from "@/runtime/types/boardStatus";
import {
  actionItemKind, countedActionItems, createExtensionStorage, flushExtensionStorage, updateProject,
  type PersistedActionItem, type ProjectMeta,
} from "@/ui/extensions/host";

const DAY = 86_400_000;
const storage = createExtensionStorage("projects-dashboard", { phoneScoped: true });
type CardTicket = Pick<PersistedActionItem, "id" | "parent_id" | "idea" | "egregoreProjectId" | "status" | "blocked">;

const pinsKey = "home:pinned-projects:v1";
const subscribePins = (refresh: () => void) => storage.subscribe(pinsKey, refresh);
const readPins = () => {
  const value = storage.readJson<unknown>(pinsKey, []);
  return JSON.stringify(Array.isArray(value) ? value.filter(id => typeof id === "string") : []);
};

export function useHomePins() {
  const snapshot = useSyncExternalStore(subscribePins, readPins, readPins);
  const pins = useMemo(() => new Set<string>(JSON.parse(snapshot)), [snapshot]);
  const togglePin = useCallback((id: string) => {
    const next = new Set<string>(JSON.parse(readPins()));
    if (next.has(id)) next.delete(id);
    else next.add(id);
    storage.writeJson(pinsKey, [...next]);
    flushExtensionStorage();
  }, []);
  return { pins, togglePin };
}

export function projectsHomeTicketCounts(projectId: string, tickets: readonly CardTicket[]) {
  return ticketCounts(countedActionItems(tickets.filter(t => t.egregoreProjectId === projectId)));
}

function ticketCounts(tickets: readonly CardTicket[]) {
  let review = 0;
  let blocked = 0;
  let progress = 0;
  let ready = 0;
  let todo = 0;
  let backlog = 0;
  for (const ticket of tickets) {
    const kind = actionItemKind(ticket);
    if (kind === "done" || kind === "dropped") continue;
    if (ticket.status === "todo") todo++;
    if (ticket.status === "backlog") backlog++;
    if (needsOversight(ticket.status)) ready++;
    else if (kind === "review" && ticket.status !== "ready_for_pm") review++;
    else if (kind === "active") progress++;
    if ((kind === "waiting" && ticket.status !== "paused") || ticket.blocked) blocked++;
  }
  return { blocked, review, progress, ready, todo, backlog };
}

function archiveReminderKey(projectId: string) {
  return `home:ask-archive-after:${projectId}`;
}

export function useProjectsHomeArchiveDeferral(projectId: string) {
  const key = archiveReminderKey(projectId);
  const subscribe = useCallback((refresh: () => void) => storage.subscribe(key, refresh), [key]);
  const read = () => storage.readJson<number | null>(key, null);
  return useSyncExternalStore(subscribe, read, read);
}

export type ProjectsHomeArchivePrompt = {
  project: ProjectMeta;
  lastActivityAt: number;
  quietDays: number;
  archive(): Promise<() => Promise<void>>;
  keep(): Promise<() => Promise<void>>;
};

export function projectsHomeArchivePrompt(
  project: ProjectMeta, activityTimes: readonly number[], working: number | null, now: number,
  deferral = storage.readJson<number | null>(archiveReminderKey(project.id), null),
): ProjectsHomeArchivePrompt | null {
  if (project.status === "archived" || working !== 0) return null;
  let lastActivityAt = Math.max(project.created_at || 0, project.updated_at || 0);
  for (const time of activityTimes) {
    if (Number.isFinite(time)) lastActivityAt = Math.max(time, lastActivityAt);
  }
  const quietDays = Math.floor((now - lastActivityAt) / DAY);
  if (!lastActivityAt || quietDays < 5) return null;
  const key = archiveReminderKey(project.id);
  if (typeof deferral === "number" && now < deferral) return null;
  return {
    project, lastActivityAt, quietDays,
    async archive() {
      const archived = await updateProject(project.id, {
        status: "archived", expected_status_revision: project.status_revision ?? 0,
      });
      return async () => {
        if (archived.status_revision === undefined) throw new Error("The archive revision is unavailable.");
        await updateProject(project.id, { status: project.status || "active", expected_status_revision: archived.status_revision });
      };
    },
    async keep() {
      const next = Date.now() + 5 * DAY;
      storage.writeJson(key, next);
      flushExtensionStorage();
      return async () => {
        if (storage.readJson<number | null>(key, null) !== next) throw new Error("The archive reminder changed.");
        storage.remove(key);
        flushExtensionStorage();
      };
    },
  };
}

export async function restoreProjectsHomeProject(project: ProjectMeta): Promise<void> {
  await updateProject(project.id, { status: "active", expected_status_revision: project.status_revision ?? 0 });
}

// Count the same top-level, metric-enabled rows for both the work columns
// and the rolling trend. A later edit is never a completion.
export function projectCardMetrics(projectId: string, tickets: readonly PersistedActionItem[], now: number) {
  const eligible = countedActionItems(tickets.filter(t => t.egregoreProjectId === projectId));
  const days = Array<number>(14).fill(0);
  for (const item of eligible) {
    if (actionItemKind(item) !== "done" || !item.completedAt) continue;
    const i = 13 - Math.floor((now - item.completedAt) / DAY);
    if (i >= 0 && i < days.length) days[i]++;
  }
  return { ...ticketCounts(eligible), previous: days.slice(0, 7), completions: days.slice(7) };
}

// Retain only numeric aggregates across visits. The rolling window moves
// when a completion crosses its next day boundary, even without a Board edit.
const aggregates = new Map<string, {
  ticketsRef: readonly PersistedActionItem[];
  columns: string;
  version: string;
  from: number;
  until: number;
  result: ReturnType<typeof projectCardMetrics>;
}>();

export function portfolioMetrics(id: string, tickets: readonly PersistedActionItem[], now: number, columns: string) {
  const hit = aggregates.get(id);
  // O(1) fast-path when the bucket reference and column policy are unchanged.
  if (hit && hit.ticketsRef === tickets && hit.columns === columns && now >= hit.from && now < hit.until) {
    return hit.result;
  }
  const version = JSON.stringify([columns, tickets.map(t =>
    [t.id, t.egregoreProjectId, t.status, t.blocked, t.idea, t.parent_id, t.completedAt])]);
  if (hit?.version === version && now >= hit.from && now < hit.until) {
    hit.ticketsRef = tickets;
    hit.columns = columns;
    return hit.result;
  }
  const result = projectCardMetrics(id, tickets, now);
  let until = Infinity;
  for (const { completedAt: at } of tickets) {
    if (!at || now >= at + 14 * DAY) continue;
    until = Math.min(until, at > now ? at : at + (Math.floor((now - at) / DAY) + 1) * DAY);
  }
  aggregates.delete(id);
  aggregates.set(id, { ticketsRef: tickets, columns, version, from: now, until, result });
  if (aggregates.size > 128) aggregates.delete(aggregates.keys().next().value!);
  return result;
}

export function weeklyCompletions(projectId: string, tickets: readonly PersistedActionItem[], now: number) {
  return projectCardMetrics(projectId, tickets, now).completions;
}
