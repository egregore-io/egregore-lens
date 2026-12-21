"""regression tests: project member read exposes memberSince and secret-free memberAccount."""
from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Any

from lens_nexus_plugin.agent_config import (
    AGENT_CONFIG_STORAGE_KEY,
    AgentConfigStore,
    project_member_account_metadata,
    select_member_account,
)
from lens_nexus_plugin.backend import NexusBackend
from lens_nexus_plugin.bridge_models import NexusAgentConfigReadArgs


class _MemStorage:
    def __init__(self, initial: dict[str, Any] | None = None) -> None:
        self._data: dict[str, Any] = dict(initial or {})

    def get(self, key: str, default: Any = None) -> Any:
        return self._data.get(key, default)

    def set(self, key: str, value: Any) -> None:
        self._data[key] = value


class _FakeHost:
    def __init__(self, storage_dir: Path, initial: dict[str, Any] | None = None) -> None:
        self.storage_dir = storage_dir
        self.storage = _MemStorage(initial)
        self.commands: dict[str, Any] = {}

    def command(self, fn: Any, name: str | None = None) -> Any:
        self.commands[name or fn.__name__] = fn
        return fn


class _StubTransport:
    def __init__(self, payload: Any = None, *, error: Exception | None = None) -> None:
        self.payload = payload
        self.error = error
        self.paths: list[str] = []

    async def get(self, path: str) -> Any:
        self.paths.append(path)
        if self.error is not None:
            raise self.error
        return self.payload


class _StubNexusClient:
    def __init__(self, transport: _StubTransport) -> None:
        self._t = transport

    async def _transport(self) -> _StubTransport:
        return self._t


def _run(coro: Any) -> Any:
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


def test_member_since_stamped_preserved_and_reset_on_readd() -> None:
    store = AgentConfigStore(_MemStorage())

    # Initial add stamps joinedAt
    added = store.set_project_member("proj-a", "a_auditor", role_id="builder", now=1_700_000_100.0)
    assert added["joinedAt"] == 1_700_000_100_000
    eff1 = store.resolve_effective_view(harness="claude", project="proj-a", agent_id="a_auditor")
    assert eff1["memberSince"] == 1_700_000_100_000

    # Role change inside same project preserves original joinedAt
    role_changed = store.set_project_member("proj-a", "a_auditor", role_id="reviewer", now=1_700_009_999.0)
    assert role_changed["roleId"] == "reviewer"
    assert role_changed["joinedAt"] == 1_700_000_100_000

    # Separate project gets its own independent joinedAt
    r_other = store.set_project_member("proj-b", "a_auditor", role_id="pm", now=1_700_020_000.0)
    assert r_other["joinedAt"] == 1_700_020_000_000
    assert (
        store.resolve_effective_view(harness="claude", project="proj-a", agent_id="a_auditor")[
            "memberSince"
        ]
        == 1_700_000_100_000
    )
    assert (
        store.resolve_effective_view(harness="claude", project="proj-b", agent_id="a_auditor")[
            "memberSince"
        ]
        == 1_700_020_000_000
    )

    # Removing and re-adding stamps a fresh joinedAt
    assert store.remove_project_member("proj-a", "a_auditor") is True
    assert (
        store.resolve_effective_view(harness="claude", project="proj-a", agent_id="a_auditor")[
            "memberSince"
        ]
        is None
    )
    re_added = store.set_project_member("proj-a", "a_auditor", role_id="builder", now=1_700_050_000.0)
    assert re_added["joinedAt"] == 1_700_050_000_000


def test_legacy_project_member_without_joined_at_is_not_fabricated() -> None:
    storage = _MemStorage(
        {
            AGENT_CONFIG_STORAGE_KEY: {
                "version": 2,
                "multiGroupMode": False,
                "groups": {},
                "agentGroups": {},
                "agentRoles": {"a_auditor": "builder"},
                "agentProjects": {"a_auditor": "proj-legacy"},
                "projectMembers": {
                    "proj-legacy": {
                        "a_auditor": {"roleId": "builder"},
                        "a_bad_bool": {"roleId": "builder", "joinedAt": True},
                        "a_bad_neg": {"roleId": "builder", "joinedAt": -5},
                        "a_bad_str": {"roleId": "builder", "joinedAt": "2026-01-01"},
                    }
                },
                "agentDefaultProject": {"a_auditor": "proj-legacy"},
                "scopes": {},
                "migrations": {},
            }
        }
    )
    store = AgentConfigStore(storage)

    for aid in ("a_auditor", "a_bad_bool", "a_bad_neg", "a_bad_str"):
        eff = store.resolve_effective_view(harness="claude", project="proj-legacy", agent_id=aid)
        assert eff["memberSince"] is None

    # Updating role on legacy member must NOT fabricate a join timestamp
    updated = store.set_project_member("proj-legacy", "a_auditor", role_id="reviewer", now=1_700_099_000.0)
    assert updated["joinedAt"] is None
    eff_after = store.resolve_effective_view(harness="claude", project="proj-legacy", agent_id="a_auditor")
    assert eff_after["memberSince"] is None

    # assign_agent_role also preserves existing joinedAt and stamps brand-new ones
    store.assign_agent_role("a_new", "builder", project="proj-legacy", now=1_700_111_000.0)
    assert (
        store.resolve_effective_view(harness="claude", project="proj-legacy", agent_id="a_new")[
            "memberSince"
        ]
        == 1_700_111_000_000
    )
    store.assign_agent_role("a_new", "reviewer", now=1_700_222_000.0)
    assert (
        store.resolve_effective_view(harness="claude", project="proj-legacy", agent_id="a_new")[
            "memberSince"
        ]
        == 1_700_111_000_000
    )


def test_select_member_account_matching_and_secret_stripping() -> None:
    accounts = [
        {
            "id": "acc_host_default",
            "harness": "claude",
            "label": "Host Default",
            "profileMode": "host_default",
            "status": "active",
            "attachedIdentities": [],
        },
        {
            "id": "acc_claude_disabled",
            "harness": "claude",
            "label": "Old Claude",
            "profileMode": "isolated",
            "expectedHandle": "old@example.com",
            "status": "disabled",
            "attachedIdentities": [{"agentId": "a_auditor", "name": "auditor"}],
        },
        {
            "id": "acc_claude_active",
            "harness": "claude",
            "label": "Work Claude",
            "profileMode": "isolated",
            "expectedHandle": "overseer@example.com",
            "status": "active",
            "token": "sk-secret-never-expose",
            "secret": "top-secret",
            "cookie": "session=xyz",
            "authRevision": 7,
            "configManifest": {"version": 1, "files": {"auth.json": "secret"}},
            "attachedIdentities": [{"agentId": "a_auditor", "name": "auditor", "presence": "online"}],
        },
        {
            "id": "acc_agy_active",
            "harness": "antigravity",
            "label": "AGY Personal",
            "profileMode": "isolated",
            "expectedHandle": "overseer-agy@example.com",
            "status": "active",
            "attachedIdentities": [{"agentId": "a_designer", "name": "Designer"}],
        },
        {
            "id": "acc_name_only",
            "harness": "codex",
            "label": "Wrong Match",
            "profileMode": "isolated",
            "status": "active",
            "attachedIdentities": [{"agentId": "a_other", "name": "auditor"}],
        },
    ]

    # Active claude account wins and secret fields are stripped
    chosen = select_member_account(accounts, agent_id="a_auditor", harness="claude")
    assert chosen == {
        "id": "acc_claude_active",
        "label": "Work Claude",
        "harness": "claude",
        "profileMode": "isolated",
        "expectedHandle": "overseer@example.com",
        "status": "active",
    }

    # Alias normalization: antigravity <-> agy
    agy_chosen = select_member_account(accounts, agent_id="a_designer", harness="agy")
    assert agy_chosen == {
        "id": "acc_agy_active",
        "label": "AGY Personal",
        "harness": "agy",
        "profileMode": "isolated",
        "expectedHandle": "overseer-agy@example.com",
        "status": "active",
    }

    # Harness mismatch does not return another harness's account
    assert select_member_account(accounts, agent_id="a_auditor", harness="codex") is None

    # Unattached agent does not inherit host_default or name-only matches
    assert select_member_account(accounts, agent_id="a_unattached", harness="claude") is None
    assert select_member_account(accounts, agent_id="auditor", harness="codex") is None

    # Direct projection strips unknown/invalid keys
    assert project_member_account_metadata({"id": "acc_1", "harness": "claude", "secret": "x"}) == {
        "id": "acc_1",
        "label": "acc_1",
        "harness": "claude",
        "profileMode": None,
        "expectedHandle": None,
        "status": None,
    }
    assert project_member_account_metadata({"id": "", "harness": "claude"}) is None


def test_agent_config_read_wires_member_account_and_member_since_with_gateway_fence(
    tmp_path: Path, monkeypatch: Any
) -> None:
    host = _FakeHost(tmp_path)
    backend = NexusBackend(host)  # type: ignore[arg-type]
    store = backend._require_agent_config_store()
    store.set_project_member("proj-alpha", "a_auditor", role_id="builder", now=1_700_500_000.0)

    transport = _StubTransport(
        {
            "providerAvailable": True,
            "accounts": [
                {
                    "id": "acc_01WORK",
                    "harness": "claude",
                    "label": "Work Claude",
                    "profileMode": "isolated",
                    "expectedHandle": "overseer@work.test",
                    "status": "active",
                    "token": "secret-token",
                    "attachedIdentities": [{"agentId": "a_auditor", "name": "auditor"}],
                }
            ],
        }
    )

    async def _fake_source_client(expected_url: str | None = None) -> _StubNexusClient:
        return _StubNexusClient(transport)

    monkeypatch.setattr(backend, "_configured_gateway", lambda: "http://127.0.0.1:43123")
    monkeypatch.setattr(backend, "_source_client", _fake_source_client)
    monkeypatch.setattr(backend, "_nexus", _fake_source_client)

    # Matching gateway returns both memberSince and secret-free memberAccount
    res = _run(
        backend.agent_config_read(
            NexusAgentConfigReadArgs(
                harness="claude",
                project="proj-alpha",
                agentId="a_auditor",
                expectedGatewayUrl="http://127.0.0.1:43123",
            ),
            None,  # type: ignore[arg-type]
        )
    )
    dumped = res.model_dump(by_alias=True)
    assert dumped["projectMembers"]["proj-alpha"]["a_auditor"] == {
        "roleId": "builder",
        "joinedAt": 1_700_500_000_000,
    }
    assert dumped["effective"]["memberSince"] == 1_700_500_000_000
    assert dumped["effective"]["memberAccount"] == {
        "id": "acc_01WORK",
        "label": "Work Claude",
        "harness": "claude",
        "profileMode": "isolated",
        "expectedHandle": "overseer@work.test",
        "status": "active",
    }
    assert transport.paths == ["/api/v1/accounts"]

    # Mismatched expectedGatewayUrl fails closed with zero network calls
    transport.paths.clear()
    res_mismatch = _run(
        backend.agent_config_read(
            NexusAgentConfigReadArgs(
                harness="claude",
                project="proj-alpha",
                agentId="a_auditor",
                expectedGatewayUrl="http://remote-gateway.example:9000",
            ),
            None,  # type: ignore[arg-type]
        )
    )
    assert res_mismatch.model_dump(by_alias=True)["effective"]["memberAccount"] is None
    assert transport.paths == []

    # Omitting agentId skips accounts lookup completely
    res_no_agent = _run(
        backend.agent_config_read(
            NexusAgentConfigReadArgs(harness="claude", project="proj-alpha"),
            None,  # type: ignore[arg-type]
        )
    )
    no_agent_eff = res_no_agent.model_dump(by_alias=True)["effective"]
    assert no_agent_eff["memberAccount"] is None
    assert no_agent_eff["memberSince"] is None
    assert transport.paths == []

    # Offline/failing Gateway degrades cleanly to memberAccount: None
    failing_transport = _StubTransport(error=RuntimeError("gateway offline"))

    async def _fake_failing_client(expected_url: str | None = None) -> _StubNexusClient:
        return _StubNexusClient(failing_transport)

    monkeypatch.setattr(backend, "_source_client", _fake_failing_client)
    res_offline = _run(
        backend.agent_config_read(
            NexusAgentConfigReadArgs(
                harness="claude",
                project="proj-alpha",
                agentId="a_auditor",
                expectedGatewayUrl="http://127.0.0.1:43123",
            ),
            None,  # type: ignore[arg-type]
        )
    )
    offline_eff = res_offline.model_dump(by_alias=True)["effective"]
    assert offline_eff["memberAccount"] is None
    assert offline_eff["memberSince"] == 1_700_500_000_000
