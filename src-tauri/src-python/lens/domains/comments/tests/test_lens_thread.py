"""Exercise the isolated agent CLI against the same SQLite store Lens uses."""
from __future__ import annotations

import asyncio
import json
import os
import sqlite3
import subprocess
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, contextmanager
from pathlib import Path
from threading import Barrier

import pytest

from lens.domains.comments.reply_ingress import ReplyIngress
from lens.domains.comments.service import CommentsService
from lens.domains.comments.tests.test_comment_admission import _FakeHandle, append, open_thread, run, store, task
from lens.domains.comments.tests.test_comment_threads import _close, _entries
from lens.domains.comments.threads import comment_task_summaries
from lens.schemas import CommentTaskSummariesArgs

SCRIPT = Path(__file__).resolve().parents[1] / "lens_thread.py"

_INGRESS_LOCK = threading.Lock()
_ACTIVE_INGRESS: dict[str, tuple[int, "_IngressThread"]] = {}


class _IngressThread:
    def __init__(self, app_handle: _FakeHandle) -> None:
        self._app_handle = app_handle
        self._loop = asyncio.new_event_loop()
        self._door = ReplyIngress(app_handle)
        self._ready = threading.Event()
        self._error: BaseException | None = None
        self._thread = threading.Thread(target=self._run, daemon=True)

    def _run(self) -> None:
        asyncio.set_event_loop(self._loop)
        try:
            self._loop.run_until_complete(self._door.start())
        except BaseException as exc:  # noqa: BLE001
            self._error = exc
            self._ready.set()
            return
        self._ready.set()
        self._loop.run_forever()
        self._loop.run_until_complete(self._door.stop())
        self._loop.close()

    def start(self) -> None:
        self._thread.start()
        assert self._ready.wait(timeout=5)
        if self._error is not None:
            raise self._error

    def stop(self) -> None:
        self._loop.call_soon_threadsafe(self._loop.stop)
        self._thread.join(timeout=5)


@contextmanager
def _ensure_reply_ingress(home: Path):
    key = os.path.abspath(home)
    sock = Path(key) / "comment-reply" / "reply.sock"
    if sock.exists():
        yield
        return
    with _INGRESS_LOCK:
        entry = _ACTIVE_INGRESS.get(key)
        if entry is None:
            runner = _IngressThread(_FakeHandle())
            runner.start()
            _ACTIVE_INGRESS[key] = (1, runner)
        else:
            _ACTIVE_INGRESS[key] = (entry[0] + 1, entry[1])
    try:
        yield
    finally:
        to_stop: _IngressThread | None = None
        with _INGRESS_LOCK:
            count, runner = _ACTIVE_INGRESS[key]
            if count <= 1:
                del _ACTIVE_INGRESS[key]
                to_stop = runner
            else:
                _ACTIVE_INGRESS[key] = (count - 1, runner)
        if to_stop is not None:
            to_stop.stop()


def cli(home: Path, *args: str, stdin: str = "", who: str = "", guard_bus: bool = False):
    is_reply = "reply" in args
    expected_sock = str(Path(os.path.abspath(home)) / "comment-reply" / "reply.sock")
    command = [sys.executable, "-I"]
    if guard_bus:
        # reply routes ONLY over Lens's local reply.sock and never opens SQLite
        # or any external network/bus client; non-reply commands open no sockets at all.
        command += ["-c", f"""
import runpy, sys
IS_REPLY = {is_reply!r}
EXPECTED_SOCK = {expected_sock!r}
def guard(event, args):
    if event.startswith(('subprocess.', 'os.spawn', 'os.exec', 'os.posix_spawn', 'os.system')):
        raise AssertionError(event)
    if IS_REPLY and event == 'sqlite3.connect':
        raise AssertionError(event)
    if event == 'socket.connect':
        if not IS_REPLY or len(args) < 2 or args[1] != EXPECTED_SOCK:
            raise AssertionError((event, args))
    elif not IS_REPLY and event.startswith('socket.'):
        raise AssertionError(event)
sys.addaudithook(guard)
sys.argv = sys.argv[1:]
runpy.run_path(sys.argv[0], run_name='__main__')
"""]
    ctx = _ensure_reply_ingress(home) if is_reply else _noop_ctx()
    with ctx:
        return subprocess.run(
            [*command, str(SCRIPT), "--home", str(home), *args], input=stdin,
            text=True, capture_output=True, timeout=20, check=False,
            env={**os.environ, "NEXUS_NAME": who},
        )


@contextmanager
def _noop_ctx():
    yield


def test_script_reply_is_visible_to_running_reader_and_in_timestamp_free_history(store):
    work = task()
    thread = open_thread(work.id)
    other = open_thread(work.id)
    append(other.id, "Separate discussion")
    first = append(thread.id, 'Check "history"\nagain')
    discussion = f"{work.ref}/{thread.ref}"
    service = CommentsService()
    handle = _FakeHandle()
    assert run(service.latest_entry_id(handle)).id == first.id
    start_ms = int(time.time() * 1000)
    body = '  café "yes"\nsecond line\n'
    reply = cli(store["home"], "reply", discussion, stdin=body, who="auditor", guard_bus=True)
    assert reply.returncode == 0, reply.stderr
    assert reply.stdout.splitlines() == [f"Replied on {discussion}."]
    assert reply.stderr == ""
    entries = _entries(thread.id).entries
    assert len(entries) == 2
    entry = entries[-1]
    assert (entry.number, entry.kind, entry.source, entry.body) == (2, "reply", "local_script", body)
    assert entry.author.model_dump() == {"type": "agent", "id": "auditor", "label": "auditor"}
    assert entry.relay is None and entry.recipients == []
    assert entry.reply_capability_id is None
    assert start_ms <= entry.created_at <= int(time.time() * 1000)
    assert run(service.latest_entry_id(handle)).id == entry.id
    summary, = comment_task_summaries(CommentTaskSummariesArgs(task_ids=[work.id])).summaries
    assert summary.count == 3
    assert (summary.latest.id, summary.latest.source, summary.latest.relay) == (entry.id, "local_script", None)
    assert summary.latest.author == entry.author
    history = cli(store["home"], "history", discussion)
    assert history.returncode == 0, history.stderr
    context, *entries = [json.loads(line) for line in history.stdout.splitlines()]
    assert (context["thread"], context["type"]) == (discussion, "task")
    assert context["reply"].endswith(f'reply {discussion} "<your reply>"')
    assert entries == [
        {"type": "message-thread", "source": "action-board", "payload": {
            "id": discussion, "type": "task", "seq": 0, "content": first.body,
        }, "speaker": "user"},
        {"type": "message-thread", "source": "action-board", "payload": {
            "id": discussion, "type": "task", "seq": 1, "content": body,
        }, "speaker": "auditor"},
    ]


def test_concurrent_writers_allocate_consecutive_numbers_inside_the_writer_lock(store):
    work = task()
    thread = open_thread(work.id)
    discussion = f"{work.ref}/{thread.ref}"
    ready = Barrier(3)

    def write(who):
        ready.wait(timeout=10)
        return cli(store["home"], "reply", discussion, f"body from {who}", "--who", who, who="ignored")

    with closing(sqlite3.connect(store["db"])) as writer, ThreadPoolExecutor(max_workers=2) as pool:
        writer.execute("BEGIN IMMEDIATE")
        futures = [pool.submit(write, who) for who in ("analyst", "auditor")]
        ready.wait(timeout=10)
        writer.execute(
            "INSERT INTO comment_entries (id, thread_id, number, kind, author_type, author_id,"
            " author_label, source, body, created_at) VALUES ('first', ?, 1, 'note', 'user',"
            " 'user', 'User', 'local_user', 'question', ?)", (thread.id, time.time()),
        )
        time.sleep(0.2)  # Give the two external processes time to contend for Lens's lock.
        writer.commit()
        for future in futures:
            result = future.result()
            assert result.returncode == 0, result.stderr
        assert writer.execute("PRAGMA integrity_check").fetchone() == ("ok",)
    entries = _entries(thread.id).entries
    assert [entry.number for entry in entries] == [1, 2, 3]
    assert {(e.author.id, e.body) for e in entries[1:]} == {("analyst", "body from analyst"), ("auditor", "body from auditor")}


def test_history_includes_committed_wal_entries_from_before_the_script(store):
    work = task()
    thread = open_thread(work.id)
    discussion = f"{work.ref}/{thread.ref}"
    history = cli(store["home"], "history", discussion)
    # The context line only: no entries yet.
    assert history.returncode == 0 and len(history.stdout.splitlines()) == 1
    assert json.loads(history.stdout)["thread"] == discussion
    with closing(sqlite3.connect(store["db"])) as writer:
        writer.execute(
            """INSERT INTO comment_entries
                 (id, thread_id, number, kind, author_type, author_id, author_label,
                  source, relay_provider_id, relay_message_id, body, created_at)
               VALUES ('old-reply', ?, 1, 'reply', 'agent', 'a_auditor', 'Auditor',
                       'relay', 'nexus', 'm_reply', 'All clear', 123456.5)""",
            (thread.id,),
        )
        writer.commit()
        history = cli(store["home"], "history", discussion)
        assert history.returncode == 0, history.stderr
        assert json.loads(history.stdout.splitlines()[1]) == {
            "type": "message-thread", "source": "action-board", "speaker": "a_auditor",
            "payload": {"id": discussion, "type": "task", "seq": 0, "content": "All clear"},
        }
        entry, = _entries(thread.id).entries
        assert (entry.source, entry.relay.message_id, entry.created_at) == ("relay", "m_reply", 123456500)


def test_missing_identity_unknown_id_and_closed_thread_refuse_without_an_append(store):
    work = task()
    thread = open_thread(work.id)
    discussion = f"{work.ref}/{thread.ref}"
    missing = cli(store["home"], "reply", discussion, "hello")
    assert missing.returncode != 0 and missing.stdout == ""
    assert "--who" in missing.stderr
    wrong = cli(store["home"], "reply", f"{task().ref}/{thread.ref}", "hello", who="auditor")
    assert wrong.returncode != 0 and wrong.stdout == ""
    assert wrong.stderr.splitlines() == ["Unknown Action Board thread."]
    _close(thread.id)
    closed = cli(store["home"], "reply", discussion, "hello", who="auditor")
    assert closed.returncode != 0 and closed.stdout == ""
    assert "closed" in closed.stderr
    assert _entries(thread.id).entries == []


def test_partial_comment_store_is_left_untouched(store):
    work = task()
    thread = open_thread(work.id)
    with closing(sqlite3.connect(store["db"])) as conn:
        conn.execute("DROP TRIGGER trg_comment_entries_append_only")
        bad = cli(store["home"], "reply", f"{work.ref}/{thread.ref}", "hello", who="auditor")
        assert bad.returncode != 0 and bad.stdout == "" and len(bad.stderr.splitlines()) == 1
        assert conn.execute("SELECT COUNT(*) FROM comment_entries").fetchone() == (0,)


@pytest.mark.parametrize("args", [("history", "T-1/TH-1"), ("reply", "T-1/TH-1", "hello")])
def test_unreadable_store_fails_on_one_line_without_creating_it(tmp_path, args):
    cache = tmp_path / "cache"
    cache.mkdir()
    result = cli(tmp_path, *args, who="auditor")
    assert result.returncode != 0
    assert result.stdout == ""
    assert len(result.stderr.splitlines()) == 1
    assert "Traceback" not in result.stderr
    assert list(cache.iterdir()) == []
