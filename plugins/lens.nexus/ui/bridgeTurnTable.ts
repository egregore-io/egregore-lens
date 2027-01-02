// Standalone, pure-TypeScript turn table for the Nexus Lens bridge reader.
//
// Zero React, zero DOM, zero runtime imports — directly importable in Vitest
// and Node `--experimental-strip-types` for randomized and torture testing.
//
// Model:
//   turnId -> pieceSeq -> piece
//
// Invariants:
// - History (PACT), WAL replay, snapshot, and live ONLY ADD to the table while a
//   turn is active, unsaved, failed, has missing holes, or stays inside the open
//   chat window (300 turns default, 1200 when reading further up — matching
//   `sessionStreamStore.ts`).
// - Same (turnId, pieceSeq) from two sources is ONE piece; if content differs,
//   the recording ("pact") wins and `onConflict` is called.
// - Previously, eviction of any turn was forbidden so a new daemon boot, socket
//   reconnect, closed pane, or new turn could never wipe unsaved/in-flight work
//   or lose missing-piece holes. That remains forbidden for running, unsaved,
//   failed, hole-bearing, and in-window turns.
// - Evicting ONLY Nexus-confirmed saved, ended, hole-free, non-failed turns
//   strictly outside the retained window is safe now because:
//   (a) those turns live durably in PACT history and come back in the same
//       order without doubles over `before` paging (`addHistoryTurn`);
//   (b) per-boot disjoint merged step ranges (`evictedStepRangesByBoot`) plus
//       bounded `evictedTurnIds` block late or replayed WAL/snapshot/live
//       duplicates after reconnect without bridging unseen steps.
// - Explicit `clearAll("rewind" | "full_reload")` or `removeTurn(turnId, "rewind")`
//   also clears the matching eviction floor/marks so rewound state starts clean.
// - What is shown of a turn = its pieces in strict ascending `pieceSeq` order;
//   any missing sequence number in `1..=upper` is surfaced in-place as a hole.
// - A turn ends ONLY by its own `turn_end` (or a finalized history turn).
//   A `turn_recorded` receipt changes NOTHING except `saved = true` (and ONLY
//   when complete === true, dropped !== true, missingPieces empty, and counts
//   consistent).
// - Turns with an explicit `turnId` NEVER cross-join with another `turnId` by
//   step, stepId, callId, messageId, or time.

import type { NexusCompactionEpisode } from "./sessionStreamStore";

export function liveCompaction(payload: Record<string, unknown>): NexusCompactionEpisode | undefined {
  const operationId = asTrimmedNullable(payload.operationId);
  const source = asTrimmedNullable(payload.source);
  const phase = payload.phase;
  if (!operationId || !source || (phase !== "started" && phase !== "ended")) return;
  const summary = phase === "ended" && asStr(payload.summary);
  return { operationId, source, phase, ...(summary ? { summary } : {}) };
}

export type TurnPieceSource = "pact" | "wal" | "snapshot" | "live";

/** Return the non-empty helper/subagent id attached to an object, if any. */
export function helperIdOf(value: unknown): string | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const obj = value as Record<string, unknown>;
  const raw = obj.helperId ?? obj.helper_id;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export type TurnToolCall = Readonly<{
  id: string;
  name: string;
  status: string;
  args: string;
  result: string;
}>;

export type TurnPieceConflict = Readonly<{
  turnId: string;
  pieceSeq: number;
  existingSource: TurnPieceSource;
  incomingSource: TurnPieceSource;
  winner: TurnPieceSource;
  reason: string;
}>;

export type RenderedTurnSegment =
  | Readonly<{
      kind: "piece";
      pieceSeq: number;
      pieceKind: string;
      role: "user" | "assistant" | "system";
      channel: "reasoning" | "compaction" | "command" | null;
      text: string;
      source: TurnPieceSource;
      step: number | null;
      stepId: string | null;
      blockId: string | null;
      truncated: boolean;
      fullBytes: number | null;
      messageId: string | null;
      clientMessageId: string | null;
      compaction?: NexusCompactionEpisode | null;
      turnOrigin: string | null;
      isMeta: boolean;
      wakeupSource: string | null;
      occurredAt: number;
      turnFailed: boolean;
      systemLine: boolean;
      tool?: TurnToolCall;
    }>
  | Readonly<{
      kind: "hole";
      missingSeqs: readonly number[];
    }>;

export type RenderedTurn = Readonly<{
  turnId: string;
  saved: boolean;
  durablePage?: boolean;
  historyFinalized?: boolean;
  ended: boolean;
  stopped: boolean;
  expectedPieces: number | null;
  holes: readonly number[];
  /** Assistant text chunks in exact pieceSeq order (coalesced across present pieces). */
  text: string;
  segments: readonly RenderedTurnSegment[];
  startedAt: number;
  finalizedAt: number | null;
  firstStep: number | null;
  lastStep: number | null;
  snapshotTruncated: boolean;
  snapshotFramesOmitted: number;
  snapshotOmittedFromSeq: number | null;
  snapshotOmittedToSeq: number | null;
  snapshotTruncatedReason: string | null;
}>;

export type TurnTableHistoryBlock = Readonly<{
  blockId: string;
  type: string;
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

export type TurnTableHistoryMessage = Readonly<{
  id: string;
  ordinal: number;
  role: "user" | "assistant";
  author: string | null;
  clientMessageId?: string | null;
  createdAt: number;
  finalizedAt: number | null;
  blocks: readonly TurnTableHistoryBlock[];
}>;

export type TurnTableHistoryTurn = Readonly<{
  continuesBefore?: boolean;
  continuesAfter?: boolean;
  turnId: string;
  helperId?: string | null;
  status: string;
  complete?: boolean;
  dropped?: boolean;
  expectedPieces?: number | null;
  firstStep: number | null;
  lastStep: number | null;
  startedAt: number;
  finalizedAt: number | null;
  messages: readonly TurnTableHistoryMessage[];
}>;

export type TurnTableConversationRow = {
  key: string;
  rowSource: "pact" | "live";
  order?: {
    kind: "step";
    step: number;
    liveSeq?: number;
    bridgeSeq?: number;
  };
  channel: "reasoning" | "compaction" | "command" | null;
  author: string;
  authorKind: string;
  sessionId: string | null;
  bridgeAgentId?: string | null;
  bridgeHelperId?: string | null;
  bridgeTurnId?: string | null;
  bridgePieceSeq?: number | null;
  bridgePieceParts?: readonly Readonly<{ pieceSeq: number; text: string }>[];
  bridgeExpectedPieces?: number | null;
  bridgeTurnComplete?: boolean;
  bridgeUnsaved?: boolean;
  bridgeFinalizedAt?: number | null;
  bridgeMissingPieceSeqs?: readonly number[];
  bridgeStepId?: string | null;
  bridgePartIndex?: number | null;
  bridgeFinished?: boolean;
  bridgeBlockId?: string | null;
  bridgeTruncated?: boolean;
  bridgeFullBytes?: number | null;
  mine: boolean;
  when: number;
  body: string;
  markdownSettled?: boolean;
  liveTurnEnded?: boolean;
  recordedTurnEnded?: boolean;
  systemLine?: boolean;
  turnFailed?: boolean;
  messageId?: string | null;
  clientMessageId?: string | null;
  compaction?: NexusCompactionEpisode | null;
  turnOrigin?: string | null;
  isMeta?: boolean;
  wakeupSource?: string | null;
  tool?: {
    id: string;
    name: string;
    status: string;
    args: string;
    result: string;
  };
};

type StoredPiece = {
  pieceSeq: number | null;
  coveredSeqs: number[];
  pieceKind: string;
  role: "user" | "assistant" | "system";
  channel: "reasoning" | "compaction" | "command" | null;
  text: string;
  source: TurnPieceSource;
  step: number | null;
  stepId: string | null;
  partIndex: number;
  blockId: string | null;
  truncated: boolean;
  fullBytes: number | null;
  finished: boolean;
  messageId: string | null;
  clientMessageId: string | null;
  compaction?: NexusCompactionEpisode | null;
  turnOrigin: string | null;
  isMeta: boolean;
  wakeupSource: string | null;
  occurredAt: number;
  liveSeq: number;
  bridgeSeq: number;
  turnFailed: boolean;
  systemLine: boolean;
  author: string | null;
  tool?: {
    id: string;
    name: string;
    status: string;
    args: string;
    result: string;
  };
};

export type SavedTurnsWatermark = Readonly<{
  /** Turn IDs of saved turns confirmed complete and non-dropped for this session/helper. */
  completeTurnIds: ReadonlySet<string>;
  /** Turn IDs of saved finalized non-dropped turns. */
  savedTurnIds: ReadonlySet<string>;
  /** Client message IDs present in saved finalized non-dropped turns. */
  savedClientMessageIds: ReadonlySet<string>;
  /** Step IDs present in finished blocks of saved finalized non-dropped turns. */
  savedStepIds: ReadonlySet<string>;
}>;

type InternalTurn = {
  endedOnBridge?: boolean;
  continuesBefore: boolean;
  durablePage: boolean;
  historyFinalized?: boolean;
  turnId: string;
  orderIndex: number;
  startedAt: number;
  finalizedAt: number | null;
  firstStep: number | null;
  lastStep: number | null;
  stepsByBoot: Map<string, Set<number>>;
  pieces: Map<number, StoredPiece>;
  aggregateByKind: Map<string, StoredPiece>;
  aggregateCoveredThrough: Map<string, number>;
  aggregateCoveredSeqs: Map<string, Set<number>>;
  turnCoveredThrough: number;
  aggregateCoveredRanges: IntRange[];
  unsequenced: Map<string, StoredPiece>;
  toolsByCallId: Map<string, StoredPiece>;
  coveredAuxiliarySeqs: Set<number>;
  ended: boolean;
  stopped: boolean;
  failed: boolean;
  saved: boolean;
  expectedPieces: number | null;
  turnEndPieceSeq: number | null;
  active: boolean;
  snapshotTruncated: boolean;
  snapshotFramesOmitted: number;
  snapshotOmittedFromSeq: number | null;
  snapshotOmittedToSeq: number | null;
  snapshotTruncatedReason: string | null;
};

export type IntRange = [number, number];

/** Add integer `value` to a sorted, disjoint, non-adjacent interval array. */
export function addCoveredInteger(ranges: IntRange[], value: number): void {
  if (!Number.isInteger(value) || value < 0) return;
  let lo = 0;
  let hi = ranges.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (ranges[mid]![1] + 1 < value) lo = mid + 1;
    else hi = mid;
  }
  if (lo < ranges.length && ranges[lo]![0] - 1 <= value) {
    if (value >= ranges[lo]![0] && value <= ranges[lo]![1]) return;
    if (value < ranges[lo]![0]) ranges[lo]![0] = value;
    else ranges[lo]![1] = value;
    while (lo + 1 < ranges.length && ranges[lo]![1] + 1 >= ranges[lo + 1]![0]) {
      ranges[lo]![1] = Math.max(ranges[lo]![1], ranges[lo + 1]![1]);
      ranges.splice(lo + 1, 1);
    }
    return;
  }
  ranges.splice(lo, 0, [value, value]);
}

/** Normalize a prefix `1..=prefix`, singleton IDs, and ranges into sorted merged disjoint intervals. */
function normalizeIntRanges(
  prefix: number,
  seqs: Iterable<number>,
  ranges: ReadonlyArray<IntRange>,
): IntRange[] {
  const all: IntRange[] = [];
  if (prefix > 0) all.push([1, prefix]);
  for (const s of seqs) {
    if (s > 0) all.push([s, s]);
  }
  for (const [s, e] of ranges) {
    if (s > 0 && e >= s) all.push([s, e]);
  }
  if (all.length <= 1) return all;
  all.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: IntRange[] = [[all[0]![0], all[0]![1]]];
  for (let i = 1; i < all.length; i += 1) {
    const [s, e] = all[i]!;
    const last = merged[merged.length - 1]!;
    if (s <= last[1] + 1) {
      if (e > last[1]) last[1] = e;
    } else {
      merged.push([s, e]);
    }
  }
  return merged;
}

/** Return true iff sorted merged `superset` covers every integer in sorted merged `subset`. */
function rangesContainAll(
  superset: ReadonlyArray<IntRange>,
  subset: ReadonlyArray<IntRange>,
): boolean {
  let j = 0;
  for (const [ss, se] of subset) {
    while (j < superset.length && superset[j]![1] < ss) j += 1;
    if (j >= superset.length || superset[j]![0] > ss || superset[j]![1] < se) {
      return false;
    }
  }
  return true;
}

/** Check whether integer `value` is covered by a sorted disjoint interval array. */
export function hasCoveredInteger(ranges: readonly IntRange[], value: number): boolean {
  if (!Number.isInteger(value) || value < 0) return false;
  let lo = 0;
  let hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const range = ranges[mid]!;
    if (value < range[0]) hi = mid - 1;
    else if (value > range[1]) lo = mid + 1;
    else return true;
  }
  return false;
}

/** Remove integer `value` from a sorted disjoint interval array (splitting if needed). */
export function removeCoveredInteger(ranges: IntRange[], value: number): void {
  let lo = 0;
  let hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const range = ranges[mid]!;
    if (value < range[0]) hi = mid - 1;
    else if (value > range[1]) lo = mid + 1;
    else {
      if (range[0] === value && range[1] === value) {
        ranges.splice(mid, 1);
      } else if (range[0] === value) {
        range[0] = value + 1;
      } else if (range[1] === value) {
        range[1] = value - 1;
      } else {
        const right: IntRange = [value + 1, range[1]];
        range[1] = value - 1;
        ranges.splice(mid + 1, 0, right);
      }
      return;
    }
  }
}

function isFailedTurnStatus(status: string): boolean {
  const norm = status.trim().toLowerCase();
  return (
    isStoppedTurnStatus(norm) ||
    norm === "failed" ||
    norm === "error" ||
    norm === "timeout" ||
    norm === "timed_out"
  );
}

const STOPPED_TEXT = "Stopped.";
const CLAUDE_STOPPED_WHILE_RUNNING_RE =
  /^\s*The user doesn't want to proceed with this tool use\b[\s\S]*\bstopped while running\b/i;
const HARNESS_STOPPED_TOOL_RE =
  /^\s*(?:The user doesn't want to proceed with this tool use\b|User rejected tool use\b|Tool use was cancelled\b|Tool execution aborted\b)/i;
const SAYS_STOPPED_RE =
  /\b(?:stopped|interrupted|cancelled|canceled|aborted)\b/i;

const NON_TURN_PIECE_KINDS = new Set([
  "text_preview",
  "text_preview_clear",
  "preview_clear",
  "commands",
  "agent_status",
  "queue",
  "status",
  "heartbeat",
]);

const TOOL_USE_KINDS = new Set(["tool_use", "tool_call", "toolCall"]);
const TOOL_RESULT_KINDS = new Set(["tool_result", "tool_call_update", "toolCallUpdate"]);
const TEXT_KINDS = new Set(["text", "assistant_text", "message"]);
const REASONING_KINDS = new Set(["thinking", "reasoning"]);

function asRecord(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

function asStr(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function asTrimmedNullable(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t.length > 0 ? t : null;
}

function asPositiveInt(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) && v >= 1 ? Math.floor(v) : null;
}

function asFiniteNum(v: unknown, fallback = 0): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

export function asTimestampMs(v: unknown): number {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string") {
    const parsed = Date.parse(v);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

function stringifyData(v: unknown): string {
  if (typeof v === "string") return v;
  if (v === null || v === undefined) return "";
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

function isEmptyToolArgs(args: string): boolean {
  const trimmed = args.trim();
  return trimmed.length === 0 || trimmed === "{}" || trimmed === "[]";
}

function pickBetterToolArgs(preferred: string, fallback: string): string {
  if (!isEmptyToolArgs(preferred)) return preferred;
  if (!isEmptyToolArgs(fallback)) return fallback;
  return preferred || fallback;
}

function extractToolText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    if (value.length === 0) return "";
    const parts: string[] = [];
    for (const item of value) {
      if (typeof item === "string") {
        parts.push(item);
        continue;
      }
      const obj = asRecord(item);
      if (!obj) continue;
      if (typeof obj.text === "string") {
        parts.push(obj.text);
        continue;
      }
      const nested = asRecord(obj.content);
      if (nested && typeof nested.text === "string") {
        parts.push(nested.text);
      }
    }
    if (parts.length > 0) return parts.join("");
    return stringifyData(value);
  }
  const obj = asRecord(value);
  if (obj) {
    if (typeof obj.text === "string") return obj.text;
    if (Object.keys(obj).length === 0) return "";
  }
  return stringifyData(value);
}

function extractToolOutput(
  payload: Record<string, unknown>,
  options?: { allowContentFallback?: boolean },
): string {
  const candidates: unknown[] = [payload.result, payload.output, payload.rawOutput];
  if (options?.allowContentFallback !== false) {
    candidates.push(payload.content, payload.text);
  }
  for (const candidate of candidates) {
    if (candidate === null || candidate === undefined) continue;
    const text = extractToolText(candidate);
    if (text) return text;
  }
  return "";
}

function isStoppedOutput(text: unknown, inStoppedTurn: boolean): boolean {
  if (typeof text !== "string") return false;
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (CLAUDE_STOPPED_WHILE_RUNNING_RE.test(trimmed)) return true;
  return inStoppedTurn && HARNESS_STOPPED_TOOL_RE.test(trimmed);
}

function isStoppedStatusText(text: unknown): boolean {
  if (typeof text !== "string") return false;
  const trimmed = text.trim();
  if (!trimmed) return false;
  return trimmed === STOPPED_TEXT || SAYS_STOPPED_RE.test(trimmed);
}

function normalizeToolStatusLocal(
  payload: Record<string, unknown>,
  hasResult: boolean,
  isResultPiece: boolean,
): string {
  const isError = payload.isError === true || payload.is_error === true;
  const raw = asStr(payload.status).trim().toLowerCase();
  if (raw === "stopped" || raw === "interrupted") return "stopped";
  if (
    isError ||
    raw === "error" ||
    raw === "failed" ||
    raw === "rejected" ||
    raw === "cancelled"
  ) {
    return "error";
  }
  if (
    raw === "in_progress" ||
    raw === "pending" ||
    raw === "running" ||
    raw === "started" ||
    raw === "queued"
  ) {
    return "running";
  }
  if (
    raw === "completed" ||
    raw === "done" ||
    raw === "succeeded" ||
    raw === "success" ||
    raw === "ok"
  ) {
    return "done";
  }
  if (raw === "unknown") return "unknown";
  if (isResultPiece || hasResult) return "done";
  return "running";
}

function mergeToolStatusLocal(current: string, incoming: string): string {
  if (current === "stopped" || incoming === "stopped") return "stopped";
  if (current === "error") return "error";
  if (current === "done" && incoming !== "error") return "done";
  return incoming || current;
}

function isStrictCompleteReceipt(
  outer: Record<string, unknown>,
  inner: Record<string, unknown>,
  payload: Record<string, unknown>,
): boolean {
  const dropped =
    outer.dropped === true || inner.dropped === true || payload.dropped === true;
  if (dropped) return false;
  const complete =
    typeof outer.complete === "boolean"
      ? outer.complete
      : typeof inner.complete === "boolean"
        ? inner.complete
        : typeof payload.complete === "boolean"
          ? payload.complete
          : null;
  if (complete !== true) return false;

  const expected =
    asPositiveInt(outer.expectedPieces) ??
    asPositiveInt(inner.expectedPieces) ??
    asPositiveInt(payload.expectedPieces);
  const rawExpected =
    outer.expectedPieces ?? inner.expectedPieces ?? payload.expectedPieces;
  if (rawExpected !== undefined && rawExpected !== null && expected === null) {
    return false;
  }

  const rawRecorded =
    outer.recordedPieces ?? inner.recordedPieces ?? payload.recordedPieces;
  if (rawRecorded !== undefined && rawRecorded !== null) {
    const recorded =
      typeof rawRecorded === "number" && Number.isFinite(rawRecorded)
        ? Math.floor(rawRecorded)
        : -1;
    if (recorded < 1) return false;
    if (expected !== null && recorded !== expected) return false;
  }

  for (const candidate of [outer.missingPieces, inner.missingPieces, payload.missingPieces]) {
    if (candidate === undefined || candidate === null) continue;
    if (!Array.isArray(candidate) || candidate.length > 0) return false;
  }
  return true;
}

function isStoppedTurnStatus(status: string): boolean {
  const norm = status.trim().toLowerCase();
  return (
    norm === "interrupted" ||
    norm === "cancelled" ||
    norm === "canceled" ||
    norm === "aborted" ||
    norm === "stopped"
  );
}

function toolsIdentical(
  a: StoredPiece["tool"] | undefined,
  b: StoredPiece["tool"] | undefined,
): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return (
    a.id === b.id &&
    a.name === b.name &&
    a.status === b.status &&
    a.args === b.args &&
    a.result === b.result
  );
}

export const LOADING_STEPS = "Some steps are missing. Lens is loading them.";
export const UNSAVED_STEPS = "Some steps weren't saved.";

const MAX_PENDING_AMBIGUOUS_WAL_FRAMES_PER_TURN = 2048;

export const BRIDGE_TURN_TABLE_DEFAULT_LIMIT = 300;
export const BRIDGE_TURN_TABLE_LARGE_LIMIT = 1200;
export const BRIDGE_TURN_TABLE_MAX_EVICTED_IDS = 2048;
const BRIDGE_TURN_TABLE_MAX_BOOT_SCOPES = 16;

type FinishedMessage = { kind: string; text: string; truncated: boolean };

/** What a person reads of a turn, one entry for each message and step. Notices are not messages. */
function finishedMessages(turn: RenderedTurn): FinishedMessage[] {
  const out: FinishedMessage[] = [];
  for (const segment of turn.segments) {
    if (segment.kind === "hole" || segment.systemLine || segment.turnFailed) continue;
    const text = segment.tool ? segment.tool.result : segment.text;
    if (!segment.tool && !text.trim()) continue;
    const kind = segment.tool ? `tool:${segment.tool.id}` : `${segment.role}:${segment.channel ?? "text"}`;
    const last = out.at(-1);
    // The parts of one answer stand in one row.
    if (last && !segment.tool && segment.role === "assistant" && last.kind === kind) {
      last.text += text;
      last.truncated ||= segment.truncated;
    } else out.push({ kind, text, truncated: segment.truncated });
  }
  return out;
}

export class BridgeTurnTable {
  private readonly agentId: string;
  private readonly sessionId: string;
  private readonly includeHelpers: boolean;
  private readonly onConflict: ((conflict: TurnPieceConflict) => void) | null;
  private readonly turns = new Map<string, InternalTurn>();
  private readonly earlyCompleteTurnIds = new Set<string>();
  private readonly evictedTurnIds = new Set<string>();
  private readonly evictedStepRangesByBoot = new Map<string, IntRange[]>();
  private readonly evictedStepsByTurnId = new Map<string, Array<{ bootId: string; step: number }>>();
  private readonly evictedMaxStepByBoot = new Map<string, number>();
  private readonly rewoundTurnIds = new Set<string>();
  private readonly ambiguousReplayTurnIds = new Set<string>();
  private readonly pendingAmbiguousWalFrames = new Map<
    string,
    { frames: Array<{ raw: Record<string, unknown>; step: number }>; overflowed: boolean }
  >();
  private readonly outstandingGapPieceRangesByTurn = new Map<string, IntRange[]>();
  private readonly outstandingGapTurnIds = new Set<string>();
  private pendingWalTurnOverflow = false;
  private evictedTurnMetaDropped = false;
  private evictedTurnCount = 0;
  private protectedTurnIds: ReadonlySet<string> | null = null;
  private protectedTurnIdsByOwner = new Map<string, Set<string>>();
  private windowLimit = BRIDGE_TURN_TABLE_DEFAULT_LIMIT;
  private nextOrderIndex = 1;

  constructor(options?: {
    agentId?: string;
    sessionId?: string;
    includeHelpers?: boolean;
    maxTurns?: number;
    protectedTurnIds?: ReadonlySet<string>;
    onConflict?: (conflict: TurnPieceConflict) => void;
  }) {
    this.agentId = (options?.agentId ?? "").trim();
    this.sessionId = (options?.sessionId ?? "").trim();
    this.includeHelpers = options?.includeHelpers === true;
    this.onConflict = options?.onConflict ?? null;
    this.protectedTurnIds = options?.protectedTurnIds ?? null;
    if (typeof options?.maxTurns === "number" && Number.isFinite(options.maxTurns) && options.maxTurns > 0) {
      this.windowLimit = Math.floor(options.maxTurns);
    }
  }

  /** Register on-screen/protected turn IDs that automatic eviction must keep.
   * When `ownerId` is provided, IDs are unioned across all active mounted views
   * and cleared only for that owner when replaced with null/empty. */
  setProtectedTurnIds(ids: ReadonlySet<string> | null, ownerId?: string): void {
    const owner = ownerId?.trim() || "__default__";
    if (!ids || ids.size === 0) {
      this.protectedTurnIdsByOwner.delete(owner);
    } else {
      this.protectedTurnIdsByOwner.set(owner, new Set(ids));
    }
    if (this.protectedTurnIdsByOwner.size === 0) {
      this.protectedTurnIds = null;
      return;
    }
    const merged = new Set<string>();
    for (const set of this.protectedTurnIdsByOwner.values()) {
      for (const id of set) merged.add(id);
    }
    this.protectedTurnIds = merged;
  }

  getWindowLimit(): number {
    return this.windowLimit;
  }

  setWindowLimit(limit: number): void {
    if (!Number.isFinite(limit) || limit <= 0) return;
    this.windowLimit = Math.floor(limit);
  }

  getEvictedTurnCount(): number {
    return this.evictedTurnCount;
  }

  getEvictedStepRanges(bootId = ""): readonly IntRange[] {
    return this.evictedStepRangesByBoot.get(bootId) ?? [];
  }

  getAmbiguousReplayTurnIds(): readonly string[] {
    return [...this.ambiguousReplayTurnIds];
  }

  getOverflowedPendingWalTurnIds(): readonly string[] {
    const out = new Set<string>(this.outstandingGapTurnIds);
    for (const [turnId, entry] of this.pendingAmbiguousWalFrames.entries()) {
      if (entry.overflowed) out.add(turnId);
    }
    for (const turnId of this.outstandingGapPieceRangesByTurn.keys()) {
      out.add(turnId);
    }
    return [...out];
  }

  // A live end (even with a receipt) is not a read of the final recording.
  // Never start polling for old, saved-only gaps. Prefer the running turn.
  unresolvedLiveGap(turnId?: string): RenderedTurn | undefined {
    let ended: RenderedTurn | undefined;
    for (const turn of this.turns.values()) {
      if (turnId && turn.turnId !== turnId) continue;
      if (turn.historyFinalized || ((turn.ended || turn.saved) && !turn.endedOnBridge)) continue;
      const rendered = this.renderInternalTurn(turn);
      if (!rendered.holes.length) continue;
      if (!turn.ended) return rendered;
      if (!ended || rendered.startedAt > ended.startedAt) ended = rendered;
    }
    return ended;
  }

  snapshotGapIds(): string[] {
    // A recording receipt alone cannot fill missing text in the renderer.
    const ids: string[] = [];
    for (const turn of this.turns.values()) {
      if (turn.snapshotTruncated) ids.push(turn.turnId);
    }
    return ids;
  }

  hasOutstandingWalGap(): boolean {
    return (
      this.pendingWalTurnOverflow ||
      this.outstandingGapTurnIds.size > 0 ||
      this.outstandingGapPieceRangesByTurn.size > 0
    );
  }

  private recordOutstandingPieceGap(turnId: string, pieceSeq: number | null): void {
    if (pieceSeq === null) {
      this.outstandingGapTurnIds.delete(turnId);
      this.outstandingGapTurnIds.add(turnId);
      while (this.outstandingGapTurnIds.size > BRIDGE_TURN_TABLE_MAX_EVICTED_IDS) {
        const oldest = this.outstandingGapTurnIds.values().next().value;
        if (oldest === undefined) break;
        this.outstandingGapTurnIds.delete(oldest);
        this.pendingWalTurnOverflow = true;
      }
      return;
    }
    let ranges = this.outstandingGapPieceRangesByTurn.get(turnId);
    if (!ranges) {
      ranges = [];
      this.outstandingGapPieceRangesByTurn.set(turnId, ranges);
      while (this.outstandingGapPieceRangesByTurn.size > BRIDGE_TURN_TABLE_MAX_EVICTED_IDS) {
        const oldest = this.outstandingGapPieceRangesByTurn.keys().next().value;
        if (oldest === undefined) break;
        this.outstandingGapPieceRangesByTurn.delete(oldest);
        this.pendingWalTurnOverflow = true;
      }
    }
    addCoveredInteger(ranges, pieceSeq);
  }

  private recordBucketAsOutstandingGap(
    turnId: string,
    bucket: { frames: Array<{ raw: Record<string, unknown>; step: number }>; overflowed: boolean },
  ): void {
    let recordedAnySeq = false;
    for (const entry of bucket.frames) {
      const inner = asRecord(entry.raw.data) ?? entry.raw;
      const payload = asRecord(inner.payload) ?? asRecord(entry.raw.payload) ?? inner;
      const seq = asPositiveInt(inner.pieceSeq ?? entry.raw.pieceSeq ?? payload.pieceSeq);
      if (seq !== null) {
        this.recordOutstandingPieceGap(turnId, seq);
        recordedAnySeq = true;
      }
    }
    if (!recordedAnySeq || bucket.overflowed) {
      this.outstandingGapTurnIds.delete(turnId);
      this.outstandingGapTurnIds.add(turnId);
      while (this.outstandingGapTurnIds.size > BRIDGE_TURN_TABLE_MAX_EVICTED_IDS) {
        const oldestGap = this.outstandingGapTurnIds.values().next().value;
        if (oldestGap === undefined) break;
        this.outstandingGapTurnIds.delete(oldestGap);
        this.pendingWalTurnOverflow = true;
      }
    }
  }

  private clearOutstandingPieceGap(turnId: string, pieceSeq: number | null): void {
    if (pieceSeq === null) return;
    const ranges = this.outstandingGapPieceRangesByTurn.get(turnId);
    if (!ranges) return;
    removeCoveredInteger(ranges, pieceSeq);
    if (ranges.length === 0) {
      this.outstandingGapPieceRangesByTurn.delete(turnId);
    }
  }

  private collectCoveredPieceSeqs(turn: InternalTurn | undefined): Set<number> {
    const covered = new Set<number>();
    if (!turn) return covered;
    for (const [seq, piece] of turn.pieces.entries()) {
      covered.add(seq);
      for (const extra of piece.coveredSeqs) {
        covered.add(extra);
      }
    }
    for (const extra of turn.coveredAuxiliarySeqs) {
      covered.add(extra);
    }
    return covered;
  }

  private extractFramePieceSeq(raw: Record<string, unknown>): number | null {
    const inner = asRecord(raw.data) ?? raw;
    const payload = asRecord(inner.payload) ?? asRecord(raw.payload) ?? inner;
    return asPositiveInt(inner.pieceSeq ?? raw.pieceSeq ?? payload.pieceSeq);
  }

  /**
   * Reconcile preserved ambiguous rotated WAL frames against durable history.
   * Turns confirmed authoritative (`saved && finalizedAt !== null`) or outside
   * `this.turns` in `knownHistoryTurnIds` are dropped as duplicates; incomplete
   * history turns merge uncovered pending pieces instead of dropping by ID alone.
   * Turns absent from durable history (when `complete` is true or newer than
   * `minHistoryStep`) are restored into `this.turns` so unseen unsaved WAL
   * work never disappears.
   */
  reconcilePendingWal(
    knownHistoryTurnIds: ReadonlySet<string>,
    options?: { complete?: boolean; minHistoryStep?: number | null },
  ): { applied: number; dropped: number; overflowedTurnIds: string[]; needsWalReplay: boolean } {
    if (this.pendingAmbiguousWalFrames.size === 0 && !this.pendingWalTurnOverflow) {
      return { applied: 0, dropped: 0, overflowedTurnIds: [], needsWalReplay: false };
    }
    let applied = 0;
    let dropped = 0;
    const overflowedTurnIds: string[] = [];
    const needsWalReplayFromTurnEviction = this.pendingWalTurnOverflow;
    this.pendingWalTurnOverflow = false;
    const minStep =
      typeof options?.minHistoryStep === "number" && Number.isFinite(options.minHistoryStep)
        ? options.minHistoryStep
        : null;
    for (const [turnId, bucket] of [...this.pendingAmbiguousWalFrames.entries()]) {
      if (knownHistoryTurnIds.has(turnId)) {
        const existingTurn = this.turns.get(turnId);
        const existingIncomplete =
          existingTurn !== undefined && !(existingTurn.saved && existingTurn.finalizedAt !== null);
        if (!existingIncomplete) {
          this.pendingAmbiguousWalFrames.delete(turnId);
          this.ambiguousReplayTurnIds.delete(turnId);
          dropped += 1;
          continue;
        }
        if (bucket.overflowed) {
          overflowedTurnIds.push(turnId);
          this.recordBucketAsOutstandingGap(turnId, { frames: [], overflowed: true });
        }
        this.pendingAmbiguousWalFrames.delete(turnId);
        this.ambiguousReplayTurnIds.delete(turnId);
        const covered = this.collectCoveredPieceSeqs(existingTurn);
        for (const entry of bucket.frames) {
          const seq = this.extractFramePieceSeq(entry.raw);
          if (seq !== null && covered.has(seq)) continue;
          if (this.addLiveFrame(entry.raw, "live")) {
            applied += 1;
          }
        }
        continue;
      }
      const provenMissing =
        options?.complete === true ||
        (minStep !== null && bucket.frames.some((entry) => entry.step > minStep));
      if (!provenMissing) continue;
      if (bucket.overflowed) {
        overflowedTurnIds.push(turnId);
      }
      this.pendingAmbiguousWalFrames.delete(turnId);
      this.ambiguousReplayTurnIds.delete(turnId);
      for (const entry of bucket.frames) {
        if (this.addLiveFrame(entry.raw, "live")) {
          applied += 1;
        }
      }
    }
    const needsWalReplay = needsWalReplayFromTurnEviction || overflowedTurnIds.length > 0;
    return { applied, dropped, overflowedTurnIds, needsWalReplay };
  }

  /**
   * Explicit clear ONLY for operator rewind or full page reload.
   * Never invoked on new daemon boot, socket reconnect, pane close, or another turn.
   */
  clearAll(_reason: "rewind" | "full_reload"): void {
    this.turns.clear();
    this.earlyCompleteTurnIds.clear();
    this.evictedTurnIds.clear();
    this.evictedStepRangesByBoot.clear();
    this.evictedStepsByTurnId.clear();
    this.evictedMaxStepByBoot.clear();
    this.rewoundTurnIds.clear();
    this.ambiguousReplayTurnIds.clear();
    this.pendingAmbiguousWalFrames.clear();
    this.outstandingGapPieceRangesByTurn.clear();
    this.outstandingGapTurnIds.clear();
    this.pendingWalTurnOverflow = false;
    this.evictedTurnMetaDropped = false;
    this.evictedTurnCount = 0;
  }

  /** Remove one specific turn on explicit operator rewind and invalidate only its own coverage. */
  removeTurn(turnId: string, _reason: "rewind"): boolean {
    const clean = turnId.trim();
    if (!clean) return false;
    this.earlyCompleteTurnIds.delete(clean);
    this.ambiguousReplayTurnIds.delete(clean);
    this.pendingAmbiguousWalFrames.delete(clean);
    this.outstandingGapPieceRangesByTurn.delete(clean);
    this.outstandingGapTurnIds.delete(clean);
    this.rewoundTurnIds.delete(clean);
    this.rewoundTurnIds.add(clean);
    while (this.rewoundTurnIds.size > BRIDGE_TURN_TABLE_MAX_EVICTED_IDS) {
      const oldest = this.rewoundTurnIds.values().next().value;
      if (oldest === undefined) break;
      this.rewoundTurnIds.delete(oldest);
    }
    const evictedMeta = this.evictedStepsByTurnId.get(clean);
    if (evictedMeta) {
      for (const entry of evictedMeta) {
        const ranges = this.evictedStepRangesByBoot.get(entry.bootId);
        if (!ranges) continue;
        removeCoveredInteger(ranges, entry.step);
        if (ranges.length === 0) this.evictedStepRangesByBoot.delete(entry.bootId);
      }
      this.evictedStepsByTurnId.delete(clean);
    }
    this.evictedTurnIds.delete(clean);
    const existing = this.turns.get(clean);
    if (existing) {
      for (const [bootId, steps] of existing.stepsByBoot.entries()) {
        const ranges = this.evictedStepRangesByBoot.get(bootId);
        if (!ranges) continue;
        for (const step of steps) removeCoveredInteger(ranges, step);
        if (ranges.length === 0) this.evictedStepRangesByBoot.delete(bootId);
      }
    }
    return this.turns.delete(clean);
  }

  private rememberEvictedTurn(turn: InternalTurn): void {
    this.rewoundTurnIds.delete(turn.turnId);
    this.ambiguousReplayTurnIds.delete(turn.turnId);
    this.pendingAmbiguousWalFrames.delete(turn.turnId);
    this.evictedTurnIds.delete(turn.turnId);
    this.evictedTurnIds.add(turn.turnId);
    while (this.evictedTurnIds.size > BRIDGE_TURN_TABLE_MAX_EVICTED_IDS) {
      const oldest = this.evictedTurnIds.values().next().value;
      if (oldest === undefined) break;
      this.evictedTurnIds.delete(oldest);
      this.evictedTurnMetaDropped = true;
    }
    const entries: Array<{ bootId: string; step: number }> = [];
    for (const [bootId, steps] of turn.stepsByBoot.entries()) {
      for (const step of steps) {
        entries.push({ bootId, step });
      }
    }
    if (entries.length > 0) {
      for (const entry of entries) {
        const prevMax = this.evictedMaxStepByBoot.get(entry.bootId) ?? 0;
        if (entry.step > prevMax) {
          this.evictedMaxStepByBoot.set(entry.bootId, entry.step);
        }
        let ranges = this.evictedStepRangesByBoot.get(entry.bootId);
        if (!ranges) {
          ranges = [];
          this.evictedStepRangesByBoot.set(entry.bootId, ranges);
          while (this.evictedStepRangesByBoot.size > BRIDGE_TURN_TABLE_MAX_BOOT_SCOPES) {
            const oldestBoot = this.evictedStepRangesByBoot.keys().next().value;
            if (oldestBoot === undefined) break;
            this.evictedStepRangesByBoot.delete(oldestBoot);
            this.evictedTurnMetaDropped = true;
          }
        }
        addCoveredInteger(ranges, entry.step);
        while (ranges.length > BRIDGE_TURN_TABLE_MAX_EVICTED_IDS) {
          ranges.shift();
          this.evictedTurnMetaDropped = true;
        }
      }
      this.evictedStepsByTurnId.delete(turn.turnId);
      this.evictedStepsByTurnId.set(turn.turnId, entries);
      while (this.evictedStepsByTurnId.size > BRIDGE_TURN_TABLE_MAX_EVICTED_IDS) {
        const oldest = this.evictedStepsByTurnId.keys().next().value;
        if (oldest === undefined) break;
        this.evictedStepsByTurnId.delete(oldest);
        this.evictedTurnMetaDropped = true;
      }
    }
  }

  private isTurnEvictable(turn: InternalTurn): boolean {
    if (!turn.saved || !turn.ended || turn.active || turn.failed || turn.stopped) return false;
    for (const p of turn.pieces.values()) {
      if (p.pieceKind === "turn_error" || p.turnFailed) return false;
    }
    for (const p of turn.unsequenced.values()) {
      if (p.pieceKind === "turn_error" || p.turnFailed) return false;
    }
    const covered = new Set<number>();
    let upper = 0;
    for (const [seq, p] of turn.pieces.entries()) {
      covered.add(seq);
      if (seq > upper) upper = seq;
      for (const extra of p.coveredSeqs) {
        covered.add(extra);
        if (extra > upper) upper = extra;
      }
    }
    for (const extra of turn.coveredAuxiliarySeqs) {
      covered.add(extra);
      if (extra > upper) upper = extra;
    }
    if (turn.turnEndPieceSeq !== null) {
      covered.add(turn.turnEndPieceSeq);
      if (turn.turnEndPieceSeq > upper) upper = turn.turnEndPieceSeq;
    }
    if (turn.expectedPieces !== null && turn.expectedPieces > upper) {
      upper = turn.expectedPieces;
    }
    for (let seq = 1; seq <= upper; seq += 1) {
      if (!covered.has(seq)) return false;
    }
    return true;
  }

  /**
   * Evict oldest Nexus-confirmed saved, ended, hole-free, non-failed turns
   * strictly outside the newest `limit` turns and `protectedTurnIds`.
   * Running, unsaved, failed, stopped, hole-bearing, and on-screen turns are never evicted.
   */
  evictSavedTurnsBeyond(
    limit = this.windowLimit,
    protectedTurnIds?: ReadonlySet<string>,
  ): string[] {
    const cap = Math.max(1, Math.floor(limit));
    if (this.turns.size <= cap) return [];
    const ordered = this.orderedInternalTurns();
    const candidatesEnd = ordered.length - cap;
    // Always union registered viewport protection with caller-supplied window
    // protection so paging never overrides visible turn IDs.
    let effectiveProtected: ReadonlySet<string> | null = this.protectedTurnIds;
    if (protectedTurnIds && protectedTurnIds.size > 0) {
      if (this.protectedTurnIds && this.protectedTurnIds.size > 0) {
        const merged = new Set<string>(this.protectedTurnIds);
        for (const id of protectedTurnIds) merged.add(id);
        effectiveProtected = merged;
      } else {
        effectiveProtected = protectedTurnIds;
      }
    }
    const evicted: string[] = [];
    for (let i = 0; i < candidatesEnd; i += 1) {
      const turn = ordered[i]!;
      if (effectiveProtected?.has(turn.turnId) || !this.isTurnEvictable(turn)) {
        continue;
      }
      this.turns.delete(turn.turnId);
      this.earlyCompleteTurnIds.delete(turn.turnId);
      this.rememberEvictedTurn(turn);
      this.evictedTurnCount += 1;
      evicted.push(turn.turnId);
    }
    // When reading deeply scrolled-up pages (older turns explicitly protected),
    // trim far-off newer non-protected evictable turns so total count stays <= cap.
    if (this.turns.size > cap && effectiveProtected && effectiveProtected.size > 0) {
      for (let i = ordered.length - 1; i >= candidatesEnd && this.turns.size > cap; i -= 1) {
        const turn = ordered[i]!;
        if (effectiveProtected.has(turn.turnId) || !this.isTurnEvictable(turn)) {
          continue;
        }
        this.turns.delete(turn.turnId);
        this.earlyCompleteTurnIds.delete(turn.turnId);
        this.rememberEvictedTurn(turn);
        this.evictedTurnCount += 1;
        evicted.push(turn.turnId);
      }
    }
    return evicted;
  }

  turnCount(): number {
    return this.turns.size;
  }

  /** A saved-only historical gap is not a reason to keep reading the head. */
  unconfirmedLiveEnd(): string | null {
    let latest: InternalTurn | undefined;
    for (const turn of this.turns.values()) {
      if (turn.endedOnBridge && turn.ended && !turn.saved &&
          (!latest || turn.orderIndex > latest.orderIndex)) latest = turn;
    }
    return latest?.turnId ?? null;
  }

  unsavedTurnCount(): number {
    let count = 0;
    for (const turn of this.turns.values()) {
      if (!turn.saved) count += 1;
    }
    return count;
  }

  hasTurn(turnId: string): boolean {
    return this.turns.has(turnId.trim());
  }

  /** Return true iff at least one turn in the table is actively streaming (not yet ended by its own turn_end). */
  isTurnActive(): boolean {
    for (const turn of this.turns.values()) {
      if (turn.active && !turn.ended) return true;
    }
    return false;
  }

  /** Return the most recent active (non-ended) turnId, or null. */
  activeTurnId(): string | null {
    let best: InternalTurn | null = null;
    for (const turn of this.turns.values()) {
      if (!turn.active || turn.ended) continue;
      if (!best || turn.orderIndex > best.orderIndex) {
        best = turn;
      }
    }
    return best ? best.turnId : null;
  }

  private hasPactPiece(turn: InternalTurn): boolean {
    for (const p of turn.pieces.values()) {
      if (p.source === "pact") return true;
    }
    for (const p of turn.unsequenced.values()) {
      if (p.source === "pact") return true;
    }
    return false;
  }

  private turnMatchesSavedIds(turn: InternalTurn, watermark: SavedTurnsWatermark): boolean {
    // Turns in BridgeTurnTable always carry an explicit turnId and are pruned
    // ONLY when confirmed explicitly complete and non-dropped by ID (never by clock/time).
    return watermark.completeTurnIds.has(turn.turnId);
  }

  /**
   * Drop unsaved live/snapshot turns ONLY when confirmed complete and non-dropped
   * by ID in saved PACT history. Never removes turns by time or by newer turns.
   */
  pruneStaleLiveTurns(watermark: SavedTurnsWatermark): string[] {
    const pruned: string[] = [];
    for (const [turnId, turn] of [...this.turns.entries()]) {
      if (turn.saved) continue;
      // Preserve incomplete PACT turns (`complete: false`) merged with live/snapshot pieces.
      if (this.hasPactPiece(turn)) continue;
      if (!this.turnMatchesSavedIds(turn, watermark)) continue;

      this.turns.delete(turnId);
      this.earlyCompleteTurnIds.delete(turnId);
      this.rememberEvictedTurn(turn);
      pruned.push(turnId);
    }

    // Also drop pending ambiguous buckets that are now confirmed explicitly complete by ID.
    if (this.pendingAmbiguousWalFrames.size > 0) {
      for (const turnId of [...this.pendingAmbiguousWalFrames.keys()]) {
        if (watermark.completeTurnIds.has(turnId)) {
          this.pendingAmbiguousWalFrames.delete(turnId);
          this.ambiguousReplayTurnIds.delete(turnId);
          this.evictedTurnIds.add(turnId);
        }
      }
    }

    return pruned;
  }

  /** Drops ended turns of the live stream that the record has under another ID. */
  dropFinishedPreviews(isRecorded: (turn: RenderedTurn) => boolean): number {
    let dropped = 0;
    for (const [turnId, turn] of [...this.turns]) {
      if (turn.saved || !turn.ended || this.hasPactPiece(turn) || !isRecorded(this.renderInternalTurn(turn))) continue;
      this.turns.delete(turnId);
      this.earlyCompleteTurnIds.delete(turnId);
      this.rememberEvictedTurn(turn);
      dropped++;
    }
    return dropped;
  }

  private getOrCreateTurn(turnId: string, startedAt: number, step: number | null, bootId = ""): InternalTurn {
    let turn = this.turns.get(turnId);
    if (!turn) {
      const stepsByBoot = new Map<string, Set<number>>();
      if (step !== null && step > 0) {
        stepsByBoot.set(bootId, new Set([step]));
      }
      turn = {
        turnId,
        orderIndex: this.nextOrderIndex++,
        startedAt,
        finalizedAt: null,
        firstStep: step,
        lastStep: step,
        stepsByBoot,
        pieces: new Map(),
        aggregateByKind: new Map(),
        aggregateCoveredThrough: new Map(),
        aggregateCoveredSeqs: new Map(),
        turnCoveredThrough: 0,
        aggregateCoveredRanges: [],
        unsequenced: new Map(),
        toolsByCallId: new Map(),
        coveredAuxiliarySeqs: new Set(),
        ended: false,
        stopped: false,
        failed: false,
        continuesBefore: false,
        durablePage: false,
        saved: this.earlyCompleteTurnIds.delete(turnId),
        expectedPieces: null,
        turnEndPieceSeq: null,
        active: false,
        snapshotTruncated: false,
        snapshotFramesOmitted: 0,
        snapshotOmittedFromSeq: null,
        snapshotOmittedToSeq: null,
        snapshotTruncatedReason: null,
      };
      this.turns.set(turnId, turn);
    } else {
      if (startedAt > 0 && (turn.startedAt === 0 || startedAt < turn.startedAt)) {
        turn.startedAt = startedAt;
      }
      if (step !== null && step > 0) {
        let bootSteps = turn.stepsByBoot.get(bootId);
        if (!bootSteps) {
          bootSteps = new Set<number>();
          turn.stepsByBoot.set(bootId, bootSteps);
        }
        bootSteps.add(step);
        turn.firstStep = turn.firstStep === null ? step : Math.min(turn.firstStep, step);
        turn.lastStep = turn.lastStep === null ? step : Math.max(turn.lastStep, step);
      }
    }
    return turn;
  }

  private recordConflict(conflict: TurnPieceConflict): void {
    if (this.onConflict) {
      this.onConflict(conflict);
    } else if (typeof console !== "undefined" && typeof console.warn === "function") {
      console.warn("[lens.bridgeTurnTable] piece conflict", conflict);
    }
  }

  private findCoveringPactPiece(turn: InternalTurn, seq: number): StoredPiece | null {
    for (const existing of turn.pieces.values()) {
      if (existing.source !== "pact") continue;
      if (existing.pieceSeq === seq || existing.coveredSeqs.includes(seq)) {
        return existing;
      }
    }
    return null;
  }

  private upsertSequencedPiece(turn: InternalTurn, incoming: StoredPiece): boolean {
    const seq = incoming.pieceSeq;
    if (seq === null) return false;

    // 1. Late single piece (from live, WAL, snapshot, OR incomplete PACT) whose seq is already covered
    //    by a recorded ("pact") merged range [s1, s2, ...]: NEVER insert into the covered range or double text.
    //    Exception: an explicit same-block full expansion from PACT (`session.history.block`) whose response
    //    omitted `pieceSeqs` upgrades the truncated merged block in place while preserving its coveredSeqs.
    if (incoming.coveredSeqs.length <= 1) {
      const coveringPact = this.findCoveringPactPiece(turn, seq);
      if (coveringPact && coveringPact.coveredSeqs.length > 1) {
        const isSameBlockFullExpansion =
          incoming.source === "pact" &&
          coveringPact.pieceSeq === seq &&
          Boolean(coveringPact.blockId) &&
          coveringPact.blockId === incoming.blockId &&
          coveringPact.pieceKind === incoming.pieceKind &&
          coveringPact.role === incoming.role &&
          coveringPact.channel === incoming.channel &&
          coveringPact.truncated &&
          !incoming.truncated;
        if (isSameBlockFullExpansion) {
          if (!coveringPact.tool && !incoming.tool && incoming.text.length >= coveringPact.text.length) {
            coveringPact.text = incoming.text;
            coveringPact.truncated = false;
            coveringPact.fullBytes = incoming.fullBytes ?? coveringPact.fullBytes;
            if (incoming.finished) coveringPact.finished = true;
            return true;
          }
          if (
            coveringPact.tool &&
            incoming.tool &&
            coveringPact.tool.id === incoming.tool.id &&
            incoming.tool.result.length >= coveringPact.tool.result.length
          ) {
            coveringPact.tool = {
              ...coveringPact.tool,
              name: incoming.tool.name !== "tool" ? incoming.tool.name : coveringPact.tool.name,
              args: incoming.tool.args || coveringPact.tool.args,
              result: incoming.tool.result,
            };
            coveringPact.truncated = false;
            coveringPact.fullBytes = incoming.fullBytes ?? coveringPact.fullBytes;
            if (incoming.finished) coveringPact.finished = true;
            turn.toolsByCallId.set(coveringPact.tool.id, coveringPact);
            return true;
          }
        }
        if (coveringPact.tool && incoming.tool && coveringPact.tool.id === incoming.tool.id) {
          if (
            coveringPact.tool.result.length > 0 &&
            incoming.tool.result.length > 0 &&
            coveringPact.tool.result !== incoming.tool.result
          ) {
            this.recordConflict({
              turnId: turn.turnId,
              pieceSeq: seq,
              existingSource: "pact",
              incomingSource: incoming.source,
              winner: "pact",
              reason: "tool_result_mismatch",
            });
          }
        } else if (
          coveringPact.pieceKind !== incoming.pieceKind ||
          coveringPact.role !== incoming.role ||
          coveringPact.channel !== incoming.channel ||
          (!coveringPact.truncated &&
            incoming.text.length > 0 &&
            !coveringPact.text.includes(incoming.text))
        ) {
          this.recordConflict({
            turnId: turn.turnId,
            pieceSeq: seq,
            existingSource: "pact",
            incomingSource: incoming.source,
            winner: "pact",
            reason: "content_mismatch",
          });
        }
        return false;
      }
    }

    // 2. Recorded ("pact") piece covering multiple pieceSeqs (e.g. merged deltas [1, 2, ...] on a complete turn):
    //    subsume all covered single pieces (both non-pact and incomplete PACT) so text is never doubled,
    //    upgrade truncated preview -> full expanded text, and never downgrade full text to a truncated preview.
    if (incoming.source === "pact" && incoming.coveredSeqs.length > 1) {
      const existingAtSeq = turn.pieces.get(seq);
      const sameCoveredRange =
        existingAtSeq !== undefined &&
        existingAtSeq.source === "pact" &&
        existingAtSeq.pieceKind === incoming.pieceKind &&
        existingAtSeq.role === incoming.role &&
        existingAtSeq.channel === incoming.channel &&
        existingAtSeq.coveredSeqs.length === incoming.coveredSeqs.length &&
        existingAtSeq.coveredSeqs.every((v, idx) => v === incoming.coveredSeqs[idx]);

      if (sameCoveredRange && existingAtSeq) {
        if (existingAtSeq.text === incoming.text && toolsIdentical(existingAtSeq.tool, incoming.tool)) {
          let changed = false;
          if (existingAtSeq.truncated && !incoming.truncated) {
            existingAtSeq.truncated = false;
            existingAtSeq.fullBytes = incoming.fullBytes ?? existingAtSeq.fullBytes;
            changed = true;
          }
          if (!existingAtSeq.blockId && incoming.blockId) {
            existingAtSeq.blockId = incoming.blockId;
            changed = true;
          }
          if (incoming.finished && !existingAtSeq.finished) {
            existingAtSeq.finished = true;
            changed = true;
          }
          return changed;
        }
        if (!existingAtSeq.tool && !incoming.tool) {
          const incomingWins =
            (existingAtSeq.truncated && !incoming.truncated) ||
            (incoming.text.length > existingAtSeq.text.length &&
              !(incoming.truncated && !existingAtSeq.truncated));
          if (incomingWins) {
            if (!existingAtSeq.truncated && !incoming.text.startsWith(existingAtSeq.text)) {
              this.recordConflict({
                turnId: turn.turnId,
                pieceSeq: seq,
                existingSource: "pact",
                incomingSource: "pact",
                winner: "pact",
                reason: "content_mismatch",
              });
            }
            existingAtSeq.text = incoming.text;
            existingAtSeq.truncated = incoming.truncated;
            existingAtSeq.fullBytes = incoming.fullBytes ?? existingAtSeq.fullBytes;
            if (incoming.blockId) existingAtSeq.blockId = incoming.blockId;
            if (incoming.finished) existingAtSeq.finished = true;
            return true;
          }
          if (!incoming.truncated && !existingAtSeq.text.startsWith(incoming.text)) {
            this.recordConflict({
              turnId: turn.turnId,
              pieceSeq: seq,
              existingSource: "pact",
              incomingSource: "pact",
              winner: "pact",
              reason: "content_mismatch",
            });
          }
          return false;
        }
        if (existingAtSeq.tool && incoming.tool && existingAtSeq.tool.id === incoming.tool.id) {
          const incomingWins =
            (existingAtSeq.truncated && !incoming.truncated) ||
            (incoming.tool.result.length > existingAtSeq.tool.result.length &&
              !(incoming.truncated && !existingAtSeq.truncated));
          const isTruncatedPrefix =
            (existingAtSeq.truncated && incoming.tool.result.startsWith(existingAtSeq.tool.result)) ||
            (incoming.truncated && existingAtSeq.tool.result.startsWith(incoming.tool.result));
          if (
            !isTruncatedPrefix &&
            existingAtSeq.tool.result.length > 0 &&
            incoming.tool.result.length > 0 &&
            existingAtSeq.tool.result !== incoming.tool.result
          ) {
            this.recordConflict({
              turnId: turn.turnId,
              pieceSeq: seq,
              existingSource: "pact",
              incomingSource: "pact",
              winner: "pact",
              reason: "tool_result_mismatch",
            });
          }
          if (incomingWins) {
            const mergedStatus = mergeToolStatusLocal(existingAtSeq.tool.status, incoming.tool.status);
            const mergedResult = incoming.tool.result || existingAtSeq.tool.result;
            existingAtSeq.tool = {
              id: existingAtSeq.tool.id,
              name: incoming.tool.name !== "tool" ? incoming.tool.name : existingAtSeq.tool.name,
              args: incoming.tool.args || existingAtSeq.tool.args,
              result:
                mergedStatus === "stopped" && isStoppedOutput(mergedResult, true)
                  ? ""
                  : mergedResult,
              status: mergedStatus,
            };
            existingAtSeq.truncated = incoming.truncated;
            existingAtSeq.fullBytes = incoming.fullBytes ?? existingAtSeq.fullBytes;
            if (incoming.blockId) existingAtSeq.blockId = incoming.blockId;
            if (incoming.finished) existingAtSeq.finished = true;
            turn.toolsByCallId.set(existingAtSeq.tool.id, existingAtSeq);
            return true;
          }
          return false;
        }
      }

      const coveredExisting: StoredPiece[] = [];
      for (const coveredSeq of incoming.coveredSeqs) {
        const prev = turn.pieces.get(coveredSeq);
        if (prev && prev.coveredSeqs.length <= 1) {
          coveredExisting.push(prev);
        }
      }

      if (coveredExisting.length > 0) {
        if (incoming.tool) {
          for (const prev of coveredExisting) {
            if (!prev.tool || prev.tool.id !== incoming.tool.id) {
              this.recordConflict({
                turnId: turn.turnId,
                pieceSeq: prev.pieceSeq ?? seq,
                existingSource: prev.source,
                incomingSource: "pact",
                winner: "pact",
                reason: "content_mismatch",
              });
            } else if (
              prev.tool.result.length > 0 &&
              incoming.tool.result.length > 0 &&
              prev.tool.result !== incoming.tool.result
            ) {
              this.recordConflict({
                turnId: turn.turnId,
                pieceSeq: prev.pieceSeq ?? seq,
                existingSource: prev.source,
                incomingSource: "pact",
                winner: "pact",
                reason: "tool_result_mismatch",
              });
            }
          }
        } else {
          const allSameMeta = coveredExisting.every(
            (p) =>
              p.pieceKind === incoming.pieceKind &&
              p.role === incoming.role &&
              p.channel === incoming.channel,
          );
          if (allSameMeta && coveredExisting.length === incoming.coveredSeqs.length) {
            const joined = coveredExisting.map((p) => p.text).join("");
            const allExistingPactUntruncated =
              incoming.truncated &&
              coveredExisting.every((p) => p.source === "pact" && !p.truncated) &&
              joined.length > incoming.text.length &&
              joined.startsWith(incoming.text);
            if (allExistingPactUntruncated) {
              incoming.text = joined;
              incoming.truncated = false;
            } else if (joined !== incoming.text && !(incoming.truncated && joined.startsWith(incoming.text))) {
              this.recordConflict({
                turnId: turn.turnId,
                pieceSeq: seq,
                existingSource: coveredExisting[0]!.source,
                incomingSource: "pact",
                winner: "pact",
                reason: "content_mismatch",
              });
            }
          } else {
            let pos = 0;
            const firstCovered = incoming.coveredSeqs[0]!;
            const lastCovered = incoming.coveredSeqs[incoming.coveredSeqs.length - 1]!;
            for (const prev of coveredExisting) {
              const pSeq = prev.pieceSeq ?? seq;
              if (
                prev.pieceKind !== incoming.pieceKind ||
                prev.role !== incoming.role ||
                prev.channel !== incoming.channel
              ) {
                this.recordConflict({
                  turnId: turn.turnId,
                  pieceSeq: pSeq,
                  existingSource: prev.source,
                  incomingSource: "pact",
                  winner: "pact",
                  reason: "content_mismatch",
                });
                continue;
              }
              if (prev.text.length === 0 || incoming.truncated) continue;
              const idx = incoming.text.indexOf(prev.text, pos);
              const edgeMismatch =
                (pSeq === firstCovered && !incoming.text.startsWith(prev.text)) ||
                (pSeq === lastCovered && !incoming.text.endsWith(prev.text));
              if (idx === -1 || edgeMismatch) {
                this.recordConflict({
                  turnId: turn.turnId,
                  pieceSeq: pSeq,
                  existingSource: prev.source,
                  incomingSource: "pact",
                  winner: "pact",
                  reason: "content_mismatch",
                });
              } else {
                pos = idx + prev.text.length;
              }
            }
          }
        }
      }

      for (const coveredSeq of incoming.coveredSeqs) {
        if (coveredSeq !== seq) {
          turn.pieces.delete(coveredSeq);
        }
      }
      turn.pieces.set(seq, incoming);
      if (incoming.tool) {
        // Ensure canonical tool index points to the surviving PACT piece (preserving args/name if missing).
        const prevIndexed = turn.toolsByCallId.get(incoming.tool.id);
        if (prevIndexed && prevIndexed !== incoming && prevIndexed.tool) {
          incoming.tool = {
            id: incoming.tool.id,
            name: incoming.tool.name !== "tool" ? incoming.tool.name : prevIndexed.tool.name,
            args: incoming.tool.args || prevIndexed.tool.args,
            result: incoming.tool.result || prevIndexed.tool.result,
            status: incoming.finished
              ? incoming.tool.status
              : mergeToolStatusLocal(prevIndexed.tool.status, incoming.tool.status),
          };
        }
        turn.toolsByCallId.set(incoming.tool.id, incoming);
      }
      return true;
    }

    const existing = turn.pieces.get(seq);
    if (!existing) {
      turn.pieces.set(seq, incoming);
      if (incoming.tool) {
        this.mergeTurnToolIndex(turn, incoming);
      }
      return true;
    }

    // Identical piece from another source -> one piece, zero conflict.
    const sameContent =
      existing.pieceKind === incoming.pieceKind &&
      existing.role === incoming.role &&
      existing.channel === incoming.channel &&
      existing.text === incoming.text &&
      toolsIdentical(existing.tool, incoming.tool);

    if (sameContent) {
      let changed = false;
      if (incoming.source === "pact" && existing.source !== "pact") {
        existing.source = "pact";
        changed = true;
      }
      if (!existing.blockId && incoming.blockId) {
        existing.blockId = incoming.blockId;
        changed = true;
      }
      if (!existing.stepId && incoming.stepId) {
        existing.stepId = incoming.stepId;
        changed = true;
      }
      if (incoming.finished && !existing.finished) {
        existing.finished = true;
        changed = true;
      }
      if (existing.truncated && !incoming.truncated && incoming.source === "pact") {
        existing.truncated = false;
        existing.fullBytes = incoming.fullBytes ?? existing.fullBytes;
        changed = true;
      } else if (incoming.truncated && !existing.truncated && existing.source !== "pact") {
        existing.truncated = true;
        existing.fullBytes = incoming.fullBytes;
        changed = true;
      }
      if (incoming.coveredSeqs.length > existing.coveredSeqs.length) {
        existing.coveredSeqs = incoming.coveredSeqs;
        changed = true;
      }
      return changed;
    }

    // Same-piece PACT -> PACT update (e.g. truncated preview expanded to full text, or reverse refresh):
    // the longer / untruncated recording text ALWAYS wins in both orders.
    if (
      existing.source === "pact" &&
      incoming.source === "pact" &&
      !existing.tool &&
      !incoming.tool &&
      existing.pieceKind === incoming.pieceKind &&
      existing.role === incoming.role &&
      existing.channel === incoming.channel
    ) {
      const incomingWins =
        (existing.truncated && !incoming.truncated) ||
        (incoming.text.length > existing.text.length &&
          !(incoming.truncated && !existing.truncated));
      if (incomingWins) {
        if (!existing.truncated && !incoming.text.startsWith(existing.text)) {
          this.recordConflict({
            turnId: turn.turnId,
            pieceSeq: seq,
            existingSource: "pact",
            incomingSource: "pact",
            winner: "pact",
            reason: "content_mismatch",
          });
        }
        existing.text = incoming.text;
        existing.truncated = incoming.truncated;
        existing.fullBytes = incoming.fullBytes ?? existing.fullBytes;
        if (incoming.blockId) existing.blockId = incoming.blockId;
        if (incoming.stepId) existing.stepId = incoming.stepId;
        if (incoming.finished) existing.finished = true;
        return true;
      }
      if (!incoming.truncated && !existing.text.startsWith(incoming.text)) {
        this.recordConflict({
          turnId: turn.turnId,
          pieceSeq: seq,
          existingSource: "pact",
          incomingSource: "pact",
          winner: "pact",
          reason: "content_mismatch",
        });
      }
      return false;
    }

    // Tool call progression with same callId: merge monotonically when compatible.
    if (existing.tool && incoming.tool && existing.tool.id === incoming.tool.id) {
      const pactIncoming = incoming.source === "pact";
      const pactExisting = existing.source === "pact";
      if (pactExisting && pactIncoming) {
        const incomingWins =
          (existing.truncated && !incoming.truncated) ||
          (incoming.tool.result.length > existing.tool.result.length &&
            !(incoming.truncated && !existing.truncated));
        const isTruncatedPrefix =
          (existing.truncated && incoming.tool.result.startsWith(existing.tool.result)) ||
          (incoming.truncated && existing.tool.result.startsWith(incoming.tool.result));
        if (
          !isTruncatedPrefix &&
          existing.tool.result.length > 0 &&
          incoming.tool.result.length > 0 &&
          existing.tool.result !== incoming.tool.result
        ) {
          this.recordConflict({
            turnId: turn.turnId,
            pieceSeq: seq,
            existingSource: "pact",
            incomingSource: "pact",
            winner: "pact",
            reason: "tool_result_mismatch",
          });
        }
        if (incomingWins) {
          const mergedStatus = mergeToolStatusLocal(existing.tool.status, incoming.tool.status);
          const mergedResult = incoming.tool.result || existing.tool.result;
          existing.tool = {
            id: existing.tool.id,
            name: incoming.tool.name !== "tool" ? incoming.tool.name : existing.tool.name,
            args: incoming.tool.args || existing.tool.args,
            result:
              mergedStatus === "stopped" && isStoppedOutput(mergedResult, true)
                ? ""
                : mergedResult,
            status: mergedStatus,
          };
          existing.truncated = incoming.truncated;
          existing.fullBytes = incoming.fullBytes ?? existing.fullBytes;
          if (incoming.blockId) existing.blockId = incoming.blockId;
          if (incoming.finished) existing.finished = true;
          this.mergeTurnToolIndex(turn, existing);
          return true;
        }
        return false;
      }
      const mergedName =
        pactIncoming && incoming.tool.name !== "tool"
          ? incoming.tool.name
          : existing.tool.name !== "tool"
            ? existing.tool.name
            : incoming.tool.name;
      const mergedArgs = pactIncoming
        ? pickBetterToolArgs(incoming.tool.args, existing.tool.args)
        : pickBetterToolArgs(existing.tool.args, incoming.tool.args);
      const isLiveLifecycleUpgrade =
        !pactExisting && !pactIncoming && !existing.finished && incoming.finished && incoming.tool.result.length > 0;
      const mergedResult = pactIncoming
        ? incoming.tool.result || existing.tool.result
        : isLiveLifecycleUpgrade
          ? incoming.tool.result
          : existing.tool.result || incoming.tool.result;
      const mergedStatus = mergeToolStatusLocal(existing.tool.status, incoming.tool.status);
      const conflictText =
        !isLiveLifecycleUpgrade &&
        existing.tool.result.length > 0 &&
        incoming.tool.result.length > 0 &&
        existing.tool.result !== incoming.tool.result;
      if (conflictText) {
        const winner: TurnPieceSource = pactIncoming
          ? "pact"
          : pactExisting
            ? "pact"
            : existing.source;
        this.recordConflict({
          turnId: turn.turnId,
          pieceSeq: seq,
          existingSource: existing.source,
          incomingSource: incoming.source,
          winner,
          reason: "tool_result_mismatch",
        });
      }
      existing.tool = {
        id: existing.tool.id,
        name: mergedName,
        args: mergedArgs,
        result:
          mergedStatus === "stopped" && isStoppedOutput(mergedResult, true) ? "" : mergedResult,
        status: mergedStatus,
      };
      if (pactIncoming) {
        existing.source = "pact";
        existing.truncated = incoming.truncated;
        existing.fullBytes = incoming.fullBytes ?? existing.fullBytes;
      }
      if (!existing.blockId && incoming.blockId) existing.blockId = incoming.blockId;
      if (incoming.finished) existing.finished = true;
      this.mergeTurnToolIndex(turn, existing);
      return true;
    }

    // Genuine content mismatch: recording ("pact") ALWAYS wins and conflict is logged.
    if (incoming.source === "pact" && existing.source !== "pact") {
      this.recordConflict({
        turnId: turn.turnId,
        pieceSeq: seq,
        existingSource: existing.source,
        incomingSource: "pact",
        winner: "pact",
        reason: "content_mismatch",
      });
      turn.pieces.set(seq, incoming);
      if (incoming.tool) this.mergeTurnToolIndex(turn, incoming);
      return true;
    }
    if (existing.source === "pact" && incoming.source !== "pact") {
      this.recordConflict({
        turnId: turn.turnId,
        pieceSeq: seq,
        existingSource: "pact",
        incomingSource: incoming.source,
        winner: "pact",
        reason: "content_mismatch",
      });
      return false;
    }

    // Two non-pact sources disagreed at the same pieceSeq: keep deterministic first-writer & log.
    this.recordConflict({
      turnId: turn.turnId,
      pieceSeq: seq,
      existingSource: existing.source,
      incomingSource: incoming.source,
      winner: existing.source,
      reason: "live_content_mismatch",
    });
    return false;
  }

  private mergeTurnToolIndex(turn: InternalTurn, piece: StoredPiece): void {
    const tool = piece.tool;
    if (!tool) return;
    const prev = turn.toolsByCallId.get(tool.id);
    if (!prev || prev === piece) {
      turn.toolsByCallId.set(tool.id, piece);
      return;
    }
    if (prev.tool) {
      const pactPrev = prev.source === "pact";
      const pactIncoming = piece.source === "pact";
      const isLiveLifecycleUpgrade =
        !pactPrev && !pactIncoming && !prev.finished && piece.finished && tool.result.length > 0;
      const resultConflict =
        !isLiveLifecycleUpgrade &&
        prev.tool.result.length > 0 &&
        tool.result.length > 0 &&
        prev.tool.result !== tool.result;
      if (resultConflict) {
        this.recordConflict({
          turnId: turn.turnId,
          pieceSeq: piece.pieceSeq ?? prev.pieceSeq ?? 0,
          existingSource: prev.source,
          incomingSource: piece.source,
          winner: pactIncoming ? "pact" : pactPrev ? "pact" : prev.source,
          reason: "tool_result_mismatch",
        });
      }

      if (pactPrev && !pactIncoming) {
        // Recorded PACT tool output ALWAYS wins over late live/WAL tool_result frames.
        const mergedName =
          prev.tool.name !== "tool"
            ? prev.tool.name
            : tool.name !== "tool"
              ? tool.name
              : "tool";
        const mergedArgs = pickBetterToolArgs(prev.tool.args, tool.args);
        const rawResult = prev.tool.result || tool.result;
        const mergedStatus = prev.finished
          ? prev.tool.status
          : mergeToolStatusLocal(prev.tool.status, tool.status);
        const mergedResult =
          mergedStatus === "stopped" && isStoppedOutput(rawResult, true) ? "" : rawResult;
        prev.tool = {
          id: prev.tool.id,
          name: mergedName,
          args: mergedArgs,
          result: mergedResult,
          status: mergedStatus,
        };
        return;
      }

      if (pactIncoming && !pactPrev) {
        // Incoming PACT tool record supersedes prior live/WAL tool state.
        const mergedName =
          tool.name !== "tool"
            ? tool.name
            : prev.tool.name !== "tool"
              ? prev.tool.name
              : "tool";
        const mergedArgs = pickBetterToolArgs(tool.args, prev.tool.args);
        const rawResult = tool.result || prev.tool.result;
        const mergedStatus = piece.finished
          ? tool.status
          : mergeToolStatusLocal(prev.tool.status, tool.status);
        const mergedResult =
          mergedStatus === "stopped" && isStoppedOutput(rawResult, true) ? "" : rawResult;
        prev.tool = {
          id: prev.tool.id,
          name: mergedName,
          args: mergedArgs,
          result: mergedResult,
          status: mergedStatus,
        };
        prev.source = "pact";
        if (piece.finished) prev.finished = true;
        return;
      }

      // Same-tier sources (both non-pact or both pact): deterministic monotonic merge.
      const mergedName =
        prev.tool.name !== "tool"
          ? prev.tool.name
          : tool.name !== "tool"
            ? tool.name
            : "tool";
      const mergedArgs = pickBetterToolArgs(prev.tool.args, tool.args);
      const mergedStatus = mergeToolStatusLocal(prev.tool.status, tool.status);
      const rawResult = isLiveLifecycleUpgrade ? tool.result : prev.tool.result || tool.result;
      const mergedResult =
        mergedStatus === "stopped" && isStoppedOutput(rawResult, true) ? "" : rawResult;
      prev.tool = {
        id: prev.tool.id,
        name: mergedName,
        args: mergedArgs,
        result: mergedResult,
        status: mergedStatus,
      };
      if (piece.finished) prev.finished = true;
    }
  }

  private matchesSession(outer: Record<string, unknown>, raw: Record<string, unknown>): boolean {
    const frameSid = asTrimmedNullable(outer.sessionId ?? raw.sessionId);
    const frameAid = asTrimmedNullable(outer.agentId ?? raw.agentId);
    if (this.sessionId) {
      if (!frameSid || frameSid !== this.sessionId) return false;
      if (this.agentId && frameAid && frameAid !== this.agentId) return false;
      return true;
    }
    if (this.agentId && frameAid && frameAid !== this.agentId) return false;
    return true;
  }

  /**
   * Add one live / WAL / snapshot frame into the table.
   * Returns true if the table state changed.
   * Ignores frames lacking an explicit `turnId` (those belong to the legacy pre-turnId path).
   */
  addLiveFrame(
    raw: Record<string, unknown>,
    source: "wal" | "snapshot" | "live" = "live",
  ): boolean {
    const eventName = asStr(raw.event);
    if (
      eventName &&
      eventName !== "live.piece" &&
      eventName !== "live.turn_recorded" &&
      eventName !== "live.question"
    ) {
      return false;
    }
    const outer = typeof raw.step === "number" || raw.sessionId !== undefined
      ? raw
      : (asRecord(raw.data) ?? raw);
    if (!this.matchesSession(outer, raw)) return false;

    const inner = asRecord(outer.data) ?? outer;
    const payload = asRecord(inner.payload) ?? inner;
    const helperId = helperIdOf(outer) ?? helperIdOf(raw) ?? helperIdOf(inner) ?? helperIdOf(payload);
    if (helperId && !this.includeHelpers) return false;
    const pieceKind =
      eventName === "live.turn_recorded"
        ? "turn_recorded"
        : eventName === "live.question"
          ? "__live_question__"
          : asStr(inner.pieceKind) || asStr(inner.kind) || asStr(outer.pieceKind);
    if (!pieceKind) return false;
    if (NON_TURN_PIECE_KINDS.has(pieceKind)) return false;

    const turnId = asTrimmedNullable(inner.turnId ?? outer.turnId ?? payload.turnId);
    if (!turnId) return false;

    const occurredAt = asTimestampMs(outer.occurredAt ?? inner.occurredAt ?? payload.occurredAt);
    const rawStep = asFiniteNum(outer.step ?? inner.step, 0);
    const step = rawStep > 0 ? rawStep : null;
    const bootId = asStr(outer.bootId ?? inner.bootId ?? raw.bootId).trim();

    // Drop late or replayed WAL/snapshot/live frames for turns already evicted
    // to durable PACT history using exact per-boot step coverage (never bridging
    // unseen steps and never dropping turns still present in `this.turns`).
    // If metadata rotation makes a WAL replay ambiguous, hold it out of the
    // table until durable history reconciles it instead of resurrecting it unsaved.
    const incomingPieceSeqForGap = asPositiveInt(inner.pieceSeq ?? outer.pieceSeq ?? payload.pieceSeq);
    if (!this.turns.has(turnId) && !this.rewoundTurnIds.has(turnId)) {
      if (this.evictedTurnIds.has(turnId)) {
        return false;
      }
      if (step !== null) {
        const bootRanges = this.evictedStepRangesByBoot.get(bootId);
        if (bootRanges && hasCoveredInteger(bootRanges, step)) {
          return false;
        }
        if (
          source === "wal" &&
          this.evictedTurnMetaDropped &&
          step <= (this.evictedMaxStepByBoot.get(bootId) ?? 0)
        ) {
          this.ambiguousReplayTurnIds.delete(turnId);
          this.ambiguousReplayTurnIds.add(turnId);
          let bucket = this.pendingAmbiguousWalFrames.get(turnId);
          if (!bucket) {
            bucket = { frames: [], overflowed: false };
            this.pendingAmbiguousWalFrames.set(turnId, bucket);
            while (this.pendingAmbiguousWalFrames.size > BRIDGE_TURN_TABLE_MAX_EVICTED_IDS) {
              const oldest = this.pendingAmbiguousWalFrames.keys().next().value;
              if (oldest === undefined) break;
              const evictedBucket = this.pendingAmbiguousWalFrames.get(oldest);
              this.pendingAmbiguousWalFrames.delete(oldest);
              this.ambiguousReplayTurnIds.delete(oldest);
              if (evictedBucket) {
                this.recordBucketAsOutstandingGap(oldest, evictedBucket);
              }
            }
          }
          if (bucket.frames.length < MAX_PENDING_AMBIGUOUS_WAL_FRAMES_PER_TURN) {
            bucket.frames.push({ raw, step });
          } else {
            bucket.overflowed = true;
            this.recordOutstandingPieceGap(turnId, incomingPieceSeqForGap);
          }
          while (this.ambiguousReplayTurnIds.size > BRIDGE_TURN_TABLE_MAX_EVICTED_IDS) {
            const oldest = this.ambiguousReplayTurnIds.values().next().value;
            if (oldest === undefined) break;
            const evictedBucket = this.pendingAmbiguousWalFrames.get(oldest);
            this.ambiguousReplayTurnIds.delete(oldest);
            this.pendingAmbiguousWalFrames.delete(oldest);
            if (evictedBucket) {
              this.recordBucketAsOutstandingGap(oldest, evictedBucket);
            }
          }
          return false;
        }
      }
    }
    this.clearOutstandingPieceGap(turnId, incomingPieceSeqForGap);
    if (pieceKind === "turn_recorded" && isStrictCompleteReceipt(outer, inner, payload)) {
      this.outstandingGapTurnIds.delete(turnId);
    }

    // 1. `turn_recorded`: changes NOTHING on screen except `saved = true` (strict completeness only).
    if (pieceKind === "turn_recorded") {
      if (!isStrictCompleteReceipt(outer, inner, payload)) {
        return false;
      }
      const existing = this.turns.get(turnId);
      if (!existing) {
        if (this.evictedTurnIds.has(turnId)) return false;
        // Complete receipt arrived before any piece or history for this turn:
        // remember the receipt so future pieces of this turn are marked saved,
        // without inventing an empty visible turn or altering active turns.
        this.earlyCompleteTurnIds.add(turnId);
        return false;
      }
      if (existing.saved) return false;
      existing.saved = true;
      if (existing.ended && !existing.active) {
        this.evictSavedTurnsBeyond();
      }
      return true;
    }

    // 2. `delivery_status`: only error `turn_error` enters the turn table;
    // non-error delivery_status and `scopedAfterEnd` notices do not create/reopen turns.
    if (pieceKind === "delivery_status") {
      const isTurnError =
        payload.kind === "turn_error" || Boolean(asTrimmedNullable(payload.errorKind));
      if (!isTurnError) return false;
      const scopedAfterEnd =
        payload.scopedAfterEnd === true ||
        inner.scopedAfterEnd === true ||
        outer.scopedAfterEnd === true;
      const errorText =
        asStr(payload.message) || asStr(payload.error) || asStr(payload.text) || "";
      if (scopedAfterEnd) {
        // Scoped notice on an already-sealed turn: attach only if turn exists, never reopen activity.
        const existing = this.turns.get(turnId);
        if (!existing || !errorText.trim()) return false;
        const noticeKey = `after-end:${asPositiveInt(inner.pieceSeq ?? outer.pieceSeq ?? payload.pieceSeq) ?? errorText}`;
        if (existing.unsequenced.has(noticeKey)) return false;
        existing.unsequenced.set(noticeKey, {
          pieceSeq: null,
          coveredSeqs: [],
          pieceKind: "turn_error",
          role: "assistant",
          channel: null,
          text: isStoppedStatusText(errorText) ? STOPPED_TEXT : errorText,
          source,
          step,
          stepId: asTrimmedNullable(inner.stepId ?? outer.stepId ?? payload.stepId),
          partIndex: 0,
          blockId: null,
          truncated: inner.truncated === true,
          fullBytes: null,
          finished: true,
          messageId: null,
          clientMessageId: null,
          turnOrigin: null,
          isMeta: false,
          wakeupSource: null,
          occurredAt,
          liveSeq: asFiniteNum(outer.liveSeq ?? raw.liveSeq, 0),
          bridgeSeq: asFiniteNum(outer.bridgeSeq ?? raw.bridgeSeq, 0),
          turnFailed: true,
          systemLine: isStoppedStatusText(errorText),
          author: null,
        });
        return true;
      }
    }

    const pieceSeq = asPositiveInt(inner.pieceSeq ?? outer.pieceSeq ?? payload.pieceSeq);
    const pieceCount = asPositiveInt(inner.pieceCount ?? outer.pieceCount ?? payload.pieceCount);
    const liveSeq = asFiniteNum(outer.liveSeq ?? raw.liveSeq, 0);
    const bridgeSeq = asFiniteNum(outer.bridgeSeq ?? raw.bridgeSeq, 0);
    const stepId = asTrimmedNullable(inner.stepId ?? outer.stepId ?? payload.stepId);
    const messageId = asTrimmedNullable(outer.messageId ?? inner.messageId ?? payload.messageId);
    const clientMessageId = asTrimmedNullable(
      outer.clientMessageId ?? inner.clientMessageId ?? payload.clientMessageId,
    );

    const turn = this.getOrCreateTurn(turnId, occurredAt, step, bootId);
    if (eventName === "live.question") {
      if (turn.saved) return false;
      const beforeThrough = turn.turnCoveredThrough;
      const beforeRangesLen = turn.aggregateCoveredRanges.length;
      const qSeq = asPositiveInt(inner.pieceSeq ?? outer.pieceSeq ?? payload.pieceSeq);
      const beforeHasQSeq = qSeq !== null ? turn.coveredAuxiliarySeqs.has(qSeq) : true;
      this.recordTurnCoverage(turn, inner, false);
      if (qSeq !== null) turn.coveredAuxiliarySeqs.add(qSeq);
      return (
        turn.turnCoveredThrough !== beforeThrough ||
        turn.aggregateCoveredRanges.length !== beforeRangesLen ||
        !beforeHasQSeq
      );
    }
    if (inner.aggregate !== true) {
      this.recordTurnCoverage(turn, inner, false);
    }

    // 3. `turn_start`: marks this turn active (if not already ended by its own turn_end).
    if (pieceKind === "turn_start") {
      if (turn.ended) return false;
      const changed = !turn.active;
      turn.active = true;
      return changed;
    }

    // 4. `turn_end`: ends ONLY this turnId (sets ended = true, expectedPieces = pieceCount ?? pieceSeq).
    if (pieceKind === "turn_end") {
      const status = asStr(payload.status).trim().toLowerCase();
      const reason = asStr(payload.reason).trim().toLowerCase();
      const stopReason = asStr(payload.stopReason ?? payload.stop_reason).trim().toLowerCase();
      const outcome = asStr(payload.outcome).trim().toLowerCase();
      const message = asStr(payload.message);
      const stopped =
        isStoppedTurnStatus(status) ||
        isStoppedTurnStatus(reason) ||
        isStoppedTurnStatus(stopReason) ||
        outcome === "interrupted" ||
        (outcome === "error" &&
          (isStoppedStatusText(message) || isStoppedStatusText(reason) || isStoppedStatusText(stopReason)));
      const failed =
        isFailedTurnStatus(status) ||
        isFailedTurnStatus(reason) ||
        isFailedTurnStatus(stopReason) ||
        outcome === "error" ||
        outcome === "failed";

      turn.endedOnBridge = true;
      let changed = !turn.ended || turn.active;
      turn.ended = true;
      turn.active = false;
      if (failed) turn.failed = true;
      if (occurredAt > 0 && turn.finalizedAt === null) {
        turn.finalizedAt = occurredAt;
      }
      const endN = pieceCount ?? pieceSeq;
      if (endN !== null) {
        if (turn.expectedPieces === null || endN > turn.expectedPieces) {
          turn.expectedPieces = endN;
          changed = true;
        }
        if (turn.turnEndPieceSeq === null) {
          turn.turnEndPieceSeq = endN;
          changed = true;
        }
      }
      if (stopped && !turn.stopped) {
        turn.stopped = true;
        changed = true;
        // Reclassify any still-running or synthetic-rejected tool call in THIS turn only.
        for (const p of turn.pieces.values()) {
          if (!p.tool) continue;
          if (p.tool.status === "running" || isStoppedOutput(p.tool.result, true)) {
            p.tool.status = "stopped";
            if (isStoppedOutput(p.tool.result, true)) p.tool.result = "";
          }
        }
        for (const p of turn.unsequenced.values()) {
          if (!p.tool) continue;
          if (p.tool.status === "running" || isStoppedOutput(p.tool.result, true)) {
            p.tool.status = "stopped";
            if (isStoppedOutput(p.tool.result, true)) p.tool.result = "";
          }
        }
      }
      if (turn.saved) {
        this.evictSavedTurnsBeyond();
      }
      return changed;
    }

    // 4b. Proxy delivery_status (`proxy_error` / transient 429 / quotaExhausted / post-Stop network error).
    // Never renders an empty assistant bubble and never creates a missing-piece hole when sequenced.
    const isProxyDeliveryStatus =
      pieceKind === "delivery_status" &&
      (asStr(payload.kind).trim().toLowerCase() === "proxy_error" ||
        asStr(payload.tier).trim().toLowerCase() === "proxy");
    if (isProxyDeliveryStatus) {
      if (pieceSeq !== null) {
        turn.coveredAuxiliarySeqs.add(pieceSeq);
      }
      const isLateOrAfterStop =
        turn.stopped ||
        turn.ended ||
        payload.lateAfterEnd === true ||
        payload.scopedAfterEnd === true;
      if (isLateOrAfterStop) {
        return false;
      }
      if (payload.quotaExhausted === true || payload.quota_exhausted === true) {
        const wasActive = turn.active;
        turn.active = false;
        return wasActive;
      }
      // Retryable provider error (429/529/connection drop): keep the turn open so
      // subsequent streamed text/tools stay in the same turn.
      const wasActive = turn.active;
      turn.active = true;
      return !wasActive;
    }

    // Activate this turn on live assistant/tool work if it has not ended yet.
    if (pieceKind !== "user_input" && !turn.ended) {
      turn.active = true;
    }

    // 5. Tool call / tool result pieces.
    if (TOOL_USE_KINDS.has(pieceKind) || TOOL_RESULT_KINDS.has(pieceKind)) {
      const isResult = TOOL_RESULT_KINDS.has(pieceKind);
      const callId =
        asTrimmedNullable(
          payload.toolCallId ?? payload.tool_call_id ?? payload.callId ?? payload.id,
        ) ?? `seq-${pieceSeq ?? step ?? turn.pieces.size + 1}`;
      const name =
        asTrimmedNullable(payload.name ?? payload.toolName ?? payload.tool ?? payload.title) ??
        "tool";
      const rawArgs = isResult
        ? ""
        : stringifyData(
            payload.args ?? payload.input ?? payload.rawInput ?? payload.arguments,
          );
      const args = isEmptyToolArgs(rawArgs) ? "" : rawArgs;
      const rawStatus = asStr(payload.status).trim().toLowerCase();
      const isExplicitTerminalStatus =
        payload.isError === true ||
        payload.is_error === true ||
        rawStatus === "completed" ||
        rawStatus === "done" ||
        rawStatus === "succeeded" ||
        rawStatus === "success" ||
        rawStatus === "ok" ||
        rawStatus === "error" ||
        rawStatus === "failed" ||
        rawStatus === "rejected" ||
        rawStatus === "cancelled" ||
        rawStatus === "stopped" ||
        rawStatus === "interrupted";
      const rawResult = extractToolOutput(payload, {
        allowContentFallback: isResult || isExplicitTerminalStatus,
      });
      const stoppedTool = isStoppedOutput(rawResult, turn.stopped);
      const result = stoppedTool ? "" : rawResult;
      const status = stoppedTool
        ? "stopped"
        : normalizeToolStatusLocal(payload, result.length > 0, isResult);

      const piece: StoredPiece = {
        pieceSeq,
        coveredSeqs: pieceSeq !== null ? [pieceSeq] : [],
        pieceKind: "tool_call",
        role: "assistant",
        channel: null,
        text: "",
        source,
        step,
        stepId,
        partIndex: 0,
        blockId: null,
        truncated: inner.truncated === true,
        fullBytes: null,
        finished: status === "done" || status === "error" || status === "stopped",
        messageId,
        clientMessageId,
        turnOrigin: null,
        isMeta: false,
        wakeupSource: null,
        occurredAt,
        liveSeq,
        bridgeSeq,
        turnFailed: false,
        systemLine: false,
        author: null,
        tool: { id: callId, name, status, args, result },
      };

      if (pieceSeq !== null) {
        return this.upsertSequencedPiece(turn, piece);
      }
      const key = `tool:${callId}`;
      const prev = turn.unsequenced.get(key);
      if (prev && prev.tool && piece.tool) {
        this.mergeTurnToolIndex(turn, piece);
        return true;
      }
      turn.unsequenced.set(key, piece);
      this.mergeTurnToolIndex(turn, piece);
      return true;
    }

    // 6. Text / thinking / user_input / compaction / plan / turn_error pieces.
    const isUser = pieceKind === "user_input";
    const isText = TEXT_KINDS.has(pieceKind);
    const isReasoning = REASONING_KINDS.has(pieceKind);
    const isCompaction = pieceKind === "compaction";
    const isPlan = pieceKind === "plan";
    const isError = pieceKind === "delivery_status" || pieceKind === "turn_error";

    if (!isUser && !isText && !isReasoning && !isCompaction && !isPlan && !isError) {
      return false;
    }

    const text =
      asStr(payload.text) ||
      asStr(payload.delta) ||
      asStr(payload.content) ||
      asStr(payload.summary) ||
      asStr(payload.message) ||
      asStr(payload.error) ||
      asStr(payload.reason);

    if (isError && !text.trim()) {
      if (pieceSeq !== null) {
        turn.coveredAuxiliarySeqs.add(pieceSeq);
      }
      return false;
    }

    const role: StoredPiece["role"] = isUser
      ? "user"
      : isCompaction
        ? "system"
        : "assistant";
    const channel: StoredPiece["channel"] = isReasoning
      ? "reasoning"
      : isCompaction
        ? "compaction"
        : null;
    const turnOrigin = isUser
      ? asTrimmedNullable(payload.turnOrigin ?? payload.turn_origin)
      : null;
    const isMeta = isUser && (payload.isMeta === true || payload.is_meta === true);
    const wakeupSource = isUser
      ? asTrimmedNullable(payload.wakeupSource ?? payload.wakeup_source)
      : null;

    const stoppedError = isError && isStoppedStatusText(text);
    const piece: StoredPiece = {
      pieceSeq,
      coveredSeqs: pieceSeq !== null ? [pieceSeq] : [],
      pieceKind: isUser
        ? "user_input"
        : isReasoning
          ? "thinking"
          : isCompaction
            ? "compaction"
            : isPlan
              ? "plan"
              : isError
                ? "turn_error"
                : "text",
      role,
      channel,
      text: stoppedError ? STOPPED_TEXT : text,
      source,
      step,
      stepId,
      partIndex: 0,
      blockId: null,
      truncated: inner.truncated === true,
      fullBytes: null,
      finished: false,
      messageId,
      clientMessageId,
      ...(isCompaction ? { compaction: liveCompaction(payload) } : {}),
      turnOrigin,
      isMeta,
      wakeupSource,
      occurredAt,
      liveSeq,
      bridgeSeq,
      turnFailed: isError,
      systemLine: stoppedError,
      author: null,
    };

    if (inner.aggregate === true) {
      // Synthesized running-turn state replaces prior non-PACT pieces of the same kind
      // instead of appending an unsequenced duplicate. Never let a head-truncated aggregate
      // wipe fuller live text already held in memory.
      const hasPactPiece = [...turn.pieces.values()].some(
        (p) => p.pieceKind === piece.pieceKind && p.source === "pact",
      );
      if (hasPactPiece) return false;
      if (piece.truncated) {
        const existingAgg = turn.aggregateByKind.get(piece.pieceKind)?.text ?? "";
        const existingSeq = [...turn.pieces.entries()]
          .filter(([, p]) => p.pieceKind === piece.pieceKind && p.source !== "pact")
          .sort(([a], [b]) => a - b)
          .map(([, p]) => p.text)
          .join("");
        const existingText = existingAgg + existingSeq;
        if (existingText.length > piece.text.length && existingText.endsWith(piece.text)) {
          return false;
        }
      }
      const aggCoveredThrough = asPositiveInt(inner.coveredThroughPieceSeq);
      const aggPieceSeqs: number[] = [];
      if (Array.isArray(inner.pieceSeqs)) {
        for (const rawSeq of inner.pieceSeqs) {
          const s = asPositiveInt(rawSeq);
          if (s !== null) aggPieceSeqs.push(s);
        }
      }
      const aggCoveredRanges: IntRange[] = [];
      if (Array.isArray(inner.coveredPieceRanges)) {
        for (const pair of inner.coveredPieceRanges) {
          if (Array.isArray(pair) && pair.length === 2) {
            const start = asPositiveInt(pair[0]);
            const end = asPositiveInt(pair[1]);
            if (
              start !== null &&
              end !== null &&
              end >= start &&
              !aggCoveredRanges.some(([s, e]) => s === start && e === end)
            ) {
              aggCoveredRanges.push([start, end]);
            }
          }
        }
      }
      const incomingUnion = normalizeIntRanges(
        aggCoveredThrough ?? 0,
        aggPieceSeqs,
        aggCoveredRanges,
      );
      const hasCoverageBounds = incomingUnion.length > 0;
      const existingAgg = turn.aggregateByKind.get(piece.pieceKind);
      // Reject regressing aggregate snapshots across all coverage representations
      // by comparing normalized interval unions before retiring pieces or mutating state.
      if (existingAgg) {
        const prevUnion = normalizeIntRanges(
          turn.aggregateCoveredThrough.get(piece.pieceKind) ?? 0,
          turn.aggregateCoveredSeqs.get(piece.pieceKind) ?? [],
          turn.aggregateCoveredRanges,
        );
        if (prevUnion.length > 0 && !rangesContainAll(incomingUnion, prevUnion)) {
          return false;
        }
      }
      const isSeqCoveredByIncoming = (seq: number): boolean =>
        hasCoveredInteger(incomingUnion, seq);

      for (const [seq, existing] of turn.pieces.entries()) {
        if (
          existing.pieceKind === piece.pieceKind &&
          existing.source !== "pact" &&
          !existing.tool &&
          (hasCoverageBounds ? isSeqCoveredByIncoming(seq) : piece.text.length > 0)
        ) {
          turn.pieces.delete(seq);
          turn.coveredAuxiliarySeqs.add(seq);
        }
      }
      for (const [ukey, existing] of turn.unsequenced.entries()) {
        if (existing.pieceKind === piece.pieceKind && existing.source !== "pact" && !existing.tool) {
          turn.unsequenced.delete(ukey);
        }
      }
      turn.aggregateByKind.set(piece.pieceKind, piece);
      if (aggCoveredThrough !== null) {
        const prev = turn.aggregateCoveredThrough.get(piece.pieceKind) ?? 0;
        turn.aggregateCoveredThrough.set(piece.pieceKind, Math.max(prev, aggCoveredThrough));
      }
      for (const s of aggPieceSeqs) {
        turn.coveredAuxiliarySeqs.add(s);
      }
      if (aggPieceSeqs.length > 0) {
        let kindSeqs = turn.aggregateCoveredSeqs.get(piece.pieceKind);
        if (!kindSeqs) {
          kindSeqs = new Set();
          turn.aggregateCoveredSeqs.set(piece.pieceKind, kindSeqs);
        }
        for (const s of aggPieceSeqs) kindSeqs.add(s);
      }
      this.recordTurnCoverage(turn, inner, true);
      return true;
    }

    if (pieceSeq !== null) {
      if (
        !piece.tool &&
        piece.source !== "pact" &&
        turn.aggregateByKind.has(piece.pieceKind)
      ) {
        const covered = turn.aggregateCoveredThrough.get(piece.pieceKind) ?? 0;
        if (
          (covered > 0 && pieceSeq <= covered) ||
          turn.aggregateCoveredSeqs.get(piece.pieceKind)?.has(pieceSeq) === true ||
          turn.aggregateCoveredRanges.some(([s, e]) => pieceSeq >= s && pieceSeq <= e)
        ) {
          return false;
        }
      }
      return this.upsertSequencedPiece(turn, piece);
    }

    // Unsequenced fallback inside THIS turnId (never collides with another turnId).
    const key = messageId
      ? `msg:${messageId}`
      : `unseq:${piece.pieceKind}:${stepId ?? step ?? 0}:${liveSeq}:${bridgeSeq}`;
    if (turn.unsequenced.has(key)) return false;
    turn.unsequenced.set(key, piece);
    return true;
  }

  private recordTurnCoverage(
    turn: InternalTurn,
    inner: Record<string, unknown>,
    replaceRanges: boolean,
  ): void {
    if (turn.saved) return;
    const ct = asPositiveInt(inner.coveredThroughPieceSeq);
    if (ct !== null && ct > turn.turnCoveredThrough) {
      turn.turnCoveredThrough = ct;
    }
    if (Array.isArray(inner.coveredPieceRanges)) {
      const nextRanges: IntRange[] = replaceRanges ? [] : [...turn.aggregateCoveredRanges];
      for (const pair of inner.coveredPieceRanges) {
        if (Array.isArray(pair) && pair.length === 2) {
          const start = asPositiveInt(pair[0]);
          const end = asPositiveInt(pair[1]);
          if (
            start !== null &&
            end !== null &&
            end >= start &&
            !nextRanges.some(([s, e]) => s === start && e === end)
          ) {
            nextRanges.push([start, end]);
          }
        }
      }
      turn.aggregateCoveredRanges = nextRanges;
    }
  }

  /** Add a batch of WAL or snapshot replay turns without wiping existing state. */
  addReplay(
    replay: ReadonlyArray<{ walKey: string; frames: readonly Record<string, unknown>[] }>,
    source: "wal" | "snapshot" = "wal",
  ): number {
    let applied = 0;
    for (const entry of replay) {
      for (const frame of entry.frames) {
        if (this.addLiveFrame(frame, source)) applied += 1;
      }
    }
    return applied;
  }

  /**
   * Add a `session.history` turn (PACT recording) into the table.
   * Recording pieces take precedence on conflict with live/WAL pieces.
   */
  addHistoryTurn(historyTurn: TurnTableHistoryTurn): boolean {
    if (!historyTurn || typeof historyTurn !== "object") return false;
    if (!this.includeHelpers) {
      if (historyTurn.helperId) return false;
      let totalBlocks = 0;
      let nonHelperBlocks = 0;
      if (Array.isArray(historyTurn.messages)) {
        for (const msg of historyTurn.messages) {
          if (!msg || !Array.isArray(msg.blocks)) continue;
          for (const blk of msg.blocks) {
            if (!blk || typeof blk !== "object") continue;
            totalBlocks += 1;
            if (!blk.helperId) nonHelperBlocks += 1;
          }
        }
      }
      if (totalBlocks > 0 && nonHelperBlocks === 0) return false;
    }
    const turnId = asStr(historyTurn.turnId).trim();
    if (!turnId) return false;
    const existingBefore = this.turns.get(turnId);
    const hasExistingUnconfirmedLiveState = Boolean(
      existingBefore &&
        !existingBefore.saved &&
        (existingBefore.pieces.size > 0 ||
          existingBefore.unsequenced.size > 0 ||
          existingBefore.active ||
          existingBefore.ended),
    );
    // History (`before` paging) may explicitly bring back a previously evicted turn
    // and reconciles any previously ambiguous rotated replay. Keep any pending
    // ambiguous WAL bucket until we know whether this history turn is authoritative;
    // incomplete history must merge uncovered pending pieces instead of dropping them.
    const pendingBucket = this.pendingAmbiguousWalFrames.get(turnId);
    this.evictedTurnIds.delete(turnId);
    this.ambiguousReplayTurnIds.delete(turnId);
    this.pendingAmbiguousWalFrames.delete(turnId);
    const evictedMeta = this.evictedStepsByTurnId.get(turnId);
    if (evictedMeta) {
      for (const entry of evictedMeta) {
        const ranges = this.evictedStepRangesByBoot.get(entry.bootId);
        if (!ranges) continue;
        removeCoveredInteger(ranges, entry.step);
        if (ranges.length === 0) this.evictedStepRangesByBoot.delete(entry.bootId);
      }
      this.evictedStepsByTurnId.delete(turnId);
    }

    const startedAt = asTimestampMs(historyTurn.startedAt);
    const firstStep =
      typeof historyTurn.firstStep === "number" && Number.isFinite(historyTurn.firstStep)
        ? historyTurn.firstStep
        : null;
    const lastStep =
      typeof historyTurn.lastStep === "number" && Number.isFinite(historyTurn.lastStep)
        ? historyTurn.lastStep
        : null;
    const finalizedAt =
      typeof historyTurn.finalizedAt === "number" && Number.isFinite(historyTurn.finalizedAt)
        ? historyTurn.finalizedAt
        : null;
    const effectiveComplete = historyTurn.dropped || historyTurn.continuesBefore || historyTurn.continuesAfter
      ? false
      : historyTurn.complete;
    const isAuthoritativeComplete = effectiveComplete === true && finalizedAt !== null;
    if (isAuthoritativeComplete) {
      // Authoritative finalized history fully covers any outstanding WAL gap for this turn.
      this.outstandingGapPieceRangesByTurn.delete(turnId);
      this.outstandingGapTurnIds.delete(turnId);
    } else if (Array.isArray(historyTurn.messages)) {
      // Incomplete history only clears the specific piece sequences it actually carries.
      for (const msg of historyTurn.messages) {
        if (!Array.isArray(msg.blocks)) continue;
        for (const blk of msg.blocks) {
          if (typeof blk.pieceSeq === "number" && Number.isFinite(blk.pieceSeq)) {
            this.clearOutstandingPieceGap(turnId, Math.floor(blk.pieceSeq));
          }
          if (Array.isArray(blk.pieceSeqs)) {
            for (const seq of blk.pieceSeqs) {
              if (typeof seq === "number" && Number.isFinite(seq)) {
                this.clearOutstandingPieceGap(turnId, Math.floor(seq));
              }
            }
          }
        }
      }
    }

    const turn = this.getOrCreateTurn(turnId, startedAt, firstStep);
    // A finalized PACT page is durable, but cannot authorize pruning the
    // unread prefix or any live pieces that have not appeared on this page.
    const durablePage = Boolean(historyTurn.continuesBefore && !historyTurn.dropped &&
      historyTurn.complete !== false && finalizedAt !== null);
    let changed = turn.continuesBefore !== Boolean(historyTurn.continuesBefore) ||
      turn.durablePage !== durablePage;
    turn.durablePage = durablePage;
    turn.continuesBefore = Boolean(historyTurn.continuesBefore);

    if (lastStep !== null && lastStep > 0) {
      if (turn.lastStep === null || lastStep > turn.lastStep) {
        turn.lastStep = lastStep;
        changed = true;
      }
    }
    if (finalizedAt !== null && turn.finalizedAt === null) {
      turn.finalizedAt = finalizedAt;
      changed = true;
    }

    const stoppedStatus = isStoppedTurnStatus(asStr(historyTurn.status));
    // A live end or receipt alone says nothing about missing recording content.
    if (!turn.historyFinalized && !historyTurn.continuesBefore && !historyTurn.continuesAfter &&
        (finalizedAt !== null || stoppedStatus || effectiveComplete === true)) {
      turn.historyFinalized = true;
      changed = true;
    }
    if (stoppedStatus && !turn.stopped) {
      turn.stopped = true;
      changed = true;
    }
    if (isFailedTurnStatus(asStr(historyTurn.status)) && !turn.failed) {
      turn.failed = true;
      changed = true;
    }
    if (historyTurn.expectedPieces !== undefined && historyTurn.expectedPieces !== null) {
      const exp = asPositiveInt(historyTurn.expectedPieces);
      if (exp !== null && (turn.expectedPieces === null || exp > turn.expectedPieces)) {
        turn.expectedPieces = exp;
        changed = true;
      }
    }
    if (effectiveComplete === true) {
      if (!turn.saved) {
        turn.saved = true;
        changed = true;
      }
      if (turn.snapshotTruncated) {
        turn.snapshotTruncated = false;
        turn.snapshotFramesOmitted = 0;
        turn.snapshotOmittedFromSeq = null;
        turn.snapshotOmittedToSeq = null;
        turn.snapshotTruncatedReason = null;
        changed = true;
      }
      if (!turn.ended) {
        turn.ended = true;
        turn.active = false;
        changed = true;
      }
      if (turn.expectedPieces !== null && turn.turnEndPieceSeq === null) {
        turn.turnEndPieceSeq = turn.expectedPieces;
      }
    } else if (
      effectiveComplete === undefined &&
      (finalizedAt !== null || stoppedStatus) &&
      !hasExistingUnconfirmedLiveState
    ) {
      // Legacy finalized PACT turns (omitting `complete`) are durable saved turns
      // ONLY when loading cold history; confirming an existing unconfirmed live/snapshot
      // turn requires explicit `complete === true && dropped !== true`.
      if (!turn.saved) {
        turn.saved = true;
        changed = true;
      }
      if (!turn.ended) {
        turn.ended = true;
        turn.active = false;
        changed = true;
      }
      if (turn.expectedPieces !== null && turn.turnEndPieceSeq === null) {
        turn.turnEndPieceSeq = turn.expectedPieces;
      }
    } else if (finalizedAt !== null || stoppedStatus) {
      if (!turn.ended) {
        turn.ended = true;
        turn.active = false;
        changed = true;
      }
      if (turn.expectedPieces !== null && turn.turnEndPieceSeq === null) {
        turn.turnEndPieceSeq = turn.expectedPieces;
      }
    }

    const rawMessages: readonly TurnTableHistoryMessage[] = Array.isArray(historyTurn.messages)
      ? historyTurn.messages
      : [];
    const sortedMessages = [...rawMessages].sort(
      (a, b) => asFiniteNum(a?.ordinal, 0) - asFiniteNum(b?.ordinal, 0),
    );
    for (const msg of sortedMessages) {
      if (!msg || typeof msg !== "object") continue;
      const isUser = msg.role === "user";
      const msgCreatedAt = asTimestampMs(msg.createdAt);
      const msgAuthor = typeof msg.author === "string" ? msg.author : null;
      const msgId = asStr(msg.id);
      const rawBlocks: readonly TurnTableHistoryBlock[] = Array.isArray(msg.blocks)
        ? msg.blocks
        : [];
      for (let blockIdx = 0; blockIdx < rawBlocks.length; blockIdx += 1) {
        const block = rawBlocks[blockIdx];
        if (!block || typeof block !== "object") continue;
        if (block.helperId && !this.includeHelpers) continue;

        const rawBlock = block as unknown as Record<string, unknown>;
        const isTool = block.type === "tool_call";
        const isThinking = block.type === "thinking";
        const isError = block.type === "turn_error";
        const isCompaction = block.type === "compaction";
        const isPlan = block.type === "plan";
        const blockId = asStr(block.blockId) || `${msgId || turnId}:${blockIdx}`;
        const blockStepNumber =
          typeof block.stepNumber === "number" && Number.isFinite(block.stepNumber)
            ? block.stepNumber
            : null;
        const blockStepId = asTrimmedNullable(block.stepId);
        const blockCreatedAt = asTimestampMs(block.createdAt);
        const blockFinished = block.finished === true;
        const blockTruncated = block.truncated === true;

        // If the backend provided per-piece parts on a combined block, insert each piece individually!
        if (!isTool && Array.isArray(block.pieceParts) && block.pieceParts.length > 0) {
          for (const part of block.pieceParts) {
            const pSeq = asPositiveInt(part?.pieceSeq);
            if (pSeq === null) continue;
            const partText = typeof part.text === "string" ? part.text : extractToolText(part.text);
            const partPiece: StoredPiece = {
              pieceSeq: pSeq,
              coveredSeqs: [pSeq],
              pieceKind: isUser
                ? "user_input"
                : isThinking
                  ? "thinking"
                  : isCompaction
                    ? "compaction"
                    : isPlan
                      ? "plan"
                      : isError
                        ? "turn_error"
                        : "text",
              role: isUser ? "user" : isCompaction ? "system" : "assistant",
              channel: isThinking ? "reasoning" : isCompaction ? "compaction" : null,
              text: partText,
              source: "pact",
              step: blockStepNumber,
              stepId: blockStepId,
              partIndex: 0,
              blockId,
              truncated: blockTruncated,
              fullBytes: block.fullBytes ?? null,
              finished: historyTurn.complete === false ? false : blockFinished,
              messageId: isUser ? msgId || null : null,
              clientMessageId: msg.clientMessageId ?? null,
              ...(block.compaction ? { compaction: block.compaction } : {}),
              turnOrigin: block.turnOrigin ?? null,
              isMeta: block.isMeta === true,
              wakeupSource: block.wakeupSource ?? null,
              occurredAt: blockCreatedAt > 0 ? blockCreatedAt : (msgCreatedAt || startedAt),
              liveSeq: 0,
              bridgeSeq: 0,
              turnFailed: isError,
              systemLine: false,
              author: msgAuthor,
            };
            if (isAuthoritativeComplete) {
              turn.aggregateByKind.delete(partPiece.pieceKind);
              turn.aggregateCoveredThrough.delete(partPiece.pieceKind);
              turn.aggregateCoveredSeqs.delete(partPiece.pieceKind);
              if (turn.aggregateByKind.size === 0) turn.aggregateCoveredRanges = [];
            }
            if (this.upsertSequencedPiece(turn, partPiece)) changed = true;
          }
          continue;
        }

        const rawSeqs: number[] = Array.isArray(block.pieceSeqs)
          ? block.pieceSeqs
              .map(asPositiveInt)
              .filter((n: number | null): n is number => n !== null)
          : [];
        const singleSeq = asPositiveInt(block.pieceSeq);
        const coveredSeqs: number[] =
          rawSeqs.length > 0
            ? [...new Set<number>(rawSeqs)].sort((a, b) => a - b)
            : singleSeq !== null
              ? [singleSeq]
              : [];
        const pieceSeq: number | null = coveredSeqs.length > 0 ? coveredSeqs[0]! : null;

        const blockText =
          typeof block.text === "string" ? block.text : extractToolText(block.text ?? rawBlock.text);
        const blockInput =
          typeof block.input === "string"
            ? block.input
            : extractToolText(block.input ?? rawBlock.rawInput ?? rawBlock.arguments);
        const blockOutput =
          typeof block.output === "string"
            ? block.output
            : extractToolText(block.output ?? rawBlock.rawOutput ?? rawBlock.result);
        const toolName =
          asTrimmedNullable(block.name ?? rawBlock.toolName ?? rawBlock.title) ?? "tool";

        const callId = isTool ? (asTrimmedNullable(block.callId) ?? blockId) : null;
        const rawToolStatus = isTool
          ? normalizeToolStatusLocal(
              { status: block.status ?? (blockFinished ? "completed" : "running") },
              blockOutput.length > 0,
              blockFinished,
            )
          : null;
        const toolStopped =
          isTool &&
          (rawToolStatus === "stopped" ||
            isStoppedOutput(blockOutput, turn.stopped) ||
            (turn.stopped &&
              (rawToolStatus === "running" ||
                (rawToolStatus === "error" && blockOutput.trim().length === 0))));
        const toolStatus = toolStopped ? "stopped" : rawToolStatus;
        const toolOutput =
          toolStopped && isStoppedOutput(blockOutput, true) ? "" : blockOutput;

        const stoppedError = isError && isStoppedStatusText(blockText);
        const piece: StoredPiece = {
          pieceSeq,
          coveredSeqs,
          pieceKind: isUser
            ? "user_input"
            : isTool
              ? "tool_call"
              : isThinking
                ? "thinking"
                : isCompaction
                  ? "compaction"
                  : isPlan
                    ? "plan"
                    : isError
                      ? "turn_error"
                      : "text",
          role: isUser ? "user" : isCompaction ? "system" : "assistant",
          channel: isThinking ? "reasoning" : isCompaction ? "compaction" : null,
          text: isTool ? "" : stoppedError ? STOPPED_TEXT : blockText,
          source: "pact",
          step: blockStepNumber,
          stepId: blockStepId,
          partIndex: 0,
          blockId,
          truncated: blockTruncated,
          fullBytes: block.fullBytes ?? null,
          finished: historyTurn.complete === false ? false : blockFinished,
          messageId: isUser ? msgId || null : null,
          clientMessageId: msg.clientMessageId ?? null,
          ...(block.compaction ? { compaction: block.compaction } : {}),
          turnOrigin: block.turnOrigin ?? null,
          isMeta: block.isMeta === true,
          wakeupSource: block.wakeupSource ?? null,
          occurredAt: blockCreatedAt > 0 ? blockCreatedAt : (msgCreatedAt || startedAt),
          liveSeq: 0,
          bridgeSeq: 0,
          turnFailed: isError,
          systemLine: stoppedError,
          author: msgAuthor,
          ...(isTool && callId
            ? {
                tool: {
                  id: callId,
                  name: toolName,
                  status: toolStatus ?? "done",
                  args: blockInput,
                  result: toolOutput,
                },
              }
            : {}),
        };

        if (pieceSeq !== null) {
          if (isAuthoritativeComplete) {
            turn.aggregateByKind.delete(piece.pieceKind);
            turn.aggregateCoveredThrough.delete(piece.pieceKind);
            turn.aggregateCoveredSeqs.delete(piece.pieceKind);
            if (turn.aggregateByKind.size === 0) turn.aggregateCoveredRanges = [];
          }
          if (this.upsertSequencedPiece(turn, piece)) changed = true;
        } else {
          const key = callId ? `tool:${callId}` : `block:${blockId}`;
          turn.unsequenced.set(key, piece);
          if (piece.tool) this.mergeTurnToolIndex(turn, piece);
          changed = true;
        }
      }
    }

    // For incomplete history, merge any pending ambiguous WAL pieces not already
    // covered by the incoming recording pieces (complete history stays authoritative).
    if (pendingBucket && !isAuthoritativeComplete) {
      if (pendingBucket.overflowed) {
        this.recordBucketAsOutstandingGap(turnId, { frames: [], overflowed: true });
      }
      const coveredHistorySeqs = this.collectCoveredPieceSeqs(turn);
      for (const entry of pendingBucket.frames) {
        const seq = this.extractFramePieceSeq(entry.raw);
        if (seq !== null && coveredHistorySeqs.has(seq)) continue;
        if (this.addLiveFrame(entry.raw, "live")) {
          changed = true;
        }
      }
    }

    return changed;
  }

  /**
   * Counts the finished messages shown for a saved turn against the record and compares them.
   * Nothing happens when they are equal. Otherwise this one turn is taken from the record as it
   * stands there; its rows keep their keys, so only a row that differs is drawn again.
   */
  matchRecord(historyTurn: TurnTableHistoryTurn): { shown: number; recorded: number } | null {
    if (historyTurn.complete !== true || typeof historyTurn.finalizedAt !== "number" || historyTurn.dropped ||
        historyTurn.continuesBefore || historyTurn.continuesAfter) return null;
    const turn = this.turns.get(historyTurn.turnId.trim());
    if (!turn?.saved) return null;
    const record = new BridgeTurnTable({ agentId: this.agentId, sessionId: this.sessionId, includeHelpers: this.includeHelpers });
    record.addHistoryTurn(historyTurn);
    const saved = record.turns.get(turn.turnId);
    if (!saved) return null;
    const rendered = this.renderInternalTurn(saved);
    // A record with missing steps must not take away what is on screen.
    if (rendered.holes.length) return null;
    const shown = finishedMessages(this.renderInternalTurn(turn));
    const recorded = finishedMessages(rendered);
    const same = shown.length === recorded.length && recorded.every((message, at) => {
      const other = shown[at]!;
      // A long text comes shortened from the record, and may have been opened in full here.
      return other.kind === message.kind &&
        (other.text === message.text || (message.truncated && other.text.length >= message.text.length));
    });
    if (same) return null;
    for (const [key, piece] of turn.unsequenced) {
      if (piece.source !== "pact" && (piece.systemLine || piece.turnFailed)) saved.unsequenced.set(key, piece);
    }
    saved.orderIndex = turn.orderIndex;
    saved.startedAt = turn.startedAt;
    saved.firstStep = turn.firstStep;
    saved.lastStep = turn.lastStep;
    saved.stepsByBoot = turn.stepsByBoot;
    this.turns.set(turn.turnId, saved);
    return { shown: shown.length, recorded: recorded.length };
  }

  private hasCrossBootStepReset(list: readonly InternalTurn[]): boolean {
    // Detect an actual step counter reset across a daemon restart where a strictly
    // earlier timed turn (>5s) has a higher firstStep than a later timed turn.
    // Monotonic steps across multiple boots (e.g. step 1 -> 3 -> 10) are NOT a reset.
    const timed = list
      .filter((t) => t.startedAt > 0 && t.firstStep !== null && t.firstStep > 0)
      .sort((a, b) => a.startedAt - b.startedAt);
    if (timed.length < 2) return false;
    let left = 0;
    let maxEarlierStep = 0;
    for (let right = 0; right < timed.length; right += 1) {
      const cur = timed[right]!;
      while (left < right && timed[left]!.startedAt + 5_000 < cur.startedAt) {
        const s = timed[left]!.firstStep as number;
        if (s > maxEarlierStep) maxEarlierStep = s;
        left += 1;
      }
      if (maxEarlierStep > 0 && (cur.firstStep as number) < maxEarlierStep) {
        return true;
      }
    }
    return false;
  }

  private orderedInternalTurns(): InternalTurn[] {
    const list = [...this.turns.values()];
    const allHaveStep =
      list.every((t) => t.firstStep !== null && t.firstStep > 0) &&
      !this.hasCrossBootStepReset(list);
    return list.sort((a, b) => {
      if (allHaveStep) {
        if (a.firstStep !== b.firstStep) {
          return (a.firstStep as number) - (b.firstStep as number);
        }
        if (a.startedAt !== b.startedAt) {
          return a.startedAt - b.startedAt;
        }
        return a.orderIndex - b.orderIndex;
      }
      const aHasTime = a.startedAt > 0 ? 0 : 1;
      const bHasTime = b.startedAt > 0 ? 0 : 1;
      if (aHasTime !== bHasTime) return aHasTime - bHasTime;
      if (a.startedAt !== b.startedAt) return a.startedAt - b.startedAt;
      const aStep = a.firstStep ?? Number.MAX_SAFE_INTEGER;
      const bStep = b.firstStep ?? Number.MAX_SAFE_INTEGER;
      if (aStep !== bStep) return aStep - bStep;
      return a.orderIndex - b.orderIndex;
    });
  }

  private renderInternalTurn(turn: InternalTurn): RenderedTurn {
    const coveredSeqs = new Set<number>();
    let maxCoveredSeq = 0;

    for (const [seq, piece] of turn.pieces.entries()) {
      coveredSeqs.add(seq);
      if (seq > maxCoveredSeq) maxCoveredSeq = seq;
      for (const extra of piece.coveredSeqs) {
        coveredSeqs.add(extra);
        if (extra > maxCoveredSeq) maxCoveredSeq = extra;
      }
    }
    for (const extra of turn.coveredAuxiliarySeqs) {
      coveredSeqs.add(extra);
      if (extra > maxCoveredSeq) maxCoveredSeq = extra;
    }
    if (turn.turnEndPieceSeq !== null) {
      coveredSeqs.add(turn.turnEndPieceSeq);
      if (turn.turnEndPieceSeq > maxCoveredSeq) maxCoveredSeq = turn.turnEndPieceSeq;
    }

    const upper = Math.max(turn.expectedPieces ?? 0, maxCoveredSeq);
    const holes: number[] = [];
    const segments: RenderedTurnSegment[] = [];
    const textParts: string[] = [];
    const emittedToolIds = new Set<string>();

    // Emit any aggregate running-turn replacement BEFORE newer sequenced pieces.
    for (const piece of turn.aggregateByKind.values()) {
      if (piece.role === "assistant" && piece.channel === null && !piece.systemLine && !piece.turnFailed && !piece.tool) {
        textParts.push(piece.text);
      }
      segments.push({
        kind: "piece",
        pieceSeq: 0,
        pieceKind: piece.pieceKind,
        role: piece.role,
        channel: piece.channel,
        text: piece.text,
        source: piece.source,
        step: piece.step,
        stepId: piece.stepId,
        blockId: piece.blockId,
        truncated: piece.truncated,
        fullBytes: piece.fullBytes,
        messageId: piece.messageId,
        clientMessageId: piece.clientMessageId,
        ...(piece.compaction ? { compaction: piece.compaction } : {}),
        turnOrigin: piece.turnOrigin,
        isMeta: piece.isMeta,
        wakeupSource: piece.wakeupSource,
        occurredAt: piece.occurredAt,
        turnFailed: piece.turnFailed,
        systemLine: piece.systemLine,
      });
    }

    if (upper > 0) {
      let maxAggCovered = 0;
      if (!turn.saved) {
        maxAggCovered = turn.turnCoveredThrough;
        if (turn.aggregateByKind.size > 0) {
          for (const covered of turn.aggregateCoveredThrough.values()) {
            if (covered > maxAggCovered) maxAggCovered = covered;
          }
        }
      }
      let pendingMissing: number[] = [];
      const flushMissing = () => {
        if (pendingMissing.length > 0) {
          segments.push({ kind: "hole", missingSeqs: pendingMissing });
          pendingMissing = [];
        }
      };

      // The cursor, not a missing-piece warning, represents the unread prefix.
      let first = 1;
      if (turn.continuesBefore) {
        first = upper + 1;
        for (const seq of turn.pieces.keys()) first = Math.min(first, seq);
      }
      for (let seq = first; seq <= upper; seq += 1) {
        const piece = turn.pieces.get(seq);
        if (piece) {
          flushMissing();
          if (piece.tool) {
            if (emittedToolIds.has(piece.tool.id)) continue;
            emittedToolIds.add(piece.tool.id);
            const canonical = turn.toolsByCallId.get(piece.tool.id)?.tool ?? piece.tool;
            segments.push({
              kind: "piece",
              pieceSeq: seq,
              pieceKind: piece.pieceKind,
              role: piece.role,
              channel: piece.channel,
              text: "",
              source: piece.source,
              step: piece.step,
              stepId: piece.stepId,
              blockId: piece.blockId,
              truncated: piece.truncated,
              fullBytes: piece.fullBytes,
              messageId: piece.messageId,
              clientMessageId: piece.clientMessageId,
              ...(piece.compaction ? { compaction: piece.compaction } : {}),
              turnOrigin: piece.turnOrigin,
              isMeta: piece.isMeta,
              wakeupSource: piece.wakeupSource,
              occurredAt: piece.occurredAt,
              turnFailed: piece.turnFailed,
              systemLine: piece.systemLine,
              tool: { ...canonical },
            });
            continue;
          }
          if (!piece.tool && piece.source === "pact" && turn.aggregateByKind.has(piece.pieceKind)) {
            // Preserve the fuller aggregate text while PACT history is still incomplete
            // (never suppress new live sequenced pieces; authoritative complete history
            // deletes the aggregate entry above).
            continue;
          }
          if (piece.role === "assistant" && piece.channel === null && !piece.systemLine && !piece.turnFailed) {
            textParts.push(piece.text);
          }
          segments.push({
            kind: "piece",
            pieceSeq: seq,
            pieceKind: piece.pieceKind,
            role: piece.role,
            channel: piece.channel,
            text: piece.text,
            source: piece.source,
            step: piece.step,
            stepId: piece.stepId,
            blockId: piece.blockId,
            truncated: piece.truncated,
            fullBytes: piece.fullBytes,
            messageId: piece.messageId,
            clientMessageId: piece.clientMessageId,
            ...(piece.compaction ? { compaction: piece.compaction } : {}),
            turnOrigin: piece.turnOrigin,
            isMeta: piece.isMeta,
            wakeupSource: piece.wakeupSource,
            occurredAt: piece.occurredAt,
            turnFailed: piece.turnFailed,
            systemLine: piece.systemLine,
          });
        } else if (
          coveredSeqs.has(seq) ||
          seq <= maxAggCovered ||
          (!turn.saved &&
            turn.aggregateCoveredRanges.some(([s, e]) => seq >= s && seq <= e))
        ) {
          // Covered either by `turnEndPieceSeq`, a multi-seq complete block, or bridge-reported aggregate coverage.
          flushMissing();
        } else {
          holes.push(seq);
          pendingMissing.push(seq);
        }
      }
      flushMissing();
    }

    // Append any unsequenced blocks (e.g. legacy PACT blocks without pieceSeq or scopedAfterEnd notices).
    let syntheticSeq = upper;
    for (const piece of turn.unsequenced.values()) {
      if (piece.tool) {
        if (emittedToolIds.has(piece.tool.id)) continue;
        emittedToolIds.add(piece.tool.id);
      }
      syntheticSeq += 1;
      if (piece.role === "assistant" && piece.channel === null && !piece.systemLine && !piece.turnFailed && !piece.tool) {
        textParts.push(piece.text);
      }
      const toolOut = piece.tool
        ? { ...(turn.toolsByCallId.get(piece.tool.id)?.tool ?? piece.tool) }
        : undefined;
      segments.push({
        kind: "piece",
        pieceSeq: syntheticSeq,
        pieceKind: piece.pieceKind,
        role: piece.role,
        channel: piece.channel,
        text: piece.text,
        source: piece.source,
        step: piece.step,
        stepId: piece.stepId,
        blockId: piece.blockId,
        truncated: piece.truncated,
        fullBytes: piece.fullBytes,
        messageId: piece.messageId,
        clientMessageId: piece.clientMessageId,
        ...(piece.compaction ? { compaction: piece.compaction } : {}),
        turnOrigin: piece.turnOrigin,
        isMeta: piece.isMeta,
        wakeupSource: piece.wakeupSource,
        occurredAt: piece.occurredAt,
        turnFailed: piece.turnFailed,
        systemLine: piece.systemLine,
        ...(toolOut ? { tool: toolOut } : {}),
      });
    }

    return {
      turnId: turn.turnId,
      saved: turn.saved,
      historyFinalized: turn.historyFinalized,
      ...(turn.durablePage && !turn.snapshotTruncated && segments.length &&
        segments.every(segment => segment.kind !== "hole" && segment.source === "pact")
        ? { durablePage: true } : {}),
      ended: turn.ended,
      stopped: turn.stopped,
      expectedPieces: turn.expectedPieces,
      holes,
      text: textParts.join(""),
      segments,
      startedAt: turn.startedAt,
      finalizedAt: turn.finalizedAt,
      firstStep: turn.firstStep,
      lastStep: turn.lastStep,
      snapshotTruncated: turn.snapshotTruncated,
      snapshotFramesOmitted: turn.snapshotFramesOmitted,
      snapshotOmittedFromSeq: turn.snapshotOmittedFromSeq,
      snapshotOmittedToSeq: turn.snapshotOmittedToSeq,
      snapshotTruncatedReason: turn.snapshotTruncatedReason,
    };
  }

  /** Record or clear explicit snapshot truncation metadata for an open/ended-unconfirmed turn
   *  (including empty truncated turns whose frames were completely omitted, and authoritative
   *  non-truncated snapshot recovery that clears prior omissions while keeping the turn unsaved). */
  recordSnapshotTurnTruncation(info: {
    turnId: string;
    startedAt?: number;
    ended?: boolean;
    hasFrames?: boolean;
    framesTruncated?: boolean;
    framesOmitted?: number;
    omittedFromSeq?: number | null;
    omittedToSeq?: number | null;
    truncatedReason?: string | null;
  }): boolean {
    const turnId = info.turnId.trim();
    if (!turnId || this.rewoundTurnIds.has(turnId)) return false;
    const isTruncated = Boolean(info.framesTruncated) || (info.framesOmitted ?? 0) > 0;
    const existing = this.turns.get(turnId);
    if (!isTruncated && !existing && !info.ended) return false;
    const turn = existing ?? this.getOrCreateTurn(turnId, info.startedAt ?? 0, null);
    if (turn.saved && !turn.snapshotTruncated) return false;
    let changed = !existing;
    if (info.ended) turn.endedOnBridge = true;
    if (info.ended && !turn.ended) {
      turn.ended = true;
      turn.active = false;
      changed = true;
    }
    if (!isTruncated && info.hasFrames) {
      if (turn.snapshotTruncated || turn.snapshotFramesOmitted > 0) {
        turn.snapshotTruncated = false;
        turn.snapshotFramesOmitted = 0;
        turn.snapshotOmittedFromSeq = null;
        turn.snapshotOmittedToSeq = null;
        turn.snapshotTruncatedReason = null;
        changed = true;
      }
      if (this.outstandingGapTurnIds.delete(turnId)) {
        changed = true;
      }
      return changed;
    }
    if (isTruncated) {
      if (!turn.snapshotTruncated) {
        turn.snapshotTruncated = true;
        changed = true;
      }
      const omitted = typeof info.framesOmitted === "number" && Number.isFinite(info.framesOmitted)
        ? Math.max(0, Math.floor(info.framesOmitted))
        : 0;
      if (omitted > turn.snapshotFramesOmitted) {
        turn.snapshotFramesOmitted = omitted;
        changed = true;
      }
      if (typeof info.omittedFromSeq === "number" && Number.isFinite(info.omittedFromSeq)) {
        const nextFrom =
          turn.snapshotOmittedFromSeq === null
            ? info.omittedFromSeq
            : Math.min(turn.snapshotOmittedFromSeq, info.omittedFromSeq);
        if (nextFrom !== turn.snapshotOmittedFromSeq) {
          turn.snapshotOmittedFromSeq = nextFrom;
          changed = true;
        }
      }
      if (typeof info.omittedToSeq === "number" && Number.isFinite(info.omittedToSeq)) {
        const nextTo =
          turn.snapshotOmittedToSeq === null
            ? info.omittedToSeq
            : Math.max(turn.snapshotOmittedToSeq, info.omittedToSeq);
        if (nextTo !== turn.snapshotOmittedToSeq) {
          turn.snapshotOmittedToSeq = nextTo;
          changed = true;
        }
      }
      if (info.truncatedReason && !turn.snapshotTruncatedReason) {
        turn.snapshotTruncatedReason = info.truncatedReason;
        changed = true;
      }

    }
    return changed;
  }

  getTurn(turnId: string): RenderedTurn | null {
    const turn = this.turns.get(turnId.trim());
    return turn ? this.renderInternalTurn(turn) : null;
  }

  renderTurns(): readonly RenderedTurn[] {
    return this.orderedInternalTurns().map((t) => this.renderInternalTurn(t));
  }

  /**
   * Project all turns in the table to `NexusConversationRow`-compatible rows.
   * Adjacent text/thinking pieces coalesce ONLY across contiguous present pieces
   * (never across a hole or an intervening tool/user piece).
   */
  toConversationRows(options?: { author?: string; me?: string }): TurnTableConversationRow[] {
    const authorName = options?.author ?? (this.agentId || "agent");
    const meName = options?.me ?? "operator";
    const rows: TurnTableConversationRow[] = [];

    for (const turn of this.renderTurns()) {
      const durable = turn.saved || turn.durablePage === true;
      const missingSeqs = turn.holes.length > 0 ? turn.holes : undefined;
      const turnRows: TurnTableConversationRow[] = [];
      let hasStoppedRow = false;
      // Delay the notice until a visible piece follows it. Empty blocks and
      // merged tool results cannot anchor a notice above the thinking footer.
      let pendingGap: readonly number[] | undefined;
      const pushPiece = (row: TurnTableConversationRow) => {
        if (pendingGap && !row.turnFailed) {
          const first = pendingGap[0]!;
          turnRows.push({
            key: `bridge:turn:${turn.turnId}:hole:${first}`,
            rowSource: "live",
            order: row.order,
            channel: null,
            author: authorName,
            authorKind: "system",
            sessionId: this.sessionId || null,
            bridgeAgentId: this.agentId || null,
            bridgeHelperId: null,
            bridgeTurnId: turn.turnId,
            bridgePieceSeq: first,
            bridgeTurnComplete: turn.saved,
            bridgeMissingPieceSeqs: pendingGap,
            bridgeFinished: false,
            mine: false,
            when: row.when,
            body: turn.historyFinalized ? UNSAVED_STEPS : LOADING_STEPS,
            markdownSettled: true,
            systemLine: true,
            turnFailed: false,
          });
        }
        pendingGap = undefined;
        turnRows.push(row);
      };

      let i = 0;
      while (i < turn.segments.length) {
        const seg = turn.segments[i]!;
        if (seg.kind === "hole") {
          pendingGap = seg.missingSeqs;
          i += 1;
          continue;
        }

        // Skip empty non-tool, non-error, non-truncated pieces.
        if (!seg.tool && !seg.turnFailed && !seg.systemLine && !seg.truncated && seg.text.trim().length === 0) {
          i += 1;
          continue;
        }

        // Deduplicate stopped marker rows inside a turn.
        if (seg.systemLine && seg.turnFailed && seg.text === STOPPED_TEXT) {
          if (hasStoppedRow) {
            i += 1;
            continue;
          }
          hasStoppedRow = true;
        }

        // Coalesce contiguous text/thinking pieces of the same (role, channel) with NO hole in between.
        const canCoalesce =
          !seg.tool &&
          seg.role === "assistant" &&
          !seg.turnFailed &&
          !seg.systemLine &&
          (!seg.truncated || seg.pieceSeq === 0);

        if (canCoalesce) {
          let body = seg.text;
          const parts: Array<{ pieceSeq: number; text: string }> = [
            { pieceSeq: seg.pieceSeq, text: seg.text },
          ];
          let allPact = seg.source === "pact";
          let j = i + 1;
          while (j < turn.segments.length) {
            const next = turn.segments[j]!;
            if (
              next.kind !== "piece" ||
              next.tool ||
              next.role !== seg.role ||
              next.channel !== seg.channel ||
              next.turnFailed ||
              next.systemLine ||
              next.truncated
            ) {
              break;
            }
            body += next.text;
            parts.push({ pieceSeq: next.pieceSeq, text: next.text });
            if (next.source !== "pact") allPact = false;
            j += 1;
          }
          if (body.trim().length > 0) {
            pushPiece({
              key: `bridge:turn:${turn.turnId}:seq:${seg.pieceSeq}:${seg.channel ?? "text"}`,
              rowSource: durable && allPact ? "pact" : "live",
              ...(seg.step !== null ? { order: { kind: "step", step: seg.step } } : {}),
              channel: seg.channel,
              author: authorName,
              authorKind: "agent",
              sessionId: this.sessionId || null,
              bridgeAgentId: this.agentId || null,
              bridgeHelperId: null,
              bridgeTurnId: turn.turnId,
              bridgePieceSeq: seg.pieceSeq,
              bridgePieceParts: parts,
              ...(turn.expectedPieces !== null ? { bridgeExpectedPieces: turn.expectedPieces } : {}),
              bridgeTurnComplete: turn.saved,
              ...(missingSeqs ? { bridgeMissingPieceSeqs: missingSeqs } : {}),
              bridgeStepId: seg.stepId,
              bridgePartIndex: 0,
              bridgeFinished: durable,
              bridgeBlockId: seg.blockId,
              bridgeTruncated: seg.truncated,
              bridgeFullBytes: null,
              mine: false,
              when: seg.occurredAt || turn.startedAt,
              body,
              markdownSettled: turn.saved || turn.ended,
            });
          }
          i = j;
          continue;
        }

        const isUser = seg.role === "user";
        const rowKey = seg.tool
          ? `bridge:tool:main:${turn.turnId}:${seg.tool.id}`
          : `bridge:turn:${turn.turnId}:seq:${seg.pieceSeq}:${seg.pieceKind}`;
        pushPiece({
          key: rowKey,
          rowSource: durable && seg.source === "pact" ? "pact" : "live",
          ...(seg.step !== null ? { order: { kind: "step", step: seg.step } } : {}),
          channel: seg.channel,
          author: isUser ? meName : authorName,
          authorKind: isUser ? "human" : seg.role === "system" ? "system" : "agent",
          sessionId: this.sessionId || null,
          bridgeAgentId: this.agentId || null,
          bridgeHelperId: null,
          bridgeTurnId: turn.turnId,
          bridgePieceSeq: seg.pieceSeq,
          ...(turn.expectedPieces !== null ? { bridgeExpectedPieces: turn.expectedPieces } : {}),
          bridgeTurnComplete: turn.saved,
          ...(missingSeqs ? { bridgeMissingPieceSeqs: missingSeqs } : {}),
          bridgeStepId: seg.stepId,
          bridgePartIndex: 0,
          bridgeFinished: durable,
          bridgeBlockId: seg.blockId,
          bridgeTruncated: seg.truncated,
          bridgeFullBytes: seg.fullBytes,
          mine: isUser,
          when: seg.occurredAt || turn.startedAt,
          body: seg.tool ? "" : seg.text,
          markdownSettled: turn.saved || turn.ended,
          ...(seg.systemLine ? { systemLine: true } : {}),
          ...(seg.turnFailed ? { turnFailed: true } : {}),
          ...(seg.messageId ? { messageId: seg.messageId } : {}),
          ...(seg.clientMessageId ? { clientMessageId: seg.clientMessageId } : {}),
          ...(seg.compaction ? { compaction: seg.compaction } : {}),
          ...(seg.turnOrigin ? { turnOrigin: seg.turnOrigin } : {}),
          ...(seg.isMeta ? { isMeta: true } : {}),
          ...(seg.wakeupSource ? { wakeupSource: seg.wakeupSource } : {}),
          ...(seg.tool ? { tool: { ...seg.tool } } : {}),
        });
        i += 1;
      }

      if (turn.stopped && !hasStoppedRow) {
        turnRows.push({
          key: `bridge:turn:${turn.turnId}:stopped`,
          rowSource: durable ? "pact" : "live",
          ...(turn.lastStep !== null
            ? { order: { kind: "step", step: turn.lastStep, liveSeq: Number.MAX_SAFE_INTEGER } }
            : {}),
          channel: null,
          author: authorName,
          authorKind: "agent",
          sessionId: this.sessionId || null,
          bridgeAgentId: this.agentId || null,
          bridgeHelperId: null,
          bridgeTurnId: turn.turnId,
          bridgeTurnComplete: turn.saved,
          bridgeFinished: durable,
          mine: false,
          when: turn.finalizedAt || turn.startedAt,
          body: STOPPED_TEXT,
          markdownSettled: true,
          systemLine: true,
          turnFailed: true,
        });
      }

      // Attach turn-level end & unsaved metadata AT MOST ONCE on the final non-user row
      // (preferring the last message/system row over tool rows; never on user bubbles).
      let terminalRow: TurnTableConversationRow | null = null;
      for (let k = turnRows.length - 1; k >= 0; k -= 1) {
        const candidate = turnRows[k]!;
        if (!candidate.mine && !candidate.tool && !candidate.key.startsWith(`bridge:turn:${turn.turnId}:hole:`)) {
          terminalRow = candidate;
          break;
        }
      }
      if (!terminalRow) {
        for (let k = turnRows.length - 1; k >= 0; k -= 1) {
          const candidate = turnRows[k]!;
          if (!candidate.mine) {
            terminalRow = candidate;
            break;
          }
        }
      }
      if (terminalRow) {
        if (!durable) {
          terminalRow.bridgeUnsaved = true;
          if (turn.finalizedAt !== null && turn.finalizedAt > 0) {
            terminalRow.bridgeFinalizedAt = turn.finalizedAt;
          }
        }
        if (turn.ended && !durable) {
          terminalRow.liveTurnEnded = true;
        } else if (turn.ended && durable) {
          terminalRow.recordedTurnEnded = true;
        }
      }

      rows.push(...turnRows);
    }

    return rows;
  }
}
