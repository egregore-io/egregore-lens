"""Health-cache TTL split (contract §2 hardening).

Why this exists: 2026-07-10, live under Owner — Lens ran on SwiftShader, the
GPU-process spin starved the machine, one health probe false-timed-out at 2s,
and the failure was cached for the full 10s TTL. Every nexus command in that
window failed "no healthy nexus gateway" while the gateway answered in ~2ms.
A failed probe must expire fast (_HEALTH_FAIL_TTL_S) so a single false
negative can't blank out commands for a whole healthy-TTL window.
"""

import asyncio

from lens_nexus_plugin import backend


class _Resp:
    def __init__(self, status_code: int) -> None:
        self.status_code = status_code


class _StubClient:
    """Stands in for httpx.AsyncClient; counts real probe attempts."""

    calls = 0
    status_code = 200

    def __init__(self, *args, **kwargs) -> None:
        pass

    async def __aenter__(self) -> "_StubClient":
        return self

    async def __aexit__(self, *exc) -> bool:
        return False

    async def get(self, url: str) -> _Resp:
        _StubClient.calls += 1
        return _Resp(_StubClient.status_code)


def _run(coro):
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


def _probe_at(monkeypatch, url: str, at: float) -> bool:
    monkeypatch.setattr(backend.time, "monotonic", lambda: at)
    return _run(backend._probe_gateway_health(url))


def test_failed_probe_expires_after_fail_ttl_not_full_ttl(monkeypatch):
    monkeypatch.setattr(backend.httpx, "AsyncClient", _StubClient)
    monkeypatch.setattr(backend, "_health_cache", {})
    _StubClient.calls = 0
    _StubClient.status_code = 503  # gateway looks down

    assert _probe_at(monkeypatch, "http://u", at=0.0) is False
    assert _StubClient.calls == 1

    # Inside the fail TTL: cached, no re-probe.
    assert _probe_at(monkeypatch, "http://u", at=backend._HEALTH_FAIL_TTL_S / 2) is False
    assert _StubClient.calls == 1

    # Past the fail TTL (but well inside the healthy TTL): gateway recovered —
    # the probe must retry and see it, not stay poisoned.
    _StubClient.status_code = 200
    at = backend._HEALTH_FAIL_TTL_S + 0.1
    assert at < backend._HEALTH_TTL_S
    assert _probe_at(monkeypatch, "http://u", at=at) is True
    assert _StubClient.calls == 2


def test_healthy_probe_cached_for_full_ttl(monkeypatch):
    monkeypatch.setattr(backend.httpx, "AsyncClient", _StubClient)
    monkeypatch.setattr(backend, "_health_cache", {})
    _StubClient.calls = 0
    _StubClient.status_code = 200

    assert _probe_at(monkeypatch, "http://u", at=0.0) is True
    assert _probe_at(monkeypatch, "http://u", at=backend._HEALTH_TTL_S - 0.1) is True
    assert _StubClient.calls == 1

    assert _probe_at(monkeypatch, "http://u", at=backend._HEALTH_TTL_S + 0.1) is True
    assert _StubClient.calls == 2


def test_concurrent_health_checks_share_one_probe(monkeypatch):
    monkeypatch.setattr(backend.httpx, "AsyncClient", _StubClient)
    monkeypatch.setattr(backend, "_health_cache", {})
    monkeypatch.setattr(backend, "_health_inflight", {})
    _StubClient.calls = 0
    _StubClient.status_code = 200

    async def concurrent():
        return await asyncio.gather(
            backend._probe_gateway_health("http://u"),
            backend._probe_gateway_health("http://u"),
            backend._probe_gateway_health("http://u"),
        )

    assert _run(concurrent()) == [True, True, True]
    assert _StubClient.calls == 1
