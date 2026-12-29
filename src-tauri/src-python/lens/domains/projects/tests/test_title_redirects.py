"""regression tests: single-source title, enriched live save events, and rename redirects."""
from __future__ import annotations

import asyncio
import io
import json
from pathlib import Path
from unittest.mock import patch

import pytest

from lens import cli as lens_cli
from lens import electron_bridge
from lens.domains.projects import docs
from lens.domains.projects._helpers import _project_internal_workspace_dir
from lens.domains.projects.docs import ProjectPageRefused, search_project_docs
from lens.domains.projects.service import ProjectsService
from lens.project_document_rules import check_page


def _bridge(command: str, args: dict) -> dict:
    response = asyncio.run(
        electron_bridge._invoke_response({"type": "invoke", "id": 1, "command": command, "args": args}, object())
    )
    output = io.StringIO()
    stdout = electron_bridge.sys.stdout
    electron_bridge.sys.stdout = output
    try:
        electron_bridge.write_line(response)
    finally:
        electron_bridge.sys.stdout = stdout
    return json.loads(output.getvalue().splitlines()[0])


def _ok(command: str, args: dict) -> dict:
    reply = _bridge(command, args)
    assert reply["ok"] is True, reply
    return reply["result"]


@pytest.fixture
def project(request) -> str:
    ProjectsService()
    return _ok("projects.create_project", {"name": f"T1440 {request.node.name}"})["id"]


def _home(project_id: str) -> Path:
    return _project_internal_workspace_dir(project_id)


# --- 1. Single source of truth for page title --------------------------------


def test_check_page_title_single_source_and_mismatch():
    # Front matter title alone (no # heading) is valid.
    fm_only = "---\ntitle: Delivery confirmation design\nsection: plans\n---\n\n## Summary\n\nDetails.\n"
    assert check_page(fm_only) == []

    # Matching front matter title and # heading is valid.
    matching = (
        "---\ntitle: Delivery confirmation design\nsection: plans\n---\n\n"
        "# Delivery confirmation design\n\n## Summary\n\nDetails.\n"
    )
    assert check_page(matching) == []

    # Mismatched front matter title and # heading is flagged on the # line.
    mismatched = (
        "---\n"
        'title: "Delivery confirmation design"\n'
        "section: plans\n"
        "---\n\n"
        "# Legacy prefixed title\n\n"
        "## Summary\n\nDetails.\n"
    )
    issues = check_page(mismatched)
    assert len(issues) == 1
    assert issues[0].rule == "title"
    assert issues[0].line == 6
    assert "do not match" in issues[0].message


def test_frontmatter_title_drives_read_list_and_search(project: str):
    content = (
        "---\n"
        'title: "Delivery confirmation design"\n'
        "section: plans\n"
        "---\n\n"
        "## Overview\n\nBody text without a duplicate heading.\n"
    )
    saved = _ok(
        "projects.project_doc_write",
        {"project_id": project, "kind": "plans", "slug": "delivery-design", "content": content},
    )
    assert saved["title"] == "Delivery confirmation design"

    loaded = _ok(
        "projects.project_doc_read",
        {"project_id": project, "kind": "plans", "slug": "delivery-design"},
    )
    assert loaded["title"] == "Delivery confirmation design"

    listed = _ok("projects.project_docs_list", {"project_id": project, "kind": "plans"})
    assert any(d["slug"] == "delivery-design" and d["title"] == "Delivery confirmation design" for d in listed["docs"])

    search = search_project_docs(project, "Delivery confirmation")
    assert any(hit.slug == "delivery-design" and hit.title == "Delivery confirmation design" for hit in search.results)

    # Even if a pre-existing legacy file on disk has a stale # heading, front matter title wins on read/list/search.
    legacy_path = _home(project) / "plans" / "legacy-dual.md"
    legacy_path.write_text(
        "---\ntitle: Canonical title\nsection: plans\n---\n\n# Stale heading\n\nBody.\n",
        encoding="utf-8",
    )
    legacy_doc = _ok(
        "projects.project_doc_read",
        {"project_id": project, "kind": "plans", "slug": "legacy-dual"},
    )
    assert legacy_doc["title"] == "Canonical title"
    legacy_search = search_project_docs(project, "Canonical title")
    assert any(hit.slug == "legacy-dual" and hit.title == "Canonical title" for hit in legacy_search.results)


def test_write_rejects_mismatched_title_and_emits_enriched_change(project: str):
    mismatched = (
        "---\ntitle: New title\nsection: plans\n---\n\n# Old heading\n\nBody.\n"
    )
    reply = _bridge(
        "projects.project_doc_write",
        {"project_id": project, "kind": "plans", "slug": "bad-title", "content": mismatched},
    )
    assert reply["ok"] is False
    assert "do not match" in str(reply["error"])

    emitted: list[tuple[str, dict]] = []
    valid = "---\ntitle: Clean title\nsection: plans\n---\n\n# Clean title\n\nBody.\n"
    with patch.object(docs, "emit_change", side_effect=lambda _h, kind, payload: emitted.append((kind, payload))):
        saved = _ok(
            "projects.project_doc_write",
            {
                "project_id": project,
                "kind": "plans",
                "slug": "clean-title",
                "content": valid,
                "author": "researcher",
            },
        )
    page_events = [payload for kind, payload in emitted if kind == "projects_changed"]
    assert page_events
    last = page_events[-1]
    assert last["id"] == project
    assert last["doc_kind"] == "plans"
    assert last["slug"] == "clean-title"
    assert last["sha256"] == saved["sha256"]
    assert last["page_saved"] is True
    assert last["author"] == "researcher"


# --- 2. Renamed pages keep redirects from old links --------------------------


def test_rename_keeps_redirect_flattens_chains_and_avoids_cycles(project: str):
    initial_rev = "---\ntitle: Original page\nsection: docs\n---\n\n# Original page\n\nBody v1.\n"
    created = _ok(
        "projects.project_doc_write",
        {"project_id": project, "kind": "docs", "slug": "alpha", "content": initial_rev},
    )

    # Stale expected_sha256 must fail closed.
    stale = _bridge(
        "projects.project_doc_rename",
        {
            "project_id": project,
            "kind": "docs",
            "slug": "alpha",
            "new_slug": "beta",
            "expected_sha256": "0" * 64,
        },
    )
    assert stale["ok"] is False

    # Rename alpha -> beta with new_title (updates both front matter title and # heading).
    emitted: list[tuple[str, dict]] = []
    with patch.object(docs, "emit_change", side_effect=lambda _h, kind, payload: emitted.append((kind, payload))):
        renamed = _ok(
            "projects.project_doc_rename",
            {
                "project_id": project,
                "kind": "docs",
                "slug": "alpha",
                "new_slug": "beta",
                "new_title": "Beta",
                "author": "engineer",
                "expected_sha256": created["sha256"],
            },
        )
    assert renamed["slug"] == "beta"
    assert renamed["title"] == "Beta"
    assert renamed["redirected_from"] == "alpha"
    assert "# Beta" in renamed["content"]
    assert not (_home(project) / "docs" / "alpha.md").exists()
    assert (_home(project) / "docs" / "beta.md").exists()

    rename_events = [p for k, p in emitted if k == "projects_changed" and p.get("renamed_from") == "alpha"]
    assert len(rename_events) == 1
    assert rename_events[0]["doc_kind"] == "docs"
    assert rename_events[0]["slug"] == "beta"
    assert rename_events[0]["author"] == "engineer"

    # Reading the old slug follows the redirect and marks redirected_from.
    via_old = _ok("projects.project_doc_read", {"project_id": project, "kind": "docs", "slug": "alpha"})
    assert via_old["slug"] == "beta"
    assert via_old["title"] == "Beta"
    assert via_old["redirected_from"] == "alpha"

    # Second rename beta -> gamma flattens alpha -> gamma and beta -> gamma.
    renamed2 = _ok(
        "projects.project_doc_rename",
        {
            "project_id": project,
            "kind": "docs",
            "slug": "beta",
            "new_slug": "gamma",
            "expected_sha256": renamed["sha256"],
        },
    )
    assert renamed2["slug"] == "gamma"
    assert _ok("projects.project_doc_read", {"project_id": project, "kind": "docs", "slug": "alpha"})["slug"] == "gamma"
    assert _ok("projects.project_doc_read", {"project_id": project, "kind": "docs", "slug": "beta"})["slug"] == "gamma"

    redirects_raw = json.loads((_home(project) / ".redirects.json").read_text(encoding="utf-8"))
    assert redirects_raw["redirects"]["docs/alpha"]["slug"] == "gamma"
    assert redirects_raw["redirects"]["docs/beta"]["slug"] == "gamma"

    # Renaming back gamma -> alpha cleans up any self-redirect cycle cleanly.
    renamed_back = _ok(
        "projects.project_doc_rename",
        {
            "project_id": project,
            "kind": "docs",
            "slug": "gamma",
            "new_slug": "alpha",
            "expected_sha256": renamed2["sha256"],
        },
    )
    assert renamed_back["slug"] == "alpha"
    assert _ok("projects.project_doc_read", {"project_id": project, "kind": "docs", "slug": "gamma"})["slug"] == "alpha"
    assert _ok("projects.project_doc_read", {"project_id": project, "kind": "docs", "slug": "beta"})["slug"] == "alpha"
    redirects_after = json.loads((_home(project) / ".redirects.json").read_text(encoding="utf-8"))
    assert "docs/alpha" not in redirects_after["redirects"]


def test_rename_refuses_collision_and_frontmatter_redirects_never_shadow_live_file(project: str):
    _ok(
        "projects.project_doc_write",
        {"project_id": project, "kind": "docs", "slug": "one", "content": "---\ntitle: One\n---\n\nBody.\n"},
    )
    _ok(
        "projects.project_doc_write",
        {"project_id": project, "kind": "docs", "slug": "two", "content": "---\ntitle: Two\n---\n\nBody.\n"},
    )
    collision = _bridge(
        "projects.project_doc_rename",
        {"project_id": project, "kind": "docs", "slug": "one", "new_slug": "two"},
    )
    assert collision["ok"] is False

    # Frontmatter redirects: [old-alias, two] registers old-alias -> one, but does NOT shadow live "two".
    _ok(
        "projects.project_doc_write",
        {
            "project_id": project,
            "kind": "docs",
            "slug": "one",
            "content": "---\ntitle: One\nredirects: [old-alias, two]\n---\n\nBody.\n",
        },
    )
    via_alias = _ok("projects.project_doc_read", {"project_id": project, "kind": "docs", "slug": "old-alias"})
    assert via_alias["slug"] == "one"
    assert via_alias["redirected_from"] == "old-alias"
    live_two = _ok("projects.project_doc_read", {"project_id": project, "kind": "docs", "slug": "two"})
    assert live_two["slug"] == "two"
    assert live_two.get("redirected_from") is None


def test_cli_projects_page_rename_dispatches_command(capsys):
    calls: list[tuple[str, dict]] = []

    class FakeClient:
        async def invoke(self, command: str, args: dict):
            calls.append((command, args))
            return {
                "project_id": args["project_id"],
                "kind": args["kind"],
                "slug": args["new_slug"],
                "path": f"/tmp/{args['project_id']}/{args['kind']}/{args['new_slug']}.md",
                "title": args.get("new_title") or "Renamed",
                "sha256": "a" * 64,
                "redirected_from": args["slug"],
            }

    parser = lens_cli.parser()
    parsed = parser.parse_args(
        [
            "projects",
            "page",
            "rename",
            "proj-1",
            "plans",
            "old-slug",
            "new-slug",
            "--title",
            "New title",
            "--expected-sha256",
            "b" * 64,
        ]
    )
    parsed.caller = lens_cli.Caller("a_engineer", "engineer", "s_engineer", "agent")
    asyncio.run(lens_cli.execute(parsed, FakeClient(), io.StringIO()))
    assert calls == [
        (
            "projects.project_doc_rename",
            {
                "project_id": "proj-1",
                "kind": "plans",
                "slug": "old-slug",
                "new_slug": "new-slug",
                "new_title": "New title",
                "author": "engineer",
                "expected_sha256": "b" * 64,
            },
        )
    ]
    out = json.loads(capsys.readouterr().out)
    assert out["slug"] == "new-slug"
    assert out["redirected_from"] == "old-slug"
    assert out["link"] == "lens://project/proj-1/plans/new-slug"
