"""Display-shape broker domain.

Projects the current PACT head into a display skeleton (SQLite-persisted), serves
windows, hydrates viewports from PACT, and records DOM layout measurements.

Reshaped from ``bridge_parts/display_shape.py``: ``session_manager().current_session_id``
→ ``self.store["current_session_id"]`` (cross-domain via shared state); the module-level
``DISPLAY_SHAPE_STORE`` singleton → an instance the service owns; the projection helpers
come from ``display_shape_projection`` + ``context_artifact_reader`` (the rendering layer).
"""

from __future__ import annotations

import logging
from typing import TYPE_CHECKING, Any

from lens.appspace import CACHE_ROOT, SESSIONS_ROOT
from lens.bridge_events import emit_change
from lens.context_artifact_reader import lens_ui_projection_from_artifacts
from lens.display_shape_projection import (
    build_display_shape_rows,
    build_viewport_selector,
    compute_pact_head_id,
    compute_shape_revision,
    contents_for_node_ids,
    parse_viewport_selector,
    select_node_ids_in_range,
    select_window,
    window_id_for,
)
from lens.log_bridge import install_frontend_log_handler
from lens.runtime.command import CommandService, register_command
from lens.schemas import (
    DisplayShapeRevisionResult,
    DisplayShapeRow,
    DisplayWindowResult,
    GetDisplayWindowArgs,
    HydratePactViewportArgs,
    HydratePactViewportResult,
    IndexDisplayShapeArgs,
    LayoutMeasurement,
    RecordLayoutMeasurementsArgs,
    RecordLayoutResult,
)
from lens.stores.display_shape import DisplayShapeStore

if TYPE_CHECKING:
    from pytauri import AppHandle

logger = logging.getLogger(__name__)


class DisplayShapeService(CommandService):
    name = "display_shape"

    def __init__(self, store: DisplayShapeStore | None = None) -> None:
        self._store = store or DisplayShapeStore(CACHE_ROOT / "display-shape.sqlite3")

    # --- helpers ---
    def _session_id(self, body_session_id: str | None) -> str:
        session_id = body_session_id or self.store.get("current_session_id")
        if not session_id:
            raise ValueError("a session_id is required")
        return str(session_id)

    def _index_for_session(self, session_id: str, *, force: bool = False) -> dict[str, Any]:
        projection = lens_ui_projection_from_artifacts(session_id, sessions_root=SESSIONS_ROOT)
        rows = build_display_shape_rows(projection, session_id=session_id)
        pact_revision = projection.get("revision")
        return self._store.index_shape(
            session_id=session_id,
            shape_revision=compute_shape_revision(rows),
            pact_head_id=compute_pact_head_id(projection),
            rows=rows,
            pact_revision=str(pact_revision) if pact_revision is not None else None,
            force=force,
        )

    # --- commands ---
    @register_command
    async def index(self, body: IndexDisplayShapeArgs, app_handle: "AppHandle") -> DisplayShapeRevisionResult:
        """Project the current PACT head into display shape and persist it.  wire: display_shape.index"""
        install_frontend_log_handler(app_handle)
        session_id = self._session_id(body.session_id)
        summary = self._index_for_session(session_id, force=body.force)
        if not summary["reused"] or body.force:
            emit_change(
                app_handle,
                "display_shape_updated",
                {
                    "session_id": session_id,
                    "shape_revision": summary["shape_revision"],
                    "pact_head_id": summary["pact_head_id"],
                    "row_count": summary["row_count"],
                    "reused": summary["reused"],
                },
            )
        return DisplayShapeRevisionResult(
            session_id=session_id,
            shape_revision=summary["shape_revision"],
            pact_head_id=summary["pact_head_id"],
            pact_revision=summary["pact_revision"],
            row_count=summary["row_count"],
            indexed_at_ms=summary["indexed_at_ms"],
            reused=summary["reused"],
        )

    @register_command
    async def window(self, body: GetDisplayWindowArgs, app_handle: "AppHandle") -> DisplayWindowResult:
        """Return the visible + padded window and one viewport selector.  wire: display_shape.window"""
        install_frontend_log_handler(app_handle)
        session_id = self._session_id(body.session_id)
        revision = self._store.latest_revision(session_id)
        if revision is None:  # lazy index — usable standalone without a prior index call
            summary = self._index_for_session(session_id)
            revision = self._store.get_revision(session_id, summary["shape_revision"])
        if revision is None:
            return DisplayWindowResult(session_id=session_id, shape_revision="", pact_head_id="unknown")

        shape_revision = revision["shape_revision"]
        pact_head_id = revision["pact_head_id"]
        rows = self._store.list_rows(session_id, shape_revision)
        anchor = body.anchor.model_dump() if body.anchor is not None else None
        win = select_window(
            rows,
            anchor=anchor,
            direction=body.direction,
            visible_limit=body.visible_limit,
            overscan_before=body.overscan_before,
            overscan_after=body.overscan_after,
        )
        selector = build_viewport_selector(
            session_id=session_id,
            pact_head_id=pact_head_id,
            padded_start_order_key=win["padded_start_order_key"],
            padded_end_order_key=win["padded_end_order_key"],
        )
        if win["padded_row_count"]:
            self._store.upsert_window(
                session_id=session_id,
                shape_revision=shape_revision,
                window_id=window_id_for(win["padded_start_order_key"], win["padded_end_order_key"]),
                start_order_key=win["visible_start_order_key"],
                end_order_key=win["visible_end_order_key"],
                padded_start_order_key=win["padded_start_order_key"],
                padded_end_order_key=win["padded_end_order_key"],
                pact_viewport_selector=selector,
                row_count=win["visible_row_count"],
                padded_row_count=win["padded_row_count"],
            )
        padded_rows = win["rows"]
        row_ids = [str(row.get("row_id")) for row in padded_rows]
        measurements = self._store.get_layout_measurements(
            session_id, body.layout_context_key, row_ids=row_ids or None
        )
        return DisplayWindowResult(
            session_id=session_id,
            shape_revision=shape_revision,
            pact_head_id=pact_head_id,
            rows=[DisplayShapeRow(**row) for row in padded_rows],
            visible_start_order_key=win["visible_start_order_key"],
            visible_end_order_key=win["visible_end_order_key"],
            padded_start_order_key=win["padded_start_order_key"],
            padded_end_order_key=win["padded_end_order_key"],
            pact_viewport_selector=selector,
            layout_measurements={
                row_id: LayoutMeasurement(
                    row_id=v["row_id"],
                    row_kind=v["row_kind"],
                    measured_width=v["measured_width"],
                    measured_height=v["measured_height"],
                    measured_at_ms=v["measured_at_ms"],
                )
                for row_id, v in measurements.items()
            },
            total_rows=len(rows),
            has_before=win["has_before"],
            has_after=win["has_after"],
        )

    @register_command
    async def hydrate(self, body: HydratePactViewportArgs, app_handle: "AppHandle") -> HydratePactViewportResult:
        """Hydrate PACT content for one padded viewport selector.  wire: display_shape.hydrate"""
        install_frontend_log_handler(app_handle)
        parsed = parse_viewport_selector(body.selector)
        session_id = self._session_id(body.session_id or parsed.get("session_id"))
        projection = lens_ui_projection_from_artifacts(session_id, sessions_root=SESSIONS_ROOT)
        shape_rows = build_display_shape_rows(projection, session_id=session_id)
        node_ids = select_node_ids_in_range(
            shape_rows,
            start_order_key=parsed.get("padded_start_order_key") or "",
            end_order_key=parsed.get("padded_end_order_key") or "",
        )
        return HydratePactViewportResult(
            selector=body.selector,
            pact_head_id=compute_pact_head_id(projection),
            contents_by_node_id=contents_for_node_ids(projection, node_ids=node_ids),
        )

    @register_command
    async def measure(self, body: RecordLayoutMeasurementsArgs, app_handle: "AppHandle") -> RecordLayoutResult:
        """Persist DOM-measured layout facts keyed by layout context.  wire: display_shape.measure"""
        install_frontend_log_handler(app_handle)
        session_id = self._session_id(body.session_id)
        recorded = self._store.record_layout_measurements(
            session_id=session_id,
            layout_context_key=body.layout_context_key,
            measurements=[m.model_dump() for m in body.measurements],
        )
        return RecordLayoutResult(
            session_id=session_id, layout_context_key=body.layout_context_key, recorded=recorded
        )
