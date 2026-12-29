"""a control-lane 403 keeps the Gateway's typed reason (create channel with a remote member)."""

from __future__ import annotations

import json
import time
from collections import deque
from types import SimpleNamespace
from unittest.mock import Mock

import httpx
import pytest

from lens.plugin import PluginCommandError
from lens_nexus_plugin.backend import NexusBackend
from lens_nexus_plugin.tests.program_identity import ProgramIdentity, install_program_identity

PEER_REASON = "peer workstation requires an owner link to modify thread membership"


@pytest.mark.asyncio
async def test_create_thread_403_surfaces_gateway_reason(monkeypatch, tmp_path):
    from lens_nexus_plugin import backend as backend_module
    from lens_nexus_plugin import local_operator_auth, recording_auth
    from lens_nexus_plugin.bridge_models import NexusCreateThreadArgs, NexusEmptyArgs

    gateway = "http://127.0.0.1:8795"
    monkeypatch.delenv("LENS_NEXUS_BEARER", raising=False)
    monkeypatch.delenv("LENS_NEXUS_GATEWAY_URL", raising=False)
    monkeypatch.setattr(backend_module, "_legacy_config_path", lambda: tmp_path / "absent.json")
    monkeypatch.setattr(
        backend_module,
        "_gateway_discovery",
        lambda: {"url": gateway, "pid": backend_module.os.getpid()},
    )
    monkeypatch.setattr(recording_auth, "_MINT_ATTEMPTS", deque())
    monkeypatch.setattr(local_operator_auth, "_CONTROL_MINT_ATTEMPTS", deque())
    monkeypatch.setattr(local_operator_auth, "_LINK_ADMIN_MINT_ATTEMPTS", deque())

    real_client = httpx.AsyncClient
    thread_posts: list[dict] = []
    mode = {"body": {"error": {"code": "forbidden", "message": PEER_REASON}}}

    from lens_nexus_plugin import daemon_ipc

    async def _fake_ipc(**_kwargs):
        return ProgramIdentity(
            token="nx_sys_test", daemon_boot_id="boot-test", name="Overseer", project="default"
        )

    install_program_identity(monkeypatch, _fake_ipc)

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content.decode("utf-8")) if request.content else None
        path = request.url.path
        now = int(time.time() * 1000)
        if path == "/api/v1/health":
            return httpx.Response(200, json={"ok": True})
        if path == "/api/v1/auth/tokens":
            assert request.headers.get("x-nexus-program-token") == "nx_sys_test"
            return httpx.Response(201, json={
                "tokenId": "id-control", "familyId": "fam-control", "accessToken": "control-access",
                "refreshToken": "ref-control", "expiresAt": now + 900_000,
                "refreshExpiresAt": now + 3_600_000, "scopes": body["scopes"],
            })
        if path == "/api/v1/threads" and request.method == "POST":
            thread_posts.append(body)
            return httpx.Response(403, json=mode["body"])
        return httpx.Response(200, json={"ok": True})

    monkeypatch.setattr(
        httpx, "AsyncClient",
        lambda **kwargs: real_client(**{**kwargs, "transport": httpx.MockTransport(handler)}),
    )
    storage_values: dict[str, str] = {}
    host = SimpleNamespace(
        storage=SimpleNamespace(get=lambda key, *_a: storage_values.get(key)),
        storage_dir=tmp_path,
    )
    backend = NexusBackend(host)

    async def resolve_gateway():
        return gateway, "storage"

    monkeypatch.setattr(backend, "_resolve_gateway", resolve_gateway)
    handle = SimpleNamespace(emit=Mock())
    status = await backend.status(NexusEmptyArgs(), handle)
    assert status.connected and status.write_authenticated

    args = NexusCreateThreadArgs(name="with-brim", members=["lookout", "Brim@peer-fresh"], expectedGatewayUrl=gateway)
    with pytest.raises(PluginCommandError) as refused:
        await backend.create_thread(args, handle)
    assert thread_posts == [{"name": "with-brim", "members": ["lookout", "Brim@peer-fresh"]}]
    assert str(refused.value) == PEER_REASON
    assert refused.value.kind == "user"
    assert getattr(refused.value, "status_code", None) == 403
    assert getattr(refused.value, "error_code", None) == "forbidden"

    # A 403 without a typed body still names the status instead of an empty reason.
    mode["body"] = {}
    with pytest.raises(PluginCommandError) as bare:
        await backend.create_thread(args, handle)
    assert "HTTP 403" in str(bare.value)
