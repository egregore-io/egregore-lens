"""Where the host admits a file for a workspace edit.

Files has no path authority of its own (its path bar opens any absolute
path). The host admits a file only when (1) the Files pane read that exact
selected path in this visit, and (2) its target lies inside a folder linked to
a project (C44 workspace resource) whose trust is not read-only. The selected
path stays distinct from the resolved preview, so a link is still declined.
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


def test_a_file_outside_every_linked_folder_is_declined(tmp_path):
    linked = tmp_path / "linked"
    linked.mkdir()
    _link(linked)
    outside = tmp_path / "Downloads" / "notes.md"
    outside.parent.mkdir()
    outside.write_bytes(b"text\n")
    _read(outside, "visit-a")
    opened = _begin(outside, "visit-a")
    assert opened["editable"] is False
    assert "linked to a project" in opened["reason"]
    assert opened["grant_id"] is None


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
