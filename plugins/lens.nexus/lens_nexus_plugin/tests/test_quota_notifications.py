"""Quota alerts use the captured, authenticated Gateway notification route."""

import json

import httpx
import pytest

from lens_nexus_plugin import backend as module
from lens_nexus_plugin.tests.test_backend_routes import _backend, _mock_async_client, _run


def args(provider="claude"):
    return module.NexusQuotaNotificationArgs(
        provider=provider, message="Weekly allowance is low", event_id="crossing-01",
    )


def row(agent_id, harness="claude", *, presence="online", kind="agent"):
    return {"agentId": agent_id, "name": "member", "sessionId": "s_member",
            "agent": harness, "kind": kind, "presence": presence}


@pytest.mark.parametrize(("provider", "harness"), [
    ("claude", "claude"), ("codex", "codex"), ("agy", "agy"),
    ("opencode-go", "opencode"), ("glm", "opencode"),
])
def test_active_matching_harnesses_only_and_stable_per_recipient_retry(monkeypatch, provider, harness):
    backend = _backend(monkeypatch)
    calls = []
    fail = True

    def gateway(req):
        nonlocal fail
        if req.url.path == "/api/v1/members":
            assert req.headers["authorization"] == "Bearer tok_routes"
            return httpx.Response(200, json={"members": [
                row("a_one", harness), row("a_one", harness), row("a_two", harness, presence="busy", kind="local.agent"),
                row("a_sleep", harness, presence="offline"), row("a_human", harness, kind="human"),
                row("a_other", "unknown"), row(None, harness),
            ]})
        assert req.url.path == "/api/v1/notifications" and req.method == "POST"
        assert req.headers["x-nexus-program-token"] == "nx_sys_test_lens"
        assert "authorization" not in req.headers
        body = json.loads(req.content)
        calls.append(body)
        if fail and body["target"]["agentId"] == "a_two":
            fail = False
            return httpx.Response(503)
        return httpx.Response(201, json={"messageId": "m_received"})

    _mock_async_client(monkeypatch, gateway)
    assert not _run(backend.notify_quota(args(provider), object())).delivered
    assert _run(backend.notify_quota(args(provider), object())).delivered
    assert [body["target"] for body in calls[:2]] == [
        {"kind": "agent", "agentId": "a_one"}, {"kind": "agent", "agentId": "a_two"},
    ]
    assert calls[:2] == calls[2:]
    assert len({c["idempotencyKey"] for c in calls}) == 2
    assert all(c["source"] == "lens.usage" and c["body"] == args().message for c in calls)


def test_no_targets_or_unacknowledged_notification_remains_pending(monkeypatch):
    backend = _backend(monkeypatch)
    roster = []
    posted = []

    def gateway(req):
        if req.method == "GET":
            return httpx.Response(200, json={"members": roster})
        posted.append(req)
        return httpx.Response(201, json={})

    _mock_async_client(monkeypatch, gateway)
    assert not _run(backend.notify_quota(args(), object())).delivered
    assert posted == []
    roster.append(row("a_active"))
    assert not _run(backend.notify_quota(args(), object())).delivered
    assert len(posted) == 1


def test_gateway_changed_during_roster_read_sends_nothing(monkeypatch):
    backend = _backend(monkeypatch)
    current = {"url": "http://localhost:19999"}
    async def resolve():
        return current["url"], "test"

    calls = []
    def gateway(req):
        calls.append(req.method)
        current["url"] = "http://localhost:19998"
        return httpx.Response(200, json={"members": [row("a_member")]})

    monkeypatch.setattr(backend, "_resolve_gateway", resolve)
    _mock_async_client(monkeypatch, gateway)
    assert not _run(backend.notify_quota(args(), object())).delivered
    assert calls == ["GET"]
