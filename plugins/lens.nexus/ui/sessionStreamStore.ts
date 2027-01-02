import {
  parseTerminalCommandReceipt,
  type NexusTerminalCommandReceipt,
} from "./sessionModelState";
import type { NexusSlashCommandPayload } from "./components/SlashCommandMarker";
import type { RecordingEvidence } from "./recordingEvidence";
import {
  deliveryStatusClientIds,
  deliveryStatusStage,
  extractNormalizedOrderKey,
  isNexusDeliveryConfirmed,
  isNexusDeliveryQueuedInHarness,
  nexusConfirmationTier,
} from "./deliveryStatus";
import {
  orderEvidenceRowIds,
  orderStreamRowsMap,
} from "./conversationOrder";
import { emitChatStreamLog } from "./chatStreamLog";
import { withoutKeys } from "./keyText";
import { helperIdOf } from "./bridgeTurnTable";

export { helperIdOf };

export type NexusStreamTool = {
  id: string;
  name: string;
  status: string;
  args: string;
  result: string;
  summary?: string;
  detailsOmitted?: boolean;
  /** Nexus had taken what this step sent, kept when its result was left out. */
  accepted?: boolean;
};

export type NexusCompactionTrigger = "auto" | "manual";

/**
 * Quiet fail-closed settlement ceiling when a harness starts compaction but
 * never delivers an ending or cleared signal. Clears live compacting
 * chrome without fabricating a "Context compacted" confirmation.
 */
export const COMPACTION_STALE_TIMEOUT_MS = 180_000;

/** Ended compaction keys remembered per lane. */
const ENDED_COMPACTION_MEMORY = 32;
/** Lanes whose ended keys are remembered, least recently ended first out. */
const ENDED_COMPACTION_LANES = 128;

let compactionEpochCounter = 0;

/** Strictly monotonic local counter ordering compaction starts against runtime invalidation transitions. */
export function nextCompactionEpoch(): number {
  compactionEpochCounter += 1;
  return compactionEpochCounter;
}

export type NexusCompactionEpisode = Readonly<{
  summary?: string;
  operationId: string;
  phase: "started" | "ended";
  source?: string | null;
  trigger?: NexusCompactionTrigger | null;
  vendorVersion?: string | null;
  /** Optional producer request witness correlating a manual compaction to a specific `/compact` send. */
  clientMessageId?: string | null;
  startedAt?: number | null;
  endedAt?: number | null;
  durationMs?: number | null;
  preTokens?: number | null;
  postTokens?: number | null;
  /** Local wall-clock ms when Lens observed verified completion (gates confirmation window across remounts). */
  observedAtMs?: number | null;
  /** Monotonic local epoch assigned when Lens accepted this live start; invalidated by later runtime/source outages. */
  startedEpoch?: number;
}>;

export type NexusLaneCompactionState = Readonly<{
  active: NexusCompactionEpisode | null;
  lastCompleted: NexusCompactionEpisode | null;
}>;

export type NexusCompactionKey = Pick<
  NexusCompactionEpisode,
  "operationId" | "source"
>;

export type NexusCompactionObservation =
  | { kind: "started"; episode: NexusCompactionEpisode; revision: number; receiveSequence?: number }
  | { kind: "ended"; episode: NexusCompactionKey }
  | { kind: "cleared"; episode: NexusCompactionKey; detail: string };

export function sameCompactionKey(key: NexusCompactionKey, episode: NexusCompactionKey | null | undefined): boolean {
  return episode != null && key.operationId === episode.operationId &&
    (key.source ?? "") === (episode.source ?? "");
}

const INBOX_INPUT_ROLES = new Set(["operator", "user", "human"]);

function isInboxCandidateRow(row: NexusStreamRow | undefined): boolean {
  return Boolean(
    row &&
      INBOX_INPUT_ROLES.has(row.role.toLowerCase()) &&
      !row.tool &&
      !row.evidence &&
      row.channel !== "reasoning" &&
      row.channel !== "compaction" &&
      row.channel !== "command" &&
      row.text.includes("<nexus"),
  );
}

function isTimelineCandidateRow(row: NexusStreamRow | undefined): boolean {
  return Boolean(
    row &&
      (INBOX_INPUT_ROLES.has(row.role.toLowerCase()) ||
        row.tool ||
        row.channel === "compaction"),
  );
}

export const EMPTY_COMPACTION_STATE: NexusLaneCompactionState = {
  active: null,
  lastCompleted: null,
};

export type NexusToolContinuationBound = {
  id: string;
  sourceSeq?: string | number | null;
  when: number;
};

export type NexusToolContinuationRecord = {
  id: string;
  args: string;
  argsMode: "none" | "append" | "replace";
  result: string;
  resultMode: "none" | "append" | "replace";
  status: NexusStreamTool["status"];
  name: string;
  when: number;
  streamEventId?: string | number | null;
  sourceSeq?: string | number | null;
  settled?: boolean;
  recordingGap?: unknown;
  toolId?: string;
  compactedFrom?: NexusToolContinuationBound;
  compactedIds?: readonly string[];
  compactedIdsOverflow?: boolean;
  argsIncomplete?: boolean;
  resultIncomplete?: boolean;
};

export type NexusToolOriginBase = {
  id: string;
  name: string;
  args: string;
  result: string;
  status: NexusStreamTool["status"];
  when: number;
  streamEventId?: string | number | null;
  sourceSeq?: string | number | null;
  settled?: boolean;
  recordingGap?: unknown;
  toolId?: string;
  compactedThrough?: NexusToolContinuationBound;
  compactedIds?: readonly string[];
  compactedIdsOverflow?: boolean;
  argsCompacted?: boolean;
  resultCompacted?: boolean;
  argsReplaced?: boolean;
  resultReplaced?: boolean;
  argsIncomplete?: boolean;
  resultIncomplete?: boolean;
};

export type NexusStreamRow = {
  evidence?: RecordingEvidence;
  /** Explicit origin marker for the row (e.g. `"pact"` from gateway_recording.py). */
  source?: "pact" | "live" | "cache" | "channel" | "dm" | "peek";
  id?: string | null;
  /** Validated native aux on a saved row, never live receipt authority. */
  recordingGap?: unknown;
  /** Stable source occurrence identity; native messageId is provenance only. */
  occurrenceId?: string | null;
  messageId?: string | null;
  /** Other ids of the same item, as other sources call it. */
  aliases?: readonly string[];
  /** Native upstream turn identity (e.g. Codex turnId) when recorded on the row. */
  turnId?: string | null;
  /** Monotonic Nexus core step/helper fields passed through verbatim from Nexus. */
  stepNumber?: number | null;
  stepId?: string | null;
  helperId?: string | null;
  parentTurnId?: string | null;
  streamEventId?: string | number | null;
  role: string;
  channel?: "reasoning" | "compaction" | "command" | null;
  compaction?: NexusCompactionEpisode | null;
  slashCommand?: NexusSlashCommandPayload | null;
  from?: string | null;
  when: number;
  text: string;
  tool?: NexusStreamTool | null;
  toolArgsMode?: "none" | "append" | "replace";
  toolResultMode?: "none" | "append" | "replace";
  mergedContinuationIds?: readonly string[];
  originBase?: NexusToolOriginBase;
  continuationRecords?: readonly NexusToolContinuationRecord[];
  previewIncomplete?: boolean;
  sourceSeq?: string | number | null;
  /** Affirmative settlement attested by ObserveReader.tail() for already-ended messages. */
  settled?: boolean;
  /** Authoritative turn-end marker attested by ObserveReader on RUN_FINISHED. */
  turnEnded?: boolean;
  /** The line that says why the turn failed. It is no answer. */
  turnFailed?: boolean;
  /** Structured Claude/harness flag marking a synthetic API/transport error message. */
  isApiErrorMessage?: boolean;
  /** Structured Claude/harness marks proving a row originated outside the operator. */
  turnOrigin?: string | null;
  isMeta?: boolean;
  wakeupSource?: string | null;
};

/** The other ids a row or a record names for its item. */
export const aliasesOf = (value: { aliases?: unknown } | null | undefined): readonly string[] =>
  Array.isArray(value?.aliases) ? value.aliases.flatMap((id) => typeof id === "string" && id.trim() ? [id.trim()] : []) : [];

/** The agent-hook document a saved Gateway record carries, if it is one. */
export function savedHookDocument(
  row: NexusStreamRow,
): { kind: string; data: Record<string, unknown> } | null {
  const entry = row.evidence?.entry;
  if (!entry || entry.record.schema !== "nexus.recording.hook.v1") return null;
  const payload = entry.record.payload as { event?: unknown } | undefined;
  const event = (payload?.event ?? entry.hook) as { document?: unknown } | undefined;
  const document = event?.document as { kind?: unknown; data?: unknown } | undefined;
  if (!document || typeof document.kind !== "string" || !document.data
      || typeof document.data !== "object" || Array.isArray(document.data)) return null;
  return { kind: document.kind, data: document.data as Record<string, unknown> };
}

/**
 * Shared live-frame helper check: returns true when a live bridge frame (outer, inner, or
 * payload) carries a non-empty `helperId`.
 */
export function isHelperLiveFrame(
  frame: unknown,
  inner?: unknown,
  payload?: unknown,
): boolean {
  return Boolean(helperIdOf(frame) || helperIdOf(inner) || helperIdOf(payload));
}

/**
 * Shared main-chat helper-row rule: returns true when a saved/live row, its evidence entry,
 * or its embedded hook/evidence/processing payload carries a non-empty `helperId`.
 */
export function isHelperStreamRow(row: NexusStreamRow): boolean {
  if (helperIdOf(row)) return true;
  const entry = row.evidence?.entry as Record<string, unknown> | undefined;
  if (helperIdOf(entry)) return true;
  const doc = savedHookDocument(row);
  if (doc && helperIdOf(doc.data)) return true;
  const payload =
    entry?.record && typeof entry.record === "object"
      ? ((entry.record as { payload?: unknown }).payload as Record<string, unknown> | undefined)
      : undefined;
  if (payload?.type === "occurrence") {
    const ev = (payload.envelope as { event?: { data?: unknown } } | undefined)?.event;
    if (helperIdOf(ev) || helperIdOf(ev?.data)) return true;
  }
  const handoff = (payload?.handoff ?? entry?.processing) as
    | { prepared?: { resolution?: { document?: { data?: unknown } } } }
    | undefined;
  if (helperIdOf(handoff?.prepared?.resolution?.document?.data)) return true;
  return false;
}

export function operatorInput(row: NexusStreamRow): { clientMessageId?: string | null; text: string } | null {
  if (isHelperStreamRow(row)) return null;
  if (row.evidence) {
    const document = savedHookDocument(row);
    if (document?.kind === "user_input" && typeof document.data.text === "string") {
      const clientMessageId = document.data.clientMessageId;
      return { text: document.data.text, clientMessageId: typeof clientMessageId === "string" ? clientMessageId : null };
    }
    const entry = row.evidence.entry;
    if (entry?.record.schema === "nexus.recording.evidence.v1") {
      const payload = entry.record.payload as {
        type?: unknown;
        envelope?: { event?: { type?: unknown; sessionId?: unknown; kind?: unknown; data?: unknown } };
      } | undefined;
      const ev = payload?.type === "occurrence" ? payload.envelope?.event : undefined;
      if (
        ev?.type === "agent.update" &&
        ev.sessionId === row.evidence.binding.sessionId &&
        ev.kind === "user_input" &&
        ev.data && typeof ev.data === "object" && !Array.isArray(ev.data)
      ) {
        const data = ev.data as Record<string, unknown>;
        if (typeof data.text === "string") {
          const clientMessageId = data.clientMessageId;
          return { text: data.text, clientMessageId: typeof clientMessageId === "string" ? clientMessageId : null };
        }
      }
    } else if (entry?.record.schema === "nexus.recording.processing.v1") {
      const payload = entry.record.payload as { handoff?: unknown } | undefined;
      const handoff = (payload?.handoff ?? entry.processing) as {
        event?: unknown;
        binding?: { sessionId?: unknown };
        prepared?: { resolution?: { action?: unknown; document?: { kind?: unknown; data?: unknown } } };
      } | undefined;
      const doc =
        handoff?.event === "agent.output" &&
        handoff.binding?.sessionId === row.evidence.binding.sessionId &&
        handoff.prepared?.resolution?.action === "continue"
          ? handoff.prepared.resolution.document
          : undefined;
      if (doc?.kind === "user_input" && doc.data && typeof doc.data === "object" && !Array.isArray(doc.data)) {
        const data = doc.data as Record<string, unknown>;
        if (typeof data.text === "string") {
          const clientMessageId = data.clientMessageId;
          return { text: data.text, clientMessageId: typeof clientMessageId === "string" ? clientMessageId : null };
        }
      }
    }
    return null;
  }
  if (row.role !== "operator") return null;
  const id = typeof row.messageId === "string" ? row.messageId.trim() : "";
  const synthetic =
    !id ||
    id.startsWith("nexus-occurrence:v1:") ||
    id.startsWith("legacy:") ||
    id.startsWith("legacy-block:");
  return { text: row.text, clientMessageId: synthetic ? null : id };
}

export type NexusStreamCursor = {
  rowId: string;
  seq?: number | null;
};

export type NexusLiveSavedCeiling = Readonly<{
  rootId: string | null;
  revision: number | null;
}>;

export type NexusTranscriptPageMeta = {
  /** A strict forward delta continues the previously held page. */
  joinsPrevious?: boolean;
  /** Tail-first reset: replace disconnected earlier saved rows with the newest
   * contiguous page (older pages load on scroll-up via beforeCursor, without
   * inserting a gap divider above the newest page). */
  tailReset?: boolean;
  /** With `tailReset`: what was drawn came from this computer's cache, and proves nothing. */
  replacesCache?: boolean;
  /** True only when hydrating cached display rows from session_transcript_cached
   * so pre-reopen live rows can be causally ordered without deleting unrecorded
   * replies when fresh observe_tail proves newer saved history moved past them. */
  markLiveRowsParked?: boolean;
  /** Somebody reads further up, and did not ask for the newest rows. */
  keepsReader?: boolean;
  /** Live rows of a kept copy before which others have left. */
  liveHoles?: readonly string[];
  /** Raw observe-tail order, before canonical/live content reconciliation. */
  liveRowIds?: readonly string[];
  /** Local canonical membership, before merging a latest page with live rows. */
  canonicalRowIds?: readonly string[];
  /** Actual saved content, not the latest page after live-tail overlay. */
  canonicalContent?: readonly NexusStreamRow[];
  /** Raw Gateway-authenticated segment cut preceding THIS incoming page's
   * first saved row (never overwritten by an inherited viewport edge). */
  pageCut?: {
    firstRowId: string;
    beforeCursor: NexusStreamCursor | null;
    hasBefore: boolean;
  } | null;
  /** Additional persisted authentic Gateway segment cuts (e.g. phone cache restore). */
  pageCuts?: ReadonlyArray<{
    firstRowId: string;
    beforeCursor: NexusStreamCursor;
    hasBefore: boolean;
  }>;
  /** True when beforeCursor was moved to the oldest kept row after front-trimming
   * Gateway evidence without an intermediate page cut; triggers rebase on Load Earlier. */
  beforeCursorSynthetic?: boolean;
  hasBefore: boolean;
  hasAfter?: boolean;
  beforeCursor: NexusStreamCursor | null;
  afterCursor?: NexusStreamCursor | null;
  headRootId?: string | null;
  headRevision?: number | null;
};

export type NexusQueueState =
  | "saving"
  | "queued"
  | "claimed"
  | "started"
  | "completed"
  | "failed"
  | "cancelled";

export type NexusRedirectMode = "native_steer" | "interrupt_and_send" | "none";

export type NexusQueueCommand = {
  nativeQueued?: boolean;
  deliveryEvidence?:
    "ack_pending_uncertain" | "terminal_uncertain" | "reconciling";
  commandId: string;
  clientMessageId?: string | null;
  sessionId?: string | null;
  text: string;
  state: NexusQueueState;
  mode?: string;
  createdAt: number;
  revision?: number;
  sequence?: number;
  error?: string | null;
  errorCode?: number;
  /** structured terminal reason from Gateway error_json.reason (e.g. "interrupted"). */
  errorReason?: string;
  correlationOwned?: boolean;
  /** Local inspection key only; never a durable command or wire correlation. */
  localProjectionId?: string;
};

export type NexusQueueDismissal = {
  commandId: string;
  clientMessageId?: string;
  /**
   * What the row showed when it was dismissed: `unconfirmed` (it showed
   * Unconfirmed) or `other`. Kept for diagnostics only: a dismissal is
   * final whatever evidence arrives later. Absent on a selector sent for
   * lookup.
   */
  evidence?: "unconfirmed" | "other";
};

type QueueDismissalMarker = {
  clientMessageId: string | null;
  persisted: boolean;
  evidence?: "unconfirmed" | "other";
};

export type NexusTurnObservation = {
  sessionId: string;
  state: "verifiedIdle" | "nativeOpen" | "unknown" | "unavailable";
  owner?: string;
  revision?: number;
  steerCapability: NexusRedirectMode;
};

/** A turn that failed. `goesOn`: no other has started since. Until then "open" is late news of this one. */
export type NexusTurnFailure = Readonly<{ reason: string; ts: number; goesOn?: true }>;

export function normalizeTurnObservation(
  value: unknown,
  sessionId: string | null,
): NexusTurnObservation | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const wire = value as Record<string, unknown>;
  if (
    !sessionId ||
    wire.sessionId !== sessionId ||
    typeof wire.state !== "string" ||
    !["verifiedIdle", "nativeOpen", "unknown", "unavailable"].includes(
      wire.state,
    ) ||
    typeof wire.steerCapability !== "string" ||
    !["native_steer", "interrupt_and_send", "none"].includes(
      wire.steerCapability,
    )
  )
    return;
  const stamped =
    typeof wire.owner === "string" &&
    wire.owner.trim().length > 0 &&
    typeof wire.revision === "number" &&
    Number.isSafeInteger(wire.revision) &&
    wire.revision >= 0;
  if (
    !stamped &&
    (wire.owner != null ||
      wire.revision != null ||
      wire.state === "verifiedIdle" ||
      wire.state === "nativeOpen")
  )
    return;
  return {
    sessionId,
    state: wire.state as NexusTurnObservation["state"],
    ...(stamped
      ? { owner: wire.owner as string, revision: wire.revision as number }
      : {}),
    steerCapability: wire.steerCapability as NexusRedirectMode,
  };
}

export type NexusNativeQueueItemOrigin = "operator" | "bus" | "terminal";

export type NexusNativeQueueSendNowTrigger = "manual" | "auto_threshold";

export type NexusNativeQueueTrayItem = Readonly<{
  index: number;
  preview: string;
  truncated: boolean;
  sendNow: boolean;
  origin: NexusNativeQueueItemOrigin;
  messageCount: number;
  messageIds?: readonly string[];
  commandId?: string;
  clientMessageId?: string;
}>;

export type NexusNativeQueueOverflowItem = Readonly<{
  index: number;
  origin: NexusNativeQueueItemOrigin;
  id: string;
  from?: string;
  preview: string;
  createdAt: number;
  clientMessageId?: string;
}>;

export type NexusNativeQueueSendNowEvent = Readonly<{
  seq: number;
  trigger: NexusNativeQueueSendNowTrigger;
  trayCount: number;
  messageCount: number;
  triggeredAt: number;
}>;

export type NexusNativeQueueState = Readonly<{
  sessionId: string;
  owner?: string;
  revision: number;
  /** An observed tray departure removes a waiting row, never proves delivery. */
  departedCommands?: ReadonlySet<string>;
  trayObservable: boolean;
  trayCount: number;
  trayMessageCount: number;
  trayCapacity: number;
  autoSendNowThreshold: number;
  sendNowAvailable: boolean;
  sending: boolean;
  tray: readonly NexusNativeQueueTrayItem[];
  overflowCount: number;
  overflow: readonly NexusNativeQueueOverflowItem[];
  lastSendNow?: NexusNativeQueueSendNowEvent;
}>;

function isNativeQueueOrigin(value: unknown): value is NexusNativeQueueItemOrigin {
  return value === "operator" || value === "bus" || value === "terminal";
}

function isNonNegSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function normalizeNativeQueueSendNowEvent(
  value: unknown,
): NexusNativeQueueSendNowEvent | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const wire = value as Record<string, unknown>;
  if (
    !isNonNegSafeInt(wire.seq) ||
    wire.seq < 1 ||
    (wire.trigger !== "manual" && wire.trigger !== "auto_threshold")
  ) {
    return undefined;
  }
  return {
    seq: wire.seq,
    trigger: wire.trigger,
    trayCount: isNonNegSafeInt(wire.trayCount) ? wire.trayCount : 0,
    messageCount: isNonNegSafeInt(wire.messageCount) ? wire.messageCount : 0,
    triggeredAt: isNonNegSafeInt(wire.triggeredAt) ? wire.triggeredAt : 0,
  };
}

export function normalizeNativeQueueState(
  value: unknown,
  sessionId: string | null,
): NexusNativeQueueState | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const wire = value as Record<string, unknown>;
  const resolvedSessionId =
    typeof wire.sessionId === "string" && wire.sessionId.trim()
      ? wire.sessionId
      : null;
  if (!resolvedSessionId || (sessionId && resolvedSessionId !== sessionId)) {
    return undefined;
  }
  if (!isNonNegSafeInt(wire.revision)) return undefined;
  const owner =
    typeof wire.owner === "string" && wire.owner.trim()
      ? wire.owner
      : undefined;
  const rawTray = Array.isArray(wire.tray) ? wire.tray : [];
  const tray: NexusNativeQueueTrayItem[] = [];
  for (let i = 0; i < Math.min(rawTray.length, 64); i += 1) {
    const item = rawTray[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const preview = typeof rec.preview === "string" ? rec.preview : "";
    const messageIds = Array.isArray(rec.messageIds)
      ? rec.messageIds.filter((id): id is string => typeof id === "string" && id.length > 0)
      : undefined;
    tray.push({
      index: isNonNegSafeInt(rec.index) ? rec.index : i,
      preview,
      truncated: rec.truncated === true,
      sendNow: rec.sendNow === true,
      origin: isNativeQueueOrigin(rec.origin) ? rec.origin : "terminal",
      messageCount:
        isNonNegSafeInt(rec.messageCount) && rec.messageCount >= 1
          ? rec.messageCount
          : 1,
      ...(messageIds && messageIds.length > 0 ? { messageIds } : {}),
      ...(typeof rec.commandId === "string" && rec.commandId.trim()
        ? { commandId: rec.commandId }
        : {}),
      ...(typeof rec.clientMessageId === "string" && rec.clientMessageId.trim()
        ? { clientMessageId: rec.clientMessageId }
        : {}),
    });
  }
  const rawOverflow = Array.isArray(wire.overflow) ? wire.overflow : [];
  const overflow: NexusNativeQueueOverflowItem[] = [];
  for (let i = 0; i < Math.min(rawOverflow.length, 128); i += 1) {
    const item = rawOverflow[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.id !== "string" || !rec.id.trim()) continue;
    overflow.push({
      index: isNonNegSafeInt(rec.index) ? rec.index : i,
      origin: isNativeQueueOrigin(rec.origin) ? rec.origin : "bus",
      id: rec.id,
      ...(typeof rec.from === "string" && rec.from.trim()
        ? { from: rec.from }
        : {}),
      preview: typeof rec.preview === "string" ? rec.preview : "",
      createdAt: isNonNegSafeInt(rec.createdAt) ? rec.createdAt : 0,
      ...(typeof rec.clientMessageId === "string" && rec.clientMessageId.trim()
        ? { clientMessageId: rec.clientMessageId }
        : {}),
    });
  }
  const lastSendNow = normalizeNativeQueueSendNowEvent(wire.lastSendNow);
  const trayCount = isNonNegSafeInt(wire.trayCount) ? wire.trayCount : tray.length;
  const computedTrayMsgCount = tray.reduce((sum, item) => sum + item.messageCount, 0);
  const trayMessageCount = isNonNegSafeInt(wire.trayMessageCount)
    ? wire.trayMessageCount
    : computedTrayMsgCount;
  const overflowCount = isNonNegSafeInt(wire.overflowCount)
    ? wire.overflowCount
    : overflow.length;
  return {
    sessionId: resolvedSessionId,
    ...(owner ? { owner } : {}),
    revision: wire.revision,
    trayObservable: wire.trayObservable === true,
    trayCount,
    trayMessageCount,
    trayCapacity: isNonNegSafeInt(wire.trayCapacity) ? wire.trayCapacity : 16,
    autoSendNowThreshold: isNonNegSafeInt(wire.autoSendNowThreshold)
      ? wire.autoSendNowThreshold
      : 10,
    sendNowAvailable: wire.sendNowAvailable === true,
    sending: wire.sending === true,
    tray,
    overflowCount,
    overflow,
    ...(lastSendNow ? { lastSendNow } : {}),
  };
}

function sameNativeQueueState(
  a: NexusNativeQueueState | null | undefined,
  b: NexusNativeQueueState | null | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (
    a.sessionId !== b.sessionId ||
    a.owner !== b.owner ||
    a.revision !== b.revision ||
    a.trayObservable !== b.trayObservable ||
    a.trayCount !== b.trayCount ||
    a.trayMessageCount !== b.trayMessageCount ||
    a.trayCapacity !== b.trayCapacity ||
    a.autoSendNowThreshold !== b.autoSendNowThreshold ||
    a.sendNowAvailable !== b.sendNowAvailable ||
    a.sending !== b.sending ||
    a.overflowCount !== b.overflowCount ||
    a.tray.length !== b.tray.length ||
    a.overflow.length !== b.overflow.length ||
    a.lastSendNow?.seq !== b.lastSendNow?.seq ||
    a.lastSendNow?.trigger !== b.lastSendNow?.trigger ||
    a.lastSendNow?.triggeredAt !== b.lastSendNow?.triggeredAt
  ) {
    return false;
  }
  for (let i = 0; i < a.tray.length; i += 1) {
    const x = a.tray[i]!;
    const y = b.tray[i]!;
    if (
      x.index !== y.index ||
      x.preview !== y.preview ||
      x.truncated !== y.truncated ||
      x.sendNow !== y.sendNow ||
      x.origin !== y.origin ||
      x.messageCount !== y.messageCount ||
      x.commandId !== y.commandId ||
      x.clientMessageId !== y.clientMessageId ||
      (x.messageIds?.length ?? 0) !== (y.messageIds?.length ?? 0)
    ) {
      return false;
    }
    if (x.messageIds && y.messageIds) {
      for (let j = 0; j < x.messageIds.length; j += 1) {
        if (x.messageIds[j] !== y.messageIds[j]) return false;
      }
    }
  }
  for (let i = 0; i < a.overflow.length; i += 1) {
    const x = a.overflow[i]!;
    const y = b.overflow[i]!;
    if (
      x.index !== y.index ||
      x.origin !== y.origin ||
      x.id !== y.id ||
      x.from !== y.from ||
      x.preview !== y.preview ||
      x.createdAt !== y.createdAt ||
      x.clientMessageId !== y.clientMessageId
    ) {
      return false;
    }
  }
  return true;
}

function withTrayDepartures(
  previous: NexusNativeQueueState | null,
  next: NexusNativeQueueState | null,
): NexusNativeQueueState | null {
  if (!previous?.owner || !next || previous === next || previous.owner !== next.owner ||
      previous.sessionId !== next.sessionId) return next;
  const departed = new Set(previous.departedCommands);
  // Only a newer, complete observation can retire a previously identified row.
  if (previous.trayObservable && next.trayObservable && !next.sending && next.revision > previous.revision &&
      next.trayCount === next.tray.length && next.overflowCount === next.overflow.length &&
      next.trayMessageCount === next.tray.reduce((n, row) => n + row.messageCount, 0) &&
      next.tray.every(row => row.origin === "bus" || row.commandId)) {
    for (const row of previous.tray) {
      if (row.origin !== "operator" || !row.commandId || !row.clientMessageId) continue;
      if (next.tray.some(item => item.commandId === row.commandId || item.clientMessageId === row.clientMessageId) ||
          next.overflow.some(item => item.id === row.commandId || item.clientMessageId === row.clientMessageId)) continue;
      departed.add(row.commandId);
      if (departed.size > SESSION_QUEUE_COMMAND_LIMIT) departed.delete(departed.values().next().value!);
    }
  }
  return departed.size ? { ...next, departedCommands: departed } : next;
}

function acceptNativeQueueUpdate(
  current: NexusNativeQueueState | null,
  incoming: NexusNativeQueueState | undefined,
  observationOwner: string | undefined,
  allowSameRevision: boolean,
): NexusNativeQueueState | null {
  if (!incoming) return current;
  if (observationOwner && incoming.owner && incoming.owner !== observationOwner) {
    return current;
  }
  if (!current || current.sessionId !== incoming.sessionId) {
    return incoming;
  }
  if (current.owner && !incoming.owner) {
    return current;
  }
  if (current.owner && incoming.owner && current.owner === incoming.owner) {
    if (incoming.revision < current.revision) return current;
    if (!allowSameRevision && incoming.revision === current.revision) return current;
    if (
      incoming.revision === current.revision &&
      current.sending &&
      !incoming.sending &&
      incoming.trayCount > 0 &&
      current.lastSendNow &&
      incoming.lastSendNow &&
      current.lastSendNow.seq === incoming.lastSendNow.seq
    ) {
      const preserved: NexusNativeQueueState = {
        ...incoming,
        sending: true,
        sendNowAvailable: false,
      };
      return sameNativeQueueState(current, preserved) ? current : preserved;
    }
  }
  return sameNativeQueueState(current, incoming) ? current : incoming;
}

export type NexusDeliveryStatusEvent = {
  traceId?: string;
  kind?:
    | "input_seen"
    | "transcript_seen"
    | "proxy_error"
    | "rate_limit_wait"
    | "hook_seen"
    | "turn_error"
    | "pact_recorded"
    | "delivery_status"
    | "runtime_restarted";
  /** Normalized stage (single contract across headed and headless adapters). */
  stage?:
    | "queued"
    | "queued_in_tui"
    | "in_request"
    | "answered"
    | "recorded"
    | "accepted"
    | "accepted_by_harness"
    | "in_context"
    | "failed"
    | "deferred";
  exchangeId?: string;
  attempt?: number;
  turnId?: string;
  stepNumber?: number;
  stepId?: string;
  stopReason?: string;
  /** Display/measurement timestamps (never used for matching or ordering). */
  sentAtMs?: number;
  seenByProxyAtMs?: number;
  answerBegunAtMs?: number;
  answerEndedAtMs?: number;
  recordedAtMs?: number;
  tier?: "proxy" | "transcript" | "hook" | "pact" | "acp";
  state?: "sent" | "in_context" | "failed" | "queued_in_tui" | "deferred" | "waiting";
  transport?: string;
  harness?: string;
  confirmed?: boolean;
  confirmedBy?: "proxy" | "transcript" | "acp" | "hook" | "pty_region_count" | "pact" | string;
  proxyRouted?: boolean;
  locksEdit?: boolean;
  deliveredSeq?: number;
  /** ObserveReader generation fencing delivery-status sequence cursors. */
  deliveryEpoch?: string;
  tuiQueueCount?: number;
  batchSize?: number;
  cursor?: string;
  nativePosition?: {
    index?: number;
    tsMs?: number;
  };
  orderKey?: {
    source: "proxy" | "transcript";
    index?: number;
    tsMs?: number;
  };
  sessionId?: string;
  agentId?: string;
  clientMessageId?: string;
  /** Coalesced batch confirmation IDs (e.g. agy 3-into-1 turn drain). */
  clientMessageIds?: readonly string[];
  provider?: string;
  status?: number;
  errorKind?: string;
  /** The system's own name for a lost connection, such as `ENOTFOUND`. */
  errorCode?: string;
  localContention?: boolean;
  quotaExhausted?: boolean;
  resetAt?: string;
  retryAfterMs?: number;
  retryCount?: number;
  waitMs?: number;
  midStream?: boolean;
  retriesExhausted?: boolean;
  requeued?: boolean;
  queuedForProviderRecovery?: boolean;
  requeuedCommandId?: string;
  reason?: string;
  ts: number;
};

/** Visible post-acceptance turn failure from a mid-stream or exhausted provider error. */
export type NexusProviderTurnFailure = Readonly<{
  bridgePosition?: { bootId: string; liveSeq: number };
  reason: string;
  provider?: string;
  errorKind?: string;
  status?: number;
  midStream: boolean;
  retriesExhausted: boolean;
  requeued: boolean;
  requeuedCommandId?: string;
  clientMessageId?: string;
  clientMessageIds?: readonly string[];
  exchangeId?: string;
  deliveredSeq?: number;
  deliveryEpoch?: string;
  ts: number;
}>;

/** True only when a provider turn failure carries neither message IDs nor an exchange ID. */
function isUnkeyedProviderTurnFailure(
  failure: NexusProviderTurnFailure | null | undefined,
): boolean {
  return Boolean(
    failure &&
    !failure.bridgePosition &&
    !failure.clientMessageId &&
    !(failure.clientMessageIds && failure.clientMessageIds.length > 0) &&
    !failure.exchangeId,
  );
}

export type NexusSessionStreamMutation = {
  preview?: import("./liveTextPreview").PreviewFrame;
  sourceGeneration?: string;
  /** Installed by a captured local read, never trusted from an IPC flag. */
  correlationCurrent?: boolean;
  observation?: NexusTurnObservation;
  /** Local captured-read fence; never supplied by the wire. */
  observationReadCurrent?: boolean;
  session: string;
  laneKey?: string;
  gateway?: string;
  agentId?: string;
  runtimeSessionId?: string | null;
  node?: string;
  op:
    | "text_preview"
    | "upsert"
    | "append_text"
    | "append_tool_args"
    | "remove"
    | "settle"
    | "turn_active"
    /** Why a turn Nexus owns failed (`turnError`), or null once that no longer stands. No word of idle follows a
     * failure, only an "unknown", so the failure itself ends the turn. */
    | "turn_failure"
    | "lane_state"
    | "queue_snapshot"
    | "queue_transition"
    | "queue_inspection"
    | "queue_authority"
    | "stream_error"
    | "native_queue_state"
    | "native_queue_send_now"
    | "native_queue_revoked"
    | "input_ack"
    | "input_error"
    | "input_uncertain"
    | "command_receipt"
    | "compaction_state"
    | "delivery_status"
    | "transcript_updated"
    | "cursor_reset"
    | "session_model"
    | "agent_lifecycle";
  row?: NexusStreamRow;
  rowId?: string;
  delta?: string;
  latestSeq?: number;
  runtimeId?: string | null;
  catalog?: unknown;
  frame?: unknown;
  compaction?: NexusCompactionEpisode | (NexusCompactionKey & { phase: "cleared" }) | null;
  bridgePosition?: { bootId: string; liveSeq: number };
  delivery?: NexusDeliveryStatusEvent;
  /** False when the observer recovered an already-active operation from a snapshot. */
  compactionStartObserved?: boolean;
  /** Local stream ingress order, assigned before mutations are batched. */
  compactionReceiveSequence?: number;
  reason?: string | null;
  /** Refusal detail on a correlated compaction clear. */
  detail?: string;
  turnActive?: boolean;
  /** False for activity corrections that did not observe a live turn ending. */
  turnEndObserved?: boolean;
  /** True when Nexus explicitly proved the lane is idle (e.g. interrupt reason="idle" or
   * ACTIVE_TURN_REQUIRED refusal), overriding any stale pre-restart observation owner. */
  forceClearIdle?: boolean;
  /** This turn's own run finished; ends a turn whose owner says "unknown". */
  turnOver?: boolean;
  /** True when a live turn ended on RUN_ERROR rather than RUN_FINISHED. */
  turnFailed?: boolean;
  /** Optional error text carried by RUN_ERROR. */
  turnError?: string | null;
  /** With `turn_failure`: the owner of the turn has not yet said that it is over. */
  turnGoesOn?: boolean;
  /** False for non-live / warm-retained reads that must not advance activityRevision. */
  liveTurnObserved?: boolean;
  redirectMode?: NexusRedirectMode;
  commands?: readonly NexusQueueCommand[];
  command?: NexusQueueCommand;
  nativeQueue?: NexusNativeQueueState;
  bridgeTrayRead?: boolean;
  nativeQueueRevoked?: boolean;
  sendNowEvent?: NexusNativeQueueSendNowEvent;
  owner?: string;
  queueRevision?: number;
  queueSequence?: number;
  clientMessageId?: string | null;
  error?: string | Readonly<{ code: number; message: string }>;
  available?: boolean;
  /** `stream_error`: true while parked, false once Retry restarted observe. */
  active?: boolean;
  closeCode?: number | null;
  closeReason?: string | null;
  count?: number;
  phase?: NexusQueueErrPhase | string | null;
  seq?: number | null;
  sourceEventId?: string | null;
  sourceSeq?: string | number | null;
  commandKind?: string;
  commandId?: string;
  clientId?: string;
  sessionId?: string;
  state?: string;
  revision?: number;
  result?: unknown;
  callerId?: string | null;
  callerKind?: string | null;
  callerName?: string | null;
  callerSessionId?: string | null;
  callerAgentId?: string | null;
  callerPrincipalId?: string | null;
  /** Internal provenance: terminal came from a receipt (no `nativeQueued` field). */
  terminalReceiptOnly?: boolean;
  /** Internal provenance: receipt is a `harness.prompt` with `result.delivered === true`. */
  terminalReceiptProvesDelivered?: boolean;
  /** Store-internal raw received commands admitted by the terminalSnapshotCurrent fence. */
  interruptionEvidence?: readonly NexusQueueCommand[];
};

/** Gateway queue wire contract phases (Maintainer,
 * direct message): subscribe/hydrate failures are
 * socket-fatal and never reach this store; refresh/events failures arrive
 * as recoverable queue_authority outages. */
export type NexusQueueErrPhase = "subscribe" | "hydrate" | "refresh" | "events";

export type NexusStreamError = {
  closeCode: number | null;
  closeReason: string | null;
  count: number;
};

export type NexusQueueAuthority = {
  available: boolean;
  error: string | null;
  phase: NexusQueueErrPhase | null;
  restoredSeq: number | null;
};

const QUEUE_AUTHORITY_OK: NexusQueueAuthority = {
  available: true,
  error: null,
  phase: null,
  restoredSeq: null,
};

const QUEUE_ERR_PHASES: ReadonlySet<string> = new Set([
  "subscribe",
  "hydrate",
  "refresh",
  "events",
]);

export type NexusInputResult = {
  ok: boolean;
  error?: string;
  uncertain?: boolean;
};

type NativeSubmission = Pick<NexusQueueCommand, "commandId" | "text">;

export type NexusSessionStreamState = {
  observation?: NexusTurnObservation;
  /** A native revision fence, with the lane revision of any valid live idle proof. */
  nativeTurnEvidence?: { observation: NexusTurnObservation; liveIdleRevision: number };
  /** Set while the lane draws its saved history (its live stream is stuck behind it). */
  followingHistory?: boolean;
  /** Somebody reads further up in a view of this chat. All its views share these rows. */
  readFurtherUp?: boolean;
  /** A stretch between two shown rows could not be read. It is read again when a person asks. */
  gapFailed?: boolean;
  /** So many live messages wait for the way back to the end: the newest rows of this window made room for older ones. */
  waitingMessages?: number;
  runtimeSessionId: string | null;
  rows: ReadonlyMap<string, NexusStreamRow>;
  hasBefore: boolean;
  hasAfter: boolean;
  loadingBefore: boolean;
  beforeCursor: NexusStreamCursor | null;
  /** True when beforeCursor was advanced to the oldest kept row after front-trimming
   * Gateway evidence without an intermediate authentic page cut. */
  beforeCursorSynthetic?: boolean;
  afterCursor: NexusStreamCursor | null;
  pactRootId: string | null;
  pactRevision: number | null;
  turnActive: boolean;
  /** Lane revision at the latest live turn end, cleared when it loses authority. */
  turnEndRevision: number;
  /** The last turn failed, and none has started since. A late reader learns of it from the replayed turn. */
  turnFailure?: NexusTurnFailure | null;
  /** Visible failed-turn banner state from a mid-stream or retry-exhausted provider error. */
  providerTurnFailure?: NexusProviderTurnFailure | null;
  compaction: NexusLaneCompactionState;
  redirectMode: NexusRedirectMode;
  queueCommands: ReadonlyMap<string, NexusQueueCommand>;
  /** clientMessageIds proved interrupted by Stop via owned, current, accepted queue cancellations. */
  interruptedPrompts: ReadonlySet<string>;
  /** interrupted prompt IDs already auto-resent/resolved by exact positive acceptance. */
  resolvedInterruptedPrompts: ReadonlySet<string>;
  /** accepted replacement clientMessageId -> original interrupted prompt IDs (for single-row dedupe). */
  resolvedInterruptedReplacements: ReadonlyMap<string, readonly string[]>;
  /** in-flight/uncertain replacement clientMessageId -> original interrupted prompt IDs.
   * Kept separate from resolvedInterruptedPrompts so uncertain sends neither clear Not delivered
   * nor trigger duplicate fresh-ID replays. */
  pendingInterruptedResends: ReadonlyMap<string, readonly string[]>;
  /** Live TUI tray + Nexus FIFO overflow state in the earlier design. */
  nativeQueue: NexusNativeQueueState | null;
  /** Exact native input observed for retained queue commands, keyed by client message ID. */
  nativeSubmissions: ReadonlyMap<string, NativeSubmission>;
  queueRevision: number;
  queueSequence: number;
  queueAuthority: NexusQueueAuthority;
  /** Set while this lane's observe reader is parked on a repeating stream
   * error (same Gateway 1011 close on the same cursor); cleared by Retry. */
  streamError?: NexusStreamError | null;
  inputResults: ReadonlyMap<string, NexusInputResult>;
  commandReceipts: ReadonlyMap<string, NexusTerminalCommandReceipt>;
  deliveryEvents: ReadonlyMap<string, NexusDeliveryStatusEvent>;
  /** Monotonic per-lane DeliveryStatus cursor for bounded reconnect/reopen catch-up. */
  deliveryCursor?: string | null;
  lastDeliveredSeq?: number | null;
  deliveryEpoch?: string | null;
  /** Per-session applied runtime_restarted cursor identities, preserved across reader epochs. */
  appliedRestartCursors?: ReadonlySet<string>;
  seenSourceEvents: ReadonlySet<string>;
  rowRevisions: ReadonlyMap<string, number>;
  /** Exact rowRevision affirmatively settled by an accepted attested final
   * redraw (`upsert` with `row.settled === true` and a non-null `sourceSeq`)
   * or an affirmatively attested warm tail `seed`. Absence means settlement is
   * unknown (e.g. mid-stream snapshot, unqualified upsert, or unstamped settle). */
  settledRowRevisions: ReadonlyMap<string, number>;
  /** Causal saved-head ceilings for pre-reopen unanchored live rows that were
   * not witnessed by a fresh post-reopen observe_tail; used strictly for
   * non-destructive ordering ahead of strictly newer saved revisions. */
  liveSavedCeilings: ReadonlyMap<string, NexusLiveSavedCeiling>;
  openRowIds: ReadonlySet<string>;
  revision: number;
  /** Monotonic per-lane counter incremented ONLY by genuine turn-activity / native-observation updates. */
  activityRevision: number;
};

/** Canonical per-session restart cursor key shared by stream store and outgoing dedupe. */
export function restartDeliveryIdentityKey(
  sessionId: string | null | undefined,
  cursor: string | null | undefined,
): string | null {
  const cleanCursor = typeof cursor === "string" ? cursor.trim() : "";
  if (!cleanCursor) return null;
  const cleanSid = typeof sessionId === "string" ? sessionId.trim() : "";
  return `${cleanSid}\0${cleanCursor}`;
}

const EMPTY: NexusSessionStreamState = {
  runtimeSessionId: null,
  rows: new Map(),
  hasBefore: false,
  hasAfter: false,
  loadingBefore: false,
  beforeCursor: null,
  afterCursor: null,
  pactRootId: null,
  pactRevision: null,
  turnActive: false,
  turnEndRevision: 0,
  providerTurnFailure: null,
  compaction: EMPTY_COMPACTION_STATE,
  redirectMode: "none",
  queueCommands: new Map(),
  interruptedPrompts: new Set(),
  resolvedInterruptedPrompts: new Set(),
  resolvedInterruptedReplacements: new Map(),
  pendingInterruptedResends: new Map(),
  nativeQueue: null,
  nativeSubmissions: new Map(),
  queueRevision: 0,
  queueSequence: 0,
  queueAuthority: QUEUE_AUTHORITY_OK,
  inputResults: new Map(),
  commandReceipts: new Map(),
  deliveryEvents: new Map(),
  deliveryCursor: null,
  lastDeliveredSeq: null,
  deliveryEpoch: null,
  appliedRestartCursors: new Set(),
  seenSourceEvents: new Set(),
  rowRevisions: new Map(),
  settledRowRevisions: new Map(),
  liveSavedCeilings: new Map(),
  openRowIds: new Set(),
  revision: 0,
  activityRevision: 0,
};

/** True only when an explicit `settle` event affirmatively settled this exact
 * row version and the row is not currently open. */
export function isRowMarkdownSettled(
  state: NexusSessionStreamState,
  rowId: string,
): boolean {
  if (state.openRowIds.has(rowId)) return false;
  const rev = state.rowRevisions.get(rowId);
  return rev !== undefined && state.settledRowRevisions.get(rowId) === rev;
}

function turnErrorMessage(reason: string): string {
  if (/\bproxy_first_request_too_large\b/.test(reason)) {
    return "The first request is too large for the proxy. The provider did not receive it.";
  }
  if (/\bproxy_protocol_invalid\b/.test(reason)) {
    return "The proxy rejected the request before it reached the provider (proxy_protocol_invalid).";
  }
  return withoutKeys(reason);
}

export class NexusSessionStreamStore {
  private sessions = new Map<string, NexusSessionStreamState>();
  // Only rows assembled from live deltas can accept another distinct event
  // at the same sequence. A fetched aggregate already includes that sequence.
  private liveFragmentRows = new WeakSet<NexusStreamRow>();
  // Ordered, disposable membership only; bounded with rows in commit().
  // Offscreen heuristic retirement drops payloads but keeps one window of placement hints.
  private retiredRightAnchors = new Map<string, Map<string, string>>();
  // Live rows retired off the front of the window, by row identity, with the
  // version retired. A later reconcile that replays that same version does not
  // put the row back; only a newer version or paging back does.
  private retiredLiveRows = new Map<string, Map<string, RetiredLiveRow>>();
  private canonicalRows = new Map<string, Set<string>>();
  // Compact content digests (no evidence or duplicate text strings) so live
  // redraws can detect uncommitted changes without pinning 2x transcript RAM.
  // Unmodified rows already held in `state.rows` defer hashing via WeakRef
  // until mutated or replaced so large transcript hydrations stay O(N) light.
  private canonicalContent = new Map<string, Map<string, CanonicalContentEntry>>();
  // Authentic opaque Gateway page boundaries (keyed by firstRowId of each real
  // page) so closed lanes can trim to a bounded warm window without minting a
  // synthetic cursor.
  private pageBoundaries = new Map<
    string,
    Map<string, { beforeCursor: NexusStreamCursor | null; hasBefore: boolean }>
  >();
  // Authentic opaque Gateway page end boundaries (keyed by lastSavedRowId of each
  // real page) so tail eviction in prependPage always retains an exact read-on cursor.
  private pageAfterBoundaries = new Map<string, Map<string, NexusStreamCursor>>();
  // Pre-reopen live rows snapshotted at the saved head present when a lane
  // parked/closed or hydrated from session_transcript_cached. Cleared on any
  // live WS mutation or fresh observe_tail sighting; promoted to non-destructive
  // liveSavedCeilings only after a fresh non-unchanged observe_tail + strictly
  // newer saved head prove the live stream moved on without deleting the row.
  private parkedLiveHeads = new Map<string, Map<string, NexusLiveSavedCeiling>>();
  private terminalReceipts = new Map<string, NexusTerminalCommandReceipt>();
  private queueActionErrors = new Map<
    string,
    Map<
      string,
      {
        error: string;
        state: NexusQueueState;
        revision?: number;
        sequence?: number;
      }
    >
  >();
  private dismissedQueueCommands = new Map<
    string,
    Map<string, QueueDismissalMarker>
  >();
  // Rotating per-lane LRU of clientMessageIds proven `in_context`, wider than
  // the 128-entry `deliveryEvents` window so rotating past the delivery cap
  // never lets a late duplicate downgrade or re-open an already-settled send.
  private seenInContextClientIds = new Map<string, Set<string>>();
  private exchangeClientIds = new Map<string, Map<string, readonly string[]>>();
  private artifactRevisions = new Map<string, number>();
  private inboxRevisions = new Map<string, number>();
  private timelineRevisions = new Map<string, number>();
  private listeners = new Set<() => void>();
  private laneListeners = new Map<string, Set<() => void>>();
  private laneActivityListeners = new Map<string, Set<() => void>>();
  private compactionListeners = new Set<() => void>();
  private laneCompactionSummaries = new Map<string, string>();
  private compactionLiveRevision = 0;
  private batchDepth = 0;
  private batchDirty = false;
  private batchDirtyLanes = new Set<string>();
  private batchDirtyActivityLanes = new Set<string>();
  private batchCompactionDirty = false;
  // Copy-on-write ownership for collections allocated during the active
  // top-level applyBatch(): each touched collection is cloned once per batch
  // (leaving all previously exposed snapshots immutable) and mutated in place
  // for the rest of that batch until sealed.
  private batchOwnedCollections: Set<object> | null = null;
  private batchPendingRowFinalize: Set<string> | null = null;
  // Bounded replay evidence is independent of visible membership: a snapshot
  // may omit settled commands before a delayed local failure arrives.
  private queueOrdering = new Map<string, QueueOrdering>();
  // Stretches of saved history the lane has not read, between two saved
  // windows it holds (record positions, exclusive). Pages that cover a
  // stretch remove it; eviction never needs to touch it (see historyBreaks).
  private historyGaps = new Map<string, HistoryGap[]>();
  /** Chats whose newest rows made room for older ones. */
  private readonly cutTails = new Map<string, CutTail>();
  /** Live rows before which others have left, saved and live. */
  private readonly liveHoles = new Map<string, Set<string>>();
  /** Chats that are followed and in which a gap near the end was read. */
  private readonly filled = new Set<string>();
  /**
   * What saved rows each chat has read, by what they are copies of. The live copy of one that is
   * not loaded any more is not shown either: it would have no neighbours to stand between.
   */
  private readonly savedSeen = new Map<string, { rootId: string | null; anchors: Set<string> }>();
  /**
   * Per lane, the keys of compaction episodes that already ended here (a
   * verified completion, a keyed refusal, or the stale ceiling), newest last.
   * A later start for one of them is a replay of an episode that is over (a
   * reattach snapshot of a source that never settled it), never a new one, so
   * it cannot bring the chip back. Bounded per lane and in lanes;
   * kept across ordinary remounts and lost observations (disconnect, resync,
   * reset are not recorded, so a live episode can still be recovered), and
   * retired with the lane identity (`discard`, a new runtime session).
   */
  private endedCompactions = new Map<string, string[]>();
  private compactionTimers = new Map<
    string,
    { epoch: number | undefined; operationId: string; source: string; handle: ReturnType<typeof setTimeout> }
  >();

  constructor(
    private readonly onCommandReceipt?: (
      receipt: NexusTerminalCommandReceipt &
        Readonly<{ session: string; laneKey?: string }>,
    ) => void,
    private readonly onQueueTerminal?: (
      laneKey: string,
      command: NexusQueueCommand,
    ) => void,
    private readonly onCompactionObserved?: (
      laneKey: string,
      observation: NexusCompactionObservation,
    ) => void,
    private readonly onPromptRejected?: (laneKey: string, clientMessageId: string, error?: string) => void,
  ) {}

  private notifyPromptRejected(laneKey: string, command: NexusQueueCommand | undefined, runtimeSessionId: string | null): void {
    if (!command?.clientMessageId || command.correlationOwned !== true ||
        command.sessionId !== runtimeSessionId ||
        (command.state !== "failed" && command.state !== "cancelled")) return;
    this.onPromptRejected?.(laneKey, command.clientMessageId, command.error ?? undefined);
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  subscribeLane = (laneKey: string, listener: () => void): (() => void) => {
    let set = this.laneListeners.get(laneKey);
    if (!set) {
      set = new Set();
      this.laneListeners.set(laneKey, set);
    }
    set.add(listener);
    return () => {
      const current = this.laneListeners.get(laneKey);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.laneListeners.delete(laneKey);
    };
  };

  subscribeLaneActivity = (laneKey: string, listener: () => void): (() => void) => {
    let set = this.laneActivityListeners.get(laneKey);
    if (!set) {
      set = new Set();
      this.laneActivityListeners.set(laneKey, set);
    }
    set.add(listener);
    return () => {
      const current = this.laneActivityListeners.get(laneKey);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.laneActivityListeners.delete(laneKey);
    };
  };

  subscribeCompactionState = (listener: () => void): (() => void) => {
    this.compactionListeners.add(listener);
    return () => this.compactionListeners.delete(listener);
  };

  getCompactionLiveRevision = (): number => this.compactionLiveRevision;

  private currentState(session: string): NexusSessionStreamState {
    return this.sessions.get(session) ?? EMPTY;
  }

  getSnapshot = (session: string): NexusSessionStreamState => {
    if (this.batchPendingRowFinalize?.delete(session)) {
      this.finalizeBatchRows(session, false);
    }
    const state = this.currentState(session);
    if (this.batchOwnedCollections?.size) {
      this.sealBatchSnapshots();
    }
    return state;
  };

  /** Read saved evidence, not a newer live overlay or another lane's notice. */
  hasRecordingGap(session: string): boolean {
    return this.recordingGapIdentities(session).length > 0;
  }

  /**
   * The lane draws its saved Gateway history itself while its live stream is
   * stuck behind that history (stopgap). Never a claim of live.
   */
  followingHistory(session: string): boolean {
    return this.currentState(session).followingHistory === true;
  }

  setFollowingHistory(session: string, following: boolean): void {
    const current = this.currentState(session);
    if ((current.followingHistory === true) === following) return;
    this.commit(session, { ...current, followingHistory: following });
  }

  /**
   * Saved rows that follow a stretch of history this lane has not read: the
   * first row of a saved window that does not join the window before it (a
   * lane reopened after its session moved on, or older pages read past the
   * row cap). The lane draws one divider before each, never a seamless run.
   */
  historyBreaks(session: string): ReadonlySet<string> {
    return historyBreakIds(this.currentState(session).rows, this.historyGaps.get(session));
  }

  /**
   * Whether saved rows may be missing around the loaded window. Nothing proves that live rows
   * above it lead up to it until their saved copies are read; what is drawn below a window that gave its newest rows up does not follow it.
   */
  windowIsCut(session: string): { above: boolean; below: boolean; holes?: ReadonlySet<string> } {
    const { hasBefore, hasAfter } = this.currentState(session);
    return { above: hasBefore, below: hasAfter && this.cutTails.has(session), holes: this.liveHoles.get(session) };
  }

  /** Saved rows have left that no live row is a copy of. The next live row does not follow on what is shown before it. */
  private markHoles(session: string, rows: ReadonlyMap<string, NexusStreamRow>, left: readonly NexusStreamRow[]): void {
    const live = [...rows].filter(([, row]) => !row.evidence);
    const heard = new Set(live.flatMap(([, row]) => liveRowAnchors(row)));
    const holes = new Set([...(this.liveHoles.get(session) ?? [])].filter((id) => rows.has(id)));
    for (const row of left) {
      const anchors = savedEvidenceAnchors(row);
      if (!anchors.length || anchors.some((anchor) => heard.has(anchor))) continue;
      const next = live.reduce<[string, NexusStreamRow] | null>((found, entry) =>
        entry[1].when > row.when && (!found || entry[1].when < found[1].when) ? entry : found, null);
      if (next) holes.add(next[0]);
    }
    if (holes.size) this.liveHoles.set(session, holes);
    else this.liveHoles.delete(session);
  }

  /** Live rows have left from between others, and what they are copies of is not loaded. */
  private markLiveHoles(session: string, before: readonly (readonly [string, NexusStreamRow])[], rows: ReadonlyMap<string, NexusStreamRow>): void {
    const loaded = new Set([...rows.values()].flatMap(savedEvidenceAnchors));
    const holes = new Set(this.liveHoles.get(session));
    let left = false;
    for (const [id, row] of before) {
      if (row.evidence) continue;
      if (!rows.has(id)) left ||= !liveRowAnchors(row).some((anchor) => loaded.has(anchor));
      else if (left) { holes.add(id); left = false; }
    }
    if (holes.size) this.liveHoles.set(session, holes);
  }

  /**
   * Whether a page fits above the window without its newest rows having to go. A gap near the end is
   * read for who follows the chat too: it may hold more rows from then on, until it is read anew.
   */
  makeRoomAbove(session: string, page: number): boolean {
    const { rows, openRowIds } = this.currentState(session);
    const kept = unprovenRows(rows, openRowIds);
    const top = windowTop(rows);
    const needed = [...rows].filter(([id, row]) => row.evidence || openRowIds.has(id) || kept.has(id) || row.when >= top).length + page;
    if (needed <= this.rowLimit(session)) return true;
    if (needed > FILLED_PANE_ROW_LIMIT) return false;
    this.filled.add(session);
    return true;
  }

  setGapFailed(session: string, gapFailed: boolean): void {
    const current = this.currentState(session);
    if ((current.gapFailed === true) !== gapFailed) this.commit(session, { ...current, gapFailed });
  }

  /** From where the rows after a window that gave its newest up can be read on. */
  readOnCursor(session: string): NexusStreamCursor | null {
    const next = this.cutTails.get(session)?.next;
    if (next) return next;
    const boundaries = this.pageBoundaries.get(session);
    const afterBoundaries = this.pageAfterBoundaries.get(session);
    let cursor: NexusStreamCursor | null = null;
    for (const id of this.currentState(session).rows.keys()) {
      cursor = boundaries?.get(id)?.beforeCursor ?? cursor;
      cursor = afterBoundaries?.get(id) ?? cursor;
    }
    return cursor;
  }

  /** Whether this sent message has been read as a saved one. It stands where that one stands, or nowhere. */
  sentIsSaved(session: string, clientMessageId: string): boolean {
    return this.savedSeen.get(session)?.anchors.has(`user_input:${clientMessageId}`) === true;
  }

  private rememberSaved(session: string, rows: Iterable<NexusStreamRow>, rootId: string | null): ReadonlySet<string> {
    let seen = this.savedSeen.get(session);
    if (!seen || (rootId !== null && seen.rootId !== null && seen.rootId !== rootId)) seen = { rootId, anchors: new Set() };
    seen.rootId ??= rootId;
    this.savedSeen.set(session, seen);
    for (const row of rows) for (const anchor of savedEvidenceAnchors(row)) {
      seen.anchors.delete(anchor);
      seen.anchors.add(anchor);
    }
    while (seen.anchors.size > SAVED_SEEN_LIMIT) seen.anchors.delete(seen.anchors.values().next().value!);
    return seen.anchors;
  }

  /** How many rows the chat may hold now. Under somebody who reads further up nothing leaves, so it grows. */
  rowLimit(session: string): number {
    if (this.filled.has(session)) return FILLED_PANE_ROW_LIMIT;
    return this.currentState(session).readFurtherUp ? LARGE_ROW_LIMIT : SESSION_STREAM_ROW_LIMIT;
  }

  /** The chat stays as it is for who reads in it. What is new waits, and is counted, until the way back to the end. */
  holdForReader(session: string): void {
    const current = this.currentState(session);
    if (!this.cutTails.has(session)) this.cutTails.set(session, { waiting: new Map(), open: new Set(), messages: new Set(), next: current.afterCursor });
    this.commit(session, { ...current, hasAfter: true });
  }

  /** What came last and does not fit any more waits, instead of what somebody reads. */
  private keepBack(session: string, shown: ReadonlyMap<string, NexusStreamRow>, rows: Map<string, NexusStreamRow>, openRowIds: Set<string>, rowRevisions: Map<string, number>): boolean {
    const over = [...rows].reverse().filter(([id]) => !shown.has(id)).slice(0, Math.max(0, rows.size - this.rowLimit(session)));
    if (!over.length) return false;
    const tail = this.cutTails.get(session) ?? { waiting: new Map(), open: new Set(), messages: new Set(), next: this.currentState(session).afterCursor };
    this.cutTails.set(session, tail);
    for (const [id, row] of over.reverse()) {
      rows.delete(id);
      if (!row.evidence) holdBack(tail, { op: "upsert", session, row }, id);
      openRowIds.delete(id);
      rowRevisions.delete(id);
    }
    return true;
  }

  /** The latest rows leave, except for a page that has just been read and what is still open. Those nobody knows to be saved wait. */
  private giveUpLast(tail: CutTail, rows: Map<string, NexusStreamRow>, page: ReadonlySet<string>, openRowIds: ReadonlySet<string>,
    limit: number, saved: ReadonlySet<string> | undefined, onEvict: (id: string) => void): boolean {
    const over = rows.size - limit;
    if (over <= 0) return false;
    let at = 0;
    const last = [...rows].map(([id, row], index) => ({ id, row, index, at: at = row.when > 0 ? row.when : at }))
      .filter(({ id }) => !page.has(id) && !openRowIds.has(id))
      .sort((a, b) => b.at - a.at || b.index - a.index);
    const left = last.slice(0, over);
    for (const { id, row } of left.reverse()) {
      rows.delete(id);
      onEvict(id);
      if (!row.evidence && !liveRowAnchors(row).some((anchor) => saved?.has(anchor))) holdBack(tail, { op: "upsert", session: "", row }, id);
    }
    return left.length > 0;
  }

  /** Somebody reads further up in a view of this chat. */
  setReadFurtherUp(session: string, readFurtherUp: boolean): void {
    const current = this.currentState(session);
    if ((current.readFurtherUp === true) !== readFurtherUp) this.commit(session, { ...current, readFurtherUp });
  }

  /** Stable fact identities from the bounded saved window; never display row ids. */
  recordingGapIdentities(session: string): readonly string[] {
    const identities = new Set<string>();
    for (const row of this.canonicalContent.get(session)?.values() ?? []) {
      const value = row.recordingGap;
      if (!value || typeof value !== "object" || Array.isArray(value)) continue;
      const gap = value as Record<string, unknown>;
      const bounded = (item: unknown): item is string =>
        typeof item === "string" && item.trim().length > 0 && item.length <= 4096;
      if (!(gap.schema === "lens.recording.gap.v1" &&
          gap.reason === "boot_mismatch" && bounded(gap.previous_boot) &&
          bounded(gap.new_boot) && gap.previous_boot !== gap.new_boot &&
          bounded(gap.first_observed_cursor))) continue;
      const predecessor = gap.previous_receipt;
      if (!predecessor || typeof predecessor !== "object" || Array.isArray(predecessor)) continue;
      const receipt = predecessor as Record<string, unknown>;
      const version = receipt.version;
      if (!version || typeof version !== "object" || Array.isArray(version)) continue;
      const native = version as Record<string, unknown>;
      if (![receipt.source, receipt.batch_id, receipt.transaction_id, receipt.checkpoint,
        receipt.request_digest, receipt.row_ids_sha256, native.file_identity,
        native.branch_id].every(bounded) ||
        ![native.generation, native.revision, receipt.row_count].every(
          (part) => typeof part === "number" && Number.isSafeInteger(part) && part >= 0,
        )) continue;
      // Fixed field order ignores JSON property order, page roots/revisions,
      // projected row ids and later live content. The immutable native receipt
      // distinguishes separate transitions even if their boot labels match.
      identities.add(JSON.stringify([
        gap.schema, gap.reason, gap.previous_boot, gap.new_boot,
        receipt.source, receipt.batch_id, receipt.transaction_id,
        native.file_identity, native.branch_id, native.generation, native.revision,
        receipt.checkpoint, receipt.request_digest, receipt.row_ids_sha256,
        receipt.row_count, gap.first_observed_cursor,
      ]));
    }
    return [...identities];
  }

  /** Authentication replacement revokes caller aliases, not durable facts. */
  invalidateCallerCorrelations(): void {
    const namespace = crypto.randomUUID();
    this.terminalReceipts.clear();
    for (const ordering of this.queueOrdering.values()) {
      ordering.handledSendNow = null;
      for (const [id, evidence] of ordering.commands) {
        ordering.commands.set(id, { ...evidence, correlationOwned: false });
      }
    }
    for (const [session, current] of this.sessions) {
      const queueCommands = new Map<string, NexusQueueCommand>();
      const dismissed = this.dismissedQueueCommands.get(session);
      const retainedDismissals = new Map<string, QueueDismissalMarker>();
      for (const [id, command] of current.queueCommands) {
        const local =
          !command.sequence &&
          (command.state === "saving" || command.state === "failed");
        const projectionId = local
          ? (command.localProjectionId ?? `local:${namespace}:${id}`)
          : id;
        queueCommands.set(projectionId, {
          ...command,
          correlationOwned: false,
          ...(local ? { localProjectionId: projectionId } : {}),
          ...(local && command.state === "saving"
            ? {
                deliveryEvidence:
                  command.deliveryEvidence === "reconciling"
                    ? "ack_pending_uncertain"
                    : (command.deliveryEvidence ?? "ack_pending_uncertain"),
              }
            : {}),
        });
        if (dismissed?.has(id) && !dismissed.get(id)?.persisted)
          retainedDismissals.set(projectionId, {
            clientMessageId: null,
            persisted: false,
          });
      }
      for (const [id, marker] of dismissed ?? []) {
        if (!marker.persisted && !current.queueCommands.has(id))
          retainedDismissals.set(id, {
            clientMessageId: null,
            persisted: false,
          });
      }
      this.dismissedQueueCommands.set(session, retainedDismissals);
      this.commit(session, {
        ...current,
        queueCommands,
        interruptedPrompts: EMPTY.interruptedPrompts,
        resolvedInterruptedPrompts: EMPTY.resolvedInterruptedPrompts,
        resolvedInterruptedReplacements: EMPTY.resolvedInterruptedReplacements,
        pendingInterruptedResends: EMPTY.pendingInterruptedResends,
        nativeQueue: null,
        inputResults: new Map(
          [...current.inputResults].map(([id, value]) => [
            `${namespace}:${id}`,
            value,
          ]),
        ),
        commandReceipts: new Map(
          [...current.commandReceipts].map(([id, value]) => [
            `${namespace}:${id}`,
            value,
          ]),
        ),
        deliveryEvents: new Map(),
        deliveryCursor: null,
        lastDeliveredSeq: null,
        deliveryEpoch: null,
        appliedRestartCursors: new Set(),
      });
    }
  }

  /** Narrow subscription token for Session Brief's live artifact overlay.
   * Text deltas do not change it, so the brief does not rescan a long
   * transcript on every streamed token. */
  getArtifactRevision = (session: string): number =>
    this.artifactRevisions.get(session) ?? 0;

  /** Narrow subscription token for inbox deliveries in a session stream.
   * Streamed agent text deltas do not change it, so inbox selectors do not
   * rescan or re-sort a long transcript on every written token. */
  getInboxRevision = (session: string): number =>
    this.inboxRevisions.get(session) ?? 0;

  /** Narrow subscription token for conversation timeline events (operator inputs,
   * file tools, inbox deliveries, compaction). Streamed agent text deltas do
   * not bump it. */
  getTimelineRevision = (session: string): number =>
    this.timelineRevisions.get(session) ?? 0;

  /** Local read freshness only, never a daemon/native activity version.
   * Object identity prevents discard/rebind from resetting a stale fence. */
  captureActivityRead(session: string): () => boolean {
    const ordering = this.queueOrder(session);
    const revision = ordering.activityRevision;
    return () =>
      this.queueOrdering.get(session) === ordering &&
      ordering.activityRevision === revision;
  }

  isCanonicalRow(session: string, rowId: string): boolean {
    return this.canonicalRows.get(session)?.has(rowId) ?? false;
  }

  /** Revoke display rows on operator/source replacement, independently of queue ownership. */
  clearTranscriptRows(): void {
    this.retiredRightAnchors.clear();
    this.retiredLiveRows.clear();
    this.seenInContextClientIds.clear();
    this.exchangeClientIds.clear();
    this.canonicalRows.clear();
    this.canonicalContent.clear();
    this.pageBoundaries.clear();
    this.pageAfterBoundaries.clear();
    this.historyGaps.clear();
    this.cutTails.clear();
    this.liveHoles.clear();
    this.filled.clear();
    this.savedSeen.clear();
    this.parkedLiveHeads.clear();
    for (const [key, current] of this.sessions) {
      if (!current.rows.size && !current.pactRootId && current.compaction === EMPTY_COMPACTION_STATE && !current.turnEndRevision && !current.nativeTurnEvidence && !current.liveSavedCeilings.size && !current.interruptedPrompts.size) continue;
      this.bumpArtifactRevision(key);
      this.bumpInboxRevision(key);
      this.bumpTimelineRevision(key);
      this.commit(key, {
        ...current, rows: EMPTY.rows, rowRevisions: EMPTY.rowRevisions,
        settledRowRevisions: EMPTY.settledRowRevisions,
        liveSavedCeilings: EMPTY.liveSavedCeilings,
        openRowIds: EMPTY.openRowIds,
        interruptedPrompts: EMPTY.interruptedPrompts,
        resolvedInterruptedPrompts: EMPTY.resolvedInterruptedPrompts,
        resolvedInterruptedReplacements: EMPTY.resolvedInterruptedReplacements,
        pendingInterruptedResends: EMPTY.pendingInterruptedResends,
        seenSourceEvents: EMPTY.seenSourceEvents, beforeCursor: null, afterCursor: null,
        pactRootId: null, pactRevision: null, hasBefore: false, hasAfter: false, waitingMessages: 0,
        followingHistory: false, loadingBefore: false,
        turnEndRevision: 0,
        nativeTurnEvidence: undefined,
        compaction: EMPTY_COMPACTION_STATE,
      });
    }
  }

  /** Revoke cached nativeQueue for an exact runtimeSessionId on a positive binding-loss witness. */
  revokeNativeQueueForSession(runtimeSessionId: string): void {
    const sid = runtimeSessionId.trim();
    if (!sid) return;
    for (const [session, current] of this.sessions) {
      if (current.nativeQueue?.sessionId !== sid) continue;
      const ordering = this.queueOrdering.get(session);
      if (ordering) ordering.handledSendNow = null;
      this.commit(session, {
        ...current,
        nativeQueue: null,
      });
    }
  }

  /** Fail-closed clear of live compaction state for one lane (no verified completion). */
  clearCompaction(session: string): void {
    this.clearCompactionTimer(session);
    const current = this.currentState(session);
    const evidence = current.nativeTurnEvidence;
    const active = current.compaction.active;
    let mutatedRows: Map<string, NexusStreamRow> | null = null;
    if (active) {
      for (const [id, row] of current.rows) {
        if (
          !row.evidence &&
          row.channel === "compaction" &&
          row.compaction?.phase === "started" &&
          sameCompactionKey(row.compaction, active)
        ) {
          mutatedRows ??= new Map(current.rows);
          mutatedRows.delete(id);
        }
      }
    }
    const nextRows = mutatedRows ?? current.rows;
    if (
      current.compaction === EMPTY_COMPACTION_STATE &&
      nextRows === current.rows &&
      !current.turnEndRevision &&
      !evidence?.liveIdleRevision
    ) {
      return;
    }
    this.commit(session, {
      ...current,
      rows: nextRows,
      compaction: EMPTY_COMPACTION_STATE,
      turnEndRevision: 0,
      nativeTurnEvidence: evidence && { ...evidence, liveIdleRevision: 0 },
    });
  }

  /** Fail-closed clear of live compaction state across all lanes (disconnect / swap). */
  clearAllCompactions(): void {
    for (const key of this.sessions.keys()) this.clearCompaction(key);
    for (const key of [...this.compactionTimers.keys()]) this.clearCompactionTimer(key);
  }

  /** Cancel any pending compaction settlement timers on teardown. */
  dispose(): void {
    for (const key of [...this.compactionTimers.keys()]) {
      this.clearCompactionTimer(key);
    }
    this.seenInContextClientIds.clear();
    this.exchangeClientIds.clear();
  }

  getCompaction = (session: string): NexusLaneCompactionState =>
    this.currentState(session).compaction;

  /** Drop only the rebuildable live projection for a deleted daemon identity. */
  discard(session: string): void {
    this.clearCompactionTimer(session);
    // A deleted daemon identity: its ended episodes cannot replay into anything.
    this.endedCompactions.delete(session);
    const removed = this.sessions.delete(session);
    this.historyGaps.delete(session);
    this.cutTails.delete(session);
    this.liveHoles.delete(session);
    this.filled.delete(session);
    this.savedSeen.delete(session);
    this.retiredRightAnchors.delete(session);
    this.retiredLiveRows.delete(session);
    this.seenInContextClientIds.delete(session);
    this.exchangeClientIds.delete(session);
    this.canonicalRows.delete(session);
    this.canonicalContent.delete(session);
    this.pageBoundaries.delete(session);
    this.pageAfterBoundaries.delete(session);
    this.parkedLiveHeads.delete(session);
    this.queueOrdering.delete(session);
    this.dismissedQueueCommands.delete(session);
    this.queueActionErrors.delete(session);
    const artifactRemoved = this.artifactRevisions.delete(session);
    const inboxRemoved = this.inboxRevisions.delete(session);
    const timelineRemoved = this.timelineRevisions.delete(session);
    const compactionChanged = this.syncLaneCompactionSummary(session, EMPTY);
    if (removed || artifactRemoved || inboxRemoved || timelineRemoved || compactionChanged) {
      this.notify(session, compactionChanged);
    }
  }

  /** Evict rebuildable transcript rows/evidence for an idle closed lane so
   * closed chats do not pin multi-MB transcripts in V8 heap indefinitely
   *. Preserves lightweight queue/submission control state if present. */
  private cutTailHasUnrecorded(session: string): boolean {
    const cutTail = this.cutTails.get(session);
    if (!cutTail) return false;
    for (const row of cutTail.waiting.values()) {
      if (!row.evidence) return true;
    }
    return cutTail.open.size > 0;
  }

  /** True when this lane holds live/in-flight state not yet recorded in PACT
   * (running turn, pending queue commands, live rows without PACT evidence,
   * or deferred live rows/open fragments held behind a reader's cut tail). */
  hasUnrecordedLiveState(session: string): boolean {
    if (this.cutTailHasUnrecorded(session)) return true;
    const current = this.sessions.get(session);
    if (!current) return false;
    if (current.turnActive || current.queueCommands.size > 0) return true;
    for (const row of current.rows.values()) {
      if (!row.evidence) return true;
    }
    return false;
  }

  /** True when this lane holds at least one live row without PACT evidence
   * (in `rows` or deferred behind a reader's cut tail; the sole copy until
   * recorded, must never be dropped by cache caps/TTL). */
  hasUnrecordedLiveRow(session: string): boolean {
    if (this.cutTailHasUnrecorded(session)) return true;
    const current = this.sessions.get(session);
    if (!current) return false;
    for (const row of current.rows.values()) {
      if (!row.evidence) return true;
    }
    return false;
  }

  /** Release rebuildable PACT-saved rows while preserving every unrecorded live
   * row (`!row.evidence`), deferred cut-tail live rows, and open fragments so
   * reopen reloads saved history cleanly without losing sole live copies. */
  stripSavedRowsKeepUnrecorded(session: string): boolean {
    const current = this.sessions.get(session);
    if (!current && !this.cutTailHasUnrecorded(session)) return false;
    const base = current ?? { ...EMPTY };
    const nextRevision = base.revision + 1;
    let removed = false;
    let foldedCutTail = false;
    const nextRows = new Map<string, NexusStreamRow>();
    const nextRowRevisions = new Map<string, number>();
    const nextSettledRevisions = new Map<string, number>();
    const nextLiveSavedCeilings = new Map<string, NexusLiveSavedCeiling>();
    const nextOpenRowIds = new Set<string>();
    for (const [id, row] of base.rows) {
      if (row.evidence) {
        removed = true;
        continue;
      }
      nextRows.set(id, row);
      const rev = base.rowRevisions.get(id);
      if (rev !== undefined) nextRowRevisions.set(id, rev);
      const sRev = base.settledRowRevisions.get(id);
      if (sRev !== undefined) nextSettledRevisions.set(id, sRev);
      const ceiling = base.liveSavedCeilings.get(id);
      if (ceiling !== undefined) nextLiveSavedCeilings.set(id, ceiling);
      if (base.openRowIds.has(id)) nextOpenRowIds.add(id);
    }
    const cutTail = this.cutTails.get(session);
    if (cutTail) {
      const droppedAnchor = firstAfterDropped(cutTail);
      for (const [id, row] of cutTail.waiting) {
        if (row.evidence) continue;
        const existing = nextRows.get(id);
        if (!existing || !isSourceNewer(existing.sourceSeq, row.sourceSeq)) {
          nextRows.set(id, row);
          nextRowRevisions.set(id, nextRevision);
          nextSettledRevisions.delete(id);
          nextLiveSavedCeilings.delete(id);
          foldedCutTail = true;
        }
        if (cutTail.open.has(id)) {
          nextOpenRowIds.add(id);
          foldedCutTail = true;
        }
      }
      for (const id of cutTail.open) {
        if (nextRows.has(id) && !nextOpenRowIds.has(id)) {
          nextOpenRowIds.add(id);
          foldedCutTail = true;
        }
      }
      if (droppedAnchor && nextRows.has(droppedAnchor)) {
        const holes = new Set(this.liveHoles.get(session) ?? []);
        holes.add(droppedAnchor);
        this.liveHoles.set(session, holes);
      }
      this.cutTails.delete(session);
    }
    const hadPageBoundaries = this.pageBoundaries.delete(session);
    const hadCanonicalRows = this.canonicalRows.delete(session);
    const hadCanonicalContent = this.canonicalContent.delete(session);
    const hadPagingMeta =
      base.hasBefore ||
      base.hasAfter ||
      Boolean(base.waitingMessages) ||
      base.beforeCursor !== null ||
      base.afterCursor !== null ||
      base.pactRootId !== null ||
      base.pactRevision !== null ||
      base.followingHistory;
    if (
      !removed &&
      !foldedCutTail &&
      !hadPageBoundaries &&
      !hadCanonicalRows &&
      !hadCanonicalContent &&
      !hadPagingMeta
    ) {
      return false;
    }
    const nextState: NexusSessionStreamState = {
      ...base,
      followingHistory: false,
      rows: nextRows,
      hasBefore: false,
      hasAfter: false,
      waitingMessages: 0,
      loadingBefore: false,
      beforeCursor: null,
      beforeCursorSynthetic: false,
      afterCursor: null,
      pactRootId: null,
      pactRevision: null,
      rowRevisions: nextRowRevisions,
      settledRowRevisions: nextSettledRevisions,
      liveSavedCeilings: nextLiveSavedCeilings,
      openRowIds: nextOpenRowIds,
      revision: nextRevision,
    };
    this.sessions.set(session, nextState);
    const compactionChanged = this.syncLaneCompactionSummary(session, nextState);
    this.notify(session, compactionChanged);
    return true;
  }

  evictTranscriptCache(session: string): boolean {
    const current = this.sessions.get(session);
    this.retiredRightAnchors.delete(session);
    this.retiredLiveRows.delete(session);
    const hadCanonicalRows = this.canonicalRows.delete(session);
    const hadCanonicalContent = this.canonicalContent.delete(session);
    const hadPageBoundaries = this.pageBoundaries.delete(session);
    this.pageAfterBoundaries.delete(session);
    const hadHistoryGaps = this.historyGaps.delete(session);
    const cutTail = this.cutTails.get(session);
    let keptCutTailWaiting = false;
    if (cutTail) {
      const keptWaiting = new Map<string, NexusStreamRow>();
      const keptOpen = new Set<string>();
      const keptMessages = new Set<string>();
      for (const [id, row] of cutTail.waiting) {
        if (row.evidence) continue;
        keptWaiting.set(id, row);
        if (cutTail.open.has(id)) keptOpen.add(id);
        if (cutTail.messages.has(id)) keptMessages.add(id);
      }
      for (const id of cutTail.open) {
        if (keptWaiting.has(id)) keptOpen.add(id);
      }
      if (keptWaiting.size > 0 || keptOpen.size > 0) {
        this.cutTails.set(session, {
          ...cutTail,
          waiting: keptWaiting,
          open: keptOpen,
          messages: keptMessages,
          next: null,
        });
        keptCutTailWaiting = true;
      } else {
        this.cutTails.delete(session);
      }
    }
    if (!keptCutTailWaiting) {
      this.liveHoles.delete(session);
    }
    this.filled.delete(session);
    this.savedSeen.delete(session);
    const hadParkedLive = this.parkedLiveHeads.delete(session);
    if (!current) {
      return hadCanonicalRows || hadCanonicalContent || hadPageBoundaries || hadHistoryGaps || hadParkedLive;
    }
    const hadTranscript =
      current.rows.size > 0 ||
      current.rowRevisions.size > 0 ||
      current.settledRowRevisions.size > 0 ||
      current.openRowIds.size > 0 ||
      current.seenSourceEvents.size > 0 ||
      current.hasBefore ||
      current.hasAfter ||
      current.beforeCursor !== null ||
      current.afterCursor !== null ||
      current.pactRootId !== null ||
      current.pactRevision !== null ||
      Boolean(current.followingHistory) ||
      hadCanonicalRows ||
      hadCanonicalContent ||
      hadPageBoundaries ||
      hadHistoryGaps;
    const hasControlState =
      current.turnActive ||
      Boolean(current.observation?.owner) ||
      Boolean(current.compaction.active || current.compaction.lastCompleted) ||
      current.queueCommands.size > 0 ||
      current.nativeSubmissions.size > 0 ||
      current.inputResults.size > 0 ||
      current.commandReceipts.size > 0 ||
      (this.dismissedQueueCommands.get(session)?.size ?? 0) > 0;
    if (!hasControlState) {
      this.sessions.delete(session);
      this.queueOrdering.delete(session);
      this.dismissedQueueCommands.delete(session);
      this.queueActionErrors.delete(session);
      this.seenInContextClientIds.delete(session);
    this.exchangeClientIds.delete(session);
      const artifactRemoved = this.artifactRevisions.delete(session);
      const inboxRemoved = this.inboxRevisions.delete(session);
      const timelineRemoved = this.timelineRevisions.delete(session);
      const compactionChanged = this.syncLaneCompactionSummary(session, EMPTY);
      if (hadTranscript || artifactRemoved || inboxRemoved || timelineRemoved || compactionChanged) {
        this.notify(session, compactionChanged);
      }
      return true;
    }
    if (!hadTranscript) return false;
    const nextState: NexusSessionStreamState = {
      ...current,
      followingHistory: false,
      rows: new Map(),
      hasBefore: false,
      hasAfter: false,
      waitingMessages: 0,
      loadingBefore: false,
      beforeCursor: null,
      beforeCursorSynthetic: false,
      afterCursor: null,
      pactRootId: null,
      pactRevision: null,
      rowRevisions: new Map(),
      settledRowRevisions: new Map(),
      liveSavedCeilings: new Map(),
      openRowIds: new Set(),
      seenSourceEvents: new Set(),
      revision: current.revision + 1,
    };
    this.sessions.set(session, nextState);
    const compactionChanged = this.syncLaneCompactionSummary(session, nextState);
    this.notify(session, compactionChanged);
    return true;
  }

  /** Return authentic Gateway page boundaries still present in the lane's kept rows. */
  getPageBoundaries(
    session: string,
  ): Array<{ firstRowId: string; beforeCursor: NexusStreamCursor; hasBefore: boolean }> {
    const current = this.sessions.get(session);
    const boundaries = this.pageBoundaries.get(session);
    if (!current || !boundaries || boundaries.size === 0) return [];
    const cuts: Array<{ firstRowId: string; beforeCursor: NexusStreamCursor; hasBefore: boolean }> = [];
    for (const [firstRowId, boundary] of boundaries) {
      if (current.rows.has(firstRowId) && boundary.hasBefore && boundary.beforeCursor?.rowId) {
        cuts.push({
          firstRowId,
          beforeCursor: boundary.beforeCursor,
          hasBefore: true,
        });
      }
    }
    return cuts;
  }

  /** Trim a closed warm lane down to its newest page window (~100 rows) while
   * preserving an authentic opaque Gateway beforeCursor (never minting a
   * synthetic cursor and never inheriting a rewritten viewport edge).
   * Returns:
   * - "ok": already within maxRows
   * - "trimmed": trimmed cleanly at an authentic Gateway cut leaving <= maxRows
   * - "oversized": exceeds maxRows with no authentic cut fitting <= maxRows;
   *   caller should skip warming and evict rather than keep an oversized lane
   * or forge a cursor. */
  trimClosedLaneToWarmWindow(
    session: string,
    maxRows = 100,
  ): "ok" | "trimmed" | "oversized" {
    const current = this.sessions.get(session);
    if (!current || current.rows.size <= maxRows) return "ok";
    const orderedIds = [...current.rows.keys()];
    const hasSavedEvidence = [...current.rows.values()].some((row) =>
      Boolean(row.evidence),
    );
    let cutIndex = -1;
    let nextBeforeCursor: NexusStreamCursor | null = current.beforeCursor;
    let nextHasBefore = current.hasBefore;

    if (!hasSavedEvidence) {
      cutIndex = orderedIds.length - maxRows;
    } else {
      const boundaries = this.pageBoundaries.get(session);
      if (!boundaries || boundaries.size === 0) return "oversized";
      // Pick the oldest authentic cut (idx > 0) that strictly fits <= maxRows
      // AND demonstrably carries a non-null Gateway beforeCursor with
      // hasBefore === true so dropping earlier saved rows can never hide
      // saved history or disable Load Earlier.
      for (let idx = 1; idx < orderedIds.length; idx += 1) {
        const boundary = boundaries.get(orderedIds[idx]!);
        if (!boundary || !boundary.hasBefore || !boundary.beforeCursor?.rowId) {
          continue;
        }
        if (orderedIds.length - idx <= maxRows) {
          cutIndex = idx;
          nextBeforeCursor = boundary.beforeCursor;
          nextHasBefore = true;
          break;
        }
      }
      if (cutIndex <= 0) return "oversized";
    }

    if (cutIndex <= 0) return "oversized";
    const keptRows = new Map<string, NexusStreamRow>();
    const keptRowRevisions = new Map<string, number>();
    const keptSettledRevisions = new Map<string, number>();
    const keptLiveCeilings = new Map<string, NexusLiveSavedCeiling>();
    const keptOpenRowIds = new Set<string>();
    const parked = this.parkedLiveHeads.get(session);
    for (let idx = cutIndex; idx < orderedIds.length; idx += 1) {
      const id = orderedIds[idx]!;
      const row = current.rows.get(id);
      if (!row) continue;
      keptRows.set(id, row);
      const rev = current.rowRevisions.get(id);
      if (rev !== undefined) keptRowRevisions.set(id, rev);
      const settledRev = current.settledRowRevisions.get(id);
      if (settledRev !== undefined) keptSettledRevisions.set(id, settledRev);
      const ceiling = current.liveSavedCeilings.get(id);
      if (ceiling !== undefined) keptLiveCeilings.set(id, ceiling);
      if (current.openRowIds.has(id)) keptOpenRowIds.add(id);
    }
    if (parked) {
      for (const id of [...parked.keys()]) {
        if (!keptRows.has(id)) parked.delete(id);
      }
      if (parked.size === 0) this.parkedLiveHeads.delete(session);
    }
    this.commit(session, {
      ...current,
      rows: keptRows,
      rowRevisions: keptRowRevisions,
      settledRowRevisions: keptSettledRevisions,
      liveSavedCeilings: keptLiveCeilings,
      openRowIds: keptOpenRowIds,
      hasBefore: nextHasBefore,
      beforeCursor: nextBeforeCursor,
      beforeCursorSynthetic: false,
    });
    return "trimmed";
  }

  /** Bind rebuildable projection state to the daemon runtime lane. */
  bindRuntimeSession(session: string, runtimeSessionId: string): void {
    const current = this.currentState(session);
    if (current.runtimeSessionId === runtimeSessionId) return;
    // A replacement runtime session does not inherit the old one's ended episodes.
    if (current.runtimeSessionId) this.endedCompactions.delete(session);
    this.queueOrdering.delete(session);
    this.dismissedQueueCommands.delete(session);
    this.queueActionErrors.delete(session);
    this.commit(session, {
      ...current,
      runtimeSessionId,
      // A new runtime session is not following the old one's saved history.
      followingHistory: false,
      observation: undefined,
      nativeTurnEvidence: undefined,
      hasBefore: false,
      hasAfter: false,
      loadingBefore: false,
      beforeCursor: null,
      beforeCursorSynthetic: false,
      afterCursor: null,
      turnActive: false,
      turnEndRevision: 0,
      compaction: EMPTY_COMPACTION_STATE,
      redirectMode: "none",
      queueCommands: new Map(),
      nativeQueue: null,
      queueRevision: 0,
      queueSequence: 0,
      queueAuthority: QUEUE_AUTHORITY_OK,
      inputResults: new Map(),
      commandReceipts: new Map(),
      deliveryEvents: new Map(),
      deliveryCursor: null,
      lastDeliveredSeq: null,
      deliveryEpoch: null,
      appliedRestartCursors: new Set(),
    });
  }

  /** Sync the active ObserveReader delivery epoch when a replacement reader starts. */
  syncDeliveryEpoch(session: string, epoch: string | null | undefined): void {
    const clean = typeof epoch === "string" ? epoch.trim() : "";
    if (!clean) return;
    const current = this.currentState(session);
    if (current.deliveryEpoch === clean) return;
    this.commit(session, {
      ...current,
      deliveryEpoch: clean,
      lastDeliveredSeq: null,
    });
  }

  /** Hide one queue fact from this viewport without claiming runtime cancel. */
  dismissQueueCommand(session: string, commandId: string): void {
    const current = this.currentState(session);
    const command = current.queueCommands.get(commandId);
    if (!command) return;
    const dismissed = this.dismissedQueueCommands.get(session) ?? new Map();
    dismissed.set(commandId, {
      clientMessageId: hasCurrentQueueCorrelation(command)
        ? (command.clientMessageId ?? null)
        : null,
      persisted: false,
    });
    this.commitQueueDismissals(session, dismissed);
  }

  /** Auth-scoped display selectors can arrive before their runtime facts. */
  restoreQueueDismissals(
    session: string,
    selectors: readonly NexusQueueDismissal[],
  ): void {
    if (selectors.length === 0) return;
    const dismissed = this.dismissedQueueCommands.get(session) ?? new Map();
    for (const selector of selectors) {
      dismissed.set(selector.commandId, {
        clientMessageId: selector.clientMessageId ?? null,
        persisted: true,
        ...(selector.evidence ? { evidence: selector.evidence } : {}),
      });
    }
    this.commitQueueDismissals(session, dismissed);
  }

  private commitQueueDismissals(
    session: string,
    dismissed: Map<string, QueueDismissalMarker>,
  ): void {
    while (dismissed.size > SESSION_QUEUE_COMMAND_LIMIT) {
      const oldest = dismissed.keys().next().value;
      if (oldest === undefined) break;
      dismissed.delete(oldest);
    }
    this.dismissedQueueCommands.set(session, dismissed);
    // Visibility is local; bounded command facts still gate canonical input.
    this.commit(session, this.currentState(session));
  }

  /** Visible error from the last Retry/Discard of a failed queue row. It is
   * pinned to the row's clock and state, so a newer transition of the same
   * command (a fresh failure, a requeue) clears it without any bookkeeping. */
  setQueueActionError(
    session: string,
    commandId: string,
    error: string | undefined,
  ): void {
    const errors = this.queueActionErrors.get(session) ?? new Map();
    if (error === undefined) {
      if (!errors.delete(commandId)) return;
    } else {
      const command = this.currentState(session).queueCommands.get(commandId);
      if (!command) return;
      errors.set(commandId, {
        error,
        state: command.state,
        revision: command.revision,
        sequence: command.sequence,
      });
      while (errors.size > SESSION_QUEUE_COMMAND_LIMIT) {
        const oldest = errors.keys().next().value;
        if (oldest === undefined) break;
        errors.delete(oldest);
      }
    }
    this.queueActionErrors.set(session, errors);
    this.commit(session, this.currentState(session));
  }

  /** Republish a lane unchanged, for projection inputs held outside the store. */
  touch(session: string): void {
    this.commit(session, this.currentState(session));
  }

  queueActionError(session: string, commandId: string): string | undefined {
    const marker = this.queueActionErrors.get(session)?.get(commandId);
    if (!marker) return undefined;
    const command = this.currentState(session).queueCommands.get(commandId);
    if (
      !command ||
      command.state !== marker.state ||
      command.revision !== marker.revision ||
      command.sequence !== marker.sequence
    ) {
      return undefined;
    }
    return marker.error;
  }

  dismissProviderTurnFailure(session: string): void {
    const current = this.sessions.get(session);
    if (!current || !current.providerTurnFailure) return;
    this.commit(session, {
      ...current,
      providerTurnFailure: null,
    });
  }

  /** link an in-flight replacement prompt to the original Stop-interrupted prompt IDs. */
  registerInterruptedPromptReplacement(
    session: string,
    originalIds: readonly string[],
    replacementClientMessageId: string,
  ): void {
    const cleanOriginals = originalIds.map((id) => id.trim()).filter(Boolean);
    const replacement = replacementClientMessageId.trim();
    if (!cleanOriginals.length || !replacement) return;
    const current = this.currentState(session);
    const nextPending = new Map(current.pendingInterruptedResends);
    nextPending.set(replacement, cleanOriginals);
    this.commit(session, {
      ...current,
      pendingInterruptedResends: nextPending,
    });
  }

  /** true while any of the original interrupted prompt IDs already has an in-flight or uncertain replacement. */
  hasPendingInterruptedResend(
    session: string,
    originalIds: readonly string[],
  ): boolean {
    const current = this.currentState(session);
    if (!current.pendingInterruptedResends.size) return false;
    const wanted = new Set(originalIds.map((id) => id.trim()).filter(Boolean));
    if (!wanted.size) return false;
    for (const originals of current.pendingInterruptedResends.values()) {
      if (originals.some((id) => wanted.has(id))) return true;
    }
    return false;
  }

  /** What the tail read says about the last turn, for a reader that was not there when it failed. */
  noteTurnFailure(session: string, reason: string, at = Date.now()): void {
    const current = this.currentState(session);
    if (current.turnActive || current.turnFailure) return;
    this.commit(session, { ...current, turnFailure: { reason: turnErrorMessage(reason), ts: at, goesOn: true } });
  }

  /** resolve original interrupted prompt IDs once their exact replacement is positively accepted. */
  confirmInterruptedPromptReplacement(
    session: string,
    replacementClientMessageId: string,
  ): void {
    const replacement = replacementClientMessageId.trim();
    if (!replacement) return;
    const current = this.currentState(session);
    const originals = current.pendingInterruptedResends.get(replacement);
    if (!originals?.length) return;
    const nextPending = new Map(current.pendingInterruptedResends);
    nextPending.delete(replacement);
    const nextResolved = new Set(current.resolvedInterruptedPrompts);
    for (const id of originals) nextResolved.add(id);
    const nextReplacements = new Map(current.resolvedInterruptedReplacements);
    nextReplacements.set(replacement, originals);
    this.commit(session, {
      ...current,
      pendingInterruptedResends: nextPending,
      resolvedInterruptedPrompts: nextResolved,
      resolvedInterruptedReplacements: nextReplacements,
    });
  }

  /** clear a pending replacement link when dispatch is rejected/failed without resolving the original. */
  clearInterruptedPromptReplacement(
    session: string,
    replacementClientMessageId: string,
  ): void {
    const replacement = replacementClientMessageId.trim();
    if (!replacement) return;
    const current = this.currentState(session);
    if (!current.pendingInterruptedResends.has(replacement)) return;
    const nextPending = new Map(current.pendingInterruptedResends);
    nextPending.delete(replacement);
    this.commit(session, {
      ...current,
      pendingInterruptedResends: nextPending,
    });
  }

  /** mark Stop-interrupted prompt IDs resolved once auto-resent on the next send. */
  resolveInterruptedPrompts(session: string, ids: readonly string[]): void {
    const clean = ids.map((id) => id.trim()).filter(Boolean);
    if (!clean.length) return;
    const current = this.currentState(session);
    let changed = false;
    const next = new Set(current.resolvedInterruptedPrompts);
    for (const id of clean) {
      if (!next.has(id)) {
        next.add(id);
        changed = true;
      }
    }
    if (!changed) return;
    this.commit(session, {
      ...current,
      resolvedInterruptedPrompts: next,
    });
  }

  isQueueCommandDismissed(session: string, commandId: string): boolean {
    const dismissed = this.dismissedQueueCommands.get(session);
    if (!dismissed) return false;
    const command = this.currentState(session).queueCommands.get(commandId);
    const direct = dismissed.get(commandId);
    // Final per viewer and command ("if I dismiss them...
    // they should be dead on the ui"): no later evidence brings it back.
    if (direct && (!direct.clientMessageId || !command?.clientMessageId ||
        direct.clientMessageId === command.clientMessageId)) return true;
    const clientMessageId = command?.clientMessageId;
    if (!command || !clientMessageId || !hasCurrentQueueCorrelation(command))
      return false;
    for (const [id, marker] of dismissed) {
      const knownClientId =
        marker.clientMessageId ??
        (this.queueOrdering.get(session)?.commands.get(id)?.correlationOwned ===
        true
          ? this.queueOrdering.get(session)?.commands.get(id)?.clientMessageId
          : undefined);
      if (knownClientId === clientMessageId &&
          (!marker.persisted || id === clientMessageId || commandId === clientMessageId)) return true;
    }
    return false;
  }

  applyBatch(
    mutations: readonly NexusSessionStreamMutation[],
    observedOrder?: { session: string; rowIds: readonly string[] },
  ): void {
    if (mutations.length === 0) return;
    const previousOrder = observedOrder
      ? [...this.currentState(observedOrder.session).rows.keys()]
      : [];
    const topLevel = this.batchDepth === 0;
    if (topLevel) {
      this.batchOwnedCollections = new Set();
      this.batchPendingRowFinalize = new Set();
    }
    this.batchDepth += 1;
    try {
      for (const mutation of mutations) this.apply(mutation);
      if (observedOrder && this.batchPendingRowFinalize?.delete(observedOrder.session)) {
        this.finalizeBatchRows(observedOrder.session, true);
      }
      if (topLevel && this.batchPendingRowFinalize && this.batchPendingRowFinalize.size > 0) {
        const pendingSessions = [...this.batchPendingRowFinalize];
        this.batchPendingRowFinalize.clear();
        for (const session of pendingSessions) {
          this.finalizeBatchRows(session, false);
        }
      }
      if (observedOrder) {
        const current = this.currentState(observedOrder.session);
        const batchLiveIds: string[] = [];
        for (const mutation of mutations) {
          if (mutation.op === "upsert" && mutation.row) {
            const id = rowIdentity(mutation.row);
            if (current.rows.has(id)) batchLiveIds.push(id);
          }
        }
        const effectiveOrder = combineObservedRowOrder(
          observedOrder.rowIds.filter((id) => current.rows.has(id)),
          batchLiveIds,
        );
        const rows = orderStreamRowsMap(
          orderRowsByIds(
            current.rows,
            mergeHistoryRowOrder(
              [...(this.canonicalRows.get(observedOrder.session) ?? [])],
              previousOrder.filter((id) => current.rows.has(id)),
              effectiveOrder,
              this.retiredRightAnchors.get(observedOrder.session),
            ),
          ),
          current.deliveryEvents,
        );
        // Commit only a real reorder: an unchanged order is not a new frame.
        const before = [...current.rows.keys()];
        let moved = rows.size !== before.length;
        let index = 0;
        for (const id of rows.keys()) {
          if (moved) break;
          moved = before[index++] !== id;
        }
        if (moved) this.commit(observedOrder.session, { ...current, rows });
      }
    } finally {
      this.batchDepth -= 1;
      if (this.batchDepth === 0) {
        this.batchOwnedCollections = null;
        this.batchPendingRowFinalize = null;
        if (this.batchDirty || this.batchDirtyActivityLanes.size > 0) {
          const dirty = this.batchDirty;
          this.batchDirty = false;
          const dirtyLanes = [...this.batchDirtyLanes];
          this.batchDirtyLanes.clear();
          const dirtyActivityLanes = [...this.batchDirtyActivityLanes];
          this.batchDirtyActivityLanes.clear();
          const compactionDirty = this.batchCompactionDirty;
          this.batchCompactionDirty = false;
          if (dirty) {
            this.notifyBatch(dirtyLanes, compactionDirty, dirtyActivityLanes);
          } else {
            this.notifyLaneActivityBatch(dirtyActivityLanes);
          }
        }
      }
    }
  }

  /** Record the saved-head watermark for closed/parked live rows without
   * deleting them. A later live WS mutation or fresh observe_tail sighting
   * clears the watermark; only a fresh non-unchanged observe_tail paired with
   * strictly newer saved history promotes it to an ordering ceiling. */
  markLiveRowsParked(session: string): void {
    const current = this.sessions.get(session);
    if (!current || current.rows.size === 0) return;
    let parked = this.parkedLiveHeads.get(session);
    const head: NexusLiveSavedCeiling = {
      rootId: current.pactRootId,
      revision: current.pactRevision,
    };
    for (const [id, row] of current.rows) {
      if (row.evidence || current.openRowIds.has(id)) continue;
      if (current.liveSavedCeilings.has(id)) continue;
      if (parked?.has(id)) continue;
      if (!parked) {
        parked = new Map();
        this.parkedLiveHeads.set(session, parked);
      }
      parked.set(id, head);
    }
  }

  /** Promote parked/cached unanchored live rows to non-destructive causal
   * ordering ceilings after a fresh, complete observe_tail proves they are no
   * longer in the live tail and saved history strictly advanced past their
   * parked head. Never deletes any row. */
  promoteParkedLiveCeilings(
    session: string,
    savedHead: NexusLiveSavedCeiling,
    freshLiveIds: ReadonlySet<string>,
  ): void {
    const current = this.sessions.get(session);
    if (!current) return;
    const parked = this.parkedLiveHeads.get(session);
    let nextCeilings: Map<string, NexusLiveSavedCeiling> | null = null;
    const ensureNextCeilings = (): Map<string, NexusLiveSavedCeiling> => {
      if (!nextCeilings) nextCeilings = new Map(current.liveSavedCeilings);
      return nextCeilings;
    };
    for (const id of freshLiveIds) {
      parked?.delete(id);
      if (current.liveSavedCeilings.has(id)) {
        ensureNextCeilings().delete(id);
      }
    }
    if (parked && parked.size > 0 && savedHead.rootId !== null) {
      for (const [id, parkedHead] of [...parked.entries()]) {
        const row = current.rows.get(id);
        if (!row || row.evidence) {
          parked.delete(id);
          continue;
        }
        if (current.openRowIds.has(id) || freshLiveIds.has(id)) continue;
        const savedAdvanced =
          parkedHead.rootId === null ||
          (parkedHead.rootId === savedHead.rootId &&
            parkedHead.revision !== null &&
            savedHead.revision !== null &&
            savedHead.revision > parkedHead.revision);
        if (!savedAdvanced) continue;
        const prev = current.liveSavedCeilings.get(id);
        if (
          !prev ||
          prev.rootId !== parkedHead.rootId ||
          prev.revision !== parkedHead.revision
        ) {
          ensureNextCeilings().set(id, parkedHead);
        }
        parked.delete(id);
      }
      if (parked.size === 0) this.parkedLiveHeads.delete(session);
    }
    if (nextCeilings) {
      this.commit(session, {
        ...current,
        liveSavedCeilings: nextCeilings,
      });
    }
  }

  seed(
    session: string,
    rows: readonly NexusStreamRow[],
    turnActive: boolean,
    startRevision = 0,
    page?: NexusTranscriptPageMeta,
    replaceSettledRows = false,
    observedOrder?: readonly string[],
    liveTurnObserved = false,
  ): void {
    let current = this.currentState(session);
    const seen = this.rememberSaved(session, rows, page?.headRootId ?? null);
    const cutTail = this.cutTails.get(session);
    if (cutTail && page) {
      // The way back to the end: what waited comes after everything that is shown.
      current = { ...current, rows: new Map([...current.rows, ...cutTail.waiting]), openRowIds: new Set([...current.openRowIds, ...cutTail.open]) };
    } else if (cutTail) {
      const shown = current.rows;
      for (const row of rows) {
        if (row.evidence || shown.has(rowIdentity(row)) || liveRowAnchors(row).some((anchor) => seen.has(anchor))) continue;
        holdBack(cutTail, { op: "upsert", session, row }, rowIdentity(row));
      }
      rows = rows.filter((row) => shown.has(rowIdentity(row)));
    }
    const nextRows = new Map<string, NexusStreamRow>();
    const rowRevisions = new Map<string, number>();
    const settledRowRevisions = new Map<string, number>();
    const openRowIds = new Set<string>();
    if (
      page &&
      ((page.headRootId && current.pactRootId && page.headRootId !== current.pactRootId) ||
        replaceSettledRows ||
        page.tailReset)
    ) {
      // A replaced window starts its own front edge.
      this.retiredLiveRows.delete(session);
    }
    for (const row of rows) {
      const id = rowIdentity(row);
      // The live tail still names rows that already left the window's front.
      // Replaying the version that left must not put it back (and evict again).
      if (!current.rows.has(id) && this.isRetiredLiveReplay(session, id, row)) continue;
      const nextRev = current.revision + 1;
      const prior = nextRows.get(id);
      const effective =
        prior &&
        prior.occurrenceId &&
        prior.occurrenceId === row.occurrenceId &&
        prior.tool &&
        row.tool
          ? mergeToolOccurrenceRows(prior, row)
          : row;
      nextRows.set(id, effective);
      rowRevisions.set(id, nextRev);
      if (effective.tool?.status === "running") {
        openRowIds.add(id);
      } else {
        openRowIds.delete(id);
        if (effective.settled === true && effective.sourceSeq != null) {
          settledRowRevisions.set(id, nextRev);
        }
      }
    }
    const holes = new Set<string>();
    if (page) {
      let skipped = false;
      const loaded = new Set([...rows, ...(page.tailReset ? [] : current.rows.values())].flatMap(savedEvidenceAnchors));
      for (const [id, row] of [...nextRows]) {
        const anchors = row.evidence || openRowIds.has(id) || (!page.tailReset && current.rows.has(id)) ? [] : liveRowAnchors(row);
        if (!anchors.some((anchor) => seen.has(anchor)) || anchors.some((anchor) => loaded.has(anchor))) {
          if (skipped && !row.evidence) holes.add(id);
          if (!row.evidence) skipped = false;
          continue;
        }
        skipped = true;
        nextRows.delete(id);
        rowRevisions.delete(id);
        settledRowRevisions.delete(id);
      }
    }
    // A new window keeps the live copies of its own rows: they tell what came after them.
    const pageAnchors = new Set(page?.tailReset ? rows.flatMap(savedEvidenceAnchors) : []);
    const unproven = page?.replacesCache ? new Set<string>() : page?.tailReset
      ? unprovenRows(current.rows, current.openRowIds, seen)
      : null;
    let left = false;
    // Events can arrive while the one-time snapshot invoke is in flight. Live
    // content wins over an opening placeholder from the same update in either order.
    for (const [id, row] of current.rows) {
      const snapshot = nextRows.get(id);
      const prevRev = current.rowRevisions.get(id);
      const wasAffirmativelySettled =
        prevRev !== undefined &&
        !current.openRowIds.has(id) &&
        current.settledRowRevisions.get(id) === prevRev;
      const changedDuringBootstrap =
        (prevRev ?? 0) > startRevision;
      const snapshotIsProvablyNewer =
        snapshot && isSourceNewer(snapshot.sourceSeq, row.sourceSeq);
      const sameLedger =
        !page?.headRootId ||
        !current.pactRootId ||
        page.headRootId === current.pactRootId;
      // A single Gateway update can produce both START and CONTENT. For a
      // proved occurrence the aggregate already includes that first content.
      if (sameLedger && snapshot && row.occurrenceId && row.occurrenceId === snapshot.occurrenceId &&
          row.sourceSeq != null && snapshot.sourceSeq != null && String(row.sourceSeq) === String(snapshot.sourceSeq) &&
          row.role === snapshot.role && (row.channel ?? null) === (snapshot.channel ?? null) &&
          isOpeningPlaceholder(row) && hasStreamContent(snapshot)) {
        if (current.openRowIds.has(id) && !snapshot.settled) openRowIds.add(id);
        continue;
      }
      // A cached recording can paint while the latest read is in flight.
      // Its native records cannot survive replacement of that recording, nor
      // remain above a disjoint tail-first newest page (older pages load on
      // scroll-up via beforeCursor instead of showing a gap divider). On a
      // disjoint tailReset, the live copies of the displaced window's rows are
      // also dropped unless they arrived live during this bootstrap or are
      // still open/running. A live row without a known saved copy stays.
      if (!sameLedger && row.evidence) continue;
      if (unproven && !changedDuringBootstrap && !current.openRowIds.has(id) && !unproven.has(id) &&
          !liveRowAnchors(row).some((anchor) => pageAnchors.has(anchor))) {
        if (!row.evidence && !nextRows.has(id)) left = true;
        continue;
      }
      if (left && unproven && !row.evidence && !nextRows.has(id)) {
        holes.add(id);
        left = false;
      }
      // Settled means native generation ended, not that recording committed.
      // Absence from a bounded/lagging page cannot delete a live-only fact.
      const uncommitted = !sameCanonicalDigest(
        row,
        this.canonicalContent.get(session)?.get(id),
      );
      const continuationMergeCandidate = Boolean(
        snapshot &&
          sameLedger &&
          row.occurrenceId &&
          snapshot.occurrenceId === row.occurrenceId &&
          row.tool &&
          snapshot.tool &&
          (hasContinuationProvenance(row) ||
            hasContinuationProvenance(snapshot)),
      );
      // when PACT catches up and delivers an authoritative recorded row
      // for a live-only tail message sharing the same identity, let the PACT
      // snapshot replace the unrecorded live row in place.
      const snapshotUpgradesToPact = Boolean(
        snapshot?.evidence && !row.evidence && !row.tool,
      );
      if (
        !snapshotUpgradesToPact &&
        !continuationMergeCandidate &&
        (((!replaceSettledRows || uncommitted) && sameLedger) ||
          changedDuringBootstrap ||
          current.openRowIds.has(id)) &&
        (!snapshot ||
          isSourceNewer(row.sourceSeq, snapshot.sourceSeq) ||
          (changedDuringBootstrap && !snapshotIsProvablyNewer))
      ) {
        const keptRev = prevRev ?? current.revision;
        const keptRow =
          snapshot &&
          snapshot.turnEnded === true &&
          !row.turnEnded &&
          !current.openRowIds.has(id) &&
          sameExactTurnEndVersion(row, snapshot, sameLedger)
            ? { ...row, turnEnded: true }
            : row;
        nextRows.set(id, keptRow);
        rowRevisions.set(id, keptRev);
        if (current.openRowIds.has(id)) {
          openRowIds.add(id);
          settledRowRevisions.delete(id);
        } else if (wasAffirmativelySettled) {
          settledRowRevisions.set(id, keptRev);
        } else {
          settledRowRevisions.delete(id);
        }
      } else if (
        snapshot &&
        sameLedger &&
        row.occurrenceId &&
        snapshot.occurrenceId === row.occurrenceId &&
        row.tool &&
        snapshot.tool &&
        (hasContinuationProvenance(row) ||
          hasContinuationProvenance(snapshot) ||
          row.id !== snapshot.id ||
          (!hasNonEmptyToolArgs(snapshot.tool.args) &&
            hasNonEmptyToolArgs(row.tool.args)))
      ) {
        const merged = mergeToolOccurrenceRows(row, snapshot);
        nextRows.set(id, merged);
        if (merged.tool?.status === "running") {
          openRowIds.add(id);
          settledRowRevisions.delete(id);
        } else {
          openRowIds.delete(id);
        }
      } else if (
        snapshot &&
        sameLedger &&
        wasAffirmativelySettled &&
        !openRowIds.has(id) &&
        snapshot.settled !== false &&
        ((typeof row.occurrenceId === "string" &&
          row.occurrenceId.trim().length > 0 &&
          row.occurrenceId === snapshot.occurrenceId) ||
          (row.sourceSeq != null &&
            snapshot.sourceSeq != null &&
            String(snapshot.sourceSeq) === String(row.sourceSeq) &&
            (row.occurrenceId ?? null) === (snapshot.occurrenceId ?? null))) &&
        sameCanonicalContent(row, snapshot)
      ) {
        const snapRev = rowRevisions.get(id);
        if (snapRev !== undefined) settledRowRevisions.set(id, snapRev);
        if (
          row.turnEnded === true &&
          !snapshot.turnEnded &&
          sameExactTurnEndVersion(row, snapshot, sameLedger)
        ) {
          nextRows.set(id, { ...snapshot, turnEnded: true });
        }
      }
    }
    const sameLedger =
      !page?.headRootId || !current.pactRootId ||
      page.headRootId === current.pactRootId;
    if (!sameLedger) this.retiredRightAnchors.delete(session);
    const resetSavedWindow = Boolean(page && (replaceSettledRows || page.tailReset));
    const canonicalIds = new Set<string>(
      sameLedger && !resetSavedWindow
        ? this.canonicalRows.get(session)
        : [],
    );
    if (page) {
      for (const id of page.canonicalRowIds ?? rows.map(rowIdentity)) {
        canonicalIds.add(id);
      }
    }
    orderEvidenceRowIds(canonicalIds, nextRows);
    this.canonicalRows.set(session, canonicalIds);
    if (page) {
      this.rememberCanonicalContent(
        session,
        (page.canonicalContent ?? rows)
          .map((row) => nextRows.get(rowIdentity(row)) ?? row)
          .filter((row) => canonicalIds.has(rowIdentity(row))),
        !sameLedger || resetSavedWindow,
        nextRows,
      );
      if (!sameLedger || resetSavedWindow) {
        this.pageBoundaries.delete(session);
        this.pageAfterBoundaries.delete(session);
      }
      this.rememberPageAfterBoundary(
        session,
        page.canonicalContent ?? rows,
        page.afterCursor,
        false,
      );
      const cut = page.pageCut;
      if (cut && cut.hasBefore && cut.beforeCursor?.rowId) {
        this.rememberPageBoundary(
          session,
          cut.firstRowId,
          cut.beforeCursor,
          true,
          false,
        );
      }
      if (page.pageCuts && page.pageCuts.length > 0) {
        for (const extraCut of page.pageCuts) {
          if (extraCut.hasBefore && extraCut.beforeCursor?.rowId && nextRows.has(extraCut.firstRowId)) {
            this.rememberPageBoundary(
              session,
              extraCut.firstRowId,
              extraCut.beforeCursor,
              true,
              false,
            );
          }
        }
      }
    }
    const retainedIds = [...current.rows.keys()].filter(id => nextRows.has(id));
    const fallbackLiveIds = (page?.liveRowIds ?? rows.map(rowIdentity)).filter(
      (id) => nextRows.has(id),
    );
    const effectiveObservedOrder = observedOrder
      ? combineObservedRowOrder(
          observedOrder.filter((id) => nextRows.has(id)),
          fallbackLiveIds,
        )
      : fallbackLiveIds;
    if (observedOrder) {
      // A retained tail may predate anchored ordering. Place shared live IDs
      // in the backend's proved order; native evidence keeps its own order.
      const shared = effectiveObservedOrder.filter(id => current.rows.has(id) && !canonicalIds.has(id));
      const known = new Set(shared);
      let next = 0;
      for (let index = 0; index < retainedIds.length; index++) {
        if (known.has(retainedIds[index])) retainedIds[index] = shared[next++];
      }
    }
    const orderedRows = orderStreamRowsMap(
      orderRowsByIds(
        nextRows,
        mergeHistoryRowOrder(
          [...canonicalIds],
          retainedIds,
          effectiveObservedOrder,
          this.retiredRightAnchors.get(session),
        ),
      ),
      current.deliveryEvents,
    );
    if (!sameLedger || resetSavedWindow) this.historyGaps.delete(session);
    // One page is one contiguous stretch; whether it joins the saved rows the
    // lane already holds is known only by overlap or adjacent positions.
    if (page) this.recordHistoryPage(session, orderedRows, (id) => Boolean(page.joinsPrevious) || (!page.tailReset && current.rows.has(id)),
      page.canonicalRowIds ?? rows.map(rowIdentity), false);
    const nativeSubmissions = this.observeNativeSubmissions(current, orderedRows.values());
    const liveSavedCeilings = new Map(current.liveSavedCeilings);
    if (unproven?.size) {
      // A kept row that the stream had before a row of the old window belongs above the new one.
      const start = Math.min(...rows.flatMap((row) => row.evidence?.entry?.revision ?? []));
      const oldest = Math.min(...rows.flatMap((row) => row.evidence && row.when > 0 ? row.when : []));
      // What the stream had after a row of the new window is not above it, whatever its clock says.
      const heardIn = [...current.rows].findIndex(([, row]) => liveRowAnchors(row).some((anchor) => pageAnchors.has(anchor)));
      const mayStandAbove = new Set([...current.rows.keys()].slice(0, heardIn < 0 ? undefined : heardIn));
      let above = false;
      for (const [id, row] of [...current.rows].reverse()) {
        const anchors = liveRowAnchors(row);
        if (anchors.some((anchor) => pageAnchors.has(anchor))) above = false;
        else if (anchors.some((anchor) => seen.has(anchor))) above = true;
        else if ((above || (mayStandAbove.has(id) && row.when > 0 && row.when < oldest)) && unproven.has(id) && Number.isFinite(start)) liveSavedCeilings.set(id, { rootId: page?.headRootId ?? null, revision: start - 1 });
      }
    }
    let parked = this.parkedLiveHeads.get(session);
    const waited = page ? firstAfterDropped(cutTail) : undefined;
    if (waited && orderedRows.has(waited)) holes.add(waited);
    for (const id of page?.liveHoles ?? []) if (orderedRows.has(id)) holes.add(id);
    if (parked?.size && page?.markLiveRowsParked !== true) {
      for (const id of this.liveHoles.get(session) ?? []) if (orderedRows.has(id)) holes.add(id);
      // What is heard now follows on the kept copy only where the two share a row.
      const first = rows.find((row) => !row.evidence);
      if (first && !current.rows.has(rowIdentity(first)) && orderedRows.has(rowIdentity(first))) holes.add(rowIdentity(first));
    }
    if (page?.markLiveRowsParked === true) {
      const cachedHead: NexusLiveSavedCeiling = {
        rootId: page.headRootId ?? null,
        revision: page.headRevision ?? null,
      };
      for (const row of rows) {
        if (row.evidence) continue;
        const id = rowIdentity(row);
        if (current.rows.has(id) || openRowIds.has(id) || !orderedRows.has(id)) {
          continue;
        }
        if (liveSavedCeilings.has(id) || parked?.has(id)) continue;
        if (!parked) {
          parked = new Map();
          this.parkedLiveHeads.set(session, parked);
        }
        parked.set(id, cachedHead);
      }
    } else {
      for (const row of rows) {
        if (row.evidence) continue;
        const id = rowIdentity(row);
        parked?.delete(id);
        liveSavedCeilings.delete(id);
      }
    }
    const keptBack = Boolean(current.readFurtherUp && (!page || page.keepsReader)) && this.keepBack(session, this.currentState(session).rows, orderedRows, openRowIds, rowRevisions);
    const seedEvictedRows: Array<[string, NexusStreamRow]> = [];
    const seedCanonical = this.canonicalRows.get(session);
    let seedEvictedSaved = false;
    let seedEvictedEvidence = false;
    trimRows(orderedRows, rowRevisions, openRowIds, this.rowLimit(session), "front", page ? new Set(rows.map(rowIdentity)) : undefined, (evicted, row) => {
      seedEvictedRows.push([evicted, row]);
      if (row.evidence) seedEvictedEvidence = true;
      if (row.evidence || seedCanonical?.has(evicted)) seedEvictedSaved = true;
      settledRowRevisions.delete(evicted);
      liveSavedCeilings.delete(evicted);
      parked?.delete(evicted);
    });
    const seedBeforeBase = page ? page.beforeCursor : current.beforeCursor;
    const seedHasBeforeBase = page ? page.hasBefore : current.hasBefore;
    const seedSyntheticBase = page
      ? Boolean(page.beforeCursorSynthetic)
      : Boolean(current.beforeCursorSynthetic);
    const seedHasFreshPageCursor = Boolean(
      page &&
        page.hasBefore &&
        page.beforeCursor?.rowId &&
        page.beforeCursor !== current.beforeCursor &&
        !page.beforeCursorSynthetic,
    );
    const seedTrimmedCursor = this.reconcileBeforeCursorAfterFrontTrim(
      session,
      orderedRows,
      rowRevisions,
      openRowIds,
      seedEvictedRows,
      seedEvictedSaved,
      seedEvictedEvidence,
      seedBeforeBase,
      seedHasBeforeBase,
      seedSyntheticBase,
      liveSavedCeilings,
      (extraEvicted) => {
        settledRowRevisions.delete(extraEvicted);
        liveSavedCeilings.delete(extraEvicted);
        parked?.delete(extraEvicted);
      },
      seedHasFreshPageCursor,
      Boolean(page && !current.readFurtherUp && rows.some((row) => Boolean(row.evidence)) && seedHasBeforeBase),
    );
    for (const id of [...liveSavedCeilings.keys()]) {
      if (!orderedRows.has(id) || orderedRows.get(id)?.evidence) {
        liveSavedCeilings.delete(id);
      }
    }
    if (page && !keptBack) this.cutTails.delete(session);
    if (page?.tailReset) {
      this.filled.delete(session);
      // What has just been heard comes after everything that was kept.
      const heard = left ? rows.find((row) => !row.evidence && orderedRows.has(rowIdentity(row))) : undefined;
      if (heard) holes.add(rowIdentity(heard));
      this.liveHoles.set(session, holes);
    } else if (holes.size) this.liveHoles.set(session, new Set([...(this.liveHoles.get(session) ?? []), ...holes]));
    if (parked) {
      for (const id of [...parked.keys()]) {
        if (!orderedRows.has(id) || orderedRows.get(id)?.evidence) {
          parked.delete(id);
        }
      }
      if (parked.size === 0) this.parkedLiveHeads.delete(session);
    }
    this.bumpArtifactRevision(session);
    this.bumpInboxRevision(session);
    this.bumpTimelineRevision(session);
    this.commit(session, {
      ...current,
      rows: orderedRows,
      nativeSubmissions,
      rowRevisions,
      settledRowRevisions,
      liveSavedCeilings,
      openRowIds,
      hasBefore: seedTrimmedCursor.hasBefore,
      hasAfter: keptBack || (page ? Boolean(page.hasAfter) : current.hasAfter),
      loadingBefore: false,
      beforeCursor: seedTrimmedCursor.beforeCursor,
      beforeCursorSynthetic: seedTrimmedCursor.beforeCursorSynthetic,
      afterCursor: page && !keptBack ? (page.afterCursor ?? null) : current.afterCursor,
      pactRootId: page ? (page.headRootId ?? null) : current.pactRootId,
      pactRevision: page ? (page.headRevision ?? null) : current.pactRevision,
      ...(keptBack ? { waitingMessages: this.cutTails.get(session)!.messages.size } : cutTail ? { waitingMessages: page ? 0 : cutTail.messages.size } : {}),
      ...(page?.tailReset ? { gapFailed: false } : {}),
      turnActive:
        current.revision > startRevision ? current.turnActive : turnActive,
      ...(liveTurnObserved
        ? { activityRevision: current.activityRevision + 1 }
        : {}),
    });
  }

  setHistoryLoading(session: string, loadingBefore: boolean): void {
    const current = this.currentState(session);
    if (current.loadingBefore === loadingBefore) return;
    this.commit(session, { ...current, loadingBefore });
  }

  /**
   * Retain the last verified viewport while discarding only cursor lineage.
   * The next read is therefore one bounded latest-page rebase, not another
   * request with an anchor PACT has already rejected.
   */
  invalidatePactCursors(session: string): void {
    const current = this.currentState(session);
    this.commit(session, {
      ...current,
      hasBefore: false,
      hasAfter: false,
      loadingBefore: false,
      beforeCursor: null,
      beforeCursorSynthetic: false,
      afterCursor: null,
    });
  }

  prependPage(
    session: string,
    rows: readonly NexusStreamRow[],
    page: NexusTranscriptPageMeta,
    /** Fills a gap below live rows. The oldest of those make room, not the end of the chat. */
    fillsGap = false,
  ): boolean {
    const current = this.currentState(session);
    if (
      current.pactRootId &&
      page.headRootId &&
      current.pactRootId !== page.headRootId
    ) {
      this.commit(session, { ...current, loadingBefore: false });
      return false;
    }
    this.rememberSaved(session, rows, page.headRootId ?? null);
    const combined = new Map<string, NexusStreamRow>();
    const rowRevisions = new Map(current.rowRevisions);
    const settledRowRevisions = new Map(current.settledRowRevisions);
    const openRowIds = new Set(current.openRowIds);
    for (const row of rows) {
      const id = rowIdentity(row);
      const existing = combined.get(id);
      const effective =
        existing &&
        existing.occurrenceId &&
        existing.occurrenceId === row.occurrenceId &&
        existing.tool &&
        row.tool
          ? mergeToolOccurrenceRows(existing, row)
          : row;
      combined.set(id, effective);
      if (!current.rows.has(id)) {
        rowRevisions.set(id, current.revision + 1);
      }
      if (effective.tool?.status === "running") openRowIds.add(id);
      else if (effective.tool) openRowIds.delete(id);
    }
    // The already-mounted WebStream/current page is the authoritative overlay,
    // while split tool continuations preserve original args/name/when plus final result.
    for (const [id, row] of current.rows) {
      const older = combined.get(id);
      if (
        older &&
        older.occurrenceId &&
        older.occurrenceId === row.occurrenceId &&
        older.tool &&
        row.tool
      ) {
        const merged = mergeToolOccurrenceRows(older, row);
        combined.set(id, merged);
        if (merged.tool?.status === "running") openRowIds.add(id);
        else openRowIds.delete(id);
      } else {
        combined.set(id, row);
      }
    }
    const currentCanonical = this.canonicalRows.get(session) ?? new Set<string>();
    const canonicalIds = new Set([
      ...rows.map(rowIdentity).filter((id) => !currentCanonical.has(id)),
      ...currentCanonical,
    ]);
    orderEvidenceRowIds(canonicalIds, combined);
    this.canonicalRows.set(session, canonicalIds);
    this.rememberCanonicalContent(
      session,
      rows.map((row) => combined.get(rowIdentity(row)) ?? row),
      false,
      combined,
    );
    const cut = page.pageCut;
    if (cut && cut.hasBefore && cut.beforeCursor?.rowId) {
      this.rememberPageBoundary(
        session,
        cut.firstRowId,
        cut.beforeCursor,
        true,
        false,
      );
    }
    this.rememberPageAfterBoundary(session, rows, page.afterCursor, false);
    const orderedRows = orderStreamRowsMap(
      orderRowsByIds(
        combined,
        mergeHistoryRowOrder([...canonicalIds], [...current.rows.keys()]),
      ),
      current.deliveryEvents,
    );
    // A backward page ends where the window it was read before begins.
    this.recordHistoryPage(session, orderedRows, (id) => current.rows.has(id), rows.map(rowIdentity), true);
    // Paging back moves the window top up: rows retired off it may return.
    this.retiredLiveRows.delete(session);
    // A bounded backward evidence read must keep the requested older window.
    // Prefer evicting newer committed evidence, never open/live aggregates.
    // While an unread stretch separates two saved windows, the page is filling
    // that stretch from below: evict the oldest window's top instead, so the
    // newest rows (the ones being read) never drop out under the reader.
    const nativeSubmissions = this.observeNativeSubmissions(current, orderedRows.values());
    let liveSavedCeilings = current.liveSavedCeilings;
    const cutTail: CutTail = this.cutTails.get(session) ?? { waiting: new Map(), open: new Set(), messages: new Set() };
    // "Before that saved row" says too little once earlier ones are there: from then on its own time places a row.
    const latest = Math.max(0, ...rows.map((row) => row.evidence ? row.when : 0));
    for (const [id] of [...liveSavedCeilings]) {
      const when = orderedRows.get(id)?.when ?? 0;
      if (when <= 0 || when >= latest) continue;
      const next = new Map(liveSavedCeilings);
      next.delete(id);
      liveSavedCeilings = next;
    }
    const leftSaved: NexusStreamRow[] = [];
    const before = [...orderedRows];
    // Under somebody who reads further up, what stands last makes room, live or saved. Else the saved
    // rows would leave from between the live ones, and reading one gap would open another.
    const gaveUp = Boolean(current.readFurtherUp) && this.giveUpLast(cutTail, orderedRows, new Set(rows.map(rowIdentity)), openRowIds, this.rowLimit(session),
      this.savedSeen.get(session)?.anchors, (evicted) => {
        rowRevisions.delete(evicted);
        settledRowRevisions.delete(evicted);
        this.parkedLiveHeads.get(session)?.delete(evicted);
        if (liveSavedCeilings.has(evicted)) {
          liveSavedCeilings = new Map(liveSavedCeilings);
          (liveSavedCeilings as Map<string, NexusLiveSavedCeiling>).delete(evicted);
        }
      });
    const evictedEvidence = trimRows(
      orderedRows,
      rowRevisions,
      openRowIds,
      this.rowLimit(session),
      fillsGap ? "oldest live" : rows.some(row => Boolean(row.evidence)) &&
        historyBreakIds(orderedRows, this.historyGaps.get(session)).size === 0 ? "newest saved" : "front",
      undefined,
      (evicted, row) => {
        if (row.evidence) leftSaved.push(row);
        settledRowRevisions.delete(evicted);
        this.parkedLiveHeads.get(session)?.delete(evicted);
        if (liveSavedCeilings.has(evicted)) {
          const next = new Map(liveSavedCeilings);
          next.delete(evicted);
          liveSavedCeilings = next;
        }
      },
    );
    if (orderedRows.size < before.length) this.markLiveHoles(session, before, orderedRows);
    let tailCursor: NexusStreamCursor | null = null;
    if (evictedEvidence || gaveUp) {
      this.markHoles(session, orderedRows, leftSaved);
      tailCursor = this.resolveTailEvictionCursor(
        session,
        before,
        orderedRows,
        canonicalIds,
        cutTail.next,
        current.afterCursor,
        page.afterCursor,
      );
      this.cutTails.set(session, { ...cutTail, next: tailCursor });
    }
    this.commit(session, {
      ...current,
      rows: orderedRows,
      nativeSubmissions,
      rowRevisions,
      settledRowRevisions,
      liveSavedCeilings,
      openRowIds,
      hasBefore: page.hasBefore,
      loadingBefore: false,
      beforeCursor: page.beforeCursor,
      beforeCursorSynthetic: false,
      ...(evictedEvidence || gaveUp ? { hasAfter: true, afterCursor: tailCursor } : {}),
      ...(gaveUp ? { waitingMessages: cutTail.messages.size } : {}),
      pactRootId: page.headRootId ?? current.pactRootId,
      pactRevision: rows.some(row => row.evidence) && page.headRevision != null && current.pactRevision != null
        ? Math.max(page.headRevision, current.pactRevision) : page.headRevision ?? current.pactRevision,
    });
    return true;
  }

  /** Rows that no recording holds, put to their neighbours in `order`. Pages, cursors and recorded rows stay as they are. */
  placeLiveRows(session: string, placed: readonly NexusStreamRow[], order: readonly string[]): void {
    const current = this.currentState(session);
    const added = placed.filter(row => !current.rows.has(rowIdentity(row)));
    if (!added.length || current.rows.size + added.length > SESSION_STREAM_ROW_LIMIT) return;
    const rows = new Map(current.rows);
    const rowRevisions = new Map(current.rowRevisions);
    for (const row of added) {
      rows.set(rowIdentity(row), row);
      rowRevisions.set(rowIdentity(row), current.revision + 1);
    }
    if (added.some(isInboxCandidateRow)) this.bumpInboxRevision(session);
    if (added.some(isTimelineCandidateRow)) this.bumpTimelineRevision(session);
    this.commit(session, { ...current, rowRevisions, rows: orderStreamRowsMap(orderRowsByIds(rows,
      mergeHistoryRowOrder([...this.canonicalRows.get(session) ?? []], [...current.rows.keys()], order)), current.deliveryEvents) });
  }

  appendPage(
    session: string,
    rows: readonly NexusStreamRow[],
    page: NexusTranscriptPageMeta,
  ): boolean {
    let current = this.currentState(session);
    const cutTail = this.cutTails.get(session);
    // The gap closes: what waited comes after the last of the page.
    if (cutTail && !page.hasAfter) {
      current = { ...current, rows: new Map([...current.rows, ...cutTail.waiting]), openRowIds: new Set([...current.openRowIds, ...cutTail.open]) };
    }
    if (
      current.pactRootId &&
      page.headRootId &&
      current.pactRootId !== page.headRootId
    ) {
      return false;
    }
    this.rememberSaved(session, rows, page.headRootId ?? null);
    const combined = new Map(current.rows);
    const rowRevisions = new Map(current.rowRevisions);
    const settledRowRevisions = new Map(current.settledRowRevisions);
    const openRowIds = new Set(current.openRowIds);
    let artifactsChanged = false;
    let inboxChanged = false;
    let timelineChanged = false;
    for (const row of rows) {
      const id = rowIdentity(row);
      if (isInboxCandidateRow(row) || isInboxCandidateRow(combined.get(id))) inboxChanged = true;
      if (isTimelineCandidateRow(row) || isTimelineCandidateRow(combined.get(id))) timelineChanged = true;
      const existing = combined.get(id);
      if (
        existing &&
        existing.occurrenceId &&
        existing.occurrenceId === row.occurrenceId &&
        existing.tool &&
        row.tool
      ) {
        const merged = mergeToolOccurrenceRows(existing, row);
        combined.set(id, merged);
        rowRevisions.set(id, current.revision + 1);
        settledRowRevisions.delete(id);
        if (merged.tool?.status === "running") openRowIds.add(id);
        else openRowIds.delete(id);
      } else if (
        !existing ||
        !isSourceNewer(existing.sourceSeq, row.sourceSeq) ||
        (!existing.text && Boolean(row.text))
      ) {
        combined.set(id, row);
        rowRevisions.set(id, current.revision + 1);
        settledRowRevisions.delete(id);
        if (row.tool?.status === "running") openRowIds.add(id);
        else if (row.tool) openRowIds.delete(id);
      }
      artifactsChanged ||= Boolean(row.tool);
    }
    const canonicalIds = new Set([
      ...(this.canonicalRows.get(session) ?? []),
      ...rows.map(rowIdentity),
    ]);
    orderEvidenceRowIds(canonicalIds, combined);
    this.canonicalRows.set(session, canonicalIds);
    this.rememberCanonicalContent(session, rows, false, combined);
    const cut = page.pageCut;
    if (cut && cut.hasBefore && cut.beforeCursor?.rowId) {
      this.rememberPageBoundary(
        session,
        cut.firstRowId,
        cut.beforeCursor,
        true,
        false,
      );
    }
    this.rememberPageAfterBoundary(session, rows, page.afterCursor, false);
    const orderedRows = orderStreamRowsMap(
      orderRowsByIds(
        combined,
        mergeHistoryRowOrder([...canonicalIds], [...current.rows.keys()]),
      ),
      current.deliveryEvents,
    );
    // A forward page starts where the saved rows it was read after end.
    this.recordHistoryPage(session, orderedRows, () => true, rows.map(rowIdentity), false);
    const nativeSubmissions = this.observeNativeSubmissions(current, orderedRows.values());
    let liveSavedCeilings = current.liveSavedCeilings;
    const appendEvictedRows: Array<[string, NexusStreamRow]> = [];
    let appendEvictedSaved = false;
    let appendEvictedEvidence = false;
    trimRows(orderedRows, rowRevisions, openRowIds, this.rowLimit(session), "front", undefined, (evicted, row) => {
      appendEvictedRows.push([evicted, row]);
      if (isInboxCandidateRow(row)) inboxChanged = true;
      if (isTimelineCandidateRow(row)) timelineChanged = true;
      if (row.evidence) appendEvictedEvidence = true;
      if (row.evidence || canonicalIds.has(evicted)) appendEvictedSaved = true;
      settledRowRevisions.delete(evicted);
      this.parkedLiveHeads.get(session)?.delete(evicted);
      if (liveSavedCeilings.has(evicted)) {
        const next = new Map(liveSavedCeilings);
        next.delete(evicted);
        liveSavedCeilings = next;
      }
    });
    const appendTrimmedCursor = this.reconcileBeforeCursorAfterFrontTrim(
      session,
      orderedRows,
      rowRevisions,
      openRowIds,
      appendEvictedRows,
      appendEvictedSaved,
      appendEvictedEvidence,
      current.beforeCursor,
      current.hasBefore,
      Boolean(current.beforeCursorSynthetic),
      liveSavedCeilings,
      (extraEvicted) => {
        settledRowRevisions.delete(extraEvicted);
        this.parkedLiveHeads.get(session)?.delete(extraEvicted);
        if (liveSavedCeilings.has(extraEvicted)) {
          const next = new Map(liveSavedCeilings);
          next.delete(extraEvicted);
          liveSavedCeilings = next;
        }
      },
    );
    const waited = page.hasAfter ? undefined : firstAfterDropped(cutTail);
    if (waited && orderedRows.has(waited)) this.liveHoles.set(session, new Set([...(this.liveHoles.get(session) ?? []), waited]));
    if (cutTail && page.hasAfter) cutTail.next = page.afterCursor;
    else this.cutTails.delete(session);
    if (artifactsChanged) this.bumpArtifactRevision(session);
    if (inboxChanged) this.bumpInboxRevision(session);
    if (timelineChanged) this.bumpTimelineRevision(session);
    this.commit(session, {
      ...current,
      rows: orderedRows,
      nativeSubmissions,
      rowRevisions,
      settledRowRevisions,
      liveSavedCeilings,
      openRowIds,
      hasBefore: appendTrimmedCursor.hasBefore,
      beforeCursor: appendTrimmedCursor.beforeCursor,
      beforeCursorSynthetic: appendTrimmedCursor.beforeCursorSynthetic,
      ...(cutTail && !page.hasAfter ? { waitingMessages: 0 } : {}),
      hasAfter: Boolean(page.hasAfter),
      afterCursor: page.afterCursor ?? current.afterCursor,
      pactRootId: page.headRootId ?? current.pactRootId,
      pactRevision: page.headRevision ?? current.pactRevision,
    });
    return true;
  }

  apply(mutation: NexusSessionStreamMutation): void {
    this.turnCause = mutation.op + (mutation.observation ? ` ${mutation.observation.state} ${mutation.observation.revision ?? ""}` : "") +
      (mutation.forceClearIdle ? " idle" : "");
    try {
      this.applyMutation(mutation);
    } finally {
      this.turnCause = "read";
    }
  }

  private applyMutation(mutation: NexusSessionStreamMutation): void {
    if (!mutation.session) return;
    if (
      mutation.op === "transcript_updated" ||
      mutation.op === "cursor_reset" ||
      mutation.op === "session_model" ||
      mutation.op === "agent_lifecycle"
    ) {
      return;
    }
    const laneKey = mutation.laneKey?.trim() || mutation.session;
    if (laneKey !== mutation.session) {
      mutation = { ...mutation, session: laneKey, laneKey };
    }
    let current = this.currentState(mutation.session);
    const dropQueueMutation = (reason: string) => {
      emitChatStreamLog({
        event: "chat.queue.mutation_dropped",
        level: "warn",
        outcome: "skip",
        sessionId: mutation.session,
        summary: `dropped queue mutation (${mutation.op}: ${reason})`,
        data: { op: mutation.op, reason },
      });
    };
    const inspection = mutation.op === "queue_inspection";
    if (
      inspection &&
      (mutation.correlationCurrent !== true ||
        mutation.command?.correlationOwned !== true ||
        mutation.command.sessionId !== current.runtimeSessionId ||
        !Number.isSafeInteger(mutation.queueSequence) ||
        (mutation.queueSequence ?? 0) <= 0 ||
        !Number.isSafeInteger(mutation.queueRevision) ||
        (mutation.queueRevision ?? 0) <= 0 ||
        (mutation.queueSequence ?? 0) <
          this.queueOrder(mutation.session).snapshotSequence ||
        (mutation.command.sequence ?? 0) <= 0 ||
        (mutation.command.sequence ?? 0) > (mutation.queueSequence ?? 0))
    ) {
      dropQueueMutation("invalid_inspection");
      return;
    }
    // Strip any caller-supplied store-internal interruptionEvidence before gating.
    if ("interruptionEvidence" in mutation) {
      const { interruptionEvidence: _ignored, ...rest } = mutation;
      mutation = rest;
    }
    if (
      mutation.op === "queue_snapshot" ||
      mutation.op === "queue_transition" ||
      inspection
    ) {
      const commands =
        mutation.op === "queue_snapshot"
          ? (mutation.commands ?? [])
          : mutation.command
            ? [mutation.command]
            : [];
      const batch = new Map<string, string>();
      const reverseBatch = new Map<string, string>();
      const seenCommands = new Set<string>();
      for (const command of commands) {
        if (seenCommands.has(command.commandId)) {
          dropQueueMutation("duplicate_command_id");
          return;
        }
        seenCommands.add(command.commandId);
        const clientId = command.clientMessageId;
        if (!clientId) continue;
        if (
          command.sessionId &&
          current.runtimeSessionId &&
          command.sessionId !== current.runtimeSessionId
        ) {
          dropQueueMutation("session_id_mismatch");
          return;
        }
        const known = [...current.queueCommands.values()].find(
          (entry) =>
            entry.state !== "saving" &&
            entry.correlationOwned === true &&
            entry.clientMessageId === clientId,
        );
        if (
          known &&
          known.commandId !== command.commandId &&
          command.state !== "saving" &&
          (command.sequence ?? 0) > 0
        ) {
          dropQueueMutation("conflicting_client_message_id");
          return;
        }
        if (batch.has(clientId) && batch.get(clientId) !== command.commandId) {
          dropQueueMutation("batch_client_id_collision");
          return;
        }
        const knownCommand = current.queueCommands.get(command.commandId);
        if (
          knownCommand?.correlationOwned === true &&
          knownCommand.clientMessageId &&
          knownCommand.clientMessageId !== clientId
        ) {
          dropQueueMutation("owned_command_client_id_mismatch");
          return;
        }
        if (
          reverseBatch.has(command.commandId) &&
          reverseBatch.get(command.commandId) !== clientId
        ) {
          dropQueueMutation("batch_command_id_collision");
          return;
        }
        batch.set(clientId, command.commandId);
        reverseBatch.set(command.commandId, clientId);
      }
      const interruptionEvidence: NexusQueueCommand[] = [];
      const normalized = commands.map((command) => {
        const known = current.queueCommands.get(command.commandId);
        const terminalSnapshot =
          mutation.op === "queue_snapshot" &&
          ["completed", "failed", "cancelled"].includes(command.state);
        const terminalSnapshotCurrent =
          !terminalSnapshot ||
          (Number.isSafeInteger(mutation.queueSequence) &&
            (mutation.queueSequence ?? 0) > 0 &&
            (mutation.queueSequence ?? 0) >= current.queueSequence &&
            Number.isSafeInteger(mutation.queueRevision) &&
            (mutation.queueRevision ?? 0) > 0 &&
            Number.isSafeInteger(command.sequence) &&
            (command.sequence ?? 0) > 0 &&
            Number.isSafeInteger(command.revision) &&
            (command.revision ?? 0) > 0);
        if (terminalSnapshotCurrent) interruptionEvidence.push(command);
        const owned =
          (known?.correlationOwned === true &&
            (!command.clientMessageId ||
              known.clientMessageId === command.clientMessageId)) ||
          (terminalSnapshotCurrent &&
            mutation.correlationCurrent === true &&
            command.correlationOwned === true);
        const previousUncertainty =
          known ??
          (owned && command.clientMessageId
            ? [...current.queueCommands.values()].find(
                (entry) =>
                  entry.clientMessageId === command.clientMessageId &&
                  entry.correlationOwned !== false &&
                  !entry.sequence &&
                  (entry.state === "saving" || entry.state === "failed"),
              )
            : undefined);
        const deliveryEvidence =
          command.state === "failed" && command.errorCode === undefined
            ? (previousUncertainty?.deliveryEvidence ??
              command.deliveryEvidence)
            : command.deliveryEvidence;
        return {
          ...command,
          ...(owned
            ? { correlationOwned: true }
            : command.correlationOwned !== undefined
              ? { correlationOwned: false }
              : {}),
          ...((command.sequence ?? 0) > 0 ? { deliveryEvidence } : {}),
          ...(command.state === "failed" && command.errorCode === -32011
            ? { deliveryEvidence: "terminal_uncertain" as const }
            : {}),
        };
      });
      mutation =
        mutation.op === "queue_snapshot"
          ? { ...mutation, commands: normalized, interruptionEvidence }
          : { ...mutation, command: normalized[0], interruptionEvidence };
      const dismissed = this.dismissedQueueCommands.get(mutation.session);
      if (dismissed) {
        for (const command of normalized) {
          if (command.correlationOwned !== true || !command.clientMessageId)
            continue;
          for (const [id, previous] of current.queueCommands) {
            if (dismissed.has(id) && sameQueueCommand(previous, command)) {
              dismissed.set(id, {
                ...dismissed.get(id)!,
                clientMessageId: command.clientMessageId,
              });
            }
          }
        }
      }
    }
    if (
      mutation.runtimeSessionId &&
      current.runtimeSessionId &&
      mutation.runtimeSessionId !== current.runtimeSessionId
    ) {
      return;
    }
    const sourceIdentity = mutationIdentity(mutation);
    if (sourceIdentity && current.seenSourceEvents.has(sourceIdentity)) {
      return;
    }
    const commitSeen = () =>
      sourceIdentity
        ? this.addSeenSourceEvent(current.seenSourceEvents, sourceIdentity)
        : current.seenSourceEvents;
    if (mutation.op === "command_receipt") {
      if (
        !current.runtimeSessionId ||
        !mutation.runtimeSessionId ||
        mutation.runtimeSessionId !== current.runtimeSessionId ||
        mutation.sessionId !== current.runtimeSessionId
      ) {
        return;
      }
      const receipt = parseTerminalCommandReceipt(mutation);
      if (!receipt) return;
      const known = current.queueCommands.get(receipt.commandId);
      if (
        ["harness.prompt", "harness.steer"].includes(receipt.commandKind) &&
        (!known ||
          known.correlationOwned !== true ||
          known.clientMessageId !== receipt.clientId)
      )
        return;
      const receiptKey = JSON.stringify([
        mutation.laneKey ?? current.runtimeSessionId,
        receipt.clientId,
      ]);
      const previous = this.terminalReceipts.get(receiptKey);
      if (previous) {
        if (JSON.stringify(previous) !== JSON.stringify(receipt)) return;
        return;
      }
      if (this.terminalReceipts.size >= 128) {
        const oldest = this.terminalReceipts.keys().next().value;
        if (typeof oldest === "string") this.terminalReceipts.delete(oldest);
      }
      this.terminalReceipts.set(receiptKey, receipt);
      const commandReceipts = new Map(current.commandReceipts);
      if (commandReceipts.size >= 128) {
        const oldest = commandReceipts.keys().next().value;
        if (typeof oldest === "string") commandReceipts.delete(oldest);
      }
      commandReceipts.set(receiptKey, receipt);
      const ordering = this.queueOrder(mutation.session);
      const queueCommands = new Map(current.queueCommands);
      let queueTerminal: NexusQueueCommand | undefined;
      if (
        known?.correlationOwned === true &&
        known.clientMessageId === receipt.clientId &&
        known.sessionId === receipt.sessionId &&
        ["harness.prompt", "harness.steer"].includes(receipt.commandKind) &&
        receipt.seq >= (known.sequence ?? 0) &&
        receipt.revision >= (known.revision ?? 0)
      ) {
        const receiptProvesDelivered =
          receipt.commandKind === "harness.prompt" &&
          (receipt.result as { delivered?: unknown } | undefined)?.delivered ===
            true;
        const preservedNativeQueued = applyReceiptOnlyCompletionProvenance(
          ordering,
          known,
          receipt.commandId,
          receipt.state,
          receipt.seq,
          receipt.revision,
          receiptProvesDelivered,
        );
        queueTerminal = {
          ...known,
          state: receipt.state,
          sequence: receipt.seq,
          revision: receipt.revision,
          error: receipt.error?.message,
          errorCode: receipt.error?.code,
          deliveryEvidence:
            receipt.state === "failed" && receipt.error?.code === -32011
              ? "terminal_uncertain"
              : undefined,
        };
        if (preservedNativeQueued) {
          queueTerminal.nativeQueued = true;
        } else {
          delete queueTerminal.nativeQueued;
        }
        queueCommands.set(receipt.commandId, queueTerminal);
        rememberQueueEvidence(ordering, queueTerminal, receipt.seq);
      }
      this.commit(mutation.session, {
        ...current,
        seenSourceEvents: commitSeen(),
        commandReceipts,
        queueCommands,
      });
      this.sealBatchSnapshots();
      try {
        this.notifyPromptRejected(mutation.session, queueTerminal, current.runtimeSessionId);
        this.onCommandReceipt?.({
          session: mutation.session,
          ...(mutation.laneKey ? { laneKey: mutation.laneKey } : {}),
          ...receipt,
        });
      } finally {
        this.sealBatchSnapshots();
      }
      return;
    }
    if (mutation.op === "compaction_state") {
      if (mutation.state === "cleared") {
        const lostObservation = mutation.reason === "disconnect" ||
          mutation.reason === "resync" || mutation.reason === "reset";
        const evidence = current.nativeTurnEvidence;
        const { active, lastCompleted } = current.compaction;
        const keyed = mutation.compaction;
        if (keyed && (keyed.phase !== "cleared" ||
          typeof keyed.operationId !== "string" || !keyed.operationId.trim() ||
          (keyed.source != null && typeof keyed.source !== "string"))) return;
        const episode = lostObservation ? null : keyed ?? active;
        const display = active ?? lastCompleted;
        const clearDisplay = display && (!keyed || sameCompactionKey(keyed, display));
        const clearIdleProof = lostObservation && (current.turnEndRevision || evidence?.liveIdleRevision);
        if (keyed && !lostObservation) this.rememberEndedCompaction(mutation.session, keyed as NexusCompactionKey);
        if (!episode && !clearDisplay && !clearIdleProof) return;
        this.commit(mutation.session, {
          ...current,
          seenSourceEvents: commitSeen(),
          compaction: clearDisplay ? EMPTY_COMPACTION_STATE : current.compaction,
          turnEndRevision: lostObservation ? 0 : current.turnEndRevision,
          nativeTurnEvidence: lostObservation && evidence
            ? { ...evidence, liveIdleRevision: 0 } : evidence,
        });
        if (episode) {
          const detail = typeof mutation.detail === "string" ? mutation.detail.trim().slice(0, 500) : "";
          this.onCompactionObserved?.(mutation.session, { kind: "cleared", episode, detail });
        }
        return;
      }
      const episode = normalizeCompactionEpisode(mutation.compaction);
      if (!episode) return;
      if (mutation.state === "active" && episode.phase === "started") {
        const previous = current.compaction.active ?? current.compaction.lastCompleted;
        if (sameCompactionKey(episode, previous)) return;
        if (this.compactionEnded(mutation.session, episode)) return;
        const stamped: NexusCompactionEpisode = {
          ...episode,
          startedEpoch: nextCompactionEpoch(),
        };
        this.commit(mutation.session, {
          ...current,
          seenSourceEvents: commitSeen(),
          compaction: { active: stamped, lastCompleted: null },
        });
        if (mutation.compactionStartObserved !== false) {
          this.onCompactionObserved?.(mutation.session, {
            kind: "started", episode: stamped, revision: current.revision + 1,
            receiveSequence: mutation.compactionReceiveSequence,
          });
        }
        return;
      }
      if (mutation.state === "completed" && episode.phase === "ended") {
        this.rememberEndedCompaction(mutation.session, episode);
        const active = current.compaction.active;
        if (!active || !sameCompactionKey(episode, active)) {
          // Across an observation gap the request can still recognize its key.
          // Leave the display alone unless this ends its active episode.
          this.onCompactionObserved?.(mutation.session, { kind: "ended", episode });
          return;
        }
        const merged: NexusCompactionEpisode = {
          ...active,
          ...episode,
          phase: "ended",
          trigger: episode.trigger ?? active.trigger ?? null,
          vendorVersion: episode.vendorVersion ?? active.vendorVersion ?? null,
          clientMessageId: episode.clientMessageId ?? active.clientMessageId ?? null,
          startedAt: episode.startedAt ?? active.startedAt ?? null,
          ...(episode.preTokens != null
            ? { preTokens: episode.preTokens }
            : active.preTokens != null
              ? { preTokens: active.preTokens }
              : {}),
          ...(episode.postTokens != null
            ? { postTokens: episode.postTokens }
            : active.postTokens != null
              ? { postTokens: active.postTokens }
              : {}),
          observedAtMs: Date.now(),
        };
        this.commit(mutation.session, {
          ...current,
          seenSourceEvents: commitSeen(),
          compaction: { active: null, lastCompleted: merged },
        });
        this.onCompactionObserved?.(mutation.session, { kind: "ended", episode: merged });
        return;
      }
      return;
    }
    if (mutation.op === "delivery_status") {
      const told = mutation.delivery;
      if (!told || typeof told !== "object") return;
      const delivery = told.kind === "proxy_error" && told.status === 413
        ? { ...told, reason: "The provider rejected this request because it was too large (413). Compact the chat or send fewer pictures." }
        : typeof told.reason === "string" ? { ...told, reason: turnErrorMessage(told.reason) } : told;
      const stage = deliveryStatusStage(delivery);
      const clientIds = deliveryStatusClientIds(delivery);
      const sid = current.runtimeSessionId ?? mutation.runtimeSessionId;
      const wrongLane = (delivery.sessionId && sid && delivery.sessionId !== sid) ||
        (delivery.agentId && mutation.agentId && delivery.agentId !== mutation.agentId);
      const incomingEpoch =
        typeof delivery.deliveryEpoch === "string" && delivery.deliveryEpoch.trim()
          ? delivery.deliveryEpoch.trim()
          : null;
      const epochChanged = Boolean(
        incomingEpoch && current.deliveryEpoch && incomingEpoch !== current.deliveryEpoch,
      );
      const sameEpoch = !incomingEpoch || !current.deliveryEpoch || incomingEpoch === current.deliveryEpoch;
      const incomingSeq =
        typeof delivery.deliveredSeq === "number" && Number.isSafeInteger(delivery.deliveredSeq)
          ? delivery.deliveredSeq
          : null;
      const alreadyReplayedInEpoch = Boolean(
        sameEpoch &&
          incomingSeq !== null &&
          typeof current.lastDeliveredSeq === "number" &&
          incomingSeq <= current.lastDeliveredSeq,
      );
      const nextDeliveryEpoch = incomingEpoch ?? current.deliveryEpoch ?? null;
      const nextDeliveredSeq =
        incomingSeq !== null
          ? epochChanged || incomingSeq > (current.lastDeliveredSeq ?? 0)
            ? incomingSeq
            : current.lastDeliveredSeq ?? null
          : epochChanged
            ? null
            : current.lastDeliveredSeq ?? null;
      const nextCursor =
        typeof delivery.cursor === "string" && delivery.cursor.trim()
          ? delivery.cursor.trim()
          : current.deliveryCursor ?? null;
      const cursorAdvanced =
        nextDeliveryEpoch !== (current.deliveryEpoch ?? null) ||
        nextDeliveredSeq !== (current.lastDeliveredSeq ?? null) ||
        nextCursor !== (current.deliveryCursor ?? null);
      if (wrongLane) {
        emitChatStreamLog({
          event: "chat.delivery.unmatched", outcome: "skip",
          summary: "Delivery belongs to another lane",
          sessionId: sid ?? delivery.sessionId,
          data: {
            kind: delivery.kind,
            stage: delivery.stage ?? stage ?? null,
            tier: delivery.tier,
            clientMessageId: delivery.clientMessageId,
            exchangeId: typeof delivery.exchangeId === "string" ? delivery.exchangeId.trim() || null : null,
            traceId: delivery.traceId ?? mutation.sourceEventId ?? null,
          },
        });
        return;
      }
      if (alreadyReplayedInEpoch) {
        return;
      }
      if (delivery.kind === "runtime_restarted") {
        // Section 11 #5: discard pre-restart harness-queued items idempotently
        // strictly by explicit clientMessageIds or exact sessionId (never by clock),
        // deduplicating historical replays by per-session restart cursor identity
        // across reader epoch changes and later non-restart cursors, AND always
        // advance the delivery cursor/epoch.
        const explicitIdSet = clientIds.length > 0 ? new Set(clientIds) : null;
        const restartSid = delivery.sessionId?.trim() || sid || null;
        const restartKey = restartDeliveryIdentityKey(restartSid, delivery.cursor);
        const alreadyAppliedRestart = Boolean(
          restartKey && current.appliedRestartCursors?.has(restartKey),
        );
        if (alreadyAppliedRestart || (explicitIdSet === null && !sid)) {
          if (cursorAdvanced) {
            this.commit(mutation.session, {
              ...current,
              deliveryEpoch: nextDeliveryEpoch,
              deliveryCursor: nextCursor,
              lastDeliveredSeq: nextDeliveredSeq,
              seenSourceEvents: commitSeen(),
            });
          }
          return;
        }
        let nextCommands: Map<string, NexusQueueCommand> | undefined;
        let hasRemainingHarnessQueued = false;
        for (const [id, cmd] of current.queueCommands) {
          const ev = cmd.clientMessageId ? current.deliveryEvents.get(cmd.clientMessageId) : undefined;
          const matchesExplicitId =
            explicitIdSet !== null &&
            Boolean(cmd.clientMessageId && explicitIdSet.has(cmd.clientMessageId));
          const inHarnessQueue =
            matchesExplicitId || cmd.nativeQueued === true || isNexusDeliveryQueuedInHarness(ev);
          if (!inHarnessQueue) continue;
          const shouldDiscard =
            explicitIdSet !== null
              ? matchesExplicitId
              : Boolean(sid && cmd.sessionId === sid);
          if (!shouldDiscard) {
            hasRemainingHarnessQueued = true;
            continue;
          }
          nextCommands ??= new Map(current.queueCommands);
          nextCommands.delete(id);
        }
        const discardedCount = nextCommands
          ? current.queueCommands.size - nextCommands.size
          : 0;
        const clearNativeQueue =
          !hasRemainingHarnessQueued &&
          current.nativeQueue !== null &&
          (!sid || current.nativeQueue.sessionId === sid) &&
          (explicitIdSet === null ||
            (discardedCount > 0 && current.nativeQueue.trayCount <= discardedCount));
        const clearedNativeQueue = clearNativeQueue ? null : current.nativeQueue;
        let nextAppliedRestartCursors = current.appliedRestartCursors;
        if (restartKey && !current.appliedRestartCursors?.has(restartKey)) {
          const updated = new Set(current.appliedRestartCursors);
          updated.add(restartKey);
          nextAppliedRestartCursors = updated;
        }
        if (
          nextCommands ||
          clearedNativeQueue !== current.nativeQueue ||
          nextAppliedRestartCursors !== current.appliedRestartCursors ||
          cursorAdvanced
        ) {
          this.commit(mutation.session, {
            ...current,
            queueCommands: nextCommands ?? current.queueCommands,
            nativeQueue: clearedNativeQueue,
            deliveryEpoch: nextDeliveryEpoch,
            lastDeliveredSeq: nextDeliveredSeq,
            deliveryCursor: nextCursor,
            appliedRestartCursors: nextAppliedRestartCursors,
            seenSourceEvents: commitSeen(),
          });
        }
        return;
      }
      const exchangeId = typeof delivery.exchangeId === "string" ? delivery.exchangeId.trim() : "";
      const effectiveSid = sid ?? delivery.sessionId?.trim() ?? null;
      let resolvedClientIds = clientIds;
      if (stage === "in_request" && exchangeId && resolvedClientIds.length > 0 && effectiveSid) {
        this.rememberExchangeClientIds(mutation.session, effectiveSid, exchangeId, resolvedClientIds);
      } else if (
        resolvedClientIds.length === 0 &&
        exchangeId &&
        effectiveSid &&
        (stage === "answered" ||
          stage === "failed" ||
          stage === "deferred" ||
          stage === "recorded" ||
          stage === "in_context")
      ) {
        resolvedClientIds = [...this.clientIdsForExchange(mutation.session, effectiveSid, exchangeId)];
      }
      // Only Nexus can prove which messages entered a request or settled. A
      // session-level non-failure event without clientMessageIds or a bound exchangeId
      // must never lock on a guess.
      const unbound = resolvedClientIds.length === 0 && stage !== "failed" && stage !== "deferred";
      if (unbound) {
        emitChatStreamLog({
          event: "chat.delivery.unmatched", outcome: "skip",
          summary: "Awaiting delivery identity",
          sessionId: sid ?? delivery.sessionId,
          data: { kind: delivery.kind, stage: delivery.stage ?? stage ?? null, tier: delivery.tier,
            clientMessageId: delivery.clientMessageId,
            exchangeId: exchangeId || null,
            traceId: delivery.traceId ?? mutation.sourceEventId ?? null },
        });
        // This lane's event is consumed even when it cannot bind: advance the
        // cursor so catch-up reads after it instead of replaying it every read.
        if (cursorAdvanced) {
          this.commit(mutation.session, {
            ...current,
            deliveryEpoch: nextDeliveryEpoch,
            deliveryCursor: nextCursor,
            lastDeliveredSeq: nextDeliveredSeq,
            seenSourceEvents: commitSeen(),
          });
        }
        return;
      }
      const keys = resolvedClientIds.length > 0 ? resolvedClientIds : ["__turn_latest__"];
      const nextDelivery = new Map(current.deliveryEvents);
      const isRecordedStage =
        stage === "recorded" || stage === "in_context" || delivery.kind === "pact_recorded";
      const normalizedState: NexusDeliveryStatusEvent["state"] =
        isRecordedStage
          ? "in_context"
          : stage === "failed" || stage === "deferred"
            ? "failed"
            : stage === "queued" || stage === "queued_in_tui"
              ? "queued_in_tui"
              : delivery.state ?? "sent";
      const normalizedTier = nexusConfirmationTier(delivery) ?? delivery.tier;
      const normalizedTs = typeof delivery.ts === "number" ? delivery.ts : Date.now();
      let nextProviderTurnFailure: NexusProviderTurnFailure | null | undefined =
        current.providerTurnFailure;
      if (
        delivery.kind === "proxy_error" &&
        delivery.errorKind !== "auth" &&
        delivery.errorKind !== "local_contention" &&
        delivery.localContention !== true &&
        (delivery.midStream === true || delivery.retriesExhausted === true)
      ) {
        const providerLabel = delivery.provider?.trim() || "provider";
        const fallbackReason = delivery.midStream
          ? `${providerLabel} connection error (mid-stream)`
          : `${providerLabel} upstream error`;
        nextProviderTurnFailure = {
          bridgePosition: mutation.bridgePosition,
          reason: delivery.reason?.trim() || fallbackReason,
          ...(delivery.provider ? { provider: delivery.provider } : {}),
          ...(delivery.errorKind ? { errorKind: delivery.errorKind } : {}),
          ...(typeof delivery.status === "number" ? { status: delivery.status } : {}),
          midStream: delivery.midStream === true,
          retriesExhausted: delivery.retriesExhausted === true,
          requeued: delivery.requeued === true,
          ...(delivery.requeuedCommandId
            ? { requeuedCommandId: delivery.requeuedCommandId }
            : {}),
          ...(resolvedClientIds.length === 1 ? { clientMessageId: resolvedClientIds[0] } : {}),
          ...(resolvedClientIds.length > 1 ? { clientMessageIds: [...resolvedClientIds] } : {}),
          ...(exchangeId ? { exchangeId } : {}),
          ...(incomingSeq !== null ? { deliveredSeq: incomingSeq } : {}),
          ...(nextDeliveryEpoch ? { deliveryEpoch: nextDeliveryEpoch } : {}),
          ts: normalizedTs,
        };
      } else if (
        current.providerTurnFailure &&
        (delivery.kind === "input_seen" ||
          delivery.kind === "pact_recorded" ||
          stage === "in_request" ||
          stage === "answered" ||
          isRecordedStage)
      ) {
        const failure = current.providerTurnFailure;
        const sameFailureEpoch =
          !failure.deliveryEpoch || !nextDeliveryEpoch || failure.deliveryEpoch === nextDeliveryEpoch;
        const seqAdvances =
          typeof failure.deliveredSeq === "number" &&
          incomingSeq !== null &&
          sameFailureEpoch
            ? incomingSeq > failure.deliveredSeq
            : true;
        const failedIds = failure.clientMessageIds?.length
          ? failure.clientMessageIds
          : failure.clientMessageId
            ? [failure.clientMessageId]
            : [];
        const sameExchange = Boolean(
          failure.exchangeId && exchangeId && failure.exchangeId === exchangeId,
        );
        // A later answer retires the chat warning without crediting the failed
        // input. Within one exchange keep the per-input recovery rules below.
        const laterAnswer = stage === "answered" && delivery.state !== "failed" &&
          delivery.kind !== "proxy_error" && delivery.kind !== "turn_error" &&
          !sameExchange && !failedIds.some(id => resolvedClientIds.includes(id)) &&
          incomingEpoch !== null && incomingEpoch === failure.deliveryEpoch &&
          incomingSeq !== null && failure.deliveredSeq !== undefined &&
          incomingSeq > failure.deliveredSeq;
        if (laterAnswer) {
          nextProviderTurnFailure = null;
        } else if (failedIds.length > 0) {
          if (seqAdvances) {
            if (resolvedClientIds.length > 0) {
              const remaining = failedIds.filter((id) => !resolvedClientIds.includes(id));
              if (remaining.length === 0) {
                nextProviderTurnFailure = null;
              } else if (remaining.length < failedIds.length) {
                const { clientMessageId: _dropId, clientMessageIds: _dropIds, ...baseFailure } = failure;
                nextProviderTurnFailure = {
                  ...baseFailure,
                  ...(remaining.length === 1 ? { clientMessageId: remaining[0] } : { clientMessageIds: remaining }),
                };
              }
            } else if (clientIds.length === 0 && sameExchange) {
              nextProviderTurnFailure = null;
            }
          }
        } else if (failure.exchangeId) {
          if (sameExchange && seqAdvances) {
            nextProviderTurnFailure = null;
          }
        } else {
          // Session-level banner clear only when the failure carried neither ID nor exchange.
          const unkeyedSeqAdvance =
            typeof failure.deliveredSeq === "number" &&
            incomingSeq !== null &&
            sameFailureEpoch &&
            incomingSeq > failure.deliveredSeq;
          if (unkeyedSeqAdvance) {
            nextProviderTurnFailure = null;
          }
        }
      }
      let anyUpdated = false;
      const logIds: string[] = [];
      for (const key of keys) {
        // PACT `recorded` / `in_context` is final authority and cannot be overwritten by
        // a late proxy/hook error or earlier stage for the same clientMessageId.
        // Check both the active deliveryEvents LRU and the wider rotating clientMessageId
        // in_context dedupe window so rotating past the 128 cap never allows a late
        // duplicate or downgrade.
        const existing = nextDelivery.get(key);
        const existingStage = deliveryStatusStage(existing);
        const alreadyInContext =
          key !== "__turn_latest__" &&
          (existingStage === "in_context" ||
            existingStage === "recorded" ||
            this.seenInContextClientIds.get(mutation.session)?.has(key) === true);
        if (alreadyInContext && !isRecordedStage) {
          continue;
        }
        // Never downgrade an already-answered message to an earlier queued/in_request/sent stage.
        if (
          key !== "__turn_latest__" &&
          existingStage === "answered" &&
          (stage === "queued" ||
            stage === "queued_in_tui" ||
            stage === "in_request" ||
            stage === "accepted" ||
            stage === "sent")
        ) {
          continue;
        }
        // Keep the authoritative proxy position when a lower-tier echo arrives later.
        if (
          existing?.state === "sent" &&
          nexusConfirmationTier(existing) === "proxy" &&
          normalizedState === "sent" &&
          nexusConfirmationTier(delivery) !== "proxy"
        ) {
          continue;
        }
        const entry: NexusDeliveryStatusEvent = {
          ...delivery,
          ...(key !== "__turn_latest__" ? { clientMessageId: key } : {}),
          ...(exchangeId ? { exchangeId } : existing?.exchangeId ? { exchangeId: existing.exchangeId } : {}),
          state: normalizedState,
          ...(normalizedTier ? { tier: normalizedTier } : {}),
          // An event that names no time gets none: the moment it was heard, perhaps after the
          // page was opened anew, would give the message a place it never had.
          ts: typeof delivery.ts === "number" || key === "__turn_latest__" ? normalizedTs : existing?.ts ?? 0,
        };
        // Promote key to MRU so active deliveries rotate out least-recently-used entries.
        nextDelivery.delete(key);
        nextDelivery.set(key, entry);
        if (key !== "__turn_latest__" && isRecordedStage) {
          this.rememberInContextClientId(mutation.session, key);
        }
        anyUpdated = true;
        if (key !== "__turn_latest__") {
          const newlyConfirmed =
            isNexusDeliveryConfirmed(entry) &&
            (!isNexusDeliveryConfirmed(existing) ||
              existing?.kind !== entry.kind ||
              existingStage !== stage);
          const newlyQueuedInTui =
            (stage === "queued_in_tui" || stage === "queued") &&
            existingStage !== "queued_in_tui" &&
            existingStage !== "queued";
          if (newlyConfirmed || newlyQueuedInTui) {
            logIds.push(key);
          }
        }
      }
      const failureChanged = nextProviderTurnFailure !== current.providerTurnFailure;
      if (!anyUpdated && !cursorAdvanced && !failureChanged) {
        return;
      }
      while (nextDelivery.size > 128) {
        const oldestKey = nextDelivery.keys().next().value;
        if (oldestKey === undefined) break;
        nextDelivery.delete(oldestKey);
      }
      if (logIds.length > 0) {
        const logStage = delivery.stage ?? stage ?? normalizedState;
        emitChatStreamLog({
          event: "lens.queue.delivered_from_event",
          outcome: "ok",
          summary: `Delivery stage ${logStage} for ${logIds.length} message(s)`,
          sessionId: sid ?? delivery.sessionId,
          data: {
            stage: logStage,
            client_message_ids: logIds,
            trace_id: delivery.traceId ?? mutation.sourceEventId ?? null,
            confirmed_by: delivery.confirmedBy ?? normalizedTier ?? null,
            delivered_seq: nextDeliveredSeq,
            batch_size: delivery.batchSize ?? logIds.length,
          },
        });
      }
      const needsOrder = Boolean(extractNormalizedOrderKey(delivery));
      const nextRows =
        needsOrder && !(this.batchDepth > 0 && this.batchPendingRowFinalize)
          ? orderStreamRowsMap(current.rows, nextDelivery)
          : current.rows;
      if (needsOrder && this.batchDepth > 0 && this.batchPendingRowFinalize) {
        this.batchPendingRowFinalize.add(mutation.session);
      }
      this.commit(mutation.session, {
        ...current,
        ...(delivery.quotaExhausted === true ? { turnActive: false } : {}),
        rows: nextRows,
        deliveryEvents: nextDelivery,
        deliveryEpoch: nextDeliveryEpoch,
        deliveryCursor: nextCursor,
        lastDeliveredSeq: nextDeliveredSeq,
        providerTurnFailure: nextProviderTurnFailure ?? null,
        seenSourceEvents: commitSeen(),
      });
      return;
    }
    if (mutation.op === "turn_active") {
      // Stamped native observations own both activity directions so a delayed bare RUN_STARTED
      // cannot reopen a verified-idle lane and legacy completion cannot clear an active native
      // turn. Explicit Nexus idle proofs (`forceClearIdle: true`, from `interrupt` reason="idle"
      // or `ACTIVE_TURN_REQUIRED`) override any stale observation owner immediately.
      const forceIdle =
        mutation.forceClearIdle === true && mutation.turnActive === false;
      const turnOver = mutation.turnOver === true && mutation.turnActive === false &&
        (current.observation?.state === "unknown" || current.observation?.state === "unavailable");
      // A turn that failed is over, whoever owns it.
      const failedNow = mutation.turnFailed === true && mutation.turnActive === false;
      const allowActivityMutation = !current.observation?.owner || forceIdle || turnOver || failedNow;
      const turnActive = allowActivityMutation
        ? Boolean(mutation.turnActive)
        : current.turnActive;
      const nextObservation =
        forceIdle && current.observation && current.observation.state !== "verifiedIdle"
          ? { ...current.observation, state: "verifiedIdle" as const }
          : current.observation;
      const liveActivityProof =
        allowActivityMutation && mutation.liveTurnObserved !== false;
      if (liveActivityProof) {
        this.queueOrder(mutation.session).activityRevision += 1;
      }
      if (current.turnActive !== turnActive) {
        this.bumpArtifactRevision(mutation.session);
      }
      const liveTurnEnded =
        mutation.turnActive === false &&
        mutation.turnEndObserved !== false &&
        allowActivityMutation;
      const liveTurnBegan =
        turnActive && mutation.turnEndObserved !== false && !current.observation?.owner;
      const evidence = current.nativeTurnEvidence;
      const nextTurnEndRevision = turnActive
        ? 0
        : liveTurnEnded && current.turnEndRevision === 0
          ? current.revision + 1
          : current.turnEndRevision;
      const nextNativeTurnEvidence =
        liveTurnBegan && evidence?.liveIdleRevision
          ? { ...evidence, liveIdleRevision: 0 }
          : evidence;
      const nextProviderTurnFailure =
        turnActive &&
        (!current.turnActive || liveActivityProof) &&
        isUnkeyedProviderTurnFailure(current.providerTurnFailure)
          ? null
          : current.providerTurnFailure ?? null;
      // Whoever owns the turn: that decides whether it runs, not whether it failed.
      const nextTurnFailure = mutation.turnFailed && mutation.turnActive === false
        ? { reason: turnErrorMessage(mutation.turnError ?? ""), ts: Date.now(), goesOn: true as const }
        // That a turn is over takes nothing back of why it failed.
        : (turnActive && !current.turnActive) || (mutation.turnActive !== undefined && mutation.turnEndObserved !== false && !turnOver)
          ? null : current.turnFailure ?? null;
      const seenSourceEvents = commitSeen();
      if (
        nextTurnFailure === (current.turnFailure ?? null) &&
        turnActive === current.turnActive &&
        nextObservation === current.observation &&
        nextTurnEndRevision === current.turnEndRevision &&
        nextNativeTurnEvidence === current.nativeTurnEvidence &&
        nextProviderTurnFailure === (current.providerTurnFailure ?? null)
      ) {
        if (seenSourceEvents !== current.seenSourceEvents || liveActivityProof) {
          this.sessions.set(mutation.session, {
            ...current,
            seenSourceEvents,
            ...(liveActivityProof
              ? { activityRevision: current.activityRevision + 1 }
              : {}),
          });
          if (liveActivityProof) {
            this.notifyLaneActivity(mutation.session);
          }
        }
        return;
      }
      this.commit(mutation.session, {
        ...current,
        seenSourceEvents,
        turnActive,
        observation: nextObservation,
        turnEndRevision: nextTurnEndRevision,
        turnFailure: nextTurnFailure,
        providerTurnFailure: nextProviderTurnFailure,
        // A new live turn retires idle proof but keeps its native replay fence.
        nativeTurnEvidence: nextNativeTurnEvidence,
        ...(liveActivityProof
          ? { activityRevision: current.activityRevision + 1 }
          : {}),
      });
      return;
    }
    if (mutation.op === "turn_failure") {
      const failed = typeof mutation.turnError === "string";
      const observed = current.observation;
      const turnActive = failed ? false : (observed?.state === "nativeOpen" && Boolean(observed.owner)) || current.turnActive;
      const known = current.turnFailure;
      // Another turn has started, and its "open" comes yet: the same failure, no new one.
      const over = failed && !mutation.turnGoesOn && known?.goesOn && known.reason === turnErrorMessage(mutation.turnError!);
      const seenSourceEvents = commitSeen();
      if (!failed && !current.turnFailure && seenSourceEvents === current.seenSourceEvents) return;
      this.queueOrder(mutation.session).activityRevision += 1;
      if (turnActive !== current.turnActive) this.bumpArtifactRevision(mutation.session);
      this.commit(mutation.session, {
        ...current,
        seenSourceEvents,
        turnActive,
        turnFailure: !failed ? null : {
          reason: turnErrorMessage(mutation.turnError!), ts: over ? known!.ts : Date.now(),
          ...(mutation.turnGoesOn && { goesOn: true as const }),
        },
        activityRevision: current.activityRevision + 1,
      });
      return;
    }
    if (mutation.op === "lane_state") {
      const turnActive =
        current.observation?.owner
          ? current.turnActive
          : mutation.turnActive;
      if (mutation.turnActive !== undefined && !current.observation?.owner) {
        this.queueOrder(mutation.session).activityRevision += 1;
      }
      if (turnActive !== undefined && turnActive !== current.turnActive) {
        this.bumpArtifactRevision(mutation.session);
      }
      const nextTurnActive =
        turnActive === undefined ? current.turnActive : turnActive;
      const nextTurnEndRevision = turnActive ? 0 : current.turnEndRevision;
      const nextRedirectMode =
        current.observation?.steerCapability ??
        mutation.redirectMode ??
        current.redirectMode;
      const nextQueueRevision = Math.max(
        current.queueRevision,
        mutation.queueRevision ?? 0,
      );
      const nextQueueSequence = Math.max(
        current.queueSequence,
        mutation.queueSequence ?? 0,
      );
      const bumpedLaneActivity =
        mutation.turnActive !== undefined && !current.observation?.owner;
      const seenSourceEvents = commitSeen();
      if (
        seenSourceEvents === current.seenSourceEvents &&
        nextTurnActive === current.turnActive &&
        nextTurnEndRevision === current.turnEndRevision &&
        nextRedirectMode === current.redirectMode &&
        nextQueueRevision === current.queueRevision &&
        nextQueueSequence === current.queueSequence
      ) {
        if (bumpedLaneActivity) {
          this.sessions.set(mutation.session, {
            ...current,
            activityRevision: current.activityRevision + 1,
          });
          this.notifyLaneActivity(mutation.session);
        }
        return;
      }
      this.commit(mutation.session, {
        ...current,
        seenSourceEvents,
        turnActive: nextTurnActive,
        turnFailure: nextTurnActive && !current.turnActive ? null : current.turnFailure ?? null,
        turnEndRevision: nextTurnEndRevision,
        redirectMode: nextRedirectMode,
        queueRevision: nextQueueRevision,
        queueSequence: nextQueueSequence,
        ...(bumpedLaneActivity
          ? { activityRevision: current.activityRevision + 1 }
          : {}),
      });
      return;
    }
    if (mutation.op === "native_queue_revoked") {
      const targetSessionId =
        mutation.runtimeSessionId ?? current.runtimeSessionId ?? null;
      if (
        !current.nativeQueue ||
        (targetSessionId && current.nativeQueue.sessionId !== targetSessionId)
      ) {
        return;
      }
      const ordering = this.queueOrder(mutation.session);
      ordering.handledSendNow = null;
      this.commit(mutation.session, {
        ...current,
        nativeQueue: null,
      });
      return;
    }
    if (mutation.op === "native_queue_state") {
      const targetSessionId =
        current.runtimeSessionId ?? mutation.runtimeSessionId ?? null;
      const incoming = normalizeNativeQueueState(
        mutation.nativeQueue,
        targetSessionId,
      );
      if (!incoming) return;
      const nextNativeQueue = acceptNativeQueueUpdate(
        current.nativeQueue,
        incoming,
        current.observation?.owner,
        true,
      );
      noteNativeQueueSendNowState(
        this.queueOrder(mutation.session),
        nextNativeQueue,
      );
      if (nextNativeQueue === current.nativeQueue) return;
      this.commit(mutation.session, {
        ...current,
        nativeQueue: nextNativeQueue,
      });
      return;
    }
    if (mutation.op === "native_queue_send_now") {
      const targetSessionId =
        current.runtimeSessionId ?? mutation.runtimeSessionId ?? null;
      if (
        !targetSessionId ||
        (mutation.runtimeSessionId &&
          mutation.runtimeSessionId !== targetSessionId)
      ) {
        return;
      }
      const event = normalizeNativeQueueSendNowEvent(mutation.sendNowEvent);
      if (!event) return;
      const incomingOwner =
        typeof mutation.owner === "string" && mutation.owner.trim()
          ? mutation.owner
          : undefined;
      if (
        current.observation?.owner &&
        incomingOwner &&
        incomingOwner !== current.observation.owner
      ) {
        return;
      }
      const prev = current.nativeQueue;
      const sameBinding = Boolean(
        prev &&
          prev.sessionId === targetSessionId &&
          (!prev.owner || !incomingOwner || prev.owner === incomingOwner),
      );
      const effectiveOwner =
        incomingOwner ?? (sameBinding ? prev?.owner : undefined);
      const ordering = this.queueOrder(mutation.session);
      if (
        isSendNowHandled(
          ordering,
          targetSessionId,
          effectiveOwner,
          event.seq,
        )
      ) {
        return;
      }
      if (
        sameBinding &&
        prev &&
        prev.trayCount === 0 &&
        !prev.sending &&
        (prev.lastSendNow?.seq ?? 0) >= event.seq
      ) {
        recordSendNowHandled(
          ordering,
          targetSessionId,
          effectiveOwner,
          event.seq,
        );
        return;
      }
      recordSendNowHandled(
        ordering,
        targetSessionId,
        effectiveOwner,
        event.seq,
      );
      const nextNativeQueue: NexusNativeQueueState = sameBinding
        ? {
            ...prev!,
            sending: true,
            sendNowAvailable: false,
            lastSendNow: event,
          }
        : {
            sessionId: targetSessionId,
            ...(effectiveOwner ? { owner: effectiveOwner } : {}),
            revision: 0,
            trayObservable: true,
            trayCount: event.trayCount,
            trayMessageCount: event.messageCount,
            trayCapacity: 16,
            autoSendNowThreshold: 10,
            sendNowAvailable: false,
            sending: true,
            tray: [],
            overflowCount: 0,
            overflow: [],
            lastSendNow: event,
          };
      this.commit(mutation.session, {
        ...current,
        nativeQueue: nextNativeQueue,
      });
      return;
    }
    if (mutation.op === "queue_snapshot") {
      const sequence = mutation.queueSequence ?? 0;
      const ordering = this.queueOrder(mutation.session);
      let observation = current.observation;
      const incoming = normalizeTurnObservation(
        mutation.observation,
        current.runtimeSessionId ?? mutation.runtimeSessionId ?? null,
      );
      let observed = false;
      if (
        incoming &&
        mutation.observationReadCurrent !== false &&
        mutation.liveTurnObserved !== false &&
        !(observation?.owner && !incoming.owner)
      ) {
        const sameOwner = observation?.owner === incoming.owner;
        const oldRevision = observation?.revision ?? -1;
        const newRevision = incoming.revision ?? 0;
        if (!sameOwner || newRevision >= oldRevision) {
          // Identical facts still invalidate an older in-flight observation read.
          ordering.activityRevision += 1;
          if (
            !sameOwner ||
            newRevision > oldRevision ||
            !observation ||
            (incoming.state === observation.state &&
              incoming.steerCapability === observation.steerCapability)
          ) {
            observation = sameTurnObservation(observation, incoming)
              ? observation
              : incoming;
            observed = true;
          }
        }
      }
      const replaceMembership =
        mutation.commands !== undefined &&
        sequence >= ordering.snapshotSequence &&
        !(sequence === 0 && current.queueSequence > 0);
      const commands = mutation.commands ?? [];
      let queueRevision = Math.max(
        current.queueRevision,
        replaceMembership ? (mutation.queueRevision ?? 0) : 0,
      );
      let queueSequence = Math.max(current.queueSequence, sequence);
      const targetSessionId =
        mutation.runtimeSessionId ?? current.runtimeSessionId ?? null;
      const shouldRetainExisting = (
        id: string,
        command: NexusQueueCommand,
        snapshotCommand: NexusQueueCommand | undefined,
        matchedByIncoming: boolean,
      ): boolean => {
        const commandSequence = command.sequence ?? 0;
        const nativeSubmitted = isNativeSubmitted(
          command,
          current.nativeSubmissions,
        );
        const isCompletedNativeQueued =
          command.state === "completed" && command.nativeQueued === true;
        const isCompletedNonNative =
          command.state === "completed" && !isCompletedNativeQueued;
        const dismissed = this.isQueueCommandDismissed(mutation.session, id);
        const retainNativeQueued =
          isCompletedNativeQueued &&
          !matchedByIncoming &&
          !nativeSubmitted &&
          !dismissed &&
          command.correlationOwned !== false &&
          Boolean(command.clientMessageId) &&
          (command.sessionId ?? null) === targetSessionId;
        const pactConfirmed = Boolean(
          command.clientMessageId &&
            (() => {
              const ev = current.deliveryEvents.get(command.clientMessageId);
              return ev?.state === "in_context" || ev?.kind === "pact_recorded";
            })(),
        );
        // if a local `queued` command (sequence=0, inserted on HTTP 202)
        // is absent from an authoritative queue_snapshot whose server sequence has
        // strictly advanced past insertion (e.g. fast completion during a queue-lane
        // drop/reattach), do not retain it forever as Queued.
        const baselineSeq = ordering.localQueuedBaselineSeq.get(id);
        const supersededQueuedWithoutSeq =
          commandSequence === 0 &&
          command.state === "queued" &&
          sequence > 0 &&
          baselineSeq !== undefined &&
          sequence > baselineSeq;
        return (
          !pactConfirmed &&
          (commandSequence > (snapshotCommand?.sequence ?? sequence) ||
            (commandSequence === 0 &&
              queueEvidenceSequence(ordering, command) === 0 &&
              !isCompletedNonNative &&
              !supersededQueuedWithoutSeq) ||
            retainNativeQueued ||
            (!isCompletedNonNative &&
              !isCompletedNativeQueued &&
              !matchedByIncoming &&
              dismissed))
        );
      };
      // Check if replaceMembership keeps current.queueCommands structurally identical
      // without allocating a Map.
      const shouldRejectSnapshotCommand = (
        command: NexusQueueCommand,
        previous: NexusQueueCommand | undefined,
        knownClientMessageId: string | null | undefined,
      ): boolean => {
        if (
          knownClientMessageId &&
          command.clientMessageId &&
          knownClientMessageId !== command.clientMessageId
        ) {
          return true;
        }
        if (
          previous &&
          ["completed", "failed", "cancelled"].includes(previous.state) &&
          (previous.sequence ?? 0) > 0 &&
          (previous.revision ?? 0) > 0 &&
          (!Number.isSafeInteger(command.sequence) ||
            (command.sequence ?? 0) <= 0 ||
            !Number.isSafeInteger(command.revision) ||
            (command.revision ?? 0) <= 0 ||
            (command.sequence ?? 0) < previous.sequence! ||
            (command.revision ?? 0) < previous.revision!)
        ) {
          return true;
        }
        return false;
      };
      let queueCommands: ReadonlyMap<string, NexusQueueCommand> = current.queueCommands;
      let mutatedQueueCommands: Map<string, NexusQueueCommand> | null = null;
      const nextRuntimeSessionId = replaceMembership
        ? (mutation.runtimeSessionId ?? current.runtimeSessionId)
        : current.runtimeSessionId;
      let nextInterruptedPrompts = current.interruptedPrompts;
      const canSkipReplaceMap = (): boolean => {
        if (!replaceMembership) return false;
        if (current.queueCommands.size > SESSION_QUEUE_COMMAND_LIMIT) return false;
        let matchedCount = 0;
        const existingOrder = current.queueCommands.keys();
        for (const command of commands) {
          if (!command.commandId) continue;
          const previous = current.queueCommands.get(command.commandId);
          if (!previous) return false;
          const nextKey = existingOrder.next();
          if (nextKey.done || nextKey.value !== command.commandId) return false;
          const knownClientMessageId =
            ordering.commands.get(command.commandId)?.clientMessageId ??
            previous.clientMessageId;
          if (
            shouldRejectSnapshotCommand(command, previous, knownClientMessageId)
          ) {
            matchedCount += 1;
            continue;
          }
          const commandSequence = command.sequence || sequence;
          const commandRevision = command.revision ?? 0;
          const previousSeq = previous.sequence ?? 0;
          if (
            previousSeq > 0 &&
            compareQueueClock(
              previousSeq,
              previous.revision ?? 0,
              commandSequence,
              commandRevision,
            ) >= 0
          ) {
            const receiptOnly = ordering.receiptOnlyCompletions.get(
              command.commandId,
            );
            const reconciled = reconcileReceiptOnlyNativeQueued(
              previous,
              command,
              receiptOnly,
              commandSequence,
              commandRevision,
            );
            if (
              reconciled.changed ||
              !sameQueueCommandState(previous, reconciled.updated) ||
              needsEnrichVisibleQueueIdentity(
                current.queueCommands,
                reconciled.updated,
                knownClientMessageId ?? command.clientMessageId,
                command.correlationOwned === true,
              )
            ) {
              return false;
            }
            matchedCount += 1;
            continue;
          }
          const candidate: NexusQueueCommand = {
            ...command,
            ...(knownClientMessageId
              ? { clientMessageId: knownClientMessageId }
              : {}),
            ...(commandSequence > 0 ? { sequence: commandSequence } : {}),
          };
          if (!sameQueueCommandState(previous, candidate)) return false;
          for (const [id, existing] of current.queueCommands) {
            if (id !== command.commandId && sameQueueCommand(existing, command)) {
              return false;
            }
          }
          matchedCount += 1;
        }
        if (matchedCount === current.queueCommands.size) return true;
        for (const [id, existing] of current.queueCommands) {
          const incomingMatch = commands.find((c) => c.commandId === id);
          if (incomingMatch) continue;
          const matchedByAnother = commands.some(
            (incomingCmd) =>
              Boolean(incomingCmd.commandId) &&
              sameQueueCommand(incomingCmd, existing),
          );
          if (!shouldRetainExisting(id, existing, undefined, matchedByAnother)) {
            return false;
          }
        }
        return true;
      };
      if (canSkipReplaceMap()) {
        for (const command of commands) {
          if (!command.commandId) continue;
          const previous = current.queueCommands.get(command.commandId)!;
          const knownClientMessageId =
            ordering.commands.get(command.commandId)?.clientMessageId ??
            previous.clientMessageId;
          if (
            shouldRejectSnapshotCommand(command, previous, knownClientMessageId)
          ) {
            continue;
          }
          const commandSequence = command.sequence || sequence;
          const commandRevision = command.revision ?? 0;
          const previousEvidence = ordering.commands.get(command.commandId);
          if (
            previousEvidence &&
            compareQueueClock(
              commandSequence,
              commandRevision,
              previousEvidence.sequence,
              previousEvidence.revision,
            ) <= 0
          ) {
            rememberQueueEvidence(ordering, command, commandSequence);
          }
          if (
            (previous.sequence ?? 0) > 0 &&
            compareQueueClock(
              previous.sequence!,
              previous.revision ?? 0,
              commandSequence,
              commandRevision,
            ) >= 0
          ) {
            const receiptOnly = ordering.receiptOnlyCompletions.get(
              command.commandId,
            );
            const reconciled = reconcileReceiptOnlyNativeQueued(
              previous,
              command,
              receiptOnly,
              commandSequence,
              commandRevision,
            );
            if (reconciled.clearProvenance) {
              ordering.receiptOnlyCompletions.delete(command.commandId);
            }
          } else {
            queueRevision = Math.max(queueRevision, commandRevision);
            queueSequence = Math.max(queueSequence, commandSequence);
            rememberQueueEvidence(ordering, command, commandSequence);
            ordering.receiptOnlyCompletions.delete(command.commandId);
          }
        }
        nextInterruptedPrompts = acceptedInterruptionMarks(
          current.interruptedPrompts,
          mutation.interruptionEvidence ?? [],
          queueCommands,
          nextRuntimeSessionId,
          mutation.correlationCurrent === true,
        );
      } else {
        const ensureMutable = (): Map<string, NexusQueueCommand> => {
          if (!mutatedQueueCommands) {
            mutatedQueueCommands = new Map<string, NexusQueueCommand>(
              replaceMembership ? [] : current.queueCommands,
            );
            queueCommands = mutatedQueueCommands;
          }
          return mutatedQueueCommands;
        };
        const currentMutable = (): Map<string, NexusQueueCommand> | null =>
          mutatedQueueCommands;
        if (replaceMembership && current.queueCommands.size === 0 && commands.length === 0) {
          // Empty snapshot onto empty queue: no Map allocation needed.
        } else if (replaceMembership) {
          ensureMutable();
        }
        for (const command of commands) {
          if (!command.commandId) continue;
          const previous = current.queueCommands.get(command.commandId);
          const knownClientMessageId =
            ordering.commands.get(command.commandId)?.clientMessageId ??
            previous?.clientMessageId;
          if (
            shouldRejectSnapshotCommand(command, previous, knownClientMessageId)
          ) {
            if (previous) ensureMutable().set(command.commandId, previous);
            continue;
          }
          const commandSequence = command.sequence || sequence;
          const commandRevision = command.revision ?? 0;
          const [knownSequence, knownRevision] = queueEvidenceClock(
            ordering,
            command,
          );
          const previousEvidence = ordering.commands.get(command.commandId);
          if (
            previousEvidence &&
            compareQueueClock(
              commandSequence,
              commandRevision,
              previousEvidence.sequence,
              previousEvidence.revision,
            ) <= 0
          ) {
            rememberQueueEvidence(ordering, command, commandSequence);
          }
          if (
            previous &&
            (previous.sequence ?? 0) > 0 &&
            compareQueueClock(
              previous.sequence!,
              previous.revision ?? 0,
              commandSequence,
              commandRevision,
            ) >= 0
          ) {
            const receiptOnly = ordering.receiptOnlyCompletions.get(
              command.commandId,
            );
            const reconciled = reconcileReceiptOnlyNativeQueued(
              previous,
              command,
              receiptOnly,
              commandSequence,
              commandRevision,
            );
            const nextPrevious = reconciled.updated;
            if (reconciled.changed) {
              queueRevision = Math.max(queueRevision, commandRevision);
              queueSequence = Math.max(queueSequence, commandSequence);
            }
            if (reconciled.clearProvenance) {
              ordering.receiptOnlyCompletions.delete(command.commandId);
            }
            const clientIdForEnrich =
              knownClientMessageId ?? command.clientMessageId;
            const enrichNeeded = needsEnrichVisibleQueueIdentity(
              currentMutable() ?? current.queueCommands,
              nextPrevious,
              clientIdForEnrich,
              command.correlationOwned === true,
            );
            if (
              replaceMembership ||
              !sameQueueCommandState(previous, nextPrevious) ||
              enrichNeeded
            ) {
              const targetMap = ensureMutable();
              targetMap.set(command.commandId, nextPrevious);
              enrichVisibleQueueIdentity(
                targetMap,
                nextPrevious,
                clientIdForEnrich,
                command.correlationOwned === true,
              );
            }
            continue;
          }
          if (
            !replaceMembership &&
            (compareQueueClock(
              commandSequence,
              commandRevision,
              knownSequence,
              knownRevision,
            ) <= 0 ||
              (commandSequence <= ordering.snapshotSequence &&
                !current.queueCommands.has(command.commandId)))
          )
            continue;
          queueRevision = Math.max(queueRevision, commandRevision);
          queueSequence = Math.max(queueSequence, commandSequence);
          rememberQueueEvidence(ordering, command, commandSequence);
          const [updatedKnownSequence, updatedKnownRevision] = queueEvidenceClock(
            ordering,
            command,
          );
          if (
            compareQueueClock(
              updatedKnownSequence,
              updatedKnownRevision,
              commandSequence,
              commandRevision,
            ) > 0 &&
            !current.queueCommands.has(command.commandId)
          )
            continue;
          const candidate: NexusQueueCommand = {
            ...command,
            ...(knownClientMessageId
              ? { clientMessageId: knownClientMessageId }
              : {}),
            ...(commandSequence > 0 ? { sequence: commandSequence } : {}),
          };
          const activeView = currentMutable() ?? current.queueCommands;
          let hasDuplicate = false;
          for (const [id, existing] of activeView) {
            if (id !== command.commandId && sameQueueCommand(existing, command)) {
              hasDuplicate = true;
              break;
            }
          }
          ordering.receiptOnlyCompletions.delete(command.commandId);
          if (
            replaceMembership ||
            hasDuplicate ||
            !previous ||
            !sameQueueCommandState(previous, candidate)
          ) {
            const targetMap = ensureMutable();
            if (hasDuplicate) {
              for (const [id, existing] of targetMap) {
                if (id !== command.commandId && sameQueueCommand(existing, command)) {
                  targetMap.delete(id);
                }
              }
            }
            targetMap.set(command.commandId, candidate);
          }
        }
        const preRetainMutable = currentMutable();
        if (replaceMembership || preRetainMutable !== null) {
          const snapshotView = preRetainMutable ?? current.queueCommands;
          const snapshotValues = [...snapshotView.values()];
          for (const [id, command] of current.queueCommands) {
            const snapshotCommand = (currentMutable() ?? current.queueCommands).get(id);
            const matchedByIncoming =
              Boolean(snapshotCommand) ||
              snapshotValues.some((incomingCmd) =>
                sameQueueCommand(incomingCmd, command),
              );
            if (
              shouldRetainExisting(id, command, snapshotCommand, matchedByIncoming)
            ) {
              const targetMap = ensureMutable();
              if (targetMap.get(id) !== command) {
                targetMap.set(id, command);
              }
            }
          }
        }
        nextInterruptedPrompts = acceptedInterruptionMarks(
          current.interruptedPrompts,
          mutation.interruptionEvidence ?? [],
          currentMutable() ?? queueCommands,
          nextRuntimeSessionId,
          mutation.correlationCurrent === true,
        );
        const postRetainMutable = currentMutable();
        if (postRetainMutable && postRetainMutable.size > SESSION_QUEUE_COMMAND_LIMIT) {
          trimQueueCommands(postRetainMutable, current.nativeSubmissions);
        }
        const finalMutable = currentMutable();
        if (
          finalMutable &&
          sameQueueCommandMaps(finalMutable, current.queueCommands)
        ) {
          queueCommands = current.queueCommands;
        }
      }
      ordering.snapshotSequence = Math.max(ordering.snapshotSequence, sequence);
      // Queue ordering cannot prove native activity is newer. Snapshots only
      // bootstrap activity until this lane has an explicit live activity fact.
      const turnFailure = current.turnFailure ?? null;
      const turnActive =
        observed && observation?.state === "nativeOpen"
          ? current.turnActive || !turnFailure?.goesOn
          : observed && observation?.state === "verifiedIdle"
            ? false
            : mutation.liveTurnObserved === false || ordering.activityRevision > 0 || !replaceMembership
              ? current.turnActive
              : (mutation.turnActive ?? current.turnActive);
      const fromStream = mutation.observationReadCurrent === undefined;
      const verifiedLiveIdle = observed && observation?.state === "verifiedIdle" && fromStream &&
        (observation.owner !== current.observation?.owner ||
          (observation.revision ?? -1) > (current.observation?.revision ?? -1));
      const lostObservation = observed &&
        (observation?.state === "unknown" || observation?.state === "unavailable");
      // Current reads may veto older live idle proof. An idle read cannot
      // replace that veto or advance the ordering of subsequent live idle.
      const vetoFromRead =
        mutation.observationReadCurrent === true && incoming?.state !== "verifiedIdle";
      let nativeTurnEvidence = current.nativeTurnEvidence;
      if (
        incoming?.owner &&
        (fromStream || vetoFromRead) &&
        (incoming.owner !== nativeTurnEvidence?.observation.owner ||
          (incoming.revision ?? -1) > (nativeTurnEvidence.observation.revision ?? -1))
      ) {
        nativeTurnEvidence = {
          observation: incoming,
          liveIdleRevision: fromStream && incoming.state === "verifiedIdle" ? current.revision + 1 : 0,
        };
      }
      if (turnActive !== current.turnActive) {
        this.bumpArtifactRevision(mutation.session);
      }
      const bumpedActivity =
        mutation.liveTurnObserved !== false &&
        (observed ||
          (!current.observation?.owner &&
            ordering.activityRevision === 0 &&
            replaceMembership &&
            mutation.turnActive !== undefined));
      const seenSourceEvents = commitSeen();
      const nextRedirectMode = observation
        ? observation.steerCapability
        : replaceMembership
          ? (mutation.redirectMode ?? current.redirectMode)
          : current.redirectMode;
      const nextTurnEndRevision =
        turnActive || lostObservation
          ? 0
          : verifiedLiveIdle && current.turnEndRevision === 0
            ? current.revision + 1
            : current.turnEndRevision;
      const incomingNativeQueue = normalizeNativeQueueState(
        mutation.nativeQueue,
        nextRuntimeSessionId,
      );
      const obsOwner = observation?.owner;
      const explicitBindingLoss =
        mutation.nativeQueueRevoked === true ||
        (!incomingNativeQueue &&
          ((observed &&
            (observation?.state === "unavailable" ||
              observation?.state === "unknown")) ||
            (incoming !== undefined &&
              (incoming.state === "unavailable" ||
                incoming.state === "unknown") &&
              !incoming.owner &&
              mutation.observationReadCurrent === true)));
      const baseNativeQueue =
        explicitBindingLoss ||
        (current.nativeQueue &&
          ((nextRuntimeSessionId &&
            current.nativeQueue.sessionId !== nextRuntimeSessionId) ||
            (obsOwner &&
              current.nativeQueue.owner &&
              current.nativeQueue.owner !== obsOwner)))
          ? null
          : current.nativeQueue;
      let nextNativeQueue = acceptNativeQueueUpdate(
        baseNativeQueue,
        incomingNativeQueue,
        obsOwner,
        true,
      );
      if (mutation.bridgeTrayRead) nextNativeQueue = withTrayDepartures(baseNativeQueue, nextNativeQueue);
      noteNativeQueueSendNowState(ordering, nextNativeQueue);
      if (
        nextRuntimeSessionId === current.runtimeSessionId &&
        seenSourceEvents === current.seenSourceEvents &&
        queueCommands === current.queueCommands &&
        nextInterruptedPrompts === current.interruptedPrompts &&
        nextNativeQueue === current.nativeQueue &&
        queueRevision === current.queueRevision &&
        queueSequence === current.queueSequence &&
        observation === current.observation &&
        turnFailure === (current.turnFailure ?? null) &&
        nativeTurnEvidence === current.nativeTurnEvidence &&
        nextRedirectMode === current.redirectMode &&
        turnActive === current.turnActive &&
        nextTurnEndRevision === current.turnEndRevision
      ) {
        if (bumpedActivity) {
          this.sessions.set(mutation.session, {
            ...current,
            activityRevision: current.activityRevision + 1,
          });
          this.notifyLaneActivity(mutation.session);
        }
        return;
      }
      this.commit(mutation.session, {
        ...current,
        runtimeSessionId: nextRuntimeSessionId,
        seenSourceEvents,
        queueCommands,
        interruptedPrompts: nextInterruptedPrompts,
        nativeQueue: nextNativeQueue,
        queueRevision,
        queueSequence,
        observation,
        nativeTurnEvidence,
        redirectMode: nextRedirectMode,
        turnActive,
        // A turn that opens leaves the failure before it behind.
        turnFailure: turnActive && !current.turnActive ? null : turnFailure,
        turnEndRevision: nextTurnEndRevision,
        ...(bumpedActivity
          ? { activityRevision: current.activityRevision + 1 }
          : {}),
      });
      for (const command of queueCommands.values()) {
        if (
          command.correlationOwned === true &&
          command.clientMessageId &&
          command.sessionId ===
            (mutation.runtimeSessionId ?? current.runtimeSessionId) &&
          ["completed", "failed", "cancelled"].includes(command.state) &&
          current.queueCommands.get(command.commandId) !== command
        ) {
          this.sealBatchSnapshots();
          try {
            this.notifyPromptRejected(mutation.session, command, mutation.runtimeSessionId ?? current.runtimeSessionId);
            this.onQueueTerminal?.(mutation.session, command);
          } finally {
            this.sealBatchSnapshots();
          }
        }
      }
      return;
    }
    if (
      (mutation.op === "queue_transition" || inspection) &&
      mutation.command
    ) {
      const sequence = inspection
        ? (mutation.command.sequence ?? 0)
        : Math.max(mutation.queueSequence ?? 0, mutation.command.sequence ?? 0);
      const commandRevision = mutation.command.revision ?? 0;
      const ordering = this.queueOrder(mutation.session);
      const existing = current.queueCommands.get(mutation.command.commandId);
      const knownClientMessageId =
        ordering.commands.get(mutation.command.commandId)?.clientMessageId ??
        existing?.clientMessageId;
      if (
        knownClientMessageId &&
        mutation.command.clientMessageId &&
        knownClientMessageId !== mutation.command.clientMessageId
      )
        return;
      const [knownSequence, knownRevision] = queueEvidenceClock(
        ordering,
        mutation.command,
        current.queueCommands.values(),
      );
      const previousEvidence = ordering.commands.get(
        mutation.command.commandId,
      );
      if (
        previousEvidence &&
        compareQueueClock(
          sequence,
          commandRevision,
          previousEvidence.sequence,
          previousEvidence.revision,
        ) <= 0
      ) {
        rememberQueueEvidence(ordering, mutation.command, sequence);
      }
      const receiptOnly = !mutation.terminalReceiptOnly
        ? ordering.receiptOnlyCompletions.get(mutation.command.commandId)
        : undefined;
      const receiptOnlySessionMatches =
        !current.runtimeSessionId ||
        !mutation.command.sessionId ||
        mutation.command.sessionId === current.runtimeSessionId;
      const restoresMissingReceiptOnlyNativeQueued =
        !existing &&
        Boolean(receiptOnly) &&
        mutation.command.state === "completed" &&
        mutation.command.nativeQueued === true &&
        sequence === receiptOnly!.sequence &&
        commandRevision >= receiptOnly!.revision &&
        receiptOnlySessionMatches &&
        !this.isQueueCommandDismissed(
          mutation.session,
          mutation.command.commandId,
        );
      const reconciledExisting =
        existing && receiptOnlySessionMatches
          ? reconcileReceiptOnlyNativeQueued(
              existing,
              mutation.command,
              receiptOnly,
              sequence,
              commandRevision,
            )
          : null;
      const behindSnapshot =
        sequence > 0 &&
        !inspection &&
        sequence <= ordering.snapshotSequence &&
        !current.queueCommands.has(mutation.command.commandId);
      const isRetrySaving =
        mutation.op === "queue_transition" &&
        mutation.command.state === "saving" &&
        existing?.state === "failed" &&
        existing.deliveryEvidence !== "terminal_uncertain" &&
        existing.errorCode !== -32011;
      const staleClock =
        !isRetrySaving &&
        (sequence > 0
          ? behindSnapshot ||
            compareQueueClock(
              sequence,
              commandRevision,
              knownSequence,
              knownRevision,
            ) <= 0
          : knownSequence > 0);
      if (staleClock) {
        if (reconciledExisting?.changed && existing) {
          const queueCommands = new Map(current.queueCommands);
          queueCommands.set(existing.commandId, reconciledExisting.updated);
          enrichVisibleQueueIdentity(
            queueCommands,
            reconciledExisting.updated,
            knownClientMessageId ?? mutation.command.clientMessageId,
            mutation.command.correlationOwned === true,
          );
          const updatedExisting = queueCommands.get(existing.commandId)!;
          rememberQueueEvidence(ordering, updatedExisting, sequence);
          ordering.receiptOnlyCompletions.delete(mutation.command.commandId);
          this.commit(mutation.session, {
            ...current,
            seenSourceEvents: commitSeen(),
            queueCommands,
            interruptedPrompts: acceptedInterruptionMarks(
              current.interruptedPrompts,
              mutation.interruptionEvidence ?? [],
              queueCommands,
              current.runtimeSessionId,
              mutation.correlationCurrent === true,
            ),
            queueRevision: Math.max(
              current.queueRevision,
              mutation.queueRevision ?? 0,
              commandRevision,
            ),
            queueSequence: Math.max(current.queueSequence, sequence),
          });
          return;
        }
        if (!restoresMissingReceiptOnlyNativeQueued) {
          if (reconciledExisting?.clearProvenance) {
            ordering.receiptOnlyCompletions.delete(mutation.command.commandId);
          }
          const enrichClientId =
            knownClientMessageId ?? mutation.command.clientMessageId;
          let enrichedQueueCommands: Map<string, NexusQueueCommand> | null = null;
          if (
            sequence > 0 &&
            needsEnrichVisibleQueueIdentity(
              current.queueCommands,
              existing,
              enrichClientId,
              mutation.command.correlationOwned === true,
            )
          ) {
            enrichedQueueCommands = new Map(current.queueCommands);
            enrichVisibleQueueIdentity(
              enrichedQueueCommands,
              existing,
              enrichClientId,
              mutation.command.correlationOwned === true,
            );
          }
          const nextInterruptedPrompts = acceptedInterruptionMarks(
            current.interruptedPrompts,
            mutation.interruptionEvidence ?? [],
            enrichedQueueCommands ?? current.queueCommands,
            current.runtimeSessionId,
            mutation.correlationCurrent === true,
          );
          if (
            enrichedQueueCommands ||
            nextInterruptedPrompts !== current.interruptedPrompts
          ) {
            this.commit(mutation.session, {
              ...current,
              seenSourceEvents: commitSeen(),
              ...(enrichedQueueCommands ? { queueCommands: enrichedQueueCommands } : {}),
              interruptedPrompts: nextInterruptedPrompts,
            });
          }
          return;
        }
      }
      rememberQueueEvidence(ordering, mutation.command, sequence);
      const queueRevision = Math.max(
        current.queueRevision,
        mutation.queueRevision ?? 0,
        commandRevision,
      );
      let optimisticId: string | null = null;
      if (
        mutation.command.clientMessageId &&
        mutation.command.correlationOwned === true
      ) {
        for (const [id, queued] of current.queueCommands) {
          if (
            id !== mutation.command.commandId &&
            sameQueueCommand(queued, mutation.command)
          ) {
            optimisticId = id;
            break;
          }
        }
      }
      const previous =
        current.queueCommands.get(mutation.command.commandId) ??
        (optimisticId ? current.queueCommands.get(optimisticId) : undefined);
      const clearedFailure =
        mutation.command.state !== "failed"
          ? {
              error: undefined,
              errorCode: undefined,
              errorReason: undefined,
              deliveryEvidence: mutation.command.deliveryEvidence,
            }
          : {};
      let nextCommandReceipts = current.commandReceipts;
      if (
        mutation.command.state !== "failed" &&
        (knownClientMessageId ?? mutation.command.clientMessageId)
      ) {
        const clientId =
          knownClientMessageId ?? mutation.command.clientMessageId!;
        const receiptKey = JSON.stringify([
          mutation.laneKey ?? current.runtimeSessionId,
          clientId,
        ]);
        if (this.terminalReceipts.get(receiptKey)?.state === "failed") {
          this.terminalReceipts.delete(receiptKey);
        }
        if (current.commandReceipts.get(receiptKey)?.state === "failed") {
          const mutableReceipts = new Map(current.commandReceipts);
          mutableReceipts.delete(receiptKey);
          nextCommandReceipts = mutableReceipts;
        }
      }
      const updated: NexusQueueCommand = {
        ...previous,
        ...mutation.command,
        ...clearedFailure,
        ...(knownClientMessageId
          ? { clientMessageId: knownClientMessageId }
          : {}),
        ...(sequence > 0 ? { sequence } : {}),
        text: mutation.command.text || previous?.text || "",
        createdAt:
          mutation.command.createdAt || previous?.createdAt || Date.now(),
      };
      if (sequence === 0 && updated.state === "queued") {
        if (!ordering.localQueuedBaselineSeq.has(updated.commandId)) {
          ordering.localQueuedBaselineSeq.set(updated.commandId, current.queueSequence);
        }
      } else if (sequence > 0) {
        ordering.localQueuedBaselineSeq.delete(updated.commandId);
      }
      const preservedReceiptOnlyNativeQueued =
        mutation.terminalReceiptOnly === true
          ? applyReceiptOnlyCompletionProvenance(
              ordering,
              previous,
              updated.commandId,
              updated.state,
              sequence,
              updated.revision ?? 0,
              mutation.terminalReceiptProvesDelivered === true,
            )
          : (ordering.receiptOnlyCompletions.delete(updated.commandId), false);
      if (
        (mutation.command.state === "completed" &&
          mutation.command.nativeQueued === true) ||
        preservedReceiptOnlyNativeQueued
      ) {
        updated.nativeQueued = true;
      } else {
        delete updated.nativeQueued;
      }
      const nextQueueSequence = Math.max(current.queueSequence, sequence);
      const nextRedirectMode =
        current.observation?.steerCapability ??
        mutation.redirectMode ??
        current.redirectMode;
      const seenSourceEvents = commitSeen();
      if (
        !optimisticId &&
        previous &&
        sameQueueCommandState(previous, updated) &&
        queueRevision === current.queueRevision &&
        nextQueueSequence === current.queueSequence &&
        nextRedirectMode === current.redirectMode &&
        seenSourceEvents === current.seenSourceEvents &&
        current.queueCommands.size <= SESSION_QUEUE_COMMAND_LIMIT &&
        acceptedInterruptionMarks(
          current.interruptedPrompts,
          mutation.interruptionEvidence ?? [],
          current.queueCommands,
          current.runtimeSessionId,
          mutation.correlationCurrent === true,
        ) === current.interruptedPrompts
      ) {
        return;
      }
      const queueCommands = new Map(current.queueCommands);
      if (
        mutation.command.clientMessageId &&
        mutation.command.correlationOwned === true
      ) {
        for (const [id, queued] of queueCommands) {
          if (
            id !== mutation.command.commandId &&
            sameQueueCommand(queued, mutation.command)
          ) {
            queueCommands.delete(id);
          }
        }
      }
      queueCommands.set(mutation.command.commandId, updated);
      const interruptedPrompts = acceptedInterruptionMarks(
        current.interruptedPrompts,
        mutation.interruptionEvidence ?? [],
        queueCommands,
        current.runtimeSessionId,
        mutation.correlationCurrent === true,
      );
      trimQueueCommands(queueCommands, current.nativeSubmissions);
      const reconciledResends = reconcilePendingInterruptedResends(
        current.pendingInterruptedResends,
        current.resolvedInterruptedPrompts,
        current.resolvedInterruptedReplacements,
        [updated],
      );
      this.commit(mutation.session, {
        ...current,
        seenSourceEvents,
        commandReceipts: nextCommandReceipts,
        queueCommands,
        interruptedPrompts,
        ...reconciledResends,
        queueRevision,
        queueSequence: nextQueueSequence,
        redirectMode: nextRedirectMode,
      });
      this.notifyPromptRejected(mutation.session, updated, mutation.runtimeSessionId ?? current.runtimeSessionId);
      return;
    }
    if (mutation.op === "stream_error") {
      const next: NexusStreamError | null =
        mutation.active === true
          ? {
              closeCode: typeof mutation.closeCode === "number" ? mutation.closeCode : null,
              closeReason:
                typeof mutation.closeReason === "string" && mutation.closeReason.trim()
                  ? mutation.closeReason.trim().slice(0, 200)
                  : null,
              count: typeof mutation.count === "number" ? mutation.count : 0,
            }
          : null;
      if (next === null && !current.streamError) return;
      this.commit(mutation.session, { ...current, streamError: next });
      return;
    }
    if (mutation.op === "queue_authority") {
      // Gateway wire contract: fatal:false queue.err degrades authority;
      // queue.restored re-arms it. Queue facts themselves stay untouched —
      // authority only gates whether the affordance may trust/act on them.
      if (mutation.available === false) {
        const phase =
          typeof mutation.phase === "string" &&
          QUEUE_ERR_PHASES.has(mutation.phase)
            ? (mutation.phase as NexusQueueErrPhase)
            : null;
        this.commit(mutation.session, {
          ...current,
          queueAuthority: {
            available: false,
            error:
              typeof mutation.error === "string"
                ? mutation.error
                : "Live queue updates are temporarily unavailable.",
            phase,
            restoredSeq: current.queueAuthority.restoredSeq,
          },
        });
        return;
      }
      // Restore requires an explicit boolean true (the review,
      // direct message). Malformed frames with absent
      // or non-boolean availability must not clear a real outage.
      if (mutation.available !== true) return;
      this.commit(mutation.session, {
        ...current,
        queueAuthority: {
          available: true,
          error: null,
          phase: null,
          restoredSeq:
            typeof mutation.seq === "number"
              ? mutation.seq
              : current.queueAuthority.restoredSeq,
        },
      });
      return;
    }
    if (
      mutation.op === "input_ack" ||
      mutation.op === "input_error" ||
      mutation.op === "input_uncertain"
    ) {
      if (!mutation.clientMessageId) return;
      if (
        [...current.commandReceipts.values()].some(
          (receipt) => receipt.clientId === mutation.clientMessageId,
        )
      )
        return;
      if (
        mutation.op !== "input_ack" &&
        current.inputResults.get(mutation.clientMessageId)?.ok
      )
        return;
      const inputResults = new Map(current.inputResults);
      if (
        inputResults.size >= 128 &&
        !inputResults.has(mutation.clientMessageId)
      ) {
        const oldest = inputResults.keys().next().value;
        if (typeof oldest === "string") inputResults.delete(oldest);
      }
      inputResults.set(mutation.clientMessageId, {
        ok: mutation.op === "input_ack",
        ...(mutation.op === "input_uncertain" ? { uncertain: true } : {}),
        ...(typeof mutation.error === "string"
          ? { error: mutation.error }
          : {}),
      });
      this.commit(mutation.session, {
        ...current,
        seenSourceEvents: commitSeen(),
        inputResults,
      });
      if (mutation.op === "input_error" && mutation.correlationCurrent === true) {
        this.onPromptRejected?.(mutation.session, mutation.clientMessageId,
          typeof mutation.error === "string" ? mutation.error : undefined);
      }
      return;
    }
    // A restored row already includes its witnessed source sequence, even
    // though this process has never seen the individual START/CONTENT IDs.
    const rowId = mutation.op === "upsert" && mutation.row ? rowIdentity(mutation.row) : mutation.rowId;
    const retained = rowId ? current.rows.get(rowId) : undefined;
    const sourceSeq = mutation.sourceSeq ?? mutation.row?.sourceSeq;
    if (retained && retained.sourceSeq != null) {
      if (isSourceNewer(retained.sourceSeq, sourceSeq)) return;
      const fragment = mutation.op === "append_text" || mutation.op === "append_tool_args";
      if (sourceSeq != null && String(sourceSeq) === String(retained.sourceSeq)) {
        const hasContent = hasStreamContent(retained);
        // START and CONTENT can share one update sequence. A blank START
        // contains no fragment; distinct live CONTENT events are deduplicated
        // above by their event IDs. A restored nonempty aggregate has no such
        // receipt history, so replay must neither append to it nor reopen it.
        if (hasContent && fragment && !(sourceIdentity && this.liveFragmentRows.has(retained))) return;
        const opening = mutation.op === "upsert" && mutation.row && isOpeningPlaceholder(mutation.row);
        if (hasContent && opening) return;
      }
      const alreadyFinal = retained.settled && !isSourceNewer(sourceSeq, retained.sourceSeq);
      if (alreadyFinal && (fragment ||
          (mutation.op === "upsert" && !mutation.row?.settled))) return;
    }
    if (current.readFurtherUp && !current.hasAfter && !mutation.row?.evidence &&
        ["upsert", "append_text", "append_tool_args"].includes(mutation.op) && rowId && !retained && current.rows.size >= LARGE_ROW_LIMIT) {
      this.holdForReader(mutation.session);
      current = this.currentState(mutation.session);
    }
    const cutTail = current.hasAfter ? this.cutTails.get(mutation.session) : undefined;
    if (cutTail && rowId && !retained && !mutation.row?.evidence &&
        ["upsert", "append_text", "append_tool_args", "settle", "remove"].includes(mutation.op)) {
      // No row that is shown, or being read, makes room for a new one here. It waits for the way back to the end.
      if (mutation.op === "upsert" && mutation.row &&
          this.isRetiredLiveReplay(mutation.session, rowId, { ...mutation.row, sourceSeq: sourceSeq ?? undefined })) return;
      holdBack(cutTail, mutation, rowId);
      const answers = mutation.op !== "settle" && mutation.op !== "remove" && mutation.row?.role !== "operator";
      this.commit(mutation.session, {
        ...current,
        seenSourceEvents: commitSeen(),
        waitingMessages: cutTail.messages.size,
        ...(mutation.row?.role === "operator" ? { nativeSubmissions: this.observeNativeSubmissions(current, [mutation.row]) } : {}),
        ...(answers && isUnkeyedProviderTurnFailure(current.providerTurnFailure) ? { providerTurnFailure: null } : {}),
      });
      return;
    }
    if (mutation.op === "settle") {
      // Unstamped terminal / settle markers only close openRowIds; Markdown
      // static settlement requires an accepted final redraw carrying its own
      // exact-version attestation so a rejected older redraw can never settle
      // a newer version currently on screen.
      let openRowIds: ReadonlySet<string> = current.openRowIds;
      if (mutation.rowId && current.openRowIds.has(mutation.rowId)) {
        const nextOpen = this.writableSet(current.openRowIds);
        nextOpen.delete(mutation.rowId);
        openRowIds = nextOpen;
      }
      const settledRow = mutation.rowId ? current.rows.get(mutation.rowId) : undefined;
      const clearFailureOnSettle = Boolean(
        isUnkeyedProviderTurnFailure(current.providerTurnFailure) &&
        mutation.rowId &&
        (current.openRowIds.has(mutation.rowId) ||
          (settledRow && settledRow.role !== "operator")),
      );
      this.commit(mutation.session, {
        ...current,
        seenSourceEvents: commitSeen(),
        openRowIds,
        ...(clearFailureOnSettle ? { providerTurnFailure: null } : {}),
      });
      return;
    }

    if (
      mutation.op === "upsert" &&
      mutation.row &&
      rowId &&
      !current.rows.has(rowId) &&
      this.isRetiredLiveReplay(mutation.session, rowId, {
        ...mutation.row,
        sourceSeq: mutation.sourceSeq ?? mutation.row.sourceSeq,
      })
    ) {
      return;
    }
    if (mutation.rowId && mutation.op !== "upsert") {
      // A remove or a new fragment is news about the row, not a replay.
      this.retiredLiveRows.get(mutation.session)?.delete(mutation.rowId);
    }
    let rows = this.writableMap(current.rows);
    let returningId: string | undefined;
    const rowRevisions = this.writableMap(current.rowRevisions);
    let settledRowRevisions: ReadonlyMap<string, number> =
      current.settledRowRevisions;
    let liveSavedCeilings: ReadonlyMap<string, NexusLiveSavedCeiling> =
      current.liveSavedCeilings;
    const clearLiveCeiling = (id: string) => {
      const parked = this.parkedLiveHeads.get(mutation.session);
      if (parked) {
        parked.delete(id);
        if (parked.size === 0) this.parkedLiveHeads.delete(mutation.session);
      }
      if (!liveSavedCeilings.has(id)) return;
      const nextCeilings = this.writableMap(liveSavedCeilings);
      nextCeilings.delete(id);
      liveSavedCeilings = nextCeilings;
    };
    const clearSettled = (rowId: string) => {
      if (!settledRowRevisions.has(rowId)) return;
      const nextSettled = this.writableMap(settledRowRevisions);
      nextSettled.delete(rowId);
      settledRowRevisions = nextSettled;
    };
    const openRowIds = this.writableSet(current.openRowIds);
    let nativeSubmissions = current.nativeSubmissions;
    let artifactsChanged = false;
    let inboxChanged = false;
    let timelineChanged = false;
    let clearProviderTurnFailure = false;
    if (mutation.op === "remove" && mutation.rowId) {
      this.retiredRightAnchors.get(mutation.session)?.delete(mutation.rowId);
      const removedRow = rows.get(mutation.rowId);
      artifactsChanged = Boolean(removedRow?.tool);
      inboxChanged = isInboxCandidateRow(removedRow);
      timelineChanged = isTimelineCandidateRow(removedRow);
      rows.delete(mutation.rowId);
      rowRevisions.delete(mutation.rowId);
      openRowIds.delete(mutation.rowId);
      clearSettled(mutation.rowId);
      clearLiveCeiling(mutation.rowId);
      this.retireCanonicalRow(mutation.session, mutation.rowId);
    } else if (mutation.op === "upsert" && mutation.row) {
      const id = rowIdentity(mutation.row);
      if (!rows.has(id)) returningId = id;
      if (!rows.has(id) && mutation.row.role === "operator") this.noteTurnSign(mutation.session, false);
      clearLiveCeiling(id);
      const incomingSourceSeq = mutation.sourceSeq ?? mutation.row.sourceSeq;
      // Upsert is an authoritative row snapshot, not a delta. Reconnect and
      // settled replays redraw incomplete rows by stable message/tool id.
      const nextRev = current.revision + 1;
      const previousRow = rows.get(id);
      this.freezeCanonicalRowBeforeReplace(mutation.session, id, previousRow);
      // A redraw never moves a message later in time. Gateway AG-UI frames
      // carry no timestamp, so a reconnect or restart replay is stamped with
      // the moment Lens observed it; keep the row's earlier known time.
      const keptWhen =
        previousRow && previousRow.when > 0 && !(mutation.row.when > 0 && mutation.row.when <= previousRow.when)
          ? previousRow.when
          : mutation.row.when;
      rows.set(id, {
        ...mutation.row,
        when: keptWhen,
        sourceSeq: incomingSourceSeq,
      });
      if (mutation.row.role === "operator" || mutation.row.evidence) {
        nativeSubmissions = this.observeNativeSubmissions(current, [mutation.row]);
      }
      if (
        isUnkeyedProviderTurnFailure(current.providerTurnFailure) &&
        mutation.row.role !== "operator" &&
        (mutation.row.when === 0 ||
          previousRow == null ||
          mutation.row.text !== previousRow.text ||
          mutation.row.tool?.status !== previousRow.tool?.status ||
          mutation.row.tool?.args !== previousRow.tool?.args ||
          mutation.row.tool?.result !== previousRow.tool?.result)
      ) {
        clearProviderTurnFailure = true;
      }
      rowRevisions.set(id, nextRev);
      const canAttestSettled =
        mutation.row.settled === true &&
        mutation.row.tool?.status !== "running" &&
        incomingSourceSeq != null &&
        !(Boolean(mutation.row.messageId) && mutation.row.text === "");
      if (canAttestSettled) {
        openRowIds.delete(id);
        const nextSettled = this.writableMap(settledRowRevisions);
        nextSettled.set(id, nextRev);
        settledRowRevisions = nextSettled;
      } else {
        clearSettled(id);
        if (
          mutation.row.tool?.status === "running" ||
          (Boolean(mutation.row.messageId) && mutation.row.text === "")
        ) {
          openRowIds.add(id);
        } else if (mutation.row.tool) {
          openRowIds.delete(id);
        }
      }
      artifactsChanged = Boolean(mutation.row.tool);
      inboxChanged = isInboxCandidateRow(previousRow) || isInboxCandidateRow(mutation.row);
      timelineChanged = isTimelineCandidateRow(previousRow) || isTimelineCandidateRow(mutation.row);
    } else if (mutation.rowId && typeof mutation.delta === "string") {
      clearLiveCeiling(mutation.rowId);
      if (!rows.has(mutation.rowId)) returningId = mutation.rowId;
      const existing = rows.get(mutation.rowId) ?? fallbackRow(mutation.rowId);
      if (mutation.op === "append_text") {
        if (isUnkeyedProviderTurnFailure(current.providerTurnFailure)) clearProviderTurnFailure = true;
        const updated = {
          ...existing,
          text: existing.text + mutation.delta,
          ...(existing.settled ? { settled: false } : {}),
          sourceSeq: mutation.sourceSeq ?? existing.sourceSeq,
        };
        if (isInboxCandidateRow(existing) || isInboxCandidateRow(updated)) {
          inboxChanged = true;
        }
        if (isTimelineCandidateRow(existing) || isTimelineCandidateRow(updated)) {
          timelineChanged = true;
        }
        this.liveFragmentRows.add(updated);
        this.freezeCanonicalRowBeforeReplace(mutation.session, mutation.rowId, existing);
        rows.set(mutation.rowId, updated);
        rowRevisions.set(mutation.rowId, current.revision + 1);
        openRowIds.add(mutation.rowId);
        clearSettled(mutation.rowId);
      } else if (mutation.op === "append_tool_args" && existing.tool) {
        if (isUnkeyedProviderTurnFailure(current.providerTurnFailure)) clearProviderTurnFailure = true;
        const updated = {
          ...existing,
          sourceSeq: mutation.sourceSeq ?? existing.sourceSeq,
          ...(existing.settled ? { settled: false } : {}),
          tool: { ...existing.tool, args: existing.tool.args + mutation.delta },
        };
        this.liveFragmentRows.add(updated);
        this.freezeCanonicalRowBeforeReplace(mutation.session, mutation.rowId, existing);
        rows.set(mutation.rowId, updated);
        rowRevisions.set(mutation.rowId, current.revision + 1);
        openRowIds.add(mutation.rowId);
        clearSettled(mutation.rowId);
        artifactsChanged = true;
      }
    }
    const applyEvictedRows: Array<[string, NexusStreamRow]> = [];
    const applyCanonical = this.canonicalRows.get(mutation.session);
    if (returningId) {
      const right = this.retiredRightAnchors.get(mutation.session)?.get(returningId);
      if (right && applyCanonical?.has(right) && rows.has(right) && !applyCanonical.has(returningId)) {
        const ids = [...rows.keys()];
        ids.splice(ids.indexOf(right), 0, returningId);
        rows = orderRowsByIds(rows, ids);
      }
    }
    let applyEvictedSaved = false;
    let applyEvictedEvidence = false;
    trimRows(rows, rowRevisions, openRowIds, this.rowLimit(mutation.session), "front", undefined, (evicted, row) => {
      applyEvictedRows.push([evicted, row]);
      if (isInboxCandidateRow(row)) inboxChanged = true;
      if (isTimelineCandidateRow(row)) timelineChanged = true;
      if (row.evidence) applyEvictedEvidence = true;
      if (row.evidence || applyCanonical?.has(evicted)) applyEvictedSaved = true;
      clearSettled(evicted);
      clearLiveCeiling(evicted);
      this.retireCanonicalRow(mutation.session, evicted);
    });
    const applyTrimmedCursor = this.reconcileBeforeCursorAfterFrontTrim(
      mutation.session,
      rows,
      rowRevisions,
      openRowIds,
      applyEvictedRows,
      applyEvictedSaved,
      applyEvictedEvidence,
      current.beforeCursor,
      current.hasBefore,
      Boolean(current.beforeCursorSynthetic),
      liveSavedCeilings,
      (extraEvicted) => {
        clearSettled(extraEvicted);
        clearLiveCeiling(extraEvicted);
        this.retireCanonicalRow(mutation.session, extraEvicted);
      },
    );
    const deferSort = Boolean(this.batchDepth > 0 && this.batchPendingRowFinalize);
    const nextRows = deferSort
      ? rows
      : orderStreamRowsMap(rows, current.deliveryEvents);
    if (deferSort) {
      this.batchPendingRowFinalize!.add(mutation.session);
    }
    if (artifactsChanged) this.bumpArtifactRevision(mutation.session);
    if (inboxChanged) this.bumpInboxRevision(mutation.session);
    if (timelineChanged) this.bumpTimelineRevision(mutation.session);
    this.commit(mutation.session, {
      ...current,
      seenSourceEvents: commitSeen(),
      rows: nextRows,
      nativeSubmissions,
      rowRevisions,
      settledRowRevisions,
      liveSavedCeilings,
      openRowIds,
      hasBefore: applyTrimmedCursor.hasBefore,
      beforeCursor: applyTrimmedCursor.beforeCursor,
      beforeCursorSynthetic: applyTrimmedCursor.beforeCursorSynthetic,
      ...(clearProviderTurnFailure ? { providerTurnFailure: null } : {}),
    });
  }

  private finalizeBatchRows(session: string, skipFinalSort: boolean): void {
    if (skipFinalSort) return;
    const current = this.currentState(session);
    const orderedRows = orderStreamRowsMap(current.rows, current.deliveryEvents);
    this.sessions.set(session, {
      ...current,
      rows: orderedRows,
    });
  }

  /**
   * Keep `beforeCursor` and `hasBefore` consistent whenever front
   * trimming evicts saved/canonical rows off the top of `rows`, and retire matching
   * settled live rows so detached live copies never jump to index 0 after their
   * saved PACT anchor is evicted.
   */
  private reconcileBeforeCursorAfterFrontTrim(
    session: string,
    rows: Map<string, NexusStreamRow>,
    rowRevisions: Map<string, number>,
    openRowIds: Set<string>,
    evictedRows: ReadonlyArray<readonly [string, NexusStreamRow]>,
    evictedSaved: boolean,
    evictedEvidence: boolean,
    currentBeforeCursor: NexusStreamCursor | null,
    currentHasBefore: boolean,
    currentBeforeCursorSynthetic: boolean,
    liveSavedCeilings: ReadonlyMap<string, NexusLiveSavedCeiling>,
    onExtraEvict?: (rowId: string) => void,
    keepFreshPageCursor = false,
    pruneStaleLiveFloor = false,
  ): {
    beforeCursor: NexusStreamCursor | null;
    hasBefore: boolean;
    beforeCursorSynthetic: boolean;
  } {
    // 1. Retire settled live rows whose matching saved PACT evidence was evicted
    //    (covering tool_call, user_input clientMessageId/messageId/bus:m_*,
    // text/thinking itemId, and nexus-occurrence:revision 1:*), OR whose ceiling /
    //    real-epoch timestamp sits strictly older than the oldest kept PACT row.
    if (evictedEvidence || pruneStaleLiveFloor) {
      const evictedAnchors = new Set<string>();
      for (const [, row] of evictedRows) {
        for (const anchor of savedEvidenceAnchors(row)) {
          evictedAnchors.add(anchor);
        }
      }
      const keptSavedAnchors = new Set<string>();
      const minKeptRevByRoot = new Map<string, number>();
      let minKeptSavedWhen: number | null = null;
      for (const row of rows.values()) {
        if (!row.evidence) continue;
        for (const anchor of savedEvidenceAnchors(row)) {
          keptSavedAnchors.add(anchor);
        }
        const rootId = row.evidence.nativeVersion?.fileIdentity ?? null;
        const rev = row.evidence.entry?.revision;
        if (rootId && typeof rev === "number") {
          const prev = minKeptRevByRoot.get(rootId);
          if (prev === undefined || rev < prev) {
            minKeptRevByRoot.set(rootId, rev);
          }
        }
        if (
          typeof row.when === "number" &&
          Number.isFinite(row.when) &&
          row.when >= REAL_EPOCH_MS_FLOOR &&
          (minKeptSavedWhen === null || row.when < minKeptSavedWhen)
        ) {
          minKeptSavedWhen = row.when;
        }
      }
      const entries = [...rows.entries()];
      const totalRows = entries.length;
      const unproven = unprovenRows(rows, openRowIds, new Set([...evictedAnchors, ...(this.savedSeen.get(session)?.anchors ?? [])]));
      // Merge-from-the-bottom protection: heuristic front-eviction
      // must never bulk-retire visible rows inside the bottom viewport window
      // (e.g. collapsing 300 -> 136 live `agy` thought/occurrence rows in one
      // frame and blanking the top third of the pane above bottom tool rows).
      const visibleTailStart = Math.max(0, totalRows - VISIBLE_TAIL_PROTECT_ROWS);
      const retiredLiveIds: string[] = [];
      const heuristicRetired = new Set<string>();
      let protectedVisibleSkipped = 0;
      for (let idx = 0; idx < totalRows; idx += 1) {
        const [id, row] = entries[idx]!;
        if (row.evidence || openRowIds.has(id) || row.settled === false) continue;
        const anchors = liveRowAnchors(row);
        const matchedEvictedAnchor =
          evictedAnchors.size > 0 &&
          anchors.some((anchor) => evictedAnchors.has(anchor) && !keptSavedAnchors.has(anchor));
        if (matchedEvictedAnchor) {
          rows.delete(id);
          rowRevisions.delete(id);
          retiredLiveIds.push(id);
          this.markRetiredLive(session, id, row);
          onExtraEvict?.(id);
          continue;
        }
        if (unproven.has(id)) continue;
        if (heuristicRetired.size >= MAX_OFFSCREEN_HEURISTIC_RETIRE_PER_PASS) {
          continue;
        }
        const hasKeptSavedAnchor = anchors.some((anchor) => keptSavedAnchors.has(anchor));
        const hasValidWhen =
          typeof row.when === "number" &&
          Number.isFinite(row.when) &&
          row.when >= REAL_EPOCH_MS_FLOOR;
        const isAncientGhost = Boolean(
          evictedEvidence &&
            minKeptSavedWhen !== null &&
            hasValidWhen &&
            row.when + ANCIENT_ORPHAN_SLACK_MS < minKeptSavedWhen &&
            !hasKeptSavedAnchor,
        );
        if (isAncientGhost) {
          rows.delete(id);
          rowRevisions.delete(id);
          retiredLiveIds.push(id);
          heuristicRetired.add(id);
          this.markRetiredLive(session, id, row);
          onExtraEvict?.(id);
          continue;
        }
        const ceiling = liveSavedCeilings.get(id);
        const ceilingOlderThanFloor = Boolean(
          ceiling &&
            ceiling.rootId &&
            typeof ceiling.revision === "number" &&
            minKeptRevByRoot.has(ceiling.rootId) &&
            ceiling.revision < minKeptRevByRoot.get(ceiling.rootId)!,
        );
        const timestampOlderThanFloor = Boolean(
          evictedEvidence &&
            minKeptSavedWhen !== null &&
            hasValidWhen &&
            row.when + STALE_LIVE_FLOOR_SLACK_MS < minKeptSavedWhen &&
            !hasKeptSavedAnchor,
        );
        if (ceilingOlderThanFloor || timestampOlderThanFloor) {
          if (idx >= visibleTailStart) {
            protectedVisibleSkipped += 1;
            continue;
          }
          rows.delete(id);
          rowRevisions.delete(id);
          retiredLiveIds.push(id);
          heuristicRetired.add(id);
          this.markRetiredLive(session, id, row);
          onExtraEvict?.(id);
        }
      }
      if (heuristicRetired.size) {
        const hints = this.retiredRightAnchors.get(session) ?? new Map<string, string>();
        const canonical = this.canonicalRows.get(session);
        let right: string | undefined;
        for (let i = entries.length - 1; i >= 0; i--) {
          const id = entries[i]![0];
          if (rows.has(id) && canonical?.has(id)) right = id;
          if (!heuristicRetired.has(id)) continue;
          hints.delete(id);
          if (right) hints.set(id, right);
        }
        while (hints.size > SESSION_STREAM_ROW_LIMIT) hints.delete(hints.keys().next().value!);
        this.retiredRightAnchors.set(session, hints);
      }
      if (retiredLiveIds.length > 0) {
        emitChatStreamLog({
          event: "chat.stream.detached_live_retired",
          level: "info",
          outcome: "ok",
          sessionId: session,
          summary: `retired ${retiredLiveIds.length} detached live row(s) after PACT front-eviction`,
          data: {
            retiredCount: retiredLiveIds.length,
            heuristicRetiredCount: heuristicRetired.size,
            protectedVisibleSkipped,
            evictedCount: evictedRows.length,
            remainingRows: rows.size,
          },
        });
      }
    }

    if (evictedEvidence) this.markHoles(session, rows, evictedRows.map(([, row]) => row));

    if (evictedRows.length === 0) {
      return {
        beforeCursor: currentBeforeCursor,
        hasBefore: currentHasBefore,
        beforeCursorSynthetic: currentBeforeCursorSynthetic,
      };
    }

    const evictedIdSet = new Set(evictedRows.map(([id]) => id));
    const cursorRowEvicted = Boolean(
      currentBeforeCursor?.rowId && evictedIdSet.has(currentBeforeCursor.rowId),
    );
    if (
      (keepFreshPageCursor && !cursorRowEvicted) ||
      (!evictedSaved && !evictedEvidence && !cursorRowEvicted)
    ) {
      return {
        beforeCursor: currentBeforeCursor,
        hasBefore: currentHasBefore,
        beforeCursorSynthetic: currentBeforeCursorSynthetic,
      };
    }

    // 2. Prefer the oldest authentic Gateway page boundary still present in `rows`
    //    so Load Earlier starts at a real opaque Gateway cursor with zero scroll-back hole.
    const boundaries = this.pageBoundaries.get(session);
    if (boundaries && boundaries.size > 0) {
      for (const id of rows.keys()) {
        const boundary = boundaries.get(id);
        if (boundary && boundary.hasBefore && boundary.beforeCursor?.rowId) {
          if (
            currentBeforeCursor?.rowId !== boundary.beforeCursor.rowId ||
            !currentHasBefore ||
            currentBeforeCursorSynthetic
          ) {
            emitChatStreamLog({
              event: "chat.cursor.front_trim_advanced",
              level: "info",
              outcome: "ok",
              sessionId: session,
              summary: "advanced beforeCursor to authentic page boundary after front-trim",
              data: {
                synthetic: false,
                evictedCount: evictedRows.length,
                cursorRowId: boundary.beforeCursor.rowId,
                cursorSeq: boundary.beforeCursor.seq ?? null,
                previousCursorRowId: currentBeforeCursor?.rowId ?? null,
                remainingRows: rows.size,
              },
            });
          }
          return {
            beforeCursor: boundary.beforeCursor,
            hasBefore: true,
            beforeCursorSynthetic: false,
          };
        }
      }
    }

    // 3. No intermediate authentic page cut exists (e.g. a single saved page pushed
    //    past the row limit by live turns): move `beforeCursor` to the oldest kept
    //    saved/canonical row (or oldest kept row) and set `hasBefore = true`.
    const canonical = this.canonicalRows.get(session);
    let oldestKeptSavedId: string | null = null;
    for (const [id, row] of rows) {
      if (row.evidence || canonical?.has(id)) {
        oldestKeptSavedId = id;
        break;
      }
    }
    const oldestKeptId = oldestKeptSavedId ?? rows.keys().next().value ?? null;
    if (typeof oldestKeptId !== "string") {
      if (evictedEvidence) {
        emitChatStreamLog({
          event: "chat.cursor.synthetic_minted",
          level: "warn",
          outcome: "held",
          sessionId: session,
          summary: "front-trim evicted all saved rows; marked cursor synthetic for clean reanchor",
          data: {
            synthetic: true,
            evictedCount: evictedRows.length,
            cursorRowId: null,
            previousCursorRowId: currentBeforeCursor?.rowId ?? null,
            remainingRows: rows.size,
          },
        });
      }
      return {
        beforeCursor: null,
        hasBefore: currentHasBefore || evictedSaved || evictedEvidence,
        beforeCursorSynthetic: evictedEvidence,
      };
    }
    const oldestRow = rows.get(oldestKeptId);
    const isGatewayEvidence = Boolean(oldestRow?.evidence);
    const synthetic =
      isGatewayEvidence && (currentBeforeCursorSynthetic || !cursorRowEvicted);
    const nextCursor = {
      rowId: oldestKeptId,
      seq: oldestRow?.evidence?.entry?.revision ?? currentBeforeCursor?.seq ?? null,
    };
    const syntheticJustMinted = synthetic && !currentBeforeCursorSynthetic;
    if (
      syntheticJustMinted ||
      currentBeforeCursor?.rowId !== nextCursor.rowId ||
      !currentHasBefore
    ) {
      emitChatStreamLog({
        event: synthetic ? "chat.cursor.synthetic_minted" : "chat.cursor.front_trim_advanced",
        level: synthetic ? "warn" : "info",
        outcome: synthetic ? "held" : "ok",
        sessionId: session,
        summary: synthetic
          ? "minted synthetic beforeCursor after front-trimming saved rows without intermediate page cut"
          : "advanced beforeCursor to oldest kept row after front-trim",
        data: {
          synthetic,
          evictedCount: evictedRows.length,
          cursorRowId: nextCursor.rowId,
          cursorSeq: nextCursor.seq,
          previousCursorRowId: currentBeforeCursor?.rowId ?? null,
          remainingRows: rows.size,
        },
      });
    }
    return {
      beforeCursor: nextCursor,
      hasBefore: true,
      beforeCursorSynthetic: synthetic,
    };
  }

  private queueOrder(session: string): QueueOrdering {
    let ordering = this.queueOrdering.get(session);
    if (!ordering) {
      ordering = {
        snapshotSequence: 0,
        activityRevision: 0,
        commands: new Map(),
        receiptOnlyCompletions: new Map(),
        localQueuedBaselineSeq: new Map(),
        handledSendNow: null,
      };
      this.queueOrdering.set(session, ordering);
    }
    return ordering;
  }

  /**
   * One saved page landed: it covers its own stretch of records (and, read
   * backward, the stretch up to the window it was read before). Unread
   * stretches it covers go; a page that starts a new window after saved rows
   * it does not join opens one. Never inferred from arrival or array order.
   */
  private recordHistoryPage(
    session: string,
    ordered: ReadonlyMap<string, NexusStreamRow>,
    wasPresent: (id: string) => boolean,
    pageIds: readonly string[],
    joinsNext: boolean,
  ): void {
    const page = new Set(pageIds);
    const saved: Array<[string, RecordPosition]> = [];
    for (const [id, row] of ordered) {
      const position = recordPosition(row);
      if (position) saved.push([id, position]);
    }
    const first = saved.findIndex(([id]) => page.has(id));
    if (first < 0) return;
    let last = first;
    for (let index = saved.length - 1; index > first; index -= 1) {
      if (page.has(saved[index]![0])) { last = index; break; }
    }
    const from = saved[first]![1];
    const to = saved[last]![1];
    const next = joinsNext ? saved[last + 1]?.[1] : undefined;
    const coveredTo = next && next.file === to.file && comparePositions(next, to) > 0 ? next : to;
    const gaps: HistoryGap[] = [];
    const keep = (gap: HistoryGap) => {
      if (comparePositions(gap.lo, gap.hi) >= 0 || adjacentPositions(gap.lo, gap.hi)) return;
      if (!gaps.some((other) => samePosition(other.lo, gap.lo) && samePosition(other.hi, gap.hi))) gaps.push(gap);
    };
    for (const gap of this.historyGaps.get(session) ?? []) {
      if (gap.lo.file !== from.file) { keep(gap); continue; }
      if (comparePositions(gap.lo, from) < 0) keep({ lo: gap.lo, hi: minPosition(gap.hi, from) });
      if (comparePositions(gap.hi, coveredTo) > 0) keep({ lo: maxPosition(gap.lo, coveredTo), hi: gap.hi });
    }
    const before = saved[first - 1]?.[1];
    if (before && before.file === from.file && !wasPresent(saved[first]![0])) keep({ lo: before, hi: from });
    if (gaps.length) this.historyGaps.set(session, gaps.slice(-HISTORY_GAP_LIMIT));
    else this.historyGaps.delete(session);
  }

  private rememberCanonicalContent(
    session: string,
    rows: readonly NexusStreamRow[],
    replace = false,
    retainedRows?: ReadonlyMap<string, NexusStreamRow>,
  ): void {
    const content = replace
      ? new Map<string, CanonicalContentEntry>()
      : (this.canonicalContent.get(session) ?? new Map<string, CanonicalContentEntry>());
    const canWeakRef = typeof WeakRef === "function";
    for (const row of rows) {
      const id = rowIdentity(row);
      if (canWeakRef && retainedRows?.get(id) === row) {
        content.set(id, {
          sourceRow: new WeakRef(row),
          ...(row.recordingGap !== undefined ? { recordingGap: row.recordingGap } : {}),
        });
      } else {
        content.set(id, {
          digest: canonicalRowDigest(row),
          ...(row.recordingGap !== undefined ? { recordingGap: row.recordingGap } : {}),
        });
      }
    }
    this.canonicalContent.set(session, content);
  }

  private freezeCanonicalRowBeforeReplace(
    session: string,
    rowId: string,
    prevRow: NexusStreamRow | undefined,
  ): void {
    if (!prevRow) return;
    const entry = this.canonicalContent.get(session)?.get(rowId);
    if (!entry || entry.digest || !entry.sourceRow) return;
    const source = entry.sourceRow.deref() ?? prevRow;
    entry.digest = canonicalRowDigest(source);
    entry.sourceRow = undefined;
  }

  private rememberPageBoundary(
    session: string,
    firstRowId: string,
    beforeCursor: NexusStreamCursor | null,
    hasBefore: boolean,
    replace: boolean,
  ): void {
    const boundaries = replace
      ? new Map<string, { beforeCursor: NexusStreamCursor | null; hasBefore: boolean }>()
      : (this.pageBoundaries.get(session) ??
        new Map<string, { beforeCursor: NexusStreamCursor | null; hasBefore: boolean }>());
    boundaries.set(firstRowId, { beforeCursor, hasBefore });
    this.pageBoundaries.set(session, boundaries);
  }

  private rememberPageAfterBoundary(
    session: string,
    rows: readonly NexusStreamRow[],
    afterCursor: NexusStreamCursor | null | undefined,
    replace: boolean,
  ): void {
    if (replace) this.pageAfterBoundaries.delete(session);
    if (!afterCursor?.rowId) return;
    let lastSavedId: string | null = null;
    for (let i = rows.length - 1; i >= 0; i -= 1) {
      if (rows[i]?.evidence) {
        lastSavedId = rowIdentity(rows[i]!);
        break;
      }
    }
    if (!lastSavedId) return;
    const boundaries =
      this.pageAfterBoundaries.get(session) ?? new Map<string, NexusStreamCursor>();
    boundaries.set(lastSavedId, afterCursor);
    this.pageAfterBoundaries.set(session, boundaries);
  }

  private resolveTailEvictionCursor(
    session: string,
    before: readonly (readonly [string, NexusStreamRow])[],
    kept: ReadonlyMap<string, NexusStreamRow>,
    canonicalIds: ReadonlySet<string>,
    previousNext: NexusStreamCursor | null | undefined,
    previousAfterCursor: NexusStreamCursor | null,
    prependedAfterCursor: NexusStreamCursor | null | undefined,
  ): NexusStreamCursor | null {
    const isSaved = (id: string, row: NexusStreamRow) =>
      Boolean(row.evidence) || canonicalIds.has(id);
    let lastKeptSavedIdx = -1;
    for (let i = before.length - 1; i >= 0; i -= 1) {
      const [id, row] = before[i]!;
      if (kept.has(id) && isSaved(id, row)) {
        lastKeptSavedIdx = i;
        break;
      }
    }
    let firstTailEvictedSavedId: string | null = null;
    for (let i = lastKeptSavedIdx + 1; i < before.length; i += 1) {
      const [id, row] = before[i]!;
      if (!kept.has(id) && isSaved(id, row)) {
        firstTailEvictedSavedId = id;
        break;
      }
    }
    const beforeBoundaries = this.pageBoundaries.get(session);
    const afterBoundaries = this.pageAfterBoundaries.get(session);
    if (!firstTailEvictedSavedId) {
      // Only live rows (or front-trimmed rows) left; the saved tail boundary did not move backward.
      const keptEndCursor =
        lastKeptSavedIdx >= 0
          ? (afterBoundaries?.get(before[lastKeptSavedIdx]![0]) ?? null)
          : null;
      return previousNext ?? previousAfterCursor ?? keptEndCursor ?? prependedAfterCursor ?? null;
    }
    if (lastKeptSavedIdx >= 0) {
      const exactAfterKept = afterBoundaries?.get(before[lastKeptSavedIdx]![0]);
      if (exactAfterKept?.rowId) return exactAfterKept;
    }
    const exactBeforeEvicted = beforeBoundaries?.get(firstTailEvictedSavedId)?.beforeCursor;
    if (exactBeforeEvicted?.rowId) return exactBeforeEvicted;
    for (let i = lastKeptSavedIdx; i >= 0; i -= 1) {
      const [id, row] = before[i]!;
      if (!kept.has(id) || !isSaved(id, row)) continue;
      if (i < lastKeptSavedIdx) {
        const after = afterBoundaries?.get(id);
        if (after?.rowId) return after;
      }
      const beforeCut = beforeBoundaries?.get(id)?.beforeCursor;
      if (beforeCut?.rowId) return beforeCut;
    }
    return prependedAfterCursor ?? previousNext ?? previousAfterCursor ?? null;
  }

  private writableMap<K, V>(source: ReadonlyMap<K, V>): Map<K, V> {
    if (this.batchOwnedCollections?.has(source)) {
      return source as Map<K, V>;
    }
    const next = new Map(source);
    this.batchOwnedCollections?.add(next);
    return next;
  }

  private writableSet<T>(source: ReadonlySet<T>): Set<T> {
    if (this.batchOwnedCollections?.has(source)) {
      return source as Set<T>;
    }
    const next = new Set(source);
    this.batchOwnedCollections?.add(next);
    return next;
  }

  private addSeenSourceEvent(
    current: ReadonlySet<string>,
    sourceEventId: string,
  ): ReadonlySet<string> {
    const next = this.writableSet(current);
    // Rotate LRU instead of clearing the whole set on overflow so recent
    // source events remain deduplicated across the 2048-entry boundary.
    next.delete(sourceEventId);
    next.add(sourceEventId);
    while (next.size > 2048) {
      const oldest = next.values().next().value;
      if (oldest === undefined) break;
      next.delete(oldest);
    }
    return next;
  }

  clientIdsForExchange(
    session: string,
    runtimeSessionId: string | null | undefined,
    exchangeId: string | null | undefined,
  ): readonly string[] {
    const cleanSid = runtimeSessionId?.trim() ?? "";
    const cleanEx = exchangeId?.trim() ?? "";
    if (!cleanSid || !cleanEx) return [];
    return this.exchangeClientIds.get(session)?.get(`${cleanSid}\u0000${cleanEx}`) ?? [];
  }

  private rememberExchangeClientIds(
    session: string,
    runtimeSessionId: string | null | undefined,
    exchangeId: string | null | undefined,
    ids: readonly string[],
  ): void {
    const cleanSid = runtimeSessionId?.trim() ?? "";
    const cleanEx = exchangeId?.trim() ?? "";
    if (!cleanSid || !cleanEx || ids.length === 0) return;
    let perSession = this.exchangeClientIds.get(session);
    if (!perSession) {
      perSession = new Map();
      this.exchangeClientIds.set(session, perSession);
    }
    const key = `${cleanSid}\u0000${cleanEx}`;
    const existing = perSession.get(key) ?? [];
    const merged = [...existing];
    for (const id of ids) {
      if (!merged.includes(id)) merged.push(id);
    }
    perSession.delete(key);
    perSession.set(key, merged);
    while (perSession.size > 128) {
      const oldest = perSession.keys().next().value;
      if (oldest === undefined) break;
      perSession.delete(oldest);
    }
  }

  private rememberInContextClientId(session: string, clientMessageId: string): void {
    let seen = this.seenInContextClientIds.get(session);
    if (!seen) {
      seen = new Set();
      this.seenInContextClientIds.set(session, seen);
    }
    seen.delete(clientMessageId);
    seen.add(clientMessageId);
    while (seen.size > SEEN_IN_CONTEXT_CLIENT_ID_LIMIT) {
      const oldest = seen.values().next().value;
      if (oldest === undefined) break;
      seen.delete(oldest);
    }
  }

  private sealBatchSnapshots(): void {
    this.batchOwnedCollections?.clear();
  }

  private markRetiredLive(session: string, rowId: string, row: NexusStreamRow): void {
    let marks = this.retiredLiveRows.get(session);
    if (!marks) {
      marks = new Map();
      this.retiredLiveRows.set(session, marks);
    }
    marks.delete(rowId);
    marks.set(rowId, { digest: canonicalRowDigest(row), sourceSeq: row.sourceSeq ?? null });
    while (marks.size > RETIRED_LIVE_ROW_LIMIT) marks.delete(marks.keys().next().value!);
  }

  /** True when `row` is the same settled version that left the window's front.
   * Any newer, changed or still-open version clears the mark and may return. */
  private isRetiredLiveReplay(session: string, rowId: string, row: NexusStreamRow): boolean {
    const marks = this.retiredLiveRows.get(session);
    const mark = marks?.get(rowId);
    if (!marks || !mark) return false;
    const replay =
      !row.evidence &&
      row.settled !== false &&
      row.tool?.status !== "running" &&
      !isSourceNewer(row.sourceSeq, mark.sourceSeq) &&
      sameCanonicalDigest(row, { digest: mark.digest });
    if (!replay) marks.delete(rowId);
    return replay;
  }

  private retireCanonicalRow(session: string, rowId: string): void {
    this.canonicalRows.get(session)?.delete(rowId);
    this.canonicalContent.get(session)?.delete(rowId);
  }

  private observeNativeSubmissions(
    state: NexusSessionStreamState,
    rows: Iterable<NexusStreamRow>,
    prior = state.nativeSubmissions,
  ): ReadonlyMap<string, NativeSubmission> {
    if (!state.runtimeSessionId || !state.queueCommands.size) return prior;
    const awaiting = new Map<string, NexusQueueCommand>();
    for (const command of state.queueCommands.values()) {
      const clientId = command.clientMessageId;
      if (!clientId || command.sessionId !== state.runtimeSessionId ||
          command.correlationOwned !== true) continue;
      const observed = prior.get(clientId);
      if (observed?.commandId !== command.commandId || observed.text !== command.text) {
        awaiting.set(clientId, command);
      }
    }
    let observed: Map<string, NativeSubmission> | undefined;
    for (const row of rows) {
      if (!awaiting.size) break;
      if (row.evidence) {
        if (row.evidence.binding.sessionId !== state.runtimeSessionId) continue;
      } else if (isOpeningPlaceholder(row) || this.liveFragmentRows.has(row)) {
        continue;
      }
      const input = operatorInput(row);
      if (!input?.clientMessageId) continue;
      const command = awaiting.get(input.clientMessageId);
      if (command && input.text === command.text) {
        observed ??= new Map(prior);
        observed.set(input.clientMessageId, { commandId: command.commandId, text: input.text });
        awaiting.delete(input.clientMessageId);
      }
    }
    return observed ?? prior;
  }

  recordNativeSubmissions(
    session: string,
    runtimeSessionId: string,
    delivered: readonly { commandId: string; clientMessageId: string; text: string }[],
  ): void {
    if (!session || !runtimeSessionId || delivered.length === 0) return;
    const current = this.currentState(session);
    if (current.runtimeSessionId !== runtimeSessionId || !current.queueCommands.size) return;
    let next: Map<string, NativeSubmission> | undefined;
    for (const item of delivered) {
      const command = current.queueCommands.get(item.commandId);
      if (
        !command ||
        command.sessionId !== runtimeSessionId ||
        command.correlationOwned !== true ||
        !command.clientMessageId ||
        command.clientMessageId !== item.clientMessageId ||
        command.text !== item.text
      ) {
        continue;
      }
      const existing = (next ?? current.nativeSubmissions).get(item.clientMessageId);
      if (existing?.commandId === command.commandId && existing.text === command.text) {
        continue;
      }
      next ??= new Map(current.nativeSubmissions);
      next.set(item.clientMessageId, { commandId: command.commandId, text: command.text });
    }
    if (!next) return;
    this.commit(session, {
      ...current,
      nativeSubmissions: next,
    });
  }

  private retireConfirmedInputs(session: string, state: NexusSessionStreamState): NexusSessionStreamState {
    const confirmed = (id?: string | null, sid?: string | null) => {
      const event = id && state.deliveryEvents.get(id);
      return Boolean(event && (!event.sessionId || !sid || event.sessionId === sid) &&
        isNexusDeliveryConfirmed(event));
    };
    let remaining: Map<string, NexusQueueCommand> | undefined;
    for (const [id, command] of state.queueCommands) {
      if (command.correlationOwned === false || command.state === "failed" || command.state === "cancelled" ||
          (command.state === "completed" && !command.nativeQueued) ||
          !confirmed(command.clientMessageId, command.sessionId)) continue;
      remaining ??= new Map(state.queueCommands);
      remaining.delete(id);
    }
    const native = state.nativeQueue;
    let nativeQueue = native;
    if (native) {
      const correlated = (clientId: string | undefined, commandId?: string) => {
        if (clientId) return confirmed(clientId, native.sessionId);
        if (!commandId) return false;
        const command = state.queueCommands.get(commandId) ??
          this.queueOrdering.get(session)?.commands.get(commandId);
        return command?.correlationOwned === true && confirmed(command.clientMessageId, native.sessionId);
      };
      const tray = native.tray.filter(item => item.origin !== "operator" ||
        !correlated(item.clientMessageId, item.commandId));
      const overflow = native.overflow.filter(item => item.origin !== "operator" ||
        !correlated(item.clientMessageId, item.id));
      if (tray.length !== native.tray.length || overflow.length !== native.overflow.length) {
        nativeQueue = {
          ...native, tray, overflow, trayCount: tray.length, overflowCount: overflow.length,
          trayMessageCount: tray.reduce((count, item) => count + item.messageCount, 0),
          sending: native.sending && tray.length > 0,
          sendNowAvailable: native.sendNowAvailable && tray.length > 0,
        };
      }
    }
    return remaining || nativeQueue !== native
      ? { ...state, queueCommands: remaining ?? state.queueCommands, nativeQueue }
      : state;
  }

  /** What is being applied, for the log of when a chat works: states and counts only. */
  private turnCause = "read";

  private logTurn(session: string, state: NexusSessionStreamState): void {
    emitChatStreamLog({
      event: "chat.turn.working_changed",
      sessionId: state.runtimeSessionId ?? session,
      summary: `working ${state.turnActive ? "on" : "off"} (${this.turnCause})`,
      data: { working: state.turnActive, cause: this.turnCause, failed: Boolean(state.turnFailure) },
    });
  }

  /** Lens's clock: when the turn that runs was opened, and when anything last spoke of one, also just its message. */
  private readonly turnSigns = new Map<string, { opened: number; last: number }>();

  turnSign(session: string): Readonly<{ opened: number; last: number }> | undefined { return this.turnSigns.get(session); }

  private noteTurnSign(session: string, opens: boolean): void {
    const now = Date.now();
    this.turnSigns.set(session, { opened: opens ? now : this.turnSigns.get(session)?.opened ?? now, last: now });
  }

  private commit(session: string, state: NexusSessionStreamState): void {
    const current = this.currentState(session);
    if (state.turnActive !== current.turnActive) this.logTurn(session, state);
    if (state.turnActive && (!current.turnActive || (current.turnFailure && !state.turnFailure) ||
      (state.observation !== current.observation && state.observation?.state === "nativeOpen"))) this.noteTurnSign(session, true);
    // A queue snapshot, native tray, or HTTP acknowledgement may race the
    // confirmation in either direction. Reconcile both at the publication edge.
    if (state.deliveryEvents.size && (state.deliveryEvents !== current.deliveryEvents ||
        state.queueCommands !== current.queueCommands || state.nativeQueue !== current.nativeQueue)) {
      state = this.retireConfirmedInputs(session, state);
    }
    if (state.queueCommands !== current.queueCommands) {
      const retained = new Map(state.nativeSubmissions);
      for (const [clientId, observed] of retained) {
        const command = state.queueCommands.get(observed.commandId);
        if (command?.clientMessageId !== clientId || command.sessionId !== state.runtimeSessionId) {
          retained.delete(clientId);
        }
      }
      // The queue can hydrate after the native input has already been observed.
      state = {
        ...state,
        nativeSubmissions: this.observeNativeSubmissions(state, state.rows.values(), retained),
      };
    }
    if (
      state.rows !== current.rows &&
      !this.batchOwnedCollections?.has(state.rows)
    ) {
      const canonicalIds = this.canonicalRows.get(session);
      for (const id of canonicalIds ?? []) {
        if (!state.rows.has(id)) canonicalIds!.delete(id);
      }
      const content = this.canonicalContent.get(session);
      for (const [id, entry] of content ?? []) {
        const live = state.rows.get(id);
        if (!live) {
          content!.delete(id);
        } else if (!entry.digest && entry.sourceRow) {
          const source = entry.sourceRow.deref();
          if (source && source !== live) {
            entry.digest = canonicalRowDigest(source);
            entry.sourceRow = undefined;
          }
        }
      }
      const boundaries = this.pageBoundaries.get(session);
      for (const id of boundaries?.keys() ?? []) {
        if (!state.rows.has(id)) boundaries!.delete(id);
      }
      const afterBoundaries = this.pageAfterBoundaries.get(session);
      for (const id of afterBoundaries?.keys() ?? []) {
        if (!state.rows.has(id)) afterBoundaries!.delete(id);
      }
    }
    const nextState: NexusSessionStreamState = { ...state, revision: state.revision + 1 };
    this.sessions.set(session, nextState);
    this.syncCompactionTimer(session, nextState.compaction.active);
    const compactionChanged = this.syncLaneCompactionSummary(session, nextState);
    if (this.batchDepth > 0) {
      this.batchDirty = true;
      this.batchDirtyLanes.add(session);
      if (compactionChanged) this.batchCompactionDirty = true;
      return;
    }
    this.notify(session, compactionChanged);
  }

  private laneCompactionSummary(
    session: string,
    state: NexusSessionStreamState,
  ): string {
    const active = state.compaction.active;
    if (!active) return "";
    const waitingCount = countWaitingMessagesDuringCompaction(state, (id) =>
      this.isQueueCommandDismissed(session, id),
    );
    return `${active.operationId}\0${active.source ?? ""}\0${active.trigger ?? ""}\0${active.startedEpoch ?? ""}\0${waitingCount}`;
  }

  private syncLaneCompactionSummary(
    session: string,
    state: NexusSessionStreamState,
  ): boolean {
    const next = this.laneCompactionSummary(session, state);
    const prev = this.laneCompactionSummaries.get(session) ?? "";
    if (next === prev) return false;
    if (next) this.laneCompactionSummaries.set(session, next);
    else this.laneCompactionSummaries.delete(session);
    this.compactionLiveRevision += 1;
    return true;
  }

  private rememberEndedCompaction(session: string, key: NexusCompactionKey): void {
    const id = JSON.stringify([key.source ?? "", key.operationId]);
    const ended = this.endedCompactions.get(session) ?? [];
    // Most recently ended lane last: the oldest lane is the first retired.
    this.endedCompactions.delete(session);
    if (!ended.includes(id)) ended.push(id);
    if (ended.length > ENDED_COMPACTION_MEMORY) ended.splice(0, ended.length - ENDED_COMPACTION_MEMORY);
    this.endedCompactions.set(session, ended);
    while (this.endedCompactions.size > ENDED_COMPACTION_LANES) {
      const oldest = this.endedCompactions.keys().next().value;
      if (oldest === undefined) break;
      this.endedCompactions.delete(oldest);
    }
  }

  /** Test seam: how many lanes and keys the ended-compaction memory holds. */
  endedCompactionMemoryForTests(): { lanes: number; keys: number } {
    let keys = 0;
    for (const ended of this.endedCompactions.values()) keys += ended.length;
    return { lanes: this.endedCompactions.size, keys };
  }

  private compactionEnded(session: string, key: NexusCompactionKey): boolean {
    return this.endedCompactions.get(session)?.includes(JSON.stringify([key.source ?? "", key.operationId])) ?? false;
  }

  private clearCompactionTimer(session: string): void {
    const existing = this.compactionTimers.get(session);
    if (!existing) return;
    clearTimeout(existing.handle);
    this.compactionTimers.delete(session);
  }

  /**
   * Fail-closed expiry of a stale active compaction display episode when its
   * settlement timer elapses without a terminal hook event. Removes only the
   * active display episode and its unended live row — never touches
   * independent turn-end authority (`turnEndRevision` / `nativeTurnEvidence`)
   * and never fabricates `lastCompleted`.
   */
  private expireStaleCompaction(
    session: string,
    active: NexusCompactionEpisode,
  ): void {
    const current = this.currentState(session);
    const live = current.compaction.active;
    if (
      !live ||
      live.startedEpoch !== active.startedEpoch ||
      !sameCompactionKey(live, active)
    ) {
      return;
    }
    let mutatedRows: Map<string, NexusStreamRow> | null = null;
    for (const [id, row] of current.rows) {
      if (
        !row.evidence &&
        row.channel === "compaction" &&
        row.compaction?.phase === "started" &&
        sameCompactionKey(row.compaction, live)
      ) {
        mutatedRows ??= new Map(current.rows);
        mutatedRows.delete(id);
      }
    }
    const nextRows = mutatedRows ?? current.rows;
    this.rememberEndedCompaction(session, live);
    const nextCompaction: NexusLaneCompactionState =
      current.compaction.lastCompleted !== null
        ? { active: null, lastCompleted: current.compaction.lastCompleted }
        : EMPTY_COMPACTION_STATE;
    this.commit(session, {
      ...current,
      rows: nextRows,
      compaction: nextCompaction,
    });
  }

  private syncCompactionTimer(
    session: string,
    active: NexusCompactionEpisode | null,
  ): void {
    if (!active) {
      this.clearCompactionTimer(session);
      return;
    }
    const source = active.source ?? "";
    const existing = this.compactionTimers.get(session);
    if (
      existing &&
      existing.epoch === active.startedEpoch &&
      existing.operationId === active.operationId &&
      existing.source === source
    ) {
      return;
    }
    this.clearCompactionTimer(session);
    const handle = setTimeout(() => {
      const currentEntry = this.compactionTimers.get(session);
      if (currentEntry?.handle !== handle) return;
      this.compactionTimers.delete(session);
      this.expireStaleCompaction(session, active);
    }, COMPACTION_STALE_TIMEOUT_MS);
    this.compactionTimers.set(session, {
      epoch: active.startedEpoch,
      operationId: active.operationId,
      source,
      handle,
    });
  }

  private bumpArtifactRevision(session: string): void {
    this.artifactRevisions.set(session, this.getArtifactRevision(session) + 1);
  }

  private bumpInboxRevision(session: string): void {
    this.inboxRevisions.set(session, this.getInboxRevision(session) + 1);
  }

  private bumpTimelineRevision(session: string): void {
    this.timelineRevisions.set(session, this.getTimelineRevision(session) + 1);
  }

  private notifyLaneActivity(session: string): void {
    if (this.batchDepth > 0) {
      this.batchDirtyActivityLanes.add(session);
      return;
    }
    const scoped = this.laneActivityListeners.get(session);
    if (scoped) {
      for (const listener of [...scoped]) listener();
    }
  }

  private notifyLaneActivityBatch(sessions: readonly string[]): void {
    for (const session of sessions) {
      const scoped = this.laneActivityListeners.get(session);
      if (scoped) {
        for (const listener of [...scoped]) listener();
      }
    }
  }

  /** Notify mounted subscribers for one lane without mutating stream rows. */
  touchLane(session: string): void {
    this.notify(session);
  }

  private notify(session?: string, compactionChanged = false): void {
    for (const listener of this.listeners) listener();
    if (session) {
      const scoped = this.laneListeners.get(session);
      if (scoped) {
        for (const listener of [...scoped]) listener();
      }
      const activityScoped = this.laneActivityListeners.get(session);
      if (activityScoped) {
        for (const listener of [...activityScoped]) listener();
      }
    }
    if (compactionChanged) {
      for (const listener of [...this.compactionListeners]) listener();
    }
  }

  private notifyBatch(
    sessions: readonly string[],
    compactionChanged: boolean,
    activitySessions: readonly string[] = [],
  ): void {
    for (const listener of this.listeners) listener();
    for (const session of sessions) {
      const scoped = this.laneListeners.get(session);
      if (scoped) {
        for (const listener of [...scoped]) listener();
      }
    }
    const notifiedActivity = new Set<string>(sessions);
    for (const session of activitySessions) notifiedActivity.add(session);
    for (const session of notifiedActivity) {
      const activityScoped = this.laneActivityListeners.get(session);
      if (activityScoped) {
        for (const listener of [...activityScoped]) listener();
      }
    }
    if (compactionChanged) {
      for (const listener of [...this.compactionListeners]) listener();
    }
  }
}

// Bound per-open-chat in-memory transcript rows (~15-20 screens of
// instant scrollback) so 10 concurrent open chats stay well within the ~750 MB total
// Lens memory budget; older turns page cleanly from PACT / lane-history on scroll.
export const SESSION_STREAM_ROW_LIMIT = 300;
/** While somebody reads further up, or once what stands right above the end had to be read. The rows are drawn a screenful at a time. */
export const LARGE_ROW_LIMIT = 1200;
/** What a chat may hold to fill its pane. A step counts twice here, its call and its result, and hundreds of steps are one line on the screen. */
export const FILLED_PANE_ROW_LIMIT = 6000;
export const SESSION_QUEUE_COMMAND_LIMIT = 128;
export const SESSION_INTERRUPTED_PROMPT_LIMIT = 256;
const SEEN_IN_CONTEXT_CLIENT_ID_LIMIT = 512;

/** a lane's own prompt that Stop cut off before any reply. Judged on
 * the incoming evidence itself, never on a merged record: only the Gateway's
 * structured reason counts (error codes and messages are not specific
 * enough), and ownership must be explicit on that same evidence. */
export function isInterruptedPrompt(
  command: NexusQueueCommand,
  runtimeSessionId: string | null,
): boolean {
  return (
    command.state === "cancelled" &&
    command.errorReason === "interrupted" &&
    command.correlationOwned === true &&
    typeof command.clientMessageId === "string" &&
    command.clientMessageId.length > 0 &&
    runtimeSessionId !== null &&
    command.sessionId === runtimeSessionId
  );
}

/** marks are part of the accepted queue outcome. A received,
 * explicitly owned, current, sequenced interrupted cancellation counts only if
 * the queue's accepted record for that command is the same cancellation (same
 * session, client message, sequence and revision, and no other reason); a
 * completion, failure, older or unsequenced record never yields a mark. Called
 * before the queue is trimmed. */
function acceptedInterruptionMarks(
  previous: ReadonlySet<string>,
  evidence: Iterable<NexusQueueCommand>,
  accepted: ReadonlyMap<string, NexusQueueCommand>,
  runtimeSessionId: string | null,
  correlationCurrent: boolean,
): ReadonlySet<string> {
  if (!correlationCurrent) return previous;
  let next: Set<string> | null = null;
  for (const command of evidence) {
    if (!isInterruptedPrompt(command, runtimeSessionId)) continue;
    const sequence = command.sequence ?? 0;
    const revision = command.revision ?? 0;
    if (!(sequence > 0 && revision > 0)) continue;
    const record = accepted.get(command.commandId);
    if (
      !record ||
      record.state !== "cancelled" ||
      record.sessionId !== command.sessionId ||
      record.clientMessageId !== command.clientMessageId ||
      (record.sequence ?? 0) !== sequence ||
      (record.revision ?? 0) !== revision ||
      (record.errorReason !== undefined && record.errorReason !== "interrupted")
    ) {
      continue;
    }
    const id = command.clientMessageId!;
    if ((next ?? previous).has(id)) continue;
    next ??= new Set(previous);
    next.add(id);
  }
  if (!next) return previous;
  while (next.size > SESSION_INTERRUPTED_PROMPT_LIMIT) {
    next.delete(next.values().next().value as string);
  }
  return next;
}

/** A saved record's place in its native file: (revision, ordinal). */
type RecordPosition = { file: string; revision: number; ordinal: number };
/** Records strictly between lo and hi are not held by the lane. */
type HistoryGap = { lo: RecordPosition; hi: RecordPosition };
const HISTORY_GAP_LIMIT = 64;
const NO_BREAKS: ReadonlySet<string> = new Set();

function recordPosition(row: NexusStreamRow): RecordPosition | null {
  const evidence = row.evidence;
  if (!evidence?.entry || !evidence.nativeVersion) return null;
  return { file: evidence.nativeVersion.fileIdentity, revision: evidence.entry.revision, ordinal: evidence.entry.ordinal };
}

function comparePositions(a: RecordPosition, b: RecordPosition): number {
  return a.revision - b.revision || a.ordinal - b.ordinal;
}

const samePosition = (a: RecordPosition, b: RecordPosition) => a.file === b.file && comparePositions(a, b) === 0;
const minPosition = (a: RecordPosition, b: RecordPosition) => (comparePositions(a, b) <= 0 ? a : b);
const maxPosition = (a: RecordPosition, b: RecordPosition) => (comparePositions(a, b) >= 0 ? a : b);

/** b is the record right after a: the next ordinal, or the next revision's first. */
function adjacentPositions(a: RecordPosition, b: RecordPosition): boolean {
  return a.file === b.file && (
    (a.revision === b.revision && a.ordinal + 1 === b.ordinal) ||
    (a.revision + 1 === b.revision && b.ordinal === 0));
}

/** Saved rows whose previous saved row (in the lane's order) sits before an unread stretch. */
function historyBreakIds(
  rows: ReadonlyMap<string, NexusStreamRow>,
  gaps: readonly HistoryGap[] | undefined,
): ReadonlySet<string> {
  if (!gaps?.length) return NO_BREAKS;
  const breaks = new Set<string>();
  let previous: RecordPosition | null = null;
  for (const [id, row] of rows) {
    const position = recordPosition(row);
    if (!position) continue;
    if (previous && previous.file === position.file && gaps.some((gap) => gap.lo.file === position.file &&
        comparePositions(previous!, gap.lo) <= 0 && comparePositions(position, gap.lo) > 0)) breaks.add(id);
    previous = position;
  }
  return breaks;
}

export function countWaitingMessagesDuringCompaction(
  state: NexusSessionStreamState,
  isDismissed?: (commandId: string) => boolean,
): number {
  // Never advertise a cached waiting count when compaction is inactive or queue authority is lost.
  if (!state.compaction.active || state.queueAuthority?.available !== true) return 0;
  let count = 0;
  for (const command of state.queueCommands.values()) {
    if (
      command.state !== "saving" &&
      command.state !== "queued" &&
      command.state !== "claimed"
    ) {
      continue;
    }
    if (isDismissed?.(command.localProjectionId ?? command.commandId)) continue;
    count += 1;
  }
  return count;
}

function normalizeCompactionEpisode(value: unknown): NexusCompactionEpisode | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const operationId =
    typeof raw.operationId === "string" ? raw.operationId.trim() : "";
  if (!operationId) return null;
  const phase = raw.phase === "started" || raw.phase === "ended" ? raw.phase : null;
  if (!phase) return null;
  const source =
    typeof raw.source === "string" && raw.source.trim() ? raw.source.trim() : null;
  const trigger =
    raw.trigger === "auto" || raw.trigger === "manual" ? raw.trigger : null;
  const vendorVersion =
    typeof raw.vendorVersion === "string" && raw.vendorVersion.trim()
      ? raw.vendorVersion.trim()
      : null;
  const rawClientMessageId =
    typeof raw.clientMessageId === "string"
      ? raw.clientMessageId
      : typeof raw.client_message_id === "string"
        ? raw.client_message_id
        : typeof raw.requestId === "string"
          ? raw.requestId
          : typeof raw.request_id === "string"
            ? raw.request_id
            : "";
  const clientMessageId =
    rawClientMessageId.trim() && rawClientMessageId.trim().length <= 256
      ? rawClientMessageId.trim()
      : null;
  const startedAt =
    typeof raw.startedAt === "number" && Number.isFinite(raw.startedAt) && raw.startedAt >= 0
      ? Math.trunc(raw.startedAt)
      : null;
  const endedAt =
    typeof raw.endedAt === "number" && Number.isFinite(raw.endedAt) && raw.endedAt >= 0
      ? Math.trunc(raw.endedAt)
      : null;
  const durationMs =
    typeof raw.durationMs === "number" && Number.isFinite(raw.durationMs) && raw.durationMs >= 0
      ? Math.trunc(raw.durationMs)
      : null;
  const rawPre = raw.preTokens ?? raw.pre_tokens;
  const preTokens =
    typeof rawPre === "number" && Number.isFinite(rawPre) && rawPre >= 0
      ? Math.trunc(rawPre)
      : null;
  const rawPost = raw.postTokens ?? raw.post_tokens;
  const postTokens =
    typeof rawPost === "number" && Number.isFinite(rawPost) && rawPost >= 0
      ? Math.trunc(rawPost)
      : null;
  return {
    operationId,
    phase,
    ...(source ? { source } : {}),
    ...(trigger ? { trigger } : {}),
    ...(vendorVersion ? { vendorVersion } : {}),
    ...(clientMessageId ? { clientMessageId } : {}),
    ...(startedAt !== null ? { startedAt } : {}),
    ...(endedAt !== null ? { endedAt } : {}),
    ...(durationMs !== null ? { durationMs } : {}),
    ...(preTokens !== null ? { preTokens } : {}),
    ...(postTokens !== null ? { postTokens } : {}),
  };
}

function hasStreamContent(row: NexusStreamRow): boolean {
  return Boolean(
    row.text ||
      row.tool?.args ||
      row.tool?.result ||
      row.channel === "compaction",
  );
}

function isOpeningPlaceholder(row: NexusStreamRow): boolean {
  return !row.settled && !hasStreamContent(row) && (!row.tool || row.tool.status === "running");
}

type CanonicalRowDigest = {
  role: NexusStreamRow["role"];
  channel: NexusStreamRow["channel"] | null;
  compactionOpId: string | null;
  compactionPhase: string | null;
  from: string | null;
  messageId: string | null;
  toolId: string | null;
  toolName: string | null;
  toolStatus: string | null;
  textLen: number;
  textH1: number;
  textH2: number;
  argsLen: number;
  argsH1: number;
  argsH2: number;
  resultLen: number;
  resultH1: number;
  resultH2: number;
  recordingGap?: NexusStreamRow["recordingGap"];
};

function dualHashString(value: string): [number, number] {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  for (let i = 0; i < value.length; i += 1) {
    const c = value.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 = Math.imul(h2 ^ c, 0x85ebca6b);
  }
  return [h1 >>> 0, h2 >>> 0];
}

const canonicalRowDigestCache = new WeakMap<NexusStreamRow, CanonicalRowDigest>();

function canonicalRowDigest(row: NexusStreamRow): CanonicalRowDigest {
  const cached = canonicalRowDigestCache.get(row);
  if (cached) return cached;
  const text = row.text ?? "";
  const args = row.tool?.args ?? "";
  const result = row.tool?.result ?? "";
  const [textH1, textH2] = dualHashString(text);
  const [argsH1, argsH2] = args ? dualHashString(args) : [0, 0];
  const [resultH1, resultH2] = result ? dualHashString(result) : [0, 0];
  const digest: CanonicalRowDigest = {
    role: row.role,
    channel: row.channel ?? null,
    compactionOpId: row.compaction?.operationId ?? null,
    compactionPhase: row.compaction?.phase ?? null,
    from: row.from ?? null,
    messageId: row.messageId ?? null,
    toolId: row.tool?.id ?? null,
    toolName: row.tool?.name ?? null,
    toolStatus: row.tool?.status ?? null,
    textLen: text.length,
    textH1,
    textH2,
    argsLen: args.length,
    argsH1,
    argsH2,
    resultLen: result.length,
    resultH1,
    resultH2,
    ...(row.recordingGap !== undefined ? { recordingGap: row.recordingGap } : {}),
  };
  canonicalRowDigestCache.set(row, digest);
  return digest;
}

type RetiredLiveRow = {
  digest: CanonicalRowDigest;
  sourceSeq: NexusStreamRow["sourceSeq"] | null;
};
const RETIRED_LIVE_ROW_LIMIT = 2 * SESSION_STREAM_ROW_LIMIT;

type CanonicalContentEntry = {
  digest?: CanonicalRowDigest;
  sourceRow?: WeakRef<NexusStreamRow>;
  recordingGap?: NexusStreamRow["recordingGap"];
};

function sameCanonicalDigest(
  row: NexusStreamRow,
  saved: CanonicalContentEntry | undefined,
): boolean {
  if (!saved) return false;
  if (saved.sourceRow && saved.sourceRow.deref() === row) return true;
  const savedDigest =
    saved.digest ??
    (saved.sourceRow ? (() => {
      const source = saved.sourceRow.deref();
      return source ? canonicalRowDigest(source) : undefined;
    })() : undefined);
  if (!savedDigest) return false;
  if (
    row.role !== savedDigest.role ||
    (row.channel ?? null) !== savedDigest.channel ||
    (row.compaction?.operationId ?? null) !== savedDigest.compactionOpId ||
    (row.compaction?.phase ?? null) !== savedDigest.compactionPhase ||
    (row.from ?? null) !== savedDigest.from ||
    (row.messageId ?? null) !== savedDigest.messageId ||
    (row.tool?.id ?? null) !== savedDigest.toolId ||
    (row.tool?.name ?? null) !== savedDigest.toolName ||
    (row.tool?.status ?? null) !== savedDigest.toolStatus
  ) {
    return false;
  }
  const text = row.text ?? "";
  if (text.length !== savedDigest.textLen) return false;
  const args = row.tool?.args ?? "";
  if (args.length !== savedDigest.argsLen) return false;
  const result = row.tool?.result ?? "";
  if (result.length !== savedDigest.resultLen) return false;
  const current = canonicalRowDigest(row);
  return (
    current.textH1 === savedDigest.textH1 &&
    current.textH2 === savedDigest.textH2 &&
    current.argsH1 === savedDigest.argsH1 &&
    current.argsH2 === savedDigest.argsH2 &&
    current.resultH1 === savedDigest.resultH1 &&
    current.resultH2 === savedDigest.resultH2
  );
}

export function sameCanonicalContent(
  row: NexusStreamRow,
  saved: NexusStreamRow | undefined,
): boolean {
  if (!saved) return false;
  // Receipt timestamps and stream counters describe acquisition, not content.
  // Equal occurrence + complete displayed content is the confirmation boundary.
  return row.role === saved.role &&
    (row.channel ?? null) === (saved.channel ?? null) &&
    (row.compaction?.operationId ?? null) === (saved.compaction?.operationId ?? null) &&
    (row.compaction?.phase ?? null) === (saved.compaction?.phase ?? null) &&
    (row.from ?? null) === (saved.from ?? null) &&
    (row.messageId ?? null) === (saved.messageId ?? null) &&
    row.text === saved.text &&
    (row.tool?.id ?? null) === (saved.tool?.id ?? null) &&
    (row.tool?.name ?? null) === (saved.tool?.name ?? null) &&
    (row.tool?.status ?? null) === (saved.tool?.status ?? null) &&
    (row.tool?.args ?? null) === (saved.tool?.args ?? null) &&
    (row.tool?.result ?? null) === (saved.tool?.result ?? null) &&
    Boolean(row.previewIncomplete) === Boolean(saved.previewIncomplete);
}

/**
 * Authoritative `turnEnded` proof belongs only to the exact proved row identity
 * and source version on the same ledger. Visible text equality alone is never
 * turn proof, and an older/different source version or unstamped legacy row
 * must never project `turnEnded` onto a newer or distinct row.
 */
function sameExactTurnEndVersion(
  left: NexusStreamRow,
  right: NexusStreamRow,
  sameLedger: boolean,
): boolean {
  if (!sameLedger) return false;
  if (left.settled === false || right.settled === false) return false;
  const leftOcc =
    typeof left.occurrenceId === "string" ? left.occurrenceId.trim() : "";
  const rightOcc =
    typeof right.occurrenceId === "string" ? right.occurrenceId.trim() : "";
  if (leftOcc !== rightOcc) return false;
  const leftSeq =
    left.sourceSeq != null ? String(left.sourceSeq).trim() : "";
  const rightSeq =
    right.sourceSeq != null ? String(right.sourceSeq).trim() : "";
  if (leftSeq !== rightSeq) return false;
  const hasScopedSeq = /^.+:\d+$/.test(leftSeq);
  if (!leftOcc && !hasScopedSeq) return false;
  return sameCanonicalContent(left, right);
}

function hasCurrentQueueCorrelation(command: NexusQueueCommand): boolean {
  return (
    command.correlationOwned === true ||
    (!command.sequence &&
      command.correlationOwned !== false &&
      !command.localProjectionId &&
      ["saving", "failed"].includes(command.state))
  );
}

type QueueEvidence = Pick<
  NexusQueueCommand,
  "commandId" | "clientMessageId" | "correlationOwned"
> & {
  sequence: number;
  revision: number;
};

type ReceiptOnlyCompletion = {
  sequence: number;
  revision: number;
};

type QueueOrdering = {
  snapshotSequence: number;
  activityRevision: number;
  commands: Map<string, QueueEvidence>;
  receiptOnlyCompletions: Map<string, ReceiptOnlyCompletion>;
  localQueuedBaselineSeq: Map<string, number>;
  handledSendNow: { sessionId: string; owner?: string; seq: number } | null;
};

function isSendNowHandled(
  ordering: QueueOrdering,
  sessionId: string,
  owner: string | undefined,
  seq: number,
): boolean {
  const handled = ordering.handledSendNow;
  if (!handled || handled.sessionId !== sessionId) return false;
  if (handled.owner && owner && handled.owner !== owner) return false;
  return handled.seq >= seq;
}

function recordSendNowHandled(
  ordering: QueueOrdering,
  sessionId: string,
  owner: string | undefined,
  seq: number,
): void {
  if (seq <= 0) return;
  const handled = ordering.handledSendNow;
  if (
    handled &&
    handled.sessionId === sessionId &&
    (!handled.owner || !owner || handled.owner === owner)
  ) {
    ordering.handledSendNow = {
      sessionId,
      ...(owner ?? handled.owner ? { owner: owner ?? handled.owner } : {}),
      seq: Math.max(handled.seq, seq),
    };
    return;
  }
  ordering.handledSendNow = {
    sessionId,
    ...(owner ? { owner } : {}),
    seq,
  };
}

function noteNativeQueueSendNowState(
  ordering: QueueOrdering,
  nq: NexusNativeQueueState | null,
): void {
  if (!nq) {
    ordering.handledSendNow = null;
    return;
  }
  const handled = ordering.handledSendNow;
  if (
    handled &&
    (handled.sessionId !== nq.sessionId ||
      (handled.owner && nq.owner && handled.owner !== nq.owner))
  ) {
    ordering.handledSendNow = null;
  }
  if (
    nq.trayCount === 0 &&
    !nq.sending &&
    nq.lastSendNow &&
    nq.lastSendNow.seq > 0
  ) {
    recordSendNowHandled(ordering, nq.sessionId, nq.owner, nq.lastSendNow.seq);
  }
}

function compareQueueClock(
  leftSeq: number,
  leftRev: number,
  rightSeq: number,
  rightRev: number,
): number {
  return leftSeq !== rightSeq ? leftSeq - rightSeq : leftRev - rightRev;
}

function isNativeSubmitted(
  command: NexusQueueCommand,
  nativeSubmissions?: ReadonlyMap<string, NativeSubmission>,
): boolean {
  const observed = command.clientMessageId
    ? nativeSubmissions?.get(command.clientMessageId)
    : undefined;
  return (
    observed?.commandId === command.commandId &&
    observed.text === command.text
  );
}

function mergeReceiptOnlyNativeQueued(
  existing: NexusQueueCommand,
  incoming: NexusQueueCommand,
): NexusQueueCommand {
  return {
    ...existing,
    nativeQueued: true,
    revision: Math.max(existing.revision ?? 0, incoming.revision ?? 0),
    ...(!existing.text && incoming.text ? { text: incoming.text } : {}),
    ...(!existing.mode && incoming.mode ? { mode: incoming.mode } : {}),
    ...(!existing.sessionId && incoming.sessionId
      ? { sessionId: incoming.sessionId }
      : {}),
  };
}

function reconcileReceiptOnlyNativeQueued(
  existing: NexusQueueCommand,
  incoming: NexusQueueCommand,
  receiptOnly: ReceiptOnlyCompletion | undefined,
  commandSequence: number,
  commandRevision: number,
): { updated: NexusQueueCommand; changed: boolean; clearProvenance: boolean } {
  if (
    !receiptOnly ||
    incoming.state !== "completed" ||
    commandSequence !== receiptOnly.sequence ||
    commandRevision < receiptOnly.revision
  ) {
    return { updated: existing, changed: false, clearProvenance: false };
  }
  if (incoming.nativeQueued === true) {
    if (existing.state === "completed" && existing.nativeQueued !== true) {
      return {
        updated: mergeReceiptOnlyNativeQueued(existing, incoming),
        changed: true,
        clearProvenance: true,
      };
    }
    return { updated: existing, changed: false, clearProvenance: true };
  }
  if (existing.state === "completed" && existing.nativeQueued === true) {
    const cleared: NexusQueueCommand = {
      ...existing,
      revision: Math.max(existing.revision ?? 0, commandRevision),
    };
    delete cleared.nativeQueued;
    return { updated: cleared, changed: true, clearProvenance: true };
  }
  return { updated: existing, changed: false, clearProvenance: true };
}

function rememberReceiptOnlyCompletion(
  ordering: QueueOrdering,
  commandId: string,
  sequence: number,
  revision: number,
): void {
  ordering.receiptOnlyCompletions.delete(commandId);
  ordering.receiptOnlyCompletions.set(commandId, { sequence, revision });
  while (ordering.receiptOnlyCompletions.size > SESSION_QUEUE_COMMAND_LIMIT) {
    const oldest = ordering.receiptOnlyCompletions.keys().next().value;
    if (oldest === undefined) break;
    ordering.receiptOnlyCompletions.delete(oldest);
  }
}

function applyReceiptOnlyCompletionProvenance(
  ordering: QueueOrdering,
  previous: NexusQueueCommand | undefined,
  commandId: string,
  nextState: NexusQueueState,
  sequence: number,
  revision: number,
  provesDelivered: boolean,
): boolean {
  const wasNativeQueued =
    previous?.state === "completed" && previous.nativeQueued === true;
  const clockAdvanced =
    compareQueueClock(
      sequence,
      revision,
      previous?.sequence ?? 0,
      previous?.revision ?? 0,
    ) > 0;
  const closingDelivered =
    wasNativeQueued && clockAdvanced && provesDelivered;
  const preservedNativeQueued =
    nextState === "completed" && wasNativeQueued && !closingDelivered;
  if (
    nextState === "completed" &&
    !closingDelivered &&
    ((wasNativeQueued && clockAdvanced) ||
      previous?.state !== "completed" ||
      ordering.receiptOnlyCompletions.has(commandId))
  ) {
    rememberReceiptOnlyCompletion(ordering, commandId, sequence, revision);
  } else {
    ordering.receiptOnlyCompletions.delete(commandId);
  }
  return preservedNativeQueued;
}

function sameTurnObservation(
  a: NexusTurnObservation | undefined,
  b: NexusTurnObservation | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.sessionId === b.sessionId &&
    a.state === b.state &&
    a.owner === b.owner &&
    a.revision === b.revision &&
    a.steerCapability === b.steerCapability
  );
}

function sameQueueCommandState(
  a: NexusQueueCommand,
  b: NexusQueueCommand,
): boolean {
  if (a === b) return true;
  return (
    a.commandId === b.commandId &&
    a.clientMessageId === b.clientMessageId &&
    a.sessionId === b.sessionId &&
    a.text === b.text &&
    a.state === b.state &&
    a.mode === b.mode &&
    a.createdAt === b.createdAt &&
    a.revision === b.revision &&
    a.sequence === b.sequence &&
    a.error === b.error &&
    a.errorCode === b.errorCode &&
    a.errorReason === b.errorReason &&
    a.correlationOwned === b.correlationOwned &&
    a.nativeQueued === b.nativeQueued &&
    a.deliveryEvidence === b.deliveryEvidence &&
    a.localProjectionId === b.localProjectionId
  );
}

function sameQueueCommandMaps(
  a: ReadonlyMap<string, NexusQueueCommand>,
  b: ReadonlyMap<string, NexusQueueCommand>,
): boolean {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  const iterB = b.entries();
  for (const [idA, cmdA] of a) {
    const nextB = iterB.next();
    if (nextB.done) return false;
    const [idB, cmdB] = nextB.value;
    if (idA !== idB || !sameQueueCommandState(cmdA, cmdB)) return false;
  }
  return true;
}

function needsEnrichVisibleQueueIdentity(
  commands: ReadonlyMap<string, NexusQueueCommand>,
  previous: NexusQueueCommand | undefined,
  clientMessageId: string | null | undefined,
  correlationOwned = false,
): boolean {
  if (
    !previous ||
    !clientMessageId ||
    (previous.clientMessageId && previous.clientMessageId !== clientMessageId)
  ) {
    return false;
  }
  const owned = previous.correlationOwned === true || correlationOwned;
  if (
    previous.clientMessageId !== clientMessageId ||
    owned !== (previous.correlationOwned === true)
  ) {
    return true;
  }
  if (!owned) return false;
  for (const [id, command] of commands) {
    if (
      id !== previous.commandId &&
      !command.sequence &&
      command.correlationOwned !== false &&
      command.clientMessageId === clientMessageId
    ) {
      return true;
    }
  }
  return false;
}

function enrichVisibleQueueIdentity(
  commands: Map<string, NexusQueueCommand>,
  previous: NexusQueueCommand | undefined,
  clientMessageId: string | null | undefined,
  correlationOwned = false,
): boolean {
  if (
    !previous ||
    !clientMessageId ||
    (previous.clientMessageId && previous.clientMessageId !== clientMessageId)
  )
    return false;
  const owned = previous.correlationOwned === true || correlationOwned;
  if (
    previous.clientMessageId === clientMessageId &&
    owned === (previous.correlationOwned === true)
  )
    return false;
  commands.set(previous.commandId, {
    ...previous,
    clientMessageId,
    ...(owned ? { correlationOwned: true } : {}),
  });
  if (!owned) return true;
  for (const [id, command] of commands) {
    if (
      id !== previous.commandId &&
      !command.sequence &&
      command.correlationOwned !== false &&
      command.clientMessageId === clientMessageId
    )
      commands.delete(id);
  }
  return true;
}

function sameQueueCommand(
  left: Pick<
    NexusQueueCommand,
    "commandId" | "clientMessageId" | "correlationOwned"
  > &
    Partial<
      Pick<NexusQueueCommand, "state" | "sequence" | "localProjectionId">
    >,
  right: Pick<
    NexusQueueCommand,
    "commandId" | "clientMessageId" | "correlationOwned"
  > &
    Partial<
      Pick<NexusQueueCommand, "state" | "sequence" | "localProjectionId">
    >,
): boolean {
  if (left.localProjectionId || right.localProjectionId) {
    return Boolean(
      left.localProjectionId &&
      left.localProjectionId === right.localProjectionId,
    );
  }
  const localAlias = (command: typeof left) =>
    command.correlationOwned !== false &&
    !command.sequence &&
    (command.state === "saving" || command.state === "failed");
  return (
    left.commandId === right.commandId ||
    Boolean(
      ((left.correlationOwned === true &&
        (right.correlationOwned === true || localAlias(right))) ||
        (right.correlationOwned === true && localAlias(left))) &&
      left.clientMessageId &&
      left.clientMessageId === right.clientMessageId,
    )
  );
}

function queueEvidenceSequence(
  ordering: QueueOrdering,
  command: NexusQueueCommand,
): number {
  let sequence = 0;
  for (const evidence of ordering.commands.values()) {
    if (sameQueueCommand(evidence, command))
      sequence = Math.max(sequence, evidence.sequence);
  }
  return sequence;
}

function queueEvidenceClock(
  ordering: QueueOrdering,
  command: NexusQueueCommand,
  extraCommands?: Iterable<NexusQueueCommand>,
): [number, number] {
  let sequence = 0;
  let revision = 0;
  const consider = (candidateSeq: number, candidateRev: number) => {
    if (compareQueueClock(candidateSeq, candidateRev, sequence, revision) > 0) {
      sequence = candidateSeq;
      revision = candidateRev;
    }
  };
  for (const evidence of ordering.commands.values()) {
    if (sameQueueCommand(evidence, command)) {
      consider(evidence.sequence, evidence.revision);
    }
  }
  if (extraCommands) {
    for (const candidate of extraCommands) {
      if (sameQueueCommand(candidate, command)) {
        consider(candidate.sequence ?? 0, candidate.revision ?? 0);
      }
    }
  }
  return [sequence, revision];
}

function rememberQueueEvidence(
  ordering: QueueOrdering,
  command: NexusQueueCommand,
  sequence: number,
): void {
  if (sequence <= 0) return;
  const revision = command.revision ?? 0;
  const previous = ordering.commands.get(command.commandId);
  if (
    previous &&
    compareQueueClock(previous.sequence, previous.revision, sequence, revision) >=
      0
  ) {
    if (
      (!previous.clientMessageId && command.clientMessageId) ||
      (command.correlationOwned === true &&
        previous.correlationOwned !== true &&
        (!previous.clientMessageId ||
          previous.clientMessageId === command.clientMessageId))
    ) {
      ordering.commands.set(command.commandId, {
        ...previous,
        clientMessageId: command.clientMessageId,
        ...(command.correlationOwned === true
          ? { correlationOwned: true }
          : {}),
      });
    }
    return;
  }
  ordering.commands.delete(command.commandId);
  ordering.commands.set(command.commandId, {
    commandId: command.commandId,
    clientMessageId: previous?.clientMessageId ?? command.clientMessageId,
    correlationOwned:
      previous?.correlationOwned === true || command.correlationOwned === true
        ? true
        : (command.correlationOwned ?? previous?.correlationOwned),
    sequence,
    revision,
  });
  while (ordering.commands.size > SESSION_QUEUE_COMMAND_LIMIT) {
    const oldest = ordering.commands.keys().next().value;
    if (oldest === undefined) break;
    ordering.commands.delete(oldest);
  }
}

function trimQueueCommands(
  commands: Map<string, NexusQueueCommand>,
  nativeSubmissions?: ReadonlyMap<string, NativeSubmission>,
): void {
  if (commands.size <= SESSION_QUEUE_COMMAND_LIMIT) return;
  for (const [id, command] of commands) {
    if (
      (command.state === "completed" &&
        (command.nativeQueued !== true ||
          isNativeSubmitted(command, nativeSubmissions))) ||
      command.state === "failed" ||
      command.state === "cancelled"
    ) {
      commands.delete(id);
      if (commands.size <= SESSION_QUEUE_COMMAND_LIMIT) return;
    }
  }
  while (commands.size > SESSION_QUEUE_COMMAND_LIMIT) {
    const oldest = commands.keys().next().value;
    if (typeof oldest !== "string") return;
    commands.delete(oldest);
  }
}

const REAL_EPOCH_MS_FLOOR = 1_000_000_000_000;
const STALE_LIVE_FLOOR_SLACK_MS = 5 * 60_000;
const ANCIENT_ORPHAN_SLACK_MS = 30 * 60_000;
const VISIBLE_TAIL_PROTECT_ROWS = 48;
const SAVED_SEEN_LIMIT = 4_000;
const MAX_OFFSCREEN_HEURISTIC_RETIRE_PER_PASS = 16;

function nonHookOccurrenceAnchor(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith("nexus-hook:")) return null;
  return trimmed;
}

function savedEvidenceAnchors(row: NexusStreamRow): string[] {
  if (!row.evidence || isHelperStreamRow(row)) return [];
  const doc = savedHookDocument(row);
  if (!doc) return [];
  const anchors: string[] = [];
  if (doc.kind === "tool_call" && typeof doc.data.id === "string" && doc.data.id.trim()) {
    anchors.push(`tool_call:${doc.data.id.trim()}`);
  }
  if (doc.kind === "user_input") {
    const cid =
      (typeof doc.data.clientMessageId === "string" && doc.data.clientMessageId.trim()) ||
      (typeof doc.data.client_message_id === "string" && doc.data.client_message_id.trim()) ||
      "";
    if (cid) anchors.push(`user_input:${cid}`);
    const mid =
      (typeof doc.data.messageId === "string" && doc.data.messageId.trim()) ||
      (typeof doc.data.message_id === "string" && doc.data.message_id.trim()) ||
      "";
    if (mid && mid !== cid) anchors.push(`user_input:${mid}`);
  }
  if (doc.kind === "text" || doc.kind === "thinking") {
    const itemId =
      (typeof doc.data.itemId === "string" && doc.data.itemId.trim()) ||
      (typeof doc.data.item_id === "string" && doc.data.item_id.trim()) ||
      "";
    if (itemId) anchors.push(`${doc.kind}:${itemId}`);
  }
  if (
    doc.kind === "tool_call" ||
    doc.kind === "user_input" ||
    doc.kind === "text" ||
    doc.kind === "thinking"
  ) {
    const occ =
      nonHookOccurrenceAnchor(doc.data.occurrenceId) ??
      nonHookOccurrenceAnchor(doc.data.occurrence_id) ??
      nonHookOccurrenceAnchor(row.occurrenceId);
    if (occ) anchors.push(`occ:${doc.kind}:${occ}`);
    for (const alias of aliasesOf(doc.data)) anchors.push(`${doc.kind}:${alias}`);
  }
  return anchors;
}

function liveRowAnchors(row: NexusStreamRow): string[] {
  if (row.evidence) return [];
  const anchors: string[] = [];
  let kind: "tool_call" | "user_input" | "thinking" | "text" | null = null;
  if (row.tool?.id && row.tool.id.trim()) {
    kind = "tool_call";
    anchors.push(`tool_call:${row.tool.id.trim()}`);
  } else if (row.role === "operator") {
    kind = "user_input";
  } else if (row.channel === "reasoning") {
    kind = "thinking";
  } else if (!row.channel) {
    kind = "text";
  }
  const mid = typeof row.messageId === "string" ? row.messageId.trim() : "";
  if (
    (kind === "user_input" || kind === "text" || kind === "thinking") &&
    mid &&
    !mid.startsWith("nexus-occurrence:v1:") &&
    !mid.startsWith("legacy:") &&
    !mid.startsWith("legacy-block:")
  ) {
    anchors.push(`${kind}:${mid}`);
  }
  if (kind) {
    const occ =
      nonHookOccurrenceAnchor(row.occurrenceId) ??
      (mid.startsWith("nexus-occurrence:v1:") ? mid : null);
    if (occ) anchors.push(`occ:${kind}:${occ}`);
    for (const alias of aliasesOf(row)) anchors.push(`${kind}:${alias}`);
  }
  return anchors;
}

/** When the oldest saved row that is loaded was written. */
const windowTop = (rows: ReadonlyMap<string, NexusStreamRow>) =>
  Math.min(...[...rows.values()].flatMap((row) => row.evidence && row.when > 0 ? row.when : []));

function trimRows(
  rows: Map<string, NexusStreamRow>,
  rowRevisions: Map<string, number>,
  openRowIds: Set<string>,
  limit: number,
  from: "front" | "newest saved" | "oldest live" = "front",
  /** What has just been read as the newest leaves last. */
  newest?: ReadonlySet<string>,
  onEvict?: (rowId: string, row: NexusStreamRow) => void,
): boolean {
  let evidenceEvicted = false;
  if (rows.size <= limit) return evidenceEvicted;
  const recorded = [...rows.values()].some((row) => row.evidence);
  const unproven = recorded && from !== "newest saved" ? unprovenRows(rows, openRowIds) : new Set<string>();
  const top = windowTop(rows);
  const newestSaved = () => [...rows].reverse().find(([id, row]) => row.evidence && !openRowIds.has(id))?.[0];
  // The live copy of a saved row leaves with it (reconcileBeforeCursorAfterFrontTrim).
  // Count it as gone, or newer saved rows would have to go in its place.
  const copies = from !== "front" || rows.size <= limit + 1 ? null : new LiveCopies(rows, openRowIds);
  while (rows.size - (copies?.leaving.size ?? 0) > limit) {
    const chosen = from === "front" ? undefined
      : (from === "oldest live" ? [...rows].find(([id, row]) => !row.evidence && !openRowIds.has(id) && !unproven.has(id) && row.when < top)?.[0] : undefined) ?? newestSaved();
    const settled = chosen ?? (newest?.size ? [...rows.keys()].find((id) => !openRowIds.has(id) && !unproven.has(id) && !newest.has(id)) ??
      [...rows.keys()].find((id) => !openRowIds.has(id) && !newest.has(id)) : undefined) ??
      [...rows.keys()].find((id) => !openRowIds.has(id) && !unproven.has(id));
    const evicted = settled ?? rows.keys().next().value;
    if (typeof evicted !== "string") break;
    const evictedRow = rows.get(evicted);
    evidenceEvicted ||= Boolean(evictedRow?.evidence);
    rows.delete(evicted);
    rowRevisions.delete(evicted);
    openRowIds.delete(evicted);
    if (evictedRow) {
      copies?.left(evicted, evictedRow);
      onEvict?.(evicted, evictedRow);
    }
  }
  return evidenceEvicted;
}

/** So many live rows stay without a proof that they are saved, the newest first. Older ones leave as saved rows do. */
const UNPROVEN_ROW_LIMIT = 50;

/**
 * Finished live rows of a recorded chat that no saved row is known to be a copy of, by their own identity.
 * An answer may be saved late, and another clock may be wrong: a time never proves that a row can go.
 */
function unprovenRows(
  rows: ReadonlyMap<string, NexusStreamRow>,
  openRowIds: ReadonlySet<string>,
  known?: Iterable<string>,
): ReadonlySet<string> {
  const saved = new Set(known);
  for (const row of rows.values()) for (const anchor of savedEvidenceAnchors(row)) saved.add(anchor);
  const unproven = new Set<string>();
  for (const [id, row] of [...rows].reverse()) {
    if (unproven.size === UNPROVEN_ROW_LIMIT) break;
    if (row.evidence || openRowIds.has(id) || row.settled === false) continue;
    if (liveRowAnchors(row).some((anchor) => saved.has(anchor))) continue;
    unproven.add(id);
  }
  return unproven;
}

/** What a window gave up at its end to show older rows, and what came since. */
interface CutTail {
  /** Some that waited are not held any more. */
  dropped?: boolean;
  /** The newest live rows that came since, for a way back on which nothing live can be read. */
  waiting: Map<string, NexusStreamRow>;
  open: Set<string>;
  messages: Set<string>;
  /** Where the last page that filled the gap from above ended. */
  next?: NexusStreamCursor | null;
}

/** Keeps a live row, or what is new about it, behind the gap. */
function holdBack(tail: CutTail, mutation: NexusSessionStreamMutation, id: string): void {
  const held = tail.waiting.get(id);
  const sourceSeq = mutation.sourceSeq ?? mutation.row?.sourceSeq ?? held?.sourceSeq;
  if (held && isSourceNewer(held.sourceSeq, sourceSeq)) return;
  if (mutation.op === "settle" || mutation.op === "remove") {
    tail.open.delete(id);
    if (mutation.op === "remove") tail.waiting.delete(id);
    return;
  }
  const before = held ?? fallbackRow(id);
  const delta = mutation.delta ?? "";
  const row: NexusStreamRow = mutation.op === "upsert" && mutation.row
    ? { ...mutation.row, when: held && held.when > 0 ? held.when : mutation.row.when, sourceSeq }
    : mutation.op === "append_text" ? { ...before, text: before.text + delta, sourceSeq }
    : before.tool ? { ...before, tool: { ...before.tool, args: before.tool.args + delta }, sourceSeq } : before;
  tail.waiting.set(id, row);
  if (mutation.op !== "upsert" || row.tool?.status === "running" || row.settled === false || (row.messageId && !row.text)) tail.open.add(id);
  else tail.open.delete(id);
  if (!row.tool && !row.channel && tail.messages.size < SESSION_STREAM_ROW_LIMIT) tail.messages.add(id);
  if (tail.waiting.size <= UNPROVEN_ROW_LIMIT) return;
  const oldest = [...tail.waiting.keys()].find((waiting) => !tail.open.has(waiting)) ?? tail.waiting.keys().next().value!;
  tail.waiting.delete(oldest);
  tail.open.delete(oldest);
  tail.dropped = true;
}

/** Of what waited, only the latest is there. The row before which others have left. */
const firstAfterDropped = (tail: CutTail | undefined): string | undefined =>
  tail?.dropped ? tail.waiting.keys().next().value : undefined;

/** The finished live copies of saved rows, and which of them have lost every saved row they copy. */
class LiveCopies {
  readonly leaving = new Set<string>();
  private readonly saved = new Map<string, number>();
  private readonly live = new Map<string, string[]>();

  constructor(rows: ReadonlyMap<string, NexusStreamRow>, openRowIds: ReadonlySet<string>) {
    for (const [id, row] of rows) {
      if (row.evidence) for (const anchor of savedEvidenceAnchors(row)) this.saved.set(anchor, (this.saved.get(anchor) ?? 0) + 1);
      else if (!openRowIds.has(id) && row.settled !== false) {
        for (const anchor of liveRowAnchors(row)) this.live.set(anchor, [...(this.live.get(anchor) ?? []), id]);
      }
    }
  }

  left(id: string, row: NexusStreamRow): void {
    this.leaving.delete(id);
    for (const anchor of liveRowAnchors(row)) this.live.set(anchor, (this.live.get(anchor) ?? []).filter((held) => held !== id));
    for (const anchor of savedEvidenceAnchors(row)) {
      const kept = (this.saved.get(anchor) ?? 1) - 1;
      this.saved.set(anchor, kept);
      if (kept === 0) for (const copy of this.live.get(anchor) ?? []) this.leaving.add(copy);
    }
  }
}

/**
 * Merge a backend `tailOrder` with the incoming live rows' own observed order
 * so rows omitted from a bounded `tailOrder` (e.g. older prefix rows evicted
 * from a capped live copy) stay anchored before/between shared neighbours
 * instead of falling through to the end in `orderRowsByIds`.
 */
function combineObservedRowOrder(
  observedOrder: readonly string[],
  fallbackOrder: readonly string[],
): string[] {
  const uniqueObserved = [...new Set(observedOrder)];
  if (fallbackOrder.length === 0) return uniqueObserved;
  const observedSet = new Set(uniqueObserved);
  if (fallbackOrder.every((id) => observedSet.has(id))) {
    return uniqueObserved;
  }
  return mergeHistoryRowOrder(uniqueObserved, [], fallbackOrder);
}

/** Reconcile bounded partial live observations by shared identity anchors. */
function mergeHistoryRowOrder(
  canonicalIds: readonly string[],
  currentIds: readonly string[],
  incomingIds: readonly string[] = [],
  retiredRightAnchors?: ReadonlyMap<string, string>,
): string[] {
  const ranks = new Map(canonicalIds.map((id, index) => [id, index]));
  const currentLive = currentIds.filter((id) => !ranks.has(id));
  const liveRanks = new Map(currentLive.map((id, index) => [id, index]));
  const ids = [...new Set([...currentIds, ...incomingIds, ...canonicalIds])];
  const stable = new Map(ids.map((id, index) => [id, index]));
  const edges = new Map(ids.map((id) => [id, new Set<string>()]));
  const indegree = new Map(ids.map((id) => [id, 0]));
  const chain = (ordered: readonly string[]) => {
    for (let index = 1; index < ordered.length; index += 1) {
      const before = ordered[index - 1];
      const after = ordered[index];
      if (before !== after && !edges.get(before)!.has(after)) {
        edges.get(before)!.add(after);
        indegree.set(after, indegree.get(after)! + 1);
      }
    }
  };
  chain(canonicalIds);
  chain(currentLive);
  // These are two disjoint authoritative subsequences. Only forward shared
  // anchors may extend them; skipping a contradictory anchor discards its
  // ordering constraint, NEVER the row. This keeps the resulting order acyclic.
  let canonicalRank = -1;
  let liveRank = -1;
  const seen = new Set<string>();
  const observed: string[] = [];
  for (const id of incomingIds) {
    if (seen.has(id)) continue;
    seen.add(id);
    const c = ranks.get(id);
    const l = liveRanks.get(id);
    if ((c !== undefined && c < canonicalRank) ||
      (l !== undefined && l < liveRank)) continue;
    if (c !== undefined) canonicalRank = c;
    if (l !== undefined) liveRank = l;
    observed.push(id);
  }
  chain(observed);

  // Current mixed placement is only a tie-breaker, never another ordering
  // constraint. Fresh anchors must be able to repair a stale [B,C,A] cache.
  const priority = new Map(ids.map((id) => [id, ranks.get(id) ?? canonicalIds.length]));
  let right = canonicalIds.length;
  for (let index = currentIds.length - 1; index >= 0; index -= 1) {
    const id = currentIds[index];
    if (ranks.has(id)) right = ranks.get(id)!;
    else priority.set(id, right);
  }
  // Replayed IDs come after retained IDs in the stable tie-break. Rank them
  // just before their saved neighbour, without adding edges against fresh observations.
  if (retiredRightAnchors?.size) {
    for (const id of observed) {
      if (ranks.has(id) || liveRanks.has(id)) continue;
      const anchor = retiredRightAnchors.get(id);
      const rank = anchor && ranks.get(anchor);
      if (typeof rank === "number") priority.set(id, rank - 0.5);
    }
  }
  const remaining = new Map(indegree);
  const topology = ids.filter((id) => remaining.get(id) === 0);
  for (let index = 0; index < topology.length; index += 1) {
    for (const next of edges.get(topology[index])!) {
      remaining.set(next, remaining.get(next)! - 1);
      if (remaining.get(next) === 0) topology.push(next);
    }
  }
  for (let index = topology.length - 1; index >= 0; index -= 1) {
    const id = topology[index];
    for (const next of edges.get(id)!) {
      priority.set(id, Math.min(priority.get(id)!, priority.get(next)!));
    }
  }
  // Stable bounded topological merge: canonical order, retained live order,
  // and compatible observed anchors all survive. It owns no persistent state.
  const ready: string[] = [];
  const compare = (a: string, b: string) =>
    priority.get(a)! - priority.get(b)! || stable.get(a)! - stable.get(b)!;
  const enqueue = (id: string) => {
    let low = 0;
    let high = ready.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (compare(ready[middle], id) > 0) low = middle + 1;
      else high = middle;
    }
    ready.splice(low, 0, id);
  };
  for (const id of ids) if (indegree.get(id) === 0) enqueue(id);
  const ordered: string[] = [];
  while (ready.length) {
    const id = ready.pop()!;
    ordered.push(id);
    for (const next of edges.get(id)!) {
      indegree.set(next, indegree.get(next)! - 1);
      if (indegree.get(next) === 0) enqueue(next);
    }
  }
  return ordered;
}

function orderRowsByIds(
  rows: ReadonlyMap<string, NexusStreamRow>,
  orderedIds: Iterable<string>,
): Map<string, NexusStreamRow> {
  const ordered = new Map<string, NexusStreamRow>();
  for (const id of orderedIds) {
    const row = rows.get(id);
    if (row) ordered.set(id, row);
  }
  // Remaining live-only rows retain observation order. Neither `when` nor
  // boot-scoped sourceSeq is a global message-order authority.
  for (const [id, row] of rows) {
    if (!ordered.has(id)) ordered.set(id, row);
  }
  return ordered;
}

function reconcilePendingInterruptedResends(
  pending: ReadonlyMap<string, readonly string[]>,
  resolved: ReadonlySet<string>,
  replacements: ReadonlyMap<string, readonly string[]>,
  commands: Iterable<NexusQueueCommand>,
): {
  pendingInterruptedResends: ReadonlyMap<string, readonly string[]>;
  resolvedInterruptedPrompts: ReadonlySet<string>;
  resolvedInterruptedReplacements: ReadonlyMap<string, readonly string[]>;
} {
  if (!pending.size) {
    return {
      pendingInterruptedResends: pending,
      resolvedInterruptedPrompts: resolved,
      resolvedInterruptedReplacements: replacements,
    };
  }
  let nextPending: Map<string, readonly string[]> | null = null;
  let nextResolved: Set<string> | null = null;
  let nextReplacements: Map<string, readonly string[]> | null = null;
  for (const command of commands) {
    const cid = command.clientMessageId?.trim();
    if (!cid || !command.correlationOwned) continue;
    const originals = (nextPending ?? pending).get(cid);
    if (!originals?.length) continue;
    if (
      command.deliveryEvidence === "ack_pending_uncertain" ||
      command.deliveryEvidence === "terminal_uncertain" ||
      command.deliveryEvidence === "reconciling"
    ) {
      continue;
    }
    if (
      command.state === "queued" ||
      command.state === "claimed" ||
      command.state === "started" ||
      command.state === "completed"
    ) {
      if (!nextPending) nextPending = new Map(pending);
      nextPending.delete(cid);
      if (!nextResolved) nextResolved = new Set(resolved);
      for (const id of originals) nextResolved.add(id);
      if (!nextReplacements) nextReplacements = new Map(replacements);
      nextReplacements.set(cid, originals);
    } else if (command.state === "failed" || command.state === "cancelled") {
      if (!nextPending) nextPending = new Map(pending);
      nextPending.delete(cid);
    }
  }
  return {
    pendingInterruptedResends: nextPending ?? pending,
    resolvedInterruptedPrompts: nextResolved ?? resolved,
    resolvedInterruptedReplacements: nextReplacements ?? replacements,
  };
}

export function rowIdentity(row: NexusStreamRow): string {
  if (row.occurrenceId) return row.occurrenceId;
  if (row.messageId) return row.messageId;
  if (row.tool?.id) return `tool:${row.tool.id}`;
  if (row.id) return row.id;
  return `row:${row.when}:${row.role}`;
}

function mutationIdentity(mutation: NexusSessionStreamMutation): string | null {
  if (!mutation.sourceEventId) return null;
  const rowId =
    mutation.rowId ?? (mutation.row ? rowIdentity(mutation.row) : "");
  return `${mutation.sourceEventId}:${mutation.op}:${rowId}`;
}

export function isSourceNewer(
  candidate: string | number | null | undefined,
  baseline: string | number | null | undefined,
): boolean {
  if (candidate == null || baseline == null) return false;
  const version = /^(?:(.+):)?(\d+)$/;
  const next = version.exec(String(candidate));
  const previous = version.exec(String(baseline));
  if (next && previous) return next[1] === previous[1] && BigInt(next[2]) > BigInt(previous[2]);
  // Opaque values identify a particular event but do not prove an order.
  return false;
}

const TOOL_STATUS_RANK: Record<string, number> = {
  running: 0,
  unknown: 1,
  done: 2,
  error: 2,
};

export function hasNonEmptyToolArgs(args: unknown): boolean {
  return typeof args === "string" && args.trim() !== "" && args.trim() !== "{}";
}

const MAX_MERGED_CONTINUATION_IDS = 512;
const MAX_COMPACTED_IDS = 512;
const TOOL_FIELD_PREVIEW_CHARS = 128 * 1024;
const INCOMPLETE_TOOL_PREVIEW_MARKER =
  "[earlier output incomplete — reload full history]";

function ensureIncompletePreviewPrefix(
  value: string,
  incomplete: boolean,
): string {
  if (!incomplete) return value;
  if (
    value === INCOMPLETE_TOOL_PREVIEW_MARKER ||
    value.startsWith(`${INCOMPLETE_TOOL_PREVIEW_MARKER}\n`)
  ) {
    return value;
  }
  if (!value) return INCOMPLETE_TOOL_PREVIEW_MARKER;
  return boundedToolField(`${INCOMPLETE_TOOL_PREVIEW_MARKER}\n${value}`);
}

function appendToolArgsPreview(
  current: string,
  addition: string,
  incomplete: boolean,
): string {
  if (incomplete) {
    const base = ensureIncompletePreviewPrefix(current, true);
    if (base === INCOMPLETE_TOOL_PREVIEW_MARKER) {
      if (!addition) return base;
      const sep = addition.startsWith("\n") ? "" : "\n";
      return boundedToolField(base + sep + addition);
    }
    return boundedToolField(base + addition);
  }
  return boundedToolField(
    (hasNonEmptyToolArgs(current) ? current : "") + addition,
  );
}

function appendToolResultPreview(
  current: string,
  addition: string,
  incomplete: boolean,
): string {
  if (incomplete) {
    const base = ensureIncompletePreviewPrefix(current, true);
    if (base === INCOMPLETE_TOOL_PREVIEW_MARKER) {
      if (!addition) return base;
      const sep = addition.startsWith("\n") ? "" : "\n";
      return boundedToolField(base + sep + addition);
    }
    return boundedToolField(base + addition);
  }
  return boundedToolField(current + addition);
}

function boundedToolField(value: string, limit = TOOL_FIELD_PREVIEW_CHARS): string {
  if (value.length <= limit) return value;
  const marker = `\n… [Lens preview truncated; original ${value.length} chars in Nexus]`;
  const keep = Math.max(0, limit - marker.length);
  return value.slice(0, keep) + marker;
}

function continuationCursorSeq(
  rowId: string | null | undefined,
): { boot: string; seq: bigint } | null {
  if (typeof rowId !== "string") return null;
  const idx = rowId.indexOf(":cont:");
  if (idx < 0) return null;
  const suffix = rowId.slice(idx + ":cont:".length);
  const lastColon = suffix.lastIndexOf(":");
  if (lastColon <= 0) return null;
  const boot = suffix.slice(0, lastColon);
  const seqRaw = suffix.slice(lastColon + 1);
  if (!/^\d+$/.test(seqRaw)) return null;
  return { boot, seq: BigInt(seqRaw) };
}

function isContinuationAfter(a: NexusStreamRow, b: NexusStreamRow): boolean {
  const aKey = continuationCursorSeq(a.id);
  const bKey = continuationCursorSeq(b.id);
  if (aKey && bKey && aKey.boot === bKey.boot) {
    return aKey.seq > bKey.seq;
  }
  return isSourceNewer(a.sourceSeq, b.sourceSeq);
}

export function isContinuationToolRow(row: NexusStreamRow): boolean {
  return typeof row.id === "string" && row.id.includes(":cont:");
}

export function hasContinuationProvenance(row: NexusStreamRow): boolean {
  return (
    isContinuationToolRow(row) ||
    Boolean(row.originBase) ||
    (row.continuationRecords?.length ?? 0) > 0 ||
    (row.mergedContinuationIds?.length ?? 0) > 0
  );
}

function originBaseFromToolRow(row: NexusStreamRow): NexusToolOriginBase {
  const tool = row.tool!;
  return {
    id: typeof row.id === "string" ? row.id : "",
    name: tool.name || "",
    args: tool.args || "",
    result: tool.result || "",
    status: tool.status,
    when: row.when,
    ...(row.streamEventId !== undefined ? { streamEventId: row.streamEventId } : {}),
    ...(row.sourceSeq !== undefined ? { sourceSeq: row.sourceSeq } : {}),
    ...(row.settled !== undefined ? { settled: row.settled } : {}),
    ...(row.recordingGap !== undefined ? { recordingGap: row.recordingGap } : {}),
    ...(tool.id ? { toolId: tool.id } : {}),
  };
}

function contRecordFromToolRow(row: NexusStreamRow): NexusToolContinuationRecord {
  const tool = row.tool!;
  return {
    id: row.id!,
    args: tool.args || "",
    argsMode: row.toolArgsMode ?? "none",
    result: tool.result || "",
    resultMode: row.toolResultMode ?? "none",
    status: tool.status,
    name: tool.name || "",
    when: row.when,
    ...(row.streamEventId !== undefined ? { streamEventId: row.streamEventId } : {}),
    ...(row.sourceSeq !== undefined ? { sourceSeq: row.sourceSeq } : {}),
    ...(row.settled !== undefined ? { settled: row.settled } : {}),
    ...(row.recordingGap !== undefined ? { recordingGap: row.recordingGap } : {}),
    ...(tool.id ? { toolId: tool.id } : {}),
  };
}

function extractOriginBase(row: NexusStreamRow): NexusToolOriginBase | null {
  if (row.originBase) return row.originBase;
  if (!isContinuationToolRow(row)) return originBaseFromToolRow(row);
  return null;
}

function extractContinuationRecords(
  row: NexusStreamRow,
): readonly NexusToolContinuationRecord[] {
  if (row.continuationRecords && row.continuationRecords.length > 0) {
    return row.continuationRecords;
  }
  if (isContinuationToolRow(row) && typeof row.id === "string" && row.id) {
    return [contRecordFromToolRow(row)];
  }
  return [];
}

function compareContinuationRecords(
  a: NexusToolContinuationBound,
  b: NexusToolContinuationBound,
): number {
  if (a.id === b.id) return 0;
  const aKey = continuationCursorSeq(a.id);
  const bKey = continuationCursorSeq(b.id);
  if (aKey && bKey && aKey.boot === bKey.boot) {
    if (aKey.seq !== bKey.seq) return aKey.seq < bKey.seq ? -1 : 1;
    return 0;
  }
  if (isSourceNewer(a.sourceSeq, b.sourceSeq)) return 1;
  if (isSourceNewer(b.sourceSeq, a.sourceSeq)) return -1;
  if (a.when > 0 && b.when > 0 && a.when !== b.when) {
    return a.when < b.when ? -1 : 1;
  }
  if (aKey && bKey) {
    if (aKey.boot !== bKey.boot) return aKey.boot < bKey.boot ? -1 : 1;
    if (aKey.seq !== bKey.seq) return aKey.seq < bKey.seq ? -1 : 1;
  }
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function recordBound(rec: NexusToolContinuationBound): NexusToolContinuationBound {
  return {
    id: rec.id,
    when: rec.when,
    ...(rec.sourceSeq !== undefined ? { sourceSeq: rec.sourceSeq } : {}),
  };
}

type CompactedIdMembership = {
  ids: readonly string[];
  overflow: boolean;
};

function mergeCompactedIdMemberships(
  sources: readonly CompactedIdMembership[],
): CompactedIdMembership {
  const ordered: string[] = [];
  const seen = new Set<string>();
  let overflow = false;
  for (const src of sources) {
    if (src.overflow) overflow = true;
    for (const id of src.ids) {
      if (!id || seen.has(id)) continue;
      seen.add(id);
      ordered.push(id);
    }
  }
  if (ordered.length > MAX_COMPACTED_IDS) {
    overflow = true;
    return {
      ids: ordered.slice(ordered.length - MAX_COMPACTED_IDS),
      overflow,
    };
  }
  return { ids: ordered, overflow };
}

function originMembership(origin: NexusToolOriginBase): CompactedIdMembership {
  if (!origin.compactedThrough) {
    return { ids: [], overflow: false };
  }
  if (origin.compactedIds) {
    return {
      ids: origin.compactedIds,
      overflow: Boolean(origin.compactedIdsOverflow),
    };
  }
  return { ids: [], overflow: true };
}

function recordMembership(
  rec: NexusToolContinuationRecord,
): CompactedIdMembership {
  if (rec.compactedFrom) {
    if (rec.compactedIds) {
      return {
        ids: rec.compactedIds,
        overflow: Boolean(rec.compactedIdsOverflow),
      };
    }
    return { ids: [], overflow: true };
  }
  return { ids: rec.id ? [rec.id] : [], overflow: false };
}

function isMembershipSubset(
  sub: CompactedIdMembership,
  sup: CompactedIdMembership,
): boolean {
  if (sub.overflow || sup.overflow || sub.ids.length === 0 || sup.ids.length === 0) {
    return false;
  }
  const supSet = new Set(sup.ids);
  return sub.ids.every((id) => supSet.has(id));
}

function sameCompactedIds(
  a: CompactedIdMembership,
  b: CompactedIdMembership,
): boolean {
  if (a.overflow || b.overflow) return false;
  if (a.ids.length !== b.ids.length) return false;
  const bSet = new Set(b.ids);
  return a.ids.every((id) => bSet.has(id));
}

function mergeCompactedField(
  earlierValue: string,
  earlierMode: "none" | "append" | "replace",
  earlierIncomplete: boolean,
  laterValue: string,
  laterMode: "none" | "append" | "replace",
  laterIncomplete: boolean,
  hasLaterExactReplace: boolean,
): {
  value: string;
  mode: "none" | "append" | "replace";
  incomplete: boolean;
} {
  if (earlierIncomplete || laterIncomplete) {
    if (hasLaterExactReplace) {
      return { value: "", mode: "none", incomplete: false };
    }
    return {
      value: INCOMPLETE_TOOL_PREVIEW_MARKER,
      mode: "replace",
      incomplete: true,
    };
  }
  if (earlierMode === "none" && laterMode === "none") {
    return { value: "", mode: "none", incomplete: false };
  }
  if (earlierMode === "none") {
    return { value: laterValue, mode: laterMode, incomplete: false };
  }
  if (laterMode === "none") {
    return { value: earlierValue, mode: earlierMode, incomplete: false };
  }
  if (hasLaterExactReplace) {
    return { value: "", mode: "none", incomplete: false };
  }
  return {
    value: INCOMPLETE_TOOL_PREVIEW_MARKER,
    mode: "replace",
    incomplete: true,
  };
}

function sameCompactedRecordPayload(
  a: NexusToolContinuationRecord,
  b: NexusToolContinuationRecord,
): boolean {
  return (
    a.args === b.args &&
    a.argsMode === b.argsMode &&
    a.result === b.result &&
    a.resultMode === b.resultMode &&
    Boolean(a.argsIncomplete) === Boolean(b.argsIncomplete) &&
    Boolean(a.resultIncomplete) === Boolean(b.resultIncomplete)
  );
}

function mergeOverlappingCompactedRecords(
  compactedRecords: readonly NexusToolContinuationRecord[],
  exactRecords: readonly NexusToolContinuationRecord[],
): NexusToolContinuationRecord[] {
  if (compactedRecords.length <= 1) return [...compactedRecords];
  const sorted = [...compactedRecords].sort((a, b) => {
    const fromCmp = compareContinuationRecords(a.compactedFrom!, b.compactedFrom!);
    if (fromCmp !== 0) return fromCmp;
    return compareContinuationRecords(b, a);
  });
  const resolved: NexusToolContinuationRecord[] = [];
  for (const incoming of sorted) {
    if (resolved.length === 0) {
      resolved.push(incoming);
      continue;
    }
    const prev = resolved[resolved.length - 1];
    // Strict disjoint: prev ends strictly before incoming starts.
    if (compareContinuationRecords(prev, incoming.compactedFrom!) < 0) {
      resolved.push(incoming);
      continue;
    }
    const prevMembership = recordMembership(prev);
    const incMembership = recordMembership(incoming);
    const sameBounds =
      compareContinuationRecords(prev.compactedFrom!, incoming.compactedFrom!) === 0 &&
      compareContinuationRecords(prev, incoming) === 0;
    // Full containment: prev starts <= incoming.from, ends >= incoming.end,
    // and incoming's compacted IDs are affirmatively covered by prev.
    if (compareContinuationRecords(incoming, prev) <= 0) {
      if (sameBounds) {
        if (
          sameCompactedRecordPayload(prev, incoming) &&
          sameCompactedIds(prevMembership, incMembership)
        ) {
          continue;
        }
        if (sameCompactedIds(prevMembership, incMembership)) {
          const nextPrev: NexusToolContinuationRecord = { ...prev };
          const argsDiverged =
            Boolean(prev.argsIncomplete) ||
            Boolean(incoming.argsIncomplete) ||
            prev.args !== incoming.args ||
            prev.argsMode !== incoming.argsMode;
          const resultDiverged =
            Boolean(prev.resultIncomplete) ||
            Boolean(incoming.resultIncomplete) ||
            prev.result !== incoming.result ||
            prev.resultMode !== incoming.resultMode;
          if (argsDiverged) {
            nextPrev.args = INCOMPLETE_TOOL_PREVIEW_MARKER;
            nextPrev.argsMode = "replace";
            nextPrev.argsIncomplete = true;
          }
          if (resultDiverged) {
            nextPrev.result = INCOMPLETE_TOOL_PREVIEW_MARKER;
            nextPrev.resultMode = "replace";
            nextPrev.resultIncomplete = true;
          }
          resolved[resolved.length - 1] = nextPrev;
          continue;
        }
      } else if (isMembershipSubset(incMembership, prevMembership)) {
        if (!incoming.argsIncomplete && !incoming.resultIncomplete) {
          continue;
        }
        const nextPrev: NexusToolContinuationRecord = { ...prev };
        if (incoming.argsIncomplete) {
          nextPrev.args = INCOMPLETE_TOOL_PREVIEW_MARKER;
          nextPrev.argsMode = "replace";
          nextPrev.argsIncomplete = true;
        }
        if (incoming.resultIncomplete) {
          nextPrev.result = INCOMPLETE_TOOL_PREVIEW_MARKER;
          nextPrev.resultMode = "replace";
          nextPrev.resultIncomplete = true;
        }
        resolved[resolved.length - 1] = nextPrev;
        continue;
      }
    }
    // Partial overlap (or unverified containment / diverging payloads): fail closed per field.
    const endCmp = compareContinuationRecords(prev, incoming);
    const earlier = endCmp > 0 ? incoming : prev;
    const later = endCmp > 0 ? prev : incoming;
    const overlapEnd = later;
    const hasLaterArgsReplace = exactRecords.some(
      (rec) =>
        compareContinuationRecords(rec, overlapEnd) > 0 &&
        rec.argsMode === "replace",
    );
    const hasLaterResultReplace = exactRecords.some(
      (rec) =>
        compareContinuationRecords(rec, overlapEnd) > 0 &&
        rec.resultMode === "replace",
    );
    const mergedArgs = mergeCompactedField(
      earlier.args,
      earlier.argsMode,
      Boolean(earlier.argsIncomplete),
      later.args,
      later.argsMode,
      Boolean(later.argsIncomplete),
      hasLaterArgsReplace,
    );
    const mergedResult = mergeCompactedField(
      earlier.result,
      earlier.resultMode,
      Boolean(earlier.resultIncomplete),
      later.result,
      later.resultMode,
      Boolean(later.resultIncomplete),
      hasLaterResultReplace,
    );
    const mergedMembership = mergeCompactedIdMemberships([
      recordMembership(earlier),
      recordMembership(later),
    ]);
    const prevName = prev.name || "";
    const incName = incoming.name || "";
    const mergedName =
      prevName && prevName !== "tool"
        ? prevName
        : (incName || prevName || "tool");
    const prevRank = TOOL_STATUS_RANK[prev.status] ?? 0;
    const incRank = TOOL_STATUS_RANK[incoming.status] ?? 0;
    const mergedStatus = incRank >= prevRank ? incoming.status : prev.status;
    const mergedWhen =
      prev.when > 0 && incoming.when > 0
        ? Math.min(prev.when, incoming.when)
        : (prev.when || incoming.when);
    const streamEventId = prev.streamEventId ?? incoming.streamEventId;
    const sourceSeq = later.sourceSeq ?? earlier.sourceSeq;
    const settled =
      later.settled !== undefined ? later.settled : earlier.settled;
    const recordingGap = prev.recordingGap ?? incoming.recordingGap;
    const toolId = prev.toolId || incoming.toolId || "";
    resolved[resolved.length - 1] = {
      id: overlapEnd.id,
      args: mergedArgs.value,
      argsMode: mergedArgs.mode,
      result: mergedResult.value,
      resultMode: mergedResult.mode,
      status: mergedStatus,
      name: mergedName,
      when: mergedWhen,
      ...(streamEventId !== undefined ? { streamEventId } : {}),
      ...(sourceSeq !== undefined ? { sourceSeq } : {}),
      ...(settled !== undefined ? { settled } : {}),
      ...(recordingGap !== undefined ? { recordingGap } : {}),
      ...(toolId ? { toolId } : {}),
      compactedFrom: prev.compactedFrom,
      ...(mergedMembership.ids.length > 0
        ? { compactedIds: mergedMembership.ids }
        : {}),
      ...(mergedMembership.overflow ? { compactedIdsOverflow: true } : {}),
      ...(mergedArgs.incomplete ? { argsIncomplete: true } : {}),
      ...(mergedResult.incomplete ? { resultIncomplete: true } : {}),
    };
  }
  return resolved;
}

function resolveOriginWithCompactedRecords(
  initialOrigin: NexusToolOriginBase,
  compactedRecords: readonly NexusToolContinuationRecord[],
  exactRecords: readonly NexusToolContinuationRecord[],
): {
  originBase: NexusToolOriginBase;
  remainingCompacted: NexusToolContinuationRecord[];
} {
  if (!initialOrigin.compactedThrough || compactedRecords.length === 0) {
    return {
      originBase: initialOrigin,
      remainingCompacted: [...compactedRecords],
    };
  }
  let originBase = initialOrigin;
  const remainingCompacted: NexusToolContinuationRecord[] = [];
  for (const comp of compactedRecords) {
    const through = originBase.compactedThrough!;
    // Completely subsumed by originBase [origin .. through] with known membership.
    // Still propagate any per-field incomplete flag witnessed by comp (e.g. from a late
    // missing record that originBase never saw) so a clean superset never swallows it.
    if (
      compareContinuationRecords(comp, through) <= 0 &&
      isMembershipSubset(recordMembership(comp), originMembership(originBase))
    ) {
      if (comp.argsIncomplete || comp.resultIncomplete) {
        const nextOrigin: NexusToolOriginBase = { ...originBase };
        if (comp.argsIncomplete) {
          nextOrigin.args = INCOMPLETE_TOOL_PREVIEW_MARKER;
          nextOrigin.argsReplaced = true;
          nextOrigin.argsIncomplete = true;
          nextOrigin.argsCompacted = true;
        }
        if (comp.resultIncomplete) {
          nextOrigin.result = INCOMPLETE_TOOL_PREVIEW_MARKER;
          nextOrigin.resultReplaced = true;
          nextOrigin.resultIncomplete = true;
          nextOrigin.resultCompacted = true;
        }
        originBase = nextOrigin;
      }
      continue;
    }
    // Strictly disjoint after originBase.
    if (compareContinuationRecords(through, comp.compactedFrom!) < 0) {
      remainingCompacted.push(comp);
      continue;
    }
    // Partial overlap or unverified containment: fail closed per field.
    const overlapEnd =
      compareContinuationRecords(comp, through) > 0 ? comp : through;
    const hasLaterArgsReplace = exactRecords.some(
      (rec) =>
        compareContinuationRecords(rec, overlapEnd) > 0 &&
        rec.argsMode === "replace",
    );
    const hasLaterResultReplace = exactRecords.some(
      (rec) =>
        compareContinuationRecords(rec, overlapEnd) > 0 &&
        rec.resultMode === "replace",
    );
    let args = originBase.args;
    let argsReplaced = Boolean(originBase.argsReplaced);
    let argsIncomplete = Boolean(originBase.argsIncomplete);
    if (argsIncomplete || comp.argsIncomplete || comp.argsMode !== "none") {
      if (hasLaterArgsReplace) {
        args = "";
        argsReplaced = true;
        argsIncomplete = false;
      } else {
        args = INCOMPLETE_TOOL_PREVIEW_MARKER;
        argsReplaced = true;
        argsIncomplete = true;
      }
    }

    let result = originBase.result;
    let resultReplaced = Boolean(originBase.resultReplaced);
    let resultIncomplete = Boolean(originBase.resultIncomplete);
    if (
      resultIncomplete ||
      comp.resultIncomplete ||
      comp.resultMode !== "none"
    ) {
      if (hasLaterResultReplace) {
        result = "";
        resultReplaced = true;
        resultIncomplete = false;
      } else {
        result = INCOMPLETE_TOOL_PREVIEW_MARKER;
        resultReplaced = true;
        resultIncomplete = true;
      }
    }

    const mergedMembership = mergeCompactedIdMemberships([
      originMembership(originBase),
      recordMembership(comp),
    ]);
    const nextCompactedThrough =
      compareContinuationRecords(comp, through) > 0
        ? recordBound(comp)
        : through;

    const origName = originBase.name || "";
    const compName = comp.name || "";
    const mergedName =
      origName && origName !== "tool"
        ? origName
        : (compName || origName || "tool");
    const origRank = TOOL_STATUS_RANK[originBase.status] ?? 0;
    const compRank = TOOL_STATUS_RANK[comp.status] ?? 0;
    const mergedStatus = compRank >= origRank ? comp.status : originBase.status;
    const mergedWhen =
      originBase.when > 0 && comp.when > 0
        ? Math.min(originBase.when, comp.when)
        : (originBase.when || comp.when);
    const streamEventId = originBase.streamEventId ?? comp.streamEventId;
    const sourceSeq = comp.sourceSeq ?? originBase.sourceSeq;
    const settled =
      comp.settled !== undefined ? comp.settled : originBase.settled;
    const recordingGap = originBase.recordingGap ?? comp.recordingGap;
    const toolId = originBase.toolId || comp.toolId || "";
    const argsCompacted =
      originBase.argsCompacted !== false ||
      argsIncomplete ||
      Boolean(comp.argsIncomplete) ||
      comp.argsMode !== "none";
    const resultCompacted =
      originBase.resultCompacted !== false ||
      resultIncomplete ||
      Boolean(comp.resultIncomplete) ||
      comp.resultMode !== "none";
    originBase = {
      id: originBase.id,
      name: mergedName,
      args,
      result,
      status: mergedStatus,
      when: mergedWhen,
      ...(streamEventId !== undefined ? { streamEventId } : {}),
      ...(sourceSeq !== undefined ? { sourceSeq } : {}),
      ...(settled !== undefined ? { settled } : {}),
      ...(recordingGap !== undefined ? { recordingGap } : {}),
      ...(toolId ? { toolId } : {}),
      compactedThrough: nextCompactedThrough,
      ...(mergedMembership.ids.length > 0
        ? { compactedIds: mergedMembership.ids }
        : {}),
      ...(mergedMembership.overflow ? { compactedIdsOverflow: true } : {}),
      argsCompacted,
      resultCompacted,
      ...(argsReplaced ? { argsReplaced: true } : {}),
      ...(resultReplaced ? { resultReplaced: true } : {}),
      ...(argsIncomplete ? { argsIncomplete: true } : {}),
      ...(resultIncomplete ? { resultIncomplete: true } : {}),
    };
  }
  return { originBase, remainingCompacted };
}

function dedupeCompactedContinuationRecords(
  exactRecords: readonly NexusToolContinuationRecord[],
  compactedRecords: readonly NexusToolContinuationRecord[],
  originBase: NexusToolOriginBase | null,
): {
  records: NexusToolContinuationRecord[];
  originBase: NexusToolOriginBase | null;
} {
  let nextOrigin = originBase ? { ...originBase } : null;
  const nextCompacted = compactedRecords.map((comp) => ({ ...comp }));
  const compactedThrough = nextOrigin?.compactedThrough;
  const originKnownIds = nextOrigin?.compactedIds
    ? new Set(nextOrigin.compactedIds)
    : null;
  const compKnownIdSets = nextCompacted.map((comp) =>
    comp.compactedIds ? new Set(comp.compactedIds) : null,
  );
  const filteredExact = exactRecords.filter((rec) => {
    if (compactedThrough && compareContinuationRecords(rec, compactedThrough) <= 0) {
      const isKnownMember = Boolean(originKnownIds && originKnownIds.has(rec.id));
      if (!isKnownMember && nextOrigin) {
        const affectArgs =
          Boolean(rec.argsIncomplete) ||
          rec.argsMode !== "none" ||
          hasNonEmptyToolArgs(rec.args);
        const affectResult =
          Boolean(rec.resultIncomplete) ||
          rec.resultMode !== "none" ||
          Boolean(rec.result);
        if (affectArgs) {
          nextOrigin.argsIncomplete = true;
          nextOrigin.argsReplaced = true;
          nextOrigin.argsCompacted = true;
          nextOrigin.args = INCOMPLETE_TOOL_PREVIEW_MARKER;
        }
        if (affectResult) {
          nextOrigin.resultIncomplete = true;
          nextOrigin.resultReplaced = true;
          nextOrigin.resultCompacted = true;
          nextOrigin.result = INCOMPLETE_TOOL_PREVIEW_MARKER;
        }
      }
      return false;
    }
    for (let i = 0; i < nextCompacted.length; i += 1) {
      const comp = nextCompacted[i];
      if (
        compareContinuationRecords(comp.compactedFrom!, rec) <= 0 &&
        compareContinuationRecords(rec, comp) <= 0
      ) {
        const knownSet = compKnownIdSets[i];
        const isKnownMember = Boolean(knownSet && knownSet.has(rec.id));
        if (!isKnownMember) {
          const affectArgs =
            Boolean(rec.argsIncomplete) ||
            rec.argsMode !== "none" ||
            hasNonEmptyToolArgs(rec.args);
          const affectResult =
            Boolean(rec.resultIncomplete) ||
            rec.resultMode !== "none" ||
            Boolean(rec.result);
          if (affectArgs) {
            comp.argsIncomplete = true;
            comp.argsMode = "replace";
            comp.args = INCOMPLETE_TOOL_PREVIEW_MARKER;
          }
          if (affectResult) {
            comp.resultIncomplete = true;
            comp.resultMode = "replace";
            comp.result = INCOMPLETE_TOOL_PREVIEW_MARKER;
          }
        }
        return false;
      }
    }
    return true;
  });
  return {
    records: [...nextCompacted, ...filteredExact].sort(compareContinuationRecords),
    originBase: nextOrigin,
  };
}

function mergeOriginBases(
  older: NexusToolOriginBase,
  newer: NexusToolOriginBase,
): NexusToolOriginBase {
  const olderCompacted = older.compactedThrough;
  const newerCompacted = newer.compactedThrough;
  const bothCompacted = Boolean(olderCompacted && newerCompacted);
  const compactedCmp =
    olderCompacted && newerCompacted
      ? compareContinuationRecords(olderCompacted, newerCompacted)
      : olderCompacted
        ? 1
        : newerCompacted
          ? -1
          : 0;
  if (olderCompacted || newerCompacted) {
    const advanced =
      bothCompacted && compactedCmp === 0
        ? newer
        : compactedCmp > 0
          ? older
          : newer;
    const behind =
      bothCompacted && compactedCmp === 0
        ? older
        : compactedCmp > 0
          ? newer
          : older;
    const advName = advanced.name || "";
    const behName = behind.name || "";
    const mergedName =
      advName && advName !== "tool"
        ? advName
        : (behName || advName || "tool");
    let argsIncomplete = Boolean(older.argsIncomplete || newer.argsIncomplete);
    let resultIncomplete = Boolean(
      older.resultIncomplete || newer.resultIncomplete,
    );
    const advMembership = originMembership(advanced);
    const behMembership = originMembership(behind);
    const covered = bothCompacted
      ? compactedCmp === 0
        ? isMembershipSubset(behMembership, advMembership) &&
          isMembershipSubset(advMembership, behMembership)
        : isMembershipSubset(behMembership, advMembership)
      : true;
    if (bothCompacted && !covered) {
      const argsUntouched =
        older.argsCompacted === false &&
        newer.argsCompacted === false &&
        older.args === newer.args &&
        Boolean(older.argsReplaced) === Boolean(newer.argsReplaced);
      if (!argsIncomplete && !argsUntouched) {
        argsIncomplete = true;
      }
      const resultUntouched =
        older.resultCompacted === false &&
        newer.resultCompacted === false &&
        older.result === newer.result &&
        Boolean(older.resultReplaced) === Boolean(newer.resultReplaced);
      if (!resultIncomplete && !resultUntouched) {
        resultIncomplete = true;
      }
    }
    const argsCompacted =
      argsIncomplete ||
      (bothCompacted
        ? older.argsCompacted !== false || newer.argsCompacted !== false
        : advanced.argsCompacted !== false);
    const resultCompacted =
      resultIncomplete ||
      (bothCompacted
        ? older.resultCompacted !== false || newer.resultCompacted !== false
        : advanced.resultCompacted !== false);
    const argsReplaced = argsIncomplete ? true : Boolean(advanced.argsReplaced);
    const resultReplaced = resultIncomplete
      ? true
      : Boolean(advanced.resultReplaced);
    const keepAdvancedArgsMarker =
      !bothCompacted &&
      Boolean(advanced.argsIncomplete) &&
      !behind.argsIncomplete &&
      advanced.args.startsWith(INCOMPLETE_TOOL_PREVIEW_MARKER);
    const keepSameEndpointArgsMarker =
      bothCompacted &&
      compactedCmp === 0 &&
      covered &&
      older.args === newer.args &&
      older.args.startsWith(INCOMPLETE_TOOL_PREVIEW_MARKER);
    const mergedArgs = argsIncomplete
      ? keepAdvancedArgsMarker
        ? advanced.args
        : keepSameEndpointArgsMarker
          ? older.args
          : INCOMPLETE_TOOL_PREVIEW_MARKER
      : argsReplaced
        ? advanced.args
        : hasNonEmptyToolArgs(advanced.args)
          ? advanced.args
          : hasNonEmptyToolArgs(behind.args)
            ? behind.args
            : (advanced.args || behind.args);
    const keepAdvancedResultMarker =
      !bothCompacted &&
      Boolean(advanced.resultIncomplete) &&
      !behind.resultIncomplete &&
      advanced.result.startsWith(INCOMPLETE_TOOL_PREVIEW_MARKER);
    const keepSameEndpointResultMarker =
      bothCompacted &&
      compactedCmp === 0 &&
      covered &&
      older.result === newer.result &&
      older.result.startsWith(INCOMPLETE_TOOL_PREVIEW_MARKER);
    const mergedResult = resultIncomplete
      ? keepAdvancedResultMarker
        ? advanced.result
        : keepSameEndpointResultMarker
          ? older.result
          : INCOMPLETE_TOOL_PREVIEW_MARKER
      : resultReplaced
        ? advanced.result
        : (advanced.result || behind.result);
    const mergedMembership = bothCompacted
      ? mergeCompactedIdMemberships([behMembership, advMembership])
      : advMembership;
    const advRank = TOOL_STATUS_RANK[advanced.status] ?? 0;
    const behRank = TOOL_STATUS_RANK[behind.status] ?? 0;
    const mergedStatus = advRank >= behRank ? advanced.status : behind.status;
    const mergedWhen =
      advanced.when > 0 && behind.when > 0
        ? Math.min(advanced.when, behind.when)
        : (advanced.when || behind.when);
    const mergedSourceSeq = advanced.sourceSeq ?? behind.sourceSeq;
    const settled =
      advanced.settled !== undefined ? advanced.settled : behind.settled;
    const recordingGap = advanced.recordingGap ?? behind.recordingGap;
    const toolId = advanced.toolId || behind.toolId || "";
    return {
      id: advanced.id || behind.id,
      name: mergedName,
      args: mergedArgs,
      result: mergedResult,
      status: mergedStatus,
      when: mergedWhen,
      ...(older.streamEventId !== undefined || newer.streamEventId !== undefined
        ? { streamEventId: older.streamEventId ?? newer.streamEventId }
        : {}),
      ...(mergedSourceSeq !== undefined ? { sourceSeq: mergedSourceSeq } : {}),
      ...(settled !== undefined ? { settled } : {}),
      ...(recordingGap !== undefined ? { recordingGap } : {}),
      ...(toolId ? { toolId } : {}),
      ...(advanced.compactedThrough
        ? { compactedThrough: advanced.compactedThrough }
        : {}),
      ...(mergedMembership.ids.length > 0
        ? { compactedIds: mergedMembership.ids }
        : {}),
      ...(mergedMembership.overflow ? { compactedIdsOverflow: true } : {}),
      argsCompacted,
      resultCompacted,
      ...(argsReplaced ? { argsReplaced: true } : {}),
      ...(resultReplaced ? { resultReplaced: true } : {}),
      ...(argsIncomplete ? { argsIncomplete: true } : {}),
      ...(resultIncomplete ? { resultIncomplete: true } : {}),
    };
  }
  const olderName = older.name || "";
  const newerName = newer.name || "";
  const mergedName =
    olderName && olderName !== "tool"
      ? olderName
      : (newerName || olderName || "tool");
  const olderArgs = older.args || "";
  const newerArgs = newer.args || "";
  const argsIncomplete = Boolean(older.argsIncomplete || newer.argsIncomplete);
  const argsReplaced = Boolean(
    argsIncomplete || older.argsReplaced || newer.argsReplaced,
  );
  const argsWinner =
    older.id === newer.id && isSourceNewer(older.sourceSeq, newer.sourceSeq)
      ? older
      : older.id === newer.id && isSourceNewer(newer.sourceSeq, older.sourceSeq)
        ? newer
        : newer.argsReplaced
          ? newer
          : older;
  const mergedArgs = argsIncomplete
    ? INCOMPLETE_TOOL_PREVIEW_MARKER
    : older.argsReplaced || newer.argsReplaced
      ? argsWinner.args
      : hasNonEmptyToolArgs(olderArgs)
        ? (older.id === newer.id &&
            isSourceNewer(newer.sourceSeq, older.sourceSeq) &&
            hasNonEmptyToolArgs(newerArgs)
            ? newerArgs
            : olderArgs)
        : hasNonEmptyToolArgs(newerArgs)
          ? newerArgs
          : (olderArgs || newerArgs);
  const olderRank = TOOL_STATUS_RANK[older.status] ?? 0;
  const newerRank = TOOL_STATUS_RANK[newer.status] ?? 0;
  const mergedStatus = newerRank >= olderRank ? newer.status : older.status;
  const resultIncomplete = Boolean(
    older.resultIncomplete || newer.resultIncomplete,
  );
  const resultReplaced = Boolean(
    resultIncomplete || older.resultReplaced || newer.resultReplaced,
  );
  const resultWinner =
    older.id === newer.id && isSourceNewer(older.sourceSeq, newer.sourceSeq)
      ? older
      : older.id === newer.id && isSourceNewer(newer.sourceSeq, older.sourceSeq)
        ? newer
        : newer.resultReplaced
          ? newer
          : older;
  const mergedResult = resultIncomplete
    ? INCOMPLETE_TOOL_PREVIEW_MARKER
    : older.resultReplaced || newer.resultReplaced
      ? resultWinner.result
      : older.id === newer.id && isSourceNewer(older.sourceSeq, newer.sourceSeq)
        ? (older.result || newer.result)
        : (newer.result || older.result);
  const mergedWhen =
    older.when > 0 && newer.when > 0
      ? Math.min(older.when, newer.when)
      : (older.when || newer.when);
  const mergedSourceSeq =
    older.id === newer.id && isSourceNewer(older.sourceSeq, newer.sourceSeq)
      ? older.sourceSeq
      : (newer.sourceSeq ?? older.sourceSeq);
  const settled =
    newer.settled !== undefined ? newer.settled : older.settled;
  const recordingGap = older.recordingGap ?? newer.recordingGap;
  const toolId = older.toolId || newer.toolId || "";
  const compactedThrough = olderCompacted ?? newerCompacted;
  return {
    id: older.id || newer.id,
    name: mergedName,
    args: mergedArgs,
    result: mergedResult,
    status: mergedStatus,
    when: mergedWhen,
    ...(older.streamEventId !== undefined || newer.streamEventId !== undefined
      ? { streamEventId: older.streamEventId ?? newer.streamEventId }
      : {}),
    ...(mergedSourceSeq !== undefined ? { sourceSeq: mergedSourceSeq } : {}),
    ...(settled !== undefined ? { settled } : {}),
    ...(recordingGap !== undefined ? { recordingGap } : {}),
    ...(toolId ? { toolId } : {}),
    ...(compactedThrough ? { compactedThrough } : {}),
    ...(argsReplaced ? { argsReplaced: true } : {}),
    ...(resultReplaced ? { resultReplaced: true } : {}),
    ...(argsIncomplete ? { argsIncomplete: true } : {}),
    ...(resultIncomplete ? { resultIncomplete: true } : {}),
  };
}

function mergeNonContinuationToolRows(
  older: NexusStreamRow,
  newer: NexusStreamRow,
): NexusStreamRow {
  const olderTool = older.tool!;
  const newerTool = newer.tool!;
  const olderName = olderTool.name || "";
  const newerName = newerTool.name || "";
  const mergedName =
    olderName && olderName !== "tool"
      ? olderName
      : (newerName || olderName || "tool");
  const olderArgs = olderTool.args || "";
  const newerArgs = newerTool.args || "";
  const mergedArgs = hasNonEmptyToolArgs(olderArgs)
    ? (older.id === newer.id &&
        isSourceNewer(newer.sourceSeq, older.sourceSeq) &&
        hasNonEmptyToolArgs(newerArgs)
        ? newerArgs
        : olderArgs)
    : hasNonEmptyToolArgs(newerArgs)
      ? newerArgs
      : (olderArgs || newerArgs);
  const olderRank = TOOL_STATUS_RANK[olderTool.status] ?? 0;
  const newerRank = TOOL_STATUS_RANK[newerTool.status] ?? 0;
  const mergedStatus = newerRank >= olderRank ? newerTool.status : olderTool.status;
  const olderResult = olderTool.result || "";
  const newerResult = newerTool.result || "";
  const mergedResult = newerResult || olderResult;
  const mergedWhen =
    older.when > 0 && newer.when > 0
      ? Math.min(older.when, newer.when)
      : (older.when || newer.when);
  const merged: NexusStreamRow = {
    ...older,
    ...(newer.settled !== undefined ? { settled: newer.settled } : {}),
    ...(older.recordingGap || newer.recordingGap
      ? { recordingGap: older.recordingGap ?? newer.recordingGap }
      : {}),
    id: older.id || newer.id,
    streamEventId: older.streamEventId ?? newer.streamEventId,
    sourceSeq: newer.sourceSeq ?? older.sourceSeq,
    when: mergedWhen,
    tool: {
      id: olderTool.id || newerTool.id,
      name: mergedName,
      status: mergedStatus,
      args: mergedArgs,
      result: mergedResult,
    },
  };
  delete merged.toolArgsMode;
  delete merged.toolResultMode;
  delete merged.originBase;
  delete merged.continuationRecords;
  delete merged.mergedContinuationIds;
  return merged;
}

function foldRecordsOntoOriginBase(
  originBase: NexusToolOriginBase,
  records: readonly NexusToolContinuationRecord[],
  updateCompactedThrough: boolean,
): NexusToolOriginBase {
  if (records.length === 0) {
    const argsInc = Boolean(originBase.argsIncomplete);
    const resInc = Boolean(originBase.resultIncomplete);
    if (!argsInc && !resInc) return originBase;
    return {
      ...originBase,
      args: ensureIncompletePreviewPrefix(originBase.args || "", argsInc),
      result: ensureIncompletePreviewPrefix(originBase.result || "", resInc),
    };
  }
  let name = originBase.name || "";
  let args = originBase.args || "";
  let result = originBase.result || "";
  let status = originBase.status;
  let when = originBase.when;
  let sourceSeq = originBase.sourceSeq;
  let settled = originBase.settled;
  let recordingGap = originBase.recordingGap;
  let toolId = originBase.toolId || "";
  let argsReplaced = Boolean(originBase.argsReplaced);
  let resultReplaced = Boolean(originBase.resultReplaced);
  let argsIncomplete = Boolean(originBase.argsIncomplete);
  let resultIncomplete = Boolean(originBase.resultIncomplete);
  let argsCompacted =
    originBase.argsCompacted !== undefined
      ? originBase.argsCompacted
      : Boolean(originBase.compactedThrough);
  let resultCompacted =
    originBase.resultCompacted !== undefined
      ? originBase.resultCompacted
      : Boolean(originBase.compactedThrough);
  for (const rec of records) {
    if (!name || name === "tool") {
      if (rec.name) name = rec.name;
    }
    if (rec.argsMode === "replace") {
      args = rec.args;
      argsReplaced = true;
      argsIncomplete = Boolean(rec.argsIncomplete);
      if (updateCompactedThrough) argsCompacted = true;
    } else if (rec.argsMode === "append") {
      args = appendToolArgsPreview(args, rec.args, argsIncomplete);
      if (rec.argsIncomplete) argsIncomplete = true;
      if (updateCompactedThrough) argsCompacted = true;
    } else {
      if (rec.argsIncomplete) {
        argsIncomplete = true;
        if (updateCompactedThrough) argsCompacted = true;
      }
      if (!argsReplaced && !argsIncomplete && !hasNonEmptyToolArgs(args)) {
        if (hasNonEmptyToolArgs(rec.args)) {
          args = rec.args;
          if (updateCompactedThrough) argsCompacted = true;
        } else if (!args && rec.args) {
          args = rec.args;
          if (updateCompactedThrough) argsCompacted = true;
        }
      }
    }
    if (rec.resultMode === "replace") {
      result = rec.result;
      resultReplaced = true;
      resultIncomplete = Boolean(rec.resultIncomplete);
      if (updateCompactedThrough) resultCompacted = true;
    } else if (rec.resultMode === "append") {
      result = appendToolResultPreview(result, rec.result, resultIncomplete);
      if (rec.resultIncomplete) resultIncomplete = true;
      if (updateCompactedThrough) resultCompacted = true;
    } else {
      if (rec.resultIncomplete) {
        resultIncomplete = true;
        if (updateCompactedThrough) resultCompacted = true;
      }
      if (!resultReplaced && !resultIncomplete && rec.result) {
        result = rec.result;
        if (updateCompactedThrough) resultCompacted = true;
      }
    }
    if ((TOOL_STATUS_RANK[rec.status] ?? 0) >= (TOOL_STATUS_RANK[status] ?? 0)) {
      status = rec.status;
    }
    when = when > 0 && rec.when > 0 ? Math.min(when, rec.when) : (when || rec.when);
    if (rec.sourceSeq !== undefined && rec.sourceSeq !== null) {
      sourceSeq = rec.sourceSeq;
    }
    if (rec.settled !== undefined) {
      settled = rec.settled;
    }
    if (recordingGap === undefined && rec.recordingGap !== undefined) {
      recordingGap = rec.recordingGap;
    }
    if (!toolId && rec.toolId) {
      toolId = rec.toolId;
    }
  }
  args = ensureIncompletePreviewPrefix(args, argsIncomplete);
  result = ensureIncompletePreviewPrefix(result, resultIncomplete);
  const streamEventId = originBase.streamEventId ?? records[0]?.streamEventId;
  const compactedThrough = updateCompactedThrough
    ? recordBound(records[records.length - 1])
    : originBase.compactedThrough;
  const membership = updateCompactedThrough
    ? mergeCompactedIdMemberships([
        originMembership(originBase),
        ...records.map(recordMembership),
      ])
    : originMembership(originBase);
  return {
    id: originBase.id,
    name: name || "tool",
    args,
    result,
    status,
    when,
    ...(streamEventId !== undefined ? { streamEventId } : {}),
    ...(sourceSeq !== undefined ? { sourceSeq } : {}),
    ...(settled !== undefined ? { settled } : {}),
    ...(recordingGap !== undefined ? { recordingGap } : {}),
    ...(toolId ? { toolId } : {}),
    ...(compactedThrough ? { compactedThrough } : {}),
    ...(membership.ids.length > 0 ? { compactedIds: membership.ids } : {}),
    ...(membership.overflow ? { compactedIdsOverflow: true } : {}),
    ...(compactedThrough ? { argsCompacted, resultCompacted } : {}),
    ...(argsReplaced ? { argsReplaced: true } : {}),
    ...(resultReplaced ? { resultReplaced: true } : {}),
    ...(argsIncomplete ? { argsIncomplete: true } : {}),
    ...(resultIncomplete ? { resultIncomplete: true } : {}),
  };
}

function foldContinuationRecords(
  records: readonly NexusToolContinuationRecord[],
  compactedOldest: boolean,
): NexusToolContinuationRecord {
  const earliest = records[0];
  const newest = records[records.length - 1];
  let name = "";
  let args = "";
  let argsMode: "none" | "append" | "replace" = "none";
  let result = "";
  let resultMode: "none" | "append" | "replace" = "none";
  let status = earliest.status;
  let when = 0;
  let sourceSeq: string | number | null | undefined = undefined;
  let streamEventId: string | number | null | undefined = undefined;
  let settled: boolean | undefined = undefined;
  let recordingGap: unknown = undefined;
  let toolId = "";
  let argsIncomplete = false;
  let resultIncomplete = false;
  for (const rec of records) {
    if (!name || name === "tool") {
      if (rec.name) name = rec.name;
    }
    if (rec.argsMode === "replace") {
      args = rec.args;
      argsMode = "replace";
      argsIncomplete = Boolean(rec.argsIncomplete);
    } else if (rec.argsMode === "append") {
      args = appendToolArgsPreview(
        argsMode === "none" ? "" : args,
        rec.args,
        argsIncomplete,
      );
      if (argsMode === "none") argsMode = "append";
      if (rec.argsIncomplete) argsIncomplete = true;
    } else if (
      argsMode === "none" &&
      !argsIncomplete &&
      !hasNonEmptyToolArgs(args)
    ) {
      if (hasNonEmptyToolArgs(rec.args)) {
        args = rec.args;
      } else if (!args && rec.args) {
        args = rec.args;
      }
    }
    if (rec.resultMode === "replace") {
      result = rec.result;
      resultMode = "replace";
      resultIncomplete = Boolean(rec.resultIncomplete);
    } else if (rec.resultMode === "append") {
      result = appendToolResultPreview(
        resultMode === "none" ? "" : result,
        rec.result,
        resultIncomplete,
      );
      if (resultMode === "none") resultMode = "append";
      if (rec.resultIncomplete) resultIncomplete = true;
    } else if (resultMode === "none" && !resultIncomplete && rec.result) {
      result = rec.result;
    }
    if ((TOOL_STATUS_RANK[rec.status] ?? 0) >= (TOOL_STATUS_RANK[status] ?? 0)) {
      status = rec.status;
    }
    when = when > 0 && rec.when > 0 ? Math.min(when, rec.when) : (when || rec.when);
    if (rec.sourceSeq !== undefined && rec.sourceSeq !== null) {
      sourceSeq = rec.sourceSeq;
    }
    if (streamEventId === undefined && rec.streamEventId !== undefined) {
      streamEventId = rec.streamEventId;
    }
    if (rec.settled !== undefined) {
      settled = rec.settled;
    }
    if (recordingGap === undefined && rec.recordingGap !== undefined) {
      recordingGap = rec.recordingGap;
    }
    if (!toolId && rec.toolId) {
      toolId = rec.toolId;
    }
  }
  args = ensureIncompletePreviewPrefix(args, argsIncomplete);
  result = ensureIncompletePreviewPrefix(result, resultIncomplete);
  const effectiveStreamEventId = streamEventId ?? newest.streamEventId;
  const effectiveSourceSeq = sourceSeq ?? newest.sourceSeq;
  const compactedFrom = compactedOldest
    ? (earliest.compactedFrom ?? recordBound(earliest))
    : undefined;
  const compactedMembership = compactedOldest
    ? mergeCompactedIdMemberships(records.map(recordMembership))
    : { ids: [], overflow: false };
  return {
    id: newest.id,
    args,
    argsMode,
    result,
    resultMode,
    status,
    name: name || (compactedOldest ? newest.name : "tool") || "",
    when,
    ...(effectiveStreamEventId !== undefined ? { streamEventId: effectiveStreamEventId } : {}),
    ...(effectiveSourceSeq !== undefined ? { sourceSeq: effectiveSourceSeq } : {}),
    ...(settled !== undefined ? { settled } : {}),
    ...(recordingGap !== undefined ? { recordingGap } : {}),
    ...(toolId ? { toolId } : {}),
    ...(compactedFrom ? { compactedFrom } : {}),
    ...(compactedOldest && compactedMembership.ids.length > 0
      ? { compactedIds: compactedMembership.ids }
      : {}),
    ...(compactedOldest && compactedMembership.overflow
      ? { compactedIdsOverflow: true }
      : {}),
    ...(argsIncomplete ? { argsIncomplete: true } : {}),
    ...(resultIncomplete ? { resultIncomplete: true } : {}),
  };
}

export function mergeToolOccurrenceRows(
  older: NexusStreamRow,
  newer: NexusStreamRow,
  maxRecords: number = MAX_MERGED_CONTINUATION_IDS,
): NexusStreamRow {
  if (
    !older.occurrenceId ||
    older.occurrenceId !== newer.occurrenceId ||
    !older.tool ||
    !newer.tool
  ) {
    return newer;
  }
  const recordLimit = Math.max(1, Math.floor(maxRecords));
  const olderOrigin = extractOriginBase(older);
  const newerOrigin = extractOriginBase(newer);
  const exactById = new Map<string, NexusToolContinuationRecord>();
  const compactedRaw: NexusToolContinuationRecord[] = [];
  for (const rec of extractContinuationRecords(older)) {
    if (rec.compactedFrom) {
      compactedRaw.push(rec);
    } else if (!exactById.has(rec.id)) {
      exactById.set(rec.id, rec);
    }
  }
  for (const rec of extractContinuationRecords(newer)) {
    if (rec.compactedFrom) {
      compactedRaw.push(rec);
    } else if (!exactById.has(rec.id)) {
      exactById.set(rec.id, rec);
    }
  }
  if (
    !older.originBase &&
    !newer.originBase &&
    exactById.size === 0 &&
    compactedRaw.length === 0
  ) {
    return mergeNonContinuationToolRows(older, newer);
  }
  const baseRow = !isContinuationToolRow(older)
    ? older
    : !isContinuationToolRow(newer)
      ? newer
      : isContinuationAfter(older, newer)
        ? newer
        : older;
  let originBase =
    olderOrigin && newerOrigin
      ? mergeOriginBases(olderOrigin, newerOrigin)
      : (olderOrigin ?? newerOrigin);
  const exactRecords = Array.from(exactById.values());
  let compactedRecords = mergeOverlappingCompactedRecords(
    compactedRaw,
    exactRecords,
  );
  if (originBase) {
    const resolved = resolveOriginWithCompactedRecords(
      originBase,
      compactedRecords,
      exactRecords,
    );
    originBase = resolved.originBase;
    compactedRecords = resolved.remainingCompacted;
  }
  const deduped = dedupeCompactedContinuationRecords(
    exactRecords,
    compactedRecords,
    originBase,
  );
  originBase = deduped.originBase;
  const sortedRecords = deduped.records;

  if (originBase) {
    let boundedRecords: NexusToolContinuationRecord[];
    if (sortedRecords.length > recordLimit) {
      const splitIdx = sortedRecords.length - recordLimit;
      const evicted = sortedRecords.slice(0, splitIdx);
      boundedRecords = sortedRecords.slice(splitIdx);
      originBase = foldRecordsOntoOriginBase(originBase, evicted, true);
    } else {
      boundedRecords = [...sortedRecords];
    }
    const mergedContIds = boundedRecords.map((rec) => rec.id);
    const folded = foldRecordsOntoOriginBase(originBase, boundedRecords, false);
    const merged: NexusStreamRow = {
      ...baseRow,
      ...(folded.settled !== undefined ? { settled: folded.settled } : {}),
      ...(folded.recordingGap !== undefined ? { recordingGap: folded.recordingGap } : {}),
      id: originBase.id || baseRow.id,
      streamEventId: folded.streamEventId,
      sourceSeq: folded.sourceSeq,
      when: folded.when,
      tool: {
        id: folded.toolId || older.tool.id || newer.tool.id,
        name: folded.name || "tool",
        status: folded.status,
        args: folded.args,
        result: folded.result,
      },
      originBase,
      continuationRecords: boundedRecords,
      mergedContinuationIds: mergedContIds,
    };
    if (folded.argsIncomplete || folded.resultIncomplete) {
      merged.previewIncomplete = true;
    } else {
      delete merged.previewIncomplete;
    }
    delete merged.toolArgsMode;
    delete merged.toolResultMode;
    return merged;
  }

  let boundedRecords: NexusToolContinuationRecord[];
  if (sortedRecords.length > recordLimit) {
    const splitIdx = sortedRecords.length - recordLimit;
    const compacted = foldContinuationRecords(
      sortedRecords.slice(0, splitIdx + 1),
      true,
    );
    boundedRecords = [compacted, ...sortedRecords.slice(splitIdx + 1)];
  } else {
    boundedRecords = [...sortedRecords];
  }
  const mergedContIds = boundedRecords.map((rec) => rec.id);
  const folded = foldContinuationRecords(boundedRecords, false);
  const merged: NexusStreamRow = {
    ...baseRow,
    ...(folded.settled !== undefined ? { settled: folded.settled } : {}),
    ...(folded.recordingGap !== undefined ? { recordingGap: folded.recordingGap } : {}),
    id: folded.id,
    streamEventId: folded.streamEventId,
    sourceSeq: folded.sourceSeq,
    when: folded.when,
    tool: {
      id: folded.toolId || older.tool.id || newer.tool.id,
      name: folded.name || "tool",
      status: folded.status,
      args: folded.args,
      result: folded.result,
    },
    toolArgsMode: folded.argsMode,
    toolResultMode: folded.resultMode,
    continuationRecords: boundedRecords,
    mergedContinuationIds: mergedContIds,
  };
  if (folded.argsIncomplete || folded.resultIncomplete) {
    merged.previewIncomplete = true;
  } else {
    delete merged.previewIncomplete;
  }
  delete merged.originBase;
  return merged;
}

function fallbackRow(id: string): NexusStreamRow {
  return {
    id,
    messageId: id.startsWith("tool:") ? null : id,
    role: id.startsWith("tool:") ? "tool" : "agent",
    // Synthetic row: the true fact time is unknown. NEVER stamp ingest time
    // (Date.now()) — replayed history would all render as "0s ago". 0 means
    // "unknown"; consumers must not present it as a real timestamp.
    when: 0,
    text: "",
    tool: id.startsWith("tool:")
      ? {
          id: id.slice(5),
          name: "tool",
          status: "running",
          args: "",
          result: "",
        }
      : null,
  };
}
