// A new live row at the 300-row cap must never drop and re-add older rows.
// Live shape (manager, 08:43-08:46Z): each new row front-evicted one
// saved row, retired the same 16 off-screen live rows, and the next reconcile
// put them back: 137 drop/re-add cycles in about 3 minutes.
import { beforeEach, describe, expect, it, vi } from "vitest";

const logs = vi.hoisted(() => ({ entries: [] as Array<{ event: string; data?: Record<string, unknown> }> }));
vi.mock("./chatStreamLog", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./chatStreamLog")>();
  return {
    ...actual,
    emitChatStreamLog: (entry: { event: string; data?: Record<string, unknown> }) => {
      logs.entries.push(entry);
    },
  };
});

import {
  NexusSessionStreamStore,
  SESSION_STREAM_ROW_LIMIT,
  type NexusStreamRow,
} from "./sessionStreamStore";

const GATEWAY = "http://127.0.0.1:4100";
const ROOT = "file-coordinator";
const LANE = "lane-coordinator";
const BASE = 1_797_842_618_000; // T08:43:38Z

function saved(rev: number, when: number, doc: Record<string, unknown>): NexusStreamRow {
  const id = `nexus-hook:v1:${ROOT}:${rev}:0`;
  return {
    id,
    occurrenceId: id,
    role: doc.kind === "user_input" ? "operator" : "agent",
    text: "",
    when,
    evidence: {
      binding: { gateway: GATEWAY, agentId: "a_coordinator", sessionId: "s_coordinator" },
      recordingId: `rec-${ROOT}`,
      kind: "hook",
      label: String(doc.kind ?? "hook"),
      entry: {
        revision: rev,
        ordinal: 0,
        branch_id: "main",
        record: {
          schema: "nexus.recording.hook.v1",
          record_id: `rec-${rev}`,
          ts_ns: when * 1_000_000,
          payload: { event: { document: doc } },
        },
      },
      nativeVersion: { fileIdentity: ROOT, branchId: "main", revision: rev },
    },
  } as NexusStreamRow;
}

function savedText(rev: number, when: number, itemId = `item-${rev}`): NexusStreamRow {
  return saved(rev, when, { kind: "text", data: { itemId, text: `saved ${rev}` } });
}

function live(id: string, when: number, seq: number, text = `live ${id}`): NexusStreamRow {
  return { id, occurrenceId: id, role: "agent", text, when, settled: true, sourceSeq: `s:${seq}` };
}

type Probe = {
  dropped: Map<string, number>;
  readded: string[];
  prev: Map<string, NexusStreamRow>;
  steps: Array<{ added: string[]; removed: string[]; replacedObjects: string[] }>;
};

function probe(store: NexusSessionStreamStore): Probe {
  return { dropped: new Map(), readded: [], prev: new Map(store.getSnapshot(LANE).rows), steps: [] };
}

function observe(store: NexusSessionStreamStore, p: Probe, touched: ReadonlySet<string>): void {
  const rows = store.getSnapshot(LANE).rows;
  const added: string[] = [];
  const removed: string[] = [];
  const replacedObjects: string[] = [];
  for (const [id, row] of rows) {
    const before = p.prev.get(id);
    if (!before) {
      added.push(id);
      if (p.dropped.has(id)) p.readded.push(id);
    } else if (before !== row && !touched.has(id)) {
      replacedObjects.push(id);
    }
  }
  for (const id of p.prev.keys()) {
    if (!rows.has(id)) {
      removed.push(id);
      p.dropped.set(id, (p.dropped.get(id) ?? 0) + 1);
    }
  }
  p.steps.push({ added, removed, replacedObjects });
  p.prev = new Map(rows);
}

/**
 * Operator-sized chat at the cap: hundreds of saved rows, a band of detached live
 * copies older than the saved floor (their saved anchors were trimmed away),
 * a multi-block Claude item (`<item>#1`), and a live tail.
 */
function capSizedChat() {
  const savedRows: NexusStreamRow[] = [];
  const staleLive: NexusStreamRow[] = [];
  const order: NexusStreamRow[] = [];
  let rev = 1;
  // 40 stale live rows interleaved with the first saved rows: 25+ minutes
  // older than every kept saved row, so the stale-floor heuristic picks them.
  for (let i = 0; i < 40; i += 1) {
    const s = savedText(rev, BASE + rev * 1000);
    rev += 1;
    savedRows.push(s);
    order.push(s);
    const l = live(`nexus-occurrence:v1:stale-${i}`, BASE - 25 * 60_000 + i * 1000, 1000 + i);
    staleLive.push(l);
    order.push(l);
  }
  // Multi-block Claude reply: one item, two text blocks (saved) + its live copy.
  const multiA = saved(rev, BASE + rev * 1000, { kind: "text", data: { itemId: "multi", text: "block A " } });
  rev += 1;
  const multiB = saved(rev, BASE + rev * 1000, { kind: "text", data: { itemId: "multi", text: "block B" } });
  rev += 1;
  savedRows.push(multiA, multiB);
  order.push(multiA, multiB);
  while (order.length < SESSION_STREAM_ROW_LIMIT - 20) {
    const s = savedText(rev, BASE + rev * 1000);
    rev += 1;
    savedRows.push(s);
    order.push(s);
  }
  // Visible live tail (recent, inside the protected bottom window).
  const tailLive: NexusStreamRow[] = [];
  for (let i = 0; i < 20; i += 1) {
    const l = live(`nexus-occurrence:v1:tail-${i}`, BASE + rev * 1000 + i * 100, 5000 + i);
    tailLive.push(l);
    order.push(l);
  }
  expect(order).toHaveLength(SESSION_STREAM_ROW_LIMIT);
  return { savedRows, staleLive, tailLive, order, nextRev: rev };
}

function seedChat(store: NexusSessionStreamStore) {
  const chat = capSizedChat();
  store.seed(LANE, chat.order, false, 0, {
    canonicalRowIds: chat.savedRows.map((row) => row.id!),
    canonicalContent: chat.savedRows,
    hasBefore: true,
    hasAfter: false,
    beforeCursor: { rowId: "opaque-b1", seq: 1 },
    afterCursor: { rowId: chat.savedRows.at(-1)!.id!, seq: chat.nextRev - 1 },
    headRootId: ROOT,
    headRevision: chat.nextRev - 1,
    liveRowIds: [...chat.staleLive, ...chat.tailLive].map((row) => row.id!),
  });
  return chat;
}

function retireLogs() {
  return logs.entries.filter((entry) => entry.event === "chat.stream.detached_live_retired");
}

/** One live turn, the way the runtime delivers it: the live row arrives on the
 * stream, PACT records it, and the transcript push re-reads the latest page
 * (saved delta + the observed live tail, which still names the older live rows). */
function liveTurn(
  store: NexusSessionStreamStore,
  chat: ReturnType<typeof capSizedChat>,
  step: number,
  liveTail: NexusStreamRow[],
): Set<string> {
  const rev = chat.nextRev + step;
  const when = BASE + rev * 1000;
  const liveRow = live(`nexus-occurrence:v1:new-${step}`, when, 9000 + step);
  store.apply({ op: "upsert", session: LANE, row: liveRow, sourceSeq: liveRow.sourceSeq });
  liveTail.push(liveRow);
  const savedRow = savedText(rev, when);
  store.seed(
    LANE,
    [savedRow, ...liveTail],
    false,
    store.getSnapshot(LANE).revision,
    {
      canonicalRowIds: [savedRow.id!],
      canonicalContent: [savedRow],
      hasBefore: true,
      hasAfter: false,
      beforeCursor: store.getSnapshot(LANE).beforeCursor,
      afterCursor: { rowId: savedRow.id!, seq: rev },
      headRootId: ROOT,
      headRevision: rev,
      joinsPrevious: true,
      liveRowIds: liveTail.map((row) => row.id!),
    },
    false,
    liveTail.map((row) => row.id!),
  );
  return new Set([liveRow.id!, savedRow.id!, ...liveTail.map((row) => row.id!)]);
}

describe("front-eviction churn (chat keeps refreshing)", () => {
  beforeEach(() => {
    logs.entries.length = 0;
  });

  it("never drops and re-adds older rows while a long live stream arrives at the cap", () => {
    const store = new NexusSessionStreamStore();
    const chat = seedChat(store);
    // The Gateway live tail holds every live row it observed, including the
    // older detached copies that front-eviction retires.
    const liveTail = [...chat.staleLive, ...chat.tailLive];
    const p = probe(store);
    // Every published commit, not just the end of each turn.
    const commits = probe(store);
    const unsubscribe = store.subscribe(() => observe(store, commits, new Set()));
    const savedIds = new Set(chat.savedRows.map((row) => row.id!));
    const STEPS = 90; // ~3 minutes at one new row every 2 s
    for (let step = 0; step < STEPS; step += 1) {
      const touched = liveTurn(store, chat, step, liveTail);
      observe(store, p, touched);
    }
    unsubscribe();
    expect(commits.readded).toEqual([]);
    // Each turn adds one live row and its saved row, and pushes at most that
    // many saved rows off the front, never more.
    const savedDropped = [...p.dropped.keys()].filter((id) => savedIds.has(id));
    expect(savedDropped.length).toBeLessThanOrEqual(2 * STEPS);

    // 0 drop/re-add cycles: a retired row never comes back on the next reconcile.
    expect(p.readded).toEqual([]);
    for (const count of p.dropped.values()) expect(count).toBe(1);
    // Retirement is idempotent: each stale row is logged as retired at most once.
    const retiredTotal = retireLogs().reduce(
      (sum, entry) => sum + Number(entry.data?.heuristicRetiredCount ?? 0),
      0,
    );
    expect(retiredTotal).toBeLessThanOrEqual(chat.staleLive.length);
    // Steady state: once the stale band has left, each new row is one new
    // live row + its saved row in, and only front rows out.
    const staleIds = new Set(chat.staleLive.map((row) => row.id!));
    const steady = p.steps.filter((s) => !s.removed.some((id) => staleIds.has(id)));
    expect(steady.length).toBeGreaterThanOrEqual(STEPS - chat.staleLive.length);
    for (const s of steady) {
      expect(s.added.length).toBeLessThanOrEqual(2);
      expect(s.removed.length).toBeLessThanOrEqual(2);
      // Rows the step did not touch keep their exact objects (no remount).
      expect(s.replacedObjects).toEqual([]);
    }
    // the visible tail is never retired.
    const rows = store.getSnapshot(LANE).rows;
    for (const row of liveTail.slice(-20)) expect(rows.has(row.id!)).toBe(true);
    expect(rows.size).toBeLessThanOrEqual(SESSION_STREAM_ROW_LIMIT);
  });

  it("a replayed live upsert of a retired row does not re-add it; new content does, before its saved neighbour", () => {
    const store = new NexusSessionStreamStore();
    const chat = seedChat(store);
    const liveTail = [...chat.staleLive, ...chat.tailLive];
    liveTurn(store, chat, 0, liveTail);
    const retired = chat.staleLive.find((row) => !store.getSnapshot(LANE).rows.has(row.id!));
    expect(retired).toBeDefined();
    const sizeBefore = store.getSnapshot(LANE).rows.size;
    const revBefore = store.getSnapshot(LANE).revision;
    // Same content, same source sequence: a replay, not news.
    store.apply({ op: "upsert", session: LANE, row: { ...retired! }, sourceSeq: retired!.sourceSeq });
    store.applyBatch([{ op: "upsert", session: LANE, row: { ...retired! } }], { session: LANE, rowIds: [retired!.id!] });
    expect(store.getSnapshot(LANE).rows.has(retired!.id!)).toBe(false);
    expect(store.getSnapshot(LANE).rows.size).toBe(sizeBefore);
    expect(store.getSnapshot(LANE).revision).toBe(revBefore);
    // A genuinely newer version of the row is news: it returns (placement).
    store.apply({
      op: "upsert",
      session: LANE,
      row: { ...retired!, text: `${retired!.text} (edited)`, sourceSeq: "s:99999" },
      sourceSeq: "s:99999",
    });
    expect(store.getSnapshot(LANE).rows.has(retired!.id!)).toBe(true);
  });

  it("paging back clears the retirement so older live rows may return", () => {
    const store = new NexusSessionStreamStore();
    const chat = seedChat(store);
    const liveTail = [...chat.staleLive, ...chat.tailLive];
    liveTurn(store, chat, 0, liveTail);
    const retired = chat.staleLive.find((row) => !store.getSnapshot(LANE).rows.has(row.id!))!;
    const older = savedText(0, BASE - 26 * 60_000);
    store.prependPage(LANE, [older], {
      canonicalRowIds: [older.id!],
      canonicalContent: [older],
      hasBefore: false,
      hasAfter: false,
      beforeCursor: null,
      afterCursor: null,
      headRootId: ROOT,
      headRevision: chat.nextRev,
    });
    store.apply({ op: "upsert", session: LANE, row: { ...retired }, sourceSeq: retired.sourceSeq });
    expect(store.getSnapshot(LANE).rows.has(retired.id!)).toBe(true);
  });

  it("an unbound delivery event is consumed once: catch-up replays of it are no-ops", () => {
    const store = new NexusSessionStreamStore();
    seedChat(store);
    store.bindRuntimeSession(LANE, "s_coordinator");
    const inputSeen = {
      kind: "input_seen",
      stage: "sent",
      tier: "proxy",
      sessionId: "s_coordinator",
      deliveredSeq: 277,
      deliveryEpoch: "epoch-1",
    } as never;
    store.apply({ op: "delivery_status", session: LANE, delivery: inputSeen });
    const after = store.getSnapshot(LANE);
    expect(after.lastDeliveredSeq).toBe(277);
    expect(after.deliveryEpoch).toBe("epoch-1");
    logs.entries.length = 0;
    // The same event again (the next read's catch-up) changes nothing.
    store.apply({ op: "delivery_status", session: LANE, delivery: inputSeen });
    store.apply({ op: "delivery_status", session: LANE, delivery: inputSeen });
    expect(store.getSnapshot(LANE)).toBe(after);
    expect(logs.entries.filter((entry) => entry.event === "chat.delivery.unmatched")).toEqual([]);
  });
});
