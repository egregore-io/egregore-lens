"""`nexus.dm_agent`: DM one agent by its stable id, as the operator, through
the plugin's real send path (portable client -> `_IntegrationTransport` ->
`_post_json`), for a Lens comment delivery that needs a receipt (C40). Only
the HTTP client is faked. Every outcome is typed: `accepted` carries the
Gateway's message id; `refused` means nothing was sent; `unknown` means it may
have been sent (a retry with the same idempotency key is safe).
"""
from __future__ import annotations

import asyncio
import json
import time

import httpx
import pytest

from lens_nexus_plugin import backend as backend_module
from lens_nexus_plugin.bridge_models import NexusDmAgentArgs
from lens_nexus_plugin.tests.test_backend_routes import _backend, _mock_async_client, _run

GATEWAY = "http://localhost:19999"


def _args(**overrides) -> NexusDmAgentArgs:
    values = {
        "agentId": "a_translator",
        "name": "translator",
        "message": '{"type":"message-thread","source":"action-board","payload":{"id":"T-1/TH-1","type":"task","seq":0,"content":"Check this"}}',
        "idempotencyKey": "lens-comment:snap1",
        "expectedGatewayUrl": GATEWAY,
    }
    values.update(overrides)
    return NexusDmAgentArgs.model_validate(values)


def test_an_accepted_dm_returns_the_gateway_message_id(monkeypatch):
    backend = _backend(monkeypatch)
    seen = []

    def handler(request):
        seen.append({
            "method": request.method,
            "path": request.url.raw_path.decode(),
            "auth": request.headers.get("authorization"),
            "body": json.loads(request.content),
        })
        return httpx.Response(201, json={"messageId": "m_42", "fanout": 1})

    _mock_async_client(monkeypatch, handler)
    result = _run(backend.dm_agent(_args(), object()))

    assert result.model_dump() == {"status": "accepted", "messageId": "m_42", "reason": ""}
    assert seen == [{
        "method": "POST",
        "path": "/api/v1/messages",
        "auth": "Bearer tok_routes",
        "body": {
            "to": {"verb": "dm", "agentId": "a_translator", "name": "translator"},
            "body": _args().message,
            "idempotencyKey": "lens-comment:snap1",
        },
    }]


def test_an_action_board_relay_is_marked_in_metadata_and_its_body_is_unchanged(monkeypatch):
    """the comment still goes as the operator's DM; metadata marks it as the
    Action Board relaying it. Agents receive exactly the envelope Lens built."""
    backend = _backend(monkeypatch)
    seen = []

    def handler(request):
        seen.append(json.loads(request.content))
        return httpx.Response(201, json={"messageId": "m_43", "fanout": 1})

    _mock_async_client(monkeypatch, handler)
    relay = {"source": "action-board", "thread": "T-1/TH-1", "author": "Director One"}
    voice = {"before": "b", "selection": "", "after": "", "cue": "sorry"}
    _run(backend.dm_agent(_args(metadata={"relay": relay}), object()))
    _run(backend.dm_agent(_args(metadata={"origin": "voice", "voiceContext": voice, "relay": relay}), object()))

    assert [row["body"] for row in seen] == [_args().message, _args().message]
    assert seen[0]["metadata"] == {"relay": relay}
    assert seen[1]["metadata"] == {"relay": relay, "origin": "voice", "voiceContext": voice}


@pytest.mark.parametrize(
    "metadata",
    [
        {"relay": {"source": "ci", "thread": "T-1/TH-1", "author": "Director"}},
        {"relay": {"source": "action-board", "thread": "TH-1", "author": "Director"}},
        {"relay": {"source": "action-board", "thread": "T-1/TH-1", "author": ""}},
        {"relay": {"source": "action-board", "thread": "T-1/TH-1", "author": "Director", "kind": "human"}},
        {"origin": "voice", "relay": {"source": "action-board", "thread": "T-1/TH-1", "author": "Director"}},
    ],
)
def test_a_malformed_relay_mark_is_rejected(metadata):
    with pytest.raises(ValueError):
        _args(metadata=metadata)


def test_a_dm_for_another_gateway_is_refused_before_anything_is_sent(monkeypatch):
    backend = _backend(monkeypatch)
    calls = []
    _mock_async_client(monkeypatch, lambda request: calls.append(request) or httpx.Response(201))

    result = _run(backend.dm_agent(_args(expectedGatewayUrl="http://localhost:4100"), object()))

    assert result.status == "refused"
    assert "another Gateway" in result.reason and "nothing was sent" in result.reason
    assert result.message_id is None
    assert calls == []


@pytest.mark.parametrize(
    ("respond", "status", "words"),
    [
        (lambda request: httpx.Response(404, json={"error": "unknown agent a_translator"}), "refused", "unknown agent"),
        (lambda request: httpx.Response(403, text="forbidden"), "refused", "403"),
        (lambda request: httpx.Response(503, text="daemon busy"), "unknown", "may have been sent"),
        (lambda request: httpx.Response(201, json={"ok": True}), "unknown", "no message id"),
    ],
)
def test_gateway_answers_map_to_typed_outcomes(monkeypatch, respond, status, words):
    backend = _backend(monkeypatch)
    _mock_async_client(monkeypatch, respond)

    result = _run(backend.dm_agent(_args(), object()))

    assert result.status == status
    assert words in result.reason
    assert result.message_id is None


def test_an_unreachable_gateway_is_refused_and_a_lost_answer_is_unknown(monkeypatch):
    backend = _backend(monkeypatch)
    mode = {"fail": "connect"}

    def handler(request):
        if mode["fail"] == "connect":
            raise httpx.ConnectError("connection refused", request=request)
        raise httpx.ReadTimeout("timed out", request=request)

    _mock_async_client(monkeypatch, handler)
    unreachable = _run(backend.dm_agent(_args(), object()))
    assert unreachable.status == "refused"
    assert "not reachable" in unreachable.reason and "nothing was sent" in unreachable.reason

    mode["fail"] = "lost"
    lost = _run(backend.dm_agent(_args(), object()))
    assert lost.status == "unknown"
    assert "may have been sent" in lost.reason


def test_dm_agent_arguments_are_bounded_and_need_the_captured_gateway():
    from pydantic import ValidationError

    with pytest.raises(ValidationError):
        NexusDmAgentArgs.model_validate({"agentId": "a", "message": "x", "idempotencyKey": "k"})
    with pytest.raises(ValidationError):
        _args(message="")
    with pytest.raises(ValidationError):
        _args(message="x" * 20_001)
    with pytest.raises(ValidationError):
        _args(idempotencyKey="has space")
    with pytest.raises(ValidationError):
        _args(agentId="")


def test_dm_agent_is_registered_as_a_plugin_command():
    registered = []

    class _Host:
        storage = None
        storage_dir = None

        def command(self, fn):
            registered.append(fn.__name__)

    host = _Host()
    try:
        backend_module.register(host)
    except Exception:  # noqa: BLE001 - only the registration list matters here
        pass
    assert "dm_agent" in registered


@pytest.mark.asyncio
async def test_fleet_message_notification_does_not_fetch_or_file_comment_replies(monkeypatch):
    from types import SimpleNamespace
    from unittest.mock import AsyncMock, Mock

    backend = _backend(monkeypatch)
    receive = AsyncMock()
    monkeypatch.setattr(backend._host, "receive_project_message", receive, raising=False)
    listener = Mock()
    monkeypatch.setattr(backend_module, "TopicEventReader", listener)
    monkeypatch.setattr(backend, "_ensure_fleet_reader",
                        backend_module.NexusBackend._ensure_fleet_reader.__get__(backend))
    reads = []

    def gateway(request):
        reads.append(request.url.path)
        return httpx.Response(200, json={"members": []})

    _mock_async_client(monkeypatch, gateway)
    published = []
    monkeypatch.setattr(backend._host, "lanes", SimpleNamespace(
        publish=lambda lane, event_type, payload, **kw: published.append((lane, payload)),
        set_now=lambda *a, **kw: None), raising=False)
    app = SimpleNamespace(emit=Mock())
    await backend.members(backend_module.NexusEmptyArgs(), app)
    _, _, topics, emit = listener.call_args.args
    assert not any(topic.startswith("sys.dm.") for topic in topics)
    event = {"kind": "message", "messageId": "msg"}
    await emit(event)
    assert reads == ["/api/v1/members"]
    receive.assert_not_awaited()
    # B1: the notice goes to lens.nexus/messages (was app.emit(FLEET_EVENT)).
    assert published == [("lens.nexus/messages", {"kind": "message", "messageId": "msg", "gatewayUrl": "http://localhost:19999"})]


def test_gateway_move_after_resolving_the_link_never_dispatches_the_dm(monkeypatch, tmp_path):
    from lens_nexus_plugin.tests.test_backend_routes import _thread_fence_backend

    backend, state, requests = _thread_fence_backend(monkeypatch, tmp_path)
    args = _args(expectedGatewayUrl=state["gateway"])
    state["on_resolve"][2] = "gateway"
    assert _run(backend.dm_agent(args, object())).status == "refused"
    assert requests == []


@pytest.mark.asyncio
async def test_fleet_ticket_update_event_forwards_proved_sender_and_fails_closed(monkeypatch):
    from types import SimpleNamespace
    from unittest.mock import AsyncMock, Mock

    backend = _backend(monkeypatch)
    receive = AsyncMock(return_value=True)
    monkeypatch.setattr(backend._host, "receive_project_message", receive, raising=False)
    listener = Mock()
    monkeypatch.setattr(backend_module, "TopicEventReader", listener)
    monkeypatch.setattr(backend, "_ensure_fleet_reader",
                        backend_module.NexusBackend._ensure_fleet_reader.__get__(backend))
    _mock_async_client(monkeypatch, lambda request: httpx.Response(200, json={"members": []}))
    app = SimpleNamespace(emit=Mock())
    await backend.members(backend_module.NexusEmptyArgs(), app)
    _, _, topics, emit = listener.call_args.args

    # Subscribes automatically to the dedicated quiet channel topic (never sys.dm.*)
    assert "sys.message.thread.ticket-updates" in topics
    assert not any(topic.startswith("sys.dm.") for topic in topics)

    envelope = json.dumps({
        "type": "ticket-update",
        "source": "action-board",
        "v": 1,
        "ticket": "T-278",
        "kind": "sent_to_review",
        "body": "Round 2 sent to proctor",
        "author": "director",
    })
    # Inline event on ticket-updates -> ingested with proved sender + channel,
    # and suppressed from FLEET_EVENT (quiet: no UI unread/notification bump).
    event = {
        "kind": "message",
        "topic": "sys.message.thread.ticket-updates",
        "thread": "ticket-updates",
        "messageId": "m_901",
        "from": "moderator",
        "body": envelope,
    }
    await emit(event)
    receive.assert_awaited_once_with(
        "nexus",
        kind="nexus-agent",
        source=GATEWAY,
        sender_id="moderator",
        message_id="m_901",
        body=envelope,
        app_handle=app,
        channel="ticket-updates",
    )
    app.emit.assert_not_called()

    # Missing proved sender or listener error never crashes the fleet reader and stays quiet
    receive.reset_mock()
    await emit({
        "kind": "message",
        "topic": "sys.message.thread.ticket-updates",
        "thread": "ticket-updates",
        "messageId": "m_902",
        "body": envelope,
    })
    receive.assert_not_awaited()
    app.emit.assert_not_called()

    receive.side_effect = RuntimeError("db locked")
    await emit({
        "kind": "message",
        "topic": "sys.message.thread.ticket-updates",
        "thread": "ticket-updates",
        "messageId": "m_903",
        "from": "moderator",
        "body": envelope,
    })
    app.emit.assert_not_called()


@pytest.mark.asyncio
async def test_ticket_update_rejected_from_dm_and_other_channels_and_lightweight_push_syncs_quietly(monkeypatch):
    from types import SimpleNamespace
    from unittest.mock import AsyncMock, Mock

    backend = _backend(monkeypatch)
    receive = AsyncMock(return_value=True)
    monkeypatch.setattr(backend._host, "receive_project_message", receive, raising=False)
    listener = Mock()
    monkeypatch.setattr(backend_module, "TopicEventReader", listener)
    monkeypatch.setattr(backend, "_ensure_fleet_reader",
                        backend_module.NexusBackend._ensure_fleet_reader.__get__(backend))

    envelope = json.dumps({
        "type": "ticket-update",
        "source": "action-board",
        "v": 1,
        "ticket": "T-278",
        "kind": "note",
        "body": "Channel-only update",
    })
    history_calls: list[str] = []

    def gateway(request):
        path = request.url.path
        if path == "/api/v1/members":
            return httpx.Response(200, json={"members": []})
        if path == "/api/v1/threads/ticket-updates/history":
            history_calls.append(path)
            return httpx.Response(200, json={"entries": [
                {"messageId": "m_hist_1", "from": "moderator", "body": envelope, "when": 1_000},
            ]})
        if path == "/api/v1/threads/general/history":
            history_calls.append(path)
            return httpx.Response(200, json={"entries": [
                {"messageId": "m_gen_1", "from": "moderator", "body": envelope, "when": 1_000},
            ]})
        if path == "/api/v1/dms/moderator/history":
            history_calls.append(path)
            return httpx.Response(200, json={"entries": [
                {"messageId": "m_dm_1", "from": "moderator", "body": envelope, "when": 1_000},
            ]})
        return httpx.Response(404)

    _mock_async_client(monkeypatch, gateway)
    route_fleet = Mock(wraps=backend._route_fleet)
    monkeypatch.setattr(backend, "_route_fleet", route_fleet)
    app = SimpleNamespace(emit=Mock())
    await backend.members(backend_module.NexusEmptyArgs(), app)
    _, _, _, emit = listener.call_args.args

    # DMs, other channels, and untagged events must NEVER ingest ticket-updates
    for ignored_event in [
        {"kind": "message", "topic": "sys.dm.director", "dm": "moderator", "messageId": "m_d1", "from": "moderator", "body": envelope},
        {"kind": "message", "dm": "moderator", "messageId": "m_d2", "from": "moderator", "body": envelope},
        {"kind": "message", "topic": "sys.message.thread.general", "thread": "general", "messageId": "m_g1", "from": "moderator", "body": envelope},
        {"kind": "message", "topic": "sys.message.thread.ops", "thread": "ops", "messageId": "m_o1", "from": "moderator", "body": envelope},
        {"kind": "message", "topic": "sys.message.thread.ticket-updates-2", "thread": "ticket-updates-2", "messageId": "m_t2", "from": "moderator", "body": envelope},
        {"kind": "message", "messageId": "m_no_chan", "from": "moderator", "body": envelope},
    ]:
        await emit(ignored_event)
    receive.assert_not_awaited()
    assert route_fleet.call_count == 6

    # dm_history and other thread_history must NEVER ingest ticket-updates
    await backend.dm_history(backend_module.NexusDmHistoryArgs(name="moderator", me="director"), app)
    await backend.thread_history(backend_module.NexusThreadHistoryArgs(name="general"), app)
    receive.assert_not_awaited()

    # Lightweight push notification on sys.message.thread.ticket-updates (no inline body)
    # fetches ticket-updates history, ingests quietly, and does NOT route onto Nexus lanes.
    # dm_history/thread_history above subscribed new topics and replaced the reader token,
    # so dispatch through the current active TopicEventReader's emit callback.
    _, _, _, emit = listener.call_args.args
    route_fleet.reset_mock()
    app.emit.reset_mock()
    await emit({
        "kind": "message",
        "topic": "sys.message.thread.ticket-updates",
        "thread": "ticket-updates",
        "messageId": "m_hist_1",
    })
    assert "/api/v1/threads/ticket-updates/history" in history_calls
    receive.assert_awaited_once_with(
        "nexus",
        kind="nexus-agent",
        source=GATEWAY,
        sender_id="moderator",
        message_id="m_hist_1",
        body=envelope,
        app_handle=app,
        channel="ticket-updates",
    )
    route_fleet.assert_not_called()
    app.emit.assert_not_called()


@pytest.mark.parametrize("from_chat", [True, False])
def test_only_words_from_the_chat_are_noted_for_the_agents_open_questions(monkeypatch, from_chat):
    from lens.domains.projects import needs_you

    backend = _backend(monkeypatch)
    noted = []

    async def note(body, _app):
        noted.append(body)

    monkeypatch.setattr(needs_you, "needs_you_note_message_impl", note)
    _mock_async_client(monkeypatch, lambda _request: httpx.Response(201, json={"messageId": "m_44", "fanout": 1}))

    started = int(time.time() * 1000)

    async def send():
        sent = await backend.dm_agent(_args(message="The north one", fromChat=from_chat), object())
        # The send never waits for it.
        assert sent.status == "accepted" and noted == []
        # Connected elsewhere before it is noted: what counts is where this message went.
        monkeypatch.setattr(backend, "_configured_gateway", lambda: "http://localhost:29999")
        await asyncio.gather(*backend._question_notes)

    _run(send())
    (body,) = noted
    assert (body.agent_id, body.message, body.about_something_else) == ("a_translator", "The north one", not from_chat)
    assert body.gateway_url == GATEWAY and started <= body.sent_at_ms <= int(time.time() * 1000)
