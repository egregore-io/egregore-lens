"""The proof of who calls asks the Nexus that Lens talks to, not the first one in PATH."""
from __future__ import annotations

import json
import os
import socket
from pathlib import Path

from lens.domains.projects import ticket_caller


def test_asks_the_running_nexus_and_not_an_older_one_in_path(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.delenv("NEXUS_BIN", raising=False)
    monkeypatch.setenv("NEXUS_HOME", str(tmp_path))
    assert ticket_caller._running_nexus() == "nexus"
    # This very process stands in for the daemon behind the endpoint.
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as daemon:
        daemon.bind(str(tmp_path / "ipc"))
        daemon.listen()
        (tmp_path / "daemon-ipc-endpoint.json").write_text(json.dumps({"path": str(tmp_path / "ipc")}))
        assert ticket_caller._running_nexus() == os.readlink("/proc/self/exe")
    assert ticket_caller._running_nexus() == "nexus"
    monkeypatch.setenv("NEXUS_BIN", "/chosen/nexus")
    assert ticket_caller._running_nexus() == "/chosen/nexus"
