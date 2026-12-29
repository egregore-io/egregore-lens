"""Proactive local-operator bearer refresh, live auth.refresh frame, and cursor_reset emission."""

from __future__ import annotations

import asyncio
from collections import deque
import json
from types import SimpleNamespace

import httpx

from lens_nexus_plugin import backend as backend_module
from lens_nexus_plugin import local_operator_auth, recording_auth
from lens_nexus_plugin.projections.observe import ObserveReader, _ResumeCursorRejectedError
from lens_nexus_plugin.tests.program_identity import ProgramIdentity, install_program_identity


GATEWAY = "http://127.0.0.1:4100"
SCOPES = list(local_operator_auth.CONTROL_SCOPES)
REAL_CLIENT = httpx.AsyncClient


def test_proactive_bearer_refresh_rotates_active_observer_before_expiry(monkeypatch, tmp_path):
    monkeypatch.setattr(backend_module, "_legacy_config_path", lambda: tmp_path / "absent.json")
    monkeypatch.setattr(
        backend_module,
        "_gateway_discovery",
        lambda: {"url": GATEWAY, "pid": backend_module.os.getpid()},
    )
    monkeypatch.setattr(recording_auth, "_MINT_ATTEMPTS", deque())
    monkeypatch.setattr(local_operator_auth, "_CONTROL_MINT_ATTEMPTS", deque())
    monkeypatch.setattr(local_operator_auth, "_LINK_ADMIN_MINT_ATTEMPTS", deque())

    clock = [1_000_000]
    refresh_calls = [0]
    values: dict[str, object] = {}
    backend = backend_module.NexusBackend(
        SimpleNamespace(
            storage=SimpleNamespace(
                get=lambda key, *_args: values.get(key),
                set=lambda key, val: values.__setitem__(key, val)
                if val is not None
                else values.pop(key, None),
            )
        )
    )
    backend._control_auth._now_ms = lambda: clock[0]

    async def resolve():
        return (GATEWAY, "storage")

    monkeypatch.setattr(backend, "_resolve_gateway", resolve)

    from lens_nexus_plugin import daemon_ipc

    async def _fake_ipc(**_kwargs):
        return ProgramIdentity(
            token="nx_sys_test",
            daemon_boot_id="boot-test",
            name="operator",
            project="test-project",
        )

    install_program_identity(monkeypatch, _fake_ipc)

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/api/v1/auth/tokens":
            return httpx.Response(
                201,
                json={
                    "tokenId": "tok-1",
                    "familyId": "fam-1",
                    "accessToken": "access-token-1",
                    "refreshToken": "refresh-token-1",
                    "expiresAt": clock[0] + 900_000,
                    "refreshExpiresAt": 1_000_000 + 3_600_000,
                    "scopes": SCOPES,
                },
            )
        if request.url.path == "/api/v1/auth/tokens/refresh":
            refresh_calls[0] += 1
            return httpx.Response(
                201,
                json={
                    "tokenId": f"tok-{refresh_calls[0] + 1}",
                    "familyId": "fam-1",
                    "accessToken": f"access-token-{refresh_calls[0] + 1}",
                    "refreshToken": f"refresh-token-{refresh_calls[0] + 1}",
                    "expiresAt": clock[0] + 900_000,
                    "refreshExpiresAt": 1_000_000 + 3_600_000,
                    "scopes": SCOPES,
                },
            )
        return httpx.Response(200, json={"ok": True})

    monkeypatch.setattr(
        httpx,
        "AsyncClient",
        lambda **kwargs: REAL_CLIENT(**{**kwargs, "transport": httpx.MockTransport(handler)}),
    )

    class _FakeObserver:
        def __init__(self):
            self._base_url = GATEWAY
            self._headers = {"Authorization": "Bearer access-token-1"}

        def update_headers(self, headers):
            self._headers = dict(headers)

        def stop(self):
            pass

    observer = _FakeObserver()

    async def exercise():
        await backend._resolve_client_snapshot()
        assert backend._control_auth_proactive_timer is not None
        gen = backend._session_source_generation
        scope = backend._control_scope
        assert scope is not None

        # Without active streams, timer firing does not needlessly refresh.
        backend._on_proactive_control_auth_timer(scope, gen)
        await asyncio.sleep(0)
        assert refresh_calls[0] == 0

        # With an active ObserveReader, firing before expiry proactively rotates headers.
        backend._observers._readers[("local", GATEWAY, "s_coordinator")] = observer
        clock[0] += 840_000  # 14m00s elapsed (60s before 15m expiry)
        backend._on_proactive_control_auth_timer(scope, gen)
        for _ in range(20):
            if refresh_calls[0] == 1 and observer._headers.get("Authorization") == "Bearer access-token-2":
                break
            await asyncio.sleep(0.01)

        assert refresh_calls[0] == 1
        assert observer._headers.get("Authorization") == "Bearer access-token-2"
        assert backend._session_source_generation == gen
        assert backend._control_auth_proactive_timer is not None

        backend.close()
        assert backend._control_auth_proactive_timer is None

    asyncio.run(exercise())


def test_observe_reader_pushes_inband_auth_refresh_and_handles_ack():
    reader = ObserveReader(
        GATEWAY,
        {"Authorization": "Bearer tok-1"},
        "coordinator",
    )
    reader._last_connect_bearer = "tok-1"
    sent: list[dict] = []

    class _FakeWs:
        async def send_str(self, data: str) -> None:
            sent.append(json.loads(data))
            reader._stop.set()

    async def exercise():
        reader.update_headers({"Authorization": "Bearer tok-2"})
        await reader._send_inputs(_FakeWs(), require_binding=False)

    asyncio.run(exercise())

    assert sent == [{"t": "auth.refresh", "bearer": "tok-2"}]
    assert reader._inflight_auth_refresh_bearer == "tok-2"

    reader._stop.clear()
    reader._consume_message(json.dumps({"t": "auth.refresh.ack"}))
    assert reader._last_connect_bearer == "tok-2"
    assert reader._inflight_auth_refresh_bearer is None

    reader._inflight_auth_refresh_bearer = "tok-3"
    reader._consume_message(json.dumps({"t": "auth.refresh.err", "error": "expired"}))
    assert reader._last_connect_bearer == "tok-2"
    assert reader._inflight_auth_refresh_bearer is None


def test_observe_reader_emits_cursor_reset_on_resume_cursor_rejected():
    mutations: list[dict] = []
    reader = ObserveReader(
        GATEWAY,
        {},
        "coordinator",
        on_mutation=mutations.append,
    )
    calls = [0]

    async def fake_ws_once():
        calls[0] += 1
        if calls[0] == 1:
            raise _ResumeCursorRejectedError("resume cursor rejected by gateway; reattaching without afterId")
        reader._stop.set()

    reader._run_ws_once = fake_ws_once  # type: ignore[method-assign]
    asyncio.run(reader._run_live_connections())

    assert any(m.get("op") == "cursor_reset" for m in mutations)


def test_cursorless_resync_emits_cursor_reset_and_clears_dedupe_caches():
    from lens_nexus_plugin.projections.observe import _RecordingTurn

    mutations: list[dict] = []
    reader = ObserveReader(
        GATEWAY,
        {},
        "coordinator",
        on_mutation=mutations.append,
    )
    reader._ws_sent_after_id = False
    reader._settled_messages.add("m-1")
    reader._settled_tools.add("tool-1")
    reader._seen_event_keys.add("ev-1")

    reader._consume_message(
        json.dumps({
            "type": "CUSTOM",
            "name": "nexus.session.resync",
            "value": {"reason": "empty_ring"},
        })
    )

    assert any(m.get("op") == "cursor_reset" for m in mutations)
    assert reader._settled_messages == set()
    assert reader._settled_tools == set()
    assert reader._seen_event_keys == set()

    turn = _RecordingTurn()
    turn.consume({
        "type": "TEXT_MESSAGE_START",
        "messageId": "m-origin",
        "role": "user",
        "streamEventId": 10,
        "timestamp": 1000,
        "turnOrigin": "scheduled",
        "isMeta": True,
        "wakeupSource": "cron",
    })
    rows, _ = turn.consume({
        "type": "TEXT_MESSAGE_END",
        "messageId": "m-origin",
        "streamEventId": 11,
        "timestamp": 1001,
    })
    assert len(rows) == 1
    assert rows[0]["turnOrigin"] == "scheduled"
    assert rows[0]["isMeta"] is True
    assert rows[0]["wakeupSource"] == "cron"
