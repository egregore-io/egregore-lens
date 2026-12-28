"""Tests for automatic single-flight local-operator control auth re-acquisition
across transient HTTP 401/503 responses and live daemon/Gateway restarts."""
from __future__ import annotations

import asyncio
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import struct
import threading
import time
from types import SimpleNamespace

import httpx
import pytest

from lens_nexus_plugin import backend as backend_mod
from lens_nexus_plugin import daemon_ipc
from lens_nexus_plugin import local_operator_auth
from lens_nexus_plugin import recording_auth
from lens_nexus_plugin.backend import NexusBackend
from lens_nexus_plugin.bridge_models import NexusEmptyArgs, NexusPostArgs

GATEWAY = "http://localhost:19999"
SCOPES = list(local_operator_auth.CONTROL_SCOPES)
LOGIN = {"name": "Director", "project": "default"}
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


def _make_backend(monkeypatch, tmp_path: Path):
    monkeypatch.setenv("NEXUS_HOME", str(tmp_path))
    monkeypatch.delenv("NEXUS_GATEWAY_URL", raising=False)
    monkeypatch.delenv("NEXUS_URL", raising=False)
    monkeypatch.delenv("NEXUS_TOKEN", raising=False)
    daemon_ipc.invalidate_operator_token()

    values: dict[str, object] = {}
    selected = [GATEWAY]

    class Storage:
        def get(self, key, default=None):
            return values.get(key, default)

        def set(self, key, value):
            if value is None:
                values.pop(key, None)
            else:
                values[key] = value

    backend = NexusBackend(SimpleNamespace(storage=Storage(), emit_event=lambda *a, **k: None))

    async def resolve():
        return selected[0], "discovery"

    monkeypatch.setattr(backend, "_resolve_gateway", resolve)
    monkeypatch.setattr(
        backend_mod,
        "_gateway_discovery",
        lambda: {"url": selected[0], "pid": backend_mod.os.getpid()},
    )
    return backend, selected


def _write_daemon_manifest(nexus_home: Path, sock_path: Path, *, boot_id: str, ipc_token: str) -> None:
    manifest = nexus_home / "daemon-ipc-endpoint.json"
    manifest.write_text(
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


def test_transient_401_never_latches_stopped_and_reacquires_single_flight(monkeypatch, tmp_path):
    """A transient HTTP 401 (e.g. 30ms write-budget timeout on Gateway touchCredential)
    must invalidate the rejected bearer without latching _control_auth_stopped, and
    must re-acquire a fresh bearer single-flight once backoff expires or Gateway is ready."""
    backend, _ = _make_backend(monkeypatch, tmp_path)
    mono = [100.0]
    backend._control_auth._monotonic = lambda: mono[0]

    async def _op(**_kwargs):
        return daemon_ipc.DaemonOperatorToken(
            token="nx_op_1", daemon_boot_id="boot-1", name=LOGIN["name"], project=LOGIN["project"]
        )

    monkeypatch.setattr(daemon_ipc, "fetch_operator_token", _op)

    mint_count = [0]
    fail_once = [True]
    seen_members_auth: list[str | None] = []
    mint_gate = asyncio.Event()

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/api/v1/health":
            return httpx.Response(200, json={"status": "ok"})
        if request.url.path == "/api/v1/auth/tokens":
            mint_count[0] += 1
            n = mint_count[0]
            return httpx.Response(
                201,
                json=_token(
                    token_id=f"tok-{n}",
                    family_id=f"fam-{n}",
                    access_token=f"access-{n}",
                    refresh_token=f"refresh-{n}",
                ),
            )
        if request.url.path == "/api/v1/members":
            auth = request.headers.get("authorization")
            seen_members_auth.append(auth)
            if fail_once[0]:
                fail_once[0] = False
                return httpx.Response(401, json={"error": {"code": "unauthorized", "message": "not logged in"}})
            if auth == "Bearer access-2":
                return httpx.Response(200, json={"members": [{"name": "Director"}]})
            return httpx.Response(401, json={"error": {"code": "unauthorized", "message": "stale"}})
        return httpx.Response(200, json={"ok": True})

    transport = httpx.MockTransport(handler)
    monkeypatch.setattr(
        httpx,
        "AsyncClient",
        lambda *a, **kw: REAL_CLIENT(*a, **{**kw, "transport": transport}),
    )

    async def exercise():
        # 1. First request mints access-1 and hits transient 401.
        with pytest.raises(RuntimeError, match="401"):
            await backend._get("/api/v1/members")
        assert backend._control_auth_stopped is False
        assert not backend._write_authenticated(GATEWAY)
        assert mint_count[0] == 1

        # 2. Within 1.0s backoff, status() does not hammer /api/v1/auth/tokens.
        mono[0] += 0.2
        st = await backend.status(NexusEmptyArgs(), None)
        assert st.connected is True
        assert st.write_authenticated is False
        assert mint_count[0] == 1

        # 3. Once backoff elapses, 4 concurrent callers re-acquire single-flight (exactly 1 new mint).
        mono[0] += 1.0
        results = await asyncio.gather(*(backend._get("/api/v1/members") for _ in range(4)))
        assert all(r == {"members": [{"name": "Director"}]} for r in results)
        assert backend._control_auth_stopped is False
        assert backend._write_authenticated(GATEWAY)
        assert mint_count[0] == 2

    asyncio.run(exercise())
    assert seen_members_auth == [
        "Bearer access-1",
        "Bearer access-2",
        "Bearer access-2",
        "Bearer access-2",
        "Bearer access-2",
    ]


def test_transient_503_and_401_on_refresh_never_latch_stopped_and_recover_on_ready(monkeypatch, tmp_path):
    """A 503 or 401 during /api/v1/auth/tokens/refresh must consume the old refresh token
    without replaying it, keep _control_auth_stopped=False, and immediately re-acquire
    when Gateway transitions back to ready (200 health)."""
    backend, _ = _make_backend(monkeypatch, tmp_path)
    clock = [1_000_000]
    mono = [200.0]
    backend._control_auth._now_ms = lambda: clock[0]
    backend._control_auth._monotonic = lambda: mono[0]

    async def _op(**_kwargs):
        return daemon_ipc.DaemonOperatorToken(
            token="nx_op_1", daemon_boot_id="boot-1", name=LOGIN["name"], project=LOGIN["project"]
        )

    monkeypatch.setattr(daemon_ipc, "fetch_operator_token", _op)

    gateway_ready = [True]
    mint_count = [0]
    refresh_count = [0]

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/api/v1/health":
            if not gateway_ready[0]:
                return httpx.Response(503, json={"status": "migrating"})
            return httpx.Response(200, json={"status": "ok"})
        if request.url.path == "/api/v1/auth/tokens":
            mint_count[0] += 1
            n = mint_count[0]
            return httpx.Response(
                201,
                json=_token(
                    clock[0],
                    token_id=f"tok-{n}",
                    family_id=f"fam-{n}",
                    access_token=f"access-{n}",
                    refresh_token=f"refresh-{n}",
                ),
            )
        if request.url.path == "/api/v1/auth/tokens/refresh":
            refresh_count[0] += 1
            return httpx.Response(503, json={"error": {"code": "gateway_migrating"}})
        return httpx.Response(200, json={"ok": True})

    transport = httpx.MockTransport(handler)
    monkeypatch.setattr(
        httpx,
        "AsyncClient",
        lambda *a, **kw: REAL_CLIENT(*a, **{**kw, "transport": transport}),
    )

    async def exercise():
        # Initial auth succeeds.
        st1 = await backend.status(NexusEmptyArgs(), None)
        assert st1.connected and st1.write_authenticated
        assert mint_count[0] == 1

        # Gateway enters 503 migrating right at refresh window.
        gateway_ready[0] = False
        clock[0] += 880_000
        st2 = await backend.status(NexusEmptyArgs(), None)
        assert st2.connected is False
        assert st2.write_authenticated is False
        assert backend._control_auth_stopped is False
        assert refresh_count[0] == 1

        # Gateway becomes ready IMMEDIATELY (without even waiting for backoff!).
        # The very first status() after ready must re-acquire immediately.
        gateway_ready[0] = True
        st3 = await backend.status(NexusEmptyArgs(), None)
        assert st3.connected is True
        assert st3.write_authenticated is True
        assert backend._control_auth_stopped is False
        assert mint_count[0] == 2
        assert refresh_count[0] == 1  # Old refresh token was never replayed.

    asyncio.run(exercise())


def test_daemon_boot_id_change_resets_backoff_and_reacquires_immediately(monkeypatch, tmp_path):
    """When daemon-ipc-endpoint.json updates to a new daemonBootId, stale backoff is
    cleared immediately and the very first request after ready mints a fresh bearer."""
    backend, _ = _make_backend(monkeypatch, tmp_path)
    mono = [500.0]
    backend._control_auth._monotonic = lambda: mono[0]

    sock_path = tmp_path / "daemon.sock"
    _write_daemon_manifest(tmp_path, sock_path, boot_id="boot-1", ipc_token="ipc-1")

    current_boot = ["boot-1"]

    async def _op(**_kwargs):
        b = current_boot[0]
        return daemon_ipc.DaemonOperatorToken(
            token=f"nx_op_{b}", daemon_boot_id=b, name=LOGIN["name"], project=LOGIN["project"]
        )

    monkeypatch.setattr(daemon_ipc, "fetch_operator_token", _op)

    mint_headers: list[str | None] = []
    members_auth: list[str | None] = []
    reject_boot1_members = [False]

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/api/v1/health":
            return httpx.Response(200, json={"status": "ok"})
        if request.url.path == "/api/v1/auth/tokens":
            op_hdr = request.headers.get("x-nexus-operator-token")
            mint_headers.append(op_hdr)
            n = len(mint_headers)
            return httpx.Response(
                201,
                json=_token(
                    token_id=f"tok-{n}",
                    family_id=f"fam-{n}",
                    access_token=f"access-{op_hdr}",
                    refresh_token=f"refresh-{n}",
                ),
            )
        if request.url.path == "/api/v1/members":
            auth = request.headers.get("authorization")
            members_auth.append(auth)
            if reject_boot1_members[0] and auth == "Bearer access-nx_op_boot-1":
                return httpx.Response(401, json={"error": "stale-boot-1"})
            if auth == "Bearer access-nx_op_boot-2":
                return httpx.Response(200, json={"members": [{"name": "Director"}]})
            return httpx.Response(200, json={"members": [{"name": "Director"}]})
        return httpx.Response(200, json={"ok": True})

    transport = httpx.MockTransport(handler)
    monkeypatch.setattr(
        httpx,
        "AsyncClient",
        lambda *a, **kw: REAL_CLIENT(*a, **{**kw, "transport": transport}),
    )

    async def exercise():
        # 1. Authenticate on boot-1.
        res1 = await backend._get("/api/v1/members")
        assert res1 == {"members": [{"name": "Director"}]}
        assert backend._control_auth_last_boot_id == "boot-1"

        # 2. Simulate 401 during restart -> enters backoff (retry_after = mono + 1.0).
        reject_boot1_members[0] = True
        with pytest.raises(RuntimeError, match="401"):
            await backend._get("/api/v1/members")
        assert backend._control_auth_stopped is False
        assert backend._control_auth_retry_after > mono[0]

        # 3. Daemon restarts with boot-2; DO NOT advance monotonic clock at all.
        current_boot[0] = "boot-2"
        _write_daemon_manifest(tmp_path, sock_path, boot_id="boot-2", ipc_token="ipc-2")

        # 4. Very first request after ready must clear backoff and succeed immediately!
        res2 = await backend._get("/api/v1/members")
        assert res2 == {"members": [{"name": "Director"}]}
        assert backend._control_auth_last_boot_id == "boot-2"
        assert backend._write_authenticated(GATEWAY)

    asyncio.run(exercise())
    assert mint_headers == ["nx_op_boot-1", "nx_op_boot-2"]
    assert members_auth[-1] == "Bearer access-nx_op_boot-2"


@pytest.mark.loopback
def test_loopback_daemon_gateway_restart_first_request_succeeds_without_lens_restart(
    monkeypatch, tmp_path
):
    """End-to-end isolated stack proof (real Unix-socket daemon IPC + real loopback HTTP
    Gateway): restart daemon & Gateway while NexusBackend stays running -> the very first
    request after ready automatically re-establishes local-operator auth and succeeds with
    no Lens restart and no Sign-in click."""
    backend, selected = _make_backend(monkeypatch, tmp_path)
    monkeypatch.setattr(httpx, "AsyncClient", REAL_CLIENT)

    state = {
        "boot_id": "boot-1",
        "ipc_token": "ipc-secret-1",
        "op_token": "op-secret-1",
        "valid_bearer": None,
        "mint_calls": 0,
        "ready": True,
        "posts": [],
    }
    sock_path = tmp_path / "daemon-ipc.sock"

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
                    self._send(503, {"status": "migrating", "error": {"code": "gateway_migrating"}})
                    return
                if self.path == "/api/v1/health":
                    self._send(200, {"status": "ok"})
                    return
                if self.headers.get("Authorization") != f"Bearer {state['valid_bearer']}":
                    self._send(401, {"error": {"code": "unauthorized", "message": "not logged in"}})
                    return
                self._send(200, {"members": [{"name": "Director"}]})

            def do_POST(self):
                length = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(length) or b"{}")
                if not state["ready"]:
                    self._send(503, {"error": {"code": "gateway_migrating"}})
                    return
                if self.path == "/api/v1/auth/tokens":
                    if self.headers.get("x-nexus-operator-token") != state["op_token"]:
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
                    self._send(401, {"error": {"code": "unauthorized", "message": "not logged in"}})
                    return
                state["posts"].append((self.path, body))
                self._send(200, {"ok": True, "id": "m_1"})

        gw_server = ThreadingHTTPServer(("127.0.0.1", 0), GatewayHandler)
        gw_thread = threading.Thread(target=gw_server.serve_forever, daemon=True)
        gw_thread.start()
        selected[0] = f"http://127.0.0.1:{gw_server.server_port}"

        try:
            # 1. Boot-1: initial auth + authenticated read succeeds.
            st1 = await backend.status(NexusEmptyArgs(), None)
            assert st1.connected and st1.write_authenticated
            members1 = await backend._get("/api/v1/members")
            assert members1 == {"members": [{"name": "Director"}]}
            assert state["mint_calls"] == 1

            # 2. Simulate daemon + Gateway restart: Gateway enters migrating (503), old bearer revoked,
            #    daemon writes new boot-2 manifest & rotates IPC + operator tokens.
            state["ready"] = False
            st_mid = await backend.status(NexusEmptyArgs(), None)
            assert st_mid.connected is False
            assert backend._control_auth_stopped is False

            state["boot_id"] = "boot-2"
            state["ipc_token"] = "ipc-secret-2"
            state["op_token"] = "op-secret-2"
            state["valid_bearer"] = None  # Old boot-1 bearer is no longer accepted!
            _write_daemon_manifest(tmp_path, sock_path, boot_id="boot-2", ipc_token="ipc-secret-2")
            state["ready"] = True

            # 3. VERY FIRST request after ready (NO Lens restart, NO Sign-in click, NO status() call first!):
            #    concurrent reads & a write must re-establish auth single-flight and succeed immediately!
            r1, r2 = await asyncio.gather(
                backend._get("/api/v1/members"),
                backend._get("/api/v1/members"),
            )
            assert r1 == {"members": [{"name": "Director"}]}
            assert r2 == {"members": [{"name": "Director"}]}
            assert state["mint_calls"] == 2  # Exactly 1 single-flight mint on boot-2!
            assert backend._control_auth_stopped is False

            await backend.post(NexusPostArgs(thread="test", message="hello after restart"), None)
            assert len(state["posts"]) == 1
        finally:
            gw_server.shutdown()
            gw_server.server_close()
            gw_thread.join(2)
            ipc_server.close()
            await ipc_server.wait_closed()

    asyncio.run(run_scenario())
