"""Display shape broker wire shapes.

SQLite is a thin broker for display shape, paging, and layout memory. PACT
stays the source of truth for content; these schemas never carry message
text, tool payloads, reasoning, or scaffold content.
"""

from __future__ import annotations

from typing import Any

from pydantic import BaseModel


class IndexDisplayShapeArgs(BaseModel):
    session_id: str | None = None
    pact_head_id: str | None = None
    force: bool = False


class DisplayShapeRevisionResult(BaseModel):
    session_id: str
    shape_revision: str
    pact_head_id: str
    pact_revision: str | None = None
    row_count: int = 0
    indexed_at_ms: int = 0
    reused: bool = False


class DisplayShapeRow(BaseModel):
    row_id: str
    row_kind: str
    pact_node_id: str | None = None
    parent_row_id: str | None = None
    order_key: str
    depth: int = 0
    collapsed: int = 0
    hidden_by_row_id: str | None = None


class DisplayWindowAnchor(BaseModel):
    row_id: str | None = None
    order_key: str | None = None
    offset: int | None = None


class GetDisplayWindowArgs(BaseModel):
    session_id: str | None = None
    anchor: DisplayWindowAnchor | None = None
    direction: str = "around"
    visible_limit: int = 60
    overscan_before: int = 40
    overscan_after: int = 40
    layout_context_key: str = "default"


class LayoutMeasurement(BaseModel):
    row_id: str
    row_kind: str
    measured_width: int
    measured_height: int
    measured_at_ms: int = 0


class DisplayWindowResult(BaseModel):
    session_id: str
    shape_revision: str
    pact_head_id: str
    rows: list[DisplayShapeRow] = []
    visible_start_order_key: str = ""
    visible_end_order_key: str = ""
    padded_start_order_key: str = ""
    padded_end_order_key: str = ""
    pact_viewport_selector: str = ""
    layout_measurements: dict[str, LayoutMeasurement] = {}
    total_rows: int = 0
    has_before: bool = False
    has_after: bool = False


class HydratePactViewportArgs(BaseModel):
    session_id: str | None = None
    selector: str
    shape_revision: str | None = None


class HydratePactViewportResult(BaseModel):
    selector: str
    pact_head_id: str
    contents_by_node_id: dict[str, Any] = {}


class RecordLayoutMeasurementInput(BaseModel):
    row_id: str
    row_kind: str
    measured_width: int
    measured_height: int


class RecordLayoutMeasurementsArgs(BaseModel):
    session_id: str | None = None
    layout_context_key: str
    measurements: list[RecordLayoutMeasurementInput] = []


class RecordLayoutResult(BaseModel):
    session_id: str
    layout_context_key: str
    recorded: int = 0
