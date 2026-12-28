"""Gateway set in Nexus settings always wins over launch env, persists
across restarts, never re-applies LENS_NEXUS_GATEWAY_URL over user choice, and
keeps every bearer strictly bound to the Gateway it belongs to.
"""

from __future__ import annotations

import asyncio
import json
import os
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest

_REAL_ASYNC_CLIENT = httpx.AsyncClient

import lens_nexus_plugin.backend as backend_module
from lens.plugin.host import _Storage
from lens_nexus.config import resolve_gateway
from lens_nexus_plugin.backend import (
    NexusBackend,
    _GatewayOffline,
    resolve_gateway_url,
)
from lens_nexus_plugin.bridge_models import NexusSetGatewayUrlArgs


ENV_GW = "http://127.0.0.1:4199"
USER_GW = "http://127.0.0.1:4100"
OTHER_GW = "http://127.0.0.1:4200"


def _run(coro):
    return asyncio.run(coro)


def _mock_gateway_http(monkeypatch, *, healthy_urls: set[str], seen_requests: list[tuple[str, str | None]] | None = None):
    def handler(request: httpx.Request) -> httpx.Response:
        origin = f"{request.url.scheme}://{request.url.netloc.decode('ascii')}"
        if seen_requests is not None:
            seen_requests.append((str(request.url), request.headers.get("authorization")))
        if origin not in healthy_urls:
            raise httpx.ConnectError(f"refused: {origin}")
        if request.url.path == "/api/v1/health":
            return httpx.Response(200, json={"status": "ok"})
        if request.url.path == "/api/v1/capabilities":
            return httpx.Response(200, json={"version": 3})
        return httpx.Response(404, json={})

    def factory(**kwargs):
        kwargs["transport"] = httpx.MockTransport(handler)
        return _REAL_ASYNC_CLIENT(**kwargs)

    monkeypatch.setattr(backend_module.httpx, "AsyncClient", factory)
    backend_module._health_cache.clear()


def _make_backend(storage_path: Path) -> NexusBackend:
    host = SimpleNamespace(storage=_Storage(storage_path))
    return NexusBackend(host)


def test_connect_in_settings_wins_over_env_and_persists_across_restart(monkeypatch, tmp_path):
    """Exact acceptance flow: Lens starts with LENS_NEXUS_GATEWAY_URL=:4199,
    user enters http://127.0.0.1:4100 and presses Connect; it connects to :4100
    immediately and stays on :4100 after a restart with the env var still set."""
    storage_path = tmp_path / "plugins" / "lens.nexus" / "storage.json"
    monkeypatch.setenv("NEXUS_HOME", str(tmp_path / "empty-nexus-home"))
    monkeypatch.setenv("LENS_CONFIG_DIR", str(tmp_path / "empty-lens-config"))
    monkeypatch.setenv("LENS_NEXUS_GATEWAY_URL", ENV_GW)
    monkeypatch.delenv("LENS_NEXUS_BEARER", raising=False)
    _mock_gateway_http(monkeypatch, healthy_urls={ENV_GW, USER_GW})

    # First run (no user choice yet): env acts as first-run default.
    first = _make_backend(storage_path)
    assert _run(first._resolve_gateway()) == (ENV_GW, "env")
    first_status = _run(first.status(None, None))
    assert first_status.connected is True
    assert first_status.gateway_url == ENV_GW

    # User enters http://127.0.0.1:4100 and clicks Connect.
    saved = _run(first.set_gateway_url(NexusSetGatewayUrlArgs(url=USER_GW), object()))
    assert saved == {"ok": True, "url": USER_GW, "source": "storage"}
    assert _run(first._resolve_gateway()) == (USER_GW, "storage")
    assert first._configured_gateway() == USER_GW
    connected_status = _run(first.status(None, None))
    assert connected_status.connected is True
    assert connected_status.gateway_url == USER_GW

    # Full restart into a brand-new backend reading persisted storage.json,
    # while LENS_NEXUS_GATEWAY_URL=:4199 is STILL in the launch environment.
    restarted = _make_backend(storage_path)
    assert _run(restarted._resolve_gateway()) == (USER_GW, "storage")
    assert restarted._configured_gateway() == USER_GW
    restarted_status = _run(restarted.status(None, None))
    assert restarted_status.connected is True
    assert restarted_status.gateway_url == USER_GW


def test_env_var_never_reapplied_when_stored_choice_is_unhealthy(monkeypatch, tmp_path):
    """If the user's chosen Gateway is temporarily unreachable on restart,
    LENS_NEXUS_GATEWAY_URL must NOT silently hijack back to the launch env URL."""
    storage_path = tmp_path / "plugins" / "lens.nexus" / "storage.json"
    monkeypatch.setenv("NEXUS_HOME", str(tmp_path / "empty-nexus-home"))
    monkeypatch.setenv("LENS_CONFIG_DIR", str(tmp_path / "empty-lens-config"))
    monkeypatch.setenv("LENS_NEXUS_GATEWAY_URL", ENV_GW)
    monkeypatch.delenv("LENS_NEXUS_BEARER", raising=False)
    _mock_gateway_http(monkeypatch, healthy_urls={ENV_GW, USER_GW})

    first = _make_backend(storage_path)
    _run(first.set_gateway_url(NexusSetGatewayUrlArgs(url=USER_GW), object()))

    # Now user's chosen gateway (:4100) goes down while env gateway (:4199) is healthy.
    _mock_gateway_http(monkeypatch, healthy_urls={ENV_GW})
    restarted = _make_backend(storage_path)
    with pytest.raises(_GatewayOffline) as exc:
        _run(restarted._resolve_gateway())
    assert exc.value.offline_gateway_url == USER_GW


def test_auto_detect_clears_manual_without_reapplying_env_across_restart(monkeypatch, tmp_path):
    """Clicking Auto-detect clears the manual URL and switches to discovery;
    LENS_NEXUS_GATEWAY_URL must not re-apply over Auto-detect now or after restart."""
    storage_path = tmp_path / "plugins" / "lens.nexus" / "storage.json"
    nexus_home = tmp_path / "nexus-home"
    nexus_home.mkdir()
    (nexus_home / "gateway.json").write_text(json.dumps({"url": USER_GW, "pid": os.getpid()}))
    monkeypatch.setenv("NEXUS_HOME", str(nexus_home))
    monkeypatch.setenv("LENS_CONFIG_DIR", str(tmp_path / "empty-lens-config"))
    monkeypatch.setenv("LENS_NEXUS_GATEWAY_URL", ENV_GW)
    monkeypatch.delenv("LENS_NEXUS_BEARER", raising=False)
    _mock_gateway_http(monkeypatch, healthy_urls={ENV_GW, USER_GW})

    first = _make_backend(storage_path)
    assert _run(first._resolve_gateway()) == (ENV_GW, "env")

    # User clicks Auto-detect -> env var must no longer win.
    cleared = _run(first.set_gateway_url(NexusSetGatewayUrlArgs(url=None), object()))
    assert cleared == {"ok": True, "url": None, "source": "auto"}
    assert _run(first._resolve_gateway()) == (USER_GW, "discovery")
    assert first._configured_gateway() == USER_GW

    # Survives restart with LENS_NEXUS_GATEWAY_URL still present.
    restarted = _make_backend(storage_path)
    assert _run(restarted._resolve_gateway()) == (USER_GW, "discovery")
    assert restarted._configured_gateway() == USER_GW


def test_bearer_stays_bound_to_its_gateway_after_switching_away_from_env(monkeypatch, tmp_path):
    """Switching from env gateway (:4199) to user gateway (:4100) must never send
    :4199's env bearer to :4100, and must preserve a bearer bound to :4100."""
    storage_path = tmp_path / "plugins" / "lens.nexus" / "storage.json"
    monkeypatch.setenv("NEXUS_HOME", str(tmp_path / "empty-nexus-home"))
    monkeypatch.setenv("LENS_CONFIG_DIR", str(tmp_path / "empty-lens-config"))
    monkeypatch.setenv("LENS_NEXUS_GATEWAY_URL", ENV_GW)
    monkeypatch.setenv("LENS_NEXUS_BEARER", "tok_env_4199")
    seen: list[tuple[str, str | None]] = []
    _mock_gateway_http(monkeypatch, healthy_urls={ENV_GW, USER_GW, OTHER_GW}, seen_requests=seen)

    backend = _make_backend(storage_path)
    # On first-run env gateway, env bearer applies to :4199 only.
    assert backend._configured_bearer(ENV_GW) == "tok_env_4199"
    assert backend._configured_bearer(USER_GW) is None

    # Switch to :4100 via Connect: while LENS_NEXUS_BEARER is set for :4199 it
    # is the sole credential source — mismatch fails closed with a clear error
    # and zero HTTP requests (never leaking :4199's env bearer or falling back
    # to a stored bearer for :4100).
    _run(backend.set_gateway_url(NexusSetGatewayUrlArgs(url=USER_GW), object()))
    seen.clear()
    status_4100 = _run(backend.status(None, None))
    assert status_4100.write_authenticated is False
    assert "LENS_NEXUS_GATEWAY_URL" in (status_4100.error or "")
    assert seen == []

    backend._host.storage.set("bearer", "tok_stored_4100")
    backend._host.storage.set("bearerGatewayUrl", USER_GW)
    assert backend._configured_bearer(USER_GW) is None
    assert backend._configured_bearer(ENV_GW) == "tok_env_4199"
    assert backend._configured_bearer(OTHER_GW) is None

    # Once LENS_NEXUS_BEARER is unset, the stored bearer bound to :4100 works
    # on :4100 and does NOT apply to :4199 or :4200.
    monkeypatch.delenv("LENS_NEXUS_BEARER")
    assert backend._configured_bearer(USER_GW) == "tok_stored_4100"
    assert backend._configured_bearer(ENV_GW) is None
    assert backend._configured_bearer(OTHER_GW) is None


def test_pure_resolvers_manual_beats_env_and_never_falls_back_to_env(tmp_path):
    async def all_healthy(_url: str) -> bool:
        return True

    async def user_dead(url: str) -> bool:
        return url != USER_GW

    assert _run(
        resolve_gateway_url(
            env_url=ENV_GW,
            stored_url=USER_GW,
            discovery={},
            legacy_url=None,
            probe=all_healthy,
            pid_alive=lambda _pid: True,
        )
    ) == (USER_GW, "storage")

    with pytest.raises(_GatewayOffline) as exc:
        _run(
            resolve_gateway_url(
                env_url=ENV_GW,
                stored_url=USER_GW,
                discovery={},
                legacy_url=None,
                probe=user_dead,
                pid_alive=lambda _pid: True,
            )
        )
    assert exc.value.offline_gateway_url == USER_GW

    portable = _run(
        resolve_gateway(
            env_url=ENV_GW,
            manual_url=USER_GW,
            nexus_home=tmp_path,
            legacy_url=None,
            probe=all_healthy,
            pid_alive=lambda _pid: True,
        )
    )
    assert (portable.url, portable.source) == (USER_GW, "manual")
