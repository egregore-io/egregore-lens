"""Recorder-to-reader cutover gates for canonical PACTBIN2 sessions."""

from __future__ import annotations

import asyncio
import json
import random
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

from lens_nexus_plugin.pact import pact_recorder as pact_recorder_module
from lens_nexus_plugin.pact.artifacts import session_artifact_groups
from lens_nexus_plugin.pact.pact_recorder import PactRecorder
from lens_nexus_plugin.pact.session_projection import session_transcript_rows


class _ForbiddenContextTree:
    @classmethod
    def from_file(cls, _path: Path):
        raise AssertionError("PACTBIN2 must not hydrate through ContextTree.from_file")


def _indexed_reader_engine():
    engine = pact_recorder_module._default_engine()
    return SimpleNamespace(
        open_handle=engine.open_handle,
        context=SimpleNamespace(
            base=SimpleNamespace(ContextTree=_ForbiddenContextTree),
        ),
    )


def test_recorder_pactbin2_roundtrips_through_indexed_readers(tmp_path: Path) -> None:
    recorder = PactRecorder(sessions_root=tmp_path)
    try:
        recorder.record_batch(
            "s_v2",
            [
                {
                    "id": "message-1",
                    "messageId": "message-1",
                    "role": "operator",
                    "when": 1_700_000_000_000,
                    "text": "inspect the proof",
                },
                {
                    "id": "tool:call-1",
                    "role": "tool",
                    "when": 1_700_000_000_500,
                    "text": "",
                    "tool": {
                        "id": "call-1",
                        "name": "Edit",
                        "status": "done",
                        "args": json.dumps({"file_path": "/work/proof.ts"}),
                        "result": "ok",
                    },
                },
            ],
            cursor="turn-1",
        )
        recorder.flush()

        path = tmp_path / "s_v2" / "pact" / "session.pact"
        assert path.read_bytes()[:8] == b"PACTBIN2"
        engine = _indexed_reader_engine()

        transcript = session_transcript_rows(engine, tmp_path, "s_v2")
        assert transcript["total"] == 2
        assert [row["role"] for row in transcript["events"]] == [
            "operator",
            "tool",
        ]

        artifacts = session_artifact_groups(engine, tmp_path, "s_v2")
        assert artifacts["total"] == 1
        assert artifacts["groups"][0]["artifacts"][0]["path"] == "/work/proof.ts"
    finally:
        recorder.stop()


def test_large_existing_pact_records_reopens_and_deduplicates(tmp_path: Path) -> None:
    import pactree

    path = tmp_path / "large-recording" / "pact" / "session.pact"
    path.parent.mkdir(parents=True)
    writer = pactree.open_append_writer(path, derived_depth=False)
    writer.append_batch({"source": "lens", "batch_id": "historical",
        "expected": writer.version(), "previous_checkpoint": None,
        "checkpoint": "turn-1", "messages": [
            {"row_id": "large", "role": "user", "aux": {},
             "parts": [{"componentType": "text_content", "content":
                        random.Random(19).randbytes(10 * 1024 * 1024).hex()}]},
            {"row_id": "historical", "role": "assistant", "aux": {},
             "parts": [{"componentType": "text_content", "content": "historical proof"}]},
        ]})
    writer.close()
    assert path.stat().st_size > 8 * 1024 * 1024

    row = {
        "id": "new-proof", "messageId": "new-proof", "role": "agent",
        "when": 1_700_000_000_000, "text": "newly recorded proof",
    }
    recorder = PactRecorder(sessions_root=tmp_path)
    try:
        recorder.record_batch("large-recording", [row], cursor="turn-2")
        recorder.flush(timeout=30)
        # Flush acknowledgement alone is not evidence of durable success.
        assert recorder.cursor("large-recording") == "turn-2"
    finally:
        recorder.stop()

    committed = path.stat()
    recorder = PactRecorder(sessions_root=tmp_path)
    try:
        recorder.record_batch("large-recording", [row], cursor="turn-2")
        recorder.flush(timeout=30)
        assert recorder.cursor("large-recording") == "turn-2"
    finally:
        recorder.stop()
    assert (path.stat().st_size, path.stat().st_mtime_ns) == (
        committed.st_size, committed.st_mtime_ns,
    )
    page = session_transcript_rows(
        _indexed_reader_engine(), tmp_path, "large-recording", limit=2,
    )
    assert [event["text"] for event in page["events"]] == [
        "historical proof", "newly recorded proof",
    ]
    assert page["events"][-1]["id"] == "new-proof"


def test_corrupt_pactbin2_archive_does_not_return_successful_partial_artifacts(tmp_path: Path) -> None:
    import pactree
    tree = pactree.ContextTree.with_id("corrupt-archive-case")
    path = tmp_path / "case" / "pact" / "session.pact"
    path.parent.mkdir(parents=True)
    tree.save(path)
    (path.parent / "session.corrupt.pact").write_bytes(b"PACTBIN2truncated")
    with pytest.raises(pactree.PactError):
        session_artifact_groups(pactree, tmp_path, "case")


def test_large_invalid_file_still_fails_native_validation_without_cursor_advance(tmp_path: Path) -> None:
    import pactree

    state = pact_recorder_module._SessionState(tmp_path / "invalid")
    path = state.pact_path
    path.parent.mkdir(parents=True)
    with path.open("wb") as handle:
        handle.write(b"PACTBIN2")
        handle.truncate(8 * 1024 * 1024 + 1)
    before = path.stat()
    try:
        with pytest.raises(pactree.PactError):
            state.ensure_tree(pact_recorder_module._default_engine())
        assert state.cursor is None
        assert state._staged_cleanup_failed is True
        assert not state.sidecar_path.exists()
        assert (path.stat().st_size, path.stat().st_mtime_ns) == (
            before.st_size, before.st_mtime_ns,
        )
    finally:
        state.close()


@pytest.mark.skipif(sys.platform != "linux", reason="Requires isolated reader budgets")
def test_large_artifact_search_uses_selectors_and_never_reads_message_bodies(tmp_path: Path) -> None:
    import pactree
    from pactree.components import TextContent, ToolCall, ToolResult
    from lens_nexus_plugin.pact.artifact_reader import session_artifact_groups_streamed

    path = tmp_path / "large-artifacts" / "pact" / "session.pact"
    path.parent.mkdir(parents=True)
    tree = pactree.ContextTree.with_id("large-artifacts")
    tree.add_message("assistant", [
        ToolCall(tool_call_id="good", tool_name="Edit",
                 parameters={"file_path": "/work/needle.ts", "new_string": "replacement"},
                 tags=["artifact:edit"], aux={"turn_id": "one", "when_ms": 1000}),
        ToolResult(tool_call_id="good", tool_name="Edit", success=True, content="ok"),
    ])
    tree.add_message("assistant", [
        ToolCall(tool_call_id="failed", tool_name="Write",
                 parameters={"file_path": "/work/failed.ts"}, tags=["artifact:write"]),
        ToolResult(tool_call_id="failed", tool_name="Write", success=False, content="failure"),
    ])
    # Huge newest text is deliberately unrelated to the artifact: even latest
    # grouping must use shallow metadata, not hydrate the newest message body.
    tree.add_message("assistant", TextContent(
        random.Random(9).randbytes(10 * 1024 * 1024).hex(), aux={"turn_id": "last"}
    ))
    tree.seal_staged("adhoc")
    tree.save(path)
    del tree
    assert path.stat().st_size > 8 * 1024 * 1024
    before = path.stat()
    fields = []

    class QueryOnlyHandle:
        def __init__(self, path):
            self.inner = pactree.open_handle(path)
        def search_selector_eligibility(self, *args, **kwargs):
            return self.inner.search_selector_eligibility(*args, **kwargs)
        def search_source_page(self, *args, **kwargs):
            return self.inner.search_source_page(*args, **kwargs)
        def read_search_field(self, locator, **kwargs):
            assert locator["field"] not in ("content", "result")
            fields.append(locator["field"])
            return self.inner.read_search_field(locator, **kwargs)
        def stream(self, **kwargs):
            assert kwargs["mode"] == "current_surface"
            assert kwargs["limit"] == 2
            return self.inner.stream(**kwargs)
        def close(self):
            self.inner.close()

    direct = session_artifact_groups(
        SimpleNamespace(open_handle=QueryOnlyHandle), tmp_path, "large-artifacts", query="NEEDLE"
    )
    assert direct["total"] == 1
    assert direct["groups"][0]["artifacts"] == []
    assert direct["groups"][1]["artifacts"][0]["path"] == "/work/needle.ts"
    assert direct["groups"][1]["artifacts"][0]["created_at_ms"] == 1000
    assert "parameters" in fields
    isolated = asyncio.run(session_artifact_groups_streamed(
        tmp_path, "large-artifacts", query="needle"
    ))
    assert isolated == direct
    assert (path.stat().st_size, path.stat().st_mtime_ns) == (before.st_size, before.st_mtime_ns)


@pytest.mark.skipif(
    sys.platform != "linux", reason="Large reader requires Linux resource limits"
)
def test_large_pactbin2_history_uses_native_pages_without_session_size_rejection(
    tmp_path: Path,
) -> None:
    from lens_nexus_plugin.pact.artifact_reader import (
        session_transcript_rows_streamed,
    )

    import pactree
    from pactree.components import TextContent

    path = tmp_path / "large" / "pact" / "session.pact"
    path.parent.mkdir(parents=True)
    # Native authoring creates a real file, without the recorder's per-row
    # input clamp. The selected newest page contains only the small message.
    tree = pactree.ContextTree.with_id("large-fixture")
    tree.add_message(
        "user", TextContent(random.Random(7).randbytes(10 * 1024 * 1024).hex())
    )
    tree.add_message("assistant", TextContent("middle proof"))
    tree.add_message("assistant", TextContent("newest proof"))
    tree.seal_staged("adhoc")
    tree.save(path)
    del tree
    assert path.stat().st_size > 8 * 1024 * 1024
    before = path.stat()
    page = asyncio.run(session_transcript_rows_streamed(tmp_path, "large", limit=1))
    assert [row["text"] for row in page["events"]] == ["newest proof"]
    assert page["has_before"] is True
    earlier = asyncio.run(
        session_transcript_rows_streamed(
            tmp_path, "large", limit=1,
            anchor_row_id=page["cursors"]["before"]["row_id"],
        )
    )
    assert [row["text"] for row in earlier["events"]] == ["middle proof"]
    assert (path.stat().st_size, path.stat().st_mtime_ns) == (
        before.st_size, before.st_mtime_ns,
    )
