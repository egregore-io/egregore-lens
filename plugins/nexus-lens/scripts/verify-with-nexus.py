#!/usr/bin/env python3
"""End-to-end verification of nexus-lens 0.2.2 against a real Nexus 0.3.2 daemon
in an isolated NEXUS_HOME (no agent process, no Lens UI):
- install 0.2.2 with sha256 + enable
- send operator question -> agent reply (+ agent-to-agent noise) while Lens is closed
- verify incoming_messages has the agent-to-operator reply once, with answers_json
- restart Nexus 0.3.2 daemon in the same NEXUS_HOME
- verify the message is still there once (no duplicate)
- delete via lens__batch (operation incoming_messages.taken) and verify empty
- optionally test 0.2.2 -> 0.2.1 -> 0.2.2 roundtrip when PKG_021 is provided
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

NEXUS_BIN = os.environ.get(
    "NEXUS_BIN",
    shutil.which("nexus") or "nexus",
)
PKG_022 = Path(
    os.environ.get(
        "PKG_022",
        "dist/nexus-lens-0.2.2-linux-x64.tar.gz",
    )
)
PKG_021_ENV = os.environ.get("PKG_021", "")
PKG_021 = Path(PKG_021_ENV) if PKG_021_ENV else None


def sha256_of(pkg: Path) -> str:
    return Path(f"{pkg}.sha256").read_text(encoding="utf-8").strip().split()[0]


def run_cli(args: list[str], env: dict[str, str], check: bool = True) -> subprocess.CompletedProcess[str]:
    proc = subprocess.run(
        [NEXUS_BIN, *args],
        env=env,
        text=True,
        capture_output=True,
        timeout=30,
    )
    if check and proc.returncode != 0:
        raise RuntimeError(f"CLI failed: {args}\nstdout={proc.stdout}\nstderr={proc.stderr}")
    return proc


def read_ipc_endpoint(home: Path) -> tuple[Path, str]:
    meta_path = home / "daemon-ipc-endpoint.json"
    meta = json.loads(meta_path.read_text(encoding="utf-8"))
    sock_path = Path(meta.get("path") or meta.get("socketPath") or (home / "daemon-ipc.sock"))
    token = meta.get("token") or ""
    return sock_path, token


def recv_exact(sock: socket.socket, count: int) -> bytes:
    chunks: list[bytes] = []
    remaining = count
    while remaining > 0:
        part = sock.recv(remaining)
        if not part:
            raise RuntimeError("EOF reading IPC frame")
        chunks.append(part)
        remaining -= len(part)
    return b"".join(chunks)


def ipc_call(home: Path, method: str, params: dict) -> dict:
    sock_path, token = read_ipc_endpoint(home)
    envelope = {
        "version": 1,
        "token": token,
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
    payload = json.dumps(envelope, separators=(",", ":")).encode("utf-8")
    frame = struct.pack(">I", len(payload)) + payload
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
        s.settimeout(15.0)
        s.connect(str(sock_path))
        s.sendall(frame)
        (length,) = struct.unpack(">I", recv_exact(s, 4))
        body = recv_exact(s, length)
    resp = json.loads(body.decode("utf-8"))
    if resp.get("error"):
        raise RuntimeError(f"IPC error on {method}: {resp['error']}")
    return resp["result"]


def lens_tool(home: Path, tool: str, arguments: dict) -> dict:
    outer = ipc_call(
        home,
        "plugin.mcp.call_tool",
        {"tool": f"lens__{tool}", "arguments": arguments},
    )
    res = outer.get("result") if isinstance(outer, dict) and "result" in outer else outer
    if isinstance(res, dict) and res.get("refused"):
        raise RuntimeError(f"lens__{tool} refused: {res}")
    return res


def wait_for_daemon(home: Path, env: dict[str, str], timeout_s: float = 25.0) -> None:
    deadline = time.time() + timeout_s
    meta_path = home / "daemon-ipc-endpoint.json"
    while time.time() < deadline:
        if meta_path.exists():
            proc = run_cli(["daemon", "status"], env, check=False)
            if proc.returncode == 0:
                return
        time.sleep(0.2)
    raise RuntimeError(f"Nexus daemon did not become healthy at {home}")


def start_daemon(env: dict[str, str], log_path: Path) -> subprocess.Popen[str]:
    log_f = log_path.open("a", encoding="utf-8")
    return subprocess.Popen(
        [NEXUS_BIN, "daemon", "run"],
        env=env,
        stdout=log_f,
        stderr=subprocess.STDOUT,
        text=True,
    )


def stop_daemon(proc: subprocess.Popen[str]) -> None:
    if proc.poll() is None:
        proc.send_signal(signal.SIGTERM)
        try:
            proc.wait(timeout=15)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait(timeout=5)


def main() -> int:
    ver = subprocess.check_output([NEXUS_BIN, "--version"], text=True).strip()
    print(f"Nexus binary: {NEXUS_BIN} ({ver})")
    assert ver.startswith("nexus 0.3.2"), f"Expected nexus 0.3.2, got {ver}"

    home = Path(tempfile.mkdtemp(dir="/tmp", prefix="nl022-"))
    print(f"Isolated NEXUS_HOME: {home}")
    env = {
        "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
        "HOME": str(home),
        "NEXUS_HOME": str(home),
        "XDG_STATE_HOME": str(home / "xdg-state"),
        "XDG_CONFIG_HOME": str(home / "xdg-config"),
        "XDG_CACHE_HOME": str(home / "xdg-cache"),
    }
    log_path = home / "daemon.log"
    daemon: subprocess.Popen[str] | None = None
    try:
        daemon = start_daemon(env, log_path)
        wait_for_daemon(home, env)
        print("1. Daemon started and healthy.")

        # Install and enable nexus-lens 0.2.2
        sha_022 = sha256_of(PKG_022)
        run_cli(["plugins", "add", str(PKG_022), "--sha256", sha_022, "--no-enable"], env)
        run_cli(["plugins", "enable", "lens"], env)
        print("2. Installed and enabled nexus-lens 0.2.2.")

        # Register two synthetic agents (no LLM, no Lens)
        reg_alpha = json.loads(
            run_cli(["register", "--json", "--name", "alpha", "--client-key", "ck-alpha"], env).stdout
        )
        reg_beta = json.loads(
            run_cli(["register", "--json", "--name", "beta", "--client-key", "ck-beta"], env).stdout
        )
        alpha_session = reg_alpha["sessionId"]
        alpha_agent_id = reg_alpha["agentId"]
        print(f"3. Registered synthetic agents: alpha={alpha_agent_id}, beta={reg_beta['agentId']}.")

        # Operator sends a question to alpha
        q_res = json.loads(
            run_cli(["send", "--json", "--to", "alpha", "-m", "Are the tests green?"], env).stdout
        )
        q_msg_id = q_res["messageId"]

        # Alpha reads the question and sends a DM reply back to the operator
        alpha_env = {
            **env,
            "NEXUS_SESSION": alpha_session,
            "NEXUS_NAME": "alpha",
            "NEXUS_AGENT_ID": alpha_agent_id,
            "NEXUS_CLIENT_KEY": "ck-alpha",
        }
        run_cli(["msg", "read", "--json", q_msg_id], alpha_env, check=False)
        a_res = json.loads(
            run_cli(["send", "--json", "--to", "operator", "-m", "Yes, all green!"], alpha_env).stdout
        )
        a_msg_id = a_res["messageId"]

        # Agent-to-agent message (must NOT be kept in incoming_messages)
        run_cli(["send", "--json", "--to", "beta", "-m", "internal agent chatter"], alpha_env)
        print(f"4. Sent question={q_msg_id}, agent reply={a_msg_id}, and agent-to-agent chatter (Lens closed).")

        # Wait briefly for async hook delivery (worker commits to lens.db)
        rows = []
        read_res = {}
        deadline = time.time() + 10.0
        while time.time() < deadline:
            read_res = lens_tool(
                home,
                "read",
                {
                    "subject": "incoming_messages",
                    "table": "incoming_messages",
                    "orderBy": [{"col": "position", "dir": "asc"}],
                },
            )
            rows = read_res.get("rows", [])
            if len(rows) >= 1:
                break
            time.sleep(0.2)
        time.sleep(0.5)
        read_res = lens_tool(
            home,
            "read",
            {
                "subject": "incoming_messages",
                "table": "incoming_messages",
                "orderBy": [{"col": "position", "dir": "asc"}],
            },
        )
        rows = read_res.get("rows", [])
        assert len(rows) == 1, f"Expected exactly 1 row, got {rows}"
        row = rows[0]
        assert row["message_id"] == a_msg_id, row
        assert row["sender"] == alpha_agent_id, row
        assert row["recipient"].startswith("h_"), row
        assert row["body"] == "Yes, all green!", row
        assert isinstance(json.loads(row["answers_json"]), list), row
        assert row["position"] == 1, row
        print(f"5. Verified incoming_messages before restart: 1 row (position=1, answers={row['answers_json']}).")

        # Restart Nexus 0.3.2 daemon in the SAME NEXUS_HOME
        stop_daemon(daemon)
        daemon = start_daemon(env, log_path)
        wait_for_daemon(home, env)
        time.sleep(0.5)

        after_restart = lens_tool(
            home,
            "read",
            {
                "subject": "incoming_messages",
                "table": "incoming_messages",
                "orderBy": [{"col": "position", "dir": "asc"}],
            },
        )
        rows_after = after_restart.get("rows", [])
        assert len(rows_after) == 1 and rows_after[0]["message_id"] == a_msg_id, rows_after
        rev = after_restart["revision"]
        print(f"6. Verified after Nexus 0.3.2 restart: still 1 row (revision={rev}), no duplicate.")

        # Verify lens__changes sees the commit on subject incoming_messages
        changes = lens_tool(home, "changes", {"subject": "incoming_messages", "afterSeq": 0})
        assert len(changes["events"]) >= 1, changes
        assert changes["events"][0]["operation"] == "message.accepted", changes
        print(f"7. Verified lens__changes saw operation=message.accepted (seq={changes['events'][0]['seq']}).")

        # Downgrade to 0.2.1 and upgrade back to 0.2.2 -> data stays!
        if PKG_021 and PKG_021.exists():
            run_cli(["plugins", "upgrade", "lens", str(PKG_021), "--sha256", sha256_of(PKG_021)], env)
            run_cli(["plugins", "upgrade", "lens", str(PKG_022), "--sha256", sha_022], env)
            after_roundtrip = lens_tool(
                home,
                "read",
                {"subject": "incoming_messages", "table": "incoming_messages"},
            )
            assert len(after_roundtrip["rows"]) == 1 and after_roundtrip["rows"][0]["message_id"] == a_msg_id
            rev = after_roundtrip["revision"]
            print("8. Verified 0.2.2 -> 0.2.1 -> 0.2.2 roundtrip keeps data intact.")

        # Lens deletes the taken row via lens__batch on subject incoming_messages
        del_res = lens_tool(
            home,
            "batch",
            {
                "subject": "incoming_messages",
                "mutationId": f"lens:taken:{a_msg_id}",
                "expectedRevision": rev,
                "operation": "incoming_messages.taken",
                "operations": [
                    {
                        "table": "incoming_messages",
                        "op": "delete",
                        "filter": [{"col": "message_id", "op": "eq", "value": a_msg_id}],
                    }
                ],
            },
        )
        assert del_res["operationChanges"] == [1], del_res
        empty = lens_tool(
            home,
            "read",
            {"subject": "incoming_messages", "table": "incoming_messages"},
        )
        assert empty["rows"] == [], empty
        print("9. Verified lens__batch delete (incoming_messages.taken) empties letter box.")
        print("PASS: all real Nexus 0.3.2 checks succeeded.")
        return 0
    except Exception:
        if log_path.exists():
            print("=== daemon.log (tail) ===", file=sys.stderr)
            print(log_path.read_text(encoding="utf-8", errors="replace")[-2500:], file=sys.stderr)
        raise
    finally:
        if daemon is not None:
            stop_daemon(daemon)
        shutil.rmtree(home, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
