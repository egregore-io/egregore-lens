#!/usr/bin/env python3
"""Real Nexus end-to-end verification of the bridge's own Unix socket (`lens-bridge.sock`):
- Starts a real Nexus daemon in an isolated NEXUS_HOME
- Installs and enables nexus-lens (spawning the worker + lens-bridge.sock)
- Connects a small client to lens-bridge.sock with real Nexus operator proof (verified once)
- Writes & reads a >300 KiB row (exercising <=256 KiB response pieces)
- Verifies an agent connection is treated as agent and refused on operator calls
- Verifies idempotent core.query across disconnect + reconnect
- Kills client abruptly and reconnects
- Kills the nexus-lens bridge worker in between, lets Nexus restart it, reconnects and reads data intact
"""
from __future__ import annotations

import base64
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


def call_bridge(sock: socket.socket, req_id: int, method: str, params: dict, *, idempotency_key: str | None = None) -> tuple[dict, int]:
    req: dict = {"id": req_id, "method": method, "params": params}
    if idempotency_key is not None:
        req["idempotencyKey"] = idempotency_key
    send_frame(sock, req)
    pieces = 0
    buf = bytearray()
    while True:
        frame = read_frame(sock)
        if "event" in frame:
            continue
        assert frame.get("id") == req_id, f"unexpected frame {frame}"
        if "piece" in frame:
            piece = frame["piece"]
            assert piece["index"] == pieces
            pieces += 1
            buf.extend(base64.b64decode(piece["data"]))
            if not piece["more"]:
                return json.loads(buf.decode("utf-8")), pieces
            continue
        return frame, 0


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
        "call": {
            "mode": "query",
            "method": method,
            "params": params,
        },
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


def connect_bridge(home: Path, *, kind: str = "operator", token: str | None = None) -> tuple[socket.socket, dict]:
    bridge_ep = json.loads((home / "lens-bridge" / "lens-bridge-endpoint.json").read_text(encoding="utf-8"))
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    sock.settimeout(15.0)
    sock.connect(bridge_ep["path"])
    if kind == "operator":
        auth = {"kind": "operator", "token": token if token is not None else fetch_operator_secret(home)}
    else:
        auth = {"kind": "agent", "name": "alpha"}
    send_frame(sock, {"type": "hello", "version": 1, "capabilities": ["piece_256k"], "auth": auth})
    ack = read_frame(sock)
    return sock, ack


def wait_for_file(path: Path, timeout_s: float = 20.0) -> None:
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        if path.exists():
            return
        time.sleep(0.15)
    raise RuntimeError(f"timed out waiting for {path}")


def poke_worker_via_daemon_ipc(home: Path) -> None:
    daemon_ipc_query(home, "plugin.mcp.call_tool", {"tool": "lens__changes", "arguments": {"afterSeq": 0}})


def main() -> int:
    home = Path(tempfile.mkdtemp(dir="/tmp", prefix="brsock-"))
    env = {
        "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
        "HOME": str(home),
        "NEXUS_HOME": str(home),
        "XDG_STATE_HOME": str(home / "xdg-state"),
        "XDG_CONFIG_HOME": str(home / "xdg-config"),
        "XDG_CACHE_HOME": str(home / "xdg-cache"),
    }
    log_path = home / "daemon.log"
    daemon = subprocess.Popen(
        [NEXUS_BIN, "daemon", "run"],
        env=env,
        stdout=log_path.open("a", encoding="utf-8"),
        stderr=subprocess.STDOUT,
        text=True,
    )
    try:
        wait_for_file(home / "daemon-ipc-endpoint.json")
        deadline = time.time() + 20.0
        while time.time() < deadline:
            if run_cli(["daemon", "status"], env, check=False).returncode == 0:
                break
            time.sleep(0.2)
        print("1. Real Nexus daemon started and healthy.")

        run_cli(["plugins", "add", str(PKG_TAR), "--sha256", sha256_of(PKG_TAR), "--no-enable"], env)
        run_cli(["plugins", "enable", "lens"], env)
        # Ensure the worker is spawned (lazy-spawned on first call in Nexus 0.3.2).
        poke_worker_via_daemon_ipc(home)
        wait_for_file(home / "lens-bridge" / "lens-bridge-endpoint.json")
        print("2. nexus-lens enabled and lens-bridge.sock ready.")

        # Security check: presenting daemon-ipc-endpoint.json's shared transport token MUST be refused!
        daemon_ep = json.loads((home / "daemon-ipc-endpoint.json").read_text(encoding="utf-8"))
        s_bad, bad_ack = connect_bridge(home, kind="operator", token=daemon_ep["token"])
        assert bad_ack.get("error", {}).get("kind") == "unauthorized", f"shared transport token must be refused: {bad_ack}"
        s_bad.close()
        print("2b. Verified shared daemon-ipc-endpoint.json transport token is refused (unauthorized).")

        # Operator handshake with real nx_op_... secret from local.operator.token + write >300 KiB row.
        op_secret = fetch_operator_secret(home)
        s1, ack = connect_bridge(home, kind="operator", token=op_secret)
        assert ack["identity"] == "operator", ack
        assert ack["maxPieceBytes"] == 262144, ack

        r_tbl, _ = call_bridge(
            s1,
            1,
            "storage.tables",
            {
                "subject": "docs",
                "expectedRevision": 0,
                "mutationId": "m-tbl-1",
                "tables": [
                    {
                        "name": "docs",
                        "columns": [
                            {"name": "id", "type": "TEXT", "notNull": True},
                            {"name": "body", "type": "TEXT", "notNull": True},
                        ],
                        "unique": [["id"]],
                    }
                ],
            },
        )
        assert "error" not in r_tbl, r_tbl

        big_text = "A" * 300_000
        r_ins, _ = call_bridge(
            s1,
            2,
            "storage.batch",
            {
                "subject": "docs",
                "expectedRevision": 1,
                "mutationId": "m-ins-1",
                "operation": "insert",
                "operations": [{"table": "docs", "op": "insert", "row": {"id": "d1", "body": big_text}}],
            },
        )
        assert "error" not in r_ins, r_ins

        r_read, piece_count = call_bridge(s1, 3, "storage.read", {"subject": "docs", "table": "docs"})
        assert piece_count >= 2, f"expected >=2 pieces for 300 KiB row, got {piece_count}"
        assert r_read["result"]["rows"][0]["body"] == big_text
        print(f"3. Operator wrote & read 300 KiB row over lens-bridge.sock in {piece_count} pieces (<=256 KiB each).")

        # Agent connection is treated as agent and refused on operator calls.
        sa, a_ack = connect_bridge(home, kind="agent")
        assert a_ack["identity"] == "agent", a_ack
        a_res, _ = call_bridge(sa, 10, "storage.read", {"subject": "docs", "table": "docs"})
        assert a_res["error"]["kind"] == "forbidden", a_res
        sa.close()
        print("4. Agent connection treated as agent and refused on operator calls.")

        # Idempotent core.query forwarded to real Nexus under same idempotencyKey across reconnect.
        q1, _ = call_bridge(
            s1,
            4,
            "core.query",
            {"method": "plugin.mcp.list_tools", "params": {}},
            idempotency_key="idem-list-1",
        )
        assert "error" not in q1, q1
        # Simulate abrupt client kill (close without shutdown) and reconnect.
        s1.close()
        s2, ack2 = connect_bridge(home, kind="operator")
        assert ack2["identity"] == "operator"
        q2, _ = call_bridge(
            s2,
            5,
            "core.query",
            {"method": "plugin.mcp.list_tools", "params": {}},
            idempotency_key="idem-list-1",
        )
        assert q2["result"] == q1["result"], (q1, q2)
        s2.close()
        print("5. Abrupt client disconnect + reconnect + idempotent core.query verified.")

        # Kill the bridge worker (SIGKILL) in between, let Nexus respawn it, reconnect & read data intact.
        pid_meta = json.loads((home / "lens-bridge" / "bridge.pid.json").read_text(encoding="utf-8"))
        old_pid = int(pid_meta["pid"])
        os.kill(old_pid, signal.SIGKILL)
        time.sleep(0.3)
        poke_worker_via_daemon_ipc(home)
        wait_for_file(home / "lens-bridge" / "lens-bridge-endpoint.json")
        new_pid = int(json.loads((home / "lens-bridge" / "bridge.pid.json").read_text(encoding="utf-8"))["pid"])
        assert new_pid != old_pid, "expected respawned bridge worker PID"

        s3, ack3 = connect_bridge(home, kind="operator")
        assert ack3["identity"] == "operator"
        r_after, pieces_after = call_bridge(s3, 6, "storage.read", {"subject": "docs", "table": "docs"})
        assert pieces_after >= 2 and r_after["result"]["rows"][0]["body"] == big_text
        s3.close()
        print(f"6. Killed bridge worker pid={old_pid} -> respawned pid={new_pid}; client reconnected and read 300 KiB row intact.")
        print("PASS: all real Nexus bridge socket checks succeeded.")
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
