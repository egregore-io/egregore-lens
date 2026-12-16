"""T-1517 regression tests: flag <Decision> tags placed inside Markdown list items."""
from __future__ import annotations

import asyncio
import io
import json
from pathlib import Path

import pytest

from lens import electron_bridge
from lens.domains.projects.service import ProjectsService
from lens.project_document_rules import check_page

HINT = "put the Decision on its own line outside lists"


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
    return _ok("projects.create_project", {"name": f"T1517 {request.node.name}"})["id"]


@pytest.mark.parametrize(
    "body_line",
    [
        '- <Decision id="D-109" />',
        '* <Decision id="D-109" />',
        '+ <Decision id="D-109" />',
        '1. <Decision id="D-109" />',
        '2) <Decision id="D-109" />',
        '- [ ] <Decision id="D-109" />',
        '  - <Decision id="D-109" />',
        '- Rollout choice: <Decision id="D-109" />',
        '> - <Decision id="D-109" />',
    ],
)
def test_decision_directly_in_list_item_is_error(body_line: str) -> None:
    content = (
        "---\n"
        "title: Rollout plan\n"
        "section: plans\n"
        "plugins: [action-board]\n"
        "---\n\n"
        "## Goal\n\n"
        "Ship cleanly.\n\n"
        "## Open questions\n\n"
        f"{body_line}\n"
    )
    errors = [i for i in check_page(content, page_kind="plans") if i.level == "error"]
    assert any(i.rule == "decision" and i.line == 13 and HINT in i.message for i in errors), errors


def test_decision_in_list_continuation_tight_and_loose_is_error() -> None:
    tight = (
        "---\n"
        "title: Rollout plan\n"
        "section: plans\n"
        "plugins: [action-board]\n"
        "---\n\n"
        "## Goal\n\n"
        "Ship cleanly.\n\n"
        "- Choose the default rollout mode\n"
        '  <Decision id="D-109" />\n'
    )
    tight_errs = [i for i in check_page(tight, page_kind="plans") if i.level == "error"]
    assert any(i.rule == "decision" and i.line == 12 and HINT in i.message for i in tight_errs), tight_errs

    loose = (
        "---\n"
        "title: Rollout plan\n"
        "section: plans\n"
        "plugins: [action-board]\n"
        "---\n\n"
        "## Goal\n\n"
        "Ship cleanly.\n\n"
        "- Choose the default rollout mode\n\n"
        '  <Decision id="D-109" />\n'
    )
    loose_errs = [i for i in check_page(loose, page_kind="plans") if i.level == "error"]
    assert any(i.rule == "decision" and i.line == 13 and HINT in i.message for i in loose_errs), loose_errs

    after_indented_fence = (
        "---\n"
        "title: Rollout plan\n"
        "section: plans\n"
        "plugins: [action-board]\n"
        "---\n\n"
        "## Goal\n\n"
        "Ship cleanly.\n\n"
        "- Example item\n"
        "  ```text\n"
        "unindented code inside indented fence\n"
        "  ```\n"
        '  <Decision id="D-109" />\n'
    )
    fence_errs = [i for i in check_page(after_indented_fence, page_kind="plans") if i.level == "error"]
    assert any(i.rule == "decision" and i.line == 15 and HINT in i.message for i in fence_errs), fence_errs


def test_standalone_decision_and_code_examples_pass() -> None:
    clean = (
        "---\n"
        "title: Rollout plan\n"
        "section: plans\n"
        "plugins: [action-board]\n"
        "---\n\n"
        "## Goal\n\n"
        "Ship cleanly.\n\n"
        "## Open questions\n\n"
        '- Write `<Decision id="D-109" />` on its own line.\n'
        "- Example code block:\n"
        "  ```md\n"
        '  - <Decision id="D-109" />\n'
        "  ```\n\n"
        '<Decision id="D-109" />\n'
    )
    errors = [i for i in check_page(clean, page_kind="plans", slug="rollout-plan") if i.level == "error"]
    assert errors == []


def test_standalone_decision_immediately_after_list_passes() -> None:
    clean = (
        "---\n"
        "title: Rollout plan\n"
        "section: plans\n"
        "plugins: [action-board]\n"
        "---\n\n"
        "## Goal\n\n"
        "Ship cleanly.\n\n"
        "- First item\n"
        "- Second item\n"
        '<Decision id="D-109" />\n'
    )
    errors = [i for i in check_page(clean, page_kind="plans", slug="rollout-plan") if i.level == "error"]
    assert errors == []


def test_save_refuses_decision_inside_list_item(project: str) -> None:
    created_decision = _ok(
        "projects.action_decision_create",
        {
            "project_id": project,
            "title": "Pick rollout mode",
            "options": [{"label": "Canary"}, {"label": "Full"}],
        },
    )
    ref = created_decision["ref"]
    bad_plan = (
        "---\n"
        "title: Rollout decision plan\n"
        "section: plans\n"
        "plugins: [action-board]\n"
        "---\n\n"
        "## Goal\n\n"
        "Ship safely.\n\n"
        "## Open questions\n\n"
        f'- <Decision id="{ref}" />\n'
    )
    refused = _bridge(
        "projects.project_doc_write",
        {"project_id": project, "kind": "plans", "content": bad_plan, "create_only": True},
    )
    assert refused["ok"] is False
    assert HINT in refused["error"]

    good_plan = bad_plan.replace(f'- <Decision id="{ref}" />', f'<Decision id="{ref}" />')
    saved = _ok(
        "projects.project_doc_write",
        {"project_id": project, "kind": "plans", "content": good_plan, "create_only": True},
    )
    assert saved["slug"] == "rollout-decision-plan"


def test_nerve_center_starters_have_no_errors() -> None:
    starters_dir = Path(__file__).resolve().parents[6] / "docs" / "nerve-center" / "starters"
    assert starters_dir.is_dir()
    for path in sorted(starters_dir.glob("*.md")):
        errors = [
            i for i in check_page(path.read_text(encoding="utf-8"), starter_id=path.stem)
            if i.level == "error"
        ]
        assert errors == [], (path.name, errors)
