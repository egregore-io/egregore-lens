"""Once the Board's marker says that the discussions are in Nexus, nothing is
written to the former comments any more: every writer refuses, or leaves out
its part, inside its own transaction. Whoever adds a writer has to say which."""
from __future__ import annotations

import ast
import re
import sqlite3
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from lens.domains.comments.tests.test_comment_admission import (  # noqa: F401 - fixture
    GATEWAY,
    _FakeHandle,
    append,
    identity,
    link,
    open_thread,
    project,
    run,
    store,
    task,
    thread_recipients,
)
from lens.stores.comments_moved import DiscussionsMoved, discussions_moved

# ---------------------------------------------------------------------------
# Every writer, by hand
# ---------------------------------------------------------------------------

#: refused: the write is a discussion and does not happen.
#: skipped: the write goes on without its comment part.
#: unaffected: file versions, design runs and old credentials, no discussion.
#: inner: writes for its callers, which stand here themselves.
WRITERS = {
    "domains/comments/capabilities.py": {
        "mint_capabilities": "refused", "admit_local_reply": "refused", "revoke_issued": "inner",
        "cancel_reply_capability": "unaffected", "revoke_for_authority": "unaffected",
        "reconcile_reply_credentials": "unaffected", "revoke_capabilities_for_runtime_link": "unaffected",
    },
    "domains/comments/cli_reply.py": {"execute_thread_reply": "refused"},
    "domains/comments/delivery.py": {"comment_entry_address_impl": "refused", "file_thread_reply": "refused"},
    "domains/comments/file_ownership.py": {"comment_file_owner_set_impl": "refused"},
    "domains/comments/file_threads.py": {
        "insert_anchor": "inner", "_relocate_all": "inner", "_comment_file_observe_sync": "refused"},
    "domains/comments/lens_thread.py": {"verb_open": "refused", "verb_reply": "refused"},
    "domains/comments/lifecycle.py": {"close_for_subject": "skipped", "run_catch_up": "skipped"},
    "domains/comments/review.py": {
        "_view_export": "unaffected", "open_review": "unaffected", "edit": "unaffected", "record_save": "unaffected",
        "note": "refused", "change_mark": "refused", "send_entry": "refused", "suggestion_create": "refused",
        "suggestion_set_status": "refused"},
    "domains/comments/threads.py": {
        "_export_review_thread": "unaffected", "_insert_recipient": "inner", "_adopt_recipient_project": "inner",
        "delete_subject_threads": "inner", "comment_thread_open_impl": "refused", "comment_entry_append_impl": "refused",
        "_set_state": "refused", "comment_recipient_add_impl": "refused", "comment_recipient_remove_impl": "refused",
        "record_comment_receipt": "refused"},
    "domains/design_runs/branch.py": {"_carry_edits": "unaffected"},
    "domains/projects/action_decision_outcomes.py": {"append_system_outcome": "skipped"},
    "domains/projects/action_items.py": {"_delete_task_threads": "skipped"},
    "domains/projects/crud.py": {"relink_project_runtime_link_impl": "skipped"},
    "stores/comment_lifecycle.py": {
        "reopen_for_reply": "inner", "close_subject_threads": "inner", "catch_up_in_transaction": "inner", "insert_thread": "inner"},
    "stores/comment_replies.py": {"append_agent_reply": "inner"},
    "stores/file_comments_schema.py": {"<module>": "unaffected"},
    "stores/file_reviews.py": {name: "unaffected" for name in (
        "ensure", "reset_request", "revision", "observe", "create_suggestion", "set_suggestion_status",
        "record_save_with_conflicts", "record_send_version", "return_file", "export_sidecar")},
    "plugins/lens.action-board/lens_action_board/backend.py": {"_comment_item": "refused"},
}
WRITES = re.compile(r"\b(?:INSERT(?:\s+OR\s+\w+)?\s+INTO|UPDATE|DELETE\s+FROM|REPLACE\s+INTO|ALTER\s+TABLE)\s+\"?"
                    r"(?:comment_|file_comment_|review_|file_owners\b)", re.I)


def _found() -> tuple[dict[tuple[str, str], set[str]], dict[tuple[str, str], str]]:
    """``(function -> what it writes through, function -> the kind it gives the shared helper)``."""
    lens = Path(__file__).resolve().parents[3]
    root = lens.parents[2]
    inner = {name for names in WRITERS.values() for name, kind in names.items() if kind == "inner"}
    writers: dict[tuple[str, str], set[str]] = {}
    given: dict[tuple[str, str], str] = {}
    for base, prefix in ((lens, ""), (root / "plugins", "plugins/")):
        for path in base.rglob("*.py"):
            if "tests" in path.parts or "node_modules" in path.parts or path.name.startswith("test_"):
                continue
            source = path.read_text(encoding="utf-8")
            if not (WRITES.search(source) or "_comment_write" in source or any(name in source for name in inner)):
                continue
            where = prefix + path.relative_to(base).as_posix()

            def visit(node: ast.AST, function: str) -> None:
                for child in ast.iter_child_nodes(node):
                    if isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef)):
                        # A nested function writes for the one it stands in.
                        visit(child, child.name if function == "<module>" else function)
                        continue
                    text = None
                    if isinstance(child, ast.Constant) and isinstance(child.value, str):
                        text = child.value
                    elif isinstance(child, ast.JoinedStr):
                        text = "".join(part.value if isinstance(part, ast.Constant) else "?" for part in child.values)
                    if text and WRITES.search(text):
                        writers.setdefault((where, function), set()).add("SQL")
                    if isinstance(child, ast.Call):
                        name = getattr(child.func, "attr", None) or getattr(child.func, "id", None)
                        if name in inner:
                            writers.setdefault((where, function), set()).add(name)
                        if name == "_comment_write":
                            writers.setdefault((where, function), set()).add(name)
                            kinds = [word.value.value for word in child.keywords
                                     if word.arg == "after_move" and isinstance(word.value, ast.Constant)]
                            given[(where, function)] = kinds[0] if kinds else "missing"
                    visit(child, function)

            visit(ast.parse(source), "<module>")
    return writers, given


def test_every_writer_of_the_former_comments_says_what_it_does_after_the_move() -> None:
    writers, given = _found()
    known = {(where, name): kind for where, names in WRITERS.items() for name, kind in names.items()}
    assert sorted(set(writers) - set(known)) == [], "New writers: say in WRITERS what they do once the discussions are in Nexus"
    assert sorted(set(known) - set(writers)) == [], "These write nothing any more"
    assert given == {key: known[key] for key in given}


# ---------------------------------------------------------------------------
# And that is what they do
# ---------------------------------------------------------------------------

def _move(db: Path) -> None:
    from lens.domains.board.deleted_tickets import enable_shared_discussions
    from lens.domains.projects.action_items import _write_transaction

    with _write_transaction() as conn:
        enable_shared_discussions(conn)


def _former(db: Path) -> dict[str, list[tuple[Any, ...]]]:
    conn = sqlite3.connect(db)
    try:
        tables = [row[0] for row in conn.execute(
            "SELECT name FROM sqlite_schema WHERE type = 'table' AND (name LIKE 'comment%' OR name LIKE 'file_comment%' "
            "OR name LIKE 'review_%' OR name = 'file_owners')")]
        return {name: conn.execute(f"SELECT * FROM {name} ORDER BY rowid").fetchall() for name in tables}
    finally:
        conn.close()


@pytest.fixture
def moved(store: dict[str, Any]) -> SimpleNamespace:  # noqa: F811
    home = project("Nexus")
    link(home.id, "a_agent")
    work = task(home.id)
    thread = open_thread(work.id, [identity(home.id, "a_agent")])
    entry = append(thread.id, "Can you check this?")
    (recipient,) = thread_recipients(thread.id)
    closed = open_thread(work.id)
    from lens.domains.comments.threads import comment_thread_close_impl
    from lens.schemas import CommentThreadStateArgs

    run(comment_thread_close_impl(CommentThreadStateArgs(thread_id=closed.id), _FakeHandle()))
    _move(store["db"])
    return SimpleNamespace(project=home, task=work, thread=thread, entry=entry, recipient=recipient, closed=closed,
                           db=store["db"], home=store["home"], before=_former(store["db"]))


def test_the_commands_refuse_and_say_where_to_write(moved: SimpleNamespace) -> None:
    from lens.domains.comments import cli_reply, delivery, file_ownership, threads
    from lens import schemas

    who = moved.recipient.recipient
    calls = [
        lambda: open_thread(moved.task.id),
        lambda: append(moved.thread.id),
        lambda: run(threads.comment_thread_close_impl(schemas.CommentThreadStateArgs(thread_id=moved.thread.id), _FakeHandle())),
        lambda: run(threads.comment_thread_reopen_impl(schemas.CommentThreadStateArgs(thread_id=moved.closed.id), _FakeHandle())),
        lambda: run(threads.comment_recipient_add_impl(
            schemas.CommentRecipientAddArgs(thread_id=moved.closed.id, recipient=who), _FakeHandle())),
        lambda: run(threads.comment_recipient_remove_impl(schemas.CommentRecipientRemoveArgs(
            thread_id=moved.thread.id, recipient_id=moved.recipient.id), _FakeHandle())),
        lambda: run(delivery.comment_entry_address_impl(schemas.CommentEntryAddressArgs(
            entry_id=moved.entry.id, recipients=[{"recipient": who.model_dump(), "label": "Agent"}]), _FakeHandle())),
        lambda: run(file_ownership.comment_file_owner_set_impl(schemas.CommentFileOwnerSetArgs(path="/notes.md", owner=None), _FakeHandle())),
        lambda: cli_reply.execute_thread_reply(ref=moved.thread.ref, who="reviewer", body="Looks right", app_handle=_FakeHandle()),
    ]
    for call in calls:
        with pytest.raises(DiscussionsMoved, match="nothing was written here.*lens-cmd thread reply"):
            call()
    assert _former(moved.db) == moved.before


def test_the_board_goes_on_without_the_comment_part(moved: SimpleNamespace, monkeypatch: pytest.MonkeyPatch) -> None:
    from lens.domains.comments.tests.test_discussion_lifecycle import move
    from lens.domains.projects.action_items import action_item_delete_impl
    from lens.domains.projects.crud import get_project_impl, relink_project_runtime_link_impl
    from lens.schemas import ActionItemDeleteArgs, GetProjectArgs, RelinkProjectRuntimeLinkArgs

    (agent,) = run(get_project_impl(GetProjectArgs(project_id=moved.project.id), _FakeHandle())).runtime_links
    assert run(relink_project_runtime_link_impl(RelinkProjectRuntimeLinkArgs(
        project_id=moved.project.id, link_id=agent.id, expected_target_id="a_agent", new_target_id="a_next"), _FakeHandle())).updated
    from lens.domains.board.service import BoardService, _AnyArgs

    waiting = lambda **args: run(BoardService().discussion_relinks(_AnyArgs(**args), _FakeHandle()))  # noqa: E731
    (relink,) = waiting()
    same = {"project_id": moved.project.id, "kind": "nexus-agent", "source": GATEWAY}
    assert (relink["former"], relink["next"]) == ({**same, "target_id": "a_agent"}, {**same, "target_id": "a_next"})
    assert waiting() == [relink]
    assert waiting(done=relink["id"]) == []
    move(moved.task.id, "done")
    assert run(action_item_delete_impl(ActionItemDeleteArgs(id=moved.task.id), _FakeHandle())) is True
    assert _former(moved.db) == moved.before


def test_files_can_still_be_opened_and_edited(moved: SimpleNamespace, tmp_path: Path) -> None:
    from lens.domains.comments import review
    from lens.schemas.reviews import ReviewOpenArgs

    path = tmp_path / "notes.html"
    path.write_text("<p>Notes</p>\n", encoding="utf-8")
    opened = review.open_review(ReviewOpenArgs(path=str(path)))
    assert opened.path == str(path)
    after = _former(moved.db)
    for name in after:
        if name.startswith(("comment", "file_comment")) or name in ("review_marks", "file_owners"):
            assert after[name] == moved.before.get(name, []), name


def test_the_script_beside_lens_neither_writes_nor_shows_what_is_from_before(moved: SimpleNamespace) -> None:
    from lens.domains.comments.tests.test_lens_thread import cli

    for args in (("open", moved.task.ref, "Another plan"), ("list", moved.task.ref), ("history", f"{moved.task.ref}/{moved.thread.ref}")):
        result = cli(moved.home, *args)
        assert result.returncode != 0 and result.stdout == ""
        assert "The discussions are in Nexus now" in result.stderr
    assert _former(moved.db) == moved.before


class _Host(_FakeHandle):
    def __init__(self) -> None:
        self.asked: list[tuple[str, dict[str, Any], str | None]] = []

    async def thread_cli(self, method: str, args: dict[str, Any], agent_id: str | None) -> dict[str, Any]:
        self.asked.append((method, args, agent_id))
        return {"id": "entry", "thread_id": "thread", "ref": "T-9/TH-7"}


def test_the_board_tool_replies_in_nexus_as_the_same_agent(moved: SimpleNamespace, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[6] / "plugins" / "lens.action-board"))
    from lens.plugin.tool_permissions import PluginToolCaller
    from lens.plugin.tools import ToolInvalidInputError
    from lens_action_board.backend import _comment_item

    caller = PluginToolCaller(agent_id="a_agent", name="Agent", session_id="s", origin="local", project_id=None)
    host = _Host()
    ref = f"{moved.task.ref}/{moved.thread.ref}"
    for wanted in (moved.thread.ref, ref, moved.thread.id):
        answer = run(_comment_item({"itemId": moved.task.id, "threadRef": wanted, "body": "They add up"}, caller, host))
        assert (answer["threadRef"], answer["entryId"], answer["action"]) == (ref, "entry", "replied")
    assert host.asked == [("comments.agent_reply", {"ref": ref, "body": "They add up"}, "a_agent")] * 3
    opened = run(_comment_item({"itemId": moved.task.id, "body": "New", "title": "Plan"}, caller, host))
    assert (opened["action"], opened["threadRef"], opened["entryId"]) == ("opened", "T-9/TH-7", "entry")
    method, args, agent = host.asked.pop()
    assert (method, args["itemId"], args["label"], args["title"], agent) == (
        "comments.ticket_comment", moved.task.id, "Agent", "Plan", "a_agent")
    for args in ({"threadRef": "unknown"}, {"threadRef": ""}):
        with pytest.raises(ToolInvalidInputError, match="nothing was written"):
            run(_comment_item({"itemId": moved.task.id, "body": "New", **args}, caller, host))
    assert len(host.asked) == 3
    assert _former(moved.db) == moved.before


def test_the_board_tool_shows_the_discussions_that_are_in_nexus(moved: SimpleNamespace, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[6] / "plugins" / "lens.action-board"))
    from lens.plugin.tool_permissions import PluginToolCaller
    from lens_action_board.backend import _get_item

    caller = PluginToolCaller(agent_id="a_agent", name="Agent", session_id="s", origin="local", project_id=None)
    page = {"thread": {"ref": "TH-7", "title": "Only in Nexus"}, "entries": [{"body": "New words"}]}

    class Host(_Host):
        async def thread_cli(self, method: str, args: dict[str, Any], agent_id: str | None) -> dict[str, Any]:
            await super().thread_cli(method, args, agent_id)
            return {"threads": [page], "threads_before": None}

    class Away(_Host):
        async def thread_cli(self, method: str, args: dict[str, Any], agent_id: str | None) -> dict[str, Any]:
            raise RuntimeError("Comments need Nexus, which cannot be reached right now.")

    host = Host()
    shown = run(_get_item({"itemId": moved.task.id}, caller, host))
    assert (shown["threads"], "threadsError" in shown) == ([page], False)
    assert host.asked == [("comments.threads_list", {
        "subject": {"kind": "task", "v": 1, "taskId": moved.task.id}, "entry_limit": 50, "thread_limit": 50}, None)]
    for without in (Away(), _FakeHandle()):
        shown = run(_get_item({"itemId": moved.task.id}, caller, without))
        assert (shown["item"]["id"], shown["threads"]) == (moved.task.id, [])
        assert shown["threadsError"].startswith("The discussions cannot be read now.")


def test_an_old_reply_command_goes_on_to_nexus(moved: SimpleNamespace, monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    from lens.domains.comments.reply_ingress import ReplyIngress
    from lens.domains.projects import ticket_caller

    monkeypatch.setattr(ticket_caller, "identify", lambda pid, _nudge: ("a_agent", "agent") if pid == 7 else ("operator", "human"))
    host = _Host()
    door = ReplyIngress(host)
    door._binding = "this profile"
    monkeypatch.setattr(door, "listening", lambda: True)
    request = {"v": 1, "kind": "thread_reply", "ref": f"{moved.task.ref}/{moved.thread.ref}", "who": "somebody", "body": "They add up"}
    answer = run(door._admit(request, 7, 0))
    assert (answer["ok"], answer["entry_id"]) == (True, "entry")
    assert host.asked == [("comments.agent_reply", {"ref": request["ref"], "body": "They add up"}, "a_agent")]
    # Nobody but an agent, and never a part of the answer silently left out.
    for changed, words in (({}, "A verified local agent"), ({"review_file": str(tmp_path / "fixed.md")}, "Nothing was sent")):
        refused = run(door._admit({**request, **changed}, 7 if changed else 8, 0))
        assert refused["ok"] is False and words in refused["message"]
    assert len(host.asked) == 1
    assert _former(moved.db) == moved.before


def test_an_answer_by_message_to_an_earlier_question_is_left_to_the_host(moved: SimpleNamespace) -> None:
    from lens.domains.comments.tests.test_comment_delivery import _receive
    from lens.domains.comments.lens_thread import encode_message

    known = _receive("m1", encode_message(f"{moved.task.ref}/{moved.thread.ref}", "task", 0, "They add up"))
    unknown = _receive("m2", encode_message("T-99/TH-99", "task", 0, "They add up"))
    assert (known, unknown) == (True, False)
    assert _former(moved.db) == moved.before


def test_nothing_but_a_relink_can_be_forgotten(moved: SimpleNamespace) -> None:
    from lens.stores.comments_moved import forget_relink, pending_relinks, remember_relink
    from lens.domains.projects.action_items import _write_transaction

    with _write_transaction() as conn:
        for former, following in (("a", "b"), ("b", "c")):
            remember_relink(conn, project_id="p", kind="nexus-agent", source=GATEWAY, former=former, next_target=following)
        forget_relink(conn, "shared_discussions")
        assert discussions_moved(conn)
        assert [one["next"]["target_id"] for one in pending_relinks(conn)] == ["b", "c"]


def test_a_store_without_a_board_has_not_moved() -> None:
    conn = sqlite3.connect(":memory:")
    assert discussions_moved(conn) is False
    conn.execute("CREATE TABLE board_meta (key TEXT, value TEXT, updated_at REAL)")
    assert discussions_moved(conn) is False


def test_decision_answer_waits_for_host_acknowledgement(moved: SimpleNamespace) -> None:
    from lens.domains.board.service import BoardService, _AnyArgs
    from lens.domains.projects.action_decisions import action_decision_create_impl, action_decision_answer_impl
    from lens.schemas import ActionDecisionCreateArgs, ActionDecisionAnswerArgs

    handle = _FakeHandle()
    decision = run(action_decision_create_impl(ActionDecisionCreateArgs(
        project_id=moved.project.id, title="Choose"), handle))
    args = ActionDecisionAnswerArgs(id=decision.id, expected_revision=1, via="change", text="Yes", note="Now")
    answer = run(action_decision_answer_impl(args, handle))
    assert run(action_decision_answer_impl(args, handle)).status == "conflict"
    pending = run(BoardService().discussion_outcomes(_AnyArgs(), handle))
    assert len(pending) == 1
    event = pending[0]
    assert event["id"] == answer.decision.answer.id
    assert event["body"] == f"Decided {decision.ref}: Yes. Note: Now"
    assert run(BoardService().discussion_outcomes(_AnyArgs(), handle)) == pending
    run(BoardService().discussion_outcomes(_AnyArgs(done=event["id"]), handle))
    assert run(BoardService().discussion_outcomes(_AnyArgs(), handle)) == []
    assert _former(moved.db) == moved.before


def test_a_finished_ticket_and_a_withdrawn_decision_wait_for_the_host_to_close_their_discussions(moved: SimpleNamespace) -> None:
    from lens.domains.board.service import BoardService, _AnyArgs
    from lens.domains.comments import lifecycle
    from lens.domains.projects.action_items import _write_transaction
    from lens.domains.projects.action_decisions import action_decision_create_impl, action_decision_withdraw_impl
    from lens.schemas import ActionDecisionCreateArgs, ActionDecisionWithdrawArgs

    handle = _FakeHandle()
    with _write_transaction() as conn:
        for status in ("done", "in_progress", "done", "done"):
            before = lifecycle.is_terminal(conn, "task", moved.task.id)
            conn.execute("UPDATE action_items SET status = ? WHERE id = ?", (status, moved.task.id))
            lifecycle.close_for_subject(conn, "task", moved.task.id, before, lifecycle.Closed())
    decision = run(action_decision_create_impl(ActionDecisionCreateArgs(project_id=moved.project.id, title="Choose"), handle))
    run(action_decision_withdraw_impl(ActionDecisionWithdrawArgs(id=decision.id, expected_revision=1), handle))
    events = run(BoardService().discussion_outcomes(_AnyArgs(), handle))
    assert [(e["kind"], e["key"], e["ref"], e["state"], e["projectId"], "body" in e) for e in events] == [
        ("task", moved.task.id, moved.task.ref, "done", moved.project.id, False)] * 2 + [
        ("decision", decision.id, decision.ref, "withdrawn", moved.project.id, False)]
    assert _former(moved.db) == moved.before


def test_title_edit_after_deferred_close_expiry_still_closes_shared_discussion_on_flush(moved: SimpleNamespace) -> None:
    import time
    from lens.domains.board.service import BoardService, _AnyArgs
    from lens.domains.comments import lifecycle
    from lens.domains.projects.action_items import action_item_update_impl
    from lens.schemas import ActionItemUpdateArgs

    handle = _FakeHandle()
    run(action_item_update_impl(
        ActionItemUpdateArgs(id=moved.task.id, patch={"status": "done"}, defer_discussion_close_ms=10),
        handle,
    ))
    assert run(BoardService().discussion_outcomes(_AnyArgs(), handle)) == []
    time.sleep(0.05)

    # Editing the title after expiry (before the scheduler ran) must NOT drop the pending close row.
    run(action_item_update_impl(
        ActionItemUpdateArgs(id=moved.task.id, patch={"title": "Renamed after expiry"}),
        handle,
    ))
    assert lifecycle.flush_due_closes(now=time.time() + 1.0) == 1
    events = run(BoardService().discussion_outcomes(_AnyArgs(), handle))
    assert [(e["kind"], e["key"], e["state"]) for e in events] == [("task", moved.task.id, "done")]
