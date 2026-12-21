// The board's columns (C37 "Columns"): project data keyed by (project scope,
// column id), scope "" for tickets with no project. Lens meaning comes from a
// column's KIND, never its name, so progress, open or done, totals and the
// assistant keep working whatever the user calls a column.
//
// The cache is keyed by VISIT (one runtime installation: a new one on every
// install, the same runtime again included) and scope.
// Only the current visit's entries are shown: a retired visit's late
// answer publishes nothing and starts nothing. Each entry knows its state:
// "loaded" (authoritative), "pending" (not read yet: the built-ins stand in,
// provisionally) or "unavailable" (the read failed: nothing stands in as
// authoritative; a ticket of an unknown column is unplaced). Reads and writes
// are fenced: a write's answer wins over any read issued before it resolved.
// Surfaces retain the scopes they show (`useActionColumns`,
// `useActionColumnScopes`); retained scopes are re-read on every Action Board
// change through the Action Board store's one listener (C38).
import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { lensRuntimeVisit, useLensRuntimeOptional, type LensRuntimeContract } from "@/runtime";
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
  /** The last columns this visit answered for the scope (kept for display while its authority lapses). */
  result: ActionColumnsResult | null;
  /** loaded: `result` is current authority; pending: never read; unavailable: the last read failed. */
  state: ActionColumnsState;
  /** Operations issued on this entry, numbered in order (reads and writes). */
  issued: number;
  /** Only overlapping retainers share this read. A change always starts a newer one. */
  reading?: number;
  /** The number of the operation whose answer is shown; an older answer never replaces it. */
  shown: number;
  /** Writes sent and not answered: a read issued meanwhile may predate their commit. */
  writing: number;
  /** A read dropped because it was issued during a write carried data: read again once writes settle. */
  deferred: boolean;
  /** Coalesce refresh events arriving while a listColumns read is already in flight. */
  pendingRefresh?: boolean;
};

/**
 * One runtime installation's columns (board split (a)): the
 * source it reads and writes and, per scope, its entries and how many mounted
 * surfaces show them. A new installation is a new visit, the same runtime
 * installed again included (A to B to A): a former visit's late answer, read
 * or write, publishes nothing and starts nothing.
 */
type Visit = {
  source: ColumnsSource;
  generation: number;
  entries: Map<string, Entry>;
  retained: Map<string, number>;
};

let visit: Visit | null = null;
// The visit surfaces show. "none": a bound runtime has no columns door, so
// nothing is authoritative and no former runtime's columns may show.
let currentVisit: Visit | "none" | null = null;
const listeners = new Set<() => void>();
let revision = 0;

function changed() {
  revision += 1;
  for (const listener of [...listeners]) listener();
}

/** The visit of `source` in the current installation (a new one when either changed). */
function visitOf(source: ColumnsSource): Visit {
  const generation = lensRuntimeVisit();
  if (!visit || visit.source !== source || visit.generation !== generation) {
    visit = { source, generation, entries: new Map(), retained: new Map() };
  }
  return visit;
}

/** Still the installation it started in, and still the visit surfaces show. */
function live(owner: Visit): boolean {
  return owner.generation === lensRuntimeVisit() && currentVisit === owner;
}

function entryOf(owner: Visit, scope: string): Entry {
  let entry = owner.entries.get(scope);
  if (!entry) {
    entry = { result: null, state: "pending", issued: 0, shown: 0, writing: 0, deferred: false };
    owner.entries.set(scope, entry);
  }
  return entry;
}

function currentEntry(scope: string): Entry | null {
  if (!currentVisit || currentVisit === "none" || currentVisit.generation !== lensRuntimeVisit()) return null;
  return currentVisit.entries.get(scope) ?? null;
}

/** How authoritative a scope's columns are for the current visit. */
export function columnsState(scope: string): ActionColumnsState {
  if (currentVisit === "none") return "unavailable";
  return currentEntry(scope)?.state ?? "pending";
}

/**
 * A scope's columns: the current visit's last answer, or the built-ins
 * standing in (see `columnsState`). A retired visit's answers never show.
 */
export function columnsFor(scope: string): ActionColumnsResult {
  return currentEntry(scope)?.result ?? builtInColumns(scope);
}

/** Show an answer of operation `ticket` unless a later operation's answer is already shown. */
function publish(owner: Visit, entry: Entry, ticket: number, result: ActionColumnsResult) {
  if (!live(owner) || ticket <= entry.shown) return;
  entry.shown = ticket;
  entry.result = result;
  entry.state = "loaded";
  changed();
}

/**
 * A read, ordered with every other operation on its entry:
 * - its answer, success OR failure, shows only when no later operation's
 *   answer already does (a newer failure keeps authority away from an older
 *   late success; an older failure never takes it from a newer answer);
 * - a read issued while a write was in flight may predate that commit: its
 *   failure is ignored, its data is not shown but marks the entry to be read
 *   again once the writes settle (an external change it carried is not lost,
 *   whether the write is acknowledged or refused);
 * - a retired visit's answer does nothing at all.
 */
function read(owner: Visit, scope: string) {
  if (!live(owner)) return;
  const entry = entryOf(owner, scope);
  if (entry.reading !== undefined) {
    entry.pendingRefresh = true;
    return;
  }
  const ticket = ++entry.issued;
  const duringWrite = entry.writing > 0;
  entry.reading = ticket;
  entry.pendingRefresh = false;
  const drainPending = () => {
    if (entry.reading !== undefined || !entry.pendingRefresh || !live(owner)) return;
    entry.pendingRefresh = false;
    read(owner, scope);
  };
  Promise.resolve(owner.source.listColumns(scope)).then(
    (result) => {
      if (entry.reading === ticket) entry.reading = undefined;
      if (!live(owner)) return;
      if (duringWrite) {
        entry.deferred = true;
        if (entry.writing === 0) settle(owner, scope, entry);
        return;
      }
      if (!result || !Array.isArray(result.columns)) {
        drainPending();
        return;
      }
      publish(owner, entry, ticket, result);
      drainPending();
    },
    () => {
      if (entry.reading === ticket) entry.reading = undefined;
      if (!live(owner) || duringWrite || ticket <= entry.shown) {
        drainPending();
        return;
      }
      entry.shown = ticket;
      entry.state = "unavailable";
      changed();
      drainPending();
    },
  );
}

/** When the last write settles, a deferred read is made again (fresh, after every commit), on a live visit only. */
function settle(owner: Visit, scope: string, entry: Entry) {
  if (entry.writing > 0 || !entry.deferred || !live(owner)) return;
  entry.deferred = false;
  read(owner, scope);
}

const SWITCHED = "Lens switched to another runtime before this was sent: nothing was changed. Do it again here.";

/**
 * A write: sent only from a live visit, numbered when sent; its answer shows
 * unless a later operation's answer already does or the visit was retired
 * meanwhile (it then resolves with its true outcome and starts nothing). A
 * refused write changes nothing it would have shown and invents no
 * authority; either way a read deferred by it is made again.
 */
function write(owner: Visit, scope: string, send: () => Promise<ActionColumnsResult>): Promise<ActionColumnsResult> {
  if (!live(owner)) return Promise.reject(new Error(SWITCHED));
  const entry = entryOf(owner, scope);
  const ticket = ++entry.issued;
  entry.writing += 1;
  let pending: Promise<ActionColumnsResult>;
  try {
    pending = Promise.resolve(send());
  } catch (error) {
    pending = Promise.reject(error);
  }
  return pending.then(
    (result) => {
      entry.writing -= 1;
      publish(owner, entry, ticket, result);
      settle(owner, scope, entry);
      return result;
    },
    (error: unknown) => {
      entry.writing -= 1;
      settle(owner, scope, entry);
      throw error;
    },
  );
}

export function itemScope(item: { egregoreProjectId?: string | null }): string {
  return item.egregoreProjectId || "";
}

/** The column a ticket is in (its scope's), or null when the scope does not know it. */
export function actionColumnOf(item: { status: string; egregoreProjectId?: string | null }): ActionColumn | null {
  const status = item.status;
  const columns = columnsFor(itemScope(item)).columns;
  return columns.find(column => column.id === status)
    ?? (status === "oversight_ready" ? columns.find(column => column.id === "ready") : null)
    ?? null;
}

/**
 * What the ticket's column means, only when that is known: its scope's
 * columns are loaded, or (until then) it is a built-in id. Null: unknown.
 */
export function knownItemKind(item: { status: string; egregoreProjectId?: string | null }): ActionColumnKind | null {
  const scope = itemScope(item);
  if (columnsState(scope) !== "loaded") {
    return item.status === "oversight_ready" ? "review" : BUILT_IN_KIND.get(item.status) ?? null;
  }
  const board = columnsFor(scope);
  const column = actionColumnOf(item)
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

/** What the counting rule reads of a ticket. */
export type MetricsItem = { status: string; egregoreProjectId?: string | null; idea?: boolean | null };

/**
 * THE counting rule (rulings 3, C-114, C-116): a ticket counts in metrics
 * unless it is in Ideas or its column has "Count in metrics" switched off.
 * Every aggregate obeys it alike: the board header, the quick pills, the
 * scope counts, the Overview and the 24-hour report. The ticket stays on
 * the board (an uncounted column) or in Ideas, browseable, either way. A
 * column not read yet, or an id the board lacks, counts (nothing invented).
 */
export function countsInMetrics(item: MetricsItem): boolean {
  if (item.idea) return false;
  return actionColumnOf(item)?.counts_in_metrics !== false;
}

/**
 * The tickets every total counts: stories and standalone tickets, never
 * subtasks too (C37), and only those `countsInMetrics` keeps. A subtask
 * whose story is not in `all` (a legacy edge) counts as its own ticket.
 */
export function countedActionItems<T extends { id: string; parent_id?: string | null } & MetricsItem>(items: readonly T[], all: readonly T[] = items): T[] {
  const ids = new Set(all.map((item) => item.id));
  return items.filter((item) => (!item.parent_id || !ids.has(item.parent_id)) && countsInMetrics(item));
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

/** Re-read every scope the current visit's surfaces show (the Action Board store calls this on each change event). */
export function refreshActionColumns(): void {
  const owner = currentVisit;
  if (!owner || owner === "none" || !live(owner)) return;
  for (const scope of owner.retained.keys()) read(owner, scope);
}

function retain(owner: Visit, scopes: readonly string[]): () => void {
  const counts = owner.retained;
  for (const scope of scopes) {
    const count = counts.get(scope) ?? 0;
    counts.set(scope, count + 1);
    const entry = entryOf(owner, scope);
    if (count === 0 || (entry.state !== "loaded" && !entry.reading)) read(owner, scope);
  }
  return () => {
    for (const scope of scopes) {
      const count = (counts.get(scope) ?? 1) - 1;
      if (count <= 0) counts.delete(scope);
      else counts.set(scope, count);
    }
  };
}

function useColumnsVisit(enabled: boolean): Visit | null {
  const runtime = useLensRuntimeOptional();
  const source: ColumnsSource | null = enabled && runtime?.actionItems?.listColumns ? runtime.actionItems : null;
  // Bound during render (never notifying), so the first paint reads this
  // visit's entries. A runtime without a columns door retires the former
  // visit: nothing of it may show. No runtime at all binds nothing.
  const owner = source ? visitOf(source) : null;
  if (enabled && runtime) currentVisit = owner ?? "none";
  return owner;
}

/**
 * The columns of every scope a surface shows (a global board, a list, the
 * filters, the assistant): read when first shown and on every change.
 *
 * Scopes are diffed incrementally per visit so expanding `[""]` to `["", "p1"]`
 * keeps `""` retained without dropping its refcount to 0 and re-fetching it,
 * while a true unmount still releases all scopes so a later remount re-reads.
 */
export function useActionColumnScopes(scopes: readonly string[], enabled = true): void {
  const owner = useColumnsVisit(enabled);
  useActionColumnsRevision();
  const key = [...new Set(scopes)].sort().join("\u0000");
  const unique = useMemo(() => (scopes.length === 0 ? [] : key.split("\u0000")), [key, scopes.length === 0]);
  const heldRef = useRef<{ owner: Visit | null; releases: Map<string, () => void> }>({
    owner: null,
    releases: new Map(),
  });
  useEffect(() => {
    const held = heldRef.current;
    if (held.owner !== owner) {
      for (const release of held.releases.values()) release();
      held.releases.clear();
      held.owner = owner;
    }
    if (!owner) return;
    const desired = new Set(unique);
    for (const [scope, release] of [...held.releases.entries()]) {
      if (!desired.has(scope)) {
        release();
        held.releases.delete(scope);
      }
    }
    for (const scope of unique) {
      if (!held.releases.has(scope)) {
        held.releases.set(scope, retain(owner, [scope]));
      }
    }
  }, [owner, unique]);
  useEffect(() => {
    return () => {
      const held = heldRef.current;
      for (const release of held.releases.values()) release();
      held.releases.clear();
      held.owner = null;
    };
  }, []);
}

/** The current runtime installation (the visit a column action, a menu or a form belongs to). */
export function actionColumnsVisit(): number {
  return lensRuntimeVisit();
}

/**
 * One scope's columns, kept current (read on mount and on every Action Board
 * change), its state, and the administration verbs (the board's own door),
 * bound to the visit they were made for: after a switch they refuse and send
 * nothing. A write publishes the backend's answer, fenced against older
 * reads; a refusal rejects unchanged.
 */
export function useActionColumns(
  scope: string,
  enabled = true,
): ActionColumnsResult & { admin: ActionColumnsAdmin; state: ActionColumnsState } {
  const owner = useColumnsVisit(enabled);
  useActionColumnsRevision();

  useEffect(() => {
    if (!owner) return;
    return retain(owner, [scope]);
  }, [owner, scope]);

  const admin = useMemo<ActionColumnsAdmin>(() => {
    if (!owner) return { create: unavailable, update: unavailable, reorder: unavailable, remove: unavailable, setFallback: unavailable };
    const { source } = owner;
    return {
      create: (input) => write(owner, scope, () => source.createColumn(scope, input)),
      update: (id, patch) => write(owner, scope, () => source.updateColumn(scope, id, patch)),
      reorder: (ids) => write(owner, scope, () => source.reorderColumns(scope, ids)),
      remove: (id, destinationId) => write(owner, scope, () => source.deleteColumn(scope, id, destinationId)),
      setFallback: (id) => write(owner, scope, () => source.setColumnFallback(scope, id)),
    };
  }, [owner, scope]);

  // Administration needs current authority: retained display data after a failed read is not enough.
  return { ...columnsFor(scope), admin, state: owner ? columnsState(scope) : "unavailable" };
}

// A test publishes as a read of a fixed source would.
let testSource = {} as ColumnsSource;

export const __actionColumnsTest = {
  reset() {
    currentVisit = null;
    visit = null;
    testSource = {} as ColumnsSource;
    changed();
  },
  /** Load a scope's columns as the current visit (binds a fixed test source when none is bound). */
  publish(result: ActionColumnsResult) {
    const owner = currentVisit && currentVisit !== "none" && live(currentVisit) ? currentVisit : visitOf(testSource);
    currentVisit = owner;
    const entry = entryOf(owner, result.project_scope);
    publish(owner, entry, ++entry.issued, result);
    changed();
  },
};
