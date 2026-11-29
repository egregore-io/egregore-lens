"""Where the host admits a file for a workspace edit.

Files has no path authority of its own (its path bar opens any absolute
path). The host admits a file when (1) the Files pane read that exact
selected path in this visit, and (2) its target is not restricted by Lens's
internal project-home rules or a read-only covering C44 project link (T-578:
any ordinary file the user opens outside linked folders is editable by the
user, while agent access rules stay unchanged). The selected path stays
distinct from the resolved preview, so a link is still declined.
"""

from __future__ import annotations

import asyncio
import os
from pathlib import Path
from typing import Any

import pytest

from lens.domains.workspace import file_edit
from lens.domains.workspace.service import WorkspaceService
from lens.runtime.command import dispatch


class _FakeHandle:
    pass


def _run(coro: Any) -> Any:
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


@pytest.fixture(autouse=True)
def store(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    """A private UI-cache DB and data home: the real project store, nothing of Owner's."""
    import lens.appspace as appspace_mod
    import lens.domains.projects._helpers as helpers_mod
    import lens.stores.scaffold_cache as sc_mod

    monkeypatch.setattr(sc_mod, "UI_CACHE_DB_PATH", tmp_path / "ui-cache.sqlite3")
    monkeypatch.setattr(appspace_mod, "LENS_DATA_HOME", tmp_path / "data")
    monkeypatch.setattr(appspace_mod, "CACHE_ROOT", tmp_path / "data" / "cache")
    monkeypatch.setattr(helpers_mod, "LENS_DATA_HOME", tmp_path / "data")
    monkeypatch.setattr("lens.domains.projects.crud.emit_change", lambda *a, **k: None)
    monkeypatch.setattr("lens.domains.projects.folders.emit_change", lambda *a, **k: None)
    WorkspaceService()
    file_edit.reset_for_tests()
    yield
    file_edit.reset_for_tests()


def _link(folder: Path, *, trust: str | None = None) -> str:
    from lens.domains.projects.crud import create_project_impl
    from lens.domains.projects.folders import link_project_folder_impl
    from lens.schemas import CreateProjectArgs
    from lens.schemas.projects import LinkProjectFolderArgs

    project = _run(create_project_impl(CreateProjectArgs(name=f"P {folder.name}"), _FakeHandle()))
    _run(link_project_folder_impl(LinkProjectFolderArgs(project_id=project.id, path=str(folder)), _FakeHandle()))
    if trust is not None:
        from lens.stores.scaffold_cache import _connect_ui_cache_db

        with _connect_ui_cache_db() as conn:
            conn.execute(
                "UPDATE project_resources SET trust_level = ? WHERE project_id = ? AND path = ?",
                (trust, project.id, str(folder)),
            )
    return project.id


def _read(path: Path, visit: str) -> None:
    _run(dispatch("workspace.read_workspace_file", {"path": str(path), "visit_id": visit}, object()))


def _begin(path: Path, visit: str | None) -> dict:
    args: dict[str, Any] = {"path": str(path)}
    if visit is not None:
        args["visit_id"] = visit
    return _run(dispatch("workspace.begin_file_edit", args, object())).model_dump()


def test_a_file_in_a_linked_folder_opened_in_this_visit_is_admitted(tmp_path):
    folder = tmp_path / "linked"
    folder.mkdir()
    notes = folder / "notes.md"
    notes.write_bytes(b"text\n")
    _link(folder)
    _read(notes, "visit-a")
    opened = _begin(notes, "visit-a")
    assert opened["editable"] is True, opened["reason"]


def test_a_file_not_opened_in_files_this_visit_is_declined(tmp_path):
    folder = tmp_path / "linked"
    folder.mkdir()
    notes = folder / "notes.md"
    notes.write_bytes(b"text\n")
    _link(folder)

    assert "Open it in Files" in _begin(notes, None)["reason"]
    assert "Open it in Files" in _begin(notes, "never-read")["reason"]
    _read(notes, "visit-a")
    assert "Open it in Files" in _begin(notes, "visit-b")["reason"]


def test_a_file_outside_every_linked_folder_is_admitted_and_saves(tmp_path):
    linked = tmp_path / "linked"
    linked.mkdir()
    _link(linked)
    outside = tmp_path / "Downloads" / "notes.md"
    outside.parent.mkdir()
    outside.write_bytes(b"text\n")
    _read(outside, "visit-a")
    opened = _begin(outside, "visit-a")
    assert opened["editable"] is True, opened["reason"]
    assert opened["grant_id"] is not None
    assert opened["text"] == "text\n"

    receipt = _run(
        dispatch(
            "workspace.save_file_edit",
            {
                "grant_id": opened["grant_id"],
                "path": str(outside),
                "content": "edited outside project\n",
                "action_id": "save-outside-1",
                "confirmed": True,
                "visit_id": "visit-a",
            },
            object(),
        )
    )
    assert (receipt.status, receipt.written) == ("saved", True)
    assert outside.read_bytes() == b"edited outside project\n"
    assert os.listdir(outside.parent) == ["notes.md"]


def test_a_standalone_file_with_no_projects_linked_edits_and_saves(tmp_path):
    standalone = tmp_path / "scratch.txt"
    standalone.write_bytes(b"before\n")
    _read(standalone, "visit-standalone")
    opened = _begin(standalone, "visit-standalone")
    assert opened["editable"] is True, opened["reason"]
    receipt = _run(
        dispatch(
            "workspace.save_file_edit",
            {
                "grant_id": opened["grant_id"],
                "path": str(standalone),
                "content": "after\n",
                "action_id": "save-standalone-1",
                "confirmed": True,
                "visit_id": "visit-standalone",
            },
            object(),
        )
    )
    assert (receipt.status, receipt.written) == ("saved", True)
    assert standalone.read_bytes() == b"after\n"


def test_a_file_outside_linked_folders_still_requires_files_visit(tmp_path):
    outside = tmp_path / "unopened.md"
    outside.write_bytes(b"text\n")
    assert "Open it in Files" in _begin(outside, None)["reason"]
    assert "Open it in Files" in _begin(outside, "wrong-visit")["reason"]


def test_permission_denied_surfaces_clear_errors_at_begin_and_save(tmp_path, monkeypatch):
    import errno
    import stat

    outside = tmp_path / "outside"
    outside.mkdir()

    # 1. Read-only file declined cleanly at Begin with a clear permission message.
    readonly_file = outside / "readonly.md"
    readonly_file.write_bytes(b"locked\n")
    _read(readonly_file, "visit-ro")
    os.chmod(readonly_file, stat.S_IRUSR | stat.S_IRGRP | stat.S_IROTH)
    try:
        if os.geteuid() != 0:
            opened_ro = _begin(readonly_file, "visit-ro")
            assert opened_ro["editable"] is False
            assert "Permission denied" in opened_ro["reason"]
            assert "read-only" in opened_ro["reason"]
    finally:
        os.chmod(readonly_file, 0o644)

    # 2. Unwritable folder declined cleanly at Begin.
    locked_dir = outside / "locked-dir"
    locked_dir.mkdir()
    in_locked_dir = locked_dir / "notes.md"
    in_locked_dir.write_bytes(b"hello\n")
    _read(in_locked_dir, "visit-dir")
    os.chmod(locked_dir, 0o555)
    try:
        if os.geteuid() != 0:
            opened_dir = _begin(in_locked_dir, "visit-dir")
            assert opened_dir["editable"] is False
            assert "folder is not writable" in opened_dir["reason"]
    finally:
        os.chmod(locked_dir, 0o755)

    # 3. PermissionError during lstat / open at Begin returns a clean declined reason, never a raw traceback.
    lstat_target = outside / "lstat.md"
    lstat_target.write_bytes(b"hello\n")
    _read(lstat_target, "visit-lstat")
    with monkeypatch.context() as denied:
        real_lstat = file_edit.os.lstat
        denied.setattr(
            file_edit.os,
            "lstat",
            lambda p: (_ for _ in ()).throw(PermissionError(errno.EACCES, "Permission denied", str(p)))
            if str(p) == str(lstat_target)
            else real_lstat(p),
        )
        opened_lstat = _begin(lstat_target, "visit-lstat")
        assert opened_lstat["editable"] is False
        assert opened_lstat["reason"] == "Permission denied."

    # 4. EACCES / EPERM / EROFS during Save return clear messages, leave disk unchanged, and clean staging.
    for code, expected_fragment in (
        (errno.EACCES, "Permission denied"),
        (errno.EPERM, "Permission denied"),
        (errno.EROFS, "Read-only file system"),
    ):
        target = outside / f"save-{code}.md"
        target.write_bytes(b"original\n")
        _read(target, f"visit-{code}")
        opened = _begin(target, f"visit-{code}")
        assert opened["editable"] is True
        with monkeypatch.context() as denied:
            denied.setattr(
                file_edit.os,
                "replace",
                lambda _src, _dst, c=code: (_ for _ in ()).throw(OSError(c, os.strerror(c))),
            )
            receipt = _run(
                dispatch(
                    "workspace.save_file_edit",
                    {
                        "grant_id": opened["grant_id"],
                        "path": str(target),
                        "content": "updated\n",
                        "action_id": f"act-{code}",
                        "confirmed": True,
                        "visit_id": f"visit-{code}",
                    },
                    object(),
                )
            )
        assert (receipt.status, receipt.written) == ("failed", False)
        assert expected_fragment in receipt.message
        assert "unchanged" in receipt.message
        assert "Your text is still here." in receipt.message
        assert target.read_bytes() == b"original\n"
        assert not any(".lens-save-" in name for name in os.listdir(outside))

    # 5. File made read-only between Begin and Save is refused cleanly with disk unchanged.
    became_ro = outside / "became-ro.md"
    became_ro.write_bytes(b"original\n")
    _read(became_ro, "visit-became-ro")
    opened = _begin(became_ro, "visit-became-ro")
    assert opened["editable"] is True
    os.chmod(became_ro, 0o444)
    try:
        if os.geteuid() != 0:
            receipt = _run(
                dispatch(
                    "workspace.save_file_edit",
                    {
                        "grant_id": opened["grant_id"],
                        "path": str(became_ro),
                        "content": "updated\n",
                        "action_id": "act-became-ro",
                        "confirmed": True,
                        "visit_id": "visit-became-ro",
                    },
                    object(),
                )
            )
            assert (receipt.status, receipt.refusal, receipt.written) == ("refused", "read_only", False)
            assert "Permission denied" in receipt.message
            assert "read-only" in receipt.message
            assert "Your text is still here." in receipt.message
            assert became_ro.read_bytes() == b"original\n"
    finally:
        os.chmod(became_ro, 0o644)


def test_agent_access_boundaries_remain_unchanged(tmp_path):
    """Negative security control: removing the user-editor project-link gate
    never exposes workspace file editing to MCP/agents or loosens project-scoped
    automatic preview or agent scaffold boundaries."""
    from types import SimpleNamespace
    from lens.mcp.server import TOOL_SPECS
    from lens.runtime.egregore_adapter.scaffolds import Scaffolds

    # 1. MCP server exposes no workspace edit/write command to agents.
    commands = {spec.command for spec in TOOL_SPECS.values() if spec.command}
    assert "workspace.begin_file_edit" not in commands
    assert "workspace.save_file_edit" not in commands
    assert not any(cmd.startswith("workspace.") for cmd in commands)

    # 2. Automatic project-scoped preview still blocks files outside linked folders.
    linked = tmp_path / "linked"
    linked.mkdir()
    project = _link(linked)
    outside = tmp_path / "outside.md"
    outside.write_text("user private notes")
    preview = _run(
        dispatch(
            "workspace.read_workspace_file",
            {"path": str(outside), "max_bytes": 4096, "preview_project_id": project},
            object(),
        )
    )
    assert preview.automatic_preview is False
    assert preview.contents == ""

    # 3. Agent file_manager write path still requires its PACT session action seam.
    class _StubScaffold:
        type = "file_manager"

        def write(self, **_kwargs):
            raise AssertionError("agent write must not execute without PACT seam")

    lens = SimpleNamespace(
        _agent=SimpleNamespace(session=lambda: SimpleNamespace()),
        runtime={"scaffolds": [_StubScaffold()]},
    )
    with pytest.raises(RuntimeError, match="PACT action seam"):
        _run(
            Scaffolds(lens).invoke(
                "file_manager",
                "write",
                {"path": str(outside), "content": "agent overwrite"},
            )
        )
    assert outside.read_text() == "user private notes"


def test_a_read_only_linked_folder_is_declined(tmp_path):
    folder = tmp_path / "readonly"
    folder.mkdir()
    notes = folder / "notes.md"
    notes.write_bytes(b"text\n")
    _link(folder, trust="readonly")
    _read(notes, "visit-a")
    opened = _begin(notes, "visit-a")
    assert opened["editable"] is False
    assert "read-only" in opened["reason"]


def test_a_link_opened_in_files_is_declined_although_the_preview_resolved_it(tmp_path):
    folder = tmp_path / "linked"
    folder.mkdir()
    target = folder / "target.md"
    target.write_bytes(b"text\n")
    link = folder / "link.md"
    link.symlink_to(target)
    _link(folder)
    preview = _run(dispatch("workspace.read_workspace_file", {"path": str(link), "visit_id": "v"}, object()))
    assert preview.path == str(target.resolve())  # the preview reports the resolved target
    opened = _begin(link, "v")  # Files begins on the path the user selected
    assert opened["editable"] is False
    assert "link" in opened["reason"]


def test_a_save_from_another_visit_is_refused(tmp_path):
    folder = tmp_path / "linked"
    folder.mkdir()
    notes = folder / "notes.md"
    notes.write_bytes(b"text\n")
    _link(folder)
    _read(notes, "visit-a")
    opened = _begin(notes, "visit-a")
    receipt = _run(
        dispatch(
            "workspace.save_file_edit",
            {
                "grant_id": opened["grant_id"],
                "path": str(notes),
                "content": "draft\n",
                "action_id": "x",
                "confirmed": True,
                "visit_id": "visit-b",
            },
            object(),
        )
    )
    assert (receipt.status, receipt.refusal) == ("refused", "retired")
    assert notes.read_bytes() == b"text\n"
    assert os.listdir(folder) == ["notes.md"]


def test_begin_refuses_a_target_that_differs_from_what_files_showed(tmp_path):
    root = tmp_path / "linked"
    sub = root / "sub"
    (sub / "dir").mkdir(parents=True)
    (root / "alt").mkdir()
    (root / "a.md").write_text("root a")
    (sub / "a.md").write_text("sub a")
    (root / "dir").symlink_to(sub / "dir", target_is_directory=True)
    _link(root)
    selected = root / "dir" / ".." / "a.md"
    _read(selected, "v")  # Files showed sub/a.md
    (root / "dir").unlink()
    (root / "dir").symlink_to(root / "alt", target_is_directory=True)  # the same spelling now means root/a.md
    opened = _begin(selected, "v")
    assert opened["editable"] is False
    assert "showed" in opened["reason"]
    assert (root / "a.md").read_text() == "root a"


def test_an_unavailable_link_policy_refuses_a_linked_folder_save(tmp_path, monkeypatch):
    import sqlite3

    from lens.stores import scaffold_cache

    folder = tmp_path / "linked"
    folder.mkdir()
    notes = folder / "notes.md"
    notes.write_bytes(b"text\n")
    _link(folder)
    _read(notes, "visit-a")
    opened = _begin(notes, "visit-a")
    assert opened["editable"] is True

    def unavailable(*_args, **_kwargs):
        raise sqlite3.OperationalError("database is locked")

    monkeypatch.setattr(scaffold_cache, "_connect_ui_cache_db", unavailable)
    receipt = _run(
        dispatch(
            "workspace.save_file_edit",
            {
                "grant_id": opened["grant_id"],
                "path": str(notes),
                "content": "draft\n",
                "action_id": "x",
                "confirmed": True,
                "visit_id": "visit-a",
            },
            object(),
        )
    )
    assert (receipt.status, receipt.refusal) == ("refused", "policy_unavailable")
    assert notes.read_bytes() == b"text\n"

def test_automatic_peek_uses_only_this_projects_visible_files(tmp_path):
    folder = tmp_path / "repo"
    folder.mkdir()
    project = _link(folder)
    outside = tmp_path / "other"
    outside.mkdir()
    other_project = _link(outside)
    source = folder / "src/ui/design/tokens/palette.ts"
    source.parent.mkdir(parents=True)
    source.write_text("design token registry")
    private = folder / ".secrets/production.json"
    private.parent.mkdir()
    private.write_text("fixture")
    pgpass = folder / ".pgpass"
    pgpass.write_text("fixture")
    external = outside / "notes.txt"
    external.write_text("outside")
    towards_outside = folder / "linked.txt"
    towards_outside.symlink_to(external)
    towards_inside = outside / "incoming.txt"
    towards_inside.symlink_to(source)
    hidden_target = folder / "linked.json"
    hidden_target.symlink_to(private)
    def probe(path, project_id, limit):
        return _run(dispatch("workspace.read_workspace_file", {
            "path": str(path), "max_bytes": limit, "preview_project_id": project_id,
        }, object()))
    assert probe(source, project, 0).automatic_preview
    assert probe(source, project, 8192).contents == "design token registry"
    assert not probe(source, other_project, 0).automatic_preview
    (folder / source.name).write_text("fixture")
    dotted_path = f"{folder}/src/../{source.name}"
    for path in (pgpass, private, external, towards_outside, towards_inside, hidden_target, dotted_path):
        assert not probe(path, project, 0).automatic_preview
        assert probe(path, project, 8192).contents == ""
    # A scoped thumbnail cannot open these bytes even if its filename names a raster.
    hidden_image = folder / ".image.png"
    hidden_image.write_bytes(b"not an image")
    with pytest.raises((PermissionError, RuntimeError), match="(?i)automatic preview"):
        _run(dispatch("workspace.read_image_thumbnail", {
            "path": str(hidden_image), "preview_project_id": project,
        }, object()))
    assert _run(dispatch("workspace.read_workspace_file", {"path": str(private), "max_bytes": 8192}, object())).contents == "fixture"


def test_credential_names_require_explicit_reads_even_in_a_linked_folder(tmp_path, monkeypatch):
    from lens.domains.workspace import files

    folder = tmp_path / "repo"
    folder.mkdir()
    project = _link(folder)
    names = [
        "deployment.key", "client.PEM", "cert.P12", "access-token.txt", "userSECRET.bin",
        "storedCredentials.json", ".ENVproduction", "Id_RSA.backup", "ID_ED25519.pub", "designTokenRegistry.ts",
    ]
    protected = [folder / name for name in names]
    plain = folder / "notes.md"
    for path in [plain, *protected]:
        path.write_text("deliberate preview")
    named_link = folder / "other.keY"
    named_link.symlink_to(plain)
    plain_link = folder / "readme.txt"
    plain_link.symlink_to(protected[0])
    image = folder / "preview.png"
    image.symlink_to(protected[4])
    for path in [*protected, named_link, plain_link, image]:
        with monkeypatch.context() as denied:
            denied.setattr(files, "_open_regular_file", lambda *a: pytest.fail("automatic content read"))
            assert not files.read_workspace_file(str(path), max_bytes=0, preview_project_id=project).automatic_preview
            assert files.read_workspace_file(str(path), max_bytes=8192, preview_project_id=project).contents == ""
            if path == image:
                with pytest.raises(PermissionError, match="Automatic preview"):
                    files.workspace_image_thumbnail(str(path), preview_project_id=project)
        assert files.read_workspace_file(str(path), expected_path=str(path.resolve()), max_bytes=8192).contents == "deliberate preview"

    from PIL import Image

    raster = folder / "accessTOKEN.png"
    Image.new("RGB", (12, 8)).save(raster)
    with pytest.raises(PermissionError, match="Automatic preview"):
        files.workspace_image_thumbnail(str(raster), preview_project_id=project)
    assert files.workspace_image_thumbnail(str(raster), expected_path=str(raster)).startswith("data:image/png;base64,")
