"""The CLI targets one profile and preserves the script reply's provenance."""
from __future__ import annotations

import pytest
from pydantic import ValidationError

from lens.domains.comments.authority import profile_binding, profile_binding_for_home
from lens.domains.comments.service import CommentsService
from lens.domains.comments.tests.test_comment_admission import (
    _FakeHandle,
    append,
    db_rows,
    open_thread,
    run,
    store,  # noqa: F401  (fixture)
    task,
)
from lens.domains.comments.tests.test_comment_threads import _entries
from lens.domains.comments.tests.test_discussion_lifecycle import move
from lens.domains.projects.service import ProjectsService
from lens.schemas import CommentAgentReplyArgs


def reply(ref: str, *, body: str = "Reviewed", who: str = "tester", binding: str | None = None):
    return run(CommentsService().agent_reply(CommentAgentReplyArgs(
        ref=ref, body=body, who=who,
        expected_profile_binding=profile_binding() if binding is None else binding,
    ), _FakeHandle()))


@pytest.mark.without_board_lane
def test_context_returns_canonical_binding_without_creating_a_store(store):
    before = sorted(path.relative_to(store["home"]) for path in store["home"].rglob("*"))
    context = run(ProjectsService().cli_context(_FakeHandle()))
    assert context.profile_binding == profile_binding_for_home(store["home"]) == profile_binding()
    assert sorted(path.relative_to(store["home"]) for path in store["home"].rglob("*")) == before
    assert not store["db"].exists()


def test_explicit_binding_resolves_aliases_without_changing_host_profile(store):
    other = store["tmp"] / "other"
    other.mkdir()
    alias = store["tmp"] / "home-alias"
    alias.symlink_to(store["home"], target_is_directory=True)
    expected = profile_binding()
    assert profile_binding_for_home(alias) == expected
    assert profile_binding_for_home(other) != expected
    assert profile_binding() == expected


def test_explicit_binding_refuses_a_missing_home_without_creating_it(tmp_path):
    missing = tmp_path / "absent"
    with pytest.raises(RuntimeError, match="does not exist"):
        profile_binding_for_home(missing)
    assert not missing.exists()


@pytest.mark.without_board_lane
def test_wrong_profile_refuses_before_opening_any_store(store, monkeypatch):
    from lens.domains.comments import threads

    def forbidden():
        raise AssertionError("a mismatched profile must not open the write connector")

    monkeypatch.setattr(threads, "_comment_write", forbidden)
    with pytest.raises(RuntimeError, match="does not match"):
        reply("T-1/TH-1", binding="pb1:" + "0" * 64)
    assert not store["db"].exists()
    assert store["events"] == []


@pytest.mark.parametrize(("body", "who"), [
    ("  \n", "tester"), ("bad\x00body", "tester"),
    ("Reviewed", "   "), ("Reviewed", "tester\nother"),
])
@pytest.mark.without_board_lane
def test_script_input_validation_precedes_store_open(store, monkeypatch, body, who):
    from lens.domains.comments import threads

    def forbidden():
        raise AssertionError("invalid input must not open the write connector")

    monkeypatch.setattr(threads, "_comment_write", forbidden)
    with pytest.raises(ValueError):
        reply("T-1/TH-1", body=body, who=who)
    assert not store["db"].exists()


@pytest.mark.parametrize("changes", [
    {"expected_profile_binding": None}, {"ref": "TH-1"}, {"ref": "T-0/TH-1"},
    {"ref": "T-1/TH-1\n"}, {"body": True}, {"source": "relay"},
    {"who": "x" * 121}, {"body": "x" * 8001},
])
def test_wire_shape_requires_exact_ticket_thread_and_explicit_identity(changes):
    payload = {"ref": "T-1/TH-1", "body": "Reviewed", "who": "tester",
               "expected_profile_binding": "pb1:" + "0" * 64}
    payload.update(changes)
    with pytest.raises(ValidationError):
        CommentAgentReplyArgs(**payload)


def test_ipc_reply_preserves_script_author_body_and_event_after_commit(store, capsys):
    work = task()
    thread = open_thread(work.id)
    first = append(thread.id)
    store["events"].clear()
    body = '  café "yes"\nsecond line\n'
    entry = reply(f"{work.ref}/{thread.ref}", body=body, who="  tester  ")
    assert (entry.number, entry.kind, entry.source, entry.body) == (2, "reply", "local_script", body)
    assert entry.author.model_dump() == {"type": "agent", "id": "tester", "label": "tester"}
    assert entry.relay is None and entry.recipients == []
    assert entry.reply_capability_id is None
    assert [item.id for item in _entries(thread.id).entries] == [first.id, entry.id]
    assert store["events"] == [("comment_threads_changed", {
        "threadId": thread.id, "subjectKind": "task", "subjectKey": work.id,
        "change": "appended", "entryId": entry.id,
    })]
    assert capsys.readouterr().out == ""


def test_thread_from_another_ticket_is_not_reply_target(store):
    first, second = task(), task()
    thread = open_thread(second.id)
    before = db_rows(store["db"], "comment_entries")
    store["events"].clear()
    with pytest.raises(ValueError, match="Unknown Action Board thread"):
        reply(f"{first.ref}/{thread.ref}")
    assert db_rows(store["db"], "comment_entries") == before
    assert store["events"] == []


def test_terminal_subject_refuses_without_reply_or_event(store):
    work = task()
    thread = open_thread(work.id)
    move(work.id, "done")
    before = db_rows(store["db"], "comment_entries")
    store["events"].clear()
    with pytest.raises(ValueError, match="closed.*ticket done"):
        reply(f"{work.ref}/{thread.ref}")
    assert db_rows(store["db"], "comment_entries") == before
    assert store["events"] == []


def test_reply_append_failure_rolls_back_and_emits_nothing(store, monkeypatch):
    from lens.domains.comments import cli_reply

    work = task()
    thread = open_thread(work.id)
    original = cli_reply.append_agent_reply

    def append_then_fail(*args, **kwargs):
        original(*args, **kwargs)
        raise RuntimeError("forced failure before commit")

    monkeypatch.setattr(cli_reply, "append_agent_reply", append_then_fail)
    before = db_rows(store["db"], "comment_entries")
    store["events"].clear()
    with pytest.raises(RuntimeError, match="forced failure"):
        reply(f"{work.ref}/{thread.ref}")
    assert db_rows(store["db"], "comment_entries") == before
    assert store["events"] == []
