// Wire + render types for the SQLite display-shape broker.
//
// PACT owns content and semantic truth. The broker owns only the display
// skeleton (row identity/order/kind/hierarchy), projection revision
// bookkeeping, viewport windows, and layout memory. These types mirror the
// Python Pydantic schemas in `lens/schemas.py` — keep them aligned.

// --- Wire shapes (frontend ↔ Python) ---------------------------------------

export interface DisplayShapeRow {
  row_id: string;
  row_kind: string;
  pact_node_id?: string | null;
  parent_row_id?: string | null;
  order_key: string;
  depth: number;
  // SQLite stores 0/1; treated as boolean at the render layer.
  collapsed: number;
  hidden_by_row_id?: string | null;
}

export interface LayoutMeasurement {
  row_id: string;
  row_kind: string;
  measured_width: number;
  measured_height: number;
  measured_at_ms: number;
}

export interface DisplayWindowAnchor {
  row_id?: string | null;
  order_key?: string | null;
  offset?: number | null;
}

export type DisplayWindowDirection = "before" | "after" | "around";

export interface DisplayShapeRevisionResult {
  session_id: string;
  shape_revision: string;
  pact_head_id: string;
  pact_revision?: string | null;
  row_count: number;
  indexed_at_ms: number;
  reused: boolean;
}

export interface DisplayWindowResult {
  session_id: string;
  shape_revision: string;
  pact_head_id: string;
  rows: DisplayShapeRow[];
  visible_start_order_key: string;
  visible_end_order_key: string;
  padded_start_order_key: string;
  padded_end_order_key: string;
  pact_viewport_selector: string;
  layout_measurements: Record<string, LayoutMeasurement>;
  total_rows: number;
  has_before: boolean;
  has_after: boolean;
}

export interface HydratePactViewportResult {
  selector: string;
  pact_head_id: string;
  contents_by_node_id: Record<string, unknown>;
}

export interface RecordLayoutMeasurementInput {
  row_id: string;
  row_kind: string;
  measured_width: number;
  measured_height: number;
}

export interface RecordLayoutResult {
  session_id: string;
  layout_context_key: string;
  recorded: number;
}

// Emitted by the backend after `index_display_shape` writes a revision.
export interface DisplayShapeUpdatedPayload {
  session_id: string;
  shape_revision: string;
  pact_head_id: string;
  row_count: number;
  reused: boolean;
}

// A delivery gap invalidates mounted projections, not a backend revision.
export type DisplayShapeUpdatedNotice = DisplayShapeUpdatedPayload | {
  resync: true;
  reason: string;
};

// --- Render-side shapes -----------------------------------------------------
//
// Render state splits into a committed broker shape (skeleton + hydrated PACT
// content for the current viewport) and a live in-memory overlay owned by the
// UI for the running turn. This module only models the committed side.

export interface CommittedDisplayShape {
  sessionId: string;
  shapeRevision: string;
  pactHeadId: string;
  rows: DisplayShapeRow[];
  contentsByNodeId: Record<string, unknown>;
  visibleStartOrderKey: string;
  visibleEndOrderKey: string;
  paddedStartOrderKey: string;
  paddedEndOrderKey: string;
  pactViewportSelector: string;
  layoutMeasurements: Record<string, LayoutMeasurement>;
  totalRows: number;
  hasBefore: boolean;
  hasAfter: boolean;
}

// One display row joined with its PACT content (when hydrated).
export interface MergedDisplayRow {
  rowId: string;
  rowKind: string;
  pactNodeId: string | null;
  parentRowId: string | null;
  orderKey: string;
  depth: number;
  collapsed: boolean;
  hiddenByRowId: string | null;
  // PACT-owned content for this node, or null when not hydrated/available.
  content: unknown | null;
}

// --- Debug / Diff (Pact Head vs Broker) ------------------------------------

export interface DisplayShapeDiffRow {
  rowId: string;
  rowKind?: string | null;
  orderKey?: string | null;
}

export interface DisplayShapeKindMismatch {
  rowId: string;
  brokerKind: string;
  pactKind: string;
}

export interface DisplayShapeDiff {
  // In PACT projection but missing from the broker shape.
  missingRows: DisplayShapeDiffRow[];
  // In broker shape but absent from the latest PACT projection.
  extraRows: DisplayShapeDiffRow[];
  // Present in both but at a different ordinal position.
  orderMismatches: DisplayShapeDiffRow[];
  // Present in both but with a different row kind.
  kindMismatches: DisplayShapeKindMismatch[];
  // Hydrated padded rows whose PACT content was not returned.
  contentMisses: DisplayShapeDiffRow[];
  // Broker shape revision lag vs the live PACT head id.
  brokerHeadId: string;
  pactHeadId: string;
  revisionLag: boolean;
}
