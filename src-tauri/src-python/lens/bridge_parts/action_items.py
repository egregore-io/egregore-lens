"""Action Board ticket persistence.

Action Board is Lens-owned product state. The rows live in the UI cache DB,
while execution semantics stay in Egregore and are only signaled through
recorded bus facts.
"""

from __future__ import annotations

import json
import logging
import time
import uuid
from typing import Any, TYPE_CHECKING

from lens.bridge_events import emit_change as _emit_change
from lens.log_bridge import install_frontend_log_handler
from lens.runtime_registry import _runtime_registry
from lens.scaffold_cache import _connect_ui_cache_db
from lens.schemas import (
    ActionItem,
    ActionItemCreateArgs,
    ActionItemDeleteArgs,
    ActionItemUpdateArgs,
    ActionItemsListResult,
)

if TYPE_CHECKING:
    from pytauri import AppHandle

logger = logging.getLogger(__name__)

_ACTION_STATUSES = {
    "backlog",
    "todo",
    "in_progress",
    "in_review",
    "done",
    "blocked",
    "cancelled",
}
_ACTION_PRIORITIES = {"urgent", "high", "medium", "low", "none"}
_ASSIGNEE_TYPES = {"user", "profile", "squad"}
_ORIGIN_TYPES = {"user", "agent", "plan", "comment", "autopilot"}
_PRIMITIVE_METADATA_TYPES = (str, int, float, bool, type(None))


def _action_item_json(item: ActionItem) -> dict[str, Any]:
    data = item.model_dump()
    return _normalize_action_item_dict(data)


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
    item["labels"] = [str(value) for value in item.get("labels") or [] if str(value).strip()]
    item["linkedSessionIds"] = [
        str(value) for value in item.get("linkedSessionIds") or [] if str(value).strip()
    ]
    for field in (
        "dueDate",
        "scheduledStart",
        "scheduledEnd",
        "repoUrl",
        "branch",
        "linkedFile",
        "linkedPullRequest",
        "linkedIssue",
        "linearKey",
        "linearUrl",
        "externalId",
        "runId",
        "sessionId",
        "lastAgentStatus",
        "lastAgentError",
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


def _flat_primitive_metadata(value: Any) -> dict[str, Any]:
    if not isinstance(value, dict):
        return {}
    out: dict[str, Any] = {}
    for key, item in value.items():
        if not isinstance(item, _PRIMITIVE_METADATA_TYPES):
            raise RuntimeError("action item metadata values must be primitive")
        out[str(key)] = item
    return out


def _json_text(value: Any) -> str:
    return json.dumps(value, separators=(",", ":"), sort_keys=True)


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
            id,
            title,
            description,
            status,
            priority,
            assignee_json,
            acceptance_criteria,
            origin_json,
            parent_id,
            project_id,
            repo,
            metadata_json,
            item_json,
            created_at,
            updated_at,
            completed_at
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


def _emit_ticket_fact(kind: str, item: dict[str, Any], *, previous: dict[str, Any] | None = None) -> None:
    try:
        from egregore.core.bus import emit

        emit(
            "recorded",
            {
                "ticket_id": item["id"],
                "title": item["title"],
                "status": item["status"],
                "priority": item["priority"],
                "project_id": item.get("egregoreProjectId") or None,
                "repo": item.get("repo") or "",
                "metadata": item.get("metadata") or {},
                "previous_status": (previous or {}).get("status"),
            },
            kind=kind,
            source="lens.action-board",
            meta={"ticket_id": item["id"], "project_id": item.get("egregoreProjectId") or None},
        )
    except Exception:
        logger.debug("[action-board] ticket bus fact dropped: %s", kind, exc_info=True)


def _fact_kind_for_update(item: dict[str, Any], previous: dict[str, Any] | None) -> str | None:
    if previous is None:
        return "ticket.created"
    old_status = previous.get("status")
    new_status = item.get("status")
    if old_status != new_status:
        if new_status == "in_progress":
            return "ticket.claimed"
        if new_status == "blocked":
            return "ticket.blocked"
        if new_status == "done":
            return "ticket.completed"
        return "ticket.status_changed"
    return None


def _waiting_on_value(item: dict[str, Any]) -> str:
    metadata = item.get("metadata")
    if not isinstance(metadata, dict):
        return ""
    return str(metadata.get("waiting_on") or "").strip()


def _runtime_session(runtime: Any) -> Any | None:
    runner = getattr(runtime, "runner", None)
    session = getattr(runner, "_session", None)
    if session is not None and callable(getattr(session, "notify", None)):
        return session
    wrapper = getattr(runtime, "agent", None)
    agent = getattr(wrapper, "_agent", wrapper)
    session = getattr(agent, "_session", None)
    if session is not None and callable(getattr(session, "notify", None)):
        return session
    return None


def _resolve_waiting_on_runtime(waiting_on: str) -> tuple[str, Any, Any] | None:
    target = str(waiting_on or "").strip()
    if not target:
        return None
    runtime = _runtime_registry.get(target)
    if runtime is not None:
        session = _runtime_session(runtime)
        if session is not None:
            return target, runtime, session
    for session_id, runtime in list(_runtime_registry.items()):
        if str(getattr(runtime, "profile_id", "") or "") != target:
            continue
        session = _runtime_session(runtime)
        if session is not None:
            return str(session_id), runtime, session
    return None


def _maybe_notify_blocked_waiting_on(
    item: dict[str, Any],
    previous: dict[str, Any] | None = None,
) -> None:
    if item.get("status") != "blocked":
        return
    waiting_on = _waiting_on_value(item)
    if not waiting_on:
        return
    if previous is not None and previous.get("status") == "blocked":
        previous_waiting_on = _waiting_on_value(previous)
        if previous_waiting_on == waiting_on:
            return
    try:
        resolved = _resolve_waiting_on_runtime(waiting_on)
        if resolved is None:
            logger.debug("[action-board] no live waiting_on target for %s", waiting_on)
            return
        target_session_id, _runtime, session = resolved
        title = item.get("title") or item["id"]
        project_id = item.get("egregoreProjectId") or "unlinked project"
        message = (
            f'Action item "{title}" is blocked waiting on {waiting_on}. '
            f"Ticket: {item['id']}. Project: {project_id}."
        )
        session.notify(
            message,
            source="lens.action-board",
            level="warning",
            priority="later",
        )
        logger.info(
            "[action-board] notified waiting_on target=%s session=%s ticket=%s",
            waiting_on,
            target_session_id,
            item["id"],
        )
    except Exception:
        logger.debug(
            "[action-board] waiting_on notification dropped for ticket %s",
            item.get("id"),
            exc_info=True,
        )


async def action_items_list(app_handle: AppHandle) -> ActionItemsListResult:
    install_frontend_log_handler(app_handle)
    with _connect_ui_cache_db() as conn:
        rows = conn.execute(
            """
            SELECT item_json
            FROM action_items
            ORDER BY updated_at DESC, created_at DESC
            """
        ).fetchall()
    return ActionItemsListResult(items=[_action_item_from_row(row) for row in rows])


async def action_item_create(
    body: ActionItemCreateArgs,
    app_handle: AppHandle,
) -> ActionItem:
    install_frontend_log_handler(app_handle)
    item = _action_item_json(body.item)
    with _connect_ui_cache_db() as conn:
        _upsert_action_item(conn, item)
    _emit_ticket_fact("ticket.created", item)
    _maybe_notify_blocked_waiting_on(item)
    _emit_change(app_handle, "action_items_changed", {"id": item["id"], "created": True})
    return ActionItem(**item)


async def action_item_update(
    body: ActionItemUpdateArgs,
    app_handle: AppHandle,
) -> ActionItem:
    install_frontend_log_handler(app_handle)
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
    fact_kind = _fact_kind_for_update(item, previous)
    if fact_kind:
        _emit_ticket_fact(fact_kind, item, previous=previous)
    _maybe_notify_blocked_waiting_on(item, previous)
    _emit_change(app_handle, "action_items_changed", {"id": item["id"], "updated": True})
    return ActionItem(**item)


async def action_item_delete(
    body: ActionItemDeleteArgs,
    app_handle: AppHandle,
) -> bool:
    install_frontend_log_handler(app_handle)
    action_id = str(body.id or "").strip()
    if not action_id:
        raise RuntimeError("action item id cannot be empty")
    with _connect_ui_cache_db() as conn:
        conn.execute("DELETE FROM action_items WHERE id = ?", (action_id,))
    _emit_change(app_handle, "action_items_changed", {"id": action_id, "deleted": True})
    return True
