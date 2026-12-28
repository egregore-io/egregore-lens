"""Health-cache TTL split (contract §2 hardening).

Why this exists: live under Operator — Lens ran on SwiftShader, the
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

    assert _probe_at(monkeypatch, "http://127.0.0.1:4100", at=0.0) is False
    assert _StubClient.calls == 1

    # Inside the fail TTL: cached, no re-probe.
    assert _probe_at(monkeypatch, "http://127.0.0.1:4100", at=backend._HEALTH_FAIL_TTL_S / 2) is False
    assert _StubClient.calls == 1

    # Past the fail TTL (but well inside the healthy TTL): gateway recovered —
    # the probe must retry and see it, not stay poisoned.
    _StubClient.status_code = 200
    at = backend._HEALTH_FAIL_TTL_S + 0.1
    assert at < backend._HEALTH_TTL_S
    assert _probe_at(monkeypatch, "http://127.0.0.1:4100", at=at) is True
    assert _StubClient.calls == 2


def test_healthy_probe_cached_for_full_ttl(monkeypatch):
    monkeypatch.setattr(backend.httpx, "AsyncClient", _StubClient)
    monkeypatch.setattr(backend, "_health_cache", {})
    _StubClient.calls = 0
    _StubClient.status_code = 200

    assert _probe_at(monkeypatch, "http://127.0.0.1:4100", at=0.0) is True
    assert _probe_at(monkeypatch, "http://127.0.0.1:4100", at=backend._HEALTH_TTL_S - 0.1) is True
    assert _StubClient.calls == 1

    assert _probe_at(monkeypatch, "http://127.0.0.1:4100", at=backend._HEALTH_TTL_S + 0.1) is True
    assert _StubClient.calls == 2


def test_concurrent_health_checks_share_one_probe(monkeypatch):
    monkeypatch.setattr(backend.httpx, "AsyncClient", _StubClient)
    monkeypatch.setattr(backend, "_health_cache", {})
    monkeypatch.setattr(backend, "_health_inflight", {})
    _StubClient.calls = 0
    _StubClient.status_code = 200

    async def concurrent():
        return await asyncio.gather(
            backend._probe_gateway_health("http://127.0.0.1:4100"),
            backend._probe_gateway_health("http://127.0.0.1:4100"),
            backend._probe_gateway_health("http://127.0.0.1:4100"),
        )

    assert _run(concurrent()) == [True, True, True]
    assert _StubClient.calls == 1


def test_single_timeout_on_healthy_gateway_keeps_connection_until_second_timeout(monkeypatch):
    class _FlakyClient:
        mode = "ok"
        calls = 0

        def __init__(self, *args, **kwargs) -> None:
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *exc) -> bool:
            return False

        async def get(self, url: str):
            _FlakyClient.calls += 1
            if _FlakyClient.mode == "timeout":
                raise backend.httpx.ReadTimeout("slow health")
            if _FlakyClient.mode == "connect_error":
                raise backend.httpx.ConnectError("refused")
            return _Resp(200)

    monkeypatch.setattr(backend.httpx, "AsyncClient", _FlakyClient)
    monkeypatch.setattr(backend, "_health_cache", {})
    monkeypatch.setattr(backend, "_health_consecutive_timeouts", {})
    monkeypatch.setattr(backend, "_health_inflight", {})

    # Healthy first.
    assert _probe_at(monkeypatch, "http://127.0.0.1:4100", at=0.0) is True
    # One slow answer after TTL expires: keep connection (True), do not drop screen.
    _FlakyClient.mode = "timeout"
    assert _probe_at(monkeypatch, "http://127.0.0.1:4100", at=backend._HEALTH_TTL_S + 1.0) is True
    # Second consecutive timeout confirms it is actually unresponsive.
    assert _probe_at(monkeypatch, "http://127.0.0.1:4100", at=2 * backend._HEALTH_TTL_S + 2.0) is False

    # Recover, then a real connection error drops immediately without grace.
    _FlakyClient.mode = "ok"
    assert _probe_at(monkeypatch, "http://127.0.0.1:4100", at=3 * backend._HEALTH_TTL_S + 3.0) is True
    _FlakyClient.mode = "connect_error"
    assert _probe_at(monkeypatch, "http://127.0.0.1:4100", at=4 * backend._HEALTH_TTL_S + 4.0) is False


def test_live_ws_url_bypasses_redundant_health_probe():
    probe_calls = 0

    async def failing_probe(url: str) -> bool:
        nonlocal probe_calls
        probe_calls += 1
        return False

    resolved = _run(
        backend.resolve_gateway_url(
            env_url=None,
            stored_url=None,
            discovery={"url": "http://127.0.0.1:4100", "pid": 12345},
            legacy_url=None,
            live_url="http://127.0.0.1:4100",
            probe=failing_probe,
            pid_alive=lambda _pid: True,
        )
    )
    assert resolved == ("http://127.0.0.1:4100", "discovery")
    assert probe_calls == 0
