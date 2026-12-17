/**
 * Deep links into the Work view of Projects analytics (T-1776): usage by
 * ticket, role, episode and review round lives on a project's Statistics page,
 * not in Nexus Analytics. A link (ticket details "View in Analytics") calls
 * `openProjectWork`; the Work view takes the focus when it mounts or, if it is
 * already open on that project, when the event arrives.
 */
import { projectsDashboardViewRef } from "@/ui/extensions/projects-dashboard/projectsDashboardNavigation";

export type WorkGroup = "Ticket" | "Role" | "Episode" | "Review rounds";

export const WORK_GROUPS: readonly WorkGroup[] = ["Ticket", "Role", "Episode", "Review rounds"];

export type ProjectWorkFocus = {
  projectId: string;
  group?: WorkGroup;
  ticketRef?: string;
  ticketTitle?: string;
};

type Navigator = { to(ref: ReturnType<typeof projectsDashboardViewRef>): void };

const FOCUS_EVENT = "lens:project-work-focus";
let pending: ProjectWorkFocus | null = null;

/** The project's Statistics page, where the Work view lives. */
export function projectWorkViewRef(projectId: string) {
  return projectsDashboardViewRef(projectId, { tab: "statistics", page: null });
}

export function openProjectWork(focus: ProjectWorkFocus, navigation: Navigator): void {
  pending = focus;
  window.dispatchEvent(new CustomEvent(FOCUS_EVENT, { detail: focus }));
  navigation.to(projectWorkViewRef(focus.projectId));
}

/**
 * The focus asked for this project before its Work view mounted. Read while
 * rendering (a render React drops must not lose it); the mounted view then
 * clears it with `clearPendingProjectWork`.
 */
export function peekPendingProjectWork(projectId: string): ProjectWorkFocus | null {
  return pending && pending.projectId === projectId ? pending : null;
}

export function clearPendingProjectWork(focus: ProjectWorkFocus | null): void {
  if (focus && pending === focus) pending = null;
}

/** Reads and clears the waiting focus at once (tests, non-React callers). */
export function takePendingProjectWork(projectId: string): ProjectWorkFocus | null {
  const focus = peekPendingProjectWork(projectId);
  clearPendingProjectWork(focus);
  return focus;
}

export function onProjectWorkFocus(projectId: string, listener: (focus: ProjectWorkFocus) => void): () => void {
  const handle = (event: Event) => {
    if (!(event instanceof CustomEvent)) return;
    const focus = event.detail as ProjectWorkFocus;
    if (focus?.projectId !== projectId) return;
    pending = null;
    listener(focus);
  };
  window.addEventListener(FOCUS_EVENT, handle);
  return () => window.removeEventListener(FOCUS_EVENT, handle);
}
