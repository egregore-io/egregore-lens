"""exact-target operator agent lifecycle (Restart, Stop, Resume) tests."""
from __future__ import annotations

import asyncio
from collections import deque
import json
from types import SimpleNamespace

import httpx
import pytest

from lens.plugin import PluginCommandError
from lens_nexus import Nexus, NexusAuth
from lens_nexus.errors import NexusError, NexusProtocolError
from lens_nexus_plugin import backend as backend_module
from lens_nexus_plugin import local_operator_auth, recording_auth
from lens_nexus_plugin.bridge_models import (
    NexusAgentLifecycleStatusArgs,
    NexusAgentLifecycleSubmitArgs,
    NexusEmptyArgs,
)
from lens_nexus_plugin.tests.program_identity import ProgramIdentity, install_program_identity

GATEWAY = "http://localhost:19999"
REAL_CLIENT = httpx.AsyncClient
CONTROL_SCOPES = list(local_operator_auth.CONTROL_SCOPES)
LOGIN = {"name": "Overseer", "project": "egregore", "mode": "local-operator"}
WHOAMI_HUMAN_ADMIN = {
    "name": "Overseer",
    "project": "egregore",
    "sessionId": "local-operator",
    "kind": "human",
    "locality": "local",
    "tier": "admin",
}


def _control_token(now_ms: int = 1_000_000) -> dict:
    return {
        "tokenId": "ctrl-id",
        "familyId": "ctrl-fam",
        "accessToken": "ctrl-access",
        "refreshToken": "ctrl-refresh",
        "expiresAt": now_ms + 900_000,
        "refreshExpiresAt": now_ms + 3_600_000,
        "scopes": CONTROL_SCOPES,
    }


def _make_backend(monkeypatch, handler, storage_values: dict | None = None):
    monkeypatch.delenv("LENS_NEXUS_BEARER", raising=False)
    monkeypatch.delenv("LENS_NEXUS_GATEWAY_URL", raising=False)
    monkeypatch.setattr(recording_auth, "_MINT_ATTEMPTS", deque())
    monkeypatch.setattr(local_operator_auth, "_CONTROL_MINT_ATTEMPTS", deque())
    values = dict(storage_values or {})
    storage = SimpleNamespace(
        get=lambda key, default=None: values.get(key, default),
        set=lambda key, val: values.__setitem__(key, val),
    )
    backend = backend_module.NexusBackend(SimpleNamespace(storage=storage))
    backend._control_auth._now_ms = lambda: 1_000_000

    async def resolve():
        return GATEWAY, "storage"

    monkeypatch.setattr(backend, "_resolve_gateway", resolve)
    monkeypatch.setattr(
        httpx,
        "AsyncClient",
        lambda **kwargs: REAL_CLIENT(
            **{**kwargs, "transport": httpx.MockTransport(handler)}
        ),
    )
    return backend, values


# --- Portable lens_nexus client tests ----------------------------------------


def test_portable_submit_and_status_exact_wire_contract():
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        if request.method == "POST" and request.url.path == "/api/v1/agents/a_examiner/lifecycle":
            assert json.loads(request.content) == {
                "sessionId": "s_examiner",
                "action": "restart",
            }
            assert request.headers.get("Idempotency-Key") == "lens-lc-restart-key1"
            return httpx.Response(
                202,
                json={
                    "commandId": "cmd_1",
                    "status": "pending",
                    "createdAt": 1700000000000,
                    "revision": 1,
                    "seq": 42,
                    "sessionId": None,
                },
            )
        if request.method == "GET" and request.url.path == "/api/v1/agents/a_examiner/lifecycle/cmd_1":
            assert list(request.url.params.multi_items()) == [("sessionId", "s_examiner")]
            return httpx.Response(
                200,
                json={
                    "commandId": "cmd_1",
                    "agentId": "a_examiner",
                    "sessionId": "s_examiner",
                    "action": "restart",
                    "phase": "waiting_for_idle",
                    "reason": "busy",
                    "detail": "background work still running",
                    "revision": 2,
                },
            )
        return httpx.Response(404, json={"error": {"code": "not_found"}})

    client = Nexus(
        gateway=GATEWAY,
        auth=NexusAuth(bearer="op-tok", gateway=GATEWAY),
        client_transport=httpx.MockTransport(handler),
    )

    async def exercise():
        receipt = await client.agents.submit_lifecycle(
            "a_examiner", "s_examiner", "restart", idempotency_key="lens-lc-restart-key1"
        )
        assert receipt.command_id == "cmd_1"
        assert receipt.status == "pending"
        assert receipt.session_id is None

        status = await client.agents.lifecycle_status(
            "a_examiner", "cmd_1", "s_examiner", expected_action="restart"
        )
        assert status.phase == "waiting_for_idle"
        assert status.reason == "busy"
        assert status.revision == 2

    asyncio.run(exercise())
    assert len(seen) == 2


def test_portable_rejects_non_202_extra_result_fields_and_target_mismatches():
    def bad_status_handler(request: httpx.Request) -> httpx.Response:
        if request.method == "POST":
            return httpx.Response(
                200,
                json={
                    "commandId": "cmd_1",
                    "status": "pending",
                    "createdAt": 1,
                    "revision": 1,
                    "seq": 1,
                },
            )
        return httpx.Response(200, json={})

    client_200 = Nexus(
        gateway=GATEWAY,
        auth=NexusAuth(bearer="op-tok", gateway=GATEWAY),
        client_transport=httpx.MockTransport(bad_status_handler),
    )
    with pytest.raises(NexusError):
        asyncio.run(client_200.agents.submit_lifecycle("a_examiner", "s_examiner", "restart"))

    # Rejects fabricated nested result / memoryFreed field on GET status.
    def extra_field_handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            json={
                "commandId": "cmd_1",
                "agentId": "a_examiner",
                "sessionId": "s_examiner",
                "action": "restart",
                "phase": "resumed",
                "revision": 3,
                "result": {"memoryFreed": 12345},
            },
        )

    client_extra = Nexus(
        gateway=GATEWAY,
        auth=NexusAuth(bearer="op-tok", gateway=GATEWAY),
        client_transport=httpx.MockTransport(extra_field_handler),
    )
    with pytest.raises(NexusProtocolError):
        asyncio.run(
            client_extra.agents.lifecycle_status(
                "a_examiner", "cmd_1", "s_examiner", expected_action="restart"
            )
        )

    # Rejects target mismatch on GET status.
    def mismatch_handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            json={
                "commandId": "cmd_1",
                "agentId": "a_examiner",
                "sessionId": "s_OTHER",
                "action": "restart",
                "phase": "resumed",
                "revision": 3,
            },
        )

    client_mismatch = Nexus(
        gateway=GATEWAY,
        auth=NexusAuth(bearer="op-tok", gateway=GATEWAY),
        client_transport=httpx.MockTransport(mismatch_handler),
    )
    with pytest.raises(NexusProtocolError):
        asyncio.run(
            client_mismatch.agents.lifecycle_status(
                "a_examiner", "cmd_1", "s_examiner", expected_action="restart"
            )
        )

    # Rejects invalid Idempotency-Key (surrounding whitespace or control chars).
    with pytest.raises(NexusError):
        asyncio.run(
            client_extra.agents.submit_lifecycle(
                "a_examiner", "s_examiner", "stop", idempotency_key=" leading"
            )
        )
    with pytest.raises(NexusError):
        asyncio.run(
            client_extra.agents.submit_lifecycle(
                "a_examiner", "s_examiner", "stop", idempotency_key="bad\nkey"
            )
        )


# --- Plugin backend operator authority & dispatch fence tests ----------------


def test_restored_human_cookie_can_reprove_lifecycle_authority(monkeypatch, tmp_path):
    monkeypatch.setattr(backend_module, "_legacy_config_path", lambda: tmp_path / "absent.json")
    monkeypatch.setattr(
        backend_module,
        "_gateway_discovery",
        lambda: {"url": GATEWAY, "pid": backend_module.os.getpid()},
    )
    whoami_requests = []

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/api/v1/whoami":
            whoami_requests.append(request)
            return httpx.Response(200, json={**WHOAMI_HUMAN_ADMIN, "scopes": ["agent:lifecycle"]})
        if request.url.path == "/api/v1/capabilities":
            return httpx.Response(200, json={"version": 1})
        return httpx.Response(200, json={"ok": True})

    backend, _ = _make_backend(monkeypatch, handler, {
        "humanCookie": "persisted-human", "csrfToken": "persisted-csrf", "authGatewayUrl": GATEWAY,
    })
    status = asyncio.run(backend.status(NexusEmptyArgs(), None))
    assert status.connected and status.write_authenticated
    assert status.agent_lifecycle_authorized
    assert any("nexus_human=persisted-human" in request.headers.get("cookie", "") for request in whoami_requests)


@pytest.mark.parametrize(
    "whoami,expected_authorized",
    [
        # Exact canonical Gateway d0f0e67c projection, not a legacy partial fixture.
        pytest.param(
            {
                "name": "Overseer", "kind": "human", "locality": "local",
                "entityKind": "local.human", "tier": "admin",
                "sessionId": "", "presence": "online", "project": "default",
                "scopes": ["agent:read", "agent:lifecycle"],
            },
            True,
            id="review-canonical-local-human-admin",
        ),
        pytest.param(
            {
                "name": "Overseer", "kind": "human", "locality": "trusted",
                "entityKind": "trusted.human", "tier": "admin",
                "scopes": ["admin:*"],
            },
            True,
            id="canonical-trusted-human-admin",
        ),
        pytest.param(
            {
                "name": "Overseer", "kind": "human", "locality": "local",
                "entityKind": "external.human", "tier": "admin",
                "scopes": ["agent:lifecycle"],
            },
            False,
            id="conflicting-locality-and-entityKind",
        ),
        pytest.param(
            {
                "name": "Overseer", "kind": "human", "locality": "local",
                "entityKind": "local.agent", "tier": "admin",
                "scopes": ["agent:lifecycle"],
            },
            False,
            id="conflicting-human-with-agent-entityKind",
        ),
        # Human admin with explicit agent:lifecycle scope -> allowed.
        (
            {
                "name": "Overseer",
                "kind": "human",
                "tier": "admin",
                "scopes": ["agent:read", "agent:lifecycle"],
            },
            True,
        ),
        # Human admin with covering admin:* scope -> allowed.
        (
            {
                "name": "Overseer",
                "kind": "human",
                "tier": "admin",
                "scopes": ["admin:*"],
            },
            True,
        ),
        # Agent credential with admin tier + agent:lifecycle -> MUST NOT be treated as human!
        (
            {
                "name": "admin-bot",
                "kind": "agent",
                "tier": "admin",
                "scopes": ["agent:lifecycle", "admin:*"],
            },
            False,
        ),
        # Human non-admin -> rejected.
        (
            {
                "name": "viewer",
                "kind": "human",
                "tier": "member",
                "scopes": ["agent:lifecycle"],
            },
            False,
        ),
        # Human admin without agent:lifecycle or admin:* scope -> rejected.
        (
            {
                "name": "Overseer",
                "kind": "human",
                "tier": "admin",
                "scopes": ["message:read", "agent:read"],
            },
            False,
        ),
        # Human admin with omitted scopes on explicit bearer -> fail closed.
        (
            {
                "name": "Overseer",
                "kind": "human",
                "tier": "admin",
            },
            False,
        ),
    ],
)
def test_operator_lifecycle_authority_requires_human_admin_and_scope(
    monkeypatch, tmp_path, whoami, expected_authorized
):
    monkeypatch.setattr(backend_module, "_legacy_config_path", lambda: tmp_path / "absent.json")
    monkeypatch.setattr(
        backend_module,
        "_gateway_discovery",
        lambda: {"url": GATEWAY, "pid": backend_module.os.getpid()},
    )
    lifecycle_posts: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/api/v1/health":
            return httpx.Response(200, json={"ok": True})
        if request.url.path == "/api/v1/capabilities":
            return httpx.Response(200, json={"version": 1})
        if request.url.path == "/api/v1/whoami":
            return httpx.Response(200, json=whoami)
        if request.method == "POST" and request.url.path == "/api/v1/agents/a_examiner/lifecycle":
            lifecycle_posts.append(request)
            return httpx.Response(
                202,
                json={
                    "commandId": "cmd_9",
                    "status": "pending",
                    "createdAt": 100,
                    "revision": 1,
                    "seq": 1,
                },
            )
        return httpx.Response(200, json={"ok": True})

    backend, _ = _make_backend(
        monkeypatch,
        handler,
        storage_values={"bearer": "explicit-tok", "bearerGatewayUrl": GATEWAY},
    )

    async def exercise():
        status = await backend.status(NexusEmptyArgs(), None)
        assert status.connected and status.write_authenticated
        assert status.agent_lifecycle_authorized is expected_authorized
        if expected_authorized:
            receipt = await backend.agent_lifecycle_submit(
                NexusAgentLifecycleSubmitArgs(
                    agentId="a_examiner",
                    sessionId="s_examiner",
                    action="stop",
                    idempotencyKey="key-stop-1",
                    expectedGatewayUrl=GATEWAY,
                ),
                None,
            )
            assert receipt.command_id == "cmd_9"
        else:
            with pytest.raises(PluginCommandError, match="Operator lifecycle authority required"):
                await backend.agent_lifecycle_submit(
                    NexusAgentLifecycleSubmitArgs(
                        agentId="a_examiner",
                        sessionId="s_examiner",
                        action="stop",
                        idempotencyKey="key-stop-1",
                        expectedGatewayUrl=GATEWAY,
                    ),
                    None,
                )

    asyncio.run(exercise())
    assert len(lifecycle_posts) == (1 if expected_authorized else 0)


def test_local_operator_control_credential_authorizes_lifecycle_and_fences_generation(
    monkeypatch, tmp_path
):
    from lens_nexus_plugin import daemon_ipc

    monkeypatch.setattr(backend_module, "_legacy_config_path", lambda: tmp_path / "absent.json")
    monkeypatch.setattr(
        backend_module,
        "_gateway_discovery",
        lambda: {"url": GATEWAY, "pid": backend_module.os.getpid()},
    )
    async def _fake_ipc(**_kwargs):
        return ProgramIdentity(
            token="nx_sys_test", daemon_boot_id="boot-test", name="Overseer", project="egregore"
        )
    install_program_identity(monkeypatch, _fake_ipc)
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        path = request.url.path
        if path == "/api/v1/auth/tokens":
            assert request.headers.get("x-nexus-program-token") == "nx_sys_test"
            return httpx.Response(201, json=_control_token())
        if path == "/api/v1/health":
            return httpx.Response(200, json={"ok": True})
        if path == "/api/v1/capabilities":
            return httpx.Response(200, json={"version": 1})
        if path == "/api/v1/runtimes":
            return httpx.Response(
                200,
                json={
                    "runtimes": [
                        {
                            "agentId": "a_examiner",
                            "runtimeId": "s_examiner",
                            "active": False,
                            "presence": "offline",
                            "harness": "claude",
                            "stoppedAt": 1700000000100,
                            "supervisionReport": {
                                "state": "disabled",
                                "reason": "operator_stop",
                            },
                        }
                    ]
                },
            )
        if request.method == "POST" and path == "/api/v1/agents/a_examiner/lifecycle":
            assert json.loads(request.content) == {
                "sessionId": "s_examiner",
                "action": "resume",
            }
            assert request.headers["authorization"] == "Bearer ctrl-access"
            return httpx.Response(
                202,
                json={
                    "commandId": "cmd_resume_1",
                    "status": "pending",
                    "createdAt": 1700000000200,
                    "revision": 1,
                    "seq": 7,
                },
            )
        if request.method == "GET" and path == "/api/v1/agents/a_examiner/lifecycle/cmd_resume_1":
            return httpx.Response(
                200,
                json={
                    "commandId": "cmd_resume_1",
                    "agentId": "a_examiner",
                    "sessionId": "s_examiner",
                    "action": "resume",
                    "phase": "resumed",
                    "revision": 4,
                },
            )
        return httpx.Response(200, json={"ok": True})

    backend, _ = _make_backend(monkeypatch, handler)

    async def exercise():
        status = await backend.status(NexusEmptyArgs(), None)
        assert status.connected and status.write_authenticated
        assert status.agent_lifecycle_authorized is True
        gen = status.source_generation
        assert gen

        # Runtimes preserve supervisionReport (operator_stop) and stoppedAt.
        runtimes = await backend.runtimes(NexusEmptyArgs(), None)
        assert len(runtimes.runtimes) == 1
        row = runtimes.runtimes[0]
        assert row.stopped_at == 1700000000100
        assert row.supervision_report is not None
        assert row.supervision_report.state == "disabled"
        assert row.supervision_report.reason == "operator_stop"

        # Stale sourceGeneration fails closed before dispatch.
        with pytest.raises(PluginCommandError, match="Gateway session scope changed"):
            await backend.agent_lifecycle_submit(
                NexusAgentLifecycleSubmitArgs(
                    agentId="a_examiner",
                    sessionId="s_examiner",
                    action="resume",
                    expectedGatewayUrl=GATEWAY,
                    expectedSourceGeneration="stale-gen",
                ),
                None,
            )

        receipt = await backend.agent_lifecycle_submit(
            NexusAgentLifecycleSubmitArgs(
                agentId="a_examiner",
                sessionId="s_examiner",
                action="resume",
                idempotencyKey="lens-lc-resume-1",
                expectedGatewayUrl=GATEWAY,
                expectedSourceGeneration=gen,
                expectedOperator={
                    "localOperatorName": "Overseer",
                    "localOperatorProject": "egregore",
                },
            ),
            None,
        )
        assert receipt.command_id == "cmd_resume_1"

        op_status = await backend.agent_lifecycle_status(
            NexusAgentLifecycleStatusArgs(
                agentId="a_examiner",
                commandId="cmd_resume_1",
                sessionId="s_examiner",
                action="resume",
                expectedGatewayUrl=GATEWAY,
                expectedSourceGeneration=gen,
                expectedOperator={
                    "localOperatorName": "Overseer",
                    "localOperatorProject": "egregore",
                },
            ),
            None,
        )
        assert op_status.phase == "resumed"
        assert op_status.revision == 4

    asyncio.run(exercise())


def test_incarnation_memory_and_whoami_witness():
    inc_id = "ri_" + ("a" * 64)
    inc_new = "ri_" + ("b" * 64)

    # 1. whoami d0f0e67c contract: explicit kind="human", tier="admin", absent agentId, required scopes
    assert backend_module.NexusBackend._is_verified_human_lifecycle_whoami(
        {"kind": "human", "tier": "admin", "scopes": ["agent:lifecycle"]}
    ) is True
    assert backend_module.NexusBackend._is_verified_human_lifecycle_whoami(
        {"kind": "human", "tier": "admin", "scopes": ["admin:*"]}
    ) is True
    # Must reject non-absent agentId, missing kind, missing scopes, or agent credential with admin tier
    assert backend_module.NexusBackend._is_verified_human_lifecycle_whoami(
        {"kind": "human", "tier": "admin", "agentId": "a_sneaky", "scopes": ["admin:*"]}
    ) is False
    assert backend_module.NexusBackend._is_verified_human_lifecycle_whoami(
        {"tier": "admin", "scopes": ["agent:lifecycle"]}
    ) is False
    assert backend_module.NexusBackend._is_verified_human_lifecycle_whoami(
        {"kind": "human", "tier": "admin"}
    ) is False
    assert backend_module.NexusBackend._is_verified_human_lifecycle_whoami(
        {"kind": "agent", "tier": "admin", "scopes": ["agent:lifecycle"]}
    ) is False

    # 2. Portable client parses incarnation, incarnationRevision, stopped rows (no includeStopped=false),
    #    reboundIncarnation, and memory (available & unavailable) while rejecting Stop + reboundIncarnation.
    def handler(request: httpx.Request) -> httpx.Response:
        if request.method == "GET" and request.url.path == "/api/v1/runtimes":
            assert "includeStopped" not in request.url.params
            return httpx.Response(
                200,
                json={
                    "runtimes": [
                        {
                            "runtimeId": "s_examiner",
                            "agentId": "a_examiner",
                            "active": False,
                            "presence": "offline",
                            "harness": "claude",
                            "startedAt": 0,
                            "stoppedAt": 1700000000000,
                            "incarnation": {"id": inc_id, "startedAt": 1699999999000},
                            "incarnationRevision": 3,
                            "supervisionReport": {"state": "disabled", "reason": "operator_stop"},
                        }
                    ]
                },
            )
        if request.method == "GET" and request.url.path == "/api/v1/agents/a_examiner/lifecycle/cmd_mem":
            return httpx.Response(
                200,
                json={
                    "commandId": "cmd_mem",
                    "agentId": "a_examiner",
                    "sessionId": "s_examiner",
                    "action": "restart",
                    "phase": "resumed",
                    "reboundIncarnation": {"id": inc_new, "startedAt": 1700000005000},
                    "memory": {
                        "state": "available",
                        "method": "process_tree_rss",
                        "rssBeforeBytes": 400_000_000,
                        "rssAfterBytes": 250_000_000,
                        "memoryFreedBytes": 150_000_000,
                    },
                    "revision": 5,
                },
            )
        if request.method == "GET" and request.url.path == "/api/v1/agents/a_examiner/lifecycle/cmd_stop_bad":
            return httpx.Response(
                200,
                json={
                    "commandId": "cmd_stop_bad",
                    "agentId": "a_examiner",
                    "sessionId": "s_examiner",
                    "action": "stop",
                    "phase": "stopped",
                    "reboundIncarnation": {"id": inc_new, "startedAt": 1700000005000},
                    "revision": 2,
                },
            )
        return httpx.Response(404, json={"error": {"code": "not_found"}})

    client = Nexus(
        gateway=GATEWAY,
        auth=NexusAuth(bearer="op-tok", gateway=GATEWAY),
        client_transport=httpx.MockTransport(handler),
    )

    async def exercise():
        page = await client.agents.runtimes()
        assert len(page.runtimes) == 1
        row = page.runtimes[0]
        assert row.incarnation is not None and row.incarnation.id == inc_id
        assert row.incarnation_revision == 3
        assert row.supervision_report is not None and row.supervision_report.reason == "operator_stop"

        st = await client.agents.lifecycle_status("a_examiner", "cmd_mem", "s_examiner", expected_action="restart")
        assert st.rebound_incarnation is not None and st.rebound_incarnation.id == inc_new
        assert st.memory is not None and st.memory.state == "available"
        assert st.memory.memory_freed_bytes == 150_000_000

        with pytest.raises(NexusProtocolError):
            await client.agents.lifecycle_status("a_examiner", "cmd_stop_bad", "s_examiner", expected_action="stop")

    asyncio.run(exercise())


def test_lifecycle_request_body_matches_strict_gateway_schema():
    """Contract test against Nexus 8.3.17 Gateway `agentLifecycleSchema.strict()`.

    POST /api/v1/agents/:agentId/lifecycle ONLY permits `sessionId` and `action`
    (for restart/stop/resume). Sending any extra key such as `launchConfig` causes
    Gateway 400 `Unrecognized key: "launchConfig"`.
    """
    seen: list[dict] = []

    def strict_gateway_handler(request: httpx.Request) -> httpx.Response:
        if request.method == "POST" and request.url.path == "/api/v1/agents/a_coordinator/lifecycle":
            body = json.loads(request.content)
            extra = set(body.keys()) - {"sessionId", "action"}
            if extra:
                return httpx.Response(
                    400,
                    json={
                        "error": {
                            "code": "bad_request",
                            "message": f'invalid request body: <root>: Unrecognized key: "{sorted(extra)[0]}"',
                        }
                    },
                )
            seen.append(body)
            return httpx.Response(
                202,
                json={
                    "commandId": f"cmd_{len(seen)}",
                    "status": "pending",
                    "createdAt": 1700000000000,
                    "revision": 1,
                    "seq": len(seen),
                },
            )
        return httpx.Response(404, json={"error": {"code": "not_found"}})

    client = Nexus(
        gateway=GATEWAY,
        auth=NexusAuth(bearer="op-tok", gateway=GATEWAY),
        client_transport=httpx.MockTransport(strict_gateway_handler),
    )

    async def exercise():
        for action in ("resume", "restart", "stop"):
            receipt = await client.agents.submit_lifecycle(
                "a_coordinator",
                "s_coordinator",
                action,
                launch_config={"version": 1, "settings": {"promptSuggestionEnabled": False}},
            )
            assert receipt.status == "pending"

    asyncio.run(exercise())
    assert seen == [
        {"sessionId": "s_coordinator", "action": "resume"},
        {"sessionId": "s_coordinator", "action": "restart"},
        {"sessionId": "s_coordinator", "action": "stop"},
    ]
