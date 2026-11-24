"""A document in a project's own Nerve Center folder belongs to that project
(C39), and a saved legacy thread with no project can be sent: its first
recipient is checked against the file's owner inside the adoption
transaction, so a foreign project is refused before anything is written."""
from __future__ import annotations

import sqlite3
from pathlib import Path
from typing import Any

import pytest

from lens.domains.comments.tests.test_comment_admission import (  # noqa: F401 - fixture
    _FakeHandle,
    append,
    db_rows,
    identity,
    link,
    project,
    run,
    store,
)
from lens.domains.comments.tests.test_file_threads import (
    PARAGRAPH,
    add_recipient,
    admit_to,
    file_subject,
    observe,
    open_file_thread,
    project_of,
    write,
)

DOC = "# Survey\n\nThe first paragraph explains why we ship.\n"


def nerve_center_doc(home: Path, project_id: str, name: str = "survey.md") -> Path:
    path = home / "projects" / project_id / "plans" / name
    path.parent.mkdir(parents=True, exist_ok=True)
    write(path, DOC, 1_000_000_000)
    return path


def legacy_thread(db: Path, path: Path) -> Any:
    """A thread saved before the rule: no project, one saved note (like TH-9)."""
    thread = open_file_thread(file_subject(path, 3, 3, PARAGRAPH, "paragraph"))
    conn = sqlite3.connect(db)
    try:
        with conn:
            conn.execute("UPDATE comment_threads SET project_id = NULL WHERE id = ?", (thread.id,))
    finally:
        conn.close()
    entry = append(thread.id, "Is this gate right?", kind="note")
    return thread, entry


def test_a_document_in_a_projects_nerve_center_folder_belongs_to_that_project(store):
    memory = project("Memory")
    active = project("Active")
    path = nerve_center_doc(store["home"], memory.id)
    assert observe(path).project_id == memory.id
    # No project named, or another (the window's active one): the folder decides.
    assert open_file_thread(file_subject(path, 3, 3, PARAGRAPH, "paragraph")).project_id == memory.id
    named = open_file_thread(file_subject(path, 3, 3, PARAGRAPH, "paragraph", projectId=active.id))
    assert named.project_id == memory.id


def test_only_an_existing_projects_own_folder_names_a_project(store):
    project("Memory")
    unknown = nerve_center_doc(store["home"], "0123456789abcdef0123456789abcdef")
    assert observe(unknown).project_id is None
    loose = store["home"] / "projects" / "notes.md"
    write(loose, DOC, 1_000_000_000)
    assert observe(loose).project_id is None
    # A name that only starts like the projects folder is not inside it.
    beside = store["home"] / "projects-old" / "x" / "notes.md"
    beside.parent.mkdir(parents=True)
    write(beside, DOC, 1_000_000_000)
    assert observe(beside).project_id is None


def test_a_saved_legacy_entry_is_sent_once_to_an_exact_recipient_of_the_files_project(store):
    memory = project("Memory")
    link(memory.id, "a_trisha")
    path = nerve_center_doc(store["home"], memory.id)
    thread, entry = legacy_thread(store["db"], path)
    assert project_of(path, thread.id) is None
    recipient = add_recipient(thread.id, identity(memory.id, "a_trisha"))
    assert project_of(path, thread.id) == memory.id
    first = admit_to(entry.id, recipient.id)
    assert len(first.recipients) == 1 and first.replayed is False
    # Asking again replays the same admission: the entry is sent once.
    again = admit_to(entry.id, recipient.id)
    assert again.replayed is True
    assert [row.snapshot_id for row in again.recipients] == [row.snapshot_id for row in first.recipients]
    # No new comment was needed.
    assert len(db_rows(store["db"], "comment_entries")) == 1


def test_a_legacy_entrys_first_recipient_from_another_project_is_refused_before_any_write(store):
    memory = project("Memory")
    other = project("Other")
    link(memory.id, "a_trisha")
    link(other.id, "a_other")
    path = nerve_center_doc(store["home"], memory.id)
    thread, entry = legacy_thread(store["db"], path)
    before = db_rows(store["db"], "comment_thread_recipients")
    with pytest.raises(RuntimeError, match="belongs to another project"):
        add_recipient(thread.id, identity(other.id, "a_other"))
    assert db_rows(store["db"], "comment_thread_recipients") == before
    assert project_of(path, thread.id) is None
    assert db_rows(store["db"], "comment_entry_recipients") == []
    # The file's own project is still accepted afterwards.
    recipient = add_recipient(thread.id, identity(memory.id, "a_trisha"))
    assert project_of(path, thread.id) == memory.id
    assert len(admit_to(entry.id, recipient.id).recipients) == 1
