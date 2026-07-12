"""pact_recorder: finalized ObserveReader rows → per-session .pact commits.

The contract under test is the REAL read path: whatever the recorder writes
must project back out through lens_ui_projection_from_artifacts and surface
as artifacts via artifact_groups_from_tool_rows — no bespoke reader anywhere.
"""

from __future__ import annotations

import fcntl
import json
import multiprocessing
import os
import signal
import struct
import time
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from lens_nexus import pact_recorder as pact_recorder_module
from lens_nexus.pact_recorder import PactRecorder


def _text_row(mid: str, text: str, *, role: str = "agent", when: int = 1_700_000_000_000):
    return {
        "id": mid,
        "messageId": mid,
        "role": role,
        "when": when,
        "text": text,
    }


def _tool_row(tool_id: str, name: str, args: Any, *, result: str = "ok", status: str = "done"):
    return {
        "id": f"tool:{tool_id}",
        "role": "tool",
        "when": 1_700_000_000_500,
        "text": "",
        "tool": {
            "id": tool_id,
            "name": name,
            "status": status,
            "args": json.dumps(args),
            "result": result,
        },
    }


@pytest.fixture()
def recorder(tmp_path: Path):
    rec = PactRecorder(sessions_root=tmp_path)
    yield rec
    rec.stop()


def _projection(sessions_root: Path, sid: str) -> dict:
    from lens.context_artifact_reader.pact_projection import (
        lens_ui_projection_from_artifacts,
    )

    return lens_ui_projection_from_artifacts(sid, sessions_root=sessions_root)


def _abrupt_owner(sessions_root: str, ready) -> None:
    rec = PactRecorder(sessions_root=Path(sessions_root))
    rec.record("s_a", _text_row("m1", "before parent death"), cursor="1")
    rec.flush()
    identity = _pid_identity(rec._worker.pid)
    if identity is None:
        os._exit(2)
    ready.put(identity)
    ready.close()
    ready.join_thread()
    # A multiprocessing Connection timeout only covers waiting for the frame
    # header. Once the header is consumed, a missing payload blocks forever.
    # Leave the worker in exactly that state before killing its parent.
    rec._rows._wlock.acquire()
    rec._rows._writer._send(struct.pack("!i", 4096))
    time.sleep(0.25)
    os._exit(0)


def _backpressured_owner(sessions_root: str, ready) -> None:
    ctx = multiprocessing.get_context("spawn")
    rows = ctx.Queue()
    events = ctx.Queue(maxsize=1)
    events.put(("occupied", "slot"))
    worker = ctx.Process(
        target=pact_recorder_module._worker_main,
        args=(sessions_root, rows, events, os.getpid()),
        daemon=True,
    )
    worker.start()
    rows.put(("s_a", _text_row("m1", "before blocked event"), "1"))
    sidecar = Path(sessions_root) / "s_a" / "nexus_recorder.json"
    deadline = time.monotonic() + 10.0
    while not sidecar.is_file() and time.monotonic() < deadline:
        time.sleep(0.02)
    if not sidecar.is_file():
        os._exit(2)
    identity = _pid_identity(worker.pid)
    if identity is None:
        os._exit(3)
    ready.put(identity)
    ready.close()
    ready.join_thread()
    # save() completed, so the worker now blocks publishing its commit event
    # into the full queue. There is deliberately no event consumer.
    time.sleep(0.25)
    os._exit(0)


def _slow_worker_main(sessions_root: str, rows, events, parent_pid: int) -> None:
    root = Path(sessions_root)
    started = root / "slow-save.started"
    release = root / "slow-save.release"
    real_save = pact_recorder_module._SessionState.save

    def slow_save(state) -> bool:
        started.touch()
        deadline = time.monotonic() + 15.0
        while not release.is_file() and time.monotonic() < deadline:
            time.sleep(0.01)
        if not release.is_file():
            raise TimeoutError("slow save was never released")
        return real_save(state)

    pact_recorder_module._SessionState.save = slow_save
    pact_recorder_module._worker_main(sessions_root, rows, events, parent_pid)


def _slow_save_owner(sessions_root: str, ready) -> None:
    root = Path(sessions_root)
    started = root / "slow-save.started"
    ctx = multiprocessing.get_context("spawn")
    rows = ctx.Queue()
    events = ctx.Queue()
    worker = ctx.Process(
        target=_slow_worker_main,
        args=(sessions_root, rows, events, os.getpid()),
        daemon=True,
    )
    worker.start()
    identity = _pid_identity(worker.pid)
    if identity is None:
        os._exit(2)
    ready.put(identity)
    ready.close()
    ready.join_thread()
    rows.put(
        (
            "s_a",
            {
                pact_recorder_module._BATCH_ROWS_KEY: [
                    _text_row("m1", "saved through parent death"),
                    _text_row("m1b", "same durable turn"),
                ]
            },
            "1",
        )
    )
    deadline = time.monotonic() + 10.0
    while not started.is_file() and time.monotonic() < deadline:
        time.sleep(0.01)
    if not started.is_file():
        os._exit(3)
    os._exit(0)


def _proc_record(pid: int) -> tuple[str, str] | None:
    try:
        stat = Path(f"/proc/{pid}/stat").read_text()
    except OSError:
        return None
    close_paren = stat.rfind(")")
    if close_paren < 0:
        return None
    fields = stat[close_paren + 2 :].split()
    if len(fields) <= 19:
        return None
    return fields[19], fields[0]


def _pid_identity(pid: int) -> tuple[int, str] | None:
    record = _proc_record(pid)
    return (pid, record[0]) if record is not None else None


def _process_state(identity: tuple[int, str]) -> str | None:
    pid, start_time = identity
    record = _proc_record(pid)
    if record is None or record[0] != start_time:
        return None
    return record[1]


def _wait_for_process_exit(identity: tuple[int, str], timeout: float) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        state = _process_state(identity)
        if state is None or state == "Z":
            return True
        time.sleep(0.02)
    state = _process_state(identity)
    return state is None or state == "Z"


def _terminate_verified(identity: tuple[int, str]) -> None:
    pid, start_time = identity
    record = _proc_record(pid)
    if record is None or record[0] != start_time or record[1] == "Z":
        return
    try:
        os.kill(pid, signal.SIGTERM)
    except ProcessLookupError:
        return
    _wait_for_process_exit(identity, timeout=2.0)


def test_text_row_commits_one_message(recorder: PactRecorder, tmp_path: Path) -> None:
    recorder.record("s_a", _text_row("m1", "hello from the agent"), cursor="41")
    recorder.flush()

    pact = tmp_path / "s_a" / "pact" / "session.pact"
    assert pact.is_file()
    proj = _projection(tmp_path, "s_a")
    texts = [str(row) for row in proj.get("chat_rows") or []]
    assert any("hello from the agent" in t for t in texts)


def test_tool_row_projects_as_tool_call_with_params(
    recorder: PactRecorder, tmp_path: Path
) -> None:
    recorder.record(
        "s_a",
        _tool_row("call_1", "file_manager_write", {"file_path": "/tmp/x.md", "content": "hi"}),
        cursor="42",
    )
    recorder.flush()

    rows = _projection(tmp_path, "s_a").get("tool_rows") or []
    assert len(rows) == 1
    row = rows[0]
    assert row["name"] == "file_manager_write"
    assert row["params"]["file_path"] == "/tmp/x.md"
    assert row["status"] == "done"


def test_write_tool_row_surfaces_as_artifact(recorder: PactRecorder, tmp_path: Path) -> None:
    """THE acceptance contract: a recorded Write lands in the brief's artifact feed."""
    from lens.context_artifact_reader.artifacts import artifact_groups_from_tool_rows

    recorder.record("s_a", _text_row("m1", "writing your file"), cursor="1")
    recorder.record(
        "s_a",
        _tool_row("call_9", "Write", {"file_path": "/tmp/proof.md", "content": "x"}),
        cursor="2",
    )
    recorder.flush()

    rows = _projection(tmp_path, "s_a").get("tool_rows") or []
    groups = artifact_groups_from_tool_rows(rows)
    names = [a.name for g in groups for a in g.artifacts]
    assert names == ["proof.md"]


def test_codex_edit_list_surfaces_every_path_and_is_searchable(
    recorder: PactRecorder, tmp_path: Path
) -> None:
    """Real Codex fileChange uses a list, not synthetic {file_path: ...}."""
    from lens_nexus.artifacts import session_artifact_groups

    recorder.record_batch(
        "s_codex",
        [
            _tool_row(
                "call_edit",
                "edit",
                [
                    {"path": "/work/src/app.ts", "kind": {"type": "update"}},
                    {"path": "/work/docs/notes.md", "kind": {"type": "create"}},
                ],
            )
        ],
        cursor="edit-turn",
    )
    recorder.flush()

    all_groups = session_artifact_groups(
        pact_recorder_module._default_engine(), tmp_path, "s_codex"
    )
    assert [
        artifact["path"]
        for group in all_groups["groups"]
        for artifact in group["artifacts"]
    ] == ["/work/src/app.ts", "/work/docs/notes.md"]

    searched = session_artifact_groups(
        pact_recorder_module._default_engine(),
        tmp_path,
        "s_codex",
        query="notes",
    )
    assert searched["total"] == 1
    assert searched["groups"][0]["artifacts"][0]["name"] == "notes.md"


def test_read_tool_is_marked_as_a_searchable_pact_artifact_ref(
    recorder: PactRecorder, tmp_path: Path
) -> None:
    from lens_nexus.artifacts import session_artifact_groups

    recorder.record_batch(
        "s_claude",
        [_tool_row("call_read", "Read", {"file_path": "/work/docs/design.md"})],
        cursor="read-turn",
    )
    recorder.flush()

    result = session_artifact_groups(
        pact_recorder_module._default_engine(),
        tmp_path,
        "s_claude",
        query="design",
    )

    assert result["total"] == 1
    artifact = result["groups"][0]["artifacts"][0]
    assert artifact["path"] == "/work/docs/design.md"
    assert artifact["sub"] == "read"


def test_failed_file_tool_is_not_marked_as_an_artifact(
    recorder: PactRecorder, tmp_path: Path
) -> None:
    from lens_nexus.artifacts import session_artifact_groups

    recorder.record_batch(
        "s_failed",
        [
            _tool_row(
                "call_failed",
                "Write",
                {"file_path": "/work/not-created.md"},
                result="permission denied",
                status="error",
            )
        ],
        cursor="failed-turn",
    )
    recorder.flush()

    assert session_artifact_groups(
        pact_recorder_module._default_engine(), tmp_path, "s_failed"
    )["total"] == 0


def test_session_artifacts_union_current_with_historical_v1_and_search_it(
    recorder: PactRecorder, tmp_path: Path
) -> None:
    """Archives use v1's native .tool_call selector, including untagged rows."""
    from lens_nexus.artifacts import session_artifact_groups

    recorder.record_batch(
        "s_history",
        [_tool_row("call_current", "Write", {"file_path": "/work/current.md"})],
        cursor="current-turn",
    )
    recorder.flush()

    engine = pact_recorder_module._default_engine()
    tree = engine.context.base.ContextTree.builder().build()
    tree.add_message(
        "assistant",
        [
            engine.components.ToolCall(
                tool_call_id="call_historical",
                tool_name="Edit",
                parameters={"file_path": "/work/archive/history.md"},
                aux={"when_ms": 1_600_000_000_000},
            ),
            engine.components.ToolResult(
                tool_call_id="call_historical",
                tool_name="Edit",
                content="done",
                success=True,
            ),
        ],
    )
    tree.seal_staged("adhoc")
    pact_dir = tmp_path / "s_history" / "pact"
    tree.save(pact_dir / "session.pre-v0.1.pact")
    (pact_dir / "session.experimental-v01.pact").write_bytes(
        b"PACTBIN2excluded-experiment"
    )

    result = session_artifact_groups(engine, tmp_path, "s_history")
    assert [group["label"] for group in result["groups"]] == [
        "LATEST",
        "EARLIER",
    ]
    assert [
        artifact["name"]
        for group in result["groups"]
        for artifact in group["artifacts"]
    ] == ["current.md", "history.md"]

    searched = session_artifact_groups(
        engine, tmp_path, "s_history", query="history"
    )
    assert searched["total"] == 1
    assert searched["groups"][0]["artifacts"] == []
    assert searched["groups"][1]["artifacts"][0]["path"] == (
        "/work/archive/history.md"
    )


def test_latest_artifacts_are_the_full_last_completed_turn(
    recorder: PactRecorder, tmp_path: Path
) -> None:
    from lens_nexus.artifacts import session_artifact_groups

    first = _tool_row("old", "Write", {"file_path": "/work/old.md"})
    first["when"] = 1_700_000_000_000
    latest_a = _tool_row("new-a", "Edit", {"file_path": "/work/new-a.ts"})
    latest_a["when"] = 1_700_000_100_000
    latest_b = _tool_row("new-b", "Write", {"file_path": "/work/new-b.md"})
    latest_b["when"] = 1_700_000_101_000

    recorder.record_batch("s_turns", [first], cursor="turn-1")
    recorder.record_batch("s_turns", [latest_a, latest_b], cursor="turn-2")
    recorder.flush()

    result = session_artifact_groups(
        pact_recorder_module._default_engine(), tmp_path, "s_turns"
    )

    assert [artifact["name"] for artifact in result["groups"][0]["artifacts"]] == [
        "new-b.md",
        "new-a.ts",
    ]
    assert [artifact["name"] for artifact in result["groups"][1]["artifacts"]] == [
        "old.md"
    ]


def test_pact_transcript_preserves_webstream_identity_and_completed_turn(
    recorder: PactRecorder, tmp_path: Path
) -> None:
    from lens_nexus.session_projection import session_transcript_rows

    text = _text_row("message-1", "durable text", role="operator", when=1234)
    text.update({"streamEventId": "stream-8", "sourceSeq": "8", "from": "Earl"})
    tool = _tool_row("call-1", "Read", {"file_path": "/work/a.md"})
    tool.update({"streamEventId": "stream-9", "sourceSeq": "9"})
    recorder.record_batch("s_rows", [text, tool], cursor="turn-8")
    recorder.flush()

    result = session_transcript_rows(
        pact_recorder_module._default_engine(), tmp_path, "s_rows"
    )

    assert result["total"] == 2
    assert result["events"][0] == {
        "id": "message-1",
        "messageId": "message-1",
        "streamEventId": "stream-8",
        "sourceSeq": "8",
        "role": "operator",
        "from": "Earl",
        "when": 1234,
        "text": "durable text",
        "tool": None,
    }
    projected_tool = result["events"][1]
    assert projected_tool["id"] == "tool:call-1"
    assert projected_tool["sourceSeq"] == "9"
    assert projected_tool["tool"]["id"] == "call-1"
    assert projected_tool["tool"]["status"] == "done"


def test_pact_transcript_window_retains_text_before_newest_tool_details() -> None:
    from lens_nexus.session_projection import _bounded_transcript_rows

    rows: list[dict] = []
    for index in range(12):
        if index in {1, 5, 8}:
            rows.append(
                {
                    "id": f"message-{index}",
                    "messageId": f"message-{index}",
                    "text": f"turn {index}",
                    "tool": None,
                }
            )
        else:
            rows.append(
                {
                    "id": f"tool-{index}",
                    "messageId": None,
                    "text": "",
                    "tool": {"id": f"call-{index}"},
                }
            )

    retained = _bounded_transcript_rows(rows, 5)

    assert [row["id"] for row in retained] == [
        "message-1",
        "message-5",
        "message-8",
        "tool-10",
        "tool-11",
    ]


def test_pact_transcript_window_bounds_text_only_history_to_newest_messages() -> None:
    from lens_nexus.session_projection import _bounded_transcript_rows

    rows = [
        {"id": f"message-{index}", "text": str(index), "tool": None}
        for index in range(8)
    ]

    assert [row["id"] for row in _bounded_transcript_rows(rows, 3)] == [
        "message-5",
        "message-6",
        "message-7",
    ]


def test_turn_batch_preserves_projection_order_and_emits_once(tmp_path: Path) -> None:
    rec = PactRecorder(sessions_root=tmp_path)
    commits: list[str] = []
    rec.set_on_commit(commits.append)
    try:
        rec.record_batch(
            "s_a",
            [
                _text_row("m1", "operator first", role="operator"),
                _tool_row("call_batch", "Write", {"file_path": "/work/batch.md"}),
                _text_row("m2", "agent last"),
            ],
            cursor="batch-3",
        )
        rec.flush()

        projection = _projection(tmp_path, "s_a")
        rendered = str(projection)
        assert rendered.index("operator first") < rendered.index("agent last")
        assert "call_batch" in rendered
        assert rec.cursor("s_a") == "batch-3"
        assert commits == ["s_a"]

        from lens_nexus.artifacts import session_artifact_groups

        groups = session_artifact_groups(
            pact_recorder_module._default_engine(), tmp_path, "s_a"
        )
        assert groups["total"] == 1
        assert groups["groups"][0]["artifacts"][0]["path"] == "/work/batch.md"
    finally:
        rec.stop()


def test_turn_batch_dedupes_repeated_row_ids(recorder: PactRecorder, tmp_path: Path) -> None:
    duplicate = _text_row("m1", "only once in batch")
    recorder.record_batch("s_a", [duplicate, dict(duplicate)], cursor="2")
    recorder.flush()

    texts = [str(row) for row in _projection(tmp_path, "s_a").get("chat_rows") or []]
    assert sum("only once in batch" in row for row in texts) == 1


def test_turn_batch_isolates_malformed_row(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    engine = pact_recorder_module._default_engine()
    state = pact_recorder_module._SessionState(tmp_path / "s_a")
    real_stage = pact_recorder_module._stage_row
    ContextTree = engine.context.base.ContextTree
    real_seal = ContextTree.seal_staged
    seals = 0

    def stage_row(engine, state, row, *, turn_key="legacy"):
        if row.get("id") == "bad":
            raise ValueError("malformed row")
        return real_stage(engine, state, row, turn_key=turn_key)

    def counted_seal(tree, boundary="adhoc"):
        nonlocal seals
        seals += 1
        return real_seal(tree, boundary)

    monkeypatch.setattr(pact_recorder_module, "_stage_row", stage_row)
    monkeypatch.setattr(ContextTree, "seal_staged", counted_seal)
    try:
        state.buffer(
            {
                pact_recorder_module._BATCH_ROWS_KEY: [
                    _text_row("good1", "good one"),
                    _text_row("bad", "bad one"),
                    _text_row("good2", "good two"),
                ]
            },
            "3",
        )
        state.drain_backlog(engine)
        state.save()

        rendered = str(_projection(tmp_path, "s_a"))
        assert "good one" in rendered
        assert "good two" in rendered
        assert "bad one" not in rendered
        assert state.cursor == "3"
        assert seals == 1
    finally:
        state.close()


def test_replay_turns_preserve_one_pact_seal_per_turn(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    engine = pact_recorder_module._default_engine()
    state = pact_recorder_module._SessionState(tmp_path / "s_a")
    ContextTree = engine.context.base.ContextTree
    real_seal = ContextTree.seal_staged
    seals = 0

    def counted_seal(tree, boundary="adhoc"):
        nonlocal seals
        seals += 1
        return real_seal(tree, boundary)

    monkeypatch.setattr(ContextTree, "seal_staged", counted_seal)
    try:
        for index in range(3):
            state.buffer(
                {
                    pact_recorder_module._BATCH_ROWS_KEY: [
                        _text_row(f"m{index}", f"turn {index}")
                    ]
                },
                str(index + 1),
            )
        state.drain_backlog(engine)
        state.save()

        assert seals == 3
        rendered = str(_projection(tmp_path, "s_a"))
        assert rendered.index("turn 0") < rendered.index("turn 1") < rendered.index("turn 2")
        assert state.cursor == "3"
    finally:
        state.close()


def test_unparseable_args_stay_honest(recorder: PactRecorder, tmp_path: Path) -> None:
    row = _tool_row("call_2", "shell", {})
    row["tool"]["args"] = "not json {"
    recorder.record("s_a", row, cursor="3")
    recorder.flush()

    rows = _projection(tmp_path, "s_a").get("tool_rows") or []
    assert rows[0]["params"] == {"args": "not json {"}


def test_duplicate_rows_commit_once(recorder: PactRecorder, tmp_path: Path) -> None:
    row = _text_row("m1", "only once")
    recorder.record("s_a", row, cursor="4")
    recorder.record("s_a", dict(row), cursor="4")
    recorder.flush()

    texts = [str(r) for r in _projection(tmp_path, "s_a").get("chat_rows") or []]
    assert sum("only once" in t for t in texts) == 1


def test_cursor_survives_restart(tmp_path: Path) -> None:
    rec = PactRecorder(sessions_root=tmp_path)
    rec.record("s_a", _text_row("m1", "hi"), cursor="77")
    rec.flush()
    rec.stop()

    rec2 = PactRecorder(sessions_root=tmp_path)
    try:
        assert rec2.cursor("s_a") == "77"
        assert rec2.cursor("s_unknown") is None
    finally:
        rec2.stop()


def test_completed_turn_appends_after_recorder_restart(tmp_path: Path) -> None:
    """A bound PACT seal is already durable; redundant save must not reject it."""
    first = PactRecorder(sessions_root=tmp_path)
    first.record_batch("s_a", [_text_row("m1", "before restart")], cursor="1")
    first.flush()
    first.stop()

    second = PactRecorder(sessions_root=tmp_path)
    try:
        second.record_batch("s_a", [_text_row("m2", "after restart")], cursor="2")
        second.flush()
        rendered = str(_projection(tmp_path, "s_a").get("chat_rows") or [])
        assert "before restart" in rendered
        assert "after restart" in rendered
        assert second.cursor("s_a") == "2"
    finally:
        second.stop()


def test_experimental_pact_is_archived_before_cursor_replay(tmp_path: Path) -> None:
    session_dir = tmp_path / "s_a"
    pact_path = session_dir / "pact" / "session.pact"
    pact_path.parent.mkdir(parents=True)
    experimental_bytes = (
        pact_recorder_module._UNSUPPORTED_PACT_MAGIC + b"archival-evidence"
    )
    pact_path.write_bytes(experimental_bytes)
    sidecar = session_dir / "nexus_recorder.json"
    sidecar.write_text(json.dumps({"cursor": "legacy-99", "seen": ["old"]}))

    rec = PactRecorder(sessions_root=tmp_path)
    try:
        pact_archive = session_dir / "pact" / "session.experimental-v01.pact"
        sidecar_archive = session_dir / "nexus_recorder.experimental-v01.json"
        assert pact_archive.read_bytes() == experimental_bytes
        assert json.loads(sidecar_archive.read_text())["cursor"] == "legacy-99"
        assert not pact_path.exists()
        assert not sidecar.exists()
        assert rec.cursor("s_a") is None

        rec.record(
            "s_a",
            _text_row("fresh-1", "rebuilt from retained stream"),
            cursor="current-1",
        )
        rec.flush()

        assert pact_path.read_bytes()[:8] == pact_recorder_module._CURRENT_PACT_MAGIC
        assert rec.cursor("s_a") == "current-1"
        assert "rebuilt from retained stream" in str(_projection(tmp_path, "s_a"))
        assert pact_archive.read_bytes() == experimental_bytes
    finally:
        rec.stop()


def test_experimental_rollover_retries_after_writer_takeover(tmp_path: Path) -> None:
    session_dir = tmp_path / "s_a"
    pact_path = session_dir / "pact" / "session.pact"
    pact_path.parent.mkdir(parents=True)
    pact_path.write_bytes(pact_recorder_module._UNSUPPORTED_PACT_MAGIC + b"locked")
    (session_dir / "nexus_recorder.json").write_text(
        json.dumps({"cursor": "legacy-4", "seen": ["old"]})
    )
    lock_handle = open(session_dir / ".writer.lock", "a+")
    fcntl.flock(lock_handle, fcntl.LOCK_EX | fcntl.LOCK_NB)

    rec = PactRecorder(sessions_root=tmp_path)
    try:
        rec.record(
            "s_a", _text_row("fresh-2", "durable after takeover"), cursor="current-2"
        )
        rec.flush()
        assert (
            pact_path.read_bytes()[:8]
            == pact_recorder_module._UNSUPPORTED_PACT_MAGIC
        )

        fcntl.flock(lock_handle, fcntl.LOCK_UN)
        lock_handle.close()
        lock_handle = None

        deadline = time.monotonic() + 5.0
        while time.monotonic() < deadline:
            try:
                if (
                    pact_path.read_bytes()[:8]
                    == pact_recorder_module._CURRENT_PACT_MAGIC
                    and rec.cursor("s_a") == "current-2"
                ):
                    break
            except OSError:
                pass
            time.sleep(0.05)

        assert pact_path.read_bytes()[:8] == pact_recorder_module._CURRENT_PACT_MAGIC
        assert rec.cursor("s_a") == "current-2"
        assert "durable after takeover" in str(_projection(tmp_path, "s_a"))
        assert (session_dir / "pact" / "session.experimental-v01.pact").is_file()
    finally:
        if lock_handle is not None:
            fcntl.flock(lock_handle, fcntl.LOCK_UN)
            lock_handle.close()
        rec.stop()


def test_tree_open_failure_is_attempted_once_and_fails_closed(tmp_path: Path) -> None:
    session_dir = tmp_path / "s_a"
    pact_path = session_dir / "pact" / "session.pact"
    pact_path.parent.mkdir(parents=True)
    pact_path.write_bytes(b"CORRUPT2")
    attempts = 0

    class BrokenContextTree:
        @classmethod
        def from_file(cls, _path):
            nonlocal attempts
            attempts += 1
            raise RuntimeError("broken durable tree")

    engine = SimpleNamespace(
        context=SimpleNamespace(base=SimpleNamespace(ContextTree=BrokenContextTree))
    )
    state = pact_recorder_module._SessionState(session_dir)
    try:
        state.buffer(
            {
                pact_recorder_module._BATCH_ROWS_KEY: [
                    _text_row("m1", "one"),
                    _text_row("m2", "two"),
                    _text_row("m3", "three"),
                ]
            },
            "3",
        )
        with pytest.raises(RuntimeError, match="broken durable tree"):
            state.drain_backlog(engine)
        with pytest.raises(RuntimeError, match="session is unsafe"):
            state.drain_backlog(engine)
        assert attempts == 1
        assert state.cursor is None
    finally:
        state.close()


def test_dedupe_survives_restart(tmp_path: Path) -> None:
    rec = PactRecorder(sessions_root=tmp_path)
    rec.record("s_a", _text_row("m1", "hi"), cursor="77")
    rec.flush()
    rec.stop()

    rec2 = PactRecorder(sessions_root=tmp_path)
    try:
        rec2.record("s_a", _text_row("m1", "hi"), cursor="77")
        rec2.flush()
        texts = [str(r) for r in _projection(tmp_path, "s_a").get("chat_rows") or []]
        assert sum("hi" in t for t in texts) == 1
    finally:
        rec2.stop()


def test_multiple_sessions_isolated(recorder: PactRecorder, tmp_path: Path) -> None:
    recorder.record("s_a", _text_row("m1", "session a"), cursor="1")
    recorder.record("s_b", _text_row("m1", "session b"), cursor="1")
    recorder.flush()

    assert (tmp_path / "s_a" / "pact" / "session.pact").is_file()
    assert (tmp_path / "s_b" / "pact" / "session.pact").is_file()
    texts_a = str(_projection(tmp_path, "s_a").get("chat_rows"))
    assert "session a" in texts_a and "session b" not in texts_a


def test_concatenated_args_fragments_parse(recorder: PactRecorder, tmp_path: Path) -> None:
    """opencode streams TOOL_CALL_ARGS as fragments that accumulate to
    '{}{"filePath":...}' or 'nullnull...' — the LAST dict fragment is the
    real parameters (live wire shape, cody 2026-07-11)."""
    row = _tool_row("call_3", "write", {})
    row["tool"]["args"] = '{}{"content":"hi","filePath":"/tmp/frag.md"}'
    recorder.record("s_a", row, cursor="5")
    row2 = _tool_row("call_4", "shell", {})
    row2["tool"]["args"] = "nullnullnull"
    recorder.record("s_a", row2, cursor="6")
    recorder.flush()

    rows = _projection(tmp_path, "s_a").get("tool_rows") or []
    by_id = {r["toolCallId"]: r for r in rows}
    assert by_id["call_3"]["params"] == {"content": "hi", "filePath": "/tmp/frag.md"}
    assert by_id["call_4"]["params"] == {}


def test_on_commit_notifies_per_saved_session(tmp_path: Path) -> None:
    rec = PactRecorder(sessions_root=tmp_path)
    try:
        notified: list[str] = []
        rec.set_on_commit(notified.append)
        rec.record("s_a", _text_row("m1", "hi"), cursor="1")
        rec.record("s_b", _text_row("m1", "ho"), cursor="1")
        rec.flush()
        assert sorted(set(notified)) == ["s_a", "s_b"]
    finally:
        rec.stop()


def test_second_recorder_on_same_root_yields_writer_lock(tmp_path: Path) -> None:
    """Two Lens instances share one data root: only ONE recorder may write a
    given session's .pact (interleaved multi-process saves corrupt the file).
    The loser buffers rows and never touches disk while the owner is healthy."""
    first = PactRecorder(sessions_root=tmp_path)
    second = PactRecorder(sessions_root=tmp_path)
    try:
        first.record("s_a", _text_row("m1", "from the winner"), cursor="1")
        first.flush()
        second.record("s_a", _text_row("m2", "from the loser"), cursor="2")
        second.flush()

        texts = str(_projection(tmp_path, "s_a").get("chat_rows"))
        assert "from the winner" in texts
        assert "from the loser" not in texts
        first.record("s_a", _text_row("m3", "winner again"), cursor="3")
        first.flush()
        assert "winner again" in str(_projection(tmp_path, "s_a").get("chat_rows"))
    finally:
        first.stop()
        second.stop()


def test_lock_releases_when_winner_stops(tmp_path: Path) -> None:
    first = PactRecorder(sessions_root=tmp_path)
    first.record("s_a", _text_row("m1", "one"), cursor="1")
    first.flush()
    first.stop()

    second = PactRecorder(sessions_root=tmp_path)
    try:
        second.record("s_a", _text_row("m2", "two"), cursor="2")
        second.flush()
        texts = str(_projection(tmp_path, "s_a").get("chat_rows"))
        assert "one" in texts and "two" in texts
    finally:
        second.stop()


def test_existing_loser_takes_over_and_dedupes_buffered_rows(tmp_path: Path) -> None:
    first = PactRecorder(sessions_root=tmp_path)
    second = PactRecorder(sessions_root=tmp_path)
    try:
        first.record("s_a", _text_row("m1", "winner one"), cursor="1")
        first.flush()
        second.record("s_a", _text_row("m1", "winner one"), cursor="1")
        second.record("s_a", _text_row("m2", "shared two"), cursor="2")
        second.flush()
        first.record("s_a", _text_row("m2", "shared two"), cursor="2")
        first.flush()
        first.stop()

        second.record("s_a", _text_row("m3", "takeover three"), cursor="3")
        second.flush()

        texts = [
            str(row)
            for row in (_projection(tmp_path, "s_a").get("chat_rows") or [])
        ]
        assert sum("winner one" in row for row in texts) == 1
        assert sum("shared two" in row for row in texts) == 1
        assert sum("takeover three" in row for row in texts) == 1
        assert second.cursor("s_a") == "3"
    finally:
        if first._worker.is_alive():
            first.stop()
        second.stop()


def test_existing_loser_retries_takeover_while_input_is_idle(
    tmp_path: Path,
) -> None:
    first = PactRecorder(sessions_root=tmp_path)
    second = PactRecorder(sessions_root=tmp_path)
    committed: list[str] = []
    second.set_on_commit(committed.append)
    try:
        first.record("s_a", _text_row("m1", "winner row"), cursor="1")
        first.flush()

        second.record("s_a", _text_row("m2", "buffered final row"), cursor="2")
        # The flush ack proves the second worker processed m2 into its handoff
        # backlog while the first worker still owned the lock.
        second.flush()
        assert "buffered final row" not in str(
            _projection(tmp_path, "s_a").get("chat_rows")
        )

        first.stop()

        # Observe durable state only: no later record() or flush() may be
        # required to trigger ownership retry for the final buffered row.
        deadline = time.monotonic() + 4.0
        texts = ""
        while time.monotonic() < deadline:
            texts = str(_projection(tmp_path, "s_a").get("chat_rows"))
            if "buffered final row" in texts and committed:
                break
            time.sleep(0.05)

        assert "winner row" in texts
        assert "buffered final row" in texts
        assert second.cursor("s_a") == "2"
        assert committed == ["s_a"]
    finally:
        if first._worker.is_alive():
            first.stop()
        second.stop()


def test_worker_exits_and_lock_recovers_after_abrupt_parent_death(
    tmp_path: Path,
) -> None:
    ctx = multiprocessing.get_context("spawn")
    ready = ctx.Queue()
    owner = ctx.Process(target=_abrupt_owner, args=(str(tmp_path), ready))
    worker_identity: tuple[int, str] | None = None
    replacement: PactRecorder | None = None
    try:
        owner.start()
        worker_identity = ready.get(timeout=15.0)
        owner.join(timeout=10.0)
        assert owner.exitcode == 0
        assert _wait_for_process_exit(worker_identity, timeout=4.0)

        replacement = PactRecorder(sessions_root=tmp_path)
        deadline = time.monotonic() + 6.0
        texts = ""
        while time.monotonic() < deadline:
            replacement.record(
                "s_a", _text_row("m2", "after parent death"), cursor="2"
            )
            replacement.flush(timeout=2.0)
            texts = str(_projection(tmp_path, "s_a").get("chat_rows"))
            if "after parent death" in texts:
                break
            time.sleep(0.2)
        assert "after parent death" in texts
        assert replacement.cursor("s_a") == "2"
    finally:
        if replacement is not None:
            replacement.stop()
        if owner.is_alive():
            owner.terminate()
            owner.join(timeout=2.0)
        if worker_identity is not None:
            _terminate_verified(worker_identity)
        ready.close()
        ready.join_thread()


def test_worker_exits_when_parent_dies_with_backpressured_events(
    tmp_path: Path,
) -> None:
    ctx = multiprocessing.get_context("spawn")
    ready = ctx.Queue()
    owner = ctx.Process(target=_backpressured_owner, args=(str(tmp_path), ready))
    worker_identity: tuple[int, str] | None = None
    replacement: PactRecorder | None = None
    try:
        owner.start()
        worker_identity = ready.get(timeout=15.0)
        owner.join(timeout=10.0)
        assert owner.exitcode == 0
        assert _wait_for_process_exit(worker_identity, timeout=4.0)

        replacement = PactRecorder(sessions_root=tmp_path)
        replacement.record(
            "s_a", _text_row("m2", "after blocked event"), cursor="2"
        )
        replacement.flush()
        texts = str(_projection(tmp_path, "s_a").get("chat_rows"))
        assert "before blocked event" in texts
        assert "after blocked event" in texts
        assert replacement.cursor("s_a") == "2"
    finally:
        if replacement is not None:
            replacement.stop()
        if owner.is_alive():
            owner.terminate()
            owner.join(timeout=2.0)
        if worker_identity is not None:
            _terminate_verified(worker_identity)
        ready.close()
        ready.join_thread()


def test_parent_death_waits_for_inflight_save_before_releasing_lock(
    tmp_path: Path,
) -> None:
    ctx = multiprocessing.get_context("spawn")
    ready = ctx.Queue()
    owner = ctx.Process(target=_slow_save_owner, args=(str(tmp_path), ready))
    worker_identity: tuple[int, str] | None = None
    replacement: PactRecorder | None = None
    release = tmp_path / "slow-save.release"
    try:
        owner.start()
        worker_identity = ready.get(timeout=15.0)
        owner.join(timeout=10.0)
        assert owner.exitcode == 0

        # Parent loss must not hard-exit halfway through a canonical save.
        assert _process_state(worker_identity) not in (None, "Z")
        replacement = PactRecorder(sessions_root=tmp_path)
        replacement.record(
            "s_a", _text_row("m2", "replacement after durable save"), cursor="2"
        )
        replacement.flush()
        assert replacement.cursor("s_a") is None

        release.touch()
        assert _wait_for_process_exit(worker_identity, timeout=5.0)
        durable_before_takeover = str(
            _projection(tmp_path, "s_a").get("chat_rows")
        )
        assert "saved through parent death" in durable_before_takeover
        assert "same durable turn" in durable_before_takeover
        assert "replacement after durable save" not in durable_before_takeover
        assert replacement.cursor("s_a") == "1"

        deadline = time.monotonic() + 6.0
        texts = ""
        while time.monotonic() < deadline:
            replacement.flush(timeout=2.0)
            texts = str(_projection(tmp_path, "s_a").get("chat_rows"))
            if "replacement after durable save" in texts:
                break
            time.sleep(0.1)
        assert "saved through parent death" in texts
        assert "replacement after durable save" in texts
        assert replacement.cursor("s_a") == "2"
    finally:
        release.touch(exist_ok=True)
        if replacement is not None:
            replacement.stop()
        if owner.is_alive():
            owner.terminate()
            owner.join(timeout=2.0)
        if worker_identity is not None:
            _terminate_verified(worker_identity)
        ready.close()
        ready.join_thread()


def test_normal_stop_drains_rows_before_releasing_lock(tmp_path: Path) -> None:
    rec = PactRecorder(sessions_root=tmp_path)
    rec.record("s_a", _text_row("m1", "queued before normal stop"), cursor="1")
    rec.stop()

    texts = str(_projection(tmp_path, "s_a").get("chat_rows"))
    assert "queued before normal stop" in texts
    assert rec.cursor("s_a") == "1"


def test_drain_backlog_discards_staged_work_from_failed_row(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    engine = pact_recorder_module._default_engine()
    state = pact_recorder_module._SessionState(tmp_path / "s_a")
    real_commit_row = pact_recorder_module._commit_row

    def commit_row(engine, state, row, cursor) -> None:
        if row["id"] == "bad":
            state.ensure_tree(engine).add_message(
                "assistant", engine.components.TextContent("bad staged content")
            )
            raise RuntimeError("bad buffered row")
        real_commit_row(engine, state, row, cursor)

    monkeypatch.setattr(pact_recorder_module, "_commit_row", commit_row)
    try:
        state.buffer(_text_row("good1", "good one"), "1")
        state.buffer(_text_row("bad", "bad row"), "2")
        state.buffer(_text_row("good2", "good two"), "3")

        state.drain_backlog(engine)
        state.save()

        texts = [
            str(row)
            for row in (_projection(tmp_path, "s_a").get("chat_rows") or [])
        ]
        assert sum("good one" in row for row in texts) == 1
        assert sum("good two" in row for row in texts) == 1
        assert all("bad staged content" not in row for row in texts)
        assert not state.tree.has_staged()
        assert not state.backlog
    finally:
        state.close()


def test_drain_backlog_aborts_session_when_staged_cleanup_fails(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    class BrokenTree:
        def has_staged(self) -> bool:
            return True

        def discard_staged(self) -> None:
            raise RuntimeError("cleanup failed")

        def save(self, _path: Path) -> None:
            raise AssertionError("unsafe tree must not be saved")

    state = pact_recorder_module._SessionState(tmp_path / "s_a")
    state.tree = BrokenTree()
    state.dirty = True
    attempted: list[str] = []

    def commit_row(_engine, _state, row, _cursor) -> None:
        attempted.append(row["id"])
        if row["id"] == "bad":
            raise RuntimeError("bad buffered row")

    monkeypatch.setattr(pact_recorder_module, "_commit_row", commit_row)
    try:
        state.buffer({"id": "bad"}, "1")
        state.buffer({"id": "later"}, "2")

        with pytest.raises(RuntimeError, match="cleanup failed"):
            state.drain_backlog(object())
        with pytest.raises(RuntimeError, match="staged cleanup failed"):
            state.drain_backlog(object())
        with pytest.raises(RuntimeError, match="staged cleanup failed"):
            state.save()

        assert attempted == ["bad"]
        assert [row[0]["id"] for row in state.backlog] == ["later"]
    finally:
        state.close()


def test_drain_backlog_fails_closed_when_seal_advances_then_raises(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    engine = pact_recorder_module._default_engine()
    state = pact_recorder_module._SessionState(tmp_path / "s_a")
    ContextTree = engine.context.base.ContextTree
    real_seal_staged = ContextTree.seal_staged
    seal_calls = 0

    def late_failing_seal(tree, boundary="adhoc"):
        nonlocal seal_calls
        seal_calls += 1
        commit = real_seal_staged(tree, boundary)
        if seal_calls == 1:
            assert not tree.has_staged()
            raise RuntimeError("late seal failure")
        return commit

    monkeypatch.setattr(ContextTree, "seal_staged", late_failing_seal)
    try:
        state.buffer(_text_row("bad", "sealed without metadata"), "1")
        state.buffer(_text_row("later", "must not follow unsafe seal"), "2")

        with pytest.raises(RuntimeError, match="late seal failure"):
            state.drain_backlog(engine)

        assert state._staged_cleanup_failed
        assert state.tree is None
        assert [row[0]["id"] for row in state.backlog] == ["later"]
        with pytest.raises(RuntimeError, match="staged cleanup failed"):
            state.save()
        assert not state.pact_path.exists()
    finally:
        state.close()


def test_dirty_state_with_empty_backlog_remains_save_candidate(tmp_path: Path) -> None:
    class FlakyTree:
        def __init__(self) -> None:
            self.save_attempts = 0

        def save(self, _path: Path) -> None:
            self.save_attempts += 1
            if self.save_attempts == 1:
                raise OSError("transient save failure")

    state = pact_recorder_module._SessionState(tmp_path / "s_a")
    tree = FlakyTree()
    state.tree = tree
    state.dirty = True
    try:
        with pytest.raises(OSError, match="transient save failure"):
            state.save()

        assert state.dirty
        assert not state.backlog
        assert state.drain_backlog(object())
        assert state.save()
        assert not state.dirty
        assert tree.save_attempts == 2
        assert not state.drain_backlog(object())
    finally:
        state.close()


def test_explicit_flush_retries_transient_worker_save_failure(tmp_path: Path) -> None:
    session_dir = tmp_path / "s_a"
    blocked_tmp = session_dir / "nexus_recorder.json.tmp"
    blocked_tmp.mkdir(parents=True)
    rec = PactRecorder(sessions_root=tmp_path)
    try:
        rec.record("s_a", _text_row("m1", "worker save retry"), cursor="1")
        rec.flush()
        assert rec.cursor("s_a") is None

        blocked_tmp.rmdir()
        rec.flush()

        assert rec.cursor("s_a") == "1"
        texts = [
            str(row)
            for row in (_projection(tmp_path, "s_a").get("chat_rows") or [])
        ]
        assert sum("worker save retry" in row for row in texts) == 1
    finally:
        rec.stop()


def test_turn_cursor_and_commit_wait_for_canonical_batch_save(tmp_path: Path) -> None:
    session_dir = tmp_path / "s_a"
    blocked_tmp = session_dir / "nexus_recorder.json.tmp"
    blocked_tmp.mkdir(parents=True)
    rec = PactRecorder(sessions_root=tmp_path)
    commits: list[str] = []
    rec.set_on_commit(commits.append)
    try:
        rec.record_batch(
            "s_a",
            [
                _text_row("m1", "first finalized row"),
                _text_row("m2", "second finalized row"),
            ],
            cursor="turn-2",
        )
        rec.flush()

        assert rec.cursor("s_a") is None
        assert commits == []

        blocked_tmp.rmdir()
        rec.flush()

        assert rec.cursor("s_a") == "turn-2"
        assert commits == ["s_a"]
        rendered = str(_projection(tmp_path, "s_a"))
        assert rendered.count("first finalized row") == 1
        assert rendered.count("second finalized row") == 1
    finally:
        rec.stop()


def test_commits_across_drains_survive_tree_reload(
    recorder: PactRecorder, tmp_path: Path
) -> None:
    """The child releases each tree after save (5.7GB-resident recorder,
    2026-07-10) and reloads from the .pact on the next settle — rows from
    two separate drains must land in one projection."""
    recorder.record("s_a", _text_row("m1", "first drain row"), cursor="1")
    recorder.flush()
    recorder.record("s_a", _text_row("m2", "second drain row"), cursor="2")
    recorder.flush()

    proj = _projection(tmp_path, "s_a")
    texts = [str(row) for row in proj.get("chat_rows") or []]
    assert any("first drain row" in t for t in texts)
    assert any("second drain row" in t for t in texts)
    # The durable cursor is parent-readable (sidecar file, not child memory).
    assert recorder.cursor("s_a") == "2"
