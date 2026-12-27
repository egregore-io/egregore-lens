"""What found jobs declare and really sent, read without inventing anything."""
from __future__ import annotations

import asyncio
import subprocess

import pytest

from lens_nexus_plugin.job_facts import (
    DAY_MS,
    attach_messages,
    message_source,
    plain_sentence,
    read_recent_notifications,
    script_label,
    serves_web_page,
)
from lens_nexus_plugin.loop_commands import LoopCommands, LoopScope
from lens_nexus_plugin import nexus_loops_systemd
from lens_nexus_plugin.nexus_loops_systemd import SystemdAdapter, adopted_program_listens

NOW = 1_800_000_000_000


@pytest.mark.parametrize("text, expected", [
    ("Inbox watcher (tells reviewer on Nexus)", "Inbox watcher (tells reviewer on Nexus)."),
    ("inbox: reads new mail \u2014 once", "Reads new mail, once."),
    ("Status relay (host@box -> reply)", "Status relay."),
    ("inbox", None),
    ("Runs for %i", None),
    ("", None),
])
def test_description_becomes_one_plain_sentence(text, expected):
    assert plain_sentence(text, "inbox") == expected


@pytest.mark.parametrize("corpus, expected", [
    ("nexus notify --target reviewer --source inbox text", ("inbox", True)),
    ("run(['nexus', 'notify', '--target', who, '--source', 'inbox', '--stdin'])", ("inbox", True)),
    ("WHO=${CHECK_WHO:-queue-check}\nnexus notify --target a --source \"$WHO\"", ("queue-check", True)),
    ("nexus notify --source \"$WHO\" --target a", (None, True)),
    ("nexus notify --source one a\nnexus notify --source two b", (None, True)),
    ("deploy --source elsewhere", (None, False)),
])
def test_source_counts_only_when_it_is_certain(corpus, expected):
    assert message_source(corpus) == expected


def test_web_page_needs_a_server_and_a_page():
    assert serves_web_page("from http.server import HTTPServer\nsend('text/html')")
    assert not serves_web_page("from http.server import HTTPServer\nsend('application/json')")
    assert not serves_web_page("mail = parse('text/html')")


def test_script_is_named_without_its_full_path():
    assert script_label("/usr/bin/python3 -I /opt/tools/inbox/watch.py --once") == "inbox/watch.py"
    assert script_label("/opt/tools/queue-check") == "tools/queue-check"


def discover(tmp_path, units: dict[str, str]):
    root = tmp_path / "units"
    root.mkdir()
    for name, body in units.items():
        (root / name).write_text(body)

    def read_only(argv):
        assert argv == ["crontab", "-l"]
        return subprocess.CompletedProcess(argv, 1, "")

    return {row["name"]: row for row in SystemdAdapter(unit_dir=root, runner=read_only).discover()}


def test_units_declare_their_facts_and_only_listeners_listen(tmp_path):
    programs = {
        "inbox.py": "run(['nexus', 'notify', '--target', 'reviewer', '--source', 'inbox', '--stdin'])",
        "page.py": "HTTPServer(); 'text/html'; run(['nexus', 'notify', '--target', 'reviewer', '--source', 'page'])",
        "relay.py": "# send it on\nrun(['nexus', 'dm', name, '--stdin'])",
        "tidy.py": "# keeps nexus files small\nstack.push(1)",
        "push.mjs": "// nexus publish\nconst TARGET = 'reviewer'; client.dmById(TARGET, text)",
        "spread.sh": "TO=first\nnexus notify --target \"agent:$TO\" x\nnexus notify --target \"agent:$owner\" y",
        "queue.sh": "TO=${CHECK_TO:-reviewer}\nnexus notify --target \"agent:$TO\" --source queue text",
    }
    for name, body in programs.items():
        (tmp_path / name).write_text(body)

    def unit(name, extra=""):
        return f"[Unit]\nDescription={name} helper\n[Service]\n{extra}ExecStart=/usr/bin/env {tmp_path / name}\n"

    rows = discover(tmp_path, {
        "inbox.service": unit("inbox.py", "X-Job-Source=Mail\nX-Job-Condition=only if a mail needs an answer.\n"),
        "page.service": unit("page.py"),
        "relay.service": unit("relay.py"),
        "tidy.service": unit("tidy.py"),
        "push.service": unit("push.mjs"),
        "queue.service": unit("queue.sh"),
        "spread.service": unit("spread.sh"),
    })

    assert {name for name, row in rows.items() if row["listens"]} == {"inbox", "queue"}
    assert rows["page"]["_source"] is None and rows["page"]["_source_by_name"] is None
    assert set(rows) == {"page", "inbox", "relay", "tidy", "push", "queue", "spread"}
    assert rows["inbox"]["source_label"] == "Mail"
    assert rows["inbox"]["condition"] == "a mail needs an answer"
    assert rows["inbox"]["description"] == "Inbox.py helper."
    assert rows["relay"]["source_label"] is None and rows["relay"]["condition"] is None
    assert {name: row["tells"] for name, row in rows.items()} == {
        "inbox": "target", "page": "target", "push": "target", "queue": "target", "relay": "unknown", "tidy": "nobody",
        "spread": "unknown",
    }
    assert rows["push"]["target"] == rows["queue"]["target"] == "agent:reviewer"


def test_a_schedule_never_listens_and_a_first_message_makes_a_listener(tmp_path):
    line = "[Service]\nExecStart=/opt/nexus notify --target reviewer {} text\n"
    rows = discover(tmp_path, {
        "timed.service": line.format("--source timed"),
        "timed.timer": "[Timer]\nOnCalendar=daily\n",
        "plain.service": line.format(""),
        "silent.service": line.format(""),
    })
    attach_messages(rows.values(), [note("a", NOW, "plain")])
    assert {name: row["listens"] for name, row in rows.items()} == {"timed": None, "plain": True, "silent": False}


def test_adopted_programs_are_read_the_same_way(tmp_path):
    program = tmp_path / "watch.py"
    program.write_text("run(['nexus', 'notify', '--target', 'reviewer', '--source', 'inbox'])")
    assert adopted_program_listens(f"/usr/bin/env {program}", None, "agent:reviewer") is True
    program.write_text("HTTPServer(); 'text/html'; run(['nexus', 'notify', '--source', 'page'])")
    assert adopted_program_listens(f"/usr/bin/env {program}", None, "agent:reviewer") is False


def test_a_source_two_programs_share_belongs_to_neither(tmp_path):
    line = "[Service]\nExecStart=/opt/nexus notify --target reviewer --source shared text\n"
    rows = discover(tmp_path, {"first.service": line, "second.service": line})
    attach_messages(rows.values(), [note("a", NOW, "shared")])
    assert all("pushed_24h" not in row for row in rows.values())


def note(ident, when, source, **extra):
    return {"notifId": ident, "when": when, "source": source, "body": "One line\nmore", **extra}


def test_messages_are_counted_by_source_and_unknown_stays_missing():
    rows = [
        {"name": "inbox", "_source": "inbox"},
        {"name": "quiet", "_source": "quiet"},
        {"name": "named", "_source": None, "_source_by_name": "named"},
        {"name": "unsure", "_source": None, "_source_by_name": "unsure"},
    ]
    sent = [note(str(i), NOW + i, "inbox", summary=f"Mail {i}", deliveryState="delivered") for i in range(8)]
    attach_messages(rows, [*sent, note("n", NOW, "named")])
    inbox, quiet, named, unsure = rows
    assert inbox["pushed_24h"] == 8
    assert len(inbox["pushed_at"]) == 8 and inbox["pushed_at"] == sorted(inbox["pushed_at"], reverse=True)
    assert [m["text"] for m in inbox["messages"]] == [f"Mail {i}" for i in range(7, 1, -1)]
    assert inbox["messages"][0]["arrived"] is True
    assert (quiet["pushed_24h"], quiet["messages"]) == (0, [])
    assert named["messages"][0]["text"] == "One line" and named["messages"][0]["arrived"] is None
    assert unsure == {"name": "unsure"}

    unread = [{"name": "inbox", "_source": "inbox"}]
    attach_messages(unread, None)
    assert unread == [{"name": "inbox"}]


class Record:
    """The Nexus notification list: newest page first, rows of a page oldest first."""

    def __init__(self, rows):
        self.rows = rows

    async def _transport(self):
        return self

    async def get(self, path, params):
        assert path == "/api/v1/notifications"
        rows = [row for row in self.rows if row["when"] < params.get("before", NOW * 2)]
        return sorted(rows, key=lambda row: row["when"])[-params["limit"]:]


def read(rows):
    async def client():
        return Record(rows)

    return asyncio.run(read_recent_notifications(client, now_ms=NOW))


def test_the_whole_day_is_read_across_pages():
    today = [note(f"t{i}", NOW - i // 3, "inbox") for i in range(450)]
    old = [note(f"o{i}", NOW - DAY_MS - 1 - i, "inbox") for i in range(5)]
    assert {row["notifId"] for row in read(today + old)} == {row["notifId"] for row in today}


def test_an_incomplete_day_gives_no_number():
    assert read([note(f"m{i}", NOW, "inbox") for i in range(450)]) is None


def test_jobs_stay_readable_offline_and_are_read_again_when_one_speaks():
    class Service:
        def snapshot(self, project, targets):
            row = dict(id="systemd:inbox.service", name="inbox", origin="systemd", kind="watcher", target=None,
                       unit="inbox.service", schedule=None, enabled=True, last_run=None, next_run=None,
                       result=None, attention=None, _source="inbox", _source_by_name=None)
            return dict(scheduler="in-process", companion_ready=True, loops=[], candidates=[row])

    async def refused():
        raise RuntimeError("offline")

    async def answers():
        return [note("a", NOW, "inbox")]

    def listed(reader):
        commands = LoopCommands(lambda: None, service=Service(), recent_notifications=reader)
        return asyncio.run(commands.loops_list(LoopScope())).candidates[0]

    changed = []
    commands = LoopCommands(lambda: None, service=Service(), on_changed=changed.append, recent_notifications=answers)
    commands.message_seen({"kind": "message", "from": "inbox"})
    asyncio.run(commands.loops_list(LoopScope()))
    commands.message_seen({"kind": "message", "from": "somebody"})
    assert changed == []
    commands.message_seen({"kind": "message", "from": "inbox"})
    assert changed == [None]

    assert listed(refused).pushed_24h is None
    assert listed(answers).pushed_24h == 1


@pytest.mark.parametrize("path, far", [
    ("/data/me/outbox/new.py", True),
    ("/data/me/outbox", True),
    ("/data/me/outbox/../watch.py", False),
    ("/data/me/outbox-local/watch.py", False),
    ("/data/me/watch.py", False),
    ("/media/my disk/watch.py", False),
    ("/media/my share/watch.py", True),
])
def test_knows_a_folder_another_computer_answers_for_without_touching_it(tmp_path, path, far):
    table = tmp_path / "mounts"
    table.write_text(
        "/dev/a / ext4 rw 0 0\n"
        "host:/outbox /data/me/outbox fuse.sshfs ro 0 0\n"
        "/dev/b /media/my\\040disk fuseblk rw 0 0\n"
        "//host/share /media/my\\040share cifs rw 0 0\n")
    assert nexus_loops_systemd._answers_from_afar(path, table) is far


def test_never_opens_a_program_file_that_may_not_answer(tmp_path, monkeypatch):
    program = tmp_path / "watch.py"
    program.write_text("nexus notify --target reviewer --source inbox")
    assert "reviewer" in nexus_loops_systemd._small_text(program, 1000)
    monkeypatch.setattr(nexus_loops_systemd, "_answers_from_afar", lambda path: True)
    monkeypatch.setattr(type(program), "stat", lambda *a, **k: pytest.fail("touched the file"))
    assert nexus_loops_systemd._small_text(program, 1000) == ""
