"""The desktop and mobile switch only project the authenticated broker policy."""
import asyncio
import json
import struct
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import httpx
import pytest

from lens.plugin import PluginCommandError
from lens_nexus.config import NexusAuth
from lens_nexus.models.hook_requests import HookScope
from lens_nexus_plugin import daemon_ipc
from lens_nexus_plugin.backend import AgentAutoApproveToggle, NexusBackend
from lens_nexus_plugin.hook_watches import HookWatchRegistry


URL = "http://localhost:1"
SCOPE = dict(gatewayUrl=URL, agentId="a_test", sessionId="s_test")


def _encode_frame(payload: dict) -> bytes:
    raw = json.dumps(payload).encode("utf-8")
    return struct.pack(">I", len(raw)) + raw


async def _read_frame(reader: asyncio.StreamReader) -> dict:
    header = await reader.readexactly(4)
    (length,) = struct.unpack(">I", header)
    raw = await reader.readexactly(length)
    return json.loads(raw.decode("utf-8"))


def broker(handler, *, url: str = URL):
    auth = NexusAuth(bearer="fixture", gateway=url)
    value = NexusBackend.__new__(NexusBackend)
    value._host = SimpleNamespace(
        require_capability=Mock(),
        storage=SimpleNamespace(get=lambda _k, default=None: default),
    )
    value._hook_watches = HookWatchRegistry()
    value._captured_source = AsyncMock(return_value=(None, url, auth))
    value._check_captured_source = AsyncMock()
    value._require_portable_session_write_auth = Mock()
    value._client = AsyncMock(side_effect=lambda: (httpx.AsyncClient(
        base_url=url, headers=auth.headers_for(url), transport=httpx.MockTransport(handler)), url))
    return value


@pytest.mark.asyncio
async def test_auto_approve_uses_gateway_and_never_arms_legacy_watches(monkeypatch):
    calls = []
    daemon_called = False

    async def fail_daemon(*_args, **_kwargs):
        nonlocal daemon_called
        daemon_called = True
        raise AssertionError("gateway mode auto-approve must never touch local daemon IPC")

    monkeypatch.setattr(daemon_ipc, "query_agent_auto_approve", fail_daemon)
    monkeypatch.setattr(daemon_ipc, "set_agent_auto_approve", fail_daemon)

    def gateway(request):
        assert request.headers["Authorization"] == "Bearer fixture"
        assert request.url.path == "/api/v1/agents/a_test/permissions/auto-approve"
        calls.append(request.method)
        if request.method == "PUT":
            assert json.loads(request.content) == {"enabled": False}
        return httpx.Response(200, json={"ok": True, "agentId": "a_test", "autoApprovePermissions": request.method == "GET"})

    value = broker(gateway)
    state = await value.agent_auto_approve_get(HookScope(**SCOPE), None)
    assert state.enabled
    toggle = AgentAutoApproveToggle(**SCOPE, enabled=False, revision=state.revision)
    assert not (await value.agent_auto_approve_set(toggle, None)).enabled
    assert (await value.agent_auto_approve_get(HookScope(**SCOPE), None)).enabled
    assert not hasattr(value._hook_watches, "_auto_approve")
    value._invalidate_hook_watches()
    with pytest.raises(PluginCommandError):
        await value.agent_auto_approve_set(toggle, None)
    with pytest.raises(PluginCommandError):
        await value.agent_auto_approve_get(HookScope(**SCOPE, node="peer"), None)
    assert calls == ["GET", "PUT", "GET"]
    assert daemon_called is False


@pytest.mark.asyncio
@pytest.mark.parametrize("status,body", [(200, {}), (200, {"enabled": True}), (200, {"autoApprovePermissions": "true"}),
                                        (200, {"ok": True, "agentId": "a_other", "autoApprovePermissions": True}),
                                        (403, {"autoApprovePermissions": True}), (404, {}), (503, {})])
async def test_auto_approve_refusals_never_invent_policy(status, body):
    value = broker(lambda request: httpx.Response(status, json=body))
    with pytest.raises(PluginCommandError):
        await value.agent_auto_approve_get(HookScope(**SCOPE), None)
    with pytest.raises(PluginCommandError):
        await value.agent_auto_approve_set(AgentAutoApproveToggle(**SCOPE, enabled=True, revision=0), None)
    assert not hasattr(value._hook_watches, "_auto_approve")


@pytest.mark.asyncio
async def test_permissions_forbidden_is_explicit_and_does_not_log_response(caplog):
    value = broker(lambda request: httpx.Response(403, text="private test payload"))
    with pytest.raises(PluginCommandError, match="permissions_forbidden") as exc:
        await value.hook_requests_global(SimpleNamespace(gateway_url=URL), None)
    assert exc.value.kind == "user"
    assert "permissions_forbidden" in caplog.text and "private test payload" not in caplog.text


@pytest.mark.asyncio
@pytest.mark.parametrize("path", ["/api/v1/permissions", "/api/v1/agents/a_test/permissions/auto-approve"])
async def test_control_auth_hook_preserves_permission_refusal_code(path, caplog):
    value = broker(None)
    value._check_control_scope = AsyncMock()
    async with value._build_async_client(URL, {}, "fixture", (URL, "x")) as client:
        request = httpx.Request("GET", URL + path, headers={"authorization": "Bearer fixture"})
        reply = httpx.Response(403, request=request, json={"error": "private test payload"})
        with pytest.raises(PluginCommandError, match="permissions_forbidden") as exc:
            await client.event_hooks["response"][0](reply)
        assert "private test payload" not in str(exc.value) + caplog.text


@pytest.mark.asyncio
async def test_auto_approve_discards_result_across_authority_reset():
    def gateway(request):
        value._invalidate_hook_watches()
        return httpx.Response(200, json={"autoApprovePermissions": True})

    value = broker(gateway)
    with pytest.raises(PluginCommandError):
        await value.agent_auto_approve_get(HookScope(**SCOPE), None)


@pytest.mark.asyncio
@pytest.mark.parametrize("local_url", ["bridge://local", "http://127.0.0.1:47200"])
async def test_local_auto_approve_reads_and_writes_through_daemon_ipc_without_gateway(
    monkeypatch, tmp_path, local_url
):
    monkeypatch.setenv("NEXUS_HOME", str(tmp_path))
    sock_path = tmp_path / "daemon-ipc.sock"
    (tmp_path / "daemon-ipc-endpoint.json").write_text(
        json.dumps(
            {
                "version": 1,
                "path": str(sock_path),
                "token": "ipc-secret",
                "daemonBootId": "boot-local",
            }
        )
    )

    stored_metadata: dict[str, object] = {}
    observed_methods: list[str] = []

    async def handle_client(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        try:
            req = await _read_frame(reader)
            assert req["token"] == "ipc-secret"
            call = req["call"]
            assert call["mode"] == "query"
            method = call["method"]
            params = call["params"]
            observed_methods.append(method)
            assert params["entity"] == "agent"
            assert params["id"] == "a_local"
            if method == "metadata.set":
                stored_metadata.update(params["metadata"])
            resp = {
                "version": 1,
                "requestId": req["requestId"],
                "result": {
                    "entity": "agent",
                    "id": "a_local",
                    "agentId": "a_local",
                    "metadata": dict(stored_metadata),
                    "revision": len(observed_methods),
                },
            }
            writer.write(_encode_frame(resp))
            await writer.drain()
        finally:
            writer.close()

    server = await asyncio.start_unix_server(handle_client, path=str(sock_path))
    try:
        value = broker(lambda _req: (_ for _ in ()).throw(AssertionError("Gateway HTTP must not be called")), url=local_url)
        value._local_bridge_mode = local_url != "bridge://local"
        value._client = AsyncMock(side_effect=AssertionError("Gateway client must not be opened for local daemon"))
        scope = dict(gatewayUrl=local_url, agentId="a_local", sessionId="s_local")

        # Unset metadata defaults to True without changing the daemon default.
        initial = await value.agent_auto_approve_get(HookScope(**scope), None)
        assert initial.enabled is True

        # Toggle off persists through daemon metadata.set and reads back False.
        updated = await value.agent_auto_approve_set(
            AgentAutoApproveToggle(**scope, enabled=False, revision=initial.revision), None
        )
        assert updated.enabled is False
        assert stored_metadata == {"autoApprovePermissions": False}
        assert (await value.agent_auto_approve_get(HookScope(**scope), None)).enabled is False

        # Toggle back on persists True.
        restored = await value.agent_auto_approve_set(
            AgentAutoApproveToggle(**scope, enabled=True, revision=updated.revision), None
        )
        assert restored.enabled is True
        assert stored_metadata == {"autoApprovePermissions": True}
        assert observed_methods == ["metadata.get", "metadata.set", "metadata.get", "metadata.set"]

        # Peer-node lanes are still refused locally.
        with pytest.raises(PluginCommandError):
            await value.agent_auto_approve_get(HookScope(**scope, node="peer"), None)
    finally:
        server.close()
        await server.wait_closed()


@pytest.mark.asyncio
async def test_local_auto_approve_fails_closed_on_malformed_or_unavailable_daemon_and_authority_change(
    monkeypatch, tmp_path
):
    monkeypatch.setenv("NEXUS_HOME", str(tmp_path))
    scope = dict(gatewayUrl="bridge://local", agentId="a_local", sessionId="s_local")
    value = broker(lambda _req: httpx.Response(500), url="bridge://local")

    # Missing daemon endpoint fails closed.
    with pytest.raises(PluginCommandError):
        await value.agent_auto_approve_get(HookScope(**scope), None)

    # Incomplete replies, null/missing metadata, conflicting IDs, and non-boolean values fail closed.
    for bad_reply in (
        {},
        {"entity": "agent", "id": "a_local", "agentId": "a_local"},
        {"entity": "agent", "id": "a_local", "agentId": "a_local", "metadata": None},
        {"entity": "agent", "id": "a_local", "metadata": {}},
        {"entity": "agent", "id": "a_local", "agentId": "a_other", "metadata": {"autoApprovePermissions": True}},
        {"entity": "agent", "id": "a_other", "agentId": "a_local", "metadata": {"autoApprovePermissions": True}},
        {"entity": "agent", "id": "a_local", "agentId": "a_local", "metadata": {"autoApprovePermissions": "true"}},
        {"entity": "agent", "id": "a_other", "agentId": "a_other", "metadata": {"autoApprovePermissions": True}},
        {"entity": "thread", "id": "a_local", "agentId": "a_local", "metadata": {"autoApprovePermissions": True}},
    ):
        with pytest.raises(daemon_ipc.DaemonIpcUnavailable):
            daemon_ipc.parse_agent_auto_approve_metadata(bad_reply, expected_agent_id="a_local")

    # Writes require explicit boolean confirmation (unset {} or missing key must fail closed even for True).
    for unconfirmed_write in (
        {},
        {"entity": "agent", "id": "a_local", "agentId": "a_local", "metadata": {}},
        {"entity": "agent", "id": "a_local", "agentId": "a_local", "metadata": None},
        {"entity": "agent", "id": "a_local", "agentId": "a_local", "metadata": {"auto_approve_permissions": True}},
    ):
        with pytest.raises(daemon_ipc.DaemonIpcUnavailable):
            daemon_ipc.parse_agent_auto_approve_metadata(
                unconfirmed_write,
                expected_agent_id="a_local",
                require_explicit=True,
            )

    # End-to-end set_agent_auto_approve rejects a daemon reply that omits the written boolean key.
    monkeypatch.setattr(
        daemon_ipc,
        "read_daemon_ipc_endpoint",
        lambda *_args, **_kwargs: daemon_ipc.DaemonIpcEndpoint(
            path="/tmp/unused.sock", token="tok", daemon_boot_id="boot-1"
        ),
    )
    monkeypatch.setattr(
        daemon_ipc,
        "_query_daemon_ipc_once",
        AsyncMock(
            return_value={"entity": "agent", "id": "a_local", "agentId": "a_local", "metadata": {}}
        ),
    )
    with pytest.raises(PluginCommandError):
        await value.agent_auto_approve_set(
            AgentAutoApproveToggle(**scope, enabled=True, revision=0), None
        )

    # Authority reset during local daemon IPC read discards the result.
    async def reset_mid_flight(_agent_id: str, **_kwargs):
        value._invalidate_hook_watches()
        return True

    monkeypatch.setattr(daemon_ipc, "query_agent_auto_approve", reset_mid_flight)
    with pytest.raises(PluginCommandError):
        await value.agent_auto_approve_get(HookScope(**scope), None)

    # Configured remote override refuses stale bridge://local scope.
    storage_data = {"gatewayChoice": "manual", "gatewayUrl": "https://remote-gateway.example"}
    value._host = SimpleNamespace(
        require_capability=Mock(),
        storage=SimpleNamespace(get=lambda k, default=None: storage_data.get(k, default)),
    )
    with pytest.raises(PluginCommandError):
        await value.agent_auto_approve_get(HookScope(**scope), None)
