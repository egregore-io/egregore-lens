"""Action item persistence commands for the projects domain.

Portable — only SQLite + schemas. No runtime/session_manager coupling.
"""
from __future__ import annotations

import json
import logging
import sqlite3
import time
import uuid
from collections.abc import Iterator
from contextlib import contextmanager
from typing import Any, TYPE_CHECKING

from lens.bridge_events import emit_change
from lens.schemas import (
    ActionItem,
    ActionItemCreateArgs,
    ActionItemDeleteArgs,
    ActionItemUpdateArgs,
    ActionItemsListResult,
)
from lens.stores.scaffold_cache import _connect_ui_cache_db

if TYPE_CHECKING:
    from pytauri import AppHandle

logger = logging.getLogger(__name__)

_ACTION_STATUSES = {
    "backlog", "todo", "in_progress", "in_review", "done", "blocked", "cancelled",
}
_ACTION_PRIORITIES = {"urgent", "high", "medium", "low", "none"}
_ASSIGNEE_TYPES = {"user", "profile", "squad"}
_ORIGIN_TYPES = {"user", "agent", "plan", "comment", "autopilot"}
_PRIMITIVE_METADATA_TYPES = (str, int, float, bool, type(None))


# ---------------------------------------------------------------------------
# Internal helpers
# ---------------------------------------------------------------------------

@contextmanager
def _write_transaction() -> Iterator[sqlite3.Connection]:
    """One committed write under the store's write lock (``BEGIN IMMEDIATE``).

    Every Action Board invariant that spans rows (task <-> track <-> project)
    is checked inside this transaction, so a concurrent writer cannot slip in
    between the check and the write. Any error rolls everything back.
    """
    conn = _connect_ui_cache_db()
    try:
        conn.execute("BEGIN IMMEDIATE")
        yield conn
        conn.commit()
    except BaseException:
        conn.rollback()
        raise
    finally:
        conn.close()


@contextmanager
def _read_connection() -> Iterator[sqlite3.Connection]:
    conn = _connect_ui_cache_db()
    try:
        yield conn
    finally:
        conn.close()


def _json_text(value: Any) -> str:
    return json.dumps(value, separators=(",", ":"), sort_keys=True)


def _flat_primitive_metadata(value: Any) -> dict[str, Any]:
    if not isinstance(value, dict):
        return {}
    out: dict[str, Any] = {}
    for key, item in value.items():
        if not isinstance(item, _PRIMITIVE_METADATA_TYPES):
            raise RuntimeError("action item metadata values must be primitive")
        out[str(key)] = item
    return out


def _legacy_status(value: Any) -> str:
    raw = str(value or "").strip()
    return {
        "doing": "in_progress",
        "review": "in_review",
        "staged": "todo",
        "executing": "in_progress",
    }.get(raw, raw)


def _normalize_action_item_dict(raw: dict[str, Any]) -> dict[str, Any]:
    now = int(time.time() * 1000)
    item = dict(raw or {})
    item["id"] = str(item.get("id") or uuid.uuid4().hex)
    item["title"] = str(item.get("title") or "Untitled action")
    item["description"] = str(item.get("description") or "")
    status = _legacy_status(item.get("status"))
    item["status"] = status if status in _ACTION_STATUSES else "todo"
    priority = str(item.get("priority") or "").strip()
    item["priority"] = priority if priority in _ACTION_PRIORITIES else "medium"
    assignee = item.get("assignee")
    if isinstance(assignee, str):
        assignee = {"type": "user", "id": assignee}
    if not isinstance(assignee, dict):
        assignee = {}
    assignee_type = str(assignee.get("type") or "user")
    item["assignee"] = {
        "type": assignee_type if assignee_type in _ASSIGNEE_TYPES else "user",
        "id": str(assignee.get("id") or ""),
    }
    item["acceptance_criteria"] = str(item.get("acceptance_criteria") or "")
    origin = item.get("origin")
    if not isinstance(origin, dict):
        origin = {}
    origin_type = str(origin.get("type") or "user")
    item["origin"] = {
        "type": origin_type if origin_type in _ORIGIN_TYPES else "user",
        "id": str(origin.get("id") or ""),
    }
    parent_id = item.get("parent_id")
    item["parent_id"] = str(parent_id) if parent_id else None
    item["egregoreProjectId"] = str(item.get("egregoreProjectId") or item.get("project_id") or "")
    item["repo"] = str(item.get("repo") or "")
    item["metadata"] = _flat_primitive_metadata(item.get("metadata"))
    item["owner"] = str(item.get("owner") or "unassigned")
    item["executionMode"] = str(item.get("executionMode") or "manual")
    item["source"] = str(item.get("source") or "lens")
    item["project"] = str(item.get("project") or "")
    item["labels"] = [str(v) for v in item.get("labels") or [] if str(v).strip()]
    item["linkedSessionIds"] = [
        str(v) for v in item.get("linkedSessionIds") or [] if str(v).strip()
    ]
    for field in (
        "dueDate", "scheduledStart", "scheduledEnd", "repoUrl", "branch",
        "linkedFile", "linkedPullRequest", "linkedIssue", "linearKey",
        "linearUrl", "externalId", "runId", "sessionId",
        "lastAgentStatus", "lastAgentError",
    ):
        item[field] = str(item.get(field) or "")
    estimate = item.get("estimateMinutes")
    item["estimateMinutes"] = estimate if isinstance(estimate, int) else None
    item["lastAgentEventAt"] = (
        item.get("lastAgentEventAt")
        if isinstance(item.get("lastAgentEventAt"), int)
        else None
    )
    item["createdAt"] = item.get("createdAt") if isinstance(item.get("createdAt"), int) else now
    item["updatedAt"] = item.get("updatedAt") if isinstance(item.get("updatedAt"), int) else now
    item["completedAt"] = item.get("completedAt") if isinstance(item.get("completedAt"), int) else None
    return item


def _action_item_json(item: ActionItem) -> dict[str, Any]:
    return _normalize_action_item_dict(item.model_dump())


def _action_item_from_row(row: Any) -> ActionItem:
    try:
        payload = json.loads(str(row[0] or "{}"))
    except Exception:
        payload = {}
    return ActionItem(**_normalize_action_item_dict(payload))


def _upsert_action_item(conn: Any, item: dict[str, Any]) -> None:
    now_s = float(item["updatedAt"]) / 1000
    created_s = float(item["createdAt"]) / 1000
    completed = item.get("completedAt")
    conn.execute(
        """
        INSERT INTO action_items (
            id, title, description, status, priority,
            assignee_json, acceptance_criteria, origin_json, parent_id,
            project_id, repo, metadata_json, item_json,
            created_at, updated_at, completed_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
            title = excluded.title,
            description = excluded.description,
            status = excluded.status,
            priority = excluded.priority,
            assignee_json = excluded.assignee_json,
            acceptance_criteria = excluded.acceptance_criteria,
            origin_json = excluded.origin_json,
            parent_id = excluded.parent_id,
            project_id = excluded.project_id,
            repo = excluded.repo,
            metadata_json = excluded.metadata_json,
            item_json = excluded.item_json,
            updated_at = excluded.updated_at,
            completed_at = excluded.completed_at
        """,
        (
            item["id"],
            item["title"],
            item["description"],
            item["status"],
            item["priority"],
            _json_text(item["assignee"]),
            item["acceptance_criteria"],
            _json_text(item["origin"]),
            item["parent_id"],
            item["egregoreProjectId"] or None,
            item["repo"],
            _json_text(item["metadata"]),
            _json_text(item),
            created_s,
            now_s,
            float(completed) / 1000 if isinstance(completed, int) else None,
        ),
    )


# ---------------------------------------------------------------------------
# Command implementations
# ---------------------------------------------------------------------------

async def action_items_list_impl(app_handle: "AppHandle") -> ActionItemsListResult:
    with _connect_ui_cache_db() as conn:
        rows = conn.execute(
            "SELECT item_json FROM action_items ORDER BY updated_at DESC, created_at DESC"
        ).fetchall()
    return ActionItemsListResult(items=[_action_item_from_row(row) for row in rows])


async def action_item_create_impl(
    body: ActionItemCreateArgs,
    app_handle: "AppHandle",
) -> ActionItem:
    item = _action_item_json(body.item)
    with _connect_ui_cache_db() as conn:
        _upsert_action_item(conn, item)
    emit_change(app_handle, "action_items_changed", {"id": item["id"], "created": True})
    return ActionItem(**item)


async def action_item_update_impl(
    body: ActionItemUpdateArgs,
    app_handle: "AppHandle",
) -> ActionItem:
    action_id = str(body.id or "").strip()
    if not action_id:
        raise RuntimeError("action item id cannot be empty")
    with _connect_ui_cache_db() as conn:
        row = conn.execute(
            "SELECT item_json FROM action_items WHERE id = ?",
            (action_id,),
        ).fetchone()
        if row is None:
            raise RuntimeError(f"action item not found: {action_id}")
        previous = _action_item_from_row(row).model_dump()
        patch = dict(body.patch or {})
        patch["id"] = action_id
        patch["updatedAt"] = int(time.time() * 1000)
        if patch.get("status") == "done" and not patch.get("completedAt"):
            patch["completedAt"] = patch["updatedAt"]
        if patch.get("status") and patch.get("status") != "done":
            patch.setdefault("completedAt", None)
        item = _normalize_action_item_dict({**previous, **patch})
        _upsert_action_item(conn, item)
    emit_change(app_handle, "action_items_changed", {"id": item["id"], "updated": True})
    return ActionItem(**item)


async def action_item_delete_impl(
    body: ActionItemDeleteArgs,
    app_handle: "AppHandle",
) -> bool:
    action_id = str(body.id or "").strip()
    if not action_id:
        raise RuntimeError("action item id cannot be empty")
    with _connect_ui_cache_db() as conn:
        conn.execute("DELETE FROM action_items WHERE id = ?", (action_id,))
    emit_change(app_handle, "action_items_changed", {"id": action_id, "deleted": True})
    return True
