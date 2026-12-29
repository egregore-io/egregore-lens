"""The Activity plugin through its real door: loader, data layer, lane, tools and commands."""
from __future__ import annotations

import asyncio
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

import pytest

from lens.plugin.tool_permissions import PluginToolCaller

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

WRITER = PluginToolCaller(agent_id="a_s_writer", name="Builder")
OTHER = PluginToolCaller(agent_id="a_s_other", name="Reviewer")
NOBODY = PluginToolCaller(agent_id="local-cli", name="local-cli")
RUN, SHA = "0123456789abcdef0123456789abcdef", "1" * 40
NUMBER = 42
QUEUE = "lens.ext.build-queue"


class Host:
    pass


class World:
    def __init__(self, home: Path, tools: Any, events: list[Any]) -> None:
        self.home, self.tools, self.events, self.app = home, tools, events, Host()

    def run(self, wire: str, **body: Any) -> Any:
        from lens.runtime.command import dispatch, to_jsonable

        return to_jsonable(asyncio.run(dispatch(wire, body, self.app)))

    def tool(self, name: str, who: PluginToolCaller, **arguments: Any) -> Any:
        return asyncio.run(self.tools.call_tool(name, arguments, who, app_handle=self.app))["structuredContent"]

    def set(self, ticket: Any, state: str, who: PluginToolCaller = WRITER, key: str = RUN, **more: Any) -> Any:
        return self.tool("activity__set", who, ticket=ticket.ref, source=QUEUE, kind="build", key=key, state=state, **more)["entry"]

    def entries(self, ticket: Any, **more: Any) -> Any:
        return self.run("activity.entries", itemId=ticket.id, **more)

    def strip(self, ticket: Any) -> Any:
        return self.run("activity.strips")["strips"].get(ticket.id)

    def ticket(self, project: str = "") -> Any:
        from lens.domains.projects.action_items import action_item_create_impl
        from lens.schemas import ActionItem, ActionItemCreateArgs

        now = int(time.time() * 1000)
        item = ActionItem(id=f"item-{time.time_ns()}", title="Fix sends", status="todo", createdAt=now, updatedAt=now,
                          egregoreProjectId=project)
        return asyncio.run(action_item_create_impl(ActionItemCreateArgs(item=item), self.app))

    def note(self, ticket: Any, body: str) -> None:
        self.run("projects.action_item_update_add", item_id=ticket.id, body=body, author="helper", source="cli")


@pytest.fixture
def world(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    import lens.appspace as appspace
    import lens.domains.projects._helpers as helpers
    import lens.stores.scaffold_cache as cache
    from lens.bus import default_bus, reset_default_bus
    from lens.domains.projects.service import ProjectsService
    from lens.plugin.data.api import DataLayer
    from lens.plugin.interop import InteropBroker
    from lens.plugin.loader import load_bundled_plugins
    from lens.plugin.tools import PluginToolRegistry
    from lens.runtime.command import _REGISTRY

    (tmp_path / "cache").mkdir()
    monkeypatch.setenv("LENS_DATA_HOME", str(tmp_path))
    monkeypatch.setattr(cache, "UI_CACHE_DB_PATH", tmp_path / "cache" / "ui-cache.sqlite3")
    monkeypatch.setattr(appspace, "LENS_DATA_HOME", tmp_path)
    monkeypatch.setattr(appspace, "CACHE_ROOT", tmp_path / "cache")
    monkeypatch.setattr(helpers, "LENS_DATA_HOME", tmp_path)
    for wire in [wire for wire in _REGISTRY if wire.startswith("activity.")]:
        monkeypatch.delitem(_REGISTRY, wire)
    ProjectsService()
    reset_default_bus()
    bus = default_bus()
    bus.set_delivery("sync")
    root = tmp_path / "bundled-plugins"
    root.mkdir()
    (root / "lens.activity").symlink_to(Path(__file__).resolve().parents[1])
    tools = PluginToolRegistry()
    registry = load_bundled_plugins(root, interop=InteropBroker(tmp_path / "interop.sqlite3"), tool_registry=tools, lane_bus=bus, data_layer=DataLayer(tmp_path))
    assert registry.get("lens.activity").error is None
    events: list[Any] = []
    bus.subscribe("lens.core", "lens.activity/entries", events.append)
    yield World(tmp_path, tools, events)
    for wire in [wire for wire in _REGISTRY if wire.startswith("activity.")]:
        _REGISTRY.pop(wire)
    reset_default_bus()


def test_one_entry_per_run_changed_in_place_and_never_back(world: World):
    ticket = world.ticket()
    started = world.set(ticket, "running", label="check", commit=SHA)
    assert (started["state"], started["label"], started["by"], started["byName"], started["finishedAt"]) == (
        "running", "check", "a_s_writer", "Builder", None)
    # The same start again proves the same entry; a log path that is known later is added.
    assert world.set(ticket, "running", label="check", commit=SHA) == started
    assert world.set(ticket, "running", logPath="/logs/check.log")["logPath"] == "/logs/check.log"
    ended = world.set(ticket, "failed", durationS=42)
    assert (ended["id"], ended["state"], ended["durationS"], ended["logPath"]) == (started["id"], "failed", 42, "/logs/check.log")
    # Late and repeated messages change nothing.
    for state in ("running", "failed", "passed", "not_run"):
        assert world.set(ticket, state) == ended
    page = world.entries(ticket)
    assert (page["total"], page["running"], page["entries"]) == (1, 0, [ended])
    assert [(event.type, event.payload["entry"]["state"]) for event in world.events] == [
        ("entry.changed", "running"), ("entry.changed", "running"), ("entry.changed", "failed")]
    assert world.events[-1].payload["strip"] == world.strip(ticket) == {
        "running": 0, "last": "failed", "recent": ["failed"], "lastAt": 0}


def test_what_did_not_run_may_still_get_its_result_and_an_end_alone_is_enough(world: World):
    ticket = world.ticket()
    world.set(ticket, "not_run", key="a" * 32)
    assert world.strip(ticket) == {"running": 0, "last": None, "recent": ["not_run"], "lastAt": None}
    assert world.set(ticket, "passed", key="a" * 32)["state"] == "passed"
    alone = world.set(ticket, "passed", key="b" * 32, durationS=60)
    assert alone["finishedAt"] - alone["startedAt"] == 60_000


def test_nobody_writes_as_somebody_else(world: World):
    from lens.plugin.tools import PluginToolError

    ticket, key = world.ticket(), "k" * 40
    with pytest.raises(PluginToolError, match="not known"):
        world.set(ticket, "running", NOBODY)
    world.set(ticket, "running", WRITER, writeKey=key)
    for who, more in ((OTHER, {}), (NOBODY, {}), (OTHER, {"writeKey": "x" * 40})):
        with pytest.raises(PluginToolError, match="another agent"):
            world.set(ticket, "passed", who, **more)
    # The agent has gone and its queue still knows the key: the entry stays the first agent's, and the key is told to nobody.
    ended = world.set(ticket, "passed", NOBODY, writeKey=key)
    assert (ended["state"], ended["by"]) == ("passed", "a_s_writer")
    told = world.entries(ticket)["entries"][0]
    assert key not in str(told) and not {"writeKey", "write_key"} & told.keys()
    with pytest.raises(PluginToolError):       # an agent cannot be named in the message
        world.set(ticket, "running", WRITER, key="c" * 32, by="a_s_other")


@pytest.mark.parametrize("wrong", [
    {"key": "no spaces"}, {"source": "Not An Id"}, {"kind": "Build!"}, {"label": "two\nlines"}, {"state": "maybe"}, {"ticket": "T-999999"}])
def test_what_is_not_valid_is_refused(world: World, wrong: dict[str, Any]):
    from lens.plugin.tools import PluginToolError

    good = {"ticket": world.ticket().ref, "source": QUEUE, "kind": "build", "key": RUN, "state": "running"}
    with pytest.raises(PluginToolError):
        world.tool("activity__set", WRITER, **{**good, **wrong})


def started_note(run: str, label: str = "check") -> str:
    return f"Build started: {label} at {SHA} (routing; run {run})."


def ended_note(run: str, result: str = "succeeded", code: Any = 0, machine: str = "builder-1") -> str:
    return f"Build finished: check ({machine}; {result}; exit {code}; duration 42s; run {run}). Log: /logs/check.log"


def test_the_pairs_of_before_are_one_entry_each_and_stay_untouched(world: World):
    ticket = world.ticket()
    runs = [f"{n:032x}" for n in range(1, 9)]
    ends = [("succeeded", 0, "builder-1", "passed"), ("failed", 1, "builder-1", "failed"), ("failed", 73, "builder-1", "not_run"),
            ("unconfirmed; inspect before retrying", "unknown", "builder-1", "not_run"), ("not dispatched", 2, "none", "not_run"),
            ("failed", 75, "local", "not_run")]
    for run, (result, code, machine, _) in zip(runs, ends):
        world.note(ticket, started_note(run))
        world.note(ticket, ended_note(run, result, code, machine))
    world.note(ticket, ended_note(runs[6]))       # its start is gone
    world.note(ticket, started_note(runs[7]))     # no end yet
    world.note(ticket, "Build started: I think it is fine")
    page = world.entries(ticket)
    states = {row["key"]: row["state"] for row in page["entries"]}
    assert states == {**{run: end[3] for run, end in zip(runs, ends)}, runs[6]: "passed", runs[7]: "running"}
    assert (page["total"], page["running"]) == (8, 1)
    one = next(row for row in page["entries"] if row["key"] == runs[0])
    assert (one["label"], one["byName"], one["commit"], one["durationS"], one["logPath"]) == ("check", "helper", SHA, 42, "/logs/check.log")
    alone = next(row for row in page["entries"] if row["key"] == runs[6])
    assert alone["finishedAt"] - alone["startedAt"] == 42_000
    assert world.strip(ticket)["running"] == 1 and len(world.strip(ticket)["recent"]) == 8

    # The notes are still there. The board leaves them out only when it is told what somebody else shows.
    from lens_activity.former_notes import forms

    assert len(world.run("projects.action_item_updates_list", item_id=ticket.id)["updates"]) == 15
    left = world.run("projects.action_item_updates_list", item_id=ticket.id, without=forms())["updates"]
    assert [row["body"] for row in left] == ["Build started: I think it is fine"]


def test_a_run_with_a_note_and_an_entry_is_one(world: World):
    ticket = world.ticket()
    world.set(ticket, "running")
    world.note(ticket, ended_note(RUN, "failed", 1))
    page = world.entries(ticket)
    assert (page["total"], page["entries"][0]["state"], page["entries"][0]["byName"]) == (1, "failed", "Builder")
    assert world.strip(ticket)["recent"] == ["failed"]


def test_pages_newest_first(world: World):
    ticket = world.ticket()
    for number in range(7):
        world.set(ticket, "passed", key=f"run-{number}")
    first = world.entries(ticket, limit=3)
    second = world.entries(ticket, limit=3, cursor=first["nextCursor"])
    third = world.entries(ticket, limit=3, cursor=second["nextCursor"])
    keys = [row["key"] for page in (first, second, third) for row in page["entries"]]
    assert sorted(keys) == [f"run-{number}" for number in range(7)] and len(keys) == 7
    assert "nextCursor" not in third and first["total"] == 7


def test_work_that_never_ended_does_not_run_for_ever(world: World):
    from lens_activity.entries import LOST_AFTER_MS, summary

    now = LOST_AFTER_MS * 2
    assert summary([["a", "running", 0, None], ["b", "running", now - 5, None]], now) == {
        "running": 1, "last": None, "recent": ["not_run", "running"], "lastAt": None}


def git(folder: Path, *args: str, at: int = 1_700_000_000) -> str:
    env = {"PATH": "/usr/bin:/bin", "HOME": str(folder), "GIT_AUTHOR_NAME": "E", "GIT_AUTHOR_EMAIL": "e@x",
           "GIT_COMMITTER_NAME": "E", "GIT_COMMITTER_EMAIL": "e@x", "GIT_AUTHOR_DATE": f"@{at} +0000", "GIT_COMMITTER_DATE": f"@{at} +0000"}
    return subprocess.run(["git", *args], cwd=folder, env=env, check=True, capture_output=True, text=True).stdout.strip()


def test_the_commits_of_a_ticket(tmp_path: Path):
    from lens.domains.projects.repo_branches import _Git
    from lens_activity.commits import of_repository, plain

    root = tmp_path / "repo"
    root.mkdir()
    git(root, "init", "-q", "-b", "main")
    say = lambda text, at, *more: git(root, "commit", "-q", "--allow-empty", "-m", text, *more, at=at)
    say("first", 1)
    say("feat(board): one marker per build (T-42)", 2)
    say("Another ticket (T-420)", 3)
    say("Not a ticket at all: xT-42x", 4)
    git(root, "checkout", "-q", "-b", f"fix/t{NUMBER}-strip")
    say("Named by its branch only", 5)
    git(root, "checkout", "-q", "-b", f"fix/t{NUMBER}0-other")
    say("On a branch of another ticket", 6)
    git(root, "checkout", "-q", "main")
    say("side", 7)
    # The same change on a second branch, and a merge that names the ticket.
    git(root, "checkout", "-q", "-b", "copy", "main~4")
    git(root, "cherry-pick", "--allow-empty", "main~3", at=9)
    git(root, "merge", "-q", "--no-ff", "-m", "Merge T-42", "main", at=10)
    rows = of_repository(_Git(), str(root), 42)
    assert sorted(row[3] for row in rows.values()) == ["feat(board): one marker per build (T-42)"]
    # A branch that another one stands on does not make the commits below it the other ticket's.
    git(root, "branch", "-D", f"fix/t{NUMBER}0-other")
    assert sorted(row[3] for row in of_repository(_Git(), str(root), 42).values()) == [
        "Named by its branch only", "feat(board): one marker per build (T-42)"]
    assert plain("feat(board): one marker per build (T-42)", 42) == "One marker per build"
    assert plain("fix: (T-42)", 42) == "Fix:"


def test_a_project_without_a_repository_has_no_commits(world: World):
    assert world.run("activity.commits", itemId=world.ticket().id) == {"commits": None, "more": False}


def test_a_plugin_that_is_switched_off_takes_nothing_until_it_is_on_again(world: World):
    from lens.plugin.tools import ToolNotFoundError

    ticket = world.ticket()
    world.tools.set_plugins_off(["lens.activity"])
    with pytest.raises(ToolNotFoundError):
        world.set(ticket, "running")
    world.tools.set_plugins_off([])
    assert world.set(ticket, "running")["state"] == "running"


def test_the_socket_door_proves_who_calls(world: World, monkeypatch: pytest.MonkeyPatch):
    from lens.domains.projects import ticket_caller
    from lens.plugin import local_tools, tools

    ticket = world.ticket()
    monkeypatch.setattr(tools, "default_tool_registry", lambda: world.tools)
    arguments = {"ticket": ticket.ref, "source": QUEUE, "kind": "build", "key": RUN, "state": "running"}
    call = lambda tool="activity__set": asyncio.run(local_tools.invoke({"tool": tool, "arguments": arguments}, world.app, 7))
    monkeypatch.setattr(ticket_caller, "identify", lambda pid, service: ("a_s_writer", "agent"))
    assert call()["result"]["entry"]["by"] == "a_s_writer"

    # The frame as the build queue sends it, admitted by the socket's own list of commands.
    from lens.domains.comments.reply_ingress import ReplyIngress

    door = ReplyIngress.__new__(ReplyIngress)
    door._app_handle, door._binding = world.app, None
    frame = {"v": 1, "kind": "cli_invoke", "method": "plugins.tool_invoke", "args": {"tool": "activity__set", "arguments": arguments}}
    answer = asyncio.run(door._admit_cli_invoke(frame, 7))
    assert (answer["ok"], answer["result"]["ok"], answer["result"]["result"]["entry"]["key"]) == (True, True, RUN)

    def unknown(pid, service):
        raise ValueError("nobody")

    monkeypatch.setattr(ticket_caller, "identify", unknown)
    assert call()["errorCode"] == "not_yours"
    assert call("missing__set")["errorCode"] == "tool_not_found"


def test_without_the_plugin_the_board_answers_as_before(world: World):
    from lens.runtime.command import _REGISTRY

    for wire in [wire for wire in _REGISTRY if wire.startswith("activity.")]:
        _REGISTRY.pop(wire)
    ticket = world.ticket()
    world.note(ticket, started_note(RUN))
    assert [row["body"] for row in world.run("projects.action_item_updates_list", item_id=ticket.id)["updates"]] == [started_note(RUN)]
