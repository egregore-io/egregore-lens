from __future__ import annotations

import httpx
import pytest

from lens_nexus import Nexus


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
