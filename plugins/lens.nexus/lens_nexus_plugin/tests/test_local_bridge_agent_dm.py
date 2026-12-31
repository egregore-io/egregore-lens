from __future__ import annotations

import asyncio
import json
from pathlib import Path
import struct
import pytest

from lens_nexus_plugin import daemon_ipc
from lens_nexus_plugin.backend import (
    NexusAgentArgs,
    NexusBackend,
    NexusDmAgentArgs,
)


def _run(coro):
    return asyncio.run(coro)


def _make_backend() -> NexusBackend:
    backend = object.__new__(NexusBackend)
    backend._local_bridge_mode = True
    backend._is_remote_gateway_override = lambda: False
    backend._login_in_progress = 0
    backend._session_source_generation = "a1b2c3d4e5f6470089abcdef01234567"
    backend._note_message_for_questions = lambda *a, **kw: None
    backend._invalidate_affordance_cache = lambda *a, **kw: None
    return backend


def _verify_signed_live_command(req: dict, expected_pubkey_b64: str, expected_boot_id: str) -> dict:
    import base64
    import hashlib
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

    assert "caller" not in req, f"live.command must not claim a system/agent caller: {req}"
    call = req["call"]
    assert call["mode"] == "query"
    assert call["method"] == "live.command"
    params = call["params"]
    proof = params["operatorProof"]
    assert proof["daemonBootId"] == expected_boot_id
    assert proof["action"] == "live.command"
    assert proof["attestation"]["pubkey"] == expected_pubkey_b64
    canonical = json.dumps(
        {"callId": params["callId"], "method": params["method"], "params": params["params"]},
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
    )
    assert proof["targetDigest"] == hashlib.sha256(canonical.encode("utf-8")).hexdigest()
    signing_bytes = (
        f"nexus-operator-proof-v1\n{proof['daemonBootId']}\nlive.command\n"
        f"{proof['targetDigest']}\n{proof['nonce']}\n{proof['issuedAtMs']}"
    ).encode("utf-8")
    pub = Ed25519PublicKey.from_public_bytes(base64.b64decode(expected_pubkey_b64))
    pub.verify(base64.b64decode(proof["sig"]), signing_bytes)
    return params


def test_agent_show_and_affordances_use_local_daemon_ipc(monkeypatch):
    calls: list[tuple[str, object]] = []

    async def fake_show(agent_id: str, **kwargs):
        calls.append(("agent.show", agent_id))
        return {
            "agent": {
                "agentId": agent_id,
                "name": "worker",
                "harness": "codex",
                "presence": "online",
                "remote": False,
                "disabled": False,
            },
            "runtimes": [],
        }

    stored_meta = {"metadata": {"lens": {"project": "alpha", "keep": "yes"}, "role": "builder"}}

    async def fake_get_meta(agent_id: str, **kwargs):
        calls.append(("metadata.get", agent_id))
        return {"metadata": dict(stored_meta["metadata"])}

    async def fake_set_meta(agent_id: str, metadata: dict, **kwargs):
        calls.append(("metadata.set", metadata))
        stored_meta["metadata"] = {**stored_meta["metadata"], **metadata}
        return {"metadata": stored_meta["metadata"]}

    monkeypatch.setattr(daemon_ipc, "query_agent_show", fake_show)
    monkeypatch.setattr(daemon_ipc, "query_agent_metadata", fake_get_meta)
    monkeypatch.setattr(daemon_ipc, "set_agent_metadata", fake_set_meta)

    backend = _make_backend()
    result = _run(backend.agent_show(NexusAgentArgs(agentId="a_1"), None))
    assert result.agent.agent_id == "a_1"
    assert result.agent.project == "alpha"
    assert result.agent.job_role == "builder"

    _run(backend._patch_lens_agent_affordances("a_1", {"role": "reviewer", "project": None}))
    assert ("agent.show", "a_1") in calls
    # RFC 7396 merge patch: send lens_patch directly (including None) without read-modify-write.
    assert ("metadata.set", {"lens": {"role": "reviewer", "project": None}}) in calls
    assert calls.count(("metadata.get", "a_1")) == 1  # only from agent_show above, never from patch


def test_dm_agent_bridge_local_accepted_refused_uncertain_and_remote_guard(monkeypatch):
    backend = _make_backend()
    sent: list[dict] = []

    async def fake_send_ok(agent_id: str, body: str, **kwargs):
        sent.append({"agent_id": agent_id, "body": body, **kwargs})
        return "m_local_1"

    monkeypatch.setattr(daemon_ipc, "send_dm_agent", fake_send_ok)
    ok = _run(
        backend.dm_agent(
            NexusDmAgentArgs(
                agentId="a_1",
                message="hello",
                expectedGatewayUrl="bridge://local",
                idempotencyKey="k_1",
                metadata={
                    "relay": {
                        "source": "action-board",
                        "thread": "D-1/TH-2",
                        "author": "operator",
                    },
                },
            ),
            None,
        )
    )
    assert ok.status == "accepted"
    assert ok.message_id == "m_local_1"
    assert sent[0]["idempotency_key"] == "k_1"
    assert sent[0]["metadata"] == {
        "relay": {"source": "action-board", "thread": "D-1/TH-2", "author": "operator"},
    }

    # Disabled local bridge mode refuses bridge://local instead of bypassing the switch.
    backend._local_bridge_mode = False
    disabled = _run(
        backend.dm_agent(
            NexusDmAgentArgs(agentId="a_1", message="hi", expectedGatewayUrl="bridge://local", idempotencyKey="k_off"),
            None,
        )
    )
    assert disabled.status == "refused"
    assert len(sent) == 1

    # Active remote Gateway override also refuses bridge://local.
    backend._local_bridge_mode = True
    backend._is_remote_gateway_override = lambda: True
    overridden = _run(
        backend.dm_agent(
            NexusDmAgentArgs(agentId="a_1", message="hi", expectedGatewayUrl="bridge://local", idempotencyKey="k_ovr"),
            None,
        )
    )
    assert overridden.status == "refused"
    assert len(sent) == 1
    backend._is_remote_gateway_override = lambda: False

    remote = _run(
        backend.dm_agent(
            NexusDmAgentArgs(
                agentId="a_1",
                message="hello",
                expectedGatewayUrl="bridge://local",
                node="peer-node",
                idempotencyKey="k_remote",
            ),
            None,
        )
    )
    assert remote.status == "refused"
    assert len(sent) == 1

    async def fake_send_refused(*a, **kw):
        raise daemon_ipc.DaemonIpcCommandRefused("denied")

    monkeypatch.setattr(daemon_ipc, "send_dm_agent", fake_send_refused)
    refused = _run(
        backend.dm_agent(
            NexusDmAgentArgs(agentId="a_1", message="hi", expectedGatewayUrl="bridge://local", idempotencyKey="k_refused"),
            None,
        )
    )
    assert refused.status == "refused"
    assert "nothing was sent" in (refused.reason or "")

    async def fake_send_uncertain(*a, **kw):
        raise daemon_ipc.DaemonIpcCommandUncertain("lost reply")

    monkeypatch.setattr(daemon_ipc, "send_dm_agent", fake_send_uncertain)
    uncertain = _run(
        backend.dm_agent(
            NexusDmAgentArgs(agentId="a_1", message="hi", expectedGatewayUrl="bridge://local", idempotencyKey="k_uncertain"),
            None,
        )
    )
    assert uncertain.status == "unknown"


@pytest.mark.skipif(not hasattr(asyncio, "start_unix_server"), reason="Unix sockets required")
@pytest.mark.parametrize("gateway", [False, True])
def test_send_daemon_ipc_command_roundtrip_unix_socket(tmp_path: Path, monkeypatch, gateway):
    import base64
    import hashlib
    import os
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

    monkeypatch.setattr(daemon_ipc, "_desktop_backend", lambda: True)
    if gateway:
        (tmp_path / "gateway.json").write_text('{"url":"http://127.0.0.1:47000"}')
    with pytest.raises(daemon_ipc.DaemonIpcUnavailable, match="program authentication"):
        _run(daemon_ipc.fetch_operator_token(nexus_home=tmp_path))
    daemon_ipc.clear_live_command_key_cache()
    sock_path = tmp_path / "daemon-ipc.sock"
    manifest = tmp_path / "daemon-ipc-endpoint.json"
    manifest.write_text(
        json.dumps(
            {
                "version": 1,
                "path": str(sock_path),
                "token": "tok_secret",
                "daemonBootId": "boot_1",
            }
        ),
        encoding="utf-8",
    )
    seen: list[dict] = []
    registered_pub: list[str] = []

    async def run_case():
        async def handle(reader: asyncio.StreamReader, writer: asyncio.StreamWriter):
            header = await reader.readexactly(4)
            (length,) = struct.unpack(">I", header)
            req = json.loads((await reader.readexactly(length)).decode("utf-8"))
            seen.append(req)
            method = req["call"]["method"]
            if method == "local.operator.proof.register":
                pubkey = req["call"]["params"]["pubkey"]
                registered_pub.append(pubkey)
                resp = {
                    "version": 1,
                    "requestId": req["requestId"],
                    "result": {
                        "ok": True,
                        "daemonBootId": "boot_1",
                        "attestation": {
                            "daemonBootId": "boot_1",
                            "pubkey": pubkey,
                            "pid": os.getpid(),
                            "issuedAtMs": 1_000,
                            "expiresAtMs": 9_999_999_999_999,
                            "sig": "daemon-attestation-sig",
                        },
                    },
                }
            else:
                resp = {
                    "version": 1,
                    "requestId": req["requestId"],
                    "result": {
                        "ok": True,
                        "callId": req["call"]["params"]["callId"],
                        "status": "done",
                        "result": {"messageId": "m_ipc_42"},
                    },
                }
            body = json.dumps(resp).encode("utf-8")
            writer.write(struct.pack(">I", len(body)) + body)
            await writer.drain()
            writer.close()
            await writer.wait_closed()

        server = await asyncio.start_unix_server(handle, path=str(sock_path))
        try:
            msg_id = await daemon_ipc.send_dm_agent(
                "a_local",
                "ping",
                idempotency_key="idem_99",
                nexus_home=tmp_path,
            )
        finally:
            server.close()
            await server.wait_closed()
        return msg_id

    msg_id = _run(run_case())
    assert msg_id == "m_ipc_42"
    assert len(seen) == 2
    assert seen[0]["call"]["method"] == "local.operator.proof.register"
    assert "caller" not in seen[0]
    live_params = _verify_signed_live_command(seen[1], registered_pub[0], "boot_1")
    assert "operatorProof" not in seen[0]
    outer = seen[1]["operatorProof"]
    assert outer["action"] == "daemon.ipc"
    assert outer["nonce"] != live_params["operatorProof"]["nonce"]
    target = json.dumps(seen[1]["call"], sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    assert outer["targetDigest"] == hashlib.sha256(target.encode()).hexdigest()
    signed = "\n".join(["nexus-operator-proof-v1", "boot_1", "daemon.ipc", outer["targetDigest"],
                        outer["nonce"], str(outer["issuedAtMs"])])
    pub = Ed25519PublicKey.from_public_bytes(base64.b64decode(registered_pub[0]))
    pub.verify(base64.b64decode(outer["sig"]), signed.encode())
    assert live_params["callId"] == "idem_99"
    assert live_params["method"] == "message.dm"
    assert live_params["params"] == {
        "agentId": "a_local",
        "body": "ping",
        "mention": [],
        "idempotencyKey": "idem_99",
    }


@pytest.mark.skipif(not hasattr(asyncio, "start_unix_server"), reason="Unix sockets required")
@pytest.mark.parametrize(
    "error_payload,expected_exc",
    [
        ({"code": "timeout", "message": "upstream timed out"}, daemon_ipc.DaemonIpcCommandUncertain),
        ({"code": -32000, "message": "internal error"}, daemon_ipc.DaemonIpcCommandUncertain),
        ({"code": -32011, "message": "delivery uncertain"}, daemon_ipc.DaemonIpcCommandUncertain),
        ({"message": "unexpected failure"}, daemon_ipc.DaemonIpcCommandUncertain),
        ({"code": "invalid_params", "message": "bad target"}, daemon_ipc.DaemonIpcCommandRefused),
        ({"code": -32001, "message": "unauthorized"}, daemon_ipc.DaemonIpcCommandRefused),
        ({"code": -32007, "message": "forbidden by hook timeout policy"}, daemon_ipc.DaemonIpcCommandRefused),
    ],
)
def test_send_daemon_ipc_command_classifies_post_write_errors(tmp_path: Path, error_payload, expected_exc):
    daemon_ipc.clear_live_command_key_cache()
    sock_path = tmp_path / "daemon-ipc.sock"
    manifest = tmp_path / "daemon-ipc-endpoint.json"
    manifest.write_text(
        json.dumps(
            {
                "version": 1,
                "path": str(sock_path),
                "token": "tok_secret",
                "daemonBootId": "boot_1",
            }
        ),
        encoding="utf-8",
    )

    async def run_case():
        async def handle(reader: asyncio.StreamReader, writer: asyncio.StreamWriter):
            header = await reader.readexactly(4)
            (length,) = struct.unpack(">I", header)
            req = json.loads((await reader.readexactly(length)).decode("utf-8"))
            if req["call"]["method"] == "local.operator.proof.register":
                resp = {
                    "version": 1,
                    "requestId": req["requestId"],
                    "result": {
                        "ok": True,
                        "daemonBootId": "boot_1",
                        "attestation": {
                            "daemonBootId": "boot_1",
                            "pubkey": req["call"]["params"]["pubkey"],
                            "pid": 1234,
                            "issuedAtMs": 1_000,
                            "expiresAtMs": 9_999_999_999_999,
                            "sig": "daemon-attestation-sig",
                        },
                    },
                }
            else:
                resp = {"version": 1, "requestId": req["requestId"], "error": error_payload}
            body = json.dumps(resp).encode("utf-8")
            writer.write(struct.pack(">I", len(body)) + body)
            await writer.drain()
            writer.close()
            await writer.wait_closed()

        server = await asyncio.start_unix_server(handle, path=str(sock_path))
        try:
            with pytest.raises(expected_exc):
                await daemon_ipc.send_dm_agent(
                    "a_local",
                    "ping",
                    idempotency_key="idem_err",
                    nexus_home=tmp_path,
                )
        finally:
            server.close()
            await server.wait_closed()

    _run(run_case())


def test_windows_pipe_malformed_post_write_reply_is_uncertain(monkeypatch, tmp_path: Path):
    import io

    class _FakePipe:
        def __init__(self, reply: bytes):
            self._reply = io.BytesIO(reply)

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def write(self, data: bytes) -> int:
            return len(data)

        def read(self, count: int = -1) -> bytes:
            return self._reply.read(count)

        def flush(self):
            pass

    # Post-write non-object JSON frame -> DaemonIpcCommandUncertain (never falsely refused).
    body = b"[]"
    fake_reply = struct.pack(">I", len(body)) + body

    def fake_open_ok(path, timeout):
        return _FakePipe(fake_reply)

    monkeypatch.setattr(daemon_ipc, "_open_windows_named_pipe", fake_open_ok)
    endpoint = daemon_ipc.DaemonIpcEndpoint(
        path=r"\\.\pipe\nexus-daemon-ipc-test",
        token="tok_secret",
        daemon_boot_id="boot_1",
    )
    with pytest.raises(daemon_ipc.DaemonIpcCommandUncertain):
        _run(
            daemon_ipc.send_daemon_ipc_command(
                endpoint,
                kind="message.post.send",
                params={"to": {"verb": "dm", "agentId": "a_1"}, "body": "hi"},
                idempotency_key="idem_win_bad",
            )
        )

    # Pre-write open failure -> DaemonIpcUnavailable (nothing left Lens).
    def fake_open_fail(path, timeout):
        raise FileNotFoundError("pipe missing")

    monkeypatch.setattr(daemon_ipc, "_open_windows_named_pipe", fake_open_fail)
    with pytest.raises(daemon_ipc.DaemonIpcUnavailable):
        _run(
            daemon_ipc.send_daemon_ipc_command(
                endpoint,
                kind="message.post.send",
                params={"to": {"verb": "dm", "agentId": "a_1"}, "body": "hi"},
                idempotency_key="idem_win_missing",
            )
        )

    # Blocked pipe.write completing after wait_for timeout -> DaemonIpcCommandUncertain.
    import threading

    release_write = threading.Event()
    write_finished = threading.Event()

    class _BlockedWritePipe:
        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def write(self, data: bytes) -> int:
            release_write.wait(timeout=2.0)
            write_finished.set()
            return len(data)

        def read(self, count: int = -1) -> bytes:
            return b""

        def flush(self):
            pass

    monkeypatch.setattr(daemon_ipc, "_open_windows_named_pipe", lambda path, timeout: _BlockedWritePipe())
    try:
        with pytest.raises(daemon_ipc.DaemonIpcCommandUncertain):
            _run(
                daemon_ipc.send_daemon_ipc_command(
                    endpoint,
                    kind="message.post.send",
                    params={"to": {"verb": "dm", "agentId": "a_1"}, "body": "hi"},
                    idempotency_key="idem_win_blocked",
                    timeout=0.05,
                )
            )
    finally:
        release_write.set()
        write_finished.wait(timeout=2.0)
