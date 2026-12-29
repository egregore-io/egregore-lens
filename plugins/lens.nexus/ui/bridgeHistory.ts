// Local bridge chat history reader & open-session controller.
// Subscribes to live pieces FIRST, reads `core.query "session.history"` only
// for open chats, joins saved blocks with live pieces strictly by identity
// `(agentId, sessionId, helperId, stepId)` and tool `callId`, pages with the
// opaque `before` cursor, fetches truncated blocks via `session.history.block`,
// drops stale answers if the chat changed meanwhile, and retains zero frames
// or turns for closed chats.

import type { NexusConversationRow } from "./chatContract";
import type { NexusCompactionEpisode, NexusCompactionTrigger } from "./sessionStreamStore";
import { sayStopped, saysStopped } from "./refusal";
import {
  BRIDGE_TURN_TABLE_DEFAULT_LIMIT,
  BRIDGE_TURN_TABLE_LARGE_LIMIT,
  helperIdOf,
  type SavedTurnsWatermark,
} from "./bridgeTurnTable";
import {
  BridgeLiveHub,
  bridgeStableRowKey,
  extractToolResult,
  isStoppedToolOutput,
  joinHistoryWithBridgeRows,
  mergeToolStatus,
  normalizeBridgeFrame,
  normalizeToolStatus,
  stringifyToolData,
  type BridgeFrame,
  type BridgeLiveHubEvent,
} from "./bridgeChatReader";

export const DEFAULT_BRIDGE_HISTORY_LIMIT = 20;

export type BridgeHistoryBlock = Readonly<{
  blockId: string;
  type: "text" | "thinking" | "tool_call" | "plan" | "turn_error" | "compaction" | string;
  stepNumber: number | null;
  stepId: string | null;
  pieceSeq?: number | null;
  pieceSeqs?: readonly number[];
  pieceParts?: readonly Readonly<{ pieceSeq: number; text: string }>[];
  helperId: string | null;
  callId: string | null;
  finished: boolean;
  truncated: boolean;
  fullBytes?: number;
  text: string;
  name: string | null;
  input: string;
  output: string;
  status: string | null;
  compaction?: NexusCompactionEpisode | null;
  turnOrigin?: string | null;
  isMeta?: boolean;
  wakeupSource?: string | null;
  createdAt: number;
}>;

export type BridgeHistoryMessage = Readonly<{
  id: string;
  ordinal: number;
  role: "user" | "assistant";
  author: string | null;
  clientMessageId: string | null;
  createdAt: number;
  finalizedAt: number | null;
  blocks: readonly BridgeHistoryBlock[];
}>;

export type BridgeHistoryTurn = Readonly<{
  turnId: string;
  status: string;
  complete?: boolean;
  expectedPieces?: number | null;
  firstStep: number | null;
  lastStep: number | null;
  startedAt: number;
  finalizedAt: number | null;
  messages: readonly BridgeHistoryMessage[];
}>;

export type BridgeOpenTurn = Readonly<{
  turnId: string | null;
  startedAt: number;
  ended: boolean;
  frames: readonly BridgeFrame[];
}>;

export type BridgeHistoryRecordingSource = "pact" | "sqlite";

export type BridgeSessionHistoryResponse = Readonly<{
  sessionId: string;
  agentId: string | null;
  recordingSource: BridgeHistoryRecordingSource | null;
  livePosition: Readonly<{ bootId: string; liveSeq: number }>;
  contiguousFinishedStep: number | null;
  turns: readonly BridgeHistoryTurn[];
  openTurn: BridgeOpenTurn | null;
  hasMore: boolean;
  nextBefore: string | null;
}>;

export type BridgeHistorySessionStatus = "idle" | "loading" | "ready" | "error";

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function asNullableString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function asNullableNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function parseCompactionEpisode(
  obj: Record<string, unknown>,
  blockId: string,
  finished: boolean,
  createdAt: number,
): NexusCompactionEpisode {
  const raw = asRecord(obj.compaction) ?? obj;
  const rawTrigger = asNullableString(raw.trigger ?? obj.trigger)?.toLowerCase();
  const trigger: NexusCompactionTrigger | null =
    rawTrigger === "auto" || rawTrigger === "manual" ? rawTrigger : null;
  const rawPhase = asNullableString(raw.phase ?? obj.phase)?.toLowerCase();
  const phase: "started" | "ended" =
    rawPhase === "started" ? "started" : rawPhase === "ended" || finished ? "ended" : "started";
  const operationId =
    asNullableString(raw.operationId ?? raw.operation_id ?? obj.operationId ?? obj.operation_id) ??
    blockId;
  const source = asNullableString(raw.source ?? obj.source);
  const vendorVersion = asNullableString(
    raw.vendorVersion ?? raw.vendor_version ?? obj.vendorVersion ?? obj.vendor_version,
  );
  const clientMessageId = asNullableString(
    raw.clientMessageId ?? raw.client_message_id ?? obj.clientMessageId ?? obj.client_message_id,
  );
  const startedAt =
    asNullableNumber(raw.startedAt ?? raw.started_at ?? obj.startedAt ?? obj.started_at) ??
    (createdAt > 0 ? createdAt : null);
  const endedAt = asNullableNumber(raw.endedAt ?? raw.ended_at ?? obj.endedAt ?? obj.ended_at);
  const durationMs = asNullableNumber(
    raw.durationMs ?? raw.duration_ms ?? obj.durationMs ?? obj.duration_ms,
  );
  return {
    operationId,
    phase,
    ...(source !== null ? { source } : {}),
    ...(trigger !== null ? { trigger } : {}),
    ...(vendorVersion !== null ? { vendorVersion } : {}),
    ...(clientMessageId !== null ? { clientMessageId } : {}),
    ...(startedAt !== null ? { startedAt } : {}),
    ...(endedAt !== null ? { endedAt } : {}),
    ...(durationMs !== null ? { durationMs } : {}),
  };
}

export function parseBridgeHistoryBlock(raw: unknown): BridgeHistoryBlock | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const blockId = asString(obj.blockId).trim();
  const type = asString(obj.type).trim() || "text";
  if (!blockId) return null;

  const callId = asNullableString(obj.callId ?? obj.toolCallId ?? obj.tool_call_id);
  const name = asNullableString(obj.name ?? obj.tool ?? obj.toolName ?? obj.title);
  const input = stringifyToolData(obj.input ?? obj.args ?? obj.rawInput ?? obj.arguments);
  const output = type === "tool_call" ? extractToolResult(obj) : "";
  const text =
    type === "tool_call"
      ? ""
      : asString(obj.text) || asString(obj.content) || asString(obj.message) || asString(obj.summary);
  const fullBytes = asNullableNumber(obj.fullBytes);
  const status = asNullableString(obj.status);
  const turnOrigin = asNullableString(obj.turnOrigin ?? obj.turn_origin);
  const isMeta = obj.isMeta === true || obj.is_meta === true;
  const wakeupSource = asNullableString(obj.wakeupSource ?? obj.wakeup_source);
  const rawPieceSeq = asNullableNumber(obj.pieceSeq ?? obj.piece_seq);
  const pieceSeq = rawPieceSeq !== null && rawPieceSeq >= 1 ? Math.floor(rawPieceSeq) : null;
  const rawPieceSeqs = obj.pieceSeqs ?? obj.piece_seqs;
  const pieceSeqs = Array.isArray(rawPieceSeqs)
    ? rawPieceSeqs
        .map(asNullableNumber)
        .filter((n): n is number => n !== null && n >= 1)
        .map((n) => Math.floor(n))
    : undefined;
  const rawPieceParts = obj.pieceParts ?? obj.piece_parts;
  const pieceParts = Array.isArray(rawPieceParts)
    ? rawPieceParts
        .map((item) => {
          const r = asRecord(item);
          if (!r) return null;
          const seq = asNullableNumber(r.pieceSeq ?? r.piece_seq);
          if (seq === null || seq < 1) return null;
          return { pieceSeq: Math.floor(seq), text: asString(r.text) };
        })
        .filter((p): p is { pieceSeq: number; text: string } => p !== null)
    : undefined;

  const createdAt = asNumber(obj.createdAt, 0);
  const finished = obj.finished === true;
  const compaction =
    type === "compaction" ? parseCompactionEpisode(obj, blockId, finished, createdAt) : undefined;

  return {
    blockId,
    type,
    stepNumber: asNullableNumber(obj.stepNumber),
    stepId: asNullableString(obj.stepId),
    ...(pieceSeq !== null ? { pieceSeq } : {}),
    ...(pieceSeqs && pieceSeqs.length > 0 ? { pieceSeqs } : {}),
    ...(pieceParts && pieceParts.length > 0 ? { pieceParts } : {}),
    helperId: helperIdOf(obj),
    callId,
    finished,
    truncated: obj.truncated === true,
    ...(fullBytes !== null ? { fullBytes } : {}),
    text,
    name,
    input,
    output,
    status,
    ...(compaction ? { compaction } : {}),
    ...(turnOrigin ? { turnOrigin } : {}),
    ...(isMeta ? { isMeta: true } : {}),
    ...(wakeupSource ? { wakeupSource } : {}),
    createdAt,
  };
}

function parseHistoryMessage(raw: unknown): BridgeHistoryMessage | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const id = asString(obj.id).trim();
  if (!id) return null;
  const role = obj.role === "user" ? "user" : "assistant";
  const blocksRaw = Array.isArray(obj.blocks) ? obj.blocks : [];
  const blocks: BridgeHistoryBlock[] = [];
  for (const item of blocksRaw) {
    const parsed = parseBridgeHistoryBlock(item);
    if (parsed) blocks.push(parsed);
  }
  return {
    id,
    ordinal: asNumber(obj.ordinal, 0),
    role,
    author: asNullableString(obj.author),
    clientMessageId: asNullableString(obj.clientMessageId),
    createdAt: asNumber(obj.createdAt, 0),
    finalizedAt: asNullableNumber(obj.finalizedAt),
    blocks,
  };
}

function parseHistoryTurn(raw: unknown): BridgeHistoryTurn | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const turnId = asString(obj.turnId).trim();
  if (!turnId) return null;
  const messagesRaw = Array.isArray(obj.messages) ? obj.messages : [];
  const messages: BridgeHistoryMessage[] = [];
  for (const item of messagesRaw) {
    const parsed = parseHistoryMessage(item);
    if (parsed) messages.push(parsed);
  }
  const complete = typeof obj.complete === "boolean" ? obj.complete : undefined;
  const rawExpectedPieces = asNullableNumber(obj.expectedPieces ?? obj.expected_pieces);
  const expectedPieces =
    rawExpectedPieces !== null && rawExpectedPieces >= 1 ? Math.floor(rawExpectedPieces) : null;
  return {
    turnId,
    status: asString(obj.status).trim() || "finalized",
    ...(complete !== undefined ? { complete } : {}),
    ...(expectedPieces !== null ? { expectedPieces } : {}),
    firstStep: asNullableNumber(obj.firstStep),
    lastStep: asNullableNumber(obj.lastStep),
    startedAt: asNumber(obj.startedAt, 0),
    finalizedAt: asNullableNumber(obj.finalizedAt),
    messages,
  };
}

function parseOpenTurn(raw: unknown): BridgeOpenTurn | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const framesRaw = Array.isArray(obj.frames) ? obj.frames : [];
  const frames = framesRaw.filter((f): f is BridgeFrame => asRecord(f) !== null);
  return {
    turnId: asNullableString(obj.turnId),
    startedAt: asNumber(obj.startedAt, 0),
    ended: obj.ended === true,
    frames,
  };
}

export function parseBridgeSessionHistory(raw: unknown): BridgeSessionHistoryResponse | null {
  const obj = asRecord(raw);
  if (!obj || !Array.isArray(obj.turns)) return null;
  const sessionId = asString(obj.sessionId).trim();
  if (!sessionId) return null;
  const rawRecordingSource = asNullableString(obj.recordingSource ?? obj.recording_source)?.toLowerCase() ?? null;
  const recordingSource: BridgeHistoryRecordingSource | null =
    rawRecordingSource === "pact"
      ? "pact"
      : rawRecordingSource === "sqlite"
        ? "sqlite"
        : null;
  const livePos = asRecord(obj.livePosition);
  const bootId = asString(livePos?.bootId).trim();
  const liveSeq = Math.max(0, asNumber(livePos?.liveSeq, 0));
  const turns: BridgeHistoryTurn[] = [];
  for (const item of obj.turns) {
    const parsed = parseHistoryTurn(item);
    if (parsed) turns.push(parsed);
  }
  return {
    sessionId,
    agentId: asNullableString(obj.agentId),
    recordingSource,
    livePosition: { bootId, liveSeq },
    contiguousFinishedStep: asNullableNumber(obj.contiguousFinishedStep),
    turns,
    openTurn: parseOpenTurn(obj.openTurn),
    hasMore: obj.hasMore === true,
    nextBefore: asNullableString(obj.nextBefore),
  };
}

/**
 * Convert newest-first `session.history` turns into chronological conversation
 * rows. Old blocks without a step number keep their exact `(turn, ordinal)`
 * order, and every row uses `bridgeStableRowKey` so live rows becoming saved
 * blocks keep the exact same key (zero scroll jump).
 */
export function bridgeHistoryTurnsToRows(
  turnsNewestFirst: readonly BridgeHistoryTurn[],
  options: {
    agentId: string;
    sessionId: string;
    author: string;
    me: string;
  },
): NexusConversationRow[] {
  const seenTurnIds = new Set<string>();
  const orderedTurns: BridgeHistoryTurn[] = [];
  for (let i = turnsNewestFirst.length - 1; i >= 0; i -= 1) {
    const turn = turnsNewestFirst[i]!;
    if (seenTurnIds.has(turn.turnId)) continue;
    seenTurnIds.add(turn.turnId);
    orderedTurns.push(turn);
  }

  const isStoppedMarkerRow = (row: NexusConversationRow) =>
    row.systemLine === true && !row.tool && row.body === sayStopped(false);

  const rows: NexusConversationRow[] = [];
  const crossTurnToolRowsByCallId = new Map<string, NexusConversationRow | null>();
  for (const turn of orderedTurns) {
    const messages = [...turn.messages].sort((a, b) => a.ordinal - b.ordinal);
    const stepPartCounts = new Map<string, number>();
    const toolRowsByCallId = new Map<string, NexusConversationRow>();
    const turnLocalNamedCallIds = new Set<string>();
    for (const msg of messages) {
      for (const blk of msg.blocks) {
        if (blk.helperId || blk.type !== "tool_call" || !blk.callId) continue;
        const isNameless = (!blk.name || blk.name === "tool") && blk.input.trim().length === 0;
        if (!isNameless) turnLocalNamedCallIds.add(blk.callId);
      }
    }
    let maxTurnStep: number | null = turn.lastStep;
    const normalizedTurnStatus = turn.status.trim().toLowerCase();
    const isStoppedTurn =
      normalizedTurnStatus === "interrupted" ||
      normalizedTurnStatus === "cancelled" ||
      normalizedTurnStatus === "canceled" ||
      normalizedTurnStatus === "aborted" ||
      normalizedTurnStatus === "stopped";
    const turnHasStoppedBlock = messages.some((message) =>
      message.blocks.some(
        (block) => !block.helperId && block.type === "turn_error" && saysStopped(block.text),
      ),
    );
    const turnIsStopped = isStoppedTurn || turnHasStoppedBlock;
    let hasStoppedRow = false;
    for (const message of messages) {
      const isUser = message.role === "user";
      const msgAuthor = isUser ? (message.author ?? options.me) : (message.author ?? options.author);
      for (const block of message.blocks) {
        // Helper sub-streams belong to helper views, not the main chat timeline.
        if (block.helperId) continue;

        if (block.stepNumber !== null) {
          maxTurnStep = maxTurnStep === null ? block.stepNumber : Math.max(maxTurnStep, block.stepNumber);
        }

        const isTool = block.type === "tool_call";
        const isThinking = block.type === "thinking";
        const isCompaction = block.type === "compaction";
        const isError = block.type === "turn_error";
        if (!isTool && !isError && !isCompaction && !block.truncated && block.text.trim().length === 0) {
          continue;
        }
        const isStoppedError = isError && saysStopped(block.text);
        if (isStoppedError) {
          if (hasStoppedRow) continue;
          hasStoppedRow = true;
          const prev = rows.at(-1);
          if (prev && isStoppedMarkerRow(prev)) continue;
        }
        const channel: NexusConversationRow["channel"] = isThinking
          ? "reasoning"
          : isCompaction
            ? "compaction"
            : null;
        const callId = isTool ? (block.callId ?? block.blockId) : null;
        const rawToolStatus = isTool
          ? normalizeToolStatus(
              { status: block.status ?? (block.finished ? "completed" : "running") },
              block.output.length > 0,
              block.finished,
            )
          : null;
        const toolWasStopped =
          isTool &&
          (rawToolStatus === "stopped" ||
            isStoppedToolOutput(block.output, turnIsStopped) ||
            (turnIsStopped &&
              (rawToolStatus === "running" ||
                (rawToolStatus === "error" && block.output.trim().length === 0))));
        const toolStatus = toolWasStopped ? "stopped" : rawToolStatus;
        const toolOutput =
          toolWasStopped && isStoppedToolOutput(block.output, true) ? "" : block.output;

        if (isTool && callId) {
          const isNamelessPatch =
            Boolean(block.callId) &&
            (!block.name || block.name === "tool") &&
            block.input.trim().length === 0;
          let existingToolRow = toolRowsByCallId.get(callId);
          if (!existingToolRow && isNamelessPatch && !turnLocalNamedCallIds.has(callId)) {
            const candidate = crossTurnToolRowsByCallId.get(callId) ?? undefined;
            const conflictingStepId =
              candidate &&
              candidate.bridgeStepId &&
              block.stepId &&
              candidate.bridgeStepId !== block.stepId;
            const conflictingStepNumber =
              candidate &&
              candidate.order?.kind === "step" &&
              block.stepNumber !== null &&
              candidate.order.step !== block.stepNumber;
            if (candidate && !conflictingStepId && !conflictingStepNumber) {
              existingToolRow = candidate;
            }
          }
          if (existingToolRow?.tool) {
            const incomingName = block.name && block.name !== "tool" ? block.name : null;
            const mergedName =
              existingToolRow.tool.name !== "tool"
                ? existingToolRow.tool.name
                : (incomingName ?? existingToolRow.tool.name);
            const mergedArgs = existingToolRow.tool.args || block.input;
            let mergedStatus = mergeToolStatus(
              existingToolRow.tool.status,
              toolStatus ?? "done",
            );
            const rawCombinedResult = toolOutput || existingToolRow.tool.result;
            if (
              turnIsStopped &&
              (mergedStatus === "running" ||
                isStoppedToolOutput(rawCombinedResult, true) ||
                (mergedStatus === "error" && rawCombinedResult.trim().length === 0))
            ) {
              mergedStatus = "stopped";
            }
            const mergedResult =
              mergedStatus === "stopped" && isStoppedToolOutput(rawCombinedResult, true)
                ? ""
                : rawCombinedResult;
            existingToolRow.tool = {
              ...existingToolRow.tool,
              name: mergedName,
              args: mergedArgs,
              status: mergedStatus,
              result: mergedResult,
            };
            if (block.finished) existingToolRow.bridgeFinished = true;
            continue;
          }
        }

        let partIndex = 0;
        if (!isTool && (block.stepId || block.stepNumber !== null)) {
          const partBucket = `${block.stepId ?? `n:${block.stepNumber}`}\0${channel ?? ""}`;
          partIndex = stepPartCounts.get(partBucket) ?? 0;
          stepPartCounts.set(partBucket, partIndex + 1);
        }

        const key = bridgeStableRowKey({
          helperId: block.helperId,
          turnId: turn.turnId,
          stepId: block.stepId,
          partIndex,
          callId,
          messageId: isUser && !block.stepId ? message.id : null,
          blockId: block.blockId,
          step: block.stepNumber,
          channel,
        });

        const rowOrder =
          block.stepNumber !== null
            ? { kind: "step" as const, step: block.stepNumber }
            : isError && maxTurnStep !== null
              ? { kind: "step" as const, step: maxTurnStep, liveSeq: Number.MAX_SAFE_INTEGER }
              : undefined;

        const turnComplete = turn.complete;
        const blockPieceSeq = block.pieceSeq ?? null;
        const builtRow: NexusConversationRow = {
          key,
          rowSource: "pact",
          ...(rowOrder ? { order: rowOrder } : {}),
          channel,
          author: msgAuthor,
          authorKind: isUser ? "human" : "agent",
          sessionId: options.sessionId,
          bridgeAgentId: options.agentId,
          bridgeHelperId: block.helperId,
          bridgeTurnId: turn.turnId,
          bridgePieceSeq: blockPieceSeq,
          ...(!isTool && !isUser && !isError && blockPieceSeq !== null && block.text.length > 0
            ? { bridgePieceParts: [{ pieceSeq: blockPieceSeq, text: block.text }] }
            : {}),
          ...(turn.expectedPieces ? { bridgeExpectedPieces: turn.expectedPieces } : {}),
          ...(turnComplete !== undefined ? { bridgeTurnComplete: turnComplete } : {}),
          ...(turnComplete === false && !isUser ? { bridgeUnsaved: true } : {}),
          bridgeStepId: block.stepId,
          bridgePartIndex: partIndex,
          bridgeFinished: turnComplete === false ? false : block.finished,
          bridgeBlockId: block.blockId,
          bridgeTruncated: block.truncated,
          bridgeFullBytes: block.fullBytes ?? null,
          mine: isUser,
          when: block.createdAt > 0 ? block.createdAt : (message.createdAt || turn.startedAt),
          body: isStoppedError ? sayStopped(false) : block.text,
          markdownSettled: turnComplete === false ? false : block.finished,
          ...(isStoppedError ? { systemLine: true } : {}),
          ...(isUser ? { messageId: message.id } : {}),
          ...(message.clientMessageId ? { clientMessageId: message.clientMessageId } : {}),
          ...(block.compaction ? { compaction: block.compaction } : {}),
          ...(block.turnOrigin ? { turnOrigin: block.turnOrigin } : {}),
          ...(block.isMeta === true ? { isMeta: true } : {}),
          ...(block.wakeupSource ? { wakeupSource: block.wakeupSource } : {}),
          ...(isError ? { turnFailed: true } : {}),
          ...(isTool && callId
            ? {
                tool: {
                  id: callId,
                  name: block.name ?? "tool",
                  status: toolStatus ?? "done",
                  args: block.input,
                  result: toolOutput,
                },
              }
            : {}),
        };
        rows.push(builtRow);
        if (isTool && callId) {
          toolRowsByCallId.set(callId, builtRow);
          if (block.callId) {
            crossTurnToolRowsByCallId.set(
              block.callId,
              crossTurnToolRowsByCallId.has(block.callId) ? null : builtRow,
            );
          }
        }
      }
    }
    const prevRow = rows.at(-1);
    if (isStoppedTurn && !hasStoppedRow && !(prevRow && isStoppedMarkerRow(prevRow))) {
      rows.push({
        key: `bridge:turn-stopped:${turn.turnId}`,
        rowSource: "pact",
        ...(maxTurnStep !== null
          ? { order: { kind: "step" as const, step: maxTurnStep, liveSeq: Number.MAX_SAFE_INTEGER } }
          : {}),
        channel: null,
        author: options.author,
        authorKind: "agent",
        sessionId: options.sessionId,
        bridgeAgentId: options.agentId,
        bridgeHelperId: null,
        bridgeStepId: null,
        bridgePartIndex: 0,
        bridgeFinished: true,
        bridgeBlockId: `turn-stopped:${turn.turnId}`,
        bridgeTruncated: false,
        bridgeFullBytes: null,
        mine: false,
        when: turn.finalizedAt ?? turn.startedAt,
        body: sayStopped(false),
        markdownSettled: true,
        systemLine: true,
        turnFailed: true,
      });
    }
  }
  return rows;
}

type ParsedWalError = {
  walKey: string;
  sessionId: string | null;
  path: string;
  reason: string;
  message: string;
  corruptedLines: number;
};

function parseWalErrors(raw: unknown): ParsedWalError[] {
  if (!Array.isArray(raw)) return [];
  const out: ParsedWalError[] = [];
  for (const item of raw) {
    const obj = asRecord(item);
    if (!obj) continue;
    const walKey = asString(obj.walKey).trim();
    const sessionId =
      typeof obj.sessionId === "string" && obj.sessionId.trim() ? obj.sessionId.trim() : null;
    const path = asString(obj.path).trim();
    const reason = asString(obj.reason).trim();
    const message = asString(obj.message).trim();
    const corruptedLines =
      typeof obj.corruptedLines === "number" && Number.isFinite(obj.corruptedLines)
        ? Math.max(0, Math.floor(obj.corruptedLines))
        : 0;
    if (!walKey && !path && !reason && !message && corruptedLines === 0) continue;
    out.push({ walKey, sessionId, path, reason, message, corruptedLines });
  }
  return out;
}

function walErrorMatchesSession(err: ParsedWalError, sessionId: string): boolean {
  if (err.sessionId) return err.sessionId === sessionId;
  if (err.walKey) {
    const sep = err.walKey.indexOf(":");
    if (sep > 0) {
      const prefix = err.walKey.slice(0, sep);
      if (prefix.startsWith("s_")) return prefix === sessionId;
    }
  }
  // Unscoped startup read error (file could not be read to discover its sessionId): surface to open sessions.
  return true;
}

function formatWalErrorsNotice(
  errors: readonly ParsedWalError[],
  sessionId: string,
  extraCorruptedLines = 0,
): string | null {
  const relevant = errors.filter((e) => walErrorMatchesSession(e, sessionId));
  if (relevant.length === 0 && extraCorruptedLines <= 0) return null;
  const parts: string[] = [];
  for (const err of relevant) {
    if (err.reason === "disk_full") {
      return "Disk is full — live chat could not be saved locally until space is freed.";
    }
    const detail = err.message || err.reason || "unreadable local log";
    if (!parts.includes(detail)) parts.push(detail);
  }
  const totalCorrupted =
    extraCorruptedLines + relevant.reduce((sum, e) => sum + e.corruptedLines, 0);
  if (totalCorrupted > 0) {
    parts.push(
      `${totalCorrupted} unreadable log ${totalCorrupted === 1 ? "line" : "lines"} skipped`,
    );
  }
  const detailText = parts.join("; ");
  return detailText
    ? `Some unsaved live messages could not be read from disk (${detailText}).`
    : "Some unsaved live messages could not be read from disk.";
}

const NON_PACT_HISTORY_ERROR = "Nexus is not serving saved PACT history for this chat.";

const IN_PROGRESS_TURN_STATUSES = new Set(["running", "in_progress", "active", "open", "pending"]);

function isSavedFinalizedHistoryTurn(turn: BridgeHistoryTurn): boolean {
  if (turn.complete === false) return false;
  if (turn.complete === true) return true;
  let hasUnfinishedBlock = false;
  for (const msg of turn.messages) {
    for (const blk of msg.blocks) {
      if (blk.helperId) continue;
      if (!blk.finished) {
        hasUnfinishedBlock = true;
        break;
      }
    }
    if (hasUnfinishedBlock) break;
  }
  if (hasUnfinishedBlock) return false;
  if (turn.finalizedAt !== null) return true;
  const status = turn.status.trim().toLowerCase();
  return status.length > 0 && !IN_PROGRESS_TURN_STATUSES.has(status);
}

function collectActiveOpenTurnIds(openTurn: BridgeOpenTurn | null | undefined): Set<string> {
  const ids = new Set<string>();
  if (!openTurn || openTurn.ended) return ids;
  if (openTurn.turnId) ids.add(openTurn.turnId);
  for (const frame of openTurn.frames) {
    const outer = asRecord(frame);
    if (!outer) continue;
    const inner = asRecord(outer.data) ?? outer;
    const payload = asRecord(inner.payload) ?? inner;
    const tid = asNullableString(inner.turnId ?? outer.turnId ?? payload.turnId);
    if (tid) ids.add(tid);
  }
  return ids;
}

function buildSavedTurnsWatermark(
  turns: readonly BridgeHistoryTurn[],
  hasMore: boolean,
  protectedOpenTurnIds?: ReadonlySet<string>,
): SavedTurnsWatermark {
  const completeTurnIds = new Set<string>();
  const savedTurnIds = new Set<string>();
  const savedClientMessageIds = new Set<string>();
  const savedStepIds = new Set<string>();
  let oldestSavedAt = 0;
  let newestSavedAt = 0;
  let newestSavedStartedAt = 0;

  for (const turn of turns) {
    if (!isSavedFinalizedHistoryTurn(turn)) continue;
    savedTurnIds.add(turn.turnId);
    if (turn.complete === true) completeTurnIds.add(turn.turnId);

    let turnMaxTs = Math.max(turn.finalizedAt ?? 0, turn.startedAt);
    let turnMinStartTs = turn.startedAt > 0 ? turn.startedAt : 0;

    for (const msg of turn.messages) {
      if (msg.clientMessageId) savedClientMessageIds.add(msg.clientMessageId);
      if (msg.finalizedAt !== null && msg.finalizedAt > turnMaxTs) turnMaxTs = msg.finalizedAt;
      if (msg.createdAt > turnMaxTs) turnMaxTs = msg.createdAt;
      if (msg.createdAt > 0 && (turnMinStartTs === 0 || msg.createdAt < turnMinStartTs)) {
        turnMinStartTs = msg.createdAt;
      }
      for (const blk of msg.blocks) {
        if (blk.helperId) continue;
        if (blk.finished && blk.stepId) savedStepIds.add(blk.stepId);
        if (blk.createdAt > turnMaxTs) turnMaxTs = blk.createdAt;
      }
    }

    if (turnMinStartTs > 0 && (oldestSavedAt === 0 || turnMinStartTs < oldestSavedAt)) {
      oldestSavedAt = turnMinStartTs;
    }
    if (turnMaxTs > newestSavedAt) newestSavedAt = turnMaxTs;
    if (turnMinStartTs > newestSavedStartedAt) newestSavedStartedAt = turnMinStartTs;
  }

  return {
    completeTurnIds,
    savedTurnIds,
    savedClientMessageIds,
    savedStepIds,
    hasMore,
    oldestSavedAt,
    newestSavedAt,
    newestSavedStartedAt,
    ...(protectedOpenTurnIds && protectedOpenTurnIds.size > 0 ? { protectedOpenTurnIds } : {}),
  };
}

type SessionWalFetchResult =
  | { ok: true; raw: unknown }
  | { ok: false; error: unknown }
  | null;

type OpenHistorySession = {
  agentId: string;
  sessionId: string;
  refCount: number;
  generation: number;
  bootId: string;
  reloadingBootId: string | null;
  liveSeq: number;
  recordingSource: BridgeHistoryRecordingSource | null;
  pactSourceUnavailable: boolean;
  turns: BridgeHistoryTurn[];
  preservedPactTurns: BridgeHistoryTurn[];
  activeOpenTurnIds: Set<string>;
  loadedOlderPages: boolean;
  walRehydrated: boolean;
  hasMore: boolean;
  nextBefore: string | null;
  status: BridgeHistorySessionStatus;
  error: string | null;
  olderError: string | null;
  walError: string | null;
  loadingOlder: boolean;
  olderLoadSeq: number;
  inFlightLoad: Promise<void> | null;
  inFlightTurnRecordedId: string | null;
  pendingHeadRefresh: boolean;
  cachedSavedTurns: readonly BridgeHistoryTurn[] | null;
  cachedSavedNamesKey: string;
  cachedSavedRows: NexusConversationRow[];
};

function historyKey(agentId: string, sessionId: string): string {
  return `${agentId}::${sessionId}`;
}

function appendOlderTurnsDeduped(
  existingNewestFirst: readonly BridgeHistoryTurn[],
  olderNewestFirst: readonly BridgeHistoryTurn[],
): BridgeHistoryTurn[] {
  const seen = new Set(existingNewestFirst.map((t) => t.turnId));
  const out = [...existingNewestFirst];
  for (const turn of olderNewestFirst) {
    if (seen.has(turn.turnId)) continue;
    seen.add(turn.turnId);
    out.push(turn);
  }
  return out;
}

type HeadMergeResult = Readonly<{
  turns: BridgeHistoryTurn[];
  keptOlder: boolean;
  rewoundTurnIds: readonly string[];
}>;

/**
 * Merge a refreshed page 1 with previously loaded turns (both newest-first).
 * - If page 1 does not overlap the kept turns (absence longer than one page,
 *   or every kept turn replaced), drop the kept turns so the caller takes the
 *   new page's cursor without leaving a hole.
 * - If they overlap, keep only kept turns strictly older than the newest turn
 *   both share, so newer turns taken back by a rewind never survive.
 */
function mergeHeadTurnsPreservingOlder(
  headNewestFirst: readonly BridgeHistoryTurn[],
  existingNewestFirst: readonly BridgeHistoryTurn[],
): HeadMergeResult {
  const seen = new Set<string>();
  const out: BridgeHistoryTurn[] = [];
  for (const turn of headNewestFirst) {
    if (seen.has(turn.turnId)) continue;
    seen.add(turn.turnId);
    out.push(turn);
  }
  if (existingNewestFirst.length === 0 || out.length === 0) {
    return { turns: out, keptOlder: false, rewoundTurnIds: [] };
  }
  const anchorIdx = existingNewestFirst.findIndex((turn) => seen.has(turn.turnId));
  if (anchorIdx === -1) {
    return { turns: out, keptOlder: false, rewoundTurnIds: [] };
  }
  // Any previously-known turn strictly NEWER than the overlap anchor that vanished
  // from page 1 was taken back by an explicit rewind.
  const rewoundTurnIds: string[] = [];
  for (let i = 0; i < anchorIdx; i += 1) {
    const vanished = existingNewestFirst[i]!;
    if (!seen.has(vanished.turnId)) {
      rewoundTurnIds.push(vanished.turnId);
    }
  }
  let keptOlder = false;
  for (let i = anchorIdx + 1; i < existingNewestFirst.length; i += 1) {
    const turn = existingNewestFirst[i]!;
    if (seen.has(turn.turnId)) continue;
    seen.add(turn.turnId);
    out.push(turn);
    keptOlder = true;
  }
  return { turns: out, keptOlder, rewoundTurnIds };
}

function shouldUseTurnTableForHistoryTurn(
  turn: BridgeHistoryTurn,
  alreadyInTable: boolean,
): boolean {
  if (alreadyInTable || turn.complete !== undefined) return true;
  for (const msg of turn.messages) {
    for (const block of msg.blocks) {
      if (
        (block.pieceSeq !== undefined && block.pieceSeq !== null) ||
        (block.pieceSeqs && block.pieceSeqs.length > 0) ||
        (block.pieceParts && block.pieceParts.length > 0)
      ) {
        return true;
      }
    }
  }
  return false;
}

function parseSessionWalReadTurns(
  raw: unknown,
): Array<{ walKey: string; frames: BridgeFrame[] }> {
  const obj = asRecord(raw);
  if (!obj) return [];
  const list = Array.isArray(obj.turns)
    ? obj.turns
    : Array.isArray(obj.replay)
      ? obj.replay
      : [];
  const out: Array<{ walKey: string; frames: BridgeFrame[] }> = [];
  for (const item of list) {
    const r = asRecord(item);
    if (!r || typeof r.walKey !== "string" || !Array.isArray(r.frames)) continue;
    const frames = r.frames.filter((f): f is BridgeFrame => asRecord(f) !== null);
    if (frames.length > 0) out.push({ walKey: r.walKey, frames });
  }
  return out;
}

function replaceBlockInTurns(
  turns: readonly BridgeHistoryTurn[],
  blockId: string,
  fullBlock: BridgeHistoryBlock,
): { turns: BridgeHistoryTurn[]; replaced: boolean } {
  let replaced = false;
  const nextTurns = turns.map((turn) => {
    let turnChanged = false;
    const nextMessages = turn.messages.map((message) => {
      let msgChanged = false;
      const nextBlocks = message.blocks.map((block) => {
        if (block.blockId !== blockId) return block;
        msgChanged = true;
        turnChanged = true;
        replaced = true;
        return {
          ...fullBlock,
          pieceSeq: fullBlock.pieceSeq ?? block.pieceSeq,
          pieceSeqs:
            fullBlock.pieceSeqs && fullBlock.pieceSeqs.length > 0
              ? fullBlock.pieceSeqs
              : block.pieceSeqs,
          pieceParts:
            fullBlock.pieceParts && fullBlock.pieceParts.length > 0
              ? fullBlock.pieceParts
              : block.pieceParts,
          truncated: false,
        };
      });
      return msgChanged ? { ...message, blocks: nextBlocks } : message;
    });
    return turnChanged ? { ...turn, messages: nextMessages } : turn;
  });
  return { turns: nextTurns, replaced };
}

/**
 * Single event-driven controller for open-chat bridge history (`session.history`
 * and `session.history.block`).
 *
 * - Closed chats hold ZERO live frames and ZERO history turns in the window.
 * - Opening a chat subscribes its live reader FIRST, then reads `session.history`.
 * - Stale answers for a chat that closed, switched, or changed `bootId` are dropped.
 * - Failed reads surface an error with retry (never pretend the chat is empty).
 */
export class BridgeHistoryController {
  private unsubscribe: (() => void) | null = null;
  private active = false;
  private lastBootId = "";
  private lastSubscribeWalErrors: ParsedWalError[] = [];
  private nextGeneration = 1;
  private readonly nonPactBootIds = new Set<string>();
  private readonly pactRejectedListeners = new Set<(agentId: string, sessionId: string) => void>();
  private readonly sessions = new Map<string, OpenHistorySession>();

  constructor(private readonly hub: BridgeLiveHub) {}

  start(): void {
    if (this.unsubscribe) return;
    this.unsubscribe = this.hub.onBridgeEvent((event) => this.handleBridgeEvent(event));
    if (this.hub.isAvailable() && this.hub.hasCapability("history")) {
      this.active = true;
      this.lastBootId = this.hub.daemonBootId() ?? "";
      this.hub.setSkipClosedSessionBuffering(true);
      for (const session of this.sessions.values()) {
        void this.loadFirstPage(session);
      }
    }
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.active = false;
    this.lastBootId = "";
    this.nonPactBootIds.clear();
    this.hub.setSkipClosedSessionBuffering(false);
    for (const session of this.sessions.values()) {
      session.generation = this.nextGeneration++;
      this.hub.releaseSessionReader(session.agentId, session.sessionId);
    }
    this.sessions.clear();
  }

  /** True when this session or the current daemon boot answered `session.history` without PACT. */
  isPactHistoryRejected(
    agentId: string | null | undefined,
    sessionId: string | null | undefined,
  ): boolean {
    if (agentId && sessionId) {
      const session = this.sessions.get(historyKey(agentId.trim(), sessionId.trim()));
      if (session?.pactSourceUnavailable) return true;
      if (session?.bootId && this.nonPactBootIds.has(session.bootId)) return true;
    }
    const bootId = this.hub.daemonBootId() ?? this.lastBootId;
    return Boolean(bootId && this.nonPactBootIds.has(bootId));
  }

  onPactRejected(listener: (agentId: string, sessionId: string) => void): () => void {
    this.pactRejectedListeners.add(listener);
    return () => {
      this.pactRejectedListeners.delete(listener);
    };
  }

  private markNonPactSession(
    session: OpenHistorySession,
    bootId: string,
    recordingSource: BridgeHistoryRecordingSource | null,
    options?: { preserveTurns?: boolean },
  ): void {
    if (bootId) this.nonPactBootIds.add(bootId);
    session.bootId = bootId || session.bootId;
    session.reloadingBootId = null;
    session.recordingSource = recordingSource;
    session.pactSourceUnavailable = true;
    session.preservedPactTurns =
      options?.preserveTurns && session.turns.length > 0 ? [...session.turns] : [];
    session.turns = [];
    session.loadedOlderPages = false;
    session.hasMore = false;
    session.nextBefore = null;
    session.loadingOlder = false;
    session.olderError = null;
    session.status = "error";
    session.error = NON_PACT_HISTORY_ERROR;
    session.cachedSavedTurns = null;
    session.cachedSavedNamesKey = "";
    session.cachedSavedRows = [];
    this.hub.notifySessionExternal(session.agentId, session.sessionId);
    for (const listener of [...this.pactRejectedListeners]) {
      try {
        listener(session.agentId, session.sessionId);
      } catch {
        // Listener errors must never break non-PACT session rejection.
      }
    }
  }

  isActive(): boolean {
    return (
      this.unsubscribe !== null &&
      this.active &&
      this.hub.isAvailable() &&
      this.hub.hasCapability("history")
    );
  }

  openSessionCount(): number {
    return this.sessions.size;
  }

  /**
   * Track an open chat pane. Registers the live reader FIRST so live pieces
   * are captured immediately, then queries `session.history`. Releasing the
   * final viewer discards all live frames and history for this chat.
   */
  openSession(agentId: string, sessionId: string): () => void {
    const cleanAgent = agentId.trim();
    const cleanSession = sessionId.trim();
    if (!cleanAgent || !cleanSession) return () => {};
    const key = historyKey(cleanAgent, cleanSession);
    let session = this.sessions.get(key);
    if (!session) {
      session = {
        agentId: cleanAgent,
        sessionId: cleanSession,
        refCount: 0,
        generation: this.nextGeneration++,
        bootId: this.hub.daemonBootId() ?? "",
        reloadingBootId: null,
        liveSeq: 0,
        recordingSource: null,
        pactSourceUnavailable: false,
        turns: [],
        preservedPactTurns: [],
        activeOpenTurnIds: new Set<string>(),
        loadedOlderPages: false,
        walRehydrated: false,
        hasMore: false,
        nextBefore: null,
        status: "idle",
        error: null,
        olderError: null,
        walError: formatWalErrorsNotice(this.lastSubscribeWalErrors, cleanSession),
        loadingOlder: false,
        olderLoadSeq: 0,
        inFlightLoad: null,
        inFlightTurnRecordedId: null,
        pendingHeadRefresh: false,
        cachedSavedTurns: null,
        cachedSavedNamesKey: "",
        cachedSavedRows: [],
      };
      this.sessions.set(key, session);
      // Subscribe the live reader BEFORE reading `session.history`.
      this.hub.openSessionReader(cleanAgent, cleanSession);
    }
    session.refCount += 1;
    if (this.isActive() && session.status === "idle") {
      void this.loadFirstPage(session, { preserveOlderPages: false });
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const current = this.sessions.get(key);
      if (!current) return;
      current.refCount -= 1;
      if (current.refCount <= 0) {
        current.generation = this.nextGeneration++;
        this.sessions.delete(key);
        this.hub.releaseSessionReader(cleanAgent, cleanSession);
      }
    };
  }

  async ensureLoaded(agentId: string, sessionId: string): Promise<void> {
    if (!this.isActive()) return;
    const key = historyKey(agentId.trim(), sessionId.trim());
    const session = this.sessions.get(key);
    if (!session) return;
    if (session.inFlightLoad) return session.inFlightLoad;
    if (session.status === "ready") return;
    return this.loadFirstPage(session, { preserveOlderPages: false });
  }

  async retry(agentId: string, sessionId: string): Promise<void> {
    if (!this.isActive()) return;
    const session = this.sessions.get(historyKey(agentId.trim(), sessionId.trim()));
    if (!session) return;
    if (session.error === null && session.olderError !== null) {
      return this.retryEarlier(agentId, sessionId);
    }
    session.error = null;
    session.olderError = null;
    session.walError = null;
    session.pactSourceUnavailable = false;
    session.recordingSource = null;
    if (session.bootId) this.nonPactBootIds.delete(session.bootId);
    const activeBoot = this.hub.daemonBootId();
    if (activeBoot) this.nonPactBootIds.delete(activeBoot);
    session.walRehydrated = false;
    session.status = "idle";
    return this.loadFirstPage(session, { preserveOlderPages: session.loadedOlderPages });
  }

  async retryEarlier(agentId: string, sessionId: string): Promise<void> {
    return this.loadEarlier(agentId, sessionId, { retry: true });
  }

  async loadEarlier(
    agentId: string,
    sessionId: string,
    options?: { retry?: boolean },
  ): Promise<void> {
    if (!this.isActive()) return;
    const key = historyKey(agentId.trim(), sessionId.trim());
    const session = this.sessions.get(key);
    if (!session || !session.hasMore || !session.nextBefore || session.loadingOlder) return;
    // Never auto-fill again after an earlier-page read failed until explicitly retried.
    if (session.olderError && !options?.retry) return;

    const capturedGen = session.generation;
    const capturedCursor = session.nextBefore;
    const capturedBootId = session.bootId;
    const capturedOlderSeq = ++session.olderLoadSeq;
    session.olderError = null;
    session.loadingOlder = true;
    this.hub.notifySessionExternal(session.agentId, session.sessionId);

    try {
      let cursor: string | null = capturedCursor;
      let hasMore = true;
      let mergedTurns = session.turns;
      let addedCount = 0;
      let lastParsed: ReturnType<typeof parseBridgeSessionHistory> = null;
      const maxDuplicateSkips = 25;
      let skippedPages = 0;

      while (cursor && hasMore) {
        const raw = await this.hub.request("core.query", {
          method: "session.history",
          params: {
            agentId: session.agentId,
            sessionId: session.sessionId,
            limitTurns: DEFAULT_BRIDGE_HISTORY_LIMIT,
            before: cursor,
          },
        });
        const live = this.sessions.get(key);
        if (!live || live.generation !== capturedGen || !this.isActive()) return;
        if (live.nextBefore !== capturedCursor || live.olderLoadSeq !== capturedOlderSeq) {
          if (live.olderLoadSeq === capturedOlderSeq) {
            live.loadingOlder = false;
            this.hub.notifySessionExternal(live.agentId, live.sessionId);
          }
          return;
        }
        const parsed = parseBridgeSessionHistory(raw);
        if (!parsed) {
          live.loadingOlder = false;
          live.olderError = "Could not load earlier messages from Nexus.";
          this.hub.notifySessionExternal(live.agentId, live.sessionId);
          return;
        }
        if (parsed.recordingSource !== "pact") {
          this.markNonPactSession(
            live,
            parsed.livePosition.bootId || live.bootId || this.hub.daemonBootId() || "",
            parsed.recordingSource,
            { preserveTurns: true },
          );
          return;
        }
        // Another bootId means: read anew from page 1 instead of mixing two daemon boots.
        if (capturedBootId && parsed.livePosition.bootId && parsed.livePosition.bootId !== capturedBootId) {
          live.loadingOlder = false;
          this.reloadAfterBootChange(live, parsed.livePosition.bootId);
          return;
        }
        lastParsed = parsed;
        const prevLen = mergedTurns.length;
        const nextCombined = appendOlderTurnsDeduped(mergedTurns, parsed.turns);
        addedCount = nextCombined.length - prevLen;
        mergedTurns = nextCombined;
        hasMore = parsed.hasMore;
        const nextCursor = parsed.nextBefore;
        if (addedCount > 0 || !hasMore || !nextCursor || nextCursor === cursor) {
          cursor = nextCursor;
          break;
        }
        cursor = nextCursor;
        skippedPages += 1;
        if (skippedPages >= maxDuplicateSkips) break;
      }

      const currentAfter = this.sessions.get(key);
      if (!currentAfter || currentAfter.generation !== capturedGen || !this.isActive()) return;
      if (lastParsed) {
        currentAfter.turns =
          mergedTurns.length > BRIDGE_TURN_TABLE_LARGE_LIMIT
            ? mergedTurns.slice(mergedTurns.length - BRIDGE_TURN_TABLE_LARGE_LIMIT)
            : mergedTurns;
        this.hub.setTurnWindowLimit(currentAfter.agentId, currentAfter.sessionId, BRIDGE_TURN_TABLE_LARGE_LIMIT);
        this.syncHistoryTurnsIntoTable(currentAfter, lastParsed.turns, { evict: false });
        this.hub.pruneStaleLiveTurns(
          currentAfter.agentId,
          currentAfter.sessionId,
          buildSavedTurnsWatermark(currentAfter.turns, hasMore, currentAfter.activeOpenTurnIds),
        );
        const knownIds = new Set(currentAfter.turns.map((t) => t.turnId));
        const minHistoryStep = currentAfter.turns.reduce<number | null>((min, t) => {
          const s = typeof t.firstStep === "number" ? t.firstStep : null;
          if (s === null) return min;
          return min === null ? s : Math.min(min, s);
        }, null);
        const reconciled = this.hub.reconcilePendingWal(
          currentAfter.agentId,
          currentAfter.sessionId,
          knownIds,
          { complete: !hasMore, minHistoryStep },
        );
        if (
          reconciled.needsWalReplay ||
          this.hub.hasOutstandingWalGap(currentAfter.agentId, currentAfter.sessionId)
        ) {
          currentAfter.walRehydrated = false;
          currentAfter.walError =
            "Some live messages exceeded the local replay buffer — retrying durable recovery from Nexus.";
          if (this.hub.hasCapability("live_wal_read")) {
            void this.rehydrateSessionWal(currentAfter, capturedGen);
          }
        }
        const latestPageIds = new Set(lastParsed.turns.map((t) => t.turnId));
        this.hub.evictSavedTurns(
          currentAfter.agentId,
          currentAfter.sessionId,
          BRIDGE_TURN_TABLE_LARGE_LIMIT,
          latestPageIds,
        );
        currentAfter.loadedOlderPages = true;
        currentAfter.hasMore = hasMore;
        currentAfter.nextBefore = cursor;
      }
      currentAfter.olderError = null;
      currentAfter.loadingOlder = false;
      this.hub.notifySessionExternal(currentAfter.agentId, currentAfter.sessionId);
    } catch (error) {
      const current = this.sessions.get(key);
      if (!current || current.generation !== capturedGen) return;
      if (current.nextBefore !== capturedCursor || current.olderLoadSeq !== capturedOlderSeq) {
        if (current.olderLoadSeq === capturedOlderSeq) {
          current.loadingOlder = false;
          this.hub.notifySessionExternal(current.agentId, current.sessionId);
        }
        return;
      }
      current.loadingOlder = false;
      if (this.isActive()) {
        const detail = error instanceof Error && error.message ? error.message : String(error);
        current.olderError = `Could not load earlier messages (${detail}).`;
      }
      this.hub.notifySessionExternal(current.agentId, current.sessionId);
    }
  }

  async loadFullBlock(agentId: string, sessionId: string, blockId: string): Promise<boolean> {
    if (!this.isActive()) return false;
    const key = historyKey(agentId.trim(), sessionId.trim());
    const session = this.sessions.get(key);
    if (!session) return false;
    const capturedGen = session.generation;

    const raw = await this.hub.request("core.query", {
      method: "session.history.block",
      params: { sessionId: session.sessionId, blockId },
    });
    const current = this.sessions.get(key);
    if (!current || current.generation !== capturedGen || !this.isActive()) return false;

    const obj = asRecord(raw);
    const fullBlock = parseBridgeHistoryBlock(obj?.block);
    if (!fullBlock) return false;

    const updated = replaceBlockInTurns(current.turns, blockId, fullBlock);
    if (!updated.replaced) return false;
    current.turns = updated.turns;
    this.syncHistoryTurnsIntoTable(current, current.turns);
    this.hub.notifySessionExternal(current.agentId, current.sessionId);
    return true;
  }

  private syncHistoryTurnsIntoTable(
    session: OpenHistorySession,
    turnsNewestFirst: readonly BridgeHistoryTurn[],
    options?: { evict?: boolean },
  ): void {
    for (let i = turnsNewestFirst.length - 1; i >= 0; i -= 1) {
      const turn = turnsNewestFirst[i]!;
      const alreadyInTable = this.hub.hasTableTurn(session.agentId, session.sessionId, turn.turnId);
      if (shouldUseTurnTableForHistoryTurn(turn, alreadyInTable)) {
        this.hub.addHistoryTurn(session.agentId, session.sessionId, turn, options);
      }
    }
  }

  sessionState(agentId: string | null | undefined, sessionId: string | null | undefined): Readonly<{
    status: BridgeHistorySessionStatus;
    error: string | null;
    olderError: string | null;
    walError: string | null;
    hasMore: boolean;
    loadingOlder: boolean;
    bootId: string;
    recordingSource: BridgeHistoryRecordingSource | null;
    pactSourceUnavailable: boolean;
  }> | null {
    if (!agentId || !sessionId) return null;
    const session = this.sessions.get(historyKey(agentId.trim(), sessionId.trim()));
    if (!session) return null;
    return {
      status: session.status,
      error: session.error ?? session.olderError ?? session.walError,
      olderError: session.olderError,
      walError: session.walError,
      hasMore: session.hasMore,
      loadingOlder: session.loadingOlder,
      bootId: session.bootId,
      recordingSource: session.recordingSource,
      pactSourceUnavailable: session.pactSourceUnavailable,
    };
  }

  private savedRowsFor(
    session: OpenHistorySession,
    names: { author: string; me: string },
  ): NexusConversationRow[] {
    const legacyTurns = session.turns.filter(
      (turn) => !this.hub.hasTableTurn(session.agentId, session.sessionId, turn.turnId),
    );
    const namesKey = `${names.author}\0${names.me}\0${legacyTurns.length}`;
    if (
      session.cachedSavedTurns === session.turns &&
      session.cachedSavedNamesKey === namesKey
    ) {
      return session.cachedSavedRows;
    }
    const rows = bridgeHistoryTurnsToRows(legacyTurns, {
      agentId: session.agentId,
      sessionId: session.sessionId,
      author: names.author,
      me: names.me,
    });
    session.cachedSavedTurns = session.turns;
    session.cachedSavedNamesKey = namesKey;
    session.cachedSavedRows = rows;
    return rows;
  }

  /** Protect only the turn IDs currently visible in the viewport from auto-eviction.
   * Multiple mounted views on the same session pass distinct `ownerId`s so their
   * visible IDs are unioned and cleared independently on unmount or session change. */
  setVisibleTurnIds(
    agentId: string,
    sessionId: string,
    visibleTurnIds: ReadonlySet<string> | null,
    ownerId?: string,
  ): void {
    this.hub.setProtectedTurnIds(agentId.trim(), sessionId.trim(), visibleTurnIds, ownerId);
  }

  rowsForSession(
    agentId: string | null | undefined,
    sessionId: string | null | undefined,
    names: { author: string; me: string },
  ): NexusConversationRow[] | null {
    if (!this.isActive() || !agentId || !sessionId) return null;
    const session = this.sessions.get(historyKey(agentId.trim(), sessionId.trim()));
    if (!session) return null;
    if (session.pactSourceUnavailable || this.isPactHistoryRejected(session.agentId, session.sessionId)) {
      return null;
    }
    const savedRows = this.savedRowsFor(session, names);
    const liveRows = this.hub.liveRowsForOpenSession(session.agentId, session.sessionId, names);
    return joinHistoryWithBridgeRows(savedRows, liveRows);
  }

  /**
   * Already-validated PACT rows preserved across a mid-chat non-PACT rejection
   * so an open chat can retain visible rows while switching to Gateway history.
   */
  retainedPactRowsForSession(
    agentId: string | null | undefined,
    sessionId: string | null | undefined,
    names: { author: string; me: string },
  ): NexusConversationRow[] {
    if (!agentId || !sessionId) return [];
    const session = this.sessions.get(historyKey(agentId.trim(), sessionId.trim()));
    if (!session || session.preservedPactTurns.length === 0) return [];
    return bridgeHistoryTurnsToRows(session.preservedPactTurns, {
      agentId: session.agentId,
      sessionId: session.sessionId,
      author: names.author,
      me: names.me,
    });
  }

  /** On a new daemon boot, keep existing saved & unsaved WAL rows visible while fetching the new page 1. */
  private reloadAfterBootChange(session: OpenHistorySession, nextBootId: string): void {
    session.generation = this.nextGeneration++;
    session.reloadingBootId = nextBootId;
    session.liveSeq = 0;
    session.pactSourceUnavailable = false;
    session.recordingSource = null;
    session.preservedPactTurns = [];
    session.activeOpenTurnIds = new Set<string>();
    session.error = null;
    session.olderError = null;
    session.loadingOlder = false;
    session.olderLoadSeq += 1;
    session.inFlightLoad = null;
    session.inFlightTurnRecordedId = null;
    session.pendingHeadRefresh = false;
    void this.loadFirstPage(session, { preserveOlderPages: false });
  }

  private async fetchSessionWal(session: OpenHistorySession): Promise<SessionWalFetchResult> {
    if (!this.isActive() || !this.hub.hasCapability("live_wal_read")) return null;
    try {
      const raw = await this.hub.request("live.wal.read", {
        sessionId: session.sessionId,
      });
      return { ok: true, raw };
    } catch (error) {
      return { ok: false, error };
    }
  }

  private applySessionWalResult(
    current: OpenHistorySession,
    walResult: SessionWalFetchResult,
    options?: { notify?: boolean; reconcile?: boolean },
  ): void {
    if (!walResult) return;
    if (!walResult.ok) {
      const detail =
        walResult.error instanceof Error && walResult.error.message
          ? walResult.error.message
          : String(walResult.error);
      current.walRehydrated = false;
      current.walError = `Could not read unsaved live messages from disk (${detail}).`;
      if (options?.notify !== false) {
        this.hub.notifySessionExternal(current.agentId, current.sessionId);
      }
      return;
    }

    const rawWal = walResult.raw;
    const walTurns = parseSessionWalReadTurns(rawWal);
    if (walTurns.length > 0) {
      this.hub.ingestSessionWalReplay(current.agentId, current.sessionId, walTurns);
    }

    let stillNeedsRecovery = false;
    if (options?.reconcile !== false && current.status === "ready" && !current.pactSourceUnavailable) {
      this.hub.pruneStaleLiveTurns(
        current.agentId,
        current.sessionId,
        buildSavedTurnsWatermark(current.turns, current.hasMore, current.activeOpenTurnIds),
      );
      const knownIds = new Set(current.turns.map((t) => t.turnId));
      const minHistoryStep = current.turns.reduce<number | null>((min, t) => {
        const s = typeof t.firstStep === "number" ? t.firstStep : null;
        if (s === null) return min;
        return min === null ? s : Math.min(min, s);
      }, null);
      const postReconcile = this.hub.reconcilePendingWal(
        current.agentId,
        current.sessionId,
        knownIds,
        { complete: !current.hasMore, minHistoryStep },
      );
      stillNeedsRecovery =
        postReconcile.needsWalReplay ||
        this.hub.hasOutstandingWalGap(current.agentId, current.sessionId);
    }

    const rawObj = asRecord(rawWal);
    const readErrors = parseWalErrors(rawObj?.walErrors);
    let corruptedLines = 0;
    if (Array.isArray(rawObj?.turns)) {
      for (const item of rawObj.turns) {
        const t = asRecord(item);
        if (t && typeof t.corruptedLines === "number" && Number.isFinite(t.corruptedLines)) {
          corruptedLines += Math.max(0, Math.floor(t.corruptedLines));
        }
      }
    }
    if (readErrors.length > 0 || corruptedLines > 0) {
      current.walError = formatWalErrorsNotice(readErrors, current.sessionId, corruptedLines);
      // Keep walRehydrated = false while any file remained unreadable so a retry re-reads from byte 0.
      current.walRehydrated = readErrors.length === 0;
      if (options?.notify !== false) {
        this.hub.notifySessionExternal(current.agentId, current.sessionId);
      }
    } else if (stillNeedsRecovery) {
      current.walRehydrated = false;
      current.walError =
        "Some live messages exceeded the local replay buffer — retrying durable recovery from Nexus.";
      if (options?.notify !== false) {
        this.hub.notifySessionExternal(current.agentId, current.sessionId);
      }
    } else {
      current.walRehydrated = true;
      // Clear any previous startup/read WAL error for this session now that live.wal.read succeeded cleanly.
      this.lastSubscribeWalErrors = this.lastSubscribeWalErrors.filter(
        (err) => !walErrorMatchesSession(err, current.sessionId),
      );
      if (current.walError !== null) {
        current.walError = null;
        if (options?.notify !== false) {
          this.hub.notifySessionExternal(current.agentId, current.sessionId);
        }
      }
    }
  }

  private async rehydrateSessionWal(session: OpenHistorySession, capturedGen: number): Promise<void> {
    const walResult = await this.fetchSessionWal(session);
    const current = this.sessions.get(historyKey(session.agentId, session.sessionId));
    if (!current || current.generation !== capturedGen || !this.isActive()) return;
    if (current.pactSourceUnavailable) return;
    this.applySessionWalResult(current, walResult, { notify: true, reconcile: true });
  }

  private loadFirstPage(
    session: OpenHistorySession,
    options: { preserveOlderPages: boolean; turnRecordedId?: string | null } = {
      preserveOlderPages: false,
    },
  ): Promise<void> {
    if (!this.isActive()) return Promise.resolve();
    const key = historyKey(session.agentId, session.sessionId);
    const capturedGen = session.generation;
    if (session.turns.length === 0 && session.status !== "ready") {
      session.status = "loading";
    }
    session.error = null;
    session.inFlightTurnRecordedId = options.turnRecordedId ?? null;
    this.hub.notifySessionExternal(session.agentId, session.sessionId);

    let run!: Promise<void>;
    run = (async () => {
      try {
        // Fetch WAL from byte 0 in parallel with `session.history`, but apply it
        // ONLY after `session.history` confirms `recordingSource === "pact"` so
        // stale WAL files never flash on screen or leak past non-PACT rejection.
        const needsWalRehydrate = !options.preserveOlderPages || !session.walRehydrated;
        const walFetchPromise = needsWalRehydrate
          ? this.fetchSessionWal(session)
          : Promise.resolve(null);
        const raw = await this.hub.request("core.query", {
          method: "session.history",
          params: {
            agentId: session.agentId,
            sessionId: session.sessionId,
            limitTurns: DEFAULT_BRIDGE_HISTORY_LIMIT,
          },
        });
        const current = this.sessions.get(key);
        if (!current || current.generation !== capturedGen || !this.isActive()) return;

        const parsed = parseBridgeSessionHistory(raw);
        if (!parsed) {
          current.status = current.turns.length > 0 ? "ready" : "error";
          current.error = "Could not read chat history from Nexus.";
          this.hub.notifySessionExternal(current.agentId, current.sessionId);
          return;
        }

        const nextBootId = parsed.livePosition.bootId || this.hub.daemonBootId() || "";
        if (parsed.recordingSource !== "pact") {
          this.markNonPactSession(current, nextBootId, parsed.recordingSource, {
            preserveTurns: current.turns.length > 0,
          });
          return;
        }

        const walResult = await walFetchPromise;
        const currentAfterWal = this.sessions.get(key);
        if (!currentAfterWal || currentAfterWal.generation !== capturedGen || !this.isActive()) return;

        if (nextBootId) this.nonPactBootIds.delete(nextBootId);
        const bootChanged = Boolean(
          currentAfterWal.bootId && nextBootId && currentAfterWal.bootId !== nextBootId,
        );
        currentAfterWal.bootId = nextBootId;
        currentAfterWal.reloadingBootId = null;
        currentAfterWal.liveSeq = parsed.livePosition.liveSeq;
        currentAfterWal.recordingSource = "pact";
        currentAfterWal.pactSourceUnavailable = false;
        currentAfterWal.preservedPactTurns = [];

        const previousNextBefore = currentAfterWal.nextBefore;
        const maxWindow = currentAfterWal.loadedOlderPages
          ? BRIDGE_TURN_TABLE_LARGE_LIMIT
          : BRIDGE_TURN_TABLE_DEFAULT_LIMIT;
        if (options.preserveOlderPages && !bootChanged && currentAfterWal.turns.length > 0) {
          const merged = mergeHeadTurnsPreservingOlder(parsed.turns, currentAfterWal.turns);
          for (const rewoundTid of merged.rewoundTurnIds) {
            this.hub.removeTurnOnRewind(currentAfterWal.agentId, currentAfterWal.sessionId, rewoundTid);
          }
          if (merged.turns.length > maxWindow) {
            currentAfterWal.turns = merged.turns.slice(0, maxWindow);
            currentAfterWal.loadedOlderPages = false;
            currentAfterWal.hasMore = parsed.hasMore || true;
            currentAfterWal.nextBefore = parsed.nextBefore;
          } else {
            currentAfterWal.turns = merged.turns;
            if (!merged.keptOlder) {
              currentAfterWal.loadedOlderPages = false;
              currentAfterWal.hasMore = parsed.hasMore;
              currentAfterWal.nextBefore = parsed.nextBefore;
            }
          }
        } else {
          currentAfterWal.turns = parsed.turns.slice(0, maxWindow);
          currentAfterWal.loadedOlderPages = false;
          currentAfterWal.hasMore = parsed.hasMore;
          currentAfterWal.nextBefore = parsed.nextBefore;
        }
        if (currentAfterWal.nextBefore !== previousNextBefore) {
          currentAfterWal.olderLoadSeq += 1;
          currentAfterWal.loadingOlder = false;
          currentAfterWal.olderError = null;
        }
        currentAfterWal.status = "ready";
        currentAfterWal.error = null;

        // Apply fetched WAL and openTurn snapshot BEFORE pruning so active open turns
        // attested by `session.history.openTurn` are promoted from WAL-only and protected
        // against age/pre-page pruning and tombstoning.
        const activeOpenTurnIds = collectActiveOpenTurnIds(parsed.openTurn);
        currentAfterWal.activeOpenTurnIds = activeOpenTurnIds;
        this.applySessionWalResult(currentAfterWal, walResult, { notify: false, reconcile: false });
        if (parsed.openTurn?.frames.length) {
          const reader = this.hub.openSessionReader(currentAfterWal.agentId, currentAfterWal.sessionId);
          for (const frame of parsed.openTurn.frames) {
            reader.ingest(frame, "snapshot");
          }
          if (parsed.openTurn.ended) {
            reader.markTurnEnded();
          }
        }

        // Add all identified/sequenced history turns directly into the additive BridgeTurnTable,
        // prune stale live/WAL turns, reconcile preserved ambiguous WAL frames, and enforce the window.
        this.syncHistoryTurnsIntoTable(currentAfterWal, currentAfterWal.turns, { evict: true });
        const watermark = buildSavedTurnsWatermark(
          currentAfterWal.turns,
          currentAfterWal.hasMore,
          activeOpenTurnIds,
        );
        this.hub.pruneStaleLiveTurns(currentAfterWal.agentId, currentAfterWal.sessionId, watermark);

        const knownIds = new Set(currentAfterWal.turns.map((t) => t.turnId));
        const minHistoryStep = currentAfterWal.turns.reduce<number | null>((min, t) => {
          const s = typeof t.firstStep === "number" ? t.firstStep : null;
          if (s === null) return min;
          return min === null ? s : Math.min(min, s);
        }, null);
        const reconciled = this.hub.reconcilePendingWal(
          currentAfterWal.agentId,
          currentAfterWal.sessionId,
          knownIds,
          { complete: !currentAfterWal.hasMore, minHistoryStep },
        );
        if (
          reconciled.needsWalReplay ||
          this.hub.hasOutstandingWalGap(currentAfterWal.agentId, currentAfterWal.sessionId)
        ) {
          currentAfterWal.walRehydrated = false;
          currentAfterWal.walError =
            "Some live messages exceeded the local replay buffer — retrying durable recovery from Nexus.";
          if (this.hub.hasCapability("live_wal_read")) {
            void this.rehydrateSessionWal(currentAfterWal, capturedGen);
          }
        }
        this.hub.evictSavedTurns(currentAfterWal.agentId, currentAfterWal.sessionId, maxWindow);

        // Prune legacy unnumbered live steps that are now saved and finished.
        const savedRows = bridgeHistoryTurnsToRows(currentAfterWal.turns, {
          agentId: currentAfterWal.agentId,
          sessionId: currentAfterWal.sessionId,
          author: currentAfterWal.agentId,
          me: "operator",
        });
        this.hub.pruneFinishedSteps(currentAfterWal.agentId, currentAfterWal.sessionId, savedRows);
        this.hub.notifySessionExternal(currentAfterWal.agentId, currentAfterWal.sessionId);
      } catch (error) {
        const current = this.sessions.get(key);
        if (!current || current.generation !== capturedGen) return;
        if (!this.isActive()) {
          // Bridge went away mid-read: never leave the session stranded in "loading".
          current.status = current.turns.length > 0 ? "ready" : "idle";
          this.hub.notifySessionExternal(current.agentId, current.sessionId);
          return;
        }
        const detail = error instanceof Error && error.message ? error.message : String(error);
        current.status = current.turns.length > 0 ? "ready" : "error";
        current.error = `Could not read chat history (${detail}).`;
        this.hub.notifySessionExternal(current.agentId, current.sessionId);
      } finally {
        const current = this.sessions.get(key);
        if (current && current.inFlightLoad === run) {
          current.inFlightLoad = null;
          current.inFlightTurnRecordedId = null;
          if (current.pendingHeadRefresh && current.generation === capturedGen && this.isActive()) {
            current.pendingHeadRefresh = false;
            void this.loadFirstPage(current, { preserveOlderPages: true });
          }
        }
      }
    })();

    session.inFlightLoad = run;
    return run;
  }

  private handleBridgeEvent(event: BridgeLiveHubEvent): void {
    if (event.type === "status") {
      const canServe = Boolean(event.status.available) && this.hub.hasCapability("history");
      this.active = canServe;
      this.hub.setSkipClosedSessionBuffering(canServe);
      if (!canServe) {
        // Cancel in-flight reads while disconnected without erasing visible turns.
        for (const session of this.sessions.values()) {
          session.generation = this.nextGeneration++;
          session.inFlightLoad = null;
          session.inFlightTurnRecordedId = null;
          session.pendingHeadRefresh = false;
          session.loadingOlder = false;
          session.olderLoadSeq += 1;
          if (session.status === "loading") {
            session.status = session.turns.length > 0 ? "ready" : "idle";
          }
        }
      }
      return;
    }

    if (event.type === "subscribed") {
      const canServe = this.hub.hasCapability("history");
      this.active = canServe;
      this.hub.setSkipClosedSessionBuffering(canServe);
      this.lastSubscribeWalErrors = parseWalErrors(event.walErrors);
      if (!canServe) return;
      const nextBootId = event.daemonBootId ?? "";
      const bootChanged = Boolean(this.lastBootId && nextBootId && this.lastBootId !== nextBootId);
      if (nextBootId) this.lastBootId = nextBootId;
      for (const session of this.sessions.values()) {
        const subNotice = formatWalErrorsNotice(this.lastSubscribeWalErrors, session.sessionId);
        if (subNotice !== null) {
          session.walError = subNotice;
          session.walRehydrated = false;
        } else if (session.walError !== null && !this.hub.hasCapability("live_wal_read")) {
          session.walError = null;
        }
        if (bootChanged || (session.bootId && nextBootId && session.bootId !== nextBootId)) {
          this.reloadAfterBootChange(session, nextBootId);
        } else {
          // Re-read page 1 on every reconnect (preserving scrolled-up older pages)
          // so anything finished while the bridge was away appears immediately,
          // and force WAL rehydration in case frames were missed while the daemon stayed up.
          session.walRehydrated = false;
          void this.loadFirstPage(session, { preserveOlderPages: true });
        }
      }
      return;
    }

    if (event.type === "gap") {
      if (!this.isActive()) return;
      for (const session of this.sessions.values()) {
        session.walRehydrated = false;
        void this.loadFirstPage(session, { preserveOlderPages: true });
      }
      return;
    }

    if (event.type === "event" && event.event === "live.wal_error") {
      const inner = asRecord(event.data.data) ?? event.data;
      const frameSessionId = asString(inner.sessionId || event.data.sessionId).trim();
      const reason = asString(inner.reason).trim();
      const detail = asString(inner.message).trim();
      const notice =
        reason === "disk_full"
          ? "Disk is full — live chat could not be saved locally until space is freed."
          : detail
            ? `Local live log write failed (${detail}) — unsaved live messages may not survive a restart.`
            : "Local live log write failed — unsaved live messages may not survive a restart.";
      for (const session of this.sessions.values()) {
        if (frameSessionId && session.sessionId !== frameSessionId) continue;
        session.walError = notice;
        this.hub.notifySessionExternal(session.agentId, session.sessionId);
      }
      return;
    }

    if (
      event.type === "event" &&
      (event.event === "live.piece" || event.event === "live.turn_recorded")
    ) {
      if (!this.isActive()) return;
      const frame =
        event.event === "live.turn_recorded"
          ? { ...event.data, event: "live.turn_recorded" }
          : event.data;
      const parsedPiece = normalizeBridgeFrame(frame);
      const frameBootId = (parsedPiece?.bootId || asString(frame.bootId)).trim();
      const frameSessionId = (parsedPiece?.sessionId || asString(frame.sessionId)).trim();
      const frameAgentId = (parsedPiece?.agentId || asString(frame.agentId)).trim();
      const isTurnRecorded =
        event.event === "live.turn_recorded" || parsedPiece?.pieceKind === "turn_recorded";
      if (!frameSessionId) return;
      for (const session of this.sessions.values()) {
        if (session.sessionId !== frameSessionId) continue;
        if (frameAgentId && session.agentId !== frameAgentId) continue;
        if (
          frameBootId &&
          session.bootId &&
          session.bootId !== frameBootId &&
          session.reloadingBootId !== frameBootId
        ) {
          this.reloadAfterBootChange(session, frameBootId);
          continue;
        }
        if (isTurnRecorded) {
          // Negative/incomplete receipts (e.g. recorder drop notices) change nothing on screen.
          if (parsedPiece?.complete === false) continue;
          const turnKey = parsedPiece?.turnId ?? null;
          if (session.inFlightLoad) {
            if (!turnKey || session.inFlightTurnRecordedId !== turnKey) {
              session.pendingHeadRefresh = true;
            }
          } else {
            void this.loadFirstPage(session, {
              preserveOlderPages: true,
              turnRecordedId: turnKey,
            });
          }
        }
      }
    }
  }
}
