"""a ticket brief's relative mock-up path resolves in the ticket's project
mock-ups folder first; ~/Downloads/temp and egregore-nexus internal-docs/mockups
stay as read-only legacy roots (nothing is moved).
"""
from __future__ import annotations

from pathlib import Path

import pytest

from lens.domains.board import brief_links
from lens.domains.board import store as board_store
from lens.stores import scaffold_cache as sc


@pytest.fixture
def homes(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> dict[str, Path]:
    import lens.domains.projects._helpers as helpers_mod

    data = tmp_path / "data"
    user_home = tmp_path / "home"
    workspace = tmp_path / "ws"
    monkeypatch.setattr(sc, "UI_CACHE_DB_PATH", tmp_path / "ui-cache.sqlite3")
    monkeypatch.setattr(helpers_mod, "LENS_DATA_HOME", data)
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: user_home))
    monkeypatch.setenv("EGREGORE_WORKSPACE_ROOT", str(workspace))
    downloads = user_home / "Downloads" / "temp"
    internal = workspace / "egregore-nexus" / ".git" / "internal-docs" / "mockups"
    project = data / "projects" / "proj1747" / "mockups"
    for root in (downloads, internal, project):
        root.mkdir(parents=True)
    return {"downloads": downloads, "internal": internal, "project": project}


def _page(root: Path, rel: str) -> Path:
    path = root / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("<p>mock</p>", encoding="utf-8")
    return path


def test_default_roots_put_the_project_folder_first_and_keep_legacy_roots(homes: dict[str, Path]) -> None:
    assert brief_links._default_mockup_search_roots("proj1747") == (
        homes["project"],
        homes["downloads"],
        homes["internal"],
    )
    # No project (or one without a folder): legacy roots only, unchanged.
    assert brief_links._default_mockup_search_roots(None) == (homes["downloads"], homes["internal"])
    assert brief_links._default_mockup_search_roots("other") == (homes["downloads"], homes["internal"])


def test_relative_link_prefers_the_project_folder(homes: dict[str, Path]) -> None:
    in_project = _page(homes["project"], "sample-mockups/page.html")
    _page(homes["downloads"], "sample-mockups/page.html")
    parsed = brief_links.extract_brief_links("Mock-up: sample-mockups/page.html", project_id="proj1747")
    assert [link.to_ref for link in parsed if link.to_type == "mockup"] == [str(in_project)]


def test_legacy_roots_still_resolve_old_links(homes: dict[str, Path]) -> None:
    old_downloads = _page(homes["downloads"], "downloads-mockups/a.html")
    old_internal = _page(homes["internal"], "internal-mockups/b.html")
    parsed = brief_links.extract_brief_links(
        "Old: downloads-mockups/a.html\nOlder: internal-mockups/b.html", project_id="proj1747"
    )
    assert [link.to_ref for link in parsed if link.to_type == "mockup"] == [str(old_downloads), str(old_internal)]
    # Read-only: the legacy files stay where they are.
    assert old_downloads.is_file() and old_internal.is_file()
    assert not (homes["project"] / "downloads-mockups").exists()


def test_ticket_sync_uses_the_ticket_project(homes: dict[str, Path]) -> None:
    in_project = _page(homes["project"], "sample-mockups/page.html")
    _page(homes["downloads"], "sample-mockups/page.html")
    ticket = board_store.create_item(
        title="Project mock-ups",
        description="Mock-up: sample-mockups/page.html",
        actor="orator",
        project_id="proj1747",
    )
    refs = [l["toRef"] for l in ticket["boardLinks"] if l["toType"] == "mockup" and l["state"] == "active"]
    assert refs == [str(in_project)]
