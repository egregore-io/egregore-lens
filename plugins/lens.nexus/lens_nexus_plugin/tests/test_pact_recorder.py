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
import threading
import time
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from lens_nexus_plugin.pact import pact_recorder as pact_recorder_module
from lens_nexus_plugin.pact.pact_recorder import PactRecorder

_REAL_WORKER_MAIN = pact_recorder_module._worker_main


def test_recording_preserves_explicit_empty_native_message_and_next_turn(tmp_path):
    from lens_nexus_plugin.projections.observe import _RecordingTurn
    from lens_nexus_plugin.pact.append_writer import native_cursor

    # Real source shape: text item with text="", followed by turn_end.
    turn = _RecordingTurn()
    message_id = "msg_explicit_empty"
    rows = []
    for event in (
        {"type": "TEXT_MESSAGE_START", "messageId": message_id, "role": "assistant", "streamEventId": 12759},
        {"type": "TEXT_MESSAGE_CONTENT", "messageId": message_id, "delta": "", "streamEventId": 12759},
        {"type": "TEXT_MESSAGE_END", "messageId": message_id, "streamEventId": 12760},
        {"type": "RUN_FINISHED", "streamEventId": 12760},
    ):
        settled, _ = turn.consume(event)
        rows.extend(settled)
    assert len(rows) == 1 and rows[0]["text"] == ""
    recorder = PactRecorder(tmp_path)
    try:
        assert recorder.record_batch("empty", rows, cursor="12760") is True
        recorder.flush(10)
        first = native_cursor(tmp_path / "empty/pact/session.pact")
        assert first["row_ids"] == [message_id]
        assert first["checkpoint"] == "12760"
        assert recorder.record_batch("empty", [_text_row("next", "next turn")], cursor="12762") is True
        recorder.flush(10)
        assert recorder.cursor("empty") == "12762"
    finally:
        recorder.stop()
    engine = pact_recorder_module._default_engine()
    handle = engine.open_handle(tmp_path / "empty/pact/session.pact", branch_id="main")
    try:
        page = handle.stream(mode="message_surface", direction="before", limit=5)
        assert len(page["rows"]) == 2
        empty = page["rows"][0]
        assert empty["payload"]["aux"]["source_row_id"] == message_id
        component = handle.component(empty["component_id"])
        assert component["role"] == "assistant"
        assert component["children"][0]["componentType"] == "text_content"
        assert component["children"][0].get("content", "") == ""
    finally:
        handle.close()


@pytest.mark.parametrize("text", [None, 0, {}, []])
def test_recording_rejects_nontext_message_without_advancing(tmp_path, text):
    state = pact_recorder_module._SessionState(tmp_path / "nontext")
    row = _text_row("nontext", "placeholder")
    row["text"] = text
    batch = {pact_recorder_module._BATCH_ROWS_KEY: [row]}
    try:
        state.buffer(batch, "bad")
        with pytest.raises(ValueError, match="no supported content"):
            state.drain_backlog(pact_recorder_module._default_engine())
        assert state.cursor is None
        assert list(state.backlog) == [(batch, "bad")]
        assert state.tree.latest_receipt() is None
    finally:
        state.close()


def test_empty_system_row_keeps_existing_rejection():
    with pytest.raises(ValueError, match="no supported content"):
        pact_recorder_module._native_message(
            None, _text_row("system-empty", "", role="system"), turn_key="turn"
        )


def test_rejected_batch_retains_whole_predecessor(tmp_path, monkeypatch):
    state = pact_recorder_module._SessionState(tmp_path / "a")
    first = {pact_recorder_module._BATCH_ROWS_KEY: [_text_row("a", "A"), {"id": "bad"}]}
    state.buffer(first, "A")
    monkeypatch.setattr(pact_recorder_module, "_commit_rows", lambda *_args: (_ for _ in ()).throw(ValueError("bad row")))
    try:
        with pytest.raises(ValueError, match="bad row"):
            state.drain_backlog(None)
        assert list(state.backlog) == [(first, "A")]
        assert state.cursor is None
        assert not state.dirty
    finally:
        state.close()


def test_backlog_pressure_never_evicts_accepted_predecessor(tmp_path, monkeypatch):
    monkeypatch.setattr(pact_recorder_module, "_HANDOFF_BACKLOG", 2)
    state = pact_recorder_module._SessionState(tmp_path / "a")
    first = {pact_recorder_module._BATCH_ROWS_KEY: [_text_row("a", "A"), _text_row("b", "B")]}
    try:
        state.buffer(first, "A")
        with pytest.raises(RuntimeError, match="capacity"):
            state.buffer(_text_row("c", "C"), "C")
        assert list(state.backlog) == [(first, "A")]
        assert state.dropped_backlog_rows == 0
    finally:
        state.close()


def test_native_batch_receipt_precedes_sidecar_and_whole_rejection(tmp_path):
    recorder = PactRecorder(tmp_path)
    try:
        assert recorder.record_batch("a", [_text_row("a", "A", role="operator"), _text_row("b", "B")], cursor="A") is True
        recorder.flush(10)
        from lens_nexus_plugin.pact.append_writer import native_cursor
        receipt = native_cursor(tmp_path / "a/pact/session.pact")
        assert receipt["checkpoint"] == "A"
        assert receipt["row_ids"] == ["a", "b"]
        assert recorder.cursor("a") == "A"
        assert recorder.record_batch("a", [_text_row("c", "C"), {"id": "bad"}], cursor="B") is True
        with pytest.raises(RuntimeError, match="recording stopped"):
            recorder.flush(10)
        assert recorder.cursor("a") == "A"
        with pytest.raises(RuntimeError):
            recorder.record_batch("a", [_text_row("d", "D")], cursor="C")
    finally:
        recorder.stop()


def test_two_worker_admission_retains_fifo_and_pending_slot(tmp_path, monkeypatch):
    class Worker:
        def __init__(self, *_args):
            self._worker = SimpleNamespace(is_alive=lambda: True)
            self.pending = True
            self.last_activity = 0.0
            self.stopped = False
        def set_on_commit(self, callback): self.commit = callback
        def set_on_error(self, callback): pass
        def record_batch(self, *_args, **_kwargs): return True
        def stop(self): self.stopped = True; return True
        def error(self, _session): return None
    monkeypatch.setattr(pact_recorder_module, "_RecorderWorker", Worker)
    recorder = PactRecorder(tmp_path)
    try:
        assert recorder.record_batch("a", [_text_row("a", "A")]) is True
        assert recorder.record_batch("b", [_text_row("b", "B")]) is True
        assert recorder.record_batch("c", [_text_row("c", "C")]) is False
        assert recorder.record_batch("d", [_text_row("d", "D")]) is False
        assert len(recorder._recorders) == 2
        assert recorder.record_batch("c", [_text_row("c", "C")]) is False
        recorder._recorders["a"].pending = False
        recorder._retire_idle(now=31.0)
        assert recorder.record_batch("d", [_text_row("d", "D")]) is False
        assert recorder.record_batch("c", [_text_row("c", "C")]) is True
        assert len(recorder._recorders) == 2
    finally:
        recorder.stop()


def test_exact_binding_cannot_reuse_another_sources_name(tmp_path):
    recorder = PactRecorder(tmp_path)
    try:
        recorder.bind_source("a", "http://localhost:4100", "agent-a", "runtime-a")
        assert recorder.record_batch("a", [_text_row("a", "A")], cursor="A") is True
        recorder.flush()
        assert recorder.cursor("a") == "A"
        with pytest.raises(RuntimeError, match="another runtime"):
            recorder.bind_source("a", "http://localhost:4100", "agent-b", "runtime-b")
    finally:
        recorder.stop()
    restarted = PactRecorder(tmp_path)
    try:
        restarted.bind_source("a", "http://localhost:4100", "agent-b", "runtime-b")
        with pytest.raises(RuntimeError, match="exact source receipt"):
            restarted.cursor("a")
        assert restarted.record_batch("a", [_text_row("b", "must not mix")], cursor="B") is True
        with pytest.raises(RuntimeError, match="recording stopped"):
            restarted.flush()
    finally:
        restarted.stop()


def test_failed_worker_retirement_keeps_failure_latched(tmp_path):
    recorder = PactRecorder(tmp_path)
    try:
        assert recorder.record_batch("a", [{"id": "bad"}], cursor="A") is True
        with pytest.raises(RuntimeError):
            recorder.flush()
        recorder._retire_idle(now=time.monotonic() + 31)
        assert "a" not in recorder._recorders
        assert recorder.error("a") is not None
        with pytest.raises(RuntimeError, match="recording stopped"):
            recorder.flush()
        with pytest.raises(RuntimeError, match="recording stopped"):
            recorder.record_batch("a", [_text_row("b", "B")], cursor="B")
    finally:
        recorder.stop()


def test_initial_state_failure_is_reported_without_silent_pending(tmp_path):
    (tmp_path / "a").write_text("not a directory")
    recorder = PactRecorder(tmp_path)
    try:
        assert recorder.record_batch("a", [_text_row("a", "A")]) is True
        with pytest.raises(RuntimeError, match="recording stopped"):
            recorder.flush(2)
        assert recorder.error("a")
    finally:
        recorder.stop()


def test_retirement_never_releases_unconfirmed_process_slot(tmp_path):
    recorder = PactRecorder(tmp_path)
    class SurvivingWorker:
        pending = False
        last_activity = 0.0
        def stop(self): return False
    worker = SurvivingWorker()
    recorder._recorders["a"] = worker
    recorder._retire_idle(now=31.0)
    assert recorder._recorders.get("a") is worker
    assert "a" in recorder._retiring
    assert recorder.error("a") is not None
    recorder._recorders.clear()  # Fixture owns no actual process.
    recorder.stop()


def _missing_engine_worker(sessions_root, rows, events, parent_pid):
    def missing():
        raise ImportError("native engine unavailable")
    pact_recorder_module._default_engine = missing
    _REAL_WORKER_MAIN(sessions_root, rows, events, parent_pid)


def test_missing_engine_reports_failure_for_the_admitted_session(tmp_path, monkeypatch):
    monkeypatch.setattr(pact_recorder_module, "_worker_main", _missing_engine_worker)
    recorder = PactRecorder(tmp_path)
    try:
        assert recorder.record_batch("a", [_text_row("a", "A")]) is True
        with pytest.raises(RuntimeError, match="native engine unavailable"):
            recorder.flush(2)
        assert recorder.error("a")
    finally:
        recorder.stop()


def test_unexpected_worker_exit_becomes_visible_without_more_input(tmp_path, monkeypatch):
    monkeypatch.setattr(pact_recorder_module, "_worker_main", _blocked_session_worker)
    recorder = PactRecorder(tmp_path)
    try:
        assert recorder.record_batch("blocked", [_text_row("a", "A")]) is True
        deadline = time.monotonic() + 5
        while not (tmp_path / "entered").exists() and time.monotonic() < deadline:
            time.sleep(.01)
        assert (tmp_path / "entered").exists()
        worker = recorder._recorders["blocked"]
        worker._worker.terminate()
        worker._worker.join(2)
        deadline = time.monotonic() + 3
        while recorder.error("blocked") is None and time.monotonic() < deadline:
            time.sleep(.01)
        assert recorder.error("blocked") is not None
        with pytest.raises(RuntimeError):
            recorder.flush(.1)
    finally:
        (tmp_path / "release").touch()
        recorder.stop()


def test_parent_cursor_never_turns_stat_failure_into_genesis(tmp_path, monkeypatch):
    path = tmp_path / "a/pact/session.pact"
    original = Path.stat
    def denied(candidate, *args, **kwargs):
        if candidate == path:
            raise PermissionError("cannot inspect native history")
        return original(candidate, *args, **kwargs)
    monkeypatch.setattr(Path, "stat", denied)
    recorder = PactRecorder(tmp_path)
    try:
        with pytest.raises(PermissionError, match="cannot inspect"):
            recorder.cursor("a")
    finally:
        recorder.stop()


def _text_row(mid: str, text: str, *, role: str = "agent", when: int = 1_700_000_000_000):
    return {
        "id": mid,
        "messageId": mid,
        "role": role,
        "when": when,
        "text": text,
    }


def _blocked_session_worker(sessions_root, rows, events, parent_pid):
    original = pact_recorder_module._SessionState.ensure_tree

    def ensure_tree(state, engine):
        if state.session_dir.name == "blocked":
            (Path(sessions_root) / "entered").touch()
            while not (Path(sessions_root) / "release").exists():
                time.sleep(0.01)
        return original(state, engine)

    pact_recorder_module._SessionState.ensure_tree = ensure_tree
    _REAL_WORKER_MAIN(sessions_root, rows, events, parent_pid)


def test_blocked_history_does_not_block_another_sessions_commit(tmp_path, monkeypatch):
    # The fixture parks actual native-open admission, not an artificial parent
    # queue. A shared worker cannot reach the healthy session until release.
    monkeypatch.setattr(pact_recorder_module, "_worker_main", _blocked_session_worker)
    recorder = PactRecorder(tmp_path)
    try:
        recorder.record("blocked", _text_row("b", "blocked history"), cursor="b")
        deadline = time.monotonic() + 5
        while not (tmp_path / "entered").exists() and time.monotonic() < deadline:
            time.sleep(0.01)
        assert (tmp_path / "entered").exists()
        recorder.record("healthy", _text_row("h", "healthy history"), cursor="h")
        deadline = time.monotonic() + 5
        while recorder.cursor("healthy") is None and time.monotonic() < deadline:
            time.sleep(0.01)
        assert recorder.cursor("healthy") == "h"
        assert recorder.cursor("blocked") is None
    finally:
        (tmp_path / "release").touch()
        recorder.stop()


def test_stop_cannot_overtake_an_admitted_enqueue(tmp_path, monkeypatch):
    entered = threading.Event()
    release = threading.Event()
    stopped = threading.Event()
    order = []

    class Worker:
        def __init__(self, *_args):
            self.pending = False
            self.last_activity = time.monotonic()

        def set_on_commit(self, _callback):
            pass

        def set_on_error(self, _callback):
            pass

        def record_batch(self, *_args, **_kwargs):
            entered.set()
            assert release.wait(5)
            order.append("enqueued")
            self.pending = True
            return True

        def stop(self):
            order.append("stopped")

    monkeypatch.setattr(pact_recorder_module, "_RecorderWorker", Worker)
    recorder = PactRecorder(tmp_path)
    writer = threading.Thread(target=lambda: recorder.record("a", _text_row("a", "body")))
    stopper = threading.Thread(target=lambda: (recorder.stop(), stopped.set()))
    writer.start()
    try:
        assert entered.wait(5)
        stopper.start()
        assert not stopped.wait(0.1)
    finally:
        release.set()
        writer.join(5)
        if stopper.ident is not None:
            stopper.join(5)
    assert order == ["enqueued", "stopped"]
    with pytest.raises(RuntimeError, match="stopped"):
        recorder.record("a", _text_row("b", "late"))


def test_stop_signals_all_session_workers_before_waiting(tmp_path):
    entered = [threading.Event(), threading.Event()]
    release = threading.Event()

    class Worker:
        def __init__(self, marker):
            self.marker = marker

        def stop(self):
            self.marker.set()
            assert release.wait(5)

    recorder = PactRecorder(tmp_path)
    recorder._recorders = {str(i): Worker(marker) for i, marker in enumerate(entered)}
    stopper = threading.Thread(target=recorder.stop)
    stopper.start()
    try:
        assert entered[0].wait(1)
        assert entered[1].wait(1)
    finally:
        release.set()
        stopper.join(5)
    assert not stopper.is_alive()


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


@pytest.mark.parametrize("batch", [False, True])
def test_existing_file_size_does_not_reject_before_worker_enqueue(
    tmp_path: Path, batch: bool,
) -> None:
    pact = tmp_path / "Bravo" / "pact" / "session.pact"
    pact.parent.mkdir(parents=True)
    with pact.open("wb") as handle:
        handle.truncate(8 * 1024 * 1024 + 1)

    queued: list[object] = []

    class _Rows:
        def put_nowait(self, value: object) -> None:
            queued.append(value)

    recorder = pact_recorder_module._RecorderWorker.__new__(pact_recorder_module._RecorderWorker)
    recorder._sessions_root = tmp_path
    recorder._rows = _Rows()
    recorder._admission_lock = threading.Lock()
    recorder._pending_done = threading.Event()
    recorder.pending = False
    recorder.last_activity = time.monotonic()

    if batch:
        recorder.record_batch("Bravo", [_text_row("m1", "new answer")], cursor="2")
    else:
        recorder.record("Bravo", _text_row("m1", "new answer"), cursor="2")

    # File validity is checked by the native writer, not a lifetime byte cap
    # in the enqueue path. Real-file append/reopen is covered separately.
    assert len(queued) == 1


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
    # Direct worker fixture exercises its parent-death/queue-drain lifecycle.
    rec = pact_recorder_module._RecorderWorker(sessions_root=Path(sessions_root))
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
    recorder.flush()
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
    from lens_nexus_plugin.pact.artifacts import session_artifact_groups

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
    from lens_nexus_plugin.pact.artifacts import session_artifact_groups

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
    from lens_nexus_plugin.pact.artifacts import session_artifact_groups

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


def test_session_artifacts_ignore_historical_pactbin1_archives(
    recorder: PactRecorder, tmp_path: Path
) -> None:
    """PACTBIN1 bytes remain offline and never enter the live brief."""
    from lens_nexus_plugin.pact.artifacts import session_artifact_groups

    recorder.record_batch(
        "s_history",
        [_tool_row("call_current", "Write", {"file_path": "/work/current.md"})],
        cursor="current-turn",
    )
    recorder.flush()

    engine = pact_recorder_module._default_engine()
    pact_dir = tmp_path / "s_history" / "pact"
    (pact_dir / "session.pre-v0.1.pact").write_bytes(b"PACTBIN1fixture")

    result = session_artifact_groups(engine, tmp_path, "s_history")
    assert [group["label"] for group in result["groups"]] == ["LATEST"]
    assert [
        artifact["name"]
        for group in result["groups"]
        for artifact in group["artifacts"]
    ] == ["current.md"]

    searched = session_artifact_groups(
        engine, tmp_path, "s_history", query="history"
    )
    assert searched == {"session_id": "s_history", "total": 0, "groups": []}


def test_latest_artifacts_are_the_full_last_completed_turn(
    recorder: PactRecorder, tmp_path: Path
) -> None:
    from lens_nexus_plugin.pact.artifacts import session_artifact_groups

    first = _tool_row("old", "Write", {"file_path": "/work/old.md"})
    first["when"] = 1_700_000_000_000
    latest_a = _tool_row("new-a", "Edit", {"file_path": "/work/new-a.ts"})
    latest_a["when"] = 1_700_000_100_000
    latest_b = _tool_row("new-b", "Write", {"file_path": "/work/new-b.md"})
    latest_b["when"] = 1_700_000_101_000

    recorder.record_batch("s_turns", [first], cursor="turn-1")
    recorder.flush()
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
    from lens_nexus_plugin.pact.session_projection import session_transcript_rows

    text = _text_row("message-1", "durable text", role="operator", when=1234)
    text.update({"streamEventId": "stream-8", "sourceSeq": "8", "from": "Owner"})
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
        "turnId": "cursor:turn-8",
        "streamEventId": "stream-8",
        "sourceSeq": "8",
        "role": "operator",
        "from": "Owner",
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
    from lens_nexus_plugin.pact.session_projection import _bounded_transcript_rows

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
    from lens_nexus_plugin.pact.session_projection import _bounded_transcript_rows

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

        from lens_nexus_plugin.pact.artifacts import session_artifact_groups

        groups = session_artifact_groups(
            pact_recorder_module._default_engine(), tmp_path, "s_a"
        )
        assert groups["total"] == 1
        assert groups["groups"][0]["artifacts"][0]["path"] == "/work/batch.md"
    finally:
        rec.stop()


def test_turn_batch_rejects_repeated_row_ids_whole(tmp_path: Path) -> None:
    state = pact_recorder_module._SessionState(tmp_path / "s_a")
    duplicate = _text_row("m1", "only once in batch")
    batch = {pact_recorder_module._BATCH_ROWS_KEY: [duplicate, dict(duplicate)]}
    try:
        state.buffer(batch, "2")
        with pytest.raises(Exception):
            state.drain_backlog(pact_recorder_module._default_engine())
        assert state.tree.latest_receipt() is None
        assert state.cursor is None
        assert list(state.backlog) == [(batch, "2")]
    finally:
        state.close()

def test_turn_batch_retains_every_row_when_one_is_malformed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    engine = pact_recorder_module._default_engine()
    state = pact_recorder_module._SessionState(tmp_path / "s_a")
    original = pact_recorder_module._native_message
    def convert(engine, row, *, turn_key):
        if row["id"] == "bad":
            raise ValueError("malformed row")
        return original(engine, row, turn_key=turn_key)
    monkeypatch.setattr(pact_recorder_module, "_native_message", convert)
    batch = {pact_recorder_module._BATCH_ROWS_KEY: [
        _text_row("good1", "good one"), _text_row("bad", "bad one"),
        _text_row("good2", "good two")]}
    try:
        state.buffer(batch, "3")
        with pytest.raises(ValueError, match="malformed row"):
            state.drain_backlog(engine)
        assert state.tree.latest_receipt() is None
        assert list(state.backlog) == [(batch, "3")]
        assert state.cursor is None
        with pytest.raises(RuntimeError, match="predecessor"):
            state.drain_backlog(engine)
    finally:
        state.close()

def test_replay_turns_preserve_one_native_transaction_per_turn(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    engine = pact_recorder_module._default_engine()
    state = pact_recorder_module._SessionState(tmp_path / "s_a")
    def eager_forbidden(*args, **kwargs):
        raise AssertionError("bounded append must not seal an eager tree")
    monkeypatch.setattr(engine.ContextTree, "seal_staged", eager_forbidden)
    try:
        for index in range(3):
            state.buffer({pact_recorder_module._BATCH_ROWS_KEY: [
                _text_row(f"m{index}", f"turn {index}")]}, str(index + 1))
        state.drain_backlog(engine)
        state.save()
        assert state.tree.latest_receipt()["version"]["revision"] == 3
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
    recorder.flush()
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


def test_recorder_startup_never_renames_engine_owned_pact_bytes(tmp_path: Path) -> None:
    session_dir = tmp_path / "s_a"
    pact_path = session_dir / "pact" / "session.pact"
    pact_path.parent.mkdir(parents=True)
    pactbin2_bytes = b"PACTBIN2engine-owned-evidence"
    pact_path.write_bytes(pactbin2_bytes)
    sidecar = session_dir / "nexus_recorder.json"
    sidecar.write_text(json.dumps({"cursor": "legacy-99", "seen": ["old"]}))

    rec = PactRecorder(sessions_root=tmp_path)
    try:
        assert pact_path.read_bytes() == pactbin2_bytes
        assert json.loads(sidecar.read_text())["cursor"] == "legacy-99"
        with pytest.raises(Exception):
            rec.cursor("s_a")
        assert pact_path.read_bytes() == pactbin2_bytes
    finally:
        rec.stop()


def test_writer_takeover_preserves_pact_and_cursor_pair(tmp_path: Path) -> None:
    session_dir = tmp_path / "s_a"
    pact_path = session_dir / "pact" / "session.pact"
    pact_path.parent.mkdir(parents=True)
    pactbin2_bytes = b"PACTBIN2locked"
    pact_path.write_bytes(pactbin2_bytes)
    sidecar = session_dir / "nexus_recorder.json"
    sidecar.write_text(
        json.dumps({"cursor": "legacy-4", "seen": ["old"]})
    )
    lock_handle = open(session_dir / ".writer.lock", "a+")
    fcntl.flock(lock_handle, fcntl.LOCK_EX | fcntl.LOCK_NB)

    state = pact_recorder_module._SessionState(session_dir)
    try:
        assert state.writer is False
        assert pact_path.read_bytes() == pactbin2_bytes

        fcntl.flock(lock_handle, fcntl.LOCK_UN)
        lock_handle.close()
        lock_handle = None

        assert state.try_acquire_writer() is True
        assert pact_path.read_bytes() == pactbin2_bytes
        assert json.loads(sidecar.read_text())["cursor"] == "legacy-4"
    finally:
        if lock_handle is not None:
            fcntl.flock(lock_handle, fcntl.LOCK_UN)
            lock_handle.close()
        state.close()


def test_native_open_failure_is_attempted_once_and_fails_closed(tmp_path: Path) -> None:
    attempts = []
    def broken_open(*args, **kwargs):
        attempts.append(args)
        raise RuntimeError("broken durable file")
    engine = SimpleNamespace(PACT_APPEND_CAPABILITY="pact.append.v1",
                             open_append_writer=broken_open)
    state = pact_recorder_module._SessionState(tmp_path / "s_a")
    batch = {pact_recorder_module._BATCH_ROWS_KEY: [
        _text_row("m1", "one"), _text_row("m2", "two"), _text_row("m3", "three")]}
    try:
        state.buffer(batch, "3")
        with pytest.raises(RuntimeError, match="broken durable file"):
            state.drain_backlog(engine)
        with pytest.raises(RuntimeError, match="predecessor"):
            state.drain_backlog(engine)
        assert len(attempts) == 1
        assert state.cursor is None
        assert list(state.backlog) == [(batch, "3")]
    finally:
        state.close()

def test_pactbin1_is_rejected_as_an_offline_legacy_artifact(tmp_path: Path) -> None:
    session_dir = tmp_path / "s_legacy"
    pact_path = session_dir / "pact" / "session.pact"
    pact_path.parent.mkdir(parents=True)
    pact_path.write_bytes(b"PACTBIN1fixture")
    opened = False

    class ContextTree:
        @classmethod
        def from_file(cls, _path):
            nonlocal opened
            opened = True
            raise AssertionError("PACTBIN1 must not reach the engine")

    engine = SimpleNamespace(
        context=SimpleNamespace(base=SimpleNamespace(ContextTree=ContextTree))
    )
    state = pact_recorder_module._SessionState(session_dir)
    try:
        with pytest.raises(RuntimeError, match="PACTBIN1.*offline legacy"):
            state.ensure_tree(engine)
        assert opened is False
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
    recorder.flush()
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


def test_worker_failure_is_reported_once_and_not_acknowledged_as_success(tmp_path: Path) -> None:
    # An unreadable durable file is a real child-process failure, not a mocked
    # parent queue. Its bytes must remain untouched and healthy lanes continue.
    pact = tmp_path / "broken" / "pact" / "session.pact"
    pact.parent.mkdir(parents=True)
    pact.write_bytes(b"PACTBIN1-not-a-current-recording")
    rec = PactRecorder(tmp_path)
    failures: list[tuple[str, str]] = []
    notified = threading.Event()

    def failed(session: str, detail: str) -> None:
        failures.append((session, detail))
        notified.set()

    rec.set_on_error(failed)
    try:
        rec.record("broken", _text_row("m1", "must not disappear"), cursor="1")
        assert notified.wait(5)
        assert rec.error("broken")
        with pytest.raises(RuntimeError, match="recording stopped"):
            rec.flush()
        with pytest.raises(RuntimeError, match="recording stopped"):
            rec.record("broken", _text_row("m2", "later"), cursor="2")
        rec.record("healthy", _text_row("h", "still records"), cursor="h")
        rec._recorders["healthy"].flush()
        assert rec.cursor("healthy") == "h"
        with pytest.raises(Exception):
            rec.cursor("broken")
        assert len(failures) == 1
        assert pact.read_bytes() == b"PACTBIN1-not-a-current-recording"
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
        with pytest.raises(TimeoutError):
            second.flush(timeout=0.2)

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
        assert second.record("s_a", _text_row("m1", "winner one"), cursor="1")
        assert second.record("s_a", _text_row("m2", "shared two"), cursor="2") is False
        with pytest.raises(TimeoutError):
            second.flush(timeout=0.2)
        first.record("s_a", _text_row("m2", "shared two"), cursor="2")
        first.flush()
        first.stop()
        second.flush()
        assert second.record("s_a", _text_row("m2", "shared two"), cursor="2")
        second.flush()
        assert second.record("s_a", _text_row("m3", "takeover three"), cursor="3")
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
        # Admission retains the predecessor; flush cannot claim durability
        # while the first worker still owns its lock.
        with pytest.raises(TimeoutError):
            second.flush(timeout=0.2)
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
        with pytest.raises(TimeoutError):
            replacement.flush(timeout=0.2)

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


def test_drain_backlog_retains_failed_row_and_every_successor(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    engine = pact_recorder_module._default_engine()
    state = pact_recorder_module._SessionState(tmp_path / "s_a")
    original = pact_recorder_module._native_message
    def convert(engine, row, *, turn_key):
        if row["id"] == "bad":
            raise RuntimeError("bad buffered row")
        return original(engine, row, turn_key=turn_key)
    monkeypatch.setattr(pact_recorder_module, "_native_message", convert)
    try:
        state.buffer(_text_row("good1", "good one"), "1")
        state.buffer(_text_row("bad", "bad row"), "2")
        state.buffer(_text_row("good2", "good two"), "3")
        with pytest.raises(RuntimeError, match="bad buffered row"):
            state.drain_backlog(engine)
        assert [row[0]["id"] for row in state.backlog] == ["bad", "good2"]
        assert state.cursor == "1"
        assert state.tree.latest_receipt()["row_ids"] == ["good1"]
        rendered = str(_projection(tmp_path, "s_a"))
        assert "good one" in rendered
        assert "good two" not in rendered and "bad row" not in rendered
    finally:
        state.close()

def test_drain_backlog_aborts_session_when_native_append_fails(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    state = pact_recorder_module._SessionState(tmp_path / "s_a")
    attempted = []
    def failed_commit(_engine, _state, rows):
        attempted.append([row["id"] for row, _cursor in rows])
        raise RuntimeError("native append failed")
    monkeypatch.setattr(pact_recorder_module, "_commit_rows", failed_commit)
    try:
        state.buffer(_text_row("bad", "bad"), "1")
        state.buffer(_text_row("later", "later"), "2")
        with pytest.raises(RuntimeError, match="native append failed"):
            state.drain_backlog(object())
        with pytest.raises(RuntimeError, match="predecessor"):
            state.drain_backlog(object())
        with pytest.raises(RuntimeError, match="predecessor"):
            state.save()
        assert attempted == [["bad"]]
        assert [row[0]["id"] for row in state.backlog] == ["bad", "later"]
    finally:
        state.close()

def test_drain_backlog_retains_batch_when_receipt_delivery_raises(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from lens_nexus_plugin.pact.append_writer import AppendWriter, native_cursor
    engine = pact_recorder_module._default_engine()
    state = pact_recorder_module._SessionState(tmp_path / "s_a")
    original = AppendWriter.append
    def late_failure(writer, *args, **kwargs):
        original(writer, *args, **kwargs)
        raise RuntimeError("late receipt delivery failure")
    monkeypatch.setattr(AppendWriter, "append", late_failure)
    try:
        state.buffer(_text_row("first", "durable without local acknowledgement"), "1")
        state.buffer(_text_row("later", "must not follow uncertain delivery"), "2")
        with pytest.raises(RuntimeError, match="late receipt delivery failure"):
            state.drain_backlog(engine)
        assert state._staged_cleanup_failed
        assert [row[0]["id"] for row in state.backlog] == ["first", "later"]
        with pytest.raises(RuntimeError, match="predecessor"):
            state.save()
        assert native_cursor(state.pact_path)["row_ids"] == ["first"]
        assert native_cursor(state.pact_path)["checkpoint"] == "1"
    finally:
        state.close()

def test_failed_native_persistence_retains_batch_for_exact_restart_replay(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from lens_nexus_plugin.pact.append_writer import AppendWriter
    engine = pact_recorder_module._default_engine()
    state = pact_recorder_module._SessionState(tmp_path / "s_a")
    original = AppendWriter.append
    replay = _text_row("bad", "replay identical rejected content")
    try:
        pact_recorder_module._commit_row(engine, state, _text_row("first", "durable"), "1")
        state.save()
        def rejected(writer, *args, **kwargs):
            raise OSError("native persistence refused")
        monkeypatch.setattr(AppendWriter, "append", rejected)
        state.buffer(replay, "2")
        with pytest.raises(OSError, match="native persistence refused"):
            state.drain_backlog(engine)
        assert state._staged_cleanup_failed
        assert state.cursor == "1"
        assert state.tree.latest_receipt()["row_ids"] == ["first"]
        assert list(state.backlog) == [(replay, "2")]
        with pytest.raises(RuntimeError, match="predecessor"):
            state.drain_backlog(engine)
    finally:
        state.close()
        monkeypatch.setattr(AppendWriter, "append", original)
    recovered = pact_recorder_module._SessionState(tmp_path / "s_a")
    try:
        recovered.buffer(replay, "2")
        recovered.drain_backlog(engine)
        recovered.save()
        assert recovered.cursor == "2"
        assert recovered.tree.latest_receipt()["row_ids"] == ["bad"]
        rendered = str(_projection(tmp_path, "s_a"))
        assert "durable" in rendered and "replay identical rejected content" in rendered
    finally:
        recovered.close()

def test_dirty_receipt_with_empty_backlog_remains_cache_save_candidate(tmp_path: Path) -> None:
    engine = pact_recorder_module._default_engine()
    state = pact_recorder_module._SessionState(tmp_path / "s_a")
    try:
        state.buffer(_text_row("m1", "durable before cache"), "1")
        assert state.drain_backlog(engine)
        assert state.dirty and not state.backlog
        receipt = state.tree.latest_receipt()
        assert state.drain_backlog(engine)
        assert state.save()
        assert not state.dirty
        assert not state.drain_backlog(engine)
        assert state.tree.latest_receipt() == receipt
    finally:
        state.close()

def test_native_receipt_survives_transient_sidecar_cache_failure(tmp_path: Path) -> None:
    session_dir = tmp_path / "s_a"
    blocked_tmp = session_dir / "nexus_recorder.json.tmp"
    blocked_tmp.mkdir(parents=True)
    rec = PactRecorder(sessions_root=tmp_path)
    try:
        rec.record("s_a", _text_row("m1", "worker save retry"), cursor="1")
        rec.flush()
        assert rec.cursor("s_a") == "1"
        assert rec.error("s_a") is None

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


def test_turn_cursor_and_commit_follow_native_receipt_not_sidecar_cache(tmp_path: Path) -> None:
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

        assert rec.cursor("s_a") == "turn-2"
        assert commits == ["s_a"]
        assert rec.error("s_a") is None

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
