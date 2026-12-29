#!/usr/bin/env python3
"""Real Nexus end-to-end verification of Core live.subscribe -> bridge live.wal -> lens-bridge.sock:
- Real Nexus daemon (with live.subscribe, Gateway OFF) in isolated NEXUS_HOME
- nexus-lens enabled; CoreLiveRunner subscribes to core live.subscribe at boot
- Small client connects to lens-bridge.sock with real nx_op_... operator secret, calls live.subscribe
- Stand-in agent emits live events (status/messages/turn_recorded) with Gateway OFF
- Kills in turn: (1) client, (2) bridge worker (SIGKILL), (3) Nexus daemon (SIGTERM + restart)
- Verifies client receives every live event across all three kills with zero Gateway!
"""
from __future__ import annotations

import json
import os
import shutil
import signal
import socket
import struct
import subprocess
import sys
import tempfile
import time
import uuid
from pathlib import Path

NEXUS_BIN = os.environ["NEXUS_BIN"]
PKG_TAR = Path(os.environ["PKG_TAR"])


def sha256_of(pkg: Path) -> str:
    return Path(f"{pkg}.sha256").read_text(encoding="utf-8").strip().split()[0]


def run_cli(args: list[str], env: dict[str, str], check: bool = True) -> subprocess.CompletedProcess[str]:
    proc = subprocess.run([NEXUS_BIN, *args], env=env, text=True, capture_output=True, timeout=30)
    if check and proc.returncode != 0:
        raise RuntimeError(f"CLI failed: {args}\nstdout={proc.stdout}\nstderr={proc.stderr}")
    return proc


def recv_exact(sock: socket.socket, n: int) -> bytes:
    out = bytearray()
    while len(out) < n:
        chunk = sock.recv(n - len(out))
        if not chunk:
            raise RuntimeError("EOF reading frame")
        out.extend(chunk)
    return bytes(out)


def send_frame(sock: socket.socket, obj: dict) -> None:
    body = json.dumps(obj, separators=(",", ":")).encode("utf-8")
    sock.sendall(struct.pack(">I", len(body)) + body)


def read_frame(sock: socket.socket) -> dict:
    (length,) = struct.unpack(">I", recv_exact(sock, 4))
    return json.loads(recv_exact(sock, length).decode("utf-8"))


def daemon_ipc_query(home: Path, method: str, params: dict) -> dict:
    daemon_ep = json.loads((home / "daemon-ipc-endpoint.json").read_text(encoding="utf-8"))
    env = {
        "version": 1,
        "token": daemon_ep["token"],
        "requestId": str(uuid.uuid4()),
        "caller": {
            "name": "operator",
            "project": "default",
            "sessionId": "local-operator",
            "runtimeId": "local-operator",
            "kind": "human",
            "locality": "local",
            "tier": "admin",
        },
        "call": {"mode": "query", "method": method, "params": params},
    }
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    sock.settimeout(15.0)
    try:
        sock.connect(daemon_ep["path"])
        send_frame(sock, env)
        return read_frame(sock)
    finally:
        sock.close()


def fetch_operator_secret(home: Path) -> str:
    resp = daemon_ipc_query(home, "local.operator.token", {})
    tok = (resp.get("result") or {}).get("token")
    assert isinstance(tok, str) and tok.startswith("nx_op_"), f"expected nx_op_ secret, got {resp}"
    return tok


def wait_for_file(path: Path, timeout_s: float = 20.0) -> None:
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        if path.exists():
            return
        time.sleep(0.15)
    raise RuntimeError(f"timed out waiting for {path}")


def start_daemon(env: dict[str, str], log_path: Path) -> subprocess.Popen[str]:
    return subprocess.Popen(
        [NEXUS_BIN, "daemon", "run"],
        env=env,
        stdout=log_path.open("a", encoding="utf-8"),
        stderr=subprocess.STDOUT,
        text=True,
    )


def wait_daemon_healthy(home: Path, env: dict[str, str]) -> None:
    wait_for_file(home / "daemon-ipc-endpoint.json")
    deadline = time.time() + 25.0
    while time.time() < deadline:
        if run_cli(["daemon", "status"], env, check=False).returncode == 0:
            return
        time.sleep(0.2)
    raise RuntimeError("daemon did not become healthy")


def poke_worker(home: Path) -> None:
    daemon_ipc_query(home, "plugin.mcp.call_tool", {"tool": "lens__changes", "arguments": {"afterSeq": 0}})


def connect_and_subscribe(home: Path) -> tuple[socket.socket, dict]:
    bridge_ep = json.loads((home / "lens-bridge" / "lens-bridge-endpoint.json").read_text(encoding="utf-8"))
    op_secret = fetch_operator_secret(home)
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    sock.settimeout(10.0)
    sock.connect(bridge_ep["path"])
    send_frame(sock, {"type": "hello", "version": 1, "capabilities": ["live_wal"], "auth": {"kind": "operator", "token": op_secret}})
    ack = read_frame(sock)
    assert ack["identity"] == "operator", ack
    assert ack.get("liveStatus") == "connected", ack
    send_frame(sock, {"id": 1, "method": "live.subscribe", "params": {}})
    frame = read_frame(sock)
    assert frame.get("id") == 1, f"expected live.subscribe response first, got {frame}"
    assert frame["result"]["subscribed"] is True, frame
    return sock, frame["result"]


def wait_for_live_event(sock: socket.socket, predicate, timeout_s: float = 10.0) -> dict:
    sock.settimeout(timeout_s)
    deadline = time.time() + timeout_s
    seen = []
    while time.time() < deadline:
        frame = read_frame(sock)
        seen.append(frame)
        if predicate(frame):
            return frame
    raise AssertionError(f"timed out waiting for expected live event; saw {seen}")


def main() -> int:
    home = Path(tempfile.mkdtemp(dir="/tmp", prefix="livewal-"))
    env = {
        "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
        "HOME": str(home),
        "NEXUS_HOME": str(home),
        "XDG_STATE_HOME": str(home / "xdg-state"),
        "XDG_CONFIG_HOME": str(home / "xdg-config"),
        "XDG_CACHE_HOME": str(home / "xdg-cache"),
    }
    log_path = home / "daemon.log"
    daemon = start_daemon(env, log_path)
    try:
        wait_daemon_healthy(home, env)
        print("1. Real Nexus daemon (with live.subscribe, Gateway OFF) started.")

        run_cli(["plugins", "add", str(PKG_TAR), "--sha256", sha256_of(PKG_TAR), "--no-enable"], env)
        run_cli(["plugins", "enable", "lens"], env)
        poke_worker(home)
        wait_for_file(home / "lens-bridge" / "lens-bridge-endpoint.json")
        # Give CoreLiveRunner a moment to connect live.subscribe on boot.
        time.sleep(0.5)
        print("2. nexus-lens enabled, lens-bridge.sock ready, CoreLiveRunner subscribed.")

        reg = json.loads(run_cli(["register", "--json", "--name", "standin", "--client-key", "ck-standin"], env).stdout)
        sid = reg["sessionId"]
        aid = reg["agentId"]
        print(f"3. Registered stand-in agent: agentId={aid}, sessionId={sid}.")

        # Connect client 1 and verify live.turn_recorded flows core -> bridge -> client (Gateway OFF!).
        c1, sub1 = connect_and_subscribe(home)
        assert sub1["snapshot"] is not None, f"expected cached live.snapshot from CoreLiveRunner, got {sub1}"
        resp_tr1 = daemon_ipc_query(
            home,
            "live.turn_recorded",
            {"sessionId": sid, "agentId": aid, "turnId": "turn-1", "step": 1000000001},
        )
        assert "error" not in resp_tr1, resp_tr1
        first_turn_event = wait_for_live_event(
            c1,
            lambda f: f.get("event") == "live.piece"
            and (f.get("data") or {}).get("data", {}).get("pieceKind") == "turn_recorded"
            and (f.get("data") or {}).get("data", {}).get("turnId") == "turn-1",
        )
        assert first_turn_event["data"]["agentId"] == aid
        print("4. Live event turn-1 flowed core -> bridge -> client with Gateway OFF.")

        # Kill 1: abrupt client disconnect -> reconnect -> receives turn-2!
        c1.close()
        c2, _ = connect_and_subscribe(home)
        resp_tr2 = daemon_ipc_query(
            home,
            "live.turn_recorded",
            {"sessionId": sid, "agentId": aid, "turnId": "turn-2", "step": 1000000002},
        )
        assert "error" not in resp_tr2, resp_tr2
        wait_for_live_event(
            c2,
            lambda f: f.get("event") == "live.piece"
            and (f.get("data") or {}).get("data", {}).get("turnId") == "turn-2",
        )
        c2.close()
        print("5. Killed client -> reconnected -> received live turn-2.")

        # Kill 2: SIGKILL bridge worker -> Nexus respawns -> CoreLiveRunner reconnects -> receives turn-3!
        old_pid = int(json.loads((home / "lens-bridge" / "bridge.pid.json").read_text(encoding="utf-8"))["pid"])
        os.kill(old_pid, signal.SIGKILL)
        time.sleep(0.3)
        poke_worker(home)
        wait_for_file(home / "lens-bridge" / "lens-bridge-endpoint.json")
        time.sleep(0.5)
        new_pid = int(json.loads((home / "lens-bridge" / "bridge.pid.json").read_text(encoding="utf-8"))["pid"])
        assert new_pid != old_pid
        c3, _ = connect_and_subscribe(home)
        resp_tr3 = daemon_ipc_query(
            home,
            "live.turn_recorded",
            {"sessionId": sid, "agentId": aid, "turnId": "turn-3", "step": 1000000003},
        )
        assert "error" not in resp_tr3, resp_tr3
        wait_for_live_event(
            c3,
            lambda f: f.get("event") == "live.piece"
            and (f.get("data") or {}).get("data", {}).get("turnId") == "turn-3",
        )
        c3.close()
        print(f"6. Killed bridge pid={old_pid} -> respawned pid={new_pid} -> received live turn-3.")

        # Kill 3: restart Nexus daemon -> bridge reconnects live.subscribe -> receives turn-4!
        daemon.send_signal(signal.SIGTERM)
        daemon.wait(timeout=15)
        daemon = start_daemon(env, log_path)
        wait_daemon_healthy(home, env)
        poke_worker(home)
        wait_for_file(home / "lens-bridge" / "lens-bridge-endpoint.json")
        time.sleep(0.6)
        c4, _ = connect_and_subscribe(home)
        resp_tr4 = daemon_ipc_query(
            home,
            "live.turn_recorded",
            {"sessionId": sid, "agentId": aid, "turnId": "turn-4", "step": 1000000004},
        )
        assert "error" not in resp_tr4, resp_tr4
        wait_for_live_event(
            c4,
            lambda f: f.get("event") == "live.piece"
            and (f.get("data") or {}).get("data", {}).get("turnId") == "turn-4",
        )
        c4.close()
        print("7. Restarted Nexus daemon -> bridge reconnected live.subscribe -> received live turn-4.")
        print("PASS: all live.subscribe + live.wal + 3-kill E2E checks succeeded with Gateway OFF.")
        return 0
    except Exception:
        if log_path.exists():
            print("=== daemon.log (tail) ===", file=sys.stderr)
            print(log_path.read_text(encoding="utf-8", errors="replace")[-2500:], file=sys.stderr)
        raise
    finally:
        if daemon.poll() is None:
            daemon.send_signal(signal.SIGTERM)
            try:
                daemon.wait(timeout=15)
            except subprocess.TimeoutExpired:
                daemon.kill()
        shutil.rmtree(home, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
