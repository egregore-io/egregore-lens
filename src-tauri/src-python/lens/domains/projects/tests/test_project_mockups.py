"""T-1747: each project's own mock-ups folder, and `lens projects mockups path|new`.

Every test uses tmp_path for the data home and the UI-cache DB; nothing touches a
real Lens.
"""
from __future__ import annotations

import asyncio
import io
from contextlib import redirect_stdout
from pathlib import Path
from typing import Any

import pytest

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
def data_home(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    import lens.appspace as appspace_mod
    import lens.domains.projects._helpers as helpers_mod
    import lens.stores.scaffold_cache as sc_mod

    home = tmp_path / "data"
    monkeypatch.setattr(sc_mod, "UI_CACHE_DB_PATH", tmp_path / "ui-cache.sqlite3")
    monkeypatch.setattr(appspace_mod, "LENS_DATA_HOME", home)
    monkeypatch.setattr(appspace_mod, "CACHE_ROOT", home / "cache")
    monkeypatch.setattr(helpers_mod, "LENS_DATA_HOME", home)
    monkeypatch.setattr("lens.domains.projects.crud.emit_change", lambda *a, **k: None)
    return home


def _project(name: str = "Mockups Test") -> str:
    from lens.domains.projects.crud import create_project_impl
    from lens.schemas import CreateProjectArgs

    return _run(create_project_impl(CreateProjectArgs(name=name), _FakeHandle())).id


def test_registers_the_wire_names():
    from lens.domains.projects.service import ProjectsService

    ProjectsService()
    assert {"projects.project_mockups_path", "projects.project_mockups_new"} <= set(_REGISTRY)


def test_new_project_gets_a_mockups_subdir(data_home: Path):
    project_id = _project()
    assert (data_home / "projects" / project_id / "mockups").is_dir()


def test_path_is_the_project_mockups_folder_and_read_only(data_home: Path):
    from lens.domains.projects.mockups import project_mockups_path

    project_id = _project()
    result = project_mockups_path(project_id)
    assert result.path == str((data_home / "projects" / project_id / "mockups").resolve())
    assert result.exists is True
    before = sorted(p.name for p in (data_home / "projects" / project_id / "mockups").iterdir())
    project_mockups_path(project_id)
    assert sorted(p.name for p in (data_home / "projects" / project_id / "mockups").iterdir()) == before


def test_path_refuses_an_unknown_project(data_home: Path):
    from lens.domains.projects.mockups import project_mockups_path

    _project()
    with pytest.raises(RuntimeError, match="project not found"):
        project_mockups_path("nope")


def test_new_creates_topic_folder_with_owner_and_is_idempotent(data_home: Path):
    from lens.domains.projects.mockups import project_mockups_new

    project_id = _project()
    first = project_mockups_new(project_id, "t1747-project-folder", "Maintainer")
    folder = data_home / "projects" / project_id / "mockups" / "t1747-project-folder-mockups"
    assert first.path == str(folder.resolve())
    assert first.created is True
    assert (folder / ".mockup-owner").read_text(encoding="utf-8") == "Maintainer\n"

    (folder / "page.html").write_text("<p>keep</p>", encoding="utf-8")
    again = project_mockups_new(project_id, "t1747-project-folder-mockups", "Someone Else")
    assert again.path == first.path
    assert again.created is False
    assert again.owner == "Maintainer"
    assert (folder / ".mockup-owner").read_text(encoding="utf-8") == "Maintainer\n"
    assert (folder / "page.html").read_text(encoding="utf-8") == "<p>keep</p>"


@pytest.mark.parametrize("topic", ["Bad Topic", "UPPER", "a--b", "-lead", "trail-", "a/b", "../x", "", "-mockups"])
def test_new_refuses_a_bad_topic(data_home: Path, topic: str):
    from lens.domains.projects.mockups import project_mockups_new

    project_id = _project()
    with pytest.raises(ValueError, match="bad topic"):
        project_mockups_new(project_id, topic, "Maintainer")
    assert list((data_home / "projects" / project_id / "mockups").iterdir()) == []


def test_new_without_owner_is_refused_before_creating(data_home: Path):
    from lens.domains.projects.mockups import project_mockups_new

    project_id = _project()
    with pytest.raises(ValueError, match="owner is required"):
        project_mockups_new(project_id, "no-owner", None)
    assert not (data_home / "projects" / project_id / "mockups" / "no-owner-mockups").exists()


# --- the CLI --------------------------------------------------------------


class _WireClient:
    """Routes the CLI's invokes to the real wire impls (no running Lens)."""

    def __init__(self) -> None:
        self.calls: list[tuple[str, dict]] = []

    async def invoke(self, method: str, args: dict) -> Any:
        from lens.domains.projects.crud import list_projects_impl
        from lens.domains.projects.mockups import project_mockups_new, project_mockups_path

        self.calls.append((method, dict(args)))
        if method == "projects.list_projects":
            listed = await list_projects_impl(_FakeHandle())
            return listed.model_dump(mode="json")
        if method == "projects.project_mockups_path":
            return project_mockups_path(args["project_id"]).model_dump(mode="json")
        if method == "projects.project_mockups_new":
            return project_mockups_new(args["project_id"], args["topic"], args.get("owner")).model_dump(mode="json")
        raise AssertionError(method)


def _cli(argv: list[str], client: _WireClient) -> str:
    from lens import cli

    args = cli.parser().parse_args(argv)
    out = io.StringIO()
    with redirect_stdout(out):
        asyncio.run(cli.execute(args, client, io.StringIO()))
    return out.getvalue()


def test_cli_path_and_new_accept_id_or_name(data_home: Path):
    project_id = _project("Mockup Home")
    client = _WireClient()
    root = (data_home / "projects" / project_id / "mockups").resolve()

    assert _cli(["projects", "mockups", "path", project_id], client) == f"{root}\n"
    assert _cli(["projects", "mockups", "path", "mockup home"], client) == f"{root}\n"

    out = _cli(["projects", "mockups", "new", "Mockup Home", "t1754-integrations", "--owner", "Maintainer"], client)
    assert out == f"{root / 't1754-integrations-mockups'}\n"
    assert (root / "t1754-integrations-mockups" / ".mockup-owner").read_text(encoding="utf-8") == "Maintainer\n"
    assert _cli(["projects", "mockups", "new", project_id, "t1754-integrations", "--owner", "Maintainer"], client) == out


def test_cli_refuses_a_bad_topic_before_contacting_lens(capsys: pytest.CaptureFixture[str]):
    from lens import cli

    with pytest.raises(SystemExit):
        cli.parser().parse_args(["projects", "mockups", "new", "p", "Bad_Topic"])
    assert "kebab-case" in capsys.readouterr().err


def test_cli_unknown_project_is_refused(data_home: Path):
    from lens import cli

    _project()
    with pytest.raises(cli.CliError, match="no project"):
        _cli(["projects", "mockups", "path", "missing"], _WireClient())


def test_cli_methods_are_on_both_socket_allowlists():
    from lens import cli
    from lens.domains.comments import reply_ingress

    for method in ("projects.project_mockups_path", "projects.project_mockups_new"):
        assert method in cli.UnixSocketBoardClient._CLI_INVOKE_METHODS
        assert method in reply_ingress._CLI_INVOKE_ALLOWED_METHODS
