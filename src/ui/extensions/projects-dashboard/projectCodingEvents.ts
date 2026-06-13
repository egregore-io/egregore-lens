// Cross-surface coordination for Coding Mode. The takeover composes three
// surfaces (files left, editor main, changes/tasks right, shell bottom); they share a
// session via params and coordinate through the composition bus instead of
// reaching into each other's state.

import type {
  CompositionBusContract,
  SurfaceContract,
} from "@/ui/workbench/contracts";
import type { CodingPlanTask } from "./projectCodingModel";

/** Editor → panels: repo state changed (a save landed); re-inspect git. */
export const CODING_GIT_REFRESH_EVENT = "lens:project-coding-git-refresh";

/** Panels → editor: latest git summary for the status bar. */
export const CODING_GIT_SUMMARY_EVENT = "lens:project-coding-git-summary";

export type CodingGitSummary = {
  sessionId: string;
  projectId?: string | null;
  resourceId?: string | null;
  branch: string;
  changedCount: number;
};

/** Files rail → editor: user selected a path from the Coding file tree. */
export const CODING_FILE_OPEN_EVENT = "lens:project-coding-file-open";

export type CodingFileOpenPayload = {
  sessionId: string;
  projectId?: string | null;
  resourceId?: string | null;
  path: string;
};

/** Editor → panels: the active plan's checkbox steps (published on change). */
export const CODING_PLAN_TASKS_EVENT = "lens:project-coding-plan-tasks";

export type CodingPlanTasksPayload = {
  sessionId: string;
  projectId?: string | null;
  tasks: CodingPlanTask[];
  docReady: boolean;
};

/** Panels → editor: toggle one plan step (the editor owns the doc rewrite). */
export const CODING_PLAN_TASK_TOGGLE_EVENT =
  "lens:project-coding-plan-task-toggle";

export type CodingPlanTaskTogglePayload = {
  sessionId: string;
  projectId?: string | null;
  task: CodingPlanTask;
};

/** Panels → editor (on mount): publish the current plan tasks again. */
export const CODING_PLAN_TASKS_REQUEST_EVENT =
  "lens:project-coding-plan-tasks-request";

export type CodingEventScope = {
  bus?: CompositionBusContract | null;
  compositionId?: string | null;
  sourceSurfaceId?: string | null;
  sessionId?: string | null;
  projectId?: string | null;
  resourceId?: string | null;
};

type WindowCodingEventDetail<T> = {
  __codingScopedEvent: true;
  payload: T;
  scope: Omit<CodingEventScope, "bus">;
};

type NormalizedCodingEventScope = {
  compositionId: string;
  sourceSurfaceId: string | null;
  sessionId: string | null;
  projectId: string | null;
  resourceId: string | null;
};

export function codingEventScopeFromContract(
  contract: SurfaceContract,
  overrides: Omit<CodingEventScope, "bus"> = {},
): CodingEventScope {
  const sessionId =
    overrides.sessionId ??
    (contract.capabilities.session.available
      ? contract.capabilities.session.sessionId
      : null) ??
    stringValue(contract.params.sessionId);
  const projectId =
    overrides.projectId ??
    (contract.capabilities.project.available
      ? contract.capabilities.project.projectId
      : null) ??
    stringValue(contract.params.projectId);
  const resourceId =
    overrides.resourceId ?? stringValue(contract.params.resourceId) ?? null;
  return {
    bus: contract.bus,
    compositionId:
      overrides.compositionId ??
      compositionIdForCodingScope(projectId, sessionId),
    sourceSurfaceId:
      overrides.sourceSurfaceId ?? contract.identity.surfaceId,
    sessionId,
    projectId,
    resourceId,
  };
}

export function dispatchCodingEvent<T>(
  name: string,
  detail: T,
  scope: CodingEventScope = {},
): void {
  const eventScope = normalizeScope(scope);
  if (scope.bus) {
    scope.bus.publish({
      type: name,
      compositionId: eventScope.compositionId,
      sourceSurfaceId: eventScope.sourceSurfaceId ?? undefined,
      sessionId: eventScope.sessionId,
      projectId: eventScope.projectId,
      resourceId: eventScope.resourceId,
      payload: detail,
    });
    return;
  }
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent(name, {
      detail: {
        __codingScopedEvent: true,
        payload: detail,
        scope: eventScope,
      } satisfies WindowCodingEventDetail<T>,
    }),
  );
}

export function listenCodingEvent<T>(
  name: string,
  handler: (detail: T) => void,
  scope: CodingEventScope = {},
): () => void {
  const expectedScope = normalizeScope(scope);
  if (scope.bus) {
    return scope.bus.subscribe<T>(name, (event) => {
      if (!scopeMatches(expectedScope, event, event.payload)) return;
      handler(event.payload);
    });
  }
  if (typeof window === "undefined") return () => {};
  const listener = (event: Event) => {
    if (!(event instanceof CustomEvent)) return;
    const detail = normalizeWindowDetail<T>(event.detail);
    if (!scopeMatches(expectedScope, detail.scope, detail.payload)) return;
    handler(detail.payload);
  };
  window.addEventListener(name, listener);
  return () => window.removeEventListener(name, listener);
}

function normalizeWindowDetail<T>(detail: unknown): {
  payload: T;
  scope: Omit<CodingEventScope, "bus">;
} {
  if (
    detail &&
    typeof detail === "object" &&
    "__codingScopedEvent" in detail &&
    (detail as { __codingScopedEvent?: unknown }).__codingScopedEvent === true
  ) {
    const scoped = detail as WindowCodingEventDetail<T>;
    return {
      payload: scoped.payload,
      scope: scoped.scope ?? {},
    };
  }
  const payload = detail as T;
  return {
    payload,
    scope: {
      sessionId: payloadString(payload, "sessionId"),
      projectId: payloadString(payload, "projectId"),
      resourceId: payloadString(payload, "resourceId"),
    },
  };
}

function normalizeScope(
  scope: CodingEventScope,
): NormalizedCodingEventScope {
  const sessionId = scope.sessionId ?? null;
  const projectId = scope.projectId ?? null;
  return {
    compositionId:
      scope.compositionId ?? compositionIdForCodingScope(projectId, sessionId),
    sourceSurfaceId: scope.sourceSurfaceId ?? null,
    sessionId,
    projectId,
    resourceId: scope.resourceId ?? null,
  };
}

function scopeMatches(
  expected: NormalizedCodingEventScope,
  actual: Partial<Omit<CodingEventScope, "bus">>,
  payload: unknown,
): boolean {
  return (
    fieldMatches(expected.compositionId, actual.compositionId) &&
    fieldMatches(
      expected.sessionId,
      actual.sessionId ?? payloadString(payload, "sessionId"),
    ) &&
    fieldMatches(
      expected.projectId,
      actual.projectId ?? payloadString(payload, "projectId"),
    ) &&
    fieldMatches(
      expected.resourceId,
      actual.resourceId ?? payloadString(payload, "resourceId"),
    )
  );
}

function fieldMatches(
  expected: string | null,
  actual: string | null | undefined,
): boolean {
  if (!expected) return true;
  return actual === expected;
}

function compositionIdForCodingScope(
  projectId: string | null | undefined,
  sessionId: string | null | undefined,
): string {
  return `project-coding:${projectId || "project"}:${sessionId || "session"}`;
}

function payloadString(payload: unknown, key: string): string | null {
  if (!payload || typeof payload !== "object" || !(key in payload)) return null;
  return stringValue((payload as Record<string, unknown>)[key]);
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}
