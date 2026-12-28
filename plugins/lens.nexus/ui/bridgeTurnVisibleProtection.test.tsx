// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { chatContractToViewModel } from "@/ui/features/chat/lens-copilot/adapters/chatContractAdapter";
import { LensMessageView } from "@/ui/features/chat/lens-copilot/components/LensMessageView";
import { BridgeTurnTable } from "./bridgeTurnTable";
import { buildNexusChatContract, type NexusConversationRow } from "./chatContract";

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function emitSavedTextTurn(
  table: BridgeTurnTable,
  opts: { agentId: string; sessionId: string; turnId: string; step: number; text: string },
) {
  const baseSeq = opts.step * 10;
  table.addLiveFrame(
    {
      bootId: "b1",
      liveSeq: baseSeq,
      bridgeSeq: baseSeq,
      agentId: opts.agentId,
      sessionId: opts.sessionId,
      turnId: opts.turnId,
      step: opts.step,
      pieceSeq: 1,
      pieceKind: "text",
      complete: false,
      occurredAt: 1000 + opts.step * 100,
      payload: { text: opts.text },
    },
    "live",
  );
  table.addLiveFrame(
    {
      bootId: "b1",
      liveSeq: baseSeq + 1,
      bridgeSeq: baseSeq + 1,
      agentId: opts.agentId,
      sessionId: opts.sessionId,
      turnId: opts.turnId,
      step: opts.step,
      pieceSeq: 2,
      pieceKind: "turn_end",
      complete: true,
      pieceCount: 2,
      occurredAt: 1050 + opts.step * 100,
      payload: { status: "completed" },
    },
    "live",
  );
  table.addLiveFrame(
    {
      event: "live.turn_recorded",
      bootId: "b1",
      liveSeq: baseSeq + 2,
      bridgeSeq: baseSeq + 2,
      agentId: opts.agentId,
      sessionId: opts.sessionId,
      turnId: opts.turnId,
      complete: true,
      dropped: false,
      expectedPieces: 2,
      recordedPieces: 2,
      missingPieces: [],
    },
    "live",
  );
}

function emitSavedToolTurn(
  table: BridgeTurnTable,
  opts: { agentId: string; sessionId: string; turnId: string; step: number },
) {
  const baseSeq = opts.step * 10;
  table.addLiveFrame(
    {
      bootId: "b1",
      liveSeq: baseSeq,
      bridgeSeq: baseSeq,
      agentId: opts.agentId,
      sessionId: opts.sessionId,
      turnId: opts.turnId,
      step: opts.step,
      pieceSeq: 1,
      pieceKind: "tool_call",
      complete: false,
      occurredAt: 1000 + opts.step * 100,
      payload: { callId: `call_${opts.turnId}`, name: "read_file", args: "{\"path\":\"README.md\"}" },
    },
    "live",
  );
  table.addLiveFrame(
    {
      bootId: "b1",
      liveSeq: baseSeq + 1,
      bridgeSeq: baseSeq + 1,
      agentId: opts.agentId,
      sessionId: opts.sessionId,
      turnId: opts.turnId,
      step: opts.step,
      pieceSeq: 2,
      pieceKind: "tool_result",
      complete: false,
      occurredAt: 1020 + opts.step * 100,
      payload: { callId: `call_${opts.turnId}`, result: "ok" },
    },
    "live",
  );
  table.addLiveFrame(
    {
      bootId: "b1",
      liveSeq: baseSeq + 2,
      bridgeSeq: baseSeq + 2,
      agentId: opts.agentId,
      sessionId: opts.sessionId,
      turnId: opts.turnId,
      step: opts.step,
      pieceSeq: 3,
      pieceKind: "turn_end",
      complete: true,
      pieceCount: 3,
      occurredAt: 1050 + opts.step * 100,
      payload: { status: "completed" },
    },
    "live",
  );
  table.addLiveFrame(
    {
      event: "live.turn_recorded",
      bootId: "b1",
      liveSeq: baseSeq + 3,
      bridgeSeq: baseSeq + 3,
      agentId: opts.agentId,
      sessionId: opts.sessionId,
      turnId: opts.turnId,
      complete: true,
      dropped: false,
      expectedPieces: 3,
      recordedPieces: 3,
      missingPieces: [],
    },
    "live",
  );
}

describe("BridgeTurnTable visible turn protection through real adapters", () => {
  it("preserves bridgeTurnId across message and tool adapters so evictSavedTurnsBeyond protects visible turns", () => {
    const table = new BridgeTurnTable({ agentId: "a", sessionId: "s", maxTurns: 10 });
    emitSavedTextTurn(table, {
      agentId: "a",
      sessionId: "s",
      turnId: "t_a_1",
      step: 1,
      text: "Visible saved turn 1",
    });
    emitSavedToolTurn(table, {
      agentId: "a",
      sessionId: "s",
      turnId: "t_tool_1",
      step: 2,
    });

    const convRows = table.toConversationRows({ author: "alpha", me: "operator" }) as NexusConversationRow[];
    let reportedIds: ReadonlySet<string> = new Set();
    const contract = buildNexusChatContract({
      chatPlane: createChatPlaneContract(),
      mode: "session",
      target: "alpha",
      operatorName: "operator",
      rows: convRows,
      inFlight: false,
      onSubmit: async () => {},
      onVisibleTurnIdsChange: (ids) => {
        reportedIds = ids;
      },
    } as Parameters<typeof buildNexusChatContract>[0]);
    const vm = chatContractToViewModel(contract);
    const view = render(<LensMessageView viewModel={vm} />);
    try {
      expect(reportedIds.has("t_a_1")).toBe(true);
      expect(reportedIds.has("t_tool_1")).toBe(true);

      // Add a newer non-visible turn and evict beyond 1 while protecting the real reported IDs.
      emitSavedTextTurn(table, {
        agentId: "a",
        sessionId: "s",
        turnId: "t_a_2",
        step: 3,
        text: "Newer saved turn 2",
      });
      const evicted = table.evictSavedTurnsBeyond(1, reportedIds);
      expect(evicted).toContain("t_a_2");
      expect(table.hasTurn("t_a_1")).toBe(true);
      expect(table.hasTurn("t_tool_1")).toBe(true);
      expect(table.hasTurn("t_a_2")).toBe(false);
    } finally {
      view.unmount();
    }
  });

  it("unions visible turn IDs across two simultaneous views on one session and clears only the unmounted view", () => {
    const table = new BridgeTurnTable({ agentId: "a", sessionId: "s", maxTurns: 10 });
    emitSavedTextTurn(table, {
      agentId: "a",
      sessionId: "s",
      turnId: "t_a_1",
      step: 1,
      text: "Visible in view 1",
    });
    emitSavedTextTurn(table, {
      agentId: "a",
      sessionId: "s",
      turnId: "t_a_2",
      step: 2,
      text: "Visible in view 2",
    });

    const allRows = table.toConversationRows({ author: "alpha", me: "operator" }) as NexusConversationRow[];
    const rows1 = allRows.filter((r) => r.bridgeTurnId === "t_a_1");
    const rows2 = allRows.filter((r) => r.bridgeTurnId === "t_a_2");

    const buildVm = (rows: NexusConversationRow[]) =>
      chatContractToViewModel(
        buildNexusChatContract({
          chatPlane: createChatPlaneContract(),
          mode: "session",
          target: "alpha",
          operatorName: "operator",
          rows,
          inFlight: false,
          onSubmit: async () => {},
          onVisibleTurnIdsChange: (ids, ownerId) => {
            table.setProtectedTurnIds(ids, ownerId);
          },
        } as Parameters<typeof buildNexusChatContract>[0]),
      );

    const view1 = render(<LensMessageView viewModel={buildVm(rows1)} />);
    const view2 = render(<LensMessageView viewModel={buildVm(rows2)} />);
    try {
      emitSavedTextTurn(table, {
        agentId: "a",
        sessionId: "s",
        turnId: "t_a_3",
        step: 3,
        text: "Newest turn",
      });
      // Both t_a_1 and t_a_2 stay protected while both views are mounted; the unprotected t_a_3 is trimmed to approach cap 1.
      expect(table.evictSavedTurnsBeyond(1)).toEqual(["t_a_3"]);
      expect(table.hasTurn("t_a_1")).toBe(true);
      expect(table.hasTurn("t_a_2")).toBe(true);
      expect(table.hasTurn("t_a_3")).toBe(false);

      // Unmounting view 1 releases only t_a_1 while t_a_2 remains protected by view 2.
      view1.unmount();
      expect(table.evictSavedTurnsBeyond(1)).toEqual(["t_a_1"]);
      expect(table.hasTurn("t_a_1")).toBe(false);
      expect(table.hasTurn("t_a_2")).toBe(true);

      // Unmounting view 2 releases t_a_2 once a newer turn takes the single retained slot.
      view2.unmount();
      emitSavedTextTurn(table, {
        agentId: "a",
        sessionId: "s",
        turnId: "t_a_4",
        step: 4,
        text: "Newest turn after both views unmount",
      });
      expect(table.evictSavedTurnsBeyond(1)).toEqual(["t_a_2"]);
      expect(table.hasTurn("t_a_2")).toBe(false);
      expect(table.hasTurn("t_a_4")).toBe(true);
    } finally {
      view2.unmount();
    }
  });
});
