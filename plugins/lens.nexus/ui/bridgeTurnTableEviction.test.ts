import { describe, expect, it } from "vitest";
import {
  BRIDGE_TURN_TABLE_DEFAULT_LIMIT,
  BRIDGE_TURN_TABLE_MAX_EVICTED_IDS,
  BridgeTurnTable,
  type TurnTableHistoryTurn,
} from "./bridgeTurnTable";
import { BridgeChatReader, BridgeLiveHub, MAX_BRIDGE_SEEN_ENTRIES } from "./bridgeChatReader";
import { BridgeHistoryController } from "./bridgeHistory";

function emitCompleteSavedTurn(
  target: BridgeChatReader | BridgeTurnTable,
  opts: {
    agentId: string;
    sessionId: string;
    turnIdx: number;
    step: number;
    text: string;
    bootId?: string;
    delayReceipt?: boolean;
  },
) {
  const bootId = opts.bootId ?? "b1";
  const turnId = `t_${opts.agentId}_${opts.turnIdx}`;
  const baseSeq = opts.step * 10;
  const pieceFrames = [
    {
      bootId,
      liveSeq: baseSeq,
      bridgeSeq: baseSeq,
      agentId: opts.agentId,
      sessionId: opts.sessionId,
      turnId,
      step: opts.step,
      pieceSeq: 1,
      pieceKind: "text",
      complete: false,
      occurredAt: 1000 + opts.turnIdx * 100,
      payload: { text: opts.text },
    },
    {
      bootId,
      liveSeq: baseSeq + 1,
      bridgeSeq: baseSeq + 1,
      agentId: opts.agentId,
      sessionId: opts.sessionId,
      turnId,
      step: opts.step,
      pieceSeq: 2,
      pieceKind: "turn_end",
      complete: true,
      pieceCount: 2,
      occurredAt: 1050 + opts.turnIdx * 100,
      payload: { status: "completed" },
    },
  ];
  const receiptFrame = {
    event: "live.turn_recorded",
    bootId,
    liveSeq: baseSeq + 2,
    bridgeSeq: baseSeq + 2,
    agentId: opts.agentId,
    sessionId: opts.sessionId,
    turnId,
    complete: true,
    expectedPieces: 2,
    recordedPieces: 2,
    missingPieces: [],
  };
  const frames = opts.delayReceipt ? pieceFrames : [...pieceFrames, receiptFrame];
  for (const frame of frames) {
    if (target instanceof BridgeChatReader) target.ingest(frame, "live");
    else target.addLiveFrame(frame, "live");
  }
  return { turnId, frames: [...pieceFrames, receiptFrame], receiptFrame };
}

function historyTurnFor(opts: { turnId: string; step: number; text: string; idx: number }): TurnTableHistoryTurn {
  return {
    turnId: opts.turnId,
    status: "completed",
    complete: true,
    expectedPieces: 2,
    firstStep: opts.step,
    lastStep: opts.step,
    startedAt: 1000 + opts.idx * 100,
    finalizedAt: 1050 + opts.idx * 100,
    messages: [
      {
        id: `msg_${opts.turnId}`,
        ordinal: 1,
        role: "assistant",
        author: "agent",
        createdAt: 1000 + opts.idx * 100,
        finalizedAt: 1050 + opts.idx * 100,
        blocks: [
          {
            blockId: `blk_${opts.turnId}`,
            type: "text",
            stepNumber: opts.step,
            stepId: `s_${opts.step}`,
            pieceSeq: 1,
            helperId: null,
            callId: null,
            finished: true,
            truncated: false,
            text: opts.text,
            name: null,
            input: "",
            output: "",
            status: "completed",
            createdAt: 1000 + opts.idx * 100,
          },
        ],
      },
    ],
  };
}

describe("BridgeTurnTable & BridgeChatReader bounded eviction", () => {
  it("keeps 20 agents flat at <=300 saved ended turns across 30 simulated minutes", () => {
    const readers = Array.from({ length: 20 }, (_, i) => new BridgeChatReader(`a_${i}`, `s_${i}`));
    for (let min = 1; min <= 30; min += 1) {
      for (let a = 0; a < 20; a += 1) {
        const reader = readers[a]!;
        for (let k = 0; k < 12; k += 1) {
          const turnIdx = (min - 1) * 12 + k;
          emitCompleteSavedTurn(reader, {
            agentId: `a_${a}`,
            sessionId: `s_${a}`,
            turnIdx,
            step: turnIdx + 1,
            text: `min=${min} agent=${a} turn=${k} payload`,
          });
        }
      }
    }
    for (const reader of readers) {
      expect(reader.turnTable.turnCount()).toBe(BRIDGE_TURN_TABLE_DEFAULT_LIMIT);
      expect(reader.evictedTurnCount()).toBe(60);
    }
  });

  it("never evicts running, unsaved, failed turn_end, hole-bearing, or protected turns", () => {
    const protectedIds = new Set(["t_a_safe_5"]);
    const table = new BridgeTurnTable({
      agentId: "a_safe",
      sessionId: "s_safe",
      maxTurns: 5,
      protectedTurnIds: protectedIds,
    });
    // Unsaved (ended, no receipt)
    table.addLiveFrame({ bootId: "b1", liveSeq: 1, bridgeSeq: 1, agentId: "a_safe", sessionId: "s_safe", turnId: "t_unsaved", step: 1, pieceSeq: 1, pieceKind: "text", payload: { text: "unsaved" } });
    table.addLiveFrame({ bootId: "b1", liveSeq: 2, bridgeSeq: 2, agentId: "a_safe", sessionId: "s_safe", turnId: "t_unsaved", step: 1, pieceSeq: 2, pieceKind: "turn_end", pieceCount: 2, payload: { status: "completed" } });
    // Running (not ended)
    table.addLiveFrame({ bootId: "b1", liveSeq: 3, bridgeSeq: 3, agentId: "a_safe", sessionId: "s_safe", turnId: "t_running", step: 2, pieceSeq: 1, pieceKind: "text", payload: { text: "running" } });
    // Failed turn_end WITHOUT separate turn_error piece + complete receipt
    table.addLiveFrame({ bootId: "b1", liveSeq: 4, bridgeSeq: 4, agentId: "a_safe", sessionId: "s_safe", turnId: "t_failed_end", step: 3, pieceSeq: 1, pieceKind: "text", payload: { text: "partial" } });
    table.addLiveFrame({ bootId: "b1", liveSeq: 5, bridgeSeq: 5, agentId: "a_safe", sessionId: "s_safe", turnId: "t_failed_end", step: 3, pieceSeq: 2, pieceKind: "turn_end", pieceCount: 2, payload: { status: "failed" } });
    table.addLiveFrame({ event: "live.turn_recorded", bootId: "b1", agentId: "a_safe", sessionId: "s_safe", turnId: "t_failed_end", complete: true, expectedPieces: 2, recordedPieces: 2, missingPieces: [] });
    // Hole-bearing (missing piece 1)
    table.addLiveFrame({ bootId: "b1", liveSeq: 6, bridgeSeq: 6, agentId: "a_safe", sessionId: "s_safe", turnId: "t_hole", step: 4, pieceSeq: 2, pieceKind: "turn_end", pieceCount: 2, payload: { status: "completed" } });
    table.addLiveFrame({ event: "live.turn_recorded", bootId: "b1", agentId: "a_safe", sessionId: "s_safe", turnId: "t_hole", complete: true, expectedPieces: 2, recordedPieces: 2, missingPieces: [] });
    // Saved & ended, protected
    emitCompleteSavedTurn(table, { agentId: "a_safe", sessionId: "s_safe", turnIdx: 5, step: 5, text: "protected" });
    // Saved & ended, NOT protected (must be evicted)
    emitCompleteSavedTurn(table, { agentId: "a_safe", sessionId: "s_safe", turnIdx: 6, step: 6, text: "evict-me" });

    for (let i = 7; i <= 12; i += 1) {
      emitCompleteSavedTurn(table, { agentId: "a_safe", sessionId: "s_safe", turnIdx: i, step: i, text: `turn ${i}` });
    }
    const evicted = table.evictSavedTurnsBeyond(5, protectedIds);
    expect(table.hasTurn("t_unsaved")).toBe(true);
    expect(table.hasTurn("t_running")).toBe(true);
    expect(table.hasTurn("t_failed_end")).toBe(true);
    expect(table.hasTurn("t_hole")).toBe(true);
    expect(table.hasTurn("t_a_safe_5")).toBe(true);
    expect(table.hasTurn("t_a_safe_6")).toBe(false);
    expect(table.getEvictedTurnCount()).toBeGreaterThan(0);
    expect(evicted).toEqual([]);
  });

  it("evicting non-adjacent turns with a newer turn retained does not reject an unseen middle WAL turn", () => {
    const table = new BridgeTurnTable({ agentId: "a_gap", sessionId: "s_gap", maxTurns: 1 });
    emitCompleteSavedTurn(table, { agentId: "a_gap", sessionId: "s_gap", turnIdx: 1, step: 1, text: "s1", bootId: "b1" });
    emitCompleteSavedTurn(table, { agentId: "a_gap", sessionId: "s_gap", turnIdx: 3, step: 3, text: "s3", bootId: "b1" });
    emitCompleteSavedTurn(table, { agentId: "a_gap", sessionId: "s_gap", turnIdx: 4, step: 4, text: "s4", bootId: "b1" });
    expect(table.hasTurn("t_a_gap_1")).toBe(false);
    expect(table.hasTurn("t_a_gap_3")).toBe(false);
    expect(table.hasTurn("t_a_gap_4")).toBe(true);
    expect(table.getEvictedStepRanges("b1")).toEqual([[1, 1], [3, 3]]);

    // Unseen WAL frame at step 2 MUST still be accepted!
    const accepted = table.addLiveFrame(
      {
        bootId: "b1",
        liveSeq: 20,
        bridgeSeq: 20,
        agentId: "a_gap",
        sessionId: "s_gap",
        turnId: "t_unseen_2",
        step: 2,
        pieceSeq: 1,
        pieceKind: "text",
        payload: { text: "late unseen step 2" },
      },
      "wal",
    );
    expect(accepted).toBe(true);
    expect(table.hasTurn("t_unseen_2")).toBe(true);
  });

  it("keeps running first turn and rejects evicted WAL even after 2049 evictions", () => {
    const table = new BridgeTurnTable({ agentId: "a_many", sessionId: "s_many", maxTurns: 5 });
    // Running turn pinned at step 1
    table.addLiveFrame({ bootId: "b1", liveSeq: 1, bridgeSeq: 1, agentId: "a_many", sessionId: "s_many", turnId: "t_pin", step: 1, pieceSeq: 1, pieceKind: "text", payload: { text: "still running" } });
    const total = BRIDGE_TURN_TABLE_MAX_EVICTED_IDS + 10;
    let sampleEvicted: ReturnType<typeof emitCompleteSavedTurn> | null = null;
    for (let i = 2; i <= total; i += 1) {
      const emitted = emitCompleteSavedTurn(table, { agentId: "a_many", sessionId: "s_many", turnIdx: i, step: i, text: `m-${i}`, bootId: "b1" });
      if (i === 5) sampleEvicted = emitted;
    }
    expect(table.hasTurn("t_pin")).toBe(true);
    expect(sampleEvicted).not.toBeNull();
    expect(table.hasTurn(sampleEvicted!.turnId)).toBe(false);
    // Even though sampleEvicted's individual turnId rotated out of evictedTurnIds,
    // contiguous step range coverage STILL drops its replayed WAL frames!
    const resurrected = table.addReplay([{ walKey: sampleEvicted!.turnId, frames: sampleEvicted!.frames }], "wal");
    expect(resurrected).toBe(0);
    expect(table.hasTurn(sampleEvicted!.turnId)).toBe(false);
  });

  it("runs eviction when delayed turn_recorded receipts arrive", () => {
    const table = new BridgeTurnTable({ agentId: "a_del", sessionId: "s_del", maxTurns: 2 });
    const pending: Array<ReturnType<typeof emitCompleteSavedTurn>> = [];
    for (let i = 1; i <= 6; i += 1) {
      pending.push(emitCompleteSavedTurn(table, { agentId: "a_del", sessionId: "s_del", turnIdx: i, step: i, text: `d-${i}`, delayReceipt: true }));
    }
    // None saved yet -> none evicted.
    expect(table.turnCount()).toBe(6);
    // Deliver delayed receipts -> table immediately enforces cap of 2!
    for (const item of pending) {
      table.addLiveFrame(item.receiptFrame, "live");
    }
    expect(table.turnCount()).toBe(2);
    expect(table.hasTurn("t_a_del_5")).toBe(true);
    expect(table.hasTurn("t_a_del_6")).toBe(true);
  });

  it("invalidates evicted range coverage on single-turn rewind", () => {
    const table = new BridgeTurnTable({ agentId: "a_rw1", sessionId: "s_rw1", maxTurns: 1 });
    emitCompleteSavedTurn(table, { agentId: "a_rw1", sessionId: "s_rw1", turnIdx: 1, step: 1, text: "one", bootId: "b1" });
    emitCompleteSavedTurn(table, { agentId: "a_rw1", sessionId: "s_rw1", turnIdx: 2, step: 2, text: "two", bootId: "b1" });
    expect(table.hasTurn("t_a_rw1_1")).toBe(false);
    expect(table.getEvictedStepRanges("b1")).toEqual([[1, 1]]);

    table.removeTurn("t_a_rw1_1", "rewind");
    expect(table.getEvictedStepRanges("b1")).toEqual([]);
    // Re-arriving turn at step 1 is accepted again after single rewind
    // (delay receipt so maxTurns: 1 does not immediately re-evict it as older than step 2).
    emitCompleteSavedTurn(table, {
      agentId: "a_rw1",
      sessionId: "s_rw1",
      turnIdx: 1,
      step: 1,
      text: "one-again",
      bootId: "b1",
      delayReceipt: true,
    });
    expect(table.hasTurn("t_a_rw1_1")).toBe(true);
  });

  it("scroll up after eviction restores evicted turns in order without doubles", () => {
    const reader = new BridgeChatReader("a_pg", "s_pg");
    for (let i = 0; i < 305; i += 1) {
      emitCompleteSavedTurn(reader, { agentId: "a_pg", sessionId: "s_pg", turnIdx: i, step: i + 1, text: `saved-${i}` });
    }
    expect(reader.turnTable.turnCount()).toBe(300);
    expect(reader.turnTable.hasTurn("t_a_pg_0")).toBe(false);
    expect(reader.turnTable.hasTurn("t_a_pg_4")).toBe(false);
    expect(reader.turnTable.hasTurn("t_a_pg_5")).toBe(true);

    reader.setTurnWindowLimit(1200);
    for (let i = 4; i >= 0; i -= 1) {
      reader.addHistoryTurn(
        historyTurnFor({ turnId: `t_a_pg_${i}`, step: i + 1, text: `saved-${i}`, idx: i }),
        { evict: false },
      );
    }
    expect(reader.turnTable.turnCount()).toBe(305);
    const rendered = reader.turnTable.renderTurns();
    expect(rendered[0]?.turnId).toBe("t_a_pg_0");
    expect(rendered[4]?.turnId).toBe("t_a_pg_4");
    expect(rendered[5]?.turnId).toBe("t_a_pg_5");
    expect(new Set(rendered.map((t) => t.turnId)).size).toBe(305);
  });

  it("handles legacy A/B/A boot replay without duplicating text and never drops unseen seq 1 after seq 2..2050", () => {
    const reader = new BridgeChatReader("a_aba", "s_aba");
    // Legacy frame on boot_A
    expect(
      reader.ingest({
        bootId: "boot_A",
        liveSeq: 10,
        bridgeSeq: 10,
        agentId: "a_aba",
        sessionId: "s_aba",
        step: 1,
        pieceKind: "text",
        payload: { text: "hello " },
      }),
    ).toBe(true);
    // Switch to boot_B
    expect(
      reader.ingest({
        bootId: "boot_B",
        liveSeq: 1,
        bridgeSeq: 1,
        agentId: "a_aba",
        sessionId: "s_aba",
        step: 2,
        pieceKind: "text",
        payload: { text: "world" },
      }),
    ).toBe(true);
    // Replay boot_A seq 10 -> MUST be deduplicated (no duplicate text)!
    expect(
      reader.ingest({
        bootId: "boot_A",
        liveSeq: 10,
        bridgeSeq: 10,
        agentId: "a_aba",
        sessionId: "s_aba",
        step: 1,
        pieceKind: "text",
        payload: { text: "hello " },
      }),
    ).toBe(false);

    // On boot_C, receive seq 2..2050 -> MUST NOT drop unseen seq 1!
    for (let seq = 2; seq <= MAX_BRIDGE_SEEN_ENTRIES + 2; seq += 1) {
      reader.ingest({
        bootId: "boot_C",
        liveSeq: seq,
        bridgeSeq: seq,
        agentId: "a_aba",
        sessionId: "s_aba",
        step: 5000 + seq,
        pieceKind: "turn_end",
        payload: { status: "completed" },
      });
    }
    expect(
      reader.ingest({
        bootId: "boot_C",
        liveSeq: 1,
        bridgeSeq: 1,
        agentId: "a_aba",
        sessionId: "s_aba",
        step: 5001,
        pieceKind: "turn_start",
        payload: {},
      }),
    ).toBe(true);
    // Duplicate seq 2 is still rejected.
    expect(
      reader.ingest({
        bootId: "boot_C",
        liveSeq: 2,
        bridgeSeq: 2,
        agentId: "a_aba",
        sessionId: "s_aba",
        step: 5002,
        pieceKind: "turn_end",
        payload: { status: "completed" },
      }),
    ).toBe(false);
  });

  it("clears eviction coverage and marks on explicit full rewind", () => {
    const table = new BridgeTurnTable({ agentId: "a_rw", sessionId: "s_rw", maxTurns: 2 });
    for (let i = 0; i < 4; i += 1) {
      emitCompleteSavedTurn(table, { agentId: "a_rw", sessionId: "s_rw", turnIdx: i, step: i + 1, text: `r-${i}`, bootId: "b1" });
    }
    table.evictSavedTurnsBeyond(2);
    expect(table.getEvictedStepRanges("b1")).toEqual([[1, 2]]);
    expect(table.getEvictedTurnCount()).toBe(2);

    table.clearAll("rewind");
    expect(table.turnCount()).toBe(0);
    expect(table.getEvictedStepRanges("b1")).toEqual([]);
    expect(table.getEvictedTurnCount()).toBe(0);
    emitCompleteSavedTurn(table, { agentId: "a_rw", sessionId: "s_rw", turnIdx: 0, step: 1, text: "rewound", bootId: "b1" });
    expect(table.hasTurn("t_a_rw_0")).toBe(true);
  });

  it("accepts a rewound early turn even after both eviction ID maps rotate out", () => {
    const table = new BridgeTurnTable({ agentId: "a_rot", sessionId: "s_rot", maxTurns: 1 });
    const total = BRIDGE_TURN_TABLE_MAX_EVICTED_IDS + 2;
    for (let i = 1; i <= total; i += 1) {
      emitCompleteSavedTurn(table, {
        agentId: "a_rot",
        sessionId: "s_rot",
        turnIdx: i,
        step: i,
        text: `turn-${i}`,
        bootId: "b1",
      });
    }
    expect(table.hasTurn("t_a_rot_1")).toBe(false);
    table.removeTurn("t_a_rot_1", "rewind");
    emitCompleteSavedTurn(table, {
      agentId: "a_rot",
      sessionId: "s_rot",
      turnIdx: 1,
      step: 1,
      text: "turn-one-resent",
      bootId: "b1",
      delayReceipt: true,
    });
    expect(table.hasTurn("t_a_rot_1")).toBe(true);
  });

  it("tracks boot scope per entry when a turn spans multiple boots", () => {
    const table = new BridgeTurnTable({ agentId: "a_xb", sessionId: "s_xb", maxTurns: 1 });
    table.addLiveFrame({
      bootId: "boot_A",
      liveSeq: 1,
      bridgeSeq: 1,
      agentId: "a_xb",
      sessionId: "s_xb",
      turnId: "t_mixed",
      step: 1,
      pieceSeq: 1,
      pieceKind: "text",
      payload: { text: "from A" },
    });
    table.addLiveFrame({
      bootId: "boot_B",
      liveSeq: 3,
      bridgeSeq: 3,
      agentId: "a_xb",
      sessionId: "s_xb",
      turnId: "t_mixed",
      step: 3,
      pieceSeq: 2,
      pieceKind: "turn_end",
      pieceCount: 2,
      payload: { status: "completed" },
    });
    table.addLiveFrame({
      event: "live.turn_recorded",
      bootId: "boot_B",
      agentId: "a_xb",
      sessionId: "s_xb",
      turnId: "t_mixed",
      complete: true,
      expectedPieces: 2,
      recordedPieces: 2,
      missingPieces: [],
    });
    emitCompleteSavedTurn(table, {
      agentId: "a_xb",
      sessionId: "s_xb",
      turnIdx: 10,
      step: 10,
      text: "later",
      bootId: "boot_B",
    });
    expect(table.hasTurn("t_mixed")).toBe(false);
    expect(table.getEvictedStepRanges("boot_A")).toEqual([[1, 1]]);
    expect(table.getEvictedStepRanges("boot_B")).toEqual([[3, 3]]);
    // Unseen frame on boot_A at position 3 MUST still be accepted!
    const accepted = table.addLiveFrame(
      {
        bootId: "boot_A",
        liveSeq: 30,
        bridgeSeq: 30,
        agentId: "a_xb",
        sessionId: "s_xb",
        turnId: "t_unseen_a",
        step: 3,
        pieceSeq: 1,
        pieceKind: "text",
        payload: { text: "unseen on A" },
      },
      "wal",
    );
    expect(accepted).toBe(true);
    expect(table.hasTurn("t_unseen_a")).toBe(true);
  });

  it("bounds sparse evicted interval arrays and avoids doubling retained legacy text on replay", () => {
    const table = new BridgeTurnTable({ agentId: "a_sp", sessionId: "s_sp", maxTurns: 1 });
    for (let s = 2; s <= 10000; s += 2) {
      emitCompleteSavedTurn(table, {
        agentId: "a_sp",
        sessionId: "s_sp",
        turnIdx: s,
        step: s,
        text: `sparse-${s}`,
        bootId: "b1",
      });
    }
    expect(table.getEvictedStepRanges("b1").length).toBeLessThanOrEqual(BRIDGE_TURN_TABLE_MAX_EVICTED_IDS);

    const reader = new BridgeChatReader("a_legacy_sp", "s_legacy_sp");
    // Initial legacy text chunk at sequence 2.
    expect(
      reader.ingest({
        bootId: "boot_S",
        liveSeq: 2,
        bridgeSeq: 2,
        agentId: "a_legacy_sp",
        sessionId: "s_legacy_sp",
        step: 2,
        pieceKind: "text",
        payload: { text: "keep-once " },
      }),
    ).toBe(true);
    // Push > MAX_BRIDGE_SEEN_ENTRIES sparse even sequences so interval array trims old ranges.
    for (let seq = 4; seq <= (MAX_BRIDGE_SEEN_ENTRIES + 10) * 2; seq += 2) {
      reader.ingest({
        bootId: "boot_S",
        liveSeq: seq,
        bridgeSeq: seq,
        agentId: "a_legacy_sp",
        sessionId: "s_legacy_sp",
        step: seq,
        pieceKind: "turn_end",
        payload: { status: "completed" },
      });
    }
    // Replay of retained sequence 2 MUST be rejected and never double its text.
    expect(
      reader.ingest(
        {
          bootId: "boot_S",
          liveSeq: 2,
          bridgeSeq: 2,
          agentId: "a_legacy_sp",
          sessionId: "s_legacy_sp",
          step: 2,
          pieceKind: "text",
          payload: { text: "keep-once " },
        },
        "wal",
      ),
    ).toBe(false);
    const body =
      reader.rows().find((r) => r.order?.kind === "step" && r.order.step === 2)?.body ?? "";
    expect(body).toBe("keep-once ");
  });

  it("refuses ambiguous rotated WAL replay on sparse eviction and preserves unrelated coverage on rewind", () => {
    // Sparse even positions past cap 1 + ID rotation: WAL replay of first text
    // must NOT recreate an unsaved turn until durable history reconciles it.
    const sparse = new BridgeTurnTable({ agentId: "a_sw", sessionId: "s_sw", maxTurns: 1 });
    const total = BRIDGE_TURN_TABLE_MAX_EVICTED_IDS + 4;
    let firstFrame: ReturnType<typeof emitCompleteSavedTurn> | null = null;
    for (let i = 1; i <= total; i += 1) {
      const emitted = emitCompleteSavedTurn(sparse, {
        agentId: "a_sw",
        sessionId: "s_sw",
        turnIdx: i,
        step: i * 2,
        text: `even-${i}`,
        bootId: "b1",
      });
      if (i === 1) firstFrame = emitted;
    }
    expect(sparse.hasTurn(firstFrame!.turnId)).toBe(false);
    expect(sparse.addLiveFrame(firstFrame!.frames[0]!, "wal")).toBe(false);
    expect(sparse.hasTurn(firstFrame!.turnId)).toBe(false);
    expect(sparse.getAmbiguousReplayTurnIds()).toContain(firstFrame!.turnId);
    // Durable history reconciles the ambiguous turn cleanly.
    expect(
      sparse.addHistoryTurn(
        historyTurnFor({ turnId: firstFrame!.turnId, step: 2, text: "even-1", idx: 1 }),
      ),
    ).toBe(true);
    expect(sparse.hasTurn(firstFrame!.turnId)).toBe(true);
    expect(sparse.getAmbiguousReplayTurnIds()).not.toContain(firstFrame!.turnId);

    // Contiguous positions past cap 1 + rotation: rewinding turn 2 must NOT
    // wipe unrelated coverage or let WAL replay recreate turn 1 as unsaved.
    const contig = new BridgeTurnTable({ agentId: "a_ct", sessionId: "s_ct", maxTurns: 1 });
    let t1: ReturnType<typeof emitCompleteSavedTurn> | null = null;
    for (let i = 1; i <= total; i += 1) {
      const emitted = emitCompleteSavedTurn(contig, {
        agentId: "a_ct",
        sessionId: "s_ct",
        turnIdx: i,
        step: i,
        text: `c-${i}`,
        bootId: "b1",
      });
      if (i === 1) t1 = emitted;
    }
    contig.removeTurn("t_a_ct_2", "rewind");
    expect(contig.addLiveFrame(t1!.frames[0]!, "wal")).toBe(false);
    expect(contig.hasTurn(t1!.turnId)).toBe(false);
    // Resending the actually rewound turn 2 IS accepted.
    emitCompleteSavedTurn(contig, {
      agentId: "a_ct",
      sessionId: "s_ct",
      turnIdx: 2,
      step: 2,
      text: "c-2-new",
      bootId: "b1",
      delayReceipt: true,
    });
    expect(contig.hasTurn("t_a_ct_2")).toBe(true);
  });

  it("bounds BridgeHistoryController turns across repeated receipt refreshes and protects only visible IDs", async () => {
    let headStart = 1;
    const makeHistoryPage = (from: number, count: number) => ({
      agentId: "a_hc",
      sessionId: "s_hc",
      recordingSource: "pact",
      livePosition: { bootId: "b1", liveSeq: from + count },
      contiguousFinishedStep: from + count - 1,
      openTurn: null,
      hasMore: from > 1,
      nextBefore: from > 1 ? `cursor_${from - 1}` : null,
      turns: Array.from({ length: count }, (_, idx) => {
        const n = from + count - 1 - idx;
        return historyTurnFor({ turnId: `t_hc_${n}`, step: n, text: `msg-${n}`, idx: n });
      }),
    });
    const listeners = new Set<(ev: unknown) => void>();
    const transport = {
      isAvailable: () => true,
      capabilities: () => ["live_piece", "history"],
      status: async () => ({
        available: true,
        reason: "ok",
        capabilities: ["live_piece", "history"],
      }),
      subscribe: () => {},
      unsubscribe: () => {},
      start: () => {},
      stop: () => {},
      onEvent: (cb: (ev: unknown) => void) => {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
      request: async (method: string, params: Record<string, unknown>) => {
        if (method === "core.query" && params.method === "session.history") {
          return { ok: true, result: makeHistoryPage(headStart, 20) };
        }
        return { ok: true, result: {} };
      },
      resetOffsets: () => {},
    };
    const hub = new BridgeLiveHub(transport as never);
    hub.start();
    const controller = new BridgeHistoryController(hub);
    controller.start();
    const emit = (ev: unknown) => {
      for (const cb of listeners) cb(ev);
    };
    emit({
      type: "status",
      status: { available: true, reason: "ok", capabilities: ["live_piece", "history"] },
    });
    emit({ type: "subscribed", daemonBootId: "b1", replay: [], snapshot: null });
    controller.openSession("a_hc", "s_hc");
    await new Promise((r) => setTimeout(r, 15));

    // Slide page 1 forward across 320 repeated turn_recorded receipts (overlapping window!).
    for (let k = 2; k <= 320; k += 1) {
      headStart = k;
      emit({
        type: "event",
        event: "live.turn_recorded",
        data: {
          bootId: "b1",
          agentId: "a_hc",
          sessionId: "s_hc",
          turnId: `t_hc_${k + 19}`,
          complete: true,
        },
      });
      await new Promise((r) => setTimeout(r, 0));
    }
    const reader = hub.openSessionReader("a_hc", "s_hc");
    // Must stay bounded at the 300-turn cap instead of retaining all 339 overlapping turns.
    expect(reader.turnTable.turnCount()).toBe(BRIDGE_TURN_TABLE_DEFAULT_LIMIT);
    expect(reader.turnTable.hasTurn("t_hc_1")).toBe(false);
    expect(reader.turnTable.hasTurn("t_hc_339")).toBe(true);
    // setVisibleTurnIds protects only the explicitly visible viewport turn IDs.
    controller.setVisibleTurnIds("a_hc", "s_hc", new Set(["t_hc_339"]));
    expect(reader.turnTable.hasTurn("t_hc_339")).toBe(true);
    controller.stop();
    hub.stop();
  });

  it("preserves unseen unsaved rotated WAL turn and reconciles it via history", () => {
    const table = new BridgeTurnTable({ agentId: "a_pend", sessionId: "s_pend", maxTurns: 1 });
    const total = BRIDGE_TURN_TABLE_MAX_EVICTED_IDS + 4;
    for (let i = 1; i <= total; i += 1) {
      emitCompleteSavedTurn(table, {
        agentId: "a_pend",
        sessionId: "s_pend",
        turnIdx: i,
        step: i * 2,
        text: `even-${i}`,
        bootId: "b1",
      });
    }
    // Unseen unsaved WAL frame at odd position 3 arrives after rotation.
    const unseenFrame = {
      bootId: "b1",
      liveSeq: 999999,
      bridgeSeq: 999999,
      agentId: "a_pend",
      sessionId: "s_pend",
      turnId: "t_unseen_odd",
      step: 3,
      pieceSeq: 1,
      pieceKind: "text",
      complete: false,
      occurredAt: 5000,
      payload: { text: "unsaved odd message" },
    };
    expect(table.addLiveFrame(unseenFrame, "wal")).toBe(false);
    expect(table.getAmbiguousReplayTurnIds()).toContain("t_unseen_odd");

    // Reconciling against complete durable history (which lacks t_unseen_odd) restores it!
    const res = table.reconcilePendingWal(new Set(["t_a_pend_1"]), { complete: true });
    expect(res.applied).toBe(1);
    expect(res.dropped).toBe(0);
    expect(res.overflowedTurnIds).toEqual([]);
    expect(table.hasTurn("t_unseen_odd")).toBe(true);
    expect(table.getAmbiguousReplayTurnIds()).not.toContain("t_unseen_odd");

    // Verify more than 64 pending frames (pieceSeq 1..65) with distinct liveSeq/bridgeSeq all apply.
    const multiId = "t_unseen_many_pieces";
    for (let pseq = 1; pseq <= 65; pseq += 1) {
      expect(
        table.addLiveFrame(
          {
            bootId: "b1",
            liveSeq: 1_000_000 + pseq,
            bridgeSeq: 2_000_000 + pseq,
            agentId: "a_pend",
            sessionId: "s_pend",
            turnId: multiId,
            step: 5,
            pieceSeq: pseq,
            pieceKind: "text",
            complete: false,
            occurredAt: 6000 + pseq,
            payload: { text: `chunk-${pseq} ` },
          },
          "wal",
        ),
      ).toBe(false);
    }
    const resMulti = table.reconcilePendingWal(new Set(), { complete: true });
    expect(resMulti.applied).toBe(65);
    expect(resMulti.overflowedTurnIds).toEqual([]);
    expect(table.hasTurn(multiId)).toBe(true);
  });

  it("advances loadEarlier past duplicate pages and bounds retained turns at 1200", async () => {
    const TOTAL = 1300;
    const allTurns = Array.from({ length: TOTAL }, (_, idx) => {
      const n = TOTAL - idx; // newest-first: 1300..1
      return historyTurnFor({ turnId: `t_pg_${n}`, step: n, text: `msg-${n}`, idx: n });
    });
    const listeners = new Set<(ev: unknown) => void>();
    const transport = {
      status: async () => ({
        available: true,
        reason: "ok",
        capabilities: ["live_piece", "history"],
      }),
      subscribe: () => {},
      unsubscribe: () => {},
      start: () => {},
      stop: () => {},
      onEvent: (cb: (ev: unknown) => void) => {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
      request: async (method: string, params: Record<string, unknown>) => {
        if (method === "core.query" && params.method === "session.history") {
          const inner = (params.params ?? {}) as { before?: string; limitTurns?: number };
          const limit = inner.limitTurns ?? 20;
          const startIdx = inner.before ? Number(inner.before) : 0;
          const slice = allTurns.slice(startIdx, startIdx + limit);
          const nextIdx = startIdx + slice.length;
          return {
            ok: true,
            result: {
              agentId: "a_pg1200",
              sessionId: "s_pg1200",
              recordingSource: "pact",
              livePosition: { bootId: "b1", liveSeq: TOTAL },
              contiguousFinishedStep: TOTAL,
              openTurn: null,
              hasMore: nextIdx < TOTAL,
              nextBefore: nextIdx < TOTAL ? String(nextIdx) : null,
              turns: slice,
            },
          };
        }
        return { ok: true, result: {} };
      },
      resetOffsets: () => {},
    };
    const hub = new BridgeLiveHub(transport as never);
    hub.start();
    const controller = new BridgeHistoryController(hub);
    controller.start();
    for (const cb of listeners) {
      cb({ type: "status", status: { available: true, reason: "ok", capabilities: ["live_piece", "history"] } });
      cb({ type: "subscribed", daemonBootId: "b1", replay: [], snapshot: null });
    }
    controller.openSession("a_pg1200", "s_pg1200");
    await new Promise((r) => setTimeout(r, 10));
    // Protect visible turn t_pg_1300 BEFORE paging past 1200 turns.
    controller.setVisibleTurnIds("a_pg1200", "s_pg1200", new Set(["t_pg_1300"]));

    // Page far enough to exceed 1200 turns; both controller and table stay bounded <= 1200.
    for (let p = 0; p < 65; p += 1) {
      await controller.loadEarlier("a_pg1200", "s_pg1200");
    }
    const reader = hub.openSessionReader("a_pg1200", "s_pg1200");
    expect(reader.turnTable.turnCount()).toBeLessThanOrEqual(1200);
    // Visible turn t_pg_1300 MUST stay protected while another non-visible saved turn is evicted!
    expect(reader.turnTable.hasTurn("t_pg_1300")).toBe(true);
    expect(reader.turnTable.hasTurn("t_pg_1")).toBe(true);
    expect(reader.turnTable.getEvictedTurnCount()).toBeGreaterThan(0);
    controller.stop();
    hub.stop();
  });

  it("triggers durable WAL replay and explicit recoverable notice when pending pieces or turns overflow", async () => {
    const runOverflowScenario = async (mode: "pieces" | "turns") => {
      let walReadCalls = 0;
      const listeners = new Set<(ev: unknown) => void>();
      const transport = {
        status: async () => ({
          available: true,
          reason: "ok",
          capabilities: ["live_piece", "history", "live_wal_read"],
        }),
        subscribe: () => {},
        unsubscribe: () => {},
        start: () => {},
        stop: () => {},
        onEvent: (cb: (ev: unknown) => void) => {
          listeners.add(cb);
          return () => listeners.delete(cb);
        },
        request: async (method: string, params: Record<string, unknown>) => {
          if (method === "live.wal.read") {
            walReadCalls += 1;
            if (mode === "turns" && walReadCalls === 2) {
              return {
                ok: true,
                result: {
                  turns: [
                    {
                      walKey: "t_ov_turn_1",
                      frames: [
                        {
                          bootId: "b1",
                          liveSeq: 800_001,
                          bridgeSeq: 900_001,
                          agentId: "a_ov",
                          sessionId: "s_ov",
                          turnId: "t_ov_turn_1",
                          step: 3,
                          pieceSeq: 1,
                          pieceKind: "text",
                          complete: false,
                          occurredAt: 8001,
                          payload: { text: "recovered-overflow-text" },
                        },
                      ],
                    },
                  ],
                },
              };
            }
            return { ok: true, result: { turns: [] } };
          }
          if (method === "core.query" && params.method === "session.history") {
            return {
              ok: true,
              result: {
                agentId: "a_ov",
                sessionId: "s_ov",
                recordingSource: "pact",
                livePosition: { bootId: "b1", liveSeq: 1 },
                contiguousFinishedStep: 1,
                openTurn: null,
                hasMore: false,
                nextBefore: null,
                turns: [],
              },
            };
          }
          return { ok: true, result: {} };
        },
        resetOffsets: () => {},
      };
      const hub = new BridgeLiveHub(transport as never);
      hub.start();
      const controller = new BridgeHistoryController(hub);
      controller.start();
      const reader = hub.openSessionReader("a_ov", "s_ov");
      reader.turnTable.setWindowLimit(1);

      // Force metadata rotation with even steps past cap 1.
      const total = BRIDGE_TURN_TABLE_MAX_EVICTED_IDS + 4;
      for (let i = 1; i <= total; i += 1) {
        emitCompleteSavedTurn(reader.turnTable, {
          agentId: "a_ov",
          sessionId: "s_ov",
          turnIdx: i,
          step: i * 2,
          text: `e-${i}`,
          bootId: "b1",
        });
      }

      if (mode === "pieces") {
        // 2050 distinct pieces in one rotated WAL turn -> overflows per-turn frame cap at 2049 and 2050.
        for (let pseq = 1; pseq <= 2050; pseq += 1) {
          reader.turnTable.addLiveFrame(
            {
              bootId: "b1",
              liveSeq: 500_000 + pseq,
              bridgeSeq: 600_000 + pseq,
              agentId: "a_ov",
              sessionId: "s_ov",
              turnId: "t_ov_pieces",
              step: 3,
              pieceSeq: pseq,
              pieceKind: "text",
              complete: false,
              occurredAt: 7000 + pseq,
              payload: { text: `p-${pseq}` },
            },
            "wal",
          );
        }
      } else {
        // 2049 distinct rotated WAL turns, with pieces 1 and 2 on t_ov_turn_1 -> overflows pending turn bucket cap.
        for (let k = 1; k <= BRIDGE_TURN_TABLE_MAX_EVICTED_IDS + 1; k += 1) {
          reader.turnTable.addLiveFrame(
            {
              bootId: "b1",
              liveSeq: 800_000 + k * 2,
              bridgeSeq: 900_000 + k * 2,
              agentId: "a_ov",
              sessionId: "s_ov",
              turnId: `t_ov_turn_${k}`,
              step: 3,
              pieceSeq: 1,
              pieceKind: "text",
              complete: false,
              occurredAt: 8000 + k,
              payload: { text: `t-${k}` },
            },
            "wal",
          );
          if (k === 1) {
            reader.turnTable.addLiveFrame(
              {
                bootId: "b1",
                liveSeq: 800_000 + k * 2 + 1,
                bridgeSeq: 900_000 + k * 2 + 1,
                agentId: "a_ov",
                sessionId: "s_ov",
                turnId: `t_ov_turn_${k}`,
                step: 3,
                pieceSeq: 2,
                pieceKind: "text",
                complete: false,
                occurredAt: 8000 + k,
                payload: { text: `t-${k}-second` },
              },
              "wal",
            );
          }
        }
        expect(reader.turnTable.getAmbiguousReplayTurnIds().length).toBeLessThanOrEqual(
          BRIDGE_TURN_TABLE_MAX_EVICTED_IDS,
        );
      }

      for (const cb of listeners) {
        cb({
          type: "status",
          status: { available: true, reason: "ok", capabilities: ["live_piece", "history", "live_wal_read"] },
        });
        cb({
          type: "subscribed",
          daemonBootId: "b1",
          replay: [],
          snapshot:
            mode === "turns"
              ? {
                  openTurns: [
                    {
                      sessionId: "s_ov",
                      agentId: "a_ov",
                      turnId: "t_ov_turn_1",
                      ended: false,
                      frames: [
                        {
                          bootId: "b1",
                          liveSeq: 800_001,
                          bridgeSeq: 900_001,
                          agentId: "a_ov",
                          sessionId: "s_ov",
                          turnId: "t_ov_turn_1",
                          step: 3,
                          pieceSeq: 1,
                          pieceKind: "text",
                          complete: false,
                          occurredAt: 8001,
                          payload: { text: "recovered-overflow-text" },
                        },
                      ],
                    },
                  ],
                }
              : null,
        });
      }
      controller.openSession("a_ov", "s_ov");
      await new Promise((r) => setTimeout(r, 25));

      expect(walReadCalls).toBe(0);
      if (mode === "pieces") {
        // After empty 2nd WAL read, p-2049 and p-2050 remain outstanding -> walError MUST stay non-null.
        expect(controller.sessionState("a_ov", "s_ov")?.walError).toBeTruthy();
        expect(reader.turnTable.hasOutstandingWalGap()).toBe(true);

        // Partial retry (only p-2049 arrives) MUST preserve the gap notice!
        reader.turnTable.addLiveFrame(
          {
            bootId: "b1",
            liveSeq: 502_049,
            bridgeSeq: 602_049,
            agentId: "a_ov",
            sessionId: "s_ov",
            turnId: "t_ov_pieces",
            step: 3,
            pieceSeq: 2049,
            pieceKind: "text",
            complete: false,
            occurredAt: 9049,
            payload: { text: "p-2049" },
          },
          "live",
        );
        // Incomplete history carrying only piece 1 must NOT clear missing 2050!
        reader.turnTable.addHistoryTurn({
          ...historyTurnFor({ turnId: "t_ov_pieces", step: 3, text: "p-1", idx: 3 }),
          complete: false,
          finalizedAt: null,
        });
        expect(reader.turnTable.hasOutstandingWalGap()).toBe(true);
        await controller.retry("a_ov", "s_ov");
        await new Promise((r) => setTimeout(r, 15));
        expect(controller.sessionState("a_ov", "s_ov")?.walError).toBeTruthy();

        // Complete retry (missing p-2050 arrives) MUST clear the gap and walError!
        reader.turnTable.addLiveFrame(
          {
            bootId: "b1",
            liveSeq: 502_050,
            bridgeSeq: 602_050,
            agentId: "a_ov",
            sessionId: "s_ov",
            turnId: "t_ov_pieces",
            step: 3,
            pieceSeq: 2050,
            pieceKind: "text",
            complete: false,
            occurredAt: 9050,
            payload: { text: "p-2050" },
          },
          "live",
        );
        expect(reader.turnTable.hasOutstandingWalGap()).toBe(false);
        await controller.retry("a_ov", "s_ov");
        await new Promise((r) => setTimeout(r, 15));
        expect(controller.sessionState("a_ov", "s_ov")?.walError).toBeNull();
      } else {
        expect(reader.turnTable.hasTurn("t_ov_turn_1")).toBe(true);
        expect(reader.turnTable.getAmbiguousReplayTurnIds()).not.toContain("t_ov_turn_1");
        const recoveredMatches = reader
          .rows()
          .filter((r) => r.body.includes("recovered-overflow-text"));
        expect(recoveredMatches).toHaveLength(1);
        expect(recoveredMatches[0]?.body).toBe("recovered-overflow-text");
        // Piece 2 of t_ov_turn_1 was NOT returned yet -> walError MUST stay non-null!
        expect(reader.turnTable.hasOutstandingWalGap()).toBe(true);
        expect(controller.sessionState("a_ov", "s_ov")?.walError).toBeTruthy();
      }
      controller.stop();
      hub.stop();
    };

    await runOverflowScenario("pieces");
    await runOverflowScenario("turns");
  });

  it("merges uncovered pending ambiguous WAL pieces with incomplete history in both orders while keeping complete history authoritative", () => {
    const setupRotatedTable = () => {
      const table = new BridgeTurnTable();
      table.setWindowLimit(1);
      const total = BRIDGE_TURN_TABLE_MAX_EVICTED_IDS + 4;
      for (let i = 1; i <= total; i += 1) {
        emitCompleteSavedTurn(table, {
          agentId: "a_pair",
          sessionId: "s_pair",
          turnIdx: i,
          step: i * 2,
          text: `even-${i}`,
          bootId: "b1",
        });
      }
      return table;
    };

    const walPiece2 = (turnId: string, text = "tail-piece-2") => ({
      bootId: "b1",
      liveSeq: 900_002,
      bridgeSeq: 950_002,
      agentId: "a_pair",
      sessionId: "s_pair",
      turnId,
      step: 3,
      pieceSeq: 2,
      pieceKind: "text",
      complete: false,
      occurredAt: 9002,
      payload: { text },
    });

    const walPiece1Dup = (turnId: string) => ({
      bootId: "b1",
      liveSeq: 900_001,
      bridgeSeq: 950_001,
      agentId: "a_pair",
      sessionId: "s_pair",
      turnId,
      step: 3,
      pieceSeq: 1,
      pieceKind: "text",
      complete: false,
      occurredAt: 9001,
      payload: { text: "stale-wal-prefix" },
    });

    const incompleteHistPiece1 = (turnId: string) => ({
      ...historyTurnFor({ turnId, step: 3, text: "hist-prefix-1 ", idx: 3 }),
      complete: false,
      finalizedAt: null,
    });

    // Order A: WAL piece 2 (plus duplicate piece 1) arrives BEFORE incomplete history piece 1.
    const tA = setupRotatedTable();
    expect(tA.addLiveFrame(walPiece1Dup("t_ord_a"), "wal")).toBe(false);
    expect(tA.addLiveFrame(walPiece2("t_ord_a"), "wal")).toBe(false);
    tA.addHistoryTurn(incompleteHistPiece1("t_ord_a"));
    const renderedA = tA.renderTurns().filter((t) => t.turnId === "t_ord_a");
    expect(renderedA).toHaveLength(1);
    expect(renderedA[0]!.text).toBe("hist-prefix-1 tail-piece-2");
    expect(renderedA[0]!.segments.map((s) => (s.kind === "piece" ? s.pieceSeq : -1))).toEqual([1, 2]);
    expect(tA.hasOutstandingWalGap()).toBe(false);

    // Order B: incomplete history piece 1 arrives BEFORE WAL piece 2.
    const tB = setupRotatedTable();
    tB.addHistoryTurn(incompleteHistPiece1("t_ord_b"));
    expect(tB.addLiveFrame(walPiece2("t_ord_b"), "wal")).toBe(true);
    const renderedB = tB.renderTurns().filter((t) => t.turnId === "t_ord_b");
    expect(renderedB).toHaveLength(1);
    expect(renderedB[0]!.text).toBe("hist-prefix-1 tail-piece-2");
    expect(renderedB[0]!.segments.map((s) => (s.kind === "piece" ? s.pieceSeq : -1))).toEqual([1, 2]);
    expect(tB.hasOutstandingWalGap()).toBe(false);

    // Complete authoritative history carrying only piece 1 discards ambiguous WAL piece 2.
    const tC = setupRotatedTable();
    expect(tC.addLiveFrame(walPiece2("t_ord_c", "should-not-override"), "wal")).toBe(false);
    tC.addHistoryTurn({
      ...historyTurnFor({ turnId: "t_ord_c", step: 3, text: "authoritative-only", idx: 3 }),
      complete: true,
      finalizedAt: 9999,
    });
    const renderedC = tC.renderTurns().filter((t) => t.turnId === "t_ord_c");
    expect(renderedC).toHaveLength(1);
    expect(renderedC[0]!.text).toBe("authoritative-only");
    expect(renderedC[0]!.segments.map((s) => (s.kind === "piece" ? s.pieceSeq : -1))).toEqual([1]);
    expect(tC.hasOutstandingWalGap()).toBe(false);

    // Reconciling an incomplete turn already in `this.turns` must not drop pending pieces by ID alone.
    const tD = setupRotatedTable();
    tD.addHistoryTurn(incompleteHistPiece1("t_ord_d"));
    // Seed a pending bucket directly as if ambiguous WAL had arrived before reconcilePendingWal.
    const pendingMap = (tD as unknown as {
      pendingAmbiguousWalFrames: Map<string, { frames: Array<{ raw: Record<string, unknown>; step: number }>; overflowed: boolean }>;
    }).pendingAmbiguousWalFrames;
    pendingMap.set("t_ord_d", {
      frames: [
        { raw: walPiece1Dup("t_ord_d"), step: 3 },
        { raw: walPiece2("t_ord_d", "reconciled-tail"), step: 3 },
      ],
      overflowed: false,
    });
    const recD = tD.reconcilePendingWal(new Set(["t_ord_d"]), { complete: false, minHistoryStep: 1 });
    expect(recD.applied).toBe(1);
    expect(recD.dropped).toBe(0);
    const renderedD = tD.renderTurns().filter((t) => t.turnId === "t_ord_d");
    expect(renderedD).toHaveLength(1);
    expect(renderedD[0]!.text).toBe("hist-prefix-1 reconciled-tail");
    expect(renderedD[0]!.segments.map((s) => (s.kind === "piece" ? s.pieceSeq : -1))).toEqual([1, 2]);
  });
});
