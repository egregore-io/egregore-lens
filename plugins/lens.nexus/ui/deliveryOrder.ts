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
  operatorInput,
  type NexusDeliveryStatusEvent,
  type NexusStreamRow,
} from "./sessionStreamStore";

export type NexusDeliveryConfirmationTier = "proxy" | "transcript" | "hook" | "pact" | "acp";

export type NexusDeliveryNormalizedStage =
  | "accepted"
  | "queued_in_tui"
  | "in_context"
  | "failed"
  | "deferred"
  | "sent";

export type NexusNativeDeliveryPosition = {
  /** Monotonic 0-based index/ordinal from proxy request or harness transcript JSON. */
  index?: number;
  /** Epoch milliseconds observed by proxy or harness transcript JSON. */
  tsMs?: number;
};

/** Extract all non-empty deduplicated clientMessageIds carried by a delivery_status event. */
export function deliveryStatusClientIds(
  event: NexusDeliveryStatusEvent | undefined | null,
): string[] {
  if (!event || typeof event !== "object") return [];
  const out: string[] = [];
  const add = (value: unknown) => {
    if (typeof value !== "string") return;
    const trimmed = value.trim();
    if (trimmed && !out.includes(trimmed)) out.push(trimmed);
  };
  if (Array.isArray(event.clientMessageIds)) {
    for (const id of event.clientMessageIds) add(id);
  }
  add(event.clientMessageId);
  return out;
}

/** Resolve the normalized stage from either new `stage` or legacy `state`/`kind` fields. */
export function deliveryStatusStage(
  event: NexusDeliveryStatusEvent | undefined | null,
): NexusDeliveryNormalizedStage | undefined {
  if (!event || typeof event !== "object") return undefined;
  const rawStage = typeof event.stage === "string" ? event.stage.trim() : "";
  if (rawStage === "in_context") return "in_context";
  if (rawStage === "accepted" || rawStage === "accepted_by_harness") return "accepted";
  if (rawStage === "queued_in_tui") return "queued_in_tui";
  if (rawStage === "deferred") return "deferred";
  if (rawStage === "failed") return "failed";
  if (event.state === "in_context" || event.kind === "pact_recorded") return "in_context";
  if (event.state === "failed" || event.kind === "proxy_error" || event.kind === "turn_error") {
    return "failed";
  }
  if (event.state === "sent") return "sent";
  return undefined;
}

/** True when Nexus proved the message entered the harness's own TUI queue (suspends Unconfirmed timer). */
export function isNexusDeliveryQueuedInHarness(
  event: NexusDeliveryStatusEvent | undefined | null,
): boolean {
  return deliveryStatusStage(event) === "queued_in_tui";
}

/**
 * Single Lens helper interpreting Nexus's unified delivery-confirmation signal.
 *
 * Nexus owns delivery confirmation via its single normalized DeliveryStatus contract.
 * `queued_in_tui` proves terminal admission (holding the queue row without timing out)
 * but is NOT final delivery; `accepted` / `accepted_by_harness` / `in_context` / proxy /
 * transcript confirmations leave the queue immediately.
 */
export function isNexusDeliveryConfirmed(
  event: NexusDeliveryStatusEvent | undefined | null,
): boolean {
  if (!event) return false;
  const stage = deliveryStatusStage(event);
  if (stage === "failed" || stage === "deferred" || stage === "queued_in_tui") return false;
  if (stage === "in_context" || stage === "accepted") return true;
  if (event.confirmed === true) return true;
  if (
    event.confirmedBy === "proxy" ||
    event.confirmedBy === "transcript" ||
    event.confirmedBy === "acp"
  ) {
    return true;
  }
  return (
    event.kind === "input_seen" ||
    event.kind === "transcript_seen" ||
    (event.kind === "hook_seen" && event.confirmed !== false) ||
    event.kind === "pact_recorded"
  );
}

/** Section 11 #8 edit lock: non-editable at `in_context`, and at `accepted` unless adapter sets `locksEdit: false`. */
export function isNexusDeliveryEditLocked(
  event: NexusDeliveryStatusEvent | undefined | null,
): boolean {
  if (!event) return false;
  const stage = deliveryStatusStage(event);
  if (stage === "in_context") return true;
  if (stage === "accepted") return event.locksEdit !== false;
  return isNexusDeliveryConfirmed(event) && event.locksEdit !== false;
}

/** Resolve the canonical delivery tier from a Nexus `delivery_status` event. */
export function nexusConfirmationTier(
  event: NexusDeliveryStatusEvent | undefined | null,
): NexusDeliveryConfirmationTier | undefined {
  if (!event) return undefined;
  const stage = deliveryStatusStage(event);
  if (stage === "failed" || stage === "deferred" || stage === "queued_in_tui") return undefined;
  if (stage === "in_context" || event.kind === "pact_recorded" || event.tier === "pact") {
    return "pact";
  }
  if (
    event.orderKey?.source === "proxy" ||
    event.confirmedBy === "proxy" ||
    event.tier === "proxy" ||
    event.kind === "input_seen"
  ) {
    return "proxy";
  }
  if (
    event.orderKey?.source === "transcript" ||
    event.confirmedBy === "transcript" ||
    event.tier === "transcript" ||
    event.kind === "transcript_seen"
  ) {
    return "transcript";
  }
  if (
    event.tier === "acp" ||
    event.confirmedBy === "acp" ||
    event.transport === "acp" ||
    stage === "accepted"
  ) {
    return "acp";
  }
  if (event.tier === "hook" || event.kind === "hook_seen") {
    return "hook";
  }
  return event.tier;
}

/** Extract Nexus's native position (`index` / `tsMs`) from a `delivery_status` event. */
export function extractNativeDeliveryPosition(
  event: NexusDeliveryStatusEvent | undefined | null,
): NexusNativeDeliveryPosition | undefined {
  if (!event) return undefined;
  const raw = event.orderKey ?? event.nativePosition;
  const index =
    typeof raw?.index === "number" && Number.isFinite(raw.index) && raw.index >= 0
      ? raw.index
      : typeof event.nativePosition?.index === "number" &&
          Number.isFinite(event.nativePosition.index) &&
          event.nativePosition.index >= 0
        ? event.nativePosition.index
        : undefined;
  const tsMs =
    typeof raw?.tsMs === "number" && Number.isFinite(raw.tsMs) && raw.tsMs > 0
      ? raw.tsMs
      : typeof event.nativePosition?.tsMs === "number" &&
          Number.isFinite(event.nativePosition.tsMs) &&
          event.nativePosition.tsMs > 0
        ? event.nativePosition.tsMs
        : typeof event.ts === "number" && Number.isFinite(event.ts) && event.ts > 0
          ? event.ts
          : undefined;
  if (index === undefined && tsMs === undefined) return undefined;
  return {
    ...(index !== undefined ? { index } : {}),
    ...(tsMs !== undefined ? { tsMs } : {}),
  };
}

/**
 * Extract the normalized primary order key (`proxy` or `transcript`) emitted by Nexus's
 * harness ordering provider hierarchy. Returns `undefined` for non-authoritative or
 * failed events. Never branches on harness name.
 */
export function extractNormalizedOrderKey(
  event: NexusDeliveryStatusEvent | undefined | null,
): NexusRowProxyOrder | NexusRowTranscriptOrder | undefined {
  if (!event || event.state === "failed") return undefined;
  const pos = extractNativeDeliveryPosition(event);
  if (!pos) return undefined;
  const source =
    event.orderKey?.source === "proxy" ||
    event.confirmedBy === "proxy" ||
    event.kind === "input_seen" ||
    event.tier === "proxy"
      ? "proxy"
      : event.orderKey?.source === "transcript" ||
          event.confirmedBy === "transcript" ||
          event.kind === "transcript_seen" ||
          event.tier === "transcript"
        ? "transcript"
        : null;
  if (!source) return undefined;
  return {
    kind: source,
    ...(pos.index !== undefined ? { index: pos.index } : {}),
    ...(pos.tsMs !== undefined ? { tsMs: pos.tsMs } : {}),
  };
}

/** True when two optional `NexusNativeDeliveryPosition` values are equal by value. */
export function sameNativeDeliveryPosition(
  a: NexusNativeDeliveryPosition | undefined,
  b: NexusNativeDeliveryPosition | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.index === b.index && a.tsMs === b.tsMs;
}

/** True when two optional `NexusRowOrder` descriptors are equal by value. */
export function sameRowOrder(
  a: NexusRowOrder | undefined,
  b: NexusRowOrder | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.kind !== b.kind) return false;
  if (a.kind === "pact" && b.kind === "pact") {
    return (
      a.fileIdentity === b.fileIdentity &&
      a.revision === b.revision &&
      a.ordinal === b.ordinal
    );
  }
  if (
    (a.kind === "proxy" && b.kind === "proxy") ||
    (a.kind === "transcript" && b.kind === "transcript")
  ) {
    return a.index === b.index && a.tsMs === b.tsMs;
  }
  if (a.kind === "arrival" && b.kind === "arrival") {
    if (
      a.tsMs !== b.tsMs ||
      a.placeByOrder !== b.placeByOrder ||
      a.emptyLaneAtSend !== b.emptyLaneAtSend ||
      a.queueCreatedAt !== b.queueCreatedAt ||
      a.queueSequence !== b.queueSequence ||
      a.beforeAnchor !== b.beforeAnchor ||
      a.beforePact?.rootId !== b.beforePact?.rootId ||
      a.beforePact?.revision !== b.beforePact?.revision
    ) {
      return false;
    }
    const aa = a.afterAnchors;
    const ba = b.afterAnchors;
    if (aa === ba) return true;
    if (!aa || !ba || aa.length !== ba.length) return false;
    for (let i = 0; i < aa.length; i += 1) {
      if (aa[i] !== ba[i]) return false;
    }
    return true;
  }
  return false;
}

/** Build a PACT `NexusRowPactOrder` from a `NexusStreamRow` carrying recording evidence. */
export function pactOrderFromStreamRow(
  row: Pick<NexusStreamRow, "evidence">,
): NexusRowPactOrder | undefined {
  const fileIdentity = row.evidence?.nativeVersion?.fileIdentity;
  const entry = row.evidence?.entry;
  if (
    typeof fileIdentity === "string" &&
    fileIdentity.length > 0 &&
    entry &&
    Number.isFinite(entry.revision)
  ) {
    return {
      kind: "pact",
      fileIdentity,
      revision: entry.revision,
      ordinal: Number.isFinite(entry.ordinal) ? entry.ordinal : 0,
    };
  }
  return undefined;
}

/** Extract PACT ordering coordinates from `row.pactOrder`, `row.order`, or raw `row.evidence`. */
export function pactOrderOf(
  row: Pick<NexusConversationRow, "order" | "pactOrder" | "evidence">,
): NexusRowPactOrder | null {
  const po = row.pactOrder;
  if (
    po?.kind === "pact" &&
    typeof po.fileIdentity === "string" &&
    po.fileIdentity.length > 0 &&
    Number.isFinite(po.revision) &&
    Number.isFinite(po.ordinal)
  ) {
    return po;
  }
  const ord = row.order;
  if (
    ord?.kind === "pact" &&
    typeof ord.fileIdentity === "string" &&
    ord.fileIdentity.length > 0 &&
    Number.isFinite(ord.revision) &&
    Number.isFinite(ord.ordinal)
  ) {
    return ord;
  }
  return pactOrderFromStreamRow(row) ?? null;
}

/** True when a row has PACT recording coordinates. */
export function hasPactOrder(
  row: Pick<NexusConversationRow, "order" | "pactOrder" | "evidence">,
): boolean {
  return pactOrderOf(row) !== null;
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

/** Resolve the single unified order descriptor for any row: proxy -> transcript -> pact -> arrival. */
export function rowOrderOf(row: NexusConversationRow): NexusRowOrder {
  if (row.order?.kind === "proxy" || row.order?.kind === "transcript") return row.order;
  const pact = pactOrderOf(row);
  if (pact) return pact;
  if (row.order?.kind === "arrival") return row.order;
  return {
    kind: "arrival",
    tsMs: validPositiveNumber(row.when) ?? 0,
  };
}

/** Compare two PACT coordinates from the same recording file. */
export function comparePactOrder(a: NexusRowPactOrder, b: NexusRowPactOrder): number {
  return a.revision - b.revision || a.ordinal - b.ordinal;
}

function validPositiveNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

function validNonNegNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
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

/**
 * Detect whether a batch's `transcript` indices contradict monotonic order against shared PACT
 * revisions or wall-clock timestamps (e.g. an older Nexus daemon falling back to relative
 * post-baseline offsets `0, 1, 2` on large transcripts). Evaluated once per batch so ordering
 * remains a strict, cycle-free total order with no pairwise skew threshold.
 */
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
    // 1. Against an already-placed primary row (`proxy` / monotonic `transcript`):
    //    delegate strictly to `comparePrimaryEntries` so both sort and slot
    //    insertion agree on relative order. Placed primary rows comparing <=
    //    establish a strict lower bound `minSlot = i + 1` so two primary rows
    //    can never invert; a placed primary row comparing > bounds the upper slot.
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
    // An unsettled live agent/tool row from an earlier turn that was
    // ALREADY visible at or before this user message's timestamp (msg1 ->
    // reply1 -> msg2 while reply1 is still streaming/unrecorded in PACT) MUST
    // stay ahead of msg2 so msg2 never transiently sorts above reply1 and
    // reshuffles when PACT settles. Require `candTs <= myTs` so an early ACP
    // reply TO this user prompt (`candTs > myTs`) is never treated as an
    // earlier turn.
    if (candWasEarlierUnsettledAgentRow) {
      const candTs = effectiveTimestampOf(candidate);
      if (myTs !== null && candTs !== null && candTs <= myTs) {
        advanceMinSlot(i + 1);
        continue;
      }
    }
    // 2. Against a row that has no primary key of its own (e.g. a PACT assistant reply whose
    //    projected `when` is 0 on Back/Forward remount): align by shared PACT file order.
    //    - Earlier PACT predecessors (`candPact < myPact`) establish a lower bound `minSlot = i + 1`
    //      so timestamp skew on an earlier row can NEVER teleport `row` above its own PACT
    // predecessors (prevented -210 jump to index 0).
    //    - Later PACT successors (`candPact > myPact`) establish an upper bound `pactMatch = i`.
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
        // Only treat an unrecorded live assistant/tool row as a streaming reply to this
        // prompt if its timestamp is unknown or >= myTs; earlier non-PACT rows (e.g. a
        // previous turn's unrecorded reply or an earlier channel message from another
        // agent) must stay BEFORE this prompt (review r1).
        if (candTs === null || myTs === null || candTs >= myTs) {
          liveReplyMatch = i;
        }
      }
    }
    // 3. Timestamp fallback against pre-PACT live rows (when > 0).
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

function findArrivalSlot(
  base: readonly NexusConversationRow[],
  arrival: Extract<NexusRowOrder, { kind: "arrival" }>,
  placedMovingKeys: ReadonlySet<string>,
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
    // If pre-send anchors were replaced (e.g. cursor-less reconnect replay with rotated IDs
    // and newer timestamps), stay at the tail rather than splicing above historical rows.
    // However, if this row's own timestamp is strictly older than the tail of `base` by >60s,
    // its neighbor was front-evicted from an older window — fall through to timestamp placement
    // instead of pinning an old user/agent message to the bottom below later replies.
    if (anchorIdx >= 0) {
      minPosition = anchorIdx + 1;
      hasAfterAnchorFloor = true;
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

// A live producer can resume the same display item as "id#1" after a
// queued prompt. Keep adjacent blocks together until the recording arrives.
// Only reorder the projection, preserving both block keys and their bodies.
function keepLiveReplyTogether<T extends NexusConversationRow>(rows: T[]): T[] {
  for (let i = 2; i < rows.length; i++) {
    const prompt = rows[i - 1]!;
    if (!prompt.mine || prompt.gapBefore || prompt.tool || prompt.channel) continue;
    const first = rows[i - 2]!;
    const next = rows[i]!;
    if (!first.messageId || !next.messageId || next.gapBefore ||
        first.projection !== "live-aggregate" || next.projection !== "live-aggregate" ||
        first.mine || next.mine || first.channel || next.channel || first.tool || next.tool ||
        first.author !== next.author || first.sessionId !== next.sessionId ||
        first.sessionId !== prompt.sessionId || first.nativeTurnId !== next.nativeTurnId ||
        !(first.when > 0) || first.when !== next.when ||
        hasPactOrder(first) || hasPactOrder(next)) continue;
    const match = /^(.*)#([1-9]\d*)$/.exec(next.messageId);
    if (!match) continue;
    const index = Number(match[2]);
    if (first.messageId !== (index === 1 ? match[1] : match[1] + "#" + (index - 1))) continue;
    rows[i - 1] = next;
    rows[i] = prompt;
  }
  return rows;
}

/**
 * THE ONE unified conversation-row ordering module across EVERY surface in Lens
 * (session chat live + reload, Nexus channels/DMs, agent peeks, local chat cache, phone)
 *. Never branches on harness name.
 *
 * Priority chain:
 *   1. `proxy`: position at which the message reached the model in the proxy request
 *      (only when proxy is installed and the session is routed through it).
 *   2. `transcript`: harness transcript JSON position (primary source when no proxy / direct).
 *   3. `pact`: PACT recorded `(revision, ordinal)` for rows without a `proxy`/`transcript`
 *      key (e.g. assistant replies, reload history). PACT NEVER overrides `proxy`/`transcript`
 *      order; disagreements are flagged in `SessionOrderAuditor`.
 *   4. `arrival`: last-resort fallback (ceiling, queue, anchor, timestamp).
 */
export function orderConversationRows<T extends NexusConversationRow>(
  rows: readonly T[],
): T[] {
  if (rows.length <= 1) return [...rows];

  // Step 0: Authoritative Nexus core step numbers (bridge-sourced headless chats).
  // Sort step-ordered slots strictly by `step` ascending (tie-breaking on liveSeq/bridgeSeq/index),
  // never comparing step numbers with wall-clock timestamps or WAL byte offsets.
  const stepSlots: number[] = [];
  for (let i = 0; i < rows.length; i += 1) {
    if (rows[i]!.order?.kind === "step") stepSlots.push(i);
  }
  if (stepSlots.length > 0 && stepSlots.length === rows.length) {
    return rows
      .map((row, index) => ({
        row,
        order: row.order as Extract<NexusRowOrder, { kind: "step" }>,
        index,
      }))
      .sort(
        (a, b) =>
          a.order.step - b.order.step ||
          (a.order.liveSeq ?? 0) - (b.order.liveSeq ?? 0) ||
          (a.order.bridgeSeq ?? 0) - (b.order.bridgeSeq ?? 0) ||
          a.index - b.index,
      )
      .map((entry) => entry.row);
  }

  // When a batch's `transcript` indices were reset (e.g. older daemon relative offsets on
  // large transcripts), demote those rows to PACT (if recorded) and arrival (if live-only) so
  // ordering stays a strict, cycle-free total order. Proxy rows are never demoted.
  const ignoreResetTranscript = hasResetTranscriptIndices(rows);

  // Step 1: Order PACT-only rows (those without a higher-priority proxy/monotonic-transcript key)
  // strictly by PACT `(revision, ordinal)` per `fileIdentity`.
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

  // Step 2: Place primary-key rows (`proxy` first, then `transcript`) and explicit `arrival`
  // fallback rows relative to the PACT-ordered base. Proxy/transcript ALWAYS win over PACT.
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
        arrival: {
          kind: "arrival",
          tsMs: ts ?? 0,
          placeByOrder: true,
        },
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

  // Insert primary (`proxy` / monotonic `transcript`) rows strictly by their normalized order key.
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

  // Insert last-resort arrival-fallback rows.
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
    const insertAt = findArrivalSlot(base, entry.arrival, placedMovingKeys);
    base.splice(insertAt, 0, entry.row);
    placedMovingKeys.add(entry.row.key);
  }

  return keepLiveReplyTogether(base);
}

/**
 * Single authoritative PACT evidence-ID ordering helper for `NexusSessionStreamStore`
 * (replaces the deleted duplicate `orderEvidenceIds` inside `sessionStreamStore.ts`).
 */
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
 * Order a `NexusSessionStreamStore` row map using the exact same proxy -> transcript -> pact -> arrival
 * rule as `orderConversationRows` so live `upsert` / `delivery_status` mutations in the store
 * never remain in stale arrival order.
 */
export function orderStreamRowsMap(
  rows: ReadonlyMap<string, NexusStreamRow>,
  deliveryEvents?: ReadonlyMap<string, NexusDeliveryStatusEvent>,
): Map<string, NexusStreamRow> {
  if (rows.size <= 1) return rows instanceof Map ? rows : new Map(rows);

  const entries = [...rows.entries()];
  const wrapped = entries.map(([id, row]) => {
    const pactOrder = pactOrderFromStreamRow(row);
    const opInput = row.role === "operator" ? operatorInput(row) : null;
    const deliveryOrder =
      opInput?.clientMessageId && deliveryEvents
        ? extractNormalizedOrderKey(deliveryEvents.get(opInput.clientMessageId))
        : undefined;
    const order: NexusRowOrder =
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

/**
 * Order lightweight peek messages (e.g. `AgentPeekMessage`) through the exact same
 * `orderConversationRows` engine so agent peeks never keep a bespoke splice path.
 */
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
 * Detect rows whose recorded PACT `(revision, ordinal)` disagrees with their rendered order
 * (e.g. proxy or transcript position placed the row before/after another PACT row in reverse
 * of PACT's `(revision, ordinal)`). Returns the set of disagreeing row indices.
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
      // Flag whichever side carries proxy/transcript authority (or the later row if both/neither do).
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
  /** Optional per-view identifier so concurrently mounted panes/peeks for the same session do not cross-contaminate indices. */
  viewerId?: string | null;
  harness?: string | null;
  isReload?: boolean;
  deliveryEvents?: ReadonlyMap<string, NexusDeliveryStatusEvent>;
  now?: () => number;
}

/**
 * Per-session chat order auditor.
 *
 * Tracks each row's initial rendered index vs its current rendered index as live
 * events, proxy/transcript position, PACT coordinates, and reloads arrive:
 * - Uniform prefix shifts (e.g. loading an earlier history page or head eviction)
 *   adjust baselines without generating false misplacements.
 * - Flags any disagreement between PACT `(revision, ordinal)` and proxy/transcript order.
 * - Emits one structured line via `recordChatOrderAuditEvent` (Lens Logs + `[lens:order]`).
 */
/**
 * Compute per-row RELATIVE order moves between the previous and current
 * observations of shared rows using a Longest Increasing Subsequence (LIS)
 * backbone (with ties broken in favor of rows whose order key did not change).
 *
 * Rows on the LIS preserved their relative order with respect to existing
 * neighbours and therefore have relative move `0` regardless of prepended
 * history pages, interleaved insertions, tail growth, or front window trims.
 * Only rows that actually crossed existing neighbours receive a non-zero
 * relative displacement.
 */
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

  // Assign dense 0..n-1 ranks in previous order (ties broken by current order).
  const byPrev = shared
    .map((entry, currRank) => ({ currRank, prevIndex: entry.prevIndex }))
    .sort((a, b) => a.prevIndex - b.prevIndex || a.currRank - b.currRank);
  const prevRankOf = new Array<number>(n);
  for (let r = 0; r < n; r += 1) {
    prevRankOf[byPrev[r]!.currRank] = r;
  }

  // Fast path: already strictly increasing -> zero relative order changes.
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

  // O(n log n) weighted LIS over dense prevRankOf[0..n-1] using a 1-indexed
  // Fenwick tree (BIT) storing the best (len, stableWeight, index) prefix max.
  // Primary weight is sequence length (1); tie-breaker prefers keeping
  // unchanged rows (!keyChanged) on the stationary backbone — mathematically
  // identical to the quadratic DP without blocking on large transcripts.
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

    // Prefix max over strictly smaller previous ranks [0 .. ri - 1].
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

    // Update Fenwick tree at 1-indexed position (ri + 1).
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
      // Promote active session to MRU so open chats are never evicted.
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

    // Only compare relative positions among rows that were ALL present in the
    // immediately preceding observation (`prev.lastObservedEpoch === prevEpoch`).
    // Mixing a row's stale `lastIndex` from an earlier window size against freshly
    // updated indices from `prevEpoch` produces phantom inversions.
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
      // Refresh LRU insertion order so currently visible rows are never evicted.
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
