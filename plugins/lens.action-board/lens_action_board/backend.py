"""Action Board MCP plugin backend.

Binds the manifest-declared Action Board tools to Lens's real Action Board
SQLite stores (``action_items``, ``action_item_updates``,
``action_item_associations``, ``comment_threads`` / ``comment_entries``),
resolving exact per-project resource scopes and execution fences for resource
consistency and stamping calling-agent attribution on every mutation.
"""

from __future__ import annotations

import logging

import json
import re
import time
import uuid
from typing import Any

from lens.domains.comments.availability import require_available as require_comments_available
from lens.domains.comments.threads import comment_threads_list_impl
from lens.domains.projects import board_lane, ticket_rules
from lens.domains.projects.action_board_rules import multiline_text, single_line_text
from lens.domains.projects.action_column_rules import ColumnsCache, item_scope, read_scope_columns
from lens.domains.projects.action_item_associations import (
    action_item_associations_list_impl,
    action_item_document_add_impl,
    action_item_link_add_impl,
)
from lens.domains.projects.action_item_updates import (
    action_item_update_add_impl,
    action_item_updates_list_impl,
)
from lens.domains.projects.action_item_labels import normalize_label
from lens.domains.projects.action_items import (
    ActionItemProjectMismatchError,
    _read_connection,
    _snapshot,
    _write_transaction,
    action_item_create_impl,
    action_item_delete_impl,
    action_item_label_impl,
    action_item_update_impl,
    action_items_list_impl,
)
from lens.json_safety import to_jsonable
from lens.plugin.host import BackendHost
from lens.plugin.tool_permissions import PluginToolCaller
from lens.plugin.tools import (
    PluginToolError,
    ResolvedToolAuthorization,
    ToolConflictError,
    ToolInvalidInputError,
    current_authorization_fence,
)
from lens.schemas import (
    ActionItem,
    ActionItemAssignee,
    ActionItemAssociationsListArgs,
    ActionItemCreateArgs,
    ActionItemDeleteArgs,
    ActionItemDocumentAddArgs,
    ActionItemLabelArgs,
    ActionItemLinkAddArgs,
    ActionItemOrigin,
    ActionItemUpdateAddArgs,
    ActionItemUpdateArgs,
    ActionItemUpdatesListArgs,
    CommentThreadsListArgs,
)
from lens.stores import comment_lifecycle as lifecycle
from lens.stores.comment_replies import append_agent_reply
from lens.stores.comments_moved import discussions_moved, read_in_nexus, refuse_moved

MCP_COMMENT_PROVIDER_ID = "lens.plugin-mcp"
_TICKET_REF_RE = re.compile(r"^T-([1-9][0-9]*)$")
_THREAD_REF_RE = re.compile(r"^(?:T-[1-9][0-9]*/)?TH-([1-9][0-9]*)$")
_TERMINAL_KINDS = frozenset(("done", "dropped"))


def _resolve_ticket_row(item_id_or_ref: str) -> tuple[str, str, int | None] | None:
    """Resolve UUID or ``T-<n>`` to ``(item_id, project_id, ref_number)``."""
    raw = str(item_id_or_ref or "").strip()
    if not raw:
        return None
    with _read_connection() as conn:
        match = _TICKET_REF_RE.fullmatch(raw)
        if match:
            row = conn.execute(
                "SELECT id, COALESCE(project_id, ''), ref_number FROM action_items WHERE ref_number = ?",
                (int(match.group(1)),),
            ).fetchone()
        else:
            row = conn.execute(
                "SELECT id, COALESCE(project_id, ''), ref_number FROM action_items WHERE id = ?",
                (raw,),
            ).fetchone()
    if row is None:
        return None
    return str(row[0]), str(row[1] or ""), None if row[2] is None else int(row[2])


def _require_ticket_row(item_id_or_ref: str) -> tuple[str, str, int | None]:
    resolved = _resolve_ticket_row(item_id_or_ref)
    if resolved is None:
        raise PluginToolError(-32001, "not_found", f"action item not found: {item_id_or_ref}")
    return resolved


def _scope_seg(project_id: str | None) -> str:
    val = (project_id or "").strip()
    return val if val else "_"


def _ticket(arguments: dict[str, Any]) -> bool:
    return arguments.get("workShape") != "general"


def _check_shape(arguments: dict[str, Any], *keys: str) -> None:
    for key in keys:
        if not arguments.get(key):
            continue
        item_id, _, _ = _require_ticket_row(arguments[key])
        with _read_connection() as conn:
            row = conn.execute("SELECT item_json FROM action_items WHERE id = ?", (item_id,)).fetchone()
        if row is None:
            raise PluginToolError(-32001, "not_found", "action item no longer exists")
        try:
            ticket_rules.require_shape(json.loads(row[0]), ticket=_ticket(arguments))
        except ValueError as exc:
            raise ToolInvalidInputError(str(exc)) from exc


def _effective_create_project_id(arguments: dict[str, Any], caller: PluginToolCaller) -> str:
    """Resolve parent and canonical project before authorization and fence them on write."""
    parent = arguments.get("parentId")
    _check_shape(arguments, "parentId")
    inherited = _require_ticket_row(parent)[1] if parent else None
    requested = arguments.get("projectId", inherited if parent else caller.project_id) or ""
    if not _ticket(arguments) and not requested and not inherited:
        return ""
    try:
        with _read_connection() as conn:
            project_id, _ = ticket_rules.named_project(conn, requested)
    except ValueError as exc:
        raise ToolInvalidInputError(f"projectId: {exc}") from exc
    if inherited is not None and project_id != inherited:
        raise ToolInvalidInputError("Subtasks inherit the parent project")
    return project_id


def _create_scope_resolver(
    arguments: dict[str, Any],
    caller: PluginToolCaller,
) -> ResolvedToolAuthorization:
    project_id = _effective_create_project_id(arguments, caller)
    scopes: list[str] = [f"mcp:action_board/write/{_scope_seg(project_id)}"]
    parent_fence: dict[str, str] | None = None
    parent_raw = arguments.get("parentId")
    if isinstance(parent_raw, str) and parent_raw.strip():
        parent_id, parent_proj, _ = _require_ticket_row(parent_raw)
        parent_scope = f"mcp:action_board/write/{_scope_seg(parent_proj)}"
        if parent_scope not in scopes:
            scopes.append(parent_scope)
        parent_fence = {"itemId": parent_id, "projectId": parent_proj}
    return ResolvedToolAuthorization(
        scopes=tuple(scopes),
        fence={
            "effectiveProjectId": project_id,
            "parent": parent_fence,
        },
    )


def _ticket_write_scope_resolver(
    arguments: dict[str, Any],
    _caller: PluginToolCaller,
) -> ResolvedToolAuthorization:
    """Resolve the target ticket's ACTUAL stored project and bind an execution fence.

    Captures the target row's canonical ``id`` and stored ``project_id`` (plus
    destination ``projectId`` and linked ``parentId`` when present) so the
    registry can revalidate after any approval wait and the write transaction
    can enforce exact project constraints atomically.
    """
    raw_id = arguments.get("itemId")
    resolved = _resolve_ticket_row(str(raw_id)) if isinstance(raw_id, str) else None
    stored_id = resolved[0] if resolved is not None else None
    stored_project = resolved[1] if resolved is not None else ""
    scopes = [f"mcp:action_board/write/{_scope_seg(stored_project)}"]
    dest_project: str | None = None
    if "projectId" in arguments and isinstance(arguments["projectId"], str):
        dest_project = arguments["projectId"].strip()
        dest_scope = f"mcp:action_board/write/{_scope_seg(dest_project)}"
        if dest_scope not in scopes:
            scopes.append(dest_scope)
    parent_fence: dict[str, str] | None = None
    parent_raw = arguments.get("parentId")
    if isinstance(parent_raw, str) and parent_raw.strip():
        parent_resolved = _resolve_ticket_row(parent_raw)
        if parent_resolved is not None:
            parent_id, parent_proj, _ = parent_resolved
            parent_scope = f"mcp:action_board/write/{_scope_seg(parent_proj)}"
            if parent_scope not in scopes:
                scopes.append(parent_scope)
            parent_fence = {"itemId": parent_id, "projectId": parent_proj}
    return ResolvedToolAuthorization(
        scopes=tuple(scopes),
        fence={
            "itemId": stored_id,
            "sourceProjectId": stored_project,
            "destProjectId": dest_project,
            "parent": parent_fence,
        },
    )


def _ticket_delete_scope_resolver(
    arguments: dict[str, Any],
    _caller: PluginToolCaller,
) -> ResolvedToolAuthorization:
    raw_id = arguments.get("itemId")
    resolved = _resolve_ticket_row(str(raw_id)) if isinstance(raw_id, str) else None
    stored_id = resolved[0] if resolved is not None else None
    stored_project = resolved[1] if resolved is not None else ""
    return ResolvedToolAuthorization(
        scopes=(f"mcp:action_board/delete/{_scope_seg(stored_project)}",),
        fence={
            "itemId": stored_id,
            "sourceProjectId": stored_project,
        },
    )


def _link_write_scope_resolver(
    arguments: dict[str, Any],
    caller: PluginToolCaller,
) -> ResolvedToolAuthorization:
    base = _ticket_write_scope_resolver(arguments, caller)
    scopes = list(base.scopes)
    fence = dict(base.fence)
    target_fence: dict[str, str] | None = None
    target_raw = arguments.get("targetItemId")
    if isinstance(target_raw, str) and target_raw.strip():
        target = _resolve_ticket_row(target_raw)
        if target is not None:
            target_scope = f"mcp:action_board/write/{_scope_seg(target[1])}"
            if target_scope not in scopes:
                scopes.append(target_scope)
            target_fence = {"itemId": target[0], "projectId": target[1]}
    fence["target"] = target_fence
    return ResolvedToolAuthorization(scopes=tuple(scopes), fence=fence)


def _bind_existing_ticket_fence(
    arguments: dict[str, Any],
    *,
    effect: str = "write",
) -> tuple[str, str, int | None]:
    """Return ``(item_id, expected_project_id, ref_number)`` bound to the fence.

    Refuses if the caller's optional ``expectedProjectId`` disagrees with the
    server-captured project, or if the ticket no longer exists.
    """
    _check_shape(arguments, "itemId", "parentId", "targetItemId")
    fence = current_authorization_fence()
    fence_item_id = fence.get("itemId")
    if isinstance(fence_item_id, str) and fence_item_id:
        expected_project = str(fence.get("sourceProjectId") or "")
        caller_expected = arguments.get("expectedProjectId")
        if caller_expected is not None and str(caller_expected) != expected_project:
            raise ToolConflictError(
                "target ticket project does not match expectedProjectId",
                resource_scope=f"mcp:action_board/{effect}/{_scope_seg(expected_project)}",
            )
        resolved = _resolve_ticket_row(fence_item_id)
        if resolved is None:
            raise PluginToolError(-32001, "not_found", f"action item not found: {arguments['itemId']}")
        return fence_item_id, expected_project, resolved[2]
    return _require_ticket_row(arguments["itemId"])


def _task_subject_json(task_id: str) -> str:
    return json.dumps(
        {"kind": "task", "taskId": task_id, "v": 1},
        separators=(",", ":"),
        sort_keys=True,
        ensure_ascii=False,
    )


async def _list_items(
    arguments: dict[str, Any],
    _caller: PluginToolCaller,
    app_handle: Any,
) -> dict[str, Any]:
    _check_shape(arguments, "parentId")
    listed = await action_items_list_impl(app_handle)
    project_id = arguments.get("projectId")
    status = arguments.get("status")
    track_id = arguments.get("trackId")
    assignee = arguments.get("assignee")
    parent_id = arguments.get("parentId")
    query_raw = str(arguments.get("query") or "").strip()
    query = query_raw.lower()
    include_closed = arguments.get("includeClosed", True)
    limit = int(arguments.get("limit", 50))

    resolved_parent: str | None = None
    if isinstance(parent_id, str) and parent_id.strip():
        parent_row = _resolve_ticket_row(parent_id)
        resolved_parent = parent_row[0] if parent_row is not None else parent_id.strip()

    def _passes_filters(item: ActionItem, columns: ColumnsCache) -> bool:
        if (item.metadata.get("workShape") == "general") == _ticket(arguments):
            return False
        if project_id is not None and item.egregoreProjectId != project_id:
            return False
        if status is not None and item.status != status:
            return False
        if track_id is not None and (item.trackId or "") != track_id:
            return False
        if assignee is not None:
            item_assignee = (item.assignee.id if item.assignee else "") or item.owner or ""
            if item_assignee != assignee:
                return False
        if resolved_parent is not None and (item.parent_id or "") != resolved_parent:
            return False
        if not include_closed:
            scope = columns.get(item.egregoreProjectId or "")
            if scope.kind_of(item.status) in _TERMINAL_KINDS:
                return False
        return True

    with _read_connection() as conn, _snapshot(conn):
        columns = ColumnsCache(conn)
        matched: list[dict[str, Any]] = []
        if query_raw:
            from lens.domains.projects.ticket_search_index import search_tickets_in_conn

            by_id = {item.id: item for item in listed.items}
            seen_ids: set[str] = set()
            search_res = search_tickets_in_conn(
                conn,
                query=query_raw,
                project_id=project_id,
                include_closed=bool(include_closed),
                include_ideas=True,
                include_archived=False,
                limit=200,
            )
            for hit in search_res.matches:
                item = by_id.get(hit.item_id)
                if item is None or item.id in seen_ids or not _passes_filters(item, columns):
                    continue
                seen_ids.add(item.id)
                matched.append(to_jsonable(item))
            # Preserve exact substring hits (e.g. assignee IDs or uncommon tokens) after semantic hits.
            for item in listed.items:
                if item.id in seen_ids or not _passes_filters(item, columns):
                    continue
                haystack = " ".join(
                    part
                    for part in (
                        item.ref or "",
                        item.id,
                        item.title,
                        item.description,
                        " ".join(item.labels),
                        item.assignee.id if item.assignee else "",
                    )
                    if part
                ).lower()
                if query in haystack:
                    seen_ids.add(item.id)
                    matched.append(to_jsonable(item))
        else:
            for item in listed.items:
                if not _passes_filters(item, columns):
                    continue
                matched.append(to_jsonable(item))

    total = len(matched)
    page = matched[:limit]
    return {
        "items": page,
        "total": total,
        "truncated": total > limit,
    }


async def _get_item(
    arguments: dict[str, Any],
    _caller: PluginToolCaller,
    app_handle: Any,
) -> dict[str, Any]:
    _check_shape(arguments, "itemId")
    item_id, _project_id, _ref_number = _require_ticket_row(arguments["itemId"])
    listed = await action_items_list_impl(app_handle)
    found = next((i for i in listed.items if i.id == item_id), None)
    if found is None:
        raise PluginToolError(-32001, "not_found", f"action item not found: {arguments['itemId']}")
    updates_res = await action_item_updates_list_impl(
        ActionItemUpdatesListArgs(item_id=item_id),
        app_handle,
    )
    assoc_res = await action_item_associations_list_impl(
        ActionItemAssociationsListArgs(item_id=item_id),
        app_handle,
        ticket=_ticket(arguments),
    )
    # The ticket is worth reading without its discussions, but never as if it had none.
    threads: dict[str, Any] = {"threads": []}
    wanted = {"subject": {"kind": "task", "v": 1, "taskId": item_id}, "entry_limit": 50, "thread_limit": 50}
    try:
        with _read_connection() as conn:
            moved = discussions_moved(conn)
        if moved:
            threads["threads"] = (await read_in_nexus(app_handle, "comments.threads_list", wanted))["threads"]
        else:
            threads_res = await comment_threads_list_impl(CommentThreadsListArgs(**wanted), app_handle)
            threads["threads"] = to_jsonable(threads_res.threads)
    except RuntimeError as error:
        threads["threadsError"] = f"The discussions cannot be read now. {error}"
    except Exception:
        logging.getLogger(__name__).warning("discussions of a ticket could not be read", exc_info=True)
        threads["threadsError"] = "The discussions cannot be read now."
    return {
        "item": to_jsonable(found),
        "updates": to_jsonable(updates_res.updates),
        "associations": {
            "documents": to_jsonable(assoc_res.documents),
            "links": to_jsonable(assoc_res.links),
            "blocked": assoc_res.blocked,
            "blockedByRefs": list(assoc_res.blocked_by_refs),
        },
        **threads,
    }


async def _create_item(
    arguments: dict[str, Any],
    caller: PluginToolCaller,
    app_handle: Any,
) -> dict[str, Any]:
    if not arguments["title"].strip():
        raise ToolInvalidInputError("A non-empty title is required")
    if not _ticket(arguments) and "type" in arguments:
        raise ToolInvalidInputError("Use lens-cmd projects ticket to create a ticket")
    now_ms = int(time.time() * 1000)
    fence = current_authorization_fence()
    project_id = str(fence.get("effectiveProjectId") or "").strip() or _effective_create_project_id(
        arguments, caller
    )
    parent_fence = fence.get("parent")
    parent_id: str | None = None
    expected_parent_project_id: str | None = None
    if isinstance(parent_fence, dict) and parent_fence.get("itemId"):
        parent_id = str(parent_fence["itemId"])
        expected_parent_project_id = str(parent_fence.get("projectId") or "")
    else:
        parent_raw = arguments.get("parentId")
        if isinstance(parent_raw, str) and parent_raw.strip():
            parent_id, expected_parent_project_id, _ = _require_ticket_row(parent_raw)

    assignee_id = str(arguments.get("assigneeId") or "").strip()
    assignee_type = str(arguments.get("assigneeType") or ("agent" if assignee_id else "user"))
    assignee = ActionItemAssignee(type=assignee_type, id=assignee_id)
    item = ActionItem(
        id=str(uuid.uuid4()),
        title=arguments["title"].strip(),
        description=str(arguments.get("description") or ""),
        status=str(arguments.get("status") or ""),
        priority=str(arguments.get("priority") or "medium"),
        source="mcp",
        egregoreProjectId=project_id,
        trackId=(str(arguments["trackId"]).strip() or None) if "trackId" in arguments else None,
        assignee=assignee,
        owner=assignee_id or "unassigned",
        acceptance_criteria=str(arguments.get("acceptanceCriteria") or ""),
        origin=ActionItemOrigin(type="agent", id=caller.agent_id),
        parent_id=parent_id,
        labels=list(arguments.get("labels") or []),
        dueDate=str(arguments.get("dueDate") or ""),
        scheduledStart=str(arguments.get("scheduledStart") or ""),
        scheduledEnd=str(arguments.get("scheduledEnd") or ""),
        createdAt=now_ms,
        updatedAt=now_ms,
        metadata={
            **({"ticketType": arguments.get("type")} if _ticket(arguments) else {"workShape": "general"}),
            "createdByAgentId": caller.agent_id,
            "createdByAgentName": caller.name,
            **({"createdBySessionId": caller.session_id} if caller.session_id else {}),
        },
    )
    try:
        created = await action_item_create_impl(
            ActionItemCreateArgs(
                item=item,
                expected_parent_project_id=expected_parent_project_id,
            ),
            app_handle,
            ticket=_ticket(arguments),
        )
    except ValueError as err:
        raise ToolInvalidInputError(str(err)) from err
    except ActionItemProjectMismatchError as err:
        raise ToolConflictError(
            "linked parent ticket project changed before commit",
            resource_scope=f"mcp:action_board/write/{_scope_seg(expected_parent_project_id)}",
        ) from err
    return {
        "item": to_jsonable(created),
        "createdByAgentId": caller.agent_id,
        "createdByAgentName": caller.name,
    }


async def _update_item(
    arguments: dict[str, Any],
    caller: PluginToolCaller,
    app_handle: Any,
) -> dict[str, Any]:
    fence = current_authorization_fence()
    item_id, expected_project_id, _ref = _bind_existing_ticket_fence(arguments, effect="write")
    patch: dict[str, Any] = {}
    if "title" in arguments:
        if not arguments["title"].strip():
            raise ToolInvalidInputError("A non-empty title is required")
        patch["title"] = arguments["title"].strip()
    if "description" in arguments:
        patch["description"] = arguments["description"]
    if "status" in arguments:
        patch["status"] = arguments["status"]
    if "reviewerId" in arguments:
        patch["reviewerId"] = arguments["reviewerId"].strip()
    if "priority" in arguments:
        patch["priority"] = arguments["priority"]
    if "projectId" in arguments:
        patch["egregoreProjectId"] = arguments["projectId"].strip()
    if "trackId" in arguments:
        patch["trackId"] = arguments["trackId"].strip() or None
    expected_parent_project_id: str | None = None
    if "parentId" in arguments:
        raw_parent = arguments["parentId"].strip()
        if not raw_parent:
            patch["parent_id"] = None
        else:
            parent_fence = fence.get("parent")
            if isinstance(parent_fence, dict) and parent_fence.get("itemId"):
                patch["parent_id"] = str(parent_fence["itemId"])
                expected_parent_project_id = str(parent_fence.get("projectId") or "")
            else:
                resolved_parent_id, expected_parent_project_id, _ = _require_ticket_row(raw_parent)
                patch["parent_id"] = resolved_parent_id
    if "assigneeId" in arguments or "assigneeType" in arguments:
        assignee_id = str(arguments.get("assigneeId") or "").strip()
        assignee_type = str(arguments.get("assigneeType") or ("agent" if assignee_id else "user"))
        patch["assignee"] = {"type": assignee_type, "id": assignee_id}
        patch["owner"] = assignee_id or "unassigned"
    if "labels" in arguments:
        patch["labels"] = list(arguments["labels"])
    if "acceptanceCriteria" in arguments:
        patch["acceptance_criteria"] = arguments["acceptanceCriteria"]
    for field in ("dueDate", "scheduledStart", "scheduledEnd"):
        if field in arguments:
            patch[field] = arguments[field]

    update_note = arguments.get("updateNote")
    if not patch and update_note is None:
        raise ToolInvalidInputError("update_item requires at least one field to change or updateNote")

    # O12: pause and start are PM-only; non-PM agent callers are always refused.
    if patch.get("status") in ("in_progress", "paused"):
        from lens.domains.board.store import _is_pm_or_operator

        caller_name = str(getattr(caller, "name", "") or "")
        caller_role = getattr(caller, "role", None) or "agent"
        if not _is_pm_or_operator(caller_name, str(caller_role)):
            raise PluginToolError(
                -32003,
                "PM_ONLY",
                f"Refused: pause and start are PM-only (caller @{caller_name or caller.agent_id}).",
            )

    from lens.domains.board.hooks import ReviewRequestGateError

    try:
        updated = await action_item_update_impl(
            ActionItemUpdateArgs(
                id=item_id,
                patch=patch,
                expected_project_id=expected_project_id,
                expected_parent_project_id=expected_parent_project_id,
                expected_updated_at=arguments.get("expectedUpdatedAt"),
                update_note=update_note,
                update_author=caller.name,
                update_source="cli",
                confirm_change_document=bool(arguments.get("confirmChangeDocument", False)),
            ),
            app_handle,
            ticket=_ticket(arguments),
        )
    except ValueError as err:
        raise ToolInvalidInputError(str(err)) from err
    except ReviewRequestGateError as err:
        raise PluginToolError(-32000, "review_gate_failed", str(err)) from err
    except ActionItemProjectMismatchError as err:
        raise ToolConflictError(
            "target ticket project changed before commit",
            resource_scope=f"mcp:action_board/write/{_scope_seg(expected_project_id)}",
        ) from err
    response: dict[str, Any] = {
        "item": to_jsonable(updated),
        "updatedByAgentId": caller.agent_id,
        "updatedByAgentName": caller.name,
    }
    if updated.reviewConfirmation is not None:
        response["reviewConfirmation"] = updated.reviewConfirmation
    return response


async def _label_item(
    arguments: dict[str, Any],
    caller: PluginToolCaller,
    app_handle: Any,
) -> dict[str, Any]:
    item_id, expected_project_id, _ref = _bind_existing_ticket_fence(arguments, effect="write")
    action = str(arguments.get("action") or "").strip()
    if action not in ("add", "remove"):
        raise ToolInvalidInputError("label_item action must be 'add' or 'remove'")
    try:
        normalized_label = normalize_label(arguments.get("label", ""))
        updated = await action_item_label_impl(
            ActionItemLabelArgs(
                id=item_id,
                action=action,  # type: ignore[arg-type]
                label=normalized_label,
                expected_project_id=expected_project_id,
                expected_updated_at=arguments.get("expectedUpdatedAt"),
                update_author=caller.name,
                update_source="cli",
            ),
            app_handle,
        )
    except ValueError as err:
        raise ToolInvalidInputError(str(err)) from err
    except ActionItemProjectMismatchError as err:
        raise ToolConflictError(
            "target ticket project changed before commit",
            resource_scope=f"mcp:action_board/write/{_scope_seg(expected_project_id)}",
        ) from err
    return {
        "item": to_jsonable(updated),
        "action": action,
        "label": normalized_label,
        "updatedByAgentId": caller.agent_id,
        "updatedByAgentName": caller.name,
    }


async def _close_item(
    arguments: dict[str, Any],
    caller: PluginToolCaller,
    app_handle: Any,
) -> dict[str, Any]:
    item_id, project_id, _ref = _bind_existing_ticket_fence(arguments, effect="write")
    note = str(arguments["note"]).strip()
    if not note:
        raise ToolInvalidInputError("close_item requires a non-empty closing note")
    disposition = str(arguments.get("disposition") or "done")
    requested_status = arguments.get("status")

    with _read_connection() as conn:
        scope = read_scope_columns(conn, project_id)
        if requested_status is not None:
            col = scope.get(str(requested_status))
            if col is None:
                raise ToolInvalidInputError(f"unknown status column {requested_status!r} for project scope")
            if col.kind != disposition:
                raise ToolInvalidInputError(
                    f"status {requested_status!r} has kind {col.kind!r}, expected {disposition!r}"
                )
            target_status = col.id
        else:
            terminal = next((c for c in scope.columns if c.kind == disposition), None)
            if terminal is None:
                raise ToolInvalidInputError(f"no {disposition!r} column configured for project scope")
            target_status = terminal.id

    try:
        closed_item = await action_item_update_impl(
            ActionItemUpdateArgs(
                id=item_id,
                patch={"status": target_status},
                expected_project_id=project_id,
                expected_updated_at=arguments.get("expectedUpdatedAt"),
                update_note=note,
                update_author=caller.name,
                update_source="cli",
            ),
            app_handle,
            ticket=_ticket(arguments),
        )
    except ActionItemProjectMismatchError as err:
        raise ToolConflictError(
            "target ticket project changed before commit",
            resource_scope=f"mcp:action_board/write/{_scope_seg(project_id)}",
        ) from err
    return {
        "item": to_jsonable(closed_item),
        "closedStatus": target_status,
        "disposition": disposition,
        "closedByAgentId": caller.agent_id,
        "closedByAgentName": caller.name,
    }


def _moved_thread_ref(conn: Any, item_id: str, ref_number: int | None, wanted: Any) -> str:
    """The discussion as the host in Nexus knows it. IDs and numbers stayed the same."""
    raw = str(wanted or "").strip()
    match = _THREAD_REF_RE.fullmatch(raw)
    number = match.group(1) if match else None
    if raw and number is None:
        row = conn.execute(
            "SELECT ref_number FROM comment_threads WHERE id = ? AND subject_kind = 'task' AND subject_key = ?",
            (raw, item_id),
        ).fetchone()
        number = row and row[0]
    if ref_number is None or number is None:
        raise ToolInvalidInputError(
            "The discussions are in Nexus now, nothing was written. Check the thread reference."
        )
    return f"T-{ref_number}/TH-{int(number)}"


async def _reply_in_nexus(ref: str, body: str, item_id: str, caller: PluginToolCaller, app_handle: Any) -> dict[str, Any]:
    host = getattr(app_handle, "thread_cli", None)
    if host is None:
        raise RuntimeError("Shared discussions are unavailable on this host")
    entry = await host("comments.agent_reply", {"ref": ref, "body": body}, caller.agent_id)
    return {"itemId": item_id, "threadId": entry["thread_id"], "threadRef": ref, "entryId": entry["id"],
            "action": "replied", "authorId": caller.agent_id, "authorName": caller.name}


async def _comment_item(
    arguments: dict[str, Any],
    caller: PluginToolCaller,
    app_handle: Any,
) -> dict[str, Any]:
    item_id, project_id, ref_number = _bind_existing_ticket_fence(arguments, effect="write")
    body_text = multiline_text(arguments["body"], "comment body", max_len=8000)
    thread_ref_arg = arguments.get("threadRef")
    title_arg = arguments.get("title")
    title = (
        single_line_text(title_arg, "thread title", max_len=200, required=False) or None
        if title_arg is not None
        else None
    )

    moved_ref: str | None = None
    with _read_connection() as conn:
        moved = discussions_moved(conn)
        if moved and thread_ref_arg is not None:
            moved_ref = _moved_thread_ref(conn, item_id, ref_number, thread_ref_arg)
    if moved and thread_ref_arg is None:
        host = getattr(app_handle, "thread_cli", None)
        if host is None:
            raise RuntimeError("Shared discussions are unavailable on this host")
        opened = await host("comments.ticket_comment", {
            "itemId": item_id, "projectId": project_id or None, "title": title,
            "body": body_text, "label": caller.name,
        }, caller.agent_id)
        return {"itemId": item_id, "threadId": opened["thread_id"], "threadRef": opened["ref"],
                "entryId": opened["id"], "action": "opened", "authorId": caller.agent_id, "authorName": caller.name}
    if moved_ref is not None:
        return await _reply_in_nexus(moved_ref, body_text, item_id, caller, app_handle)

    with _write_transaction() as conn:
        refuse_moved(conn)
        ticket_row = conn.execute(
            "SELECT COALESCE(project_id, '') FROM action_items WHERE id = ?",
            (item_id,),
        ).fetchone()
        if ticket_row is None:
            raise PluginToolError(-32001, "not_found", f"action item not found: {arguments['itemId']}")
        if str(ticket_row[0] or "") != project_id:
            raise ToolConflictError(
                "target ticket project changed before commit",
                resource_scope=f"mcp:action_board/write/{_scope_seg(project_id)}",
            )
        require_comments_available(conn)
        if thread_ref_arg is not None:
            raw_ref = str(thread_ref_arg).strip()
            match = _THREAD_REF_RE.fullmatch(raw_ref)
            if match:
                row = conn.execute(
                    """
                    SELECT id, ref_number, state, subject_kind, subject_key
                    FROM comment_threads
                    WHERE subject_kind = 'task' AND subject_key = ? AND ref_number = ?
                    """,
                    (item_id, int(match.group(1))),
                ).fetchone()
            else:
                row = conn.execute(
                    """
                    SELECT id, ref_number, state, subject_kind, subject_key
                    FROM comment_threads
                    WHERE id = ?
                    """,
                    (raw_ref,),
                ).fetchone()
            if row is None:
                raise PluginToolError(-32001, "not_found", f"comment thread not found: {raw_ref}")
            thread_id, t_ref_num, state, subj_kind, subj_key = row
            if str(subj_kind) != "task" or str(subj_key) != item_id:
                raise ToolInvalidInputError(
                    f"thread {raw_ref!r} does not belong to ticket {arguments['itemId']!r}"
                )
            thread_id = str(thread_id)
            t_ref_num = int(t_ref_num)
            if str(state) != "open" and not lifecycle.reopen_for_reply(conn, thread_id):
                raise PluginToolError(
                    -32002,
                    "thread_closed",
                    lifecycle.closed_thread_message(f"TH-{t_ref_num}", lifecycle.closure_reason(conn, thread_id)),
                )
            t_ref, word = lifecycle.subject_terminal(conn, "task", item_id)
            if word is not None:
                raise PluginToolError(
                    -32002,
                    "subject_closed",
                    f"{t_ref or item_id} is {word}: its discussions are closed",
                )
            entry_id = append_agent_reply(
                conn,
                thread_id,
                caller.agent_id,
                caller.name,
                body_text,
                provider_id=MCP_COMMENT_PROVIDER_ID,
            )
            if not entry_id:
                raise RuntimeError("failed to append agent comment reply")
            action = "replied"
        else:
            thread_id, t_ref_num = lifecycle.insert_thread(
                conn,
                subject_kind="task",
                subject_version=1,
                subject_key=item_id,
                subject_json=_task_subject_json(item_id),
                project_id=project_id or None,
                title=title,
                now=time.time(),
            )
            entry_id = append_agent_reply(
                conn,
                thread_id,
                caller.agent_id,
                caller.name,
                body_text,
                provider_id=MCP_COMMENT_PROVIDER_ID,
            )
            if not entry_id:
                raise RuntimeError("failed to append opening agent comment")
            action = "opened"
        # B3: a ticket discussion's change rides the board lane,
        # queued in this transaction so it commits with the comment.
        board_lane.stage_thread(conn, {
            "threadId": thread_id,
            "subjectKind": "task",
            "subjectKey": item_id,
            "change": "thread_opened" if action == "opened" else "entry_appended",
            "entryId": entry_id,
        })

    thread_ref_label = f"T-{ref_number}/TH-{t_ref_num}" if ref_number is not None else f"TH-{t_ref_num}"
    return {
        "itemId": item_id,
        "threadId": thread_id,
        "threadRef": thread_ref_label,
        "entryId": entry_id,
        "action": action,
        "authorId": caller.agent_id,
        "authorName": caller.name,
    }


async def _ticket_completion(
    arguments: dict[str, Any],
    caller: PluginToolCaller,
    app_handle: Any,
) -> dict[str, Any]:
    from lens.domains.projects.done_check import ticket_command_impl
    from lens.schemas.projects import TicketDoneCheckArgs, TicketReviewArgs

    item_id, project_id, _ = _bind_existing_ticket_fence(arguments, effect="write")
    common = dict(item_id=item_id, expected_project_id=project_id,
                  expected_updated_at=arguments["expectedUpdatedAt"], note=arguments.get("note", ""))
    try:
        if "answer" in arguments:
            body = TicketDoneCheckArgs(**common, answer=arguments["answer"],
                                       reviewer_id=arguments.get("reviewerId"),
                                       request_id=arguments.get("requestId"))
        else:
            body = TicketReviewArgs(**common, verdict=arguments["verdict"],
                                    round_ref=arguments["roundRef"],
                                    merge_commit=arguments.get("mergeCommit"))
        return await ticket_command_impl(
            body, app_handle, actor=caller.agent_id, name=caller.name, role=caller.role or "agent",
        )
    except ValueError as exc:
        raise ToolInvalidInputError(str(exc)) from exc


async def _add_update(
    arguments: dict[str, Any],
    caller: PluginToolCaller,
    app_handle: Any,
) -> dict[str, Any]:
    item_id, project_id, _ref = _bind_existing_ticket_fence(arguments, effect="write")
    try:
        created = await action_item_update_add_impl(
            ActionItemUpdateAddArgs(
                item_id=item_id,
                kind=arguments["kind"],
                body=arguments["body"],
                findings=arguments.get("findings"),
                author=caller.name,
                source="cli",
                expected_project_id=project_id,
            ),
            app_handle,
        )
    except ActionItemProjectMismatchError as err:
        raise ToolConflictError(
            "target ticket project changed before commit",
            resource_scope=f"mcp:action_board/write/{_scope_seg(project_id)}",
        ) from err
    return {
        "update": to_jsonable(created),
        "authorId": caller.agent_id,
        "authorName": caller.name,
    }


async def _link_item(
    arguments: dict[str, Any],
    caller: PluginToolCaller,
    app_handle: Any,
) -> dict[str, Any]:
    fence = current_authorization_fence()
    item_id, source_project_id, _ref = _bind_existing_ticket_fence(arguments, effect="write")
    has_ticket = "targetItemId" in arguments
    has_doc = "documentKind" in arguments or "target" in arguments
    if has_ticket and has_doc:
        raise ToolInvalidInputError("link_item accepts either targetItemId or (documentKind + target), not both")
    if not has_ticket and not has_doc:
        raise ToolInvalidInputError("link_item requires targetItemId or (documentKind + target)")

    if has_ticket:
        target_fence = fence.get("target")
        if isinstance(target_fence, dict) and target_fence.get("itemId"):
            target_id = str(target_fence["itemId"])
            target_project_id = str(target_fence.get("projectId") or "")
        else:
            target_id, target_project_id, _ = _require_ticket_row(arguments["targetItemId"])
        link_kind = str(arguments.get("linkKind") or "relates_to")
        try:
            link = await action_item_link_add_impl(
                ActionItemLinkAddArgs(
                    source_item_id=item_id,
                    target_item_id=target_id,
                    kind=link_kind,  # type: ignore[arg-type]
                    created_by=caller.name,
                    expected_source_project_id=source_project_id,
                    expected_target_project_id=target_project_id,
                ),
                app_handle,
                ticket=_ticket(arguments),
            )
        except ActionItemProjectMismatchError as err:
            raise ToolConflictError(
                "linked ticket project changed before commit",
                resource_scope=f"mcp:action_board/write/{_scope_seg(source_project_id)}",
            ) from err
        return {
            "kind": "ticket_link",
            "itemId": item_id,
            "record": to_jsonable(link),
            "createdByAgentId": caller.agent_id,
            "createdByAgentName": caller.name,
        }

    doc_kind = arguments.get("documentKind")
    target = arguments.get("target")
    if not doc_kind or not target:
        raise ToolInvalidInputError("document links require both documentKind ('file' or 'url') and target")
    try:
        doc = await action_item_document_add_impl(
            ActionItemDocumentAddArgs(
                item_id=item_id,
                kind=doc_kind,  # type: ignore[arg-type]
                target=str(target),
                label=str(arguments.get("label") or ""),
                created_by=caller.name,
                expected_project_id=source_project_id,
            ),
            app_handle,
            ticket=_ticket(arguments),
        )
    except ActionItemProjectMismatchError as err:
        raise ToolConflictError(
            "target ticket project changed before commit",
            resource_scope=f"mcp:action_board/write/{_scope_seg(source_project_id)}",
        ) from err
    return {
        "kind": "document",
        "itemId": item_id,
        "record": to_jsonable(doc),
        "createdByAgentId": caller.agent_id,
        "createdByAgentName": caller.name,
    }


async def _delete_item(
    arguments: dict[str, Any],
    caller: PluginToolCaller,
    app_handle: Any,
) -> dict[str, Any]:
    item_id, project_id, _ref = _bind_existing_ticket_fence(arguments, effect="delete")
    try:
        await action_item_delete_impl(
            ActionItemDeleteArgs(
                id=item_id,
                delete_threads=bool(arguments.get("deleteThreads", False)),
                expected_project_id=project_id,
            ),
            app_handle,
            ticket=_ticket(arguments),
        )
    except ActionItemProjectMismatchError as err:
        raise ToolConflictError(
            "target ticket project changed before commit",
            resource_scope=f"mcp:action_board/delete/{_scope_seg(project_id)}",
        ) from err
    return {
        "deleted": True,
        "itemId": item_id,
        "deletedByAgentId": caller.agent_id,
        "deletedByAgentName": caller.name,
    }


async def _request_attention(
    arguments: dict[str, Any],
    caller: PluginToolCaller,
    app_handle: Any,
) -> dict[str, Any]:
    from lens.domains.projects.needs_you import (
        NeedsYouRateLimitError,
        needs_you_item_to_camel,
        needs_you_request_impl,
    )
    from lens.schemas import NeedsYouRequestArgs

    raw_project_id = arguments.get("projectId")
    project_id: str | None
    if "projectId" in arguments:
        project_id = raw_project_id.strip() if isinstance(raw_project_id, str) and raw_project_id.strip() else None
    else:
        caller_proj = (caller.project_id or "").strip()
        project_id = caller_proj or None

    raw_session_id = arguments.get("sessionId")
    session_id = (
        raw_session_id.strip()
        if isinstance(raw_session_id, str) and raw_session_id.strip()
        else (caller.session_id or None)
    )

    raw_gateway_url = arguments.get("gatewayUrl")
    gateway_url = (
        raw_gateway_url.strip()
        if isinstance(raw_gateway_url, str) and raw_gateway_url.strip()
        else (caller.gateway_url or None)
    )

    raw_metadata = arguments.get("metadata")
    if raw_metadata is None:
        metadata: Any = {"requesterKind": "agent"}
    elif isinstance(raw_metadata, dict):
        metadata = {**raw_metadata, "requesterKind": "agent"}
    else:
        metadata = raw_metadata

    agent_id = (caller.agent_id or "").strip() or (caller.name or "").strip()
    agent_name = (caller.name or "").strip() or agent_id

    try:
        res = await needs_you_request_impl(
            NeedsYouRequestArgs(
                type=arguments["type"],
                reason=str(arguments["reason"]),
                link=str(arguments.get("link") or ""),
                detail=str(arguments.get("detail") or ""),
                project_id=project_id,
                agent_id=agent_id,
                agent_name=agent_name,
                dedupe_key=arguments.get("dedupeKey"),
                version_key=str(arguments.get("versionKey") or ""),
                action_kind=arguments.get("actionKind"),
                command=arguments.get("command"),
                cwd=arguments.get("cwd"),
                sign_in_url=arguments.get("signInUrl"),
                session_id=session_id,
                message_id=arguments.get("messageId"),
                gateway_url=gateway_url,
                ask_user=arguments.get("askUser"),
                ask_user_set_id=arguments.get("askUserSetId"),
                metadata=metadata,
            ),
            app_handle,
        )
    except NeedsYouRateLimitError as err:
        raise PluginToolError(-32029, err.code, str(err)) from err
    except (ValueError, RuntimeError) as err:
        raise ToolInvalidInputError(str(err)) from err

    return {
        "item": needs_you_item_to_camel(res.item),
        "created": res.created,
        "updated": res.updated,
        "deduplicated": res.deduplicated,
        "superseded": res.superseded,
        "notified": res.notified,
    }


async def _resolve_attention(
    arguments: dict[str, Any],
    caller: PluginToolCaller,
    app_handle: Any,
) -> dict[str, Any]:
    from lens.domains.projects.needs_you import (
        needs_you_item_to_camel,
        needs_you_resolve_impl,
    )
    from lens.schemas import NeedsYouResolveArgs

    try:
        res = await needs_you_resolve_impl(
            NeedsYouResolveArgs(
                id=arguments.get("id"),
                dedupe_key=arguments.get("dedupeKey"),
                dismiss=bool(arguments.get("dismiss", False)),
                resolved_by=caller.name or caller.agent_id,
                resolution_reason=str(arguments.get("resolutionReason") or ""),
            ),
            app_handle,
        )
    except (ValueError, RuntimeError) as err:
        raise ToolInvalidInputError(str(err)) from err

    out: dict[str, Any] = {"cleared": res.cleared}
    if res.item is not None:
        out["item"] = needs_you_item_to_camel(res.item)
    return out


def _on_board_bus_event(envelope: Any) -> None:
    """Required-subscriber hook on lens.action-board/items."""
    ev_type = getattr(envelope, "type", "")
    if ev_type in ("board.changed", "thread.changed"):
        return
    try:
        from lens.domains.board import hooks as board_hooks
        from lens.domains.board.scheduler import wake_board_scheduler

        board_hooks.process_event(
            {
                "id": getattr(envelope, "id", ""),
                "type": ev_type,
                "seq": getattr(envelope, "seq", 0),
                "key": getattr(envelope, "key", ""),
                "payload": getattr(envelope, "payload", {}) or {},
            }
        )
        wake_board_scheduler()
    except Exception:
        logging.getLogger(__name__).exception("action-board hook handler failed for %s", ev_type)


def register(host: BackendHost) -> None:
    """Bind all Action Board MCP agent tools and required hook subscriber on the plugin host."""
    # B3 / lens.action-board/items lives in the board's own store file,
    # bound now, before any window can subscribe (or the bus would bind it to
    # its default store and refuse the first board write).
    lanes = getattr(host, "lanes", None)
    if lanes is not None:
        from lens.stores.scaffold_cache import UI_CACHE_DB_PATH

        try:
            lanes.bind_store("lens.action-board/items", UI_CACHE_DB_PATH)
            lanes.subscribe("lens.action-board/items", _on_board_bus_event)
        except Exception:
            logging.getLogger(__name__).exception("could not bind/subscribe lens.action-board/items")
        try:
            from lens.domains.projects.needs_badge import install_needs_badge_board_watcher

            install_needs_badge_board_watcher(getattr(host, "_lane_bus", None))
        except Exception:
            logging.getLogger(__name__).debug("could not install needs_badge board watcher", exc_info=True)
    host.tool("list_items", _list_items)
    host.tool("get_item", _get_item)
    host.tool("create_item", _create_item, scope_resolver=_create_scope_resolver)
    host.tool("update_item", _update_item, scope_resolver=_ticket_write_scope_resolver)
    host.tool("label_item", _label_item, scope_resolver=_ticket_write_scope_resolver)
    host.tool("close_item", _close_item, scope_resolver=_ticket_write_scope_resolver)
    host.tool("comment_item", _comment_item, scope_resolver=_ticket_write_scope_resolver)
    host.tool("add_update", _add_update, scope_resolver=_ticket_write_scope_resolver)
    host.tool("done_check", _ticket_completion, scope_resolver=_ticket_write_scope_resolver)
    host.tool("review", _ticket_completion, scope_resolver=_ticket_write_scope_resolver)
    host.tool("link_item", _link_item, scope_resolver=_link_write_scope_resolver)
    host.tool("delete_item", _delete_item, scope_resolver=_ticket_delete_scope_resolver)
    host.tool("request_attention", _request_attention)
    host.tool("resolve_attention", _resolve_attention)
