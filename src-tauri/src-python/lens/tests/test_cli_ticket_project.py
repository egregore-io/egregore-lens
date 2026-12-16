"""Unit tests for T-1673: CLI ticket project default & display name resolution."""
from __future__ import annotations

import asyncio
import unittest

from lens import cli


PROJECTS = [
    {"id": "58838ccc278b435c9cb1a7142f505dad", "name": "Nexus", "status": "active"},
    {"id": "proj-archived", "name": "Legacy", "status": "archived"},
    {"id": "proj-active", "name": "Legacy", "status": "active"},
]


class _FakeClient:
    def __init__(self, projects: list[dict]) -> None:
        self._projects = projects

    async def invoke(self, method: str, payload: dict) -> dict:
        if method == "projects.list_projects":
            return {"projects": self._projects}
        raise AssertionError(f"unexpected invoke: {method}")


class CliTicketProjectTests(unittest.TestCase):
    def test_explicit_project_id_sets_both_id_and_display_name(self) -> None:
        pid, pname = asyncio.run(
            cli._resolve_ticket_project(
                _FakeClient(PROJECTS),
                "58838ccc278b435c9cb1a7142f505dad",
                env={},
            )
        )
        self.assertEqual(pid, "58838ccc278b435c9cb1a7142f505dad")
        self.assertEqual(pname, "Nexus")

    def test_explicit_project_name_is_case_insensitive_and_prefers_active(self) -> None:
        pid, pname = asyncio.run(
            cli._resolve_ticket_project(_FakeClient(PROJECTS), "legacy", env={})
        )
        self.assertEqual(pid, "proj-active")
        self.assertEqual(pname, "Legacy")

    def test_omitted_project_defaults_to_nexus_project_env(self) -> None:
        pid, pname = asyncio.run(
            cli._resolve_ticket_project(
                _FakeClient(PROJECTS),
                "",
                env={"NEXUS_PROJECT": "nexus"},
            )
        )
        self.assertEqual(pid, "58838ccc278b435c9cb1a7142f505dad")
        self.assertEqual(pname, "Nexus")

    def test_omitted_project_without_env_returns_empty_pair(self) -> None:
        pid, pname = asyncio.run(
            cli._resolve_ticket_project(_FakeClient(PROJECTS), "", env={})
        )
        self.assertEqual((pid, pname), ("", ""))


if __name__ == "__main__":
    unittest.main()
