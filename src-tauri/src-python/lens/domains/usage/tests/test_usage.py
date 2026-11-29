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


def test_active_agents_dispatches_to_nexus_when_present(
    svc: UsageService, monkeypatch: pytest.MonkeyPatch
) -> None:
    from lens.domains.usage import service as usage_service_mod
    from lens.schemas.usage import UsageVendor

    captured: list[tuple[str, dict[str, Any]]] = []

    async def fake_dispatch(command: str, payload: dict[str, Any], app_handle: Any) -> dict[str, Any]:
        captured.append((command, payload))
        return {
            "agents": [
                {
                    "name": "quill",
                    "agentId": "a_quill",
                    "sessionId": "s_quill",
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
            ]
        }

    monkeypatch.setattr(usage_service_mod, "dispatch", fake_dispatch)
    result = _run(svc.active_agents(UsageVendor(provider="claude"), _AppHandle()))
    assert captured == [("nexus.list_active_agents", {"provider": "claude"})]
    expected = {
        "agents": [
            {
                "name": "quill",
                "agentId": "a_quill",
                "sessionId": "s_quill",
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
        ]
    }
    assert result.model_dump() == expected
    assert result.model_dump(by_alias=True) == expected


def test_active_agents_falls_back_to_empty_when_nexus_absent_or_offline(
    svc: UsageService, monkeypatch: pytest.MonkeyPatch
) -> None:
    from lens.domains.usage import service as usage_service_mod
    from lens.schemas.usage import UsageVendor

    # Case 1: Nexus plugin not registered in real command registry
    monkeypatch.delitem(_REGISTRY, "nexus.list_active_agents", raising=False)
    missing = _run(svc.active_agents(UsageVendor(provider="claude"), _AppHandle()))
    assert missing.model_dump(by_alias=True) == {"agents": []}

    # Case 2: Nexus plugin raises (e.g. gateway offline)
    async def failing_dispatch(command: str, payload: dict[str, Any], app_handle: Any) -> Any:
        raise RuntimeError("gateway offline")

    monkeypatch.setattr(usage_service_mod, "dispatch", failing_dispatch)
    offline = _run(svc.active_agents(UsageVendor(provider="claude"), _AppHandle()))
    assert offline.model_dump(by_alias=True) == {"agents": []}
