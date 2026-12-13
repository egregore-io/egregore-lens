"""Action Board v2 IPC service (``board.*`` commands, T-1297)."""
from __future__ import annotations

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

# IPC commands on BoardService are only reachable from the local authenticated Lens UI
# (operator session). Never trust client-supplied actor/actorRole for authorization.
_IPC_OPERATOR_ACTOR = "earl"
_IPC_OPERATOR_ROLE = "operator"


class _AnyArgs(BaseModel):
    model_config = ConfigDict(extra="allow")


class BoardService(CommandService):
    name = "board"

    @register_command
    async def item_create(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.item_create"""
        d = body.model_dump()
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
            item_id=d.get("id"),
            actor=str(d.get("actor") or "user"),
        )

    @register_command
    async def item_get(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.item_get"""
        d = body.model_dump()
        return board_store.get_item(str(d.get("id") or d.get("itemId") or ""))

    @register_command
    async def items_list(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.items_list"""
        d = body.model_dump()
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
        try:
            item = board_store.close_item(
                item_id=item_id,
                actor=_IPC_OPERATOR_ACTOR,
                actor_role=_IPC_OPERATOR_ROLE,
                reason=str(d.get("reason") or ""),
                expected_updated_at=exp_updated,
                expected_project_id=exp_project,
            )
            return {
                "ok": True,
                "item": item,
                "canonicalItem": item.get("canonicalItem"),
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
        )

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
        d = body.model_dump()
        sender = board_delivery.make_nexus_sender(
            app_handle,
            gateway_url=d.get("expectedGatewayUrl") or d.get("gatewayUrl"),
        )
        return {"delivered": board_hooks.flush_due_intents(sender=sender)}

    @register_command
    async def reminder_tick(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.reminder_tick"""
        d = body.model_dump()
        facts = d.get("runtimeFacts")
        if not isinstance(facts, dict):
            facts = await board_delivery.collect_nexus_runtime_facts_async(app_handle)
        sender = board_delivery.make_nexus_sender(
            app_handle,
            gateway_url=d.get("expectedGatewayUrl") or d.get("gatewayUrl"),
        )
        sent = board_hooks.evaluate_reminders(runtime_facts=facts, sender=sender)
        return {"sent": sent}

    @register_command
    async def msg_send(self, body: _AnyArgs, app_handle: "AppHandle") -> dict[str, Any]:
        """wire: board.msg_send"""
        from lens.domains.board import inbox as board_inbox

        d = body.model_dump()
        sender = board_delivery.make_nexus_sender(
            app_handle,
            gateway_url=d.get("expectedGatewayUrl") or d.get("gatewayUrl"),
        )
        return board_inbox.send_message(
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
        notices = board_inbox.evaluate_inbox_digests(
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
        return board_attribution.ingest_event(envelope)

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
