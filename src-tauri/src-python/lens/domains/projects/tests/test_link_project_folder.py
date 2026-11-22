"""projects.link_project_folder (C44): link a local directory to a project.

The one attach path for the project page (Browse and a typed path) and the
rail's "Add folder": the host validates the path (absolute, exists, a
directory), refuses nothing it did not refuse before beyond that, records a
directory that has a ``.git`` directory or file as a ``repo`` (else a
``folder``) without running git or reading anything else, and returns the
existing row instead of a duplicate. Every test uses tmp_path; nothing
touches a real data home.
"""
from __future__ import annotations

import asyncio
import os
import re
import subprocess
from pathlib import Path
from typing import Any

import pytest
from pydantic import ValidationError

from lens.runtime.command import _REGISTRY


class _FakeHandle:
    pass


def _run(coro: Any) -> Any:
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


@pytest.fixture()
def events(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> list[tuple[str, dict[str, Any]]]:
    """Point the UI-cache DB and data home at tmp_path; record change events."""
    db_path = tmp_path / "ui-cache.sqlite3"
    import lens.stores.scaffold_cache as sc_mod

    monkeypatch.setattr(sc_mod, "UI_CACHE_DB_PATH", db_path)
    import lens.appspace as appspace_mod

    monkeypatch.setattr(appspace_mod, "LENS_DATA_HOME", tmp_path / "data")
    monkeypatch.setattr(appspace_mod, "CACHE_ROOT", tmp_path / "data" / "cache")
    import lens.domains.projects._helpers as helpers_mod

    monkeypatch.setattr(helpers_mod, "LENS_DATA_HOME", tmp_path / "data")
    recorded: list[tuple[str, dict[str, Any]]] = []
    monkeypatch.setattr("lens.domains.projects.crud.emit_change", lambda *a, **k: None)
    monkeypatch.setattr(
        "lens.domains.projects.folders.emit_change",
        lambda _handle, name, payload: recorded.append((name, payload)),
    )
    return recorded


def _project(name: str = "Repos") -> str:
    from lens.domains.projects.crud import create_project_impl
    from lens.schemas import CreateProjectArgs

    return _run(create_project_impl(CreateProjectArgs(name=name), _FakeHandle())).id


def _link(project_id: str, path: str):
    from lens.domains.projects.folders import link_project_folder_impl
    from lens.schemas.projects import LinkProjectFolderArgs

    return _run(
        link_project_folder_impl(LinkProjectFolderArgs(project_id=project_id, path=path), _FakeHandle())
    )


def _workspaces(detail) -> list:
    return [
        resource
        for resource in detail.resources
        if resource.kind in {"repo", "folder"}
        and resource.role not in {"internal", "session_internal"}
        and resource.metadata.get("lens_internal") is not True
    ]


def test_registers_the_wire_name():
    from lens.domains.projects.service import ProjectsService

    ProjectsService()
    assert "projects.link_project_folder" in _REGISTRY


def test_links_a_plain_directory_as_a_folder(events, tmp_path: Path):
    project_id = _project()
    folder = tmp_path / "notes"
    folder.mkdir()
    result = _link(project_id, str(folder))
    assert result.status == "linked"
    resource = result.resource
    assert resource.kind == "folder"
    assert resource.label == "notes"
    assert resource.path == str(folder)
    assert resource.uri == f"file://{folder}"
    assert resource.trust_level == "ask"
    assert [r.id for r in _workspaces(result.detail)] == [resource.id]
    assert events == [("projects_changed", {"id": project_id, "resource_added": resource.id})]


def test_records_a_git_directory_and_a_worktree_git_file_as_repos(events, tmp_path: Path):
    project_id = _project()
    repo = tmp_path / "lens"
    (repo / ".git").mkdir(parents=True)
    worktree = tmp_path / "lens-feature"
    worktree.mkdir()
    (worktree / ".git").write_text("gitdir: /elsewhere/.git/worktrees/lens-feature\n")
    assert _link(project_id, str(repo)).resource.kind == "repo"
    assert _link(project_id, str(worktree)).resource.kind == "repo"


def test_detects_without_running_git(events, tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    def refuse(*_args: Any, **_kwargs: Any):
        raise AssertionError("no process may be started")

    monkeypatch.setattr(subprocess, "run", refuse)
    monkeypatch.setattr(subprocess, "Popen", refuse)
    project_id = _project()
    repo = tmp_path / "repo"
    (repo / ".git").mkdir(parents=True)
    assert _link(project_id, str(repo)).resource.kind == "repo"


def test_normalises_the_path_it_stores(events, tmp_path: Path):
    project_id = _project()
    folder = tmp_path / "work"
    folder.mkdir()
    result = _link(project_id, f"  {folder}//  ")
    assert result.resource.path == str(folder)
    assert result.resource.label == "work"


def test_takes_the_projects_default_trust(events, tmp_path: Path):
    from lens.domains.projects.crud import update_project_impl
    from lens.schemas import ProjectTrustPolicy, UpdateProjectArgs

    project_id = _project()
    _run(
        update_project_impl(
            UpdateProjectArgs(
                project_id=project_id,
                trust_policy=ProjectTrustPolicy(default_resource_trust="trusted"),
            ),
            _FakeHandle(),
        )
    )
    folder = tmp_path / "trusted"
    folder.mkdir()
    assert _link(project_id, str(folder)).resource.trust_level == "trusted"


@pytest.mark.parametrize(
    ("raw", "message"),
    [
        ("", "path cannot be empty"),
        ("   ", "path cannot be empty"),
        ("relative/dir", "path must be absolute: relative/dir"),
        ("~/Projects", "path must be absolute: ~/Projects"),
        ("/tmp/a\x00b", "path contains control characters"),
    ],
)
def test_refuses_an_unusable_path_before_any_write(events, raw: str, message: str):
    project_id = _project()
    with pytest.raises(ValueError, match="^" + re.escape(message) + "$"):
        _link(project_id, raw)
    assert events == []


def test_refuses_a_missing_path_and_a_file(events, tmp_path: Path):
    project_id = _project()
    missing = tmp_path / "missing"
    with pytest.raises(ValueError, match="^" + re.escape(f"path does not exist: {missing}") + "$"):
        _link(project_id, str(missing))
    file = tmp_path / "file.txt"
    file.write_text("x")
    with pytest.raises(ValueError, match="^" + re.escape(f"path is not a directory: {file}") + "$"):
        _link(project_id, str(file))
    assert events == []


def test_refuses_an_unknown_project(events, tmp_path: Path):
    with pytest.raises(RuntimeError, match="^project not found: nope$"):
        _link("nope", str(tmp_path))


def test_returns_the_existing_row_instead_of_a_duplicate(events, tmp_path: Path):
    project_id = _project()
    folder = tmp_path / "repo"
    (folder / ".git").mkdir(parents=True)
    first = _link(project_id, str(folder))
    events.clear()
    alias = tmp_path / "alias"
    os.symlink(folder, alias)
    for same in (str(folder), f"{folder}/", str(alias), f"{tmp_path}/./repo"):
        again = _link(project_id, same)
        assert again.status == "already_linked"
        assert again.resource.id == first.resource.id
        assert len(_workspaces(again.detail)) == 1
    assert events == []
    # The same directory in ANOTHER project is a separate link.
    other = _link(_project("Other"), str(folder))
    assert other.status == "linked"


def test_allows_a_folder_inside_or_around_a_linked_one(events, tmp_path: Path):
    project_id = _project()
    outer = tmp_path / "outer"
    inner = outer / "inner"
    inner.mkdir(parents=True)
    assert _link(project_id, str(inner)).status == "linked"
    assert _link(project_id, str(outer)).status == "linked"


def test_wire_arguments_are_strict():
    from lens.schemas.projects import LinkProjectFolderArgs

    with pytest.raises(ValidationError):
        LinkProjectFolderArgs(project_id="p", path="/tmp", kind="repo")
    with pytest.raises(ValidationError):
        LinkProjectFolderArgs(project_id="p", path=7)
