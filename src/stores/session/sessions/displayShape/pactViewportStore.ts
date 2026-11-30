import type { LensProjectionWindow } from "@/lib/types";
import type { LensRuntimeContract } from "@/runtime";
import type { ChatUiRow } from "./chatRowCache";
import { loadPactStreamChatRows } from "./pactStreamRows";

export type PactViewportMode =
  "activity_surface" | "live_surface" | "current_surface";

export type PactViewportIdentity = {
  sessionId: string;
  agentId: string | null;
  mode: PactViewportMode;
};

export type PactViewportCursor = {
  rowId: string;
  seq: number | null;
};

export type PactViewportSnapshot = {
  rows: readonly ChatUiRow[];
  hydrated: boolean;
  loadingInitial: boolean;
  refreshingAfter: boolean;
  loadingBefore: boolean;
  hasBefore: boolean;
  hasAfter: boolean;
  beforeCursor: PactViewportCursor | null;
  afterCursor: PactViewportCursor | null;
  ledgerId: string | null;
  pactRevision: number | null;
  error: string | null;
  version: number;
};

type Entry = {
  identity: PactViewportIdentity;
  snapshot: PactViewportSnapshot;
  lastAccess: number;
  cursorGeneration: number;
  blockedBeforeCursors: Set<string>;
};

type PendingViewportLoad = {
  generation: number;
  promise: Promise<PactViewportLoadResult>;
};

export type PactViewportLoadResult = {
  snapshot: PactViewportSnapshot;
  streamWindow: LensProjectionWindow | null;
};

const EMPTY_ROWS: readonly ChatUiRow[] = [];
export const EMPTY_PACT_VIEWPORT_SNAPSHOT: PactViewportSnapshot = {
  rows: EMPTY_ROWS,
  hydrated: false,
  loadingInitial: false,
  refreshingAfter: false,
  loadingBefore: false,
  hasBefore: false,
  hasAfter: false,
  beforeCursor: null,
  afterCursor: null,
  ledgerId: null,
  pactRevision: null,
  error: null,
  version: 0,
};

export const PACT_VIEWPORT_PAGE_LIMIT = 80;
export const PACT_VIEWPORT_ROW_LIMIT = 5_000;
export const PACT_VIEWPORT_LANE_LIMIT = 32;
const PACT_AFTER_DRAIN_PAGE_LIMIT = 8;
const BLOCKED_CURSOR_LIMIT = 128;

export class PactViewportStore {
  private readonly entries = new Map<string, Entry>();
  private readonly listeners = new Set<() => void>();
  private readonly initialLoads = new Map<string, PendingViewportLoad>();
  private readonly afterLoads = new Map<string, PendingViewportLoad>();
  private readonly beforeLoads = new Map<string, PendingViewportLoad>();
  private accessClock = 0;
  private nextGeneration = 0;

  constructor(private readonly runtime: LensRuntimeContract) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  evictSession(sessionId: string): void {
    if (!sessionId) return;
    let changed = false;
    for (const [key, entry] of [...this.entries.entries()]) {
      if (entry.identity.sessionId !== sessionId) continue;
      entry.cursorGeneration = ++this.nextGeneration;
      this.entries.delete(key);
      this.initialLoads.delete(key);
      this.afterLoads.delete(key);
      this.beforeLoads.delete(key);
      changed = true;
    }
    if (changed) this.notify();
  }

  getSnapshot(identity: PactViewportIdentity): PactViewportSnapshot {
    return this.ensure(identity).snapshot;
  }

  async refresh(
    identity: PactViewportIdentity,
  ): Promise<PactViewportLoadResult> {
    const current = this.ensure(identity).snapshot;
    if (!current.hydrated || !current.afterCursor) {
      return this.loadLatest(identity, current.hydrated);
    }
    return this.loadAfter(identity);
  }

  loadLatest(
    identity: PactViewportIdentity,
    force = false,
  ): Promise<PactViewportLoadResult> {
    const key = viewportKey(identity);
    const entry = this.ensure(identity);
    const generation = entry.cursorGeneration;
    if (entry.snapshot.hydrated && !force) {
      return Promise.resolve({ snapshot: entry.snapshot, streamWindow: null });
    }
    const existing = this.initialLoads.get(key);
    if (existing?.generation === generation) return existing.promise;
    this.patch(key, { loadingInitial: true, error: null });
    const pending = loadPactStreamChatRows(
      identity.sessionId,
      this.runtime,
      identity.mode,
      identity.agentId,
      { direction: "before", limit: PACT_VIEWPORT_PAGE_LIMIT },
    )
      .then(({ rows, streamWindow }) => {
        if (!this.isCurrentGeneration(key, generation)) {
          return this.currentResult(key);
        }
        const snapshot = this.replaceFromLatest(key, rows, streamWindow);
        return { snapshot, streamWindow };
      })
      .catch((error) => {
        if (!this.isCurrentGeneration(key, generation)) {
          return this.currentResult(key);
        }
        this.patch(key, {
          error: errorMessage(error),
          loadingInitial: false,
        });
        throw error;
      })
      .finally(() => {
        if (this.initialLoads.get(key)?.promise === pending) {
          this.initialLoads.delete(key);
        }
      });
    this.initialLoads.set(key, { generation, promise: pending });
    return pending;
  }

  loadAfter(identity: PactViewportIdentity): Promise<PactViewportLoadResult> {
    const key = viewportKey(identity);
    const entry = this.ensure(identity);
    const generation = entry.cursorGeneration;
    const existing = this.afterLoads.get(key);
    if (existing?.generation === generation) return existing.promise;
    const current = entry.snapshot;
    if (!current.hydrated || !current.afterCursor) {
      return this.loadLatest(identity, current.hydrated);
    }
    this.patch(key, { refreshingAfter: true, error: null });
    const pending = this.drainAfter(identity, generation)
      .catch(async (error) => {
        if (!this.isCurrentGeneration(key, generation)) {
          return this.currentResult(key);
        }
        if (requiresCursorRebase(error)) {
          return this.rebaseLatest(identity, generation);
        }
        this.patch(key, {
          error: errorMessage(error),
          refreshingAfter: false,
        });
        throw error;
      })
      .finally(() => {
        if (this.afterLoads.get(key)?.promise === pending) {
          this.afterLoads.delete(key);
        }
        const entry = this.entries.get(key);
        if (
          entry?.cursorGeneration === generation &&
          entry.snapshot.refreshingAfter
        ) {
          this.patch(key, { refreshingAfter: false });
        }
      });
    this.afterLoads.set(key, { generation, promise: pending });
    return pending;
  }

  loadBefore(identity: PactViewportIdentity): Promise<PactViewportLoadResult> {
    const key = viewportKey(identity);
    const entry = this.ensure(identity);
    const generation = entry.cursorGeneration;
    const cursor = entry.snapshot.beforeCursor;
    if (!entry.snapshot.hydrated) return this.loadLatest(identity);
    if (!entry.snapshot.hasBefore || !cursor) {
      return Promise.resolve({ snapshot: entry.snapshot, streamWindow: null });
    }
    const cursorKey = pactCursorKey(cursor);
    if (entry.blockedBeforeCursors.has(cursorKey)) {
      return Promise.resolve({ snapshot: entry.snapshot, streamWindow: null });
    }
    const existing = this.beforeLoads.get(key);
    if (existing?.generation === generation) return existing.promise;
    this.patch(key, { loadingBefore: true, error: null });
    const pending = loadPactStreamChatRows(
      identity.sessionId,
      this.runtime,
      identity.mode,
      identity.agentId,
      {
        anchorRowId: cursor.rowId,
        anchorSeq: cursor.seq,
        direction: "before",
        limit: PACT_VIEWPORT_PAGE_LIMIT,
      },
    )
      .then(({ rows, streamWindow }) => {
        if (!this.isCurrentGeneration(key, generation)) {
          return this.currentResult(key);
        }
        const snapshot = this.prependBefore(key, cursor, rows, streamWindow);
        return { snapshot, streamWindow };
      })
      .catch(async (error) => {
        if (!this.isCurrentGeneration(key, generation)) {
          return this.currentResult(key);
        }
        if (requiresCursorRebase(error)) {
          return this.rebaseLatest(identity, generation);
        }
        if (error instanceof StalePactCursorError) {
          this.blockBeforeCursor(key, cursor);
        }
        this.patch(key, {
          error: errorMessage(error),
          loadingBefore: false,
        });
        throw error;
      })
      .finally(() => {
        if (this.beforeLoads.get(key)?.promise === pending) {
          this.beforeLoads.delete(key);
        }
      });
    this.beforeLoads.set(key, { generation, promise: pending });
    return pending;
  }

  discardSession(sessionId: string): void {
    let changed = false;
    for (const [key, entry] of this.entries) {
      if (entry.identity.sessionId !== sessionId) continue;
      this.entries.delete(key);
      changed = true;
    }
    if (changed) this.notify();
  }

  private async drainAfter(
    identity: PactViewportIdentity,
    generation: number,
  ): Promise<PactViewportLoadResult> {
    const key = viewportKey(identity);
    let lastWindow: LensProjectionWindow | null = null;
    for (let page = 0; page < PACT_AFTER_DRAIN_PAGE_LIMIT; page += 1) {
      if (!this.isCurrentGeneration(key, generation)) {
        return this.currentResult(key);
      }
      const snapshot = this.ensure(identity).snapshot;
      const cursor = snapshot.afterCursor;
      if (!cursor) return this.loadLatest(identity, true);
      const loaded = await loadPactStreamChatRows(
        identity.sessionId,
        this.runtime,
        identity.mode,
        identity.agentId,
        {
          anchorRowId: cursor.rowId,
          anchorSeq: cursor.seq,
          direction: "after",
          limit: PACT_VIEWPORT_PAGE_LIMIT,
        },
      );
      if (!this.isCurrentGeneration(key, generation)) {
        return this.currentResult(key);
      }
      lastWindow = loaded.streamWindow;
      const next = this.appendAfter(
        key,
        cursor,
        loaded.rows,
        loaded.streamWindow,
      );
      if (!next.hasAfter) {
        return { snapshot: next, streamWindow: lastWindow };
      }
    }
    return {
      snapshot: this.ensure(identity).snapshot,
      streamWindow: lastWindow,
    };
  }

  /**
   * A stale/missing PACT anchor invalidates cursor lineage, not the already
   * verified rows. Keep those rows paintable while one bounded anchorless
   * latest-page read establishes the next generation.
   */
  private rebaseLatest(
    identity: PactViewportIdentity,
    failedGeneration: number,
  ): Promise<PactViewportLoadResult> {
    const key = viewportKey(identity);
    const entry = this.ensure(identity);
    if (entry.cursorGeneration !== failedGeneration) {
      const currentLoad = this.initialLoads.get(key);
      if (currentLoad?.generation === entry.cursorGeneration) {
        return currentLoad.promise;
      }
      return Promise.resolve(this.currentResult(key));
    }
    entry.cursorGeneration = ++this.nextGeneration;
    entry.blockedBeforeCursors.clear();
    this.commit(key, {
      ...entry.snapshot,
      loadingInitial: false,
      refreshingAfter: false,
      loadingBefore: false,
      hasBefore: false,
      hasAfter: false,
      beforeCursor: null,
      afterCursor: null,
      error: null,
    });
    return this.loadLatest(identity, true);
  }

  private isCurrentGeneration(key: string, generation: number): boolean {
    return this.entries.get(key)?.cursorGeneration === generation;
  }

  private currentResult(key: string): PactViewportLoadResult {
    const entry = this.entries.get(key);
    return {
      snapshot: entry?.snapshot ?? EMPTY_PACT_VIEWPORT_SNAPSHOT,
      streamWindow: null,
    };
  }

  private replaceFromLatest(
    key: string,
    rows: readonly ChatUiRow[],
    window: LensProjectionWindow,
  ): PactViewportSnapshot {
    const entry = this.requiredEntry(key);
    const ordered = dedupeAndSortRows(rows);
    const trimmed = trimViewportRows(ordered, "after");
    entry.blockedBeforeCursors.clear();
    return this.commit(key, {
      ...entry.snapshot,
      rows: trimmed.rows,
      hydrated: true,
      loadingInitial: false,
      refreshingAfter: false,
      loadingBefore: false,
      hasBefore: Boolean(window.has_before) || trimmed.trimmedBefore,
      hasAfter: Boolean(window.has_after),
      beforeCursor: cursorFromWindow(window.cursors?.before, trimmed.rows[0]),
      afterCursor: cursorFromWindow(
        window.cursors?.after,
        trimmed.rows[trimmed.rows.length - 1],
      ),
      ledgerId: ledgerId(window, entry.identity),
      pactRevision: pactRevision(window),
      error: null,
    });
  }

  private appendAfter(
    key: string,
    anchor: PactViewportCursor,
    rows: readonly ChatUiRow[],
    window: LensProjectionWindow,
  ): PactViewportSnapshot {
    const entry = this.requiredEntry(key);
    assertSameLedger(entry, window);
    assertAfterPageAdvances(anchor, rows, window);
    const merged = new Map(entry.snapshot.rows.map((row) => [row.row_id, row]));
    for (const row of rows) merged.set(row.row_id, row);
    const trimmed = trimViewportRows(
      dedupeAndSortRows(merged.values()),
      "after",
    );
    return this.commit(key, {
      ...entry.snapshot,
      rows: trimmed.rows,
      refreshingAfter: true,
      hasBefore: entry.snapshot.hasBefore || trimmed.trimmedBefore,
      hasAfter: Boolean(window.has_after),
      beforeCursor: trimmed.trimmedBefore
        ? cursorFromRow(trimmed.rows[0])
        : entry.snapshot.beforeCursor,
      afterCursor:
        cursorFromWindow(
          window.cursors?.after,
          trimmed.rows[trimmed.rows.length - 1],
        ) ?? entry.snapshot.afterCursor,
      pactRevision: pactRevision(window) ?? entry.snapshot.pactRevision,
      error: null,
    });
  }

  private prependBefore(
    key: string,
    anchor: PactViewportCursor,
    rows: readonly ChatUiRow[],
    window: LensProjectionWindow,
  ): PactViewportSnapshot {
    const entry = this.requiredEntry(key);
    assertSameLedger(entry, window);
    assertBeforePageAdvances(anchor, rows, window);
    const merged = new Map<string, ChatUiRow>();
    for (const row of rows) merged.set(row.row_id, row);
    for (const row of entry.snapshot.rows) merged.set(row.row_id, row);
    const trimmed = trimViewportRows(
      dedupeAndSortRows(merged.values()),
      "before",
    );
    return this.commit(key, {
      ...entry.snapshot,
      rows: trimmed.rows,
      loadingBefore: false,
      hasBefore: Boolean(window.has_before),
      hasAfter: entry.snapshot.hasAfter || trimmed.trimmedAfter,
      beforeCursor:
        cursorFromWindow(window.cursors?.before, trimmed.rows[0]) ??
        entry.snapshot.beforeCursor,
      afterCursor: trimmed.trimmedAfter
        ? cursorFromRow(trimmed.rows[trimmed.rows.length - 1])
        : entry.snapshot.afterCursor,
      pactRevision: pactRevision(window) ?? entry.snapshot.pactRevision,
      error: null,
    });
  }

  private ensure(identity: PactViewportIdentity): Entry {
    const key = viewportKey(identity);
    const existing = this.entries.get(key);
    if (existing) {
      existing.lastAccess = ++this.accessClock;
      return existing;
    }
    const entry: Entry = {
      identity: { ...identity },
      snapshot: EMPTY_PACT_VIEWPORT_SNAPSHOT,
      lastAccess: ++this.accessClock,
      cursorGeneration: ++this.nextGeneration,
      blockedBeforeCursors: new Set(),
    };
    this.entries.set(key, entry);
    this.pruneLanes(key);
    return entry;
  }

  private requiredEntry(key: string): Entry {
    const entry = this.entries.get(key);
    if (!entry) throw new Error(`PACT viewport lane disappeared: ${key}`);
    entry.lastAccess = ++this.accessClock;
    return entry;
  }

  private patch(
    key: string,
    patch: Partial<PactViewportSnapshot>,
  ): PactViewportSnapshot {
    const entry = this.requiredEntry(key);
    return this.commit(key, { ...entry.snapshot, ...patch });
  }

  private commit(
    key: string,
    snapshot: PactViewportSnapshot,
  ): PactViewportSnapshot {
    const entry = this.requiredEntry(key);
    const next = { ...snapshot, version: entry.snapshot.version + 1 };
    entry.snapshot = next;
    this.notify();
    return next;
  }

  private blockBeforeCursor(key: string, cursor: PactViewportCursor): void {
    const entry = this.requiredEntry(key);
    if (entry.blockedBeforeCursors.size >= BLOCKED_CURSOR_LIMIT) {
      entry.blockedBeforeCursors.clear();
    }
    entry.blockedBeforeCursors.add(pactCursorKey(cursor));
  }

  private pruneLanes(protectedKey: string): void {
    while (this.entries.size > PACT_VIEWPORT_LANE_LIMIT) {
      const candidate = [...this.entries.entries()]
        .filter(
          ([key]) =>
            key !== protectedKey &&
            !this.initialLoads.has(key) &&
            !this.afterLoads.has(key) &&
            !this.beforeLoads.has(key),
        )
        .sort((left, right) => left[1].lastAccess - right[1].lastAccess)[0];
      if (!candidate) return;
      this.entries.delete(candidate[0]);
    }
  }

  private notify(): void {
    for (const listener of this.listeners) listener();
  }
}

const storesByRuntime = new WeakMap<object, PactViewportStore>();

export function pactViewportStoreFor(
  runtime: LensRuntimeContract,
): PactViewportStore {
  const existing = storesByRuntime.get(runtime as object);
  if (existing) return existing;
  const created = new PactViewportStore(runtime);
  storesByRuntime.set(runtime as object, created);
  return created;
}

export function viewportKey(identity: PactViewportIdentity): string {
  return [identity.sessionId, identity.agentId ?? "", identity.mode].join(
    "\u0000",
  );
}

function ledgerId(
  window: LensProjectionWindow,
  identity: PactViewportIdentity,
): string {
  const head = recordValue(window.head);
  const root = stringValue(head?.root_id) ?? stringValue(head?.pact_path) ?? "";
  return [window.branch_id ?? identity.agentId ?? "", root].join("\u0000");
}

function pactRevision(window: LensProjectionWindow): number | null {
  if (typeof window.revision === "number" && Number.isFinite(window.revision)) {
    return window.revision;
  }
  const head = recordValue(window.head);
  const revision = head?.revision;
  return typeof revision === "number" && Number.isFinite(revision)
    ? revision
    : null;
}

function assertSameLedger(entry: Entry, window: LensProjectionWindow): void {
  const next = ledgerId(window, entry.identity);
  if (entry.snapshot.ledgerId && next !== entry.snapshot.ledgerId) {
    throw new StalePactCursorError("PACT viewport ledger changed");
  }
}

function assertAfterPageAdvances(
  anchor: PactViewportCursor,
  rows: readonly ChatUiRow[],
  window: LensProjectionWindow,
): void {
  if (rows.length === 0) {
    if (window.has_after) {
      throw new StalePactCursorError(
        "PACT after cursor returned no advancing rows",
      );
    }
    return;
  }
  const next = cursorFromWindow(window.cursors?.after, rows[rows.length - 1]);
  if (!next || pactCursorKey(next) === pactCursorKey(anchor)) {
    throw new StalePactCursorError("PACT after cursor did not advance");
  }
  if (anchor.seq !== null && next.seq !== null && next.seq <= anchor.seq) {
    throw new StalePactCursorError(
      "PACT after cursor did not exclude its anchor",
    );
  }
}

function assertBeforePageAdvances(
  anchor: PactViewportCursor,
  rows: readonly ChatUiRow[],
  window: LensProjectionWindow,
): void {
  if (rows.length === 0) {
    if (window.has_before) {
      throw new StalePactCursorError(
        "PACT before cursor returned no advancing rows",
        false,
      );
    }
    return;
  }
  const next = cursorFromWindow(window.cursors?.before, rows[0]);
  if (!next || pactCursorKey(next) === pactCursorKey(anchor)) {
    throw new StalePactCursorError("PACT before cursor did not advance", false);
  }
  if (anchor.seq !== null && next.seq !== null && next.seq >= anchor.seq) {
    throw new StalePactCursorError(
      "PACT before cursor did not exclude its anchor",
      false,
    );
  }
}

function cursorFromWindow(
  value: unknown,
  fallback?: ChatUiRow,
): PactViewportCursor | null {
  const cursor = recordValue(value);
  const rowId = stringValue(cursor?.row_id);
  const seq = numberValue(cursor?.seq);
  if (rowId) return { rowId, seq };
  return fallback ? cursorFromRow(fallback) : null;
}

function cursorFromRow(row: ChatUiRow | undefined): PactViewportCursor | null {
  return row ? { rowId: row.row_id, seq: row.seq } : null;
}

function pactCursorKey(cursor: PactViewportCursor): string {
  return `${cursor.rowId}\u0000${cursor.seq ?? ""}`;
}

function dedupeAndSortRows(rows: Iterable<ChatUiRow>): ChatUiRow[] {
  const deduped = new Map<string, ChatUiRow>();
  for (const row of rows) deduped.set(row.row_id, row);
  return [...deduped.values()].sort(
    (left, right) =>
      left.seq - right.seq ||
      left.created_at_ms - right.created_at_ms ||
      left.row_id.localeCompare(right.row_id),
  );
}

function trimViewportRows(
  rows: readonly ChatUiRow[],
  direction: "before" | "after",
): {
  rows: readonly ChatUiRow[];
  trimmedBefore: boolean;
  trimmedAfter: boolean;
} {
  if (rows.length <= PACT_VIEWPORT_ROW_LIMIT) {
    return { rows, trimmedBefore: false, trimmedAfter: false };
  }
  if (direction === "before") {
    return {
      rows: rows.slice(0, PACT_VIEWPORT_ROW_LIMIT),
      trimmedBefore: false,
      trimmedAfter: true,
    };
  }
  return {
    rows: rows.slice(-PACT_VIEWPORT_ROW_LIMIT),
    trimmedBefore: true,
    trimmedAfter: false,
  };
}

function recordValue(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

function numberValue(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function requiresCursorRebase(error: unknown): boolean {
  if (error instanceof StalePactCursorError) return error.rebase;
  const message = errorMessage(error).toLowerCase();
  return (
    message.includes("message stream anchor") &&
    (message.includes("stale") || message.includes("not found"))
  );
}

class StalePactCursorError extends Error {
  constructor(
    message: string,
    readonly rebase = true,
  ) {
    super(message);
    this.name = "StalePactCursorError";
  }
}
