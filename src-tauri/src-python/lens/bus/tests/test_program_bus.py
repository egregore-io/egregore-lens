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
