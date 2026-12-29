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
            "search",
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
            translate_plugin_first_argv(["msg", "send", "scout", "--topic", "review", "--urgency", "now", "-m", "Hi"]),
            ["msg", "scout", "--topic", "review", "--priority", "urgent", "-m", "Hi"],
        )
        self.assertEqual(
            translate_plugin_first_argv(["msg", "send", "scout", "--topic", "review", "--urgency", "next", "-m", "Hi"]),
            ["msg", "scout", "--topic", "review", "--priority", "normal", "-m", "Hi"],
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

        # Verify msg send translated recipient + urgency flags and tickets/inbox routed properly.
        self.assertIn(("msg", "", "", "scout"), dispatched)
        self.assertIn(("inbox", "", "list", None), dispatched)
        self.assertIn(("inbox", "", "read", None), dispatched)
        self.assertIn(("projects", "ticket", "show", "T-1"), dispatched)
        self.assertIn(("projects", "ticket", "update", "T-1"), dispatched)
        self.assertIn(("projects", "ticket", "title", "T-1"), dispatched)
        self.assertIn(("projects", "ticket", "review", "T-1"), dispatched)

    def test_msg_send_preserves_recipient_and_priority_flags(self) -> None:
        ap = cli.parser()
        urgent_args = ap.parse_args(
            translate_plugin_first_argv(
                ["msg", "send", "scout", "--topic", "release", "--urgency", "now", "-m", "Ping"]
            )
        )
        self.assertEqual(urgent_args.plugin, "msg")
        self.assertEqual(urgent_args.to, "scout")
        self.assertEqual(urgent_args.topic, "release")
        self.assertEqual(urgent_args.priority, "urgent")
        self.assertEqual(urgent_args.message, "Ping")

        next_args = ap.parse_args(
            translate_plugin_first_argv(
                ["msg", "send", "scout", "--topic", "release", "--urgency", "next", "-m", "Later"]
            )
        )
        self.assertEqual(next_args.priority, "normal")

        later_args = ap.parse_args(
            translate_plugin_first_argv(
                ["msg", "send", "scout", "--topic", "release", "--urgency=later", "-m", "Later"]
            )
        )
        self.assertEqual(later_args.priority, "normal")

    def test_invalid_urgency_rejected_before_dispatch(self) -> None:
        called = []

        async def fake_execute(args, _client, _stdin):
            called.append(args)

        with (
            mock.patch.object(cli, "resolve_caller"),
            mock.patch.object(cli, "execute", side_effect=fake_execute),
        ):
            for bad in (
                ["msg", "send", "scout", "--topic", "release", "--urgency", "urgent", "-m", "Hi"],
                ["msg", "send", "scout", "--topic", "release", "--urgency=typo", "-m", "Hi"],
                ["msg", "send", "scout", "--topic", "release", "-m", "Hi", "--urgency"],
            ):
                err = io.StringIO()
                with self.subTest(argv=bad), redirect_stderr(err):
                    rc = cli.main(bad)
                self.assertEqual(rc, 2)
                self.assertIn("--urgency", err.getvalue())
        self.assertEqual(called, [])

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
            mock.patch.object(cli, "execute", side_effect=fake_execute),
        ):
            for name in ("send", "ask", "inbox"):
                with self.subTest(recipient=name):
                    rc = cli.main(["msg", name, "--topic", "status", "-m", "Hi"])
                    self.assertEqual(rc, 0)
        self.assertEqual(recipients, ["send", "ask", "inbox"])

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
