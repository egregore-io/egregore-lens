import json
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
        self.selector_calls: list[str] = []
        self.field_calls: list[tuple[str, str]] = []
        self.metadata = []
        self.nodes = {}
        for turn in engine.pages[path.name]:
            for node in [turn, *turn.get("children", [])]:
                self.nodes[node["id"]] = node
                self.metadata.append({
                    "ordinal": len(self.metadata) + 1,
                    "component_id": node["id"],
                    "component_type": node["componentType"],
                    "parent_id": None if node is turn else turn["id"],
                    "tool_name": node.get("tool_name"),
                    "tool_call_id": node.get("tool_call_id"),
                    "success": node.get("success"),
                    "fields": [{"field": name, "is_json": name != "content"}
                               for name in ("parameters", "content") if name in node],
                })

    def search_selector_eligibility(self, selector, allow_expensive_selector=False):
        self.selector_calls.append(selector)
        assert allow_expensive_selector is False
        def matches(row):
            node = self.nodes[row["component_id"]]
            if selector == ".tool_result[success=false]":
                return node["componentType"] == "tool_result" and node.get("success") is False
            if selector == ".tool_call":
                return node["componentType"] == "tool_call"
            assert selector == ".tool_call+artifact"
            return node["componentType"] == "tool_call" and any(
                tag == "artifact" or tag.startswith("artifact:") for tag in node.get("tags", [])
            )
        ordinals = [row["ordinal"] for row in self.metadata if matches(row)]
        return {"eligible_ordinals": ordinals, "eligible_components": len(ordinals),
                "total_components": len(self.metadata) + 1, "execution_plan": "indexed_bitmap"}

    def search_source_page(self, after_ordinal=None, max_components=256, max_metadata_bytes=1048576):
        start = after_ordinal or 0
        rows = self.metadata[start:start + max_components]
        return {"components": rows, "total_components": len(self.metadata),
                "next_ordinal": start + len(rows) if start + len(rows) < len(self.metadata) else None}

    def read_search_field(self, locator, max_bytes):
        from pactree import PactNotFound
        key, field = locator["component_id"], locator["field"]
        self.field_calls.append((key, field))
        node = self.nodes[key]
        if field not in node:
            raise PactNotFound(f"component {key} has no field {field}")
        value = node[field]
        data = (value if isinstance(value, str) else json.dumps(value)).encode()
        offset = locator["offset"]
        end = min(offset + max_bytes, len(data))
        return {"locator": locator, "data": list(data[offset:end]),
                "next_offset": end if end < len(data) else None}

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
            if kwargs.get("mode") == "current_surface":
                payload.pop("children", None)
                payload["child_ids"] = child_ids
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
    monkeypatch,
) -> None:
    # message_surface supplies complete subtrees. Never require a separate
    # component reader, which can trigger full replay on older index layouts.
    monkeypatch.setattr(_ReadHandle, "component", None)
    _pact_file(tmp_path, "cashier")
    engine = _Engine(
        {
            "session.pact": [
                _text_turn("one", "message-1", "one", 1_000),
                _artifact_turn("two", "call-2", "/work/proof.ts", 2_000),
            ]
        }
    )

    result = session_transcript_page(engine, tmp_path, "cashier", limit=2)

    assert [event["role"] for event in result["events"]] == ["agent", "tool"]
    assert result["events"][0]["text"] == "one"
    assert result["events"][1]["tool"]["name"] == "Edit"
    assert result["source"] == "held_tree"
    assert result["fallback_used"] is False
    assert len(engine.component_calls) == 0
    assert len(engine.handles) == 1
    assert engine.handles[0].closed is True
    assert engine.handles[0].stream_calls[0]["mode"] == "message_surface"


def test_artifact_selection_reuses_one_snapshot_and_does_not_scan_messages(tmp_path: Path) -> None:
    _pact_file(tmp_path, "cashier")
    engine = _Engine(
        {
            "session.pact": [
                _artifact_turn("one", "call-1", "/work/one.ts", 1_000),
                _artifact_turn("two", "call-2", "/work/two.ts", 2_000),
            ]
        }
    )

    result = session_artifact_groups_paged(engine, tmp_path, "cashier", limit=20)

    assert result["total"] == 2
    assert result["groups"][0]["artifacts"][0]["name"] == "two.ts"
    assert len(engine.handles) == 1
    assert engine.handles[0].selector_calls == [".tool_call+artifact", ".tool_result[success=false]"]
    # Only canonical latest-turn identity needs one native tail metadata page.
    assert len(engine.handles[0].stream_calls) == 1
    assert engine.handles[0].stream_calls[0]["limit"] == 2
    assert engine.handles[0].stream_calls[0]["mode"] == "current_surface"
    assert engine.handles[0].stream_calls[0]["direction"] == "before"
    assert not engine.component_calls
    assert engine.handles[0].closed is True


def test_indexed_artifacts_skip_unrelated_payloads_and_failed_pairs(tmp_path: Path) -> None:
    _pact_file(tmp_path, "cashier")
    good = _artifact_turn("one", "same-id", "/work/needle.ts", 1000)
    failed = _artifact_turn("two", "same-id", "/work/failed.ts", 2000)
    # Distinct component identities but reused native tool ID: failure is scoped to its parent.
    failed["children"][0]["id"] = "failed-call"
    failed["children"][1]["id"] = "failed-result"
    failed["children"][1]["success"] = False
    engine = _Engine({"session.pact": [
        _text_turn("old", "unrelated", "huge historical prose", 1), good, failed,
        _text_turn("last", "latest", "no new artifact", 3000),
    ]})
    result = session_artifact_groups_paged(engine, tmp_path, "cashier", query="NEEDLE")
    assert result["total"] == 1
    assert result["groups"][0]["artifacts"] == []
    assert result["groups"][1]["artifacts"][0]["path"] == "/work/needle.ts"
    reads = engine.handles[0].field_calls
    assert ("call-same-id", "parameters") in reads
    assert not any(field in ("content", "result") for _, field in reads)
    assert not any(key in ("failed-call", "text-unrelated") for key, _ in reads)


def test_missing_indexed_api_fails_without_message_scan(tmp_path: Path, monkeypatch) -> None:
    _pact_file(tmp_path, "cashier")
    engine = _Engine({"session.pact": [_artifact_turn("one", "x", "/x", 1)]})
    monkeypatch.setattr(_ReadHandle, "search_selector_eligibility", None)
    with pytest.raises(RuntimeError, match="indexed.*search|search.*binding"):
        session_artifact_groups_paged(engine, tmp_path, "cashier")
    assert not engine.handles[0].stream_calls
    assert engine.handles[0].closed


@pytest.mark.parametrize("archived", [False, True])
def test_indexed_artifact_field_budget_is_not_silent_truncation(tmp_path: Path, archived: bool) -> None:
    _pact_file(tmp_path, "cashier")
    turn = _artifact_turn("one", "large", "/work/large.ts", 1000)
    turn["children"][0]["parameters"]["new_string"] = "x" * (1024 * 1024)
    if archived:
        _pact_file(tmp_path, "cashier", "session.archive.pact")
    engine = _Engine({"session.pact": [] if archived else [turn],
                      "session.archive.pact": [turn]})
    with pytest.raises(RuntimeError, match="field parameters exceeds its read budget"):
        session_artifact_groups_paged(engine, tmp_path, "cashier")
    assert all(handle.closed for handle in engine.handles)


def test_indexed_artifact_external_refs_do_not_load_large_parameters(tmp_path: Path) -> None:
    _pact_file(tmp_path, "cashier")
    turn = _artifact_turn("one", "large", "/work/wrong.ts", 1000)
    turn["children"][0]["parameters"]["new_string"] = "x" * (1024 * 1024)
    turn["children"][0]["external_refs"] = [{"path": "/work/right.ts", "role": "edited_file"}]
    engine = _Engine({"session.pact": [turn]})
    result = session_artifact_groups_paged(engine, tmp_path, "cashier")
    assert result["groups"][0]["artifacts"][0]["path"] == "/work/right.ts"
    assert not any(field == "parameters" for _, field in engine.handles[0].field_calls)


def test_indexed_archived_untagged_tools_and_limit_preserve_total(tmp_path: Path) -> None:
    _pact_file(tmp_path, "cashier")
    _pact_file(tmp_path, "cashier", "session.archive.pact")
    old = _artifact_turn("old", "archived", "/work/old.ts", 1000)
    old["children"][0].pop("tags")
    untagged_current = _artifact_turn("skip", "not-tagged", "/work/skip.ts", 3000)
    untagged_current["children"][0].pop("tags")
    engine = _Engine({
        "session.pact": [_artifact_turn("new", "current", "/work/new.ts", 2000), untagged_current],
        "session.archive.pact": [old],
    })
    result = session_artifact_groups_paged(engine, tmp_path, "cashier", limit=1)
    assert result["total"] == 2
    assert result["groups"][0]["artifacts"] == []
    assert result["groups"][1]["artifacts"][0]["path"] == "/work/new.ts"
    assert all(handle.closed for handle in engine.handles)


def test_unsupported_selector_is_not_reported_as_empty(tmp_path: Path, monkeypatch) -> None:
    _pact_file(tmp_path, "cashier")
    engine = _Engine({"session.pact": [_artifact_turn("one", "x", "/x", 1)]})
    monkeypatch.setattr(_ReadHandle, "search_selector_eligibility", lambda *args, **kwargs: {
        "execution_plan": "unsupported_for_snapshot", "eligible_ordinals": []
    })
    with pytest.raises(RuntimeError, match="unsupported for this snapshot"):
        session_artifact_groups_paged(engine, tmp_path, "cashier")
    assert engine.handles[0].closed


def test_message_stream_failure_closes_handle_and_fails_loud(
    tmp_path: Path,
) -> None:
    _pact_file(tmp_path, "cashier")
    engine = _Engine(
        {"session.pact": [_text_turn("one", "message-1", "one", 1_000)]}
    )
    engine.fail_stream = True

    with pytest.raises(RuntimeError, match="message stream failed"):
        session_transcript_page(engine, tmp_path, "cashier", limit=1)

    assert engine.handles[0].closed is True


def test_active_placeholder_without_child_ids_is_ignored(tmp_path: Path) -> None:
    _pact_file(tmp_path, "cashier")
    engine = _Engine(
        {
            "session.pact": [
                {"id": "active", "componentType": "message_turn", "children": []},
                _text_turn("one", "message-1", "one", 1_000),
            ]
        }
    )

    result = session_transcript_page(engine, tmp_path, "cashier", limit=2)

    assert [event["text"] for event in result["events"]] == ["one"]


def test_adapter_ignores_pactbin1_files(tmp_path: Path) -> None:
    pact = _pact_file(tmp_path, "cashier")
    pact.write_bytes(b"PACTBIN1fixture")

    result = session_transcript_page(_Engine({}), tmp_path, "cashier")

    assert result["source"] == "none"
    assert result["events"] == []


def test_adapter_does_not_promote_an_archived_pactbin2_without_a_current_file(
    tmp_path: Path,
) -> None:
    current = _pact_file(tmp_path, "cashier")
    current.write_bytes(b"PACTBIN1fixture")
    _pact_file(tmp_path, "cashier", "session.experimental-v01.pact")

    result = session_transcript_page(
        _Engine({"session.experimental-v01.pact": [_text_turn("old", "m-old", "stale", 1)]}),
        tmp_path,
        "cashier",
    )

    assert result["source"] == "none"
    assert result["events"] == []


def test_artifacts_ignore_pactbin1_archives(tmp_path: Path) -> None:
    _pact_file(tmp_path, "cashier")
    legacy = tmp_path / "cashier" / "pact" / "session.pre-v0.1.pact"
    legacy.write_bytes(b"PACTBIN1fixture")
    engine = _Engine(
        {"session.pact": [_artifact_turn("one", "call-1", "/work/one.ts", 1_000)]}
    )

    result = session_artifact_groups_paged(engine, tmp_path, "cashier", limit=20)

    assert result["total"] == 1
    assert [handle.path.name for handle in engine.handles] == ["session.pact"]
