"""Action Board v2 IPC service (``board.*`` commands, T-1297)."""
from __future__ import annotations

from typing import TYPE_CHECKING, Any

from pydantic import BaseModel, ConfigDict

from lens.domains.board import delivery as board_delivery
from lens.domains.board import hooks as board_hooks
from lens.domains.board import store as board_store
from lens.runtime.command import CommandService, register_command, register_wire_domain

if TYPE_CHECKING:
    from pytauri import AppHandle


register_wire_domain("board", owner="lens.action-board")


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
        return board_store.update_item(str(d.get("id") or d.get("itemId") or ""), **kwargs)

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
        )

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
        return board_store.start_review_round(
            item_id=str(d.get("itemId") or d.get("item_id") or ""),
            reviewer_id=d.get("reviewerId") or d.get("reviewer_id"),
            pin=d.get("pin"),
            actor=str(d.get("actor") or "user"),
        )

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
