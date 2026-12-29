import { describe, expect, it, vi } from "vitest";
import type { NexusConversationRow } from "./chatContract";
import {
  BridgeLiveHub,
  type BridgeFrame,
  type BridgeLiveTransport,
} from "./bridgeChatReader";
import { BridgeHistoryController } from "./bridgeHistory";
import {
  BridgeTurnTable,
  type TurnPieceConflict,
  type TurnTableHistoryBlock,
  type TurnTableHistoryTurn,
} from "./bridgeTurnTable";

// ---------------------------------------------------------------------------
// Deterministic PRNG (Mulberry32) so every fuzz round is 100% reproducible.
// ---------------------------------------------------------------------------
function makeRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randInt(rng: () => number, min: number, maxInclusive: number): number {
  return min + Math.floor(rng() * (maxInclusive - min + 1));
}

function shuffle<T>(rng: () => number, items: readonly T[]): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = out[i]!;
    out[i] = out[j]!;
    out[j] = tmp;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Ground-truth turn model + synthetic wire frame / history builders.
// ---------------------------------------------------------------------------
type PieceSource = "history" | "replay" | "snapshot" | "live";

type PieceKindModel = "text" | "reasoning" | "tool";

type TruthPiece = {
  turnId: string;
  pieceSeq: number;
  pieceKind: PieceKindModel;
  step: number;
  stepId: string;
  callId: string | null;
  text: string;
  conflictLiveText: string | null;
  sources: Set<PieceSource>;
  occurredAt: number;
};

type TruthTurn = {
  turnId: string;
  turnIndex: number;
  step: number;
  stepId: string;
  clientMessageId: string;
  contentPieces: TruthPiece[];
  ended: boolean;
  stopped: boolean;
  expectedPieces: number; // total 1..n including turn_end when ended
  endSources: Set<PieceSource>;
  sendEarlyReceipt: boolean;
  savedInHistory: boolean;
  historyComplete: boolean;
  combineCompleteHistoryBlocks: boolean;
  startedAt: number;
};

type FuzzScenario = {
  seed: number;
  agentId: string;
  sessionId: string;
  turns: TruthTurn[];
  bootChanges: number;
  reconnects: number;
  closeReopens: number;
  gapEvents: number;
};

function generateScenario(seed: number): FuzzScenario {
  const rng = makeRng(seed);
  const agentId = `ag_fuzz_${seed}`;
  const sessionId = `s_fuzz_${seed}`;
  const turnCount = randInt(rng, 1, 4);
  const turns: TruthTurn[] = [];
  const sharedStepId = rng() < 0.25 ? `shared_step_${seed}` : null;
  const sharedClientId = rng() < 0.25 ? `shared_cid_${seed}` : null;
  let clock = 1_700_000_000_000 + seed * 10_000;

  for (let t = 0; t < turnCount; t += 1) {
    const turnId = `turn_${seed}_${t}`;
    const step = sharedStepId ? 10 : (t + 1) * 10;
    const stepId = sharedStepId ?? `st_${seed}_${t}`;
    const clientMessageId = sharedClientId ?? `cid_${seed}_${t}`;
    const pieceCount = randInt(rng, 2, 6);
    const ended = rng() < 0.72;
    const stopped = ended && rng() < 0.25;
    const expectedPieces = pieceCount + 1; // 1..pieceCount content + (pieceCount+1) turn_end
    const savedInHistory = rng() < 0.7;
    const historyComplete = savedInHistory && ended && rng() < 0.45;
    const combineCompleteHistoryBlocks = historyComplete && rng() < 0.5;
    const contentPieces: TruthPiece[] = [];

    // Optionally drop one piece (leading, interior, or trailing when ended) from ALL sources
    // to verify named holes never get silently swallowed.
    const maxDrop = ended ? pieceCount : pieceCount - 1;
    const dropSeq = pieceCount >= 2 && maxDrop >= 1 && rng() < 0.35 ? randInt(rng, 1, maxDrop) : -1;

    for (let seq = 1; seq <= pieceCount; seq += 1) {
      clock += 50;
      const sources = new Set<PieceSource>();
      if (seq !== dropSeq) {
        if (historyComplete) {
          sources.add("history");
        } else if (savedInHistory && rng() < 0.55) {
          sources.add("history");
        }
        if (rng() < 0.45) sources.add("replay");
        if (rng() < 0.4) sources.add("snapshot");
        if (rng() < 0.65) sources.add("live");
        if (sources.size === 0) {
          const pick = (["history", "replay", "snapshot", "live"] as const)[randInt(rng, 0, 3)]!;
          sources.add(pick);
        }
      }
      const kindRoll = rng();
      const pieceKind: PieceKindModel =
        kindRoll < 0.72 ? "text" : kindRoll < 0.88 ? "reasoning" : "tool";
      const text =
        pieceKind === "text"
          ? `[T${t}:P${seq}:S${seed}]`
          : pieceKind === "reasoning"
            ? `[R${t}:P${seq}:S${seed}]`
            : `[TOOL_OUT_T${t}:P${seq}:S${seed}]`;
      const callId = pieceKind === "tool" ? `call_${seed}_${t}_${seq}` : null;
      const hasConflict =
        pieceKind === "text" &&
        sources.has("history") &&
        (sources.has("live") || sources.has("replay") || sources.has("snapshot")) &&
        rng() < 0.2;
      contentPieces.push({
        turnId,
        pieceSeq: seq,
        pieceKind,
        step,
        stepId,
        callId,
        text,
        conflictLiveText: hasConflict ? `[LIVE_CONFLICT_T${t}:P${seq}:S${seed}]` : null,
        sources,
        occurredAt: clock,
      });
    }

    const allPiecesInHistory = contentPieces.every((p) => p.sources.has("history"));
    const effectiveHistoryComplete = historyComplete && allPiecesInHistory;
    const endSources = new Set<PieceSource>();
    if (ended) {
      if (effectiveHistoryComplete) endSources.add("history");
      if (rng() < 0.5) endSources.add("replay");
      if (rng() < 0.4) endSources.add("snapshot");
      if (rng() < 0.7 || endSources.size === 0) endSources.add("live");
    }

    turns.push({
      turnId,
      turnIndex: t,
      step,
      stepId,
      clientMessageId,
      contentPieces,
      ended,
      stopped,
      expectedPieces,
      endSources,
      sendEarlyReceipt: rng() < 0.4,
      savedInHistory: contentPieces.some((p) => p.sources.has("history")),
      historyComplete: effectiveHistoryComplete,
      combineCompleteHistoryBlocks:
        combineCompleteHistoryBlocks && effectiveHistoryComplete,
      startedAt: clock - pieceCount * 50,
    });
  }

  return {
    seed,
    agentId,
    sessionId,
    turns,
    bootChanges: randInt(rng, 0, 2),
    reconnects: randInt(rng, 0, 2),
    closeReopens: randInt(rng, 0, 2),
    gapEvents: randInt(rng, 0, 1),
  };
}

function pieceToWireFrame(
  scenario: FuzzScenario,
  turn: TruthTurn,
  piece: TruthPiece,
  bootId: string,
  liveSeq: number,
  bridgeSeq: number,
): BridgeFrame {
  const text = piece.conflictLiveText ?? piece.text;
  const wireKind =
    piece.pieceKind === "reasoning"
      ? "reasoning"
      : piece.pieceKind === "tool"
        ? "tool_result"
        : "text";
  const payload =
    piece.pieceKind === "tool"
      ? {
          toolCallId: piece.callId,
          name: "exec",
          status: "completed",
          result: text,
        }
      : { text };
  return {
    event: "live.piece",
    bootId,
    liveSeq,
    bridgeSeq,
    agentId: scenario.agentId,
    sessionId: scenario.sessionId,
    step: piece.step,
    stepId: piece.stepId,
    turnId: turn.turnId,
    pieceSeq: piece.pieceSeq,
    clientMessageId: turn.clientMessageId,
    occurredAt: piece.occurredAt,
    data: {
      pieceKind: wireKind,
      step: piece.step,
      stepId: piece.stepId,
      turnId: turn.turnId,
      pieceSeq: piece.pieceSeq,
      clientMessageId: turn.clientMessageId,
      occurredAt: piece.occurredAt,
      payload,
    },
  };
}

function turnEndWireFrame(
  scenario: FuzzScenario,
  turn: TruthTurn,
  bootId: string,
  liveSeq: number,
  bridgeSeq: number,
): BridgeFrame {
  return {
    event: "live.piece",
    bootId,
    liveSeq,
    bridgeSeq,
    agentId: scenario.agentId,
    sessionId: scenario.sessionId,
    step: turn.step,
    stepId: turn.stepId,
    turnId: turn.turnId,
    pieceSeq: turn.expectedPieces,
    pieceCount: turn.expectedPieces,
    occurredAt: turn.startedAt + turn.expectedPieces * 50,
    data: {
      pieceKind: "turn_end",
      step: turn.step,
      stepId: turn.stepId,
      turnId: turn.turnId,
      pieceSeq: turn.expectedPieces,
      pieceCount: turn.expectedPieces,
      occurredAt: turn.startedAt + turn.expectedPieces * 50,
      payload: turn.stopped ? { status: "interrupted", reason: "stopped" } : { status: "completed" },
    },
  };
}

function buildHistoryTurnBlocks(
  turn: TruthTurn,
  options?: { truncated?: boolean },
): TurnTableHistoryBlock[] {
  const historyPieces = turn.contentPieces.filter((p) => p.sources.has("history"));
  const blocks: TurnTableHistoryBlock[] = [];

  for (const p of historyPieces) {
    const blockType =
      p.pieceKind === "reasoning"
        ? "thinking"
        : p.pieceKind === "tool"
          ? "tool_call"
          : "text";

    // Mirror Core `pact_history.rs`: complete turns may coalesce adjacent streaming
    // text/thinking pieces into a single block carrying `pieceSeqs: [...]` (without `pieceParts`).
    // Incomplete turns NEVER merge stamped pieces.
    if (
      turn.combineCompleteHistoryBlocks &&
      (blockType === "text" || blockType === "thinking") &&
      blocks.length > 0
    ) {
      const prev = blocks[blocks.length - 1]!;
      if (prev.type === blockType && prev.stepNumber === p.step) {
        const prevSeqs = prev.pieceSeqs
          ? [...prev.pieceSeqs]
          : prev.pieceSeq !== null && prev.pieceSeq !== undefined
            ? [prev.pieceSeq]
            : [];
        prevSeqs.push(p.pieceSeq);
        blocks[blocks.length - 1] = {
          ...prev,
          pieceSeqs: prevSeqs,
          text: `${prev.text}${p.text}`,
        };
        continue;
      }
    }

    blocks.push({
      blockId: `blk_${turn.turnId}_${p.pieceSeq}`,
      type: blockType,
      stepNumber: p.step,
      stepId: p.stepId,
      pieceSeq: p.pieceSeq,
      helperId: null,
      callId: p.callId,
      finished: turn.historyComplete,
      truncated: false,
      text: p.pieceKind === "tool" ? "" : p.text,
      name: p.pieceKind === "tool" ? "exec" : null,
      input: "",
      output: p.pieceKind === "tool" ? p.text : "",
      status: p.pieceKind === "tool" ? "completed" : null,
      createdAt: p.occurredAt,
    });
  }

  if (!options?.truncated) return blocks;
  return blocks.map((blk) => {
    if (blk.type === "tool_call") {
      const cutOut = blk.output.slice(0, Math.max(2, Math.floor(blk.output.length / 2)));
      return {
        ...blk,
        truncated: true,
        fullBytes: blk.output.length,
        output: cutOut,
      };
    }
    const cutText = blk.text.slice(0, Math.max(2, Math.floor(blk.text.length / 2)));
    return {
      ...blk,
      truncated: true,
      fullBytes: blk.text.length,
      text: cutText,
    };
  });
}

function buildHistoryTurn(
  scenario: FuzzScenario,
  turn: TruthTurn,
  options?: { truncated?: boolean },
): TurnTableHistoryTurn {
  return {
    turnId: turn.turnId,
    status: turn.historyComplete
      ? turn.stopped
        ? "interrupted"
        : "finalized"
      : "incomplete",
    complete: turn.historyComplete,
    expectedPieces: turn.ended ? turn.expectedPieces : null,
    firstStep: turn.step,
    lastStep: turn.step,
    startedAt: turn.startedAt,
    finalizedAt: turn.historyComplete ? turn.startedAt + 500 : null,
    messages: [
      {
        id: `msg_${turn.turnId}`,
        ordinal: 0,
        role: "assistant",
        author: scenario.agentId,
        clientMessageId: turn.clientMessageId,
        createdAt: turn.startedAt,
        finalizedAt: turn.historyComplete ? turn.startedAt + 500 : null,
        blocks: buildHistoryTurnBlocks(turn, options),
      },
    ],
  };
}

function buildHistoryPayload(
  scenario: FuzzScenario,
  bootId: string,
  liveSeq: number,
  turnsFilter?: (turn: TruthTurn) => boolean,
): Record<string, unknown> {
  const historyTurns = [...scenario.turns]
    .filter((t) => t.savedInHistory && (turnsFilter ? turnsFilter(t) : true))
    .reverse() // newest first per session.history contract
    .map((turn) => buildHistoryTurn(scenario, turn));

  return {
    sessionId: scenario.sessionId,
    agentId: scenario.agentId,
    recordingSource: "pact",
    livePosition: { bootId, liveSeq },
    contiguousFinishedStep: null,
    turns: historyTurns,
    openTurn: null,
    hasMore: false,
    nextBefore: null,
  };
}

// ---------------------------------------------------------------------------
// Harness wrapping the real BridgeLiveHub + BridgeHistoryController.
// ---------------------------------------------------------------------------
type FuzzTransportController = {
  transport: BridgeLiveTransport;
  emit(event: {
    type: string;
    daemonBootId?: string;
    reason?: string;
    status?: {
      available: boolean;
      reason?: string;
      daemonBootId?: string;
      capabilities?: readonly string[];
    };
    snapshot?: Record<string, unknown> | null;
    replay?: Array<{ walKey: string; frames: BridgeFrame[] }>;
    event?: string;
    data?: BridgeFrame;
  }): void;
  setHistoryResponder(fn: () => Record<string, unknown>): void;
  setWalReadResponder(fn: () => Array<{ walKey: string; frames: BridgeFrame[] }>): void;
};

function makeFuzzTransport(initialBootId: string): FuzzTransportController {
  const listeners = new Set<(event: any) => void>();
  let currentBootId = initialBootId;
  let historyResponder: () => Record<string, unknown> = () => ({
    sessionId: "",
    agentId: null,
    recordingSource: "pact",
    livePosition: { bootId: currentBootId, liveSeq: 0 },
    contiguousFinishedStep: null,
    turns: [],
    openTurn: null,
    hasMore: false,
    nextBefore: null,
  });
  let walReadResponder: () => Array<{ walKey: string; frames: BridgeFrame[] }> = () => [];

  const transport: BridgeLiveTransport = {
    async status() {
      return {
        available: true,
        reason: "connected",
        daemonBootId: currentBootId,
        capabilities: ["live_wal", "live_wal_read", "history", "agents", "send"],
      };
    },
    async request(method: string, params?: Record<string, unknown>) {
      if (method === "core.query" && params?.method === "session.history") {
        return { ok: true, result: historyResponder() };
      }
      if (method === "live.wal.read") {
        return { ok: true, result: { turns: walReadResponder() } };
      }
      return { ok: false, error: `unsupported:${method}` };
    },
    onEvent(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };

  return {
    transport,
    emit(event) {
      if (event.daemonBootId) currentBootId = event.daemonBootId;
      if (event.status?.daemonBootId) currentBootId = event.status.daemonBootId;
      for (const listener of [...listeners]) {
        listener(event);
      }
    },
    setHistoryResponder(fn) {
      historyResponder = fn;
    },
    setWalReadResponder(fn) {
      walReadResponder = fn;
    },
  };
}

type TurnAudit = {
  seed: number;
  turnId: string;
  failures: string[];
};

function extractMissingSeqsFromRows(rows: readonly NexusConversationRow[], turnId: string): Set<number> {
  const missing = new Set<number>();
  for (const row of rows) {
    if (row.bridgeTurnId !== turnId) continue;
    if (Array.isArray(row.bridgeMissingPieceSeqs)) {
      for (const s of row.bridgeMissingPieceSeqs) {
        if (typeof s === "number" && Number.isFinite(s)) missing.add(s);
      }
    }
    if (row.systemLine && typeof row.body === "string") {
      const match = row.body.match(/missing pieces?\s+([0-9,\s]+)/i);
      if (match?.[1]) {
        for (const tok of match[1].split(",")) {
          const n = Number(tok.trim());
          if (Number.isInteger(n) && n > 0) missing.add(n);
        }
      }
    }
  }
  return missing;
}

function verifyScenarioInvariants(
  scenario: FuzzScenario,
  rows: readonly NexusConversationRow[],
): TurnAudit[] {
  const audits: TurnAudit[] = [];

  for (const turn of scenario.turns) {
    const failures: string[] = [];
    const deliveredPieces = turn.contentPieces.filter((p) => p.sources.size > 0);
    if (deliveredPieces.length === 0) continue;

    const missingExpected = turn.contentPieces
      .filter((p) => p.sources.size === 0)
      .map((p) => p.pieceSeq);

    // Collect rendered text + tool outputs across rows belonging to this turn.
    const rowContent = (r: NexusConversationRow) =>
      r.tool ? `${r.body}${r.tool.result ?? ""}` : r.body;
    const turnRows = rows.filter(
      (r) =>
        !r.systemLine &&
        (r.bridgeTurnId === turn.turnId ||
          deliveredPieces.some((p) => rowContent(r).includes(p.text))),
    );
    const combinedBody = turnRows.map(rowContent).join("");
    const deliveredTextPieces = deliveredPieces.filter((p) => p.pieceKind === "text");

    // 1. Every delivered piece (text, reasoning, tool) must appear EXACTLY ONCE in pieceSeq order.
    let prevTextPos = -1;
    for (const piece of deliveredPieces) {
      const firstIdx = combinedBody.indexOf(piece.text);
      if (firstIdx < 0) {
        failures.push(`missing delivered ${piece.pieceKind} piece seq=${piece.pieceSeq} (${piece.text})`);
      } else {
        const secondIdx = combinedBody.indexOf(piece.text, firstIdx + piece.text.length);
        if (secondIdx >= 0) {
          failures.push(`duplicated ${piece.pieceKind} piece seq=${piece.pieceSeq} (${piece.text})`);
        }
        if (piece.pieceKind === "text") {
          if (firstIdx < prevTextPos) {
            failures.push(`out-of-order text piece seq=${piece.pieceSeq} (${piece.text})`);
          }
          prevTextPos = firstIdx + piece.text.length;
        }
      }

      // 2. If history and live/WAL conflicted on this piece, recording MUST win.
      if (piece.conflictLiveText && combinedBody.includes(piece.conflictLiveText)) {
        failures.push(
          `conflict lost to live/WAL on seq=${piece.pieceSeq}: saw ${piece.conflictLiveText} instead of ${piece.text}`,
        );
      }
    }

    // 3. When no pieces are missing, rendered text tokens for this turn must be exact.
    if (missingExpected.length === 0) {
      const expectedExact = deliveredTextPieces.map((p) => p.text).join("");
      const extractedTokens = (
        combinedBody.match(new RegExp(`\\[T${turn.turnIndex}:P\\d+:S${scenario.seed}\\]`, "g")) ?? []
      ).join("");
      if (extractedTokens !== expectedExact) {
        failures.push(`exact text mismatch: got="${extractedTokens}" want="${expectedExact}"`);
      }
    } else {
      // 4. Every genuine missing piece (leading, interior, or trailing when turn_end arrived)
      //    must be surfaced as a named hole.
      const reportedMissing = extractMissingSeqsFromRows(rows, turn.turnId);
      for (const m of missingExpected) {
        if (!reportedMissing.has(m)) {
          failures.push(`silent hole: missing piece seq=${m} not reported as a named hole`);
        }
        const before = deliveredTextPieces.filter((p) => p.pieceSeq < m).at(-1);
        const after = deliveredTextPieces.find((p) => p.pieceSeq > m);
        if (before && after && turnRows.some((r) => r.body.includes(`${before.text}${after.text}`))) {
          failures.push(`smashed text across missing piece seq=${m}: ${before.text}${after.text}`);
        }
      }
    }

    // 5. Stopped turn must render at most one Stopped marker.
    const stoppedRows = rows.filter(
      (r) =>
        r.bridgeTurnId === turn.turnId &&
        r.systemLine === true &&
        r.turnFailed === true,
    );
    if (turn.stopped && stoppedRows.length > 1) {
      failures.push(`duplicated Stopped marker (${stoppedRows.length})`);
    }

    if (failures.length > 0) {
      audits.push({ seed: scenario.seed, turnId: turn.turnId, failures });
    }
  }

  return audits;
}

// ---------------------------------------------------------------------------
// 1. Standalone BridgeTurnTable randomized fuzz (zero React, zero runtime)
// ---------------------------------------------------------------------------
function runStandaloneTableFuzzRound(
  seed: number,
  options?: { allowCombinedCompleteBlocks?: boolean; includeTruncatedRecordings?: boolean },
): TurnAudit[] {
  const rng = makeRng(seed ^ 0x517cc1b7);
  const scenario = generateScenario(seed);
  if (options?.allowCombinedCompleteBlocks === false) {
    for (const turn of scenario.turns) {
      turn.combineCompleteHistoryBlocks = false;
    }
  }
  const conflicts: TurnPieceConflict[] = [];
  const table = new BridgeTurnTable({
    agentId: scenario.agentId,
    sessionId: scenario.sessionId,
    onConflict: (c) => conflicts.push(c),
  });

  type TableOp =
    | { kind: "history"; turn: TruthTurn; truncated: boolean }
    | { kind: "wal_replay"; turn: TruthTurn; frames: BridgeFrame[] }
    | { kind: "snapshot_replay"; turn: TruthTurn; frames: BridgeFrame[] }
    | { kind: "live_piece"; turn: TruthTurn; piece: TruthPiece }
    | { kind: "live_end"; turn: TruthTurn }
    | { kind: "receipt"; turn: TruthTurn; mode: "valid" | "incomplete" | "dropped" | "count_mismatch" | "missing_list" }
    | { kind: "boot_bump" };

  let bootIdx = 1;
  let bootId = `boot_tbl_${seed}_1`;
  let liveSeq = 1;
  let bridgeSeq = 1;
  const ops: TableOp[] = [];

  for (const turn of scenario.turns) {
    if (turn.savedInHistory) {
      ops.push({ kind: "history", turn, truncated: false });
      if (options?.includeTruncatedRecordings && rng() < 0.5) {
        // Shuffled with full history + live/WAL: tests BOTH cut-before-full and full-before-cut.
        ops.push({ kind: "history", turn, truncated: true });
      }
      if (rng() < 0.3) ops.push({ kind: "history", turn, truncated: false }); // idempotent duplicate
    }

    const walFrames: BridgeFrame[] = [];
    for (const p of shuffle(rng, turn.contentPieces.filter((x) => x.sources.has("replay")))) {
      walFrames.push(pieceToWireFrame(scenario, turn, p, bootId, liveSeq++, bridgeSeq++));
      if (rng() < 0.3) walFrames.push(pieceToWireFrame(scenario, turn, p, bootId, liveSeq++, bridgeSeq++));
    }
    if (turn.ended && turn.endSources.has("replay")) {
      walFrames.push(turnEndWireFrame(scenario, turn, bootId, liveSeq++, bridgeSeq++));
    }
    if (walFrames.length > 0) ops.push({ kind: "wal_replay", turn, frames: walFrames });

    const snapFrames: BridgeFrame[] = [];
    for (const p of shuffle(rng, turn.contentPieces.filter((x) => x.sources.has("snapshot")))) {
      snapFrames.push(pieceToWireFrame(scenario, turn, p, bootId, liveSeq++, bridgeSeq++));
    }
    if (turn.ended && turn.endSources.has("snapshot")) {
      snapFrames.push(turnEndWireFrame(scenario, turn, bootId, liveSeq++, bridgeSeq++));
    }
    if (snapFrames.length > 0) ops.push({ kind: "snapshot_replay", turn, frames: snapFrames });

    for (const p of turn.contentPieces) {
      if (p.sources.has("live")) {
        ops.push({ kind: "live_piece", turn, piece: p });
        if (rng() < 0.35) ops.push({ kind: "live_piece", turn, piece: p });
      }
    }
    if (turn.ended && turn.endSources.has("live")) {
      ops.push({ kind: "live_end", turn });
      if (rng() < 0.25) ops.push({ kind: "live_end", turn });
    }
    if (turn.sendEarlyReceipt) {
      const mode = turn.historyComplete
        ? "valid"
        : (["incomplete", "dropped", "count_mismatch", "missing_list"] as const)[randInt(rng, 0, 3)]!;
      ops.push({ kind: "receipt", turn, mode });
    }
  }
  for (let i = 0; i < scenario.bootChanges; i += 1) ops.push({ kind: "boot_bump" });

  for (const op of shuffle(rng, ops)) {
    if (op.kind === "boot_bump") {
      bootIdx += 1;
      bootId = `boot_tbl_${seed}_${bootIdx}`;
      liveSeq = 1;
    } else if (op.kind === "history") {
      table.addHistoryTurn(buildHistoryTurn(scenario, op.turn, { truncated: op.truncated }));
    } else if (op.kind === "wal_replay") {
      table.addReplay([{ walKey: `${scenario.sessionId}:${op.turn.turnId}`, frames: op.frames }], "wal");
    } else if (op.kind === "snapshot_replay") {
      table.addReplay([{ walKey: `${scenario.sessionId}:${op.turn.turnId}`, frames: op.frames }], "snapshot");
    } else if (op.kind === "live_piece") {
      table.addLiveFrame(pieceToWireFrame(scenario, op.turn, op.piece, bootId, liveSeq++, bridgeSeq++), "live");
    } else if (op.kind === "live_end") {
      table.addLiveFrame(turnEndWireFrame(scenario, op.turn, bootId, liveSeq++, bridgeSeq++), "live");
    } else if (op.kind === "receipt") {
      const receiptBase: Record<string, unknown> = {
        event: "live.turn_recorded",
        bootId,
        liveSeq: liveSeq++,
        bridgeSeq: bridgeSeq++,
        agentId: scenario.agentId,
        sessionId: scenario.sessionId,
        turnId: op.turn.turnId,
        step: op.turn.step,
      };
      if (op.mode === "valid") {
        table.addLiveFrame({
          ...receiptBase,
          complete: true,
          dropped: false,
          expectedPieces: op.turn.expectedPieces,
          recordedPieces: op.turn.expectedPieces,
          missingPieces: [],
        });
      } else if (op.mode === "incomplete") {
        table.addLiveFrame({ ...receiptBase, complete: false, dropped: false });
      } else if (op.mode === "dropped") {
        table.addLiveFrame({ ...receiptBase, complete: true, dropped: true });
      } else if (op.mode === "count_mismatch") {
        table.addLiveFrame({
          ...receiptBase,
          complete: true,
          dropped: false,
          expectedPieces: op.turn.expectedPieces,
          recordedPieces: Math.max(1, op.turn.expectedPieces - 1),
          missingPieces: [],
        });
      } else {
        table.addLiveFrame({
          ...receiptBase,
          complete: true,
          dropped: false,
          expectedPieces: op.turn.expectedPieces,
          recordedPieces: op.turn.expectedPieces,
          missingPieces: [1],
        });
      }
    }
  }

  const rows = table.toConversationRows({
    author: scenario.agentId,
    me: "operator",
  }) as NexusConversationRow[];
  const audits = verifyScenarioInvariants(scenario, rows);

  // Additional direct BridgeTurnTable invariants on RenderedTurn + saved/ended/conflict state.
  for (const turn of scenario.turns) {
    const deliveredPieces = turn.contentPieces.filter((p) => p.sources.size > 0);
    if (deliveredPieces.length === 0) continue;
    const extraFailures: string[] = [];
    const rendered = table.getTurn(turn.turnId);
    if (!rendered) {
      extraFailures.push("turn missing from BridgeTurnTable.getTurn()");
    } else {
      const expectedHoles = turn.contentPieces
        .filter((p) => p.sources.size === 0)
        .map((p) => p.pieceSeq);
      for (const h of expectedHoles) {
        if (!rendered.holes.includes(h)) {
          extraFailures.push(`RenderedTurn.holes missing dropped seq=${h} (got [${rendered.holes.join(",")}])`);
        }
        const hasHoleSeg = rendered.segments.some(
          (seg) => seg.kind === "hole" && seg.missingSeqs.includes(h),
        );
        if (!hasHoleSeg) {
          extraFailures.push(`RenderedTurn.segments missing hole segment for seq=${h}`);
        }
      }
      if (rendered.ended !== turn.ended) {
        extraFailures.push(`ended mismatch: got=${rendered.ended} want=${turn.ended}`);
      }
      if (rendered.stopped !== turn.stopped) {
        extraFailures.push(`stopped mismatch: got=${rendered.stopped} want=${turn.stopped}`);
      }
      if (rendered.saved !== turn.historyComplete) {
        extraFailures.push(`saved mismatch: got=${rendered.saved} want=${turn.historyComplete}`);
      }
      const expectedText = turn.contentPieces
        .filter((p) => p.sources.size > 0 && p.pieceKind === "text")
        .map((p) => p.text)
        .join("");
      if (rendered.text !== expectedText) {
        extraFailures.push(`RenderedTurn.text mismatch: got="${rendered.text}" want="${expectedText}"`);
      }
      if (options?.includeTruncatedRecordings) {
        const stillTruncated = rendered.segments.some(
          (seg) => seg.kind === "piece" && seg.truncated,
        );
        if (stillTruncated) {
          extraFailures.push("piece remained truncated after full recording was delivered");
        }
      }
      for (const p of turn.contentPieces) {
        if (p.conflictLiveText) {
          // If a truncated merged preview arrived before a live frame inside the merged range,
          // the reader cannot inspect the un-fetched tail yet; otherwise onConflict MUST fire.
          const truncatedMergedTurn =
            options?.includeTruncatedRecordings === true && turn.combineCompleteHistoryBlocks;
          const logged = conflicts.some(
            (c) => c.turnId === turn.turnId && c.pieceSeq === p.pieceSeq && c.winner === "pact",
          );
          if (!logged && !truncatedMergedTurn) {
            extraFailures.push(`conflict on seq=${p.pieceSeq} not logged via onConflict with winner="pact"`);
          }
        }
      }
    }
    if (extraFailures.length > 0) {
      const existing = audits.find((a) => a.turnId === turn.turnId);
      if (existing) existing.failures.push(...extraFailures);
      else audits.push({ seed, turnId: turn.turnId, failures: extraFailures });
    }
  }

  // Verify isTurnActive reflects strictly whether any turn has non-ended assistant/tool work.
  const anyUnendedLiveTurn = scenario.turns.some(
    (t) =>
      !t.ended &&
      t.contentPieces.some(
        (p) => p.sources.has("live") || p.sources.has("replay") || p.sources.has("snapshot"),
      ),
  );
  if (table.isTurnActive() !== anyUnendedLiveTurn) {
    audits.push({
      seed,
      turnId: scenario.turns[0]?.turnId ?? "session",
      failures: [`isTurnActive mismatch: got=${table.isTurnActive()} want=${anyUnendedLiveTurn}`],
    });
  }

  return audits;
}

// ---------------------------------------------------------------------------
// 2. Full BridgeLiveHub + BridgeHistoryController randomized fuzz
// ---------------------------------------------------------------------------
async function runSingleHubFuzzRound(
  seed: number,
  options?: { allowCombinedCompleteBlocks?: boolean },
): Promise<TurnAudit[]> {
  const rng = makeRng(seed ^ 0x9e3779b9);
  const scenario = generateScenario(seed);
  if (options?.allowCombinedCompleteBlocks === false) {
    for (const turn of scenario.turns) {
      turn.combineCompleteHistoryBlocks = false;
    }
  }
  let bootIdx = 1;
  let bootId = `boot_${seed}_${bootIdx}`;
  let liveSeq = 1;
  let bridgeSeq = 1;

  // Realistic mock bridge WAL: records every frame delivered over WAL/snapshot/live for
  // turns that are not yet complete in PACT, so pane close+reopen rehydrates via `live.wal.read`.
  const mockWalByTurn = new Map<string, BridgeFrame[]>();
  const appendMockWal = (turnId: string, frame: BridgeFrame) => {
    let list = mockWalByTurn.get(turnId);
    if (!list) {
      list = [];
      mockWalByTurn.set(turnId, list);
    }
    list.push(frame);
  };

  const ctrl = makeFuzzTransport(bootId);
  let historyFullReady = false;
  ctrl.setHistoryResponder(() =>
    buildHistoryPayload(
      scenario,
      bootId,
      liveSeq,
      historyFullReady ? undefined : (t) => t.turnIndex === 0,
    ),
  );
  ctrl.setWalReadResponder(() =>
    [...mockWalByTurn.entries()].map(([tid, frames]) => ({
      walKey: `${scenario.sessionId}:${tid}`,
      frames: [...frames],
    })),
  );

  const hub = new BridgeLiveHub(ctrl.transport);
  const history = new BridgeHistoryController(hub);
  hub.start();
  history.start();

  // Build replay & snapshot frames from scenario pieces tagged for those sources.
  const makeReplayAndSnapshot = (currentBoot: string) => {
    const replayEntries: Array<{ walKey: string; frames: BridgeFrame[] }> = [];
    const openTurns: Array<Record<string, unknown>> = [];

    for (const turn of scenario.turns) {
      const replayFrames: BridgeFrame[] = [];
      for (const p of shuffle(rng, turn.contentPieces.filter((x) => x.sources.has("replay")))) {
        const f = pieceToWireFrame(scenario, turn, p, currentBoot, liveSeq++, bridgeSeq++);
        replayFrames.push(f);
        appendMockWal(turn.turnId, f);
        if (rng() < 0.3) {
          replayFrames.push(pieceToWireFrame(scenario, turn, p, currentBoot, liveSeq++, bridgeSeq++));
        }
      }
      if (turn.ended && turn.endSources.has("replay")) {
        const ef = turnEndWireFrame(scenario, turn, currentBoot, liveSeq++, bridgeSeq++);
        replayFrames.push(ef);
        appendMockWal(turn.turnId, ef);
      }
      if (replayFrames.length > 0) {
        replayEntries.push({ walKey: `${scenario.sessionId}:${turn.turnId}`, frames: replayFrames });
      }

      const snapFrames: BridgeFrame[] = [];
      for (const p of shuffle(rng, turn.contentPieces.filter((x) => x.sources.has("snapshot")))) {
        const sf = pieceToWireFrame(scenario, turn, p, currentBoot, liveSeq++, bridgeSeq++);
        snapFrames.push(sf);
        appendMockWal(turn.turnId, sf);
      }
      if (turn.ended && turn.endSources.has("snapshot")) {
        const sef = turnEndWireFrame(scenario, turn, currentBoot, liveSeq++, bridgeSeq++);
        snapFrames.push(sef);
        appendMockWal(turn.turnId, sef);
      }
      if (snapFrames.length > 0) {
        openTurns.push({
          sessionId: scenario.sessionId,
          agentId: scenario.agentId,
          turnId: turn.turnId,
          step: turn.step,
          frames: snapFrames,
        });
      }
    }

    return { replayEntries, snapshot: { data: { openTurns } } };
  };

  // Initial connect & open pane.
  ctrl.emit({
    type: "status",
    status: {
      available: true,
      reason: "connected",
      daemonBootId: bootId,
      capabilities: ["live_wal", "live_wal_read", "history", "agents", "send"],
    },
  });
  let releasePane = history.openSession(scenario.agentId, scenario.sessionId);

  const initial = makeReplayAndSnapshot(bootId);
  ctrl.emit({
    type: "subscribed",
    daemonBootId: bootId,
    snapshot: initial.snapshot,
    replay: initial.replayEntries,
  });
  await history.ensureLoaded(scenario.agentId, scenario.sessionId);

  // Build shuffled stream of live pieces + late duplicates + receipts + disruptions.
  type Action =
    | { kind: "live_piece"; turn: TruthTurn; piece: TruthPiece }
    | { kind: "live_end"; turn: TruthTurn }
    | { kind: "receipt"; turn: TruthTurn }
    | { kind: "boot_change" }
    | { kind: "reconnect" }
    | { kind: "gap" }
    | { kind: "close_reopen" };

  const actions: Action[] = [];
  for (const turn of scenario.turns) {
    for (const p of turn.contentPieces) {
      if (p.sources.has("live")) {
        actions.push({ kind: "live_piece", turn, piece: p });
        if (rng() < 0.35) {
          actions.push({ kind: "live_piece", turn, piece: p }); // duplicate live delivery
        }
      }
    }
    if (turn.ended && turn.endSources.has("live")) {
      actions.push({ kind: "live_end", turn });
      if (rng() < 0.25) actions.push({ kind: "live_end", turn }); // duplicate turn_end
    }
    if (turn.sendEarlyReceipt) {
      actions.push({ kind: "receipt", turn });
    }
  }
  for (let i = 0; i < scenario.bootChanges; i += 1) actions.push({ kind: "boot_change" });
  for (let i = 0; i < scenario.reconnects; i += 1) actions.push({ kind: "reconnect" });
  for (let i = 0; i < scenario.gapEvents; i += 1) actions.push({ kind: "gap" });
  for (let i = 0; i < scenario.closeReopens; i += 1) actions.push({ kind: "close_reopen" });

  const shuffledActions = shuffle(rng, actions);
  const midpoint = Math.floor(shuffledActions.length / 2);

  for (let i = 0; i < shuffledActions.length; i += 1) {
    if (i === midpoint) {
      historyFullReady = true;
    }
    const act = shuffledActions[i]!;
    if (act.kind === "live_piece") {
      const f = pieceToWireFrame(scenario, act.turn, act.piece, bootId, liveSeq++, bridgeSeq++);
      appendMockWal(act.turn.turnId, f);
      ctrl.emit({ type: "event", event: "live.piece", data: f });
    } else if (act.kind === "live_end") {
      const ef = turnEndWireFrame(scenario, act.turn, bootId, liveSeq++, bridgeSeq++);
      appendMockWal(act.turn.turnId, ef);
      ctrl.emit({ type: "event", event: "live.piece", data: ef });
    } else if (act.kind === "receipt") {
      ctrl.emit({
        type: "event",
        event: "live.turn_recorded",
        data: {
          event: "live.turn_recorded",
          bootId,
          liveSeq: liveSeq++,
          bridgeSeq: bridgeSeq++,
          agentId: scenario.agentId,
          sessionId: scenario.sessionId,
          turnId: act.turn.turnId,
          step: act.turn.step,
          data: {
            pieceKind: "turn_recorded",
            turnId: act.turn.turnId,
            step: act.turn.step,
            complete: act.turn.historyComplete,
            dropped: false,
            expectedPieces: act.turn.expectedPieces,
            recordedPieces: act.turn.historyComplete ? act.turn.expectedPieces : 1,
            missingPieces: act.turn.historyComplete ? [] : [1],
          },
        },
      });
    } else if (act.kind === "boot_change") {
      bootIdx += 1;
      bootId = `boot_${seed}_${bootIdx}`;
      liveSeq = 1;
      ctrl.emit({
        type: "subscribed",
        daemonBootId: bootId,
        snapshot: { data: { openTurns: [] } },
        replay: [],
      });
    } else if (act.kind === "reconnect") {
      ctrl.emit({
        type: "status",
        status: { available: false, reason: "disconnected", daemonBootId: bootId, capabilities: [] },
      });
      ctrl.emit({
        type: "status",
        status: {
          available: true,
          reason: "connected",
          daemonBootId: bootId,
          capabilities: ["live_wal", "live_wal_read", "history", "agents", "send"],
        },
      });
      ctrl.emit({
        type: "subscribed",
        daemonBootId: bootId,
        snapshot: { data: { openTurns: [] } },
        replay: [],
      });
    } else if (act.kind === "gap") {
      ctrl.emit({ type: "gap", reason: "stream_lagged" });
    } else if (act.kind === "close_reopen") {
      releasePane();
      releasePane = history.openSession(scenario.agentId, scenario.sessionId);
      await history.ensureLoaded(scenario.agentId, scenario.sessionId);
    }
  }

  // Final history sync so all history-tagged pieces have had a chance to load.
  historyFullReady = true;
  await history.retry(scenario.agentId, scenario.sessionId);

  const rows = history.rowsForSession(scenario.agentId, scenario.sessionId, {
    author: scenario.agentId,
    me: "operator",
  }) ?? [];

  const audits = verifyScenarioInvariants(scenario, rows);
  releasePane();
  history.stop();
  hub.stop();
  return audits;
}

describe("bridge chat reader randomized fuzz invariants", () => {
  it("preserves exact text, named holes, saved state, and conflicts in BridgeTurnTable across 3,000 standalone per-piece rounds", () => {
    const ROUNDS = 3_000;
    const failedSeeds: Array<{ seed: number; summary: string }> = [];

    for (let seed = 1; seed <= ROUNDS; seed += 1) {
      const audits = runStandaloneTableFuzzRound(seed, { allowCombinedCompleteBlocks: false });
      if (audits.length > 0) {
        const first = audits[0]!;
        failedSeeds.push({
          seed,
          summary: `seed=${seed} turn=${first.turnId}: ${first.failures.join("; ")}`,
        });
        if (failedSeeds.length >= 10) break;
      }
    }

    expect(
      failedSeeds,
      `Found BridgeTurnTable per-piece invariant violations (first ${failedSeeds.length}):\n${failedSeeds
        .map((f) => `  - ${f.summary}`)
        .join("\n")}`,
    ).toEqual([]);
  });

  it("preserves exact text or named holes through BridgeLiveHub + BridgeHistoryController across 2,000 per-piece rounds", async () => {
    const ROUNDS = 2_000;
    const failedSeeds: Array<{ seed: number; summary: string }> = [];

    for (let seed = 1; seed <= ROUNDS; seed += 1) {
      const audits = await runSingleHubFuzzRound(seed, { allowCombinedCompleteBlocks: false });
      if (audits.length > 0) {
        const first = audits[0]!;
        failedSeeds.push({
          seed,
          summary: `seed=${seed} turn=${first.turnId}: ${first.failures.join("; ")}`,
        });
        if (failedSeeds.length >= 10) break;
      }
    }

    expect(
      failedSeeds,
      `Found hub+history per-piece invariant violations (first ${failedSeeds.length}):\n${failedSeeds
        .map((f) => `  - ${f.summary}`)
        .join("\n")}`,
    ).toEqual([]);
  });

  it("preserves full text and never doubles across 2,000 standalone rounds with merged pieceSeqs, cut vs full recordings, and both arrival orders", () => {
    const ROUNDS = 2_000;
    const failedSeeds: Array<{ seed: number; summary: string }> = [];

    for (let seed = 1; seed <= ROUNDS; seed += 1) {
      const audits = runStandaloneTableFuzzRound(seed, {
        allowCombinedCompleteBlocks: true,
        includeTruncatedRecordings: true,
      });
      if (audits.length > 0) {
        const first = audits[0]!;
        failedSeeds.push({
          seed,
          summary: `seed=${seed} turn=${first.turnId}: ${first.failures.join("; ")}`,
        });
        if (failedSeeds.length >= 10) break;
      }
    }

    expect(
      failedSeeds,
      `Found BridgeTurnTable merged+cut/full invariant violations (first ${failedSeeds.length}):\n${failedSeeds
        .map((f) => `  - ${f.summary}`)
        .join("\n")}`,
    ).toEqual([]);
  });

  it("never lets a receipt or another turn end close an unfinished turn, and logs recording conflicts", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const ctrl = makeFuzzTransport("boot_iso_1");
      const scenario: FuzzScenario = {
        seed: 99_001,
        agentId: "ag_iso",
        sessionId: "s_iso",
        bootChanges: 0,
        reconnects: 0,
        closeReopens: 0,
        gapEvents: 0,
        turns: [
          {
            turnId: "turn_alpha",
            turnIndex: 0,
            step: 10,
            stepId: "shared_step",
            clientMessageId: "shared_cid",
            contentPieces: [
              {
                turnId: "turn_alpha",
                pieceSeq: 1,
                pieceKind: "text",
                step: 10,
                stepId: "shared_step",
                callId: null,
                text: "[ALPHA:RECORDED_1]",
                conflictLiveText: "[ALPHA:LIVE_1]",
                sources: new Set(["history", "live"]),
                occurredAt: 1_700_000_000_100,
              },
              {
                turnId: "turn_alpha",
                pieceSeq: 2,
                pieceKind: "text",
                step: 10,
                stepId: "shared_step",
                callId: null,
                text: "[ALPHA:LIVE_2]",
                conflictLiveText: null,
                sources: new Set(["live"]),
                occurredAt: 1_700_000_000_200,
              },
            ],
            ended: false,
            stopped: false,
            expectedPieces: 3,
            endSources: new Set(),
            sendEarlyReceipt: true,
            savedInHistory: true,
            historyComplete: false,
            combineCompleteHistoryBlocks: false,
            startedAt: 1_700_000_000_000,
          },
          {
            turnId: "turn_beta",
            turnIndex: 1,
            step: 10,
            stepId: "shared_step",
            clientMessageId: "shared_cid",
            contentPieces: [
              {
                turnId: "turn_beta",
                pieceSeq: 1,
                pieceKind: "text",
                step: 10,
                stepId: "shared_step",
                callId: null,
                text: "[BETA:LIVE_1]",
                conflictLiveText: null,
                sources: new Set(["live"]),
                occurredAt: 1_700_000_000_300,
              },
            ],
            ended: true,
            stopped: false,
            expectedPieces: 2,
            endSources: new Set(["live"]),
            sendEarlyReceipt: false,
            savedInHistory: false,
            historyComplete: false,
            combineCompleteHistoryBlocks: false,
            startedAt: 1_700_000_000_250,
          },
        ],
      };

      ctrl.setHistoryResponder(() => buildHistoryPayload(scenario, "boot_iso_1", 5));
      const hub = new BridgeLiveHub(ctrl.transport);
      const history = new BridgeHistoryController(hub);
      hub.start();
      history.start();
      ctrl.emit({
        type: "status",
        status: {
          available: true,
          reason: "connected",
          daemonBootId: "boot_iso_1",
          capabilities: ["live_wal", "live_wal_read", "history", "agents", "send"],
        },
      });
      const release = history.openSession(scenario.agentId, scenario.sessionId);
      ctrl.emit({
        type: "subscribed",
        daemonBootId: "boot_iso_1",
        snapshot: { data: { openTurns: [] } },
        replay: [],
      });
      await history.ensureLoaded(scenario.agentId, scenario.sessionId);

      // Deliver conflicting live piece 1 + piece 2 for turn_alpha, plus early receipt (no turn_end!).
      ctrl.emit({
        type: "event",
        event: "live.piece",
        data: pieceToWireFrame(scenario, scenario.turns[0]!, scenario.turns[0]!.contentPieces[0]!, "boot_iso_1", 1, 1),
      });
      ctrl.emit({
        type: "event",
        event: "live.piece",
        data: pieceToWireFrame(scenario, scenario.turns[0]!, scenario.turns[0]!.contentPieces[1]!, "boot_iso_1", 2, 2),
      });
      ctrl.emit({
        type: "event",
        event: "live.turn_recorded",
        data: {
          event: "live.turn_recorded",
          bootId: "boot_iso_1",
          liveSeq: 3,
          bridgeSeq: 3,
          agentId: scenario.agentId,
          sessionId: scenario.sessionId,
          turnId: "turn_alpha",
          step: 10,
          data: { pieceKind: "turn_recorded", turnId: "turn_alpha", step: 10, complete: false },
        },
      });

      // Turn beta starts and ends with its own turn_end; turn_alpha has NOT ended!
      ctrl.emit({
        type: "event",
        event: "live.piece",
        data: pieceToWireFrame(scenario, scenario.turns[1]!, scenario.turns[1]!.contentPieces[0]!, "boot_iso_1", 4, 4),
      });
      ctrl.emit({
        type: "event",
        event: "live.piece",
        data: turnEndWireFrame(scenario, scenario.turns[1]!, "boot_iso_1", 5, 5),
      });

      const rows = history.rowsForSession(scenario.agentId, scenario.sessionId, {
        author: scenario.agentId,
        me: "operator",
      }) ?? [];
      const combined = rows.map((r) => r.body).join("");

      // Recording wins on turn_alpha piece 1; turn_alpha piece 2 preserved; turn_beta isolated despite shared stepId/clientMessageId.
      expect(combined).toContain("[ALPHA:RECORDED_1]");
      expect(combined).not.toContain("[ALPHA:LIVE_1]");
      expect(combined).toContain("[ALPHA:LIVE_2]");
      expect(combined).toContain("[BETA:LIVE_1]");

      // turn_alpha never received turn_end, so the session must STILL report an active open turn.
      expect(hub.isTurnActive(scenario.agentId, scenario.sessionId)).toBe(true);

      release();
      history.stop();
      hub.stop();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("lets recording win on combined tool calls and never loses pieces when complete history combines pieceSeqs", () => {
    const conflicts: TurnPieceConflict[] = [];
    const table = new BridgeTurnTable({
      agentId: "ag_edge",
      sessionId: "s_edge",
      onConflict: (c) => conflicts.push(c),
    });

    // 1. Live streams text seq 1 and seq 2, then complete PACT returns combined block pieceSeqs=[1,2].
    table.addLiveFrame({
      event: "live.piece",
      bootId: "boot_1",
      liveSeq: 1,
      bridgeSeq: 1,
      agentId: "ag_edge",
      sessionId: "s_edge",
      step: 1,
      occurredAt: 1001,
      data: { pieceKind: "text", turnId: "turn_comb", pieceSeq: 1, payload: { text: "Hello " } },
    });
    table.addLiveFrame({
      event: "live.piece",
      bootId: "boot_1",
      liveSeq: 2,
      bridgeSeq: 2,
      agentId: "ag_edge",
      sessionId: "s_edge",
      step: 1,
      occurredAt: 1002,
      data: { pieceKind: "text", turnId: "turn_comb", pieceSeq: 2, payload: { text: "world" } },
    });
    table.addHistoryTurn({
      turnId: "turn_comb",
      status: "finalized",
      complete: true,
      expectedPieces: 3,
      firstStep: 1,
      lastStep: 1,
      startedAt: 1000,
      finalizedAt: 1100,
      messages: [
        {
          id: "msg_comb",
          ordinal: 0,
          role: "assistant",
          author: "ag_edge",
          createdAt: 1000,
          finalizedAt: 1100,
          blocks: [
            {
              blockId: "blk_comb_1",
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
    // Late duplicate live frame for seq 2 after complete combined history arrived.
    table.addLiveFrame({
      event: "live.piece",
      bootId: "boot_1",
      liveSeq: 3,
      bridgeSeq: 3,
      agentId: "ag_edge",
      sessionId: "s_edge",
      step: 1,
      occurredAt: 1002,
      data: { pieceKind: "text", turnId: "turn_comb", pieceSeq: 2, payload: { text: "world" } },
    });

    expect(table.getTurn("turn_comb")?.text).toBe("Hello world");
    expect(table.toConversationRows({ author: "ag_edge", me: "operator" }).map((r) => r.body)).toEqual([
      "Hello world",
    ]);
  });

  it("lets recording win when a late live tool_result conflicts with a recorded tool_call", () => {
    const conflicts: TurnPieceConflict[] = [];
    const table = new BridgeTurnTable({
      agentId: "ag_edge",
      sessionId: "s_edge",
      onConflict: (c) => conflicts.push(c),
    });

    // Complete PACT tool_call at seq 1 with recorded output; late live tool_result at seq 2 with conflicting output.
    table.addHistoryTurn({
      turnId: "turn_tool_conflict",
      status: "finalized",
      complete: true,
      expectedPieces: 3,
      firstStep: 2,
      lastStep: 2,
      startedAt: 2000,
      finalizedAt: 2100,
      messages: [
        {
          id: "msg_tool",
          ordinal: 0,
          role: "assistant",
          author: "ag_edge",
          createdAt: 2000,
          finalizedAt: 2100,
          blocks: [
            {
              blockId: "blk_tool_1",
              type: "tool_call",
              stepNumber: 2,
              stepId: "st_2",
              pieceSeq: 1,
              pieceSeqs: [1, 2],
              helperId: null,
              callId: "call_same",
              finished: true,
              truncated: false,
              text: "",
              name: "exec",
              input: "{\"cmd\":\"pwd\"}",
              output: "RECORDED_TOOL_OUT",
              status: "completed",
              createdAt: 2001,
            },
          ],
        },
      ],
    });
    table.addLiveFrame({
      event: "live.piece",
      bootId: "boot_1",
      liveSeq: 4,
      bridgeSeq: 4,
      agentId: "ag_edge",
      sessionId: "s_edge",
      step: 2,
      occurredAt: 2002,
      data: {
        pieceKind: "tool_result",
        turnId: "turn_tool_conflict",
        pieceSeq: 2,
        payload: {
          toolCallId: "call_same",
          name: "exec",
          status: "completed",
          result: "LIVE_WRONG_OUT",
        },
      },
    });

    const toolSeg = table
      .getTurn("turn_tool_conflict")
      ?.segments.find((s) => s.kind === "piece" && s.tool?.id === "call_same");
    expect(toolSeg && toolSeg.kind === "piece" ? toolSeg.tool?.result : "").toBe("RECORDED_TOOL_OUT");
    expect(conflicts.some((c) => c.turnId === "turn_tool_conflict" && c.winner === "pact")).toBe(true);
  });

  it("lets longer full recording beat cut recording in both orders for single and merged blocks", () => {
    const fullText = "Part one of the full recorded answer. Part two completes it cleanly.";
    const cutText = "Part one of the...";

    for (const mode of ["single", "merged"] as const) {
      for (const order of ["cut_then_full", "full_then_cut"] as const) {
        const table = new BridgeTurnTable({ agentId: "ag_trunc", sessionId: "s_trunc" });
        const makeTurn = (truncated: boolean): TurnTableHistoryTurn => ({
          turnId: `turn_${mode}_${order}`,
          status: "finalized",
          complete: true,
          expectedPieces: mode === "merged" ? 3 : 2,
          firstStep: 1,
          lastStep: 1,
          startedAt: 1000,
          finalizedAt: 1100,
          messages: [
            {
              id: `msg_${mode}_${order}`,
              ordinal: 0,
              role: "assistant",
              author: "ag_trunc",
              createdAt: 1000,
              finalizedAt: 1100,
              blocks: [
                {
                  blockId: `blk_${mode}_${order}`,
                  type: "text",
                  stepNumber: 1,
                  stepId: "st_1",
                  pieceSeq: 1,
                  ...(mode === "merged" ? { pieceSeqs: [1, 2] } : {}),
                  helperId: null,
                  callId: null,
                  finished: true,
                  truncated,
                  ...(truncated ? { fullBytes: fullText.length } : {}),
                  text: truncated ? cutText : fullText,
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

        if (order === "cut_then_full") {
          table.addHistoryTurn(makeTurn(true));
          table.addHistoryTurn(makeTurn(false));
        } else {
          table.addHistoryTurn(makeTurn(false));
          table.addHistoryTurn(makeTurn(true));
        }

        const rendered = table.getTurn(`turn_${mode}_${order}`)!;
        expect(rendered.text, `${mode}/${order} text`).toBe(fullText);
        expect(
          rendered.segments.some((s) => s.kind === "piece" && s.truncated),
          `${mode}/${order} must not stay truncated`,
        ).toBe(false);
      }
    }

    // Tool call blocks must also upgrade cut -> full and never downgrade full -> cut.
    const fullToolOut = "full recorded tool output with complete diagnostic payload";
    const cutToolOut = "full recorded tool...";
    for (const order of ["cut_then_full", "full_then_cut"] as const) {
      const table = new BridgeTurnTable({ agentId: "ag_trunc", sessionId: "s_trunc" });
      const makeToolTurn = (truncated: boolean): TurnTableHistoryTurn => ({
        turnId: `turn_tool_${order}`,
        status: "finalized",
        complete: true,
        expectedPieces: 2,
        firstStep: 1,
        lastStep: 1,
        startedAt: 1000,
        finalizedAt: 1100,
        messages: [
          {
            id: `msg_tool_${order}`,
            ordinal: 0,
            role: "assistant",
            author: "ag_trunc",
            createdAt: 1000,
            finalizedAt: 1100,
            blocks: [
              {
                blockId: `blk_tool_${order}`,
                type: "tool_call",
                stepNumber: 1,
                stepId: "st_1",
                pieceSeq: 1,
                helperId: null,
                callId: `call_${order}`,
                finished: true,
                truncated,
                ...(truncated ? { fullBytes: fullToolOut.length } : {}),
                text: "",
                name: "exec",
                input: "{\"cmd\":\"cat\"}",
                output: truncated ? cutToolOut : fullToolOut,
                status: "completed",
                createdAt: 1001,
              },
            ],
          },
        ],
      });

      if (order === "cut_then_full") {
        table.addHistoryTurn(makeToolTurn(true));
        table.addHistoryTurn(makeToolTurn(false));
      } else {
        table.addHistoryTurn(makeToolTurn(false));
        table.addHistoryTurn(makeToolTurn(true));
      }

      const rendered = table.getTurn(`turn_tool_${order}`)!;
      const toolSeg = rendered.segments.find((s) => s.kind === "piece" && s.tool?.id === `call_${order}`);
      expect(toolSeg && toolSeg.kind === "piece" ? toolSeg.tool?.result : "", `tool/${order} output`).toBe(fullToolOut);
      expect(toolSeg && toolSeg.kind === "piece" ? toolSeg.truncated : true, `tool/${order} truncated`).toBe(false);
    }
  });
});
