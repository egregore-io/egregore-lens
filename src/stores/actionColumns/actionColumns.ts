// The board's columns (C37 "Columns"): project data keyed by (project scope,
// column id), scope "" for tickets with no project. Lens meaning comes from a
// column's KIND, never its name, so progress, open or done, totals and the
// assistant keep working whatever the user calls a column.
//
// One core cache per scope, read by every surface through `columnsFor` and
// `itemKind` (extensions reach it through the host); a scope not read yet
// answers with the seven built-ins. The cache is filled by `useActionColumns`
// (the runtime is read there, as for tracks) and re-read on every Action
// Board change event (C38: the payload is not interpreted).
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { useLensRuntimeOptional, type LensRuntimeContract } from "@/runtime";
import type {
  ActionColumn,
  ActionColumnCreateInput,
  ActionColumnKind,
  ActionColumnsResult,
  ActionColumnUpdateInput,
} from "@/runtime/types/projects";

export type { ActionColumn, ActionColumnKind, ActionColumnsResult };

export const ACTION_COLUMN_KINDS: readonly ActionColumnKind[] = ["not_started", "active", "waiting", "review", "done", "dropped"];

export const ACTION_COLUMN_KIND_LABEL: Record<ActionColumnKind, string> = {
  not_started: "Not started",
  active: "In progress",
  waiting: "Waiting",
  review: "Review",
  done: "Done",
  dropped: "Dropped",
};

/** "" is the column's default look; the rest are the project colour tokens (`--lens-project-*`). */
export const ACTION_COLUMN_COLOURS = ["", "red", "orange", "amber", "green", "blue", "indigo", "purple", "pink"] as const;

const BUILT_INS: ReadonlyArray<[string, string, ActionColumnKind]> = [
  ["backlog", "Backlog", "not_started"],
  ["todo", "Todo", "not_started"],
  ["in_progress", "In Progress", "active"],
  ["in_review", "In Review", "review"],
  ["blocked", "Blocked", "waiting"],
  ["done", "Done", "done"],
  ["cancelled", "Cancelled", "dropped"],
];

export function builtInColumns(scope: string): ActionColumnsResult {
  return {
    project_scope: scope,
    columns: BUILT_INS.map(([id, name, kind], position) => ({ id, project_scope: scope, name, kind, colour: "", position })),
    fallback_id: "todo",
  };
}

const cache = new Map<string, ActionColumnsResult>();
const listeners = new Set<() => void>();
let revision = 0;

function publish(result: ActionColumnsResult) {
  cache.set(result.project_scope, result);
  revision += 1;
  for (const listener of [...listeners]) listener();
}

/** A scope's columns: as last read, or the built-ins until then. */
export function columnsFor(scope: string): ActionColumnsResult {
  return cache.get(scope) ?? builtInColumns(scope);
}

export function itemScope(item: { egregoreProjectId?: string | null }): string {
  return item.egregoreProjectId || "";
}

/** The column a ticket is in (its scope's), or null when the scope does not know it. */
export function actionColumnOf(item: { status: string; egregoreProjectId?: string | null }): ActionColumn | null {
  return columnsFor(itemScope(item)).columns.find((column) => column.id === item.status) ?? null;
}

/** What the ticket's column means: its kind (an unknown id reads as the fallback's). */
export function itemKind(item: { status: string; egregoreProjectId?: string | null }): ActionColumnKind {
  const scope = columnsFor(itemScope(item));
  const column = scope.columns.find((entry) => entry.id === item.status)
    ?? scope.columns.find((entry) => entry.id === scope.fallback_id);
  return column?.kind ?? "not_started";
}

export const isDone = (item: { status: string; egregoreProjectId?: string | null }) => itemKind(item) === "done";
export const isDropped = (item: { status: string; egregoreProjectId?: string | null }) => itemKind(item) === "dropped";
/** Neither done nor dropped. */
export const isOpen = (item: { status: string; egregoreProjectId?: string | null }) => !isDone(item) && !isDropped(item);

/** The first column of a kind in a scope (for a "done" shortcut), or null. */
/**
 * Stories and subtasks (C37): the tickets every total counts, stories and
 * standalone tickets, never subtasks too. A subtask whose story is not in
 * `all` (a legacy edge) counts as its own ticket.
 */
export function countedActionItems<T extends { id: string; parent_id?: string | null }>(items: readonly T[], all: readonly T[] = items): T[] {
  const ids = new Set(all.map((item) => item.id));
  return items.filter((item) => !item.parent_id || !ids.has(item.parent_id));
}

export function firstColumnOfKind(scope: string, kind: ActionColumnKind): ActionColumn | null {
  return columnsFor(scope).columns.find((column) => column.kind === kind) ?? null;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Re-renders when any scope's columns change. */
export function useActionColumnsRevision(): number {
  return useSyncExternalStore(subscribe, () => revision, () => revision);
}

type ColumnsSource = Pick<
  LensRuntimeContract["actionItems"],
  "listColumns" | "createColumn" | "updateColumn" | "reorderColumns" | "deleteColumn" | "setColumnFallback"
>;

export type ActionColumnsAdmin = {
  create(input: ActionColumnCreateInput): Promise<ActionColumnsResult>;
  update(id: string, patch: ActionColumnUpdateInput): Promise<ActionColumnsResult>;
  reorder(ids: string[]): Promise<ActionColumnsResult>;
  remove(id: string, destinationId: string): Promise<ActionColumnsResult>;
  setFallback(id: string): Promise<ActionColumnsResult>;
};

const unavailable = () => Promise.reject(new Error("Columns are not available in this window."));

// Scopes a mounted surface shows, with the runtime that reads them. They are
// re-read on every Action Board change through the Action Board store's ONE
// window listener (C38), never a listener of their own.
const retained = new Map<string, { count: number; source: ColumnsSource }>();

function read(scope: string, source: ColumnsSource) {
  source.listColumns(scope).then(publish, () => undefined);
}

/** Re-read every shown scope's columns (called by the Action Board store on each change event). */
export function refreshActionColumns(): void {
  for (const [scope, entry] of retained) read(scope, entry.source);
}

/**
 * One scope's columns, kept current (read on mount and on every Action Board
 * change), and the administration verbs (the board's own door). A write
 * publishes the backend's answer; a refusal rejects unchanged.
 */
export function useActionColumns(scope: string, enabled = true): ActionColumnsResult & { admin: ActionColumnsAdmin } {
  const runtime = useLensRuntimeOptional();
  const source: ColumnsSource | null = enabled && runtime?.actionItems?.listColumns ? runtime.actionItems : null;
  useActionColumnsRevision();

  useEffect(() => {
    if (!source) return;
    const entry = retained.get(scope);
    if (entry) entry.count += 1;
    else retained.set(scope, { count: 1, source });
    read(scope, source);
    return () => {
      const current = retained.get(scope);
      if (!current) return;
      current.count -= 1;
      if (current.count <= 0) retained.delete(scope);
    };
  }, [source, scope]);

  const admin = useMemo<ActionColumnsAdmin>(() => {
    if (!source) return { create: unavailable, update: unavailable, reorder: unavailable, remove: unavailable, setFallback: unavailable };
    const write = (pending: Promise<ActionColumnsResult>) => pending.then((result) => { publish(result); return result; });
    return {
      create: (input) => write(source.createColumn(scope, input)),
      update: (id, patch) => write(source.updateColumn(scope, id, patch)),
      reorder: (ids) => write(source.reorderColumns(scope, ids)),
      remove: (id, destinationId) => write(source.deleteColumn(scope, id, destinationId)),
      setFallback: (id) => write(source.setColumnFallback(scope, id)),
    };
  }, [source, scope]);

  return { ...columnsFor(scope), admin };
}

export const __actionColumnsTest = {
  reset() {
    cache.clear();
    revision += 1;
    for (const listener of [...listeners]) listener();
  },
  publish,
};
