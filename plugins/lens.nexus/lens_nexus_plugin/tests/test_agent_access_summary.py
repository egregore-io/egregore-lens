"""tests: honest read-only folder access and permissions summary per harness (D-119a)."""

from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Any

import httpx

from lens_nexus_plugin import backend as backend_module
from lens_nexus_plugin.agent_access import build_agent_access_summary
from lens_nexus_plugin.bridge_models import NexusAgentAccessSummaryArgs


class _MemStorage:
    def __init__(self, initial: dict[str, Any] | None = None) -> None:
        self._data: dict[str, Any] = dict(initial or {})

    def get(self, key: str, default: Any = None) -> Any:
        return self._data.get(key, default)

    def set(self, key: str, value: Any) -> None:
        self._data[key] = value


class _FakeHost:
    def __init__(self, storage: _MemStorage) -> None:
        self.storage = storage
        self.commands: dict[str, Any] = {}

    def command(self, fn: Any) -> None:
        self.commands[fn.__name__] = fn


def test_build_agent_access_summary_honest_per_harness() -> None:
    claude = build_agent_access_summary(
        agent_id="a_auditor",
        harness="claude",
        cwd="/home/user/repo",
        session_id="s_123",
        auto_approve=True,
        launch_settings={
            "permissions": {"additionalDirectories": ["/home/user/shared-docs"]},
        },
    )
    assert claude["readOnly"] is True
    assert claude["harness"] == "claude"
    assert [f["kind"] for f in claude["folders"]] == [
        "session_workdir",
        "workspace",
        "additional_dir",
    ]
    assert claude["folders"][0]["path"] == "~/.nexus/agents/a_auditor/sessions/s_123"
    assert claude["folders"][1]["path"] == "/home/user/repo"
    assert claude["folders"][2]["path"] == "/home/user/shared-docs"
    assert claude["permissions"]["mode"] == "bypassPermissions"
    assert claude["permissions"]["network"] == "unrestricted"
    assert claude["permissions"]["autoApprove"] is True
    assert [h["name"] for h in claude["bridgeHooks"]] == [
        "SessionStart",
        "Stop",
        "StopFailure",
        "UserPromptSubmit",
        "PreCompact",
        "MessageDisplay",
    ]
    assert claude["capabilities"] == {
        "readOnlyFolders": False,
        "customFolders": False,
        "networkRules": False,
        "permissionModeEdit": False,
        "autoApproveToggle": True,
    }

    codex = build_agent_access_summary(
        agent_id="a_bystander",
        harness="codex",
        cwd="/home/user/repo",
        auto_approve=False,
    )
    assert codex["permissions"]["mode"] == "danger-full-access"
    assert codex["permissions"]["sandboxMode"] == "danger-full-access"
    assert codex["permissions"]["approvalPolicy"] == "never"
    assert [h["name"] for h in codex["bridgeHooks"]] == ["SessionStart"]
    assert codex["capabilities"]["readOnlyFolders"] is False

    agy = build_agent_access_summary(
        agent_id="a_designer",
        harness="agy",
        cwd="/home/user/repo",
    )
    assert agy["permissions"]["mode"] == "sandboxed"
    assert agy["permissions"]["network"] == "sandboxed"
    assert agy["permissions"]["approvalPolicy"] == "prompt_on_elevation"
    assert agy["bridgeHooks"] == []
    assert agy["capabilities"]["autoApproveToggle"] is False

    for unreported_harness in ("opencode", "hermes"):
        summary = build_agent_access_summary(
            agent_id="a_other",
            harness=unreported_harness,
            cwd="/home/user/repo",
        )
        assert summary["readOnly"] is True
        assert summary["permissions"]["mode"] == "harness_default"
        assert summary["permissions"]["network"] == "unreported"
        assert summary["permissions"]["source"] == "unreported"
        assert summary["capabilities"]["permissionModeEdit"] is False


def test_agent_access_summary_rpc_reads_live_runtime_and_fails_closed_on_gateway_mismatch(
    tmp_path: Path, monkeypatch
) -> None:
    storage = _MemStorage({"gatewayUrl": "http://127.0.0.1:7777"})
    host = _FakeHost(storage)
    backend = backend_module.NexusBackend(host)
    monkeypatch.setattr(backend, "_standing_instructions_data_home", lambda: tmp_path)

    class _FakePortable:
        def __init__(self, payload: dict[str, Any]) -> None:
            self._payload = payload

        def model_dump(self, by_alias: bool = True) -> dict[str, Any]:
            return self._payload

    class _FakeAgents:
        async def show(self, agent_id: str) -> _FakePortable:
            # Real lens_nexus.models.agents.Runtime wire shape (runtimeId, active, stoppedAt, presence),
            # with a historical stopped runtime listed BEFORE the active live runtime.
            return _FakePortable(
                {
                    "agent": {
                        "id": agent_id,
                        "defaultHarness": "claude",
                        "remote": False,
                    },
                    "runtimes": [
                        {
                            "runtimeId": "s_old_stopped",
                            "harness": "claude",
                            "cwd": "/home/user/stale-old-cwd",
                            "active": False,
                            "stoppedAt": 1700000000000,
                            "presence": "offline",
                        },
                        {
                            "runtimeId": "s_live_99",
                            "harness": "claude",
                            "cwd": "/home/user/projects",
                            "active": True,
                            "stoppedAt": None,
                            "presence": "online",
                        },
                    ],
                }
            )

    class _FakeNexus:
        agents = _FakeAgents()

    async def _fake_source_client(_url: str):
        return _FakeNexus()

    async def _fake_nexus():
        return _FakeNexus()

    def _mock_handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/api/v1/agents/a_auditor/permissions/auto-approve":
            return httpx.Response(200, json={"ok": True, "agentId": "a_auditor", "autoApprovePermissions": True})
        return httpx.Response(404)

    async def _fake_client():
        return (
            httpx.AsyncClient(transport=httpx.MockTransport(_mock_handler)),
            "http://127.0.0.1:7777",
        )

    async def _forbid_local_daemon(*_args, **_kwargs):
        raise AssertionError("Gateway-mode agent_access_summary must not touch local daemon IPC")

    monkeypatch.setattr(backend, "_source_client", _fake_source_client)
    monkeypatch.setattr(backend, "_nexus", _fake_nexus)
    monkeypatch.setattr(backend, "_client", _fake_client)
    monkeypatch.setattr(backend_module._daemon_ipc, "query_agent_auto_approve", _forbid_local_daemon)

    res = asyncio.run(
        backend.agent_access_summary(
            NexusAgentAccessSummaryArgs(
                agentId="a_auditor",
                expectedGatewayUrl="http://127.0.0.1:7777",
            ),
            None,  # type: ignore[arg-type]
        )
    ).model_dump(by_alias=True)

    assert res["agentId"] == "a_auditor"
    assert res["harness"] == "claude"
    assert res["readOnly"] is True
    assert res["permissions"]["autoApprove"] is True
    assert res["capabilities"]["autoApproveToggle"] is True
    assert [f["path"] for f in res["folders"]] == [
        "~/.nexus/agents/a_auditor/sessions/s_live_99",
        "/home/user/projects",
    ]

    # Local-bridge mode (both bridge://local and persisted loopback URL) reads auto-approve
    # directly from local daemon IPC without opening a Gateway HTTP client.
    async def _no_gateway(*_args, **_kwargs):
        raise RuntimeError("no gateway")

    async def _forbid_http_client():
        raise AssertionError("Local-bridge agent_access_summary must not open Gateway HTTP client")

    async def _fake_local_auto_approve_false(agent_id: str, **_kwargs) -> bool:
        assert agent_id == "a_auditor"
        return False

    monkeypatch.setattr(backend, "_source_client", _no_gateway)
    monkeypatch.setattr(backend, "_nexus", _no_gateway)
    monkeypatch.setattr(backend, "_client", _forbid_http_client)
    monkeypatch.setattr(backend_module._daemon_ipc, "query_agent_auto_approve", _fake_local_auto_approve_false)

    local_bridge_res = asyncio.run(
        backend.agent_access_summary(
            NexusAgentAccessSummaryArgs(
                agentId="a_auditor",
                harness="claude",
                cwd="/home/user/projects",
                expectedGatewayUrl="bridge://local",
            ),
            None,  # type: ignore[arg-type]
        )
    ).model_dump(by_alias=True)
    assert local_bridge_res["permissions"]["autoApprove"] is False

    backend._local_bridge_mode = True
    local_loopback_res = asyncio.run(
        backend.agent_access_summary(
            NexusAgentAccessSummaryArgs(
                agentId="a_auditor",
                harness="claude",
                cwd="/home/user/projects",
                expectedGatewayUrl="http://127.0.0.1:7777",
            ),
            None,  # type: ignore[arg-type]
        )
    ).model_dump(by_alias=True)
    assert local_loopback_res["permissions"]["autoApprove"] is False
    backend._local_bridge_mode = False

    # Gateway mismatch fails closed: no live runtime cwd or auto-approve leaked
    mismatch = asyncio.run(
        backend.agent_access_summary(
            NexusAgentAccessSummaryArgs(
                agentId="a_auditor",
                harness="codex",
                expectedGatewayUrl="https://remote.example.com:8443",
            ),
            None,  # type: ignore[arg-type]
        )
    ).model_dump(by_alias=True)
    assert mismatch["harness"] == "codex"
    assert mismatch["folders"] == []
    assert mismatch["permissions"]["autoApprove"] is None
    assert mismatch["capabilities"]["autoApproveToggle"] is False

    # Remote computer Gateway reads auto-approve via Gateway HTTP and never touches local daemon IPC
    remote_storage = _MemStorage({"gatewayChoice": "manual", "gatewayUrl": "https://remote.example.com:8443"})
    remote_backend = backend_module.NexusBackend(_FakeHost(remote_storage))
    monkeypatch.setattr(remote_backend, "_standing_instructions_data_home", lambda: tmp_path)

    def _remote_mock_handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/api/v1/agents/a_auditor/permissions/auto-approve":
            return httpx.Response(200, json={"ok": True, "agentId": "a_auditor", "autoApprovePermissions": False})
        return httpx.Response(404)

    async def _fake_remote_client():
        return (
            httpx.AsyncClient(transport=httpx.MockTransport(_remote_mock_handler)),
            "https://remote.example.com:8443",
        )

    monkeypatch.setattr(remote_backend, "_source_client", _fake_source_client)
    monkeypatch.setattr(remote_backend, "_nexus", _fake_nexus)
    monkeypatch.setattr(remote_backend, "_client", _fake_remote_client)
    monkeypatch.setattr(backend_module._daemon_ipc, "query_agent_auto_approve", _forbid_local_daemon)

    remote_res = asyncio.run(
        remote_backend.agent_access_summary(
            NexusAgentAccessSummaryArgs(
                agentId="a_auditor",
                expectedGatewayUrl="https://remote.example.com:8443",
            ),
            None,  # type: ignore[arg-type]
        )
    ).model_dump(by_alias=True)
    assert remote_res["permissions"]["autoApprove"] is False
