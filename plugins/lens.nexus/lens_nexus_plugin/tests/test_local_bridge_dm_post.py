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
        received.append(payload)
        call = payload.get("call") or {}
        params = call.get("params") or {}
        req_id = payload.get("requestId")
        if params.get("expectedThreadId") != expected_thread_id:
            resp = {
                "version": 1,
                "requestId": req_id,
                "error": {"code": "conflict", "message": "expectedThreadId mismatch"},
            }
        else:
            resp = {
                "version": 1,
                "requestId": req_id,
                "result": {"messageId": "m_ipc_ok"},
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
    assert [req["call"]["params"]["expectedThreadId"] for req in received] == [
        "th_live",
        "th_old",
        "th_old",
    ]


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
