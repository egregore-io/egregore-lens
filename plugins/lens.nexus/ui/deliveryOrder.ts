import type { NexusConversationRow } from "./chatContract";
import type { NexusDeliveryStatusEvent } from "./sessionStreamStore";

export type NexusDeliveryConfirmationTier = "proxy" | "transcript" | "hook" | "pact" | "acp";

export type NexusNativeDeliveryPosition = {
  /** Monotonic 0-based index/ordinal from the harness's own transcript JSON. */
  index?: number;
  /** Epoch milliseconds observed by proxy or harness transcript JSON. */
  tsMs?: number;
};

/**
 * Single Lens helper interpreting Nexus's unified delivery-confirmation signal (T-1786).
 *
 * Nexus owns delivery confirmation using its own signals (proxy first, else harness
 * transcript JSON). Lens treats any non-failed Nexus confirmation (`proxy` or `transcript`)
 * or PACT recording as confirmed — replacing per-harness special cases and the T-1287
 * `exact.state === "completed"` gate.
 */
export function isNexusDeliveryConfirmed(
  event: NexusDeliveryStatusEvent | undefined | null,
): boolean {
  if (!event || event.state === "failed") return false;
  if (event.confirmed === true) return true;
  if (event.confirmedBy === "proxy" || event.confirmedBy === "transcript") return true;
  return (
    event.kind === "input_seen" ||
    event.kind === "transcript_seen" ||
    event.kind === "hook_seen" ||
    event.kind === "pact_recorded" ||
    event.state === "in_context"
  );
}

/** Resolve the canonical delivery tier from a Nexus `delivery_status` event. */
export function nexusConfirmationTier(
  event: NexusDeliveryStatusEvent | undefined | null,
): NexusDeliveryConfirmationTier | undefined {
  if (!event || event.state === "failed") return undefined;
  if (event.state === "in_context" || event.kind === "pact_recorded" || event.tier === "pact") {
    return "pact";
  }
  if (event.confirmedBy === "proxy" || event.tier === "proxy" || event.kind === "input_seen") {
    return "proxy";
  }
  if (
    event.confirmedBy === "transcript" ||
    event.tier === "transcript" ||
    event.kind === "transcript_seen"
  ) {
    return "transcript";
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
  const raw = event.nativePosition;
  const index =
    typeof raw?.index === "number" && Number.isFinite(raw.index) && raw.index >= 0
      ? raw.index
      : undefined;
  const tsMs =
    typeof raw?.tsMs === "number" && Number.isFinite(raw.tsMs) && raw.tsMs > 0
      ? raw.tsMs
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
 * Single Lens PACT-first ordering rule (T-1786):
 * Any rows carrying PACT `evidence` from the same `fileIdentity` are ordered strictly by
 * PACT `(entry.revision, entry.ordinal)`. Non-evidence rows stay in their relative slots.
 */
export function sortRecordedRowsByPactOrder(
  rows: readonly NexusConversationRow[],
): NexusConversationRow[] {
  if (rows.length <= 1) return [...rows];

  const slotsByFile = new Map<string, number[]>();
  for (let i = 0; i < rows.length; i += 1) {
    const ev = rows[i]!.evidence;
    const file = ev?.nativeVersion?.fileIdentity;
    if (!file || !ev?.entry) continue;
    let slots = slotsByFile.get(file);
    if (!slots) {
      slots = [];
      slotsByFile.set(file, slots);
    }
    slots.push(i);
  }

  let changed = false;
  const result = [...rows];
  for (const slots of slotsByFile.values()) {
    if (slots.length <= 1) continue;
    let alreadySorted = true;
    for (let k = 1; k < slots.length; k += 1) {
      const prev = result[slots[k - 1]!]!.evidence!.entry;
      const cur = result[slots[k]!]!.evidence!.entry;
      if (prev.revision > cur.revision || (prev.revision === cur.revision && prev.ordinal > cur.ordinal)) {
        alreadySorted = false;
        break;
      }
    }
    if (alreadySorted) continue;
    changed = true;
    const sorted = slots
      .map((slot) => result[slot]!)
      .sort((a, b) => {
        const ea = a.evidence!.entry;
        const eb = b.evidence!.entry;
        return ea.revision - eb.revision || ea.ordinal - eb.ordinal;
      });
    for (let k = 0; k < slots.length; k += 1) {
      result[slots[k]!] = sorted[k]!;
    }
  }
  return changed ? result : [...rows];
}

/**
 * Compute the insertion index for a pre-PACT outgoing row (before PACT has recorded it).
 *
 * Priority:
 * 1. If an anchor marker from pre-send history is present AND no newer replies were
 *    injected ahead of it via stale re-anchoring, insert right after the last matching anchor.
 * 2. Otherwise, when Nexus supplied a `nativePosition.tsMs` (or the row has a valid `when`),
 *    place it chronologically before the first row with a strictly greater timestamp so an
 *    older sent message NEVER jumps to the bottom after later replies.
 * 3. Fall back to the tail (or head if the lane was empty at send time).
 */
export function resolvePrePactInsertIndex(
  rows: readonly NexusConversationRow[],
  post: NexusConversationRow,
  options: {
    nativePosition?: NexusNativeDeliveryPosition;
    anchors?: readonly string[];
    rowMarkers: (row: NexusConversationRow) => readonly string[];
    localKeys: ReadonlySet<string>;
  },
): number {
  const { nativePosition, anchors = [], rowMarkers, localKeys } = options;

  // 1. Nexus native position (`tsMs`) wins over stale pre-send anchor markers:
  //    places older messages before later replies AND places queued messages after
  //    replies that finished before Nexus confirmed delivery.
  const nexusTs =
    typeof nativePosition?.tsMs === "number" && Number.isFinite(nativePosition.tsMs) && nativePosition.tsMs > 0
      ? nativePosition.tsMs
      : null;

  let position: number;
  if (nexusTs !== null && rows.length > 0) {
    const firstLater = rows.findIndex(
      (row) => Number.isFinite(row.when) && row.when > 0 && row.when > nexusTs,
    );
    position = firstLater >= 0 ? firstLater : rows.length;
  } else {
    let anchorIdx = -1;
    if (anchors.length > 0) {
      for (let i = rows.length - 1; i >= 0; i -= 1) {
        const markers = rowMarkers(rows[i]!);
        if (markers.some((m) => anchors.includes(m))) {
          anchorIdx = i;
          break;
        }
      }
    }
    if (anchorIdx >= 0) {
      position = anchorIdx + 1;
    } else if (Number.isFinite(post.when) && post.when > 0 && rows.length > 0) {
      const firstLater = rows.findIndex(
        (row) => Number.isFinite(row.when) && row.when > 0 && row.when > post.when,
      );
      position = firstLater >= 0 ? firstLater : rows.length;
    } else {
      position = anchors.length === 0 ? 0 : rows.length;
    }
  }

  while (position < rows.length && localKeys.has(rows[position]!.key)) {
    position += 1;
  }
  return position;
}
