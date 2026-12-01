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
        return httpx.Response(200, json={"target":"Bob", "sessionId":"s_bob", "seq":5, "revision":5,
            "commands":[{"commandId":"cmd_original", "clientMessageId":"same", "sessionId":"s_bob", "state":"started", "mode":"queue", "seq":5, "revision":2, "correlationOwned":True}]})
    nexus = Nexus(gateway="http://127.0.0.1:4551", bearer="token", client_transport=httpx.MockTransport(handler))
    original = nexus.sessions.bind(agent_id="a_bob", session_id="s_bob")
    original.stream.enqueue_input("original", client_message_id="same")
    await nexus.sessions.queue_snapshot(name="Bob", agent_id="a_bob", session_id="s_bob", gateway="http://127.0.0.1:4551", client_message_id="same")
    assert len(requests) == 1 and requests[0].method == "GET"
    assert dict(requests[0].url.params) == {"name":"Bob", "agentId":"a_bob", "expectedSessionId":"s_bob", "clientMessageId":"same"}
    assert original.stream.prompt_outcome("same").receipt.state == "started"
    original.stream.requeue_pending()
    assert original.stream.outbound_size == 0


@pytest.mark.asyncio
async def test_exact_http_terminal_reconciles_only_existing_bound_streams():
    payload = {"target":"Bob","sessionId":"s_bob","seq":2,"revision":2,"commands":[{"commandId":"cmd","clientMessageId":"same","sessionId":"s_bob","state":"failed","seq":2,"revision":2,"errorCode":-32011,"correlationOwned":True}]}
    nexus = Nexus(gateway="http://127.0.0.1:4551", bearer="token", client_transport=httpx.MockTransport(lambda request: httpx.Response(200,json=payload)))
    original = nexus.sessions.bind(agent_id="a_bob",session_id="s_bob")
    other = nexus.sessions.bind(agent_id="a_other",session_id="s_bob")
    original.stream.enqueue_input("original",client_message_id="same")
    other.stream.enqueue_input("other",client_message_id="same")
    await nexus.sessions.queue_snapshot(name="Bob",agent_id="a_bob",session_id="s_bob",gateway="http://127.0.0.1:4551")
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
                "name": "Earl",
                "sessionId": "s_earl",
                "principalId": "h_earl",
                "kind": "local.human",
            },
            "/api/v1/members": {
                "members": [
                    {
                        "agentId": "a_bob",
                        "kind": "local.agent",
                        "name": "Bob",
                        "sessionId": "s_bob",
                        "presence": "online",
                    }
                ]
            },
            "/api/v1/agents": {
                "agents": [
                    {"agentId": "a_bob", "name": "Bob", "disabled": False}
                ]
            },
            "/api/v1/agents/a_bob": {
                "agent": {"agentId": "a_bob", "name": "Bob", "disabled": False},
                "runtimes": [
                    {
                        "runtimeId": "r_bob",
                        "agentId": "a_bob",
                        "presence": "online",
                        "harness": "codex",
                    }
                ],
            },
            "/api/v1/runtimes": {
                "runtimes": [
                    {
                        "runtimeId": "r_bob",
                        "agentId": "a_bob",
                        "presence": "online",
                        "harness": "codex",
                    }
                ]
            },
            "/api/v1/threads": {
                "threads": [{"name": "core", "members": ["a_bob"], "lastAt": 9}]
            },
            "/api/v1/threads/core/history": {
                "entries": [
                    {"messageId": "m_1", "from": "Bob", "when": 10, "body": "hi"}
                ]
            },
            "/api/v1/dms/Bob/history": {
                "entries": [
                    {"messageId": "m_2", "from": "Bob", "when": 11, "body": "dm"}
                ]
            },
            "/api/v1/messages/m_1": {
                "id": "m_1",
                "from": "Bob",
                "scope": "thread",
                "thread": "core",
                "body": "hi",
                "createdAt": 10,
            },
            "/api/v1/search": {"hits": [{"kind": "message", "id": "m_1"}]},
            "/api/conversation/prompt": {
                "target": "Bob",
                "sessionId": "s_bob",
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
    agent = await nexus.agents.show("a_bob")
    runtimes = await nexus.agents.runtimes("a_bob")
    threads = await nexus.threads.list()
    history = await nexus.threads.history("core", limit=20)
    dm_history = await nexus.messages.dm_history("Bob", me="a_alice", limit=20)
    message = await nexus.messages.read("m_1")
    search = await nexus.messages.search("hi", limit=3)
    await nexus.messages.post("core", "hello")
    await nexus.messages.dm("Bob", "hello")
    snapshot = await nexus.sessions.queue_snapshot(
        name="Bob", agent_id="a_bob"
    )

    assert identity.principal_id == "h_earl"
    assert members.members[0].agent_id == "a_bob"
    assert agents[0].name == "Bob"
    assert agent.runtimes[0].runtime_id == "r_bob"
    assert runtimes.runtimes[0].harness == "codex"
    assert threads.threads[0].name == "core"
    assert history.entries[0].message_id == "m_1"
    assert dm_history.entries[0].message_id == "m_2"
    assert message.body == "hi"
    assert search.hits == [{"kind": "message", "id": "m_1"}]
    assert snapshot.session_id == "s_bob"
    assert ("GET", "/api/v1/dms/Bob/history", {"me": "a_alice", "limit": "20"}) in requests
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
        "a_bob", "hello", name="Bob", idempotency_key="lens-comment:s1"
    )

    assert sent.message_id == "m_42"
    assert seen == [(
        "POST",
        "/api/v1/messages",
        {
            "to": {"verb": "dm", "agentId": "a_bob", "name": "Bob"},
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
        await nexus.messages.dm_agent("a_bob", "hello")


def test_session_binding_is_exact_and_never_name_only() -> None:
    nexus = Nexus(gateway="http://127.0.0.1:4551", bearer="token")

    session = nexus.sessions.bind(
        name="Bob", agent_id="a_bob", session_id="s_bob"
    )

    assert session.target.gateway == "http://127.0.0.1:4551"
    assert session.target.name == "Bob"
    assert session.target.agent_id == "a_bob"
    assert session.target.session_id == "s_bob"

    with pytest.raises(ValueError, match="stable agent_id"):
        nexus.sessions.bind(name="Bob", agent_id="", session_id="s_bob")


@pytest.mark.asyncio
@pytest.mark.parametrize("action,success", [("kill", "removed"), ("evict", "evicted"), ("delete", "deleted")])
async def test_agent_lifecycle_requires_an_action_specific_success(action, success):
    results = [
        (200, {"name": "Bob", "status": success}),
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
    assert (await lifecycle("a_bob")).ok
    for kind, message in (
        ("user", "That agent no longer exists"),
        ("user", "That agent no longer exists"),
        ("upstream", "scope required"),
        ("upstream", "daemon unavailable"),
        ("upstream", "invalid agent lifecycle result"),
    ):
        with pytest.raises(NexusError, match=message) as failure:
            await lifecycle("a_bob")
        assert failure.value.kind == kind
    assert [(r.method, r.url.path, dict(r.url.params)) for r in requests] == [
        ("DELETE", "/api/v1/agents/a_bob", {action: "1"})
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
        ([{"agentId": "a_bob", "name": "Bob", "sessionId": "s_bob", "presence": "online"}], 1),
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
    offline = {"name": "Bob", "agentId": "a_bob", "sessionId": "s_bob", "kind": "agent", "presence": "offline"}

    def handler(request):
        seen.append(request)
        rows = [offline] if request.url.params.get("includeOffline") == "true" else []
        return httpx.Response(200, json={"members": rows} if wrapped else rows)

    nexus = Nexus(gateway="http://127.0.0.1:4551", bearer="token",
                  client_transport=httpx.MockTransport(handler))
    page = await nexus.members.list()
    assert [(row.agent_id, row.session_id, row.presence) for row in page.members] == [("a_bob", "s_bob", "offline")]
    assert len(seen) == 1
    assert dict(seen[0].url.params) == {"includeOffline": "true"}
