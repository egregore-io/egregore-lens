"""notifications_list & notifications_mark_read: Gateway shape & unavailable fallback."""
from __future__ import annotations

import pytest
from pydantic import ValidationError

from lens_nexus.errors import NexusUpstreamError
from lens_nexus_plugin.notifications_commands import (
    NotificationsCommands,
    NotificationsListArgs,
    NotificationsMarkReadArgs,
)


class _Transport:
    def __init__(self, reply=None, status: int | None = None) -> None:
        self.reply, self.status, self.calls = reply, status, []

    async def get(self, path: str, *, params=None):
        self.calls.append(("GET", path, params))
        if self.status is not None:
            raise NexusUpstreamError("refused", status_code=self.status, path=path)
        return self.reply

    async def post(self, path: str, body=None):
        self.calls.append(("POST", path, body))
        if self.status is not None:
            raise NexusUpstreamError("refused", status_code=self.status, path=path)
        return self.reply


def _commands(transport: _Transport) -> NotificationsCommands:
    class _Nexus:
        async def _transport(self):
            return transport

    async def get_nexus():
        return _Nexus()

    return NotificationsCommands(get_nexus)


FEED = {
    "items": [
        {
            "id": "df:m_dm_failed:a_translator",
            "kind": "delivery_failure",
            "source": "director",
            "topic": None,
            "summary": "Delivery failed to translator",
            "body": "Did the build pass?",
            "when": 40_500,
            "targetKind": "dm",
            "agentId": "a_translator",
            "agentName": "translator",
            "sessionId": "s_translator_live",
            "threadId": None,
            "node": None,
            "deliveryState": "error",
            "deliveryError": "Timed out",
            "retryable": True,
            "messageId": "m_dm_failed",
            "readAt": None,
            "seen": False,
        },
        {
            "id": "n_1",
            "kind": "notification",
            "source": "lens.action-board",
            "topic": None,
            "summary": "Assigned T-1524",
            "body": "Build feed.",
            "when": 10_000,
            "targetKind": "agent",
            "agentId": "a_translator",
            "agentName": "translator",
            "sessionId": "s_translator_live",
            "threadId": None,
            "node": None,
            "deliveryState": "delivered",
            "deliveryError": None,
            "retryable": False,
            "messageId": "m_n_1",
            "readAt": 12_000,
            "seen": True,
        },
    ],
    "nextBefore": 10_000,
    "hasMore": True,
    "counts": {
        "unread": 1,
        "needsAttention": 1,
        "byKind": {"notification": 1, "delivery_failure": 1},
    },
}


@pytest.mark.asyncio
async def test_notifications_list_forwards_filters_validates_shape_and_handles_unavailable():
    transport = _Transport(FEED)
    got = await _commands(transport).notifications_list(
        NotificationsListArgs(
            limit=25,
            before=50_000,
            agentId="a_translator",
            source="lens.action-board",
            kind="notification",
            needsAttention=True,
        )
    )
    assert transport.calls == [
        (
            "GET",
            "/api/v1/notifications/feed",
            {
                "limit": 25,
                "before": 50_000,
                "agentId": "a_translator",
                "source": "lens.action-board",
                "kind": "notification",
                "needsAttention": "true",
            },
        )
    ]
    assert got == {"available": True, **FEED}

    for status in (403, 404, 405, 501):
        assert await _commands(_Transport(status=status)).notifications_list() == {"available": False}

    bad = {**FEED, "counts": {"unread": -1, "needsAttention": 0, "byKind": {"notification": 0, "delivery_failure": 0}}}
    assert await _commands(_Transport(bad)).notifications_list() == {"available": False}

    with pytest.raises(NexusUpstreamError):
        await _commands(_Transport(status=500)).notifications_list()


@pytest.mark.asyncio
async def test_notifications_mark_read_posts_ids_and_validates_strictly():
    transport = _Transport({"ok": True, "readAt": 99_000, "markedIds": ["n_1", "df:m_1:a_translator"]})
    got = await _commands(transport).notifications_mark_read(
        NotificationsMarkReadArgs(ids=[" n_1 ", "df:m_1:a_translator", "n_1"])
    )
    assert transport.calls == [
        ("POST", "/api/v1/notifications/read", {"ids": ["n_1", "df:m_1:a_translator"]})
    ]
    assert got == {
        "available": True,
        "ok": True,
        "readAt": 99_000,
        "markedIds": ["n_1", "df:m_1:a_translator"],
    }

    for status in (403, 404, 405, 501):
        assert await _commands(_Transport(status=status)).notifications_mark_read(
            NotificationsMarkReadArgs(ids=["n_1"])
        ) == {"available": False}

    with pytest.raises(ValidationError):
        NotificationsMarkReadArgs(ids=[])
    with pytest.raises(ValidationError):
        NotificationsMarkReadArgs(ids=["   "])
    with pytest.raises(ValidationError):
        NotificationsMarkReadArgs(ids=["n_1"], extra="bad")  # type: ignore[call-arg]
