from __future__ import annotations

import httpx
import pytest

from lens_nexus import Nexus
from lens_nexus.errors import NexusError


@pytest.mark.asyncio
async def test_original_id_lookup_preserves_exact_binding_and_does_not_send():
    requests = []
    def handler(request):
        requests.append(request)
        return httpx.Response(200, json={"target":"Courier", "sessionId":"s_courier", "seq":5, "revision":5,
            "commands":[{"commandId":"cmd_original", "clientMessageId":"same", "sessionId":"s_courier", "state":"started", "mode":"queue", "seq":5, "revision":2, "correlationOwned":True}]})
    nexus = Nexus(gateway="http://127.0.0.1:4551", bearer="token", client_transport=httpx.MockTransport(handler))
    original = nexus.sessions.bind(agent_id="a_courier", session_id="s_courier")
    original.stream.enqueue_input("original", client_message_id="same")
    await nexus.sessions.queue_snapshot(name="Courier", agent_id="a_courier", session_id="s_courier", gateway="http://127.0.0.1:4551", client_message_id="same")
    assert len(requests) == 1 and requests[0].method == "GET"
    assert dict(requests[0].url.params) == {"name":"Courier", "agentId":"a_courier", "expectedSessionId":"s_courier", "clientMessageId":"same"}
    assert original.stream.prompt_outcome("same").receipt.state == "started"
    original.stream.requeue_pending()
    assert original.stream.outbound_size == 0


@pytest.mark.asyncio
async def test_exact_http_terminal_reconciles_only_existing_bound_streams():
    payload = {"target":"Courier","sessionId":"s_courier","seq":2,"revision":2,"commands":[{"commandId":"cmd","clientMessageId":"same","sessionId":"s_courier","state":"failed","seq":2,"revision":2,"errorCode":-32011,"correlationOwned":True}]}
    nexus = Nexus(gateway="http://127.0.0.1:4551", bearer="token", client_transport=httpx.MockTransport(lambda request: httpx.Response(200,json=payload)))
    original = nexus.sessions.bind(agent_id="a_courier",session_id="s_courier")
    other = nexus.sessions.bind(agent_id="a_other",session_id="s_courier")
    original.stream.enqueue_input("original",client_message_id="same")
    other.stream.enqueue_input("other",client_message_id="same")
    await nexus.sessions.queue_snapshot(name="Courier",agent_id="a_courier",session_id="s_courier",gateway="http://127.0.0.1:4551")
    assert original.stream.pending_ids == ()
    assert other.stream.pending_ids == ("same",)
    assert original.stream.queue_snapshot() is None, "HTTP recovery is not WS hydration"


@pytest.mark.asyncio
async def test_nexus_exposes_typed_resource_clients_over_one_gateway() -> None:
    requests: list[tuple[str, str, dict[str, str]]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        requests.append((request.method, request.url.path, dict(request.url.params)))
        path = request.url.path
        payloads = {
            "/api/v1/whoami": {
                "name": "Overseer",
                "sessionId": "s_overseer",
                "principalId": "h_overseer",
                "kind": "local.human",
            },
            "/api/v1/members": {
                "members": [
                    {
                        "agentId": "a_courier",
                        "kind": "local.agent",
                        "name": "Courier",
                        "sessionId": "s_courier",
                        "presence": "online",
                    }
                ]
            },
            "/api/v1/agents": {
                "agents": [
                    {"agentId": "a_courier", "name": "Courier", "disabled": False}
                ]
            },
            "/api/v1/agents/a_courier": {
                "agent": {"agentId": "a_courier", "name": "Courier", "disabled": False},
                "runtimes": [
                    {
                        "runtimeId": "r_courier",
                        "agentId": "a_courier",
                        "presence": "online",
                        "harness": "codex",
                    }
                ],
            },
            "/api/v1/runtimes": {
                "runtimes": [
                    {
                        "runtimeId": "r_courier",
                        "agentId": "a_courier",
                        "presence": "online",
                        "harness": "codex",
                    }
                ]
            },
            "/api/v1/threads": {
                "threads": [{"name": "core", "members": ["a_courier"], "lastAt": 9}]
            },
            "/api/v1/threads/core/history": {
                "entries": [
                    {"messageId": "m_1", "from": "Courier", "when": 10, "body": "hi"}
                ]
            },
            "/api/v1/dms/Courier/history": {
                "entries": [
                    {"messageId": "m_2", "from": "Courier", "when": 11, "body": "dm"}
                ]
            },
            "/api/v1/messages/m_1": {
                "id": "m_1",
                "from": "Courier",
                "scope": "thread",
                "thread": "core",
                "body": "hi",
                "createdAt": 10,
            },
            "/api/v1/search": {"hits": [{"kind": "message", "id": "m_1"}]},
            "/api/conversation/prompt": {
                "target": "Courier",
                "sessionId": "s_courier",
                "turnActive": False,
                "steerCapability": "native_steer",
                "commands": [],
            },
        }
        if request.method == "GET":
            return httpx.Response(200, json=payloads[path], request=request)
        return httpx.Response(200, json={"ok": True}, request=request)

    nexus = Nexus(
        gateway="http://127.0.0.1:4551",
        bearer="token",
        client_transport=httpx.MockTransport(handler),
    )

    identity = await nexus.identity.whoami()
    members = await nexus.members.list()
    agents = await nexus.agents.list()
    agent = await nexus.agents.show("a_courier")
    runtimes = await nexus.agents.runtimes("a_courier")
    threads = await nexus.threads.list()
    history = await nexus.threads.history("core", limit=20)
    dm_history = await nexus.messages.dm_history("Courier", me="a_approver", limit=20)
    message = await nexus.messages.read("m_1")
    search = await nexus.messages.search("hi", limit=3)
    await nexus.messages.post("core", "hello")
    await nexus.messages.dm("Courier", "hello")
    snapshot = await nexus.sessions.queue_snapshot(
        name="Courier", agent_id="a_courier"
    )

    assert identity.principal_id == "h_overseer"
    assert members.members[0].agent_id == "a_courier"
    assert agents[0].name == "Courier"
    assert agent.runtimes[0].runtime_id == "r_courier"
    assert runtimes.runtimes[0].harness == "codex"
    assert threads.threads[0].name == "core"
    assert history.entries[0].message_id == "m_1"
    assert dm_history.entries[0].message_id == "m_2"
    assert message.body == "hi"
    assert search.hits == [{"kind": "message", "id": "m_1"}]
    assert snapshot.session_id == "s_courier"
    assert ("GET", "/api/v1/dms/Courier/history", {"me": "a_approver", "limit": "20"}) in requests
    assert [path for method, path, _params in requests if method == "POST"] == [
        "/api/v1/messages",
        "/api/v1/messages",
    ]


@pytest.mark.asyncio
async def test_dm_agent_addresses_the_stable_agent_id_and_returns_the_message_id() -> None:
    import json

    seen: list[tuple[str, str, dict]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append((request.method, request.url.path, json.loads(request.content)))
        return httpx.Response(201, json={"messageId": "m_42", "fanout": 1}, request=request)

    nexus = Nexus(
        gateway="http://127.0.0.1:4551",
        bearer="token",
        client_transport=httpx.MockTransport(handler),
    )
    sent = await nexus.messages.dm_agent(
        "a_courier", "hello", name="Courier", idempotency_key="lens-comment:s1"
    )

    assert sent.message_id == "m_42"
    assert seen == [(
        "POST",
        "/api/v1/messages",
        {
            "to": {"verb": "dm", "agentId": "a_courier", "name": "Courier"},
            "body": "hello",
            "idempotencyKey": "lens-comment:s1",
        },
    )]


@pytest.mark.asyncio
async def test_dm_agent_without_a_message_id_is_a_protocol_error() -> None:
    from lens_nexus.errors import NexusProtocolError

    nexus = Nexus(
        gateway="http://127.0.0.1:4551",
        bearer="token",
        client_transport=httpx.MockTransport(
            lambda request: httpx.Response(201, json={"ok": True}, request=request)
        ),
    )
    with pytest.raises(NexusProtocolError):
        await nexus.messages.dm_agent("a_courier", "hello")


def test_session_binding_is_exact_and_never_name_only() -> None:
    nexus = Nexus(gateway="http://127.0.0.1:4551", bearer="token")

    session = nexus.sessions.bind(
        name="Courier", agent_id="a_courier", session_id="s_courier"
    )

    assert session.target.gateway == "http://127.0.0.1:4551"
    assert session.target.name == "Courier"
    assert session.target.agent_id == "a_courier"
    assert session.target.session_id == "s_courier"

    with pytest.raises(ValueError, match="stable agent_id"):
        nexus.sessions.bind(name="Courier", agent_id="", session_id="s_courier")


@pytest.mark.asyncio
@pytest.mark.parametrize("action,success", [("kill", "removed"), ("evict", "evicted"), ("delete", "deleted")])
async def test_agent_lifecycle_requires_an_action_specific_success(action, success):
    results = [
        (200, {"name": "Courier", "status": success}),
        (200, {"status": "not_found"}),
        (404, {"error": "agent absent"}),
        (403, {"error": "scope required"}),
        (503, {"error": "daemon unavailable"}),
        (200, {"status": False}),
    ]
    requests = []

    def handler(request):
        requests.append(request)
        status, payload = results.pop(0)
        return httpx.Response(status, json=payload)

    nexus = Nexus(
        gateway="http://127.0.0.1:4551",
        bearer="token",
        client_transport=httpx.MockTransport(handler),
    )
    lifecycle = getattr(nexus.agents, action)
    assert (await lifecycle("a_courier")).ok
    for kind, message in (
        ("user", "That agent no longer exists"),
        ("user", "That agent no longer exists"),
        ("upstream", "scope required"),
        ("upstream", "daemon unavailable"),
        ("upstream", "invalid agent lifecycle result"),
    ):
        with pytest.raises(NexusError, match=message) as failure:
            await lifecycle("a_courier")
        assert failure.value.kind == kind
    assert [(r.method, r.url.path, dict(r.url.params)) for r in requests] == [
        ("DELETE", "/api/v1/agents/a_courier", {action: "1"})
    ] * 6


@pytest.mark.asyncio
@pytest.mark.parametrize("payload", [{}, {"members": {}}, {"members": ""}, {"members": None}, "", None])
async def test_members_list_rejects_malformed_roster_payloads(payload):
    nexus = Nexus(
        gateway="http://127.0.0.1:4551",
        bearer="token",
        client_transport=httpx.MockTransport(lambda req: httpx.Response(200, json=payload, request=req)),
    )
    with pytest.raises(NexusError, match="invalid members roster"):
        await nexus.members.list()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "payload,expected",
    [
        ({"members": []}, 0),
        ([], 0),
        ([{"agentId": "a_courier", "name": "Courier", "sessionId": "s_courier", "presence": "online"}], 1),
    ],
)
async def test_members_list_preserves_empty_and_legacy_array_formats(payload, expected):
    nexus = Nexus(
        gateway="http://127.0.0.1:4551",
        bearer="token",
        client_transport=httpx.MockTransport(lambda req: httpx.Response(200, json=payload, request=req)),
    )
    page = await nexus.members.list()
    assert len(page.members) == expected


@pytest.mark.asyncio
@pytest.mark.parametrize("wrapped", [False, True])
async def test_members_includes_offline_exact_sessions_after_restart(wrapped):
    seen = []
    offline = {"name": "Courier", "agentId": "a_courier", "sessionId": "s_courier", "kind": "agent", "presence": "offline"}

    def handler(request):
        seen.append(request)
        rows = [offline] if request.url.params.get("includeOffline") == "true" else []
        return httpx.Response(200, json={"members": rows} if wrapped else rows)

    nexus = Nexus(gateway="http://127.0.0.1:4551", bearer="token",
                  client_transport=httpx.MockTransport(handler))
    page = await nexus.members.list()
    assert [(row.agent_id, row.session_id, row.presence) for row in page.members] == [("a_courier", "s_courier", "offline")]
    assert len(seen) == 1
    assert dict(seen[0].url.params) == {"includeOffline": "true"}


@pytest.mark.asyncio
async def test_dm_recency_one_request_both_directions() -> None:
    seen = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append((request.url.path, dict(request.url.params)))
        return httpx.Response(200, json={"peers": [
            {"name": "courier", "when": 1700, "fromMe": True},
            {"name": "courier", "when": 1300, "fromMe": False},
            {"name": "assessor", "when": 1100, "fromMe": False},
        ]}, request=request)

    nexus = Nexus(gateway="http://127.0.0.1:4551", bearer="token", client_transport=httpx.MockTransport(handler))
    assert await nexus.messages.dm_recency("overseer") == {"courier": 1700, "assessor": 1100}
    assert seen == [("/api/v1/dms/recency", {"me": "overseer"})]


@pytest.mark.asyncio
async def test_dm_recency_peers_preserves_message_and_direction_fields() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"peers": [
            {"name": "courier", "agentId": "a_courier", "when": 1700, "messageId": "m_2", "fromMe": False},
            {"name": "assessor", "agentId": None, "when": 1100, "messageId": "m_1", "fromMe": True},
        ]}, request=request)

    nexus = Nexus(gateway="http://127.0.0.1:4551", bearer="token", client_transport=httpx.MockTransport(handler))
    peers = await nexus.messages.dm_recency_peers("overseer")

    assert peers == [
        {"name": "courier", "agentId": "a_courier", "when": 1700, "messageId": "m_2", "fromMe": False},
        {"name": "assessor", "agentId": None, "when": 1100, "messageId": "m_1", "fromMe": True},
    ]
