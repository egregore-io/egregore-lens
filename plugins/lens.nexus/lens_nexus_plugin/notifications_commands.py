"""Cross-session notification feed commands for Nexus v5 Row 33 (T-1524).

Routes through the authenticated Nexus Gateway HTTP API:
  - GET /api/v1/notifications/feed
  - POST /api/v1/notifications/read

A refusal (403), a Gateway too old to have the route (404/405/501), or a reply
in an unexpected shape comes back as ``{"available": False}`` so Lens keeps its
"Not available yet" state and never invents notification rows.
"""
from __future__ import annotations

from typing import Any, Awaitable, Callable, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator

from lens_nexus.errors import NexusUpstreamError

from .activity_commands import UNAVAILABLE_STATUSES

_VALID_KINDS = frozenset({"notification", "delivery_failure"})
_VALID_TARGET_KINDS = frozenset({"agent", "session", "thread", "dm"})
_VALID_DELIVERY_STATES = frozenset({"delivered", "error", "unknown", "pending"})


class NotificationsListArgs(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True, hide_input_in_errors=True)

    limit: int = Field(default=50, ge=1, le=200)
    before: int | None = Field(default=None, ge=0)
    agent_id: str | None = Field(default=None, min_length=1, max_length=128, alias="agentId")
    source: str | None = Field(default=None, min_length=1, max_length=128)
    kind: Literal["notification", "delivery_failure"] | None = None
    needs_attention: bool | None = Field(default=None, alias="needsAttention")


class NotificationsMarkReadArgs(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True, hide_input_in_errors=True)

    ids: list[str] = Field(min_length=1, max_length=200)

    @field_validator("ids")
    @classmethod
    def _validate_ids(cls, value: list[str]) -> list[str]:
        cleaned: list[str] = []
        for raw in value:
            if not isinstance(raw, str):
                raise ValueError("each id must be a non-empty string")
            item = raw.strip()
            if not item or len(item) > 256:
                raise ValueError("each id must be 1..256 characters")
            if item not in cleaned:
                cleaned.append(item)
        if not cleaned:
            raise ValueError("ids must not be empty")
        return cleaned


def _text(value: Any) -> str | None:
    return value.strip() if isinstance(value, str) and value.strip() else None


def _count(value: Any) -> int | None:
    return value if isinstance(value, int) and not isinstance(value, bool) and value >= 0 else None


def _timestamp(value: Any) -> int | None:
    return value if isinstance(value, int) and not isinstance(value, bool) and value >= 0 else None


def _parse_item(raw: Any) -> dict[str, Any] | None:
    if not isinstance(raw, dict):
        return None
    item_id = _text(raw.get("id"))
    kind = raw.get("kind")
    target_kind = raw.get("targetKind")
    delivery_state = raw.get("deliveryState")
    when = _timestamp(raw.get("when"))
    body = raw.get("body")
    retryable = raw.get("retryable")
    seen = raw.get("seen")
    if (
        not item_id
        or kind not in _VALID_KINDS
        or target_kind not in _VALID_TARGET_KINDS
        or delivery_state not in _VALID_DELIVERY_STATES
        or when is None
        or not isinstance(body, str)
        or not isinstance(retryable, bool)
        or not isinstance(seen, bool)
    ):
        return None
    raw_read_at = raw.get("readAt")
    read_at: int | None
    if raw_read_at is None:
        read_at = None
    else:
        read_at = _timestamp(raw_read_at)
        if read_at is None:
            return None
    return {
        "id": item_id,
        "kind": kind,
        "source": _text(raw.get("source")),
        "topic": _text(raw.get("topic")),
        "summary": _text(raw.get("summary")),
        "body": body,
        "when": when,
        "targetKind": target_kind,
        "agentId": _text(raw.get("agentId")),
        "agentName": _text(raw.get("agentName")),
        "sessionId": _text(raw.get("sessionId")),
        "threadId": _text(raw.get("threadId")),
        "node": _text(raw.get("node")),
        "deliveryState": delivery_state,
        "deliveryError": _text(raw.get("deliveryError")),
        "retryable": retryable,
        "messageId": _text(raw.get("messageId")),
        "readAt": read_at,
        "seen": seen,
    }


def _parse_counts(raw: Any) -> dict[str, Any] | None:
    if not isinstance(raw, dict):
        return None
    unread = _count(raw.get("unread"))
    needs_attention = _count(raw.get("needsAttention"))
    by_kind = raw.get("byKind")
    if unread is None or needs_attention is None or not isinstance(by_kind, dict):
        return None
    notif_count = _count(by_kind.get("notification"))
    failure_count = _count(by_kind.get("delivery_failure"))
    if notif_count is None or failure_count is None:
        return None
    return {
        "unread": unread,
        "needsAttention": needs_attention,
        "byKind": {
            "notification": notif_count,
            "delivery_failure": failure_count,
        },
    }


class NotificationsCommands:
    """Cross-session notification feed and mark-read commands (T-1524)."""

    def __init__(self, get_nexus: Callable[[], Awaitable[Any]]) -> None:
        self._get_nexus = get_nexus

    async def notifications_list(self, body: NotificationsListArgs | None = None) -> dict[str, Any]:
        args = body if body is not None else NotificationsListArgs()
        client = await self._get_nexus()
        transport = await client._transport()
        params: dict[str, Any] = {"limit": args.limit}
        if args.before is not None:
            params["before"] = args.before
        if args.agent_id is not None:
            params["agentId"] = args.agent_id.strip()
        if args.source is not None:
            params["source"] = args.source.strip()
        if args.kind is not None:
            params["kind"] = args.kind
        if args.needs_attention is not None:
            params["needsAttention"] = "true" if args.needs_attention else "false"
        try:
            data = await transport.get("/api/v1/notifications/feed", params=params)
        except NexusUpstreamError as error:
            if error.status_code in UNAVAILABLE_STATUSES:
                return {"available": False}
            raise
        if not isinstance(data, dict):
            return {"available": False}
        raw_items = data.get("items")
        has_more = data.get("hasMore")
        raw_next_before = data.get("nextBefore")
        counts = _parse_counts(data.get("counts"))
        if not isinstance(raw_items, list) or not isinstance(has_more, bool) or counts is None:
            return {"available": False}
        next_before: int | None
        if raw_next_before is None:
            next_before = None
        else:
            next_before = _timestamp(raw_next_before)
            if next_before is None:
                return {"available": False}
        items: list[dict[str, Any]] = []
        for raw in raw_items:
            parsed = _parse_item(raw)
            if parsed is None:
                return {"available": False}
            items.append(parsed)
        return {
            "available": True,
            "items": items,
            "nextBefore": next_before,
            "hasMore": has_more,
            "counts": counts,
        }

    async def notifications_mark_read(self, body: NotificationsMarkReadArgs) -> dict[str, Any]:
        client = await self._get_nexus()
        transport = await client._transport()
        try:
            data = await transport.post("/api/v1/notifications/read", {"ids": body.ids})
        except NexusUpstreamError as error:
            if error.status_code in UNAVAILABLE_STATUSES:
                return {"available": False}
            raise
        if not isinstance(data, dict) or data.get("ok") is not True:
            return {"available": False}
        read_at = _timestamp(data.get("readAt"))
        marked = data.get("markedIds")
        if read_at is None or not isinstance(marked, list) or not all(isinstance(x, str) for x in marked):
            return {"available": False}
        return {
            "available": True,
            "ok": True,
            "readAt": read_at,
            "markedIds": marked,
        }
