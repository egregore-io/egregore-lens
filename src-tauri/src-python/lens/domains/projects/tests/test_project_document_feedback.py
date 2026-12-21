"""Offline Codex PostToolUse fixtures. No hook registration, remote messages or live project."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys

import pytest

from lens.project_document_feedback import feedback
from lens.project_document_watch import PageChecks

BAD = "# Plan\n\n| Field | Value |\n| --- | --- |\n| Agent |\n"
GOOD = BAD.replace("| Agent |", "| Agent | Tester |")
PAGE = "plans/identities.md"


@pytest.fixture
def home(tmp_path, monkeypatch):
    monkeypatch.setenv("LENS_DATA_HOME", str(tmp_path / "profile"))
    project = tmp_path / "project"
    (project / "plans").mkdir(parents=True)
    (project / PAGE).write_text(BAD)
    return project


def _event(home, path=PAGE, content=BAD):
    # Shape and exact receipt from Codex core/tests/suite/hooks.rs
    # post_tool_use_records_additional_context_for_apply_patch.
    lines = "".join("+" + line + "\n" for line in content.splitlines())
    patch = f"*** Begin Patch\n*** Add File: {path}\n{lines}*** End Patch"
    receipt = {"output": f"Success. Updated the following files:\nA {path}\n",
               "metadata": {"exit_code": 0, "duration_seconds": 0.03}}
    return {
        "hook_event_name": "PostToolUse", "tool_name": "apply_patch", "cwd": str(home),
        "session_id": "writer-session", "turn_id": "writer-turn", "tool_use_id": "apply-call",
        "tool_input": {"command": patch}, "tool_response": json.dumps(receipt),
    }


def _update(home, hunk, path=PAGE):
    event = _event(home, path)
    event["tool_input"] = {"command": f"*** Begin Patch\n*** Update File: {path}\n{hunk}\n*** End Patch"}
    event["tool_response"] = json.dumps({
        "output": f"Success. Updated the following files:\nM {path}\n",
        "metadata": {"exit_code": 0},
    })
    return event


def test_cli_update_deduplication_and_correction(home):
    cli = Path(__file__).resolve().parents[3] / "cli.py"

    def run(event):
        result = subprocess.run(
            [sys.executable, "-I", "-S", str(cli), "projects", "page", "check", "--feedback-home", str(home)],
            input=json.dumps(event), cwd=home, capture_output=True, text=True, check=True, timeout=10,
        )
        assert result.stderr == ""
        return result.stdout

    context = "@@\n # Plan\n \n | Field | Value |\n | --- | --- |\n"
    event = _update(home, context + "-| Agent | Tester |\n+| Agent |\n*** End of File")
    output = json.loads(run(event))["hookSpecificOutput"]
    assert output["hookEventName"] == "PostToolUse"
    record = json.loads(output["additionalContext"].split("\n", 1)[1])
    assert record["base_sha256"] == hashlib.sha256(BAD.encode()).hexdigest()
    assert record["issues"][0]["line"] == 5
    assert "2 cells" in record["issues"][0]["correction"]
    assert "example" in record["issues"][0]
    assert run(event) == ""  # Separate process reads the same temporary profile.
    assert run(_event(home)) == ""  # Same revision delivered through Add File.

    (home / PAGE).write_text(GOOD)
    correction = _update(home, context + "-| Agent |\n+| Agent | Tester |")
    correction["tool_use_id"] = "fix-call"
    assert run(correction) == ""
    assert run(event) == ""
    assert (home / PAGE).read_text() == GOOD
    markers = list((home.parent / "profile/cache/page-feedback").iterdir())
    assert len(markers) == 1 and markers[0].stat().st_size == 0


@pytest.mark.parametrize("hunk", [
    "@@\n-| Agent | Tester |\n+| Agent |\n*** End of File",
    "@@\n # Plan\n-\n+",
    "@@\n # Plan\n \n | Field | Value |\n | --- | --- |\n | Agent |",
    "@@\n # Plan\n \n@@\n | Field | Value |\n | --- | --- |\n+| Agent |",
    "*** Move to: plans/moved.md\n@@\n+# Plan\n+\n+| Field | Value |\n+| --- | --- |\n+| Agent |",
    "@@\n-# Original\n+# Wrong\n+\n+| Field | Value |\n+| --- | --- |\n+| Agent |",
])
def test_update_refuses_incomplete_or_ambiguous_evidence(home, hunk):
    assert feedback(home, _update(home, hunk)) is None
    assert feedback(home, _event(home)) is not None


def test_update_keeps_old_text_page_body_and_untrusted_names_private(home):
    page = "# Draft\n<SecretIdentifier />\nAdditional private text.\n"
    (home / PAGE).write_text(page)
    hunk = "@@\n-Private previous text.\n+# Draft\n+<SecretIdentifier />\n+Additional private text."
    event = _update(home, hunk)
    assert feedback(home, {**event, "tool_response": _event(home)["tool_response"]}) is None
    context = feedback(home, event)["hookSpecificOutput"]["additionalContext"]
    assert "private" not in context.lower() and "SecretIdentifier" not in context
    assert "reviewed component" in context and "writer-session" not in context


def test_only_the_invoking_writer_gets_guidance_for_checked_revision(home):
    event = _event(home)
    result = feedback(home, event)
    assert set(result) == {"hookSpecificOutput"}
    hook = result["hookSpecificOutput"]
    assert set(hook) == {"hookEventName", "additionalContext"}
    assert hook["hookEventName"] == "PostToolUse"
    assert "writer-session" not in hook["additionalContext"]
    payload = json.loads(hook["additionalContext"].split("\n", 1)[1])
    scanner = PageChecks(home)
    assert not scanner.poll(now=0)
    [checked] = scanner.poll(now=2)
    assert payload == checked.diagnostic()
    [issue] = payload["issues"]
    assert issue["line"] == 5 and "2 cells" in issue["correction"]
    assert issue["guide_ref"] and issue["example"]
    assert payload["base_sha256"] == hashlib.sha256(BAD.encode()).hexdigest()

    # Redelivery and another call with the same revision remain quiet.
    assert feedback(home, event) is None
    assert feedback(home, {**event, "tool_use_id": "second-call"}) is None
    assert (home / PAGE).read_text() == BAD
    (home / PAGE).write_text(GOOD)
    assert feedback(home, event) is None
    assert feedback(home, _event(home, content=GOOD)) is None
    changed = BAD.replace("# Plan", "# Revised plan")
    (home / PAGE).write_text(changed)
    assert feedback(home, _event(home, content=changed)) is not None


@pytest.mark.parametrize("patch", [
    {"session_id": ""}, {"turn_id": None}, {"tool_use_id": None}, {"cwd": "."},
    {"hook_event_name": "PreToolUse"}, {"tool_name": "Bash"},
    {"tool_input": {"file_path": PAGE}}, {"tool_response": "not JSON"},
    {"tool_response": None}, {"tool_response": '{"metadata":{"exit_code":0}}'},
])
def test_ambiguous_events_stay_silent_and_do_not_claim_a_revision(home, patch):
    assert feedback(home, {**_event(home), **patch}) is None
    assert feedback(home, _event(home)) is not None


def test_mismatched_receipt_partial_hunks_and_old_bytes_are_ignored(home):
    event = _event(home)
    response = event["tool_response"]
    for bad in (response.replace(PAGE, "plans/other.md"), response.replace("A plans/", "M plans/"),
                response.replace('"exit_code": 0', '"exit_code": 1')):
        assert feedback(home, {**event, "tool_response": bad}) is None
    patch = event["tool_input"]["command"]
    for bad in (patch.replace("Add File", "Update File"),
                patch.replace("*** End Patch", "*** Add File: docs/extra.md\n+data\n*** End Patch")):
        assert feedback(home, {**event, "tool_input": {"command": bad}}) is None
    assert feedback(home, _event(home, content=GOOD)) is None
    os.utime(home / PAGE, (1, 1))
    assert feedback(home, event) is None


@pytest.mark.parametrize("path", ["plans/index.md", "plans/.temp.md", "outside/other.md",
                                  "../other/home.md", "plans/deep/nested.md"])
def test_only_authorized_project_pages_can_emit_guidance(home, path):
    target = home / path
    target.parent.mkdir(exist_ok=True, parents=True)
    target.write_text(BAD)
    assert feedback(home, _event(home, path)) is None


def test_links_are_never_used_to_claim_another_writers_page(home):
    target = home / PAGE
    actual = target.rename(home.parent / "outside.md")
    target.symlink_to(actual)
    assert feedback(home, _event(home)) is None
    target.unlink()
    os.link(actual, target)
    assert feedback(home, _event(home)) is None


def test_template_checks_and_untrusted_headings(home):
    (home / "templates").mkdir()
    path = "templates/guide.md"
    content = "---\nrequired_sections: [private-heading-sentinel]\n---\nBody\n"
    (home / path).write_text(content)
    result = feedback(home, _event(home, path, content))
    context = result["hookSpecificOutput"]["additionalContext"]
    assert "private-heading-sentinel" not in context
    assert "required_sections" in context
    assert "Start the page with #" in context


def test_correction_calls_out_review_rows_once_without_leaking_the_question(home):
    content = "# Plan\n\n## Decisions\n\n| Question | Original proposal |\n|---|---|\n| Private question | Original response |\n"
    (home / PAGE).write_text(content)
    event = _event(home, content=content)
    guidance = feedback(home, event)["hookSpecificOutput"]["additionalContext"]
    assert "Private question" not in guidance and "Original response" not in guidance
    [issue] = json.loads(guidance.split("\n", 1)[1])["issues"]
    assert issue["line"] == 7 and "link-decisions" in issue["example"]
    assert feedback(home, event) is None
    linked = content.replace("proposal |", "proposal | Decision |").replace("|---|---|", "|---|---|---|").replace("response |", "response | D-1 |")
    (home / PAGE).write_text(linked)
    assert feedback(home, _event(home, content=linked)) is None
