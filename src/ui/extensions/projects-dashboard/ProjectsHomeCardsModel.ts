import { useCallback, useSyncExternalStore } from "react";
import {
  actionItemKind, createExtensionStorage, flushExtensionStorage, getProject, updateProject,
  type PersistedActionItem, type ProjectMeta,
} from "@/ui/extensions/host";

const DAY = 86_400_000;
const storage = createExtensionStorage("projects-dashboard");
type CardTicket = Pick<PersistedActionItem, "egregoreProjectId" | "status" | "blocked">;

export function projectsHomeTicketCounts(projectId: string, tickets: readonly CardTicket[]) {
  let review = 0;
  let blocked = 0;
  for (const ticket of tickets) {
    if (ticket.egregoreProjectId !== projectId) continue;
    const kind = actionItemKind(ticket);
    if (kind === "done" || kind === "dropped") continue;
    if (kind === "review") review++;
    if (kind === "waiting" || ticket.blocked) blocked++;
  }
  return { blocked, review };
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

async function setStatus(id: string, status: string) {
  await updateProject(id, { status });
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
      await setStatus(project.id, "archived");
      return async () => {
        const current = await getProject(project.id);
        if (current.project.id !== project.id || current.project.status !== "archived") {
          throw new Error("The project status changed after it was archived.");
        }
        await setStatus(project.id, project.status || "active");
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

export function restoreProjectsHomeProject(project: ProjectMeta): Promise<void> {
  return setStatus(project.id, "active");
}
