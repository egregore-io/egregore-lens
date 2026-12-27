"""lens_thread.py reply routes through the running Lens (never SQLite)
and publishes comment.added on the Lens event bus (lens.core/comments)."""
from __future__ import annotations

import asyncio
import os
import socket
import subprocess
import sys
import threading
from pathlib import Path

import pytest

from lens.bus import default_bus
from lens.domains.comments import reply_ingress
from lens.domains.comments.tests.test_comment_admission import (
    _FakeHandle,
    append,
    open_thread,
    run,
    store,
    task,
)
from lens.domains.comments.tests.test_comment_threads import _close, _entries
from lens.domains.comments.threads import comment_thread_open_impl
from lens.schemas import CommentThreadOpenArgs

SCRIPT = Path(__file__).resolve().parents[1] / "lens_thread.py"


def _cli_no_sqlite(home: Path, *args: str, stdin: str = "", who: str = "") -> subprocess.CompletedProcess[str]:
    """Run lens_thread.py with a Python audit hook that fails if sqlite3 is opened."""
    runner = """
import runpy, sys
def guard(event, args):
    if event == 'sqlite3.connect':
        raise AssertionError('lens_thread.py reply must never open SQLite directly')
sys.addaudithook(guard)
sys.argv = sys.argv[1:]
runpy.run_path(sys.argv[0], run_name='__main__')
"""
    return subprocess.run(
        [sys.executable, "-I", "-c", runner, str(SCRIPT), "--home", str(home), *args],
        input=stdin,
        text=True,
        capture_output=True,
        timeout=20,
        check=False,
        env={**os.environ, "NEXUS_NAME": who},
    )


class _RunningIngress:
    """Run reply_ingress on a background asyncio loop thread for subprocess tests."""

    def __init__(self, handle: _FakeHandle):
        self._handle = handle
        self._loop = asyncio.new_event_loop()
        self._ready = threading.Event()
        self._error: BaseException | None = None
        self._thread = threading.Thread(target=self._run, daemon=True)

    def _run(self) -> None:
        asyncio.set_event_loop(self._loop)
        try:
            status = self._loop.run_until_complete(reply_ingress.start_reply_ingress(self._handle))
            if status.state != "listening":
                self._error = RuntimeError(f"reply ingress did not listen: {status}")
        except BaseException as exc:  # noqa: BLE001
            self._error = exc
        finally:
            self._ready.set()
        if self._error is None:
            self._loop.run_forever()
            self._loop.run_until_complete(reply_ingress.stop_reply_ingress())
        self._loop.close()

    def __enter__(self) -> "_RunningIngress":
        self._thread.start()
        assert self._ready.wait(5), "reply ingress start timed out"
        if self._error is not None:
            raise self._error
        return self

    def __exit__(self, *exc) -> None:
        if self._loop.is_running():
            self._loop.call_soon_threadsafe(self._loop.stop)
        self._thread.join(timeout=5)


def test_reply_refuses_when_lens_is_not_running_and_never_opens_sqlite(store):
    work = task()
    thread = open_thread(work.id)
    append(thread.id, "First note")
    discussion = f"{work.ref}/{thread.ref}"

    res = _cli_no_sqlite(store["home"], "reply", discussion, "Hello", who="engineer")
    assert res.returncode != 0
    assert "sqlite3.connect" not in res.stderr
    assert "not running" in res.stderr.lower() or "start lens" in res.stderr.lower()
    assert len(_entries(thread.id).entries) == 1


def test_reply_routes_through_running_lens_and_publishes_comment_added_on_bus(store):
    work = task()
    thread = open_thread(work.id)
    append(thread.id, "Please check this")
    discussion = f"{work.ref}/{thread.ref}"

    bus = default_bus()
    seen = []
    bus.subscribe("lens.core", "lens.core/comments", seen.append)

    handle = _FakeHandle()
    with _RunningIngress(handle):
        res = _cli_no_sqlite(store["home"], "reply", discussion, "Checked and fixed.", who="engineer")

    assert res.returncode == 0, res.stderr
    assert res.stdout.strip() == f"Replied on {discussion}."
    entries = _entries(thread.id).entries
    assert len(entries) == 2
    assert entries[-1].body == "Checked and fixed."
    assert entries[-1].author.label == "engineer"

    added = [ev for ev in seen if ev.type == "comment.added"]
    assert len(added) == 1
    assert added[0].payload["threadId"] == thread.id
    assert added[0].payload["subjectKind"] == "task"
    assert added[0].payload["subjectKey"] == work.id
    assert added[0].payload["change"] == "appended"
    assert added[0].payload["entryId"] == entries[-1].id


def test_file_comment_reply_routes_through_lens_and_publishes_comment_added(store, tmp_path):
    doc = tmp_path / "notes.md"
    doc.write_text("# Heading\n\nBody paragraph.\n", encoding="utf-8")
    handle = _FakeHandle()
    thread = run(
        comment_thread_open_impl(
            CommentThreadOpenArgs(
                subject={
                    "kind": "file",
                    "v": 1,
                    "path": str(doc),
                    "startLine": 3,
                    "endLine": 3,
                    "block": "paragraph",
                    "anchor": "Body paragraph.",
                },
                title="Check wording",
            ),
            handle,
        )
    )
    append(thread.id, "Please tighten this paragraph.")

    bus = default_bus()
    seen = []
    bus.subscribe("lens.core", "lens.core/comments", seen.append)

    with _RunningIngress(handle):
        res = _cli_no_sqlite(store["home"], "reply", thread.ref, "Tightened it.", who="engineer")

    assert res.returncode == 0, res.stderr
    entries = _entries(thread.id).entries
    assert len(entries) == 2
    assert entries[-1].body == "Tightened it."

    added = [ev for ev in seen if ev.type == "comment.added"]
    assert len(added) == 1
    assert added[0].payload == {
        "threadId": thread.id,
        "subjectKind": "file",
        "subjectKey": str(doc.resolve()),
        "change": "appended",
        "entryId": entries[-1].id,
    }


def test_a_note_on_a_mockup_and_an_agents_answer_to_it_name_the_file(store):
    from lens.domains.comments.tests.test_file_reviews import note

    page = store["tmp"] / "board.html"
    page.write_text("<p>Old</p>")
    seen = []
    default_bus().subscribe("lens.core", "lens.core/comments", seen.append)
    ref = note(page).marks[0].thread.ref
    with _RunningIngress(_FakeHandle()):
        res = _cli_no_sqlite(store["home"], "reply", ref, "Done.", who="engineer")
    assert res.returncode == 0, res.stderr
    told = [(ev.type, ev.payload["subjectKind"], ev.payload["subjectKey"]) for ev in seen]
    assert told[0][1:] == ("file_mark", str(page.resolve()))
    assert ("comment.added", "file_mark", str(page.resolve())) in told[1:]


def test_stale_socket_refuses_cleanly_without_opening_sqlite(store):
    work = task()
    thread = open_thread(work.id)
    append(thread.id, "Waiting")
    discussion = f"{work.ref}/{thread.ref}"

    sock_dir = store["home"] / "comment-reply"
    sock_dir.mkdir(parents=True, mode=0o700, exist_ok=True)
    sock_path = sock_dir / "reply.sock"
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s.bind(str(sock_path))
    os.chmod(sock_path, 0o600)
    s.close()  # Leave a stale socket file behind with no listener.

    res = _cli_no_sqlite(store["home"], "reply", discussion, "Stale check", who="engineer")
    assert res.returncode != 0
    assert "sqlite3.connect" not in res.stderr
    assert "not running" in res.stderr.lower()
    assert len(_entries(thread.id).entries) == 1


def test_closed_or_unknown_thread_refuses_without_publishing_comment_added(store):
    work = task()
    thread = open_thread(work.id)
    append(thread.id, "Done")
    _close(thread.id)
    discussion = f"{work.ref}/{thread.ref}"

    bus = default_bus()
    seen = []
    bus.subscribe("lens.core", "lens.core/comments", seen.append)

    handle = _FakeHandle()
    with _RunningIngress(handle):
        closed_res = _cli_no_sqlite(store["home"], "reply", discussion, "Late reply", who="engineer")
        unknown_res = _cli_no_sqlite(store["home"], "reply", "T-99/TH-99", "Wrong target", who="engineer")

    assert closed_res.returncode != 0
    assert unknown_res.returncode != 0
    assert [ev for ev in seen if ev.type == "comment.added"] == []
    assert len(_entries(thread.id).entries) == 1
