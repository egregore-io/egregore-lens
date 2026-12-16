"""The desktop and mobile switch only project the authenticated broker policy."""
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import httpx
import pytest

from lens.plugin import PluginCommandError
from lens_nexus.config import NexusAuth
from lens_nexus.models.hook_requests import HookScope
from lens_nexus_plugin.backend import AgentAutoApproveToggle, NexusBackend
from lens_nexus_plugin.hook_watches import HookWatchRegistry


URL = "http://localhost:1"
SCOPE = dict(gatewayUrl=URL, agentId="a_test", sessionId="s_test")


def broker(handler):
    auth = NexusAuth(bearer="fixture", gateway=URL)
    value = NexusBackend.__new__(NexusBackend)
    value._host = SimpleNamespace(require_capability=Mock())
    value._hook_watches = HookWatchRegistry()
    value._captured_source = AsyncMock(return_value=(None, URL, auth))
    value._check_captured_source = AsyncMock()
    value._require_portable_session_write_auth = Mock()
    value._client = AsyncMock(side_effect=lambda: (httpx.AsyncClient(
        base_url=URL, headers=auth.headers_for(URL), transport=httpx.MockTransport(handler)), URL))
    return value


@pytest.mark.asyncio
async def test_auto_approve_uses_gateway_and_never_arms_legacy_watches():
    calls = []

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
