import { describe, expect, it } from "vitest";
import { BridgeTurnTable, type TurnPieceConflict } from "./bridgeTurnTable";

describe("BridgeTurnTable (standalone pure-TS reader)", () => {
  it("merges uncombined incomplete PACT (1=A, 2=B) with WAL (1=A, 3=C) and WAL (2=B, 3=C) into exact ABC without cuts or doubles", () => {
    for (const walPieces of [
      [
        { seq: 1, text: "A" },
        { seq: 3, text: "C" },
      ],
      [
        { seq: 2, text: "B" },
        { seq: 3, text: "C" },
      ],
    ]) {
      const conflicts: TurnPieceConflict[] = [];
      const table = new BridgeTurnTable({
        agentId: "a_1",
        sessionId: "s_1",
        onConflict: (c) => conflicts.push(c),
      });

      table.addHistoryTurn({
        turnId: "turn_1",
        status: "in_progress",
        complete: false,
        firstStep: 10,
        lastStep: 10,
        startedAt: 1000,
        finalizedAt: null,
        messages: [
          {
            id: "m_1",
            ordinal: 0,
            role: "assistant",
            author: "agent",
            createdAt: 1000,
            finalizedAt: null,
            blocks: [
              { blockId: "b1", type: "text", stepNumber: 10, stepId: "st_10", pieceSeq: 1, helperId: null, callId: null, finished: true, truncated: false, text: "A", name: null, input: "", output: "", status: null, createdAt: 1001 },
              { blockId: "b2", type: "text", stepNumber: 10, stepId: "st_10", pieceSeq: 2, helperId: null, callId: null, finished: true, truncated: false, text: "B", name: null, input: "", output: "", status: null, createdAt: 1002 },
            ],
          },
        ],
      });

      for (const p of walPieces) {
        table.addLiveFrame(
          {
            event: "live.piece",
            bootId: "boot_1",
            liveSeq: p.seq,
            bridgeSeq: p.seq,
            agentId: "a_1",
            sessionId: "s_1",
            step: 10,
            occurredAt: 1000 + p.seq,
            data: { pieceKind: "text", turnId: "turn_1", pieceSeq: p.seq, payload: { text: p.text } },
          },
          "wal",
        );
      }

      const turn = table.getTurn("turn_1")!;
      expect(turn.text).toBe("ABC");
      expect(turn.holes).toEqual([]);
      expect(turn.saved).toBe(false);
      expect(conflicts).toEqual([]);
      const rows = table.toConversationRows({ author: "agent", me: "operator" });
      expect(rows.map((r) => r.body)).toEqual(["ABC"]);
    }
  });

  it("shows a hole strictly in place between present pieces and never smashes text across a hole", () => {
    const table = new BridgeTurnTable({ agentId: "a_1", sessionId: "s_1" });
    for (const [seq, text] of [
      [1, "A"],
      [2, "B"],
      [4, "D"],
      [5, "E"],
    ] as const) {
      table.addLiveFrame({
        event: "live.piece",
        bootId: "boot_1",
        liveSeq: seq,
        bridgeSeq: seq,
        agentId: "a_1",
        sessionId: "s_1",
        step: 1,
        occurredAt: 1000 + seq,
        data: { pieceKind: "text", turnId: "turn_hole", pieceSeq: seq, payload: { text } },
      });
    }
    table.addLiveFrame({
      event: "live.piece",
      bootId: "boot_1",
      liveSeq: 6,
      bridgeSeq: 6,
      agentId: "a_1",
      sessionId: "s_1",
      step: 1,
      occurredAt: 1006,
      data: { pieceKind: "turn_end", turnId: "turn_hole", pieceSeq: 6, pieceCount: 6, payload: { status: "completed" } },
    });

    const turn = table.getTurn("turn_hole")!;
    expect(turn.holes).toEqual([3]);
    expect(turn.ended).toBe(true);
    expect(turn.saved).toBe(false);

    const rows = table.toConversationRows({ author: "agent", me: "operator" });
    expect(rows.map((r) => r.body)).toEqual([
      "AB",
      "Some steps are missing. Lens is loading them.",
      "DE",
    ]);
    expect(rows[1]!.systemLine).toBe(true);
    expect(rows[1]!.bridgeMissingPieceSeqs).toEqual([3]);
    expect(rows[0]!.bridgeUnsaved).toBeUndefined();
    expect(rows[1]!.bridgeUnsaved).toBeUndefined();
    expect(rows[2]!.bridgeUnsaved).toBe(true);
    expect(rows[2]!.liveTurnEnded).toBe(true);
    expect(rows[2]!.bridgeFinalizedAt).toBe(1006);
  });

  it("never wipes prefix or unsaved turns across Core boot changes", () => {
    const table = new BridgeTurnTable({ agentId: "a_1", sessionId: "s_1" });
    // Turn 1 seq 1 on boot_1, then seq 2 on boot_2 (liveSeq resets to 1).
    table.addLiveFrame({
      event: "live.piece",
      bootId: "boot_1",
      liveSeq: 1,
      bridgeSeq: 1,
      agentId: "a_1",
      sessionId: "s_1",
      step: 1,
      occurredAt: 1001,
      data: { pieceKind: "text", turnId: "turn_cross_boot", pieceSeq: 1, payload: { text: "A" } },
    });
    table.addLiveFrame({
      event: "live.piece",
      bootId: "boot_2",
      liveSeq: 1,
      bridgeSeq: 2,
      agentId: "a_1",
      sessionId: "s_1",
      step: 1,
      occurredAt: 2001,
      data: { pieceKind: "text", turnId: "turn_cross_boot", pieceSeq: 2, payload: { text: "B" } },
    });
    // Separate unsaved turn on boot_3 must not wipe turn_cross_boot.
    table.addLiveFrame({
      event: "live.piece",
      bootId: "boot_3",
      liveSeq: 1,
      bridgeSeq: 3,
      agentId: "a_1",
      sessionId: "s_1",
      step: 2,
      occurredAt: 3001,
      data: { pieceKind: "text", turnId: "turn_other_boot", pieceSeq: 1, payload: { text: "C" } },
    });

    expect(table.getTurn("turn_cross_boot")?.text).toBe("AB");
    expect(table.getTurn("turn_other_boot")?.text).toBe("C");
    expect(table.toConversationRows().map((r) => r.body)).toEqual(["AB", "C"]);
  });

  it("isolates two numbered turns with step=0 and never lets A's receipt or turn_end affect active turn B", () => {
    const table = new BridgeTurnTable({ agentId: "a_1", sessionId: "s_1" });
    expect(
      table.addLiveFrame({
        event: "live.piece",
        bootId: "boot_1",
        liveSeq: 1,
        bridgeSeq: 1,
        agentId: "a_1",
        sessionId: "s_1",
        step: 0,
        occurredAt: 1001,
        data: { pieceKind: "text", turnId: "turn_A", pieceSeq: 1, payload: { text: "Alpha" } },
      }),
    ).toBe(true);
    expect(
      table.addLiveFrame({
        event: "live.piece",
        bootId: "boot_1",
        liveSeq: 2,
        bridgeSeq: 2,
        agentId: "a_1",
        sessionId: "s_1",
        step: 0,
        occurredAt: 1002,
        data: { pieceKind: "text", turnId: "turn_B", pieceSeq: 1, payload: { text: "Beta" } },
      }),
    ).toBe(true);

    // Incomplete or negative receipt for A changes NOTHING (neither saved nor B's activity).
    table.addLiveFrame({
      event: "live.turn_recorded",
      bootId: "boot_1",
      liveSeq: 3,
      bridgeSeq: 3,
      agentId: "a_1",
      sessionId: "s_1",
      turnId: "turn_A",
      complete: false,
      dropped: true,
      occurredAt: 1003,
    });
    expect(table.getTurn("turn_A")?.saved).toBe(false);
    expect(table.isTurnActive()).toBe(true);
    expect(table.activeTurnId()).toBe("turn_B");

    // Complete receipt for A sets ONLY turn_A.saved = true; B remains active and unsaved!
    table.addLiveFrame({
      event: "live.turn_recorded",
      bootId: "boot_1",
      liveSeq: 4,
      bridgeSeq: 4,
      agentId: "a_1",
      sessionId: "s_1",
      turnId: "turn_A",
      complete: true,
      expectedPieces: 2,
      recordedPieces: 2,
      missingPieces: [],
      dropped: false,
      occurredAt: 1004,
    });
    expect(table.getTurn("turn_A")?.saved).toBe(true);
    expect(table.getTurn("turn_B")?.saved).toBe(false);
    expect(table.isTurnActive()).toBe(true);
    expect(table.activeTurnId()).toBe("turn_B");

    // A's turn_end ends ONLY A; B stays active until B's own turn_end!
    table.addLiveFrame({
      event: "live.piece",
      bootId: "boot_1",
      liveSeq: 5,
      bridgeSeq: 5,
      agentId: "a_1",
      sessionId: "s_1",
      occurredAt: 1005,
      data: { pieceKind: "turn_end", turnId: "turn_A", pieceSeq: 2, pieceCount: 2, payload: { status: "completed" } },
    });
    expect(table.getTurn("turn_A")?.ended).toBe(true);
    expect(table.getTurn("turn_B")?.ended).toBe(false);
    expect(table.isTurnActive()).toBe(true);
    expect(table.activeTurnId()).toBe("turn_B");

    // Contradictory receipt (complete:true, expected=3, recorded=2) is rejected.
    table.addLiveFrame({
      event: "live.turn_recorded",
      bootId: "boot_1",
      liveSeq: 6,
      bridgeSeq: 6,
      agentId: "a_1",
      sessionId: "s_1",
      turnId: "turn_B",
      complete: true,
      expectedPieces: 3,
      recordedPieces: 2,
      missingPieces: [],
      dropped: false,
      occurredAt: 1006,
    });
    expect(table.getTurn("turn_B")?.saved).toBe(false);

    // B's own turn_end ends B.
    table.addLiveFrame({
      event: "live.piece",
      bootId: "boot_1",
      liveSeq: 7,
      bridgeSeq: 7,
      agentId: "a_1",
      sessionId: "s_1",
      occurredAt: 1007,
      data: { pieceKind: "turn_end", turnId: "turn_B", pieceSeq: 2, pieceCount: 2, payload: { status: "completed" } },
    });
    expect(table.isTurnActive()).toBe(false);
    expect(table.activeTurnId()).toBeNull();
    expect(table.toConversationRows().map((r) => r.body)).toEqual(["Alpha", "Beta"]);
  });

  it("lets recording (pact) win on content conflict and invokes onConflict", () => {
    const conflicts: TurnPieceConflict[] = [];
    const table = new BridgeTurnTable({
      agentId: "a_1",
      sessionId: "s_1",
      onConflict: (c) => conflicts.push(c),
    });

    table.addLiveFrame(
      {
        event: "live.piece",
        bootId: "boot_1",
        liveSeq: 1,
        bridgeSeq: 1,
        agentId: "a_1",
        sessionId: "s_1",
        step: 1,
        occurredAt: 1001,
        data: { pieceKind: "text", turnId: "turn_c", pieceSeq: 1, payload: { text: "live version" } },
      },
      "live",
    );
    table.addHistoryTurn({
      turnId: "turn_c",
      status: "finalized",
      complete: true,
      firstStep: 1,
      lastStep: 1,
      startedAt: 1000,
      finalizedAt: 1100,
      messages: [
        {
          id: "m_c",
          ordinal: 0,
          role: "assistant",
          author: "agent",
          createdAt: 1000,
          finalizedAt: 1100,
          blocks: [
            { blockId: "bc1", type: "text", stepNumber: 1, stepId: "st_1", pieceSeq: 1, helperId: null, callId: null, finished: true, truncated: false, text: "recorded version", name: null, input: "", output: "", status: null, createdAt: 1001 },
          ],
        },
      ],
    });

    expect(table.getTurn("turn_c")?.text).toBe("recorded version");
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toMatchObject({
      turnId: "turn_c",
      pieceSeq: 1,
      existingSource: "live",
      incomingSource: "pact",
      winner: "pact",
    });
  });

  it("accepts raw session.history tool_call blocks with null text and object rawOutput/output", () => {
    const table = new BridgeTurnTable({ agentId: "a_1", sessionId: "s_1" });
    const changed = table.addHistoryTurn({
      turnId: "turn_raw_tool",
      status: "finalized",
      complete: true,
      firstStep: 1,
      lastStep: 2,
      startedAt: 1000,
      finalizedAt: 1200,
      messages: [
        {
          id: "m_tool",
          ordinal: 0,
          role: "assistant",
          author: "agent",
          createdAt: 1000,
          finalizedAt: 1200,
          blocks: [
            {
              blockId: "bt_1",
              type: "tool_call",
              stepNumber: 1,
              stepId: "st_1",
              pieceSeq: 1,
              helperId: null,
              callId: "call_1",
              finished: true,
              truncated: false,
              text: null as unknown as string,
              name: "Bash",
              input: { cmd: "echo hi" } as unknown as string,
              output: null as unknown as string,
              rawOutput: { ok: true, tool: 1 },
              status: "completed",
              createdAt: 1001,
            } as unknown as Parameters<BridgeTurnTable["addHistoryTurn"]>[0]["messages"][number]["blocks"][number],
          ],
        },
      ],
    });
    expect(changed).toBe(true);
    const rendered = table.getTurn("turn_raw_tool");
    expect(rendered?.saved).toBe(true);
    const toolSeg = rendered?.segments.find((s) => s.kind === "piece" && s.pieceKind === "tool_call");
    expect(toolSeg && toolSeg.kind === "piece" ? toolSeg.tool : null).toEqual({
      id: "call_1",
      name: "Bash",
      status: "done",
      args: '{"cmd":"echo hi"}',
      result: '{"ok":true,"tool":1}',
    });
  });

  it("subsumes covered live pieces without doubling when complete PACT sends combined pieceSeqs and blocks late conflicting frames", () => {
    const conflicts: TurnPieceConflict[] = [];
    const table = new BridgeTurnTable({
      agentId: "a_1",
      sessionId: "s_1",
      onConflict: (c) => conflicts.push(c),
    });

    // Live streaming deltas arrive at pieceSeq 1 and 2.
    table.addLiveFrame(
      {
        event: "live.piece",
        bootId: "boot_1",
        liveSeq: 1,
        bridgeSeq: 1,
        agentId: "a_1",
        sessionId: "s_1",
        step: 1,
        occurredAt: 1001,
        data: { pieceKind: "text", turnId: "turn_combined", pieceSeq: 1, payload: { text: "Hello " } },
      },
      "live",
    );
    table.addLiveFrame(
      {
        event: "live.piece",
        bootId: "boot_1",
        liveSeq: 2,
        bridgeSeq: 2,
        agentId: "a_1",
        sessionId: "s_1",
        step: 1,
        occurredAt: 1002,
        data: { pieceKind: "text", turnId: "turn_combined", pieceSeq: 2, payload: { text: "world" } },
      },
      "live",
    );

    // Complete PACT history returns combined block with pieceSeq: 1, pieceSeqs: [1, 2], text: "Hello world".
    table.addHistoryTurn({
      turnId: "turn_combined",
      status: "finalized",
      complete: true,
      expectedPieces: 3,
      firstStep: 1,
      lastStep: 1,
      startedAt: 1000,
      finalizedAt: 1100,
      messages: [
        {
          id: "m_comb",
          ordinal: 0,
          role: "assistant",
          author: "agent",
          createdAt: 1000,
          finalizedAt: 1100,
          blocks: [
            {
              blockId: "b_comb",
              type: "text",
              stepNumber: 1,
              stepId: "st_1",
              pieceSeq: 1,
              pieceSeqs: [1, 2],
              helperId: null,
              callId: null,
              finished: true,
              truncated: false,
              text: "Hello world",
              name: null,
              input: "",
              output: "",
              status: null,
              createdAt: 1001,
            },
          ],
        },
      ],
    });

    expect(table.getTurn("turn_combined")?.text).toBe("Hello world");
    expect(table.getTurn("turn_combined")?.holes).toEqual([]);
    expect(conflicts).toHaveLength(0);

    // Late conflicting live frame at covered pieceSeq 2 must NOT double text and MUST log onConflict.
    const changed = table.addLiveFrame(
      {
        event: "live.piece",
        bootId: "boot_1",
        liveSeq: 3,
        bridgeSeq: 3,
        agentId: "a_1",
        sessionId: "s_1",
        step: 1,
        occurredAt: 1003,
        data: { pieceKind: "text", turnId: "turn_combined", pieceSeq: 2, payload: { text: "WRONG" } },
      },
      "live",
    );
    expect(changed).toBe(false);
    expect(table.getTurn("turn_combined")?.text).toBe("Hello world");
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toMatchObject({
      turnId: "turn_combined",
      pieceSeq: 2,
      existingSource: "pact",
      incomingSource: "live",
      winner: "pact",
    });
  });

  it("prevents late live tool_result from overwriting recorded PACT tool_call output and logs onConflict", () => {
    const conflicts: TurnPieceConflict[] = [];
    const table = new BridgeTurnTable({
      agentId: "a_1",
      sessionId: "s_1",
      onConflict: (c) => conflicts.push(c),
    });

    table.addHistoryTurn({
      turnId: "turn_tool_pact",
      status: "finalized",
      complete: true,
      expectedPieces: 3,
      firstStep: 1,
      lastStep: 1,
      startedAt: 1000,
      finalizedAt: 1100,
      messages: [
        {
          id: "m_tp",
          ordinal: 0,
          role: "assistant",
          author: "agent",
          createdAt: 1000,
          finalizedAt: 1100,
          blocks: [
            {
              blockId: "b_tp",
              type: "tool_call",
              stepNumber: 1,
              stepId: "st_1",
              pieceSeq: 1,
              pieceSeqs: [1, 2],
              helperId: null,
              callId: "call_pact_1",
              finished: true,
              truncated: false,
              text: "",
              name: "Bash",
              input: "ls",
              output: "RECORDED_TOOL_OUT",
              status: "completed",
              createdAt: 1001,
            },
          ],
        },
      ],
    });

    // Late conflicting live tool_result at covered seq=2 AND at an uncovered seq=4 for the same callId.
    table.addLiveFrame(
      {
        event: "live.piece",
        bootId: "boot_1",
        liveSeq: 2,
        bridgeSeq: 2,
        agentId: "a_1",
        sessionId: "s_1",
        step: 1,
        occurredAt: 1002,
        data: {
          pieceKind: "tool_call",
          turnId: "turn_tool_pact",
          pieceSeq: 2,
          payload: { toolCallId: "call_pact_1", name: "Bash", status: "completed", output: "LIVE_WRONG_OUT" },
        },
      },
      "live",
    );
    table.addLiveFrame(
      {
        event: "live.piece",
        bootId: "boot_1",
        liveSeq: 4,
        bridgeSeq: 4,
        agentId: "a_1",
        sessionId: "s_1",
        step: 1,
        occurredAt: 1004,
        data: {
          pieceKind: "tool_call",
          turnId: "turn_tool_pact",
          pieceSeq: 4,
          payload: { toolCallId: "call_pact_1", name: "Bash", status: "completed", output: "LIVE_WRONG_OUT_2" },
        },
      },
      "live",
    );

    const rendered = table.getTurn("turn_tool_pact");
    const toolSeg = rendered?.segments.find((s) => s.kind === "piece" && s.pieceKind === "tool_call");
    expect(toolSeg && toolSeg.kind === "piece" ? toolSeg.tool?.result : null).toBe("RECORDED_TOOL_OUT");
    expect(conflicts.length).toBeGreaterThanOrEqual(2);
    expect(conflicts.every((c) => c.winner === "pact" && c.reason === "tool_result_mismatch")).toBe(true);
  });

  it("upgrades truncated recording text to full expanded text in both orders for single and merged pieces", () => {
    const conflicts: TurnPieceConflict[] = [];
    const table = new BridgeTurnTable({
      agentId: "a_1",
      sessionId: "s_1",
      onConflict: (c) => conflicts.push(c),
    });

    const fullText = "X".repeat(20_480);
    const previewText = fullText.slice(0, 16_384);

    // 1. Single piece: truncated preview (16,384) -> full expanded (20,480).
    table.addHistoryTurn({
      turnId: "turn_expand_single",
      status: "finalized",
      complete: true,
      expectedPieces: 2,
      firstStep: 1,
      lastStep: 1,
      startedAt: 1000,
      finalizedAt: 1100,
      messages: [
        {
          id: "m_es",
          ordinal: 0,
          role: "assistant",
          author: "agent",
          createdAt: 1000,
          finalizedAt: 1100,
          blocks: [
            {
              blockId: "b_es",
              type: "text",
              stepNumber: 1,
              stepId: "st_1",
              pieceSeq: 1,
              helperId: null,
              callId: null,
              finished: true,
              truncated: true,
              fullBytes: 20_480,
              text: previewText,
              name: null,
              input: "",
              output: "",
              status: null,
              createdAt: 1001,
            },
          ],
        },
      ],
    });
    expect(table.getTurn("turn_expand_single")?.text.length).toBe(16_384);

    const upgraded = table.addHistoryTurn({
      turnId: "turn_expand_single",
      status: "finalized",
      complete: true,
      expectedPieces: 2,
      firstStep: 1,
      lastStep: 1,
      startedAt: 1000,
      finalizedAt: 1100,
      messages: [
        {
          id: "m_es",
          ordinal: 0,
          role: "assistant",
          author: "agent",
          createdAt: 1000,
          finalizedAt: 1100,
          blocks: [
            {
              blockId: "b_es",
              type: "text",
              stepNumber: 1,
              stepId: "st_1",
              pieceSeq: 1,
              helperId: null,
              callId: null,
              finished: true,
              truncated: false,
              fullBytes: 20_480,
              text: fullText,
              name: null,
              input: "",
              output: "",
              status: null,
              createdAt: 1001,
            },
          ],
        },
      ],
    });
    expect(upgraded).toBe(true);
    const expandedSeg = table.getTurn("turn_expand_single")?.segments[0];
    expect(table.getTurn("turn_expand_single")?.text.length).toBe(20_480);
    expect(expandedSeg && expandedSeg.kind === "piece" ? expandedSeg.truncated : true).toBe(false);

    // 2. Reverse order: subsequent refresh with truncated preview must NOT downgrade full text.
    const downgraded = table.addHistoryTurn({
      turnId: "turn_expand_single",
      status: "finalized",
      complete: true,
      expectedPieces: 2,
      firstStep: 1,
      lastStep: 1,
      startedAt: 1000,
      finalizedAt: 1100,
      messages: [
        {
          id: "m_es",
          ordinal: 0,
          role: "assistant",
          author: "agent",
          createdAt: 1000,
          finalizedAt: 1100,
          blocks: [
            {
              blockId: "b_es",
              type: "text",
              stepNumber: 1,
              stepId: "st_1",
              pieceSeq: 1,
              helperId: null,
              callId: null,
              finished: true,
              truncated: true,
              fullBytes: 20_480,
              text: previewText,
              name: null,
              input: "",
              output: "",
              status: null,
              createdAt: 1001,
            },
          ],
        },
      ],
    });
    expect(downgraded).toBe(false);
    expect(table.getTurn("turn_expand_single")?.text.length).toBe(20_480);

    // 3. Merged pieceSeqs [1, 2]: truncated preview -> full expanded -> truncated refresh.
    table.addHistoryTurn({
      turnId: "turn_expand_merged",
      status: "finalized",
      complete: true,
      expectedPieces: 3,
      firstStep: 2,
      lastStep: 2,
      startedAt: 2000,
      finalizedAt: 2100,
      messages: [
        {
          id: "m_em",
          ordinal: 0,
          role: "assistant",
          author: "agent",
          createdAt: 2000,
          finalizedAt: 2100,
          blocks: [
            {
              blockId: "b_em",
              type: "text",
              stepNumber: 2,
              stepId: "st_2",
              pieceSeq: 1,
              pieceSeqs: [1, 2],
              helperId: null,
              callId: null,
              finished: true,
              truncated: true,
              fullBytes: 20_480,
              text: previewText,
              name: null,
              input: "",
              output: "",
              status: null,
              createdAt: 2001,
            },
          ],
        },
      ],
    });
    table.addHistoryTurn({
      turnId: "turn_expand_merged",
      status: "finalized",
      complete: true,
      expectedPieces: 3,
      firstStep: 2,
      lastStep: 2,
      startedAt: 2000,
      finalizedAt: 2100,
      messages: [
        {
          id: "m_em",
          ordinal: 0,
          role: "assistant",
          author: "agent",
          createdAt: 2000,
          finalizedAt: 2100,
          blocks: [
            {
              blockId: "b_em",
              type: "text",
              stepNumber: 2,
              stepId: "st_2",
              pieceSeq: 1,
              pieceSeqs: [1, 2],
              helperId: null,
              callId: null,
              finished: true,
              truncated: false,
              fullBytes: 20_480,
              text: fullText,
              name: null,
              input: "",
              output: "",
              status: null,
              createdAt: 2001,
            },
          ],
        },
      ],
    });
    expect(table.getTurn("turn_expand_merged")?.text.length).toBe(20_480);
    expect(conflicts).toHaveLength(0);
  });

  it("never inserts a late single PACT piece into a merged PACT range in either order", () => {
    // Order 1: complete merged AB [1, 2] first, then late incomplete PACT single A1 [1] and B2 [2].
    const t1 = new BridgeTurnTable({ agentId: "a_1", sessionId: "s_1" });
    t1.addHistoryTurn({
      turnId: "turn_merged_first",
      status: "finalized",
      complete: true,
      expectedPieces: 3,
      firstStep: 1,
      lastStep: 1,
      startedAt: 1000,
      finalizedAt: 1100,
      messages: [
        {
          id: "m1",
          ordinal: 0,
          role: "assistant",
          author: "agent",
          createdAt: 1000,
          finalizedAt: 1100,
          blocks: [
            { blockId: "b_ab", type: "text", stepNumber: 1, stepId: "st_1", pieceSeq: 1, pieceSeqs: [1, 2], helperId: null, callId: null, finished: true, truncated: false, text: "AB", name: null, input: "", output: "", status: null, createdAt: 1001 },
          ],
        },
      ],
    });
    t1.addHistoryTurn({
      turnId: "turn_merged_first",
      status: "open",
      complete: false,
      firstStep: 1,
      lastStep: 1,
      startedAt: 1000,
      finalizedAt: null,
      messages: [
        {
          id: "m1_inc",
          ordinal: 0,
          role: "assistant",
          author: "agent",
          createdAt: 1000,
          finalizedAt: null,
          blocks: [
            { blockId: "b_a1", type: "text", stepNumber: 1, stepId: "st_1", pieceSeq: 1, helperId: null, callId: null, finished: false, truncated: false, text: "A", name: null, input: "", output: "", status: null, createdAt: 1001 },
            { blockId: "b_b2", type: "text", stepNumber: 1, stepId: "st_1", pieceSeq: 2, helperId: null, callId: null, finished: false, truncated: false, text: "B", name: null, input: "", output: "", status: null, createdAt: 1002 },
          ],
        },
      ],
    });
    expect(t1.getTurn("turn_merged_first")?.text).toBe("AB");

    // Order 2: incomplete PACT single A1 [1] and B2 [2] first, then complete merged PACT AB [1, 2].
    const t2 = new BridgeTurnTable({ agentId: "a_1", sessionId: "s_1" });
    t2.addHistoryTurn({
      turnId: "turn_singles_first",
      status: "open",
      complete: false,
      firstStep: 1,
      lastStep: 1,
      startedAt: 1000,
      finalizedAt: null,
      messages: [
        {
          id: "m2_inc",
          ordinal: 0,
          role: "assistant",
          author: "agent",
          createdAt: 1000,
          finalizedAt: null,
          blocks: [
            { blockId: "b_a1", type: "text", stepNumber: 1, stepId: "st_1", pieceSeq: 1, helperId: null, callId: null, finished: false, truncated: false, text: "A", name: null, input: "", output: "", status: null, createdAt: 1001 },
            { blockId: "b_b2", type: "text", stepNumber: 1, stepId: "st_1", pieceSeq: 2, helperId: null, callId: null, finished: false, truncated: false, text: "B", name: null, input: "", output: "", status: null, createdAt: 1002 },
          ],
        },
      ],
    });
    t2.addHistoryTurn({
      turnId: "turn_singles_first",
      status: "finalized",
      complete: true,
      expectedPieces: 3,
      firstStep: 1,
      lastStep: 1,
      startedAt: 1000,
      finalizedAt: 1100,
      messages: [
        {
          id: "m2",
          ordinal: 0,
          role: "assistant",
          author: "agent",
          createdAt: 1000,
          finalizedAt: 1100,
          blocks: [
            { blockId: "b_ab", type: "text", stepNumber: 1, stepId: "st_1", pieceSeq: 1, pieceSeqs: [1, 2], helperId: null, callId: null, finished: true, truncated: false, text: "AB", name: null, input: "", output: "", status: null, createdAt: 1001 },
          ],
        },
      ],
    });
    expect(t2.getTurn("turn_singles_first")?.text).toBe("AB");
  });

  it("expands a truncated merged block when same-block full expansion omits pieceSeqs while keeping the late-single guard", () => {
    const fullText = "M".repeat(20_480);
    const previewText = fullText.slice(0, 16_384);
    const table = new BridgeTurnTable({ agentId: "a_1", sessionId: "s_1" });

    table.addHistoryTurn({
      turnId: "turn_merged_omit_seqs",
      status: "finalized",
      complete: true,
      expectedPieces: 3,
      firstStep: 1,
      lastStep: 1,
      startedAt: 1000,
      finalizedAt: 1100,
      messages: [
        {
          id: "m_mo",
          ordinal: 0,
          role: "assistant",
          author: "agent",
          createdAt: 1000,
          finalizedAt: 1100,
          blocks: [
            {
              blockId: "blk_merged_b",
              type: "text",
              stepNumber: 1,
              stepId: "st_1",
              pieceSeq: 1,
              pieceSeqs: [1, 2],
              helperId: null,
              callId: null,
              finished: true,
              truncated: true,
              fullBytes: 20_480,
              text: previewText,
              name: null,
              input: "",
              output: "",
              status: null,
              createdAt: 1001,
            },
          ],
        },
      ],
    });

    // Core `session.history.block` returns full 20,480 bytes with ONLY `pieceSeq: 1` (omitting `pieceSeqs`).
    const expanded = table.addHistoryTurn({
      turnId: "turn_merged_omit_seqs",
      status: "finalized",
      complete: true,
      expectedPieces: 3,
      firstStep: 1,
      lastStep: 1,
      startedAt: 1000,
      finalizedAt: 1100,
      messages: [
        {
          id: "m_mo",
          ordinal: 0,
          role: "assistant",
          author: "agent",
          createdAt: 1000,
          finalizedAt: 1100,
          blocks: [
            {
              blockId: "blk_merged_b",
              type: "text",
              stepNumber: 1,
              stepId: "st_1",
              pieceSeq: 1,
              helperId: null,
              callId: null,
              finished: true,
              truncated: false,
              fullBytes: 20_480,
              text: fullText,
              name: null,
              input: "",
              output: "",
              status: null,
              createdAt: 1001,
            },
          ],
        },
      ],
    });
    expect(expanded).toBe(true);
    const after = table.getTurn("turn_merged_omit_seqs");
    expect(after?.text.length).toBe(20_480);
    expect(after?.segments[0] && after.segments[0].kind === "piece" ? after.segments[0].truncated : true).toBe(false);

    // Late single piece at seq=2 MUST still be rejected because coveredSeqs [1, 2] was preserved!
    table.addLiveFrame(
      {
        event: "live.piece",
        bootId: "boot_1",
        liveSeq: 9,
        bridgeSeq: 9,
        agentId: "a_1",
        sessionId: "s_1",
        step: 1,
        occurredAt: 1009,
        data: { pieceKind: "text", turnId: "turn_merged_omit_seqs", pieceSeq: 2, payload: { text: "MMMM" } },
      },
      "live",
    );
    expect(table.getTurn("turn_merged_omit_seqs")?.text.length).toBe(20_480);
  });

  it("keeps full tool_call output over truncated PACT refresh in both cut_then_full and full_then_cut orders", () => {
    const conflicts: TurnPieceConflict[] = [];
    const fullOut = "O".repeat(20_480);
    const cutOut = fullOut.slice(0, 16_384);

    // Order A: cut_then_full (single + merged).
    const tCutFirst = new BridgeTurnTable({
      agentId: "a_1",
      sessionId: "s_1",
      onConflict: (c) => conflicts.push(c),
    });
    tCutFirst.addHistoryTurn({
      turnId: "turn_tool_cut",
      status: "finalized",
      complete: true,
      expectedPieces: 2,
      firstStep: 1,
      lastStep: 1,
      startedAt: 1000,
      finalizedAt: 1100,
      messages: [
        {
          id: "m_tc",
          ordinal: 0,
          role: "assistant",
          author: "agent",
          createdAt: 1000,
          finalizedAt: 1100,
          blocks: [
            { blockId: "bt_c", type: "tool_call", stepNumber: 1, stepId: "st_1", pieceSeq: 1, helperId: null, callId: "call_cf", finished: true, truncated: true, fullBytes: 20_480, text: "", name: "Bash", input: "cat big", output: cutOut, status: "completed", createdAt: 1001 },
          ],
        },
      ],
    });
    tCutFirst.addHistoryTurn({
      turnId: "turn_tool_cut",
      status: "finalized",
      complete: true,
      expectedPieces: 2,
      firstStep: 1,
      lastStep: 1,
      startedAt: 1000,
      finalizedAt: 1100,
      messages: [
        {
          id: "m_tc",
          ordinal: 0,
          role: "assistant",
          author: "agent",
          createdAt: 1000,
          finalizedAt: 1100,
          blocks: [
            { blockId: "bt_c", type: "tool_call", stepNumber: 1, stepId: "st_1", pieceSeq: 1, helperId: null, callId: "call_cf", finished: true, truncated: false, fullBytes: 20_480, text: "", name: "Bash", input: "cat big", output: fullOut, status: "completed", createdAt: 1001 },
          ],
        },
      ],
    });
    const segA = tCutFirst.getTurn("turn_tool_cut")?.segments[0];
    expect(segA && segA.kind === "piece" ? segA.tool?.result.length : 0).toBe(20_480);
    expect(segA && segA.kind === "piece" ? segA.truncated : true).toBe(false);

    // Order B: full_then_cut must NOT downgrade full tool output back to truncated preview.
    tCutFirst.addHistoryTurn({
      turnId: "turn_tool_cut",
      status: "finalized",
      complete: true,
      expectedPieces: 2,
      firstStep: 1,
      lastStep: 1,
      startedAt: 1000,
      finalizedAt: 1100,
      messages: [
        {
          id: "m_tc",
          ordinal: 0,
          role: "assistant",
          author: "agent",
          createdAt: 1000,
          finalizedAt: 1100,
          blocks: [
            { blockId: "bt_c", type: "tool_call", stepNumber: 1, stepId: "st_1", pieceSeq: 1, helperId: null, callId: "call_cf", finished: true, truncated: true, fullBytes: 20_480, text: "", name: "Bash", input: "cat big", output: cutOut, status: "completed", createdAt: 1001 },
          ],
        },
      ],
    });
    const segB = tCutFirst.getTurn("turn_tool_cut")?.segments[0];
    expect(segB && segB.kind === "piece" ? segB.tool?.result.length : 0).toBe(20_480);
    expect(segB && segB.kind === "piece" ? segB.truncated : true).toBe(false);
    expect(conflicts).toHaveLength(0);
  });

  it("attaches bridgeUnsaved and liveTurnEnded at most once on the final non-user row of an unsaved turn", () => {
    const table = new BridgeTurnTable({ agentId: "a_1", sessionId: "s_1" });
    table.addLiveFrame({
      event: "live.piece",
      bootId: "boot_1",
      liveSeq: 1,
      bridgeSeq: 1,
      agentId: "a_1",
      sessionId: "s_1",
      step: 1,
      occurredAt: 5001,
      data: { pieceKind: "user_input", turnId: "turn_single_badge", pieceSeq: 1, payload: { text: "Run a check" } },
    });
    table.addLiveFrame({
      event: "live.piece",
      bootId: "boot_1",
      liveSeq: 2,
      bridgeSeq: 2,
      agentId: "a_1",
      sessionId: "s_1",
      step: 1,
      occurredAt: 5002,
      data: {
        pieceKind: "tool_call",
        turnId: "turn_single_badge",
        pieceSeq: 2,
        payload: { id: "tc_1", tool: "shell", status: "completed", input: { command: "echo hi" }, output: "hi" },
      },
    });
    table.addLiveFrame({
      event: "live.piece",
      bootId: "boot_1",
      liveSeq: 3,
      bridgeSeq: 3,
      agentId: "a_1",
      sessionId: "s_1",
      step: 1,
      occurredAt: 5003,
      data: { pieceKind: "text", turnId: "turn_single_badge", pieceSeq: 3, payload: { text: "All done." } },
    });
    table.addLiveFrame({
      event: "live.piece",
      bootId: "boot_1",
      liveSeq: 4,
      bridgeSeq: 4,
      agentId: "a_1",
      sessionId: "s_1",
      step: 1,
      occurredAt: 5004,
      data: { pieceKind: "turn_end", turnId: "turn_single_badge", pieceSeq: 4, pieceCount: 4, payload: { status: "completed" } },
    });

    const rows = table.toConversationRows({ author: "agent", me: "operator" });
    expect(rows).toHaveLength(3);
    expect(rows[0]!.mine).toBe(true);
    expect(rows[0]!.bridgeUnsaved).toBeUndefined();
    expect(rows[0]!.liveTurnEnded).toBeUndefined();
    expect(rows[1]!.tool?.id).toBe("tc_1");
    expect(rows[1]!.bridgeUnsaved).toBeUndefined();
    expect(rows[1]!.liveTurnEnded).toBeUndefined();
    expect(rows[2]!.body).toBe("All done.");
    expect(rows[2]!.bridgeUnsaved).toBe(true);
    expect(rows[2]!.liveTurnEnded).toBe(true);
    expect(rows[2]!.bridgeFinalizedAt).toBe(5004);
    expect(rows.filter((r) => r.bridgeUnsaved === true)).toHaveLength(1);
    expect(rows.filter((r) => r.liveTurnEnded === true)).toHaveLength(1);
  });

  it("upgrades ACP pending/in_progress tool calls with real command input and completed output", () => {
    const conflicts: TurnPieceConflict[] = [];
    const table = new BridgeTurnTable({
      agentId: "a_1",
      sessionId: "s_1",
      onConflict: (c) => conflicts.push(c),
    });

    // Frame 1: ACP ToolCall pending with empty input object {}
    table.addLiveFrame({
      event: "live.piece",
      bootId: "boot_1",
      liveSeq: 1,
      bridgeSeq: 1,
      agentId: "a_1",
      sessionId: "s_1",
      step: 1,
      occurredAt: 6001,
      data: {
        pieceKind: "tool_call",
        turnId: "turn_acp_tool",
        pieceSeq: 1,
        payload: {
          id: "toolu_acp_1",
          tool: "shell",
          title: "Bash",
          kind: "execute",
          status: "pending",
          input: {},
        },
      },
    });
    // Frame 2: ACP ToolCallUpdate in_progress with real command + description content
    table.addLiveFrame({
      event: "live.piece",
      bootId: "boot_1",
      liveSeq: 2,
      bridgeSeq: 2,
      agentId: "a_1",
      sessionId: "s_1",
      step: 1,
      occurredAt: 6002,
      data: {
        pieceKind: "tool_call",
        turnId: "turn_acp_tool",
        pieceSeq: 2,
        payload: {
          id: "toolu_acp_1",
          title: "printf '%s%s\\n' TOOLOUT_ f05c021a",
          status: "in_progress",
          input: {
            command: "printf '%s%s\\n' TOOLOUT_ f05c021a",
            description: "Print the concatenated token string",
          },
          content: [{ type: "content", content: { type: "text", text: "Print the concatenated token string" } }],
        },
      },
    });
    // Frame 3: ACP ToolCallUpdate completed with real stdout in output / rawOutput / content
    table.addLiveFrame({
      event: "live.piece",
      bootId: "boot_1",
      liveSeq: 3,
      bridgeSeq: 3,
      agentId: "a_1",
      sessionId: "s_1",
      step: 1,
      occurredAt: 6003,
      data: {
        pieceKind: "tool_call",
        turnId: "turn_acp_tool",
        pieceSeq: 3,
        payload: {
          id: "toolu_acp_1",
          status: "completed",
          content: [],
          rawOutput: "TOOLOUT_f05c021a",
        },
      },
    });
    table.addLiveFrame({
      event: "live.piece",
      bootId: "boot_1",
      liveSeq: 4,
      bridgeSeq: 4,
      agentId: "a_1",
      sessionId: "s_1",
      step: 1,
      occurredAt: 6004,
      data: { pieceKind: "turn_end", turnId: "turn_acp_tool", pieceSeq: 4, pieceCount: 4, payload: { status: "completed" } },
    });

    const rows = table.toConversationRows({ author: "agent", me: "operator" });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.tool?.id).toBe("toolu_acp_1");
    expect(rows[0]!.tool?.status).toBe("done");
    expect(JSON.parse(rows[0]!.tool!.args).command).toBe("printf '%s%s\\n' TOOLOUT_ f05c021a");
    expect(rows[0]!.tool?.result).toBe("TOOLOUT_f05c021a");
    expect(conflicts).toHaveLength(0);
  });

  it("treats turn_end with stopReason cancelled as a stopped turn", () => {
    const table = new BridgeTurnTable({ agentId: "a_1", sessionId: "s_1" });
    table.addLiveFrame({
      event: "live.piece",
      bootId: "boot_1",
      liveSeq: 1,
      bridgeSeq: 1,
      agentId: "a_1",
      sessionId: "s_1",
      step: 1,
      occurredAt: 7001,
      data: { pieceKind: "user_input", turnId: "turn_stop_reason", pieceSeq: 1, payload: { text: "Long work" } },
    });
    table.addLiveFrame({
      event: "live.piece",
      bootId: "boot_1",
      liveSeq: 2,
      bridgeSeq: 2,
      agentId: "a_1",
      sessionId: "s_1",
      step: 1,
      occurredAt: 7002,
      data: { pieceKind: "turn_end", turnId: "turn_stop_reason", pieceSeq: 2, pieceCount: 2, payload: { stopReason: "cancelled" } },
    });

    const turn = table.getTurn("turn_stop_reason")!;
    expect(turn.ended).toBe(true);
    expect(turn.stopped).toBe(true);
    const rows = table.toConversationRows({ author: "agent", me: "operator" });
    expect(rows.map((r) => r.body)).toEqual(["Long work", "Stopped."]);
    expect(rows[0]!.bridgeUnsaved).toBeUndefined();
    expect(rows[1]!.bridgeUnsaved).toBe(true);
    expect(rows[1]!.liveTurnEnded).toBe(true);
  });

  it("keeps real completed output when headless ACP middle tool_call_update omits status and carries description content", () => {
    const conflicts: TurnPieceConflict[] = [];
    const table = new BridgeTurnTable({
      agentId: "a_s_bd99a34b33424e82aa70750a13a2c722",
      sessionId: "s_bd99a34b33424e82aa70750a13a2c722",
      onConflict: (c) => conflicts.push(c),
    });

    // Exact 3 recorded frames from headless Claude ACP (`dc89f47489a1013a158a6dd1.wal`).
    table.addLiveFrame({
      event: "live.piece",
      bootId: "boot_1",
      liveSeq: 33,
      bridgeSeq: 34,
      agentId: "a_s_bd99a34b33424e82aa70750a13a2c722",
      sessionId: "s_bd99a34b33424e82aa70750a13a2c722",
      step: 1000000001,
      occurredAt: 1798310735000,
      data: {
        pieceKind: "user_input",
        turnId: "turn_c409e864-451c-4cb8-ade9-3996eb927ab8",
        pieceSeq: 1,
        payload: { text: "Run bash printf" },
      },
    });
    table.addLiveFrame({
      event: "live.piece",
      bootId: "boot_1",
      liveSeq: 34,
      bridgeSeq: 35,
      agentId: "a_s_bd99a34b33424e82aa70750a13a2c722",
      sessionId: "s_bd99a34b33424e82aa70750a13a2c722",
      step: 1000000001,
      occurredAt: 1798310735454,
      data: {
        pieceKind: "tool_call",
        turnId: "turn_c409e864-451c-4cb8-ade9-3996eb927ab8",
        pieceSeq: 2,
        payload: {
          id: "toolu_01HHzkD9cA9wAVuUFGimFhMa",
          input: {},
          kind: "execute",
          pieceSeq: 2,
          status: "pending",
          title: "Terminal",
          tool: "shell",
          turnId: "turn_c409e864-451c-4cb8-ade9-3996eb927ab8",
        },
      },
    });
    table.addLiveFrame({
      event: "live.piece",
      bootId: "boot_1",
      liveSeq: 35,
      bridgeSeq: 36,
      agentId: "a_s_bd99a34b33424e82aa70750a13a2c722",
      sessionId: "s_bd99a34b33424e82aa70750a13a2c722",
      step: 1000000001,
      occurredAt: 1798310735753,
      data: {
        pieceKind: "tool_call",
        turnId: "turn_c409e864-451c-4cb8-ade9-3996eb927ab8",
        pieceSeq: 3,
        payload: {
          content: [{ content: { text: "Print concatenated TOOLOUT_ and f86db28f string", type: "text" }, type: "content" }],
          id: "toolu_01HHzkD9cA9wAVuUFGimFhMa",
          input: {
            command: "printf '%s%s\\n' TOOLOUT_ f86db28f",
            description: "Print concatenated TOOLOUT_ and f86db28f string",
          },
          kind: "execute",
          pieceSeq: 3,
          title: "printf '%s%s\\n' TOOLOUT_ f86db28f",
          tool: "shell",
          turnId: "turn_c409e864-451c-4cb8-ade9-3996eb927ab8",
        },
      },
    });
    table.addLiveFrame({
      event: "live.piece",
      bootId: "boot_1",
      liveSeq: 36,
      bridgeSeq: 37,
      agentId: "a_s_bd99a34b33424e82aa70750a13a2c722",
      sessionId: "s_bd99a34b33424e82aa70750a13a2c722",
      step: 1000000001,
      occurredAt: 1798310735804,
      data: {
        pieceKind: "tool_call",
        turnId: "turn_c409e864-451c-4cb8-ade9-3996eb927ab8",
        pieceSeq: 4,
        payload: {
          content: [{ content: { text: "```console\nTOOLOUT_f86db28f\n```", type: "text" }, type: "content" }],
          id: "toolu_01HHzkD9cA9wAVuUFGimFhMa",
          output: "TOOLOUT_f86db28f",
          pieceSeq: 4,
          status: "completed",
          turnId: "turn_c409e864-451c-4cb8-ade9-3996eb927ab8",
        },
      },
    });
    table.addLiveFrame({
      event: "live.piece",
      bootId: "boot_1",
      liveSeq: 37,
      bridgeSeq: 38,
      agentId: "a_s_bd99a34b33424e82aa70750a13a2c722",
      sessionId: "s_bd99a34b33424e82aa70750a13a2c722",
      step: 1000000001,
      occurredAt: 1798310735900,
      data: {
        pieceKind: "turn_end",
        turnId: "turn_c409e864-451c-4cb8-ade9-3996eb927ab8",
        pieceSeq: 5,
        pieceCount: 5,
        payload: { status: "completed" },
      },
    });

    const rows = table.toConversationRows({ author: "agent", me: "operator" });
    const toolRow = rows.find((r) => r.tool?.id === "toolu_01HHzkD9cA9wAVuUFGimFhMa");
    expect(toolRow).toBeDefined();
    expect(toolRow!.tool?.status).toBe("done");
    expect(JSON.parse(toolRow!.tool!.args).command).toBe("printf '%s%s\\n' TOOLOUT_ f86db28f");
    expect(toolRow!.tool?.result).toBe("TOOLOUT_f86db28f");
    expect(conflicts).toHaveLength(0);
  });

  it("keeps failure status and error output when a status-less ACP tool_call_update is followed by failed", () => {
    const conflicts: TurnPieceConflict[] = [];
    const table = new BridgeTurnTable({
      agentId: "a_1",
      sessionId: "s_1",
      onConflict: (c) => conflicts.push(c),
    });

    table.addLiveFrame({
      event: "live.piece",
      bootId: "boot_1",
      liveSeq: 1,
      bridgeSeq: 1,
      agentId: "a_1",
      sessionId: "s_1",
      step: 1,
      occurredAt: 8001,
      data: {
        pieceKind: "tool_call",
        turnId: "turn_fail_tool",
        pieceSeq: 1,
        payload: { id: "toolu_fail_1", input: {}, status: "pending", title: "Terminal", tool: "shell" },
      },
    });
    table.addLiveFrame({
      event: "live.piece",
      bootId: "boot_1",
      liveSeq: 2,
      bridgeSeq: 2,
      agentId: "a_1",
      sessionId: "s_1",
      step: 1,
      occurredAt: 8002,
      data: {
        pieceKind: "tool_call",
        turnId: "turn_fail_tool",
        pieceSeq: 2,
        payload: {
          id: "toolu_fail_1",
          input: { command: "false", description: "Run failing command" },
          content: [{ type: "content", content: { type: "text", text: "Run failing command" } }],
          title: "false",
          tool: "shell",
        },
      },
    });
    table.addLiveFrame({
      event: "live.piece",
      bootId: "boot_1",
      liveSeq: 3,
      bridgeSeq: 3,
      agentId: "a_1",
      sessionId: "s_1",
      step: 1,
      occurredAt: 8003,
      data: {
        pieceKind: "tool_call",
        turnId: "turn_fail_tool",
        pieceSeq: 3,
        payload: {
          id: "toolu_fail_1",
          status: "failed",
          content: [{ type: "content", content: { type: "text", text: "Command exited with code 1" } }],
        },
      },
    });
    table.addLiveFrame({
      event: "live.piece",
      bootId: "boot_1",
      liveSeq: 4,
      bridgeSeq: 4,
      agentId: "a_1",
      sessionId: "s_1",
      step: 1,
      occurredAt: 8004,
      data: { pieceKind: "turn_end", turnId: "turn_fail_tool", pieceSeq: 4, pieceCount: 4, payload: { status: "completed" } },
    });

    const rows = table.toConversationRows({ author: "agent", me: "operator" });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.tool?.status).toBe("error");
    expect(rows[0]!.tool?.result).toBe("Command exited with code 1");
    expect(conflicts).toHaveLength(0);
  });

  it("keeps the same turn open on retryable 429 proxy_error without an empty row or missing-piece hole", () => {
    const table = new BridgeTurnTable({ agentId: "a_1", sessionId: "s_1" });
    table.addLiveFrame({
      event: "live.piece",
      bootId: "boot_1",
      liveSeq: 1,
      bridgeSeq: 1,
      agentId: "a_1",
      sessionId: "s_1",
      step: 1,
      occurredAt: 9001,
      data: { pieceKind: "user_input", turnId: "turn_retry_429", pieceSeq: 1, payload: { text: "Explain X" } },
    });
    table.addLiveFrame({
      event: "live.piece",
      bootId: "boot_1",
      liveSeq: 2,
      bridgeSeq: 2,
      agentId: "a_1",
      sessionId: "s_1",
      step: 1,
      occurredAt: 9002,
      data: {
        pieceKind: "delivery_status",
        turnId: "turn_retry_429",
        pieceSeq: 2,
        payload: {
          kind: "proxy_error",
          tier: "proxy",
          state: "failed",
          status: 429,
          errorKind: "rate_limit",
          quotaExhausted: false,
          reason: "rate limited (429); retrying",
        },
      },
    });

    // Retryable 429 must NOT emit an empty assistant row and must keep the turn open.
    expect(table.isTurnActive()).toBe(true);
    expect(table.toConversationRows({ author: "agent", me: "operator" }).map((r) => r.body)).toEqual(["Explain X"]);

    // Answer continues in the SAME turn after automatic retry.
    table.addLiveFrame({
      event: "live.piece",
      bootId: "boot_1",
      liveSeq: 3,
      bridgeSeq: 3,
      agentId: "a_1",
      sessionId: "s_1",
      step: 1,
      occurredAt: 9003,
      data: { pieceKind: "text", turnId: "turn_retry_429", pieceSeq: 3, payload: { text: "Here is X." } },
    });
    table.addLiveFrame({
      event: "live.piece",
      bootId: "boot_1",
      liveSeq: 4,
      bridgeSeq: 4,
      agentId: "a_1",
      sessionId: "s_1",
      step: 1,
      occurredAt: 9004,
      data: { pieceKind: "turn_end", turnId: "turn_retry_429", pieceSeq: 4, pieceCount: 4, payload: { status: "completed" } },
    });

    const turn = table.getTurn("turn_retry_429")!;
    expect(turn.holes).toEqual([]);
    expect(turn.ended).toBe(true);
    expect(table.isTurnActive()).toBe(false);
    expect(table.toConversationRows({ author: "agent", me: "operator" }).map((r) => r.body)).toEqual([
      "Explain X",
      "Here is X.",
    ]);
  });

  it("ends active working state on quotaExhausted proxy_error without creating an empty answer row", () => {
    const table = new BridgeTurnTable({
      agentId: "a_s_debd504feb9e41bf8187b84e80c336f0",
      sessionId: "s_debd504feb9e41bf8187b84e80c336f0",
    });
    table.addLiveFrame({
      event: "live.piece",
      bootId: "boot_1",
      liveSeq: 84,
      bridgeSeq: 85,
      agentId: "a_s_debd504feb9e41bf8187b84e80c336f0",
      sessionId: "s_debd504feb9e41bf8187b84e80c336f0",
      step: 1000000001,
      occurredAt: 1798312458000,
      data: {
        pieceKind: "user_input",
        turnId: "turn_b9e78556-379d-469d-b7ea-8e52afe099c0",
        pieceSeq: 1,
        payload: { text: "Use the bash tool" },
      },
    });
    table.addLiveFrame({
      event: "live.piece",
      bootId: "boot_1",
      liveSeq: 85,
      bridgeSeq: 86,
      agentId: "a_s_debd504feb9e41bf8187b84e80c336f0",
      sessionId: "s_debd504feb9e41bf8187b84e80c336f0",
      step: 1000000001,
      occurredAt: 1798312458577,
      data: {
        pieceKind: "delivery_status",
        turnId: "turn_b9e78556-379d-469d-b7ea-8e52afe099c0",
        pieceSeq: 2,
        payload: {
          errorKind: "rate_limit",
          harness: "opencode",
          kind: "proxy_error",
          model: "big-pickle",
          provider: "opencode",
          quotaExhausted: true,
          reason: "opencode rate limited (429); retry in 3600s",
          resetAt: "in 1h",
          retryAfterMs: 3600000,
          state: "failed",
          status: 429,
          tier: "proxy",
          ts: 1798312458564,
        },
      },
    });

    expect(table.isTurnActive()).toBe(false);
    expect(table.toConversationRows({ author: "agent", me: "operator" }).map((r) => r.body)).toEqual([
      "Use the bash tool",
    ]);
  });

  it("drops a network proxy_error arriving after Stop so it creates no row at all", () => {
    const table = new BridgeTurnTable({ agentId: "a_1", sessionId: "s_1" });
    table.addLiveFrame({
      event: "live.piece",
      bootId: "boot_1",
      liveSeq: 1,
      bridgeSeq: 1,
      agentId: "a_1",
      sessionId: "s_1",
      step: 1,
      occurredAt: 9501,
      data: { pieceKind: "user_input", turnId: "turn_stop_net", pieceSeq: 1, payload: { text: "Hold work" } },
    });
    table.addLiveFrame({
      event: "live.piece",
      bootId: "boot_1",
      liveSeq: 2,
      bridgeSeq: 2,
      agentId: "a_1",
      sessionId: "s_1",
      step: 1,
      occurredAt: 9502,
      data: { pieceKind: "turn_end", turnId: "turn_stop_net", pieceSeq: 2, pieceCount: 2, payload: { status: "interrupted" } },
    });
    table.addLiveFrame({
      event: "live.piece",
      bootId: "boot_1",
      liveSeq: 3,
      bridgeSeq: 3,
      agentId: "a_1",
      sessionId: "s_1",
      step: 1,
      occurredAt: 9503,
      data: {
        pieceKind: "delivery_status",
        turnId: "turn_stop_net",
        payload: {
          kind: "proxy_error",
          tier: "proxy",
          state: "failed",
          errorKind: "network",
          reason: "upstream connection reset",
          lateAfterEnd: true,
        },
      },
    });

    expect(table.isTurnActive()).toBe(false);
    expect(table.toConversationRows({ author: "agent", me: "operator" }).map((r) => r.body)).toEqual([
      "Hold work",
      "Stopped.",
    ]);
  });
});
