from pathlib import Path

import pytest

from lens_nexus_plugin.pact.pactbin2_projection import (
    session_artifact_groups_paged,
    session_transcript_page,
)


def _text_turn(turn_id: str, message_id: str, text: str, when: int) -> dict:
    return {
        "id": f"turn-{turn_id}",
        "componentType": "message_turn",
        "role": "assistant",
        "created_at_ns": when * 1_000_000,
        "children": [
            {
                "id": f"text-{message_id}",
                "componentType": "text_content",
                "content": text,
                "aux": {
                    "message_id": message_id,
                    "turn_id": turn_id,
                    "when_ms": when,
                },
            }
        ],
    }


def _artifact_turn(turn_id: str, call_id: str, path: str, when: int) -> dict:
    return {
        "id": f"turn-{turn_id}",
        "componentType": "message_turn",
        "role": "assistant",
        "created_at_ns": when * 1_000_000,
        "children": [
            {
                "id": f"call-{call_id}",
                "componentType": "tool_call",
                "tool_call_id": call_id,
                "tool_name": "Edit",
                "parameters": {"file_path": path},
                "tags": ["artifact", "artifact:edit"],
                "aux": {"turn_id": turn_id, "when_ms": when},
            },
            {
                "id": f"result-{call_id}",
                "componentType": "tool_result",
                "tool_call_id": call_id,
                "success": True,
                "content": "ok",
            },
        ],
    }


class _ReadHandle:
    def __init__(self, engine: "_Engine", path: Path):
        self.engine = engine
        self.path = path
        self.closed = False
        self.stream_calls: list[dict] = []

    def stream(self, **kwargs):
        self.stream_calls.append(kwargs)
        if self.engine.fail_stream:
            raise RuntimeError("message stream failed")
        turns = self.engine.pages[self.path.name]
        anchor = kwargs.get("anchor_row_id")
        direction = kwargs.get("direction")
        if direction == "before":
            end = len(turns) if anchor is None else int(str(anchor).split("-")[-1])
            start = max(0, end - int(kwargs["limit"]))
        else:
            start = 0 if anchor is None else int(str(anchor).split("-")[-1]) + 1
            end = min(len(turns), start + 1)
        rows = []
        for index, turn in enumerate(turns[start:end], start=start):
            child_ids = []
            for child in turn["children"]:
                child_id = child["id"]
                self.engine.components[child_id] = child
                child_ids.append(child_id)
            payload = dict(turn)
            rows.append(
                {
                    "row_id": f"row-{index}",
                    "seq": index,
                    "kind": "node",
                    "node_type": "message_turn",
                    "component_id": turn["id"],
                    "payload": payload,
                }
            )
        return {
            "schema": "pact.stream.v1",
            "source": "held_tree",
            "fallback_used": False,
            "rows": rows,
            "has_before": start > 0,
            "has_after": end < len(turns),
            "cursors": {
                "before": {"row_id": f"row-{start}", "seq": start}
                if rows
                else None,
                "after": {"row_id": f"row-{end - 1}", "seq": end - 1}
                if rows
                else None,
            },
            "position": {"total_rows": len(turns)},
            "head": {"schema": "pact.head.v1", "revision": 7},
        }

    def component(self, component_id: str):
        self.engine.component_calls.append(component_id)
        if component_id in self.engine.fail_components:
            raise RuntimeError("component hydration failed")
        return self.engine.components[component_id]

    def close(self):
        self.closed = True


class _Engine:
    def __init__(self, pages: dict[str, list[dict]]):
        self.pages = pages
        self.components: dict[str, dict] = {}
        self.component_calls: list[str] = []
        self.fail_components: set[str] = set()
        self.fail_stream = False
        self.handles: list[_ReadHandle] = []

    def open_handle(self, path: Path):
        handle = _ReadHandle(self, path)
        self.handles.append(handle)
        return handle


def _pact_file(root: Path, session: str, name: str = "session.pact") -> Path:
    path = root / session / "pact" / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(b"PACTBIN2fixture")
    return path


def test_transcript_hydrates_only_the_bounded_window_and_closes_handle(
    tmp_path: Path,
) -> None:
    _pact_file(tmp_path, "cody")
    engine = _Engine(
        {
            "session.pact": [
                _text_turn("one", "message-1", "one", 1_000),
                _artifact_turn("two", "call-2", "/work/proof.ts", 2_000),
            ]
        }
    )

    result = session_transcript_page(engine, tmp_path, "cody", limit=2)

    assert [event["role"] for event in result["events"]] == ["agent", "tool"]
    assert result["events"][0]["text"] == "one"
    assert result["events"][1]["tool"]["name"] == "Edit"
    assert result["source"] == "held_tree"
    assert result["fallback_used"] is False
    assert len(engine.component_calls) == 0
    assert len(engine.handles) == 1
    assert engine.handles[0].closed is True
    assert engine.handles[0].stream_calls[0]["mode"] == "message_surface"


def test_artifact_paging_reuses_one_snapshot_handle_per_pact(tmp_path: Path) -> None:
    _pact_file(tmp_path, "cody")
    engine = _Engine(
        {
            "session.pact": [
                _artifact_turn("one", "call-1", "/work/one.ts", 1_000),
                _artifact_turn("two", "call-2", "/work/two.ts", 2_000),
            ]
        }
    )

    result = session_artifact_groups_paged(engine, tmp_path, "cody", limit=20)

    assert result["total"] == 2
    assert result["groups"][0]["artifacts"][0]["name"] == "two.ts"
    assert len(engine.handles) == 1
    assert len(engine.handles[0].stream_calls) == 2
    assert all(
        call["mode"] == "message_surface"
        for call in engine.handles[0].stream_calls
    )
    assert engine.handles[0].closed is True


def test_message_stream_failure_closes_handle_and_fails_loud(
    tmp_path: Path,
) -> None:
    _pact_file(tmp_path, "cody")
    engine = _Engine(
        {"session.pact": [_text_turn("one", "message-1", "one", 1_000)]}
    )
    engine.fail_stream = True

    with pytest.raises(RuntimeError, match="message stream failed"):
        session_transcript_page(engine, tmp_path, "cody", limit=1)

    assert engine.handles[0].closed is True


def test_active_placeholder_without_child_ids_is_ignored(tmp_path: Path) -> None:
    _pact_file(tmp_path, "cody")
    engine = _Engine(
        {
            "session.pact": [
                {"id": "active", "componentType": "message_turn", "children": []},
                _text_turn("one", "message-1", "one", 1_000),
            ]
        }
    )

    result = session_transcript_page(engine, tmp_path, "cody", limit=2)

    assert [event["text"] for event in result["events"]] == ["one"]


def test_adapter_ignores_pactbin1_files(tmp_path: Path) -> None:
    pact = _pact_file(tmp_path, "cody")
    pact.write_bytes(b"PACTBIN1fixture")

    result = session_transcript_page(_Engine({}), tmp_path, "cody")

    assert result["source"] == "none"
    assert result["events"] == []


def test_adapter_does_not_promote_an_archived_pactbin2_without_a_current_file(
    tmp_path: Path,
) -> None:
    current = _pact_file(tmp_path, "cody")
    current.write_bytes(b"PACTBIN1fixture")
    _pact_file(tmp_path, "cody", "session.experimental-v01.pact")

    result = session_transcript_page(
        _Engine({"session.experimental-v01.pact": [_text_turn("old", "m-old", "stale", 1)]}),
        tmp_path,
        "cody",
    )

    assert result["source"] == "none"
    assert result["events"] == []


def test_artifacts_ignore_pactbin1_archives(tmp_path: Path) -> None:
    _pact_file(tmp_path, "cody")
    legacy = tmp_path / "cody" / "pact" / "session.pre-v0.1.pact"
    legacy.write_bytes(b"PACTBIN1fixture")
    engine = _Engine(
        {"session.pact": [_artifact_turn("one", "call-1", "/work/one.ts", 1_000)]}
    )

    result = session_artifact_groups_paged(engine, tmp_path, "cody", limit=20)

    assert result["total"] == 1
    assert [handle.path.name for handle in engine.handles] == ["session.pact"]
