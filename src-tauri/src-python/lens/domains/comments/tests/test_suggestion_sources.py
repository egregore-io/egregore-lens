"""The explicit-choice cut: what the reader may SUGGEST, never
apply. ``comments.recipients_list`` names the agents that replied on a thread
(how each arrived, its stored author id and label, its newest reply time),
with no identity binding: a reply never subscribes its author, so the
thread's recipients stay as they were. ``comments.threads_list`` names the
agent of the newest accepted comment send (any thread) for a suggestion."""
from __future__ import annotations

from typing import Any

from lens.domains.comments.tests.test_comment_admission import (  # noqa: F401 - fixture
    _FakeHandle,
    run,
    store,
)
from lens.domains.comments.tests.test_comment_delivery import _accepted, _message, _receive, _setup


def _recipients(thread_id: str) -> Any:
    from lens.domains.comments.threads import comment_recipients_list_impl
    from lens.schemas import CommentRecipientsListArgs

    return run(comment_recipients_list_impl(CommentRecipientsListArgs(thread_id=thread_id, include_removed=True), _FakeHandle()))


def _threads(task_id: str) -> Any:
    from lens.domains.comments.threads import comment_threads_list_impl
    from lens.schemas import CommentThreadsListArgs

    return run(comment_threads_list_impl(CommentThreadsListArgs(subject={"kind": "task", "v": 1, "taskId": task_id}), _FakeHandle()))


def _script_reply(thread_id: str, name: str) -> None:
    from lens.domains.comments.threads import _comment_write
    from lens.stores.comment_replies import SCRIPT_PROVIDER_ID, append_agent_reply

    with _comment_write(after_move="refused") as conn:
        assert append_agent_reply(conn, thread_id, name, name, "Noted.", provider_id=SCRIPT_PROVIDER_ID)


def test_repliers_name_who_replied_and_a_reply_subscribes_no_one(store):
    s = _setup()
    _accepted(s)
    assert _receive("m-1", _message(content="Checked."))
    _script_reply(s["thread"].id, "nick")
    result = _recipients(s["thread"].id)
    assert [(r.source, r.author_id) for r in result.repliers] == [("local_script", "nick"), ("relay", "a_triager")]
    assert all(not hasattr(r, "recipient") for r in result.repliers)
    # The thread's recipients are exactly the one registered before.
    assert [row.recipient.target_id for row in result.recipients] == ["a_triager"]


def test_a_thread_with_no_replies_has_no_repliers(store):
    s = _setup()
    assert _recipients(s["thread"].id).repliers == []


def test_threads_list_names_the_newest_accepted_send(store):
    s = _setup()
    assert _threads(s["task"].id).last_sent is None
    _accepted(s)
    last = _threads(s["task"].id).last_sent
    assert last is not None and last.recipient.target_id == "a_triager" and last.label == "triager"
