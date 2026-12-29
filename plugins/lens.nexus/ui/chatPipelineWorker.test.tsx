// @vitest-environment jsdom
// Async chat pipeline Web Worker, paint-only local cache, O(n log n)
// relative-order LIS, ~6 ms yielded main-thread commit slices, mobile
// unsettled-reply turn-order stability, and <50 ms large-chat perf gate.
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RawView } from "@/ui/features/chat/rows/tool-call/RawView";
import type { ToolCallChip } from "@/lib/types";
import type { NexusConversationRow } from "./chatContract";
import {
  ChatPipelineClient,
  YieldedSliceQueue,
  runInYieldedSlices,
  type WorkerLike,
} from "./chatPipelineClient";
import { handleChatPipelineWorkerRequest } from "./chatPipeline.worker";
import type {
  ChatPipelineRequest,
  ChatPipelineResponse,
} from "./chatPipelineTypes";
import {
  SessionOrderAuditor,
  computeRelativeOrderMoves,
  orderConversationRows,
} from "./conversationOrder";
import {
  LocalChatCache,
  sanitizeRowForLocalCache,
  trimRowsForLocalCache,
} from "./localChatCache";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function makeRow(
  id: string,
  body: string,
  when: number,
  extra: Partial<NexusConversationRow> = {},
): NexusConversationRow {
  return {
    key: `row:${id}`,
    messageId: id,
    author: extra.mine ? "principal" : "Designer",
    authorKind: extra.mine ? "human" : "agent",
    sessionId: "s_helper62bf8",
    mine: Boolean(extra.mine),
    body,
    when,
    ...extra,
  };
}

function makeLargeToolFixture(count = 188): NexusConversationRow[] {
  const bigBlob = "x".repeat(30_000);
  const rows: NexusConversationRow[] = [];
  for (let i = 0; i < count; i += 1) {
    const when = 1_766_000_000_000 + i * 1000;
    const isTool = i % 10 !== 0;
    rows.push(
      makeRow(`m_${i}`, isTool ? "" : `Message body ${i}`, when, {
        rowSource: "pact",
        order: { kind: "pact", fileIdentity: "pact:designer", revision: i + 1, ordinal: i },
        pactOrder: { kind: "pact", fileIdentity: "pact:designer", revision: i + 1, ordinal: i },
        ...(isTool
          ? {
              tool: {
                id: `tool_${i}`,
                name: i % 2 === 0 ? "Bash" : "Read",
                status: "done",
                args: JSON.stringify({
                  command: `rg -n "pattern_${i}" src/plugins/`,
                  description: `Search batch ${i}`,
                  payload: bigBlob,
                }),
                result: JSON.stringify({ stdout: bigBlob, exitCode: 0 }),
              },
            }
          : {}),
      }),
    );
  }
  return rows;
}

/** Brute-force O(n^2) reference LIS matching computeRelativeOrderMoves exactly. */
function bruteForceRelativeOrderMoves(
  shared: ReadonlyArray<{ id: string; prevIndex: number; keyChanged: boolean }>,
): Map<string, number> {
  const moves = new Map<string, number>();
  const n = shared.length;
  if (n <= 1) {
    for (const s of shared) moves.set(s.id, 0);
    return moves;
  }
  const byPrev = shared
    .map((entry, currRank) => ({ currRank, prevIndex: entry.prevIndex }))
    .sort((a, b) => a.prevIndex - b.prevIndex || a.currRank - b.currRank);
  const prevRankOf = new Array<number>(n);
  for (let r = 0; r < n; r += 1) prevRankOf[byPrev[r]!.currRank] = r;

  let monotonic = true;
  for (let i = 1; i < n; i += 1) {
    if (prevRankOf[i]! < prevRankOf[i - 1]!) {
      monotonic = false;
      break;
    }
  }
  if (monotonic) {
    for (const s of shared) moves.set(s.id, 0);
    return moves;
  }

  const len = new Array<number>(n).fill(1);
  const stableWeight: number[] = shared.map((s) => (s.keyChanged ? 0 : 1));
  const parent = new Array<number>(n).fill(-1);
  let bestEnd = 0;
  for (let i = 0; i < n; i += 1) {
    const selfStable = shared[i]!.keyChanged ? 0 : 1;
    for (let j = 0; j < i; j += 1) {
      if (prevRankOf[j]! >= prevRankOf[i]!) continue;
      const candLen = len[j]! + 1;
      const candStable = stableWeight[j]! + selfStable;
      if (
        candLen > len[i]! ||
        (candLen === len[i]! && candStable > stableWeight[i]!)
      ) {
        len[i] = candLen;
        stableWeight[i] = candStable;
        parent[i] = j;
      }
    }
    if (
      len[i]! > len[bestEnd]! ||
      (len[i]! === len[bestEnd]! && stableWeight[i]! > stableWeight[bestEnd]!)
    ) {
      bestEnd = i;
    }
  }
  const inBackbone = new Set<number>();
  for (let cur = bestEnd; cur !== -1; cur = parent[cur]!) inBackbone.add(cur);

  for (let i = 0; i < n; i += 1) {
    if (inBackbone.has(i)) {
      moves.set(shared[i]!.id, 0);
      continue;
    }
    const delta = i - prevRankOf[i]!;
    if (delta !== 0) {
      moves.set(shared[i]!.id, delta);
    } else {
      let crossedLaterPredecessor = false;
      for (let j = 0; j < i; j += 1) {
        if (prevRankOf[j]! > prevRankOf[i]!) {
          crossedLaterPredecessor = true;
          break;
        }
      }
      moves.set(shared[i]!.id, crossedLaterPredecessor ? 1 : -1);
    }
  }
  return moves;
}

describe("async chat pipeline, paint-only cache, and turn ordering", () => {
  it("fences worker requests by (sessionKey, revision), cancels superseded work, and bounds visibleRows", async () => {
    const posted: ChatPipelineRequest[] = [];
    const listeners = new Set<(event: { data?: ChatPipelineResponse }) => void>();
    const cancelledUpTo = new Map<string, number>();
    const deferredQueue: ChatPipelineRequest[] = [];

    const fakeWorker: WorkerLike = {
      postMessage(msg) {
        posted.push(msg);
        if (msg.type === "cancel") {
          handleChatPipelineWorkerRequest(msg, cancelledUpTo);
          return;
        }
        deferredQueue.push(msg);
      },
      addEventListener(type, listener) {
        if (type === "message") listeners.add(listener);
      },
      terminate: vi.fn(),
    };

    const flushWorker = () => {
      while (deferredQueue.length > 0) {
        const req = deferredQueue.shift()!;
        const res = handleChatPipelineWorkerRequest(req, cancelledUpTo);
        if (res) {
          for (const listener of listeners) listener({ data: res });
        }
      }
    };

    const client = new ChatPipelineClient({
      workerFactory: () => fakeWorker,
      visibleWindowLimit: 5,
    });

    const firstBatch = Array.from({ length: 12 }, (_, i) => makeRow(`r1_${i}`, `v1-${i}`, i + 1));
    const secondBatch = Array.from({ length: 12 }, (_, i) => makeRow(`r2_${i}`, `v2-${i}`, i + 100));

    const p1 = client.prepareCacheWrite({
      sessionKey: "session:designer",
      existing: [],
      live: firstBatch,
      mode: "replace",
      limit: 50,
    });
    const p2 = client.prepareCacheWrite({
      sessionKey: "session:designer",
      existing: [],
      live: secondBatch,
      mode: "replace",
      limit: 50,
    });

    // Superseding revision 1 must emit an explicit cancel frame to the worker.
    expect(posted.some((m) => m.type === "cancel" && m.sessionKey === "session:designer" && m.upToRevision === 1)).toBe(true);

    flushWorker();

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toBeNull();
    expect(r2).not.toBeNull();
    expect(r2!.revision).toBe(2);
    expect(r2!.rows).toHaveLength(12);
    // Only bounded visible tail rows are returned for React rendering.
    expect(r2!.visibleRows).toHaveLength(5);
    expect(r2!.visibleRows.map((r) => r.messageId)).toEqual([
      "r2_7",
      "r2_8",
      "r2_9",
      "r2_10",
      "r2_11",
    ]);

    client.dispose();
    expect(fakeWorker.terminate).toHaveBeenCalledTimes(1);
  });

  it("yields main-thread work in ~6 ms slices with cancellation and backpressure coalescing", async () => {
    let clock = 0;
    let yieldCount = 0;
    const items = Array.from({ length: 10 }, (_, i) => i);
    const seen: number[] = [];

    const summary = await runInYieldedSlices(
      items,
      (item) => {
        seen.push(item);
        clock += 3; // 2 items = 6 ms -> yield before next slice
      },
      {
        budgetMs: 6,
        now: () => clock,
        yieldFn: async () => {
          yieldCount += 1;
        },
      },
    );
    expect(seen).toEqual(items);
    expect(summary.cancelled).toBe(false);
    expect(summary.slices).toBe(5);
    expect(yieldCount).toBe(4);

    // YieldedSliceQueue coalesces multiple revisions for one key and enforces backpressure.
    let qClock = 0;
    const executed: Array<[string, number]> = [];
    const queue = new YieldedSliceQueue<number>({
      budgetMs: 6,
      maxPending: 2,
      now: () => qClock,
      yieldFn: async () => {
        await Promise.resolve();
      },
    });
    queue.enqueue("lane-a", 1, 100, (v) => {
      executed.push(["lane-a", v]);
      qClock += 6;
    });
    queue.enqueue("lane-a", 2, 200, (v) => {
      executed.push(["lane-a", v]);
      qClock += 6;
    });
    queue.enqueue("lane-b", 1, 10, (v) => {
      executed.push(["lane-b", v]);
      qClock += 6;
    });
    // Backpressure: maxPending=2 drops oldest ("lane-b" or "lane-a" depending on insertion order).
    queue.enqueue("lane-c", 1, 30, (v) => {
      executed.push(["lane-c", v]);
      qClock += 6;
    });
    await queue.flushForTest();
    expect(queue.getStats().droppedByBackpressure).toBe(1);
    // lane-a's superseded rev 1 (100) must never run.
    expect(executed.some(([, val]) => val === 100)).toBe(false);
    expect(executed.some(([k, val]) => k === "lane-c" && val === 30)).toBe(true);
    queue.dispose();
  });

  it("caches paint-only tool summaries with zero main-thread JSON, single-pass worker sizing, and on-demand notice in RawView", () => {
    const hugeSecretPayload = `HUGE_RESULT_${"z".repeat(80_000)}`;
    const rows = Array.from({ length: 50 }, (_, i) =>
      makeRow(`t_${i}`, "", i + 1, {
        tool: {
          id: `call_${i}`,
          name: "Bash",
          status: "done",
          args: JSON.stringify({
            command: `git status --short #${i}`,
            hugeBlob: hugeSecretPayload,
          }),
          result: hugeSecretPayload,
        },
      }),
    );

    const stringifySpy = vi.spyOn(JSON, "stringify");
    const parseSpy = vi.spyOn(JSON, "parse");
    const result = trimRowsForLocalCache(rows, { limit: 50, maxBytes: 512 * 1024 });

    expect(result.rows).toHaveLength(50);
    // Main-thread projection and byte budgeting must perform ZERO JSON.parse / JSON.stringify calls.
    expect(stringifySpy).toHaveBeenCalledTimes(0);
    expect(parseSpy).toHaveBeenCalledTimes(0);
    expect(result.bytes).toBeLessThan(32 * 1024);

    for (const r of result.rows) {
      expect(r.tool?.result).toBe("");
      expect(r.tool?.detailsOmitted).toBe(true);
      expect(r.tool?.summary).toMatch(/^git status --short #\d+$/);
      expect(r.tool?.args).not.toContain("HUGE_RESULT_");
    }

    // Worker exact byte-budgeting stringifies each kept row AT MOST ONCE off the main thread.
    const workerRes = handleChatPipelineWorkerRequest(
      {
        type: "cache_prepare_write",
        requestId: 1,
        sessionKey: "session:worker-test",
        revision: 1,
        existing: [],
        live: rows,
        mode: "replace",
        limit: 50,
        maxBytes: 512 * 1024,
        visibleWindowLimit: 50,
      },
      new Map(),
    );
    expect(workerRes?.type).toBe("result");
    expect(stringifySpy.mock.calls.length).toBeLessThanOrEqual(50);
    if (workerRes && workerRes.type === "result" && workerRes.kind === "cache_prepare_write") {
      expect(workerRes.rows).toHaveLength(50);
      expect(workerRes.bytes).toBeLessThan(25 * 1024);
      expect(JSON.stringify(workerRes.rows)).not.toContain("HUGE_RESULT_");
    }

    // Verify sanitizeRowForLocalCache also handles oversized args without JSON.parse blowup.
    const clean = sanitizeRowForLocalCache(rows[0]!);
    expect(clean?.tool?.summary).toBe("git status --short #0");
    expect(clean?.tool?.detailsOmitted).toBe(true);

    // RawView renders a clear on-demand message when a cached tool row is expanded.
    const chip: ToolCallChip = {
      id: "nexus-tool:call_0",
      kind: "tool_call",
      name: "shell",
      params: { command: "git status --short #0" },
      status: "done",
      detailsOmitted: true,
      timestamp: 1,
    };
    render(<RawView chip={chip} rawResponse={null} />);
    expect(screen.getByText(/not stored in local cache/i)).toBeTruthy();
  });

  it("keeps Worker-unavailable fallback and LocalChatCache immediate writes bounded with zero main-thread JSON on rows", async () => {
    const huge = "q".repeat(40_000);
    const largeRows = Array.from({ length: 400 }, (_, i) =>
      makeRow(`fb_${i}`, `body-${i}`, 1_766_000_000_000 + i * 1000, {
        tool: {
          id: `t_${i}`,
          name: "Bash",
          status: "done",
          args: `{"command":"echo ${i}","blob":"${huge}"}`,
          result: huge,
        },
      }),
    );

    const stringifySpy = vi.spyOn(JSON, "stringify");
    const parseSpy = vi.spyOn(JSON, "parse");

    // 1. Worker-unavailable fallback stays bounded and never invokes JSON.parse / JSON.stringify.
    const client = new ChatPipelineClient({
      workerFactory: () => null,
      visibleWindowLimit: 50,
    });
    const prep = await client.prepareCacheWrite({
      sessionKey: "session:fallback",
      existing: [],
      live: largeRows,
      mode: "replace",
      limit: 50,
    });
    const ord = await client.orderReconcile({
      sessionKey: "session:fallback",
      rows: largeRows,
      visibleWindowLimit: 50,
    });
    expect(prep?.rows).toHaveLength(50);
    expect(ord?.rows.length).toBeLessThanOrEqual(256);
    expect(ord?.visibleRows).toHaveLength(50);
    expect(stringifySpy).toHaveBeenCalledTimes(0);
    expect(parseSpy).toHaveBeenCalledTimes(0);

    // 2. LocalChatCache options.immediate projects only the bounded paint-only tail with zero row JSON calls.
    const cache = new LocalChatCache(null, { limit: 50, writeDebounceMs: 0, pipeline: client });
    const viewer = {
      gatewayUrl: "http://127.0.0.1:4100",
      localOperatorName: "principal",
      localOperatorProject: "default",
    };
    stringifySpy.mockClear();
    parseSpy.mockClear();
    cache.write(viewer, { mode: "thread", target: "t_imm" }, largeRows, { immediate: true });
    const peeked = cache.peek(viewer, { mode: "thread", target: "t_imm" });
    expect(peeked?.messages).toHaveLength(50);
    expect(peeked?.messages[0]?.messageId).toBe("fb_350");
    expect(peeked?.messages[49]?.messageId).toBe("fb_399");
    expect(peeked?.messages.every((m) => m.tool?.result === "" && m.tool?.detailsOmitted)).toBe(true);
    // Only localChatViewerSignature calls JSON.stringify (on 3 short scalar strings); never on rows.
    for (const call of stringifySpy.mock.calls) {
      const arg = call[0];
      expect(Array.isArray(arg) && arg.length === 3 && typeof arg[0] === "string").toBe(true);
    }
    expect(parseSpy).toHaveBeenCalledTimes(0);

    cache.dispose();
    client.dispose();
  });

  it("matches brute-force O(n^2) LIS exactly in O(n log n) computeRelativeOrderMoves", () => {
    let seed = 0x1909_2026;
    const nextRand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 0x1_0000_0000;
    };

    for (let trial = 0; trial < 30; trial += 1) {
      const size = 10 + (trial % 25);
      const prevIndices = Array.from({ length: size }, (_, i) => i * 2);
      for (let i = prevIndices.length - 1; i > 0; i -= 1) {
        const j = Math.floor(nextRand() * (i + 1));
        [prevIndices[i], prevIndices[j]] = [prevIndices[j]!, prevIndices[i]!];
      }
      const shared = prevIndices.map((prevIndex, currIdx) => ({
        id: `k_${currIdx}`,
        prevIndex,
        keyChanged: nextRand() < 0.3,
      }));

      const fast = computeRelativeOrderMoves(shared);
      const ref = bruteForceRelativeOrderMoves(shared);
      expect(fast.size).toBe(ref.size);
      // Optimal stationary backbone cardinality and unchanged-row tie-break weight must match exactly.
      const fastZero = shared.filter((s) => fast.get(s.id) === 0);
      const refZero = shared.filter((s) => ref.get(s.id) === 0);
      expect(fastZero.length).toBe(refZero.length);
      expect(fastZero.filter((s) => !s.keyChanged).length).toBe(
        refZero.filter((s) => !s.keyChanged).length,
      );
    }
  });

  it("keeps unsettled live agent reply ahead of a later user message so zero visible rows move on PACT settle (22:58-23:01 mobile regression)", () => {
    const auditor = new SessionOrderAuditor();

    // Step 1: msg1 already recorded in PACT, reply1 arrives live (unsettled, no PACT yet).
    const msg1 = makeRow("msg1", "Explain Watch Dogs", 1000, {
      mine: true,
      clientMessageId: "cm_1",
      rowSource: "pact",
      order: { kind: "pact", fileIdentity: "pact:coordinator", revision: 10, ordinal: 10 },
      pactOrder: { kind: "pact", fileIdentity: "pact:coordinator", revision: 10, ordinal: 10 },
    });
    const reply1Unsettled = makeRow("reply1", "Watch Dogs explanation...", 2000, {
      mine: false,
      rowSource: "live",
      order: { kind: "arrival", tsMs: 2000 },
    });

    const orderedBeforeSecondPrompt = orderConversationRows([msg1, reply1Unsettled]);
    expect(orderedBeforeSecondPrompt.map((r) => r.messageId)).toEqual(["msg1", "reply1"]);
    const audit1 = auditor.observe(orderedBeforeSecondPrompt, { session: "coordinator", harness: "claude" });
    expect(audit1.every((e) => e.moved_by === 0)).toBe(true);

    // Step 2: Operator sends msg2 while manager is working; msg2 gets transcript/PACT
    // confirmation BEFORE reply1 settles in PACT. msg2 must stay BELOW reply1.
    const msg2Confirmed = makeRow("msg2", "But I thought we were logging...", 3000, {
      mine: true,
      clientMessageId: "cm_2",
      rowSource: "pact",
      order: { kind: "transcript", index: 12, tsMs: 3000 },
      pactOrder: { kind: "pact", fileIdentity: "pact:coordinator", revision: 12, ordinal: 12 },
    });

    const orderedAfterSecondPrompt = orderConversationRows([msg1, reply1Unsettled, msg2Confirmed]);
    expect(orderedAfterSecondPrompt.map((r) => r.messageId)).toEqual(["msg1", "reply1", "msg2"]);
    const audit2 = auditor.observe(orderedAfterSecondPrompt, { session: "coordinator", harness: "claude" });
    expect(audit2.every((e) => e.moved_by === 0)).toBe(true);

    // Step 3: reply1 settles in PACT at ordinal 11 -> zero visible rows move!
    const reply1Settled = makeRow("reply1", "Watch Dogs explanation...", 2000, {
      mine: false,
      rowSource: "pact",
      order: { kind: "pact", fileIdentity: "pact:coordinator", revision: 11, ordinal: 11 },
      pactOrder: { kind: "pact", fileIdentity: "pact:coordinator", revision: 11, ordinal: 11 },
    });

    const orderedAfterReplySettles = orderConversationRows([msg1, reply1Settled, msg2Confirmed]);
    expect(orderedAfterReplySettles.map((r) => r.messageId)).toEqual(["msg1", "reply1", "msg2"]);
    const audit3 = auditor.observe(orderedAfterReplySettles, { session: "coordinator", harness: "claude" });
    expect(audit3.every((e) => e.moved_by === 0)).toBe(true);
    expect(audit3.every((e) => e.stepMovedBy === 0)).toBe(true);
  });

  it("completes main-thread chat-load + 20-mutation cache burst in under 50 ms on a 188-row large-tool fixture", async () => {
    const fixture = makeLargeToolFixture(188);
    const cache = new LocalChatCache(null, { limit: 50, writeDebounceMs: 120 });
    const viewer = {
      gatewayUrl: "http://127.0.0.1:4100",
      localOperatorName: "principal",
      localOperatorProject: "default",
    };
    const scope = {
      mode: "session" as const,
      target: "Designer",
      agentId: "a_designer",
      sessionId: "s_helper62bf8",
    };

    const start = performance.now();
    const ordered = orderConversationRows(fixture);
    // Simulate a 20-mutation streaming burst hitting localChatCache.write on the main thread.
    for (let burst = 0; burst < 20; burst += 1) {
      cache.write(viewer, scope, ordered, { mode: "replace" });
    }
    const mainThreadMs = performance.now() - start;

    expect(ordered).toHaveLength(188);
    expect(mainThreadMs).toBeLessThan(50);

    // Allow the coalesced async worker job to commit paint-only rows into memory.
    await new Promise((resolve) => setTimeout(resolve, 25));
    const cached = cache.peek(viewer, scope);
    expect(cached).not.toBeNull();
    expect(cached!.messages).toHaveLength(50);
    expect(cached!.messages.every((m) => !m.tool || (m.tool.result === "" && m.tool.detailsOmitted))).toBe(true);

    cache.dispose();
  });
});
