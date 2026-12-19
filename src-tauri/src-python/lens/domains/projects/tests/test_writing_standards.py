"""T-1419 regression tests: Nerve Center writing standards, auto-slugs, D-92 auto-rename + Nexus notice, and decision links."""
from __future__ import annotations

import asyncio
import io
import json
from pathlib import Path
from unittest.mock import AsyncMock, patch

import pytest

from lens import electron_bridge
from lens.domains.board import delivery as board_delivery
from lens.domains.projects import docs
from lens.domains.projects._helpers import _project_internal_workspace_dir
from lens.domains.projects.service import ProjectsService
from lens.project_document_rules import (
    check_decision_links,
    check_page,
    slug_from_title,
    suggest_fixed_title,
)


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
    return _ok("projects.create_project", {"name": f"T1419 {request.node.name}"})["id"]


def _home(project_id: str) -> Path:
    return _project_internal_workspace_dir(project_id)


def test_title_rules_and_suggested_fix():
    bad = "---\ntitle: T-1422 — Tiered Delivery Confirmation Design & Audit\nsection: plans\n---\n\n## Goal\n\nShip it.\n"
    issues = [i for i in check_page(bad, page_kind="plans") if i.level == "error"]
    assert len(issues) == 1
    assert issues[0].rule == "title"
    assert "Try:" in issues[0].message
    assert "T-1422" not in suggest_fixed_title("T-1422 — Tiered Delivery Confirmation Design & Audit")
    assert suggest_fixed_title("Egregore Lens — Complete Screen Inventory") == "Egregore Lens: complete screen inventory"
    assert slug_from_title("Screen inventory for Egregore Lens") == "screen-inventory-for-egregore-lens"
    assert (
        slug_from_title("Record times in PACT: direction and Bravo's analysis")
        == "record-times-in-pact-direction-and-bobs-analysis"
    )

    # Titles over 60 chars fail and suggest a <= 60 char fix.
    long_title = "This is a very long page title that definitely exceeds the sixty character limit"
    long_issues = check_page(f"---\ntitle: {long_title}\n---\n\nBody.\n")
    assert any(i.rule == "title" and i.level == "error" and "60" in i.message for i in long_issues)
    assert len(suggest_fixed_title(long_title)) <= 60

    # Clean sentence-case title with proper nouns passes cleanly.
    clean = "---\ntitle: Screen inventory for Egregore Lens\nsection: reports\n---\n\n## Summary\n\nAll screens mapped.\n"
    assert check_page(clean, page_kind="reports", slug="screen-inventory-for-egregore-lens") == []


def test_headings_code_soup_raw_paths_and_decision_cards():
    bad_headings = (
        "---\ntitle: Proxy design\nsection: plans\n---\n\n"
        "## Goal\n\nShip it.\n\n"
        "## HTTP API Proxy (`nexus-proxy`)\n\n"
        "### Handling <D-88>\n\n"
        "## How Errors After Send Are Handled Today\n"
    )
    errs = [i for i in check_page(bad_headings, page_kind="plans") if i.level == "error"]
    assert [e.rule for e in errs] == ["heading", "heading", "heading"]

    # Paragraph with > 3 inline code spans fails outside Technical details, passes inside Technical details.
    soup = (
        "---\ntitle: Git parser notes\nsection: plans\n---\n\n"
        "## Goal\n\n"
        "Supports `git worktree add`, `git commit`, `git merge`, and `git push`.\n\n"
        "## Technical details\n\n"
        "Touches `a.py`, `b.py`, `c.py`, `d.py`, and `e.py`.\n"
    )
    soup_errs = [i for i in check_page(soup, page_kind="plans") if i.level == "error"]
    assert len(soup_errs) == 1
    assert soup_errs[0].rule == "references"
    assert soup_errs[0].line == 8

    # Raw local path in prose fails.
    raw_path = (
        "---\ntitle: Local path check\nsection: docs\n---\n\n"
        "## What it is\n\n"
        "Read file:///home/developer/secret.md for details.\n"
    )
    assert any(i.rule == "references" and i.level == "error" for i in check_page(raw_path, page_kind="docs"))

    # Raw A/B question block in a plan's Open questions fails unless using <Decision id="D-..." />.
    raw_ab = (
        "---\ntitle: Release plan\nsection: plans\n---\n\n"
        "## Goal\n\nShip cleanly.\n\n"
        "## Open questions\n\n"
        "- (a) Ship today\n"
        "- (b) Wait until Monday\n"
    )
    assert any(i.rule == "decision" and i.level == "error" for i in check_page(raw_ab, page_kind="plans"))


def test_advisory_hints_never_block_save_and_missing_links_fail(project: str):
    # A valid report without ## Summary produces a warning hint in check_page, NOT an error, so save succeeds.
    brief_report = "---\ntitle: Short status update\nsection: reports\n---\n\nEverything passed today.\n"
    all_issues = check_page(brief_report, page_kind="reports", slug="short-status-update")
    assert [i for i in all_issues if i.level == "error"] == []
    assert any(i.level == "warning" and i.rule == "structure" for i in all_issues)

    # Create without passing a slug: Lens generates the slug from the title automatically!
    created = _ok(
        "projects.project_doc_write",
        {"project_id": project, "kind": "reports", "content": brief_report, "create_only": True, "author": "kernel"},
    )
    assert created["slug"] == "short-status-update"
    assert created["title"] == "Short status update"

    # Creating with a hand-picked mismatched slug fails closed.
    bad_slug = _bridge(
        "projects.project_doc_write",
        {
            "project_id": project,
            "kind": "reports",
            "slug": "my-random-file-name",
            "content": brief_report,
            "create_only": True,
        },
    )
    assert bad_slug["ok"] is False
    assert "short-status-update" in bad_slug["error"]

    # Broken lens://project/... reference fails save; valid lens:// link succeeds.
    broken_link = (
        "---\ntitle: Follow up notes\nsection: docs\n---\n\n"
        "See [Missing](lens://project/" + project + "/reports/does-not-exist).\n"
    )
    broken = _bridge(
        "projects.project_doc_write",
        {"project_id": project, "kind": "docs", "content": broken_link, "create_only": True},
    )
    assert broken["ok"] is False
    assert "does not exist" in broken["error"]

    good_link = (
        "---\ntitle: Follow up notes\nsection: docs\n---\n\n"
        "See [Status](lens://project/" + project + "/reports/short-status-update).\n"
    )
    saved_good = _ok(
        "projects.project_doc_write",
        {"project_id": project, "kind": "docs", "content": good_link, "create_only": True},
    )
    assert saved_good["slug"] == "follow-up-notes"


def test_d92_auto_rename_on_title_change_keeps_redirect_and_notifies_agent(project: str):
    legacyDlpmcg = "---\ntitle: First draft plan\nsection: plans\n---\n\n## Goal\n\nInitial version.\n"
    created = _ok(
        "projects.project_doc_write",
        {"project_id": project, "kind": "plans", "content": legacyDlpmcg, "create_only": True, "author": "kernel"},
    )
    assert created["slug"] == "first-draft-plan"

    # Saving an edit with a changed title auto-renames the slug, keeps a redirect, and sends a Nexus DM notice.
    legacyPlaenm = "---\ntitle: Final rollout plan\nsection: plans\n---\n\n## Goal\n\nUpdated version.\n"
    mock_notify = AsyncMock(return_value="m_notice_1")
    with patch.object(board_delivery, "deliver_via_lens_nexus_async", mock_notify):
        updated = _ok(
            "projects.project_doc_write",
            {
                "project_id": project,
                "kind": "plans",
                "slug": "first-draft-plan",
                "content": legacyPlaenm,
                "expected_sha256": created["sha256"],
                "author": "kernel",
            },
        )
    assert updated["slug"] == "final-rollout-plan"
    assert updated["redirected_from"] == "first-draft-plan"
    assert not (_home(project) / "plans" / "first-draft-plan.md").exists()
    assert (_home(project) / "plans" / "final-rollout-plan.md").exists()

    # Old link still resolves via redirect.
    via_old = _ok("projects.project_doc_read", {"project_id": project, "kind": "plans", "slug": "first-draft-plan"})
    assert via_old["slug"] == "final-rollout-plan"
    assert via_old["redirected_from"] == "first-draft-plan"

    # Nexus DM notice fired for the agent with clear guidance.
    mock_notify.assert_awaited_once()
    args, kwargs = mock_notify.call_args
    assert args[1] == "kernel"
    assert "first-draft-plan" in args[2] and "final-rollout-plan" in args[2]
    assert kwargs["idempotency_key"]


def test_rename_without_new_slug_generates_from_title_and_decision_rejects_bare_paths(project: str):
    legacyDlpmcg = "---\ntitle: Early spec\nsection: docs\n---\n\n## What it is\n\nDetails.\n"
    created = _ok(
        "projects.project_doc_write",
        {"project_id": project, "kind": "docs", "content": legacyDlpmcg, "create_only": True},
    )
    renamed = _ok(
        "projects.project_doc_rename",
        {
            "project_id": project,
            "kind": "docs",
            "slug": created["slug"],
            "new_title": "Refined architecture spec",
            "expected_sha256": created["sha256"],
        },
    )
    assert renamed["slug"] == "refined-architecture-spec"
    assert renamed["redirected_from"] == "early-spec"

    # Decision referencing a bare file path is refused; lens:// URI succeeds.
    assert check_decision_links("See plans/foo.md") is not None
    assert check_decision_links("See file:///home/owner/plan.md") is not None
    assert check_decision_links(f"See [Spec](lens://project/{project}/docs/refined-architecture-spec)") is None

    bad_dec = _bridge(
        "projects.action_decision_create",
        {
            "project_id": project,
            "title": "Pick a path?",
            "context": "Plan is at plans/refined-architecture-spec.md",
            "options": [{"label": "Yes"}, {"label": "No"}],
        },
    )
    assert bad_dec["ok"] is False
    assert "lens://project/" in bad_dec["error"]

    good_dec = _ok(
        "projects.action_decision_create",
        {
            "project_id": project,
            "title": "Pick a path?",
            "context": f"Plan: [Refined spec](lens://project/{project}/docs/refined-architecture-spec)",
            "options": [{"label": "Yes"}, {"label": "No"}],
        },
    )
    assert good_dec["ref"].startswith("D-")


def test_report_inverted_pyramid_hint_when_evidence_comes_first():
    evidence_first = (
        "---\n"
        "title: Bus lock audit\n"
        "section: reports\n"
        "---\n\n"
        "## Evidence\n\n"
        "See `bus.py:166`, `queue.py:301`, `hooks.py:447`, and `store.py:1936`.\n\n"
        "## Summary\n\n"
        "- Lock inversion freezes the bridge.\n\n"
        "## Findings\n\n"
        "### Deadlock\n\n"
        "Fix the lock order.\n"
    )
    issues = check_page(evidence_first, page_kind="reports", slug="bus-lock-audit")
    assert [i for i in issues if i.level == "error"] == []
    warnings = [i for i in issues if i.level == "warning" and i.rule == "structure"]
    assert len(warnings) == 1
    assert "## Summary" in warnings[0].message and "## Evidence" in warnings[0].message

    inverted_pyramid = (
        "---\n"
        "title: Bus lock audit\n"
        "template: report\n"
        "section: reports\n"
        "---\n\n"
        "## Summary\n\n"
        "- Lock inversion freezes the bridge.\n\n"
        "## Findings\n\n"
        "### Deadlock\n\n"
        "Fix the lock order.\n\n"
        "## Fix order\n\n"
        "1. Release the lock before hooks.\n\n"
        "## Evidence\n\n"
        "Touches `bus.py:166`, `queue.py:301`, `hooks.py:447`, and `store.py:1936`.\n"
    )
    assert check_page(inverted_pyramid, page_kind="reports", slug="bus-lock-audit") == []
