"""Exercise the isolated agent CLI against the same SQLite store Lens uses."""
from __future__ import annotations

import json
import os
import sqlite3
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path
from threading import Barrier

import pytest

from lens.domains.comments.service import CommentsService
from lens.domains.comments.tests.test_comment_admission import _FakeHandle, append, open_thread, run, store, task
from lens.domains.comments.tests.test_comment_threads import _close, _entries
from lens.domains.comments.threads import comment_task_summaries
from lens.schemas import CommentTaskSummariesArgs

SCRIPT = Path(__file__).resolve().parents[1] / "lens_thread.py"


def cli(home: Path, *args: str, stdin: str = "", who: str = "", guard_bus: bool = False):
    command = [sys.executable, "-I"]
    if guard_bus:
        # Fail on any network/IPC socket or attempt to launch an external bus client.
        command += ["-c", """
import runpy, sys
def guard(event, args):
    if event.startswith(('socket.', 'subprocess.', 'os.spawn', 'os.exec', 'os.posix_spawn', 'os.system')):
        raise AssertionError(event)
sys.addaudithook(guard)
sys.argv = sys.argv[1:]
runpy.run_path(sys.argv[0], run_name='__main__')
"""]
    return subprocess.run(
        [*command, str(SCRIPT), "--home", str(home), *args], input=stdin,
        text=True, capture_output=True, timeout=20, check=False,
        env={**os.environ, "NEXUS_NAME": who},
    )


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
    reply = cli(store["home"], "reply", discussion, stdin=body, who="beacon", guard_bus=True)
    assert reply.returncode == 0, reply.stderr
    assert reply.stdout.splitlines() == [f"Replied on {discussion}."]
    assert reply.stderr == ""
    entries = _entries(thread.id).entries
    assert len(entries) == 2
    entry = entries[-1]
    assert (entry.number, entry.kind, entry.source, entry.body) == (2, "reply", "local_script", body)
    assert entry.author.model_dump() == {"type": "agent", "id": "beacon", "label": "beacon"}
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
        }, "speaker": "beacon"},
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
        futures = [pool.submit(write, who) for who in ("alpha", "beacon")]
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
    assert {(e.author.id, e.body) for e in entries[1:]} == {("alpha", "body from alpha"), ("beacon", "body from beacon")}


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
               VALUES ('old-reply', ?, 1, 'reply', 'agent', 'a_beacon', 'Beacon',
                       'relay', 'nexus', 'm_reply', 'All clear', 123456.5)""",
            (thread.id,),
        )
        writer.commit()
        history = cli(store["home"], "history", discussion)
        assert history.returncode == 0, history.stderr
        assert json.loads(history.stdout.splitlines()[1]) == {
            "type": "message-thread", "source": "action-board", "speaker": "a_beacon",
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
    wrong = cli(store["home"], "reply", f"{task().ref}/{thread.ref}", "hello", who="beacon")
    assert wrong.returncode != 0 and wrong.stdout == ""
    assert wrong.stderr.splitlines() == ["Unknown Action Board thread."]
    _close(thread.id)
    closed = cli(store["home"], "reply", discussion, "hello", who="beacon")
    assert closed.returncode != 0 and closed.stdout == ""
    assert "closed" in closed.stderr
    assert _entries(thread.id).entries == []


def test_partial_comment_store_is_left_untouched(store):
    work = task()
    thread = open_thread(work.id)
    with closing(sqlite3.connect(store["db"])) as conn:
        conn.execute("DROP TRIGGER trg_comment_entries_append_only")
        bad = cli(store["home"], "reply", f"{work.ref}/{thread.ref}", "hello", who="beacon")
        assert bad.returncode != 0 and bad.stdout == "" and len(bad.stderr.splitlines()) == 1
        assert conn.execute("SELECT COUNT(*) FROM comment_entries").fetchone() == (0,)


@pytest.mark.parametrize("args", [("history", "T-1/TH-1"), ("reply", "T-1/TH-1", "hello")])
def test_unreadable_store_fails_on_one_line_without_creating_it(tmp_path, args):
    cache = tmp_path / "cache"
    cache.mkdir()
    result = cli(tmp_path, *args, who="beacon")
    assert result.returncode != 0
    assert result.stdout == ""
    assert len(result.stderr.splitlines()) == 1
    assert "Traceback" not in result.stderr
    assert list(cache.iterdir()) == []
