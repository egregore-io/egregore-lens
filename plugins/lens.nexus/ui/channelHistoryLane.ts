/**
 * A channel's history as Lens holds it (T-200).
 *
 * One lane per (Gateway, channel). Opening a channel shows what the lane
 * holds at once: in memory when it was open before in this run, else Lens's
 * kept copy (the plugin backend's channel-history.sqlite3, keyed by Gateway
 * and proved operator, so it survives a restart). The lane then asks the
 * Gateway only for messages NEWER than the newest one it holds, and appends
 * them; existing entries keep their objects, so rows built from them keep
 * their identity and are not redrawn or remounted.
 *
 * While the channel is open, new messages arrive the same way: the Gateway's
 * push for the channel (`sys.message.thread.<name>` on the backend's topic
 * socket) bumps the channel's revision and the open pane asks the lane to
 * sync. There is no timer. One request is in flight at a time; asks made
 * while one is in flight for the same revision join it, and a push that
 * arrives during the flight asks exactly once more after it.
 *
 * Edits and removals upstream: the Gateway has no edit or delete feed. The
 * backend answers a whole newest window (`replace`) when its incremental
 * answer cannot be appended (the anchor message is gone upstream, or a full
 * page came back), and a lane opened from the kept copy verifies it once per
 * run with one newest-window read. A replace reuses every unchanged entry.
 *
 * The kept copy is bounded (the newest window); older pages are read on
 * scroll and held in memory only.
 */

export type ChannelEntry = {
  messageId?: string | null;
  from: string;
  when: number;
  summary?: string | null;
  body: string;
  [field: string]: unknown;
};

export type ChannelAnchor = { messageId: string; when: number };

export type ChannelSyncAnswer = {
  gatewayUrl: string;
  mode: "append" | "replace";
  entries: readonly ChannelEntry[];
  /** Persist the reconciled window only after the lane accepts this answer. */
  keepWindow?(entries: readonly ChannelEntry[]): void;
};

export type ChannelBeforeAnswer = {
  gatewayUrl: string;
  entries: readonly ChannelEntry[];
  hasBefore: boolean;
};

export type ChannelLaneIo = {
  /** A device-local projection, under the current proved viewer and thread id. */
  replica?(name: string, gateway: string): Promise<readonly ChannelEntry[] | undefined>;
  /** Lens's kept copy; never contacts the Gateway. */
  cached(name: string, gateway: string): Promise<readonly ChannelEntry[]>;
  /** Newer than `anchor` (append) or the newest window (replace). */
  sync(name: string, gateway: string, anchor: ChannelAnchor | null, verify: boolean): Promise<ChannelSyncAnswer>;
  /** One older page before `anchor`. */
  before(name: string, gateway: string, anchor: ChannelAnchor): Promise<ChannelBeforeAnswer>;
  /** The channel's push revision now (bumped by each pushed message). */
  revision(name: string): number;
  /** The stable key of one message (the row key built from it). */
  entryKey(entry: ChannelEntry): string;
};

export type ChannelLaneSnapshot = {
  readonly entries: readonly ChannelEntry[];
  /** empty: nothing held yet; kept: Lens's copy, not yet brought up to
   * date in this run; live: brought up to date at least once. */
  readonly state: "empty" | "kept" | "live";
  readonly hasBefore: boolean;
  readonly loadingBefore: boolean;
};

export const CHANNEL_WINDOW = 200;

const EMPTY: ChannelLaneSnapshot = Object.freeze({
  entries: Object.freeze([]) as readonly ChannelEntry[],
  state: "empty",
  hasBefore: false,
  loadingBefore: false,
});

function sameEntry(a: ChannelEntry, b: ChannelEntry): boolean {
  if (a === b) return true;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of keys) {
    const left = a[key];
    const right = b[key];
    if (left === right) continue;
    if ((left ?? null) === (right ?? null)) continue;
    if (typeof left === "object" && typeof right === "object" && JSON.stringify(left) === JSON.stringify(right)) continue;
    return false;
  }
  return true;
}

function anchorOf(entry: ChannelEntry | undefined): ChannelAnchor | null {
  return entry && typeof entry.messageId === "string" && entry.messageId
    ? { messageId: entry.messageId, when: entry.when }
    : null;
}

export class ChannelHistoryLane {
  private snapshot: ChannelLaneSnapshot = EMPTY;
  private readonly listeners = new Set<() => void>();
  private running: Promise<void> | null = null;
  private hydrating: Promise<void> | null = null;
  /** The push revision the request in flight was sent at. */
  private sentRevision = -1;
  private again = false;
  private verifyWanted = false;
  private verified = false;
  private disposed = false;
  private readonly windowSize: number;

  constructor(
    readonly gateway: string,
    readonly name: string,
    private readonly io: ChannelLaneIo,
    options: { windowSize?: number } = {},
  ) {
    this.windowSize = Math.max(1, options.windowSize ?? CHANNEL_WINDOW);
  }

  getSnapshot = (): ChannelLaneSnapshot => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  get isDisposed(): boolean {
    return this.disposed;
  }

  dispose(): void {
    this.disposed = true;
    this.listeners.clear();
  }

  /** Show what is held (memory, else the kept copy), then bring it up to date. */
  async open(): Promise<void> {
    if (this.snapshot.state === "empty") await this.hydrate();
    return this.sync();
  }

  /** Bring the lane up to date: one request in flight at a time. */
  sync(): Promise<void> {
    if (this.running) {
      if (this.io.revision(this.name) > this.sentRevision) this.again = true;
      return this.running;
    }
    const run = this.loop().finally(() => {
      if (this.running === run) this.running = null;
    });
    this.running = run;
    return run;
  }

  async loadBefore(): Promise<void> {
    const current = this.snapshot;
    const oldest = anchorOf(current.entries[0]);
    if (this.disposed || current.loadingBefore || !current.hasBefore || !oldest) return;
    this.commit({ ...current, loadingBefore: true });
    try {
      const answer = await this.io.before(this.name, this.gateway, oldest);
      if (this.disposed) return;
      if (answer.gatewayUrl !== this.gateway) throw new Error("channel history answered from another Gateway");
      const held = new Set(this.snapshot.entries.map((entry) => this.io.entryKey(entry)));
      const older = answer.entries.filter((entry) => !held.has(this.io.entryKey(entry)));
      this.commit({
        ...this.snapshot,
        entries: older.length > 0 ? [...older, ...this.snapshot.entries] : this.snapshot.entries,
        hasBefore: answer.hasBefore && older.length > 0,
        loadingBefore: false,
      });
    } catch (error) {
      if (!this.disposed) this.commit({ ...this.snapshot, loadingBefore: false });
      throw error;
    }
  }

  private hydrate(): Promise<void> {
    if (this.hydrating) return this.hydrating;
    this.hydrating = (async () => {
      let kept: readonly ChannelEntry[] = [];
      let fromReplica = false;
      try {
        if (this.io.replica) {
          const local = await this.io.replica(this.name, this.gateway);
          if (this.disposed || this.snapshot.state !== "empty") return;
          if (local?.length) {
            kept = local;
            fromReplica = true;
          }
        }
        if (!fromReplica) kept = await this.io.cached(this.name, this.gateway);
      } catch {
        kept = [];
      }
      if (this.disposed || this.snapshot.state !== "empty" || kept.length === 0) return;
      const entries = dedupe(kept, this.io.entryKey);
      // The phone already has a scoped cursor. Don't follow its forward
      // delta with a second whole-window download on every remount.
      this.verifyWanted = !this.verified && !fromReplica;
      this.commit({ entries, state: "kept", hasBefore: entries.length >= this.windowSize, loadingBefore: false });
    })();
    return this.hydrating;
  }

  private async loop(): Promise<void> {
    do {
      this.again = false;
      await this.syncOnce(false);
      if (this.verifyWanted && !this.disposed) {
        this.verifyWanted = false;
        this.verified = true;
        await this.syncOnce(true);
      }
    } while (this.again && !this.disposed);
  }

  private async syncOnce(verify: boolean): Promise<void> {
    const held = this.snapshot.entries;
    const newest = anchorOf(held[held.length - 1]);
    this.sentRevision = this.io.revision(this.name);
    const answer = await this.io.sync(this.name, this.gateway, newest, verify);
    if (this.disposed) return;
    if (answer.gatewayUrl !== this.gateway) throw new Error("channel history answered from another Gateway");
    if (newest === null && !verify) this.verified = true;
    const base = this.snapshot;
    let entries: readonly ChannelEntry[];
    let hasBefore: boolean;
    if (answer.mode === "append" && newest !== null) {
      entries = this.appended(base.entries, answer.entries);
      hasBefore = base.hasBefore || entries.length >= this.windowSize;
    } else {
      // A replace answer already reconciled the full newest window: no second
      // verify read is needed in this open.
      this.verifyWanted = false;
      this.verified = true;
      // The Gateway's page order is kept as given (its own order).
      const window = dedupe(answer.entries, this.io.entryKey);
      entries = this.replaced(base.entries, window);
      // A short window is the whole channel; a full one may have more before
      // it (or keeps what scrolling back already read).
      hasBefore = window.length >= this.windowSize && (entries.length === window.length || base.hasBefore);
    }
    if (entries === base.entries && base.state === "live" && hasBefore === base.hasBefore) return;
    answer.keepWindow?.(entries.slice(-this.windowSize));
    this.commit({ ...base, entries, state: "live", hasBefore });
  }

  /** Newer messages after what is held; existing entries keep their objects. */
  private appended(held: readonly ChannelEntry[], incoming: readonly ChannelEntry[]): readonly ChannelEntry[] {
    if (incoming.length === 0) return held;
    const index = new Map(held.map((entry, at) => [this.io.entryKey(entry), at] as const));
    let next: ChannelEntry[] | null = null;
    const added: ChannelEntry[] = [];
    for (const entry of incoming) {
      const key = this.io.entryKey(entry);
      const at = index.get(key);
      if (at === undefined) {
        index.set(key, held.length + added.length);
        added.push(entry);
      } else if (at < held.length && !sameEntry(held[at]!, entry)) {
        next ??= held.slice();
        next[at] = entry;
      }
    }
    if (added.length === 0) return next ?? held;
    return [...(next ?? held), ...added];
  }

  /** The newest window replaces what it covers; unchanged entries are reused
   * and older pages read on scroll are kept when the window is full. */
  private replaced(held: readonly ChannelEntry[], window: readonly ChannelEntry[]): readonly ChannelEntry[] {
    const fresh = window;
    const byKey = new Map(held.map((entry) => [this.io.entryKey(entry), entry] as const));
    const reused = fresh.map((entry) => {
      const existing = byKey.get(this.io.entryKey(entry));
      return existing && sameEntry(existing, entry) ? existing : entry;
    });
    const full = fresh.length >= this.windowSize;
    const older = full && reused[0] ? held.filter((entry) => entry.when < reused[0]!.when) : [];
    const next = older.length > 0 ? [...older, ...reused] : reused;
    if (next.length === held.length && next.every((entry, at) => entry === held[at])) return held;
    return next;
  }

  private commit(next: ChannelLaneSnapshot): void {
    if (this.disposed) return;
    this.snapshot = next;
    for (const listener of [...this.listeners]) listener();
  }
}

function dedupe(entries: readonly ChannelEntry[], key: (entry: ChannelEntry) => string): ChannelEntry[] {
  const seen = new Set<string>();
  const out: ChannelEntry[] = [];
  for (const entry of entries) {
    const k = key(entry);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(entry);
  }
  return out;
}

/** Every lane this runtime holds, per (Gateway, channel), bounded. */
export class ChannelLanes {
  private readonly lanes = new Map<string, ChannelHistoryLane>();
  private readonly unsubscribes = new Map<string, () => void>();
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly io: ChannelLaneIo,
    private readonly capacity = 64,
  ) {}

  private key(gateway: string, name: string): string {
    return `${gateway}\0${name}`;
  }

  /** The lane for this Gateway and channel, made when first asked for. */
  lane(gateway: string, name: string): ChannelHistoryLane {
    const key = this.key(gateway, name);
    const existing = this.lanes.get(key);
    if (existing) {
      this.lanes.delete(key);
      this.lanes.set(key, existing);
      return existing;
    }
    const lane = new ChannelHistoryLane(gateway, name, this.io);
    this.lanes.set(key, lane);
    this.unsubscribes.set(key, lane.subscribe(() => this.emit()));
    while (this.lanes.size > this.capacity) {
      const oldest = this.lanes.keys().next().value;
      if (oldest === undefined) break;
      this.drop(oldest);
    }
    return lane;
  }

  /** What is held for this Gateway and channel, or null: never makes a lane. */
  peek(gateway: string | null | undefined, name: string | null | undefined): ChannelLaneSnapshot | null {
    if (!gateway || !name) return null;
    return this.lanes.get(this.key(gateway, name))?.getSnapshot() ?? null;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private readonly pendingSync = new Set<ChannelHistoryLane>();
  private syncing = 0;

  /** Bound reconnect history reads across overlapping recovery signals. */
  syncAll(): void {
    for (const lane of [...this.lanes.values()].reverse()) {
      if (!lane.isDisposed) this.pendingSync.add(lane);
    }
    this.drainSync();
  }

  private drainSync(): void {
    while (this.syncing < 2 && this.pendingSync.size) {
      const lane = this.pendingSync.values().next().value!;
      this.pendingSync.delete(lane);
      if (lane.isDisposed) continue;
      this.syncing++;
      const done = () => {
        this.syncing--;
        this.drainSync();
      };
      void lane.sync().then(done, done);
    }
  }

  /** Another operator or source: nothing held belongs to it. */
  clear(): void {
    if (this.lanes.size === 0) return;
    for (const key of [...this.lanes.keys()]) this.drop(key);
    this.emit();
  }

  private drop(key: string): void {
    this.unsubscribes.get(key)?.();
    this.unsubscribes.delete(key);
    const lane = this.lanes.get(key);
    if (lane) this.pendingSync.delete(lane);
    lane?.dispose();
    this.lanes.delete(key);
  }

  private emit(): void {
    for (const listener of [...this.listeners]) listener();
  }
}
