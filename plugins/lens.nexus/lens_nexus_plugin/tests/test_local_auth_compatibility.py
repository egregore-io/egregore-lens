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
from lens_nexus_plugin.bridge_models import NexusDmArgs
from lens_nexus_plugin.local_operator_auth import LinkAdminAuth, LocalOperatorAuth
from lens_nexus_plugin.program_authority import OperatorKeyLocked, ProgramUnavailable
from lens_nexus_plugin.recording_auth import (
    LocalAuthModeCache,
    LocalOperatorUnavailable,
    RecordingAuth,
    RecordingAuthScope,
    TransientAuthError,
)


GATEWAY = "http://127.0.0.1:19998"
REMOTE_GATEWAY = "https://remote.example.test"
NOW_MS = 1_000_000
REAL_PROBE_PROGRAM_AUTH = program_authority.probe_program_auth
REAL_DAEMON_CALLER = program_authority.daemon_caller
REAL_OPERATOR_PROOF = program_authority.operator_proof
REAL_PROGRAM_TOKEN = program_authority.program_token


def _mint_payload(scopes: list[str], idx: int, *, now_ms: int | None = None) -> dict:
    base = NOW_MS if now_ms is None else now_ms
    return {
        "tokenId": f"tid_{idx}",
        "familyId": f"fam_{idx}",
        "accessToken": f"acc_{idx}",
        "refreshToken": f"ref_{idx}",
        "expiresAt": base + 900_000,
        "refreshExpiresAt": base + 3_600_000,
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


def _write_endpoint(home, sock_path, boot_id: str) -> None:
    (home / "daemon-ipc-endpoint.json").write_text(
        json.dumps({
            "version": 1,
            "path": str(sock_path),
            "token": "ep",
            "daemonBootId": boot_id,
            "createdAt": int(time.time() * 1000),
        })
    )


async def _start_ipc_server(sock_path, responder):
    async def serve(reader, writer):
        size, = struct.unpack(">I", await reader.readexactly(4))
        req = json.loads(await reader.readexactly(size))
        reply = responder(req)
        raw = json.dumps({"version": 1, "requestId": req["requestId"], **reply}).encode()
        writer.write(struct.pack(">I", len(raw)) + raw)
        await writer.drain()
        writer.close()

    return await asyncio.start_unix_server(serve, path=str(sock_path))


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
async def test_missing_sdk_falls_back_only_after_authoritative_unenforced_policy(
    monkeypatch, tmp_path, caplog
):
    """When the Nexus Python SDK is absent, Lens queries local.operator.session.status
    over daemon IPC to confirm enforcement is off on the active boot, then decides once
    per boot, logs one line, and mints via x-nexus-operator-token without any loop."""
    monkeypatch.setenv("NEXUS_HOME", str(tmp_path))
    sock = tmp_path / "policy.sock"
    _write_endpoint(tmp_path, sock, "boot-no-sdk")
    monkeypatch.setitem(sys.modules, "egregore.nexus.program", None)

    def _raise_import(**_kw):
        raise ImportError("No module named 'egregore.nexus.program'")

    monkeypatch.setattr(identity_api, "_connect", _raise_import)
    monkeypatch.setattr(program_authority, "probe_program_auth", REAL_PROBE_PROGRAM_AUTH)

    policy_queries = [0]

    def responder(req):
        method = req["call"]["method"]
        if method == "local.operator.session.status":
            policy_queries[0] += 1
            assert "caller" not in req
            return {"result": {"enforceOperatorLoginProof": False, "daemonBootId": "boot-no-sdk"}}
        if method == "local.operator.token":
            return {"result": {"token": "nx_op_legacy", "daemonBootId": "boot-no-sdk", "name": "operator", "project": "default"}}
        return {"result": {"ok": True}}

    server = await _start_ipc_server(sock, responder)
    try:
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

        assert policy_queries[0] == 1
        assert len(seen_headers) == 3
        mode_logs = [r.message for r in caplog.records if "auth.local_gateway.mode" in r.message]
        assert len(mode_logs) == 1
        assert "mode=operator_token" in mode_logs[0]
        assert "reason=sdk_missing" in mode_logs[0]

        author = await program_authority.typed_author(
            GATEWAY, {"verb": "dm"}, "hello", signed_in=False, action="human_send"
        )
        assert author.headers() == {}
    finally:
        server.close()
        await server.wait_closed()


@pytest.mark.asyncio
async def test_missing_sdk_refuses_when_daemon_enforces_policy(monkeypatch, tmp_path):
    """SDK absence alone never establishes enforcement off: if the local daemon reports
    enforceOperatorLoginProof=true, both Gateway auth and daemon IPC fail closed."""
    monkeypatch.setenv("NEXUS_HOME", str(tmp_path))
    sock = tmp_path / "enforced.sock"
    _write_endpoint(tmp_path, sock, "boot-enforced")
    monkeypatch.setitem(sys.modules, "egregore.nexus.program", None)
    monkeypatch.setattr(identity_api, "_connect", lambda **_kw: (_ for _ in ()).throw(ImportError("missing")))
    monkeypatch.setattr(program_authority, "probe_program_auth", REAL_PROBE_PROGRAM_AUTH)
    monkeypatch.setattr(program_authority, "daemon_caller", REAL_DAEMON_CALLER)

    seen_methods: list[str] = []

    def responder(req):
        method = req["call"]["method"]
        seen_methods.append(method)
        if method == "local.operator.session.status":
            return {"result": {"enforceOperatorLoginProof": True, "daemonBootId": "boot-enforced"}}
        raise AssertionError(f"unexpected daemon method while enforced: {method}")

    server = await _start_ipc_server(sock, responder)
    try:
        async def forbidden_fetch_op(**_kw):
            raise AssertionError("fetch_operator_token must not run when enforced")

        monkeypatch.setattr(daemon_ipc, "fetch_operator_token", forbidden_fetch_op)

        def forbidden_http(_req):
            raise AssertionError("no HTTP token exchange may run when enforced")

        cache = LocalAuthModeCache()
        rec, _ctrl, _link = _auth_owners(forbidden_http, cache)
        with pytest.raises(TransientAuthError, match="Nexus Python SDK"):
            await rec.acquire(_scope(), _always_current)

        with pytest.raises(daemon_ipc.DaemonIpcUnavailable, match="verified program identity"):
            await daemon_ipc.query_whoami(nexus_home=tmp_path)

        assert seen_methods == ["local.operator.session.status", "local.operator.session.status"]
    finally:
        server.close()
        await server.wait_closed()


@pytest.mark.asyncio
async def test_missing_sdk_fails_closed_when_daemon_unreachable(monkeypatch, tmp_path):
    """SDK absence with an unreachable daemon never falls back to operator token."""
    monkeypatch.setenv("NEXUS_HOME", str(tmp_path))
    _write_endpoint(tmp_path, tmp_path / "missing.sock", "boot-down")
    monkeypatch.setitem(sys.modules, "egregore.nexus.program", None)
    monkeypatch.setattr(identity_api, "_connect", lambda **_kw: (_ for _ in ()).throw(ImportError("missing")))
    monkeypatch.setattr(program_authority, "probe_program_auth", REAL_PROBE_PROGRAM_AUTH)

    async def forbidden_fetch_op(**_kw):
        raise AssertionError("fetch_operator_token must not run without daemon policy confirmation")

    monkeypatch.setattr(daemon_ipc, "fetch_operator_token", forbidden_fetch_op)

    cache = LocalAuthModeCache()
    rec, _ctrl, _link = _auth_owners(lambda _req: (_ for _ in ()).throw(AssertionError("no HTTP")), cache)
    with pytest.raises(LocalOperatorUnavailable):
        await rec.acquire(_scope(), _always_current)


@pytest.mark.asyncio
async def test_legacy_daemon_without_system_mint_falls_back_cleanly(monkeypatch, tmp_path, caplog):
    """An older Nexus daemon returning unknown-method for both local.system.mint and
    local.operator.session.status falls back once per boot to x-nexus-operator-token
    and the legacy daemon IPC caller."""
    monkeypatch.setenv("NEXUS_HOME", str(tmp_path))
    sock = tmp_path / "legacy.sock"
    _write_endpoint(tmp_path, sock, "boot-legacy")

    def unsupported_mint(**_kw):
        err = RuntimeError("method not found: local.system.mint")
        err.code = -32601
        raise err

    monkeypatch.setattr(identity_api, "_connect", unsupported_mint)
    monkeypatch.setattr(program_authority, "probe_program_auth", REAL_PROBE_PROGRAM_AUTH)
    monkeypatch.setattr(program_authority, "daemon_caller", REAL_DAEMON_CALLER)

    ipc_requests = []

    def responder(req):
        ipc_requests.append(req)
        method = req["call"]["method"]
        if method == "local.operator.session.status":
            return {"error": {"code": -32601, "message": "method not found: local.operator.session.status"}}
        if method == "local.operator.token":
            return {"result": {"token": "nx_op_from_socket", "daemonBootId": "boot-legacy", "name": "operator", "project": "default"}}
        return {"result": {"name": "operator", "project": "default", "tier": "admin"}}

    server = await _start_ipc_server(sock, responder)
    try:
        caplog.set_level(logging.INFO)
        who = await daemon_ipc.query_whoami(nexus_home=tmp_path)
        assert who["name"] == "operator"
        assert ipc_requests[-1]["caller"]["sessionId"] == "local-operator"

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
async def test_unregistered_unenforced_local_auth_and_typed_send_succeed_while_remote_stays_strict(
    monkeypatch, tmp_path, caplog, session_unlocked, login_epoch
):
    """When Lens is unregistered and enforcement is off (both locked and unlocked),
    Gateway auth falls back once per boot, local typed sends succeed for both signed-in
    and signed-out callers, and remote Gateways stay strictly gated."""
    monkeypatch.setenv("NEXUS_HOME", str(tmp_path))
    _write_endpoint(tmp_path, tmp_path / "d.sock", "boot-unregistered")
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
    monkeypatch.setattr(program_authority, "operator_proof", REAL_OPERATOR_PROOF)
    monkeypatch.setattr(program_authority, "program_token", REAL_PROGRAM_TOKEN)

    async def fake_fetch_op(*, force_refresh: bool = False, **_kw):
        return daemon_ipc.DaemonOperatorToken(
            token="nx_op_fallback", daemon_boot_id="boot-unregistered", name="operator", project="default"
        )

    monkeypatch.setattr(daemon_ipc, "fetch_operator_token", fake_fetch_op)

    reqs = []

    def handler(request: httpx.Request) -> httpx.Response:
        reqs.append(request)
        if request.url.path == "/api/v1/auth/tokens":
            assert request.headers.get("x-nexus-operator-token") == "nx_op_fallback"
            assert "x-nexus-program-token" not in request.headers
            scopes = json.loads(request.content)["scopes"]
            return httpx.Response(201, json=_mint_payload(scopes, len(reqs)))
        if request.url.path == "/api/v1/messages":
            assert request.headers.get("authorization", "").startswith("Bearer acc_")
            assert "x-nexus-operator-proof" not in request.headers
            assert "x-nexus-carrier-token" not in request.headers
            return httpx.Response(201, json={"messageId": "m_local_ok"})
        return httpx.Response(200, json={"ok": True})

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

    # Local typed sends work after fallback for both signed-out and signed-in callers
    for signed_in in (False, True):
        author = await program_authority.typed_author(
            GATEWAY, {"verb": "dm", "name": "worker"}, "hello", signed_in=signed_in, action="human_send"
        )
        assert author.headers() == {}

    # Full local backend DM dispatch succeeds after fallback
    host = SimpleNamespace(storage=SimpleNamespace(get=lambda _k, *_a: None), storage_dir=tmp_path)
    backend = backend_module.NexusBackend(host)
    backend._control_auth._now_ms = lambda: NOW_MS
    backend._control_auth._monotonic = lambda: 100.0
    async def resolve_local():
        return GATEWAY, "storage"
    monkeypatch.setattr(backend, "_resolve_gateway", resolve_local)
    real_client = httpx.AsyncClient
    monkeypatch.setattr(
        httpx, "AsyncClient",
        lambda **kwargs: real_client(**{**kwargs, "transport": httpx.MockTransport(handler)}),
    )
    sent = await backend.dm(NexusDmArgs(name="worker", message="hello local"), None)
    assert sent.ok is True
    assert any(r.url.path == "/api/v1/messages" for r in reqs)

    # Remote Gateway NEVER uses local fallback: signed-out fails proof, signed-in fails carrier
    monkeypatch.setitem(sys.modules, "egregore.nexus.program", None)
    with pytest.raises((OperatorKeyLocked, ProgramUnavailable)):
        await program_authority.typed_author(
            REMOTE_GATEWAY, {"verb": "dm", "name": "worker"}, "hello", signed_in=False, action="human_send"
        )
    with pytest.raises(ProgramUnavailable):
        await program_authority.typed_author(
            REMOTE_GATEWAY, {"verb": "dm", "name": "worker"}, "hello", signed_in=True, action="human_send"
        )


@pytest.mark.asyncio
async def test_unenforced_gateway_403_falls_back_once_and_does_not_loop(monkeypatch, tmp_path, caplog):
    """If Lens is delegated with enforcement off and Gateway still returns 403 on the program
    token, fall back once to x-nexus-operator-token and cache the decision for this boot."""
    monkeypatch.setenv("NEXUS_HOME", str(tmp_path))
    _write_endpoint(tmp_path, tmp_path / "d.sock", "boot-403")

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
    "drop_reason,expected_phrase,typed_exc",
    [
        ("unregistered", "Settings -> Nexus", ProgramUnavailable),
        ("operator_session_locked", "locked", OperatorKeyLocked),
    ],
)
async def test_enforced_refuses_without_operator_token_detour_and_blocks_typed_send(
    monkeypatch, tmp_path, drop_reason, expected_phrase, typed_exc
):
    """When enforcement is on and Lens is not registered/unlocked, never fall back to
    x-nexus-operator-token, block local typed sends, and give a plain actionable message."""
    monkeypatch.setenv("NEXUS_HOME", str(tmp_path))
    _write_endpoint(tmp_path, tmp_path / "d.sock", "boot-enf")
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

    with pytest.raises(typed_exc):
        await program_authority.typed_author(
            GATEWAY, {"verb": "dm", "name": "worker"}, "blocked", signed_in=False, action="human_send"
        )


@pytest.mark.asyncio
async def test_boot_change_during_fallback_aborts_without_sending_operator_token(monkeypatch, tmp_path):
    """If Nexus restarts (daemonBootId changes) between policy probe and operator-token
    minting, fallback aborts and never sends x-nexus-operator-token across boots."""
    monkeypatch.setenv("NEXUS_HOME", str(tmp_path))
    _write_endpoint(tmp_path, tmp_path / "d.sock", "boot-old")

    async def probe_old(_home=None):
        return program_authority.ProgramAuthProbe(
            mode="operator_fallback", reason="unregistered", boot_id="boot-old", enforced=False
        )

    monkeypatch.setattr(program_authority, "probe_program_auth", probe_old)

    async def rotating_fetch_op(*, force_refresh: bool = False, **_kw):
        _write_endpoint(tmp_path, tmp_path / "d.sock", "boot-new")
        return daemon_ipc.DaemonOperatorToken(
            token="nx_op_old_boot", daemon_boot_id="boot-old", name="operator", project="default"
        )

    monkeypatch.setattr(daemon_ipc, "fetch_operator_token", rotating_fetch_op)

    def forbidden_http(_req):
        raise AssertionError("stale-boot operator token must never be posted to Gateway")

    cache = LocalAuthModeCache()
    rec, _ctrl, _link = _auth_owners(forbidden_http, cache)
    with pytest.raises(LocalOperatorUnavailable, match="restarted"):
        await rec.acquire(_scope(), _always_current)


@pytest.mark.asyncio
async def test_daemon_restart_re_evaluates_auth_mode_and_upgrades_to_program_token(monkeypatch, tmp_path):
    """When daemonBootId changes (Nexus restart), the cached fallback clears and Lens
    immediately uses x-nexus-program-token once registered and delegated."""
    monkeypatch.setenv("NEXUS_HOME", str(tmp_path))
    _write_endpoint(tmp_path, tmp_path / "d.sock", "boot-1")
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

    state["boot"] = "boot-2"
    state["delegated"] = True
    _write_endpoint(tmp_path, tmp_path / "d.sock", "boot-2")
    ctrl.note_daemon_boot_changed("boot-1")
    ctrl.note_daemon_boot_changed("boot-2")

    await ctrl.acquire(_scope("g1"), _always_current)
    assert headers_seen[-1].get("x-nexus-program-token") == "nx_sys_test_lens"
    assert "x-nexus-operator-token" not in headers_seen[-1]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "policy_reply,expected_exc",
    [
        ({"error": {"code": -32602, "message": "caller is required"}}, LocalOperatorUnavailable),
        ({"error": {"code": -32600, "message": "missing field `caller`"}}, LocalOperatorUnavailable),
        ({"error": {"code": -32001, "message": "unauthorized: unknown method"}}, LocalOperatorUnavailable),
        ({"error": {"code": -32004, "message": "forbidden: method not found"}}, LocalOperatorUnavailable),
        ({"error": {"code": -32601, "message": "caller is required"}}, LocalOperatorUnavailable),
        ({"error": {"code": -32601}}, LocalOperatorUnavailable),
        ({"error": {"code": -32601, "message": None}}, LocalOperatorUnavailable),
        ({"result": {}}, TransientAuthError),
        ({"result": {"enforceOperatorLoginProof": "false"}}, TransientAuthError),
    ],
)
async def test_ambiguous_policy_refusals_fail_closed_with_no_fallback(
    monkeypatch, tmp_path, policy_reply, expected_exc
):
    """Request/caller/auth errors or non-boolean policy fields never establish pass-through
    and must fail closed without falling back to x-nexus-operator-token or legacy IPC."""
    monkeypatch.setenv("NEXUS_HOME", str(tmp_path))
    sock = tmp_path / "ambiguous.sock"
    _write_endpoint(tmp_path, sock, "boot-ambig")
    monkeypatch.setitem(sys.modules, "egregore.nexus.program", None)
    monkeypatch.setattr(identity_api, "_connect", lambda **_kw: (_ for _ in ()).throw(ImportError("missing")))
    monkeypatch.setattr(program_authority, "probe_program_auth", REAL_PROBE_PROGRAM_AUTH)
    monkeypatch.setattr(program_authority, "daemon_caller", REAL_DAEMON_CALLER)

    def responder(req):
        assert req["call"]["method"] == "local.operator.session.status"
        return policy_reply

    server = await _start_ipc_server(sock, responder)
    try:
        async def forbidden_fetch_op(**_kw):
            raise AssertionError("fetch_operator_token must never run on ambiguous policy reply")

        monkeypatch.setattr(daemon_ipc, "fetch_operator_token", forbidden_fetch_op)

        cache = LocalAuthModeCache()
        rec, _ctrl, _link = _auth_owners(
            lambda _req: (_ for _ in ()).throw(AssertionError("no HTTP token exchange on ambiguous reply")),
            cache,
        )
        with pytest.raises(expected_exc):
            await rec.acquire(_scope(), _always_current)

        with pytest.raises(daemon_ipc.DaemonIpcUnavailable):
            await daemon_ipc.query_whoami(nexus_home=tmp_path)
    finally:
        server.close()
        await server.wait_closed()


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


@pytest.mark.asyncio
@pytest.mark.parametrize("identity", ["unregistered", "sdk_missing", "enforced", "refused"])
async def test_local_notifications_follow_the_send_policy(tmp_path, monkeypatch, identity):
    from lens_nexus_plugin.bridge_models import NexusBoardNotificationArgs

    monkeypatch.setenv("NEXUS_HOME", str(tmp_path))
    sock = tmp_path / "daemon.sock"
    _write_endpoint(tmp_path, sock, "boot")

    def connect(**kwargs):
        if identity != "unregistered":
            raise ImportError
        assert kwargs["child"] is None
        return SimpleNamespace(
            name="lens", agent_id="a_lens", session_id="s_lens", mint_id="mint",
            daemon_boot_id="boot", kind="system", tier="system", content_changed=False,
            delegation_scope=None, delegation_drop_reason="unregistered",
            operator_session_unlocked=False, operator_login_epoch=None,
            enforce_operator_login_proof=False,
        )

    def ipc(req):
        if identity == "refused":
            return {"error": {"code": -32001, "message": "unauthorized"}}
        if req["call"]["method"] == "local.operator.session.status":
            return {"result": {"enforceOperatorLoginProof": identity == "enforced"}}
        return {"result": {"token": "nx_op_local", "daemonBootId": "boot",
                           "name": "operator", "project": "default"}}

    notices = []

    def handler(request):
        payload = json.loads(request.content)
        if request.url.path == "/api/v1/auth/tokens":
            return httpx.Response(201, json=_mint_payload(payload["scopes"], 1))
        assert request.url.path == "/api/v1/notifications"
        assert "x-nexus-program-token" not in request.headers
        notices.append((payload["source"], payload["idempotencyKey"]))
        return httpx.Response(201, json={"messageId": "m_local"})

    monkeypatch.setattr(identity_api, "_connect", connect)
    monkeypatch.setattr(program_authority, "probe_program_auth", REAL_PROBE_PROGRAM_AUTH)
    monkeypatch.setattr(program_authority, "program_token", REAL_PROGRAM_TOKEN)
    host = SimpleNamespace(storage=SimpleNamespace(get=lambda *_a: None), storage_dir=tmp_path)
    backend = backend_module.NexusBackend(host)
    backend._control_auth._now_ms = lambda: NOW_MS
    backend._control_auth._monotonic = lambda: 100.0

    async def resolve():
        return GATEWAY, "storage"

    monkeypatch.setattr(backend, "_resolve_gateway", resolve)
    client = httpx.AsyncClient
    monkeypatch.setattr(httpx, "AsyncClient", lambda **kw: client(
        **{**kw, "transport": httpx.MockTransport(handler)}))
    server = await _start_ipc_server(sock, ipc)
    try:
        result = await backend.notify_board_agent(NexusBoardNotificationArgs(
            agentId="a_worker", message="Review", idempotencyKey="review", expectedGatewayUrl=GATEWAY,
        ), None)
        if identity in ("enforced", "refused"):
            assert result.status == "refused" and not notices
        else:
            assert result.status == "accepted", result
            await backend._notify_as_program(
                GATEWAY, "a_worker", "Quota", source="lens.usage", idempotency_key="quota",
            )
            assert notices == [("lens.action-board", "review"), ("lens.usage", "quota")]
    finally:
        server.close()
        await server.wait_closed()


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["off", "missing", "enforced", "no_proof", "unknown", "malformed", "other"])
async def test_job_list_and_explicit_registration_authority(tmp_path, monkeypatch, mode):
    sock = tmp_path / "jobs.sock"
    _write_endpoint(tmp_path, sock, "boot")
    calls = []

    async def caller(_home):
        if mode == "missing":
            raise ProgramUnavailable("sdk_missing")
        return {"kind": "system", "agentId": "a_lens"}

    async def sign():
        assert mode in ("enforced", "no_proof")
        if mode == "enforced":
            return {"action": "program_register", "daemonBootId": "boot", "carrierAgentId": "a_lens"}

    def respond(req):
        method = req["call"]["method"]
        kind = req.get("caller", {}).get("kind")
        calls.append((method, kind))
        if method == "local.operator.session.status":
            if mode == "unknown":
                return {"result": {}}
            if mode == "malformed":
                return {"result": {"enforceOperatorLoginProof": "true"}}
            return {"result": {"enforceOperatorLoginProof": mode in ("enforced", "no_proof")}}
        if method == "local.system.list":
            if kind == "system":
                msg = "local.system.list requires local operator authority"
                return {"error": {"code": -32015, "message": "denied" if mode == "other" else msg}}
            return {"result": []}
        assert method == "local.system.register"
        assert ("operatorProof" in req["call"]["params"]) == (mode == "enforced")
        return {"result": {}}

    monkeypatch.setattr(program_authority, "daemon_caller", caller)
    server = await _start_ipc_server(sock, respond)
    try:
        if mode in ("off", "missing"):
            assert await daemon_ipc.system_call("list", nexus_home=tmp_path) == []
            assert calls[-1] == ("local.system.list", "human")
        else:
            with pytest.raises(daemon_ipc.DaemonIpcUnavailable):
                await daemon_ipc.system_call("list", nexus_home=tmp_path)
            assert all(kind != "human" for _, kind in calls)
        if mode == "other":
            assert len(calls) == 1
            return
        calls.clear()
        register = daemon_ipc.system_call(
            "register", {"name": "job"}, nexus_home=tmp_path,
            before_write=lambda: None, sign_registration=sign,
        )
        if mode in ("no_proof", "unknown", "malformed"):
            with pytest.raises(daemon_ipc.DaemonIpcUnavailable):
                await register
            assert all(method != "local.system.register" for method, _ in calls)
        else:
            await register
            assert calls == [("local.operator.session.status", None),
                             ("local.system.register", "system" if mode == "enforced" else "human")]
    finally:
        server.close()
        await server.wait_closed()
