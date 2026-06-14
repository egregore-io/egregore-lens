"""Display-shape broker bridge shard.

These commands keep SQLite as a thin broker for display shape, paging, and
layout memory. PACT remains the source of truth: indexing derives only the
display skeleton from the current Lens UI projection, and hydration reads
content back from PACT for one padded viewport window at a time.

Loaded with the bridge shared namespace during the bridge-module migration, so
it still references bridge-level stores and schemas while session selection is
read through the appspace ``SessionManager``.
"""

from __future__ import annotations

import logging
from typing import Any, TYPE_CHECKING

from lens.appspace import SESSIONS_ROOT
from lens.bridge_events import emit_change as _emit_change
from lens.session_manager import session_manager
from lens.bridge_stores import DISPLAY_SHAPE_STORE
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

if TYPE_CHECKING:
    from pytauri import AppHandle

logger = logging.getLogger(__name__)


def _display_shape_session_id(body_session_id: str | None) -> str:
    session_id = body_session_id or session_manager().current_session_id
    if not session_id:
        raise ValueError("a session_id is required")
    return str(session_id)


def _index_display_shape_for_session(
    session_id: str,
    *,
    force: bool = False,
) -> dict[str, Any]:
    """Project the current PACT head into the display skeleton and persist it."""

    projection = lens_ui_projection_from_artifacts(
        session_id,
        sessions_root=SESSIONS_ROOT,
    )
    rows = build_display_shape_rows(projection, session_id=session_id)
    shape_revision = compute_shape_revision(rows)
    pact_head_id = compute_pact_head_id(projection)
    pact_revision = projection.get("revision")
    pact_revision = str(pact_revision) if pact_revision is not None else None

    summary = DISPLAY_SHAPE_STORE.index_shape(
        session_id=session_id,
        shape_revision=shape_revision,
        pact_head_id=pact_head_id,
        rows=rows,
        pact_revision=pact_revision,
        force=force,
    )
    return summary


async def index_display_shape(
    body: IndexDisplayShapeArgs,
    app_handle: AppHandle,
) -> DisplayShapeRevisionResult:
    """Read the current PACT head, project display shape only, and persist it."""

    install_frontend_log_handler(app_handle)
    session_id = _display_shape_session_id(body.session_id)
    summary = _index_display_shape_for_session(session_id, force=body.force)

    if not summary["reused"] or body.force:
        _emit_change(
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
    logger.info(
        "[display-shape] indexed session=%s revision=%s head=%s rows=%d reused=%s",
        session_id,
        summary["shape_revision"],
        summary["pact_head_id"],
        summary["row_count"],
        summary["reused"],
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


async def get_display_window(
    body: GetDisplayWindowArgs,
    app_handle: AppHandle,
) -> DisplayWindowResult:
    """Return the visible + padded display window and one viewport selector."""

    install_frontend_log_handler(app_handle)
    session_id = _display_shape_session_id(body.session_id)

    revision = DISPLAY_SHAPE_STORE.latest_revision(session_id)
    if revision is None:
        # Lazy index: the broker has not seen this session yet. Keep the
        # command usable standalone without requiring a prior index call.
        summary = _index_display_shape_for_session(session_id)
        revision = DISPLAY_SHAPE_STORE.get_revision(session_id, summary["shape_revision"])
    if revision is None:
        return DisplayWindowResult(
            session_id=session_id,
            shape_revision="",
            pact_head_id="unknown",
        )

    shape_revision = revision["shape_revision"]
    pact_head_id = revision["pact_head_id"]
    rows = DISPLAY_SHAPE_STORE.list_rows(session_id, shape_revision)

    anchor = body.anchor.model_dump() if body.anchor is not None else None
    window = select_window(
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
        padded_start_order_key=window["padded_start_order_key"],
        padded_end_order_key=window["padded_end_order_key"],
    )
    window_id = window_id_for(
        window["padded_start_order_key"],
        window["padded_end_order_key"],
    )
    if window["padded_row_count"]:
        DISPLAY_SHAPE_STORE.upsert_window(
            session_id=session_id,
            shape_revision=shape_revision,
            window_id=window_id,
            start_order_key=window["visible_start_order_key"],
            end_order_key=window["visible_end_order_key"],
            padded_start_order_key=window["padded_start_order_key"],
            padded_end_order_key=window["padded_end_order_key"],
            pact_viewport_selector=selector,
            row_count=window["visible_row_count"],
            padded_row_count=window["padded_row_count"],
        )

    padded_rows = window["rows"]
    row_ids = [str(row.get("row_id")) for row in padded_rows]
    measurements = DISPLAY_SHAPE_STORE.get_layout_measurements(
        session_id,
        body.layout_context_key,
        row_ids=row_ids or None,
    )

    return DisplayWindowResult(
        session_id=session_id,
        shape_revision=shape_revision,
        pact_head_id=pact_head_id,
        rows=[DisplayShapeRow(**row) for row in padded_rows],
        visible_start_order_key=window["visible_start_order_key"],
        visible_end_order_key=window["visible_end_order_key"],
        padded_start_order_key=window["padded_start_order_key"],
        padded_end_order_key=window["padded_end_order_key"],
        pact_viewport_selector=selector,
        layout_measurements={
            row_id: LayoutMeasurement(
                row_id=value["row_id"],
                row_kind=value["row_kind"],
                measured_width=value["measured_width"],
                measured_height=value["measured_height"],
                measured_at_ms=value["measured_at_ms"],
            )
            for row_id, value in measurements.items()
        },
        total_rows=len(rows),
        has_before=window["has_before"],
        has_after=window["has_after"],
    )


async def hydrate_pact_viewport(
    body: HydratePactViewportArgs,
    app_handle: AppHandle,
) -> HydratePactViewportResult:
    """Hydrate PACT content for one padded viewport selector.

    Content lives in PACT; this reads it back via the existing artifact reader.
    The interface is selector/window oriented from the start so per-row PACT
    selectors never become the hydration primitive.
    """

    install_frontend_log_handler(app_handle)
    parsed = parse_viewport_selector(body.selector)
    session_id = _display_shape_session_id(body.session_id or parsed.get("session_id"))

    projection = lens_ui_projection_from_artifacts(
        session_id,
        sessions_root=SESSIONS_ROOT,
    )
    pact_head_id = compute_pact_head_id(projection)

    shape_rows = build_display_shape_rows(projection, session_id=session_id)
    node_ids = select_node_ids_in_range(
        shape_rows,
        start_order_key=parsed.get("padded_start_order_key") or "",
        end_order_key=parsed.get("padded_end_order_key") or "",
    )
    contents = contents_for_node_ids(projection, node_ids=node_ids)

    logger.info(
        "[display-shape] hydrated session=%s nodes=%d selector=%s",
        session_id,
        len(contents),
        body.selector,
    )
    return HydratePactViewportResult(
        selector=body.selector,
        pact_head_id=pact_head_id,
        contents_by_node_id=contents,
    )


async def record_layout_measurements(
    body: RecordLayoutMeasurementsArgs,
    app_handle: AppHandle,
) -> RecordLayoutResult:
    """Persist DOM-measured layout facts keyed by layout context."""

    install_frontend_log_handler(app_handle)
    session_id = _display_shape_session_id(body.session_id)
    recorded = DISPLAY_SHAPE_STORE.record_layout_measurements(
        session_id=session_id,
        layout_context_key=body.layout_context_key,
        measurements=[m.model_dump() for m in body.measurements],
    )
    return RecordLayoutResult(
        session_id=session_id,
        layout_context_key=body.layout_context_key,
        recorded=recorded,
    )
