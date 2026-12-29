"""Unit tests for the single typed lens-cmd command registry."""
from __future__ import annotations

import io
import json
import shlex
import sys
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from lens import cli
from lens.command_registry import (
    ALL_ROLES,
    CommandRegistry,
    CommandSpec,
    MERGER,
    OP,
    PM,
    REVIEWER,
    build_default_registry,
    translate_plugin_first_argv,
)


class CommandRegistryTests(unittest.TestCase):
    def setUp(self) -> None:
        self.registry = build_default_registry()

    def test_duplicate_names_and_aliases_rejected(self) -> None:
        reg = CommandRegistry()
        spec = CommandSpec(
            name="proj tickets show",
            plugin="proj",
            thing="tickets",
            verb="show",
            summary="Show one ticket.",
            roles=ALL_ROLES,
            example="lens-cmd proj tickets show T-1",
            aliases=("projects ticket show",),
        )
        reg.register(spec)
        with self.assertRaises(ValueError):
            reg.register(spec)
        with self.assertRaises(ValueError):
            reg.register(
                CommandSpec(
                    name="proj tickets view",
                    plugin="proj",
                    thing="tickets",
                    verb="view",
                    summary="Duplicate alias.",
                    roles=ALL_ROLES,
                    example="lens-cmd proj tickets view T-1",
                    aliases=("projects ticket show",),
                )
            )

    def test_unpublished_commands_stay_hidden_by_default(self) -> None:
        names = {spec.name for spec in self.registry.catalog()}
        for hidden in (
            "tasks delete", "activity set", "proj jira connect",
            "logs",
            "proj tickets suggest",
            "proj tickets check-duplicates",
            "proj tickets dedupe-sweep",
            "proj tickets backfill-git-work",
            "proj tickets reattribute",
            "proj tickets nudge",
        ):
            self.assertNotIn(hidden, names)
            search_names = {s.name for s in self.registry.search(hidden)}
            self.assertNotIn(hidden, search_names)
        all_names = {spec.name for spec in self.registry.catalog(include_unpublished=True)}
        self.assertIn("proj tickets dedupe-sweep", all_names)
        self.assertIn("proj tickets suggest", all_names)
        self.assertIn("search", all_names)
        self.assertIn("logs", all_names)

    def test_existing_project_task_and_activity_commands_are_discoverable(self):
        groups = {
            "proj page": "save rename link-decisions check",
            "proj mockups": "path new",
            "proj thread": "history reply",
            "proj jira": "status connections project-links projects sync",
            "tasks": "list show create edit note link",
            "tasks status": "done",
            "activity": "show",
            "activity change": "list note explain verdict assign resolve approve-all",
        }
        for prefix, verbs in groups.items():
            for verb in verbs.split():
                name = f"{prefix} {verb}"
                self.assertEqual(self.registry.search(name, limit=1)[0].name, name)
        for alias in ("get", "update", "label", "close"):
            self.assertTrue(self.registry.get(f"tasks {alias}")[1])
            self.assertEqual(translate_plugin_first_argv(["tasks", alias, "item"]),
                             ["task-board", alias, "item"])
        for verb in (["status", "done"], ["close"]):
            words = ["tasks", *verb, "item", "--disposition=dropped"]
            self.assertEqual(translate_plugin_first_argv(words), words)
        for words, route in (
            (["tasks", "edit", "item", "--label", "ready", "--action", "add"], "label"),
            (["tasks", "note", "item", "--kind=note", "--body", "ok"], "add-update"),
        ):
            self.assertEqual(translate_plugin_first_argv(words), ["task-board", route, *words[2:]])

    def test_roles_recorded_without_enforcement(self) -> None:
        logs_spec, is_alias = self.registry.get("logs")
        self.assertFalse(is_alias)
        self.assertEqual(logs_spec.roles, (OP, PM))
        review_pass, _ = self.registry.get("proj tickets review pass")
        self.assertEqual(review_pass.roles, (OP, REVIEWER))
        review_merge, _ = self.registry.get("proj tickets review merge")
        self.assertEqual(review_merge.roles, (OP, MERGER))

    def test_legacy_aliases_resolve_and_translate(self) -> None:
        spec, is_alias = self.registry.get("projects ticket update")
        self.assertTrue(is_alias)
        self.assertEqual(spec.name, "proj tickets note")

        self.assertEqual(
            translate_plugin_first_argv(["proj", "tickets", "show", "T-1"]),
            ["projects", "ticket", "show", "T-1"],
        )
        self.assertEqual(
            translate_plugin_first_argv(["proj", "tickets", "note", "T-1", "hi"]),
            ["projects", "ticket", "update", "T-1", "hi"],
        )
        self.assertEqual(
            translate_plugin_first_argv(["proj", "tickets", "edit", "T-1", "--title", "New"]),
            ["projects", "ticket", "title", "T-1", "New"],
        )
        self.assertEqual(
            translate_plugin_first_argv(["proj", "tickets", "review", "pass", "T-1", "--note", "ok"]),
            ["projects", "ticket", "review", "T-1", "pass", "--note", "ok"],
        )
        self.assertEqual(
            translate_plugin_first_argv(
                ["msg", "send", "scout", "--topic", "review", "--urgency", "normal", "--reason", "FYI", "-m", "Hi"]
            ),
            ["msg", "--require-urgency", "--envelope", "scout", "--topic", "review", "--urgency", "normal", "--reason", "FYI", "-m", "Hi"],
        )
        self.assertEqual(
            translate_plugin_first_argv(["msg", "inbox", "list", "--all"]),
            ["inbox", "list", "--all"],
        )
        self.assertEqual(
            translate_plugin_first_argv(["msg", "ask", "--source", "agent"]),
            ["ask", "--source", "agent"],
        )
        legacy = ["projects", "ticket", "show", "T-1"]
        self.assertEqual(translate_plugin_first_argv(legacy), legacy)

    def test_every_published_example_dispatches_through_cli_main(self) -> None:
        caller = cli.Caller(id="a_test", name="tester", session_id="s_test", kind="agent")
        dispatched: list[tuple[str, str, str, object]] = []

        async def fake_execute(args, _client, _stdin):
            dispatched.append((
                getattr(args, "plugin", ""),
                getattr(args, "noun", "") or "",
                getattr(args, "verb", "") or "",
                getattr(args, "to", None)
                or getattr(args, "ref", None)
                or getattr(args, "a", None),
            ))

        published = self.registry.catalog(include_unpublished=False)
        self.assertGreater(len(published), 15)

        with (
            mock.patch.object(cli, "resolve_caller", return_value=caller),
            mock.patch.object(cli, "_command_home", return_value=Path("/tmp/synthetic-lens-home")),
            mock.patch.object(cli, "_supports_local_peer_transport", return_value=True),
            mock.patch.object(cli, "UnixSocketBoardClient", side_effect=lambda home: object()),
            mock.patch.object(cli, "LensClient"),
            mock.patch.object(cli, "execute", side_effect=fake_execute),
            mock.patch.dict("os.environ", {}, clear=False),
        ):
            for spec in published:
                tokens = shlex.split(spec.example)
                self.assertEqual(tokens[0], "lens-cmd", f"bad example prefix on {spec.name}")
                argv = tokens[1:]
                out = io.StringIO()
                err = io.StringIO()
                with self.subTest(command=spec.name), redirect_stdout(out), redirect_stderr(err):
                    rc = cli.main(argv)
                self.assertEqual(rc, 0, f"{spec.name} ({spec.example}) failed: stderr={err.getvalue()}")

        # Verify msg send translated recipient + priority flags and tickets/inbox routed properly.
        self.assertIn(("msg", "", "", "scout"), dispatched)
        self.assertIn(("search", "", "", None), dispatched)
        self.assertIn(("inbox", "", "list", None), dispatched)
        self.assertIn(("inbox", "", "read", None), dispatched)
        self.assertIn(("projects", "ticket", "show", "T-1"), dispatched)
        self.assertIn(("projects", "ticket", "update", "T-1"), dispatched)
        self.assertIn(("projects", "ticket", "title", "T-1"), dispatched)
        self.assertIn(("projects", "ticket", "review", "T-1"), dispatched)

    def test_msg_send_requires_urgency_and_reason_and_preserves_legacy_priority(self) -> None:
        ap = cli.parser()
        high_args = ap.parse_args(
            translate_plugin_first_argv(
                [
                    "msg", "send", "scout",
                    "--topic", "release",
                    "--urgency", "high",
                    "--reason", "Release blocked on signing",
                    "--expect-answer",
                    "--reply-with", "ticket note",
                    "--link", "lens://ticket/T-1",
                    "-m", "Ping",
                ]
            )
        )
        self.assertEqual(high_args.plugin, "msg")
        self.assertEqual(high_args.to, "scout")
        self.assertEqual(high_args.topic, "release")
        self.assertEqual(high_args.urgency, "high")
        self.assertEqual(high_args.reason, "Release blocked on signing")
        self.assertTrue(high_args.expect_answer)
        self.assertEqual(high_args.reply_with, "ticket note")
        self.assertEqual(high_args.link, "lens://ticket/T-1")
        self.assertTrue(high_args.require_urgency)
        self.assertTrue(high_args.envelope)
        self.assertEqual(high_args.message, "Ping")

        normal_args = ap.parse_args(
            translate_plugin_first_argv(
                ["msg", "send", "scout", "--topic", "release", "--urgency", "normal", "--reason", "FYI", "-m", "Later"]
            )
        )
        self.assertEqual(normal_args.urgency, "normal")

        called = False

        async def fail_execute(_args, _client, _stdin):
            nonlocal called
            called = True

        with (
            mock.patch.object(cli, "resolve_caller", side_effect=AssertionError("should fail before caller lookup")),
            mock.patch.object(cli, "_supports_local_peer_transport", return_value=True),
            mock.patch.object(cli, "LensClient"),
            mock.patch.object(cli, "execute", side_effect=fail_execute),
        ):
            for bad_argv, expected in (
                (["msg", "send", "scout", "--topic", "release", "-m", "No urgency"], "normal, high"),
                (["msg", "send", "scout", "--topic", "release", "--urgency", "high", "-m", "No reason"], "--reason"),
                (["msg", "send", "scout", "--topic", "release", "--urgency", "high", "--reason", "   ", "-m", "Blank"], "--reason"),
            ):
                err = io.StringIO()
                with self.subTest(argv=bad_argv), redirect_stderr(err):
                    rc = cli.main(bad_argv)
                self.assertEqual(rc, 2)
                self.assertIn(expected, err.getvalue())
                self.assertFalse(called)

        # Builder role is not declared on PM-only infraction / shadow-ban / attention commands.
        specs_by_name = {s.name: s for s in self.registry.catalog()}
        for admin_cmd in ("msg infraction", "msg shadow-ban lift", "msg attention"):
            self.assertIn(admin_cmd, specs_by_name)
            self.assertNotIn("builder", specs_by_name[admin_cmd].roles)
            self.assertIn("pm", specs_by_name[admin_cmd].roles)

    def test_legacy_msg_recipient_named_send_ask_or_inbox_preserved(self) -> None:
        caller = cli.Caller(id="a_test", name="tester", session_id="s_test", kind="agent")
        recipients: list[str] = []

        async def fake_execute(args, _client, _stdin):
            recipients.append(args.to)

        with (
            mock.patch.object(cli, "resolve_caller", return_value=caller),
            mock.patch.object(cli, "_command_home", return_value=Path("/tmp/synthetic-lens-home")),
            mock.patch.object(cli, "_supports_local_peer_transport", return_value=True),
            mock.patch.object(cli, "UnixSocketBoardClient", side_effect=lambda home: object()),
            mock.patch.object(cli, "LensClient"),
            mock.patch.object(cli, "execute", side_effect=fake_execute),
        ):
            for name in ("send", "ask", "inbox", "infraction", "attention"):
                with self.subTest(recipient=name):
                    rc = cli.main(["msg", name, "--topic", "status", "-m", "Hi"])
                    self.assertEqual(rc, 0)
        self.assertEqual(recipients, ["send", "ask", "inbox", "infraction", "attention"])

    def test_suggest_and_tool_search_cli(self) -> None:
        self.assertEqual(self.registry.suggest("proj tickets get", limit=1)[0].name, "proj tickets show")
        self.assertEqual(self.registry.suggest("proj tckets shw", limit=1)[0].name, "proj tickets show")

        out = io.StringIO()
        with redirect_stdout(out):
            rc = cli.main(["tool-search", "ticket show", "--json"])
        self.assertEqual(rc, 0)
        payload = json.loads(out.getvalue())
        self.assertEqual(payload["results"][0]["name"], "proj tickets show")

        err = io.StringIO()
        with redirect_stderr(err):
            rc_get = cli.main(["proj", "tickets", "get", "T-1"])
        self.assertEqual(rc_get, 2)
        self.assertIn("proj tickets show", err.getvalue())

    def test_legacy_parser_still_accepts_existing_commands(self) -> None:
        ap = cli.parser()
        self.assertEqual(ap.parse_args(["projects", "ticket", "show", "T-1"]).verb, "show")
        self.assertEqual(ap.parse_args(["projects", "ticket", "update", "T-1", "note"]).verb, "update")
        self.assertEqual(ap.parse_args(["projects", "ticket", "list", "--status", "todo"]).verb, "list")


if __name__ == "__main__":
    unittest.main()
