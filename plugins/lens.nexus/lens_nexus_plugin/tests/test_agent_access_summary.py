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
        cwd="/home/overseer/repo",
        session_id="s_123",
        auto_approve=True,
        launch_settings={
            "permissions": {"additionalDirectories": ["/home/overseer/shared-docs"]},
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
    assert claude["folders"][1]["path"] == "/home/overseer/repo"
    assert claude["folders"][2]["path"] == "/home/overseer/shared-docs"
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
        cwd="/home/overseer/repo",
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
        cwd="/home/overseer/repo",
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
            cwd="/home/overseer/repo",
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
                            "cwd": "/home/overseer/stale-old-cwd",
                            "active": False,
                            "stoppedAt": 1700000000000,
                            "presence": "offline",
                        },
                        {
                            "runtimeId": "s_live_99",
                            "harness": "claude",
                            "cwd": "/home/overseer/egregore-project",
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

    monkeypatch.setattr(backend, "_source_client", _fake_source_client)
    monkeypatch.setattr(backend, "_nexus", _fake_nexus)
    monkeypatch.setattr(backend, "_client", _fake_client)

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
        "/home/overseer/egregore-project",
    ]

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
