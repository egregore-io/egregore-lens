"""File-reader comment threads: the ``file`` subject, anchors that follow the
text when the file changes (crit's model), the change log, the agent envelope
and the agent's history/reply script."""
from __future__ import annotations

import hashlib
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
| Build | Analyst |

```sh
make release
```
"""
TABLE = "| Step | Owner |\n| ---- | ----- |\n| Build | Analyst |"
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


def test_page_review_tracks_the_passage_then_reports_ambiguity_with_the_original_source(store, doc):
    owner = project("Release")
    path = store["home"] / "projects" / owner.id / "plans" / "pilot.md"
    path.parent.mkdir(parents=True, exist_ok=True)
    text = "# Release\n\nWe **ship today**.\n"
    write(path, text, 1_000_000_000)
    thread = open_file_thread(file_subject(path, 3, 3, "We **ship today**.", "paragraph",
                                           quote="ship today"))
    write(path, "# Release\n\n## Scope\n\nPlease ship today.\n", 2_000_000_000)
    observe(path)
    anchor = anchor_of(path, thread.id)
    assert (anchor.state, anchor.start_line, anchor.end_line) == ("placed", 5, 5)
    write(path, "# Release\n\nPlease ship today.\n\nWe can ship today.\n", 3_000_000_000)
    observe(path)
    (stale,) = list_file_threads(path)
    assert stale.subject == thread.subject
    assert stale.file_anchor.state == "drifted"
    assert stale.file_anchor.change_ref
    write(path, text, 4_000_000_000)
    observe(path)
    restored = anchor_of(path, thread.id)
    assert (restored.state, restored.start_line, restored.change_ref) == ("placed", 3, None)


def test_page_open_refuses_stale_ambiguous_selection_without_a_baseline(store, doc):
    owner = project("Design")
    path = store["home"] / "projects" / owner.id / "docs" / "launch.md"
    path.parent.mkdir(parents=True, exist_ok=True)
    write(path, "# Release\n\nMove me\n\nMove me", 1_000_000_000)
    opened = open_file_thread(file_subject(path, 7, 7, "Move me", "paragraph"))
    assert opened.file_anchor.state == "drifted"
    # Even a project-linked Markdown file outside the page home keeps C39.
    link_folder(owner.id, doc.parent.parent)
    opened = open_file_thread(file_subject(doc, 3, 3, PARAGRAPH, "paragraph"))
    write(doc, DOC.replace("why we ship", "why we ship now"), 2_000_000_000)
    observe(doc)
    assert anchor_of(doc, opened.id).state == "edited"


def test_file_project_uses_the_deepest_physical_root_without_counting_symlink_escapes(store):
    root = store["tmp"] / "workspace"
    nested = root / "packages"
    nested.mkdir(parents=True)
    alias = store["tmp"] / "an-alias-with-a-much-longer-spelling-than-the-inner-project-root"
    alias.symlink_to(root, target_is_directory=True)
    parent = project("Parent")
    child = project("Child")
    link_folder(parent.id, alias)
    link_folder(child.id, nested)

    outer = root / "outer.md"
    inner = nested / "inner.md"
    loose = store["tmp"] / "loose.md"
    for path in (outer, inner, loose):
        path.write_text("Notes\n", encoding="utf-8")
    escaped = nested / "escaped.md"
    escaped.symlink_to(loose)

    assert observe(outer).project_id == parent.id
    assert observe(alias / outer.name).project_id == parent.id
    assert observe(inner).project_id == child.id
    assert observe(alias / nested.name / inner.name).project_id == child.id
    assert observe(escaped).project_id is None
    assert observe(alias / nested.name / escaped.name).project_id is None


def add_recipient(thread_id: str, recipient: dict[str, str]) -> Any:
    from lens.domains.comments.threads import comment_recipient_add_impl
    from lens.schemas import CommentRecipientAddArgs

    return run(comment_recipient_add_impl(
        CommentRecipientAddArgs(thread_id=thread_id, recipient=recipient), _FakeHandle()))


def send_to(entry_id: str, recipient: Any) -> Any:
    """``comments.entry_address``: the Send of a saved comment to one thread recipient's agent."""
    from lens.domains.comments.delivery import comment_entry_address_impl
    from lens.schemas import CommentEntryAddressArgs

    return run(comment_entry_address_impl(CommentEntryAddressArgs(
        entry_id=entry_id, recipients=[{"recipient": recipient.recipient.model_dump(), "label": "pm"}]), _FakeHandle()))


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
    assert len(send_to(entry.id, recipient).recipients) == 1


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
    assert len(send_to(entry.id, recipient).recipients) == 1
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
    """: a comment on selected words showed drifted after the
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
    ).replace("- b. Keep both.\n", "- b. Keep both.\n\n> **Operator (answer: a).** Only the Gateway.\n")
    write(doc, answered, 7_000_000_000)
    assert observe(doc).change is not None
    placed = anchor_of(doc, words.id)
    assert (placed.start_line, placed.end_line, placed.state, placed.change_ref) == (5, 5, "placed", None)
    # A comment on the whole section, with no words of its own, is found as edited.
    assert anchor_of(doc, whole.id).state == "edited"

    # R5 review: once the quote has been proved at L5, a later unrelated
    # footer edit must neither widen its current span nor say it was edited.
    write(doc, answered + "\nUnrelated footer.\n", 8_000_000_000)
    assert observe(doc).change is not None
    placed = anchor_of(doc, words.id)
    assert (placed.start_line, placed.end_line, placed.state, placed.change_ref) == (5, 5, "placed", None)


ROWS_DOC = """# Release plan

| Step | Owner |
| ---- | ----- |
| Build the installer | Analyst Lovelace |
| Run the smoke tests | Grace Hopper |
| Publish release notes | Linus Torvalds |
"""


def test_located_quote_stays_placed_after_unrelated_edit(doc):
    old = "Review the migration plan tomorrow.\n"
    write(doc, old, 4_000_000_000)
    thread = open_file_thread(file_subject(doc, 1, 1, old.rstrip(), "paragraph", quote="migration plan"))
    observe(doc)
    edited = old.replace("tomorrow", "today")
    write(doc, edited, 5_000_000_000)
    observe(doc)
    assert anchor_of(doc, thread.id).state == "placed"
    write(doc, edited + "\nUnrelated footer.\n", 6_000_000_000)
    observe(doc)
    current = anchor_of(doc, thread.id)
    assert (current.start_line, current.end_line, current.state, current.change_ref) == (1, 1, "placed", None)


def test_restored_quote_with_surrounding_context_rewrite_refreshes_placed(doc):
    old = "Review the migration plan tomorrow.\n"
    write(doc, old, 4_000_000_000)
    thread = open_file_thread(file_subject(doc, 1, 1, old.rstrip(), "paragraph", quote="migration plan"))
    observe(doc)
    # 1) Change the quoted words themselves -> Edited.
    write(doc, "Review the rollout plan tomorrow.\n", 5_000_000_000)
    observe(doc)
    edited = anchor_of(doc, thread.id)
    assert (edited.start_line, edited.end_line, edited.state) == (1, 1, "edited")
    assert edited.change_ref is not None
    # 2) Restore the exact quoted words while also rewriting surrounding context -> back to Placed.
    write(doc, "Review the migration plan today.\n", 6_000_000_000)
    observe(doc)
    restored = anchor_of(doc, thread.id)
    assert (restored.start_line, restored.end_line, restored.state, restored.change_ref) == (1, 1, "placed", None)


def test_review_an_untouched_adjacent_twin_does_not_restore_an_edited_quote(doc):
    original = "Please keep the migration plan clear for the reviewers before Thursday."
    twin = "Please keep the migration plan clear for the reviewers before Friday."
    write(doc, f"{original}\n{twin}\n", 4_000_000_000)
    thread = open_file_thread(file_subject(doc, 1, 1, original, "paragraph", quote="migration plan"))
    observe(doc)
    changed = original.replace("migration", "rollout")
    write(doc, f"{changed}\n{twin}\n", 5_000_000_000)
    observe(doc)
    edited = anchor_of(doc, thread.id)
    assert (edited.start_line, edited.end_line, edited.state) == (1, 1, "edited")

    write(doc, f"Unrelated.\n{twin}\n", 6_000_000_000)
    observe(doc)
    current = anchor_of(doc, thread.id)
    assert current.state != "placed" or current.start_line != 2
    assert (current.start_line, current.end_line, current.state) == (1, 1, "drifted")


def test_ambiguous_restored_quote_in_edited_window_stays_edited(doc):
    original = "Please keep the migration plan clear for reviewers before Thursday."
    write(doc, f"{original}\n", 4_000_000_000)
    thread = open_file_thread(file_subject(doc, 1, 1, original, "paragraph", quote="migration plan"))
    observe(doc)
    write(doc, "Please keep the rollout plan clear for reviewers before Thursday.\n", 5_000_000_000)
    observe(doc)
    assert anchor_of(doc, thread.id).state == "edited"
    # Two occurrences of the quote in the edited window are ambiguous -> stay edited.
    write(
        doc,
        "Please keep the migration plan and backup migration plan clear for reviewers before Thursday.\n",
        6_000_000_000,
    )
    observe(doc)
    current = anchor_of(doc, thread.id)
    assert (current.start_line, current.end_line, current.state) == (1, 1, "edited")


def test_restoring_narrowed_quote_after_context_rewrite_keeps_span(doc):
    before = "Intro sentence.\nKeep the migration plan clear.\nClosing sentence.\n"
    write(doc, before, 4_000_000_000)
    thread = open_file_thread(file_subject(doc, 1, 3, before.rstrip(), "paragraph", quote="migration plan"))
    observe(doc)
    # 1) Rewrite line 1 so the quote narrows to proved span L2..L2.
    first_rev = "Updated intro sentence.\nKeep the migration plan clear.\nClosing sentence.\n"
    write(doc, first_rev, 5_000_000_000)
    observe(doc)
    narrowed = anchor_of(doc, thread.id)
    assert (narrowed.start_line, narrowed.end_line, narrowed.state) == (2, 2, "placed")
    # 2) Edit the quoted phrase itself on L2 -> Edited on L2..L2.
    second_rev = "Updated intro sentence.\nKeep the rollout plan clear.\nClosing sentence.\n"
    write(doc, second_rev, 6_000_000_000)
    observe(doc)
    edited = anchor_of(doc, thread.id)
    assert (edited.start_line, edited.end_line, edited.state) == (2, 2, "edited")
    # 3) Restore the exact quote alongside surrounding context rewrite on L2 -> Placed on L2..L2.
    third_rev = "Updated intro sentence.\nKeep the migration plan crisp.\nClosing sentence.\n"
    write(doc, third_rev, 7_000_000_000)
    observe(doc)
    restored = anchor_of(doc, thread.id)
    assert (restored.start_line, restored.end_line, restored.state, restored.change_ref) == (2, 2, "placed", None)
BUILD_ROW = "| Build the installer | Analyst Lovelace |"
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
    from lens.domains.comments.delivery import _parse_reply, comment_entry_address_impl
    from lens.schemas import CommentEntryAddressArgs

    owner = project("Release")
    link_folder(owner.id, doc.parent.parent)
    link(owner.id, "a_auditor")
    thread = open_file_thread(file_subject(doc, 3, 3, PARAGRAPH, "paragraph", quote="why we ship"),
                              [identity(owner.id, "a_auditor")])
    entry = append(thread.id, "Is this still true?", kind="note")
    (recipient,) = thread_recipients(thread.id)
    result = run(comment_entry_address_impl(CommentEntryAddressArgs(
        entry_id=entry.id, recipients=[{"recipient": recipient.recipient.model_dump(), "label": "auditor"}]),
        _FakeHandle()))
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
    reply = cli(store["home"], "reply", thread.ref, "Analyst still does.", who="auditor")
    assert reply.returncode == 0, reply.stderr
    assert reply.stdout.strip() == f"Replied on {thread.ref}."
    assert cli(store["home"], "history", "TH-99").returncode == 1
    from lens.domains.comments.tests.test_comment_threads import _close, _entries

    entries = _entries(thread.id).entries
    assert [(e.kind, e.author.id, e.body) for e in entries][-1] == ("reply", "auditor", "Analyst still does.")
    _close(thread.id)
    closed = cli(store["home"], "reply", thread.ref, "Late.", who="auditor")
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


def test_list_item_reanchors_across_edits_and_keeps_outdated_quote_when_removed(doc, store):
    first_item = "- Verify\n  recorded value"
    second_item = "- Confirm\n  release checklist"
    original = f"# Plan\n\n{first_item}\n\n---\n\n{second_item}"
    write(doc, original, 4_000_000_000)
    version = "sha256:" + hashlib.sha256(doc.read_bytes()).hexdigest()
    first = open_file_thread(file_subject(doc, 3, 4, first_item, "list_item", contentHash=version))
    picked = file_subject(doc, 8, 9, second_item, "list_item", quote="Confirm", contentHash=version)
    second = open_file_thread(picked)
    append(second.id, "Check both entries.", kind="note")
    assert not observe(doc).changed
    os.utime(doc, ns=(5_000_000_000, 5_000_000_000))
    assert not observe(doc).changed
    assert changes(doc) == []
    assert all(t.file_anchor.state == "placed" for t in list_file_threads(doc))

    # 1. Unrelated footer edit keeps both items placed at their lines.
    write(doc, original + "\n\nFooter.", 6_000_000_000)
    assert observe(doc).change is not None
    assert (anchor_of(doc, first.id).start_line, anchor_of(doc, first.id).end_line, anchor_of(doc, first.id).state) == (3, 4, "placed")
    assert (anchor_of(doc, second.id).start_line, anchor_of(doc, second.id).end_line, anchor_of(doc, second.id).state) == (8, 9, "placed")

    # 2. Line insertion above moves both items down and keeps them placed.
    write(doc, "Intro line 1\nIntro line 2\n\n" + original, 7_000_000_000)
    assert observe(doc).change is not None
    assert (anchor_of(doc, first.id).start_line, anchor_of(doc, first.id).end_line, anchor_of(doc, first.id).state) == (6, 7, "placed")
    assert (anchor_of(doc, second.id).start_line, anchor_of(doc, second.id).end_line, anchor_of(doc, second.id).state) == (11, 12, "placed")

    # 3. Line deletion above moves both items up; deleting the second item's text marks only it drifted (outdated).
    write(doc, f"# Plan\n{first_item}\n\nDone.", 8_000_000_000)
    change = observe(doc).change
    assert change is not None
    assert (anchor_of(doc, first.id).start_line, anchor_of(doc, first.id).end_line, anchor_of(doc, first.id).state) == (2, 3, "placed")
    second_anchor = anchor_of(doc, second.id)
    assert second_anchor.state == "drifted"
    assert second_anchor.change_id == change.id

    # The CLI still sees the outdated thread with its original anchor, quote, and open notes.
    history = cli(store["home"], "history", second.ref)
    assert history.returncode == 0, history.stderr
    context, note = [json.loads(line) for line in history.stdout.splitlines()]
    assert (context["anchor"], context["quote"], context["drifted"]) == (second_item, "Confirm", True)
    assert note["payload"]["content"] == "Check both entries."


def test_preexisting_drifted_list_item_heals_only_on_exact_revision_recovery(doc, store):
    from lens.domains.comments import file_threads as ft

    item = "- Sweep remaining tickets"
    original = f"# Sweep\n{item}\n"
    write(doc, original, 4_000_000_000)
    version = "sha256:" + hashlib.sha256(doc.read_bytes()).hexdigest()
    thread = open_file_thread(file_subject(doc, 2, 2, item, "list_item", contentHash=version))
    assert not observe(doc).changed
    # Simulate an existing DB left drifted on the exact captured revision by an older Lens build.
    with sqlite3.connect(store["db"]) as conn:
        conn.execute(
            "UPDATE file_comment_anchors SET start_line = 2, end_line = 2, state = 'drifted' WHERE thread_id = ?",
            (thread.id,),
        )
    ft._HEALED_BASELINES.clear()
    assert anchor_of(doc, thread.id).state == "drifted"

    # Next observe heals the drifted list_item back to placed because the exact captured revision matches.
    assert observe(doc).changed
    healed = anchor_of(doc, thread.id)
    assert (healed.start_line, healed.end_line, healed.state) == (2, 2, "placed")
    # Subsequent polls on the same unchanged file are no-ops.
    assert not observe(doc).changed


def test_outdated_comment_never_jumps_to_sole_surviving_duplicate_without_prior_bytes(doc, store):
    from lens.domains.comments import file_threads as ft

    original = "# First\n\n- Follow up\n\n# Second\n\n- Follow up\n"
    after_delete = "# First\n\n# Second\n\n- Follow up\n"
    write(doc, original, 4_000_000_000)
    version = "sha256:" + hashlib.sha256(doc.read_bytes()).hexdigest()
    thread = open_file_thread(file_subject(doc, 3, 3, "- Follow up", "list_item", contentHash=version))
    assert not observe(doc).changed

    # Delete # First's item -> thread legitimately becomes drifted (Outdated).
    write(doc, after_delete, 5_000_000_000)
    assert observe(doc).changed
    assert anchor_of(doc, thread.id).state == "drifted"

    # 1. Process restart (_HEALED_BASELINES cleared) on the unchanged file must NOT heal it onto # Second's survivor.
    ft._HEALED_BASELINES.clear()
    assert not observe(doc).changed
    assert anchor_of(doc, thread.id).state == "drifted"

    # 2. Missing baseline (legacy DB with no prior bytes) must also keep it drifted even when # Second's item is unique.
    with sqlite3.connect(store["db"]) as conn:
        conn.execute("DELETE FROM file_comment_baselines WHERE path = ?", (str(doc),))
    ft._HEALED_BASELINES.clear()
    observe(doc)
    assert anchor_of(doc, thread.id).state == "drifted"

    # 3. Also holds for hashless legacy Outdated items with a quote when prior bytes are missing.
    no_hash = open_file_thread(file_subject(doc, 3, 3, "- Follow up", "list_item", quote="Follow up"))
    with sqlite3.connect(store["db"]) as conn:
        conn.execute(
            "UPDATE file_comment_anchors SET start_line = 3, end_line = 3, state = 'drifted' WHERE thread_id = ?",
            (no_hash.id,),
        )
        conn.execute("DELETE FROM file_comment_baselines WHERE path = ?", (str(doc),))
    ft._HEALED_BASELINES.clear()
    observe(doc)
    assert anchor_of(doc, no_hash.id).state == "drifted"


def test_item_polls_and_timestamp_touches_leave_saved_baseline_content_alone(doc, store):
    item = "- Inspect"
    write(doc, item, 4_000_000_000)
    version = "sha256:" + hashlib.sha256(doc.read_bytes()).hexdigest()
    thread = open_file_thread(file_subject(doc, 1, 1, item, "list_item", contentHash=version))
    assert not observe(doc).changed
    with sqlite3.connect(store["db"]) as conn:
        conn.execute("""CREATE TRIGGER guard_content BEFORE UPDATE OF content ON file_comment_baselines
                        BEGIN SELECT RAISE(ABORT, 'unexpected baseline content rewrite'); END""")
    assert not observe(doc).changed
    os.utime(doc, ns=(5_000_000_000, 5_000_000_000))
    assert not observe(doc).changed
    with sqlite3.connect(store["db"]) as conn:
        assert conn.execute("SELECT content_hash, mtime_ns FROM file_comment_baselines WHERE path = ?",
                            (str(doc),)).fetchone() == (version, 5_000_000_000)
    assert anchor_of(doc, thread.id).state == "placed"


def test_preexisting_item_without_capture_hash_relocates_across_edits(doc, store):
    old = "- Audit"
    write(doc, old, 4_000_000_000)
    digest = "sha256:" + hashlib.sha256(doc.read_bytes()).hexdigest()
    subject = file_subject(doc, 1, 1, old, "list_item")
    thread = open_file_thread({**subject, "contentHash": digest})
    assert not observe(doc).changed
    # This is the row an older installation left, with an established baseline.
    with sqlite3.connect(store["db"]) as conn:
        conn.execute("UPDATE comment_threads SET subject_json = ? WHERE id = ?", (json.dumps(subject), thread.id))
    assert not observe(doc).changed
    assert anchor_of(doc, thread.id).state == "placed"
    write(doc, "# Header\n\n" + old + "\n\nNotes", 6_000_000_000)
    observe(doc)
    anchor = anchor_of(doc, thread.id)
    assert (anchor.start_line, anchor.end_line, anchor.state) == (3, 3, "placed")


def test_review_renumbering_does_not_move_thread_to_other_section(doc):
    old = "# First\n\n1. Audit\n2. Follow up\n\n# Second\n\n1. Scope\n2. Follow up"
    write(doc, old, 4_000_000_000)
    digest = "sha256:" + hashlib.sha256(doc.read_bytes()).hexdigest()
    thread = open_file_thread(file_subject(doc, 4, 4, "2. Follow up", "list_item", contentHash=digest))
    observe(doc)
    write(doc, old.replace("1. Audit\n2. Follow up", "1. Audit\n2. Plan\n3. Follow up"), 5_000_000_000)
    observe(doc)
    anchor = anchor_of(doc, thread.id)
    assert (anchor.start_line, anchor.state) == (5, "placed")
    # Subsequent unchanged poll keeps the proved occurrence placed.
    assert not observe(doc).changed
    assert (anchor_of(doc, thread.id).start_line, anchor_of(doc, thread.id).state) == (5, "placed")


def test_review_deleted_duplicate_item_does_not_attach_to_other_section(doc):
    old = "# First\n\n1. Audit\n2. Follow up\n\n# Second\n\n1. Scope\n2. Follow up"
    write(doc, old, 4_000_000_000)
    digest = "sha256:" + hashlib.sha256(doc.read_bytes()).hexdigest()
    thread = open_file_thread(file_subject(doc, 4, 4, "2. Follow up", "list_item", contentHash=digest))
    observe(doc)
    write(doc, old.replace("1. Audit\n2. Follow up", "1. Audit"), 5_000_000_000)
    observe(doc)
    assert anchor_of(doc, thread.id).state == "drifted"


def test_review_delayed_capture_cannot_claim_placed_on_already_observed_new_revision(doc):
    old = "# Plan\n\n- Audit"
    write(doc, old, 4_000_000_000)
    digest = "sha256:" + hashlib.sha256(doc.read_bytes()).hexdigest()
    open_file_thread(file_subject(doc, 1, 1, "# Plan", "heading"))
    observe(doc)
    write(doc, "# Plan\n\n- Send invoice", 5_000_000_000)
    observe(doc)
    thread = open_file_thread(file_subject(doc, 3, 3, "- Audit", "list_item", contentHash=digest))
    assert anchor_of(doc, thread.id).state == "drifted"
    observe(doc)
    assert anchor_of(doc, thread.id).state == "drifted"


def test_delayed_pick_cannot_adopt_surviving_twin_in_another_section(doc):
    old = "# First\n\n- Follow up\n\n# Second\n\n- Follow up\n"
    write(doc, old, 4_000_000_000)
    digest = "sha256:" + hashlib.sha256(doc.read_bytes()).hexdigest()
    open_file_thread(file_subject(doc, 1, 1, "# First", "heading"))
    observe(doc)
    write(doc, old.replace("\n- Follow up", "", 1), 5_000_000_000)
    observe(doc)
    thread = open_file_thread(file_subject(doc, 3, 3, "- Follow up", "list_item", contentHash=digest))
    assert anchor_of(doc, thread.id).state == "drifted"
    observe(doc)
    assert anchor_of(doc, thread.id).state == "drifted"


def test_delayed_first_pick_without_baseline_cannot_adopt_surviving_twin(doc):
    old = "# First\n\n- Follow up\n\n# Second\n\n- Follow up\n"
    write(doc, old, 4_000_000_000)
    digest = "sha256:" + hashlib.sha256(doc.read_bytes()).hexdigest()
    # Intervening edit deletes # First's item before any thread or baseline exists.
    write(doc, old.replace("\n- Follow up", "", 1), 5_000_000_000)
    thread = open_file_thread(file_subject(doc, 3, 3, "- Follow up", "list_item", contentHash=digest))
    assert anchor_of(doc, thread.id).state == "drifted"
    observe(doc)
    assert anchor_of(doc, thread.id).state == "drifted"


def test_legacy_healing_keeps_repeated_ambiguous_items_drifted(doc, store):
    from lens.domains.comments import file_threads as ft

    repeated = "# First\n\n- Follow up\n\n# Second\n\n- Follow up\n"
    write(doc, repeated, 4_000_000_000)
    version = "sha256:" + hashlib.sha256(doc.read_bytes()).hexdigest()
    thread = open_file_thread(file_subject(doc, 3, 3, "- Follow up", "list_item", contentHash=version))
    assert not observe(doc).changed
    write(doc, "# Intro\n\n" + repeated, 5_000_000_000)
    observe(doc)
    with sqlite3.connect(store["db"]) as conn:
        conn.execute(
            "UPDATE file_comment_anchors SET start_line = 3, end_line = 3, state = 'drifted' WHERE thread_id = ?",
            (thread.id,),
        )
    ft._HEALED_BASELINES.clear()
    observe(doc)
    assert anchor_of(doc, thread.id).state == "drifted"


def test_same_stat_external_edit_on_tracked_item_file_is_detected(doc):
    old = "# Plan\n\n- Audit"
    write(doc, old, 4_000_000_000)
    digest = "sha256:" + hashlib.sha256(doc.read_bytes()).hexdigest()
    thread = open_file_thread(file_subject(doc, 3, 3, "- Audit", "list_item", contentHash=digest))
    assert not observe(doc).changed
    # Rewrite same byte length with identical mtime.
    write(doc, "# Plan\n\n- Check", 4_000_000_000)
    assert observe(doc).changed
    assert anchor_of(doc, thread.id).state == "drifted"


def test_legacy_whole_list_keeps_its_existing_relocation_behavior(doc):
    old = "1. Check the invoice"
    write(doc, old, 4_000_000_000)
    whole = open_file_thread(file_subject(doc, 1, 1, old, "list"))
    assert not observe(doc).changed
    write(doc, "# Plan\n\n" + old, 5_000_000_000)
    assert observe(doc).changed
    (current,) = list_file_threads(doc)
    assert (current.id, current.subject["block"]) == (whole.id, "list")
    assert (current.file_anchor.start_line, current.file_anchor.state) == (3, "placed")


def test_new_item_in_another_section_cannot_adopt_an_outdated_thread(doc):
    old = "# First\n\n- Follow up\n\n# Second\n\n- Scope\n"
    write(doc, old, 4_000_000_000)
    digest = "sha256:" + hashlib.sha256(doc.read_bytes()).hexdigest()
    thread = open_file_thread(file_subject(doc, 3, 3, "- Follow up", "list_item", contentHash=digest))
    observe(doc)
    deleted = old.replace("\n- Follow up", "", 1)
    write(doc, deleted, 5_000_000_000)
    observe(doc)
    assert anchor_of(doc, thread.id).state == "drifted"
    write(doc, deleted + "- Follow up\n", 6_000_000_000)
    observe(doc)
    assert anchor_of(doc, thread.id).state == "drifted"


def test_in_place_restoration_returns_outdated_item_to_placed(doc):
    old = "# First\n\n- Follow up\n\n# Second\n\n- Scope\n"
    write(doc, old, 4_000_000_000)
    digest = "sha256:" + hashlib.sha256(doc.read_bytes()).hexdigest()
    thread = open_file_thread(file_subject(doc, 3, 3, "- Follow up", "list_item", contentHash=digest))
    observe(doc)
    deleted = old.replace("\n- Follow up", "", 1)
    write(doc, deleted, 5_000_000_000)
    observe(doc)
    assert anchor_of(doc, thread.id).state == "drifted"
    # Restoring the deleted item in-place under # First (even with a footer edit) returns it to placed.
    write(doc, old + "\nFooter.\n", 6_000_000_000)
    observe(doc)
    anchor = anchor_of(doc, thread.id)
    assert (anchor.start_line, anchor.state) == (3, "placed")


def test_outdated_item_cannot_reattach_under_neighboring_identical_heading(doc):
    old = "# Notes\n- Follow up\n# Notes\n- Scope\n"
    write(doc, old, 4_000_000_000)
    digest = "sha256:" + hashlib.sha256(doc.read_bytes()).hexdigest()
    thread = open_file_thread(file_subject(doc, 2, 2, "- Follow up", "list_item", contentHash=digest))
    observe(doc)
    deleted = "# Notes\n# Notes\n- Scope\n"
    write(doc, deleted, 5_000_000_000)
    observe(doc)
    assert anchor_of(doc, thread.id).state == "drifted"

    # Adding an equal item right under the SECOND `# Notes` (within 1 line of the hint) must keep it drifted.
    neighbor_added = "# Notes\n# Notes\n- Follow up\n- Scope\n"
    write(doc, neighbor_added, 6_000_000_000)
    observe(doc)
    assert anchor_of(doc, thread.id).state == "drifted"

    # Restoring it under the FIRST `# Notes` (even with the second `# Notes` intact) returns it to placed.
    restored_first = "# Notes\n- Follow up\n# Notes\n- Follow up\n- Scope\n"
    write(doc, restored_first, 7_000_000_000)
    observe(doc)
    anchor = anchor_of(doc, thread.id)
    assert (anchor.start_line, anchor.state) == (2, "placed")


@pytest.mark.parametrize("restore_to_original", [False, True])
def test_review_final_item_restoration_keeps_the_original_heading(doc, restore_to_original):
    original = "# Notes\n- Scope\n# Notes\n- Follow up"
    write(doc, original, 4_000_000_000)
    digest = "sha256:" + hashlib.sha256(doc.read_bytes()).hexdigest()
    thread = open_file_thread(file_subject(doc, 4, 4, "- Follow up", "list_item", contentHash=digest))
    observe(doc)
    write(doc, "# Notes\n- Scope\n# Notes", 5_000_000_000)
    observe(doc)
    assert anchor_of(doc, thread.id).state == "drifted"

    current = (
        "# Notes\n- Revised Scope\n# Notes\n- Follow up"
        if restore_to_original else "# Notes\n- Scope\n- Follow up\n# Notes"
    )
    write(doc, current, 6_000_000_000)
    observe(doc)
    anchor = anchor_of(doc, thread.id)
    if restore_to_original:
        assert (anchor.start_line, anchor.state) == (4, "placed")
    else:
        assert anchor.state == "drifted"


def test_first_heading_eof_boundary_without_newline_stays_distinct_from_second(doc):
    original = "# Notes\n- Follow up\n# Notes\n- Scope"
    write(doc, original, 4_000_000_000)
    digest = "sha256:" + hashlib.sha256(doc.read_bytes()).hexdigest()
    thread = open_file_thread(file_subject(doc, 2, 2, "- Follow up", "list_item", contentHash=digest))
    observe(doc)
    write(doc, "# Notes\n# Notes\n- Scope", 5_000_000_000)
    observe(doc)
    assert anchor_of(doc, thread.id).state == "drifted"

    # Adding under the second `# Notes` (no trailing newline) must NOT adopt the first `# Notes`'s thread.
    write(doc, "# Notes\n# Notes\n- Follow up\n- Scope", 6_000_000_000)
    observe(doc)
    assert anchor_of(doc, thread.id).state == "drifted"

    # Restoring under the first `# Notes` returns it to placed.
    write(doc, "# Notes\n- Follow up\n# Notes\n- Follow up\n- Scope", 7_000_000_000)
    observe(doc)
    anchor = anchor_of(doc, thread.id)
    assert (anchor.start_line, anchor.state) == (2, "placed")


def test_additive_drift_line_column_upgrades_existing_file_comment_anchors_table(tmp_path):
    from lens.stores.file_comments_schema import ensure_file_comments_schema

    db_path = tmp_path / "legacy-file-comments.sqlite3"
    with sqlite3.connect(db_path) as conn:
        conn.execute(
            """
            CREATE TABLE file_comment_anchors (
                thread_id TEXT PRIMARY KEY,
                path TEXT NOT NULL,
                start_line INTEGER NOT NULL CHECK (start_line >= 1),
                end_line INTEGER NOT NULL CHECK (end_line >= start_line),
                state TEXT NOT NULL CHECK (state IN ('placed', 'edited', 'drifted')),
                change_id TEXT,
                updated_at REAL NOT NULL
            )
            """
        )
        conn.execute(
            "INSERT INTO file_comment_anchors VALUES ('th-1', '/doc.md', 3, 3, 'drifted', NULL, 1.0)"
        )
        conn.commit()
        ensure_file_comments_schema(conn)
        cols = {row[1] for row in conn.execute("PRAGMA table_info(file_comment_anchors)").fetchall()}
        assert "drift_line" in cols
        assert conn.execute(
            "SELECT thread_id, start_line, state, drift_line FROM file_comment_anchors WHERE thread_id = 'th-1'"
        ).fetchone() == ("th-1", 3, "drifted", None)


def test_edited_item_keeps_its_thread_when_old_label_is_reused(doc):
    item = "- Follow up the invoice"
    before = f"# First\n\n{item}\n\n# Second\n\n- Scope\n"
    write(doc, before, 4_000_000_000)
    digest = "sha256:" + hashlib.sha256(doc.read_bytes()).hexdigest()
    thread = open_file_thread(file_subject(doc, 3, 3, item, "list_item", contentHash=digest))
    observe(doc)
    edited = before.replace(item, item + "s")
    write(doc, edited, 5_000_000_000)
    observe(doc)
    anchor = anchor_of(doc, thread.id)
    assert (anchor.start_line, anchor.state) == (3, "edited")
    write(doc, edited + item + "\n", 6_000_000_000)
    observe(doc)
    anchor = anchor_of(doc, thread.id)
    assert (anchor.start_line, anchor.state) == (3, "edited")


def test_reverting_edited_item_in_place_returns_it_to_placed(doc):
    item = "- Follow up the invoice"
    before = f"# First\n\n{item}\n\n# Second\n\n- Scope\n"
    write(doc, before, 4_000_000_000)
    digest = "sha256:" + hashlib.sha256(doc.read_bytes()).hexdigest()
    thread = open_file_thread(file_subject(doc, 3, 3, item, "list_item", contentHash=digest))
    observe(doc)
    edited = before.replace(item, item + "s")
    write(doc, edited, 5_000_000_000)
    observe(doc)
    assert (anchor_of(doc, thread.id).start_line, anchor_of(doc, thread.id).state) == (3, "edited")
    # Reverting the edited item in-place (even with another section changed) returns it to placed at L3.
    write(doc, before + "- Follow up the invoice\n", 6_000_000_000)
    observe(doc)
    anchor = anchor_of(doc, thread.id)
    assert (anchor.start_line, anchor.state) == (3, "placed")


@pytest.mark.parametrize("inserted", ["1. Update staging API", "1. Update staging UI"])
def test_renumbered_edited_occurrence_survives_similar_preceding_insert(doc, inserted):
    anchor = "1. Update staging API"
    before = f"# Work\n\n{anchor}\n2. Ship\n"
    write(doc, before, 4_000_000_000)
    digest = "sha256:" + hashlib.sha256(doc.read_bytes()).hexdigest()
    thread = open_file_thread(file_subject(doc, 3, 3, anchor, "list_item", contentHash=digest))
    observe(doc)
    write(doc, before.replace("staging", "production"), 5_000_000_000)
    observe(doc)
    edited = anchor_of(doc, thread.id)
    assert (edited.start_line, edited.state) == (3, "edited")
    write(doc, f"# Work\n\n{inserted}\n2. Update production API\n3. Ship\n", 6_000_000_000)
    observe(doc)
    after = anchor_of(doc, thread.id)
    assert (after.start_line, after.state) == (4, "edited")


def test_same_hunk_insert_and_edit_preserve_edited_occurrence(doc):
    anchor = "1. Update staging API"
    before = f"# Work\n\n{anchor}\n2. Ship\n"
    write(doc, before, 4_000_000_000)
    digest = "sha256:" + hashlib.sha256(doc.read_bytes()).hexdigest()
    thread = open_file_thread(file_subject(doc, 3, 3, anchor, "list_item", contentHash=digest))
    observe(doc)
    write(doc, before.replace("staging", "production"), 5_000_000_000)
    observe(doc)
    assert (anchor_of(doc, thread.id).start_line, anchor_of(doc, thread.id).state) == (3, "edited")
    # Insert original label above AND edit the already-edited item in one save.
    write(doc, f"# Work\n\n{anchor}\n2. Update production API v2\n3. Ship\n", 6_000_000_000)
    observe(doc)
    after = anchor_of(doc, thread.id)
    assert (after.start_line, after.state) == (4, "edited")


def test_first_thread_seeds_baseline_so_offline_edit_before_observe_diffs_by_position(doc):
    before = "# First\n\n- Follow up\n\n# Second\n\n- Follow up\n"
    write(doc, before, 4_000_000_000)
    digest = "sha256:" + hashlib.sha256(doc.read_bytes()).hexdigest()
    # Open thread without calling observe() first (simulates Lens closing before poll).
    thread = open_file_thread(file_subject(doc, 3, 3, "- Follow up", "list_item", contentHash=digest))
    # External edit deletes # First's item while # Second's twin remains.
    write(doc, before.replace("\n- Follow up", "", 1), 5_000_000_000)
    assert observe(doc).changed
    assert anchor_of(doc, thread.id).state == "drifted"


def test_edited_paragraph_also_keeps_position_when_old_text_is_added_elsewhere(doc):
    old_para = "Ship the staging API on Friday."
    before = f"# First\n\n{old_para}\n\n# Second\n\nNotes.\n"
    write(doc, before, 4_000_000_000)
    thread = open_file_thread(file_subject(doc, 3, 3, old_para, "paragraph"))
    edited = before.replace("staging", "production")
    write(doc, edited, 5_000_000_000)
    observe(doc)
    assert (anchor_of(doc, thread.id).start_line, anchor_of(doc, thread.id).state) == (3, "edited")
    write(doc, edited + "\n" + old_para + "\n", 6_000_000_000)
    observe(doc)
    assert (anchor_of(doc, thread.id).start_line, anchor_of(doc, thread.id).state) == (3, "edited")


@pytest.mark.parametrize(
    ("before", "after"),
    [
        ("# Work\n\n1. Follow up\n2. Ship\n", "# Work\n\n1. Follow up\n2. Follow up\n3. Ship\n"),
        ("# Work\n\n1. Follow up\n", "# Work\n\n1. Follow up\n2. Follow up\n"),
    ],
    ids=["middle-of-list", "end-of-file"],
)
def test_ambiguous_inserted_twin_keeps_thread_outdated_instead_of_taking_diff_tie(doc, before, after):
    write(doc, before, 4_000_000_000)
    digest = "sha256:" + hashlib.sha256(doc.read_bytes()).hexdigest()
    thread = open_file_thread(file_subject(doc, 3, 3, "1. Follow up", "list_item", contentHash=digest))
    observe(doc)
    write(doc, after, 5_000_000_000)
    observe(doc)
    assert anchor_of(doc, thread.id).state == "drifted"


def test_unambiguous_twin_inserted_in_another_section_keeps_original_placed(doc):
    before = "# First\n\n1. Audit\n2. Follow up\n\n# Second\n\n1. Scope\n"
    write(doc, before, 4_000_000_000)
    digest = "sha256:" + hashlib.sha256(doc.read_bytes()).hexdigest()
    thread = open_file_thread(file_subject(doc, 4, 4, "2. Follow up", "list_item", contentHash=digest))
    observe(doc)
    write(doc, before + "2. Follow up\n", 5_000_000_000)
    observe(doc)
    anchor = anchor_of(doc, thread.id)
    assert (anchor.start_line, anchor.state) == (4, "placed")


def test_plan_chapter_comments_follow_phase_four_after_an_earlier_edit(doc):
    text = "\n".join(["## Approach", "Same agent. " * 400, "## Migration",
                      "### Phase 4", "Transfer without a rename.", "## Release"])
    write(doc, text, 6_000_000_000)
    section = open_file_thread(file_subject(doc, 4, 5, "### Phase 4\nTransfer without a rename.", "block"))
    selection = open_file_thread(file_subject(doc, 5, 5, "Transfer without a rename.", "block", quote="without a rename"))
    assert not observe(doc).changed
    write(doc, text.replace("## Migration", "A new paragraph.\n\n## Migration"), 7_000_000_000)
    assert observe(doc).changed
    for target, start in [(section, 6), (selection, 7)]:
        location = anchor_of(doc, target.id)
        assert (location.start_line, location.end_line, location.state) == (start, 7, "placed")


def test_a_ticked_box_leaves_the_comments_on_its_item_where_they_are(doc, store):
    items = "# Next\n\n- [ ] one\n- [ ] do\n- [ ] one\n"
    write(doc, items, 1_000_000_000)
    threads = [open_file_thread(file_subject(doc, line, line, items.split("\n")[line - 1], "list_item")) for line in (3, 4, 5)]
    observe(doc)
    write(doc, items.replace("- [ ] do\n- [ ] one", "- [x] do\n- [x] one"), 2_000_000_000)
    observe(doc)
    places = [anchor_of(doc, thread.id) for thread in threads]
    assert [(place.start_line, place.end_line) for place in places] == [(3, 3), (4, 4), (5, 5)]
    assert [place.state for place in places] == ["placed", "placed", "placed"]


def test_file_subject_accepts_and_validates_optional_revision(store):
    valid = file_subject(
        Path("/repo/app.py"), 2, 2, "return True", "code",
        revision={"commit": "a1b2c3d4e5f60718293a", "branch": "feat/topic"},
    )
    opened = open_file_thread(valid)
    assert opened.subject["revision"] == {"commit": "a1b2c3d4e5f60718293a", "branch": "feat/topic"}
    for bad in (
        "a1b2c3d",
        {"commit": "not-hex"},
        {"commit": "abc1234", "branch": "bad branch"},
        {"commit": "abc1234", "extra": "nope"},
    ):
        with pytest.raises(RuntimeError):
            open_file_thread(file_subject(Path("/repo/app.py"), 2, 2, "return True", "code", revision=bad))


def test_revision_comment_on_unmerged_worktree_branch_stays_placed_and_routes_at_send_time(store, monkeypatch):
    import subprocess
    from lens.domains.comments.delivery import comment_entry_address_impl
    from lens.schemas import CommentEntryAddressArgs

    monkeypatch.setattr("lens.domains.comments.file_threads.emit_change", _record(store))
    monkeypatch.setattr("lens.domains.projects.folders.emit_change", lambda *_args: None)

    main_repo = store["tmp"] / "main-repo"
    wt_repo = store["tmp"] / "linked-wt"
    main_repo.mkdir()
    git_env = {
        **os.environ,
        "GIT_AUTHOR_NAME": "Builder",
        "GIT_AUTHOR_EMAIL": "builder@example.test",
        "GIT_COMMITTER_NAME": "Builder",
        "GIT_COMMITTER_EMAIL": "builder@example.test",
    }

    def git(cwd: Path, *args: str) -> str:
        res = subprocess.run(["git", "-C", str(cwd), *args], env=git_env, capture_output=True, text=True, check=True)
        return res.stdout.strip()

    git(main_repo, "init", "-b", "main")
    existing = main_repo / "app.py"
    existing.write_text("def run():\n    return 1\n", encoding="utf-8")
    git(main_repo, "add", "app.py")
    git(main_repo, "commit", "-m", "Initial commit")

    # Branch changed in a second worktree while main checkout stays on main.
    git(main_repo, "worktree", "add", "-b", "feat/worktree-change", str(wt_repo))
    (wt_repo / "app.py").write_text("def run():\n    value = 2\n    return value\n", encoding="utf-8")
    (wt_repo / "added.py").write_text("NEW_FLAG = True\n", encoding="utf-8")
    git(wt_repo, "add", "app.py", "added.py")
    git(wt_repo, "commit", "-m", "Add value and new file")
    head_oid = git(wt_repo, "rev-parse", "HEAD")
    short_oid = head_oid[:9]

    owner = project("MainRepo")
    link_folder(owner.id, main_repo)
    link(owner.id, "a_builder")

    # Both threads belong to the main checkout path (never the worktree path).
    on_new_line = open_file_thread(
        file_subject(
            existing, 2, 2, "    value = 2", "code",
            quote="value = 2",
            revision={"commit": head_oid, "branch": "feat/worktree-change"},
        ),
        [identity(owner.id, "a_builder")],
    )
    on_new_file = open_file_thread(
        file_subject(
            main_repo / "added.py", 1, 1, "NEW_FLAG = True", "code",
            quote="NEW_FLAG = True",
            revision={"commit": head_oid, "branch": "feat/worktree-change"},
        ),
        [identity(owner.id, "a_builder")],
    )
    assert on_new_line.project_id == owner.id
    assert on_new_line.subject_key == str(existing)
    assert on_new_file.project_id == owner.id
    assert on_new_file.subject_key == str(main_repo / "added.py")

    # Observing the main checkout (still on main, lacking the new line and new file) must never drift either thread.
    observe(existing)
    observe(main_repo / "added.py")
    assert (anchor_of(existing, on_new_line.id).start_line, anchor_of(existing, on_new_line.id).state) == (2, "placed")
    assert (anchor_of(main_repo / "added.py", on_new_file.id).start_line, anchor_of(main_repo / "added.py", on_new_file.id).state) == (1, "placed")

    # At send time while the worktree exists, the agent message points at the worktree path + branch + commit + line.
    for thread, expected_wt_path, expected_line in (
        (on_new_line, wt_repo / "app.py", "2"),
        (on_new_file, wt_repo / "added.py", "1"),
    ):
        entry = append(thread.id, "Please review this line.", kind="note")
        (recipient,) = thread_recipients(thread.id)
        addressed = run(comment_entry_address_impl(CommentEntryAddressArgs(
            entry_id=entry.id,
            recipients=[{"recipient": recipient.recipient.model_dump(), "label": "builder"}],
        ), _FakeHandle()))
        payload = json.loads(addressed.recipients[0].message)["payload"]
        assert payload["at"] == f"{expected_wt_path}:{expected_line} (feat/worktree-change @ {short_oid})"

    # After the worktree is deleted, the threads stay on the main repo and messages fall back to commit + branch + quote.
    git(main_repo, "worktree", "remove", "--force", str(wt_repo))
    assert (anchor_of(existing, on_new_line.id).start_line, anchor_of(existing, on_new_line.id).state) == (2, "placed")
    assert (anchor_of(main_repo / "added.py", on_new_file.id).start_line, anchor_of(main_repo / "added.py", on_new_file.id).state) == (1, "placed")

    follow_up = append(on_new_file.id, "Still needs a test.", kind="note")
    (recipient,) = thread_recipients(on_new_file.id)
    addressed_after = run(comment_entry_address_impl(CommentEntryAddressArgs(
        entry_id=follow_up.id,
        recipients=[{"recipient": recipient.recipient.model_dump(), "label": "builder"}],
    ), _FakeHandle()))
    payload_after = json.loads(addressed_after.recipients[0].message)["payload"]
    assert payload_after["at"] == f'{main_repo / "added.py"}:1 (feat/worktree-change @ {short_oid}) — "NEW_FLAG = True"'

    # Public comments.threads_list supports reading one thread by id or TH-ref with its entries.
    from lens.domains.comments.threads import comment_threads_list_impl
    from lens.schemas import CommentThreadsListArgs

    by_id = run(comment_threads_list_impl(CommentThreadsListArgs(thread_id=on_new_file.id, entry_limit=10), _FakeHandle()))
    assert [p.thread.id for p in by_id.threads] == [on_new_file.id]
    assert len(by_id.threads[0].entries) == 2
    by_ref = run(comment_threads_list_impl(CommentThreadsListArgs(thread_id=on_new_line.ref, entry_limit=10), _FakeHandle()))
    assert [p.thread.id for p in by_ref.threads] == [on_new_line.id]
