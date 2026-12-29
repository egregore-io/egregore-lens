from __future__ import annotations

import asyncio
import json
import struct
import pytest

from lens_nexus_plugin import daemon_ipc
from lens_nexus_plugin.backend import (
    NexusBackend,
    NexusDmArgs,
    NexusPostArgs,
    PluginCommandError,
)

_GEN_A = "a1b2c3d4e5f6470089abcdef01234567"
_GEN_B = "f7e6d5c4b3a2410089abcdef76543210"


def _run(coro):
    return asyncio.run(coro)


def _make_backend(*, local_bridge: bool = True, remote_override: bool = False) -> NexusBackend:
    backend = object.__new__(NexusBackend)
    backend._local_bridge_mode = local_bridge
    backend._is_remote_gateway_override = lambda: remote_override
    backend._session_source_generation = _GEN_A
    backend._login_in_progress = 0
    backend._note_message_for_questions = lambda *a, **kw: None
    return backend


def _write_endpoint(nexus_home, sock_path: str, token: str = "tok_test") -> None:
    nexus_home.mkdir(parents=True, exist_ok=True)
    endpoint = {
        "version": 1,
        "path": sock_path,
        "token": token,
        "daemonBootId": "boot_test_1",
        "createdAt": 1,
    }
    (nexus_home / "daemon-ipc-endpoint.json").write_text(json.dumps(endpoint), encoding="utf-8")


async def _serve_once_post(sock_path: str, expected_thread_id: str, received: list[dict]):
    async def handle(reader: asyncio.StreamReader, writer: asyncio.StreamWriter):
        raw_len = await reader.readexactly(4)
        (length,) = struct.unpack(">I", raw_len)
        payload = json.loads((await reader.readexactly(length)).decode("utf-8"))
        call = payload.get("call") or {}
        req_id = payload.get("requestId")
        if call.get("method") == "local.operator.proof.register":
            resp = {
                "version": 1,
                "requestId": req_id,
                "result": {
                    "ok": True,
                    "daemonBootId": "boot_test_1",
                    "attestation": {
                        "daemonBootId": "boot_test_1",
                        "pubkey": (call.get("params") or {}).get("pubkey", ""),
                        "pid": 1234,
                        "issuedAtMs": 1_000,
                        "expiresAtMs": 9_999_999_999_999,
                        "sig": "daemon-attestation-sig",
                    },
                },
            }
        else:
            received.append(payload)
            outer_params = call.get("params") or {}
            inner_params = outer_params.get("params") or {}
            if inner_params.get("expectedThreadId") != expected_thread_id:
                resp = {
                    "version": 1,
                    "requestId": req_id,
                    "error": {"code": "conflict", "message": "expectedThreadId mismatch"},
                }
            else:
                resp = {
                    "version": 1,
                    "requestId": req_id,
                    "result": {
                        "ok": True,
                        "callId": outer_params.get("callId"),
                        "status": "done",
                        "result": {"messageId": "m_ipc_ok"},
                    },
                }
        encoded = json.dumps(resp).encode("utf-8")
        writer.write(struct.pack(">I", len(encoded)) + encoded)
        await writer.drain()
        writer.close()
        await writer.wait_closed()

    return await asyncio.start_unix_server(handle, path=sock_path)


def test_dm_and_post_use_local_daemon_ipc_with_receipt_and_error_mapping(monkeypatch):
    seen: list[dict] = []

    async def fake_send(to: dict, body: str, **kwargs):
        seen.append({"to": to, "body": body, **kwargs})
        return "m_msg_1"

    monkeypatch.setattr(daemon_ipc, "send_message_post", fake_send)
    backend = _make_backend()

    dm_res = _run(
        backend.dm(
            NexusDmArgs(name="worker", message="hi", expectedGatewayUrl="bridge://local"),
            None,
        )
    )
    assert dm_res.ok is True
    assert seen[0]["to"] == {"verb": "dm", "name": "worker"}

    post_ok = _run(
        backend.post(
            NexusPostArgs(thread="general", message="hello", expectedGatewayUrl="bridge://local"),
            None,
        )
    )
    assert post_ok.ok is True
    assert seen[1]["to"] == {"verb": "post", "thread": "general"}
    assert seen[1]["expected_thread_id"] is None

    post_rcpt = _run(
        backend.post(
            NexusPostArgs(
                thread="general",
                message="with receipt",
                clientMessageId="cm_1",
                expectedThreadId="th_original",
                expectedGatewayUrl="bridge://local",
                expectedSourceGeneration=_GEN_A,
            ),
            None,
        )
    )
    assert post_rcpt.status == "accepted"
    assert post_rcpt.message_id == "m_msg_1"
    assert seen[2]["idempotency_key"] == "cm_1"
    assert seen[2]["expected_thread_id"] == "th_original"

    # Generation mismatch refuses before sending.
    stale = _run(
        backend.post(
            NexusPostArgs(
                thread="general",
                message="stale",
                clientMessageId="cm_stale",
                expectedGatewayUrl="bridge://local",
                expectedSourceGeneration=_GEN_B,
            ),
            None,
        )
    )
    assert stale.status == "refused"
    assert len(seen) == 3

    async def fake_uncertain(*a, **kw):
        raise daemon_ipc.DaemonIpcCommandUncertain("lost")

    monkeypatch.setattr(daemon_ipc, "send_message_post", fake_uncertain)
    unc = _run(
        backend.post(
            NexusPostArgs(
                thread="general",
                message="maybe",
                clientMessageId="cm_unc",
                expectedGatewayUrl="bridge://local",
            ),
            None,
        )
    )
    assert unc.status == "unknown"


def test_post_forwards_expected_thread_id_and_refuses_stale_at_ipc_boundary(tmp_path, monkeypatch):
    daemon_ipc.clear_live_command_key_cache()
    sock_path = str(tmp_path / "daemon.sock")
    _write_endpoint(tmp_path, sock_path)
    monkeypatch.setenv("NEXUS_HOME", str(tmp_path))

    async def scenario():
        received: list[dict] = []
        server = await _serve_once_post(sock_path, "th_live", received)
        async with server:
            backend = _make_backend()
            ok_res = await backend.post(
                NexusPostArgs(
                    thread="ops",
                    message="pinned ok",
                    clientMessageId="cm_pin_ok",
                    expectedThreadId="th_live",
                    expectedGatewayUrl="bridge://local",
                ),
                None,
            )
            stale_rcpt = await backend.post(
                NexusPostArgs(
                    thread="ops",
                    message="pinned stale",
                    clientMessageId="cm_pin_stale",
                    expectedThreadId="th_old",
                    expectedGatewayUrl="bridge://local",
                ),
                None,
            )
            with pytest.raises(PluginCommandError, match="expectedThreadId mismatch") as plain_err:
                await backend.post(
                    NexusPostArgs(
                        thread="ops",
                        message="pinned plain stale",
                        expectedThreadId="th_old",
                        expectedGatewayUrl="bridge://local",
                    ),
                    None,
                )
            with pytest.raises(PluginCommandError, match="Expected thread ID is invalid"):
                await backend.post(
                    NexusPostArgs(
                        thread="ops",
                        message="blank pin",
                        expectedThreadId="   ",
                        expectedGatewayUrl="bridge://local",
                    ),
                    None,
                )
        return received, ok_res, stale_rcpt, plain_err.value

    received, ok_res, stale_rcpt, plain_err = _run(scenario())
    assert ok_res.status == "accepted"
    assert ok_res.message_id == "m_ipc_ok"
    assert stale_rcpt.status == "refused"
    assert "expectedThreadId mismatch" in (stale_rcpt.reason or "")
    assert plain_err.kind == "user"
    assert [req["call"]["params"]["method"] for req in received] == [
        "message.post",
        "message.post",
        "message.post",
    ]
    assert [req["call"]["params"]["params"]["expectedThreadId"] for req in received] == [
        "th_live",
        "th_old",
        "th_old",
    ]
    assert all("caller" not in req and req["call"]["params"].get("operatorProof") for req in received)


def test_dm_refuses_during_login_and_preserves_ack_when_source_rotates(monkeypatch):
    calls: list[dict] = []
    noted: list[dict] = []

    async def boom(*a, **kw):
        raise AssertionError("must not send while sign-in is in progress")

    monkeypatch.setattr(daemon_ipc, "send_message_post", boom)
    login_backend = _make_backend()
    login_backend._login_in_progress = 1
    with pytest.raises(PluginCommandError, match="Sign-in is in progress") as err:
        _run(
            login_backend.dm(
                NexusDmArgs(name="worker", message="blocked", expectedGatewayUrl="bridge://local"),
                None,
            )
        )
    assert err.value.kind == "unavailable"

    for mutate in ("rotate_gen", "disable_bridge"):
        backend = _make_backend()
        backend._note_message_for_questions = lambda *a, **kw: noted.append(kw)

        async def send_then_mutate(to: dict, body: str, **kwargs):
            calls.append({"to": to, "body": body})
            if mutate == "rotate_gen":
                backend._session_source_generation = _GEN_B
            else:
                backend._local_bridge_mode = False
            return "m_dm_ack"

        monkeypatch.setattr(daemon_ipc, "send_message_post", send_then_mutate)
        res = _run(
            backend.dm(
                NexusDmArgs(name="worker", message="in-flight", expectedGatewayUrl="bridge://local"),
                None,
            )
        )
        assert res.ok is True

    assert len(calls) == 2
    assert noted == []


def test_dm_and_post_refuse_bridge_local_when_disabled_or_remote_override(monkeypatch):
    async def boom(*a, **kw):
        raise AssertionError("must not send when bridge is inactive")

    monkeypatch.setattr(daemon_ipc, "send_message_post", boom)

    for backend in (
        _make_backend(local_bridge=False, remote_override=False),
        _make_backend(local_bridge=True, remote_override=True),
    ):
        with pytest.raises(PluginCommandError):
            _run(backend.dm(NexusDmArgs(name="worker", message="hi", expectedGatewayUrl="bridge://local"), None))
        refused = _run(
            backend.post(
                NexusPostArgs(
                    thread="general",
                    message="hi",
                    clientMessageId="cm_off",
                    expectedGatewayUrl="bridge://local",
                ),
                None,
            )
        )
        assert refused.status == "refused"


def test_bridge_local_locked_operator_key_refuses_dm_dm_agent_and_post_with_zero_writes(monkeypatch):
    from lens_nexus_plugin import program_authority
    from lens_nexus_plugin.backend import NexusDmAgentArgs
    from lens_nexus_plugin.program_authority import OperatorKeyLocked

    writes: list[object] = []

    async def boom(*a, **kw):
        writes.append((a, kw))
        raise AssertionError("must not touch daemon IPC when operator key is locked")

    def locked(*_args, **_kwargs):
        raise OperatorKeyLocked()

    monkeypatch.setattr(program_authority, "operator_proof", locked)
    monkeypatch.setattr(daemon_ipc, "send_message_post", boom)
    monkeypatch.setattr(daemon_ipc, "send_dm_agent", boom)

    backend = _make_backend()
    with pytest.raises(PluginCommandError, match="not unlocked") as dm_err:
        _run(backend.dm(NexusDmArgs(name="worker", message="hello", expectedGatewayUrl="bridge://local"), None))
    assert dm_err.value.kind == "auth"

    dm_agent_res = _run(
        backend.dm_agent(
            NexusDmAgentArgs(agentId="a_1", message="hello", expectedGatewayUrl="bridge://local", idempotencyKey="k_lock"),
            None,
        )
    )
    assert dm_agent_res.status == "refused"
    assert "not unlocked" in (dm_agent_res.reason or "")

    with pytest.raises(PluginCommandError, match="not unlocked") as post_err:
        _run(backend.post(NexusPostArgs(thread="ops", message="hello", expectedGatewayUrl="bridge://local"), None))
    assert post_err.value.kind == "auth"

    post_rcpt = _run(
        backend.post(
            NexusPostArgs(
                thread="ops",
                message="hello",
                clientMessageId="cm_lock",
                expectedGatewayUrl="bridge://local",
            ),
            None,
        )
    )
    assert post_rcpt.status == "refused"
    assert "not unlocked" in (post_rcpt.reason or "")
    assert writes == []


@pytest.mark.skipif(not hasattr(asyncio, "start_unix_server"), reason="Unix sockets required")
def test_bridge_local_refuses_before_writing_when_operator_proof_register_unavailable(tmp_path, monkeypatch):
    from lens_nexus_plugin.backend import NexusDmAgentArgs

    daemon_ipc.clear_live_command_key_cache()
    sock_path = str(tmp_path / "daemon.sock")
    _write_endpoint(tmp_path, sock_path)
    monkeypatch.setenv("NEXUS_HOME", str(tmp_path))

    seen_methods: list[str] = []

    async def scenario():
        async def handle(reader: asyncio.StreamReader, writer: asyncio.StreamWriter):
            raw_len = await reader.readexactly(4)
            (length,) = struct.unpack(">I", raw_len)
            payload = json.loads((await reader.readexactly(length)).decode("utf-8"))
            call = payload.get("call") or {}
            seen_methods.append(call.get("method") or call.get("kind") or "")
            resp = {
                "version": 1,
                "requestId": payload.get("requestId"),
                "error": {"code": "forbidden", "message": "operator key registration disabled"},
            }
            encoded = json.dumps(resp).encode("utf-8")
            writer.write(struct.pack(">I", len(encoded)) + encoded)
            await writer.drain()
            writer.close()
            await writer.wait_closed()

        server = await asyncio.start_unix_server(handle, path=sock_path)
        async with server:
            backend = _make_backend()
            res = await backend.dm_agent(
                NexusDmAgentArgs(
                    agentId="a_1",
                    message="hello",
                    expectedGatewayUrl="bridge://local",
                    idempotencyKey="k_unavail",
                ),
                None,
            )
            return res

    res = _run(scenario())
    assert res.status == "refused"
    assert seen_methods == ["local.operator.proof.register"]


@pytest.mark.skipif(not hasattr(asyncio, "start_unix_server"), reason="Unix sockets required")
def test_bridge_local_source_rotation_during_proof_or_registration_refuses_with_zero_writes(tmp_path, monkeypatch):
    from lens_nexus_plugin import program_authority
    from lens_nexus_plugin.backend import NexusDmAgentArgs, NexusRenameAgentArgs

    daemon_ipc.clear_live_command_key_cache()
    sock_path = str(tmp_path / "daemon.sock")
    _write_endpoint(tmp_path, sock_path)
    monkeypatch.setenv("NEXUS_HOME", str(tmp_path))

    # 1. Rotation during login-session operator_proof refuses before touching daemon IPC.
    backend = _make_backend()
    ipc_calls: list[str] = []

    def rotating_proof(*_args, **_kwargs):
        backend._session_source_generation = _GEN_B
        return "test-proof"

    async def boom(*a, **kw):
        ipc_calls.append("wrote")
        raise AssertionError("must not dispatch after source rotated during operator_proof")

    monkeypatch.setattr(program_authority, "operator_proof", rotating_proof)
    monkeypatch.setattr(daemon_ipc, "send_message_post", boom)
    monkeypatch.setattr(daemon_ipc, "send_dm_agent", boom)

    with pytest.raises(PluginCommandError, match="source changed"):
        _run(backend.dm(NexusDmArgs(name="worker", message="hi", expectedGatewayUrl="bridge://local"), None))

    backend._session_source_generation = _GEN_A
    dm_agent_res = _run(
        backend.dm_agent(
            NexusDmAgentArgs(agentId="a_1", message="hi", expectedGatewayUrl="bridge://local", idempotencyKey="k_rot1"),
            None,
        )
    )
    assert dm_agent_res.status == "refused"

    backend._session_source_generation = _GEN_A
    post_res = _run(
        backend.post(
            NexusPostArgs(thread="ops", message="hi", clientMessageId="cm_rot1", expectedGatewayUrl="bridge://local"),
            None,
        )
    )
    assert post_res.status == "refused"
    assert ipc_calls == []

    # 2. Rotation during async local.operator.proof.register refuses before writing live.command.
    monkeypatch.undo()
    monkeypatch.setenv("NEXUS_HOME", str(tmp_path))
    monkeypatch.setattr(program_authority, "operator_proof", lambda *_a, **_kw: "test-proof")
    daemon_ipc.clear_live_command_key_cache()

    async def scenario_rotate_during_register():
        seen_methods: list[str] = []
        backend2 = _make_backend()

        async def handle(reader: asyncio.StreamReader, writer: asyncio.StreamWriter):
            raw_len = await reader.readexactly(4)
            (length,) = struct.unpack(">I", raw_len)
            payload = json.loads((await reader.readexactly(length)).decode("utf-8"))
            call = payload.get("call") or {}
            method = call.get("method") or call.get("kind") or ""
            seen_methods.append(method)
            # Rotate source generation right as key registration returns.
            backend2._session_source_generation = _GEN_B
            resp = {
                "version": 1,
                "requestId": payload.get("requestId"),
                "result": {
                    "ok": True,
                    "daemonBootId": "boot_test_1",
                    "attestation": {
                        "daemonBootId": "boot_test_1",
                        "pubkey": (call.get("params") or {}).get("pubkey", ""),
                        "pid": 1234,
                        "issuedAtMs": 1_000,
                        "expiresAtMs": 9_999_999_999_999,
                        "sig": "daemon-attestation-sig",
                    },
                },
            }
            encoded = json.dumps(resp).encode("utf-8")
            writer.write(struct.pack(">I", len(encoded)) + encoded)
            await writer.drain()
            writer.close()
            await writer.wait_closed()

        server = await asyncio.start_unix_server(handle, path=sock_path)
        async with server:
            res = await backend2.dm_agent(
                NexusDmAgentArgs(
                    agentId="a_1",
                    message="hi",
                    expectedGatewayUrl="bridge://local",
                    idempotencyKey="k_rot_reg",
                ),
                None,
            )
            return res, seen_methods

    res2, seen_methods = _run(scenario_rotate_during_register())
    assert res2.status == "refused"
    assert seen_methods == ["local.operator.proof.register"]

    # 3. Rotation during async daemon_caller lookup on rename_agent refuses before writing admin.rename.
    backend3 = _make_backend()
    backend3._invalidate_affordance_cache = lambda *a, **kw: None
    backend3._observers = type("Obs", (), {"rename": lambda *a, **kw: None})()

    async def rotating_caller(_nexus_home=None):
        backend3._session_source_generation = _GEN_B
        return {"name": "lens", "project": "default", "agentId": "a_lens", "sessionId": "s_lens",
                "runtimeId": "s_lens", "kind": "system", "tier": "system", "locality": "local",
                "clientKey": "k"}

    monkeypatch.setattr(program_authority, "daemon_caller", rotating_caller)
    with pytest.raises(PluginCommandError, match="source changed"):
        _run(backend3.rename_agent(NexusRenameAgentArgs(source="a_1", newName="beta"), None))


@pytest.mark.skipif(not hasattr(asyncio, "start_unix_server"), reason="Unix sockets required")
def test_bridge_local_rotation_during_unix_connect_writes_zero_command_bytes_and_preserves_acks(tmp_path, monkeypatch):
    from lens_nexus_plugin import program_authority
    from lens_nexus_plugin.backend import NexusDmAgentArgs, NexusRenameAgentArgs

    daemon_ipc.clear_live_command_key_cache()
    sock_path = str(tmp_path / "daemon.sock")
    _write_endpoint(tmp_path, sock_path)
    monkeypatch.setenv("NEXUS_HOME", str(tmp_path))
    monkeypatch.setattr(program_authority, "operator_proof", lambda *_a, **_kw: "test-proof")

    real_open = asyncio.open_unix_connection

    async def scenario():
        # Prime the attested key first so the test exercises connect on the command write itself.
        command_bytes_seen: list[bytes] = []
        active_backend: list[NexusBackend] = []
        rotate_on_next_connect = {"enabled": False, "mode": "generation"}
        rotate_after_read = {"enabled": False}

        async def handle(reader: asyncio.StreamReader, writer: asyncio.StreamWriter):
            raw_len = await reader.read(4)
            if not raw_len:
                writer.close()
                await writer.wait_closed()
                return
            (length,) = struct.unpack(">I", raw_len)
            body = await reader.readexactly(length)
            payload = json.loads(body.decode("utf-8"))
            call = payload.get("call") or {}
            req_id = payload.get("requestId")
            if call.get("method") == "local.operator.proof.register":
                resp = {
                    "version": 1,
                    "requestId": req_id,
                    "result": {
                        "ok": True,
                        "daemonBootId": "boot_test_1",
                        "attestation": {
                            "daemonBootId": "boot_test_1",
                            "pubkey": (call.get("params") or {}).get("pubkey", ""),
                            "pid": 1234,
                            "issuedAtMs": 1_000,
                            "expiresAtMs": 9_999_999_999_999,
                            "sig": "daemon-attestation-sig",
                        },
                    },
                }
            else:
                command_bytes_seen.append(body)
                if rotate_after_read["enabled"] and active_backend:
                    active_backend[0]._session_source_generation = _GEN_B
                outer = call.get("params") or {}
                resp = {
                    "version": 1,
                    "requestId": req_id,
                    "result": {
                        "ok": True,
                        "callId": outer.get("callId", "c1"),
                        "status": "done",
                        "result": {"messageId": "m_ack_preserved"},
                    },
                }
            encoded = json.dumps(resp).encode("utf-8")
            writer.write(struct.pack(">I", len(encoded)) + encoded)
            await writer.drain()
            writer.close()
            await writer.wait_closed()

        async def wrapped_open(path, *args, **kwargs):
            conn = await real_open(path, *args, **kwargs)
            if rotate_on_next_connect["enabled"] and active_backend:
                rotate_on_next_connect["enabled"] = False
                if rotate_on_next_connect["mode"] == "login":
                    active_backend[0]._login_in_progress = 1
                else:
                    active_backend[0]._session_source_generation = _GEN_B
            return conn

        monkeypatch.setattr(asyncio, "open_unix_connection", wrapped_open)
        server = await asyncio.start_unix_server(handle, path=sock_path)
        async with server:
            # Prime attested key once.
            ep = daemon_ipc.read_daemon_ipc_endpoint(tmp_path)
            await daemon_ipc._ensure_live_command_key(ep, timeout=3.0)

            # 1. Rotation during open_unix_connection on dm_agent -> 0 command bytes, definite refusal.
            b_dm_agent = _make_backend()
            active_backend[:] = [b_dm_agent]
            rotate_on_next_connect.update(enabled=True, mode="generation")
            res_dm_agent = await b_dm_agent.dm_agent(
                NexusDmAgentArgs(
                    agentId="a_1",
                    message="blocked on connect",
                    expectedGatewayUrl="bridge://local",
                    idempotencyKey="k_conn_dm_agent",
                ),
                None,
            )
            assert res_dm_agent.status == "refused"

            # 2. Login start during open_unix_connection on post -> 0 command bytes, definite refusal.
            b_post = _make_backend()
            active_backend[:] = [b_post]
            rotate_on_next_connect.update(enabled=True, mode="login")
            res_post = await b_post.post(
                NexusPostArgs(
                    thread="ops",
                    message="blocked on connect",
                    clientMessageId="cm_conn_post",
                    expectedGatewayUrl="bridge://local",
                ),
                None,
            )
            assert res_post.status == "refused"

            # 3. Rotation during open_unix_connection on dm -> 0 command bytes, definite refusal.
            b_dm = _make_backend()
            active_backend[:] = [b_dm]
            rotate_on_next_connect.update(enabled=True, mode="generation")
            with pytest.raises(PluginCommandError, match="source changed"):
                await b_dm.dm(
                    NexusDmArgs(name="worker", message="blocked on connect", expectedGatewayUrl="bridge://local"),
                    None,
                )

            # 4. Rotation during open_unix_connection on rename_agent -> 0 command bytes, definite refusal.
            b_rename = _make_backend()
            b_rename._invalidate_affordance_cache = lambda *a, **kw: None
            b_rename._observers = type("Obs", (), {"rename": lambda *a, **kw: None})()
            active_backend[:] = [b_rename]
            rotate_on_next_connect.update(enabled=True, mode="generation")
            with pytest.raises(PluginCommandError, match="source changed"):
                await b_rename.rename_agent(NexusRenameAgentArgs(source="a_1", newName="beta"), None)

            # Allow any closed sockets to settle on the server loop; zero command bytes may have arrived.
            await asyncio.sleep(0.05)
            assert command_bytes_seen == []

            # 5. Rotation AFTER bytes are written while waiting for daemon reply preserves accepted ack.
            b_ack = _make_backend()
            active_backend[:] = [b_ack]
            rotate_after_read["enabled"] = True
            ack_res = await b_ack.dm_agent(
                NexusDmAgentArgs(
                    agentId="a_1",
                    message="preserve ack",
                    expectedGatewayUrl="bridge://local",
                    idempotencyKey="k_ack_keep",
                ),
                None,
            )
            assert ack_res.status == "accepted"
            assert ack_res.message_id == "m_ack_preserved"
            assert len(command_bytes_seen) == 1

    _run(scenario())


def test_bridge_local_rotation_during_windows_pipe_open_writes_zero_command_bytes(monkeypatch):
    from lens_nexus_plugin import program_authority
    from lens_nexus_plugin.backend import NexusDmAgentArgs, NexusRenameAgentArgs

    daemon_ipc.clear_live_command_key_cache()
    pipe_path = r"\\.\pipe\nexus-daemon-ipc-rotate-test"
    endpoint = daemon_ipc.DaemonIpcEndpoint(path=pipe_path, token="tok_win", daemon_boot_id="boot_win")
    monkeypatch.setattr(daemon_ipc, "read_daemon_ipc_endpoint", lambda *_a, **_kw: endpoint)
    monkeypatch.setattr(program_authority, "operator_proof", lambda *_a, **_kw: "test-proof")

    # Seed attested key for the Windows pipe endpoint so the test hits the command write pipe open.
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
    from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
    import base64

    priv = Ed25519PrivateKey.generate()
    pub_b64 = base64.b64encode(priv.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)).decode("ascii")
    daemon_ipc._LIVE_COMMAND_KEYS[(pipe_path, "boot_win")] = (
        priv,
        {
            "daemonBootId": "boot_win",
            "pubkey": pub_b64,
            "pid": 1234,
            "issuedAtMs": 1_000,
            "expiresAtMs": 9_999_999_999_999,
            "sig": "win-att",
        },
    )

    writes: list[bytes] = []
    active_backend: list[NexusBackend] = []

    class _FakePipe:
        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def write(self, data: bytes) -> int:
            writes.append(data)
            return len(data)

        def read(self, count: int = -1) -> bytes:
            return b""

        def flush(self):
            pass

    def rotating_open(path, timeout):
        if active_backend:
            active_backend[0]._session_source_generation = _GEN_B
        return _FakePipe()

    monkeypatch.setattr(daemon_ipc, "_open_windows_named_pipe", rotating_open)

    b_dm = _make_backend()
    active_backend[:] = [b_dm]
    res_dm = _run(
        b_dm.dm_agent(
            NexusDmAgentArgs(
                agentId="a_1",
                message="win blocked",
                expectedGatewayUrl="bridge://local",
                idempotencyKey="k_win_rot",
            ),
            None,
        )
    )
    assert res_dm.status == "refused"

    b_rename = _make_backend()
    b_rename._invalidate_affordance_cache = lambda *a, **kw: None
    b_rename._observers = type("Obs", (), {"rename": lambda *a, **kw: None})()
    active_backend[:] = [b_rename]
    with pytest.raises(PluginCommandError, match="source changed"):
        _run(b_rename.rename_agent(NexusRenameAgentArgs(source="a_1", newName="beta"), None))

    assert writes == []
