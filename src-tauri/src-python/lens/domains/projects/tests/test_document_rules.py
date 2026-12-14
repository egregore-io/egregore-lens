"""T-1104. Context supplied to the shared parser contains no mutable state."""
import pytest

def issues(content, **kwargs):
    from lens.project_document_rules import check_page
    return check_page(content, **kwargs)


def test_components_in_examples_do_not_execute_or_require_plugins():
    assert not issues('# Demo\n\n```mdx\n<Decision id="D-12" />\n```\n')
    missing = issues('---\ntemplate: note\n---\n# Demo\n\n<Decision id="D-12" />')
    assert any(i.line == 6 and "action-board" in i.message for i in missing)


def test_code_trace_bounds_use_the_selected_repo(tmp_path):
    a, b = tmp_path/"a", tmp_path/"b"
    a.mkdir(); b.mkdir()
    (a/"src.py").write_text("one\ntwo\n")
    (b/"src.py").write_text("one\n")
    doc = '# Demo\n<CodeTrace source="a" path="src.py" start="1" end="2" />'
    assert not issues(doc, sources={"a":a, "b":b})
    for bad in [doc.replace('source="a"', ''), doc.replace('source="a"', 'source="b"'),doc.replace('src.py','../b/src.py')]:
        assert issues(bad, sources={"a":a, "b":b})


@pytest.mark.parametrize("body", [
    '<Timeline onclick="x" />',
    '<Timeline>\n12:00 | waiting\n',
    '<Ticket id="T-0" />',
    '<Ticket id={x} />',
    '<NotReviewed />',
    '<script>alert(1)</script>',
    'import X from "module"',
])
def test_bad_mdx_inputs_are_refused(body):
    problems = issues("---\ntemplate: note\nplugins: [action-board]\n---\n# Demo\n"+body)
    assert any(p.level=="error" and p.line>=6 for p in problems)


def test_ticket_and_update_limits():
    from lens.project_document_rules import check_message
    assert check_message("ticket", "T-14 src/a.ts")
    assert check_message("update", "URGENT")
    assert check_message("update", "test " * 121)
    assert not [x for x in check_message("update", "T-9\n" + "word "*121 + " [notes](docs/report.md)") if x.level=="error"]


def test_template_sections_and_non_executing_examples():
    problems = issues("---\ntemplate: plan\n---\n# Goals\n\n" + "| A | B |\n| --- | --- |\n|one|")
    assert any("Tasks" in x.message and x.rule == "sections" for x in problems)
    assert any(x.line == 8 and x.rule == "table" for x in problems)
    assert not issues('---\ntemplate: note\n---\n# Example\n\nUse `<Other />` in code.\n')


def test_referenced_tickets_are_checked_by_the_project_resolver():
    page = '---\ntemplate: note\nplugins: [action-board]\n---\n# Plan\n<Ticket id="T-12" />'
    assert not issues(page, resolve_ref=lambda ref: ref == 'T-12')
    assert any(i.rule == "reference" for i in issues(page, resolve_ref=lambda _: False))


def test_hook_and_staged_checks_use_different_snapshots(tmp_path):
    from pathlib import Path
    import subprocess
    import sys
    checker = Path(__file__).resolve().parents[3] / 'project_document_rules.py'
    subprocess.run(["git", "init", "-q"], cwd=tmp_path, check=True)
    bad = "---\ntemplate: note\n---\n# Draft\n<Unknown />"
    doc = tmp_path/"doc.md"
    doc.write_text(bad)
    subprocess.run(["git", "add", "doc.md"], cwd=tmp_path, check=True)
    doc.write_text("# Fixed")
    def run(*args):
        return subprocess.run([sys.executable, str(checker), *args], cwd=tmp_path, capture_output=True, text=True)
    result = run("--staged")
    assert result.returncode and "doc.md:5" in result.stderr
    assert run("--post-write", "doc.md").stderr == ""
    doc.write_text(bad)
    result = run("--post-write", "doc.md")
    assert result.returncode == 0 and "doc.md:5" in result.stderr
    assert doc.read_text() == bad


def test_cli_agent_save_has_explicit_project_and_guard(capsys):
    from lens.tests.test_lens_cli import execute
    calls = execute(
        ["save", "p", "plans", "the-plan", "--create-only", "--who", "Timber"],
        replies=[("projects.project_doc_write", {"path": "plans/the-plan.md", "sha256": "1"*64})],
        stdin="# The plan", noun="page",
    )
    assert calls == [("projects.project_doc_write", dict(project_id="p", kind="plans", slug="the-plan",
                                                         author="Timber", content="# The plan", create_only=True))]
    assert "plans/the-plan.md" in capsys.readouterr().out


def test_cli_advisory_and_rejection_before_save(capsys):
    from lens.tests.test_lens_cli import execute, ticket
    from lens.cli import CliError
    with pytest.raises(CliError, match="urgency"):
        execute(["update", "T-12", "Urgent!", "--who", "Timber"], replies=[("projects.ref_lookup", {"task": ticket()})])
    execute(["update", "T-12", "ask Ana for ticket 32", "--who", "Timber"],
            replies=[("projects.ref_lookup", {"task": ticket()}), ("projects.action_item_update_add", {})])
    output = capsys.readouterr().err
    assert "mentions" in output and "prefix" in output


def test_turnover_checks_live_links():
    from lens.domains.board import store
    board = store.create_item(title="Feedback on a ticket", item_type="ticket")
    review = store.start_review_round(item_id=board["id"], pin="source")
    assert {n["rule"] for n in review["documentChecks"]} == {"tests", "docs"}


def test_component_restrictions_and_repeat_props():
    plan = '---\ntemplate: proposal\nallowed_components: [BottomLine]\nrequired_sections: [Answer]\n---\n# Draft\n<Timeline />'
    assert {problem.rule for problem in issues(plan)} == {"component", "sections"}
    assert any(i.rule == "props" for i in issues('<BottomLine text="a" text="b" />'))
    assert any(i.rule == "version" for i in issues('<BottomLine version="9" />'))


def test_empty_template_list_has_a_readable_error():
    assert issues("---\ntemplate: []\n---\n# Draft\n")[0].rule == "template"


def test_post_write_can_read_harness_event_without_blocking(tmp_path, capsys, monkeypatch):
    from io import StringIO
    import json
    from lens.project_document_rules import main
    path = tmp_path / "plan.md"
    path.write_text("---\ntemplate: plan\n---\n# Draft\n")
    monkeypatch.setattr("sys.stdin", StringIO(json.dumps({"tool_input": {"file_path": str(path)}})))
    assert main(["--post-write"]) == 0
    assert "Tasks" in capsys.readouterr().err


def test_same_named_repositories_need_a_specific_root(tmp_path, capsys):
    from lens.project_document_rules import main
    a, b = tmp_path / "a" / "src", tmp_path / "b" / "src"
    doc = tmp_path / "doc.md"
    for path in (a, b):
        path.mkdir(parents=True)
        (path / "one.py").write_text("one\n")
    page = '# Sources\n<CodeTrace source="src" path="one.py" start="1" end="1" />'
    doc.write_text(page)
    args = ["--source", str(a), "--source", str(b), str(doc)]
    assert main(args) == 1
    assert "range" in capsys.readouterr().err
    doc.write_text(page.replace('source="src"', f'source="{a}"'))
    assert main(args) == 0


def test_offline_hook_accepts_the_same_starters_as_the_lens_writer(tmp_path, capsys):
    from lens.domains.projects.page_templates import BUILT_IN_TEMPLATE_DIR
    from lens.project_document_rules import main
    assert main(list(map(str, BUILT_IN_TEMPLATE_DIR.glob('*.md')))) == 0
    assert capsys.readouterr().err == ""
