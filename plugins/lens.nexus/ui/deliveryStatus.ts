import type {
  NexusConversationRow,
  NexusRowOrder,
  NexusRowPactOrder,
  NexusRowProxyOrder,
  NexusRowTranscriptOrder,
} from "./chatContract";
import type { NexusDeliveryStatusEvent, NexusStreamRow } from "./sessionStreamStore";

export type NexusDeliveryConfirmationTier = "proxy" | "transcript" | "hook" | "pact" | "acp";

export type NexusDeliveryNormalizedStage =
  | "queued"
  | "queued_in_tui"
  | "in_request"
  | "answered"
  | "recorded"
  | "accepted"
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
  if (rawStage === "queued") return "queued";
  if (rawStage === "queued_in_tui") return "queued_in_tui";
  if (rawStage === "in_request") return "in_request";
  if (rawStage === "answered") return "answered";
  if (rawStage === "recorded") return "recorded";
  if (rawStage === "in_context") return "in_context";
  if (rawStage === "accepted" || rawStage === "accepted_by_harness") return "accepted";
  if (rawStage === "deferred") return "deferred";
  if (rawStage === "failed") return "failed";
  if (event.state === "in_context" || event.kind === "pact_recorded") return "in_context";
  if (event.state === "failed" || event.kind === "proxy_error" || event.kind === "turn_error") {
    return "failed";
  }
  if (event.state === "queued_in_tui") return "queued_in_tui";
  if (event.state === "sent") return "sent";
  return undefined;
}

/** True when Nexus proved the message is recorded durably in PACT / context. */
export function isNexusDeliveryRecorded(
  event: NexusDeliveryStatusEvent | undefined | null,
): boolean {
  if (!event) return false;
  const stage = deliveryStatusStage(event);
  return stage === "recorded" || stage === "in_context" || event.kind === "pact_recorded";
}

/** True when Nexus proved the message is queued (not yet forwarded in an upstream request). */
export function isNexusDeliveryQueuedInHarness(
  event: NexusDeliveryStatusEvent | undefined | null,
): boolean {
  const stage = deliveryStatusStage(event);
  return stage === "queued_in_tui" || stage === "queued";
}

/**
 * Single Lens helper interpreting Nexus's unified delivery-confirmation signal.
 *
 * Nexus owns delivery confirmation via its single normalized DeliveryStatus contract.
 * `queued` / `queued_in_tui` hold the row open without claiming delivery;
 * `in_request` / `answered` / `recorded` / `in_context` / `accepted` confirm
 * delivery strictly for the exact clientMessageIds carried by the event.
 */
export function isNexusDeliveryConfirmed(
  event: NexusDeliveryStatusEvent | undefined | null,
): boolean {
  if (!event) return false;
  const stage = deliveryStatusStage(event);
  if (
    stage === "failed" ||
    stage === "deferred" ||
    stage === "queued" ||
    stage === "queued_in_tui"
  ) {
    return false;
  }
  if (
    stage === "in_request" ||
    stage === "answered" ||
    stage === "recorded" ||
    stage === "in_context" ||
    stage === "accepted"
  ) {
    return true;
  }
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

/** Edit lock: non-editable at `recorded`/`in_context`, and at `in_request`/`answered`/`accepted` unless adapter sets `locksEdit: false`. */
export function isNexusDeliveryEditLocked(
  event: NexusDeliveryStatusEvent | undefined | null,
): boolean {
  if (!event) return false;
  const stage = deliveryStatusStage(event);
  if (stage === "recorded" || stage === "in_context") return true;
  if (stage === "in_request" || stage === "answered" || stage === "accepted") {
    return event.locksEdit !== false;
  }
  return isNexusDeliveryConfirmed(event) && event.locksEdit !== false;
}

/** Resolve the canonical delivery tier from a Nexus `delivery_status` event. */
export function nexusConfirmationTier(
  event: NexusDeliveryStatusEvent | undefined | null,
): NexusDeliveryConfirmationTier | undefined {
  if (!event) return undefined;
  const stage = deliveryStatusStage(event);
  if (
    stage === "failed" ||
    stage === "deferred" ||
    stage === "queued" ||
    stage === "queued_in_tui"
  ) {
    return undefined;
  }
  if (
    stage === "recorded" ||
    stage === "in_context" ||
    event.kind === "pact_recorded" ||
    event.tier === "pact"
  ) {
    return "pact";
  }
  if (
    stage === "in_request" ||
    stage === "answered" ||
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
  if (a.kind === "step" && b.kind === "step") {
    return a.step === b.step && a.liveSeq === b.liveSeq && a.bridgeSeq === b.bridgeSeq;
  }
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

/** Compare two PACT coordinates from the same recording file. */
export function comparePactOrder(a: NexusRowPactOrder, b: NexusRowPactOrder): number {
  return a.revision - b.revision || a.ordinal - b.ordinal;
}
