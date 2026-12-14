"""T-529 tests: BoundSession.fork_session and BoundSession.rewind_session."""

from __future__ import annotations

import asyncio
import json

import httpx
import pytest

from lens_nexus import Nexus
from lens_nexus.errors import NexusProtocolError


def _run(coro):
    return asyncio.run(coro)


def test_bound_session_fork_and_rewind_call_acp_endpoint():
    seen: list[tuple[str, dict]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content.decode("utf-8"))
        seen.append((str(request.url), body))
        method = body["method"]
        return httpx.Response(
            200,
            json={
                "jsonrpc": "2.0",
                "id": body["id"],
                "result": {
                    "sessionId": "s_forked" if method == "session/fork" else "s_rewound",
                    "agentId": "a_forked",
                    "agentName": "claude-fork-1",
                    "parentSessionId": "s_orig",
                    "forkKind": "fork" if method == "session/fork" else "rewind",
                    "harness": "claude",
                    "originalPreserved": True,
                    "inPlace": False,
                },
            },
        )

    async def exercise():
        client = Nexus(
            gateway="http://127.0.0.1:4199",
            bearer="fixture",
            client_transport=httpx.MockTransport(handler),
        )
        bound = client.sessions.bind(agent_id="a_orig", session_id="s_orig", name="claude")
        fork_res = await bound.fork_session(
            message_id="m_1",
            message_ordinal=1,
            native_message_id="uuid-claude-a1",
            native_turn_id="turn_1",
            mode="at",
        )
        rewind_res = await bound.rewind_session(
            message_id="m_1",
            message_ordinal=1,
            native_message_id="uuid-claude-a1",
            native_turn_id="turn_1",
            target_prompt_text="first prompt",
            steps_from_newest=1,
            context_only=True,
            reason="undo",
        )
        return fork_res, rewind_res

    fork_res, rewind_res = _run(exercise())
    assert fork_res["sessionId"] == "s_forked"
    assert fork_res["originalPreserved"] is True
    assert rewind_res["sessionId"] == "s_rewound"
    assert rewind_res["forkKind"] == "rewind"

    assert seen[0][0].endswith("/api/v1/sessions/s_orig/acp?agentId=a_orig")
    assert seen[0][1]["method"] == "session/fork"
    assert seen[0][1]["params"]["sessionId"] == "s_orig"
    assert seen[0][1]["params"]["messageId"] == "m_1"
    assert seen[0][1]["params"]["nativeMessageId"] == "uuid-claude-a1"
    assert seen[0][1]["params"]["nativeTurnId"] == "turn_1"

    assert seen[1][1]["method"] == "_nexus/session/rewind"
    assert seen[1][1]["params"]["contextOnly"] is True
    assert seen[1][1]["params"]["nativeMessageId"] == "uuid-claude-a1"
    assert seen[1][1]["params"]["nativeTurnId"] == "turn_1"
    assert seen[1][1]["params"]["targetPromptText"] == "first prompt"
    assert seen[1][1]["params"]["stepsFromNewest"] == 1


def test_bound_session_fork_raises_protocol_error_on_acp_rejection():
    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content.decode("utf-8"))
        return httpx.Response(
            200,
            json={
                "jsonrpc": "2.0",
                "id": body["id"],
                "error": {"code": -32601, "message": "Antigravity can't branch from a message yet"},
            },
        )

    async def exercise():
        client = Nexus(
            gateway="http://127.0.0.1:4199",
            bearer="fixture",
            client_transport=httpx.MockTransport(handler),
        )
        bound = client.sessions.bind(agent_id="a_agy", session_id="s_agy", name="agy")
        await bound.fork_session(message_id="m_1", message_ordinal=0)

    with pytest.raises(NexusProtocolError, match="Antigravity"):
        _run(exercise())
