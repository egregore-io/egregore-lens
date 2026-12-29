"""Compatibility fallback between program-token and legacy local-operator Gateway auth."""
from __future__ import annotations

import asyncio
from collections import deque
import json
import logging
import struct
import sys
import time
from types import SimpleNamespace

import httpx
import pytest

from lens import program_identity as identity_api
from lens_nexus_plugin import backend as backend_module
from lens_nexus_plugin import daemon_ipc, program_authority
from lens_nexus_plugin.local_operator_auth import LinkAdminAuth, LocalOperatorAuth
from lens_nexus_plugin.recording_auth import (
    LocalAuthModeCache,
    LocalOperatorUnavailable,
    RecordingAuth,
    RecordingAuthScope,
    TransientAuthError,
)


GATEWAY = "http://127.0.0.1:19998"
NOW_MS = 1_000_000
REAL_PROBE_PROGRAM_AUTH = program_authority.probe_program_auth
REAL_DAEMON_CALLER = program_authority.daemon_caller


def _mint_payload(scopes: list[str], idx: int) -> dict:
    return {
        "tokenId": f"tid_{idx}",
        "familyId": f"fam_{idx}",
        "accessToken": f"acc_{idx}",
        "refreshToken": f"ref_{idx}",
        "expiresAt": NOW_MS + 900_000,
        "refreshExpiresAt": NOW_MS + 3_600_000,
        "scopes": scopes,
    }


def _scope(generation: str = "gen-1", gateway: str = GATEWAY) -> RecordingAuthScope:
    return RecordingAuthScope(gateway=gateway, source="storage", generation=generation)


async def _always_current() -> bool:
    return True


def _auth_owners(handler, cache: LocalAuthModeCache):
    def make_client():
        return httpx.AsyncClient(transport=httpx.MockTransport(handler), trust_env=False)

    common = dict(
        client_factory=make_client,
        now_ms=lambda: NOW_MS,
        monotonic=lambda: 100.0,
        auth_mode_cache=cache,
        local_gateway_check=lambda url: url.rstrip("/") == GATEWAY,
    )
    return (
        RecordingAuth(mint_attempts=deque(), **common),
        LocalOperatorAuth(mint_attempts=deque(), **common),
        LinkAdminAuth(mint_attempts=deque(), **common),
    )


@pytest.fixture(autouse=True)
def _clean_ipc_caches(monkeypatch):
    daemon_ipc.invalidate_operator_token()
    daemon_ipc.invalidate_daemon_caller_mode()
    monkeypatch.setattr(
        backend_module,
        "_gateway_discovery",
        lambda: {"url": GATEWAY, "pid": backend_module.os.getpid()},
    )
    yield
    daemon_ipc.invalidate_operator_token()
    daemon_ipc.invalidate_daemon_caller_mode()


@pytest.mark.asyncio
async def test_missing_sdk_falls_back_to_operator_token_once_per_boot(monkeypatch, tmp_path, caplog):
    """When the Nexus Python SDK is absent, all three local auth owners decide once per boot,
    log one line, and mint via x-nexus-operator-token without any loop."""
    monkeypatch.setenv("NEXUS_HOME", str(tmp_path))
    (tmp_path / "daemon-ipc-endpoint.json").write_text(
        json.dumps({"version": 1, "path": str(tmp_path / "d.sock"), "token": "ep", "daemonBootId": "boot-no-sdk"})
    )
    monkeypatch.setitem(sys.modules, "egregore.nexus.program", None)

    def _raise_import(**_kw):
        raise ImportError("No module named 'egregore.nexus.program'")

    monkeypatch.setattr(identity_api, "_connect", _raise_import)
    monkeypatch.setattr(program_authority, "probe_program_auth", REAL_PROBE_PROGRAM_AUTH)

    op_calls = [0]

    async def fake_fetch_op(*, force_refresh: bool = False, **_kw):
        op_calls[0] += 1
        return daemon_ipc.DaemonOperatorToken(
            token="nx_op_legacy", daemon_boot_id="boot-no-sdk", name="operator", project="default"
        )

    monkeypatch.setattr(daemon_ipc, "fetch_operator_token", fake_fetch_op)

    seen_headers: list[dict[str, str]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen_headers.append(dict(request.headers))
        assert request.headers.get("x-nexus-operator-token") == "nx_op_legacy"
        assert "x-nexus-program-token" not in request.headers
        scopes = json.loads(request.content)["scopes"]
        return httpx.Response(201, json=_mint_payload(scopes, len(seen_headers)))

    cache = LocalAuthModeCache()
    rec, ctrl, link = _auth_owners(handler, cache)
    caplog.set_level(logging.INFO, logger="lens_nexus_plugin.recording_auth")

    await rec.acquire(_scope(), _always_current)
    await ctrl.acquire(_scope(), _always_current)
    await link.acquire(_scope(), _always_current)

    assert len(seen_headers) == 3
    mode_logs = [r.message for r in caplog.records if "auth.local_gateway.mode" in r.message]
    assert len(mode_logs) == 1
    assert "mode=operator_token" in mode_logs[0]
    assert "reason=sdk_missing" in mode_logs[0]

    # typed_author also passes through cleanly without SDK when unsupported/missing
    author = await program_authority.typed_author(
        GATEWAY, {"verb": "dm"}, "hello", signed_in=False, action="human_send"
    )
    assert author.headers() == {}


@pytest.mark.asyncio
async def test_legacy_daemon_without_system_mint_falls_back_cleanly(monkeypatch, tmp_path, caplog):
    """An older Nexus daemon returning unknown-method for local.system.mint falls back once
    per boot to x-nexus-operator-token and legacy daemon IPC caller."""
    monkeypatch.setenv("NEXUS_HOME", str(tmp_path))
    sock = tmp_path / "legacy.sock"
    (tmp_path / "daemon-ipc-endpoint.json").write_text(
        json.dumps({
            "version": 1,
            "path": str(sock),
            "token": "ep",
            "daemonBootId": "boot-legacy",
            "createdAt": int(time.time() * 1000),
        })
    )

    def unsupported_mint(**_kw):
        err = RuntimeError("unknown daemon IPC query method: local.system.mint")
        err.code = "unavailable"
        raise err

    monkeypatch.setattr(identity_api, "_connect", unsupported_mint)
    monkeypatch.setattr(program_authority, "probe_program_auth", REAL_PROBE_PROGRAM_AUTH)
    monkeypatch.setattr(program_authority, "daemon_caller", REAL_DAEMON_CALLER)

    ipc_requests = []

    async def serve(reader, writer):
        size, = struct.unpack(">I", await reader.readexactly(4))
        req = json.loads(await reader.readexactly(size))
        ipc_requests.append(req)
        method = req["call"]["method"]
        if method == "local.operator.token":
            res = {"token": "nx_op_from_socket", "daemonBootId": "boot-legacy", "name": "operator", "project": "default"}
        else:
            res = {"name": "operator", "project": "default", "tier": "admin"}
        raw = json.dumps({"version": 1, "requestId": req["requestId"], "result": res}).encode()
        writer.write(struct.pack(">I", len(raw)) + raw)
        await writer.drain()
        writer.close()

    server = await asyncio.start_unix_server(serve, path=str(sock))
    try:
        caplog.set_level(logging.INFO)
        # 1. Legacy daemon IPC query works via one-shot legacy operator caller fallback
        who = await daemon_ipc.query_whoami(nexus_home=tmp_path)
        assert who["name"] == "operator"
        assert ipc_requests[-1]["caller"]["sessionId"] == "local-operator"

        # 2. Gateway token minting uses x-nexus-operator-token fetched over the same daemon socket
        headers_seen = []

        def handler(request: httpx.Request) -> httpx.Response:
            headers_seen.append(dict(request.headers))
            assert request.headers.get("x-nexus-operator-token") == "nx_op_from_socket"
            scopes = json.loads(request.content)["scopes"]
            return httpx.Response(201, json=_mint_payload(scopes, len(headers_seen)))

        cache = LocalAuthModeCache()
        rec, ctrl, link = _auth_owners(handler, cache)
        await rec.acquire(_scope(), _always_current)
        await ctrl.acquire(_scope(), _always_current)
        await link.acquire(_scope(), _always_current)

        assert len(headers_seen) == 3
        mode_logs = [r.message for r in caplog.records if "auth.local_gateway.mode" in r.message]
        assert len(mode_logs) == 1
        assert "reason=unsupported" in mode_logs[0]
    finally:
        server.close()
        await server.wait_closed()


@pytest.mark.asyncio
@pytest.mark.parametrize("session_unlocked,login_epoch", [(False, None), (True, "epoch-1")])
async def test_unregistered_unenforced_falls_back_without_hitting_403(
    monkeypatch, tmp_path, caplog, session_unlocked, login_epoch
):
    """When Nexus supports program identities, Lens is unregistered, and enforcement is off,
    Lens falls back directly to x-nexus-operator-token (once per boot, zero 403s)."""
    monkeypatch.setenv("NEXUS_HOME", str(tmp_path))
    (tmp_path / "daemon-ipc-endpoint.json").write_text(
        json.dumps({"version": 1, "path": str(tmp_path / "d.sock"), "token": "ep", "daemonBootId": "boot-unregistered"})
    )
    unregistered = SimpleNamespace(
        name="lens",
        agent_id="a_lens",
        session_id="sys_s_1",
        mint_id="m_1",
        daemon_boot_id="boot-unregistered",
        kind="system",
        tier="system",
        content_changed=False,
        delegation_scope=None,
        delegation_drop_reason="unregistered",
        operator_session_unlocked=session_unlocked,
        operator_login_epoch=login_epoch,
        enforce_operator_login_proof=False,
        status="plain",
    )
    probe_calls = [0]

    def fake_connect(**_kw):
        probe_calls[0] += 1
        return unregistered

    monkeypatch.setattr(identity_api, "_connect", fake_connect)
    monkeypatch.setattr(program_authority, "probe_program_auth", REAL_PROBE_PROGRAM_AUTH)

    async def fake_fetch_op(*, force_refresh: bool = False, **_kw):
        return daemon_ipc.DaemonOperatorToken(
            token="nx_op_fallback", daemon_boot_id="boot-unregistered", name="operator", project="default"
        )

    monkeypatch.setattr(daemon_ipc, "fetch_operator_token", fake_fetch_op)

    reqs = []

    def handler(request: httpx.Request) -> httpx.Response:
        reqs.append(request)
        assert request.headers.get("x-nexus-operator-token") == "nx_op_fallback"
        assert "x-nexus-program-token" not in request.headers
        scopes = json.loads(request.content)["scopes"]
        return httpx.Response(201, json=_mint_payload(scopes, len(reqs)))

    cache = LocalAuthModeCache()
    rec, ctrl, link = _auth_owners(handler, cache)
    caplog.set_level(logging.INFO, logger="lens_nexus_plugin.recording_auth")

    await rec.acquire(_scope(), _always_current)
    await ctrl.acquire(_scope(), _always_current)
    await link.acquire(_scope(), _always_current)

    assert probe_calls[0] == 1
    assert len(reqs) == 3
    mode_logs = [r.message for r in caplog.records if "auth.local_gateway.mode" in r.message]
    assert len(mode_logs) == 1
    assert "mode=operator_token" in mode_logs[0]
    assert "reason=unregistered" in mode_logs[0]


@pytest.mark.asyncio
async def test_unenforced_gateway_403_falls_back_once_and_does_not_loop(monkeypatch, tmp_path, caplog):
    """If Lens is delegated with enforcement off and Gateway still returns 403 on the program
    token, fall back once to x-nexus-operator-token and cache the decision for this boot."""
    monkeypatch.setenv("NEXUS_HOME", str(tmp_path))
    (tmp_path / "daemon-ipc-endpoint.json").write_text(
        json.dumps({"version": 1, "path": str(tmp_path / "d.sock"), "token": "ep", "daemonBootId": "boot-403"})
    )

    async def probe_unenforced(_home=None):
        return program_authority.ProgramAuthProbe(
            mode="program", reason="delegated", boot_id="boot-403", enforced=False
        )

    monkeypatch.setattr(program_authority, "probe_program_auth", probe_unenforced)

    async def fake_fetch_op(*, force_refresh: bool = False, **_kw):
        return daemon_ipc.DaemonOperatorToken(
            token="nx_op_after_403", daemon_boot_id="boot-403", name="operator", project="default"
        )

    monkeypatch.setattr(daemon_ipc, "fetch_operator_token", fake_fetch_op)

    program_posts = [0]
    operator_posts = [0]

    def handler(request: httpx.Request) -> httpx.Response:
        if "x-nexus-program-token" in request.headers:
            program_posts[0] += 1
            return httpx.Response(403, json={"error": {"code": "forbidden", "message": "requires admin tier"}})
        assert request.headers.get("x-nexus-operator-token") == "nx_op_after_403"
        operator_posts[0] += 1
        scopes = json.loads(request.content)["scopes"]
        return httpx.Response(201, json=_mint_payload(scopes, operator_posts[0]))

    cache = LocalAuthModeCache()
    rec, ctrl, link = _auth_owners(handler, cache)
    caplog.set_level(logging.INFO, logger="lens_nexus_plugin.recording_auth")

    await rec.acquire(_scope(), _always_current)
    await ctrl.acquire(_scope(), _always_current)
    await link.acquire(_scope(), _always_current)

    assert program_posts[0] == 1
    assert operator_posts[0] == 3
    mode_logs = [r.message for r in caplog.records if "auth.local_gateway.mode" in r.message]
    assert len(mode_logs) == 1
    assert "reason=gateway_refused_403" in mode_logs[0]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "drop_reason,expected_phrase",
    [
        ("unregistered", "Settings -> Nexus"),
        ("operator_session_locked", "locked"),
    ],
)
async def test_enforced_refuses_without_operator_token_detour_and_gives_plain_guidance(
    monkeypatch, tmp_path, drop_reason, expected_phrase
):
    """When enforcement is on and Lens is not registered/unlocked, never fall back to
    x-nexus-operator-token and surface a plain sentence telling the user what to do."""
    monkeypatch.setenv("NEXUS_HOME", str(tmp_path))
    (tmp_path / "daemon-ipc-endpoint.json").write_text(
        json.dumps({"version": 1, "path": str(tmp_path / "d.sock"), "token": "ep", "daemonBootId": "boot-enf"})
    )
    info = SimpleNamespace(
        name="lens",
        agent_id="a_lens",
        session_id="sys_s_1",
        mint_id="m_1",
        daemon_boot_id="boot-enf",
        kind="system",
        tier="system",
        content_changed=False,
        delegation_scope=None,
        delegation_drop_reason=drop_reason,
        operator_session_unlocked=False,
        operator_login_epoch="ep1" if drop_reason == "operator_session_locked" else None,
        enforce_operator_login_proof=True,
        status="plain",
    )
    monkeypatch.setattr(identity_api, "_connect", lambda **_kw: info)
    monkeypatch.setattr(program_authority, "probe_program_auth", REAL_PROBE_PROGRAM_AUTH)

    async def forbidden_fetch_op(**_kw):
        raise AssertionError("fetch_operator_token must never be called when enforced")

    monkeypatch.setattr(daemon_ipc, "fetch_operator_token", forbidden_fetch_op)

    def forbidden_http(_req):
        raise AssertionError("no HTTP token exchange may run when enforced refusal is known")

    cache = LocalAuthModeCache()
    rec, _ctrl, _link = _auth_owners(forbidden_http, cache)
    with pytest.raises(TransientAuthError) as exc:
        await rec.acquire(_scope(), _always_current)
    msg = str(exc.value)
    assert expected_phrase in msg
    assert "403" not in msg


@pytest.mark.asyncio
async def test_daemon_restart_re_evaluates_auth_mode_and_upgrades_to_program_token(monkeypatch, tmp_path):
    """When daemonBootId changes (Nexus restart), the cached fallback clears and Lens
    immediately uses x-nexus-program-token once registered and delegated."""
    monkeypatch.setenv("NEXUS_HOME", str(tmp_path))
    ep_file = tmp_path / "daemon-ipc-endpoint.json"
    ep_file.write_text(
        json.dumps({"version": 1, "path": str(tmp_path / "d.sock"), "token": "ep", "daemonBootId": "boot-1"})
    )
    state = {"boot": "boot-1", "delegated": False}

    async def dynamic_probe(_home=None):
        if not state["delegated"]:
            return program_authority.ProgramAuthProbe(
                mode="operator_fallback", reason="unregistered", boot_id=state["boot"], enforced=False
            )
        return program_authority.ProgramAuthProbe(
            mode="program", reason="delegated", boot_id=state["boot"], enforced=False
        )

    monkeypatch.setattr(program_authority, "probe_program_auth", dynamic_probe)

    async def fake_fetch_op(*, force_refresh: bool = False, **_kw):
        return daemon_ipc.DaemonOperatorToken(
            token="nx_op_b1", daemon_boot_id=state["boot"], name="operator", project="default"
        )

    monkeypatch.setattr(daemon_ipc, "fetch_operator_token", fake_fetch_op)

    headers_seen = []

    def handler(request: httpx.Request) -> httpx.Response:
        headers_seen.append(dict(request.headers))
        scopes = json.loads(request.content)["scopes"]
        return httpx.Response(201, json=_mint_payload(scopes, len(headers_seen)))

    cache = LocalAuthModeCache()
    rec, ctrl, _link = _auth_owners(handler, cache)

    await rec.acquire(_scope("g1"), _always_current)
    assert headers_seen[-1].get("x-nexus-operator-token") == "nx_op_b1"

    # Simulate Nexus restart with Lens now registered & delegated
    state["boot"] = "boot-2"
    state["delegated"] = True
    ep_file.write_text(
        json.dumps({"version": 1, "path": str(tmp_path / "d.sock"), "token": "ep", "daemonBootId": "boot-2"})
    )
    ctrl.note_daemon_boot_changed("boot-1")
    ctrl.note_daemon_boot_changed("boot-2")

    await ctrl.acquire(_scope("g1"), _always_current)
    assert headers_seen[-1].get("x-nexus-program-token") == "nx_sys_test_lens"
    assert "x-nexus-operator-token" not in headers_seen[-1]


@pytest.mark.asyncio
async def test_unproven_local_port_never_receives_fallback_operator_token(monkeypatch):
    """Another listener on a different loopback port receives neither program nor operator token."""
    async def probe_fallback(_home=None):
        return program_authority.ProgramAuthProbe(
            mode="operator_fallback", reason="sdk_missing", boot_id="boot-1", enforced=False
        )

    monkeypatch.setattr(program_authority, "probe_program_auth", probe_fallback)

    async def forbidden_fetch_op(**_kw):
        raise AssertionError("fetch_operator_token must not run for an unproven gateway")

    monkeypatch.setattr(daemon_ipc, "fetch_operator_token", forbidden_fetch_op)

    def forbidden_http(_req):
        raise AssertionError("HTTP must not run for an unproven gateway")

    cache = LocalAuthModeCache()
    rec, _ctrl, _link = _auth_owners(forbidden_http, cache)
    with pytest.raises(LocalOperatorUnavailable):
        await rec.acquire(_scope(gateway="http://127.0.0.1:29999"), _always_current)
