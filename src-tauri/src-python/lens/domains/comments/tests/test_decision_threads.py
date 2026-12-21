"""Comment threads about an Action Board decision (subject ``decision`` revision 1).

A decision thread mirrors a task thread: the subject names the decision's
stable id, the thread's project is the decision's own (read inside the open's
transaction), the thread shows ``D-<n>`` as its subject reference, cards read
batch summaries, the delivery envelope names ``D-<n>/TH-<m>`` with type
``decision``, and the agent script reads and replies on it. Nothing here
sends anything.
"""
from __future__ import annotations

import json
import shlex
import sqlite3
from contextlib import closing
from pathlib import Path
from typing import Any

import pydantic
import pytest

from lens.domains.comments.tests.conftest import thread_changes

from lens.domains.comments.tests.test_comment_admission import (  # noqa: F401 - fixture
    GATEWAY,
    _FakeHandle,
    append,
    db_rows,
    identity,
    link,
    project,
    run,
    store,
    task,
    thread_recipients,
)
from lens.domains.comments.tests.test_lens_thread import cli


@pytest.fixture(autouse=True)
def _quiet_decisions(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr("lens.domains.projects.action_decisions.emit_change", lambda *a, **k: None, raising=False)


def decision(project_id: str | None = None, title: str = "Pick a database") -> Any:
    from lens.domains.projects.action_decisions import action_decision_create_impl
    from lens.schemas import ActionDecisionCreateArgs

    args = ActionDecisionCreateArgs(project_id=project_id, title=title)
    return run(action_decision_create_impl(args, _FakeHandle()))


def subject(decision_id: str) -> dict[str, Any]:
    return {"kind": "decision", "v": 1, "decisionId": decision_id}


def open_decision_thread(decision_id: str, recipients: list[dict[str, str]] | None = None,
                         **extra: Any) -> Any:
    from lens.domains.comments.threads import comment_thread_open_impl
    from lens.schemas import CommentThreadOpenArgs

    body = CommentThreadOpenArgs(subject=subject(decision_id), recipients=recipients or [], **extra)
    return run(comment_thread_open_impl(body, _FakeHandle()))


def list_threads(**args: Any) -> Any:
    from lens.domains.comments.threads import comment_threads_list_impl
    from lens.schemas import CommentThreadsListArgs

    return run(comment_threads_list_impl(CommentThreadsListArgs(**args), _FakeHandle()))


def summaries(*decision_ids: str) -> dict[str, Any]:
    from lens.domains.comments.service import CommentsService
    from lens.schemas import CommentDecisionSummariesArgs

    page = run(CommentsService().decision_summaries(
        CommentDecisionSummariesArgs(decision_ids=list(decision_ids)), _FakeHandle()))
    return {row.decision_id: row for row in page.summaries}


def close(thread_id: str) -> Any:
    from lens.domains.comments.threads import comment_thread_close_impl
    from lens.schemas import CommentThreadStateArgs

    return run(comment_thread_close_impl(CommentThreadStateArgs(thread_id=thread_id), _FakeHandle()))


def entry_send(entry_id: str, recipient: Any, label: str = "triager") -> Any:
    """``comments.entry_address``: the Send of a saved comment to one resolved agent identity."""
    from lens.domains.comments.delivery import comment_entry_address_impl
    from lens.schemas import CommentEntryAddressArgs

    body = CommentEntryAddressArgs(entry_id=entry_id, recipients=[{"recipient": recipient, "label": label}])
    return run(comment_entry_address_impl(body, _FakeHandle()))


def forget_decision(db: Path, decision_id: str) -> None:
    """Remove a decision row as only a damaged or replaced store could (no verb deletes one)."""
    with closing(sqlite3.connect(db)) as conn, conn:
        conn.execute("DELETE FROM action_decisions WHERE id = ?", (decision_id,))


# ---------------------------------------------------------------------------
# Subject
# ---------------------------------------------------------------------------

def test_decision_subject_is_strict_and_keyed_by_the_decision_id() -> None:
    from lens.domains.comments.subjects import subject_filter, validate_subject

    parsed = validate_subject({"kind": "decision", "v": 1, "decisionId": "  d1  "})
    assert (parsed.kind, parsed.version, parsed.key) == ("decision", 1, "d1")
    assert parsed.value == {"kind": "decision", "v": 1, "decisionId": "d1"}
    assert parsed.decision_id == "d1" and parsed.task_id is None
    for bad, words in [
        ({"kind": "decision", "v": 1}, "missing decisionId"),
        ({"kind": "decision", "v": 1, "decisionId": ""}, "cannot be empty"),
        ({"kind": "decision", "v": 1, "decisionId": "d1", "projectId": "p1"}, "unknown fields"),
        ({"kind": "decision", "v": 2, "decisionId": "d1"}, "unsupported decision subject version"),
    ]:
        with pytest.raises(RuntimeError, match=words):
            validate_subject(bad)
    assert subject_filter({"kind": "decision", "decisionId": "d1"}) == ("decision", "d1")
    assert subject_filter({"kind": "decision", "v": 1, "decisionId": "d1"}) == ("decision", "d1")
    with pytest.raises(RuntimeError, match="unknown fields"):
        subject_filter({"kind": "decision", "decisionId": "d1", "taskId": "t1"})


# ---------------------------------------------------------------------------
# Open and list
# ---------------------------------------------------------------------------

def test_a_decision_thread_takes_the_decisions_project_and_shows_its_alias(store) -> None:
    proj = project("Nexus")
    asked = decision(proj.id)
    thread = open_decision_thread(asked.id, title="Which one?")
    assert (thread.subject_kind, thread.subject_key, thread.subject_ref) == ("decision", asked.id, asked.ref)
    assert asked.ref.startswith("D-") and thread.ref == "TH-1"
    assert thread.project_id == proj.id
    assert thread.subject == subject(asked.id)
    loose = open_decision_thread(decision(None).id)
    assert loose.project_id is None and loose.subject_ref.startswith("D-")
    # B3: a decision discussion's change is queued on the board lane, not a notice.
    opened = [payload for _key, payload in thread_changes(store["lane"])]
    assert opened[0] == {"threadId": thread.id, "subjectKind": "decision", "subjectKey": asked.id, "change": "opened"}
    assert [payload for name, payload in store["events"] if name == "comment_threads_changed"] == []


def test_a_missing_decision_or_another_projects_decision_refuses_before_any_write(store) -> None:
    proj, other = project("Nexus"), project("Lens")
    asked = decision(proj.id)
    before = {table: db_rows(store["db"], table) for table in ("comment_threads", "comment_thread_recipients")}
    with pytest.raises(RuntimeError, match="action decision not found: d-missing"):
        open_decision_thread("d-missing")
    with pytest.raises(RuntimeError, match=f"{asked.ref} belongs to another project"):
        open_decision_thread(asked.id, expect_project_id=other.id)
    loose = decision(None)
    with pytest.raises(RuntimeError, match=f"{loose.ref} belongs to another project"):
        open_decision_thread(loose.id, expect_project_id=proj.id)
    assert {table: db_rows(store["db"], table) for table in before} == before
    assert not [p for name, p in store["events"] if name == "comment_threads_changed"]
    assert not thread_changes(store["lane"]), "a refused open queues nothing on the board lane"
    assert open_decision_thread(asked.id, expect_project_id=proj.id).project_id == proj.id


def test_the_expected_project_also_guards_a_task_subject(store) -> None:
    from lens.domains.comments.threads import comment_thread_open_impl
    from lens.schemas import CommentThreadOpenArgs

    proj, other = project("Nexus"), project("Lens")
    work = task(proj.id)
    body = CommentThreadOpenArgs(subject={"kind": "task", "v": 1, "taskId": work.id}, expect_project_id=other.id)
    with pytest.raises(RuntimeError, match=f"{work.ref} belongs to another project"):
        run(comment_thread_open_impl(body, _FakeHandle()))
    assert db_rows(store["db"], "comment_threads") == []


def test_decision_threads_list_by_subject_and_by_project(store) -> None:
    proj = project("Nexus")
    asked, other = decision(proj.id), decision(proj.id, title="Pick a queue")
    first = open_decision_thread(asked.id)
    append(first.id, "First?")
    second = open_decision_thread(asked.id)
    open_decision_thread(other.id)
    from lens.domains.comments.tests.test_comment_admission import open_thread

    work = task(proj.id)
    open_thread(work.id)
    page = list_threads(subject={"kind": "decision", "decisionId": asked.id})
    assert [p.thread.id for p in page.threads] == [second.id, first.id]
    assert [p.thread.subject_ref for p in page.threads] == [asked.ref, asked.ref]
    assert page.threads[1].entries[0].body == "First?"
    in_project = list_threads(project_id=proj.id)
    assert [(p.thread.subject_kind, p.thread.subject_ref) for p in in_project.threads] == [
        ("task", work.ref), ("decision", other.ref), ("decision", asked.ref), ("decision", asked.ref),
    ]


# ---------------------------------------------------------------------------
# Summaries
# ---------------------------------------------------------------------------

def test_decision_summaries_count_messages_open_threads_and_the_latest_entry(store) -> None:
    asked, empty, none = decision(), decision(title="Empty"), decision(title="None")
    first = open_decision_thread(asked.id)
    second = open_decision_thread(asked.id)
    append(second.id, "Older")
    close(second.id)
    last = append(first.id, "z" * 500)
    lone = open_decision_thread(empty.id)
    rows = summaries(asked.id, empty.id, none.id, asked.id)
    assert set(rows) == {asked.id, empty.id}
    row = rows[asked.id]
    assert (row.count, row.open_threads, row.state, row.only_thread) == (2, 1, "open", None)
    assert (row.latest.id, row.latest.preview, row.latest.author) == (last.id, "z" * 160, last.author)
    lonely = rows[empty.id]
    assert (lonely.count, lonely.open_threads, lonely.state, lonely.latest) == (0, 1, "open", None)
    assert lonely.only_thread.model_dump() == {"id": lone.id, "created_at": lone.created_at}
    close(first.id)
    assert (summaries(asked.id)[asked.id].open_threads, summaries(asked.id)[asked.id].state) == (0, "closed")


def test_decision_and_task_summaries_never_count_each_others_threads(store) -> None:
    from lens.domains.comments.tests.test_comment_admission import open_thread
    from lens.domains.comments.threads import comment_task_summaries
    from lens.schemas import CommentTaskSummariesArgs

    work = task()
    task_thread = open_thread(work.id)
    append(task_thread.id, "About the task")
    asked = decision()
    open_decision_thread(asked.id)
    with closing(sqlite3.connect(store["db"])) as conn, conn:
        # Keys that collide across kinds still belong to their own kind.
        conn.execute("UPDATE comment_threads SET subject_key = ? WHERE subject_kind = 'decision'", (work.id,))
    row = summaries(work.id)[work.id]
    assert (row.count, row.open_threads, row.latest) == (0, 1, None)
    task_row, = comment_task_summaries(CommentTaskSummariesArgs(task_ids=[work.id])).summaries
    assert (task_row.count, task_row.only_thread.id) == (1, task_thread.id)


def test_decision_summaries_take_one_to_two_hundred_ids() -> None:
    from lens.schemas import CommentDecisionSummariesArgs

    for ids in ([], ["d"] * 201):
        with pytest.raises(pydantic.ValidationError):
            CommentDecisionSummariesArgs(decision_ids=ids)
    with pytest.raises(pydantic.ValidationError):
        CommentDecisionSummariesArgs(decision_ids=["d"], task_ids=["t"])
    # Exactly one of the ids or a project.
    for args in ({}, {"decision_ids": ["d"], "project_id": "p1"}):
        with pytest.raises(pydantic.ValidationError):
            CommentDecisionSummariesArgs(**args)


def test_decision_summaries_name_each_decision_and_list_a_projects_discussed_decisions(store) -> None:
    proj, other = project("Nexus"), project("Lens")
    quiet = decision(proj.id, title="No thread yet")
    older = decision(proj.id, title="Pick a database")
    newer = decision(proj.id, title="Pick a queue")
    elsewhere = decision(other.id, title="Elsewhere")
    first = open_decision_thread(older.id)
    append(first.id, "Postgres?")
    close(open_decision_thread(newer.id).id)
    late = append(open_decision_thread(newer.id).id, "Kafka or NATS?")
    open_decision_thread(elsewhere.id)
    work = task(proj.id)
    from lens.domains.comments.tests.test_comment_admission import open_thread

    open_thread(work.id)
    by_id = summaries(older.id, quiet.id)
    assert (by_id[older.id].ref, by_id[older.id].title) == (older.ref, "Pick a database")
    assert set(by_id) == {older.id}

    from lens.domains.comments.service import CommentsService
    from lens.schemas import CommentDecisionSummariesArgs

    page = run(CommentsService().decision_summaries(CommentDecisionSummariesArgs(project_id=proj.id), _FakeHandle()))
    # Only this project's decisions that have a thread, the latest activity first.
    assert [(row.decision_id, row.ref, row.title) for row in page.summaries] == [
        (newer.id, newer.ref, "Pick a queue"), (older.id, older.ref, "Pick a database"),
    ]
    assert page.has_more is False
    row = page.summaries[0]
    assert (row.count, row.open_threads, row.state, row.latest.id) == (1, 1, "open", late.id)
    with pytest.raises(RuntimeError, match="invalid project id"):
        run(CommentsService().decision_summaries(CommentDecisionSummariesArgs(project_id="../x"), _FakeHandle()))


# ---------------------------------------------------------------------------
# Delivery
# ---------------------------------------------------------------------------

def _linked_decision_thread() -> dict[str, Any]:
    proj = project("Nexus")
    link(proj.id, "a_triager")
    asked = decision(proj.id)
    thread = open_decision_thread(asked.id, [identity(proj.id, "a_triager")])
    entry = append(thread.id, "Postgres or SQLite?", kind="note")
    (recipient,) = thread_recipients(thread.id)
    return {"project": proj, "decision": asked, "thread": thread, "entry": entry, "recipient": recipient}


def test_a_decision_comment_is_sent_as_the_task_envelope_with_type_decision(store) -> None:
    from lens.domains.comments.lens_thread import __file__ as script

    s = _linked_decision_thread()
    discussion = f"{s['decision'].ref}/{s['thread'].ref}"
    result = entry_send(s["entry"].id, s["recipient"].recipient.model_dump())
    (recipient,) = result.recipients
    command = ["python3", "-I", str(Path(script).resolve()), "--home", str(Path(store["home"]).resolve())]
    assert json.loads(recipient.message) == {"type": "message-thread", "source": "action-board", "payload": {
        "id": discussion, "type": "decision", "seq": 0, "content": "Postgres or SQLite?",
        "reply": shlex.join([*command, "reply", discussion]) + ' "<your reply>"',
        "history": shlex.join([*command, "history", discussion]),
    }}


def test_an_agent_of_another_project_mentioned_on_a_decision_thread_is_sent_to_as_resolved(store) -> None:
    """Replaces 'a recipient of another project is never admitted': the Send goes to the
    identity the renderer resolved from live data; no project or link proof."""
    s = _linked_decision_thread()
    other = project("Lens")
    link(other.id, "a_ray")
    entry = append(s["thread"].id, "@ray?", kind="note")
    (row,) = entry_send(entry.id, identity(other.id, "a_ray"), label="ray").recipients
    assert (row.recipient.project_id, row.recipient.target_id, row.label) == (other.id, "a_ray", "ray")
    assert json.loads(row.message)["payload"]["type"] == "decision"
    assert db_rows(store["db"], "comment_entry_admissions") == []


def test_a_decision_that_is_gone_refuses_appends_and_sends_and_writes_nothing(store) -> None:
    s = _linked_decision_thread()
    forget_decision(store["db"], s["decision"].id)
    with pytest.raises(RuntimeError, match=f"action decision not found: {s['decision'].id}"):
        append(s["thread"].id, "Still there?")
    with pytest.raises(RuntimeError, match=f"action decision not found: {s['decision'].id}"):
        entry_send(s["entry"].id, s["recipient"].recipient.model_dump())
    assert [row[0] for row in db_rows(store["db"], "comment_entries")] == [s["entry"].id]
    assert db_rows(store["db"], "comment_entry_admissions") == []
    assert db_rows(store["db"], "comment_entry_recipients") == []


def test_an_enveloped_agent_reply_files_on_the_decision_thread(store) -> None:
    from lens.domains.comments.delivery import comment_receipt_record_impl, file_thread_reply
    from lens.schemas import CommentReceiptArgs

    s = _linked_decision_thread()
    discussion = f"{s['decision'].ref}/{s['thread'].ref}"
    (recipient,) = entry_send(s["entry"].id, s["recipient"].recipient.model_dump()).recipients
    run(comment_receipt_record_impl(CommentReceiptArgs(
        entry_recipient_id=recipient.snapshot_id, state="accepted_by_bus",
        provider_id="lens.nexus", message_id="sent-1"), _FakeHandle()))

    def receive(payload: dict[str, Any], message_id: str) -> bool:
        body = json.dumps({"type": "message-thread", "source": "action-board", "payload": payload})
        return run(file_thread_reply(
            provider_id="lens.nexus", integration_id="agents", kind="nexus-agent", source=GATEWAY,
            sender_id="a_triager", message_id=message_id, body=body, app_handle=_FakeHandle()))

    # The wrong subject type for this discussion is not filed.
    assert not receive({"id": discussion, "type": "task", "content": "Wrong type"}, "m0")
    assert receive({"id": discussion, "type": "decision", "content": "SQLite."}, "m1")
    from lens.domains.comments.threads import comment_entries_list_impl
    from lens.schemas import CommentEntriesListArgs

    entries = run(comment_entries_list_impl(CommentEntriesListArgs(thread_id=s["thread"].id), _FakeHandle())).entries
    assert [(e.kind, e.source, e.body) for e in entries] == [
        ("note", "local_user", "Postgres or SQLite?"), ("reply", "relay", "SQLite."),
    ]


# ---------------------------------------------------------------------------
# The agent script
# ---------------------------------------------------------------------------

def test_the_agent_script_reads_and_replies_on_a_decision_thread(store) -> None:
    asked = decision()
    thread = open_decision_thread(asked.id)
    first = append(thread.id, "Which database?")
    discussion = f"{asked.ref}/{thread.ref}"
    reply = cli(store["home"], "reply", discussion, stdin="SQLite, for now.", who="auditor", guard_bus=True)
    assert reply.returncode == 0, reply.stderr
    assert reply.stdout.splitlines() == [f"Replied on {discussion}."]
    history = cli(store["home"], "history", discussion)
    assert history.returncode == 0, history.stderr
    context, *lines = [json.loads(line) for line in history.stdout.splitlines()]
    assert (context["thread"], context["type"]) == (discussion, "decision")
    assert context["reply"].endswith(f'reply {discussion} "<your reply>"')
    assert lines == [
        {"type": "message-thread", "source": "action-board", "speaker": "user",
         "payload": {"id": discussion, "type": "decision", "seq": 0, "content": first.body}},
        {"type": "message-thread", "source": "action-board", "speaker": "auditor",
         "payload": {"id": discussion, "type": "decision", "seq": 1, "content": "SQLite, for now."}},
    ]


def test_the_agent_script_never_crosses_task_and_decision_refs(store) -> None:
    asked = decision()
    work = task()
    decision_thread = open_decision_thread(asked.id)
    from lens.domains.comments.tests.test_comment_admission import open_thread

    task_thread = open_thread(work.id)
    for wrong in (f"T-{asked.ref[2:]}/{decision_thread.ref}", f"{asked.ref}/{task_thread.ref}",
                  f"D-99/{decision_thread.ref}"):
        result = cli(store["home"], "reply", wrong, "hello", who="auditor")
        assert result.returncode != 0 and result.stdout == ""
        assert result.stderr.splitlines() == ["Unknown Action Board thread."]
    assert db_rows(store["db"], "comment_entries") == []
