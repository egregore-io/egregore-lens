"""Exercise plan corrections through the CLI and the isolated Board dispatcher."""
import io
import json

import pytest

from lens import cli
from lens.domains.comments.service import CommentsService
from lens.project_decision_links import link_decisions
from lens.domains.projects.tests.test_action_decisions import (
    _FakeHandle, _answer, _dispatch, _list, _project, _run, events,
)

SOURCE = """# Pilot

## Decisions for our first review

| Question | Original proposal |
|---|---|
""" + "".join(f"| Question {i}? | Proposal {i}. |\n" for i in range(6))


class Client:
    def __init__(self):
        CommentsService()
        self.calls = []
        self.interrupt = False

    async def invoke(self, command, args):
        from lens.runtime.command import dispatch
        self.calls.append(command)
        if self.interrupt and command == "projects.project_doc_write":
            raise RuntimeError("interrupted")
        if command == "projects.action_decisions_list":
            args = {**args, "limit": 2}  # exercise pagination
        return (await dispatch(command, args, _FakeHandle())).model_dump()


def test_link_reorder_and_retry(events, tmp_path, capsys):
    target = {"project_id": _project().id, "kind": "plans", "slug": "pilot"}
    saved = _dispatch("projects.project_doc_write", {**target, "content": SOURCE, "create_only": True})
    client = Client()

    def correct(base):
        args = cli.parser().parse_args([
            "--home", str(tmp_path), "projects", "page", "link-decisions", target["project_id"],
            target["slug"], "--expected-sha256", base,
        ])
        capsys.readouterr()
        args.caller = cli.Caller("a_writer", "writer", "s_writer", "agent")
        _run(cli.execute(args, client, io.StringIO()))
        return json.loads(capsys.readouterr().out)

    with pytest.raises(ValueError, match="changed"):
        correct("0" * 64)
    assert not _list().decisions
    client.interrupt = True
    with pytest.raises(RuntimeError, match="interrupted"):
        correct(saved.sha256)
    client.interrupt = False
    assert len(_list().decisions) == 6
    first = correct(saved.sha256)
    assert first["changed"] and len(first["decisions"]) == 6
    first_id = first["decisions"][0]["id"]
    _answer(first_id, 1, "change", text="Keep this ruling")
    frozen = _list().decisions
    assert not correct(first["sha256"])["changed"]
    linked = _dispatch("projects.project_doc_read", target)
    assert linked.decision_refs == [row["ref"] for row in first["decisions"]]
    lines = linked.content.splitlines(keepends=True)
    start = first["decisions"][0]["line"] - 1
    lines[start:start+6] = reversed(lines[start:start+6])
    reordered = _dispatch("projects.project_doc_write", {
        **target, "content": "".join(lines), "expected_sha256": linked.sha256,
    })
    again = correct(reordered.sha256)
    assert not again["changed"]
    assert [r["id"] for r in again["decisions"]] == [r["id"] for r in reversed(first["decisions"])]
    assert client.calls.count("projects.action_decision_create") == 6
    assert _list().decisions == frozen


@pytest.mark.parametrize("case, expected", [
    ("page owner", "agent-1"),
    ("explicit", "agent-3"),
    ("cleared", "agent-2"),
    ("duplicate label", "agent-2"),
    ("duplicate target", "agent-2"),
    ("stale recipient", "agent-2"),
    ("no link", "Tester"),
])
def test_new_decisions_bind_to_the_linked_file_owner_or_requester(events, tmp_path, case, expected):
    p = _project()
    target = {"project_id": p.id, "kind": "plans", "slug": "pilot"}
    saved = _dispatch("projects.project_doc_write", {
        **target, "content": "---\nowner: validator\n---\n" + SOURCE, "create_only": True,
    })
    client = Client()

    def link(agent, label, gateway="local", kind="nexus-agent"):
        identity = dict(project_id=p.id, kind=kind, source=gateway, target_id=agent)
        _dispatch("projects.add_project_runtime_link", {**identity, "metadata": {"label": label}})
        return identity

    if case != "no link":
        link("agent-1", "validator")
        link("agent-2", "tester")
        link("channel-1", "validator", kind="nexus-thread")
    if case == "duplicate label":
        link("agent-3", "VALIDATOR")
    if case == "duplicate target":
        link("agent-1", "different", "other")
    if case in ("explicit", "stale recipient", "cleared"):
        identity = link("agent-3", "Sam")
        if case == "stale recipient":
            identity["source"] = "old"
        owner = {"kind": "agent", "id": "Sam", "label": "Sam", "recipient": identity}
        _dispatch("comments.file_owner_set", {"path": saved.path, "owner": None if case == "cleared" else owner})

    _run(link_decisions(client, home=tmp_path, project=p.id, slug="pilot",
                        who="Tester", expected_sha256=saved.sha256))
    decisions = _list().decisions
    assert len(decisions) == 6
    assert {d.asker.id for d in decisions} == {expected}
    assert client.calls.count("comments.file_owner_get") == client.calls.count("projects.get_project") == 1
    if case == "no link":
        return
    decision = decisions[0]
    answered = _answer(decision.id, 1, "change", text="Approved").decision
    message = _dispatch("projects.action_decision_outcome_prepare", {
        "id": decision.id, "expected_revision": answered.revision,
        "recipient": dict(project_id=p.id, kind="nexus-agent", source="local", target_id=expected),
    })
    assert message.recipient.target_id == expected
