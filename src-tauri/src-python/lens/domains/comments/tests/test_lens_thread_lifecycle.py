"""The agent thread script finds and opens a ticket's discussions, and obeys
the discussion lifecycle (``lens.stores.comment_lifecycle``)."""
from __future__ import annotations

import sqlite3
from contextlib import closing
from typing import Any

import pytest

from lens.domains.comments.tests.test_comment_admission import (
    append,
    open_thread,
    store,  # noqa: F401  (fixture)
    task,
)
from lens.domains.comments.tests.test_decision_threads import decision, list_threads, open_decision_thread
from lens.domains.comments.tests.test_discussion_lifecycle import _quiet, move  # noqa: F401  (fixture)
from lens.domains.comments.tests.test_lens_thread import cli


def one_line_error(result: Any) -> str:
    assert result.returncode != 0, result.stdout
    assert result.stdout == ""
    lines = result.stderr.splitlines()
    assert len(lines) == 1, result.stderr
    assert "Traceback" not in result.stderr
    return lines[0]


def rows(db: Any, sql: str, *args: Any) -> list[tuple[Any, ...]]:
    with closing(sqlite3.connect(db)) as conn:
        return conn.execute(sql, args).fetchall()


def test_list_names_each_discussion_with_state_title_count_and_last_entry(store) -> None:
    work = task()
    plan, empty = open_thread(work.id), open_thread(work.id)
    append(plan.id, "First")
    cli(store["home"], "reply", f"{work.ref}/{plan.ref}", "Second", who="auditor")
    result = cli(store["home"], "list", work.ref)
    assert result.returncode == 0, result.stderr
    lines = result.stdout.splitlines()
    assert len(lines) == 2
    by_id = {line.split("\t")[0]: line.split("\t") for line in lines}
    first = by_id[f"{work.ref}/{plan.ref}"]
    assert first[1:4] == ["open", "(untitled)", "2 entries"]
    assert first[4].startswith("last ") and first[4].endswith(" by auditor")
    assert by_id[f"{work.ref}/{empty.ref}"][1:] == ["open", "(untitled)", "0 entries", "no entries"]


def test_list_shows_closed_with_the_reason_and_works_for_decisions(store) -> None:
    work = task()
    thread = open_thread(work.id)
    move(work.id, "done")
    line, = cli(store["home"], "list", work.ref).stdout.splitlines()
    assert line.split("\t")[:2] == [f"{work.ref}/{thread.ref}", "closed (ticket done)"]
    asked = decision()
    talk = open_decision_thread(asked.id)
    result = cli(store["home"], "list", asked.ref)
    assert result.returncode == 0, result.stderr
    assert result.stdout.split("\t")[0] == f"{asked.ref}/{talk.ref}"


def test_list_of_a_ticket_without_discussions_and_of_an_unknown_one(store) -> None:
    work = task()
    quiet = cli(store["home"], "list", work.ref)
    assert (quiet.returncode, quiet.stdout) == (0, f"No discussions on {work.ref}.\n")
    assert one_line_error(cli(store["home"], "list", "T-999")) == "Unknown ticket T-999."
    assert one_line_error(cli(store["home"], "list", "D-999")) == "Unknown decision D-999."


def test_open_writes_the_same_thread_lens_writes_and_prints_its_id(store) -> None:
    work = task()
    lens_made = open_thread(work.id)
    result = cli(store["home"], "open", work.ref, "Progress notes", guard_bus=True)
    assert result.returncode == 0, result.stderr
    discussion = result.stdout.strip()
    assert discussion.startswith(f"{work.ref}/TH-")
    listed = {page.thread.ref: page.thread for page in list_threads(subject={"kind": "task", "v": 1, "taskId": work.id}).threads}
    opened = listed[discussion.split("/")[1]]
    assert (opened.state, opened.title, opened.entry_count, opened.project_id) == ("open", "Progress notes", 0, lens_made.project_id)
    (ours,), (theirs,) = (rows(store["db"], "SELECT subject_json, subject_version FROM comment_threads WHERE id = ?", t)
                          for t in (opened.id, lens_made.id))
    assert ours == theirs
    reply = cli(store["home"], "reply", discussion, "On it", who="auditor")
    assert reply.returncode == 0, reply.stderr


def test_open_a_decision_discussion(store) -> None:
    asked = decision()
    result = cli(store["home"], "open", asked.ref, "Trade-offs")
    assert result.returncode == 0, result.stderr
    assert result.stdout.strip().startswith(f"{asked.ref}/TH-")


def test_open_needs_a_title_and_refuses_a_done_ticket_without_writing(store) -> None:
    work = task()
    assert "title" in one_line_error(cli(store["home"], "open", work.ref))
    move(work.id, "done")
    before = rows(store["db"], "SELECT COUNT(*) FROM comment_threads")
    error = one_line_error(cli(store["home"], "open", work.ref, "Late"))
    assert error == f"{work.ref} is done: reopen it to start a discussion"
    assert rows(store["db"], "SELECT COUNT(*) FROM comment_threads") == before
    move(work.id, "todo")
    assert cli(store["home"], "open", work.ref, "Again").returncode == 0


def test_reply_on_a_closed_discussion_names_the_reason(store) -> None:
    work = task()
    thread = open_thread(work.id)
    move(work.id, "done")
    error = one_line_error(cli(store["home"], "reply", f"{work.ref}/{thread.ref}", "Late", who="auditor"))
    assert error.startswith(f"{work.ref}/{thread.ref} is closed (ticket done)")


def test_reply_refuses_an_open_discussion_on_a_ticket_already_done(store) -> None:
    """Before Lens has run its catch-up, the script still obeys the rule."""
    work = task()
    thread = open_thread(work.id)
    with closing(sqlite3.connect(store["db"])) as conn, conn:
        conn.execute("UPDATE action_items SET status = 'done' WHERE id = ?", (work.id,))
    error = one_line_error(cli(store["home"], "reply", f"{work.ref}/{thread.ref}", "Late", who="auditor"))
    assert error.startswith(f"{work.ref} is done")
    assert rows(store["db"], "SELECT COUNT(*) FROM comment_entries") == [(0,)]


def test_reply_still_needs_a_discussion_id_and_says_how_to_find_one(store) -> None:
    work = task()
    open_thread(work.id)
    error = one_line_error(cli(store["home"], "reply", work.ref, "hello", who="auditor"))
    assert error == f"Name a discussion, like {work.ref}/TH-1; list them with: list {work.ref}"


@pytest.mark.parametrize("args", [("list", "TH-1"), ("open", "TH-1", "x"), ("list", "T-0")])
def test_list_and_open_take_a_ticket_or_decision_id(store, args) -> None:
    task()
    assert one_line_error(cli(store["home"], *args)).startswith("Name a ticket or decision")


def test_help_shows_an_example_of_every_verb(store) -> None:
    result = cli(store["home"], "--help")
    assert result.returncode == 0
    for example in ("history T-63/TH-1", "reply T-63/TH-1", "list T-63", 'open T-63 "'):
        assert example in result.stdout
