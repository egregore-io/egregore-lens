"""Tests for WorkspaceService: registration, file read, tree read."""

from __future__ import annotations

import asyncio
import os
from pathlib import Path

import pytest

from lens.domains.workspace.files import read_workspace_file
from lens.domains.workspace.service import WorkspaceService
from lens.domains.workspace.tree import workspace_tree_payload
from lens.runtime.command import _REGISTRY, dispatch
from lens.schemas import (
    ExportConversationArgs,
    OpenExternalEditorArgs,
    ReadWorkspaceFileArgs,
    ReadWorkspaceTreeArgs,
)


class _FakeHandle:
    """Minimal app_handle stub — no emit calls in these commands."""


# ---------------------------------------------------------------------------
# Registration
# ---------------------------------------------------------------------------


@pytest.fixture(scope="module")
def svc(monkeypatch_module):
    return WorkspaceService()


@pytest.fixture(scope="module")
def monkeypatch_module(request):
    """Module-scoped monkeypatch (pytest's built-in is function-scoped)."""
    from _pytest.monkeypatch import MonkeyPatch

    mp = MonkeyPatch()
    yield mp
    mp.undo()


def test_workspace_commands_registered():
    # Construct a second instance — setdefault means registry is not overwritten.
    WorkspaceService()
    expected = {
        "workspace.export_conversation",
        "workspace.read_workspace_file",
        "workspace.read_image_thumbnail",
        "workspace.read_workspace_tree",
        "workspace.open_external_editor",
        "workspace.begin_file_edit",
        "workspace.create_workspace_file",
        "workspace.rename_workspace_file",
        "workspace.read_file_records",
        "workspace.save_file_edit",
        "workspace.begin_binary_file_edit",
        "workspace.read_binary_file_chunk",
        "workspace.stage_binary_edit_chunk",
        "workspace.save_binary_file_edit",
        "workspace.save_binary_file_copy",
        "workspace.begin_staged_binary_file_edit",
        "workspace.save_staged_binary_file_edit",
        "workspace.discard_binary_file_edit",
    }
    registered = {k for k in _REGISTRY if k.startswith("workspace.")}
    assert expected == registered


# ---------------------------------------------------------------------------
# File read
# ---------------------------------------------------------------------------


def test_read_workspace_file_real(tmp_path, monkeypatch):
    text_file = tmp_path / "hello.txt"
    text_file.write_text("hello world\n", encoding="utf-8")

    svc = WorkspaceService()
    body = ReadWorkspaceFileArgs(path=str(text_file))

    loop = asyncio.new_event_loop()
    try:
        result = loop.run_until_complete(svc.read_workspace_file(body, _FakeHandle()))
    finally:
        loop.close()

    assert result.path == str(text_file)
    assert result.contents == "hello world\n"
    # lines = newline_count + (1 if contents else 0): "hello world\n" → 1+1 = 2
    assert result.lines == 2
    assert not result.truncated
    assert not result.binary
    assert result.size_bytes == 12


def test_hover_read_rejects_a_retargeted_link_before_reading_any_bytes(tmp_path, monkeypatch):
    shown = tmp_path / "notes.md"
    shown.write_text("notes", encoding="utf-8")
    protected = tmp_path / "private.key"
    protected.write_text("keep private", encoding="utf-8")
    link = tmp_path / "linked.md"
    link.symlink_to(shown)
    approved = read_workspace_file(str(link), max_bytes=0).path
    link.unlink()
    link.symlink_to(protected)
    monkeypatch.setattr(os, "open", lambda *args, **kwargs: pytest.fail("opened retargeted file"))
    with pytest.raises(ValueError, match="changed"):
        read_workspace_file(str(link), max_bytes=8192, expected_path=approved)


def test_workspace_thumbnail_scales_real_png_before_transport(tmp_path):
    import base64
    import io
    from PIL import Image

    target = tmp_path / "external.png"
    Image.frombytes("RGB", (1024, 768), os.urandom(1024 * 768 * 3)).save(target)
    assert target.stat().st_size > 1_500_000
    WorkspaceService()
    reply = asyncio.run(dispatch("workspace.read_image_thumbnail", {"path": str(target), "expected_path": str(target)}, _FakeHandle()))
    data = reply.data_url
    assert len(data) < 500_000
    kind, encoded = data.split(",", 1)
    assert kind == "data:image/png;base64"
    with Image.open(io.BytesIO(base64.b64decode(encoded))) as thumb:
        assert 0 < thumb.width <= 256 and 0 < thumb.height <= 256
        assert thumb.width * 3 == thumb.height * 4


def test_metadata_only_workspace_file_never_opens_the_file(tmp_path, monkeypatch):
    target = tmp_path / ".env"
    target.write_text("secret", encoding="utf-8")
    monkeypatch.setattr(os, "open", lambda *args, **kwargs: pytest.fail("unexpected content read"))
    result = read_workspace_file(str(target), max_bytes=0)
    assert result.path == str(target)
    assert result.size_bytes == 6
    assert result.contents == ""
    assert result.truncated


def test_metadata_request_cannot_admit_a_workspace_edit(tmp_path, monkeypatch):
    target = tmp_path / "document.md"
    target.write_text("document", encoding="utf-8")
    monkeypatch.setattr(
        "lens.domains.workspace.service.file_edit.record_visit_read",
        lambda *args, **kwargs: pytest.fail("metadata cannot admit an edit"),
    )
    args = ReadWorkspaceFileArgs(path=str(target), max_bytes=0, visit_id="test")
    asyncio.run(WorkspaceService().read_workspace_file(args, _FakeHandle()))


def test_read_preview_stamp_tracks_same_size_atomic_replacement(tmp_path, monkeypatch):
    target = tmp_path / "document.txt"
    target.write_text("old", encoding="utf-8")
    before = read_workspace_file(str(target))
    assert before.file_stamp
    assert read_workspace_file(str(target), max_bytes=0).file_stamp == before.file_stamp
    replacement = tmp_path / "replacement.txt"
    replacement.write_text("new", encoding="utf-8")
    os.utime(replacement, ns=(target.stat().st_atime_ns, target.stat().st_mtime_ns))
    replacement.replace(target)
    assert read_workspace_file(str(target), max_bytes=0).file_stamp != before.file_stamp

    monkeypatch.setattr(
        "lens.domains.workspace.service.file_edit.record_visit_read",
        lambda *args, **kwargs: pytest.fail("an exact-path presentation refresh cannot admit an edit"),
    )
    args = ReadWorkspaceFileArgs(path=str(target), expected_path=str(target), visit_id="test")
    refreshed = asyncio.run(WorkspaceService().read_workspace_file(args, _FakeHandle()))
    assert refreshed.contents == "new"
    assert refreshed.file_stamp == read_workspace_file(str(target), max_bytes=0).file_stamp
    assert refreshed.content_hash and refreshed.content_hash != before.content_hash


def _open_files_report_another_ctime(monkeypatch, *, changes=False):
    """As on Windows, where a path and its open file do not give the same last field."""
    from types import SimpleNamespace

    from lens.domains.workspace import files

    real, asked = files.os.fstat, []

    def fstat(fd):
        asked.append(fd)
        found = real(fd)
        fields = {name: getattr(found, name) for name in ("st_mode", "st_dev", "st_ino", "st_size", "st_mtime_ns")}
        return SimpleNamespace(**fields, st_ctime_ns=len(asked) if changes else 7)

    monkeypatch.setattr(files.os, "fstat", fstat)


def test_a_read_keeps_its_stamp_where_path_and_open_file_report_different_fields(tmp_path, monkeypatch):
    target = tmp_path / "garden.txt"
    target.write_text("old", encoding="utf-8")
    _open_files_report_another_ctime(monkeypatch)
    before = read_workspace_file(str(target))
    assert before.file_stamp and before.content_hash
    assert read_workspace_file(str(target), max_bytes=0).file_stamp == before.file_stamp
    target.write_text("newer", encoding="utf-8")
    after = read_workspace_file(str(target))
    assert after.contents == "newer" and after.file_stamp and after.file_stamp != before.file_stamp


def test_a_file_that_changes_while_it_is_read_has_no_stamp(tmp_path, monkeypatch):
    target = tmp_path / "garden.txt"
    target.write_text("old", encoding="utf-8")
    _open_files_report_another_ctime(monkeypatch, changes=True)
    read = read_workspace_file(str(target))
    assert read.contents == "old" and read.file_stamp is None and read.content_hash is None


@pytest.mark.parametrize("limit", [0, 8192])
def test_file_reader_rejects_nonregular_files_without_opening_them(tmp_path, monkeypatch, limit):
    fifo = tmp_path / "named-pipe"
    os.mkfifo(fifo)
    monkeypatch.setattr(os, "open", lambda *args, **kwargs: pytest.fail("opened a pipe"))
    with pytest.raises(ValueError, match="not a regular file"):
        read_workspace_file(str(fifo), max_bytes=limit)


def test_read_workspace_file_not_found(tmp_path, monkeypatch):
    svc = WorkspaceService()
    body = ReadWorkspaceFileArgs(path=str(tmp_path / "nonexistent.txt"))

    loop = asyncio.new_event_loop()
    try:
        # The Files pane shows this message as it is.
        with pytest.raises(FileNotFoundError, match="^No file at .*nonexistent.txt$"):
            loop.run_until_complete(svc.read_workspace_file(body, _FakeHandle()))
    finally:
        loop.close()


def test_read_workspace_file_on_a_folder_says_so(tmp_path):
    svc = WorkspaceService()
    body = ReadWorkspaceFileArgs(path=str(tmp_path))

    loop = asyncio.new_event_loop()
    try:
        with pytest.raises(IsADirectoryError, match="is a folder, not a file$"):
            loop.run_until_complete(svc.read_workspace_file(body, _FakeHandle()))
    finally:
        loop.close()


def test_open_external_editor_can_force_os_default_application(tmp_path, monkeypatch):
    target = tmp_path / "report.md"
    target.write_text("# Report\n", encoding="utf-8")
    launched = []

    monkeypatch.setattr(
        "lens.domains.workspace.service.default_application_command",
        lambda resolved: ["default-open", str(resolved)],
    )
    monkeypatch.setattr(
        "lens.domains.workspace.service.external_editor_command",
        lambda *_args: pytest.fail("editor override must not be consulted"),
    )
    monkeypatch.setattr(
        "lens.domains.workspace.service.launch_external_editor",
        lambda resolved, command: launched.append((resolved, command)),
    )

    body = OpenExternalEditorArgs(
        path=str(target),
        use_default_application=True,
    )
    result = asyncio.run(
        WorkspaceService().open_external_editor(body, _FakeHandle())
    )

    assert result.ok is True
    assert result.target == str(target)
    assert result.command == ["default-open", str(target)]
    assert launched == [(target, ["default-open", str(target)])]


# ---------------------------------------------------------------------------
# Tree read
# ---------------------------------------------------------------------------


def _child_names(node) -> set[str]:
    return {child.name for child in (node.children or [])}


def test_workspace_tree_roots_at_selected_path(tmp_path):
    repo = tmp_path / "repo"
    repo.mkdir()
    (repo / "src").mkdir()
    (repo / "src" / "app.ts").write_text("console.log('ok')\n", encoding="utf-8")
    other = tmp_path / "other"
    other.mkdir()
    (other / "hidden.txt").write_text("nope", encoding="utf-8")

    result = workspace_tree_payload(str(repo), default_cwd=str(tmp_path))

    assert result.path == str(repo)
    assert result.root.path == str(repo)
    assert result.root.is_dir
    assert _child_names(result.root) == {"src"}


def test_workspace_tree_skips_heavy_directories(tmp_path):
    repo = tmp_path / "repo"
    repo.mkdir()
    (repo / "node_modules").mkdir()
    (repo / "node_modules" / "package").mkdir()
    (repo / "package.json").write_text("{}\n", encoding="utf-8")

    result = workspace_tree_payload(str(repo), default_cwd=str(tmp_path))

    assert "package.json" in _child_names(result.root)
    assert "node_modules" not in _child_names(result.root)
    assert result.root.hidden_child_count == 1
    assert result.root.skipped_child_reason == "hidden_name"


def test_read_workspace_tree_command(tmp_path, monkeypatch):
    (tmp_path / "file.py").write_text("x = 1\n", encoding="utf-8")

    svc = WorkspaceService()
    body = ReadWorkspaceTreeArgs(path=str(tmp_path))

    loop = asyncio.new_event_loop()
    try:
        result = loop.run_until_complete(svc.read_workspace_tree(body, _FakeHandle()))
    finally:
        loop.close()

    assert result.path == str(tmp_path)
    assert result.root.is_dir
    assert "file.py" in _child_names(result.root)
