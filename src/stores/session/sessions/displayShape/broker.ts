// Broker-backed row source for the chat surface.
//
// This sits beside (not inside) the live overlay. It asks SQLite for the
// visible + padded window, asks PACT for content via one viewport selector,
// then joins shape + content into render rows. PACT projection refreshes
// should update this broker first, rather than calling `setMessages` directly.
//
// `displayShapeBrokerEnabled()` gates the broker-backed render path while the
// direct PACT projection path remains the default stable path.

import type { LensRuntimeContract } from "@/runtime";
import type {
  CommittedDisplayShape,
  DisplayShapeDiff,
  DisplayShapeKindMismatch,
  DisplayShapeRow,
  DisplayWindowAnchor,
  DisplayWindowDirection,
  MergedDisplayRow,
  RecordLayoutMeasurementInput,
} from "./types";

const BROKER_FLAG_KEY = "egregore.displayShapeBroker";

export function displayShapeBrokerEnabled(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.localStorage.getItem(BROKER_FLAG_KEY) === "true";
  } catch {
    return false;
  }
}

export function setDisplayShapeBrokerEnabled(enabled: boolean): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(BROKER_FLAG_KEY, enabled ? "true" : "false");
  } catch {
    // ignore storage failures (private mode, etc.)
  }
}

// Layout context bucket for layout memory. Old measurements stop being exact on
// resize/density/font change, so they are keyed by context and only used as a
// seed estimate, never as truth.
export function layoutContextKey(opts: {
  containerWidth: number;
  density: string;
  fontScale: number;
  collapsed?: boolean;
}): string {
  const widthBucket = Math.round(opts.containerWidth / 96) * 96;
  return [
    `w:${widthBucket}`,
    `density:${opts.density}`,
    `font:${opts.fontScale}`,
    `state:${opts.collapsed ? "collapsed" : "open"}`,
  ].join("|");
}

export interface LoadDisplayShapeParams {
  anchor?: DisplayWindowAnchor | null;
  direction?: DisplayWindowDirection;
  visibleLimit?: number;
  overscanBefore?: number;
  overscanAfter?: number;
  layoutContextKey?: string;
  // When false, skip PACT content hydration (skeleton-only, e.g. for fast
  // scroll-range estimation). Defaults to true.
  hydrate?: boolean;
  // Keep enabled for normal render reads so SQLite indexes the current PACT
  // head before a window is selected. Callers that are responding to an
  // already-indexed event can disable it to avoid redundant work.
  reindex?: boolean;
}

// Fetch the visible + padded window from SQLite and (optionally) hydrate PACT
// content for the whole window in one batch.
export async function loadCommittedShape(
  sessionId: string,
  runtime: LensRuntimeContract,
  params: LoadDisplayShapeParams = {},
): Promise<CommittedDisplayShape> {
  if (params.reindex !== false) {
    await runtime.display.indexDisplayShape(sessionId);
  }

  const window = await runtime.display.getWindow(sessionId, {
    anchor: params.anchor ?? null,
    direction: params.direction ?? "around",
    visible_limit: params.visibleLimit ?? 60,
    overscan_before: params.overscanBefore ?? 40,
    overscan_after: params.overscanAfter ?? 40,
    layout_context_key: params.layoutContextKey ?? "default",
  });

  let contentsByNodeId: Record<string, unknown> = {};
  if (params.hydrate !== false && window.pact_viewport_selector) {
    const hydrated = await runtime.display.hydratePactViewport(
      window.pact_viewport_selector,
      {
        session_id: sessionId,
        shape_revision: window.shape_revision,
      },
    );
    contentsByNodeId = hydrated.contents_by_node_id ?? {};
  }

  return {
    sessionId,
    shapeRevision: window.shape_revision,
    pactHeadId: window.pact_head_id,
    rows: window.rows,
    contentsByNodeId,
    visibleStartOrderKey: window.visible_start_order_key,
    visibleEndOrderKey: window.visible_end_order_key,
    paddedStartOrderKey: window.padded_start_order_key,
    paddedEndOrderKey: window.padded_end_order_key,
    pactViewportSelector: window.pact_viewport_selector,
    layoutMeasurements: window.layout_measurements ?? {},
    totalRows: window.total_rows,
    hasBefore: window.has_before,
    hasAfter: window.has_after,
  };
}

// Join the display skeleton with hydrated PACT content into render rows.
export function mergeDisplayShapeWithContents(
  shape: CommittedDisplayShape,
): MergedDisplayRow[] {
  return shape.rows.map((row) => ({
    rowId: row.row_id,
    rowKind: row.row_kind,
    pactNodeId: row.pact_node_id ?? null,
    parentRowId: row.parent_row_id ?? null,
    orderKey: row.order_key,
    depth: row.depth,
    collapsed: row.collapsed === 1,
    hiddenByRowId: row.hidden_by_row_id ?? null,
    content: row.pact_node_id
      ? shape.contentsByNodeId[row.pact_node_id] ?? null
      : null,
  }));
}

export async function recordWindowMeasurements(
  sessionId: string,
  runtime: LensRuntimeContract,
  layoutCtxKey: string,
  measurements: RecordLayoutMeasurementInput[],
): Promise<void> {
  if (!sessionId || measurements.length === 0) return;
  await runtime.display.recordLayoutMeasurements(
    sessionId,
    layoutCtxKey,
    measurements,
  );
}

// --- Diff: broker shape vs Pact head projection (debug "Diff" mode) --------

// `row_kind` is a refinement of the PACT row kind, so compare a normalized base
// kind to avoid false positives (e.g. provider_reasoning is still a message).
function baseKind(rowKind: string): string {
  switch (rowKind) {
    case "tool_call":
    case "tool_result":
      return rowKind;
    case "message":
    case "provider_reasoning":
    case "provider_reasoning_opaque":
    case "internal_thought":
    case "auxiliary_event":
    case "scaffold_event":
      return "message";
    default:
      return rowKind;
  }
}

export interface PactDiffRow {
  row_id: string;
  kind?: string | null;
}

export function computeDisplayShapeDiff(params: {
  brokerRows: DisplayShapeRow[];
  pactRows: PactDiffRow[];
  contentsByNodeId?: Record<string, unknown>;
  brokerHeadId: string;
  pactHeadId: string;
}): DisplayShapeDiff {
  const { brokerRows, pactRows, contentsByNodeId, brokerHeadId, pactHeadId } = params;

  const brokerIndex = new Map<string, number>();
  const brokerKind = new Map<string, string>();
  brokerRows.forEach((row, index) => {
    brokerIndex.set(row.row_id, index);
    brokerKind.set(row.row_id, row.row_kind);
  });

  const pactIndex = new Map<string, number>();
  const pactKind = new Map<string, string>();
  pactRows.forEach((row, index) => {
    pactIndex.set(row.row_id, index);
    if (row.kind) pactKind.set(row.row_id, row.kind);
  });

  const missingRows = pactRows
    .filter((row) => !brokerIndex.has(row.row_id))
    .map((row) => ({ rowId: row.row_id, rowKind: row.kind ?? null }));

  const extraRows = brokerRows
    .filter((row) => !pactIndex.has(row.row_id))
    .map((row) => ({ rowId: row.row_id, rowKind: row.row_kind, orderKey: row.order_key }));

  const orderMismatches = brokerRows
    .filter((row) => {
      const pIndex = pactIndex.get(row.row_id);
      const bIndex = brokerIndex.get(row.row_id);
      return pIndex !== undefined && bIndex !== undefined && pIndex !== bIndex;
    })
    .map((row) => ({ rowId: row.row_id, rowKind: row.row_kind, orderKey: row.order_key }));

  const kindMismatches: DisplayShapeKindMismatch[] = [];
  for (const row of brokerRows) {
    const pKind = pactKind.get(row.row_id);
    if (pKind && baseKind(row.row_kind) !== baseKind(pKind)) {
      kindMismatches.push({
        rowId: row.row_id,
        brokerKind: row.row_kind,
        pactKind: pKind,
      });
    }
  }

  const contentMisses = contentsByNodeId
    ? brokerRows
        .filter(
          (row) =>
            row.pact_node_id != null &&
            !(row.pact_node_id in contentsByNodeId),
        )
        .map((row) => ({ rowId: row.row_id, rowKind: row.row_kind, orderKey: row.order_key }))
    : [];

  return {
    missingRows,
    extraRows,
    orderMismatches,
    kindMismatches,
    contentMisses,
    brokerHeadId,
    pactHeadId,
    revisionLag: brokerHeadId !== pactHeadId,
  };
}
