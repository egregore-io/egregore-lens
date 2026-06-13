// Cross-surface coordination for Coding Mode. The takeover composes three
// surfaces (files left, editor main, changes/tasks right, shell bottom); they share a
// session via params and coordinate through these window events instead of
// reaching into each other's state.

import type { CodingPlanTask } from "./projectCodingModel";

/** Editor → panels: repo state changed (a save landed); re-inspect git. */
export const CODING_GIT_REFRESH_EVENT = "lens:project-coding-git-refresh";

/** Panels → editor: latest git summary for the status bar. */
export const CODING_GIT_SUMMARY_EVENT = "lens:project-coding-git-summary";

export type CodingGitSummary = {
  sessionId: string;
  branch: string;
  changedCount: number;
};

/** Files rail → editor: user selected a path from the Coding file tree. */
export const CODING_FILE_OPEN_EVENT = "lens:project-coding-file-open";

export type CodingFileOpenPayload = {
  sessionId: string;
  path: string;
};

/** Editor → panels: the active plan's checkbox steps (published on change). */
export const CODING_PLAN_TASKS_EVENT = "lens:project-coding-plan-tasks";

export type CodingPlanTasksPayload = {
  sessionId: string;
  tasks: CodingPlanTask[];
  docReady: boolean;
};

/** Panels → editor: toggle one plan step (the editor owns the doc rewrite). */
export const CODING_PLAN_TASK_TOGGLE_EVENT =
  "lens:project-coding-plan-task-toggle";

export type CodingPlanTaskTogglePayload = {
  sessionId: string;
  task: CodingPlanTask;
};

/** Panels → editor (on mount): publish the current plan tasks again. */
export const CODING_PLAN_TASKS_REQUEST_EVENT =
  "lens:project-coding-plan-tasks-request";

export function dispatchCodingEvent<T>(name: string, detail: T): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(name, { detail }));
}

export function listenCodingEvent<T>(
  name: string,
  handler: (detail: T) => void,
): () => void {
  if (typeof window === "undefined") return () => {};
  const listener = (event: Event) => {
    if (!(event instanceof CustomEvent)) return;
    handler(event.detail as T);
  };
  window.addEventListener(name, listener);
  return () => window.removeEventListener(name, listener);
}
