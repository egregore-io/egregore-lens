import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { PluginContext } from "@lens/plugin";

export type State = "running" | "passed" | "failed" | "not_run";
export type Entry = Readonly<{
  id: string; itemId: string; source: string; kind: string; key: string; label: string; by: string; byName: string; state: State;
  startedAt: number; finishedAt: number | null; durationS: number | null; logPath: string | null; commit: string | null; revision: number;
}>;
export type Strip = Readonly<{ running: number; last: "passed" | "failed" | null; recent: readonly State[]; lastAt: number | null }>;
export type Commit = Readonly<{ oid: string; at: number; text: string; repo: string }>;
type Page = { entries: Entry[]; total: number; running: number; nextCursor?: string };
type Change = { itemId: string; entry: Entry; strip: Strip };

const LANE = "lens.activity/entries";
const PAGE = 80;
/** "Earlier" reads on until everything is there, or this much. */
const MOST = 1000;

/** What the windows' cards and open tickets know. One reading when somebody looks, and changes from the plugin's own lane. */
export function createActivityStore({ backend, lanes }: Pick<PluginContext, "backend" | "lanes">) {
  let strips: ReadonlyMap<string, Strip> = new Map();
  let lane: { close(): void } | null = null;
  let visit = 0;
  const lookers = new Set<() => void>();
  const listeners = new Set<(change: Change | null) => void>();
  const say = () => { for (const looker of [...lookers]) looker(); };

  async function read(mine: number) {
    const changed = new Map<string, Strip>();
    const keep = (change: Change | null) => { if (change) changed.set(change.itemId, change.strip); };
    listeners.add(keep);
    try {
      const result = await backend.invoke<{ strips: Record<string, Strip> }>("strips", {}, { read: true });
      if (mine !== visit) return;
      // What changed while it was read is newer than the answer.
      strips = new Map([...Object.entries(result.strips), ...changed]);
      say();
    } catch {
      // Without them the cards are as they are without the plugin; the next change or gap brings them.
    } finally {
      listeners.delete(keep);
    }
  }

  function open() {
    const mine = ++visit;
    void read(mine);
    void lanes?.subscribe(LANE, (event) => {
      const change = event.payload as Change;
      if (mine !== visit || !change?.itemId || !change.entry) return;
      strips = new Map(strips).set(change.itemId, change.strip);
      for (const listener of [...listeners]) listener(change);
      say();
    }, { onGap: () => {
      if (mine !== visit) return;
      void read(mine);
      for (const listener of [...listeners]) listener(null);
    } }).then((opened) => {
      if (mine === visit) lane = opened;
      else opened.close();
    }).catch(() => { /* a host without lanes: what was read stands */ });
  }

  function subscribe(looker: () => void) {
    lookers.add(looker);
    if (lookers.size === 1) open();
    return () => {
      lookers.delete(looker);
      // Nobody looks any more: nothing is kept open.
      queueMicrotask(() => {
        if (lookers.size || !visit) return;
        visit += 1;
        lane?.close();
        lane = null;
      });
    };
  }

  return {
    subscribe,
    strip: (itemId: string) => strips.get(itemId),
    /** Each change of one ticket, and null after a gap. */
    listen(itemId: string, listener: (entry: Entry | null) => void) {
      const hear = (change: Change | null) => { if (!change || change.itemId === itemId) listener(change?.entry ?? null); };
      listeners.add(hear);
      return () => { listeners.delete(hear); };
    },
    page: (itemId: string, cursor?: string) => backend.invoke<Page>("entries", { itemId, limit: PAGE, ...(cursor ? { cursor } : {}) }, { read: true }),
    commits: (itemId: string) => backend.invoke<{ commits: Commit[] | null; more: boolean }>("commits", { itemId }, { read: true }),
  };
}
export type ActivityStore = ReturnType<typeof createActivityStore>;

export function useStrip(store: ActivityStore, itemId: string): Strip | undefined {
  const read = () => store.strip(itemId);
  return useSyncExternalStore(store.subscribe, read, read);
}

/** The newer of two readings of one entry stays. */
export function joinEntries(known: readonly Entry[], more: readonly Entry[]): Entry[] {
  const byKey = new Map(known.map((entry) => [entry.key, entry]));
  for (const entry of more) {
    const old = byKey.get(entry.key);
    if (!old || entry.revision >= old.revision || (old.finishedAt === null && entry.finishedAt !== null)) byKey.set(entry.key, entry);
  }
  return [...byKey.values()].sort((a, b) => a.startedAt - b.startedAt || a.key.localeCompare(b.key));
}

type Loaded = { entries: Entry[]; total: number; cursor?: string };

/** A ticket's entries, oldest first, and optionally the plain commits that name it. */
export function useActivity(
  store: ActivityStore,
  itemId: string,
  options?: { includeCommits?: boolean },
) {
  const includeCommits = options?.includeCommits ?? true;
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [commits, setCommits] = useState<{ rows: Commit[] | null; more: boolean } | null>(null);
  const [failed, setFailed] = useState<{ entries?: true; commits?: true }>({});
  const [reading, setReading] = useState(false);
  const [turn, setTurn] = useState(0);
  useEffect(() => {
    let live = true;
    let commitsTurn = 0;
    const readCommits = () => {
      if (!includeCommits) return;
      const mine = ++commitsTurn;
      void store.commits(itemId).then(({ commits: rows, more }) => {
        if (!live || mine !== commitsTurn) return;
        setCommits({ rows, more });
        setFailed(({ entries }) => ({ ...(entries ? { entries } : {}) }));
      }).catch(() => { if (live && mine === commitsTurn) setFailed((old) => ({ ...old, commits: true })); });
    };
    const readEntries = () => void store.page(itemId).then(({ entries, total, nextCursor }) => {
      if (!live) return;
      setFailed(({ commits: also }) => ({ ...(also ? { commits: also } : {}) }));
      setLoaded((old) => {
        const joined = joinEntries(old?.entries ?? [], entries);
        // The cursor of what was read further back still counts.
        return { entries: joined, total: Math.max(total, joined.length), cursor: old && old.entries.length > entries.length ? old.cursor : nextCursor };
      });
    }).catch(() => { if (live) setFailed((old) => ({ ...old, entries: true })); });
    const stay = store.subscribe(() => {});
    const quiet = store.listen(itemId, (entry) => {
      if (entry) setLoaded((old) => {
        const isNew = !old?.entries.some(({ key }) => key === entry.key);
        return { ...(old ?? { total: 0 }), entries: joinEntries(old?.entries ?? [], [entry]), total: (old?.total ?? 0) + (isNew ? 1 : 0) };
      });
      else readEntries();
      readCommits();
    });
    readEntries();
    readCommits();
    return () => { live = false; quiet(); stay(); };
  }, [store, itemId, includeCommits, turn]);

  const readEarlier = useCallback(async () => {
    if (!loaded?.cursor || reading) return;
    setReading(true);
    try {
      let cursor: string | undefined = loaded.cursor;
      const found: Entry[] = [];
      while (cursor && found.length < MOST) {
        const page: Page = await store.page(itemId, cursor);
        found.push(...page.entries);
        cursor = page.nextCursor;
      }
      setLoaded((old) => old && { ...old, entries: joinEntries(old.entries, found), cursor });
    } catch {
      setFailed((old) => ({ ...old, entries: true }));
    } finally {
      setReading(false);
    }
  }, [store, itemId, loaded, reading]);

  return useMemo(() => ({
    entries: loaded?.entries ?? null, total: loaded?.total ?? 0, commits, failed, reading, readEarlier,
    again: () => { setFailed({}); setTurn((at) => at + 1); },
  }), [loaded, commits, failed, reading, readEarlier]);
}
