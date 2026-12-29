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
    board._call_daemon_bus_query("/fake", "endpoint", "bus.register", {"name": name})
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
