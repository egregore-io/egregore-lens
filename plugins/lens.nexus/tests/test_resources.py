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
                "name": "Owner",
                "sessionId": "s_owner",
                "principalId": "h_owner",
                "kind": "local.human",
            },
            "/api/v1/members": {
                "members": [
                    {
                        "agentId": "a_bravo",
                        "kind": "local.agent",
                        "name": "Bravo",
                        "sessionId": "s_bravo",
                        "presence": "online",
                    }
                ]
            },
            "/api/v1/agents": {
                "agents": [
                    {"agentId": "a_bravo", "name": "Bravo", "disabled": False}
                ]
            },
            "/api/v1/agents/a_bravo": {
                "agent": {"agentId": "a_bravo", "name": "Bravo", "disabled": False},
                "runtimes": [
                    {
                        "runtimeId": "r_bravo",
                        "agentId": "a_bravo",
                        "presence": "online",
                        "harness": "codex",
                    }
                ],
            },
            "/api/v1/runtimes": {
                "runtimes": [
                    {
                        "runtimeId": "r_bravo",
                        "agentId": "a_bravo",
                        "presence": "online",
                        "harness": "codex",
                    }
                ]
            },
            "/api/v1/threads": {
                "threads": [{"name": "core", "members": ["a_bravo"], "lastAt": 9}]
            },
            "/api/v1/threads/core/history": {
                "entries": [
                    {"messageId": "m_1", "from": "Bravo", "when": 10, "body": "hi"}
                ]
            },
            "/api/v1/dms/Bravo/history": {
                "entries": [
                    {"messageId": "m_2", "from": "Bravo", "when": 11, "body": "dm"}
                ]
            },
            "/api/v1/messages/m_1": {
                "id": "m_1",
                "from": "Bravo",
                "scope": "thread",
                "thread": "core",
                "body": "hi",
                "createdAt": 10,
            },
            "/api/v1/search": {"hits": [{"kind": "message", "id": "m_1"}]},
            "/api/conversation/prompt": {
                "target": "Bravo",
                "sessionId": "s_bravo",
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
    agent = await nexus.agents.show("a_bravo")
    runtimes = await nexus.agents.runtimes("a_bravo")
    threads = await nexus.threads.list()
    history = await nexus.threads.history("core", limit=20)
    dm_history = await nexus.messages.dm_history("Bravo", me="a_alice", limit=20)
    message = await nexus.messages.read("m_1")
    search = await nexus.messages.search("hi", limit=3)
    await nexus.messages.post("core", "hello")
    await nexus.messages.dm("Bravo", "hello")
    snapshot = await nexus.sessions.queue_snapshot(
        name="Bravo", agent_id="a_bravo"
    )

    assert identity.principal_id == "h_owner"
    assert members.members[0].agent_id == "a_bravo"
    assert agents[0].name == "Bravo"
    assert agent.runtimes[0].runtime_id == "r_bravo"
    assert runtimes.runtimes[0].harness == "codex"
    assert threads.threads[0].name == "core"
    assert history.entries[0].message_id == "m_1"
    assert dm_history.entries[0].message_id == "m_2"
    assert message.body == "hi"
    assert search.hits == [{"kind": "message", "id": "m_1"}]
    assert snapshot.session_id == "s_bravo"
    assert ("GET", "/api/v1/dms/Bravo/history", {"me": "a_alice", "limit": "20"}) in requests
    assert [path for method, path, _params in requests if method == "POST"] == [
        "/api/v1/messages",
        "/api/v1/messages",
    ]


def test_session_binding_is_exact_and_never_name_only() -> None:
    nexus = Nexus(gateway="http://127.0.0.1:4551", bearer="token")

    session = nexus.sessions.bind(
        name="Bravo", agent_id="a_bravo", session_id="s_bravo"
    )

    assert session.target.gateway == "http://127.0.0.1:4551"
    assert session.target.name == "Bravo"
    assert session.target.agent_id == "a_bravo"
    assert session.target.session_id == "s_bravo"

    with pytest.raises(ValueError, match="stable agent_id"):
        nexus.sessions.bind(name="Bravo", agent_id="", session_id="s_bravo")
