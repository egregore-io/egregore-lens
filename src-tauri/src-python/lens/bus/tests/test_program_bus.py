"""Verify the caller on wire independently of the logical consumer."""

import io
import json
from unittest.mock import MagicMock

import pytest

from lens.bus import nexus_transport as transport
from lens.domains.board import bus_attribution as board


def test_bus_consumers_never_claim_operator(tmp_path, monkeypatch):
    monkeypatch.setattr(
        "lens.program_identity.ipc_auth",
        lambda home: {"name": "lens", "kind": "system"},
    )
    manifest = {
        "version": 1,
        "path": "/fake",
        "token": "endpoint",
        "daemonBootId": "boot",
    }
    (tmp_path / "daemon-ipc-endpoint.json").write_text(json.dumps(manifest))
    sock = MagicMock()
    sock.__enter__.return_value = sock
    sock.recv.return_value = b""
    monkeypatch.setattr(transport.socket, "socket", lambda *args: sock)
    name = board.BOARD_TOOL_BUS_CONSUMER
    with pytest.raises(transport.NexusTransportUnavailable):
        transport.NexusDaemonIpcTransport(tmp_path).register_consumer(name)
    board._call_daemon_bus_query("/fake", "endpoint", "bus.register", {"name": name}, nexus_home=tmp_path)
    frames = [json.loads(call.args[0][4:]) for call in sock.sendall.call_args_list]
    assert len(frames) == 3
    for frame in frames:
        assert frame["call"]["params"]["name"] == name
        assert frame["caller"]["kind"] == "system"
        assert frame["caller"]["name"] == "lens"


def test_gateway_cannot_inherit_operator_credentials(tmp_path, monkeypatch):
    monkeypatch.setattr(
        "lens.program_identity.gateway_token", lambda *args, **kwargs: "nx_sys_example"
    )
    requests = []

    def capture(self, request, **kwargs):
        requests.append(request)
        return io.BytesIO(b"{}")

    monkeypatch.setenv("LENS_BUS_NEXUS_URL", "http://127.0.0.1:4100")
    monkeypatch.setenv("LENS_BUS_NEXUS_OPERATOR_TOKEN", "old")
    monkeypatch.setenv("LENS_BUS_NEXUS_BEARER_TOKEN", "old")
    monkeypatch.setattr("urllib.request.OpenerDirector.open", capture)
    transport.resolve_nexus_bus_transport(tmp_path).create_channel("sample")
    headers = dict(requests[0].header_items())
    assert "X-nexus-operator-token" not in headers
    assert "Authorization" not in headers
    assert "X-nexus-program-token" in headers


@pytest.mark.parametrize("missing", [False, True])
@pytest.mark.parametrize("attribution", [False, True])
def test_local_consumer_keeps_registration_owner(tmp_path, monkeypatch, caplog, missing, attribution):
    manifest = tmp_path / "daemon-ipc-endpoint.json"
    manifest.write_text(json.dumps(dict(version=1, path="/fake", token="token", daemonBootId="boot")))
    name = board.BOARD_TOOL_BUS_CONSUMER if attribution else "lens.req:lens.action-board:ticket"
    calls = []
    policy = {"enforceOperatorLoginProof": False}

    def auth(home):
        if missing:
            raise transport.program_identity.ProgramIdentityError("sdk_missing")
        return {"name": "lens", "kind": "system"}

    def exchange(path, data, timeout, limit=None):
        frame = json.loads(data)
        method = frame["call"]["method"]
        response = {"version": 1, "requestId": frame["requestId"]}
        if method == "local.operator.session.status":
            assert "caller" not in frame
            response["result"] = policy
        else:
            kind = frame["caller"]["kind"]
            calls.append((method, kind))
            if method == "bus.register":
                consumer = frame["call"]["params"]["name"]
                if kind == "system" and consumer == name:
                    reason = ("pact.tool_events channel and board attribution consumer are restricted "
                              "to local operator principals") if attribution else "unauthorized"
                    response["error"] = {"code": -32001, "message": reason}
                else:
                    response["result"] = {"registered": True, "name": consumer}
            else:
                response["result"] = {}
        return json.dumps(response).encode()

    monkeypatch.setattr(transport.program_identity, "ipc_auth", auth)
    monkeypatch.setattr(transport, "_ipc_roundtrip", exchange)
    caplog.set_level("INFO", logger="lens.bus.nexus")
    bus = transport.NexusDaemonIpcTransport(tmp_path)
    if attribution:
        monkeypatch.setattr(board, "_SUBSCRIBED_ENDPOINTS", set())
        assert board._ensure_subscribed("/fake", "token", "boot", tmp_path)
        for op in ("receive", "ack"):
            assert board._call_daemon_bus_query(
                "/fake", "token", "bus." + op, {"name": name}, nexus_home=tmp_path,
            ) == {}
        assert calls == ([] if missing else [("bus.register", "system")]) + [
            ("bus." + op, "human") for op in ("register", "create", "subscribe", "receive", "ack")
        ]
        return
    bus.register_consumer(name)
    bus.subscribe_channel(name, "ticket")
    bus.receive(name=name)
    bus.ack(name, ["notice"])
    expected = [] if missing else [("bus.register", "system")]
    assert calls == expected + [("bus." + op, "human") for op in ("register", "subscribe", "receive", "ack")]
    assert len(caplog.records) == 1
    if not missing:
        bus.register_consumer("lens.live:sibling")
        bus.send("ticket", payload_b64="e30=")
        assert calls[-2:] == [("bus.register", "system"), ("bus.send", "system")]
        missing = True
        with pytest.raises(transport.NexusTransportUnavailable):
            bus.receive(name="lens.live:sibling")
    policy["enforceOperatorLoginProof"] = True
    count = len(calls)
    with pytest.raises(transport.NexusTransportUnavailable) as refused:
        bus.receive(name=name)
    assert refused.value.identity_reason == "refused"
    assert len(calls) == count


@pytest.mark.parametrize("failure", ["enforced", "malformed", "restart", "other", "revoked", "generic_board"])
def test_registration_fails_closed(tmp_path, monkeypatch, failure):
    manifest = tmp_path / "daemon-ipc-endpoint.json"
    endpoint = dict(version=1, path="/fake", token="token", daemonBootId="boot")
    manifest.write_text(json.dumps(endpoint))

    def auth(home):
        if failure == "revoked":
            raise transport.program_identity.ProgramIdentityError("revoked")
        return {"name": "lens", "kind": "system"}

    def exchange(path, data, timeout, limit=None):
        frame = json.loads(data)
        response = {"version": 1, "requestId": frame["requestId"]}
        if frame["call"]["method"] == "bus.register":
            assert frame["caller"]["kind"] == "system"
            msg = "unauthorized" if failure != "other" else "not authorized"
            response["error"] = {"code": -32001, "message": msg}
        else:
            assert failure not in ("other", "generic_board")
            if failure == "restart":
                manifest.write_text(json.dumps(dict(endpoint, daemonBootId="new")))
            value = "false" if failure == "malformed" else failure == "enforced"
            response["result"] = {"enforceOperatorLoginProof": value}
        return json.dumps(response).encode()

    monkeypatch.setattr(transport.program_identity, "ipc_auth", auth)
    monkeypatch.setattr(transport, "_ipc_roundtrip", exchange)
    if failure == "generic_board":
        assert board._call_daemon_bus_query(
            "/fake", "token", "bus.register", {"name": board.BOARD_TOOL_BUS_CONSUMER},
            nexus_home=tmp_path,
        ) is None
        return
    with pytest.raises(transport.NexusTransportUnavailable) as refused:
        transport.NexusDaemonIpcTransport(tmp_path).register_consumer("lens.live:desktop")
    assert refused.value.identity_reason == ("revoked" if failure == "revoked" else "refused")


def test_desktop_bus_and_board_share_backend_registration(tmp_path, monkeypatch):
    import asyncio
    import base64
    import hashlib
    import os
    import time

    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
    from lens import desktop_proof
    from lens_nexus_plugin import daemon_ipc

    monkeypatch.setattr(desktop_proof, "_keys", {})
    monkeypatch.setattr(desktop_proof, "is_desktop_backend", lambda: True)
    monkeypatch.setattr(daemon_ipc, "_desktop_backend", lambda: True)
    monkeypatch.setattr(board, "_SUBSCRIBED_ENDPOINTS", set())
    monkeypatch.setattr(transport.program_identity, "ipc_auth", lambda home: pytest.fail("program fallback"))
    manifest = tmp_path / "daemon-ipc-endpoint.json"
    path = str(tmp_path / "daemon.sock")
    boot = "first"
    registered = []
    calls = []
    nonces = set()

    def publish():
        manifest.write_text(json.dumps(dict(version=1, path=path, token="endpoint", daemonBootId=boot)))

    def verify(frame):
        call = frame["call"]
        proof = frame["operatorProof"]
        assert proof["attestation"] == registered[-1]
        assert proof["action"] == "daemon.ipc" and proof["daemonBootId"] == boot
        assert proof["nonce"] not in nonces
        nonces.add(proof["nonce"])
        raw = json.dumps(call, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()
        digest = hashlib.sha256(raw).hexdigest()
        assert proof["targetDigest"] == digest
        payload = "\n".join(["nexus-operator-proof-v1", boot, "daemon.ipc", digest,
                             proof["nonce"], str(proof["issuedAtMs"])])
        key = Ed25519PublicKey.from_public_bytes(base64.b64decode(registered[-1]["pubkey"]))
        key.verify(base64.b64decode(proof["sig"]), payload.encode())

    def exchange(sock, data, timeout, limit=None):
        frame = json.loads(data)
        assert sock == path and "caller" not in frame
        call = frame["call"]
        method = call.get("method") or call["kind"]
        reply = dict(version=1, requestId=frame["requestId"], result={})
        if method == "local.operator.proof.register":
            assert "operatorProof" not in frame
            now = int(time.time() * 1000)
            att = dict(daemonBootId=boot, pid=os.getpid(), pubkey=call["params"]["pubkey"],
                       issuedAtMs=now, expiresAtMs=now + 600_000, sig="fixture")
            registered.append(att)
            reply["result"] = dict(daemonBootId=boot, attestation=att)
        else:
            verify(frame)
            calls.append(method)
            if method.startswith("source."):
                assert call["mode"] == "command" and call["params"] == {"name": record["source"]}
                reply["result"] = {"source": call["params"]} if method == "source.register" else call["params"]
            if method == "local.operator.session.status":
                reply["result"] = {"unlocked": True, "operatorLoginEpoch": "current", "enforceOperatorLoginProof": True}
            if method == "bus.register":
                reply["result"] = dict(registered=True, name=call["params"]["name"])
            if method == "bus.send":
                reply["error"] = dict(code=-32001, message="unauthorized")
        return json.dumps(reply).encode()

    monkeypatch.setattr(transport, "_ipc_roundtrip", exchange)
    publish()
    bus = transport.NexusDaemonIpcTransport(tmp_path)
    bus.register_consumer("lens.live:board")
    request = {"call": {"mode": "query", "method": "agent.show", "params": {"agentId": "demo"}}}
    asyncio.run(daemon_ipc._sign_desktop_call(daemon_ipc.read_daemon_ipc_endpoint(tmp_path), request, 3))
    verify(request)
    assert board._ensure_subscribed(path, "endpoint", boot, tmp_path)
    for op in ("receive", "ack", "nack"):
        assert board._call_daemon_bus_query(path, "endpoint", "bus." + op, {
            "name": board.BOARD_TOOL_BUS_CONSUMER,
        }, nexus_home=tmp_path) == {}
    with pytest.raises(transport.NexusTransportUnavailable):
        bus.send("ticket", payload_b64="e30=")
    assert calls == ["bus." + op for op in ("register", "register", "create", "subscribe",
                                             "receive", "ack", "nack", "send")]
    async def list_jobs():
        async def serve(reader, writer):
            size = int.from_bytes(await reader.readexactly(4), "big")
            frame = json.loads(await reader.readexactly(size))
            verify(frame)
            assert frame["call"] == {"mode": "query", "method": "local.system.list", "params": {}}
            data = json.dumps(dict(version=1, requestId=frame["requestId"], result=[])).encode()
            writer.write(len(data).to_bytes(4, "big") + data)
            await writer.drain()
            writer.close()

        async with await asyncio.start_unix_server(serve, path=path):
            assert await daemon_ipc.system_call("list", nexus_home=tmp_path) == []

    if hasattr(asyncio, "start_unix_server"):
        asyncio.run(list_jobs())
    bus.unsubscribe_channel("lens.live:board", "updates")
    assert desktop_proof.read_login_status(json.loads(manifest.read_text()), 500)["operatorLoginEpoch"] == "current"
    from lens_nexus_plugin.nexus_loops_systemd import change_source

    record = dict(id="a" * 32, source="lens-loop-" + "a" * 32,
                  bus={"nexus_home": str(tmp_path), "nexus_cli": __file__})
    for op in ("register", "rm"):
        change_source(record, op, runner=lambda *args: pytest.fail("CLI fallback"))
    assert calls[-4:] == ["bus.unsubscribe", "local.operator.session.status", "source.register", "source.remove"]
    with pytest.raises(ValueError):
        change_source(dict(record, source="another-source"), "rm")
    assert len(registered) == 1
    boot = "second"
    publish()
    assert board._ensure_subscribed(path, "endpoint", boot, tmp_path)
    assert len(registered) == 2 and registered[0]["pubkey"] != registered[1]["pubkey"]
