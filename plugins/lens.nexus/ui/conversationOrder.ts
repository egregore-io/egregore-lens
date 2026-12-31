import {
  recordChatOrderAuditEvent,
  type ChatOrderAuditConfirmedBy,
  type ChatOrderAuditReason,
  type ChatOrderAuditRecord,
} from "@/lib/chatOrderAudit";
import type {
  NexusConversationRow,
  NexusRowOrder,
  NexusRowPactOrder,
  NexusRowProxyOrder,
  NexusRowTranscriptOrder,
} from "./chatContract";
import {
  comparePactOrder,
  extractNormalizedOrderKey,
  hasPactOrder,
  nexusConfirmationTier,
  pactOrderFromStreamRow,
  pactOrderOf,
} from "./deliveryStatus";
import {
  operatorInput,
  type NexusDeliveryStatusEvent,
  type NexusStreamRow,
} from "./sessionStreamStore";

export type ConversationOrderKey = Readonly<{
  /** 0 = legacy recorded row (no step number), 1 = Nexus core step row, 2 = local/unconfirmed/error tail row. */
  band: 0 | 1 | 2;
  step: number;
  liveSeq: number;
  bridgeSeq: number;
  pieceSeq: number;
  stepId: string;
  index: number;
}>;

const UNCONFIRMED_OUTGOING_STATUSES = new Set([
  "sending",
  "sent",
  "unconfirmed",
  "failed",
  "waiting",
  "not_delivered",
]);

function validPositiveNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

function validNonNegNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Normalized `(session_id, helper_id)` partition key: main stream is `""`. */
export function helperPartitionOf(
  row: Pick<NexusConversationRow, "bridgeHelperId" | "helperId">,
): string {
  const raw = row.bridgeHelperId ?? row.helperId;
  return typeof raw === "string" ? raw.trim() : "";
}

/** Authoritative Nexus core step coordinates carried by a row, or `null` when unnumbered. */
export function conversationRowStepOf(
  row: Pick<NexusConversationRow, "order" | "stepNumber" | "stepId" | "bridgeStepId">,
): { step: number; stepId: string; liveSeq: number; bridgeSeq: number } | null {
  const stepFromOrder = row.order?.kind === "step" && Number.isFinite(row.order.step)
    ? row.order.step
    : null;
  const stepFromField = typeof row.stepNumber === "number" && Number.isFinite(row.stepNumber)
    ? row.stepNumber
    : null;
  const step = stepFromOrder ?? stepFromField;
  if (step === null) return null;
  const rawStepId = row.stepId ?? row.bridgeStepId;
  return {
    step,
    stepId: typeof rawStepId === "string" ? rawStepId.trim() : "",
    liveSeq: row.order?.kind === "step" ? (row.order.liveSeq ?? 0) : 0,
    bridgeSeq: row.order?.kind === "step" ? (row.order.bridgeSeq ?? 0) : 0,
  };
}

/**
 * True only for recorded legacy history rows (no step number) that belong strictly before
 * numbered live rows (`>= 1_000_000_000`). Newly typed unconfirmed messages, local notes,
 * local errors, and unrecorded live rows return `false` so they stay in tail band `2`.
 */
export function isLegacyRecordedRow(row: NexusConversationRow): boolean {
  if (row.systemLine === true || row.channel === "command") {
    return false;
  }
  if (row.turnFailed === true || row.isApiErrorMessage === true) {
    return false;
  }
  const hasDurableRecord = Boolean(
    row.evidence || row.pactOrder || row.order?.kind === "pact",
  );
  // A row already durably recorded in PACT must stay in band 0 even if it still
  // carries a stale outgoingStatus from before confirmation.
  if (hasDurableRecord) {
    return true;
  }
  if (row.outgoingStatus && UNCONFIRMED_OUTGOING_STATUSES.has(row.outgoingStatus)) {
    return false;
  }
  return Boolean(
    row.rowSource === "pact" ||
      row.rowSource === "cache",
  );
}

/**
 * Assign ONE total-order key to any row within its `helperId` partition:
 *   - band 0: legacy recorded rows (`stepNumber: null` with durable history), preserving read order.
 *   - band 1: numbered Nexus core step rows, sorted by `(step, stepId, liveSeq, bridgeSeq, index)`.
 *   - band 2: unconfirmed newly typed messages, local notes, local errors, and unrecorded live rows.
 */
export function conversationOrderKey(
  row: NexusConversationRow,
  index: number,
): ConversationOrderKey {
  const stepInfo = conversationRowStepOf(row);
  if (stepInfo !== null) {
    const pieceSeq =
      typeof row.bridgePieceSeq === "number" && Number.isFinite(row.bridgePieceSeq)
        ? row.bridgePieceSeq
        : Number.MAX_SAFE_INTEGER;
    return {
      band: 1,
      step: stepInfo.step,
      liveSeq: stepInfo.liveSeq,
      bridgeSeq: stepInfo.bridgeSeq,
      pieceSeq,
      stepId: stepInfo.stepId,
      index,
    };
  }
  return {
    band: isLegacyRecordedRow(row) ? 0 : 2,
    step: 0,
    liveSeq: 0,
    bridgeSeq: 0,
    pieceSeq: 0,
    stepId: "",
    index,
  };
}

/** Strict, cycle-free total comparator over single `ConversationOrderKey` values. */
export function compareConversationOrderKeys(
  a: ConversationOrderKey,
  b: ConversationOrderKey,
): number {
  if (a.band !== b.band) return a.band - b.band;
  if (a.band === 1) {
    const aMissingStepId = a.stepId === "" ? 1 : 0;
    const bMissingStepId = b.stepId === "" ? 1 : 0;
    return (
      a.step - b.step ||
      a.liveSeq - b.liveSeq ||
      a.bridgeSeq - b.bridgeSeq ||
      a.pieceSeq - b.pieceSeq ||
      aMissingStepId - bMissingStepId ||
      compareStrings(a.stepId, b.stepId) ||
      a.index - b.index
    );
  }
  return a.index - b.index;
}

/** Extract primary `proxy` or `transcript` position key from `row.order` when present. */
export function primaryPositionOf(
  row: Pick<NexusConversationRow, "order">,
): (NexusRowProxyOrder | NexusRowTranscriptOrder) | null {
  if (row.order?.kind !== "proxy" && row.order?.kind !== "transcript") return null;
  const index = validNonNegNumber(row.order.index);
  const tsMs = validPositiveNumber(row.order.tsMs);
  if (index === null && tsMs === null) return null;
  return {
    kind: row.order.kind,
    ...(index !== null ? { index } : {}),
    ...(tsMs !== null ? { tsMs } : {}),
  };
}

/** Resolve the single unified order descriptor for any row: step -> proxy -> transcript -> pact -> arrival. */
export function rowOrderOf(row: NexusConversationRow): NexusRowOrder {
  const stepInfo = conversationRowStepOf(row);
  if (stepInfo !== null) {
    return {
      kind: "step",
      step: stepInfo.step,
      ...(stepInfo.liveSeq ? { liveSeq: stepInfo.liveSeq } : {}),
      ...(stepInfo.bridgeSeq ? { bridgeSeq: stepInfo.bridgeSeq } : {}),
    };
  }
  if (row.order?.kind === "proxy" || row.order?.kind === "transcript") return row.order;
  const pact = pactOrderOf(row);
  if (pact) return pact;
  if (row.order?.kind === "arrival") return row.order;
  return {
    kind: "arrival",
    tsMs: validPositiveNumber(row.when) ?? 0,
  };
}

function rowMarkersOf(row: NexusConversationRow): string[] {
  const out: string[] = [];
  const add = (value: string | null | undefined) => {
    const trimmed = typeof value === "string" ? value.trim() : "";
    if (trimmed && !out.includes(trimmed)) out.push(trimmed);
  };
  add(row.clientMessageId);
  add(row.messageId);
  add(row.tool?.id);
  add(row.occurrenceId);
  add(row.key);
  return out;
}

function effectiveTimestampOf(row: NexusConversationRow): number | null {
  const ord = row.order;
  if (ord?.kind === "proxy" || ord?.kind === "transcript") {
    const ts = validPositiveNumber(ord.tsMs);
    if (ts !== null) return ts;
  } else if (ord?.kind === "arrival") {
    const ts = validPositiveNumber(ord.tsMs);
    if (ts !== null) return ts;
  }
  return validPositiveNumber(row.when);
}

function effectivePrimaryPositionOf(
  row: NexusConversationRow,
  ignoreResetTranscript: boolean,
): NexusRowProxyOrder | NexusRowTranscriptOrder | null {
  const pos = primaryPositionOf(row);
  if (!pos) return null;
  if (ignoreResetTranscript && pos.kind === "transcript") return null;
  return pos;
}

function hasResetTranscriptIndices(rows: readonly NexusConversationRow[]): boolean {
  const transcriptRows: Array<{
    index: number;
    tsMs: number | null;
    pact: NexusRowPactOrder | null;
  }> = [];
  for (const row of rows) {
    const pos = primaryPositionOf(row);
    if (pos?.kind !== "transcript") continue;
    const index = validNonNegNumber(pos.index);
    if (index === null) continue;
    transcriptRows.push({
      index,
      tsMs: validPositiveNumber(pos.tsMs) ?? validPositiveNumber(row.when),
      pact: pactOrderOf(row),
    });
  }
  if (transcriptRows.length < 2) return false;
  for (let i = 0; i < transcriptRows.length; i += 1) {
    const a = transcriptRows[i]!;
    for (let j = i + 1; j < transcriptRows.length; j += 1) {
      const b = transcriptRows[j]!;
      if (a.pact && b.pact && a.pact.fileIdentity === b.pact.fileIdentity) {
        const pactCmp = comparePactOrder(a.pact, b.pact);
        if (pactCmp < 0 && a.index >= b.index) return true;
        if (pactCmp > 0 && a.index <= b.index) return true;
      }
      if (a.tsMs !== null && b.tsMs !== null && a.tsMs !== b.tsMs) {
        if (a.tsMs < b.tsMs && a.index >= b.index) return true;
        if (a.tsMs > b.tsMs && a.index <= b.index) return true;
      }
    }
  }
  return false;
}

function comparePrimaryEntries(
  a: { row: NexusConversationRow; pos: NexusRowProxyOrder | NexusRowTranscriptOrder; originalIndex: number },
  b: { row: NexusConversationRow; pos: NexusRowProxyOrder | NexusRowTranscriptOrder; originalIndex: number },
): number {
  if (a.pos.kind === b.pos.kind) {
    const ai = validNonNegNumber(a.pos.index);
    const bi = validNonNegNumber(b.pos.index);
    if (ai !== null && bi !== null && ai !== bi) return ai - bi;
  }
  const at = validPositiveNumber(a.pos.tsMs) ?? validPositiveNumber(a.row.when) ?? Number.POSITIVE_INFINITY;
  const bt = validPositiveNumber(b.pos.tsMs) ?? validPositiveNumber(b.row.when) ?? Number.POSITIVE_INFINITY;
  if (at !== bt) return at - bt;
  return a.originalIndex - b.originalIndex;
}

function findPrimaryPositionSlot(
  rows: readonly NexusConversationRow[],
  row: NexusConversationRow,
  pos: NexusRowProxyOrder | NexusRowTranscriptOrder,
  ignoreResetTranscript: boolean,
  baseOriginalIndices?: readonly number[],
  rowOriginalIndex?: number,
): number {
  const myTs = effectiveTimestampOf(row);
  const myPact = pactOrderOf(row);
  if (rows.length === 0) return 0;

  let minSlot = 0;
  let indexMatch: number | null = null;
  let pactMatch: number | null = null;
  let liveReplyMatch: number | null = null;
  let tsMatch: number | null = null;
  const advanceMinSlot = (nextMin: number) => {
    if (nextMin > minSlot) {
      minSlot = nextMin;
      if (pactMatch !== null && pactMatch < minSlot) pactMatch = null;
      if (liveReplyMatch !== null && liveReplyMatch < minSlot) liveReplyMatch = null;
      if (tsMatch !== null && tsMatch < minSlot) tsMatch = null;
    }
  };
  const isHumanPrompt = Boolean(row.mine) || row.authorKind === "human";
  for (let i = 0; i < rows.length; i += 1) {
    const candidate = rows[i]!;
    const candPos = effectivePrimaryPositionOf(candidate, ignoreResetTranscript);
    if (candPos !== null) {
      const cmp = comparePrimaryEntries(
        { row: candidate, pos: candPos, originalIndex: 0 },
        { row, pos, originalIndex: 1 },
      );
      if (cmp > 0) {
        indexMatch = i;
        break;
      }
      advanceMinSlot(i + 1);
      continue;
    }
    const candPact = pactOrderOf(candidate);
    const candOrigIdx = baseOriginalIndices?.[i];
    const candWasEarlierUnsettledAgentRow =
      isHumanPrompt &&
      candPact === null &&
      !candidate.mine &&
      candidate.authorKind !== "human" &&
      candOrigIdx !== undefined &&
      rowOriginalIndex !== undefined &&
      candOrigIdx >= 0 &&
      candOrigIdx < rowOriginalIndex;
    if (candWasEarlierUnsettledAgentRow) {
      const candTs = effectiveTimestampOf(candidate);
      if (myTs !== null && candTs !== null && candTs <= myTs) {
        advanceMinSlot(i + 1);
        continue;
      }
    }
    if (myPact !== null) {
      if (candPact && candPact.fileIdentity === myPact.fileIdentity) {
        const pactCmp = comparePactOrder(candPact, myPact);
        if (pactCmp < 0) {
          advanceMinSlot(i + 1);
          continue;
        }
        if (pactCmp > 0 && pactMatch === null) {
          pactMatch = i;
        }
      } else if (
        candPact === null &&
        liveReplyMatch === null &&
        !candidate.mine &&
        candidate.authorKind !== "human"
      ) {
        const candTs = effectiveTimestampOf(candidate);
        if (candTs === null || myTs === null || candTs >= myTs) {
          liveReplyMatch = i;
        }
      }
    }
    if (myTs !== null && tsMatch === null) {
      const candTs = effectiveTimestampOf(candidate);
      if (candTs !== null && candTs > myTs) {
        tsMatch = i;
      }
    }
  }
  const chosen = indexMatch ?? pactMatch ?? liveReplyMatch ?? tsMatch ?? rows.length;
  return Math.max(minSlot, chosen);
}

function isCeilingBeforePactRow(
  ceiling: { rootId: string | null; revision: number | null } | undefined,
  candidate: NexusConversationRow,
): boolean {
  if (!ceiling) return false;
  const pact = pactOrderOf(candidate);
  if (!pact) return false;
  return (
    ceiling.rootId === null ||
    (ceiling.rootId === pact.fileIdentity &&
      ceiling.revision !== null &&
      pact.revision > ceiling.revision)
  );
}

function isQueueEarlierThan(
  arrival: Extract<NexusRowOrder, { kind: "arrival" }>,
  candidate: NexusConversationRow,
): boolean {
  const myCreatedAt = validPositiveNumber(arrival.queueCreatedAt);
  const mySeq = validPositiveNumber(arrival.queueSequence);
  if (myCreatedAt === null && mySeq === null) return false;
  const candArrival = candidate.order?.kind === "arrival" ? candidate.order : null;
  const candCreatedAt = candArrival ? validPositiveNumber(candArrival.queueCreatedAt) : null;
  const candSeq = candArrival ? validPositiveNumber(candArrival.queueSequence) : null;
  if (candCreatedAt !== null && myCreatedAt !== null && myCreatedAt < candCreatedAt) return true;
  if (candSeq !== null && mySeq !== null && mySeq < candSeq) return true;
  const candTs = effectiveTimestampOf(candidate);
  const myTs = validPositiveNumber(arrival.tsMs);
  if (
    myCreatedAt !== null &&
    candTs !== null &&
    myCreatedAt < candTs &&
    !(myTs !== null && myTs > candTs)
  ) {
    return true;
  }
  return false;
}

function isLaterThan(candidate: NexusConversationRow, ts: number | null): boolean {
  const candTs = effectiveTimestampOf(candidate);
  return ts !== null && candTs !== null && candTs > ts;
}

// A pending recording changes the badge, not the time of the send. When
// earlier anchors have scrolled out, still place it before newer steps.
function hasOutgoingPlacement(row: NexusConversationRow): boolean {
  return row.outgoingStatus === "in_context" || row.outgoingStatus === "delivered" ||
    (row.mine && row.outgoingStatus === "sent" && row.order?.kind === "arrival" &&
      row.order.placeByOrder === true && validPositiveNumber(row.order.tsMs) !== null);
}

function isPositionedUnnumberedRow(row: NexusConversationRow): boolean {
  if (
    row.systemLine === true ||
    row.channel === "command" ||
    row.turnFailed === true ||
    row.isApiErrorMessage === true
  ) {
    return false;
  }
  if (primaryPositionOf(row) !== null) return true;
  if (hasOutgoingPlacement(row)) return true;
  if (row.outgoingStatus && UNCONFIRMED_OUTGOING_STATUSES.has(row.outgoingStatus)) {
    return false;
  }
  return row.order?.kind === "arrival" && row.order.placeByOrder === true;
}

function findArrivalSlot(
  base: readonly NexusConversationRow[],
  arrival: Extract<NexusRowOrder, { kind: "arrival" }>,
  placedMovingKeys: ReadonlySet<string>,
  strictTimestampFallback = false,
): number {
  let position: number | null = null;

  if (arrival.beforePact) {
    const idx = base.findIndex((cand) => isCeilingBeforePactRow(arrival.beforePact, cand));
    if (idx >= 0) position = idx;
  }

  if (position === null && (arrival.queueCreatedAt || arrival.queueSequence)) {
    const idx = base.findIndex((cand) => isQueueEarlierThan(arrival, cand));
    if (idx >= 0) position = idx;
  }

  if (position === null && arrival.beforeAnchor) {
    const idx = base.findIndex(
      (cand) =>
        cand.key === arrival.beforeAnchor ||
        rowMarkersOf(cand).includes(arrival.beforeAnchor!),
    );
    if (idx >= 0) position = idx;
  }

  const myTs = validPositiveNumber(arrival.tsMs);
  let minPosition = 0;
  let hasAfterAnchorFloor = false;
  if (position === null && arrival.afterAnchors && arrival.afterAnchors.length > 0) {
    let anchorIdx = -1;
    for (let i = base.length - 1; i >= 0; i -= 1) {
      const markers = rowMarkersOf(base[i]!);
      if (markers.some((m) => arrival.afterAnchors!.includes(m))) {
        anchorIdx = i;
        break;
      }
    }
    if (anchorIdx >= 0) {
      minPosition = anchorIdx + 1;
      hasAfterAnchorFloor = true;
    } else if (strictTimestampFallback && myTs !== null) {
      // Always allow the first-later scan even when the final entry is untimed or older.
    } else {
      const lastBaseTs = base.length > 0 ? effectiveTimestampOf(base[base.length - 1]!) : null;
      const isEvictedOlderRow =
        myTs !== null && lastBaseTs !== null && myTs + 60_000 < lastBaseTs;
      if (!isEvictedOlderRow) {
        position = base.length;
      }
    }
  }

  if (position === null && myTs !== null && base.length > 0) {
    let firstLater = -1;
    for (let i = minPosition; i < base.length; i += 1) {
      const candTs = effectiveTimestampOf(base[i]!);
      if (candTs !== null && candTs > myTs) {
        firstLater = i;
        break;
      }
    }
    position = firstLater >= 0 ? firstLater : base.length;
  }

  if (position === null) {
    position = hasAfterAnchorFloor ? minPosition : arrival.emptyLaneAtSend ? 0 : base.length;
  }

  while (
    position < base.length &&
    placedMovingKeys.has(base[position]!.key) &&
    !isLaterThan(base[position]!, myTs) &&
    (!arrival.beforeAnchor ||
      (base[position]!.key !== arrival.beforeAnchor &&
        !rowMarkersOf(base[position]!).includes(arrival.beforeAnchor)))
  ) {
    position += 1;
  }
  return position;
}

function keepLiveReplyTogether<T extends NexusConversationRow>(rows: T[]): T[] {
  for (let i = 2; i < rows.length; i++) {
    const prompt = rows[i - 1]!;
    if (!prompt.mine || prompt.gapBefore || prompt.tool || prompt.channel) continue;
    const first = rows[i - 2]!;
    const next = rows[i]!;
    if (
      !first.messageId ||
      !next.messageId ||
      next.gapBefore ||
      first.projection !== "live-aggregate" ||
      next.projection !== "live-aggregate" ||
      first.mine ||
      next.mine ||
      first.channel ||
      next.channel ||
      first.tool ||
      next.tool ||
      first.author !== next.author ||
      first.sessionId !== next.sessionId ||
      first.sessionId !== prompt.sessionId ||
      first.nativeTurnId !== next.nativeTurnId ||
      !(first.when > 0) ||
      first.when !== next.when ||
      hasPactOrder(first) ||
      hasPactOrder(next)
    ) {
      continue;
    }
    const match = /^(.*)#([1-9]\d*)$/.exec(next.messageId);
    if (!match) continue;
    const index = Number(match[2]);
    if (first.messageId !== (index === 1 ? match[1] : match[1] + "#" + (index - 1))) continue;
    rows[i - 1] = next;
    rows[i] = prompt;
  }
  return rows;
}

/** Ordering for pre-step-number legacy streams (zero rows carry a Nexus core step number). */
function orderLegacyRows<T extends NexusConversationRow>(rows: readonly T[]): T[] {
  const ignoreResetTranscript = hasResetTranscriptIndices(rows);

  const slotsByFile = new Map<string, number[]>();
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]!;
    if (effectivePrimaryPositionOf(row, ignoreResetTranscript) !== null) continue;
    const coord = pactOrderOf(row);
    if (!coord) continue;
    let slots = slotsByFile.get(coord.fileIdentity);
    if (!slots) {
      slots = [];
      slotsByFile.set(coord.fileIdentity, slots);
    }
    slots.push(i);
  }

  const result = [...rows];
  for (const slots of slotsByFile.values()) {
    if (slots.length <= 1) continue;
    let alreadySorted = true;
    for (let k = 1; k < slots.length; k += 1) {
      const prev = pactOrderOf(result[slots[k - 1]!]!)!;
      const cur = pactOrderOf(result[slots[k]!]!)!;
      if (comparePactOrder(prev, cur) > 0) {
        alreadySorted = false;
        break;
      }
    }
    if (alreadySorted) continue;
    const sorted = slots
      .map((slot, idx) => ({ row: result[slot]!, coord: pactOrderOf(result[slot]!)!, idx }))
      .sort((a, b) => comparePactOrder(a.coord, b.coord) || a.idx - b.idx)
      .map((item) => item.row);
    for (let k = 0; k < slots.length; k += 1) {
      result[slots[k]!] = sorted[k]!;
    }
  }

  const primaryRows: Array<{
    row: T;
    pos: NexusRowProxyOrder | NexusRowTranscriptOrder;
    originalIndex: number;
  }> = [];
  const placedArrival: Array<{
    row: T;
    arrival: Extract<NexusRowOrder, { kind: "arrival" }>;
    originalIndex: number;
  }> = [];
  const demotedTranscriptArrival: Array<{
    row: T;
    arrival: Extract<NexusRowOrder, { kind: "arrival" }>;
    tsSortKey: number;
    originalIndex: number;
  }> = [];

  for (let i = 0; i < result.length; i += 1) {
    const row = result[i]!;
    const pos = effectivePrimaryPositionOf(row, ignoreResetTranscript);
    if (pos) {
      primaryRows.push({ row, pos, originalIndex: i });
      continue;
    }
    if (ignoreResetTranscript && !hasPactOrder(row) && row.order?.kind === "transcript") {
      const ts = validPositiveNumber(row.order.tsMs) ?? validPositiveNumber(row.when);
      demotedTranscriptArrival.push({
        row,
        arrival: { kind: "arrival", tsMs: ts ?? 0, placeByOrder: true },
        tsSortKey: ts ?? Number.POSITIVE_INFINITY,
        originalIndex: i,
      });
      continue;
    }
    if (!hasPactOrder(row) && row.order?.kind === "arrival" && row.order.placeByOrder) {
      placedArrival.push({ row, arrival: row.order, originalIndex: i });
    }
  }

  if (demotedTranscriptArrival.length > 0) {
    demotedTranscriptArrival.sort(
      (a, b) => a.tsSortKey - b.tsSortKey || a.originalIndex - b.originalIndex,
    );
    for (const entry of demotedTranscriptArrival) {
      placedArrival.push({
        row: entry.row,
        arrival: entry.arrival,
        originalIndex: entry.originalIndex,
      });
    }
  }

  if (primaryRows.length === 0 && placedArrival.length === 0) {
    return keepLiveReplyTogether(result);
  }

  const movingRows = new Set<T>([
    ...primaryRows.map((entry) => entry.row),
    ...placedArrival.map((entry) => entry.row),
  ]);
  const base: T[] = [];
  const baseOriginalIndices: number[] = [];
  for (let i = 0; i < result.length; i += 1) {
    const row = result[i]!;
    if (!movingRows.has(row)) {
      base.push(row);
      baseOriginalIndices.push(i);
    }
  }
  const placedMovingKeys = new Set<string>();

  const orderedPrimary = [...primaryRows].sort(comparePrimaryEntries);
  for (const entry of orderedPrimary) {
    let insertAt = findPrimaryPositionSlot(
      base,
      entry.row,
      entry.pos,
      ignoreResetTranscript,
      baseOriginalIndices,
      entry.originalIndex,
    );
    while (insertAt < base.length && placedMovingKeys.has(base[insertAt]!.key)) {
      const existingPos = effectivePrimaryPositionOf(base[insertAt]!, ignoreResetTranscript);
      if (
        existingPos &&
        comparePrimaryEntries(
          { row: base[insertAt]!, pos: existingPos, originalIndex: -1 },
          entry,
        ) > 0
      ) {
        break;
      }
      insertAt += 1;
    }
    base.splice(insertAt, 0, entry.row);
    baseOriginalIndices.splice(insertAt, 0, entry.originalIndex);
    placedMovingKeys.add(entry.row.key);
  }

  const orderedArrival = [...placedArrival].sort((a, b) => {
    const at = validPositiveNumber(a.arrival.tsMs);
    const bt = validPositiveNumber(b.arrival.tsMs);
    if (
      !a.arrival.afterAnchors?.length &&
      !b.arrival.afterAnchors?.length &&
      !a.arrival.beforeAnchor &&
      !b.arrival.beforeAnchor &&
      at !== null &&
      bt !== null &&
      at !== bt
    ) {
      return at - bt;
    }
    return a.originalIndex - b.originalIndex;
  });
  for (const entry of orderedArrival) {
    const insertAt = findArrivalSlot(base, entry.arrival, placedMovingKeys, hasOutgoingPlacement(entry.row));
    base.splice(insertAt, 0, entry.row);
    placedMovingKeys.add(entry.row.key);
  }

  return keepLiveReplyTogether(base);
}

/**
 * Single conversation-row ordering function shared by both the default stream path
 * and the bridge path across every Lens surface.
 *
 * 1. Partition by `(session_id, helper_id)` first so helper streams starting at
 *    `LIVE_STEP_NUMBER_BASE` never collide with main-stream step numbers.
 * 2. When a partition carries any Nexus core step number (including mixed legacy +
 *    numbered chats), assign every row ONE total-order key:
 *      - band 0: legacy recorded rows (`stepNumber: null` with durable history), preserving read order.
 *      - band 1: numbered rows sorted by `(step, stepId, liveSeq, bridgeSeq, index)`.
 *      - band 2: unconfirmed newly typed messages, local notes, local errors, and unrecorded live rows.
 * 3. For partitions with zero step numbers (pure legacy recordings), order through
 *    `orderLegacyRows` (`proxy` -> `transcript` -> `pact` -> `arrival`).
 */
export function orderConversationRows<T extends NexusConversationRow>(
  rows: readonly T[],
): T[] {
  if (rows.length <= 1) return [...rows];

  const buckets = new Map<string, number[]>();
  for (let i = 0; i < rows.length; i += 1) {
    const partition = helperPartitionOf(rows[i]!);
    let slots = buckets.get(partition);
    if (!slots) {
      slots = [];
      buckets.set(partition, slots);
    }
    slots.push(i);
  }

  const out = [...rows];
  for (const slots of buckets.values()) {
    if (slots.length <= 1) continue;
    const partRows = slots.map((slot) => rows[slot]!);
    const hasAnyStep = partRows.some((row) => conversationRowStepOf(row) !== null);
    let ordered: T[];
    if (!hasAnyStep) {
      ordered = orderLegacyRows(partRows);
    } else {
      const band0: T[] = [];
      const band1: Array<{ row: T; key: ConversationOrderKey }> = [];
      const placedBand2: Array<{ row: T; originalIndex: number }> = [];
      const tailBand2: T[] = [];
      const origIdxByRow = new Map<T, number>();
      for (let i = 0; i < partRows.length; i += 1) {
        const row = partRows[i]!;
        origIdxByRow.set(row, i);
        const key = conversationOrderKey(row, i);
        if (key.band === 0) band0.push(row);
        else if (key.band === 1) band1.push({ row, key });
        else if (isPositionedUnnumberedRow(row)) placedBand2.push({ row, originalIndex: i });
        else tailBand2.push(row);
      }
      const orderedBand0 = band0.length > 1 ? orderLegacyRows(band0) : band0;
      // Detect a genuine cross-epoch step counter reset across a daemon restart
      // (an earlier row carried a monotonic >= 1_000_000_000 step while a later row
      // >5s afterwards reset to a small < 1_000_000_000 step). Same-epoch rows
      // strictly preserve step order regardless of clock skew or synthetic timestamps.
      const band1StepsReset = (() => {
        if (band1.length < 2) return false;
        const timed = band1
          .map((entry) => ({ ts: validPositiveNumber(entry.row.when) ?? 0, step: entry.key.step }))
          .filter((entry) => entry.ts > 0)
          .sort((a, b) => a.ts - b.ts);
        if (timed.length < 2) return false;
        let left = 0;
        let sawHighEpochStep = false;
        for (let right = 0; right < timed.length; right += 1) {
          const cur = timed[right]!;
          while (left < right && timed[left]!.ts + 5_000 < cur.ts) {
            if (timed[left]!.step >= 1_000_000_000) sawHighEpochStep = true;
            left += 1;
          }
          if (sawHighEpochStep && cur.step < 1_000_000_000) {
            return true;
          }
        }
        return false;
      })();
      const orderedBand1 =
        band1.length > 1
          ? band1
              .sort((a, b) => {
                if (band1StepsReset) {
                  const aTs = validPositiveNumber(a.row.when) ?? 0;
                  const bTs = validPositiveNumber(b.row.when) ?? 0;
                  if (aTs > 0 && bTs > 0 && aTs !== bTs) return aTs - bTs;
                }
                return compareConversationOrderKeys(a.key, b.key);
              })
              .map((entry) => entry.row)
          : band1.map((entry) => entry.row);
      const base: T[] = [...orderedBand0, ...orderedBand1];
      if (placedBand2.length > 0) {
        const ignoreResetTranscript = hasResetTranscriptIndices(partRows);
        const primaryEntries: Array<{
          row: T;
          pos: NexusRowProxyOrder | NexusRowTranscriptOrder;
          originalIndex: number;
        }> = [];
        const arrivalEntries: Array<{
          row: T;
          arrival: Extract<NexusRowOrder, { kind: "arrival" }>;
          originalIndex: number;
          strictTimestamp: boolean;
        }> = [];
        for (const entry of placedBand2) {
          const pos = effectivePrimaryPositionOf(entry.row, ignoreResetTranscript);
          if (pos) {
            primaryEntries.push({ row: entry.row, pos, originalIndex: entry.originalIndex });
            continue;
          }
          const rawArrival = entry.row.order?.kind === "arrival" ? entry.row.order : null;
          const fallbackTs = validPositiveNumber(entry.row.when) ?? 0;
          const arrival: Extract<NexusRowOrder, { kind: "arrival" }> = rawArrival
            ? validPositiveNumber(rawArrival.tsMs) !== null
              ? rawArrival
              : { ...rawArrival, tsMs: fallbackTs }
            : {
                kind: "arrival",
                tsMs: fallbackTs,
                placeByOrder: true,
              };
          arrivalEntries.push({
            row: entry.row,
            arrival,
            originalIndex: entry.originalIndex,
            strictTimestamp: hasOutgoingPlacement(entry.row),
          });
        }
        const placedMovingKeys = new Set<string>();
        const baseOriginalIndices = base.map((r, idx) => origIdxByRow.get(r) ?? idx);
        primaryEntries.sort(comparePrimaryEntries);
        for (const entry of primaryEntries) {
          let insertAt = findPrimaryPositionSlot(
            base,
            entry.row,
            entry.pos,
            ignoreResetTranscript,
            baseOriginalIndices,
            entry.originalIndex,
          );
          while (insertAt < base.length && placedMovingKeys.has(base[insertAt]!.key)) {
            const existingPos = effectivePrimaryPositionOf(base[insertAt]!, ignoreResetTranscript);
            if (
              existingPos &&
              comparePrimaryEntries(
                { row: base[insertAt]!, pos: existingPos, originalIndex: -1 },
                entry,
              ) > 0
            ) {
              break;
            }
            insertAt += 1;
          }
          base.splice(insertAt, 0, entry.row);
          baseOriginalIndices.splice(insertAt, 0, entry.originalIndex);
          placedMovingKeys.add(entry.row.key);
        }
        arrivalEntries.sort((a, b) => {
          const at = validPositiveNumber(a.arrival.tsMs);
          const bt = validPositiveNumber(b.arrival.tsMs);
          if (
            !a.arrival.afterAnchors?.length &&
            !b.arrival.afterAnchors?.length &&
            !a.arrival.beforeAnchor &&
            !b.arrival.beforeAnchor &&
            at !== null &&
            bt !== null &&
            at !== bt
          ) {
            return at - bt;
          }
          return a.originalIndex - b.originalIndex;
        });
        for (const entry of arrivalEntries) {
          const insertAt = findArrivalSlot(
            base,
            entry.arrival,
            placedMovingKeys,
            entry.strictTimestamp,
          );
          base.splice(insertAt, 0, entry.row);
          placedMovingKeys.add(entry.row.key);
        }
      }
      ordered = [...base, ...tailBand2];
    }
    for (let k = 0; k < slots.length; k += 1) {
      out[slots[k]!] = ordered[k]!;
    }
  }
  return out;
}

/** Single authoritative PACT evidence-ID ordering helper for `NexusSessionStreamStore`. */
export function orderEvidenceRowIds(
  ids: Set<string>,
  rows: ReadonlyMap<string, NexusStreamRow>,
): void {
  const keys = [...ids];
  if (keys.length <= 1) return;
  const firstFile = rows.get(keys[0]!)?.evidence?.nativeVersion?.fileIdentity;
  if (
    !firstFile ||
    !keys.every((id) => rows.get(id)?.evidence?.nativeVersion?.fileIdentity === firstFile)
  ) {
    return;
  }
  keys.sort((a, b) => {
    const ea = pactOrderFromStreamRow(rows.get(a)!);
    const eb = pactOrderFromStreamRow(rows.get(b)!);
    if (!ea || !eb) return 0;
    return comparePactOrder(ea, eb);
  });
  ids.clear();
  for (const id of keys) ids.add(id);
}

/**
 * Order a `NexusSessionStreamStore` row map through the exact same `orderConversationRows`
 * engine used by the bridge path and chat projection.
 */
export function orderStreamRowsMap(
  rows: ReadonlyMap<string, NexusStreamRow>,
  deliveryEvents?: ReadonlyMap<string, NexusDeliveryStatusEvent>,
): Map<string, NexusStreamRow> {
  if (rows.size <= 1) return rows instanceof Map ? rows : new Map(rows);

  const entries = [...rows.entries()];
  const wrapped = entries.map(([id, row]) => {
    const pactOrder = pactOrderFromStreamRow(row);
    const stepOrder: NexusRowOrder | undefined =
      typeof row.stepNumber === "number" && Number.isFinite(row.stepNumber)
        ? { kind: "step", step: row.stepNumber }
        : undefined;
    const opInput = row.role === "operator" ? operatorInput(row) : null;
    const deliveryOrder =
      opInput?.clientMessageId && deliveryEvents
        ? extractNormalizedOrderKey(deliveryEvents.get(opInput.clientMessageId))
        : undefined;
    const order: NexusRowOrder =
      stepOrder ??
      deliveryOrder ??
      pactOrder ?? {
        kind: "arrival",
        tsMs: validPositiveNumber(row.when) ?? 0,
      };
    return {
      key: id,
      author: row.role,
      authorKind: row.role === "operator" ? "human" : "agent",
      sessionId: null,
      mine: row.role === "operator",
      when: row.when,
      body: row.text,
      rowSource: row.source ?? (row.evidence ? "pact" : "live"),
      ...(row.evidence ? { evidence: row.evidence } : {}),
      ...(row.turnFailed === true ? { turnFailed: true } : {}),
      ...(row.isApiErrorMessage === true ? { isApiErrorMessage: true } : {}),
      ...(typeof row.stepNumber === "number" && Number.isFinite(row.stepNumber)
        ? { stepNumber: row.stepNumber }
        : {}),
      ...(row.stepId ? { stepId: row.stepId } : {}),
      ...(row.turnId ? { turnId: row.turnId } : {}),
      ...(row.helperId ? { helperId: row.helperId } : {}),
      ...(row.parentTurnId ? { parentTurnId: row.parentTurnId } : {}),
      order,
      ...(pactOrder ? { pactOrder } : {}),
      __entry: [id, row] as [string, NexusStreamRow],
    };
  });

  const ordered = orderConversationRows(wrapped);
  const unchanged =
    rows instanceof Map &&
    ordered.length === entries.length &&
    ordered.every((item, idx) => item.__entry[0] === entries[idx]![0]);
  if (unchanged) return rows;
  return new Map(ordered.map((item) => item.__entry));
}

/** Order lightweight peek messages through the exact same `orderConversationRows` engine. */
export function orderPeekMessages<
  T extends { id: string; mine: boolean; author: string; body: string; when?: number | null },
>(
  messages: readonly T[],
  pendingIndices?: ReadonlySet<number>,
): T[] {
  if (messages.length <= 1) return [...messages];
  const wrapped = messages.map((msg, idx) => ({
    key: msg.id,
    author: msg.author,
    authorKind: msg.mine ? "human" : "agent",
    sessionId: null,
    mine: msg.mine,
    when: msg.when ?? 0,
    body: msg.body,
    order: pendingIndices?.has(idx)
      ? ({
          kind: "arrival",
          tsMs: validPositiveNumber(msg.when) ?? 0,
          placeByOrder: true,
        } as const)
      : ({
          kind: "arrival",
          tsMs: validPositiveNumber(msg.when) ?? 0,
        } as const),
    __peekMessage: msg,
  }));
  return orderConversationRows(wrapped).map((row) => row.__peekMessage);
}

/**
 * Detect rows whose recorded PACT `(revision, ordinal)` disagrees with their rendered order.
 */
export function detectPactOrderDisagreements(
  rows: readonly NexusConversationRow[],
): Set<number> {
  const disagreements = new Set<number>();
  const lastByFile = new Map<string, { index: number; coord: NexusRowPactOrder; hasPrimary: boolean }>();
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]!;
    const coord = pactOrderOf(row);
    if (!coord) continue;
    const hasPrimary = primaryPositionOf(row) !== null;
    const prev = lastByFile.get(coord.fileIdentity);
    if (prev && comparePactOrder(prev.coord, coord) > 0) {
      if (hasPrimary) disagreements.add(i);
      else if (prev.hasPrimary) disagreements.add(prev.index);
      else disagreements.add(i);
    } else {
      lastByFile.set(coord.fileIdentity, { index: i, coord, hasPrimary });
    }
  }
  return disagreements;
}

type TrackedRowOrder = {
  initialIndex: number;
  lastIndex: number;
  lastObservedEpoch: number;
  lastPactRank: number | null;
  hadPact: boolean;
  pactKey: string | null;
  primaryPosKey: string | null;
  flaggedPactDisagreement: boolean;
};

type TrackedSessionState = {
  seeded: boolean;
  epoch: number;
  rows: Map<string, TrackedRowOrder>;
};

function auditRowIdentity(row: NexusConversationRow): {
  id: string;
  clientMessageId: string | null;
  messageId: string | null;
} | null {
  if (row.evidence || row.authorKind === "evidence" || row.systemLine) return null;
  const clientMessageId =
    typeof row.clientMessageId === "string" && row.clientMessageId.trim()
      ? row.clientMessageId.trim()
      : null;
  const messageId =
    typeof row.messageId === "string" && row.messageId.trim()
      ? row.messageId.trim()
      : typeof row.nativeMessageId === "string" && row.nativeMessageId.trim()
        ? row.nativeMessageId.trim()
        : null;
  if (clientMessageId) {
    return { id: `cid:${clientMessageId}`, clientMessageId, messageId };
  }
  if (messageId) {
    return { id: `mid:${messageId}`, clientMessageId: null, messageId };
  }
  const occ =
    typeof row.occurrenceId === "string" && row.occurrenceId.trim()
      ? row.occurrenceId.trim()
      : null;
  if (occ) {
    return { id: `occ:${occ}`, clientMessageId: null, messageId: occ };
  }
  const key = typeof row.key === "string" && row.key.trim() ? row.key.trim() : null;
  if (!key) return null;
  return { id: `key:${key}`, clientMessageId: null, messageId: null };
}

function pactKeyOf(row: NexusConversationRow): string | null {
  const coord = pactOrderOf(row);
  return coord ? `${coord.fileIdentity}:${coord.revision}:${coord.ordinal}` : null;
}

function primaryPosKeyOf(row: NexusConversationRow): string | null {
  const pos = primaryPositionOf(row);
  if (!pos) return null;
  const idx = validNonNegNumber(pos.index);
  const ts = validPositiveNumber(pos.tsMs);
  if (idx === null && ts === null) return null;
  return `${pos.kind}:${idx ?? ""}:${ts ?? ""}`;
}

export interface SessionOrderAuditContext {
  session: string;
  viewerId?: string | null;
  harness?: string | null;
  isReload?: boolean;
  deliveryEvents?: ReadonlyMap<string, NexusDeliveryStatusEvent>;
  now?: () => number;
}

export function computeRelativeOrderMoves(
  shared: ReadonlyArray<{
    id: string;
    prevIndex: number;
    keyChanged: boolean;
  }>,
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
  for (let r = 0; r < n; r += 1) {
    prevRankOf[byPrev[r]!.currRank] = r;
  }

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

  const bitLen = new Int32Array(n + 1);
  const bitStable = new Int32Array(n + 1);
  const bitIdx = new Int32Array(n + 1).fill(-1);
  const parent = new Int32Array(n).fill(-1);

  let bestLen = 0;
  let bestStable = -1;
  let bestEnd = 0;

  for (let i = 0; i < n; i += 1) {
    const ri = prevRankOf[i]!;
    const selfStable = shared[i]!.keyChanged ? 0 : 1;

    let prevBestLen = 0;
    let prevBestStable = 0;
    let prevBestIdx = -1;
    for (let p = ri; p > 0; p -= p & -p) {
      const candLen = bitLen[p]!;
      if (candLen === 0) continue;
      const candStable = bitStable[p]!;
      if (
        candLen > prevBestLen ||
        (candLen === prevBestLen && candStable > prevBestStable)
      ) {
        prevBestLen = candLen;
        prevBestStable = candStable;
        prevBestIdx = bitIdx[p]!;
      }
    }

    const curLen = prevBestLen + 1;
    const curStable = prevBestStable + selfStable;
    parent[i] = prevBestIdx;

    if (
      curLen > bestLen ||
      (curLen === bestLen && curStable > bestStable)
    ) {
      bestLen = curLen;
      bestStable = curStable;
      bestEnd = i;
    }

    for (let p = ri + 1; p <= n; p += p & -p) {
      const curBitLen = bitLen[p]!;
      if (
        curLen > curBitLen ||
        (curLen === curBitLen && curStable > bitStable[p]!)
      ) {
        bitLen[p] = curLen;
        bitStable[p] = curStable;
        bitIdx[p] = i;
      }
    }
  }

  const inBackbone = new Uint8Array(n);
  for (let cur = bestEnd; cur !== -1; cur = parent[cur]!) {
    inBackbone[cur] = 1;
  }

  let maxPrevRankSoFar = -1;
  for (let i = 0; i < n; i += 1) {
    const ri = prevRankOf[i]!;
    const crossedLaterPredecessor = maxPrevRankSoFar > ri;
    if (ri > maxPrevRankSoFar) maxPrevRankSoFar = ri;
    if (inBackbone[i] === 1) {
      moves.set(shared[i]!.id, 0);
      continue;
    }
    const delta = i - ri;
    if (delta !== 0) {
      moves.set(shared[i]!.id, delta);
    } else {
      moves.set(shared[i]!.id, crossedLaterPredecessor ? 1 : -1);
    }
  }
  return moves;
}

export class SessionOrderAuditor {
  private readonly sessions = new Map<string, TrackedSessionState>();
  private readonly pendingReloadSessions = new Set<string>();
  private readonly MAX_TRACKED_ROWS_PER_SESSION = 600;
  private readonly MAX_TRACKED_SESSIONS = 16;

  trackedSessionCount(): number {
    return this.sessions.size;
  }

  markReload(session: string | null | undefined): void {
    const clean = typeof session === "string" ? session.trim() : "";
    if (clean) this.pendingReloadSessions.add(clean);
  }

  clear(session?: string, viewerId?: string): void {
    if (session) {
      const clean = session.trim();
      const cleanViewer =
        typeof viewerId === "string" && viewerId.trim() ? viewerId.trim() : null;
      if (cleanViewer) {
        this.sessions.delete(`${clean}\0${cleanViewer}`);
        return;
      }
      for (const key of [...this.sessions.keys()]) {
        if (key === clean || key.startsWith(`${clean}\0`)) {
          this.sessions.delete(key);
        }
      }
      this.pendingReloadSessions.delete(clean);
      return;
    }
    this.sessions.clear();
    this.pendingReloadSessions.clear();
  }

  observe(
    rows: readonly NexusConversationRow[],
    context: SessionOrderAuditContext,
  ): ChatOrderAuditRecord[] {
    const session = context.session.trim();
    if (!session) return [];
    const viewerId =
      typeof context.viewerId === "string" && context.viewerId.trim()
        ? context.viewerId.trim()
        : null;
    const stateKey = viewerId ? `${session}\0${viewerId}` : session;
    const now = context.now ?? (() => Date.now());
    const harness =
      typeof context.harness === "string" && context.harness.trim()
        ? context.harness.trim()
        : null;
    const isReload =
      context.isReload === true || this.pendingReloadSessions.delete(session);

    let state = this.sessions.get(stateKey);
    if (!state) {
      state = { seeded: false, epoch: 0, rows: new Map() };
      this.sessions.set(stateKey, state);
      while (this.sessions.size > this.MAX_TRACKED_SESSIONS) {
        const oldest = this.sessions.keys().next().value;
        if (oldest === undefined || oldest === stateKey) break;
        this.sessions.delete(oldest);
      }
    } else {
      this.sessions.delete(stateKey);
      this.sessions.set(stateKey, state);
    }

    const pactDisagreements = detectPactOrderDisagreements(rows);
    const currentItems: Array<{
      id: string;
      clientMessageId: string | null;
      messageId: string | null;
      row: NexusConversationRow;
      index: number;
      pactKey: string | null;
      primaryPosKey: string | null;
      pactDisagrees: boolean;
    }> = [];
    const seenIds = new Set<string>();
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i]!;
      const ident = auditRowIdentity(row);
      if (!ident || seenIds.has(ident.id)) continue;
      seenIds.add(ident.id);
      currentItems.push({
        ...ident,
        row,
        index: i,
        pactKey: pactKeyOf(row),
        primaryPosKey: primaryPosKeyOf(row),
        pactDisagrees: pactDisagreements.has(i),
      });
    }

    const currentPactRank = new Map<string, number>();
    let pactCursor = 0;
    for (const item of currentItems) {
      if (item.pactKey !== null) {
        currentPactRank.set(item.id, pactCursor);
        pactCursor += 1;
      }
    }

    if (!state.seeded) {
      if (currentItems.length === 0) return [];
      state.seeded = true;
      state.epoch = 1;
      for (const item of currentItems) {
        state.rows.set(item.id, {
          initialIndex: item.index,
          lastIndex: item.index,
          lastObservedEpoch: state.epoch,
          lastPactRank: currentPactRank.get(item.id) ?? null,
          hadPact: item.pactKey !== null,
          pactKey: item.pactKey,
          primaryPosKey: item.primaryPosKey,
          flaggedPactDisagreement: item.pactDisagrees,
        });
      }
      return [];
    }

    const prevEpoch = state.epoch;
    state.epoch += 1;
    const nextEpoch = state.epoch;

    const sharedEntries: Array<{
      id: string;
      prevIndex: number;
      keyChanged: boolean;
    }> = [];
    for (const item of currentItems) {
      const prev = state.rows.get(item.id);
      if (!prev || prev.lastObservedEpoch !== prevEpoch) continue;
      const pactChanged = item.pactKey !== null && item.pactKey !== prev.pactKey;
      const primaryPosChanged =
        item.primaryPosKey !== null && item.primaryPosKey !== prev.primaryPosKey;
      sharedEntries.push({
        id: item.id,
        prevIndex: prev.lastIndex,
        keyChanged: pactChanged || primaryPosChanged,
      });
    }
    const relativeMoves = computeRelativeOrderMoves(sharedEntries);

    const resolveConfirmedBy = (
      row: NexusConversationRow,
      clientMessageId: string | null,
      hasPact: boolean,
    ): ChatOrderAuditConfirmedBy | null => {
      const primary = primaryPositionOf(row);
      if (primary) return primary.kind;
      if (hasPact) return "pact";
      if (clientMessageId && context.deliveryEvents) {
        const tier = nexusConfirmationTier(context.deliveryEvents.get(clientMessageId));
        if (tier) return tier;
      }
      if (row.outgoingTier) return row.outgoingTier;
      return null;
    };

    const emitted: ChatOrderAuditRecord[] = [];
    const emit = (
      item: (typeof currentItems)[number],
      previousIndex: number,
      relativeMovedBy: number,
      reason: ChatOrderAuditReason,
      afterPact: boolean,
      pactDisagreement = false,
    ) => {
      const record: ChatOrderAuditRecord = {
        session,
        clientMessageId: item.clientMessageId,
        messageId: item.messageId,
        initialIndex: previousIndex,
        finalIndex: item.index,
        moved_by: relativeMovedBy,
        reason,
        harness,
        confirmedBy: resolveConfirmedBy(
          item.row,
          item.clientMessageId,
          item.pactKey !== null,
        ),
        ...(pactDisagreement ? { pactDisagreement: true } : {}),
        ts: now(),
        stepMovedBy: relativeMovedBy,
        afterPact,
      };
      emitted.push(record);
      recordChatOrderAuditEvent(record);
    };

    for (const item of currentItems) {
      const prev = state.rows.get(item.id);
      const nextPactRank = currentPactRank.get(item.id) ?? null;
      if (!prev) {
        state.rows.set(item.id, {
          initialIndex: item.index,
          lastIndex: item.index,
          lastObservedEpoch: nextEpoch,
          lastPactRank: nextPactRank,
          hadPact: item.pactKey !== null,
          pactKey: item.pactKey,
          primaryPosKey: item.primaryPosKey,
          flaggedPactDisagreement: item.pactDisagrees,
        });
        if (!isReload) {
          emit(item, item.index, 0, "arrival", false, item.pactDisagrees);
        }
        continue;
      }

      const relativeMovedBy = relativeMoves.get(item.id) ?? 0;
      const pactChanged = item.pactKey !== null && item.pactKey !== prev.pactKey;
      const primaryPosChanged =
        item.primaryPosKey !== null && item.primaryPosKey !== prev.primaryPosKey;
      const newPactDisagreement = item.pactDisagrees && !prev.flaggedPactDisagreement;

      if (isReload && relativeMovedBy !== 0) {
        emit(item, prev.lastIndex, relativeMovedBy, "reload", prev.hadPact, item.pactDisagrees);
      } else if (pactChanged || newPactDisagreement) {
        emit(item, prev.lastIndex, relativeMovedBy, "pact", prev.hadPact, item.pactDisagrees);
      } else if (primaryPosChanged) {
        emit(item, prev.lastIndex, relativeMovedBy, "nativePosition", prev.hadPact, item.pactDisagrees);
      } else if (relativeMovedBy !== 0 && prev.hadPact && item.pactKey !== null) {
        emit(item, prev.lastIndex, relativeMovedBy, "pact", true, item.pactDisagrees);
      }

      prev.lastIndex = item.index;
      prev.lastObservedEpoch = nextEpoch;
      if (nextPactRank !== null) {
        prev.lastPactRank = nextPactRank;
      }
      if (item.pactKey !== null) {
        prev.hadPact = true;
        prev.pactKey = item.pactKey;
      }
      if (item.primaryPosKey !== null) {
        prev.primaryPosKey = item.primaryPosKey;
      }
      prev.flaggedPactDisagreement = item.pactDisagrees;
      state.rows.delete(item.id);
      state.rows.set(item.id, prev);
    }

    const maxTracked = Math.max(this.MAX_TRACKED_ROWS_PER_SESSION, currentItems.length + 100);
    while (state.rows.size > maxTracked) {
      const oldest = state.rows.keys().next().value;
      if (oldest === undefined) break;
      state.rows.delete(oldest);
    }

    return emitted;
  }
}
