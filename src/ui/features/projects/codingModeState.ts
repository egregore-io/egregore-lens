import { useEffect, useState } from "react";
import {
  activeWorkbenchViewIdFromSnapshot,
  WORKBENCH_VIEW_DEACTIVATED_EVENT,
} from "@/ui/workbench/routing";

export const PROJECT_CODING_MODE_EVENT = "lens:project-coding-mode-changed";
export const PROJECT_CODING_WORKBENCH_VIEW_ID = "coding";

export type ProjectCodingModeRecord = {
  enteredAt: number;
  projectId: string;
  sessionId: string;
};

const STORAGE_KEY = "lens.project-coding-mode.v1";

export function enterProjectCodingMode(record: {
  projectId: string;
  sessionId: string;
}): ProjectCodingModeRecord {
  const next: ProjectCodingModeRecord = {
    enteredAt: Date.now(),
    projectId: record.projectId,
    sessionId: record.sessionId,
  };
  writeRecords({
    ...readRecords(),
    [record.sessionId]: next,
  });
  emitChanged();
  return next;
}

export function exitProjectCodingMode(sessionId: string): void {
  const records = readRecords();
  if (!records[sessionId]) return;
  const next = { ...records };
  delete next[sessionId];
  writeRecords(next);
  emitChanged();
}

export function projectCodingModeRecords(): Record<string, ProjectCodingModeRecord> {
  return readRecords();
}

export function isProjectCodingSession(sessionId: string | null | undefined): boolean {
  return Boolean(sessionId && readRecords()[sessionId]);
}

/** The marker is only a UI hint; the workbench view is the authority. Clear
 * stale records whenever the coding takeover is not actually active — at
 * boot (a record that survived a reload without its view) and whenever the
 * view deactivates through ANY path, not just the surface's Exit button. */
export function reconcileProjectCodingRecords(): void {
  if (activeWorkbenchViewIdFromSnapshot() === PROJECT_CODING_WORKBENCH_VIEW_ID) {
    return;
  }
  if (Object.keys(readRecords()).length === 0) return;
  writeRecords({});
  emitChanged();
}

export function useProjectCodingSessionIds(): Set<string> {
  const [sessionIds, setSessionIds] = useState<Set<string>>(
    () => new Set(Object.keys(readRecords())),
  );
  useEffect(() => {
    const refresh = () => setSessionIds(new Set(Object.keys(readRecords())));
    const onViewDeactivated = (event: Event) => {
      if (
        event instanceof CustomEvent &&
        event.detail?.viewId === PROJECT_CODING_WORKBENCH_VIEW_ID
      ) {
        reconcileProjectCodingRecords();
      }
      refresh();
    };
    reconcileProjectCodingRecords();
    refresh();
    window.addEventListener(PROJECT_CODING_MODE_EVENT, refresh);
    window.addEventListener("storage", refresh);
    window.addEventListener(WORKBENCH_VIEW_DEACTIVATED_EVENT, onViewDeactivated);
    return () => {
      window.removeEventListener(PROJECT_CODING_MODE_EVENT, refresh);
      window.removeEventListener("storage", refresh);
      window.removeEventListener(
        WORKBENCH_VIEW_DEACTIVATED_EVENT,
        onViewDeactivated,
      );
    };
  }, []);
  return sessionIds;
}

export function useProjectCodingSession(sessionId: string | null | undefined): boolean {
  const sessionIds = useProjectCodingSessionIds();
  return Boolean(sessionId && sessionIds.has(sessionId));
}

function readRecords(): Record<string, ProjectCodingModeRecord> {
  if (typeof window === "undefined") return {};
  try {
    const parsed = JSON.parse(window.localStorage.getItem(STORAGE_KEY) || "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, ProjectCodingModeRecord> = {};
    for (const [sessionId, value] of Object.entries(parsed)) {
      if (!value || typeof value !== "object") continue;
      const record = value as Partial<ProjectCodingModeRecord>;
      if (
        typeof sessionId !== "string" ||
        typeof record.projectId !== "string" ||
        typeof record.sessionId !== "string"
      ) {
        continue;
      }
      out[sessionId] = {
        enteredAt:
          typeof record.enteredAt === "number" && Number.isFinite(record.enteredAt)
            ? record.enteredAt
            : Date.now(),
        projectId: record.projectId,
        sessionId: record.sessionId,
      };
    }
    return out;
  } catch {
    return {};
  }
}

function writeRecords(records: Record<string, ProjectCodingModeRecord>): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(records));
  } catch {
    // UI marker only; failing to persist must not block opening Coding Mode.
  }
}

function emitChanged(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(PROJECT_CODING_MODE_EVENT));
}
