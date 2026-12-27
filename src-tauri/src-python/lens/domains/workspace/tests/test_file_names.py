"""New files and new names typed in the Files list."""

from __future__ import annotations

import asyncio
import errno
import os
import sqlite3
from pathlib import Path

import pytest

from lens.domains.workspace import file_edit, file_names
from lens.domains.workspace.service import WorkspaceService
from lens.runtime.command import dispatch
from lens.domains.comments import review
from lens.domains.comments.tests.test_comment_admission import store  # noqa: F401
from lens.schemas.reviews import ReviewOpenArgs
from lens.stores import scaffold_cache


@pytest.fixture(autouse=True)
def links(monkeypatch: pytest.MonkeyPatch, tmp_path: Path):
    """The linked folders of a store nobody uses: (path, trust)."""
    rows: list[tuple[str, str]] = []
    monkeypatch.setattr(file_edit, "workspace_folder_links", lambda project_id=None: rows)
    monkeypatch.setattr("lens.domains.projects._helpers.LENS_DATA_HOME", tmp_path / "data")
    return rows


def test_a_new_file_is_empty_and_never_replaces_one(tmp_path: Path):
    made = file_names.create_workspace_file(str(tmp_path), "notes.md")
    assert (made.status, made.path) == ("created", str(tmp_path / "notes.md"))
    (tmp_path / "notes.md").write_text("kept")
    again = file_names.create_workspace_file(str(tmp_path), "notes.md")
    assert again.status == "exists"
    (tmp_path / "loose.md").symlink_to(tmp_path / "nowhere.md")
    assert file_names.create_workspace_file(str(tmp_path), "loose.md").status == "exists"
    assert (tmp_path / "notes.md").read_text() == "kept"
    assert not (tmp_path / "nowhere.md").exists()


@pytest.mark.parametrize("name", ["", "  ", ".", "..", "a/b.md", "a\\b.md", "a\nb.md", "x" * 256])
def test_names_that_are_not_one_file_name_are_refused(tmp_path: Path, name: str):
    (tmp_path / "old.md").write_text("kept")
    assert file_names.create_workspace_file(str(tmp_path), name).status == "refused"
    assert file_names.rename_workspace_file(str(tmp_path / "old.md"), name).status == "refused"
    assert sorted(os.listdir(tmp_path)) == ["old.md"]


def test_a_rename_keeps_the_bytes_and_never_replaces_a_file(tmp_path: Path):
    old, taken = tmp_path / "old.md", tmp_path / "taken.md"
    old.write_bytes(b"text\r\n")
    taken.write_text("other")
    assert file_names.rename_workspace_file(str(old), "taken.md").status == "exists"
    assert (old.read_bytes(), taken.read_text()) == (b"text\r\n", "other")
    done = file_names.rename_workspace_file(str(old), "new.md")
    assert (done.status, done.path) == ("renamed", str(tmp_path / "new.md"))
    assert (tmp_path / "new.md").read_bytes() == b"text\r\n"
    assert (tmp_path / "new.md").stat().st_nlink == 1
    assert not old.exists()


def test_a_disk_without_hard_links_still_renames(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    def no_links(*_args, **_kwargs):
        raise OSError(errno.EPERM, "no hard links here")

    monkeypatch.setattr(file_names.os, "link", no_links)
    (tmp_path / "old.md").write_text("text")
    assert file_names.rename_workspace_file(str(tmp_path / "old.md"), "new.md").status == "renamed"
    assert (tmp_path / "new.md").read_text() == "text"


def test_only_ordinary_files_are_renamed(tmp_path: Path):
    (tmp_path / "folder").mkdir()
    (tmp_path / "real.md").write_text("text")
    (tmp_path / "link.md").symlink_to(tmp_path / "real.md")
    for name in ("folder", "link.md", "missing.md"):
        assert file_names.rename_workspace_file(str(tmp_path / name), "new.md").status == "refused"
    assert not (tmp_path / "new.md").exists()


def test_a_read_only_folder_and_project_pages_keep_their_names(tmp_path: Path, links):
    locked = tmp_path / "locked"
    locked.mkdir()
    (locked / "a.md").write_text("text")
    links.append((str(locked), "read-only"))
    pages = tmp_path / "data" / "projects" / "p1" / "plans"
    pages.mkdir(parents=True)
    (pages / "plan.md").write_text("text")
    for folder, name in ((locked, "a.md"), (pages, "plan.md")):
        assert file_names.create_workspace_file(str(folder), "new.md").status == "refused"
        assert file_names.rename_workspace_file(str(folder / name), "new.md").status == "refused"
        assert os.listdir(folder) == [name]


def test_both_doors_answer_over_the_bridge(tmp_path: Path):
    WorkspaceService()
    made = asyncio.run(dispatch("workspace.create_workspace_file", {"folder": str(tmp_path), "name": "a.md"}, object()))
    moved = asyncio.run(dispatch("workspace.rename_workspace_file", {"path": made.path, "name": "b.md"}, object()))
    assert (made.status, moved.status, os.listdir(tmp_path)) == ("created", "renamed", ["b.md"])


def test_records_are_counted_without_starting_any(store):
    from lens.domains.comments.tests.test_file_reviews import note

    doc = store["tmp"] / "page.html"
    doc.write_text("<p>Old</p>")
    empty = file_names.read_file_records(str(doc))
    assert (empty.comments, empty.earlier_versions) == (0, False)
    with sqlite3.connect(scaffold_cache.UI_CACHE_DB_PATH) as conn:
        assert not conn.execute("SELECT name FROM sqlite_master WHERE name = 'review_documents'").fetchall()
    note(doc)
    note(doc, body="Another")
    kept = file_names.read_file_records(str(doc))
    assert (kept.comments, kept.earlier_versions) == (2, False)
    doc.write_text("<p>New</p>")
    review.open_review(ReviewOpenArgs(path=str(doc)))
    assert file_names.read_file_records(str(doc)).earlier_versions


@pytest.mark.parametrize("name", ["CON", "nul", "aux.txt", "Com1.md", "lpt9.tar.gz", "PRN .txt"])
def test_windows_device_names_are_refused_there_and_only_there(name: str, monkeypatch: pytest.MonkeyPatch):
    assert file_names._name_reason(name) is None
    with monkeypatch.context() as windows:
        windows.setattr(file_names.os, "name", "nt")
        assert file_names._name_reason(name)
        assert file_names._name_reason("console.md") is None
        assert file_names._name_reason("com10.md") is None


def test_a_link_out_of_a_project_home_does_not_open_it_to_new_names(tmp_path: Path):
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "a.md").write_text("text")
    home = tmp_path / "data" / "projects" / "p1"
    home.mkdir(parents=True)
    (home / "way-out").symlink_to(outside, target_is_directory=True)
    through = home / "way-out"
    assert file_names.create_workspace_file(str(through), "new.md").status == "refused"
    assert file_names.rename_workspace_file(str(through / "a.md"), "new.md").status == "refused"
    assert os.listdir(outside) == ["a.md"]


def test_two_names_of_one_file_that_differ_in_case_are_both_kept(tmp_path: Path):
    (tmp_path / "notes.md").write_text("text")
    os.link(tmp_path / "notes.md", tmp_path / "Notes.md")
    assert file_names.rename_workspace_file(str(tmp_path / "notes.md"), "Notes.md").status == "exists"
    assert sorted(os.listdir(tmp_path)) == ["Notes.md", "notes.md"]


def test_a_disk_that_ignores_case_takes_a_new_spelling(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    old, new = tmp_path / "notes.md", tmp_path / "Notes.md"
    old.write_text("text")
    lexists, lstat = os.path.lexists, os.lstat
    monkeypatch.setattr(file_names.os.path, "lexists", lambda path: lexists(old if str(path) == str(new) else path))
    monkeypatch.setattr(file_names.os, "lstat", lambda path: lstat(old if str(path) == str(new) else path))
    assert file_names.rename_workspace_file(str(old), "Notes.md").status == "renamed"
    monkeypatch.undo()
    assert os.listdir(tmp_path) == ["Notes.md"]
