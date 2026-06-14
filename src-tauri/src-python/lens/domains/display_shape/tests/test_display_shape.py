"""Phase 2: display-shape broker round-trip against DisplayShapeService (no egregore)."""
import asyncio
from pathlib import Path

import pytest

from lens.domains.display_shape.service import DisplayShapeService
from lens.runtime.command import _REGISTRY
from lens.schemas import (
    GetDisplayWindowArgs,
    HydratePactViewportArgs,
    IndexDisplayShapeArgs,
    RecordLayoutMeasurementInput,
    RecordLayoutMeasurementsArgs,
)
from lens.stores.display_shape import DisplayShapeStore


def fake_projection(session_id: str = "s1") -> dict:
    return {
        "schema": "lens.ui_projection.v1",
        "session_id": session_id,
        "branch_id": session_id,
        "cycle": 4,
        "revision": 7,
        "head": {"pact_path": "/sessions/s1/pact/session.pact", "created_at_ms": 123},
        "chat_rows": [
            {"id": "m_user", "role": "user", "content": "hello there", "timestamp": 1000},
            {"id": "m_reasoning", "role": "assistant", "content": "cot", "timestamp": 1100, "renderKind": "provider_reasoning"},
            {"id": "m_assistant", "role": "assistant", "content": "the answer", "timestamp": 1200},
        ],
        "tool_rows": [
            {"id": "tool_1", "name": "shell_execute", "params": {"command": "ls"}, "result": "file.txt", "status": "done", "timestamp": 1150, "anchorMessageCount": 2},
        ],
        "context": {"message_turn_first_seen": {}, "indexes": {}, "warnings": []},
        "related_branches": [],
    }


class _Handle:
    pass


@pytest.fixture
def svc(tmp_path, monkeypatch):
    mod = "lens.domains.display_shape.service"
    monkeypatch.setattr(f"{mod}.lens_ui_projection_from_artifacts", lambda sid, **_: fake_projection(sid))
    monkeypatch.setattr(f"{mod}.install_frontend_log_handler", lambda *a, **k: None)
    monkeypatch.setattr(f"{mod}.emit_change", lambda *a, **k: None)
    return DisplayShapeService(store=DisplayShapeStore(Path(tmp_path) / "ds.sqlite3"))


def test_registers_namespace(tmp_path):
    DisplayShapeService(store=DisplayShapeStore(Path(tmp_path) / "r.sqlite3"))
    assert {"display_shape.index", "display_shape.window", "display_shape.hydrate", "display_shape.measure"} <= set(_REGISTRY)


def test_index_window_hydrate_measure(svc):
    loop = asyncio.new_event_loop()
    idx = loop.run_until_complete(svc.index(IndexDisplayShapeArgs(session_id="s1"), _Handle()))
    assert idx.row_count == 4
    assert idx.pact_head_id == "s1|cycle=4|rev=7"
    assert idx.reused is False

    win = loop.run_until_complete(
        svc.window(GetDisplayWindowArgs(session_id="s1", layout_context_key="w:768"), _Handle())
    )
    assert win.total_rows == 4 and win.shape_revision == idx.shape_revision
    assert win.pact_viewport_selector.startswith("lens-broker://")

    contents = loop.run_until_complete(
        svc.hydrate(HydratePactViewportArgs(session_id="s1", selector=win.pact_viewport_selector), _Handle())
    )
    assert contents.contents_by_node_id and contents.pact_head_id == "s1|cycle=4|rev=7"

    target = win.rows[0].row_id
    rec = loop.run_until_complete(
        svc.measure(
            RecordLayoutMeasurementsArgs(
                session_id="s1",
                layout_context_key="w:768",
                measurements=[RecordLayoutMeasurementInput(row_id=target, row_kind="message", measured_width=700, measured_height=44)],
            ),
            _Handle(),
        )
    )
    assert rec.recorded == 1
