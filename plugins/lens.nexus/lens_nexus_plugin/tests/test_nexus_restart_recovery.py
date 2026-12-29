"""Regression tests for automatic Lens recovery after a local Nexus restart.

Covers the exact failure chain observed on a real Nexus restart:
1. Temporary absence of local gateway discovery (missing gateway.json or exited PID)
   must fail closed (zero credentials sent) without triggering address-drift stream
   termination (`on_drift` / `_retire_drifted_local_operator_auth`).
2. Genuine address drift (discovery moving A -> B, or cross-origin target) must still
   trigger `on_drift` and raise `OperatorAddressChangedError`.
3. `resolve_gateway_url` must classify same-URL discovery stale-PID + legacy failed-health
   as `_GatewayOffline` (retaining `offlineGatewayUrl`) instead of plain unconfigured error.
4. Ten consecutive daemon/Gateway restarts with dead PIDs, missing discovery files,
   new `daemonBootId`s, and rotated tokens must recover cleanly without exhausting
   the per-boot mint budget or killing active `ObserveReader`/`TopicEventReader` streams.
"""
from __future__ import annotations

import asyncio
from collections import deque
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import struct
import threading
import time
from types import SimpleNamespace

import aiohttp
import httpx
import pytest

from lens_nexus import NexusAuth
from lens_nexus.outbound_guard import (
    OperatorAddressChangedError,
    OperatorGatewayUnavailableError,
    OperatorToken,
    authorization_header,
    classify_operator_proof,
    materialize_ws_refresh_bearer,
    open_aiohttp_session,
    open_httpx_client,
    verify_operator_proof,
)
from lens_nexus_plugin import backend as backend_mod
from lens_nexus_plugin import daemon_ipc
from lens_nexus_plugin import local_operator_auth
from lens_nexus_plugin import recording_auth
from lens_nexus_plugin.backend import NexusBackend, _GatewayOffline, resolve_gateway_url
from lens_nexus_plugin.bridge_models import NexusEmptyArgs, NexusPostArgs
from lens_nexus_plugin.projections.observe import ObserveReader, TopicEventReader
from lens_nexus_plugin.tests.program_identity import ProgramIdentity, install_program_identity

GATEWAY = "http://127.0.0.1:19999"
OTHER_GATEWAY = "http://127.0.0.1:19998"
SCOPES = list(local_operator_auth.CONTROL_SCOPES)
LOGIN = {"name": "Operator", "project": "default"}
REAL_CLIENT = httpx.AsyncClient


def _token(
    now_ms: int | None = None,
    *,
    token_id: str = "tok-1",
    family_id: str = "fam-1",
    access_token: str = "control-access-1",
    refresh_token: str = "control-refresh-1",
) -> dict:
    if now_ms is None:
        now_ms = int(time.time() * 1000)
    return {
        "tokenId": token_id,
        "familyId": family_id,
        "accessToken": access_token,
        "refreshToken": refresh_token,
        "scopes": list(SCOPES),
        "expiresAt": now_ms + recording_auth.ACCESS_TTL_MS,
        "refreshExpiresAt": now_ms + recording_auth.REFRESH_TTL_MS,
    }


def _write_daemon_manifest(nexus_home: Path, sock_path: Path, *, boot_id: str, ipc_token: str) -> None:
    (nexus_home / "daemon-ipc-endpoint.json").write_text(
        json.dumps(
            {
                "version": 1,
                "path": str(sock_path),
                "token": ipc_token,
                "daemonBootId": boot_id,
                "createdAt": 1_700_000_000_000,
            }
        ),
        encoding="utf-8",
    )


def _write_gateway_discovery(nexus_home: Path, url: str, *, pid: int) -> None:
    (nexus_home / "gateway.json").write_text(
        json.dumps({"url": url, "pid": pid}),
        encoding="utf-8",
    )


def test_outbound_guard_distinguishes_temporary_unavailability_from_address_drift(monkeypatch):
    discovery_state: list[dict] = [{"url": GATEWAY, "pid": backend_mod.os.getpid()}]
    monkeypatch.setattr(backend_mod, "_gateway_discovery", lambda: discovery_state[0])

    tok = OperatorToken("secret-tok", issued_by=GATEWAY)
    hdr = authorization_header(tok)
    drift_calls: list[str] = []

    assert classify_operator_proof(tok.proof, GATEWAY) == "valid"

    # 1. Temporary absence (gateway.json removed during restart): fails closed WITHOUT on_drift.
    discovery_state[0] = {}
    assert classify_operator_proof(tok.proof, GATEWAY) == "unavailable"
    with pytest.raises(OperatorGatewayUnavailableError):
        verify_operator_proof(tok.proof, GATEWAY, on_drift=lambda: drift_calls.append("drift"))
    with pytest.raises(OperatorGatewayUnavailableError):
        open_httpx_client(base_url=GATEWAY, headers={"Authorization": hdr}, on_drift=lambda: drift_calls.append("drift"))
    with pytest.raises(OperatorGatewayUnavailableError):
        open_aiohttp_session(GATEWAY, headers={"Authorization": hdr}, on_drift=lambda: drift_calls.append("drift"))
    with pytest.raises(OperatorGatewayUnavailableError):
        materialize_ws_refresh_bearer(GATEWAY, tok, on_drift=lambda: drift_calls.append("drift"))
    assert drift_calls == []

    # 2. Exited PID in gateway.json during restart: also unavailable, NOT drift.
    discovery_state[0] = {"url": GATEWAY, "pid": 999_999_991}
    monkeypatch.setattr(backend_mod, "_pid_alive", lambda pid: pid == backend_mod.os.getpid())
    assert classify_operator_proof(tok.proof, GATEWAY) == "unavailable"
    with pytest.raises(OperatorGatewayUnavailableError):
        verify_operator_proof(tok.proof, GATEWAY, on_drift=lambda: drift_calls.append("drift"))
    assert drift_calls == []

    # 3. Cross-origin target while discovery is unavailable is STILL address drift.
    assert classify_operator_proof(tok.proof, OTHER_GATEWAY) == "drifted"
    with pytest.raises(OperatorAddressChangedError):
        verify_operator_proof(tok.proof, OTHER_GATEWAY, on_drift=lambda: drift_calls.append("cross"))
    assert drift_calls == ["cross"]

    # 4. Genuine discovery move A -> B STILL triggers on_drift and OperatorAddressChangedError.
    discovery_state[0] = {"url": OTHER_GATEWAY, "pid": backend_mod.os.getpid()}
    assert classify_operator_proof(tok.proof, GATEWAY) == "drifted"
    with pytest.raises(OperatorAddressChangedError):
        verify_operator_proof(tok.proof, GATEWAY, on_drift=lambda: drift_calls.append("moved"))
    assert drift_calls == ["cross", "moved"]


def test_resolve_gateway_url_keeps_offline_gateway_url_when_discovery_pid_stale_and_legacy_down():
    async def never_healthy(_url: str) -> bool:
        return False

    with pytest.raises(_GatewayOffline) as exc_info:
        asyncio.run(
            resolve_gateway_url(
                env_url=None,
                stored_url=None,
                discovery={"url": GATEWAY, "pid": 999_999_991},
                legacy_url=GATEWAY,
                probe=never_healthy,
                pid_alive=lambda _pid: False,
            )
        )
    assert exc_info.value.offline_gateway_url == GATEWAY


def test_temporary_gateway_downtime_withholds_credentials_without_killing_streams(monkeypatch, tmp_path):
    monkeypatch.setenv("NEXUS_HOME", str(tmp_path))
    monkeypatch.delenv("LENS_NEXUS_BEARER", raising=False)
    monkeypatch.delenv("LENS_NEXUS_GATEWAY_URL", raising=False)
    monkeypatch.setattr(recording_auth, "_MINT_ATTEMPTS", deque())
    monkeypatch.setattr(local_operator_auth, "_CONTROL_MINT_ATTEMPTS", deque())
    monkeypatch.setattr(local_operator_auth, "_LINK_ADMIN_MINT_ATTEMPTS", deque())

    discovery_state = [{"url": GATEWAY, "pid": backend_mod.os.getpid()}]
    monkeypatch.setattr(backend_mod, "_gateway_discovery", lambda: discovery_state[0])
    monkeypatch.setattr(backend_mod, "_legacy_config_path", lambda: tmp_path / "absent.json")

    async def _op(**_kwargs):
        return ProgramIdentity(
            token="nx_sys_1", daemon_boot_id="boot-1", name=LOGIN["name"], project=LOGIN["project"]
        )

    install_program_identity(monkeypatch, _op)

    values: dict[str, object] = {}
    backend = NexusBackend(
        SimpleNamespace(
            storage=SimpleNamespace(
                get=lambda key, default=None: values.get(key, default),
                set=lambda key, val: values.__setitem__(key, val) if val is not None else values.pop(key, None),
            ),
            emit_event=lambda *_a, **_k: None,
        )
    )

    async def resolve():
        return GATEWAY, "discovery"

    monkeypatch.setattr(backend, "_resolve_gateway", resolve)

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/api/v1/auth/tokens":
            return httpx.Response(201, json=_token())
        return httpx.Response(200, json={"ok": True})

    transport = httpx.MockTransport(handler)
    monkeypatch.setattr(
        httpx,
        "AsyncClient",
        lambda *a, **kw: REAL_CLIENT(*a, **{**kw, "transport": transport}),
    )

    sessions_opened: list[str] = []

    class _ForbidSession:
        def __init__(self, *args, **kwargs):
            sessions_opened.append("session")

    async def exercise():
        await backend._nexus()
        bearer = backend._scoped_bearer(GATEWAY)
        assert bearer == "control-access-1"
        original_gen = backend._session_source_generation

        fleet = TopicEventReader.__new__(TopicEventReader)
        fleet.base_url = GATEWAY
        fleet.topics = ("sys.fleet.status",)
        fleet._headers = {"Authorization": authorization_header(bearer)}
        fleet._emit = lambda *_a: asyncio.sleep(0)
        fleet._stop = threading.Event()
        fleet._reconnect_wake = threading.Event()
        fleet._had_disconnect = False
        fleet._loop_lock = threading.Lock()
        fleet._loop = None
        fleet._stop_async = None
        fleet._member_headers_waiter = None
        fleet._member_seen_ready = False
        fleet.member_events_live = False
        fleet.live = False
        fleet._after_seq = {"sys.fleet.status": 0}
        fleet._stream_epoch = None
        fleet.push_unsupported = False
        fleet.push_unsupported_error = None
        backend._fleet = fleet
        backend._fleet_headers = dict(fleet._headers)
        backend._fleet_reader_source_generation = original_gen

        observer = ObserveReader.__new__(ObserveReader)
        observer._base_url = GATEWAY
        observer.name = "worker-a"
        observer.expected_agent_id = "a_1"
        observer.expected_session_id = "s_1"
        observer.expected_node = None
        observer._last_stream_id = None
        observer._headers = {"Authorization": authorization_header(bearer)}
        observer._protocols = ()
        observer._recording_headers = {"Authorization": authorization_header(bearer)}
        observer._recording_protocols = ()
        observer._recording_stalled = False
        observer._recording_restart = None
        observer._lock = threading.Lock()
        observer._stop = threading.Event()
        observer._input_queue = None
        observer._display_ws_url = lambda: "ws://127.0.0.1:19999/api/agui/ws?sessionId=s_1"
        observer._ws_url = lambda checkpoint=None: "ws://127.0.0.1:19999/api/agui/ws?sessionId=s_1"
        observer._recording_checkpoint_for_connect = lambda: asyncio.sleep(0, result=None)
        observer._stall_recording = lambda reason: setattr(observer, "_recording_stalled", True)
        observer.stop = lambda: observer._stop.set()

        # Simulate Nexus stopping (gateway.json removed).
        discovery_state[0] = {}
        monkeypatch.setattr(aiohttp, "ClientSession", _ForbidSession)

        # Credentials are strictly withheld, while streams & control_scope stay intact for reconnect.
        assert backend._scoped_bearer(GATEWAY) is None
        assert backend._control_scope is not None
        assert backend._fleet is fleet
        assert not fleet._stop.is_set()
        assert backend._session_source_generation == original_gen

        backend._ensure_fleet_reader(
            GATEWAY,
            SimpleNamespace(emit=lambda *_a: None),
            auth=NexusAuth(bearer=bearer, gateway=GATEWAY),
        )
        assert backend._fleet is fleet
        assert not fleet._stop.is_set()

        with pytest.raises(OperatorGatewayUnavailableError):
            await fleet._connect_and_consume()
        assert not fleet._stop.is_set()

        with pytest.raises(OperatorGatewayUnavailableError):
            await observer._run_ws_once()
        assert not observer._stop.is_set()

    asyncio.run(exercise())
    assert sessions_opened == []


@pytest.mark.loopback
def test_ten_consecutive_local_restarts_recover_and_rotate_streams_without_budget_lockout(
    monkeypatch, tmp_path
):
    """Simulate 10 consecutive local Nexus restarts (gateway.json deleted, dead PID,
    new daemonBootId, rotated IPC + operator tokens, revoked prior bearer):
    every single restart recovers on the first request without hitting the 8/hour
    per-boot mint cap and rotates fresh headers onto surviving streams."""
    monkeypatch.setenv("NEXUS_HOME", str(tmp_path))
    monkeypatch.delenv("LENS_NEXUS_BEARER", raising=False)
    monkeypatch.delenv("LENS_NEXUS_GATEWAY_URL", raising=False)
    monkeypatch.setattr(backend_mod, "_legacy_config_path", lambda: tmp_path / "absent.json")
    monkeypatch.setattr(recording_auth, "_MINT_ATTEMPTS", deque())
    monkeypatch.setattr(local_operator_auth, "_CONTROL_MINT_ATTEMPTS", deque())
    monkeypatch.setattr(local_operator_auth, "_LINK_ADMIN_MINT_ATTEMPTS", deque())
    monkeypatch.setattr(httpx, "AsyncClient", REAL_CLIENT)

    values: dict[str, object] = {}
    backend = NexusBackend(
        SimpleNamespace(
            storage=SimpleNamespace(
                get=lambda key, default=None: values.get(key, default),
                set=lambda key, val: values.__setitem__(key, val) if val is not None else values.pop(key, None),
            ),
            emit_event=lambda *_a, **_k: None,
        )
    )

    state = {
        "boot_id": "boot-0",
        "ipc_token": "ipc-0",
        "op_token": "op-0",
        "valid_bearer": None,
        "mint_calls": 0,
        "ready": True,
        "posts": [],
    }
    sock_path = tmp_path / "daemon-ipc.sock"

    async def _program_token(**_kwargs):
        return ProgramIdentity(
            token=state["op_token"],
            daemon_boot_id=state["boot_id"],
            name=LOGIN["name"],
            project=LOGIN["project"],
        )

    install_program_identity(monkeypatch, _program_token)

    async def run_scenario():
        async def handle_ipc(reader: asyncio.StreamReader, writer: asyncio.StreamWriter):
            try:
                header = await reader.readexactly(4)
                (length,) = struct.unpack(">I", header)
                req = json.loads((await reader.readexactly(length)).decode("utf-8"))
                if req.get("token") != state["ipc_token"]:
                    resp = {"version": 1, "requestId": req.get("requestId"), "error": {"code": -32001, "message": "bad token"}}
                else:
                    resp = {
                        "version": 1,
                        "requestId": req.get("requestId"),
                        "result": {
                            "token": state["op_token"],
                            "daemonBootId": state["boot_id"],
                            "name": LOGIN["name"],
                            "project": LOGIN["project"],
                        },
                    }
                raw = json.dumps(resp).encode("utf-8")
                writer.write(struct.pack(">I", len(raw)) + raw)
                await writer.drain()
            finally:
                writer.close()
                try:
                    await writer.wait_closed()
                except OSError:
                    pass

        ipc_server = await asyncio.start_unix_server(handle_ipc, path=str(sock_path))
        _write_daemon_manifest(tmp_path, sock_path, boot_id=state["boot_id"], ipc_token=state["ipc_token"])

        class GatewayHandler(BaseHTTPRequestHandler):
            def log_message(self, *_args):
                pass

            def _send(self, code: int, payload: dict):
                raw = json.dumps(payload).encode("utf-8")
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def do_GET(self):
                if not state["ready"]:
                    self._send(503, {"status": "restarting"})
                    return
                if self.path == "/api/v1/health":
                    self._send(200, {"status": "ok"})
                    return
                if self.headers.get("Authorization") != f"Bearer {state['valid_bearer']}":
                    self._send(401, {"error": {"code": "unauthorized"}})
                    return
                self._send(200, {"members": [{"name": "Operator"}]})

            def do_POST(self):
                length = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(length) or b"{}")
                if not state["ready"]:
                    self._send(503, {"error": {"code": "restarting"}})
                    return
                if self.path == "/api/v1/auth/tokens":
                    if self.headers.get("x-nexus-program-token") != state["op_token"]:
                        self._send(401, {"error": {"code": "unauthorized"}})
                        return
                    state["mint_calls"] += 1
                    n = state["mint_calls"]
                    bearer = f"bearer-{state['boot_id']}-{n}"
                    state["valid_bearer"] = bearer
                    self._send(
                        201,
                        _token(
                            int(backend._control_auth._now_ms()),
                            token_id=f"tok-{n}",
                            family_id=f"fam-{n}",
                            access_token=bearer,
                            refresh_token=f"refresh-{n}",
                        ),
                    )
                    return
                if self.headers.get("Authorization") != f"Bearer {state['valid_bearer']}":
                    self._send(401, {"error": {"code": "unauthorized"}})
                    return
                state["posts"].append(body)
                self._send(200, {"ok": True, "id": f"m_{len(state['posts'])}"})

        gw_server = ThreadingHTTPServer(("127.0.0.1", 0), GatewayHandler)
        gw_thread = threading.Thread(target=gw_server.serve_forever, daemon=True)
        gw_thread.start()
        gw_url = f"http://127.0.0.1:{gw_server.server_port}"
        _write_gateway_discovery(tmp_path, gw_url, pid=backend_mod.os.getpid())

        # Attach a fake surviving fleet reader to verify header rotation and wake across all 10 restarts.
        rotated_headers: list[str] = []

        class _SurvivingFleet:
            base_url = gw_url
            live = False
            stopped = False

            def update_headers(self, headers: dict[str, str]) -> None:
                rotated_headers.append(str(headers.get("Authorization", "")))

            def stop(self) -> None:
                self.stopped = True

        fleet = _SurvivingFleet()
        backend._fleet = fleet

        try:
            st0 = await backend.status(NexusEmptyArgs(), None)
            assert st0.connected and st0.write_authenticated

            for restart_index in range(1, 11):
                # 1. Stop Gateway and remove gateway.json (real restart downtime).
                state["ready"] = False
                state["valid_bearer"] = None
                (tmp_path / "gateway.json").unlink(missing_ok=True)

                st_down = await backend.status(NexusEmptyArgs(), None)
                assert st_down.connected is False
                assert st_down.offline_gateway_url == gw_url
                assert backend._scoped_bearer(gw_url) is None
                assert not fleet.stopped

                # 2. Bring daemon + Gateway back with a new daemonBootId and rotated tokens.
                state["boot_id"] = f"boot-{restart_index}"
                state["ipc_token"] = f"ipc-{restart_index}"
                state["op_token"] = f"op-{restart_index}"
                _write_daemon_manifest(
                    tmp_path, sock_path, boot_id=state["boot_id"], ipc_token=state["ipc_token"]
                )
                _write_gateway_discovery(tmp_path, gw_url, pid=backend_mod.os.getpid())
                state["ready"] = True

                # 3. Immediate status + read + write succeed on every single restart (including #9 & #10).
                st_up = await backend.status(NexusEmptyArgs(), None)
                assert st_up.connected is True
                assert st_up.write_authenticated is True
                assert backend._control_auth_stopped is False
                assert not fleet.stopped

                res = await backend._get("/api/v1/members")
                assert res == {"members": [{"name": "Operator"}]}
                await backend.post(NexusPostArgs(thread="general", message=f"after-restart-{restart_index}"), None)
                assert rotated_headers[-1] == f"Bearer {state['valid_bearer']}"

            assert len(state["posts"]) == 10
            assert state["mint_calls"] == 11
        finally:
            gw_server.shutdown()
            gw_server.server_close()
            gw_thread.join(2)
            ipc_server.close()
            await ipc_server.wait_closed()

    asyncio.run(run_scenario())


def test_saved_loopback_health_before_discovery_stays_offline_until_proof_returns(monkeypatch, tmp_path):
    """With a warm local viewer and a saved loopback gatewayUrl, /api/v1/health
    recovering before gateway.json (or before operator proof re-establishes) must
    keep status() offline with offline_gateway_url instead of publishing
    connected=True without viewer proof (which would revoke the offline view)."""
    monkeypatch.setenv("NEXUS_HOME", str(tmp_path))
    monkeypatch.delenv("LENS_NEXUS_BEARER", raising=False)
    monkeypatch.delenv("LENS_NEXUS_GATEWAY_URL", raising=False)
    monkeypatch.setattr(backend_mod, "_legacy_config_path", lambda: tmp_path / "absent.json")
    monkeypatch.setattr(recording_auth, "_MINT_ATTEMPTS", deque())
    monkeypatch.setattr(local_operator_auth, "_CONTROL_MINT_ATTEMPTS", deque())
    monkeypatch.setattr(local_operator_auth, "_LINK_ADMIN_MINT_ATTEMPTS", deque())

    discovery_state: list[dict] = [{"url": GATEWAY, "pid": backend_mod.os.getpid()}]
    monkeypatch.setattr(backend_mod, "_gateway_discovery", lambda: discovery_state[0])
    monkeypatch.setattr(backend_mod, "_pid_alive", lambda pid: pid == backend_mod.os.getpid())

    ipc_ready = [True]
    boot_id = ["boot-1"]

    async def _op(**_kwargs):
        if not ipc_ready[0]:
            raise daemon_ipc.DaemonIpcUnavailable("daemon ipc restarting")
        return ProgramIdentity(
            token=f"nx_sys_{boot_id[0]}",
            daemon_boot_id=boot_id[0],
            name=LOGIN["name"],
            project=LOGIN["project"],
        )

    install_program_identity(monkeypatch, _op)

    # Saved manual loopback URL (same origin as local discovered Gateway).
    values: dict[str, object] = {"gatewayUrl": GATEWAY, "gatewayChoice": "manual"}
    backend = NexusBackend(
        SimpleNamespace(
            storage=SimpleNamespace(
                get=lambda key, default=None: values.get(key, default),
                set=lambda key, val: values.__setitem__(key, val) if val is not None else values.pop(key, None),
            ),
            emit_event=lambda *_a, **_k: None,
        )
    )

    health_ok = [True]
    mints = [0]

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/api/v1/health":
            return httpx.Response(200 if health_ok[0] else 503, json={"status": "ok" if health_ok[0] else "down"})
        if request.url.path == "/api/v1/auth/tokens":
            mints[0] += 1
            return httpx.Response(
                201,
                json=_token(
                    token_id=f"tok-{mints[0]}",
                    family_id=f"fam-{mints[0]}",
                    access_token=f"access-{mints[0]}",
                    refresh_token=f"refresh-{mints[0]}",
                ),
            )
        return httpx.Response(200, json={"ok": True})

    transport = httpx.MockTransport(handler)
    monkeypatch.setattr(
        httpx,
        "AsyncClient",
        lambda *a, **kw: REAL_CLIENT(*a, **{**kw, "transport": transport}),
    )

    async def exercise():
        # 1. Warm local viewer establishes proof on saved loopback URL.
        st0 = await backend.status(NexusEmptyArgs(), None)
        assert st0.connected is True
        assert st0.write_authenticated is True
        assert st0.local_operator_name == LOGIN["name"]

        # 2. Gateway restarts: /api/v1/health ALREADY answers 200 BEFORE gateway.json
        #    is published (missing discovery) or while gateway.json still has dead PID.
        discovery_state[0] = {}
        health_ok[0] = True
        st_no_disc = await backend.status(NexusEmptyArgs(), None)
        assert st_no_disc.connected is False
        assert st_no_disc.write_authenticated is False
        assert st_no_disc.offline_gateway_url == GATEWAY

        discovery_state[0] = {"url": GATEWAY, "pid": 999_999_991}
        st_dead_pid = await backend.status(NexusEmptyArgs(), None)
        assert st_dead_pid.connected is False
        assert st_dead_pid.write_authenticated is False
        assert st_dead_pid.offline_gateway_url == GATEWAY

        # 3. Discovery returns with live PID, but daemon IPC is still transiently unavailable
        #    so fresh operator proof is not yet minted -> still stays offline (never revokes).
        backend._control_auth.invalidate()
        ipc_ready[0] = False
        discovery_state[0] = {"url": GATEWAY, "pid": backend_mod.os.getpid()}
        st_no_proof = await backend.status(NexusEmptyArgs(), None)
        assert st_no_proof.connected is False
        assert st_no_proof.write_authenticated is False
        assert st_no_proof.offline_gateway_url == GATEWAY

        # 4. Daemon IPC and proof return -> status publishes connected + proved viewer.
        boot_id[0] = "boot-2"
        ipc_ready[0] = True
        st_up = await backend.status(NexusEmptyArgs(), None)
        assert st_up.connected is True
        assert st_up.write_authenticated is True
        assert st_up.local_operator_name == LOGIN["name"]
        assert st_up.local_operator_project == LOGIN["project"]

    asyncio.run(exercise())
