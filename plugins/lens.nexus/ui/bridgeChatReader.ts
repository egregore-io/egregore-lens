// Headless chat reader over the Nexus Lens bridge live stream.
// Gated per-agent (default off) and active only for headless sessions when the
// connected bridge advertises `live_wal` with `liveStatus === "connected"`.
import { emitNexusPluginLog } from "./chatStreamLog";
import type { NexusConversationRow } from "./chatContract";
import {
  orderConversationRows,
} from "./conversationOrder";
import { sayStopped, saysStopped } from "./refusal";
import {
  BridgeTurnTable,
  LOADING_STEPS,
  UNSAVED_STEPS,
  type RenderedTurn,
  addCoveredInteger,
  asTimestampMs,
  hasCoveredInteger,
  helperIdOf,
  liveCompaction,
  type IntRange,
  type SavedTurnsWatermark,
  type TurnTableHistoryTurn,
} from "./bridgeTurnTable";

export { BridgeTurnTable, type SavedTurnsWatermark };

const BRIDGE_CHAT_AGENTS_KEY = "lens.bridgeChat.agents";
const BRIDGE_HEADED_CHAT_AGENTS_KEY = "lens.bridgeChat.headedAgents";

let defaultStorageCache: Set<string> | null = null;
let defaultStorageRef: Storage | null = null;
let defaultHeadedCache: Set<string> | null = null;
let defaultHeadedRef: Storage | null = null;

function resolveStorage(explicit?: Storage | null): Storage | null {
  if (explicit !== undefined) return explicit;
  return typeof localStorage !== "undefined" ? localStorage : null;
}

function readEnabledSetFromStorage(store: Storage | null, key = BRIDGE_CHAT_AGENTS_KEY): Set<string> {
  if (!store) return new Set();
  try {
    const raw = store.getItem(key);
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((v): v is string => typeof v === "string" && v.trim().length > 0));
  } catch {
    return new Set();
  }
}

function getEnabledSet(storage?: Storage | null): Set<string> {
  if (storage !== undefined) {
    return readEnabledSetFromStorage(storage, BRIDGE_CHAT_AGENTS_KEY);
  }
  const store = resolveStorage();
  if (!store) return new Set();
  if (defaultStorageCache && defaultStorageRef === store) {
    return defaultStorageCache;
  }
  defaultStorageRef = store;
  defaultStorageCache = readEnabledSetFromStorage(store, BRIDGE_CHAT_AGENTS_KEY);
  return defaultStorageCache;
}

function getHeadedEnabledSet(storage?: Storage | null): Set<string> {
  if (storage !== undefined) {
    return readEnabledSetFromStorage(storage, BRIDGE_HEADED_CHAT_AGENTS_KEY);
  }
  const store = resolveStorage();
  if (!store) return new Set();
  if (defaultHeadedCache && defaultHeadedRef === store) {
    return defaultHeadedCache;
  }
  defaultHeadedRef = store;
  defaultHeadedCache = readEnabledSetFromStorage(store, BRIDGE_HEADED_CHAT_AGENTS_KEY);
  return defaultHeadedCache;
}

export function resetBridgeChatEnabledCacheForTests(): void {
  defaultStorageCache = null;
  defaultStorageRef = null;
  defaultHeadedCache = null;
  defaultHeadedRef = null;
}

export function isBridgeChatEnabled(agentId: string, storage?: Storage | null): boolean {
  const id = agentId.trim();
  if (!id) return false;
  return getEnabledSet(storage).has(id);
}

export function isBridgeHeadedChatEnabled(agentId: string, storage?: Storage | null): boolean {
  const id = agentId.trim();
  if (!id) return false;
  return getHeadedEnabledSet(storage).has(id);
}

export function anyBridgeChatEnabled(storage?: Storage | null): boolean {
  return getEnabledSet(storage).size > 0 || getHeadedEnabledSet(storage).size > 0;
}

export function setBridgeChatEnabled(agentId: string, enabled: boolean, storage?: Storage | null): void {
  const id = agentId.trim();
  if (!id) return;
  const store = resolveStorage(storage);
  if (!store) return;
  const current = new Set(getEnabledSet(storage));
  if (enabled) current.add(id);
  else current.delete(id);
  try {
    if (current.size === 0) store.removeItem(BRIDGE_CHAT_AGENTS_KEY);
    else store.setItem(BRIDGE_CHAT_AGENTS_KEY, JSON.stringify([...current].sort()));
  } catch {
    // Ignore storage quota / privacy mode errors.
  }
  if (storage === undefined) {
    defaultStorageRef = store;
    defaultStorageCache = current;
  }
}

export function setBridgeHeadedChatEnabled(agentId: string, enabled: boolean, storage?: Storage | null): void {
  const id = agentId.trim();
  if (!id) return;
  const store = resolveStorage(storage);
  if (!store) return;
  const current = new Set(getHeadedEnabledSet(storage));
  if (enabled) current.add(id);
  else current.delete(id);
  try {
    if (current.size === 0) store.removeItem(BRIDGE_HEADED_CHAT_AGENTS_KEY);
    else store.setItem(BRIDGE_HEADED_CHAT_AGENTS_KEY, JSON.stringify([...current].sort()));
  } catch {
    // Ignore storage quota / privacy mode errors.
  }
  if (storage === undefined) {
    defaultHeadedRef = store;
    defaultHeadedCache = current;
  }
}

export function shouldReadChatOverBridge(opts: {
  agentId: string | null | undefined;
  isHeadless: boolean;
  bridgeAvailable: boolean;
  storage?: Storage | null;
}): boolean {
  if (!opts.bridgeAvailable || !opts.isHeadless || !opts.agentId) return false;
  return isBridgeChatEnabled(opts.agentId, opts.storage);
}

export function shouldReadHeadedChatOverBridge(opts: {
  agentId: string | null | undefined;
  isHeaded: boolean;
  bridgeAvailable: boolean;
  storage?: Storage | null;
}): boolean {
  if (!opts.bridgeAvailable || !opts.isHeaded || !opts.agentId) return false;
  return isBridgeHeadedChatEnabled(opts.agentId, opts.storage);
}

export type BridgeFrame = Record<string, unknown>;

export type NormalizedBridgePiece = {
  bootId: string;
  liveSeq: number;
  bridgeSeq: number;
  agentId: string;
  sessionId: string;
  helperId: string | null;
  step: number;
  stepId: string | null;
  partIndex: number | null;
  pieceKind: string;
  pieceSeq: number | null;
  pieceCount: number | null;
  complete: boolean | null;
  turnId: string;
  explicitTurnId: string | null;
  messageId: string | null;
  clientMessageId: string | null;
  compaction?: NexusConversationRow["compaction"];
  turnOrigin?: string | null;
  isMeta?: boolean;
  wakeupSource?: string | null;
  occurredAt: number;
  program: string;
  payload: Record<string, unknown>;
};

function rec(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function num(v: unknown, fallback = 0): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

export function stringifyToolData(v: unknown): string {
  if (typeof v === "string") return v;
  if (v === null || v === undefined) return "";
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

function extractToolContentBlockText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (const item of value) {
      if (typeof item === "string") {
        parts.push(item);
        continue;
      }
      const obj = rec(item);
      if (!obj) continue;
      if (typeof obj.text === "string") {
        parts.push(obj.text);
        continue;
      }
      const nested = rec(obj.content);
      if (nested && typeof nested.text === "string") {
        parts.push(nested.text);
      }
    }
    if (parts.length > 0) return parts.join("");
    return stringifyToolData(value);
  }
  const obj = rec(value);
  if (obj && typeof obj.text === "string") return obj.text;
  return stringifyToolData(value);
}

export function extractToolResult(payload: Record<string, unknown>): string {
  const candidates = [
    payload.result,
    payload.output,
    payload.content,
    payload.rawOutput,
    payload.text,
  ];
  for (const candidate of candidates) {
    if (candidate === null || candidate === undefined) continue;
    const extracted = extractToolContentBlockText(candidate);
    if (extracted) return extracted;
  }
  return "";
}

const CLAUDE_STOPPED_WHILE_RUNNING_RE =
  /^\s*The user doesn't want to proceed with this tool use\b[\s\S]*\bstopped while running\b/i;
const HARNESS_STOPPED_TOOL_RE =
  /^\s*(?:The user doesn't want to proceed with this tool use\b|User rejected tool use\b|Tool use was cancelled\b|Tool execution aborted\b)/i;

/** Recognize synthetic model-instruction rejection text written by a harness
 * (notably Claude Code) when the user stopped a running tool call, so Lens
 * renders the command as stopped without leaking prompt boilerplate. */
export function isStoppedToolOutput(text: string, inStoppedTurn = false): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (CLAUDE_STOPPED_WHILE_RUNNING_RE.test(trimmed)) return true;
  return inStoppedTurn && HARNESS_STOPPED_TOOL_RE.test(trimmed);
}

export function normalizeToolStatus(
  payload: Record<string, unknown>,
  hasResult: boolean,
  isResultPiece: boolean,
): string {
  const isError = payload.isError === true || payload.is_error === true;
  const raw = str(payload.status).trim().toLowerCase();
  if (raw === "stopped" || raw === "interrupted") {
    return "stopped";
  }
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

export function mergeToolStatus(current: string, incoming: string): string {
  if (current === "stopped" || incoming === "stopped") return "stopped";
  if (current === "error") return "error";
  if (current === "done" && incoming !== "error") return "done";
  return incoming || current;
}

/**
 * Deterministic row key shared by both live bridge rows and saved `session.history`
 * blocks so a live row becoming a saved block keeps the EXACT same React/DOM key
 * and never causes a scroll jump.
 */
export function bridgeStableRowKey(input: {
  helperId?: string | null;
  turnId?: string | null;
  stepId?: string | null;
  partIndex?: number | null;
  callId?: string | null;
  messageId?: string | null;
  blockId?: string | null;
  step?: number | null;
  channel?: string | null;
}): string {
  const helper = (input.helperId ?? "").trim() || "main";
  const turnId = (input.turnId ?? "").trim();
  const callId = (input.callId ?? "").trim();
  if (callId) {
    return turnId
      ? `bridge:tool:${helper}:${turnId}:${callId}`
      : `bridge:tool:${helper}:${callId}`;
  }
  const partSuffix =
    typeof input.partIndex === "number" && Number.isFinite(input.partIndex) && input.partIndex > 0
      ? `:${Math.floor(input.partIndex)}`
      : "";
  const stepId = (input.stepId ?? "").trim();
  if (stepId) {
    const turnSegment = turnId ? `${turnId}:` : "";
    return input.channel
      ? `bridge:step:${helper}:${turnSegment}${stepId}:${input.channel}${partSuffix}`
      : `bridge:step:${helper}:${turnSegment}${stepId}${partSuffix}`;
  }
  const messageId = (input.messageId ?? "").trim();
  if (messageId) return `bridge:msg:${messageId}`;
  const blockId = (input.blockId ?? "").trim();
  if (blockId) return `bridge:block:${blockId}`;
  const step = typeof input.step === "number" && Number.isFinite(input.step) ? input.step : 0;
  const turnSegment = turnId ? `${turnId}:` : "";
  return input.channel
    ? `bridge:${turnSegment}${step}:${input.channel}${partSuffix}`
    : `bridge:${turnSegment}${step}${partSuffix}`;
}

export function normalizeBridgeFrame(raw: BridgeFrame): NormalizedBridgePiece | null {
  const eventName = str(raw.event);
  if (eventName && eventName !== "live.piece" && eventName !== "live.turn_recorded") return null;

  const isAggregate = rec(raw.data)?.aggregate === true;
  const outer = typeof raw.step === "number" || isAggregate ? raw : (rec(raw.data) ?? raw);
  const inner = rec(outer.data) ?? outer;
  const pieceKind =
    eventName === "live.turn_recorded"
      ? "turn_recorded"
      : str(inner.pieceKind) || str(inner.kind) || str(outer.pieceKind);
  if (!pieceKind) return null;

  const payload = rec(inner.payload) ?? inner;
  const rawPieceSeq = inner.pieceSeq ?? outer.pieceSeq ?? payload.pieceSeq;
  const pieceSeq =
    typeof rawPieceSeq === "number" && Number.isFinite(rawPieceSeq) && rawPieceSeq >= 1
      ? Math.floor(rawPieceSeq)
      : null;
  const rawPieceCount = inner.pieceCount ?? outer.pieceCount ?? payload.pieceCount;
  const pieceCount =
    typeof rawPieceCount === "number" && Number.isFinite(rawPieceCount) && rawPieceCount >= 1
      ? Math.floor(rawPieceCount)
      : null;
  const dropped =
    outer.dropped === true || inner.dropped === true || payload.dropped === true;
  const rawComplete =
    typeof outer.complete === "boolean"
      ? outer.complete
      : typeof inner.complete === "boolean"
        ? inner.complete
        : typeof payload.complete === "boolean"
          ? payload.complete
          : null;
  const complete = rawComplete === null ? null : rawComplete && !dropped;

  const explicitTurnId = str(inner.turnId ?? outer.turnId ?? payload.turnId) || null;
  const step = num(outer.step ?? inner.step, 0);
  if (step <= 0 && !SILENT_LIFECYCLE_KINDS.has(pieceKind) && !(explicitTurnId && (pieceSeq !== null || isAggregate))) {
    return null;
  }

  const occurredRaw = outer.occurredAt ?? inner.occurredAt ?? payload.occurredAt;
  const occurredAt =
    typeof occurredRaw === "number" && Number.isFinite(occurredRaw)
      ? occurredRaw
      : typeof occurredRaw === "string"
        ? Date.parse(occurredRaw) || 0
        : 0;

  const stepId = str(inner.stepId ?? outer.stepId ?? payload.stepId) || null;
  const rawPartIndex =
    inner.partIndex ?? inner.blockIndex ?? payload.partIndex ?? payload.blockIndex;
  const partIndex =
    typeof rawPartIndex === "number" && Number.isFinite(rawPartIndex) && rawPartIndex >= 0
      ? Math.floor(rawPartIndex)
      : null;
  return {
    bootId: str(outer.bootId ?? raw.bootId),
    liveSeq: num(outer.liveSeq ?? raw.liveSeq, 0),
    bridgeSeq: num(outer.bridgeSeq ?? raw.bridgeSeq, 0),
    agentId: str(outer.agentId ?? raw.agentId),
    sessionId: str(outer.sessionId ?? raw.sessionId),
    helperId: helperIdOf(outer) ?? helperIdOf(raw) ?? helperIdOf(inner) ?? helperIdOf(payload),
    step,
    stepId,
    partIndex,
    pieceKind,
    pieceSeq,
    pieceCount,
    complete,
    turnId:
      explicitTurnId ||
      stepId ||
      str(inner.itemId ?? payload.itemId) ||
      `step:${step}`,
    explicitTurnId,
    messageId: str(outer.messageId ?? inner.messageId ?? payload.messageId) || null,
    clientMessageId: str(outer.clientMessageId ?? inner.clientMessageId ?? payload.clientMessageId) || null,
    occurredAt,
    program: str(inner.program ?? outer.program),
    payload,
  };
}

type ToolCallAccum = {
  id: string;
  name: string;
  status: string;
  args: string;
  result: string;
};

type TextChunk = {
  bootId: string;
  liveSeq: number;
  bridgeSeq: number;
  pieceSeq: number | null;
  arrivalOrder: number;
  text: string;
};

type AccumulatedStep = {
  step: number;
  stepId: string | null;
  partIndex: number;
  helperId: string | null;
  liveSeq: number;
  bridgeSeq: number;
  turnId: string;
  explicitTurnId: string | null;
  pieceSeq: number | null;
  pieceKind: string;
  messageId: string | null;
  clientMessageId: string | null;
  compaction?: NexusConversationRow["compaction"];
  turnOrigin?: string | null;
  isMeta?: boolean;
  wakeupSource?: string | null;
  occurredAt: number;
  text: string;
  chunks?: TextChunk[];
  seenPieceSeqs?: Set<number>;
  role: "user" | "assistant" | "system";
  channel: "reasoning" | "compaction" | "command" | null;
  systemLine?: boolean;
  turnFailed?: boolean;
  tool?: ToolCallAccum;
};

function compareTextChunks(a: TextChunk, b: TextChunk): number {
  if (a.pieceSeq !== null && b.pieceSeq !== null && a.pieceSeq !== b.pieceSeq) {
    return a.pieceSeq - b.pieceSeq;
  }
  if (a.bootId === b.bootId && a.liveSeq > 0 && b.liveSeq > 0 && a.liveSeq !== b.liveSeq) {
    return a.liveSeq - b.liveSeq;
  }
  if (a.bridgeSeq > 0 && b.bridgeSeq > 0 && a.bridgeSeq !== b.bridgeSeq) {
    return a.bridgeSeq - b.bridgeSeq;
  }
  return a.arrivalOrder - b.arrivalOrder;
}

const SILENT_LIFECYCLE_KINDS = new Set([
  "turn_recorded",
  "turn_start",
  "turn_end",
  "status",
  "heartbeat",
]);

const TOOL_USE_KINDS = new Set(["tool_use", "tool_call", "toolCall"]);
const TOOL_RESULT_KINDS = new Set(["tool_result", "tool_call_update", "toolCallUpdate"]);
const TEXT_KINDS = new Set(["text", "assistant_text", "message"]);
const REASONING_KINDS = new Set(["thinking", "reasoning"]);

/**
 * Per-session headless chat state built from bridge replay and live frames.
 * Orders rows strictly by the Nexus core `step` number.
 */
export const MAX_BRIDGE_SEEN_ENTRIES = 2048;
const MAX_BRIDGE_SEEN_BOOTS = 16;
/** The proxy and the program's file may begin the same turn this far apart. */
const SAME_TURN_MS = 10_000;

type TurnContents = {
  answer: readonly string[]; asked: string; calls: ReadonlySet<string>; messages: ReadonlySet<string>; shortened: boolean;
};

const plainWords = (text: string) => text.replace(/\s+/g, " ").trim();

function turnContents(turns: readonly RenderedTurn[]): TurnContents {
  const answer: string[] = [];
  const asked: string[] = [];
  const calls = new Set<string>();
  const messages = new Set<string>();
  let shortened = false;
  let goesOn = false;
  for (const segment of turns.flatMap((turn) => turn.segments)) {
    if (segment.kind === "hole" || segment.systemLine) continue;
    if (segment.tool) calls.add(segment.tool.id);
    else if (segment.role === "user") {
      asked.push(segment.text);
      if (segment.clientMessageId) messages.add(segment.clientMessageId);
    } else if (segment.role === "assistant" && !segment.channel && segment.text) {
      if (goesOn) answer[answer.length - 1] += segment.text;
      else answer.push(segment.text);
      shortened ||= segment.truncated;
      goesOn = true;
      continue;
    }
    goesOn = false;
  }
  return { answer, asked: plainWords(asked.join(" ")), calls, messages, shortened };
}

/** The IDs Nexus gives a message it finds in the program's own file. They tell nothing about which one was sent. */
const FOUND_IN_FILE = /^(?:claude|codex|agy)_user[:_]/;
const LONG_ENOUGH = 80;

/** Whether a saved turn is the held one, with every word and step of it. */
function holds(saved: TurnContents, held: TurnContents, sameTime: boolean): boolean {
  const sent = (contents: TurnContents) => [...contents.messages].filter((id) => !FOUND_IN_FILE.test(id));
  const heldSent = sent(held);
  const savedSent = sent(saved);
  if (heldSent.length && savedSent.length && !heldSent.some((id) => savedSent.includes(id))) return false;
  if ([...held.calls].some((id) => !saved.calls.has(id))) return false;
  // Steps may stand between the parts of an answer on one side only.
  const forms = (contents: TurnContents) => ["", " "].map((gap) => plainWords(contents.answer.join(gap)));
  const savedForms = forms(saved);
  const heldForms = forms(held);
  const answered = heldForms[0] !== "";
  const whole = heldForms.some((text) => savedForms.some((other) =>
    text === other || (saved.shortened && other !== "" && text.startsWith(other))));
  if (held.calls.size || [...held.messages].some((id) => saved.messages.has(id))) {
    // The held copy of a long turn can lack its beginning or its end.
    return !answered || whole || heldForms.some((text) => savedForms.some((other) => other.startsWith(text))) ||
      held.answer.map(plainWords).every((text) => !text || saved.answer.some((other) => plainWords(other) === text) ||
        (text.length >= LONG_ENOUGH && savedForms.some((other) => other.includes(text))));
  }
  if (!sameTime) return false;
  if (!answered) return held.asked !== "" && held.asked === saved.asked;
  // The proxy sees the question with what the program wrapped around it, and a Nexus message written in another way.
  const brought = (asked: string) => [...asked.matchAll(/<nexus (?:[^<>]*? )?id="([^"]+)"/g)].map((found) => found[1]);
  const known = new Set(brought(saved.asked));
  if (held.asked && saved.asked && !held.asked.includes(saved.asked) && !saved.asked.includes(held.asked) &&
      !brought(held.asked).some((id) => known.has(id))) return false;
  return whole;
}

export class BridgeChatReader {
  readonly agentId: string;
  readonly sessionId: string;
  readonly turnTable: BridgeTurnTable;
  private readonly steps = new Map<string, AccumulatedStep>();
  private readonly toolsByCallId = new Map<string, AccumulatedStep>();
  private readonly endedTurns = new Set<string>();
  private readonly seenMessageIds = new Set<string>();
  private readonly seenLiveSeqsByBoot = new Map<string, IntRange[]>();
  private readonly stepTextPartIndex = new Map<string, number>();
  private readonly turnExpectedPieces = new Map<string, number>();
  private nextArrivalOrder = 0;
  private gapCount = 0;
  private recordedTurns: readonly TurnTableHistoryTurn[] = [];
  /** Saved turns, as they were read, that were compared with what is shown. */
  private readonly matchedTurns = new WeakSet<TurnTableHistoryTurn>();
  private readonly contentsOfRecord = new WeakMap<TurnTableHistoryTurn, TurnContents>();
  /** Saved turn to the held turn it stands for. */
  private readonly recordClaims = new Map<string, string>();
  /** Turns the live stream told of by the ID the record may use too. */
  private readonly liveTurnIds = new Set<string>();
  private maxStep = 0;
  private liveTurnActive = false;
  private activeExplicitTurnId: string | null = null;
  private cachedRows: NexusConversationRow[] | null = null;
  private cachedRowsKey = "";
  private readonly onUnknownPiece: (piece: NormalizedBridgePiece) => void;

  constructor(
    agentId: string,
    sessionId: string,
    options?: { onUnknownPiece?: (piece: NormalizedBridgePiece) => void },
  ) {
    this.agentId = agentId;
    this.sessionId = sessionId;
    this.turnTable = new BridgeTurnTable({
      agentId,
      sessionId,
      onConflict: (conflict) => {
        emitNexusPluginLog({
          event: "nexus.bridge_turn_table.conflict",
          level: "warn",
          component: "nexus.bridge_live",
          summary: "piece content differed across sources; recording won",
          data: { ...conflict },
        });
      },
    });
    this.onUnknownPiece = options?.onUnknownPiece ?? ((piece) => {
      if (typeof console !== "undefined" && typeof console.debug === "function") {
        console.debug("[lens.bridgeChat] ignored unknown pieceKind", {
          pieceKind: piece.pieceKind,
          program: piece.program,
          step: piece.step,
        });
      }
    });
  }

  private recordBoundedSet(set: Set<string>, value: string): void {
    set.delete(value);
    set.add(value);
    while (set.size > MAX_BRIDGE_SEEN_ENTRIES) {
      const oldest = set.values().next().value;
      if (oldest === undefined) break;
      set.delete(oldest);
    }
  }

  private toolCallKey(explicitTurnId: string | null, callId: string): string {
    return explicitTurnId ? `${explicitTurnId}\0${callId}` : callId;
  }

  private markToolSeenForTextSplit(piece: NormalizedBridgePiece): void {
    const turnPrefix = piece.explicitTurnId ? `${piece.explicitTurnId}:` : "";
    const marker = `${turnPrefix}${piece.stepId ?? String(piece.step)}`;
    const currentTextIdx = this.stepTextPartIndex.get(marker) ?? 0;
    const textStepBase = piece.stepId
      ? `${turnPrefix}${piece.stepId}:text`
      : `${turnPrefix}${piece.step}:text`;
    if (this.steps.has(`${textStepBase}:${currentTextIdx}`)) {
      this.recordBoundedMap(this.stepTextPartIndex, marker, currentTextIdx + 1);
    }
  }

  private recordBoundedMap<V>(map: Map<string, V>, key: string, value: V): void {
    map.delete(key);
    map.set(key, value);
    while (map.size > MAX_BRIDGE_SEEN_ENTRIES) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }

  private hasSeenLiveSeq(bootId: string, liveSeq: number): boolean {
    const ranges = this.seenLiveSeqsByBoot.get(bootId);
    if (ranges && hasCoveredInteger(ranges, liveSeq)) return true;
    // If sparse gaps trimmed older intervals from `seenLiveSeqsByBoot`, any
    // retained row in `this.steps` still remembers the chunks it already holds
    // so WAL replay can never double text on a retained row.
    for (const step of this.steps.values()) {
      if (step.chunks) {
        for (const chunk of step.chunks) {
          if (chunk.bootId === bootId && chunk.liveSeq === liveSeq) return true;
        }
      }
    }
    return false;
  }

  private recordSeenLiveSeq(bootId: string, liveSeq: number): void {
    let ranges = this.seenLiveSeqsByBoot.get(bootId);
    if (!ranges) {
      ranges = [];
    } else {
      // Promote boot to MRU so A/B/A boot replay preserves seen ranges.
      this.seenLiveSeqsByBoot.delete(bootId);
    }
    this.seenLiveSeqsByBoot.set(bootId, ranges);
    while (this.seenLiveSeqsByBoot.size > MAX_BRIDGE_SEEN_BOOTS) {
      const oldestBoot = this.seenLiveSeqsByBoot.keys().next().value;
      if (oldestBoot === undefined) break;
      this.seenLiveSeqsByBoot.delete(oldestBoot);
    }
    addCoveredInteger(ranges, liveSeq);
    // Only trim disconnected intervals if adversarial gaps exceed the cap,
    // never raising a synthetic floor that would drop unseen lower seqs.
    while (ranges.length > MAX_BRIDGE_SEEN_ENTRIES) {
      ranges.shift();
    }
  }

  evictSavedTurns(limit?: number, protectedTurnIds?: ReadonlySet<string>): string[] {
    const evicted = this.turnTable.evictSavedTurnsBeyond(limit, protectedTurnIds);
    if (evicted.length > 0) {
      this.cachedRows = null;
      this.cachedRowsKey = "";
    }
    return evicted;
  }

  setTurnWindowLimit(limit: number): void {
    this.turnTable.setWindowLimit(limit);
  }

  setProtectedTurnIds(ids: ReadonlySet<string> | null, ownerId?: string): void {
    this.turnTable.setProtectedTurnIds(ids, ownerId);
  }

  evictedTurnCount(): number {
    return this.turnTable.getEvictedTurnCount();
  }

  hasOutstandingWalGap(): boolean {
    return this.turnTable.hasOutstandingWalGap();
  }

  reconcilePendingWal(
    knownHistoryTurnIds: ReadonlySet<string>,
    options?: { complete?: boolean; minHistoryStep?: number | null },
  ): { applied: number; dropped: number; overflowedTurnIds: string[]; needsWalReplay: boolean } {
    const out = this.turnTable.reconcilePendingWal(knownHistoryTurnIds, options);
    if (out.applied > 0) {
      this.cachedRows = null;
      this.cachedRowsKey = "";
    }
    return out;
  }

  reset(): void {
    this.turnTable.clearAll("full_reload");
    this.steps.clear();
    this.toolsByCallId.clear();
    this.endedTurns.clear();
    this.seenMessageIds.clear();
    this.seenLiveSeqsByBoot.clear();
    this.stepTextPartIndex.clear();
    this.turnExpectedPieces.clear();
    this.nextArrivalOrder = 0;
    this.maxStep = 0;
    this.liveTurnActive = false;
    this.activeExplicitTurnId = null;
    this.cachedRows = null;
    this.cachedRowsKey = "";
  }

  addHistoryTurn(turn: TurnTableHistoryTurn, options?: { evict?: boolean }): boolean {
    const added = this.turnTable.addHistoryTurn(turn);
    const difference = this.matchedTurns.has(turn) ? null : this.turnTable.matchRecord(turn);
    this.matchedTurns.add(turn);
    if (difference) {
      emitNexusPluginLog({
        event: "nexus.chat.turn_reloaded", component: "nexus.bridge_live", level: "info",
        summary: "A finished turn differed from its record and was loaded again",
        agent: this.agentId, sessionId: this.sessionId, data: { turnId: turn.turnId, ...difference },
      });
    }
    const changed = added || difference !== null;
    if (changed) {
      if (options?.evict !== false) {
        this.turnTable.evictSavedTurnsBeyond();
      }
      this.cachedRows = null;
      this.cachedRowsKey = "";
    }
    return changed;
  }

  removeTurnOnRewind(turnId: string): boolean {
    const removed = this.turnTable.removeTurn(turnId, "rewind");
    if (removed) {
      this.cachedRows = null;
      this.cachedRowsKey = "";
    }
    return removed;
  }

  hasTableTurn(turnId: string): boolean {
    return this.turnTable.hasTurn(turnId);
  }

  stepCount(): number {
    return this.steps.size + this.turnTable.unsavedTurnCount();
  }

  pruneStaleLiveTurns(watermark: SavedTurnsWatermark): number {
    let pruned = this.turnTable.pruneStaleLiveTurns(watermark).length;
    if (this.steps.size > 0) {
      let clearedActive = false;
      for (const [key, entry] of [...this.steps.entries()]) {
        let stale = false;
        if (entry.explicitTurnId && watermark.completeTurnIds.has(entry.explicitTurnId)) {
          stale = true;
        } else if (
          !entry.explicitTurnId &&
          entry.clientMessageId &&
          watermark.savedClientMessageIds.has(entry.clientMessageId)
        ) {
          stale = true;
        } else if (
          !entry.explicitTurnId &&
          entry.stepId &&
          watermark.savedStepIds.has(entry.stepId)
        ) {
          stale = true;
        }
        if (!stale) continue;
        this.steps.delete(key);
        if (entry.tool) {
          this.toolsByCallId.delete(this.toolCallKey(entry.explicitTurnId, entry.tool.id));
        }
        if (
          this.activeExplicitTurnId !== null &&
          entry.explicitTurnId === this.activeExplicitTurnId
        ) {
          clearedActive = true;
        }
        pruned += 1;
      }
      if (clearedActive || this.steps.size === 0) {
        this.liveTurnActive = false;
        this.activeExplicitTurnId = null;
      }
    }
    if (pruned > 0) {
      this.cachedRows = null;
      this.cachedRowsKey = "";
    }
    return pruned;
  }

  /** Drop legacy live steps ONLY when saved history contains a complete, finished copy for the same turn (never crossing turnIds). */
  pruneFinishedSteps(savedRows: readonly NexusConversationRow[]): number {
    if (this.steps.size === 0 || savedRows.length === 0) return 0;
    const completeTurnIds = new Set<string>();
    const incompleteTurnIds = new Set<string>();
    // Map each legacy key to the set of bridgeTurnIds (empty string = untagged legacy row) that finished it.
    const addKeyOwner = (map: Map<string, Set<string>>, key: string, tid: string) => {
      let set = map.get(key);
      if (!set) {
        set = new Set<string>();
        map.set(key, set);
      }
      set.add(tid);
    };
    const keyMatchesTurn = (map: Map<string, Set<string>>, key: string, entryTid: string | null): boolean => {
      const owners = map.get(key);
      if (!owners) return false;
      // Match ONLY if the saved row belongs to the same turnId OR is a legacy untagged row ("").
      // Never let finished turn A prune live turn B (or an untagged live step) sharing a key!
      if (!entryTid) return owners.has("");
      return owners.has(entryTid) || owners.has("");
    };
    const finishedStepKeys = new Map<string, Set<string>>();
    const finishedCallIds = new Map<string, Set<string>>();
    const finishedMessageIds = new Map<string, Set<string>>();
    const finishedClientIds = new Map<string, Set<string>>();
    let maxFinishedStoppedStep = -1;

    for (const row of savedRows) {
      if (row.bridgeHelperId) continue;
      const tid = (row.bridgeTurnId ?? "").trim();
      if (tid) {
        if (row.bridgeTurnComplete === false) {
          incompleteTurnIds.add(tid);
        } else if (row.bridgeTurnComplete === true && row.bridgeFinished === true) {
          completeTurnIds.add(tid);
        }
      }
      // Require explicit complete, finished, foreground confirmation before retiring any live step.
      if (row.bridgeFinished !== true || row.bridgeTurnComplete !== true) continue;
      if (row.systemLine === true && row.turnFailed === true && row.order?.kind === "step") {
        maxFinishedStoppedStep = Math.max(maxFinishedStoppedStep, row.order.step);
      }
      const stepId = (row.bridgeStepId ?? "").trim();
      if (stepId) {
        const channel = row.channel ?? "";
        const partIndex = row.bridgePartIndex ?? 0;
        addKeyOwner(finishedStepKeys, `${stepId}\0${channel}\0${partIndex}`, tid);
      }
      const callId = (row.tool?.id ?? "").trim();
      if (callId) addKeyOwner(finishedCallIds, callId, tid);
      if (row.messageId) addKeyOwner(finishedMessageIds, row.messageId, tid);
      if (row.clientMessageId) addKeyOwner(finishedClientIds, row.clientMessageId, tid);
    }

    let pruned = 0;
    for (const [key, entry] of [...this.steps.entries()]) {
      // Never retire live/WAL steps for a turn whose saved PACT copy is incomplete.
      if (entry.explicitTurnId && incompleteTurnIds.has(entry.explicitTurnId)) {
        continue;
      }
      let match = false;
      if (entry.explicitTurnId && completeTurnIds.has(entry.explicitTurnId)) {
        match = true;
      } else if (entry.tool && keyMatchesTurn(finishedCallIds, entry.tool.id, entry.explicitTurnId)) {
        match = true;
      } else if (entry.stepId) {
        const channel = entry.channel ?? "";
        if (keyMatchesTurn(finishedStepKeys, `${entry.stepId}\0${channel}\0${entry.partIndex}`, entry.explicitTurnId)) {
          match = true;
        }
      }
      if (!match && entry.messageId && keyMatchesTurn(finishedMessageIds, entry.messageId, entry.explicitTurnId)) {
        match = true;
      }
      if (!match && entry.clientMessageId && keyMatchesTurn(finishedClientIds, entry.clientMessageId, entry.explicitTurnId)) {
        match = true;
      }
      if (!match && entry.pieceKind === "turn_stopped" && !entry.explicitTurnId && maxFinishedStoppedStep >= entry.step) {
        match = true;
      }
      if (match) {
        this.steps.delete(key);
        if (entry.tool) {
          this.toolsByCallId.delete(this.toolCallKey(entry.explicitTurnId, entry.tool.id));
        }
        pruned += 1;
      }
    }
    if (pruned > 0) {
      this.cachedRows = null;
      this.cachedRowsKey = "";
    }
    return pruned;
  }

  /**
   * Retained for backward compatibility with existing callers; does NOT wipe
   * open turns or turnTable pieces on reconnect because ingestion is additive
   * and idempotent.
   */
  resetOpenTurns(_replayedTurnIds?: ReadonlySet<string>): void {
    // Additive reader: reconnect replays append/merge without discarding prior prefixes.
  }

  matches(piece: NormalizedBridgePiece): boolean {
    if (this.sessionId) {
      if (!piece.sessionId || piece.sessionId !== this.sessionId) return false;
      if (this.agentId && piece.agentId && piece.agentId !== this.agentId) return false;
      return true;
    }
    return Boolean(this.agentId && piece.agentId && piece.agentId === this.agentId);
  }

  ingest(
    raw: BridgeFrame,
    source: "wal" | "snapshot" | "live" = "live",
  ): boolean {
    if (str(raw.event) === "live.question") {
      const outer = rec(raw.data) ?? raw;
      const inner = rec(outer.data) ?? outer;
      const frameSid = str(outer.sessionId ?? raw.sessionId);
      const frameAid = str(outer.agentId ?? raw.agentId);
      if (this.sessionId) {
        if (!frameSid || frameSid !== this.sessionId) return false;
        if (this.agentId && frameAid && frameAid !== this.agentId) return false;
      } else if (!this.agentId || !frameAid || frameAid !== this.agentId) {
        return false;
      }
      if (str(inner.helperId ?? outer.helperId ?? raw.helperId)) return false;
      const changed = this.turnTable.addLiveFrame(raw, source);
      if (changed) {
        this.cachedRows = null;
        this.cachedRowsKey = "";
      }
      return changed;
    }
    const piece = normalizeBridgeFrame(raw);
    if (!piece || !this.matches(piece)) return false;
    // Helper sub-streams carry their own step sequence; keep top-level chat clean.
    if (piece.helperId) return false;

    if (piece.pieceKind === "turn_recorded") {
      // A receipt NEVER ends live activity on either turnTable or legacy path;
      // it only marks an identified turn as saved in turnTable.
      if (piece.explicitTurnId !== null) {
        const changed = this.turnTable.addLiveFrame(raw, source);
        if (changed) {
          this.cachedRows = null;
          this.cachedRowsKey = "";
        }
        return changed;
      }
      return false;
    }
    if (piece.explicitTurnId) this.noteLiveTurn(piece.explicitTurnId);

    // All numbered/identified turns route strictly through the additive BridgeTurnTable
    // (never wiping prior unsaved turns or prefixes on daemon boot changes).
    const isAggregate = rec(raw.data)?.aggregate === true;
    const useTurnTable =
      piece.explicitTurnId !== null &&
      (piece.pieceSeq !== null ||
        piece.pieceCount !== null ||
        isAggregate ||
        this.turnTable.hasTurn(piece.explicitTurnId));
    if (useTurnTable && piece.explicitTurnId !== null) {
      const changed = this.turnTable.addLiveFrame(raw, source);
      if (
        this.activeExplicitTurnId === piece.explicitTurnId &&
        this.turnTable.hasTurn(piece.explicitTurnId)
      ) {
        this.liveTurnActive = false;
        this.activeExplicitTurnId = null;
      }
      if (changed) {
        this.turnTable.evictSavedTurnsBeyond();
        this.cachedRows = null;
        this.cachedRowsKey = "";
      }
      return changed;
    }

    if (piece.liveSeq > 0) {
      if (this.hasSeenLiveSeq(piece.bootId, piece.liveSeq)) return false;
      this.recordSeenLiveSeq(piece.bootId, piece.liveSeq);
    }

    if (SILENT_LIFECYCLE_KINDS.has(piece.pieceKind)) {
      if (piece.pieceKind === "turn_start") {
        const changed =
          !this.liveTurnActive ||
          (piece.explicitTurnId !== null && this.activeExplicitTurnId !== piece.explicitTurnId);
        this.liveTurnActive = true;
        if (piece.explicitTurnId) this.activeExplicitTurnId = piece.explicitTurnId;
        return changed;
      }
      if (piece.pieceKind === "turn_recorded") {
        // A receipt changes nothing about live turn activity on the legacy path either.
        return false;
      }
      if (piece.pieceKind === "turn_end") {
        this.recordBoundedSet(this.endedTurns, piece.turnId);
        if (piece.pieceCount !== null) {
          this.recordBoundedMap(this.turnExpectedPieces, piece.explicitTurnId ?? piece.turnId, piece.pieceCount);
        }
        // Only this active turn's own turn_end clears liveTurnActive!
        const matchesActive =
          this.activeExplicitTurnId === null ||
          piece.explicitTurnId === null ||
          piece.explicitTurnId === this.activeExplicitTurnId;
        let changed = false;
        if (matchesActive && (this.liveTurnActive || this.activeExplicitTurnId !== null)) {
          this.liveTurnActive = false;
          this.activeExplicitTurnId = null;
          changed = true;
        }
        const status = str(piece.payload.status).trim().toLowerCase();
        const reason = str(piece.payload.reason).trim().toLowerCase();
        const outcome = str(piece.payload.outcome).trim().toLowerCase();
        const message = str(piece.payload.message);
        const stopped =
          status === "interrupted" ||
          status === "cancelled" ||
          status === "canceled" ||
          status === "aborted" ||
          status === "stopped" ||
          reason === "interrupted" ||
          reason === "cancelled" ||
          reason === "canceled" ||
          reason === "aborted" ||
          reason === "stopped" ||
          outcome === "interrupted" ||
          (outcome === "error" && (saysStopped(message) || saysStopped(reason)));
        if (stopped && this.maxStep > 0) {
          // Reclassify any still-running or synthetic-rejected tool call in THIS stopped turn only.
          for (const entry of this.steps.values()) {
            if (!entry.tool) continue;
            const sameTurn =
              (piece.explicitTurnId && entry.explicitTurnId
                ? piece.explicitTurnId === entry.explicitTurnId
                : (piece.turnId && entry.turnId === piece.turnId) ||
                  entry.step >= this.maxStep - 4);
            if (!sameTurn) continue;
            if (
              entry.tool.status === "running" ||
              isStoppedToolOutput(entry.tool.result, true)
            ) {
              entry.tool.status = "stopped";
              if (isStoppedToolOutput(entry.tool.result, true)) {
                entry.tool.result = "";
              }
              this.cachedRows = null;
              changed = true;
            }
          }
          const stopStep = this.maxStep;
          const stopKey = piece.explicitTurnId
            ? `${piece.explicitTurnId}:${stopStep}:turn_stopped`
            : `${stopStep}:turn_stopped`;
          const hasDuplicateStop =
            this.steps.has(stopKey) ||
            [...this.steps.values()].some(
              (entry) =>
                entry.pieceKind === "turn_stopped" &&
                (piece.explicitTurnId && entry.explicitTurnId
                  ? piece.explicitTurnId === entry.explicitTurnId
                  : (piece.turnId && entry.turnId === piece.turnId) ||
                    entry.step >= stopStep - 1),
            );
          if (!hasDuplicateStop) {
            this.steps.set(stopKey, {
              step: stopStep,
              stepId: null,
              partIndex: 0,
              helperId: null,
              liveSeq: piece.liveSeq > 0 ? piece.liveSeq : Number.MAX_SAFE_INTEGER,
              bridgeSeq: piece.bridgeSeq,
              turnId: piece.turnId,
              explicitTurnId: piece.explicitTurnId,
              pieceSeq: piece.pieceSeq,
              pieceKind: "turn_stopped",
              messageId: null,
              clientMessageId: null,
              occurredAt: piece.occurredAt,
              text: sayStopped(false),
              role: "assistant",
              channel: null,
              systemLine: true,
              turnFailed: true,
            });
            this.cachedRows = null;
            changed = true;
          }
        }
        return changed;
      }
      return false;
    }

    if (piece.step > this.maxStep) {
      this.maxStep = piece.step;
    }

    if (piece.pieceKind !== "user_input") {
      this.liveTurnActive = true;
      if (piece.explicitTurnId) this.activeExplicitTurnId = piece.explicitTurnId;
    }

    if (TOOL_USE_KINDS.has(piece.pieceKind)) {
      const callId =
        str(piece.payload.toolCallId) ||
        str(piece.payload.tool_call_id) ||
        str(piece.payload.callId) ||
        str(piece.payload.id) ||
        `step-${piece.step}`;
      const toolKey = this.toolCallKey(piece.explicitTurnId, callId);
      const name =
        str(piece.payload.name) ||
        str(piece.payload.toolName) ||
        str(piece.payload.tool) ||
        str(piece.payload.title) ||
        "tool";
      const args = stringifyToolData(
        piece.payload.args ?? piece.payload.input ?? piece.payload.rawInput ?? piece.payload.arguments,
      );
      const rawResult = extractToolResult(piece.payload);
      const stoppedTool = isStoppedToolOutput(rawResult, false);
      const result = stoppedTool ? "" : rawResult;
      const status = stoppedTool
        ? "stopped"
        : normalizeToolStatus(piece.payload, result.length > 0, false);
      const existingTool = this.toolsByCallId.get(toolKey);
      if (existingTool && existingTool.tool) {
        if (name && name !== "tool" && existingTool.tool.name === "tool") existingTool.tool.name = name;
        if (args) existingTool.tool.args = args;
        if (stoppedTool) {
          existingTool.tool.result = "";
        } else if (result) {
          existingTool.tool.result = result;
        }
        if (status) existingTool.tool.status = mergeToolStatus(existingTool.tool.status, status);
        if (!existingTool.stepId && piece.stepId) existingTool.stepId = piece.stepId;
        if (piece.liveSeq > existingTool.liveSeq) existingTool.liveSeq = piece.liveSeq;
        if (piece.bridgeSeq > existingTool.bridgeSeq) existingTool.bridgeSeq = piece.bridgeSeq;
        this.cachedRows = null;
        return true;
      }
      this.markToolSeenForTextSplit(piece);
      const turnPrefix = piece.explicitTurnId ? `${piece.explicitTurnId}:` : "";
      const entry: AccumulatedStep = {
        step: piece.step,
        stepId: piece.stepId,
        partIndex: piece.partIndex ?? 0,
        helperId: piece.helperId,
        liveSeq: piece.liveSeq,
        bridgeSeq: piece.bridgeSeq,
        turnId: piece.turnId,
        explicitTurnId: piece.explicitTurnId,
        pieceSeq: piece.pieceSeq,
        pieceKind: piece.pieceKind,
        messageId: piece.messageId,
        clientMessageId: piece.clientMessageId,
        occurredAt: piece.occurredAt,
        text: "",
        role: "assistant",
        channel: null,
        tool: { id: callId, name, status, args, result },
      };
      this.steps.set(`${turnPrefix}${piece.step}:tool:${callId}`, entry);
      this.toolsByCallId.set(toolKey, entry);
      this.cachedRows = null;
      return true;
    }

    if (TOOL_RESULT_KINDS.has(piece.pieceKind)) {
      const callId =
        str(piece.payload.toolCallId) ||
        str(piece.payload.tool_call_id) ||
        str(piece.payload.callId) ||
        str(piece.payload.id) ||
        `step-${piece.step}`;
      const toolKey = this.toolCallKey(piece.explicitTurnId, callId);
      const rawResult = extractToolResult(piece.payload);
      const stoppedTool = isStoppedToolOutput(rawResult, false);
      const result = stoppedTool ? "" : rawResult;
      const status = stoppedTool
        ? "stopped"
        : normalizeToolStatus(piece.payload, result.length > 0, true);
      const existingTool = this.toolsByCallId.get(toolKey);
      if (existingTool && existingTool.tool) {
        if (stoppedTool) {
          existingTool.tool.result = "";
        } else if (result) {
          existingTool.tool.result = result;
        }
        existingTool.tool.status = mergeToolStatus(existingTool.tool.status, status);
        if (!existingTool.stepId && piece.stepId) existingTool.stepId = piece.stepId;
        if (piece.liveSeq > existingTool.liveSeq) existingTool.liveSeq = piece.liveSeq;
        if (piece.bridgeSeq > existingTool.bridgeSeq) existingTool.bridgeSeq = piece.bridgeSeq;
        this.cachedRows = null;
        return true;
      }
      this.markToolSeenForTextSplit(piece);
      const turnPrefix = piece.explicitTurnId ? `${piece.explicitTurnId}:` : "";
      const name =
        str(piece.payload.name) ||
        str(piece.payload.toolName) ||
        str(piece.payload.tool) ||
        str(piece.payload.title) ||
        "tool";
      const entry: AccumulatedStep = {
        step: piece.step,
        stepId: piece.stepId,
        partIndex: piece.partIndex ?? 0,
        helperId: piece.helperId,
        liveSeq: piece.liveSeq,
        bridgeSeq: piece.bridgeSeq,
        turnId: piece.turnId,
        explicitTurnId: piece.explicitTurnId,
        pieceSeq: piece.pieceSeq,
        pieceKind: piece.pieceKind,
        messageId: piece.messageId,
        clientMessageId: piece.clientMessageId,
        occurredAt: piece.occurredAt,
        text: "",
        role: "assistant",
        channel: null,
        tool: { id: callId, name, status, args: "", result },
      };
      this.steps.set(`${turnPrefix}${piece.step}:tool:${callId}`, entry);
      this.toolsByCallId.set(toolKey, entry);
      this.cachedRows = null;
      return true;
    }

    const isUserInput = piece.pieceKind === "user_input";
    const isText = TEXT_KINDS.has(piece.pieceKind);
    const isReasoning = REASONING_KINDS.has(piece.pieceKind);
    const isCompaction = piece.pieceKind === "compaction";

    if (!isUserInput && !isText && !isReasoning && !isCompaction) {
      this.onUnknownPiece(piece);
      return false;
    }

    if (piece.messageId && isUserInput) {
      if (this.seenMessageIds.has(piece.messageId)) return false;
      this.recordBoundedSet(this.seenMessageIds, piece.messageId);
    }

    const chunkText =
      str(piece.payload.text) ||
      str(piece.payload.delta) ||
      str(piece.payload.content) ||
      str(piece.payload.summary);

    const bucket = isUserInput ? "user" : isReasoning ? "reasoning" : isCompaction ? "compaction" : "text";
    const turnPrefix = piece.explicitTurnId ? `${piece.explicitTurnId}:` : "";
    const stepBase = piece.stepId
      ? `${turnPrefix}${piece.stepId}:${bucket}`
      : `${turnPrefix}${piece.step}:${bucket}`;
    const marker = `${turnPrefix}${piece.stepId ?? String(piece.step)}`;
    const resolvedPartIndex =
      piece.partIndex !== null
        ? piece.partIndex
        : isText
          ? (this.stepTextPartIndex.get(marker) ?? 0)
          : 0;
    const stepKey = `${stepBase}:${resolvedPartIndex}`;
    const existing = this.steps.get(stepKey);
    if (existing) {
      if (isCompaction) {
        const episode = liveCompaction(piece.payload);
        if (!episode || existing.compaction?.phase === "ended" ||
            existing.compaction?.operationId !== episode.operationId || existing.compaction.source !== episode.source) return false;
        existing.compaction = episode;
        existing.text = chunkText;
        this.cachedRows = null;
        return true;
      }
      if (chunkText) {
        if (isUserInput) {
          existing.text = chunkText;
        } else {
          if (piece.pieceSeq !== null) {
            const seen = existing.seenPieceSeqs ?? (existing.seenPieceSeqs = new Set<number>());
            if (seen.has(piece.pieceSeq)) {
              return false;
            }
            seen.add(piece.pieceSeq);
          }
          const chunk: TextChunk = {
            bootId: piece.bootId,
            liveSeq: piece.liveSeq,
            bridgeSeq: piece.bridgeSeq,
            pieceSeq: piece.pieceSeq,
            arrivalOrder: ++this.nextArrivalOrder,
            text: chunkText,
          };
          const chunks = existing.chunks ?? (existing.chunks = []);
          const last = chunks[chunks.length - 1];
          chunks.push(chunk);
          if (last && compareTextChunks(chunk, last) < 0) {
            chunks.sort(compareTextChunks);
            existing.text = chunks.map((c) => c.text).join("");
          } else {
            existing.text += chunkText;
          }
        }
      }
      if (!existing.explicitTurnId && piece.explicitTurnId) existing.explicitTurnId = piece.explicitTurnId;
      if (existing.pieceSeq === null && piece.pieceSeq !== null) existing.pieceSeq = piece.pieceSeq;
      if (!existing.stepId && piece.stepId) existing.stepId = piece.stepId;
      if (piece.liveSeq > existing.liveSeq) existing.liveSeq = piece.liveSeq;
      if (piece.bridgeSeq > existing.bridgeSeq) existing.bridgeSeq = piece.bridgeSeq;
      this.cachedRows = null;
      return true;
    }

    const role: AccumulatedStep["role"] = isUserInput
      ? "user"
      : isCompaction
        ? "system"
        : "assistant";

    const channel: AccumulatedStep["channel"] = isReasoning
      ? "reasoning"
      : isCompaction
        ? "compaction"
        : null;

    const turnOrigin = isUserInput
      ? (str(piece.payload.turnOrigin ?? piece.payload.turn_origin).trim() || null)
      : null;
    const isMeta = isUserInput && (piece.payload.isMeta === true || piece.payload.is_meta === true);
    const wakeupSource = isUserInput
      ? (str(piece.payload.wakeupSource ?? piece.payload.wakeup_source).trim() || null)
      : null;

    this.steps.set(stepKey, {
      step: piece.step,
      stepId: piece.stepId,
      partIndex: resolvedPartIndex,
      helperId: piece.helperId,
      liveSeq: piece.liveSeq,
      bridgeSeq: piece.bridgeSeq,
      turnId: piece.turnId,
      explicitTurnId: piece.explicitTurnId,
      pieceSeq: piece.pieceSeq,
      pieceKind: piece.pieceKind,
      messageId: piece.messageId,
      clientMessageId: piece.clientMessageId,
      ...(isCompaction ? { compaction: liveCompaction(piece.payload) } : {}),
      ...(turnOrigin ? { turnOrigin } : {}),
      ...(isMeta ? { isMeta: true } : {}),
      ...(wakeupSource ? { wakeupSource } : {}),
      occurredAt: piece.occurredAt,
      text: chunkText,
      ...(!isUserInput && chunkText
        ? {
            chunks: [
              {
                bootId: piece.bootId,
                liveSeq: piece.liveSeq,
                bridgeSeq: piece.bridgeSeq,
                pieceSeq: piece.pieceSeq,
                arrivalOrder: ++this.nextArrivalOrder,
                text: chunkText,
              },
            ],
            ...(piece.pieceSeq !== null ? { seenPieceSeqs: new Set([piece.pieceSeq]) } : {}),
          }
        : {}),
      role,
      channel,
    });
    this.cachedRows = null;
    return true;
  }

  ingestReplay(
    replay: ReadonlyArray<{
      walKey: string;
      turnId?: string;
      startedAt?: number;
      ended?: boolean;
      truncated?: boolean;
      framesTruncated?: boolean;
      framesOmitted?: number;
      omittedFromSeq?: number | null;
      omittedToSeq?: number | null;
      truncatedReason?: string | null;
      frames: readonly BridgeFrame[];
    }>,
    source: "wal" | "snapshot" = "wal",
  ): number {
    let applied = 0;
    for (const entry of replay) if (entry.turnId) this.noteLiveTurn(entry.turnId);
    for (const entry of replay) {
      // The live copy only completes a turn this chat already shows, or one the record does not have.
      if (source === "snapshot" && entry.ended && !(entry.turnId && this.turnTable.hasTurn(entry.turnId)) &&
          this.isRecorded(entry)) continue;
      for (const frame of entry.frames) {
        if (this.ingest(frame, source)) applied += 1;
      }
      if (source === "snapshot" && entry.turnId) {
        if (
          this.turnTable.recordSnapshotTurnTruncation({
            turnId: entry.turnId,
            startedAt: entry.startedAt,
            ended: entry.ended,
            hasFrames: entry.frames.length > 0,
            framesTruncated: entry.framesTruncated,
            framesOmitted: entry.framesOmitted,
            omittedFromSeq: entry.omittedFromSeq,
            omittedToSeq: entry.omittedToSeq,
            truncatedReason: entry.truncatedReason,
          })
        ) {
          this.cachedRows = null;
          this.cachedRowsKey = "";
          applied += 1;
        }
      }
    }
    return applied;
  }

  private noteLiveTurn(turnId: string): void {
    this.liveTurnIds.add(turnId);
    if (this.liveTurnIds.size > MAX_BRIDGE_SEEN_ENTRIES) this.liveTurnIds.delete(this.liveTurnIds.values().next().value!);
  }

  noteRecordedTurns(turns: readonly TurnTableHistoryTurn[]): void {
    this.recordedTurns = turns;
  }

  /**
   * Whether the record has a finished turn. It can hold it under another ID: then a shared step or
   * message ID decides, or the whole answer from the same time. One saved turn stands for one held
   * turn, so an answer given twice and saved once stays on screen until the second is saved too.
   */
  isRecorded(held: { turnId?: string | null; startedAt?: number | null; frames: readonly BridgeFrame[] }): boolean {
    if (this.recordedTurns.some((turn) => turn.turnId === held.turnId)) return true;
    const copy = new BridgeTurnTable({ agentId: this.agentId, sessionId: this.sessionId });
    for (const frame of held.frames) copy.addLiveFrame(frame, "snapshot");
    const times = held.frames.map((frame) => normalizeBridgeFrame(frame)?.occurredAt ?? 0);
    return this.claimRecord(held.turnId ?? null, turnContents(copy.renderTurns()), [asTimestampMs(held.startedAt), ...times]);
  }

  /** Takes away what the live stream left of finished turns that the record has under another ID. */
  dropRecordedPreviews(): number {
    const dropped = this.turnTable.dropFinishedPreviews((turn) => this.claimRecord(turn.turnId, turnContents([turn]), [
      turn.startedAt, ...turn.segments.map((segment) => segment.kind === "piece" ? segment.occurredAt : 0),
    ]));
    if (dropped) {
      this.cachedRows = null;
      this.cachedRowsKey = "";
    }
    return dropped;
  }

  private claimRecord(heldId: string | null, held: TurnContents, at: readonly number[]): boolean {
    const times = at.filter((time) => time > 0);
    const began = Math.min(...times);
    const ended = Math.max(...times);
    const holder = heldId ?? `began:${began}`;
    const claims = this.recordedTurns.flatMap((turn) => {
      if (turn.complete === false || turn.dropped || !turn.finalizedAt) return [];
      const owner = this.recordClaims.get(turn.turnId) ?? (this.liveTurnIds.has(turn.turnId) ? turn.turnId : holder);
      if (owner !== holder) return [];
      const start = asTimestampMs(turn.startedAt);
      const sameTime = start >= began - SAME_TURN_MS && start <= ended && asTimestampMs(turn.finalizedAt) >= began;
      return holds(this.recordContents(turn), held, sameTime) ? [{ id: turn.turnId, away: Math.abs(start - began) }] : [];
    });
    const nearest = claims.sort((a, b) => a.away - b.away)[0];
    if (!nearest) return false;
    this.recordClaims.set(nearest.id, holder);
    return true;
  }

  private recordContents(turn: TurnTableHistoryTurn): TurnContents {
    let contents = this.contentsOfRecord.get(turn);
    if (!contents) {
      const table = new BridgeTurnTable({ agentId: this.agentId, sessionId: this.sessionId });
      table.addHistoryTurn(turn);
      this.contentsOfRecord.set(turn, contents = turnContents(table.renderTurns()));
    }
    return contents;
  }

  recordGap(): void {
    this.gapCount += 1;
  }

  get gaps(): number {
    return this.gapCount;
  }

  /** Return true when a live turn is currently open on this session. */
  isTurnActive(): boolean {
    return this.turnTable.isTurnActive() || this.liveTurnActive;
  }

  /** Clear open-turn state when saved history reports openTurn.ended=true. */
  markTurnEnded(turnId: string): void {
    if (this.turnTable.hasTurn(turnId) &&
        this.turnTable.recordSnapshotTurnTruncation({ turnId, ended: true })) {
      this.cachedRows = null;
      this.cachedRowsKey = "";
    }
    if (this.activeExplicitTurnId === turnId) {
      this.liveTurnActive = false;
      this.activeExplicitTurnId = null;
    }
  }

  /** Return the explicit Nexus turnId of the active turn, if supplied by Nexus Core. */
  activeTurnId(): string | null {
    const tableActive = this.turnTable.activeTurnId();
    if (tableActive) return tableActive;
    if (!this.liveTurnActive) return null;
    return this.activeExplicitTurnId;
  }

  rows(options?: { author?: string; me?: string }): NexusConversationRow[] {
    const authorName = options?.author ?? this.agentId;
    const meName = options?.me ?? "operator";
    const cacheKey = `${authorName}\0${meName}`;
    if (this.cachedRows && this.cachedRowsKey === cacheKey) return this.cachedRows;
    const rawRows: NexusConversationRow[] = [
      ...(this.turnTable.toConversationRows({ author: authorName, me: meName }) as NexusConversationRow[]),
    ];
    for (const item of this.steps.values()) {
      if (!item.tool && !item.systemLine && item.text.trim().length === 0) {
        continue;
      }
      const isUser = item.role === "user";
      const pieceParts =
        !item.tool && item.chunks
          ? item.chunks
              .filter((c): c is TextChunk & { pieceSeq: number } => c.pieceSeq !== null)
              .map((c) => ({ pieceSeq: c.pieceSeq, text: c.text }))
          : !item.tool && item.pieceSeq !== null && item.text
            ? [{ pieceSeq: item.pieceSeq, text: item.text }]
            : undefined;
      const expectedPieces =
        this.turnExpectedPieces.get(item.explicitTurnId ?? item.turnId) ?? null;
      rawRows.push({
        key:
          item.pieceKind === "turn_stopped"
            ? item.explicitTurnId
              ? `bridge:live-turn-stopped:${item.explicitTurnId}:${item.step}`
              : `bridge:live-turn-stopped:${item.step}`
            : bridgeStableRowKey({
                helperId: item.helperId,
                turnId: item.explicitTurnId,
                stepId: item.stepId,
                partIndex: item.partIndex,
                callId: item.tool?.id ?? null,
                messageId: item.messageId,
                step: item.step,
                channel: item.channel,
              }),
        rowSource: "live",
        order: {
          kind: "step",
          step: item.step,
          liveSeq: item.liveSeq,
          bridgeSeq: item.bridgeSeq,
        },
        channel: item.channel,
        author: isUser ? meName : authorName,
        authorKind: isUser ? "human" : item.role === "system" ? "system" : "agent",
        sessionId: this.sessionId,
        bridgeAgentId: this.agentId,
        bridgeHelperId: item.helperId,
        bridgeTurnId: item.explicitTurnId,
        bridgePieceSeq: item.pieceSeq,
        ...(pieceParts && pieceParts.length > 0 ? { bridgePieceParts: pieceParts } : {}),
        ...(expectedPieces !== null ? { bridgeExpectedPieces: expectedPieces } : {}),
        bridgeTurnComplete: false,
        ...(!isUser ? { bridgeUnsaved: true } : {}),
        bridgeStepId: item.stepId,
        bridgePartIndex: item.partIndex,
        bridgeFinished: false,
        mine: isUser,
        when: item.occurredAt,
        body: item.text,
        markdownSettled: true,
        ...(item.systemLine ? { systemLine: true } : {}),
        ...(item.turnFailed ? { turnFailed: true } : {}),
        ...(item.messageId ? { messageId: item.messageId } : {}),
        ...(item.clientMessageId ? { clientMessageId: item.clientMessageId } : {}),
        ...(item.compaction ? { compaction: item.compaction } : {}),
        ...(item.turnOrigin ? { turnOrigin: item.turnOrigin } : {}),
        ...(item.isMeta === true ? { isMeta: true } : {}),
        ...(item.wakeupSource ? { wakeupSource: item.wakeupSource } : {}),
        ...(item.tool ? { tool: { ...item.tool } } : {}),
      });
    }
    this.cachedRows = orderConversationRows(rawRows);
    this.cachedRowsKey = cacheKey;
    return this.cachedRows;
  }
}

type SeamJoinRow = NexusConversationRow & {
  outgoingStatus?: string;
  deliveryStatus?: string;
  systemLine?: boolean;
};

function bridgeStepBaseIdentityKey(row: SeamJoinRow): string | null {
  const stepId = (row.bridgeStepId ?? "").trim();
  if (!stepId) return null;
  const agentId = (row.bridgeAgentId ?? "").trim();
  const sessionId = (row.sessionId ?? "").trim();
  const helperId = (row.bridgeHelperId ?? "").trim();
  const channel = row.channel ?? "";
  const partIndex = row.bridgePartIndex ?? 0;
  return `${agentId}\0${sessionId}\0${helperId}\0${stepId}\0${channel}\0${partIndex}`;
}

function bridgeStepIdentityKey(row: SeamJoinRow): string | null {
  const base = bridgeStepBaseIdentityKey(row);
  if (!base) return null;
  const turnId = (row.bridgeTurnId ?? "").trim();
  return turnId ? `${turnId}\0${base}` : base;
}

function bridgeToolCallBaseIdentityKey(row: SeamJoinRow): string | null {
  const callId = (row.tool?.id ?? "").trim();
  if (!callId) return null;
  const agentId = (row.bridgeAgentId ?? "").trim();
  const sessionId = (row.sessionId ?? "").trim();
  const helperId = (row.bridgeHelperId ?? "").trim();
  return `${agentId}\0${sessionId}\0${helperId}\0${callId}`;
}

function bridgeToolCallIdentityKey(row: SeamJoinRow): string | null {
  const base = bridgeToolCallBaseIdentityKey(row);
  if (!base) return null;
  const turnId = (row.bridgeTurnId ?? "").trim();
  return turnId ? `${turnId}\0${base}` : base;
}

function isEmptyToolArgsStr(args: string): boolean {
  const trimmed = args.trim();
  return trimmed.length === 0 || trimmed === "{}" || trimmed === "[]";
}

function mergeToolRow<T extends SeamJoinRow>(
  saved: T,
  live: T,
  preferSaved: boolean,
): T {
  const base = preferSaved ? saved : live;
  const savedTool = saved.tool;
  const liveTool = live.tool;
  if (!savedTool || !liveTool) return base;
  const mergedName =
    (preferSaved ? savedTool.name : liveTool.name) &&
    (preferSaved ? savedTool.name : liveTool.name) !== "tool"
      ? (preferSaved ? savedTool.name : liveTool.name)
      : savedTool.name !== "tool"
        ? savedTool.name
        : liveTool.name;
  const primaryArgs = preferSaved ? savedTool.args : liveTool.args;
  const fallbackArgs = preferSaved ? liveTool.args : savedTool.args;
  const mergedArgs = !isEmptyToolArgsStr(primaryArgs)
    ? primaryArgs
    : !isEmptyToolArgsStr(fallbackArgs)
      ? fallbackArgs
      : primaryArgs || fallbackArgs;
  const mergedStatus = mergeToolStatus(savedTool.status, liveTool.status);
  const rawMergedResult = preferSaved
    ? savedTool.result || liveTool.result
    : liveTool.result || savedTool.result;
  const mergedResult =
    mergedStatus === "stopped" && isStoppedToolOutput(rawMergedResult, true)
      ? ""
      : rawMergedResult;
  return {
    ...base,
    key: saved.key || live.key,
    tool: {
      ...base.tool!,
      id: savedTool.id || liveTool.id,
      name: mergedName,
      args: mergedArgs,
      result: mergedResult,
      status: mergedStatus,
    },
  };
}

/**
 * Join saved history rows with live bridge rows strictly by identity — never by
 * "step smaller than" or "from the first bridge step onward":
 *
 * 1. Match by `(agentId, sessionId, helperId, stepId)`:
 *    - A live piece gives way ONLY to a FINISHED saved block (`bridgeFinished === true`).
 *    - A saved but unfinished block (`bridgeFinished !== true`) yields in place to the live piece.
 * 2. Match tool rows by `(agentId, sessionId, helperId, callId)`:
 *    - Updates the tool row in place without duplicates and never downgrades terminal status.
 * 3. Match by `messageId` / `clientMessageId`:
 *    - Finished saved row wins; unfinished/local row yields in place to live confirmation.
 * 4. Saved rows without a step number keep their exact chronological `(turn, ordinal)` order.
 * 5. Unsent local outgoing / system rows stay at the bottom until confirmed.
 */
function isStoppedMarkerSeamRow(row: SeamJoinRow): boolean {
  return (
    row.systemLine === true &&
    !row.tool &&
    (row.turnFailed === true || row.body === sayStopped(false))
  );
}

function stoppedRowStepBucket(row: SeamJoinRow): string {
  return row.order?.kind === "step" ? `s:${row.order.step}` : "no-step";
}

function dedupeStoppedMarkerSeamRows<T extends SeamJoinRow>(rows: readonly T[]): T[] {
  const taggedTurnsByStep = new Map<string, Set<string>>();
  const untaggedCountByStep = new Map<string, number>();
  for (const row of rows) {
    if (!isStoppedMarkerSeamRow(row)) continue;
    const bucket = stoppedRowStepBucket(row);
    const tid = (row.bridgeTurnId ?? "").trim();
    if (tid) {
      let turns = taggedTurnsByStep.get(bucket);
      if (!turns) {
        turns = new Set<string>();
        taggedTurnsByStep.set(bucket, turns);
      }
      turns.add(tid);
    } else {
      untaggedCountByStep.set(bucket, (untaggedCountByStep.get(bucket) ?? 0) + 1);
    }
  }
  const canCollapse = (prev: SeamJoinRow, row: SeamJoinRow): boolean => {
    const prevTid = (prev.bridgeTurnId ?? "").trim();
    const rowTid = (row.bridgeTurnId ?? "").trim();
    if (prevTid && rowTid) return prevTid === rowTid;
    if (!prevTid && !rowTid) return true;
    // Exactly one side has a turnId: collapse only when that step has a single
    // tagged turn and a single untagged marker across the joined list.
    const prevBucket = stoppedRowStepBucket(prev);
    const rowBucket = stoppedRowStepBucket(row);
    if (prevBucket !== rowBucket) return false;
    return (
      (taggedTurnsByStep.get(prevBucket)?.size ?? 0) === 1 &&
      (untaggedCountByStep.get(prevBucket) ?? 0) === 1
    );
  };
  const deduped: T[] = [];
  for (const row of rows) {
    const prev = deduped.at(-1);
    if (
      prev &&
      isStoppedMarkerSeamRow(prev) &&
      isStoppedMarkerSeamRow(row) &&
      canCollapse(prev, row)
    ) {
      continue;
    }
    deduped.push(row);
  }
  return deduped;
}

type SequenceAtomicItem<T extends SeamJoinRow> =
  | { kind: "text"; seq: number; text: string; template: T; orderHint: number }
  | { kind: "row"; seq: number | null; row: T; orderHint: number };

function extractRowPieceParts<T extends SeamJoinRow>(row: T): ReadonlyArray<{ pieceSeq: number; text: string }> {
  if (row.tool || row.mine || row.systemLine) return [];
  if (Array.isArray(row.bridgePieceParts) && row.bridgePieceParts.length > 0) {
    return row.bridgePieceParts;
  }
  if (typeof row.bridgePieceSeq === "number" && row.bridgePieceSeq >= 1 && row.body.length > 0) {
    return [{ pieceSeq: Math.floor(row.bridgePieceSeq), text: row.body }];
  }
  return [];
}

/**
 * Presentation-only merge for a turn whose saved PACT copy is incomplete (`complete === false`).
 * Combines non-conflicting pieces from BOTH PACT and live/WAL by exact `(turnId, pieceSeq)`
 * so neither source cuts the answer, marks the turn unsaved, and surfaces any remaining gaps.
 * Display only — never used as save proof or permission to delete WAL.
 */
function mergeIncompleteTurnPresentation<T extends SeamJoinRow>(
  turnId: string,
  savedTurnRows: readonly T[],
  liveTurnRows: readonly T[],
): T[] {
  const presentSeqs = new Set<number>();
  const textBySeq = new Map<number, { text: string; template: T; conflict: boolean }>();
  const rowBySeq = new Map<number, T>();
  const toolByCallId = new Map<string, { seq: number | null; row: T; orderHint: number }>();
  const unsequencedRows: Array<{ row: T; orderHint: number }> = [];
  let expectedPieces: number | null = null;
  let orderHint = 0;

  const absorbRow = (row: T, isSaved: boolean) => {
    // A projected gap is not a piece. Recompute it after merging both sources.
    if (row.key.startsWith(`bridge:turn:${turnId}:hole:`)) return;
    orderHint += 1;
    if (typeof row.bridgeExpectedPieces === "number" && row.bridgeExpectedPieces >= 1) {
      expectedPieces =
        expectedPieces === null
          ? Math.floor(row.bridgeExpectedPieces)
          : Math.max(expectedPieces, Math.floor(row.bridgeExpectedPieces));
    }
    const parts = extractRowPieceParts(row);
    if (parts.length > 0) {
      for (const part of parts) {
        const seq = Math.floor(part.pieceSeq);
        presentSeqs.add(seq);
        const existing = textBySeq.get(seq);
        if (!existing) {
          textBySeq.set(seq, { text: part.text, template: row, conflict: false });
        } else if (existing.text !== part.text) {
          // Keep live/WAL copy on conflict and flag the conflict for display.
          textBySeq.set(seq, {
            text: isSaved ? existing.text : part.text,
            template: isSaved ? existing.template : row,
            conflict: true,
          });
        }
      }
      return;
    }

    const seq =
      typeof row.bridgePieceSeq === "number" && row.bridgePieceSeq >= 1
        ? Math.floor(row.bridgePieceSeq)
        : null;
    if (seq !== null) presentSeqs.add(seq);

    if (row.tool?.id) {
      const prev = toolByCallId.get(row.tool.id);
      if (prev) {
        const merged = isSaved
          ? mergeToolRow(row, prev.row, false)
          : mergeToolRow(prev.row, row, false);
        toolByCallId.set(row.tool.id, {
          seq: prev.seq ?? seq,
          row: { ...merged, bridgeTurnId: turnId, bridgeTurnComplete: false, bridgeUnsaved: true },
          orderHint: prev.orderHint,
        });
      } else {
        toolByCallId.set(row.tool.id, {
          seq,
          row: { ...row, bridgeTurnId: turnId, bridgeTurnComplete: false, bridgeUnsaved: true },
          orderHint,
        });
      }
      return;
    }

    if (seq !== null) {
      const existing = rowBySeq.get(seq);
      if (!existing) {
        rowBySeq.set(seq, {
          ...row,
          bridgeTurnId: turnId,
          bridgeTurnComplete: false,
          bridgeUnsaved: true,
        });
      }
      return;
    }

    // Deduplicate unsequenced rows by stepId / messageId / clientMessageId.
    const dup = unsequencedRows.find(
      (item) =>
        (row.messageId && item.row.messageId === row.messageId) ||
        (row.clientMessageId && item.row.clientMessageId === row.clientMessageId) ||
        (row.bridgeStepId &&
          item.row.bridgeStepId === row.bridgeStepId &&
          (row.channel ?? null) === (item.row.channel ?? null) &&
          (row.bridgePartIndex ?? 0) === (item.row.bridgePartIndex ?? 0)),
    );
    if (!dup) {
      unsequencedRows.push({
        row: { ...row, bridgeTurnId: turnId, bridgeTurnComplete: false, bridgeUnsaved: true },
        orderHint,
      });
    }
  };

  for (const r of savedTurnRows) absorbRow(r, true);
  for (const r of liveTurnRows) absorbRow(r, false);

  const items: SequenceAtomicItem<T>[] = [];
  let seqHint = 0;
  for (const [seq, entry] of textBySeq.entries()) {
    seqHint += 1;
    items.push({
      kind: "text",
      seq,
      text: entry.text,
      template: entry.template,
      orderHint: seqHint,
    });
  }
  for (const [seq, row] of rowBySeq.entries()) {
    seqHint += 1;
    items.push({ kind: "row", seq, row, orderHint: seqHint });
  }
  for (const toolEntry of toolByCallId.values()) {
    items.push({
      kind: "row",
      seq: toolEntry.seq,
      row: toolEntry.row,
      orderHint: toolEntry.orderHint,
    });
  }
  for (const u of unsequencedRows) {
    items.push({ kind: "row", seq: null, row: u.row, orderHint: u.orderHint });
  }

  items.sort((a, b) => {
    if (a.seq !== null && b.seq !== null && a.seq !== b.seq) return a.seq - b.seq;
    if (a.seq !== null && b.seq === null) return -1;
    if (a.seq === null && b.seq !== null) return 1;
    return a.orderHint - b.orderHint;
  });

  // Compute remaining sequence gaps across [1..upper] when pieceSeqs are present.
  let maxPresent = 0;
  for (const s of presentSeqs) {
    if (s > maxPresent) maxPresent = s;
  }
  const upper = Math.max(expectedPieces ?? 0, maxPresent);
  const missingSeqs: number[] = [];
  if (presentSeqs.size > 0 && upper > 0) {
    // If expectedPieces equals maxPresent + 1 and turn_end itself isn't a visible content block,
    // only treat 1..maxPresent as content gaps unless explicit expectedPieces indicates trailing loss.
    const checkEnd = expectedPieces !== null ? Math.max(maxPresent, expectedPieces - 1) : maxPresent;
    for (let s = 1; s <= checkEnd; s += 1) {
      if (!presentSeqs.has(s)) missingSeqs.push(s);
    }
  }

  const out: T[] = [];
  let i = 0;
  let gapIndex = 0;
  const finalized = savedTurnRows.some(row => row.bridgeFinalizedAt != null || row.recordedTurnEnded);
  while (i < items.length) {
    const item = items[i]!;
    const anchor = item.kind === "text" ? item.template : item.row;
    while (item.seq !== null && gapIndex < missingSeqs.length && missingSeqs[gapIndex]! < item.seq) {
      const start = gapIndex++;
      while (missingSeqs[gapIndex] === missingSeqs[gapIndex - 1]! + 1) gapIndex++;
      const first = missingSeqs[start]!;
      const notice: SeamJoinRow = {
        key: `bridge:turn:${turnId}:hole:${first}`, rowSource: "live", order: anchor.order,
        channel: null, author: anchor.author, authorKind: "system", sessionId: anchor.sessionId,
        bridgeAgentId: anchor.bridgeAgentId, bridgeTurnId: turnId, bridgePieceSeq: first,
        bridgeTurnComplete: false, bridgeMissingPieceSeqs: missingSeqs.slice(start, gapIndex),
        mine: false, when: anchor.when, systemLine: true, body: finalized ? UNSAVED_STEPS : LOADING_STEPS,
      };
      out.push(notice as T);
    }
    if (item.kind === "row") {
      out.push({
        ...item.row,
        bridgeTurnId: turnId,
        bridgeTurnComplete: false,
        ...(!item.row.mine ? { bridgeUnsaved: true } : { bridgeUnsaved: undefined }),
        ...(missingSeqs.length > 0 ? { bridgeMissingPieceSeqs: missingSeqs } : {}),
      });
      i += 1;
      continue;
    }

    // Coalesce adjacent text pieces with matching (mine, authorKind, channel).
    const parts: Array<{ pieceSeq: number; text: string }> = [{ pieceSeq: item.seq, text: item.text }];
    let body = item.text;
    const base = item.template;
    let j = i + 1;
    while (j < items.length) {
      const next = items[j]!;
      if (
        next.kind !== "text" ||
        next.seq !== parts[parts.length - 1]!.pieceSeq + 1 ||
        next.template.mine !== base.mine ||
        next.template.authorKind !== base.authorKind ||
        (next.template.channel ?? null) !== (base.channel ?? null)
      ) {
        break;
      }
      parts.push({ pieceSeq: next.seq, text: next.text });
      body += next.text;
      j += 1;
    }
    out.push({
      ...base,
      rowSource: "live",
      body,
      bridgeTurnId: turnId,
      bridgePieceSeq: parts[0]!.pieceSeq,
      bridgePieceParts: parts,
      bridgeTurnComplete: false,
      ...(!base.mine ? { bridgeUnsaved: true } : { bridgeUnsaved: undefined }),
      bridgeFinished: false,
      ...(missingSeqs.length > 0 ? { bridgeMissingPieceSeqs: missingSeqs } : {}),
    });
    i = j;
  }

  return out;
}

export function joinHistoryWithBridgeRows<T extends SeamJoinRow>(
  savedRows: readonly T[],
  liveRows: readonly T[],
): T[] {
  if (!liveRows.length) {
    const hasIncompleteSaved = savedRows.some(
      (r) => r.bridgeTurnComplete === false && Boolean(r.bridgeTurnId),
    );
    if (!hasIncompleteSaved) return dedupeStoppedMarkerSeamRows(savedRows);
  }
  if (!savedRows.length) return dedupeStoppedMarkerSeamRows(liveRows);

  // Collect incomplete PACT turns so their saved + WAL pieces merge by exact (turnId, pieceSeq).
  const incompleteSavedByTurn = new Map<string, T[]>();
  const completeSavedTurnIds = new Set<string>();
  for (const row of savedRows) {
    const tid = (row.bridgeTurnId ?? "").trim();
    if (!tid) continue;
    if (row.bridgeTurnComplete === false) {
      let list = incompleteSavedByTurn.get(tid);
      if (!list) {
        list = [];
        incompleteSavedByTurn.set(tid, list);
      }
      list.push(row);
    } else if (row.bridgeTurnComplete === true && row.bridgeFinished === true) {
      completeSavedTurnIds.add(tid);
    }
  }

  const pushEntry = <V>(map: Map<string, V[]>, key: string, value: V) => {
    let list = map.get(key);
    if (!list) {
      list = [];
      map.set(key, list);
    }
    list.push(value);
  };
  const addOwner = (map: Map<string, Set<string>>, key: string, tid: string) => {
    let set = map.get(key);
    if (!set) {
      set = new Set<string>();
      map.set(key, set);
    }
    set.add(tid);
  };

  // Track distinct turn identities per base key on the saved side so legacy
  // untagged fallback only fires when unambiguous across both sides.
  const savedStepBaseOwners = new Map<string, Set<string>>();
  const savedCallBaseOwners = new Map<string, Set<string>>();
  const savedStoppedStepOwners = new Map<number, Set<string>>();
  for (const row of savedRows) {
    const tid = (row.bridgeTurnId ?? "").trim();
    const stepBase = bridgeStepBaseIdentityKey(row);
    if (stepBase) addOwner(savedStepBaseOwners, stepBase, tid);
    const callBase = bridgeToolCallBaseIdentityKey(row);
    if (callBase) addOwner(savedCallBaseOwners, callBase, tid);
    if (row.systemLine === true && row.turnFailed === true && row.order?.kind === "step") {
      let owners = savedStoppedStepOwners.get(row.order.step);
      if (!owners) {
        owners = new Set<string>();
        savedStoppedStepOwners.set(row.order.step, owners);
      }
      owners.add(tid);
    }
  }

  const liveByTurnId = new Map<string, Array<{ idx: number; row: T }>>();
  const liveByStepId = new Map<string, Array<{ idx: number; row: T }>>();
  const liveByStepBaseId = new Map<string, Array<{ idx: number; row: T }>>();
  const liveByCallId = new Map<string, Array<{ idx: number; row: T }>>();
  const liveByCallBaseId = new Map<string, Array<{ idx: number; row: T }>>();
  const liveByMessageId = new Map<string, { idx: number; row: T }>();
  const liveStoppedByTurnStep = new Map<string, Array<{ idx: number; row: T }>>();
  const liveStoppedByStep = new Map<number, Array<{ idx: number; row: T }>>();

  for (let i = 0; i < liveRows.length; i += 1) {
    const row = liveRows[i]!;
    const tid = (row.bridgeTurnId ?? "").trim();
    if (tid) pushEntry(liveByTurnId, tid, { idx: i, row });
    const stepBase = bridgeStepBaseIdentityKey(row);
    const stepKey = bridgeStepIdentityKey(row);
    if (stepBase) pushEntry(liveByStepBaseId, stepBase, { idx: i, row });
    if (stepKey) pushEntry(liveByStepId, stepKey, { idx: i, row });
    const callBase = bridgeToolCallBaseIdentityKey(row);
    const callKey = bridgeToolCallIdentityKey(row);
    if (callBase) pushEntry(liveByCallBaseId, callBase, { idx: i, row });
    if (callKey) pushEntry(liveByCallId, callKey, { idx: i, row });
    if (row.messageId) liveByMessageId.set(`m:${row.messageId}`, { idx: i, row });
    if (row.clientMessageId) liveByMessageId.set(`c:${row.clientMessageId}`, { idx: i, row });
    if (row.systemLine === true && row.turnFailed === true && row.order?.kind === "step") {
      let atStep = liveStoppedByStep.get(row.order.step);
      if (!atStep) {
        atStep = [];
        liveStoppedByStep.set(row.order.step, atStep);
      }
      atStep.push({ idx: i, row });
      if (tid) pushEntry(liveStoppedByTurnStep, `${row.order.step}\u0000${tid}`, { idx: i, row });
    }
  }

  const consumedLive = new Set<number>();
  // Never cross-join two rows that carry conflicting explicit bridgeTurnIds.
  const turnsConflict = (a: SeamJoinRow, b: SeamJoinRow): boolean => {
    const ta = (a.bridgeTurnId ?? "").trim();
    const tb = (b.bridgeTurnId ?? "").trim();
    return Boolean(ta && tb && ta !== tb);
  };
  const findLiveMatch = (
    saved: T,
    byTurnKey: Map<string, Array<{ idx: number; row: T }>>,
    byBaseKey: Map<string, Array<{ idx: number; row: T }>>,
    savedBaseOwners: Map<string, Set<string>>,
    turnKey: string | null,
    baseKey: string | null,
  ): { idx: number; row: T } | undefined => {
    if (!turnKey || !baseKey) return undefined;
    const exact = byTurnKey.get(turnKey)?.find(
      (cand) => !consumedLive.has(cand.idx) && !turnsConflict(saved, cand.row),
    );
    if (exact) return exact;
    // Allow legacy fallback ONLY when turnId is absent on exactly one side and
    // neither side has multiple turn identities sharing this base key.
    const savedTid = (saved.bridgeTurnId ?? "").trim();
    const savedOwners = savedBaseOwners.get(baseKey);
    if (!savedOwners || savedOwners.size !== 1) return undefined;
    const candidates = (byBaseKey.get(baseKey) ?? []).filter((cand) => {
      if (consumedLive.has(cand.idx)) return false;
      const liveTid = (cand.row.bridgeTurnId ?? "").trim();
      return Boolean(savedTid) !== Boolean(liveTid);
    });
    return candidates.length === 1 ? candidates[0] : undefined;
  };
  const emittedIncompleteTurns = new Set<string>();
  const merged: T[] = [];
  const pendingAfterLive: T[] = [];

  for (const saved of savedRows) {
    const savedTid = (saved.bridgeTurnId ?? "").trim();
    if (savedTid && incompleteSavedByTurn.has(savedTid)) {
      if (emittedIncompleteTurns.has(savedTid)) continue;
      emittedIncompleteTurns.add(savedTid);
      const savedTurnRows = incompleteSavedByTurn.get(savedTid) ?? [];
      const matchingLive = liveByTurnId.get(savedTid) ?? [];
      for (const item of matchingLive) consumedLive.add(item.idx);
      const mergedTurn = mergeIncompleteTurnPresentation(
        savedTid,
        savedTurnRows,
        matchingLive.map((m) => m.row),
      );
      for (const r of mergedTurn) merged.push(r);
      continue;
    }

    const isPendingLocal =
      saved.bridgeFinished !== true &&
      (Boolean(saved.outgoingStatus) ||
        saved.deliveryStatus === "not_delivered" ||
        Boolean(saved.systemLine));

    // Pending local rows (unsent/sending/failed) must never lift an arrived row
    // to their slot at the top: if already confirmed in liveRows, drop the local
    // placeholder and let the confirmed row render in its true chronological slot.
    if (isPendingLocal) {
      const confirmed =
        (saved.messageId ? liveByMessageId.get(`m:${saved.messageId}`) : undefined) ??
        (saved.clientMessageId ? liveByMessageId.get(`c:${saved.clientMessageId}`) : undefined);
      if (confirmed) continue;
      pendingAfterLive.push(saved);
      continue;
    }

    if (saved.systemLine === true && saved.turnFailed === true && saved.order?.kind === "step") {
      const step = saved.order.step;
      const exactStops = savedTid
        ? (liveStoppedByTurnStep.get(`${step}\u0000${savedTid}`) ?? []).filter(
            (cand) => !consumedLive.has(cand.idx),
          )
        : [];
      if (exactStops.length > 0) {
        for (const cand of exactStops) consumedLive.add(cand.idx);
      } else {
        const savedOwners = savedStoppedStepOwners.get(step);
        if (savedOwners?.size === 1) {
          const candidates = (liveStoppedByStep.get(step) ?? []).filter((cand) => {
            if (consumedLive.has(cand.idx) || turnsConflict(saved, cand.row)) return false;
            const liveTid = (cand.row.bridgeTurnId ?? "").trim();
            return !savedTid || !liveTid;
          });
          if (candidates.length === 1) {
            consumedLive.add(candidates[0]!.idx);
          }
        }
      }
    }

    // Complete saved turn replaces all matching live rows for that turnId (zero duplicates).
    if (savedTid && completeSavedTurnIds.has(savedTid)) {
      const matchingLive = liveByTurnId.get(savedTid);
      if (matchingLive) {
        for (const item of matchingLive) consumedLive.add(item.idx);
      }
    }

    // A bridge PACT turn (carries `bridgeTurnId`) must explicitly report `bridgeTurnComplete === true`
    // alongside `bridgeFinished === true` before replacing an existing unconfirmed live row.
    const savedConfirmsLive =
      saved.bridgeFinished === true &&
      saved.bridgeTurnComplete !== false &&
      (!saved.bridgeTurnId || saved.bridgeTurnComplete === true);

    // 1. Identity join by (turnId, agentId, sessionId, helperId, stepId, channel, partIndex),
    // with unambiguous legacy fallback when turnId is absent on one side.
    const stepBase = bridgeStepBaseIdentityKey(saved);
    const stepKey = bridgeStepIdentityKey(saved);
    if (stepKey && stepBase) {
      const liveMatch = findLiveMatch(
        saved,
        liveByStepId,
        liveByStepBaseId,
        savedStepBaseOwners,
        stepKey,
        stepBase,
      );
      if (liveMatch) {
        consumedLive.add(liveMatch.idx);
        if (savedConfirmsLive) {
          merged.push(saved.tool && liveMatch.row.tool ? mergeToolRow(saved, liveMatch.row, true) : saved);
        } else {
          merged.push(saved.tool && liveMatch.row.tool ? mergeToolRow(saved, liveMatch.row, false) : liveMatch.row);
        }
        continue;
      }
    }

    // 2. Tool result updates the row with the same (turnId, callId),
    // with unambiguous legacy fallback when turnId is absent on one side.
    const callBase = bridgeToolCallBaseIdentityKey(saved);
    const callKey = bridgeToolCallIdentityKey(saved);
    if (callKey && callBase) {
      const liveTool = findLiveMatch(
        saved,
        liveByCallId,
        liveByCallBaseId,
        savedCallBaseOwners,
        callKey,
        callBase,
      );
      if (liveTool) {
        consumedLive.add(liveTool.idx);
        merged.push(mergeToolRow(saved, liveTool.row, savedConfirmsLive));
        continue;
      }
    }

    // 3. Reconcile user/operator messages by messageId or clientMessageId (never crossing conflicting turnIds).
    const liveMsg =
      (saved.messageId ? liveByMessageId.get(`m:${saved.messageId}`) : undefined) ??
      (saved.clientMessageId ? liveByMessageId.get(`c:${saved.clientMessageId}`) : undefined);
    if (liveMsg && !consumedLive.has(liveMsg.idx) && !turnsConflict(saved, liveMsg.row)) {
      consumedLive.add(liveMsg.idx);
      merged.push(savedConfirmsLive ? saved : liveMsg.row);
      continue;
    }

    merged.push(saved);
  }

  // Insert unconsumed live/snapshot rows in step order relative to stepped saved rows
  // (falling back to timestamp order if step numbers reset across a daemon restart).
  // Rows are never removed by clock/time or by newer turns — only by authoritative ID match.
  for (let i = 0; i < liveRows.length; i += 1) {
    if (consumedLive.has(i)) continue;
    const liveRow = liveRows[i]!;
    const liveWhen =
      typeof liveRow.when === "number" && Number.isFinite(liveRow.when) && liveRow.when > 0
        ? liveRow.when
        : 0;
    if (liveRow.order?.kind === "step") {
      const liveStep = liveRow.order.step;
      const stepConflictWithTime =
        liveWhen > 0 &&
        merged.some(
          (existing) =>
            existing.order?.kind === "step" &&
            typeof existing.when === "number" &&
            existing.when > 0 &&
            ((existing.when > liveWhen + 5_000 && existing.order.step < liveStep) ||
              (existing.when + 5_000 < liveWhen && existing.order.step > liveStep)),
        );
      if (stepConflictWithTime) {
        const byTime = merged.findIndex(
          (existing) => typeof existing.when === "number" && existing.when > liveWhen,
        );
        if (byTime >= 0) {
          merged.splice(byTime, 0, liveRow);
          continue;
        }
      } else {
        const insertAt = merged.findIndex(
          (existing) => existing.order?.kind === "step" && existing.order.step > liveStep,
        );
        if (insertAt >= 0) {
          merged.splice(insertAt, 0, liveRow);
          continue;
        }
      }
    } else if (liveWhen > 0) {
      const byTime = merged.findIndex(
        (existing) => typeof existing.when === "number" && existing.when > liveWhen + 5_000,
      );
      if (byTime >= 0) {
        merged.splice(byTime, 0, liveRow);
        continue;
      }
    }
    merged.push(liveRow);
  }
  for (const pending of pendingAfterLive) {
    merged.push(pending);
  }
  return dedupeStoppedMarkerSeamRows(merged);
}

export type BridgeLiveRequestResult =
  | { ok: true; result: unknown }
  | { ok: false; error: string; kind?: string; code?: number; data?: unknown };

export type BridgeLiveHubEvent =
  | {
      type: "status";
      status: {
        available: boolean;
        reason?: string;
        daemonBootId?: string;
        capabilities?: readonly string[];
      };
    }
  | {
      type: "subscribed";
      daemonBootId?: string;
      snapshot?: Record<string, unknown> | null;
      replay?: Array<{ walKey: string; frames: BridgeFrame[]; truncated?: boolean }>;
      walErrors?: readonly Record<string, unknown>[];
    }
  | { type: "gap"; reason?: string }
  | { type: "event"; event: string; data: BridgeFrame };

export type BridgeLiveTransport = {
  status(): Promise<{
    available: boolean;
    reason?: string;
    daemonBootId?: string;
    capabilities?: readonly string[];
  }>;
  request?(method: string, params?: Record<string, unknown>): Promise<BridgeLiveRequestResult>;
  resetOffsets?(sessionId?: string): void;
  onEvent(listener: (event: {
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
    walErrors?: readonly Record<string, unknown>[];
    event?: string;
    data?: BridgeFrame;
  }) => void): () => void;
};

const MAX_BUFFERED_LIVE_PER_SESSION = 500;

type SnapshotTurnEntry = {
  walKey: string;
  sessionId: string;
  agentId: string;
  turnId: string;
  startedAt: number;
  ended: boolean;
  framesTruncated: boolean;
  framesOmitted: number;
  omittedFromSeq: number | null;
  omittedToSeq: number | null;
  truncatedReason: string | null;
  frames: BridgeFrame[];
};

type SnapshotOpenTurnsState = {
  entries: SnapshotTurnEntry[];
  omitted: Map<string, Set<string>>;
};

function extractSnapshotOpenTurnsState(
  snapshot: Record<string, unknown> | null | undefined,
): SnapshotOpenTurnsState {
  const entries: SnapshotTurnEntry[] = [];
  const omitted = new Map<string, Set<string>>();
  if (!snapshot) return { entries, omitted };
  const dataObj = rec(snapshot.data) ?? snapshot;
  // The global openTurnsOmitted count cannot identify an affected chat.
  for (const raw of Array.isArray(dataObj.omittedTurns) ? dataObj.omittedTurns : []) {
    const item = rec(raw);
    if (!item || item.helperId) continue;
    const agent = str(item.agentId);
    const session = str(item.sessionId);
    const turn = str(item.turnId);
    if (!agent || !session || !turn) continue;
    const key = sessionKey(agent, session);
    const ids = omitted.get(key) ?? new Set<string>();
    ids.add(turn);
    omitted.set(key, ids);
  }
  const openTurns = Array.isArray(dataObj.openTurns) ? dataObj.openTurns : [];
  for (const turn of openTurns) {
    const turnObj = rec(turn);
    if (!turnObj) continue;
    if (str(turnObj.helperId)) continue;
    const rawFrames = Array.isArray(turnObj.frames) ? turnObj.frames : [];
    const frames = rawFrames.filter((f): f is BridgeFrame => rec(f) !== null);
    const framesOmitted = Math.max(0, Math.floor(num(turnObj.framesOmitted, 0)));
    const framesTruncated = turnObj.framesTruncated === true || framesOmitted > 0;
    if (!frames.length && !framesTruncated) continue;
    let frameSessionId = "";
    let frameAgentId = "";
    let hasTurnEndFrame = false;
    for (const frame of frames) {
      const piece = normalizeBridgeFrame(frame);
      if (!piece) continue;
      if (!frameSessionId && piece.sessionId) frameSessionId = piece.sessionId;
      if (!frameAgentId && piece.agentId) frameAgentId = piece.agentId;
      if (piece.pieceKind === "turn_end") hasTurnEndFrame = true;
    }
    const sid = str(turnObj.sessionId) || frameSessionId;
    const aid = str(turnObj.agentId) || frameAgentId;
    const tid = str(turnObj.turnId) || `step:${num(turnObj.step, 0)}`;
    const isEnded =
      turnObj.ended === true ||
      turnObj.completed === true ||
      hasTurnEndFrame;
    const omittedFromRaw = turnObj.omittedFromSeq;
    const omittedToRaw = turnObj.omittedToSeq;
    entries.push({
      walKey: `${sid}:${tid}`,
      sessionId: sid,
      agentId: aid,
      turnId: tid,
      startedAt: num(turnObj.startedAt, 0),
      ended: isEnded,
      framesTruncated,
      framesOmitted,
      omittedFromSeq:
        typeof omittedFromRaw === "number" && Number.isFinite(omittedFromRaw)
          ? Math.floor(omittedFromRaw)
          : null,
      omittedToSeq:
        typeof omittedToRaw === "number" && Number.isFinite(omittedToRaw)
          ? Math.floor(omittedToRaw)
          : null,
      truncatedReason: str(turnObj.truncatedReason) || null,
      frames,
    });
  }
  return { entries, omitted };
}

function snapshotEntryMatchesSession(
  entry: SnapshotTurnEntry,
  agentId: string,
  sessionId: string,
): boolean {
  if (entry.sessionId && entry.sessionId !== sessionId) return false;
  if (entry.agentId && agentId && entry.agentId !== agentId) return false;
  return true;
}

function sessionKey(agentId: string, sessionId: string): string {
  return `${agentId}::${sessionId}`;
}

/** One part of the window that fails must not keep the others from hearing the news. */
function tellListener(tell: () => void): void {
  try {
    tell();
  } catch (error) {
    emitNexusPluginLog({
      event: "nexus.bridge_live.listener_failed",
      level: "warn",
      component: "nexus.bridge_live",
      summary: "a part of the window failed while it was told about live news",
      data: { error: error instanceof Error ? error.name : typeof error },
    });
  }
}

function resolveBridgeLiveTransport(): BridgeLiveTransport | null {
  if (typeof window === "undefined") return null;
  const candidate = (window as { lensElectron?: { bridgeLive?: unknown } }).lensElectron
    ?.bridgeLive;
  if (!candidate || typeof candidate !== "object") return null;
  const record = candidate as Partial<BridgeLiveTransport>;
  if (typeof record.onEvent !== "function" || typeof record.request !== "function") {
    return null;
  }
  return record as BridgeLiveTransport;
}

type RecordingWrite = { agentId: string | null; startedAt: number; failed: boolean };

/**
 * Renderer-side hub managing the single Electron IPC subscription to `bridgeLive`
 * and per-session `BridgeChatReader` instances with per-session change notifications.
 */
export class BridgeLiveHub {
  private available = false;
  private reason = "not_started";
  private lastBootId: string | null = null;
  private recordingLiveBoot: string | null = null;
  // Keep recovery stamps as well, so replaying a failed append after a
  // successful one cannot revive the warning. No chat text or error strings.
  private readonly recordingWrites = new Map<string, Map<string, RecordingWrite>>();

  recordingInterrupted(agentId: string | null, sessionId: string | null): boolean {
    const writes = sessionId && this.recordingWrites.get(sessionId);
    if (!writes) return false;
    for (const state of writes.values()) {
      if (state.failed && (!state.agentId || state.agentId === agentId)) return true;
    }
    return false;
  }

  private readRecordingWrites(frame: Record<string, unknown>, snapshot: boolean): void {
    const inner = rec(frame.data) ?? frame;
    if (this.recordingLiveBoot && frame.bootId && frame.bootId !== this.recordingLiveBoot) return;
    const heads = snapshot ? inner.channelHeads : [inner];
    if (!Array.isArray(heads)) return;
    let changed = false;
    for (const head of heads) {
      const notice = rec(head);
      if (notice?.action !== "recording_fallback_notice") continue;
      const { sessionId, agentId, startedAt, severity, reason } = notice;
      if (typeof sessionId !== "string" || !sessionId.trim() ||
          (agentId != null && (typeof agentId !== "string" || !agentId.trim())) ||
          typeof startedAt !== "number" || !Number.isSafeInteger(startedAt) || startedAt <= 0) continue;
      // A successful backup append cannot clear a native recording failure, or vice versa.
      const failed = severity === "error";
      if (!failed && severity !== "info") continue;
      const source = reason === (failed ? "proxy_backup_write_failed" : "proxy_backup_write_resumed")
        ? "backup" : reason === (failed ? "native_recording_write_failed" : "native_recording_write_resumed")
          ? "native" : null;
      if (!source) continue;
      const writes = this.recordingWrites.get(sessionId) ?? new Map<string, RecordingWrite>();
      const old = writes.get(source);
      if (old) {
        if (startedAt < old.startedAt) continue;
        // A completed pair stays closed even if its first event is replayed.
        if (startedAt === old.startedAt && (!old.failed || failed)) continue;
        if (!failed && old.failed && (old.startedAt !== startedAt ||
            (old.agentId && agentId && old.agentId !== agentId))) continue;
      }
      this.recordingWrites.delete(sessionId);
      writes.set(source, { agentId: agentId ?? null, startedAt, failed });
      this.recordingWrites.set(sessionId, writes);
      if (this.recordingWrites.size > 1024) {
        this.recordingWrites.delete(this.recordingWrites.keys().next().value!);
      }
      changed = true;
    }
    if (changed) this.notifyAll();
  }

  private advertisedCapabilities: readonly string[] = [];
  private globalRev = 0;
  private unsubscribe: (() => void) | null = null;
  private readonly readers = new Map<string, BridgeChatReader>();
  private readonly sessionRevs = new Map<string, number>();
  private readonly sessionListeners = new Map<string, Set<() => void>>();
  private readonly sessionChangeCallbacks = new Set<(agentId: string, sessionId: string) => void>();
  private readonly globalListeners = new Set<() => void>();
  private readonly bridgeEventListeners = new Set<(event: BridgeLiveHubEvent) => void>();
  private readonly bufferedReplay: Array<{ walKey: string; frames: BridgeFrame[] }> = [];
  private latestSnapshotOpenTurns: SnapshotTurnEntry[] = [];
  private omittedTurns = new Map<string, Set<string>>();
  private readonly pactConfirmedSessions = new Set<string>();
  private readonly bufferedLiveBySession = new Map<string, BridgeFrame[]>();
  private skipClosedSessionBuffering = false;

  constructor(
    private readonly transport: BridgeLiveTransport | null = resolveBridgeLiveTransport(),
  ) {}

  private emitBridgeEvent(event: BridgeLiveHubEvent): void {
    for (const listener of [...this.bridgeEventListeners]) {
      try {
        listener(event);
      } catch {
        // Keep other bridge listeners isolated.
      }
    }
  }

  private applyStatusSnapshot(status: {
    available: boolean;
    reason?: string;
    daemonBootId?: string;
    capabilities?: readonly string[];
  }): boolean {
    const nextAvail = Boolean(status.available);
    const nextReason = status.reason ?? (nextAvail ? "connected" : "unavailable");
    const nextCaps = nextAvail && Array.isArray(status.capabilities)
      ? status.capabilities.filter((c): c is string => typeof c === "string")
      : nextAvail
        ? this.advertisedCapabilities
        : [];
    if (typeof status.daemonBootId === "string" && status.daemonBootId) {
      if (this.lastBootId && this.lastBootId !== status.daemonBootId) {
        this.recordingLiveBoot = null;
        this.recordingWrites.clear();
        this.notifyAll();
      }
      this.lastBootId = status.daemonBootId;
    }
    const capsChanged =
      nextCaps.length !== this.advertisedCapabilities.length ||
      nextCaps.some((cap, idx) => cap !== this.advertisedCapabilities[idx]);
    const changed = nextAvail !== this.available || nextReason !== this.reason || capsChanged;
    if (changed) {
      this.available = nextAvail;
      this.reason = nextReason;
      this.advertisedCapabilities = nextCaps;
      this.notifyAll();
    }
    return changed;
  }

  /** Start the bridge live client only if at least one agent is opted in. */
  ensureStartedIfEnabled(storage?: Storage | null): boolean {
    if (!anyBridgeChatEnabled(storage)) return false;
    this.start();
    return true;
  }

  start(): void {
    if (this.unsubscribe || !this.transport) return;
    let receivedLiveState = false;
    this.unsubscribe = this.transport.onEvent((msg) => {
      if (msg.type === "status" && msg.status) {
        receivedLiveState = true;
        this.applyStatusSnapshot(msg.status);
        this.emitBridgeEvent({ type: "status", status: msg.status });
        return;
      }
      if (msg.type === "subscribed" && Array.isArray(msg.replay)) {
        receivedLiveState = true;
        const availChanged = !this.available;
        const bootId = typeof msg.daemonBootId === "string" && msg.daemonBootId ? msg.daemonBootId : null;
        const bootChanged = Boolean(this.lastBootId && bootId && this.lastBootId !== bootId);
        if (bootId) this.lastBootId = bootId;
        if (bootChanged) this.pactConfirmedSessions.clear();
        const liveBoot = typeof msg.snapshot?.bootId === "string" && msg.snapshot.bootId
          ? msg.snapshot.bootId : bootChanged ? null : this.recordingLiveBoot;
        if (bootChanged || this.recordingLiveBoot !== liveBoot) this.recordingWrites.clear();
        this.recordingLiveBoot = liveBoot;
        if (msg.snapshot) this.readRecordingWrites(msg.snapshot, true);
        this.available = true;
        this.reason = "connected";
        // Never replay legacy disk WAL (`msg.replay`). Extract only snapshot `openTurns`
        // (plus in-memory aggregate entries if a bridge emits them in `msg.replay`).
        const snapState = extractSnapshotOpenTurnsState(msg.snapshot);
        const snapshotOpenTurns = snapState.entries;
        this.omittedTurns = snapState.omitted;
        for (const entry of msg.replay) {
          if (!entry || !Array.isArray(entry.frames) || entry.frames.length === 0) continue;
          const allAggregate = entry.frames.every((f) => rec(f?.data)?.aggregate === true);
          if (!allAggregate) continue;
          const firstPiece = normalizeBridgeFrame(entry.frames[0]!);
          if (firstPiece?.helperId) continue;
          const entryObj = rec(entry);
          const isEnded =
            entryObj?.ended === true ||
            entry.frames.some(
              (f) => rec(f?.data)?.ended === true || normalizeBridgeFrame(f)?.pieceKind === "turn_end",
            );
          const sid = firstPiece?.sessionId ?? "";
          const aid = firstPiece?.agentId ?? "";
          const tid = firstPiece?.explicitTurnId ?? firstPiece?.turnId ?? entry.walKey;
          if (!snapshotOpenTurns.some((r) => r.sessionId === sid && r.turnId === tid)) {
            snapshotOpenTurns.push({
              walKey: entry.walKey,
              sessionId: sid,
              agentId: aid,
              turnId: tid,
              startedAt: num(entryObj?.startedAt, 0),
              ended: isEnded,
              framesTruncated: entryObj?.framesTruncated === true,
              framesOmitted: Math.max(0, Math.floor(num(entryObj?.framesOmitted, 0))),
              omittedFromSeq: null,
              omittedToSeq: null,
              truncatedReason: str(entryObj?.truncatedReason) || null,
              frames: entry.frames,
            });
          }
        }
        this.latestSnapshotOpenTurns = snapshotOpenTurns;
        this.bufferedReplay.length = 0;
        if (!this.skipClosedSessionBuffering) {
          this.bufferedReplay.push(...snapshotOpenTurns.filter((e) => !e.ended));
        }
        if (this.skipClosedSessionBuffering) {
          this.bufferedLiveBySession.clear();
        }
        for (const [key, reader] of this.readers.entries()) {
          // Additive & idempotent: NEVER wipe existing open turns on boot change
          // or socket reconnect. When BridgeHistoryController is active, apply snapshot
          // openTurns ONLY for sessions confirmed `recordingSource === "pact"`.
          if (!this.skipClosedSessionBuffering) {
            const matchingRunning = snapshotOpenTurns.filter(
              (entry) => !entry.ended && snapshotEntryMatchesSession(entry, reader.agentId, reader.sessionId),
            );
            if (matchingRunning.length > 0) {
              reader.ingestReplay(matchingRunning, "snapshot");
            }
          } else if (!bootChanged && this.pactConfirmedSessions.has(key)) {
            const matching = snapshotOpenTurns.filter((entry) =>
              snapshotEntryMatchesSession(entry, reader.agentId, reader.sessionId),
            );
            if (matching.length > 0) {
              reader.ingestReplay(matching, "snapshot");
            }
          }
          this.notifySession(reader.agentId, reader.sessionId);
        }
        if (availChanged || bootChanged) this.notifyAll();
        this.emitBridgeEvent({
          type: "subscribed",
          ...(bootId ? { daemonBootId: bootId } : {}),
          snapshot: msg.snapshot,
          replay: msg.replay,
          ...(Array.isArray(msg.walErrors) ? { walErrors: msg.walErrors } : {}),
        });
        return;
      }
      if (msg.type === "gap") {
        for (const reader of this.readers.values()) {
          reader.recordGap();
          this.notifySession(reader.agentId, reader.sessionId);
        }
        this.emitBridgeEvent({ type: "gap", reason: msg.reason });
        return;
      }
      if (msg.type === "event" && msg.data) {
        const eventName = typeof msg.event === "string" && msg.event
          ? msg.event
          : (typeof msg.data.event === "string" ? msg.data.event : "live.piece");
        if (eventName === "live.unread" || eventName === "live.snapshot") {
          this.readRecordingWrites(msg.data, eventName === "live.snapshot");
        }
        if (eventName === "live.snapshot") {
          const snapState = extractSnapshotOpenTurnsState(msg.data);
          const snapshotOpenTurns = snapState.entries;
          const previousOmissions = this.omittedTurns;
          this.latestSnapshotOpenTurns = snapshotOpenTurns;
          this.omittedTurns = snapState.omitted;
          if (!this.skipClosedSessionBuffering) {
            this.bufferedReplay.length = 0;
            this.bufferedReplay.push(...snapshotOpenTurns.filter((e) => !e.ended));
          }
          const notifiedReaders: BridgeChatReader[] = [];
          for (const [key, reader] of this.readers.entries()) {
            let applied = 0;
            if (!this.skipClosedSessionBuffering) {
              const matchingRunning = snapshotOpenTurns.filter(
                (entry) => !entry.ended && snapshotEntryMatchesSession(entry, reader.agentId, reader.sessionId),
              );
              if (matchingRunning.length > 0) {
                applied += reader.ingestReplay(matchingRunning, "snapshot");
              }
            } else if (this.pactConfirmedSessions.has(key)) {
              const matching = snapshotOpenTurns.filter((entry) =>
                snapshotEntryMatchesSession(entry, reader.agentId, reader.sessionId),
              );
              if (matching.length > 0) {
                applied += reader.ingestReplay(matching, "snapshot");
              }
            }
            if (applied > 0 || previousOmissions.has(key) || this.omittedTurns.has(key)) {
              notifiedReaders.push(reader);
            }
          }
          this.emitBridgeEvent({ type: "event", event: eventName, data: msg.data });
          for (const reader of notifiedReaders) {
            this.notifySession(reader.agentId, reader.sessionId);
          }
          return;
        }
        this.emitBridgeEvent({ type: "event", event: eventName, data: msg.data });
        if (eventName !== "live.piece" && eventName !== "live.turn_recorded" && eventName !== "live.question") return;
        const frame =
          eventName === "live.turn_recorded" || eventName === "live.question"
            ? { ...msg.data, event: eventName }
            : msg.data;
        const isSnapshotBackfill =
          frame.snapshotBackfill === true || rec(frame.data)?.snapshotBackfill === true;
        const isSnapshotTurnEnded =
          frame.snapshotTurnEnded === true || rec(frame.data)?.snapshotTurnEnded === true;
        const agentId = typeof frame.agentId === "string" ? frame.agentId : "";
        const sessionId = typeof frame.sessionId === "string" ? frame.sessionId : "";
        this.noteSnapshotTurnEnd(frame);
        if (sessionId) {
          let delivered = false;
          for (const [key, reader] of this.readers.entries()) {
            if (reader.sessionId !== sessionId) continue;
            if (agentId && reader.agentId && reader.agentId !== agentId) continue;
            delivered = true;
            if (isSnapshotBackfill) {
              if (isSnapshotTurnEnded) {
                const turnId = normalizeBridgeFrame(frame)?.explicitTurnId;
                const held = this.latestSnapshotOpenTurns.find((entry) => entry.turnId === turnId);
                if (!(turnId && reader.hasTableTurn(turnId)) &&
                    reader.isRecorded({ turnId, startedAt: held?.startedAt, frames: [...(held?.frames ?? []), frame] })) continue;
              }
              if (this.skipClosedSessionBuffering) {
                if (!this.pactConfirmedSessions.has(key)) continue;
              } else if (isSnapshotTurnEnded) {
                continue;
              }
              if (reader.ingest(frame, "snapshot")) {
                this.notifySession(reader.agentId, reader.sessionId);
              }
              continue;
            }
            if (reader.ingest(frame)) {
              this.notifySession(reader.agentId, reader.sessionId);
            }
          }
          if (!delivered && !this.skipClosedSessionBuffering && !isSnapshotBackfill) {
            let queue = this.bufferedLiveBySession.get(sessionId);
            if (!queue) {
              queue = [];
              this.bufferedLiveBySession.set(sessionId, queue);
            }
            if (queue.length >= MAX_BUFFERED_LIVE_PER_SESSION) queue.shift();
            queue.push(frame);
          }
        }
      }
    });
    void this.transport.status().then((st) => {
      if (receivedLiveState || !this.unsubscribe) return;
      if (st && typeof st.available === "boolean") {
        const changed = this.applyStatusSnapshot(st);
        if (changed) this.emitBridgeEvent({ type: "status", status: st });
      }
    }).catch(() => {});
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.available = false;
    this.reason = "stopped";
    this.advertisedCapabilities = [];
  }

  isStarted(): boolean {
    return this.unsubscribe !== null;
  }

  isAvailable(): boolean {
    return this.available;
  }

  capabilities(): readonly string[] {
    return this.advertisedCapabilities;
  }

  hasCapability(capability: string): boolean {
    return this.advertisedCapabilities.includes(capability);
  }

  daemonBootId(): string | null {
    return this.lastBootId;
  }

  async request(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    if (!this.transport || typeof this.transport.request !== "function") {
      throw new Error("bridge_request_unavailable");
    }
    const envelope = await this.transport.request(method, params);
    if (!envelope || envelope.ok !== true) {
      const err = new Error(envelope?.error || "bridge_request_failed") as Error & {
        kind?: string;
        code?: number;
        data?: unknown;
      };
      if (envelope?.kind) err.kind = envelope.kind;
      if (typeof envelope?.code === "number") err.code = envelope.code;
      if (envelope?.data !== undefined) err.data = envelope.data;
      throw err;
    }
    return envelope.result;
  }

  onBridgeEvent(listener: (event: BridgeLiveHubEvent) => void): () => void {
    this.bridgeEventListeners.add(listener);
    return () => { this.bridgeEventListeners.delete(listener); };
  }

  unavailableReason(): string {
    return this.reason;
  }

  revision(): number {
    return this.globalRev;
  }

  sessionRevision(agentId: string | null | undefined, sessionId: string | null | undefined): number {
    if (!agentId || !sessionId) return this.globalRev;
    return this.globalRev + (this.sessionRevs.get(sessionKey(agentId, sessionId)) ?? 0);
  }

  setAgentEnabled(agentId: string, enabled: boolean, storage?: Storage | null): void {
    setBridgeChatEnabled(agentId, enabled, storage);
    if (enabled) {
      this.start();
    } else if (!anyBridgeChatEnabled(storage) && this.bridgeEventListeners.size === 0) {
      this.stop();
    }
    let matched = false;
    for (const reader of this.readers.values()) {
      if (reader.agentId === agentId) {
        matched = true;
        this.notifySession(reader.agentId, reader.sessionId);
      }
    }
    if (!matched) {
      this.notifyAll();
    }
  }

  onChange(listener: () => void): () => void {
    this.globalListeners.add(listener);
    return () => { this.globalListeners.delete(listener); };
  }

  onSessionChange(listener: (agentId: string, sessionId: string) => void): () => void {
    this.sessionChangeCallbacks.add(listener);
    return () => { this.sessionChangeCallbacks.delete(listener); };
  }

  subscribeSession(
    agentId: string | null | undefined,
    sessionId: string | null | undefined,
    listener: () => void,
  ): () => void {
    if (!agentId || !sessionId) {
      return this.onChange(listener);
    }
    const key = sessionKey(agentId, sessionId);
    let set = this.sessionListeners.get(key);
    if (!set) {
      set = new Set();
      this.sessionListeners.set(key, set);
    }
    set.add(listener);
    this.globalListeners.add(listener);
    return () => {
      set?.delete(listener);
      if (set && set.size === 0) this.sessionListeners.delete(key);
      this.globalListeners.delete(listener);
    };
  }

  private notifySession(agentId: string, sessionId: string): void {
    const key = sessionKey(agentId, sessionId);
    this.sessionRevs.set(key, (this.sessionRevs.get(key) ?? 0) + 1);
    const set = this.sessionListeners.get(key);
    if (set) {
      for (const listener of [...set]) {
        tellListener(() => listener());
      }
    }
    for (const cb of [...this.sessionChangeCallbacks]) {
      tellListener(() => cb(agentId, sessionId));
    }
  }

  private notifyAll(): void {
    this.globalRev += 1;
    for (const listener of [...this.globalListeners]) {
      tellListener(() => listener());
    }
    for (const reader of this.readers.values()) {
      for (const cb of [...this.sessionChangeCallbacks]) {
        tellListener(() => cb(reader.agentId, reader.sessionId));
      }
    }
  }

  /** When bridge history is active, closed chats retain zero buffered live frames. */
  setSkipClosedSessionBuffering(skip: boolean): void {
    this.skipClosedSessionBuffering = skip;
    if (skip) {
      this.bufferedLiveBySession.clear();
      this.bufferedReplay.length = 0;
    }
  }

  /** Open a live reader for an actively displayed chat without applying unconfirmed snapshot turns yet. */
  openSessionReader(agentId: string, sessionId: string): BridgeChatReader {
    const key = sessionKey(agentId, sessionId);
    let reader = this.readers.get(key);
    if (!reader) {
      reader = new BridgeChatReader(agentId, sessionId);
      if (!this.skipClosedSessionBuffering) {
        const running = this.latestSnapshotOpenTurns.filter(
          (entry) => !entry.ended && snapshotEntryMatchesSession(entry, agentId, sessionId),
        );
        if (running.length > 0) {
          reader.ingestReplay(running, "snapshot");
        }
      }
      this.readers.set(key, reader);
    }
    return reader;
  }

  /** Release a chat's live reader when its last viewer closes or PACT history is unavailable. */
  releaseSessionReader(agentId: string, sessionId: string): void {
    const key = sessionKey(agentId, sessionId);
    this.readers.delete(key);
    this.pactConfirmedSessions.delete(key);
    this.bufferedLiveBySession.delete(sessionId);
    this.transport?.resetOffsets?.(sessionId);
  }

  resetSessionReader(_agentId: string, _sessionId: string): void {
    // Additive reader: daemon boot changes and reconnects never wipe unsaved turns.
  }

  addHistoryTurn(
    agentId: string,
    sessionId: string,
    turn: TurnTableHistoryTurn,
    options?: { evict?: boolean },
  ): boolean {
    const reader = this.readers.get(sessionKey(agentId, sessionId));
    return reader ? reader.addHistoryTurn(turn, options) : false;
  }

  setTurnWindowLimit(agentId: string, sessionId: string, limit: number): void {
    this.readers.get(sessionKey(agentId, sessionId))?.setTurnWindowLimit(limit);
  }

  setProtectedTurnIds(
    agentId: string,
    sessionId: string,
    ids: ReadonlySet<string> | null,
    ownerId?: string,
  ): void {
    this.readers.get(sessionKey(agentId, sessionId))?.setProtectedTurnIds(ids, ownerId);
  }

  evictSavedTurns(
    agentId: string,
    sessionId: string,
    limit?: number,
    protectedTurnIds?: ReadonlySet<string>,
  ): string[] {
    const reader = this.readers.get(sessionKey(agentId, sessionId));
    return reader ? reader.evictSavedTurns(limit, protectedTurnIds) : [];
  }

  hasOutstandingWalGap(agentId: string, sessionId: string): boolean {
    return this.readers.get(sessionKey(agentId, sessionId))?.hasOutstandingWalGap() ?? false;
  }

  omittedTurnIds(agentId: string, sessionId: string): ReadonlySet<string> | undefined {
    const key = sessionKey(agentId, sessionId);
    const omitted = this.omittedTurns.get(key);
    const partial = this.readers.get(key)?.turnTable.snapshotGapIds();
    return partial?.length ? new Set([...(omitted ?? []), ...partial]) : omitted;
  }

  reconcilePendingWal(
    agentId: string,
    sessionId: string,
    knownHistoryTurnIds: ReadonlySet<string>,
    options?: { complete?: boolean; minHistoryStep?: number | null },
  ): { applied: number; dropped: number; overflowedTurnIds: string[]; needsWalReplay: boolean } {
    const reader = this.readers.get(sessionKey(agentId, sessionId));
    if (!reader) return { applied: 0, dropped: 0, overflowedTurnIds: [], needsWalReplay: false };
    const out = reader.reconcilePendingWal(knownHistoryTurnIds, options);
    if (out.applied > 0) this.notifySession(agentId, sessionId);
    return out;
  }

  removeTurnOnRewind(agentId: string, sessionId: string, turnId: string): boolean {
    const reader = this.readers.get(sessionKey(agentId, sessionId));
    return reader ? reader.removeTurnOnRewind(turnId) : false;
  }

  hasTableTurn(agentId: string, sessionId: string, turnId: string): boolean {
    const reader = this.readers.get(sessionKey(agentId, sessionId));
    return reader ? reader.hasTableTurn(turnId) : false;
  }

  /** A chat opened later must not take a turn for running that ended since the snapshot. */
  private noteSnapshotTurnEnd(frame: BridgeFrame): void {
    if (!this.latestSnapshotOpenTurns.length) return;
    const piece = normalizeBridgeFrame(frame);
    if (!piece?.explicitTurnId || (piece.pieceKind !== "turn_end" && piece.pieceKind !== "turn_recorded")) return;
    this.latestSnapshotOpenTurns = this.latestSnapshotOpenTurns.map((entry) =>
      entry.turnId === piece.explicitTurnId && !entry.ended ? { ...entry, ended: true } : entry);
  }

  /** Confirm PACT history for this session and apply all buffered snapshot openTurns (running + ended unconfirmed). */
  confirmPactSessionAndApplySnapshot(agentId: string, sessionId: string): number {
    const key = sessionKey(agentId, sessionId);
    this.pactConfirmedSessions.add(key);
    const reader = this.readers.get(key);
    if (!reader) return 0;
    const matching = this.latestSnapshotOpenTurns.filter((entry) =>
      snapshotEntryMatchesSession(entry, agentId, sessionId),
    );
    if (matching.length === 0) return 0;
    return reader.ingestReplay(matching, "snapshot");
  }

  liveRowsForOpenSession(
    agentId: string,
    sessionId: string,
    names?: { author?: string; me?: string },
  ): NexusConversationRow[] {
    const reader = this.readers.get(sessionKey(agentId, sessionId));
    return reader ? reader.rows(names) : [];
  }

  activeTurnId(agentId: string | null | undefined, sessionId: string | null | undefined): string | null {
    if (!agentId || !sessionId) return null;
    return this.readers.get(sessionKey(agentId, sessionId))?.activeTurnId() ?? null;
  }

  isTurnActive(agentId: string | null | undefined, sessionId: string | null | undefined): boolean {
    if (!agentId || !sessionId) return false;
    return this.readers.get(sessionKey(agentId, sessionId))?.isTurnActive() ?? false;
  }

  notifySessionExternal(agentId: string, sessionId: string): void {
    this.notifySession(agentId, sessionId);
  }

  bufferedLiveCount(): number {
    let total = 0;
    for (const frames of this.bufferedLiveBySession.values()) total += frames.length;
    return total;
  }

  openReaderCount(): number {
    return this.readers.size;
  }

  pruneStaleLiveTurns(
    agentId: string,
    sessionId: string,
    watermark: SavedTurnsWatermark,
  ): number {
    const reader = this.readers.get(sessionKey(agentId, sessionId));
    return reader ? reader.pruneStaleLiveTurns(watermark) : 0;
  }

  pruneFinishedSteps(
    agentId: string,
    sessionId: string,
    savedRows: readonly NexusConversationRow[],
  ): number {
    const reader = this.readers.get(sessionKey(agentId, sessionId));
    return reader ? reader.pruneFinishedSteps(savedRows) : 0;
  }

  openSessionStepCount(agentId: string, sessionId: string): number {
    return this.readers.get(sessionKey(agentId, sessionId))?.stepCount() ?? 0;
  }

  readerFor(agentId: string, sessionId: string): BridgeChatReader {
    const key = sessionKey(agentId, sessionId);
    let reader = this.readers.get(key);
    if (!reader) {
      reader = new BridgeChatReader(agentId, sessionId);
      if (this.bufferedReplay.length) {
        reader.ingestReplay(this.bufferedReplay, "snapshot");
      }
      const pending = this.bufferedLiveBySession.get(sessionId);
      if (pending?.length) {
        for (const frame of pending) reader.ingest(frame);
        this.bufferedLiveBySession.delete(sessionId);
      }
      this.readers.set(key, reader);
    }
    return reader;
  }

  setHeadedAgentEnabled(agentId: string, enabled: boolean, storage?: Storage | null): void {
    setBridgeHeadedChatEnabled(agentId, enabled, storage);
    if (enabled) {
      this.start();
    } else if (!anyBridgeChatEnabled(storage)) {
      this.stop();
    }
    let matched = false;
    for (const reader of this.readers.values()) {
      if (reader.agentId === agentId) {
        matched = true;
        this.notifySession(reader.agentId, reader.sessionId);
      }
    }
    if (!matched) {
      this.notifyAll();
    }
  }

  rowsForSession(
    agentId: string,
    sessionId: string,
    mode: "headless" | "headed" | undefined,
    storage?: Storage | null,
    names?: { author?: string; me?: string },
  ): NexusConversationRow[] | null {
    if (!agentId || !mode) return null;
    const optedIn =
      mode === "headless"
        ? isBridgeChatEnabled(agentId, storage)
        : isBridgeHeadedChatEnabled(agentId, storage);
    if (!optedIn) return null;
    this.start();
    if (!this.available) return null;
    const rows = this.readerFor(agentId, sessionId).rows(names);
    return rows.length > 0 ? rows : null;
  }

  rowsForHeadlessSession(
    agentId: string,
    sessionId: string,
    isHeadless: boolean,
    storage?: Storage | null,
    names?: { author?: string; me?: string },
  ): NexusConversationRow[] | null {
    return this.rowsForSession(agentId, sessionId, isHeadless ? "headless" : undefined, storage, names);
  }
}
