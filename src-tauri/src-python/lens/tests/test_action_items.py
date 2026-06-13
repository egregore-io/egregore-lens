import asyncio
import importlib
import logging
import os
import tempfile
import unittest
from pathlib import Path


class ActionItemsTests(unittest.TestCase):
    def _configure_modules(self, tmp: str):
        scaffold_cache = importlib.import_module("lens.scaffold_cache")
        schemas = importlib.import_module("lens.schemas")
        action_items = importlib.import_module("lens.bridge_parts.action_items")

        scaffold_cache.LENS_DATA_HOME = Path(tmp)
        scaffold_cache.CACHE_ROOT = Path(tmp) / "cache"
        scaffold_cache.UI_CACHE_DB_PATH = scaffold_cache.CACHE_ROOT / "ui-cache.sqlite3"
        action_items._connect_ui_cache_db = scaffold_cache._connect_ui_cache_db
        action_items.install_frontend_log_handler = lambda _app_handle: None
        action_items._emit_change = lambda *_args, **_kwargs: None
        action_items._runtime_registry = {}
        action_items.logger = logging.getLogger("test_action_items")
        for name in (
            "ActionItem",
            "ActionItemAssignee",
            "ActionItemOrigin",
            "ActionItemsListResult",
            "ActionItemCreateArgs",
            "ActionItemUpdateArgs",
            "ActionItemDeleteArgs",
        ):
            setattr(action_items, name, getattr(schemas, name))
        return scaffold_cache, schemas, action_items

    def test_action_items_table_and_commands_persist_tickets(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            os.environ["LENS_DATA_HOME"] = tmp
            scaffold_cache, schemas, action_items = self._configure_modules(tmp)

            item = schemas.ActionItem(
                id="ticket-1",
                title="Wire tickets",
                status="todo",
                priority="urgent",
                assignee=schemas.ActionItemAssignee(type="profile", id="builder"),
                acceptance_criteria="Rows survive restart.",
                origin=schemas.ActionItemOrigin(type="plan", id="02-action-board-tickets"),
                egregoreProjectId="project-1",
                repo="egregore-lens",
                createdAt=1000,
                updatedAt=1000,
                metadata={"waiting_on": "reviewer"},
            )

            created = asyncio.run(
                action_items.action_item_create(
                    schemas.ActionItemCreateArgs(item=item),
                    None,
                )
            )
            self.assertEqual(created.status, "todo")
            self.assertEqual(created.priority, "urgent")
            self.assertEqual(created.assignee.type, "profile")

            listed = asyncio.run(action_items.action_items_list(None))
            self.assertEqual(len(listed.items), 1)
            self.assertEqual(listed.items[0].id, "ticket-1")

            updated = asyncio.run(
                action_items.action_item_update(
                    schemas.ActionItemUpdateArgs(
                        id="ticket-1",
                        patch={"status": "blocked", "metadata": {"waiting_on": "reviewer"}},
                    ),
                    None,
                )
            )
            self.assertEqual(updated.status, "blocked")
            self.assertEqual(updated.metadata["waiting_on"], "reviewer")

            with scaffold_cache._connect_ui_cache_db() as conn:
                row = conn.execute(
                    "SELECT status, priority, project_id, repo FROM action_items WHERE id = ?",
                    ("ticket-1",),
                ).fetchone()
            self.assertEqual(row, ("blocked", "urgent", "project-1", "egregore-lens"))

            deleted = asyncio.run(
                action_items.action_item_delete(
                    schemas.ActionItemDeleteArgs(id="ticket-1"),
                    None,
                )
            )
            self.assertTrue(deleted)
            self.assertEqual(asyncio.run(action_items.action_items_list(None)).items, [])

    def test_blocked_waiting_on_notifies_live_session_id(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            os.environ["LENS_DATA_HOME"] = tmp
            _scaffold_cache, schemas, action_items = self._configure_modules(tmp)
            notifications: list[tuple[str, dict]] = []

            class FakeSession:
                def notify(self, message: str, **kwargs):
                    notifications.append((message, kwargs))

            class FakeRunner:
                _session = FakeSession()

            class FakeRuntime:
                runner = FakeRunner()
                agent = None
                profile_id = "reviewer-profile"

            action_items._runtime_registry = {"session-reviewer": FakeRuntime()}
            item = schemas.ActionItem(
                id="ticket-3",
                title="Needs review",
                status="todo",
                createdAt=1000,
                updatedAt=1000,
            )
            asyncio.run(action_items.action_item_create(schemas.ActionItemCreateArgs(item=item), None))

            asyncio.run(
                action_items.action_item_update(
                    schemas.ActionItemUpdateArgs(
                        id="ticket-3",
                        patch={
                            "status": "blocked",
                            "metadata": {"waiting_on": "session-reviewer"},
                        },
                    ),
                    None,
                )
            )

            self.assertEqual(len(notifications), 1)
            self.assertIn("Needs review", notifications[0][0])
            self.assertEqual(notifications[0][1]["source"], "lens.action-board")
            self.assertEqual(notifications[0][1]["level"], "warning")

    def test_blocked_waiting_on_can_target_live_profile_id(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            os.environ["LENS_DATA_HOME"] = tmp
            _scaffold_cache, schemas, action_items = self._configure_modules(tmp)
            notifications: list[str] = []

            class FakeSession:
                def notify(self, message: str, **_kwargs):
                    notifications.append(message)

            class FakeRunner:
                _session = FakeSession()

            class FakeRuntime:
                runner = FakeRunner()
                agent = None
                profile_id = "builder"

            action_items._runtime_registry = {"session-builder": FakeRuntime()}
            item = schemas.ActionItem(
                id="ticket-4",
                title="Profile target",
                status="todo",
                createdAt=1000,
                updatedAt=1000,
            )
            asyncio.run(action_items.action_item_create(schemas.ActionItemCreateArgs(item=item), None))

            asyncio.run(
                action_items.action_item_update(
                    schemas.ActionItemUpdateArgs(
                        id="ticket-4",
                        patch={"status": "blocked", "metadata": {"waiting_on": "builder"}},
                    ),
                    None,
                )
            )

            self.assertEqual(len(notifications), 1)
            self.assertIn("Profile target", notifications[0])

    def test_action_item_metadata_rejects_nested_values(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            os.environ["LENS_DATA_HOME"] = tmp
            _scaffold_cache, schemas, action_items = self._configure_modules(tmp)

            item = schemas.ActionItem(
                id="ticket-2",
                title="Bad metadata",
                createdAt=1000,
                updatedAt=1000,
                metadata={"nested": {"nope": True}},
            )

            with self.assertRaises(RuntimeError):
                asyncio.run(
                    action_items.action_item_create(
                        schemas.ActionItemCreateArgs(item=item),
                        None,
                    )
                )


if __name__ == "__main__":
    unittest.main()
