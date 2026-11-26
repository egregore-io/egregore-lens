"""File-reader comment threads: the ``file`` subject, anchors that follow the
text when the file changes (crit's model), the change log, the agent envelope
and the agent's history/reply script."""
from __future__ import annotations

import json
import os
import sqlite3
from pathlib import Path
from typing import Any

import pytest

from lens.domains.comments.tests.test_comment_admission import (  # noqa: F401 - fixture
    _FakeHandle,
    append,
    identity,
    link,
    project,
    run,
    store,
    thread_recipients,
)
from lens.domains.comments.tests.test_lens_thread import cli

DOC = """# Release plan

The first paragraph explains why we ship.

| Step | Owner |
| ---- | ----- |
| Build | Ada |

```sh
make release
```
"""
TABLE = "| Step | Owner |\n| ---- | ----- |\n| Build | Ada |"
PARAGRAPH = "The first paragraph explains why we ship."


def file_subject(path: Path, start: int, end: int, anchor: str, block: str, **extra: Any) -> dict[str, Any]:
    return {"kind": "file", "v": 1, "path": str(path), "startLine": start, "endLine": end,
            "block": block, "anchor": anchor, **extra}


def open_file_thread(subject: dict[str, Any], recipients: list[dict[str, str]] | None = None) -> Any:
    from lens.domains.comments.threads import comment_thread_open_impl
    from lens.schemas import CommentThreadOpenArgs

    return run(comment_thread_open_impl(
        CommentThreadOpenArgs(subject=subject, recipients=recipients or []), _FakeHandle()))


def list_file_threads(path: Path) -> list[Any]:
    from lens.domains.comments.threads import comment_threads_list_impl
    from lens.schemas import CommentThreadsListArgs

    body = CommentThreadsListArgs(subject={"kind": "file", "path": str(path)})
    return [page.thread for page in run(comment_threads_list_impl(body, _FakeHandle())).threads]


def observe(path: Path) -> Any:
    from lens.domains.comments.file_threads import comment_file_observe_impl
    from lens.schemas import CommentFileObserveArgs

    return run(comment_file_observe_impl(CommentFileObserveArgs(path=str(path)), _FakeHandle()))


def changes(path: Path) -> list[Any]:
    from lens.domains.comments.file_threads import comment_file_changes_list_impl
    from lens.schemas import CommentFileChangesListArgs

    return run(comment_file_changes_list_impl(CommentFileChangesListArgs(path=str(path)), _FakeHandle())).changes


def write(path: Path, text: str, mtime: int) -> None:
    path.write_text(text, encoding="utf-8")
    os.utime(path, ns=(mtime, mtime))


def anchor_of(path: Path, thread_id: str) -> Any:
    return next(t for t in list_file_threads(path) if t.id == thread_id).file_anchor


@pytest.fixture
def doc(store, monkeypatch) -> Path:
    monkeypatch.setattr("lens.domains.comments.file_threads.emit_change", _record(store))
    monkeypatch.setattr("lens.domains.projects.folders.emit_change", lambda *_args: None)
    folder = store["tmp"] / "repo"
    (folder / "docs").mkdir(parents=True)
    path = folder / "docs" / "plan.md"
    write(path, DOC, 1_000_000_000)
    return path


def _record(store):
    def record(_handle: Any, name: str, payload: dict[str, Any]) -> None:
        store["events"].append((name, payload))
    return record


def link_folder(project_id: str, folder: Path) -> None:
    from lens.domains.projects.folders import link_project_folder_impl
    from lens.schemas import LinkProjectFolderArgs

    run(link_project_folder_impl(LinkProjectFolderArgs(project_id=project_id, path=str(folder)), _FakeHandle()))


@pytest.mark.parametrize(
    ("change", "message"),
    [
        ({"path": "docs/plan.md"}, "must be absolute"),
        ({"path": "/repo/../etc/passwd"}, "must be normalised"),
        ({"path": "/repo//plan.md"}, "must be normalised"),
        ({"block": "sidebar"}, "invalid file block kind"),
        ({"anchor": "   "}, "file anchor cannot be empty"),
        ({"startLine": 4, "endLine": 3}, "endLine must not be before startLine"),
        ({"quote": ""}, "file quote cannot be empty"),
        ({"range": {"startLine": 1, "endLine": 1}}, "unknown fields: range"),
    ],
)
def test_file_subject_is_strict(store, change, message):
    subject = file_subject(Path("/repo/plan.md"), 3, 3, PARAGRAPH, "paragraph")
    subject.update(change)
    with pytest.raises(RuntimeError, match=message):
        open_file_thread(subject)


def test_a_file_thread_belongs_to_the_project_whose_folder_holds_the_file(doc):
    owner = project("Release")
    project("Other")
    link_folder(owner.id, doc.parent.parent)
    thread = open_file_thread(file_subject(doc, 5, 7, TABLE, "table"))
    assert thread.subject_kind == "file" and thread.subject_key == str(doc)
    assert thread.project_id == owner.id
    assert thread.subject_ref is None
    anchor = thread.file_anchor
    assert (anchor.start_line, anchor.end_line, anchor.state, anchor.change_ref) == (5, 7, "placed", None)
    elsewhere = open_file_thread(file_subject(Path("/elsewhere/notes.md"), 1, 1, "Notes", "paragraph"))
    assert elsewhere.project_id is None
    (listed,) = list_file_threads(doc)
    assert listed.id == thread.id and listed.file_anchor == anchor


def add_recipient(thread_id: str, recipient: dict[str, str]) -> Any:
    from lens.domains.comments.threads import comment_recipient_add_impl
    from lens.schemas import CommentRecipientAddArgs

    return run(comment_recipient_add_impl(
        CommentRecipientAddArgs(thread_id=thread_id, recipient=recipient), _FakeHandle()))


def admit_to(entry_id: str, recipient_id: str) -> Any:
    from lens.domains.comments.delivery import comment_entry_admit_impl
    from lens.schemas import CommentEntryAdmitArgs

    return run(comment_entry_admit_impl(CommentEntryAdmitArgs(
        entry_id=entry_id, recipients=[{"thread_recipient_id": recipient_id, "label": "pm"}]), _FakeHandle()))


def project_of(path: Path, thread_id: str) -> str | None:
    return next(t for t in list_file_threads(path) if t.id == thread_id).project_id


def test_a_file_outside_every_folder_is_sent_to_the_project_the_reader_names(doc):
    active = project("Active")
    link(active.id, "a_pm")
    # The reader names the window's active project for a file in no linked folder.
    named = open_file_thread(file_subject(doc, 3, 3, PARAGRAPH, "paragraph", projectId=active.id))
    assert named.project_id == active.id
    entry = append(named.id, "Is this still true?", kind="note")
    recipient = add_recipient(named.id, identity(active.id, "a_pm"))
    assert len(admit_to(entry.id, recipient.id).recipients) == 1


def test_a_project_less_file_thread_takes_its_first_recipients_project_once(doc):
    active = project("Active")
    other = project("Other")
    link(active.id, "a_pm")
    link(other.id, "a_other")
    # Saved while there was no project to ask: no project yet, nothing to send to.
    saved = open_file_thread(file_subject(doc, 5, 7, TABLE, "table"))
    assert saved.project_id is None
    entry = append(saved.id, "Who owns Build?", kind="note")
    recipient = add_recipient(saved.id, identity(active.id, "a_pm"))
    assert project_of(doc, saved.id) == active.id
    assert len(admit_to(entry.id, recipient.id).recipients) == 1
    # Captured once: a later recipient of another project never moves it.
    add_recipient(saved.id, identity(other.id, "a_other"))
    assert project_of(doc, saved.id) == active.id


def test_a_file_thread_with_a_project_keeps_it_when_another_projects_agent_is_added(doc):
    owner = project("Release")
    other = project("Other")
    link_folder(owner.id, doc.parent.parent)
    link(other.id, "a_other")
    thread = open_file_thread(file_subject(doc, 3, 3, PARAGRAPH, "paragraph"))
    add_recipient(thread.id, identity(other.id, "a_other"))
    assert project_of(doc, thread.id) == owner.id


def test_a_task_thread_without_a_project_never_takes_one_from_a_recipient(store):
    from lens.domains.comments.tests.test_comment_admission import open_thread, task

    active = project("Active")
    link(active.id, "a_pm")
    thread = open_thread(task().id)
    assert thread.project_id is None
    add_recipient(thread.id, identity(active.id, "a_pm"))
    from lens.domains.comments.threads import _comment_read, _require_thread

    with _comment_read() as conn:
        assert _require_thread(conn, thread.id).project_id is None


def test_observing_an_uncommented_file_never_reads_or_remembers_it(doc, store):
    result = observe(doc)
    assert (result.tracked, result.changed, result.change) == (False, False, None)
    with sqlite3.connect(store["db"]) as conn:
        assert conn.execute("SELECT COUNT(*) FROM file_comment_baselines").fetchone() == (0,)


def test_change_relocates_by_anchor_text_drifts_rewritten_text_and_logs_one_entry(doc, store):
    table = open_file_thread(file_subject(doc, 5, 7, TABLE, "table"))
    para = open_file_thread(file_subject(doc, 3, 3, PARAGRAPH, "paragraph", quote="why we ship"))
    code = open_file_thread(file_subject(doc, 9, 11, "```sh\nmake release\n```", "code"))
    first = observe(doc)
    assert (first.tracked, first.exists, first.changed, first.change) == (True, True, False, None)
    assert changes(doc) == []

    edited = ("# Release plan\n\nA new opening line.\n\nAnother new line.\n\n"
              "Completely different sentence about nothing.\n\n" + DOC.split("\n\n", 2)[2])
    write(doc, edited, 2_000_000_000)
    store["events"].clear()
    second = observe(doc)
    assert second.changed is True
    change = second.change
    assert change.ref == "FC-1" and change.path == str(doc)
    assert change.changed_at == 2_000_000_000 // 1_000_000
    assert change.author is None
    assert (change.added, change.removed) == (5, 1)
    assert f"-{PARAGRAPH}" in change.diff.splitlines()
    assert "+Completely different sentence about nothing." in change.diff.splitlines()

    moved = {item.thread_ref: item for item in change.moved}
    assert set(moved) == {table.ref, para.ref, code.ref}
    assert (moved[table.ref].state, moved[table.ref].to_start, moved[table.ref].to_end) == ("placed", 9, 11)
    assert moved[para.ref].state == "drifted"

    table_anchor = anchor_of(doc, table.id)
    assert (table_anchor.start_line, table_anchor.end_line, table_anchor.state) == (9, 11, "placed")
    assert table_anchor.change_ref is None
    drifted = anchor_of(doc, para.id)
    assert drifted.state == "drifted" and drifted.change_ref == "FC-1" and drifted.change_id == change.id
    code_anchor = anchor_of(doc, code.id)
    assert (code_anchor.start_line, code_anchor.end_line, code_anchor.state) == (13, 15, "placed")
    # Never dropped: the original placement is still the subject.
    (para_now,) = [t for t in list_file_threads(doc) if t.id == para.id]
    assert para_now.subject["anchor"] == PARAGRAPH and para_now.subject["startLine"] == 3
    assert len(list_file_threads(doc)) == 3
    assert store["events"] == [("comment_threads_changed", {
        "threadId": None, "subjectKind": "file", "subjectKey": str(doc), "change": "file_changed",
    })]

    unchanged = observe(doc)
    assert (unchanged.changed, unchanged.change) == (False, None)
    (logged,) = changes(doc)
    assert logged == change


def test_a_rewrite_that_keeps_most_words_is_found_and_linked_as_edited(doc):
    para = open_file_thread(file_subject(doc, 3, 3, PARAGRAPH, "paragraph"))
    observe(doc)
    write(doc, DOC.replace(PARAGRAPH, "The first paragraph explains why we ship today."), 3_000_000_000)
    change = observe(doc).change
    anchor = anchor_of(doc, para.id)
    assert (anchor.start_line, anchor.state, anchor.change_ref) == (3, "edited", change.ref)


QUESTIONS_DOC = """# Questions

**Q1. After-receipt notes.**
Today a hook can add a note to a message after it arrives.
Question: keep saving it in both, or only in the Gateway?
- a. Only the Gateway (recommended).
- b. Keep both.

**Q2. Next.**
"""


def test_a_highlight_follows_its_words_when_its_section_is_edited_around_them(doc):
    """Earl, 2026-11-25: a comment on selected words showed drifted after the
    file was edited although its words were still there. Its quote finds
    them: placed on their line, not drifted, and no change linked."""
    write(doc, QUESTIONS_DOC, 6_000_000_000)
    section = "\n".join(QUESTIONS_DOC.split("\n")[2:7])
    words = open_file_thread(file_subject(doc, 3, 7, section, "paragraph", quote="keep saving it in both"))
    whole = open_file_thread(file_subject(doc, 3, 7, section, "paragraph"))
    assert observe(doc).changed is False
    answered = QUESTIONS_DOC.replace(
        "Today a hook can add a note to a message after it arrives.\n",
        "Today a hook adds notes, and both stores keep them.\n",
    ).replace("- b. Keep both.\n", "- b. Keep both.\n\n> **Earl (answer: a).** Only the Gateway.\n")
    write(doc, answered, 7_000_000_000)
    assert observe(doc).change is not None
    placed = anchor_of(doc, words.id)
    assert (placed.start_line, placed.end_line, placed.state, placed.change_ref) == (5, 5, "placed", None)
    # A comment on the whole section, with no words of its own, is found as edited.
    assert anchor_of(doc, whole.id).state == "edited"


ROWS_DOC = """# Release plan

| Step | Owner |
| ---- | ----- |
| Build the installer | Ada Lovelace |
| Run the smoke tests | Grace Hopper |
| Publish release notes | Linus Torvalds |
"""
BUILD_ROW = "| Build the installer | Ada Lovelace |"
SMOKE_ROW = "| Run the smoke tests | Grace Hopper |"
NOTES_ROW = "| Publish release notes | Linus Torvalds |"


def test_a_table_row_comment_is_a_file_comment_on_its_line_and_follows_its_row(doc):
    """A Markdown table row is one source line, so the reader's row comment
    is the ordinary ``file`` subject on that line (block ``table``, the row's
    source as anchor): the existing anchors move it with its row, mark it
    edited with its row and drifted when the row is gone; the whole-table
    comment beside it is relocated as before."""
    write(doc, ROWS_DOC, 4_000_000_000)
    build = open_file_thread(file_subject(doc, 5, 5, BUILD_ROW, "table"))
    smoke = open_file_thread(file_subject(doc, 6, 6, SMOKE_ROW, "table"))
    notes = open_file_thread(file_subject(doc, 7, 7, NOTES_ROW, "table"))
    header = open_file_thread(file_subject(doc, 3, 3, "| Step | Owner |", "table"))
    assert observe(doc).changed is False

    # A row added above the first body row, one row's text edited, the last row deleted.
    changed = (ROWS_DOC.replace(BUILD_ROW, "| Plan the release | Margaret Hamilton |\n" + BUILD_ROW)
               .replace("Grace Hopper", "Grace B. Hopper")
               .replace(NOTES_ROW + "\n", ""))
    write(doc, changed, 5_000_000_000)
    change = observe(doc).change
    assert change is not None

    moved = anchor_of(doc, build.id)
    assert (moved.start_line, moved.end_line, moved.state, moved.change_ref) == (6, 6, "placed", None)
    edited = anchor_of(doc, smoke.id)
    assert (edited.start_line, edited.end_line, edited.state, edited.change_ref) == (7, 7, "edited", change.ref)
    gone = anchor_of(doc, notes.id)
    assert (gone.state, gone.change_ref) == ("drifted", change.ref)
    assert (anchor_of(doc, header.id).start_line, anchor_of(doc, header.id).state) == (3, "placed")
    # Never dropped, and the captured placement is unchanged: one line, block table, the row's text.
    (kept,) = [t for t in list_file_threads(doc) if t.id == notes.id]
    assert (kept.subject["startLine"], kept.subject["endLine"], kept.subject["block"], kept.subject["anchor"]) == (
        7, 7, "table", NOTES_ROW)


def test_file_comment_envelope_names_the_file_lines_and_quote(doc, store):
    from lens.domains.comments.delivery import _parse_reply, comment_entry_admit_impl
    from lens.schemas import CommentEntryAdmitArgs

    owner = project("Release")
    link_folder(owner.id, doc.parent.parent)
    link(owner.id, "a_bea")
    thread = open_file_thread(file_subject(doc, 3, 3, PARAGRAPH, "paragraph", quote="why we ship"),
                              [identity(owner.id, "a_bea")])
    entry = append(thread.id, "Is this still true?", kind="note")
    (recipient,) = thread_recipients(thread.id)
    result = run(comment_entry_admit_impl(CommentEntryAdmitArgs(
        entry_id=entry.id, recipients=[{"thread_recipient_id": recipient.id, "label": "bea"}]), _FakeHandle()))
    message = json.loads(result.recipients[0].message)
    assert message["type"] == "message-thread" and message["source"] == "file-reader"
    payload = message["payload"]
    assert {key: payload[key] for key in ("id", "type", "seq", "content")} == {
        "id": thread.ref, "type": "file", "seq": 0, "content": "Is this still true?",
    }
    # Minimal: a one-line pointer; anchor, quote and block come from history.
    assert payload["at"] == f"{doc}:3"
    assert not payload.keys() & {"path", "start_line", "end_line", "block", "anchor", "quote", "drifted"}
    assert payload["reply"].endswith(f'reply {thread.ref} "<your reply>"')
    assert payload["history"].endswith(f"history {thread.ref}")
    reply = json.dumps({"type": "message-thread", "source": "file-reader",
                        "payload": {"id": thread.ref, "type": "file", "content": "Yes.", "path": str(doc)}})
    assert _parse_reply(reply) == (thread.ref, "file", "Yes.")
    wrong = json.dumps({"type": "message-thread", "source": "action-board",
                        "payload": {"id": thread.ref, "type": "file", "content": "Yes."}})
    assert _parse_reply(wrong) is None


def test_agent_reads_history_and_replies_on_a_file_comment(doc, store):
    thread = open_file_thread(file_subject(doc, 5, 7, TABLE, "table"))
    append(thread.id, "Who owns Build now?", kind="note")
    observe(doc)
    write(doc, "Intro.\n\n" + DOC.replace(PARAGRAPH, "Nothing like it at all, honestly."), 4_000_000_000)
    observe(doc)
    history = cli(store["home"], "history", thread.ref)
    assert history.returncode == 0, history.stderr
    context, line = [json.loads(text) for text in history.stdout.splitlines()]
    # The whole context once, first, with the reply command.
    assert {key: context[key] for key in ("thread", "type", "path", "start_line", "end_line", "block", "anchor")} == {
        "thread": thread.ref, "type": "file", "path": str(doc), "start_line": 7, "end_line": 9,
        "block": "table", "anchor": TABLE,
    }
    assert context["reply"].endswith(f'reply {thread.ref} "<your reply>"')
    assert line["source"] == "file-reader" and line["speaker"] == "user"
    assert line["payload"] == {
        "id": thread.ref, "type": "file", "seq": 0, "content": "Who owns Build now?", "at": f"{doc}:7-9",
    }
    reply = cli(store["home"], "reply", thread.ref, "Ada still does.", who="bea")
    assert reply.returncode == 0, reply.stderr
    assert reply.stdout.strip() == f"Replied on {thread.ref}."
    assert cli(store["home"], "history", "TH-99").returncode == 1
    from lens.domains.comments.tests.test_comment_threads import _close, _entries

    entries = _entries(thread.id).entries
    assert [(e.kind, e.author.id, e.body) for e in entries][-1] == ("reply", "bea", "Ada still does.")
    _close(thread.id)
    closed = cli(store["home"], "reply", thread.ref, "Late.", who="bea")
    assert closed.returncode == 1 and "closed" in closed.stderr


def test_code_section_with_changed_number_links_to_the_actual_edit(doc):
    recorded = "42. recorded error"
    old = f"```text\n{recorded}\n```"
    write(doc, old, 4_000_000_000)
    section = open_file_thread(file_subject(doc, 1, 3, old, "code"))
    number = open_file_thread(file_subject(doc, 2, 2, recorded, "code", quote="42"))
    line = open_file_thread(file_subject(doc, 2, 2, recorded, "code", quote=recorded))
    words = open_file_thread(file_subject(doc, 2, 2, recorded, "code", quote="recorded error"))
    assert observe(doc).changed is False
    write(doc, old.replace("42.", "17."), 5_000_000_000)
    change = observe(doc).change
    assert anchor_of(doc, words.id).state == "placed"
    for thread in (section, number, line):
        anchor = anchor_of(doc, thread.id)
        assert (anchor.state, anchor.change_ref) == ("edited", change.ref)


def test_list_item_kind_round_trips_and_only_its_own_number_can_change(doc):
    old = "1. Check the invoice\n   ~~~text\n   1. charge 100\n   ~~~"
    write(doc, old, 4_000_000_000)
    item = open_file_thread(file_subject(doc, 1, 4, old, "list_item"))
    whole = open_file_thread(file_subject(doc, 1, 4, old, "list"))
    marker = open_file_thread(file_subject(doc, 1, 1, "1. Check the invoice", "list_item", quote="1."))
    assert observe(doc).changed is False

    renumbered = old.replace("1. Check", "2. Check")
    write(doc, renumbered, 5_000_000_000)
    change = observe(doc).change
    assert anchor_of(doc, item.id).state == "placed"
    for thread in (whole, marker):
        anchor = anchor_of(doc, thread.id)
        assert (anchor.state, anchor.change_ref) == ("edited", change.ref)

    write(doc, renumbered.replace("1. charge", "2. charge"), 6_000_000_000)
    change = observe(doc).change
    anchor = anchor_of(doc, item.id)
    assert (anchor.state, anchor.change_ref) == ("edited", change.ref)
    subjects = {t.id: t.subject for t in list_file_threads(doc)}
    assert subjects[item.id]["block"] == "list_item"
    assert subjects[whole.id]["block"] == "list"


def test_renumbered_alpha_item_stays_under_alpha_after_observe_and_reread(doc):
    old = "# Alpha\n\n1. Same\n\n# Beta\n\n1. Same"
    write(doc, old, 4_000_000_000)
    alpha = open_file_thread(file_subject(doc, 3, 3, "1. Same", "list_item"))
    beta = open_file_thread(file_subject(doc, 7, 7, "1. Same", "list_item"))
    assert observe(doc).changed is False

    new = old.replace("1. Same", "1. New\n2. Same", 1)
    write(doc, new, 5_000_000_000)
    assert observe(doc).changed
    alpha_now = anchor_of(doc, alpha.id)
    beta_now = anchor_of(doc, beta.id)
    assert (alpha_now.start_line, alpha_now.end_line, alpha_now.state) == (4, 4, "placed")
    assert (beta_now.start_line, beta_now.end_line, beta_now.state) == (8, 8, "placed")


def test_removed_alpha_item_never_recovers_from_the_duplicate_under_beta(doc):
    old = "# Alpha\n\n1. Same\n\n# Beta\n\n1. Same"
    write(doc, old, 4_000_000_000)
    alpha = open_file_thread(file_subject(doc, 3, 3, "1. Same", "list_item"))
    beta = open_file_thread(file_subject(doc, 7, 7, "1. Same", "list_item"))
    assert observe(doc).changed is False
    removed = "# Alpha\n\n# Beta\n\n1. Same"

    for text, beta_line, mtime in ((removed, 5, 5_000_000_000),
                                   ("A preface\n\n" + removed, 7, 6_000_000_000)):
        write(doc, text, mtime)
        assert observe(doc).changed
        alpha_now = anchor_of(doc, alpha.id)
        beta_now = anchor_of(doc, beta.id)
        assert alpha_now.state == "drifted" and alpha_now.change_ref
        assert (beta_now.start_line, beta_now.end_line, beta_now.state) == (beta_line, beta_line, "placed")


def test_outdented_child_is_excluded_from_parent_after_observe_and_reread(doc):
    old = "- Parent\n  - Child\n- Sibling"
    captured = file_subject(doc, 1, 2, "- Parent\n  - Child", "list_item")
    write(doc, old, 4_000_000_000)
    parent = open_file_thread(captured)
    assert observe(doc).changed is False
    outdented = old.replace("  - Child", "- Child")

    for text, parent_line, mtime in ((outdented, 1, 5_000_000_000),
                                     ("# Changes\n\n" + outdented, 3, 6_000_000_000)):
        write(doc, text, mtime)
        assert observe(doc).changed
        (fresh,) = list_file_threads(doc)
        assert fresh.id == parent.id and fresh.subject == captured
        anchor = fresh.file_anchor
        assert (anchor.start_line, anchor.end_line, anchor.state) == (parent_line, parent_line, "edited")
        assert anchor.change_ref


def test_north_item_does_not_follow_its_old_title_into_the_south_list(doc):
    old = "# Rollout\n\nNorth rollout:\n\n1. Same\n2. Package\n\nSouth rollout:\n\n1. Publish"
    write(doc, old, 4_000_000_000)
    captured = file_subject(doc, 5, 5, "1. Same", "list_item")
    north = open_file_thread(captured)
    assert observe(doc).changed is False

    write(doc, old.replace("1. Same", "1. Replacement") + "\n2. Same", 5_000_000_000)
    change = observe(doc).change
    assert change is not None
    (fresh,) = list_file_threads(doc)
    assert fresh.id == north.id and fresh.subject == captured
    anchor = fresh.file_anchor
    assert (anchor.start_line, anchor.end_line, anchor.state) != (11, 11, "placed")
    assert anchor.change_ref == change.ref
    assert anchor.state == "drifted" or (anchor.start_line, anchor.end_line, anchor.state) == (5, 5, "edited")


def test_repeat_titles_with_distinct_unchanged_continuations_keep_their_ranges(doc):
    north = "- Validate\n  north deployment"
    south = "- Validate\n  south deployment"
    old = f"# Rollout\n\n{north}\n{south}"
    write(doc, old, 4_000_000_000)
    subjects = [file_subject(doc, 3, 4, north, "list_item"), file_subject(doc, 5, 6, south, "list_item")]
    threads = [open_file_thread(subject) for subject in subjects]
    assert observe(doc).changed is False

    write(doc, old + "\n\nRelease complete.", 5_000_000_000)
    assert observe(doc).changed
    fresh = {t.id: t for t in list_file_threads(doc)}
    assert [fresh[t.id].subject for t in threads] == subjects
    anchors = [fresh[t.id].file_anchor for t in threads]
    assert [(a.start_line, a.end_line, a.state, a.change_ref) for a in anchors] == [
        (3, 4, "placed", None), (5, 6, "placed", None),
    ]


def test_moving_one_sibling_does_not_merge_discussions_from_two_lists(doc):
    old = "# Plan\n\n- Confirm\n- Move\n\n---\n\n- Confirm\n- Stay"
    new = "# Plan\n\n- Replacement\n\n---\n\n- Confirm\n- Stay\n- Move"
    write(doc, old, 4_000_000_000)
    upper = open_file_thread(file_subject(doc, 3, 3, "- Confirm", "list_item"))
    lower = open_file_thread(file_subject(doc, 8, 8, "- Confirm", "list_item"))
    assert observe(doc).changed is False

    write(doc, new, 5_000_000_000)
    change = observe(doc).change
    assert change is not None
    anchors = {thread.id: thread.file_anchor for thread in list_file_threads(doc)}
    lower_now, upper_now = anchors[lower.id], anchors[upper.id]
    assert (lower_now.start_line, lower_now.end_line, lower_now.state, lower_now.change_ref) == (7, 7, "placed", None)
    assert upper_now.state == "drifted" or (upper_now.start_line, upper_now.end_line, upper_now.state) == (3, 3, "edited")
    assert upper_now.change_ref == change.ref


def test_footer_preserves_both_identical_single_item_lists_across_a_rule(doc):
    old = "# Plan\n\n- Verify\n\n---\n\n- Verify"
    write(doc, old, 4_000_000_000)
    upper = open_file_thread(file_subject(doc, 3, 3, "- Verify", "list_item"))
    lower = open_file_thread(file_subject(doc, 7, 7, "- Verify", "list_item"))
    assert observe(doc).changed is False

    write(doc, old + "\n\nNotes.", 5_000_000_000)
    assert observe(doc).changed
    anchors = {thread.id: thread.file_anchor for thread in list_file_threads(doc)}
    assert [(a.start_line, a.end_line, a.state, a.change_ref) for a in (anchors[upper.id], anchors[lower.id])] == [
        (3, 3, "placed", None), (7, 7, "placed", None),
    ]


_TWIN_VERIFY_LISTS = "# Plan\n\n- Verify\n\n---\n\n- Verify\n\nFooter."


@pytest.mark.parametrize(("original", "thread_line", "edit_line", "replacement"), [
    pytest.param("# Plan\n\n- Publish\n- Proofread\n- Spellcheck\n\n---\n\n- Deploy\n- Deliver",
                 3, 5, "- Spellcheck notes", id="edit-sibling-in-publish-list"),
    pytest.param(_TWIN_VERIFY_LISTS, 3, 7, "- Deliver", id="rewrite-lower-twin"),
    pytest.param(_TWIN_VERIFY_LISTS, 7, 3, "- Deliver", id="rewrite-upper-twin"),
])
def test_editing_another_item_preserves_the_untouched_item(doc, store, original, thread_line, edit_line, replacement):
    lines = original.splitlines()
    write(doc, original, 4_000_000_000)
    subject = file_subject(doc, thread_line, thread_line, lines[thread_line - 1], "list_item")
    thread = open_file_thread(subject)
    assert observe(doc).changed is False

    lines[edit_line - 1] = replacement
    write(doc, "\n".join(lines), 5_000_000_000)
    assert observe(doc).changed

    with sqlite3.connect(store["db"]) as conn:
        saved = conn.execute(
            "SELECT start_line, end_line, state, change_id FROM file_comment_anchors WHERE thread_id = ?",
            (thread.id,),
        ).fetchone()
    anchor = anchor_of(doc, thread.id)
    assert saved == (thread_line, thread_line, "placed", None)
    assert (anchor.start_line, anchor.end_line, anchor.state, anchor.change_id, anchor.change_ref) == (*saved, None)


@pytest.mark.parametrize("upward", [False, True], ids=["move-down", "move-up"])
def test_one_transferred_sibling_preserves_the_shared_receiving_list(doc, store, upward):
    donor = "- Confirm\n- Move"
    receiver = "- Confirm\n- Stay"
    third = "- Stay\n- Archive"
    separator = "\n\n---\n\n"

    def document(donating, receiving):
        first_two = [receiving, donating] if upward else [donating, receiving]
        return "# Plan\n\n" + separator.join([*first_two, third])

    write(doc, document(donor, receiver), 4_000_000_000)
    donor_line, receiver_line = (8, 3) if upward else (3, 8)
    removed, surviving = [
        open_file_thread(file_subject(doc, line, line, "- Confirm", "list_item"))
        for line in (donor_line, receiver_line)
    ]
    assert observe(doc).changed is False

    write(doc, document("- Replacement", receiver + "\n- Move"), 5_000_000_000)
    change = observe(doc).change
    assert change is not None
    anchors = {thread.id: thread.file_anchor for thread in list_file_threads(doc)}
    with sqlite3.connect(store["db"]) as conn:
        for thread in (removed, surviving):
            row = conn.execute(
                "SELECT start_line, end_line, state, change_id FROM file_comment_anchors WHERE thread_id = ?",
                (thread.id,),
            ).fetchone()
            anchor = anchors[thread.id]
            assert row == (anchor.start_line, anchor.end_line, anchor.state, anchor.change_id)
    survivor_line = 3 if upward else 7
    actual = anchors[surviving.id]
    assert (actual.start_line, actual.end_line, actual.state, actual.change_ref) == (
        survivor_line, survivor_line, "placed", None,
    )
    assert anchors[removed.id].state == "drifted"
    assert anchors[removed.id].change_ref == change.ref


@pytest.mark.parametrize(("insert_at", "new_lines"), [
    pytest.param(0, (7, 11, 15), id="prepend"),
    pytest.param(1, (3, 11, 15), id="between"),
    pytest.param(3, (3, 7, 11), id="append"),
])
def test_inserting_removing_and_reinserting_a_different_list_preserves_unchanged_singletons(doc, store, insert_at, new_lines):
    def plan(blocks):
        return "# Plan\n\n" + "\n\n---\n\n".join(blocks)

    lists = ["- Verify"] * 3
    original = plan(lists)
    original_lines = (3, 7, 11)
    write(doc, original, 4_000_000_000)
    threads = [open_file_thread(file_subject(doc, line, line, "- Verify", "list_item")) for line in original_lines]
    assert not observe(doc).changed
    lists.insert(insert_at, "- Publish")
    extended = plan(lists)
    edits = ((extended, new_lines), (original, original_lines), (extended, new_lines))
    for revision, (text, lines) in enumerate(edits, start=5):
        write(doc, text, revision * 1_000_000_000)
        assert observe(doc).changed
        anchors = {thread.id: thread.file_anchor for thread in list_file_threads(doc)}
        with sqlite3.connect(store["db"]) as conn:
            for line, thread in zip(lines, threads):
                stored = conn.execute(
                    "SELECT start_line, end_line, state, change_id FROM file_comment_anchors WHERE thread_id = ?",
                    (thread.id,),
                ).fetchone()
                anchor = anchors[thread.id]
                assert stored == (line, line, "placed", None)
                assert (anchor.start_line, anchor.end_line, anchor.state, anchor.change_ref) == stored
