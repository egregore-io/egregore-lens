"""T-1480 regression tests: symbol URI validation, multi-language symbol resolution, and page-save checks."""
from __future__ import annotations

from pathlib import Path

from lens.domains.projects.repo_symbols import resolve_symbol_exists, resolve_symbols
from lens.domains.projects.service import ProjectsService
from lens.domains.projects.tests.test_nerve_pages import _bridge, _ok
from lens.project_document_rules import check_page, parse_symbol_uri
from lens.schemas.projects import ProjectResolveSymbolsArgs, ProjectSymbolQuery


def test_parse_symbol_uri_and_check_page_rules():
    assert parse_symbol_uri("lens://project/proj_1/symbol/openFileInApp") == (
        "proj_1",
        None,
        None,
        "openFileInApp",
    )
    assert parse_symbol_uri("lens://project/proj_1/symbol/egregore-lens/openFileInApp") == (
        "proj_1",
        "egregore-lens",
        None,
        "openFileInApp",
    )
    assert parse_symbol_uri("lens://project/proj_1/symbol/src/ui/ref.ts#openFileInApp") == (
        "proj_1",
        None,
        "src/ui/ref.ts",
        "openFileInApp",
    )
    assert parse_symbol_uri("lens://project/proj_1/symbol/../secret.py#fn") is None
    assert parse_symbol_uri("lens://project/proj_1/symbol/123invalid") is None
    assert parse_symbol_uri("lens://project/proj_1/plans/spec") is None

    # Malformed symbol URI is rejected offline; placeholders and fenced code blocks are ignored.
    bad = (
        "# Architecture notes\n\n"
        "Bad link [oops](lens://project/proj_1/symbol/../escape.py#fn).\n\n"
        "Placeholder `lens://project/<id>/symbol/<name>` stays allowed.\n\n"
        "```md\n"
        "lens://project/proj_1/symbol/../escape.py#fn\n"
        "```\n"
    )
    issues = [i for i in check_page(bad) if i.level == "error"]
    assert len(issues) == 1
    assert issues[0].rule == "symbol"
    assert issues[0].line == 3

    # Resolver checks both canonical URIs and symbol:... shorthands.
    good = (
        "# Architecture notes\n\n"
        "See [helper](lens://project/proj_1/symbol/src/app.py#handle_event), "
        "symbol:egregore-lens@openFileInApp, and symbol:ProjectsService.resolve_symbols.\n"
    )
    seen: list[tuple[str | None, str, str | None, str | None]] = []

    def resolver(pid: str | None, name: str, repo: str | None, rel_path: str | None) -> bool:
        seen.append((pid, name, repo, rel_path))
        return name != "missing_fn"

    assert [i for i in check_page(good, resolve_symbol=resolver) if i.level == "error"] == []
    assert seen == [
        ("proj_1", "handle_event", None, "src/app.py"),
        (None, "openFileInApp", "egregore-lens", None),
        (None, "ProjectsService.resolve_symbols", None, None),
    ]

    missing = "# Architecture notes\n\nBroken symbol:missing_fn.\n"
    missing_issues = [i for i in check_page(missing, resolve_symbol=resolver) if i.level == "error"]
    assert len(missing_issues) == 1
    assert missing_issues[0].rule == "symbol"
    assert "missing_fn" in missing_issues[0].message


def test_multi_language_symbol_resolution_and_page_save_validation(tmp_path: Path):
    repo_a = tmp_path / "repo-alpha"
    repo_b = tmp_path / "repo-beta"
    (repo_a / "src").mkdir(parents=True)
    (repo_a / "tests").mkdir(parents=True)
    (repo_b / "crates").mkdir(parents=True)

    (repo_a / "src" / "service.py").write_text(
        "class OrderService:\n"
        "    async def dispatch_order(self, order_id: str) -> None:\n"
        "        pass\n\n"
        "def compute_total(items):\n"
        "    return sum(items)\n",
        encoding="utf-8",
    )
    # Test file also defines compute_total; non-test source file must rank first.
    (repo_a / "tests" / "test_service.py").write_text(
        "def compute_total(items):\n"
        "    return 0\n",
        encoding="utf-8",
    )
    (repo_a / "src" / "viewer.ts").write_text(
        "export interface ViewerState {\n"
        "  active: boolean;\n"
        "}\n\n"
        "export const renderViewer = (state: ViewerState) => state.active;\n",
        encoding="utf-8",
    )
    (repo_b / "crates" / "engine.rs").write_text(
        "pub struct PactEngine;\n\n"
        "pub async fn replay_stream() -> usize {\n"
        "    42\n"
        "}\n",
        encoding="utf-8",
    )
    # Symlink escaping the repo root must never resolve.
    outside = tmp_path / "outside.py"
    outside.write_text("def escaped_secret():\n    return 1\n", encoding="utf-8")
    (repo_a / "src" / "leak.py").symlink_to(outside)

    ProjectsService()
    proj = _ok("projects.create_project", {"name": "T1480 symbol repos"})
    project_id = proj["id"]
    _ok("projects.link_project_folder", {"project_id": project_id, "path": str(repo_a)})
    _ok("projects.link_project_folder", {"project_id": project_id, "path": str(repo_b)})

    res = resolve_symbols(
        ProjectResolveSymbolsArgs(
            project_id=project_id,
            queries=[
                ProjectSymbolQuery(name="compute_total"),
                ProjectSymbolQuery(name="OrderService.dispatch_order"),
                ProjectSymbolQuery(name="renderViewer", path="src/viewer.ts"),
                ProjectSymbolQuery(name="replay_stream", repo="repo-beta"),
                ProjectSymbolQuery(name="escaped_secret"),
            ],
        )
    )
    by_name = {row.name: row for row in res.symbols}
    assert set(by_name) == {"compute_total", "OrderService.dispatch_order", "renderViewer", "replay_stream"}
    assert by_name["compute_total"].relative_path == "src/service.py"
    assert by_name["compute_total"].line == 5
    assert by_name["OrderService.dispatch_order"].line == 2
    assert by_name["renderViewer"].line == 5
    assert by_name["replay_stream"].repo == "repo-beta"
    assert by_name["replay_stream"].line == 3

    # Unknown project returns False cleanly (never raises).
    assert resolve_symbol_exists("nonexistent-project-id", "compute_total") is False

    # Saving a Nerve Center page accepts valid symbol links and refuses unresolved ones.
    valid_doc = (
        "---\n"
        "title: Engine notes\n"
        "---\n\n"
        f"Calls [compute](lens://project/{project_id}/symbol/src/service.py#compute_total) "
        "and symbol:repo-beta@replay_stream.\n"
    )
    saved = _ok(
        "projects.project_doc_write",
        {"project_id": project_id, "kind": "docs", "content": valid_doc, "create_only": True},
    )
    assert saved["slug"] == "engine-notes"

    bad_doc = (
        "---\n"
        "title: Broken symbol notes\n"
        "---\n\n"
        f"Missing [nope](lens://project/{project_id}/symbol/repo-alpha/replay_stream).\n"
    )
    refused = _bridge(
        "projects.project_doc_write",
        {"project_id": project_id, "kind": "docs", "content": bad_doc, "create_only": True},
    )
    assert refused["ok"] is False
    assert "symbol" in refused["error"]
    assert "replay_stream" in refused["error"]
