"""Derive local caller from the kernel socket peer. No caller fields on the wire."""

from contextvars import ContextVar
import hmac
import json
import os
from pathlib import Path
import shutil
import socket
import struct
import subprocess

from lens import desktop_proof
from lens.trace_context import resolve_nexus_home

caller = ContextVar("ticket_caller", default=None)


def _ancestors(pid):
    if os.name == "nt":
        from lens.domains.comments.win32_peer_pipe import win32_ancestors

        yield from win32_ancestors(pid)
        return
    seen = set()
    while pid > 1 and pid not in seen:
        seen.add(pid)
        stat = Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()
        yield pid, stat[19]
        pid = int(stat[1])


def _running_nexus():
    """The program of the Nexus that Lens talks to. An older one may stand first in PATH."""
    explicit = os.environ.get("NEXUS_BIN")
    if explicit:
        return explicit
    try:
        endpoint = json.loads((resolve_nexus_home() / "daemon-ipc-endpoint.json").read_bytes()[:8192])
        if os.name == "nt":
            from lens.domains.comments.win32_peer_pipe import (
                win32_pipe_server_pid,
                win32_process_exe,
            )

            pid = win32_pipe_server_pid(str(endpoint["path"]), timeout=0.5)
            program = win32_process_exe(pid) if pid else None
            if program and os.path.isfile(program):
                return program
        else:
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as peer:
                peer.settimeout(0.5)
                peer.connect(endpoint["path"])
                pid = struct.unpack("3i", peer.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i")))[0]
            program = os.readlink(f"/proc/{pid}/exe")
            if os.access(program, os.X_OK):
                return program
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        pass
    if os.name == "nt":
        return shutil.which("nexus.exe") or "nexus.exe"
    return "nexus"


def identify(pid, service):
    if service and os.name == "nt":
        raise ValueError("Windows service caller verification is not supported yet.")
    try:
        before = dict(_ancestors(pid))
        if service:
            key = os.environ.get("LENS_DONE_CHECK_KEY")
            if key and len(key) >= 32:
                for part in Path(f"/proc/{pid}/environ").read_bytes().split(b"\0"):
                    if hmac.compare_digest(
                        part, b"LENS_DONE_CHECK_KEY=" + key.encode()
                    ):
                        return "done-check", "service"
        else:
            if desktop_proof.is_desktop_backend():
                home = resolve_nexus_home()
                if home is None:
                    raise ValueError("Missing Nexus home")
                report = desktop_proof.read_desktop_status(home, "agent.doctor", 5)
            else:
                result = subprocess.run(
                    [_running_nexus(), "agents", "doctor", "--json"],
                    check=False,
                    timeout=5,
                    capture_output=True,
                    stdin=subprocess.DEVNULL,
                )
                # Doctor also exits 1 with a complete report if another agent is unhealthy.
                if result.returncode not in (0, 1):
                    raise ValueError("Nexus diagnostic unavailable")
                report = json.loads(result.stdout)
            after = dict(_ancestors(pid))
            matches = {
                row["agentId"]
                for row in report["agents"]
                if row.get("registryActive") is True
                and row.get("observedPidAlive") is True
                and row.get("registryOsPid") in before
                and before[row["registryOsPid"]] == after.get(row["registryOsPid"])
            }
            if len(matches) == 1:
                return matches.pop(), "agent"
    except (
        OSError,
        KeyError,
        TypeError,
        ValueError,
        IndexError,
        subprocess.SubprocessError,
    ) as exc:
        raise ValueError("Could not verify ticket caller") from exc
    raise ValueError("A verified local ticket caller is required")
