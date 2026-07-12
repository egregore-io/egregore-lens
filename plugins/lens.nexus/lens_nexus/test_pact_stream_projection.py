from pathlib import Path

from lens_nexus.pact_stream_projection import (
    session_artifact_groups_paged,
    session_transcript_page,
)


def _text_turn(turn_id: str, message_id: str, text: str, when: int) -> dict:
    return {
        "id": f"node-{message_id}",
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
        "id": f"node-{call_id}",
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
                "result": "ok",
            },
        ],
    }


class _Engine:
    def __init__(self, pages: dict[str, list[dict]]):
        self.pages = pages
        self.calls: list[dict] = []

    def stream_page(self, path: Path, **kwargs):
        self.calls.append({"path": Path(path).name, **kwargs})
        turns = self.pages[Path(path).name]
        anchor = kwargs.get("anchor_row_id")
        direction = kwargs.get("direction")
        if direction == "before":
            end = len(turns) if anchor is None else int(str(anchor).split("-")[-1])
            start = max(0, end - int(kwargs["limit"]))
        else:
            start = 0 if anchor is None else int(str(anchor).split("-")[-1]) + 1
            # Deliberately split artifact traversal across pages even though
            # the production page limit is large.
            end = min(len(turns), start + 1)
        rows = [
            {
                "row_id": f"row-{index}",
                "seq": index,
                "kind": "node",
                "node_type": "message_turn",
                "component_id": turn["id"],
                "payload": turn,
            }
            for index, turn in enumerate(turns[start:end], start=start)
        ]
        return {
            "schema": "pact.stream.v1",
            "source": "indexed_commit_overlay",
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
            "position": {
                "start_index": start,
                "end_index": max(start, end - 1),
                "total_rows": len(turns),
                "estimated": False,
            },
            "head": {
                "schema": "pact.head.v1",
                "root_id": "root",
                "branch_id": "main",
                "revision": 7,
            },
        }


def _pact_file(root: Path, session: str, name: str = "session.pact") -> Path:
    path = root / session / "pact" / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(b"PACTBIN1fixture")
    return path


def test_transcript_reads_exactly_one_native_cursor_page(tmp_path: Path) -> None:
    _pact_file(tmp_path, "cody")
    engine = _Engine(
        {
            "session.pact": [
                _text_turn("turn-1", "message-1", "one", 1_700_000_000_000),
                _text_turn("turn-2", "message-2", "two", 1_700_000_001_000),
            ]
        }
    )

    result = session_transcript_page(
        engine,
        tmp_path,
        "cody",
        anchor_row_id="row-1",
        anchor_seq=1,
        direction="before",
        limit=1,
    )

    assert [event["messageId"] for event in result["events"]] == ["message-1"]
    assert result["source"] == "indexed_commit_overlay"
    assert result["fallback_used"] is False
    assert result["has_after"] is True
    assert result["cursors"]["before"]["row_id"] == "row-0"
    assert len(engine.calls) == 1
    assert engine.calls[0] == {
        "path": "session.pact",
        "mode": "current_surface",
        "anchor_row_id": "row-1",
        "anchor_seq": 1,
        "direction": "before",
        "limit": 1,
    }


def test_artifacts_page_all_history_and_latest_tracks_completed_turn(
    tmp_path: Path,
) -> None:
    _pact_file(tmp_path, "cody")
    _pact_file(tmp_path, "cody", "session.legacy.pact")
    engine = _Engine(
        {
            "session.pact": [
                _artifact_turn("turn-1", "call-1", "/work/one.ts", 1_000),
                _artifact_turn("turn-1", "call-2", "/work/two.ts", 2_000),
                _text_turn("turn-2", "message-3", "artifact-free", 3_000),
            ],
            "session.legacy.pact": [
                _artifact_turn(
                    "archived-turn", "call-archive", "/archive/needle.md", 500
                )
            ],
        }
    )

    result = session_artifact_groups_paged(engine, tmp_path, "cody", limit=20)

    assert result["total"] == 3
    assert result["groups"][0] == {
        "id": "latest",
        "label": "LATEST",
        "turn": None,
        "artifacts": [],
    }
    assert {item["name"] for item in result["groups"][1]["artifacts"]} == {
        "one.ts",
        "two.ts",
        "needle.md",
    }
    assert len([call for call in engine.calls if call["path"] == "session.pact"]) == 3

    searched = session_artifact_groups_paged(
        engine, tmp_path, "cody", query="needle", limit=20
    )
    assert searched["total"] == 1
    assert searched["groups"][1]["artifacts"][0]["path"] == "/archive/needle.md"
