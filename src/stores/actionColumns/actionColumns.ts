// The board's columns (C37 "Columns"): project data keyed by (project scope,
// column id), scope "" for tickets with no project. Lens meaning comes from a
// column's KIND, never its name, so progress, open or done, totals and the
// assistant keep working whatever the user calls a column.
//
// The cache is keyed by SOURCE INSTANCE (the runtime that read it) and scope.
// Only the current source's entries are shown: a replaced runtime's late
// answer lands in its own entry and never shows. Each entry knows its state:
// "loaded" (authoritative), "pending" (not read yet: the built-ins stand in,
// provisionally) or "unavailable" (the read failed: nothing stands in as
// authoritative; a ticket of an unknown column is unplaced). Reads and writes
// are fenced: a write's answer wins over any read issued before it resolved.
// Surfaces retain the scopes they show (`useActionColumns`,
// `useActionColumnScopes`); retained scopes are re-read on every Action Board
// change through the Action Board store's one listener (C38).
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
const BUILT_IN_KIND = new Map(BUILT_INS.map(([id, , kind]) => [id, kind] as const));

export function builtInColumns(scope: string): ActionColumnsResult {
  return {
    project_scope: scope,
    columns: BUILT_INS.map(([id, name, kind], position) => ({ id, project_scope: scope, name, kind, colour: "", position })),
    fallback_id: "todo",
  };
}

export type ActionColumnsState = "loaded" | "pending" | "unavailable";

type ColumnsSource = Pick<
  LensRuntimeContract["actionItems"],
  "listColumns" | "createColumn" | "updateColumn" | "reorderColumns" | "deleteColumn" | "setColumnFallback"
>;

type Entry = {
  result: ActionColumnsResult | null;
  state: ActionColumnsState;
  /** Operations issued on this entry (reads and writes). */
  issued: number;
  /** Answers of operations issued at or before this are stale. */
  fence: number;
};

const bySource = new WeakMap<ColumnsSource, Map<string, Entry>>();
// The source surfaces show: the one the most recent hook bound.
let currentSource: ColumnsSource | null = null;
const listeners = new Set<() => void>();
let revision = 0;

function changed() {
  revision += 1;
  for (const listener of [...listeners]) listener();
}

function entryOf(source: ColumnsSource, scope: string): Entry {
  let scopes = bySource.get(source);
  if (!scopes) {
    scopes = new Map();
    bySource.set(source, scopes);
  }
  let entry = scopes.get(scope);
  if (!entry) {
    entry = { result: null, state: "pending", issued: 0, fence: 0 };
    scopes.set(scope, entry);
  }
  return entry;
}

function bind(source: ColumnsSource | null) {
  // During render: never notify here (reads of the new source notify when they land).
  if (source) currentSource = source;
}

function currentEntry(scope: string): Entry | null {
  return currentSource ? bySource.get(currentSource)?.get(scope) ?? null : null;
}

/** How authoritative a scope's columns are for the current source. */
export function columnsState(scope: string): ActionColumnsState {
  return currentEntry(scope)?.state ?? "pending";
}

/** A scope's columns: as read, or the built-ins standing in until then (see `columnsState`). */
export function columnsFor(scope: string): ActionColumnsResult {
  return currentEntry(scope)?.result ?? builtInColumns(scope);
}

/** A read: shown only when nothing newer (a write's answer) was published since it was issued. */
function read(source: ColumnsSource, scope: string) {
  const entry = entryOf(source, scope);
  const ticket = ++entry.issued;
  source.listColumns(scope).then(
    (result) => {
      if (ticket <= entry.fence) return;
      entry.fence = ticket;
      entry.result = result;
      entry.state = "loaded";
      if (source === currentSource) changed();
    },
    () => {
      if (ticket <= entry.fence || entry.result) return;
      entry.state = "unavailable";
      if (source === currentSource) changed();
    },
  );
}

/** A write's answer is the committed state: it wins over every read issued before it resolved. */
function written(source: ColumnsSource, scope: string, result: ActionColumnsResult) {
  const entry = entryOf(source, scope);
  entry.fence = entry.issued;
  entry.result = result;
  entry.state = "loaded";
  if (source === currentSource) changed();
}

export function itemScope(item: { egregoreProjectId?: string | null }): string {
  return item.egregoreProjectId || "";
}

/** The column a ticket is in (its scope's), or null when the scope does not know it. */
export function actionColumnOf(item: { status: string; egregoreProjectId?: string | null }): ActionColumn | null {
  return columnsFor(itemScope(item)).columns.find((column) => column.id === item.status) ?? null;
}

/**
 * What the ticket's column means, only when that is known: its scope's
 * columns are loaded, or (until then) it is a built-in id. Null: unknown.
 */
export function knownItemKind(item: { status: string; egregoreProjectId?: string | null }): ActionColumnKind | null {
  const scope = itemScope(item);
  if (columnsState(scope) !== "loaded") return BUILT_IN_KIND.get(item.status) ?? null;
  const board = columnsFor(scope);
  const column = board.columns.find((entry) => entry.id === item.status)
    ?? board.columns.find((entry) => entry.id === board.fallback_id);
  return column?.kind ?? null;
}

/** What the ticket's column means for counting: its kind, an unknown one counted as not started (open). */
export function itemKind(item: { status: string; egregoreProjectId?: string | null }): ActionColumnKind {
  return knownItemKind(item) ?? "not_started";
}

export const isDone = (item: { status: string; egregoreProjectId?: string | null }) => itemKind(item) === "done";
export const isDropped = (item: { status: string; egregoreProjectId?: string | null }) => itemKind(item) === "dropped";
/** Neither done nor dropped. */
export const isOpen = (item: { status: string; egregoreProjectId?: string | null }) => !isDone(item) && !isDropped(item);

/**
 * Stories and subtasks (C37): the tickets every total counts, stories and
 * standalone tickets, never subtasks too. A subtask whose story is not in
 * `all` (a legacy edge) counts as its own ticket.
 */
export function countedActionItems<T extends { id: string; parent_id?: string | null }>(items: readonly T[], all: readonly T[] = items): T[] {
  const ids = new Set(all.map((item) => item.id));
  return items.filter((item) => !item.parent_id || !ids.has(item.parent_id));
}

/** The first column of a kind in a scope (for a "done" shortcut), or null. */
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

export type ActionColumnsAdmin = {
  create(input: ActionColumnCreateInput): Promise<ActionColumnsResult>;
  update(id: string, patch: ActionColumnUpdateInput): Promise<ActionColumnsResult>;
  reorder(ids: string[]): Promise<ActionColumnsResult>;
  remove(id: string, destinationId: string): Promise<ActionColumnsResult>;
  setFallback(id: string): Promise<ActionColumnsResult>;
};

const unavailable = () => Promise.reject(new Error("Columns are not available in this window."));

// Scopes mounted surfaces show, per source, counted.
const retained = new WeakMap<ColumnsSource, Map<string, number>>();

/** Re-read every scope the current source's surfaces show (the Action Board store calls this on each change event). */
export function refreshActionColumns(): void {
  if (!currentSource) return;
  for (const scope of retained.get(currentSource)?.keys() ?? []) read(currentSource, scope);
}

function retain(source: ColumnsSource, scopes: readonly string[]): () => void {
  let counts = retained.get(source);
  if (!counts) {
    counts = new Map();
    retained.set(source, counts);
  }
  for (const scope of scopes) {
    const count = counts.get(scope) ?? 0;
    counts.set(scope, count + 1);
    if (count === 0 || entryOf(source, scope).state !== "loaded") read(source, scope);
  }
  return () => {
    for (const scope of scopes) {
      const count = (counts!.get(scope) ?? 1) - 1;
      if (count <= 0) counts!.delete(scope);
      else counts!.set(scope, count);
    }
  };
}

function useColumnsSource(enabled: boolean): ColumnsSource | null {
  const runtime = useLensRuntimeOptional();
  const source: ColumnsSource | null = enabled && runtime?.actionItems?.listColumns ? runtime.actionItems : null;
  // Bound during render so the first paint already reads this source's entries.
  bind(source);
  return source;
}

/**
 * The columns of every scope a surface shows (a global board, a list, the
 * filters, the assistant): read when first shown and on every change.
 */
export function useActionColumnScopes(scopes: readonly string[], enabled = true): void {
  const source = useColumnsSource(enabled);
  useActionColumnsRevision();
  const key = [...new Set(scopes)].sort().join("\u0000");
  const unique = useMemo(() => (scopes.length === 0 ? [] : key.split("\u0000")), [key, scopes.length === 0]);
  useEffect(() => {
    if (!source) return;
    return retain(source, unique);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [source, unique]);
}

/**
 * One scope's columns, kept current (read on mount and on every Action Board
 * change), its state, and the administration verbs (the board's own door). A
 * write publishes the backend's answer, fenced against older reads; a
 * refusal rejects unchanged.
 */
export function useActionColumns(
  scope: string,
  enabled = true,
): ActionColumnsResult & { admin: ActionColumnsAdmin; state: ActionColumnsState } {
  const source = useColumnsSource(enabled);
  useActionColumnsRevision();

  useEffect(() => {
    if (!source) return;
    return retain(source, [scope]);
  }, [source, scope]);

  const admin = useMemo<ActionColumnsAdmin>(() => {
    if (!source) return { create: unavailable, update: unavailable, reorder: unavailable, remove: unavailable, setFallback: unavailable };
    const write = (pending: Promise<ActionColumnsResult>) => {
      entryOf(source, scope).issued += 1;
      return pending.then((result) => {
        written(source, scope, result);
        return result;
      });
    };
    return {
      create: (input) => write(source.createColumn(scope, input)),
      update: (id, patch) => write(source.updateColumn(scope, id, patch)),
      reorder: (ids) => write(source.reorderColumns(scope, ids)),
      remove: (id, destinationId) => write(source.deleteColumn(scope, id, destinationId)),
      setFallback: (id) => write(source.setColumnFallback(scope, id)),
    };
  }, [source, scope]);

  return { ...columnsFor(scope), admin, state: source ? columnsState(scope) : "unavailable" };
}

// A test publishes as a read of a fixed source would.
let testSource = {} as ColumnsSource;

export const __actionColumnsTest = {
  reset() {
    currentSource = null;
    testSource = {} as ColumnsSource;
    changed();
  },
  /** Load a scope's columns as the current source (binds a fixed test source when none is bound). */
  publish(result: ActionColumnsResult) {
    const source = currentSource ?? testSource;
    currentSource = source;
    const entry = entryOf(source, result.project_scope);
    entry.fence = ++entry.issued;
    entry.result = result;
    entry.state = "loaded";
    changed();
  },
};
