"""The CLI checker follows settled bytes independently of how the page was saved."""
import os
import subprocess
import sys

import pytest

from lens.project_document_rules import check_page
from lens.project_document_watch import PageChecks

BAD = "---\ntemplate: note\n---\n# Plan\n| Field | Value |\n| --- | --- |\n| Agent |\n"
GOOD = BAD.replace("| Agent |", "| Agent | Tester |")


@pytest.fixture()
def home(tmp_path):
    path = tmp_path / "project"
    (path / "docs").mkdir(parents=True)
    return path


def test_writes_without_tool_paths_match_lens_save_diagnostics(home):
    from lens.domains.projects.docs import ProjectPageRefused, _validate_page_text

    with pytest.raises(ProjectPageRefused) as refused:
        _validate_page_text("test-project", BAD)
    expected = check_page(BAD)
    assert len(expected) == 1 and expected[0].line == 7
    assert str(expected[0]) in str(refused.value)
    checks = PageChecks(home)
    assert not checks.poll(now=0)
    path = home / "docs/example.md"
    subprocess.run([sys.executable, "-I", "-c", "import pathlib,sys; pathlib.Path(sys.argv[1]).write_text(sys.argv[2])",
                    str(path), BAD], check=True)
    subprocess.run(["sh", "-c", 'printf "%s" "$1" > "$2"', "sh", BAD, str(home / "docs/shell.md")], check=True)
    (home / "incoming").write_text(BAD)
    (home / "incoming").replace(home / "docs/moved.md")
    assert not checks.poll(now=1)
    assert not checks.poll(now=2.99)
    results = checks.poll(now=3)
    assert {r.path for r in results} == {"docs/example.md", "docs/shell.md", "docs/moved.md"}
    assert all(list(r.issues) == expected for r in results)
    assert not checks.poll(now=9)
    assert path.read_text() == BAD


def test_partial_replacement_and_missed_changes(home):
    checks = PageChecks(home)
    path = home / "docs/example.md"
    path.write_text(BAD)
    assert not checks.poll(now=0)
    temp = path.with_suffix(".tmp")
    temp.write_text(GOOD)
    temp.replace(path)
    assert not checks.poll(now=1)
    assert not checks.poll(now=2.5)
    [fixed] = checks.poll(now=3)
    assert not fixed.issues
    assert not checks.poll(now=6)
    old = path.stat()
    path.write_text(GOOD.replace("Tester", "Operator"))
    os.utime(path, ns=(old.st_atime_ns, old.st_mtime_ns))
    assert not checks.poll(now=8)
    [revised] = checks.poll(now=10)
    assert revised.sha256 != fixed.sha256
    path.unlink()
    assert not checks.poll(now=15)
    path.write_text(BAD)
    assert not checks.poll(now=16)
    assert checks.poll(now=18)[0].issues


def test_no_read_outside_selected_folders_and_no_publication(home):
    external = home.parent / "external.md"
    external.write_text(BAD)
    (home / "docs/link.md").symlink_to(external)
    (home / "docs/hard.md").hardlink_to(external)
    (home / "reports").symlink_to(home.parent)
    (home / "docs/nested").mkdir()
    (home / "plans").mkdir()
    for path in ("outside.md", "docs/.hidden.md", "plans/index.md", "docs/nested/sample.md"):
        (home / path).write_text(BAD)
    os.mkfifo(home / "docs/pipe.md")
    checks = PageChecks(home)
    assert not checks.poll(now=0)
    assert not checks.poll(now=2)
    assert not (home / ".git").exists()
    home.rename(home.with_name("previous"))
    home.mkdir()
    with pytest.raises(OSError, match="replaced"):
        checks.poll(now=4)


def test_non_text_and_template_feedback(home):
    (home / "docs/binary.md").write_bytes(b"\xff\x00")
    (home / "templates").mkdir()
    (home / "templates/custom.md").write_text("Missing heading")
    checks = PageChecks(home)
    assert not checks.poll(now=0)
    assert {i.rule for result in checks.poll(now=2) for i in result.issues} == {"encoding", "title"}


def test_replacing_a_page_with_identical_bytes_does_not_repeat_diagnostics(home):
    path = home / "docs/example.md"
    path.write_text(BAD)
    checks = PageChecks(home)
    assert not checks.poll(now=0)
    assert len(checks.poll(now=2)) == 1
    temp = home / "replacement"
    temp.write_text(BAD)
    temp.replace(path)
    assert not checks.poll(now=4)
    assert not checks.poll(now=6)


def test_feedback_only_contains_the_checked_revision_and_bounded_guidance(home):
    import hashlib
    from lens.project_document_rules import Issue
    from lens.project_document_watch import PageCheck

    path = home / "docs/plan.md"
    path.write_text(BAD)
    checks = PageChecks(home)
    assert not checks.poll(now=0)
    [result] = checks.poll(now=2)
    payload = result.diagnostic()
    assert payload["base_sha256"] == hashlib.sha256(path.read_bytes()).hexdigest()
    [issue] = payload["issues"]
    assert issue["rule"] == "table" and issue["line"] == 7
    assert "2 cells" in issue["correction"]
    assert not check_page("# Table\n" + issue["example"])
    assert issue["guide_ref"].endswith("#write-the-source")
    assert set(payload) == {"base_sha256", "path", "issues", "truncated"}
    many = PageCheck(result.path, result.sha256, (Issue("markup", 2, "x" * 600),) * 25).diagnostic()
    assert many["truncated"] and len(many["issues"]) == 20
    assert len(many["issues"][0]["correction"]) == 512
    path.write_text(GOOD)
    assert not checks.poll(now=3)
    [fixed] = checks.poll(now=5)
    assert fixed.sha256 != result.sha256
    assert fixed.diagnostic()["issues"] == []
    assert not checks.poll(now=10)
