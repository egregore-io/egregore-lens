// Read state of the lane inbox (card), per viewer. Kept by the plugin
// backend beside the rail unread marks (rail-read-marks.sqlite3, the same
// viewer: the connected Gateway and the PROVED local operator), through
// `inbox_marks` and `inbox_seen`. This tracker asks once per agent chat and
// source, shows opens at once, and records them:
//
// - an answer belongs to the source it was asked under (Gateway, operator
//   and the store's source epoch); a late answer for another source is
//   dropped, and opens made while it was on its way are kept;
// - with no proved operator (or no answer), the inbox still works for this
//   run of the app: its first sight is now and opens are held in memory, so
//   nothing that arrived before is shown as new, and nothing is stored.
import type { InboxReads } from "./laneInbox";
import type { NexusSnapshot } from "./store";
import { isBridgeOnlyAuthority } from "./bridgeAgents";

type Invoke = <T>(command: string, args?: Record<string, unknown>) => Promise<T>;

export type LaneInboxReadsDeps = {
  invoke: Invoke;
  store: { getSnapshot(): NexusSnapshot; subscribe(listener: () => void): () => void };
  now?: () => number;
};

type Entry = {
  reads: InboxReads | null;
  /** Stored by the backend for a proved viewer (else held in memory only). */
  persisted: boolean;
  gateway: string | null;
  agentId: string;
  sessionId: string;
  /** Opens made before the stored state arrived. */
  pendingRead: Set<string>;
  pendingDismissed: Set<string>;
};

function sourceOf(snapshot: NexusSnapshot): {
  key: string;
  gateway: string | null;
  proved: boolean;
  settled: boolean;
  localBridge: boolean;
} {
  const status = snapshot.status;
  const gateway = status?.connected === true && typeof status.gatewayUrl === "string" && status.gatewayUrl
    ? status.gatewayUrl : null;
  const name = status?.localOperatorName;
  const project = status?.localOperatorProject;
  const proved = gateway !== null && typeof name === "string" && !!name.trim() && typeof project === "string" && !!project.trim();
  const errors = (snapshot.errors ?? {}) as Record<string, unknown>;
  const rosterCurrent =
    snapshot.rosterEpoch === undefined ||
    snapshot.rosterEpoch === (snapshot.sourceEpoch ?? 0);
  const settled = Boolean(
    status?.connected === true &&
    !snapshot.statusRetryPending &&
    !snapshot.hydratedFromCache &&
    !snapshot.gatewayOffline &&
    errors.members === undefined &&
    rosterCurrent,
  );
  const localBridge = Boolean(
    status?.recordingMode === "bridge" ||
    (typeof status?.gatewayUrl === "string" && isBridgeOnlyAuthority(status.gatewayUrl)),
  );
  return {
    key: JSON.stringify([gateway, proved ? name : null, proved ? project : null, snapshot.sourceEpoch ?? 0]),
    gateway,
    proved,
    settled,
    localBridge,
  };
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && item.length > 0) : [];
}

/** How long one dating request may take before its items count as undatable. */
export const INBOX_TIMES_TIMEOUT_MS = 20_000;

export class LaneInboxReads {
  private readonly listeners = new Set<() => void>();
  private readonly entries = new Map<string, Entry>();
  private lastSource: string;

  constructor(private readonly deps: LaneInboxReadsDeps) {
    this.lastSource = this.sourceKey;
    deps.store.subscribe(() => {
      const next = this.sourceKey;
      if (next === this.lastSource) return;
      // Another Gateway, operator or epoch: nothing from the last one is
      // shown (entries are keyed by source; the old ones are dropped).
      this.lastSource = next;
      for (const key of [...this.entries.keys()]) {
        if (!key.startsWith(`${next}\u0000`)) this.entries.delete(key);
      }
      this.emit();
    });
  }

  /** The source NOW, read from the store (never a cached copy that a
   * listener has not updated yet). */
  private get sourceKey(): string {
    return sourceOf(this.deps.store.getSnapshot()).key;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private emit(): void {
    for (const listener of [...this.listeners]) listener();
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private key(agentId: string, sessionId: string): string {
    return `${this.sourceKey}\u0000${agentId}\u0000${sessionId}`;
  }

  /** The viewer's read state for this chat, or null while unknown. */
  get(agentId: string, sessionId: string): InboxReads | null {
    return this.entries.get(this.key(agentId, sessionId))?.reads ?? null;
  }

  /** Ask once for this chat under the current source. */
  ensure(agentId: string, sessionId: string): void {
    const key = this.key(agentId, sessionId);
    if (this.entries.has(key)) return;
    const source = sourceOf(this.deps.store.getSnapshot());
    // No Gateway connected yet (Lens is still starting): nothing is known,
    // and no first sight is taken. Asked again once the source is in.
    if (!source.gateway || !source.settled) return;
    const entry: Entry = {
      reads: null, persisted: false, gateway: source.gateway, agentId, sessionId,
      pendingRead: new Set(), pendingDismissed: new Set(),
    };
    this.entries.set(key, entry);
    const local = () => {
      entry.reads = { since: this.now(), anchor: null, read: new Set(entry.pendingRead), dismissed: new Set(entry.pendingDismissed) };
      this.emit();
    };
    if (!source.proved || source.localBridge || isBridgeOnlyAuthority(source.gateway)) {
      local();
      return;
    }
    const askedUnder = this.sourceKey;
    void this.deps.invoke<unknown>("inbox_marks", { expectedGatewayUrl: source.gateway, agentId, sessionId })
      .then((answer) => {
        if (this.sourceKey !== askedUnder || this.entries.get(key) !== entry) return;
        const value = (answer ?? {}) as Record<string, unknown>;
        if (value.state !== "known" || !Number.isSafeInteger(value.since) || value.gatewayUrl !== source.gateway) {
          local();
          return;
        }
        entry.persisted = true;
        const read = new Set([...stringList(value.read), ...entry.pendingRead]);
        const dismissed = new Set([...stringList(value.dismissed), ...entry.pendingDismissed]);
        const anchor = typeof value.anchor === "string" && value.anchor ? value.anchor : null;
        entry.reads = { since: value.since as number, anchor, read, dismissed };
        // Opens made while the answer was on its way are stored now.
        if (entry.pendingRead.size) this.record(entry, [...entry.pendingRead], "read");
        if (entry.pendingDismissed.size) this.record(entry, [...entry.pendingDismissed], "dismissed");
        entry.pendingRead.clear();
        entry.pendingDismissed.clear();
        this.emit();
      })
      .catch(() => {
        if (this.sourceKey !== askedUnder || this.entries.get(key) !== entry) return;
        local();
      });
  }

  /** The viewer opened these items. */
  markRead(agentId: string, sessionId: string, ids: readonly string[]): void {
    this.mark(agentId, sessionId, ids, "read");
  }

  /** Dated items by source: the Gateway's creation time, or null when it
   * could not be read (not asked again in this run). */
  private readonly times = new Map<string, number | null>();
  private readonly asking = new Set<string>();

  private timeKey(id: string): string {
    return `${this.sourceKey}\u0000${id}`;
  }

  /** An item's creation time: undefined until asked, null when undated. */
  timeOf(id: string): number | null | undefined {
    return this.times.get(this.timeKey(id));
  }

  /** Items waiting to be dated, newest first, and the owner to read as. */
  private timeQueue: Array<{ key: string; owner: string; item: { id: string; sender: string | null; thread: string | null } }> = [];
  private timeInFlight = false;

  /** Date the items not yet asked, once each, from the Gateway (the backend
   * keeps what it reads across restarts). Newest first, one batch of 256 in
   * flight at a time, so a long lane never sends a burst at its start. */
  resolveTimes(owner: string, items: readonly { id: string; sender: string | null; thread: string | null }[]): void {
    const source = sourceOf(this.deps.store.getSnapshot());
    if (!source.gateway || !owner || !source.settled || source.localBridge) return;
    const queued = new Set(this.timeQueue.map((entry) => entry.key));
    const fresh: typeof this.timeQueue = [];
    for (let index = items.length - 1; index >= 0; index -= 1) {
      const item = items[index]!;
      const key = this.timeKey(item.id);
      if (this.times.has(key) || this.asking.has(key) || queued.has(key)) continue;
      queued.add(key);
      fresh.push({ key, owner, item });
    }
    if (!fresh.length) return;
    // Newer items go ahead of what was already waiting.
    this.timeQueue = [...fresh, ...this.timeQueue];
    this.pumpTimes();
  }

  private pumpTimes(): void {
    if (this.timeInFlight || !this.timeQueue.length) return;
    const source = sourceOf(this.deps.store.getSnapshot());
    if (!source.gateway || !source.settled) return;
    if (source.localBridge || isBridgeOnlyAuthority(source.gateway)) {
      this.timeQueue = [];
      return;
    }
    const owner = this.timeQueue[0]!.owner;
    const batch: typeof this.timeQueue = [];
    const rest: typeof this.timeQueue = [];
    for (const entry of this.timeQueue) {
      if (batch.length < 256 && entry.owner === owner && entry.key.startsWith(`${this.sourceKey}\u0000`)) batch.push(entry);
      else if (entry.key.startsWith(`${this.sourceKey}\u0000`)) rest.push(entry);
    }
    this.timeQueue = rest;
    if (!batch.length) return;
    const askedUnder = this.sourceKey;
    for (const entry of batch) this.asking.add(entry.key);
    this.timeInFlight = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const answered = this.deps.invoke<unknown>("inbox_times", {
      expectedGatewayUrl: source.gateway, owner,
      items: batch.map(({ item }) => ({ id: item.id, ...(item.sender ? { sender: item.sender } : {}), ...(item.thread ? { thread: item.thread } : {}) })),
    });
    // A request that never answers is given up: the items count as undatable.
    const bounded = Promise.race([
      answered,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("inbox_times timed out")), INBOX_TIMES_TIMEOUT_MS);
      }),
    ]);
    void bounded.then((answer) => {
      const value = (answer ?? {}) as { gatewayUrl?: unknown; times?: Record<string, unknown> };
      if (this.sourceKey !== askedUnder || value.gatewayUrl !== source.gateway) return;
      for (const { item } of batch) {
        const time = value.times?.[item.id];
        this.times.set(this.timeKey(item.id), typeof time === "number" && Number.isSafeInteger(time) && time > 0 ? time : null);
      }
      this.timesVersion += 1;
      this.emit();
    }).catch(() => {
      // Refused or failed: these items are undatable for this run (shown with
      // no time, never guessed), and the lane is told, so nothing waits on
      // them forever.
      if (this.sourceKey !== askedUnder) return;
      for (const { item } of batch) this.times.set(this.timeKey(item.id), null);
      this.timesVersion += 1;
      this.emit();
    }).finally(() => {
      if (timer !== undefined) clearTimeout(timer);
      for (const entry of batch) this.asking.delete(entry.key);
      this.timeInFlight = false;
      this.pumpTimes();
    });
  }

  /** Bumped whenever an item is dated. */
  timesVersion = 0;

  /** The inbox's first sight placed: the newest item it had to show. What
   * came before it is never new. Placed once; never moved. */
  placeAnchor(agentId: string, sessionId: string, id: string): void {
    const entry = this.entries.get(this.key(agentId, sessionId));
    if (!entry?.reads || entry.reads.anchor || !id) return;
    entry.reads = { ...entry.reads, anchor: id };
    if (entry.persisted && entry.gateway) {
      void this.deps.invoke("inbox_seen", {
        expectedGatewayUrl: entry.gateway, agentId, sessionId, items: [id], state: "anchor",
      }).catch((err) => {
        console.warn("[lens.nexus] inbox_seen anchor persistence failed:", err);
      });
    }
    this.emit();
  }

  /** The viewer dismissed a failed delivery (it is read as well). */
  dismiss(agentId: string, sessionId: string, id: string): void {
    this.mark(agentId, sessionId, [id], "dismissed");
  }

  private mark(agentId: string, sessionId: string, ids: readonly string[], state: "read" | "dismissed"): void {
    const entry = this.entries.get(this.key(agentId, sessionId));
    if (!entry) return;
    const reads = entry.reads;
    const fresh = ids.filter((id) => id && (state === "read"
      ? !(reads?.read.has(id) || reads?.dismissed.has(id))
      : !reads?.dismissed.has(id)));
    if (!fresh.length) return;
    if (!reads) {
      for (const id of fresh) (state === "read" ? entry.pendingRead : entry.pendingDismissed).add(id);
      return;
    }
    entry.reads = {
      since: reads.since,
      anchor: reads.anchor ?? null,
      read: new Set([...reads.read, ...fresh]),
      dismissed: state === "dismissed" ? new Set([...reads.dismissed, ...fresh]) : reads.dismissed,
    };
    if (entry.persisted) this.record(entry, fresh, state);
    this.emit();
  }

  private record(entry: Entry, ids: string[], state: "read" | "dismissed"): void {
    if (!entry.gateway) return;
    for (let start = 0; start < ids.length; start += 256) {
      void this.deps.invoke("inbox_seen", {
        expectedGatewayUrl: entry.gateway, agentId: entry.agentId, sessionId: entry.sessionId,
        items: ids.slice(start, start + 256), state,
      }).catch((err) => {
        console.warn("[lens.nexus] inbox_seen batch persistence failed:", err);
      });
    }
  }
}
