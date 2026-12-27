// One store for each project: two weeks of its tickets' records. It is read
// once and then follows the board's own change event; only what is new since
// then is read again.
import { useCallback, useMemo, useSyncExternalStore } from "react";
import { LENS_ACTION_ITEMS_REFRESH_EVENT } from "@/lib/protocol";
import { useLensRuntimeOptional } from "@/runtime";
import { listProjectActivity, useActionColumnsRevision } from "@/ui/extensions/host";
import { CHANGE_DAYS, changesOf, dayStart, type Change, type ChangeEntry } from "./changes";

const KINDS = ["status_change", "ticket_created", "ticket_closed"] as const;
const PAGE = 100;
/** Longer histories stay cut, and the days before the cut are said to be unknown. */
const MOST_PAGES = 30;

type Snapshot = Readonly<{ state: "loading" | "ready" | "failed"; entries: readonly ChangeEntry[]; since: number }>;
type Store = {
  value: Snapshot;
  listeners: Set<() => void>;
  reading: Promise<void> | null;
  again: boolean;
  stop?: () => void;
};

const EMPTY: Snapshot = { state: "loading", entries: [], since: 0 };
const perSource = new WeakMap<object, Map<string, Store>>();
const nowhere = {};

function storeOf(source: object, projectId: string): Store {
  const stores = perSource.get(source) ?? new Map<string, Store>();
  perSource.set(source, stores);
  const store = stores.get(projectId) ?? { value: EMPTY, listeners: new Set(), reading: null, again: false };
  stores.set(projectId, store);
  return store;
}

/** The records of one kind since `from`, up to one that is known already. */
async function readKind(projectId: string, kind: string, from: number, known: ReadonlySet<string>) {
  const rows: ChangeEntry[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < MOST_PAGES; page++) {
    const read: Awaited<ReturnType<typeof listProjectActivity>> = await listProjectActivity({
      project_id: projectId, kind, limit: PAGE, include_facets: false, ...(cursor ? { before_cursor: cursor } : {}),
    });
    rows.push(...read.items.filter(item => item.kind === kind && item.created_at >= from));
    const last = read.items.at(-1);
    if (!read.has_more || !read.next_cursor || !last || last.created_at < from || read.items.some(item => known.has(item.id))) {
      return { rows, since: from };
    }
    cursor = read.next_cursor;
  }
  return { rows, since: rows.at(-1)?.created_at ?? from };
}

function read(store: Store, projectId: string): Promise<void> {
  if (store.reading) {
    store.again = true;
    return store.reading;
  }
  const from = dayStart(Date.now(), CHANGE_DAYS - 1);
  const known = new Map(store.value.entries.filter(row => row.created_at >= from).map(row => [row.id, row]));
  const ids = new Set(known.keys());
  store.reading = Promise.all(KINDS.map(kind => readKind(projectId, kind, from, ids))).then(parts => {
    for (const row of parts.flatMap(part => part.rows)) known.set(row.id, row);
    const since = Math.max(ids.size ? store.value.since : 0, ...parts.map(part => part.since));
    if (known.size !== ids.size || store.value.state !== "ready" || since !== store.value.since || ids.size !== store.value.entries.length) {
      store.value = { state: "ready", entries: [...known.values()], since };
    }
  }, () => {
    // What was read before stays. Without anything the card says that it could not be read.
    if (store.value.state !== "ready") store.value = { ...store.value, state: "failed" };
  }).then(() => {
    store.reading = null;
    store.listeners.forEach(tell => tell());
    if (!store.again) return;
    store.again = false;
    if (store.listeners.size) void read(store, projectId);
  });
  return store.reading;
}

function follow(store: Store, projectId: string, tell: () => void) {
  store.listeners.add(tell);
  if (!store.stop) {
    const changed = (event: Event) => {
      const { projectId: id, projectScope } = (event as CustomEvent).detail ?? {};
      const scope = id ?? projectScope;
      if (typeof scope !== "string" || scope === projectId) void read(store, projectId);
    };
    window.addEventListener(LENS_ACTION_ITEMS_REFRESH_EVENT, changed);
    store.stop = () => window.removeEventListener(LENS_ACTION_ITEMS_REFRESH_EVENT, changed);
    void read(store, projectId);
  }
  return () => {
    store.listeners.delete(tell);
    if (store.listeners.size) return;
    store.stop?.();
    store.stop = undefined;
  };
}

export type ProjectChanges = Readonly<{ state: Snapshot["state"]; rows: readonly Change[]; since: number; retry(): void }>;

export function useProjectChanges(projectId: string): ProjectChanges {
  const source = useLensRuntimeOptional()?.projects ?? nowhere;
  const store = storeOf(source, projectId);
  const watch = useCallback((tell: () => void) => follow(store, projectId, tell), [store, projectId]);
  const value = useSyncExternalStore(watch, () => store.value, () => EMPTY);
  // A stage may be renamed or get another meaning: the records are then read as the board now has it.
  const columns = useActionColumnsRevision();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const rows = useMemo(() => changesOf(value.entries, projectId), [value.entries, projectId, columns]);
  const retry = useCallback(() => {
    store.value = { ...store.value, state: "loading" };
    store.listeners.forEach(tell => tell());
    void read(store, projectId);
  }, [store, projectId]);
  return { state: value.state, rows, since: value.since, retry };
}
