"""The public CLI preserves attribution, concurrency checks and IPC ownership."""
import asyncio
import io
import json
import re
import sys
from types import SimpleNamespace

import pytest

from lens import cli


def ticket(number=12, **changes):
    item = dict(id=f"item-{number}", ref=f"T-{number}", title="Repair bridge",
                description="Current scope", status="todo", updatedAt=71,
                egregoreProjectId="project-1")
    item.update(changes)
    return item


class Client:
    binding = "pb1:chosen-home"

    def __init__(self, replies):
        self.replies = list(replies)
        self.calls = []

    async def invoke(self, method, args):
        self.calls.append((method, args))
        expected, result = self.replies.pop(0)
        assert method == expected
        if isinstance(result, Exception):
            raise result
        return result


def execute(words, replies=(), stdin="", noun="ticket"):
    client = Client(replies)
    args = cli.parser().parse_args(["projects", noun, *words])
    asyncio.run(cli.execute(args, client, io.StringIO(stdin)))
    assert not client.replies
    return client.calls


@pytest.mark.parametrize("noun,words", [
    ("ticket", ["list", "--all", "--status", "todo", "--assignee", "Timber", "--limit", "3"]),
    ("ticket", ["show", "T-12", "--updates", "0"]),
    ("ticket", ["search", "bridge repair", "--all", "--limit", "2"]),
    ("ticket", ["update", "T-12", "working", "--kind", "started", "--who", "Timber"]),
    ("ticket", ["status", "T-12", "in_review", "--who", "Timber"]),
    ("ticket", ["describe", "T-12", "--who", "Timber"]),
    ("ticket", ["title", "T-12", "New title", "--who", "Timber"]),
    ("ticket", ["assign", "T-12", "Owner", "--who", "Timber"]),
    ("ticket", ["link", "T-12", "blocks", "T-13", "--who", "Timber"]),
    ("ticket", ["create", "--title", "New work", "--label", "one", "--label", "two",
                "--assignee", "Owner", "--priority", "high", "--status", "backlog", "--force", "--who", "Timber"]),
    ("thread", ["history", "T-12/TH-2"]),
    ("thread", ["reply", "T-12/TH-2", "--who", "Timber"]),
])
def test_public_command_grammar(noun, words, tmp_path):
    args = cli.parser().parse_args(["--home", str(tmp_path), "projects", noun, *words])
    assert (args.home, args.plugin, args.noun, args.verb) == (tmp_path, "projects", noun, words[0])


@pytest.mark.parametrize("words", [
    ["status", "T-12", "invented"], ["update", "T-12", "text", "--kind", "invented"],
    ["list", "--limit", "-1"], ["search", "  "], ["create", "--title", "  "],
])
def test_invalid_flags_are_refused(words):
    with pytest.raises(SystemExit) as error:
        cli.parser().parse_args(["projects", "ticket", *words])
    assert error.value.code == 2


@pytest.mark.parametrize("who", [None, " ", "x" * 121, "Timber\nOther", "Timber\x7f"])
def test_invalid_attribution_fails_before_connecting(monkeypatch, who, capsys):
    monkeypatch.delenv("LENS_WHO", raising=False)
    monkeypatch.setattr(cli, "LensClient", lambda *a: pytest.fail("opened transport before validating --who"))
    words = ["projects", "ticket", "status", "T-12", "done"]
    if who is not None:
        words += ["--who", who]
    assert cli.main(words) == 2
    assert "--who" in capsys.readouterr().err


@pytest.mark.parametrize("flags,expected", [
    ([], [15, 12]), (["--assignee", "TIMBER"], [12]),
    (["--all", "--status", "done"], [14]), (["--all", "--limit", "2"], [16, 15]),
])
def test_list_filters_and_numeric_order(flags, expected, capsys):
    items = [ticket(), ticket(14, status="done"), ticket(13, labels=["idea"]),
             ticket(16, status="cancelled"), ticket(15)]
    items[0]["assignee"] = {"type": "user", "id": "Timber"}
    execute(["list", *flags], [("projects.action_items_list", {"items": items})])
    output = capsys.readouterr()
    assert re.findall(r"T-(\d+)", output.out) == [str(n) for n in expected]
    assert "matching; showing" in output.err


@pytest.mark.parametrize("flags,expected", [([], [14, 12, 15]), (["--all"], [16, 14, 12, 15])])
def test_search_ranks_words_in_title_and_description_and_filters_ideas(flags, expected, capsys):
    items = [ticket(), ticket(14, status="done"), ticket(15, title="Bridge", description=""),
             ticket(16, title="Idea bridge repair")]
    execute(["search", "bridge scope", *flags], [("projects.action_items_list", {"items": items})])
    assert re.findall(r"T-(\d+)", capsys.readouterr().out) == [str(n) for n in expected]


def test_update_accepts_500_normalized_characters_with_author_and_project():
    calls = execute(["update", "t-12", "  " + "x" * 500 + "\n", "--kind", "started", "--who", "Timber"], [
        ("projects.ref_lookup", {"task": ticket()}), ("projects.action_item_update_add", {"ok": True}),
    ])
    assert calls == [
        ("projects.ref_lookup", {"ref": "T-12"}),
        ("projects.action_item_update_add", {"item_id": "item-12", "body": "x" * 500,
         "kind": "started", "author": "Timber", "source": "cli", "expected_project_id": "project-1"}),
    ]


@pytest.mark.parametrize("body", ["x" * 501, " \n\t "])
def test_invalid_update_never_mutates(body):
    client = Client([("projects.ref_lookup", {"task": ticket()})])
    args = cli.parser().parse_args(["projects", "ticket", "update", "T-12", body, "--who", "Timber"])
    with pytest.raises(cli.CliError, match="1–500"):
        asyncio.run(cli.execute(args, client, io.StringIO()))
    assert len(client.calls) == 1


@pytest.mark.parametrize("words,stdin,patch,note", [
    (["status", "done"], "", {"status": "done"}, "Status todo -> done"),
    (["title", "New title"], "", {"title": "New title"}, "Title changed"),
    (["describe"], "\nNew current scope\n", {"description": "New current scope"}, "Description rewritten (current scope)"),
    (["assign", "Owner"], "", {"assignee": {"type": "user", "id": "Owner"}}, "Assigned - -> Owner"),
])
def test_patch_uses_cas_and_atomic_attributed_note(words, stdin, patch, note):
    calls = execute([words[0], "T-12", *words[1:], "--who", "Timber"], [
        ("projects.ref_lookup", {"task": ticket()}), ("projects.action_item_update", {"ok": True}),
    ], stdin)
    assert calls[-1] == ("projects.action_item_update", {
        "id": "item-12", "patch": patch, "expected_updated_at": 71,
        "expected_project_id": "project-1", "update_author": "Timber", "update_note": note, "update_source": "cli",
    })
    assert len(calls) == 2


def test_stale_patch_failure_propagates_without_fallback_or_note_write():
    client = Client([("projects.ref_lookup", {"task": ticket()}),
                     ("projects.action_item_update", cli.CliError("stale revision"))])
    args = cli.parser().parse_args(["projects", "ticket", "status", "T-12", "done", "--who", "Timber"])
    with pytest.raises(cli.CliError, match="stale revision"):
        asyncio.run(cli.execute(args, client, io.StringIO()))
    assert [method for method, _ in client.calls] == ["projects.ref_lookup", "projects.action_item_update"]


def test_duplicate_create_refuses_before_template_lookup_or_write():
    client = Client([("projects.action_items_list", {"items": [ticket()]})])
    args = cli.parser().parse_args(["projects", "ticket", "create", "--title", "Repair bridge", "--who", "Timber"])
    with pytest.raises(cli.CliError, match="likely duplicates") as error:
        asyncio.run(cli.execute(args, client, io.StringIO("Current scope")))
    assert error.value.code == 3
    assert client.calls == [("projects.action_items_list", {})]


def test_forced_create_keeps_origin_author_and_user_assignee(capsys):
    template = ticket(1170, project="Board")
    calls = execute(["create", "--title", "Repair bridge", "--force", "--assignee", "Owner",
                     "--label", "bug", "--who", "Timber"], [
        ("projects.action_items_list", {"items": [ticket()]}),
        ("projects.ref_lookup", {"task": template}), ("projects.action_item_create", {"ref": "T-1200"}),
    ], "  Current truth\n")
    item = calls[-1][1]["item"]
    assert item["origin"] == {"type": "agent", "id": "Timber"}
    assert item["assignee"] == {"type": "user", "id": "Owner"}
    assert (item["description"], item["labels"], item["egregoreProjectId"], item["project"]) == (
        "Current truth", ["bug"], "project-1", "Board")
    assert item["id"].startswith("board-") and item["createdAt"] == item["updatedAt"]
    assert capsys.readouterr().out.rstrip().endswith("T-1200")


def test_link_checks_both_project_owners_and_keeps_author():
    target = ticket(13)
    target["egregoreProjectId"] = "project-2"
    calls = execute(["link", "T-12", "blocks", "T-13", "--who", "Timber"], [
        ("projects.ref_lookup", {"task": ticket()}), ("projects.ref_lookup", {"task": target}),
        ("projects.action_item_link_add", {"ok": True}),
    ])
    assert calls[-1] == ("projects.action_item_link_add", {
        "source_item_id": "item-12", "target_item_id": "item-13", "kind": "blocks", "created_by": "Timber",
        "expected_source_project_id": "project-1", "expected_target_project_id": "project-2",
    })


def test_thread_history_paginates_threads_and_emits_entries_oldest_first(capsys):
    thread = {"id": "thread-2", "ref": "TH-2"}
    calls = execute(["history", "t-12/th-2"], [
        ("projects.ref_lookup", {"task": ticket()}),
        ("comments.threads_list", {"threads": [{"thread": {"id": "thread-3", "ref": "TH-3"}}], "threads_before": 30}),
        ("comments.threads_list", {"threads": [{"thread": thread}], "threads_before": None}),
        ("comments.entries_list", {"entries": [{"id": "newer"}, {"id": "newest"}], "before": 20}),
        ("comments.entries_list", {"entries": [{"id": "oldest"}], "before": None}),
    ], noun="thread")
    assert calls[2][1]["threads_before"] == 30
    assert calls[3][1] == {"thread_id": "thread-2", "limit": 100}
    assert calls[4][1] == {"thread_id": "thread-2", "limit": 100, "before": 20}
    assert [json.loads(line)["id"] for line in capsys.readouterr().out.splitlines()] == [
        "thread-2", "oldest", "newer", "newest"]


def test_thread_reply_carries_selected_profile_binding_without_lookups():
    calls = execute(["reply", "t-12/th-2", "--who", "Timber"], [
        ("comments.agent_reply", {"ok": True}),
    ], "  café reply\n    indented\n", noun="thread")
    assert calls == [("comments.agent_reply", {"ref": "T-12/TH-2", "body": "  café reply\n    indented\n", "who": "Timber",
                                              "expected_profile_binding": Client.binding})]


def test_history_refuses_nonadvancing_cursor():
    page = {"threads": [], "threads_before": 30}
    client = Client([("comments.threads_list", page), ("comments.threads_list", page)])
    with pytest.raises(cli.CliError, match="non-advancing thread cursor"):
        asyncio.run(cli.threads(client, ticket()))
    assert len(client.calls) == 2
    assert all(args["thread_limit"] == 50 for _, args in client.calls)


class Socket:
    def __init__(self, binding=None, error=None):
        self.binding, self.error = binding, error
        self.sent = []
        self.closed = False

    async def send_json(self, request):
        self.sent.append(request)

    def __aiter__(self):
        async def messages():
            payload = {"id": self.sent[-1]["id"]}
            if self.error:
                payload["error"] = {"message": self.error}
            else:
                payload["result"] = {"result": {"value": {"profile_binding": self.binding}}}
            yield SimpleNamespace(type=SimpleNamespace(name="TEXT"), data=json.dumps(payload))
        return messages()

    async def close(self):
        self.closed = True


@pytest.mark.parametrize("bindings", [["wrong-home"], ["matching", "matching"]])
def test_cdp_refuses_wrong_or_ambiguous_profile_without_mutations(monkeypatch, tmp_path, bindings):
    from lens.domains.comments.authority import profile_binding_for_home

    expected = profile_binding_for_home(tmp_path)
    sockets = [Socket(expected if binding == "matching" else binding) for binding in bindings]

    class Response:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *exc):
            pass

        def raise_for_status(self):
            pass

        async def json(self):
            return [{"type": "page", "webSocketDebuggerUrl": f"ws://localhost/{i}"} for i in range(len(sockets))]

    class Session:
        closed = False

        def get(self, *args, **kwargs):
            return Response()

        async def ws_connect(self, url, **kwargs):
            return sockets[int(url.rsplit("/", 1)[1])]

        async def close(self):
            self.closed = True

    session = Session()
    monkeypatch.setitem(sys.modules, "aiohttp", SimpleNamespace(
        ClientSession=lambda **kwargs: session, ClientTimeout=lambda **kwargs: None, ClientError=OSError))
    with pytest.raises(cli.CliError, match="expected one compatible Lens"):
        asyncio.run(cli.LensClient(tmp_path, "http://localhost:9463").__aenter__())
    assert session.closed and all(socket.closed for socket in sockets)
    assert all(len(socket.sent) == 1 for socket in sockets)
    assert all('"projects.cli_context"' in socket.sent[0]["params"]["expression"] for socket in sockets)


def test_cdp_mutation_error_is_not_retried(tmp_path):
    client = cli.LensClient(tmp_path, "http://localhost:9463")
    client.ws = Socket(error="stale revision")
    with pytest.raises(cli.CliError, match="stale revision"):
        asyncio.run(client.invoke("projects.action_item_update", {"id": "item-12", "patch": {"status": "done"}}))
    assert len(client.ws.sent) == 1
