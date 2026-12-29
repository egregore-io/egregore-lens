"""Unit tests for the single typed lens-cmd command registry."""
from __future__ import annotations

import io
import json
import sys
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
import unittest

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
        # Old names pass through unchanged.
        legacy = ["projects", "ticket", "show", "T-1"]
        self.assertEqual(translate_plugin_first_argv(legacy), legacy)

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
