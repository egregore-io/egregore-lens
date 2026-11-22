"""Exercise the isolated agent CLI against the same sqlite store Lens uses."""
from __future__ import annotations

import json
import os
import sqlite3
import subprocess
import sys
from contextlib import closing
from pathlib import Path

from lens.domains.comments.tests.test_comment_admission import append, open_thread, store, task


SCRIPT = Path(__file__).resolve().parents[1] / "lens_thread.py"


def cli(home: Path, command: str, thread_ref: str, text: str = "") -> subprocess.CompletedProcess:
    return subprocess.run(
        [sys.executable, "-I", str(SCRIPT), command, thread_ref],
        input=text, text=True, capture_output=True, check=False,
        env={**os.environ, "LENS_DATA_HOME": str(home)},
    )


def test_history_orders_thread_messages_and_reply_only_prints_next_envelope(store):
    work = task()
    thread = open_thread(work.id)
    other = open_thread(work.id)
    append(other.id, "Separate discussion")
    append(thread.id, 'Check "history"\nagain')
    discussion = f"{work.ref}/{thread.ref}"

    # Keep a writer open: previously committed replies can still be in the WAL.
    with closing(sqlite3.connect(store["db"])) as writer:
        writer.execute(
            """INSERT INTO comment_entries
                 (id, thread_id, number, kind, author_type, author_id, author_label,
                  source, relay_provider_id, relay_message_id, body, created_at)
               VALUES ('reply', ?, 2, 'reply', 'agent', 'a_bea', 'Bea',
                       'relay', 'nexus', 'm_reply', 'All clear', 123456.5)""",
            (thread.id,),
        )
        writer.commit()
        history = cli(store["home"], "history", discussion)
        assert history.returncode == 0, history.stderr
        assert [json.loads(line) for line in history.stdout.splitlines()] == [
            {"type": "message-thread", "source": "action-board", "payload": {
                "id": discussion, "type": "task", "seq": 0, "content": 'Check "history"\nagain',
            }, "speaker": "user"},
            {"type": "message-thread", "source": "action-board", "payload": {
                "id": discussion, "type": "task", "seq": 1, "content": "All clear",
            }, "speaker": "a_bea"},
        ]
        assert writer.execute(
            "SELECT relay_message_id, created_at FROM comment_entries WHERE id = 'reply'"
        ).fetchone() == ("m_reply", 123456.5)

    reply = cli(store["home"], "reply", discussion, '  café "yes"\nsecond line\n')
    assert reply.returncode == 0, reply.stderr
    assert reply.stdout == (
        '{"type":"message-thread","source":"action-board","payload":'
        f'{{"id":"{discussion}","type":"task","seq":2,'
        '"content":"  café \\"yes\\"\\nsecond line\\n"}}\n'
    )
    assert cli(store["home"], "history", discussion).stdout == history.stdout


def test_empty_thread_starts_at_zero_and_mismatched_task_ref_is_unknown(store):
    work = task()
    thread = open_thread(work.id)
    discussion = f"{work.ref}/{thread.ref}"
    history = cli(store["home"], "history", discussion)
    assert history.returncode == 0, history.stderr
    assert history.stdout == ""
    assert json.loads(cli(store["home"], "reply", discussion, "hello").stdout)["payload"]["seq"] == 0
    wrong = cli(store["home"], "reply", f"{task().ref}/{thread.ref}", "hello")
    assert wrong.returncode != 0
    assert wrong.stdout == ""
    assert len(wrong.stderr.splitlines()) == 1


def test_unreadable_store_fails_on_one_line_without_creating_it(tmp_path):
    cache = tmp_path / "cache"
    cache.mkdir()
    result = cli(tmp_path, "history", "T-1/TH-1")
    assert result.returncode != 0
    assert result.stdout == ""
    assert len(result.stderr.splitlines()) == 1
    assert "Traceback" not in result.stderr
    assert list(cache.iterdir()) == []
