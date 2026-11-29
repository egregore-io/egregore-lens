"""Compatibility of usage.get_subscription_usage with native and extension-backed profiles."""
from __future__ import annotations

import asyncio
from types import SimpleNamespace
from typing import Any

import pytest

from lens.domains.usage import UsageService
from lens.runtime.command import CommandService, _REGISTRY
from lens.schemas import UsageArgs


class _AppHandle:
    pass


def _run(coro: Any) -> Any:
    return asyncio.new_event_loop().run_until_complete(coro)


@pytest.fixture
def svc(monkeypatch: pytest.MonkeyPatch) -> UsageService:
    _store: dict[str, Any] = {}
    monkeypatch.setattr(CommandService, "store", property(lambda self: _store))
    service = UsageService()
    service._test_store = _store  # expose for assertions
    return service


def test_usage_service_instantiates() -> None:
    assert UsageService().name == "usage"


def test_registers_wire_name(svc: UsageService) -> None:
    assert "usage.get_subscription_usage" in _REGISTRY


def test_unknown_provider_returns_unavailable(svc: UsageService) -> None:
    result = _run(svc.get_subscription_usage(UsageArgs(provider_id="openai:gpt"), _AppHandle()))
    assert result.available is False
    assert result.provider == "openai"
    assert result.buckets == []


@pytest.fixture
def native_monitor(tmp_path, monkeypatch):
    from lens.domains.usage import credential_store, service
    from lens.domains.usage.monitor import UsageMonitor

    monkeypatch.setenv("LENS_DATA_HOME", str(tmp_path))
    credential_store.replace_oauth("claude", 1, "fixture-access", None, None, None)
    store = UsageMonitor(tmp_path / "quota.sqlite3")
    calls = []
    now = 1810000000
    reading = {"auth_state": "ok", "observed_at": now - 12, "plan": "pro", "windows": [
        {"key": "weekly", "label": "Weekly limit", "percent_left": 71.5, "resets_at": now + 3600},
        {"key": "expired", "label": "Elapsed", "percent_left": 4, "resets_at": now - 1},
        {"key": "missing", "label": "Count only", "remaining_amount": 2},
    ]}
    def reader(provider, slot):
        calls.append((provider, slot))
        return reading

    poll = store.poll
    monkeypatch.setattr(store, "poll", lambda provider, slot: poll(provider, slot, reader, now=now))
    monkeypatch.setattr(service, "_monitor", lambda: store)
    monkeypatch.setattr(service, "time", SimpleNamespace(time=lambda: now))
    return store, reading, calls


@pytest.mark.parametrize(("provider", "native"), [("codex", "codex"), ("claude-code", "claude")])
def test_projects_native_windows_through_existing_wire(svc, native_monitor, provider, native):
    from datetime import datetime, timezone

    _, reading, calls = native_monitor
    for _ in range(2):
        result = _run(svc.get_subscription_usage(UsageArgs(provider_id=provider + ":model"), _AppHandle()))
        assert result.available
        assert result.provider == provider and result.plan == "pro" and result.extra is None
        assert len(result.buckets) == 1
        assert result.buckets[0].label == "Weekly limit"
        assert result.buckets[0].utilization_pct == 28.5
        reset = reading["windows"][0]["resets_at"]
        assert datetime.fromisoformat(result.buckets[0].resets_at) == datetime.fromtimestamp(reset, timezone.utc)
        assert datetime.fromisoformat(result.fetched_at) == datetime.fromtimestamp(reading["observed_at"], timezone.utc)
    assert calls == [(native, 1)]


@pytest.mark.parametrize("state", ["disabled", "stale", "expired", "no_access", "not_seen", "no_windows", "undated_old_window"])
def test_hides_unavailable_native_bars(svc, native_monitor, state):
    store, reading, calls = native_monitor
    if state == "disabled":
        store.set_enabled("codex", 1, False)
    elif state == "stale":
        store.poll("codex", 1)
        with store.transaction() as db:
            db.execute("UPDATE profiles SET stale=1 WHERE provider='codex'")
    elif state == "undated_old_window":
        reading["observed_at"] -= 300
        reading["windows"] = [{"key": "weekly", "label": "Weekly limit", "percent_left": 15}]
    elif state == "no_windows":
        reading["windows"] = []
    else:
        reading["auth_state"] = state
    result = _run(svc.get_subscription_usage(UsageArgs(provider_id="codex"), _AppHandle()))
    assert not result.available and result.provider == "codex" and not result.buckets
    if state == "disabled":
        assert calls == []


def test_empty_provider_id_falls_back_to_active_profile(svc: UsageService, monkeypatch: pytest.MonkeyPatch) -> None:
    # No provider_id on the body → resolve from the active profile's provider.
    svc._test_store["active_profile_id"] = "prof-x"

    class _Store:
        def read_profile(self, pid: str) -> dict[str, str] | None:
            return {"provider": "gemini-cli:flash"} if pid == "prof-x" else None

    monkeypatch.setattr("lens.domains.profiles.store.ProfileStore", _Store)
    import lens.provider_catalog as pc
    monkeypatch.setattr(pc, "_gemini", None, raising=False)

    result = _run(svc.get_subscription_usage(UsageArgs(provider_id=None), _AppHandle()))
    # Resolved provider_root == "gemini-cli"; extension faked absent → default.
    assert result.provider == "gemini-cli"
    assert result.available is False


def test_registers_active_agents_wire_name(svc: UsageService) -> None:
    assert "usage.active_agents" in _REGISTRY


def test_active_agents_uses_generic_inventory_seat_not_concrete_extension(
    svc: UsageService,
) -> None:
    from lens.plugin import agent_inventory
    from lens.schemas.usage import UsageVendor

    captured: list[str] = []

    async def fake_contributor(provider: str, app_handle: Any) -> dict[str, Any]:
        captured.append(provider)
        return {
            "status": "available",
            "agents": [
                {
                    "name": "sage",
                    "agentId": "a_sage",
                    "sessionId": "s_sage",
                    "presence": "busy",
                    "project": "",
                },
                {
                    "name": "quartz",
                    "agentId": "a_quartz",
                    "sessionId": "s_quartz",
                    "presence": "online",
                    "project": "lens",
                },
            ],
        }

    agent_inventory.clear_providers()
    try:
        agent_inventory.register_provider("test.generic-fleet", fake_contributor)
        result = _run(svc.active_agents(UsageVendor(provider="claude"), _AppHandle()))
    finally:
        agent_inventory.clear_providers()

    assert captured == ["claude"]
    expected = {
        "status": "available",
        "reason": None,
        "agents": [
            {
                "name": "quartz",
                "agentId": "a_quartz",
                "sessionId": "s_quartz",
                "presence": "online",
                "project": "lens",
            },
            {
                "name": "sage",
                "agentId": "a_sage",
                "sessionId": "s_sage",
                "presence": "busy",
                "project": "",
            },
        ],
    }
    assert result.model_dump() == expected
    assert result.model_dump(by_alias=True) == expected


def test_active_agents_returns_available_empty_when_contributor_succeeds_empty(
    svc: UsageService,
) -> None:
    from lens.plugin import agent_inventory
    from lens.schemas.usage import UsageVendor

    async def empty_contributor(provider: str, app_handle: Any) -> dict[str, Any]:
        return {"status": "available", "agents": []}

    agent_inventory.clear_providers()
    try:
        agent_inventory.register_provider("test.generic-fleet", empty_contributor)
        result = _run(svc.active_agents(UsageVendor(provider="claude"), _AppHandle()))
    finally:
        agent_inventory.clear_providers()

    assert result.model_dump(by_alias=True) == {
        "status": "available",
        "reason": None,
        "agents": [],
    }


def test_active_agents_returns_unavailable_when_no_contributor_offline_or_malformed(
    svc: UsageService,
) -> None:
    from lens.plugin import agent_inventory
    from lens.schemas.usage import UsageVendor

    agent_inventory.clear_providers()
    try:
        # Case 1: No contributor registered in the generic seat -> explicit unavailable
        no_provider = _run(svc.active_agents(UsageVendor(provider="claude"), _AppHandle()))
        assert no_provider.model_dump(by_alias=True) == {
            "status": "unavailable",
            "reason": "no_provider",
            "agents": [],
        }

        # Case 2: Contributor reports unavailable (e.g. gateway offline)
        async def offline_contributor(provider: str, app_handle: Any) -> dict[str, Any]:
            return {"status": "unavailable", "reason": "gateway_unavailable", "agents": []}

        agent_inventory.register_provider("test.generic-fleet", offline_contributor)
        offline = _run(svc.active_agents(UsageVendor(provider="claude"), _AppHandle()))
        assert offline.model_dump(by_alias=True) == {
            "status": "unavailable",
            "reason": "gateway_unavailable",
            "agents": [],
        }

        # Case 3: Contributor raises -> explicit unavailable (never empty available)
        async def failing_contributor(provider: str, app_handle: Any) -> Any:
            raise RuntimeError("gateway offline")

        agent_inventory.register_provider("test.generic-fleet", failing_contributor)
        errored = _run(svc.active_agents(UsageVendor(provider="claude"), _AppHandle()))
        assert errored.model_dump(by_alias=True) == {
            "status": "unavailable",
            "reason": "provider_error",
            "agents": [],
        }

        # Case 4: Contributor returns malformed payload (missing status or invalid row)
        for bad_payload in (
            {"agents": []},
            {"status": "available", "agents": "not-a-list"},
            {"status": "available", "agents": [{"name": "", "presence": "online"}]},
            None,
        ):
            async def malformed_contributor(provider: str, app_handle: Any, payload=bad_payload) -> Any:
                return payload

            agent_inventory.register_provider("test.generic-fleet", malformed_contributor)
            malformed = _run(svc.active_agents(UsageVendor(provider="claude"), _AppHandle()))
            assert malformed.model_dump(by_alias=True) == {
                "status": "unavailable",
                "reason": "invalid_response",
                "agents": [],
            }
    finally:
        agent_inventory.clear_providers()
