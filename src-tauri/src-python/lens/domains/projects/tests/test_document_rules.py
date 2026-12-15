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


EXAMPLE_HEADER = "---\ntemplate: note\nplugins: [NerveCenter, Nexus]\nexample: true\n---\n# Agent identities\n"
STEPS = '<NerveCenter.Steps items={[\n ["Open the plan", "Read the author."],\n ["Switch", "Check again."]\n]} />'
MAP = '<Nexus.IdentityMap example={"Timber"} sessions={["Session A", "Session B"]} />'
REFERENCE = '<NerveCenter.Reference title={"A > B"} section={"Plans"} />'


def test_reader_and_checker_agree_on_multiline_component_examples():
    page = EXAMPLE_HEADER + "\n".join((MAP, STEPS, REFERENCE))
    assert not issues(page)
    assert not issues(page.replace("\n", "\r\n"))
    [problem] = issues(page + "\n<Unregistered />")
    assert problem.line == 13 and problem.rule == "component"
    assert not issues(EXAMPLE_HEADER + "```md\n<NerveCenter.Steps items={bad} />\n```")


@pytest.mark.parametrize("body", [
    MAP.replace('{"Timber"}', '{name()}'),
    MAP.replace('{"Timber"}', '{"Timber"} example={"second"}'),
    MAP.replace('{"Timber"}', '{"Timber"}onclick={1}'),
    MAP.replace("Session B", " "),
    MAP.replace('["Session A", "Session B"]', '["Session A"]'),
    STEPS.replace('"Switch"', 'false'),
    STEPS.replace('"Switch"', '"\\ud800"'),
    STEPS.replace('Open the plan', 'a' * 121),
    STEPS.replace('items={', 'items={' + ' ' * 16384),
    REFERENCE.replace('section=', 'other='),
    REFERENCE.replace('title=', 'version={1} title='),
    REFERENCE.replace('/>', '></NerveCenter.Reference>'),
    REFERENCE + " extra",
    "text " + REFERENCE,
    "<WhatChanged>\n" + STEPS + "\n</WhatChanged>",
])
def test_bad_document_examples_do_not_grant_code_or_extra_props(body):
    assert issues(EXAMPLE_HEADER + body)


def test_document_examples_require_exact_provider_and_template_permission():
    assert issues(EXAMPLE_HEADER.replace("example: true", "") + MAP)[0].rule == "component"
    assert issues(EXAMPLE_HEADER.replace("Nexus", "nexus") + MAP)[0].rule == "plugins"
    assert issues(EXAMPLE_HEADER.replace("NerveCenter", "other") + STEPS)[0].rule == "plugins"
    limited = EXAMPLE_HEADER.replace("example: true", "allowed_components: [NerveCenter.Steps]")
    assert not issues(limited + STEPS)
    assert issues(limited + REFERENCE)[0].rule == "component"


PLUGIN_HEADER = "---\nplugins: [lens.nexus]\n---\n# Overview\n"
PLUGIN_TAG = "lens.plugins.nexus.agent-activity"
PLUGIN_BLOCK = ":::" + PLUGIN_TAG + "\nversion: 1\nlimit: 20\nstate: working\nperiod: now\n:::"


@pytest.mark.parametrize("state", ["all", "online", "working", "idle", "waiting"])
def test_pinned_plugin_block_accepts_live_state_and_limit_boundaries(state):
    page = PLUGIN_HEADER + PLUGIN_BLOCK.replace("working", state)
    assert not issues(page, strict=True)
    assert not issues(page.replace("20", "1").replace("\n", "\r\n"))
    assert not issues(PLUGIN_HEADER + ":::" + PLUGIN_TAG + "\nversion: 1\n:::")


def test_plugin_handles_declare_the_exact_provider_and_observe_template_restrictions():
    page = PLUGIN_HEADER + PLUGIN_BLOCK
    for name in ("Nexus", "nexus", "lens.other", ""):
        [problem] = issues(page.replace("lens.nexus", name))
        assert problem.rule == "plugins" and problem.line == 5
    limited = page.replace("plugins:", "allowed_components: [BottomLine]\nplugins:")
    assert issues(limited)[0].rule == "component"
    assert not issues(limited.replace("BottomLine", PLUGIN_TAG))
    other = page.replace("lens.nexus", "lens.other-plugin").replace(PLUGIN_TAG, "lens.plugins.other-plugin.team-summary")
    assert not issues(other)
    for handle in ("agent.Activity", "agent--activity", "agent_activity", "agent-", "x" * 65):
        assert issues(page.replace("agent-activity", handle))[0].rule == "component"


@pytest.mark.parametrize("field", [
    "version: 1", "limit: 0", "limit: 21", "limit: 02", "period: 24h", "state: offline",
    "state: [all]", "state: {value: online}", "  state: all", "state: ${x}", "project: other",
    "provider: nexus", "title: hello", "constructor: x", "__proto__: x", '<Decision id="D-1" />',
])
def test_invalid_plugin_field_never_becomes_a_nested_tag(field):
    page = PLUGIN_HEADER + ":::" + PLUGIN_TAG + "\nversion: 1\n" + field + "\n:::\nAfter"
    [problem] = issues(page, resolve_ref=lambda _: pytest.fail("must stay inert"))
    assert problem.line == 7 and problem.rule == "props"


def test_plugin_block_requires_a_version_and_its_own_closing_line():
    page = PLUGIN_HEADER + PLUGIN_BLOCK
    assert issues(page.replace("version: 1\n", ""))[0].rule == "version"
    assert issues(page.replace("version: 1", "version: 2"))[0].line == 6
    assert issues(page[:-3])[0].line == 5
    assert issues(PLUGIN_HEADER + "<Timeline>\n" + PLUGIN_BLOCK + "\n</Timeline>")[0].line == 6
    nested = PLUGIN_HEADER + ":::" + PLUGIN_TAG + "\nversion: 1\n" + PLUGIN_BLOCK + "\n:::\n"
    assert [i.line for i in issues(nested + PLUGIN_BLOCK + "\n<Unknown />")] == [7, 20]


def test_plugin_examples_remain_text_and_do_not_grant_permission():
    examples = ("Example :::" + PLUGIN_TAG + "\n~~~~md\n~~~\n" + PLUGIN_BLOCK + "\n~~~~\n"
                + "\n".join("    " + line for line in PLUGIN_BLOCK.splitlines()))
    assert not issues(examples)


LOCAL_OPEN = '<PageComponent name="Handoff" version="1" source="page" inputs="agent,task">'
LOCAL_LINE = '  <BottomLine text="{{agent}} owns {{task}}" />'
LOCAL_DEF = "\n".join([LOCAL_OPEN, LOCAL_LINE, "  <StageTrack />", "</PageComponent>"])
LOCAL_USE = '<Local name="Handoff" version="1" agent="Timber" task="the reader" />'


def test_page_local_composition_is_scoped_to_one_page_and_supports_reuse():
    page = "# Handoff\n" + LOCAL_DEF + "\n" + LOCAL_USE + "\n" + LOCAL_USE.replace("Timber", "Triage")
    assert not issues(page, strict=True)
    reordered = page.replace(LOCAL_OPEN, '<PageComponent source="page" inputs="agent, task" version="1" name="Handoff">')
    reordered = reordered.replace(LOCAL_USE, '<Local task="reader" agent="Timber" version="1" name="Handoff" />')
    assert not issues(reordered.replace("\n", "\r\n"), strict=True)
    assert issues(LOCAL_USE)[0].line == 1
    assert issues(LOCAL_USE + "\n" + LOCAL_DEF)[0].rule == "component"
    assert issues(LOCAL_DEF + "\n" + LOCAL_DEF)[0].line == 5
    assert not issues("```md\n" + LOCAL_USE + "\n" + LOCAL_DEF + "\n```")
    assert not issues("See `" + LOCAL_USE + "` for an example.")


def test_page_local_composition_is_bounded_and_observes_allowed_components():
    keys = list("abcdefgh")
    start = LOCAL_OPEN.replace("agent,task", ",".join(keys))
    children = ['<BottomLine text="{{' + key + '}}" />' for key in keys]
    use = '<Local name="Handoff" version="1" ' + " ".join(f'{k}="value"' for k in keys) + " />"
    full = "\n".join([start, *children, "</PageComponent>", use])
    assert not issues(full)
    assert issues(full.replace("</PageComponent>", "<StageTrack />\n</PageComponent>"))[0].line == 1
    assert issues(start + "\n</PageComponent>")[0].line == 1
    limited = "---\nallowed_components: [PageComponent, Local, BottomLine]\n---\n"
    assert not issues(limited + full)
    assert issues(limited + LOCAL_DEF)[0].line == 6
    assert issues(limited.replace("PageComponent, ", "") + full)[0].line == 4


@pytest.mark.parametrize("start", [
    LOCAL_OPEN.replace("Handoff", "handOff"),
    LOCAL_OPEN.replace("Handoff", "X" * 49),
    LOCAL_OPEN.replace("Handoff", "Nexus.Handoff"),
    LOCAL_OPEN.replace('version="1"', 'version="2"'),
    LOCAL_OPEN.replace('version="1"', ''),
    LOCAL_OPEN.replace('source="page"', 'source="nexus"'),
    LOCAL_OPEN.replace('source="page"', 'source="page" source="page"'),
    LOCAL_OPEN.replace('source="page"', 'source={page}'),
    LOCAL_OPEN.replace('source="page"', "source='page'"),
    LOCAL_OPEN.replace('source="page"', ''),
    LOCAL_OPEN.replace('source="page"', 'source="page" onclick="go()"'),
    LOCAL_OPEN.replace("agent,task", "agent,agent"),
    LOCAL_OPEN.replace("agent,task", "agent,task,"),
    LOCAL_OPEN.replace("agent,task", "agent,task,unused"),
    LOCAL_OPEN.replace("agent,task", "a,b,c,d,e,f,g,h,i"),
    LOCAL_OPEN.replace("agent,task", "agent,Task"),
    LOCAL_OPEN.replace("agent,task", "agent,task-id"),
    LOCAL_OPEN.replace("agent,task", "agent," + "t" * 33),
    *(LOCAL_OPEN.replace("agent,task", "agent," + name) for name in ("name", "source", "version", "inputs")),
])
def test_page_local_definition_requires_a_unique_bounded_input_contract(start):
    assert issues(LOCAL_DEF.replace(LOCAL_OPEN, start))[0].line == 1


@pytest.mark.parametrize("child", [
    '<Decision id="D-1" />', LOCAL_USE, LOCAL_OPEN, 'import data from "elsewhere"',
    '<CodeTrace path="test.py" />', '<StageTrack current="2" />', "<StageTrack></StageTrack>",
    '<BottomLine text="{{unknown}}" />', '<BottomLine text="{user}" />', '<BottomLine text={run()} />',
    '<BottomLine text="${{agent}}" />', '<BottomLine text="`call()`" />', '<BottomLine text=" " />',
    '<BottomLine text="' + "x" * 257 + '" />', '<BottomLine text="x" text="y" />',
    '<BottomLine text="x" onclick="go()" />', '<BottomLine text="<script>" />',
    ':::lens.plugins.nexus.agent-activity', "", LOCAL_LINE + " extra",
])
def test_page_local_body_rejects_code_actions_and_nested_markup_on_the_source_line(child):
    page = "---\nplugins: [action-board]\n---\n# Page\n" + LOCAL_DEF.replace(LOCAL_LINE, child)
    assert issues(page, strict=True, resolve_ref=lambda _: pytest.fail("must stay inert"))[0].line == 6


@pytest.mark.parametrize("bad", [
    LOCAL_USE.replace('agent="Timber"', ''),
    LOCAL_USE.replace("Timber", ""),
    LOCAL_USE.replace("Timber", "x" * 257),
    LOCAL_USE.replace("Timber", "{{task}}"),
    LOCAL_USE.replace("Timber", "<Ticket />"),
    LOCAL_USE.replace('agent="Timber"', 'agent="Timber" agent="Other"'),
    LOCAL_USE.replace('agent="Timber"', 'agent="Timber" extra="x"'),
    LOCAL_USE.replace('agent="Timber"', 'agent={getName()}'),
    LOCAL_USE.replace('version="1"', 'version="2"'),
    LOCAL_USE.replace("Handoff", "Other"),
    LOCAL_USE.replace("/>", "></Local>"),
    LOCAL_USE + " more",
])
def test_page_local_use_requires_exact_version_and_plain_values(bad):
    assert issues(LOCAL_DEF + "\n" + bad)[0].line == 5


def test_page_local_tags_stand_alone_and_never_hide_invalid_nested_calls():
    assert issues(LOCAL_DEF.replace("</PageComponent>", ""))[0].line == 1
    assert issues("<Timeline>\n" + LOCAL_DEF + "\n</Timeline>")[0].line == 2
    assert issues(LOCAL_DEF + "\n<Timeline>\n" + LOCAL_USE + "\n</Timeline>")[0].line == 6
    assert issues(LOCAL_DEF + "\nPrefix " + LOCAL_USE)[0].line == 5
