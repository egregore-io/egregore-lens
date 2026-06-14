"""Guard test for usage.get_subscription_usage.

Exercises the command against a faked ``provider_catalog`` (the live OAuth
extension seam) — no real provider call, no egregore. Covers: registry wiring,
the populated-success path, the no-extension default, and the empty-provider_id
fallback through the active profile.
"""
from __future__ import annotations

import asyncio
from typing import Any

import pytest

from lens.domains.usage import UsageService
from lens.runtime.command import CommandService, _REGISTRY
from lens.schemas import UsageArgs


class _AppHandle:
    pass


def _run(coro: Any) -> Any:
    return asyncio.new_event_loop().run_until_complete(coro)


class _Bucket:
    def __init__(self, label: str, pct: float) -> None:
        self.label = label
        self.utilization_pct = pct
        self.resets_at = "2026-06-15T00:00:00Z"


class _Snapshot:
    def __init__(self) -> None:
        self.plan = "pro"
        self.buckets = [_Bucket("5h", 42.0)]
        self.extra = None


@pytest.fixture
def svc(monkeypatch: pytest.MonkeyPatch) -> UsageService:
    monkeypatch.setattr(
        "lens.domains.usage.service.install_frontend_log_handler",
        lambda *a, **k: None,
    )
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


def test_missing_extension_returns_default(svc: UsageService, monkeypatch: pytest.MonkeyPatch) -> None:
    import lens.provider_catalog as pc
    monkeypatch.setattr(pc, "_codex", None, raising=False)
    result = _run(svc.get_subscription_usage(UsageArgs(provider_id="codex-oauth"), _AppHandle()))
    assert result.available is False
    assert result.provider == "codex-oauth"
    assert "not installed" in (result.error or "")


def test_success_path_consumes_extension(svc: UsageService, monkeypatch: pytest.MonkeyPatch) -> None:
    import lens.provider_catalog as pc

    class _CC:
        @staticmethod
        def read_claude_code_credentials() -> dict[str, str]:
            return {"accessToken": "tok"}

        @staticmethod
        def fetch_usage(token: str) -> _Snapshot:
            assert token == "tok"
            return _Snapshot()

    monkeypatch.setattr(pc, "_cc", _CC, raising=False)
    result = _run(svc.get_subscription_usage(UsageArgs(provider_id="anthropic-oauth"), _AppHandle()))
    assert result.available is True
    assert result.provider == "anthropic-oauth"
    assert len(result.buckets) == 1
    assert result.buckets[0].label == "5h"
    assert result.buckets[0].utilization_pct == 42.0
    assert result.fetched_at is not None


def test_empty_provider_id_falls_back_to_active_profile(svc: UsageService, monkeypatch: pytest.MonkeyPatch) -> None:
    # No provider_id on the body → resolve from the active profile's provider.
    svc._test_store["active_profile_id"] = "prof-x"

    class _Store:
        def read_profile(self, pid: str) -> dict[str, str] | None:
            return {"provider": "gemini-oauth:flash"} if pid == "prof-x" else None

    monkeypatch.setattr("lens.domains.profiles.store.ProfileStore", _Store)
    import lens.provider_catalog as pc
    monkeypatch.setattr(pc, "_gemini", None, raising=False)

    result = _run(svc.get_subscription_usage(UsageArgs(provider_id=None), _AppHandle()))
    # Resolved provider_root == "gemini-oauth"; extension faked absent → default.
    assert result.provider == "gemini-oauth"
    assert result.available is False
