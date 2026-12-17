"""Action Board v2 IPC service (``board.*`` commands, T-1297)."""
from __future__ import annotations

import logging
from typing import TYPE_CHECKING, Any

from pydantic import BaseModel, ConfigDict

from lens.domains.board import attribution as board_attribution
from lens.domains.board import delivery as board_delivery
from lens.domains.board import hooks as board_hooks
from lens.domains.board import store as board_store
from lens.runtime.command import CommandService, register_command, register_wire_domain

if TYPE_CHECKING:
    from pytauri import AppHandle


register_wire_domain("board", owner="lens.action-board")
logger = logging.getLogger(__name__)

# IPC commands on BoardService are only reachable from the local authenticated Lens UI
# (operator session). Never trust client-supplied actor/actorRole for authorization.
_IPC_OPERATOR_ACTOR = "earl"
_IPC_OPERATOR_ROLE = "operator"


class _AnyArgs(BaseModel):
    model_config = ConfigDict(extra="allow")


def _board_only_to_lens_dict(item: dict[str, Any]) -> dict[str, Any]:
    """Project a board_items-only row into a full PersistedActionItem-compatible dict (ms timestamps)."""
    ref = item.get("ref")
    ref_num: int | None = None
    if isinstance(ref, str) and ref.upper().startswith("T-"):
        tail = ref[2:].strip()
        if tail.isdigit():
            ref_num = int(tail)
    created_ms = int(round(float(item["createdAt"]) * 1000))
    updated_ms = int(round(float(item["updatedAt"]) * 1000))
    status_changed_ms = (
        int(round(float(item["statusChangedAt"]) * 1000))
        if item.get("statusChangedAt") is not None
        else updated_ms
    )
    completed_ms = (
        int(round(float(item["completedAt"]) * 1000))
        if item.get("completedAt") is not None
        else None
    )
    labels = list(item.get("labels") or [])
    return {
        "id": item["id"],
        "refNumber": ref_num,
        "ref": ref,
        "title": item["title"],
        "description": item["description"],
        "status": item["status"],
        "priority": item["priority"],
        "kind": "story" if item.get("subtype") == "story" else "ticket",
        "idea": item.get("type") == "idea",
        "assignee": {"id": item["owner"], "name": item["owner"]} if item["owner"] else None,
        "egregoreProjectId": item["projectId"],
        "project": None,
        "repo": None,
        "trackId": item["trackId"],
        "parent_id": item["parentId"],
        "childIds": item["childIds"],
        "labels": labels,
        "tags": labels,
        "blockedByRefs": [],
        "latestUpdate": None,
        "updateCount": 0,
        "boardLinks": item["boardLinks"],
        "linkedDocs": item["linkedDocs"],
        "activeReview": item["activeReview"],
        "currentStep": item["currentStep"],
        "sortOrder": item["sortOrder"],
        "steps": item["steps"],
        "createdAt": created_ms,
        "updatedAt": updated_ms,
        "statusChangedAt": status_changed_ms,
        "completedAt": completed_ms,
    }


def _project_lens_items(items_models: list[Any]) -> list[dict[str, Any]]:
    """Enrich PersistedActionItem models (ms timestamps) with canonical board_items precedence & boardLinks."""
    conn = board_store._connect_ui_cache_db()
    try:
        board_store.ensure_board_v2_schema(conn)
        # Load canonical board_items map first so canonical board_items takes precedence on conflicting rows
        brows = conn.execute(
            """
            SELECT id, type, subtype, title, description, status, priority, owner, required_role,
                   project_id, track_id, turn_over_when_json, labels_json, metadata_json,
                   decision_json, item_json, status_changed_at, completed_at, revision, last_seq,
                   created_at, updated_at
            FROM board_items
            ORDER BY updated_at DESC, created_at DESC
            """
        ).fetchall()
        canonical_by_id: dict[str, dict[str, Any]] = {}
        for row in brows:
            bitem = board_store._row_to_item(conn, row)
            canonical_by_id[bitem["id"]] = bitem

        out: list[dict[str, Any]] = []
        seen_ids: set[str] = set()
        for m in items_models:
            d = m.model_dump(by_alias=True) if hasattr(m, "model_dump") else dict(m)
            iid = str(d.get("id") or "")
            seen_ids.add(iid)
            bitem = canonical_by_id.get(iid)
            if bitem is not None:
                # Canonical board_items precedence on conflicting fields
                canonical_changed = (
                    d.get("status") != bitem["status"]
                    or d.get("title") != bitem["title"]
                    or d.get("priority") != bitem["priority"]
                )
                d["status"] = bitem["status"]
                d["title"] = bitem["title"]
                d["priority"] = bitem["priority"]
                if bitem["owner"] and (not isinstance(d.get("assignee"), dict) or d["assignee"].get("id") != bitem["owner"]):
                    d["assignee"] = {"id": bitem["owner"], "name": bitem["owner"]}
                    canonical_changed = True
                elif not bitem["owner"] and d.get("assignee") is not None:
                    d["assignee"] = None
                    canonical_changed = True
                if bitem.get("projectId") is not None:
                    d["egregoreProjectId"] = bitem["projectId"]
                d["boardLinks"] = bitem["boardLinks"]
                d["linkedDocs"] = bitem["linkedDocs"]
                d["childIds"] = bitem["childIds"]
                d["parent_id"] = bitem["parentId"] if bitem["parentId"] is not None else d.get("parent_id")
                d["currentStep"] = bitem["currentStep"]
                d["sortOrder"] = bitem["sortOrder"]
                d["steps"] = bitem["steps"]
                b_upd_ms = int(round(float(bitem["updatedAt"]) * 1000))
                if canonical_changed and isinstance(d.get("updatedAt"), (int, float)) and b_upd_ms > int(d["updatedAt"]):
                    d["updatedAt"] = b_upd_ms
                if bitem.get("activeReview") is not None:
                    d["activeReview"] = bitem["activeReview"]
            else:
                link_proj = board_store._project_item_links_conn(conn, iid)
                d["boardLinks"] = link_proj["boardLinks"]
                d["linkedDocs"] = link_proj["linkedDocs"]
                if not d.get("parent_id") and link_proj["parentId"]:
                    d["parent_id"] = link_proj["parentId"]
                d["childIds"] = link_proj["childIds"]
                d.setdefault("currentStep", None)
                d.setdefault("sortOrder", None)
                d.setdefault("steps", [])
            out.append(d)

        archived_ids: set[str] = set()
        try:
            acols = {r[1] for r in conn.execute("PRAGMA table_info(action_items)").fetchall()}
            if "archived_at" in acols:
                archived_ids = {
                    str(r[0])
                    for r in conn.execute("SELECT id FROM action_items WHERE archived_at IS NOT NULL").fetchall()
                }
        except Exception:
            archived_ids = set()

        # Also include any board_items-only rows not yet mirrored in action_items so nothing is hidden
        # (never re-inject items that were explicitly archived in action_items).
        for iid, bitem in canonical_by_id.items():
            if iid in seen_ids or iid in archived_ids:
                continue
            out.append(_board_only_to_lens_dict(bitem))
        from lens.domains.board.jira_sync import attach_jira_metadata_dicts_conn

        attach_jira_metadata_dicts_conn(conn, out)
        return out
    finally:
        conn.close()


def _project_lens_items_subset(conn: Any, items_models: list[Any], item_ids: set[str]) -> list[dict[str, Any]]:
    """Enrich a bounded subset of PersistedActionItem models with canonical board_items fields."""
    if not item_ids:
        return []
    ordered = sorted(item_ids)
    placeholders = ",".join("?" for _ in ordered)
    canonical_by_id: dict[str, dict[str, Any]] = {}
    try:
        board_store.ensure_board_v2_schema(conn)
        brows = conn.execute(
            f"""
            SELECT id, type, subtype, title, description, status, priority, owner, required_role,
                   project_id, track_id, turn_over_when_json, labels_json, metadata_json,
                   decision_json, item_json, status_changed_at, completed_at, revision, last_seq,
                   created_at, updated_at
            FROM board_items
            WHERE id IN ({placeholders})
            """,
            ordered,
        ).fetchall()
        for row in brows:
            bitem = board_store._row_to_item(conn, row)
            canonical_by_id[bitem["id"]] = bitem
    except Exception as exc:
        logger.error(
            "[board.projection.canonical_read_failed] canonical board_items read failed (count=%d): %s",
            len(ordered),
            exc,
        )
        canonical_by_id = {}

    out: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    for m in items_models:
        d = m.model_dump(by_alias=True) if hasattr(m, "model_dump") else dict(m)
        iid = str(d.get("id") or "")
        seen_ids.add(iid)
        bitem = canonical_by_id.get(iid)
        if bitem is not None:
            canonical_changed = (
                d.get("status") != bitem["status"]
                or d.get("title") != bitem["title"]
                or d.get("priority") != bitem["priority"]
            )
            d["status"] = bitem["status"]
            d["title"] = bitem["title"]
            d["priority"] = bitem["priority"]
            if bitem["owner"] and (not isinstance(d.get("assignee"), dict) or d["assignee"].get("id") != bitem["owner"]):
                d["assignee"] = {"id": bitem["owner"], "name": bitem["owner"]}
                canonical_changed = True
            elif not bitem["owner"] and d.get("assignee") is not None:
                d["assignee"] = None
                canonical_changed = True
            if bitem.get("projectId") is not None:
                d["egregoreProjectId"] = bitem["projectId"]
            d["boardLinks"] = bitem["boardLinks"]
            d["linkedDocs"] = bitem["linkedDocs"]
            d["childIds"] = bitem["childIds"]
            d["parent_id"] = bitem["parentId"] if bitem["parentId"] is not None else d.get("parent_id")
            d["currentStep"] = bitem["currentStep"]
            d["sortOrder"] = bitem["sortOrder"]
            d["steps"] = bitem["steps"]
            b_upd_ms = int(round(float(bitem["updatedAt"]) * 1000))
            if canonical_changed and isinstance(d.get("updatedAt"), (int, float)) and b_upd_ms > int(d["updatedAt"]):
                d["updatedAt"] = b_upd_ms
            if bitem.get("activeReview") is not None:
                d["activeReview"] = bitem["activeReview"]
        else:
            try:
                link_proj = board_store._project_item_links_conn(conn, iid)
                d["boardLinks"] = link_proj["boardLinks"]
                d["linkedDocs"] = link_proj["linkedDocs"]
                if not d.get("parent_id") and link_proj["parentId"]:
                    d["parent_id"] = link_proj["parentId"]
                d["childIds"] = link_proj["childIds"]
            except Exception as exc:
                logger.error(
                    "[board.projection.canonical_read_failed] fallback link projection failed (item=%s): %s",
                    iid,
                    exc,
                )
                d.setdefault("boardLinks", [])
                d.setdefault("linkedDocs", [])
                d.setdefault("childIds", [])
            d.setdefault("currentStep", None)
            d.setdefault("sortOrder", None)
            d.setdefault("steps", [])
        out.append(d)

    for iid, bitem in canonical_by_id.items():
        if iid in seen_ids:
            continue
        out.append(_board_only_to_lens_dict(bitem))
    from lens.domains.board.jira_sync import attach_jira_metadata_dicts_conn

    attach_jira_metadata_dicts_conn(conn, out)
    return out


def _project_single_lens_item(item_id: str, items_models: list[Any] | None = None) -> dict[str, Any]:
    if items_models is not None:
        projected = _project_lens_items(items_models)
        for it in projected:
            if it.get("id") == item_id:
                return it
    item_dict = _board_only_to_lens_dict(board_store.get_item(item_id))
    conn = board_store._connect_ui_cache_db()
    try:
        from lens.domains.board.jira_sync import attach_jira_metadata_dicts_conn

        attach_jira_metadata_dicts_conn(conn, [item_dict])
    finally:
        conn.close()
    return item_dict


class BoardService(CommandService):
    name = "board"

    @register_command
    async def item_create(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.item_create"""
        d = body.model_dump()
        if str(d.get("projection") or "").lower() == "lens":
            from lens.domains.projects.action_items import action_item_create_impl, action_items_list_impl
            from lens.schemas import ActionItem, ActionItemCreateArgs, ActionItemDedupeResolution

            raw_links = d.get("links") or []
            for raw_link in raw_links:
                if not isinstance(raw_link, dict):
                    raise ValueError("Each link entry must be an object")
                l_kind = str(raw_link.get("kind") or "").strip()
                l_to_ref = str(raw_link.get("toRef") or raw_link.get("targetId") or raw_link.get("to_ref") or "").strip()
                if not l_kind or not l_to_ref:
                    raise ValueError("Each link requires non-empty kind and toRef/targetId")
            raw_item = dict(d.get("item") or {})
            if not raw_item:
                raw_item = {
                    "id": str(d.get("id") or ""),
                    "title": str(d.get("title") or ""),
                    "description": str(d.get("description") or ""),
                    "status": d.get("status") or "todo",
                    "priority": str(d.get("priority") or "medium"),
                    "egregoreProjectId": d.get("projectId") or d.get("project_id") or d.get("egregoreProjectId"),
                    "trackId": d.get("trackId") or d.get("track_id"),
                    "parent_id": d.get("parent_id") or d.get("parentId"),
                    "assignee": d.get("assignee") or ({"id": d["owner"], "name": d["owner"]} if d.get("owner") else None),
                    "createdAt": int(d.get("createdAt") or int(board_store.time.time() * 1000)),
                    "updatedAt": int(d.get("updatedAt") or int(board_store.time.time() * 1000)),
                }
            if not raw_item.get("parent_id") and (d.get("parentId") or d.get("parent_id")):
                raw_item["parent_id"] = d.get("parentId") or d.get("parent_id")
            raw_dedupe = d.get("dedupeResolution") or d.get("dedupe_resolution")
            dedupe_resolution = (
                ActionItemDedupeResolution.model_validate(raw_dedupe)
                if isinstance(raw_dedupe, dict)
                else None
            )
            created = await action_item_create_impl(
                ActionItemCreateArgs(
                    item=ActionItem.model_validate(raw_item),
                    expected_parent_project_id=d.get("expectedParentProjectId") or d.get("expected_parent_project_id"),
                    dedupe_resolution=dedupe_resolution,
                ),
                app_handle,
                board_links=raw_links,
            )
            listed = await action_items_list_impl(app_handle)
            return _project_single_lens_item(created.id, listed.items)
        return board_store.create_item(
            title=str(d.get("title") or ""),
            item_type=str(d.get("type") or d.get("itemType") or "ticket"),
            subtype=str(d.get("subtype") or ""),
            description=str(d.get("description") or ""),
            status=d.get("status"),
            priority=str(d.get("priority") or "medium"),
            owner=str(d.get("owner") or ""),
            required_role=str(d.get("requiredRole") or d.get("required_role") or ""),
            project_id=d.get("projectId") or d.get("project_id"),
            track_id=d.get("trackId") or d.get("track_id"),
            turn_over_when=d.get("turnOverWhen") or d.get("turn_over_when"),
            labels=d.get("labels"),
            metadata=d.get("metadata"),
            decision=d.get("decision"),
            decides_item_ids=d.get("decidesItemIds") or d.get("decides_item_ids"),
            parent_id=d.get("parentId") or d.get("parent_id"),
            links=d.get("links"),
            item_id=d.get("id"),
            actor=str(d.get("actor") or "user"),
        )

    @register_command
    async def item_get(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.item_get"""
        d = body.model_dump()
        iid = str(d.get("id") or d.get("itemId") or "")
        if str(d.get("projection") or "").lower() == "lens":
            from lens.domains.projects.action_items import action_items_list_impl

            listed = await action_items_list_impl(app_handle)
            return _project_single_lens_item(iid, listed.items)
        return board_store.get_item(iid)

    @register_command
    async def items_list(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.items_list"""
        d = body.model_dump()
        if str(d.get("projection") or "").lower() == "lens":
            from lens.domains.projects.action_items import action_items_list_impl

            listed = await action_items_list_impl(app_handle)
            items = _project_lens_items(listed.items)
            pid = d.get("projectId") or d.get("project_id")
            st = d.get("status")
            owner = d.get("owner")
            if pid is not None:
                items = [it for it in items if it.get("egregoreProjectId") == pid]
            if st is not None:
                items = [it for it in items if it.get("status") == st]
            if owner is not None:
                items = [
                    it for it in items
                    if (isinstance(it.get("assignee"), dict) and it["assignee"].get("id") == owner)
                    or it.get("owner") == owner
                ]
            return {"items": items, "headSeq": listed.headSeq}
        return {
            "items": board_store.list_items(
                project_id=d.get("projectId") or d.get("project_id"),
                item_type=d.get("type") or d.get("itemType"),
                status=d.get("status"),
                owner=d.get("owner"),
            )
        }

    @register_command
    async def item_update(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.item_update"""
        d = body.model_dump()
        if str(d.get("projection") or "").lower() == "lens":
            from lens.domains.projects.action_items import action_item_update_impl, action_items_list_impl
            from lens.schemas import ActionItemUpdateArgs

            raw_patch = d.get("patch") if isinstance(d.get("patch"), dict) else d.get("item")
            if not isinstance(raw_patch, dict):
                raw_patch = {
                    k: v
                    for k, v in d.items()
                    if k
                    not in (
                        "id",
                        "itemId",
                        "projection",
                        "expectedUpdatedAt",
                        "expected_updated_at",
                        "expectedProjectId",
                        "expected_project_id",
                        "expectedParentProjectId",
                        "expected_parent_project_id",
                        "updateNote",
                        "update_note",
                        "updateAuthor",
                        "update_author",
                        "updateSource",
                        "update_source",
                        "actor",
                    )
                }
            target_id = str(d.get("id") or d.get("itemId") or raw_patch.get("id") or "").strip()
            clean_patch = {k: v for k, v in raw_patch.items() if k not in ("id", "boardLinks", "linkedDocs", "childIds", "activeReview", "latestUpdate", "updateCount", "assignedAt")}
            updated = await action_item_update_impl(
                ActionItemUpdateArgs(
                    id=target_id,
                    patch=clean_patch,
                    expected_updated_at=d.get("expectedUpdatedAt") if "expectedUpdatedAt" in d else d.get("expected_updated_at"),
                    expected_project_id=d.get("expectedProjectId") if "expectedProjectId" in d else d.get("expected_project_id"),
                    expected_parent_project_id=d.get("expectedParentProjectId") if "expectedParentProjectId" in d else d.get("expected_parent_project_id"),
                    update_note=d.get("updateNote") if "updateNote" in d else d.get("update_note"),
                    update_author=d.get("updateAuthor") if "updateAuthor" in d else d.get("update_author"),
                    update_source=d.get("updateSource") if "updateSource" in d else d.get("update_source"),
                ),
                app_handle,
            )
            listed = await action_items_list_impl(app_handle)
            return _project_single_lens_item(updated.id, listed.items)
        kwargs: dict[str, Any] = {"actor": str(d.get("actor") or "user")}
        for wire_k, py_k in (
            ("title", "title"),
            ("description", "description"),
            ("status", "status"),
            ("priority", "priority"),
            ("owner", "owner"),
            ("requiredRole", "required_role"),
            ("required_role", "required_role"),
            ("projectId", "project_id"),
            ("project_id", "project_id"),
            ("trackId", "track_id"),
            ("track_id", "track_id"),
            ("turnOverWhen", "turn_over_when"),
            ("labels", "labels"),
            ("metadata", "metadata"),
        ):
            if wire_k in d:
                kwargs[py_k] = d[wire_k]
        if "actorRole" in d or "actor_role" in d:
            kwargs["actor_role"] = d.get("actorRole") or d.get("actor_role")
        if "parkCurrent" in d or "park_current" in d:
            kwargs["park_current"] = bool(d.get("parkCurrent", d.get("park_current", False)))
        return board_store.update_item(str(d.get("id") or d.get("itemId") or ""), **kwargs)

    @register_command
    async def item_start(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.item_start"""
        d = body.model_dump()
        item_id = str(d.get("itemId") or d.get("id") or "")
        park_id = d.get("parkCurrentItemId") or d.get("park_current_item_id")
        try:
            item = board_store.start_item(
                item_id=item_id,
                agent_id=d.get("agentId") or d.get("agent_id"),
                park_current_item_id=str(park_id) if isinstance(park_id, str) and park_id.strip() else None,
                actor=_IPC_OPERATOR_ACTOR,
                actor_role=_IPC_OPERATOR_ROLE,
            )
            return {
                "ok": True,
                "item": item,
                "parkedItem": item.get("parkedItem"),
                "event": item.get("event"),
            }
        except board_store.PmOnlyError as exc:
            return {"ok": False, "code": exc.code, "message": str(exc), "conflict": exc.conflict}
        except (board_store.AlreadyInProgressError, board_store.StaleConflictError) as exc:
            return {"ok": False, "code": exc.code, "message": str(exc), "conflict": exc.conflict}
        except ValueError as exc:
            return {"ok": False, "code": "NOT_FOUND", "message": str(exc)}

    @register_command
    async def item_pause(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.item_pause"""
        d = body.model_dump()
        item_id = str(d.get("itemId") or d.get("id") or "")
        try:
            item = board_store.pause_item(
                item_id=item_id,
                actor=_IPC_OPERATOR_ACTOR,
                actor_role=_IPC_OPERATOR_ROLE,
                reason=str(d.get("reason") or ""),
            )
            return {"ok": True, "item": item, "event": item.get("event")}
        except board_store.PmOnlyError as exc:
            return {"ok": False, "code": exc.code, "message": str(exc)}
        except ValueError as exc:
            return {"ok": False, "code": "NOT_FOUND", "message": str(exc)}

    @register_command
    async def item_close(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.item_close"""
        d = body.model_dump()
        item_id = str(d.get("itemId") or d.get("id") or "")
        exp_updated = d.get("expectedUpdatedAt") if "expectedUpdatedAt" in d else d.get("expected_updated_at")
        exp_project = d.get("expectedProjectId") if "expectedProjectId" in d else d.get("expected_project_id")
        outcome = d.get("outcome") if "outcome" in d else d.get("disposition")
        status = d.get("status")
        try:
            item = board_store.close_item(
                item_id=item_id,
                actor=_IPC_OPERATOR_ACTOR,
                actor_role=_IPC_OPERATOR_ROLE,
                reason=str(d.get("reason") or ""),
                outcome=str(outcome) if outcome is not None else None,
                status=str(status) if status is not None else None,
                expected_updated_at=exp_updated,
                expected_project_id=exp_project,
            )
            canonical_item = item.get("canonicalItem")
            if canonical_item is None:
                canonical_item = _board_only_to_lens_dict(item)
            return {
                "ok": True,
                "item": item,
                "canonicalItem": canonical_item,
                "event": item.get("event"),
            }
        except board_store.StaleConflictError as exc:
            return {"ok": False, "code": exc.code, "message": str(exc), "conflict": exc.conflict}
        except board_store.NotReadyToCloseError as exc:
            return {"ok": False, "code": exc.code, "message": str(exc)}
        except board_store.ClosePolicyRefusedError as exc:
            return {
                "ok": False,
                "code": exc.code,
                "message": str(exc),
                "allowedClosers": exc.allowed_closers,
            }
        except board_store.InvalidCloseOutcomeError as exc:
            return {"ok": False, "code": exc.code, "message": str(exc)}
        except ValueError as exc:
            return {"ok": False, "code": "NOT_FOUND", "message": str(exc)}

    @register_command
    async def close_policy_get(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.close_policy_get"""
        d = body.model_dump()
        res = board_store.get_close_policy(d.get("projectId") or d.get("project_id"))
        return {"ok": True, **res}

    @register_command
    async def close_policy_set(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.close_policy_set"""
        d = body.model_dump()
        policy = d.get("policy")
        if not isinstance(policy, dict):
            return {"ok": False, "code": "INVALID_INPUT", "message": "policy object is required"}
        try:
            return board_store.set_close_policy(
                project_id=d.get("projectId") or d.get("project_id"),
                policy=policy,
                actor=_IPC_OPERATOR_ACTOR,
                actor_role=_IPC_OPERATOR_ROLE,
            )
        except board_store.PmOnlyError as exc:
            return {"ok": False, "code": exc.code, "message": str(exc)}

    @register_command
    async def sync_config_get(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.sync_config_get"""
        d = body.model_dump()
        return board_store.get_sync_config(d.get("pluginId") or d.get("plugin_id"))

    @register_command
    async def sync_config_set(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.sync_config_set"""
        d = body.model_dump()
        try:
            return board_store.set_sync_config(
                plugin_id=d.get("pluginId") or d.get("plugin_id"),
                mode=str(d.get("mode") or ""),
                actor=_IPC_OPERATOR_ACTOR,
                actor_role=_IPC_OPERATOR_ROLE,
            )
        except board_store.PmOnlyError as exc:
            return {"ok": False, "code": exc.code, "message": str(exc)}
        except ValueError as exc:
            return {"ok": False, "code": "INVALID_INPUT", "message": str(exc)}

    @register_command
    async def switch_request(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.switch_request"""
        d = body.model_dump()
        return board_store.request_ticket_switch(
            from_item_id=str(d.get("fromItemId") or d.get("from_item_id") or ""),
            to_item_id=str(d.get("toItemId") or d.get("to_item_id") or ""),
            agent_id=str(d.get("agentId") or d.get("agent_id") or d.get("actor") or ""),
            reason=str(d.get("reason") or ""),
            actor=d.get("actor"),
        )

    @register_command
    async def link_add(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.link_add"""
        d = body.model_dump()
        exp_proj = d.get("expectedProjectId") if "expectedProjectId" in d else d.get("expected_project_id")
        exp_upd = d.get("expectedUpdatedAt") if "expectedUpdatedAt" in d else d.get("expected_updated_at")
        try:
            return board_store.add_link(
                from_id=str(d.get("fromId") or d.get("from_id") or ""),
                kind=str(d.get("kind") or ""),
                to_type=str(d.get("toType") or d.get("to_type") or "item"),
                to_ref=str(d.get("toRef") or d.get("to_ref") or ""),
                to_version=d.get("toVersion") or d.get("to_version"),
                metadata=d.get("metadata"),
                actor=str(d.get("actor") or "user"),
                origin=str(d.get("origin") or "manual"),
                rule=d.get("rule"),
                doc_state=d.get("docState") or d.get("doc_state"),
                expected_project_id=exp_proj,
                expected_updated_at=exp_upd,
            )
        except board_store.StaleConflictError as exc:
            return {"ok": False, "code": exc.code, "message": str(exc), "conflict": exc.conflict}

    @register_command
    async def link_remove(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.link_remove"""
        d = body.model_dump()
        try:
            res = board_store.remove_link(
                item_id=str(d.get("itemId") or d.get("item_id") or ""),
                link_id=str(d.get("linkId") or d.get("link_id") or ""),
                suppress_auto=bool(d.get("suppressAuto", d.get("suppress_auto", True))),
                actor=_IPC_OPERATOR_ACTOR,
            )
            return {"ok": True, **res}
        except ValueError as exc:
            return {"ok": False, "code": "NOT_FOUND", "message": str(exc)}

    @register_command
    async def links_list(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.links_list"""
        d = body.model_dump()
        return {
            "links": board_store.list_links(
                str(d.get("itemId") or d.get("item_id") or d.get("id") or ""),
                include_inactive=bool(d.get("includeInactive", False)),
            )
        }

    @register_command
    async def review_round_start(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.review_round_start"""
        d = body.model_dump()
        result = board_store.start_review_round(
            item_id=str(d.get("itemId") or d.get("item_id") or ""),
            reviewer_id=d.get("reviewerId") or d.get("reviewer_id"),
            pin=d.get("pin"),
            actor=str(d.get("actor") or "user"),
        )
        # R2: non-blocking deterministic reminder if zero branch/worktree/doc links at handoff
        reminder = board_attribution.evaluate_r2_missing_link_at_handoff(
            item_id=str(d.get("itemId") or d.get("item_id") or ""),
            session_id=str(d.get("sessionId") or d.get("actor") or "_"),
        )
        if reminder is not None:
            result["reminder"] = reminder
        return result

    @register_command
    async def review_verdict_record(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.review_verdict_record"""
        d = body.model_dump()
        return board_store.record_review_verdict(
            item_id=str(d.get("itemId") or d.get("item_id") or ""),
            round_ref=str(d.get("roundRef") or d.get("round_ref") or ""),
            verdict=str(d.get("verdict") or ""),
            body=str(d.get("body") or ""),
            receipt=d.get("receipt"),
            repro=d.get("repro"),
            hold_reasons=d.get("holdReasons") or d.get("hold_reasons"),
            actor=str(d.get("actor") or "reviewer"),
        )

    @register_command
    async def review_rounds_list(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.review_rounds_list"""
        d = body.model_dump()
        return {"rounds": board_store.list_review_rounds(str(d.get("itemId") or d.get("item_id") or ""))}

    @register_command
    async def events_list(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.events_list"""
        d = body.model_dump()
        return {
            "events": board_store.list_events(
                str(d.get("itemId") or d.get("item_id") or ""),
                limit=int(d.get("limit") or 100),
            )
        }

    @register_command
    async def hook_intents_list(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.hook_intents_list"""
        d = body.model_dump()
        return {
            "intents": board_hooks.list_hook_intents(
                item_id=d.get("itemId") or d.get("item_id"),
                state=d.get("state"),
            )
        }

    @register_command
    async def hook_flush(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.hook_flush"""
        from lens.stores.blocking import run_blocking

        d = body.model_dump()
        sender = board_delivery.make_nexus_sender(
            app_handle,
            gateway_url=d.get("expectedGatewayUrl") or d.get("gatewayUrl"),
        )
        return {"delivered": await run_blocking(board_hooks.flush_due_intents, sender=sender)}

    @register_command
    async def reminder_tick(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.reminder_tick"""
        from lens.stores.blocking import run_blocking

        d = body.model_dump()
        facts = d.get("runtimeFacts")
        if not isinstance(facts, dict):
            facts = await board_delivery.collect_nexus_runtime_facts_async(app_handle)
        sender = board_delivery.make_nexus_sender(
            app_handle,
            gateway_url=d.get("expectedGatewayUrl") or d.get("gatewayUrl"),
        )
        sent = await run_blocking(board_hooks.evaluate_reminders, runtime_facts=facts, sender=sender)
        return {"sent": sent}

    @register_command
    async def msg_send(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.msg_send"""
        from lens.domains.board import inbox as board_inbox
        from lens.stores.blocking import run_blocking

        d = body.model_dump()
        sender = board_delivery.make_nexus_sender(
            app_handle,
            gateway_url=d.get("expectedGatewayUrl") or d.get("gatewayUrl"),
        )
        return await run_blocking(
            board_inbox.send_message,
            to=str(d.get("to") or ""),
            topic=str(d.get("topic") or ""),
            body=str(d.get("body") or d.get("message") or ""),
            priority=str(d.get("priority") or "normal"),
            sender_id=str(d.get("sender") or d.get("from") or "user"),
            sender=sender,
        )

    @register_command
    async def inbox_list(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.inbox_list"""
        from lens.domains.board import inbox as board_inbox

        d = body.model_dump()
        return {
            "messages": board_inbox.list_inbox(
                str(d.get("recipient") or d.get("to") or d.get("agent") or ""),
                unread_only=bool(d.get("unreadOnly", True)),
            )
        }

    @register_command
    async def inbox_read(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.inbox_read"""
        from lens.domains.board import inbox as board_inbox

        d = body.model_dump()
        count = board_inbox.mark_inbox_read(
            str(d.get("recipient") or d.get("to") or d.get("agent") or ""),
            message_ids=d.get("messageIds") or d.get("ids"),
        )
        return {"markedRead": count}

    @register_command
    async def inbox_tick(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.inbox_tick"""
        from pathlib import Path
        from lens.domains.board import inbox as board_inbox
        from lens.domains.board import scheduler as board_scheduler

        d = body.model_dump()
        facts = d.get("runtimeFacts")
        if not isinstance(facts, dict):
            facts = await board_delivery.collect_nexus_runtime_facts_async(app_handle)
        sender = board_delivery.make_nexus_sender(
            app_handle,
            gateway_url=d.get("expectedGatewayUrl") or d.get("gatewayUrl"),
        )
        digest_sec = (
            int(d["digestIntervalSec"])
            if d.get("digestIntervalSec") is not None
            else board_scheduler._resolve_digest_interval_sec()
        )
        overflow_chars = (
            int(d["overflowMaxChars"])
            if d.get("overflowMaxChars") is not None
            else board_scheduler._resolve_overflow_max_chars()
        )
        raw_dir = d.get("overflowDir")
        overflow_dir = Path(str(raw_dir)) if raw_dir else board_scheduler._resolve_overflow_dir()
        from lens.stores.blocking import run_blocking

        notices = await run_blocking(
            board_inbox.evaluate_inbox_digests,
            runtime_facts=facts,
            sender=sender,
            digest_interval_sec=digest_sec,
            overflow_max_chars=overflow_chars,
            overflow_dir=overflow_dir,
        )
        return {"notices": notices}

    @register_command
    async def scheduler_status(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.scheduler_status"""
        from lens.domains.board.scheduler import default_board_scheduler

        return default_board_scheduler().status()

    @register_command
    async def activity_list(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.activity_list"""
        d = body.model_dump()
        return board_attribution.list_activity(
            str(d.get("itemId") or d.get("item_id") or ""),
            cursor=d.get("cursor"),
            limit=int(d.get("limit") or 50),
            kinds=d.get("kinds"),
        )

    @register_command
    async def unattributed_list(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.unattributed_list"""
        d = body.model_dump()
        return {
            "items": board_attribution.list_unattributed(
                include_within_grace=bool(d.get("includeWithinGrace", False)),
                limit=int(d.get("limit") or 100),
            )
        }

    @register_command
    async def unattributed_resolve(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.unattributed_resolve"""
        d = body.model_dump()
        try:
            res = board_attribution.resolve_unattributed(
                entry_id=str(d.get("id") or d.get("entryId") or ""),
                action=str(d.get("action") or ""),
                item_id=d.get("itemId") or d.get("item_id"),
                actor=_IPC_OPERATOR_ACTOR,
            )
            return {"ok": True, **res}
        except ValueError as exc:
            msg = str(exc)
            code = "NOT_FOUND" if msg.startswith("Unknown ") else "INVALID_INPUT"
            return {"ok": False, "code": code, "message": msg}

    @register_command
    async def attribution_ingest(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.attribution_ingest"""
        d = body.model_dump()
        envelope = d.get("envelope") if isinstance(d.get("envelope"), dict) else d
        return board_attribution.ingest_event(
            envelope,
            skip_unattributed=bool(d.get("skipUnattributed", False)),
            skip_reminders=bool(d.get("skipReminders", False)),
        )

    @register_command
    async def link_reattribute(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.link_reattribute"""
        d = body.model_dump()
        try:
            res = board_attribution.reattribute_link(
                target_item_ref=str(d.get("toItemRef") or d.get("toItemId") or d.get("targetItemRef") or d.get("targetItemId") or ""),
                link_id=d.get("linkId") or d.get("link_id"),
                commit_sha=d.get("commitSha") or d.get("commit_sha") or d.get("sha"),
                to_ref=d.get("toRef") or d.get("to_ref"),
                from_item_ref=d.get("fromItemRef") or d.get("fromItemId") or d.get("from_item_ref"),
                actor=_IPC_OPERATOR_ACTOR,
            )
            return {"ok": True, **res}
        except ValueError as exc:
            msg = str(exc)
            code = "NOT_FOUND" if msg.startswith(("Unknown ", "No matching ")) else "INVALID_INPUT"
            return {"ok": False, "code": code, "message": msg}

    @register_command
    async def pact_git_scan(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.pact_git_scan"""
        from pathlib import Path
        from lens.domains.board import pact_git_reader

        d = body.model_dump()
        raw_dirs = d.get("recordingsDirs") or d.get("recordings_dirs")
        roots = [Path(str(p)).expanduser() for p in raw_dirs if str(p).strip()] if isinstance(raw_dirs, list) else None
        return pact_git_reader.scan_pact_git_incremental(
            roots=roots,
            max_wall_ms=int(d.get("maxWallMs") or pact_git_reader.DEFAULT_INCREMENTAL_WALL_MS),
            max_files=int(d.get("maxFiles") or pact_git_reader.DEFAULT_INCREMENTAL_MAX_FILES),
            max_traces_per_file=int(
                d.get("maxTracesPerFile") or pact_git_reader.DEFAULT_INCREMENTAL_MAX_TRACES_PER_FILE
            ),
            max_envelopes=int(d.get("maxEnvelopes") or pact_git_reader.DEFAULT_INCREMENTAL_MAX_ENVELOPES),
        )

    @register_command
    async def backfill_git_work(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.backfill_git_work"""
        from pathlib import Path
        from lens.domains.board import pact_git_reader

        d = body.model_dump()
        raw_dirs = d.get("recordingsDirs") or d.get("recordings_dirs")
        roots = [Path(str(p)).expanduser() for p in raw_dirs if str(p).strip()] if isinstance(raw_dirs, list) else None
        since = d.get("since", pact_git_reader.DEFAULT_BACKFILL_SINCE)
        try:
            return {
                "ok": True,
                **pact_git_reader.backfill_git_work_from_pact(
                    since=since,
                    roots=roots,
                    max_files=int(d.get("maxFiles") or pact_git_reader.DEFAULT_BACKFILL_MAX_FILES),
                    max_wall_ms=int(d.get("maxWallMs") or pact_git_reader.DEFAULT_BACKFILL_WALL_MS),
                    dry_run=bool(d.get("dryRun", d.get("dry_run", False))),
                ),
            }
        except ValueError as exc:
            return {"ok": False, "code": "INVALID_INPUT", "message": str(exc)}

    @register_command
    async def audit_run(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.audit_run"""
        from pathlib import Path

        d = body.model_dump()
        raw_root = d.get("nerveCenterRoot") or d.get("nerve_center_root")
        root = Path(str(raw_root)) if raw_root else None
        return board_attribution.run_deterministic_audit(nerve_center_root=root)

    @register_command
    async def reminder_check(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.reminder_check"""
        d = body.model_dump()
        trigger = str(d.get("trigger") or "R3").upper()
        if trigger == "R2":
            rem = board_attribution.evaluate_r2_missing_link_at_handoff(
                item_id=str(d.get("itemId") or d.get("item_id") or ""),
                session_id=str(d.get("sessionId") or "_"),
            )
        else:
            rem = board_attribution.evaluate_r3_unlinked_work_on_idle(
                agent_id=str(d.get("agentId") or d.get("agent_id") or ""),
                session_id=str(d.get("sessionId") or "_"),
                had_edits_or_commits=bool(d.get("hadEditsOrCommits", True)),
            )
        return {"reminder": rem}

    @register_command
    async def item_move_planning(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.item_move_planning"""
        d = body.model_dump()
        item_id = str(d.get("itemId") or d.get("id") or "")
        target_status = str(d.get("targetStatus") or d.get("target_status") or d.get("status") or "")
        pos = d.get("position") if "position" in d else d.get("sortOrder")
        exp_updated = d.get("expectedUpdatedAt") if "expectedUpdatedAt" in d else d.get("expected_updated_at")
        exp_project = d.get("expectedProjectId") if "expectedProjectId" in d else d.get("expected_project_id")
        try:
            item = board_store.move_item_planning(
                item_id=item_id,
                target_status=target_status,
                position=int(pos) if pos is not None else None,
                expected_updated_at=exp_updated,
                expected_project_id=exp_project,
                actor=_IPC_OPERATOR_ACTOR,
            )
            if str(d.get("projection") or "").lower() == "lens":
                from lens.domains.projects.action_items import action_items_list_impl

                listed = await action_items_list_impl(app_handle)
                return {"ok": True, "item": _project_single_lens_item(item_id, listed.items), "event": item.get("event")}
            return {"ok": True, "item": item, "event": item.get("event")}
        except board_store.StaleConflictError as exc:
            return {"ok": False, "code": exc.code, "message": str(exc), "conflict": exc.conflict}
        except ValueError as exc:
            return {"ok": False, "code": "INVALID_PLANNING_MOVE", "message": str(exc)}

    @register_command
    async def item_delete(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.item_delete"""
        from lens.domains.projects.action_items import action_item_delete_impl
        from lens.schemas import ActionItemDeleteArgs

        d = body.model_dump()
        item_id = str(d.get("id") or d.get("itemId") or "").strip()
        if not item_id:
            return {"ok": False, "code": "INVALID_ARGS", "message": "id is required"}
        conn = board_store._connect_ui_cache_db()
        try:
            board_store.ensure_board_v2_schema(conn)
            in_legacy = (
                conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='action_items'").fetchone() is not None
                and conn.execute("SELECT 1 FROM action_items WHERE id = ?", (item_id,)).fetchone() is not None
            )
        finally:
            conn.close()
        if in_legacy:
            await action_item_delete_impl(
                ActionItemDeleteArgs(
                    id=item_id,
                    delete_threads=bool(d.get("deleteThreads", d.get("delete_threads", False))),
                    expected_project_id=d.get("expectedProjectId") if "expectedProjectId" in d else d.get("expected_project_id"),
                ),
                app_handle,
            )
            return {"ok": True, "deleted": True, "id": item_id}
        conn = board_store._connect_ui_cache_db()
        try:
            board_store.ensure_board_v2_schema(conn)
            conn.execute("BEGIN IMMEDIATE")
            if conn.execute("SELECT 1 FROM board_items WHERE id = ?", (item_id,)).fetchone() is None:
                conn.rollback()
                return {"ok": False, "code": "NOT_FOUND", "message": f"Unknown board item: {item_id}"}
            board_store.delete_legacy_action_item(conn, item_id, actor=_IPC_OPERATOR_ACTOR)
            conn.commit()
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()
        board_store.board_lane.committed()
        return {"ok": True, "deleted": True, "id": item_id}

    @register_command
    async def todo_reorder(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.todo_reorder"""
        d = body.model_dump()
        ids = d.get("orderedItemIds") or d.get("ordered_item_ids") or []
        return board_store.reorder_todo_items(
            ordered_item_ids=[str(i) for i in ids],
            project_id=d.get("projectId") or d.get("project_id"),
            actor=_IPC_OPERATOR_ACTOR,
        )

    @register_command
    async def nudge_pause_get(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.nudge_pause_get"""
        d = body.model_dump()
        return board_store.get_agent_nudge_pause(str(d.get("agentId") or d.get("agent_id") or ""))

    @register_command
    async def nudge_pause_set(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.nudge_pause_set"""
        d = body.model_dump()
        until_ms = d.get("untilMs") if "untilMs" in d else d.get("until_ms")
        try:
            return board_store.set_agent_nudge_pause(
                str(d.get("agentId") or d.get("agent_id") or ""),
                paused=bool(d.get("paused", False)),
                until_ms=int(until_ms) if until_ms is not None else None,
                actor=_IPC_OPERATOR_ACTOR,
            )
        except ValueError as exc:
            return {"ok": False, "code": "INVALID_ARGS", "message": str(exc)}

    @register_command
    async def jira_connections(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.jira_connections"""
        from lens.domains.board import jira_sync
        from lens.stores.blocking import run_blocking

        return await run_blocking(jira_sync.list_jira_connections)

    @register_command
    async def jira_status(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.jira_status"""
        from lens.domains.board import jira_sync
        from lens.stores.blocking import run_blocking

        d = body.model_dump()
        project_id = d.get("projectId") if "projectId" in d else d.get("project_id")
        return await run_blocking(jira_sync.get_jira_status, project_id)

    @register_command
    async def jira_connect(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.jira_connect"""
        from lens.domains.board import jira_sync
        from lens.stores.blocking import run_blocking

        d = body.model_dump()
        has_pid = "projectId" in d or "project_id" in d
        project_id = d.get("projectId") if "projectId" in d else d.get("project_id") if has_pid else None
        connection_id = d.get("connectionId") if "connectionId" in d else d.get("connection_id")
        label = d.get("label") if "label" in d else None
        site_url = str(d.get("siteUrl") or d.get("site_url") or "")
        email = str(d.get("email") or "")
        token = str(d.get("token") or "")
        return await run_blocking(
            jira_sync.connect_jira,
            project_id,
            connection_id=connection_id,
            label=str(label) if label is not None else None,
            site_url=site_url,
            email=email,
            token=token,
        )

    @register_command
    async def jira_list_projects(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.jira_list_projects"""
        from lens.domains.board import jira_sync
        from lens.stores.blocking import run_blocking

        d = body.model_dump()
        connection_id = d.get("connectionId") if "connectionId" in d else d.get("connection_id")
        has_pid = "projectId" in d or "project_id" in d
        project_id = d.get("projectId") if "projectId" in d else d.get("project_id") if has_pid else None
        return await run_blocking(
            jira_sync.list_jira_projects,
            project_id,
            connection_id=connection_id,
        )

    @register_command
    async def jira_project_links(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.jira_project_links"""
        from lens.domains.board import jira_sync
        from lens.stores.blocking import run_blocking

        d = body.model_dump()
        include_default = bool(d.get("includeDefault", d.get("include_default", False)))
        return await run_blocking(jira_sync.list_jira_project_links, include_default=include_default)

    @register_command
    async def jira_link_project(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.jira_link_project"""
        from lens.domains.board import jira_sync
        from lens.stores.blocking import run_blocking

        d = body.model_dump()
        project_id = d.get("projectId") if "projectId" in d else d.get("project_id")
        connection_id = d.get("connectionId") if "connectionId" in d else d.get("connection_id")
        jira_project_key = (
            d.get("jiraProjectKey")
            if "jiraProjectKey" in d
            else d.get("jira_project_key")
            if "jira_project_key" in d
            else d.get("projectKey")
            if "projectKey" in d
            else d.get("project_key")
        )
        jira_project_name = (
            d.get("jiraProjectName")
            if "jiraProjectName" in d
            else d.get("jira_project_name")
            if "jira_project_name" in d
            else d.get("projectName")
            if "projectName" in d
            else d.get("project_name")
        )
        return await run_blocking(
            jira_sync.link_jira_project,
            project_id,
            connection_id=connection_id,
            jira_project_key=jira_project_key,
            jira_project_name=str(jira_project_name) if jira_project_name is not None else None,
        )

    @register_command
    async def jira_list_statuses(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.jira_list_statuses"""
        from lens.domains.board import jira_sync
        from lens.stores.blocking import run_blocking

        d = body.model_dump()
        project_id = d.get("projectId") if "projectId" in d else d.get("project_id")
        connection_id = d.get("connectionId") if "connectionId" in d else d.get("connection_id")
        jira_project_key = (
            d.get("jiraProjectKey")
            if "jiraProjectKey" in d
            else d.get("jira_project_key", d.get("projectKey", d.get("project_key")))
        )
        return await run_blocking(
            jira_sync.list_jira_statuses,
            project_id,
            connection_id=connection_id,
            jira_project_key=jira_project_key,
        )

    @register_command
    async def jira_set_status_mapping(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.jira_set_status_mapping"""
        from lens.domains.board import jira_sync
        from lens.stores.blocking import run_blocking

        d = body.model_dump()
        project_id = d.get("projectId") if "projectId" in d else d.get("project_id")
        status_mapping = d.get("statusMapping") if "statusMapping" in d else d.get("status_mapping")
        return await run_blocking(
            jira_sync.set_jira_status_mapping,
            project_id,
            status_mapping=status_mapping,
        )

    @register_command
    async def jira_set_project(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.jira_set_project"""
        from lens.domains.board import jira_sync
        from lens.stores.blocking import run_blocking

        d = body.model_dump()
        project_id = d.get("projectId") if "projectId" in d else d.get("project_id")
        project_key = str(d.get("projectKey") or d.get("project_key") or "")
        project_name = d.get("projectName") if "projectName" in d else d.get("project_name")
        return await run_blocking(
            jira_sync.set_jira_project,
            project_id,
            project_key=project_key,
            project_name=str(project_name) if project_name is not None else None,
        )

    @register_command
    async def jira_disconnect_impact(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.jira_disconnect_impact"""
        from lens.domains.board import jira_sync
        from lens.stores.blocking import run_blocking

        d = body.model_dump()
        connection_id = d.get("connectionId") if "connectionId" in d else d.get("connection_id")
        return await run_blocking(jira_sync.get_jira_disconnect_impact, connection_id)

    @register_command
    async def jira_disconnect(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.jira_disconnect"""
        from lens.domains.board import jira_sync
        from lens.stores.blocking import run_blocking

        d = body.model_dump()
        connection_id = d.get("connectionId") if "connectionId" in d else d.get("connection_id")
        has_pid = "projectId" in d or "project_id" in d
        project_id = d.get("projectId") if "projectId" in d else d.get("project_id") if has_pid else None
        return await run_blocking(
            jira_sync.disconnect_jira,
            project_id,
            connection_id=connection_id,
        )

    @register_command
    async def jira_sync_now(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.jira_sync_now"""
        from lens.domains.board import jira_sync
        from lens.stores.blocking import run_blocking

        d = body.model_dump()
        connection_id = d.get("connectionId") if "connectionId" in d else d.get("connection_id")
        has_pid = "projectId" in d or "project_id" in d
        project_id = d.get("projectId") if "projectId" in d else d.get("project_id") if has_pid else None
        item_id = d.get("itemId") if "itemId" in d else d.get("item_id")
        include_done = bool(d.get("includeDone", d.get("include_done", False)))
        return await run_blocking(
            jira_sync.sync_now,
            connection_id=connection_id,
            project_id=project_id,
            item_id=str(item_id) if item_id else None,
            include_done=include_done,
        )
