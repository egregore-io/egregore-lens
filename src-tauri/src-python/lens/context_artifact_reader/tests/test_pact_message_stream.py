from pathlib import Path

import pytest

from lens.context_artifact_reader import pact_projection as pp


def _write_pactbin2(root: Path, session_id: str) -> Path:
    pact_dir = root / session_id / "pact"
    pact_dir.mkdir(parents=True)
    path = pact_dir / "session.pact"
    path.write_bytes(b"PACTBIN2fixture")
    return path


def test_activity_surface_uses_indexed_message_window_without_full_projection(
    tmp_path,
    monkeypatch,
):
    session_id = "sess-message-window"
    pact_path = _write_pactbin2(tmp_path, session_id)
    stream_calls: list[dict] = []
    closed: list[bool] = []

    class Handle:
        def stream(self, **kwargs):
            stream_calls.append(kwargs)
            return {
                "schema": "pact.stream.v1",
                "mode": "message_surface",
                "source": "pact_file_index",
                "branch_id": "child-1",
                "head": {"root_id": "root-1", "revision": 9},
                "anchor": {"row_id": "node:turn-1", "seq": 1},
                "rows": [
                    {
                        "row_id": "node:turn-2",
                        "seq": 2,
                        "cursor": {
                            "row_id": "node:turn-2",
                            "seq": 2,
                            "revision": 9,
                        },
                        "payload": {
                            "id": "turn-2",
                            "componentType": "message_turn",
                            "role": "assistant",
                            "created_at_ms": 20,
                            "children": [
                                {
                                    "id": "text-2",
                                    "componentType": "text_content",
                                    "content": "bounded hello",
                                }
                            ],
                        },
                    }
                ],
                "cursors": {
                    "before": {"row_id": "node:turn-2", "seq": 2},
                    "after": {"row_id": "node:turn-2", "seq": 2},
                },
                "position": {
                    "start_index": 1,
                    "end_index": 1,
                    "total_rows": 3,
                    "estimated": False,
                },
                "has_before": True,
                "has_after": True,
            }

        def close(self):
            closed.append(True)

    open_calls: list[tuple[Path | str, str | None]] = []

    def fake_open(path: Path | str, branch_id: str | None = None):
        open_calls.append((path, branch_id))
        return Handle()

    monkeypatch.setattr(pp, "_open_pact_read_handle", fake_open)
    monkeypatch.setattr(
        pp,
        "lens_ui_projection_from_artifacts",
        lambda *_args, **_kwargs: pytest.fail("full projection must not run"),
    )

    result = pp.pact_stream_from_artifacts(
        session_id,
        sessions_root=tmp_path,
        agent_id="child-1",
        mode="activity_surface",
        anchor_row_id="node:turn-1",
        anchor_seq=1,
        direction="after",
        limit=7,
    )

    assert open_calls == [(pact_path, "child-1")]
    assert stream_calls == [
        {
            "mode": "message_surface",
            "anchor_row_id": "node:turn-1",
            "anchor_seq": 1,
            "direction": "after",
            "limit": 7,
        }
    ]
    assert closed == [True]
    assert result["mode"] == "activity_surface"
    assert result["engine_mode"] == "message_surface"
    assert result["head"]["pact_path"] == str(pact_path)
    assert result["cursors"]["after"] == {"row_id": "node:turn-2", "seq": 2}
    assert result["has_before"] is True
    assert result["has_after"] is True
    assert result["position"]["unit"] == "message_turn"
    assert len(result["rows"]) == 1
    assert result["rows"][0]["kind"] == "message"
    assert result["rows"][0]["seq"] == 2001
    assert result["rows"][0]["payload"]["message"]["content"] == "bounded hello"


def test_activity_surface_propagates_stale_message_cursor(tmp_path, monkeypatch):
    session_id = "sess-stale-message-window"
    _write_pactbin2(tmp_path, session_id)

    class Handle:
        def stream(self, **_kwargs):
            raise RuntimeError("stale cursor: row/seq mismatch")

        def close(self):
            pass

    monkeypatch.setattr(pp, "_open_pact_read_handle", lambda path, branch_id=None: Handle())
    monkeypatch.setattr(
        pp,
        "lens_ui_projection_from_artifacts",
        lambda *_args, **_kwargs: pytest.fail("stale cursor must not full-project"),
    )

    with pytest.raises(RuntimeError, match="stale cursor"):
        pp.pact_stream_from_artifacts(
            session_id,
            sessions_root=tmp_path,
            mode="activity_surface",
            anchor_row_id="node:missing",
            anchor_seq=4,
            direction="before",
            limit=80,
        )


def test_indexed_message_window_projects_tool_call_and_result(tmp_path, monkeypatch):
    session_id = "sess-message-tool-window"
    _write_pactbin2(tmp_path, session_id)

    class Handle:
        def stream(self, **_kwargs):
            return {
                "schema": "pact.stream.v1",
                "mode": "message_surface",
                "branch_id": "main",
                "head": {"root_id": "root-1", "revision": 4},
                "anchor": {},
                "rows": [
                    {
                        "row_id": "node:turn-4",
                        "seq": 4,
                        "payload": {
                            "id": "turn-4",
                            "componentType": "message_turn",
                            "role": "assistant",
                            "children": [
                                {
                                    "id": "call-1",
                                    "componentType": "tool_call",
                                    "tool_call_id": "tc-1",
                                    "tool_name": "shell_execute",
                                    "parameters": {"command": "pwd"},
                                    "created_at_ns": 4_000_000,
                                },
                                {
                                    "id": "result-1",
                                    "componentType": "tool_result",
                                    "tool_call_id": "tc-1",
                                    "content": "/workspace",
                                    "success": True,
                                    "created_at_ns": 5_000_000,
                                },
                            ],
                        },
                    }
                ],
                "cursors": {
                    "before": {"row_id": "node:turn-4", "seq": 4},
                    "after": {"row_id": "node:turn-4", "seq": 4},
                },
                "position": {"total_rows": 5},
                "has_before": True,
                "has_after": False,
            }

        def close(self):
            pass

    monkeypatch.setattr(pp, "_open_pact_read_handle", lambda path, branch_id=None: Handle())

    result = pp.pact_stream_from_artifacts(
        session_id,
        sessions_root=tmp_path,
        mode="activity_surface",
        direction="before",
        limit=1,
    )

    tool_rows = [row for row in result["rows"] if row["kind"] == "tool_call"]
    assert len(tool_rows) == 1
    tool = tool_rows[0]["payload"]["tool_call"]
    assert tool["id"] == "call-1"
    assert tool["toolCallId"] == "tc-1"
    assert tool["name"] == "shell_execute"
    assert tool["params"] == {"command": "pwd"}
    assert tool["result"] == "/workspace"
    assert tool["status"] == "done"
