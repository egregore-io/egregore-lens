"""Tests for event-driven board tool attribution over Nexus bus (zero polling, zero .pact scans)."""
from __future__ import annotations

import base64
import json
import socket
import sqlite3
import struct
import threading
import time
from pathlib import Path
from typing import Any

import pytest

from lens.domains.board import attribution as board_attribution
from lens.domains.board import bus_attribution
from lens.domains.board import pact_git_reader
from lens.domains.board import store as board_store
from lens.domains.board.scheduler import BoardScheduler
from lens.stores import scaffold_cache as sc


@pytest.fixture(autouse=True)
def registered_program(monkeypatch):
    monkeypatch.setattr("lens.program_identity.ipc_auth", lambda home: {"name": "lens", "kind": "system"})


def _b64_json(obj: dict[str, Any]) -> str:
    return base64.b64encode(json.dumps(obj).encode("utf-8")).decode("ascii")


def _start_fake_lease_bus_server(sock_path: Path, deliveries_store: list[dict[str, Any]]) -> dict[str, Any]:
    """Fake daemon ConsumerBus implementing real normal-channel lease + ids:[id] ack + contiguous watermark."""
    state: dict[str, Any] = {
        "stop": False,
        "acks": [],
        "nacks": [],
        "receive_params": [],
        "methods": [],
        "settled_ids": set(),
        "leased_ids": set(),
        "fail_next_ack": False,
        "zero_count_next_ack": False,
        "drop_reply_next_receive": False,
        "delay_before_drop_s": 0.0,
        "delay_after_snapshot_next_receive_s": 0.0,
    }
    server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    server.bind(str(sock_path))
    server.listen(16)
    server.settimeout(0.05)

    def _contiguous_watermark() -> int:
        wm = 0
        for d in sorted(deliveries_store, key=lambda x: int(x["sequence"])):
            if d["id"] in state["settled_ids"]:
                wm = int(d["sequence"])
            else:
                break
        return wm

    def _serve() -> None:
        while not state["stop"]:
            try:
                conn, _ = server.accept()
            except TimeoutError:
                continue
            except OSError:
                break
            with conn:
                conn.settimeout(1.0)
                hdr = conn.recv(4)
                if len(hdr) < 4:
                    continue
                (n,) = struct.unpack(">I", hdr)
                buf = b""
                while len(buf) < n:
                    chunk = conn.recv(n - len(buf))
                    if not chunk:
                        break
                    buf += chunk
                req = json.loads(buf.decode("utf-8"))
                method = req["call"]["method"]
                params = req["call"].get("params") or {}
                state["methods"].append(method)
                error = None
                result: dict[str, Any] | None = None

                if method == "bus.register":
                    result = {"name": params["name"], "registered": True}
                elif method == "bus.receive":
                    state["receive_params"].append(dict(params))
                    limit = int(params.get("limit") or 100)
                    matched = [
                        d
                        for d in sorted(deliveries_store, key=lambda x: int(x["sequence"]))
                        if d["id"] not in state["settled_ids"] and d["id"] not in state["leased_ids"]
                    ][:limit]
                    if state["drop_reply_next_receive"]:
                        state["drop_reply_next_receive"] = False
                        delay_s = float(state.get("delay_before_drop_s") or 0.0)
                        state["delay_before_drop_s"] = 0.0
                        if delay_s > 0:
                            time.sleep(delay_s)
                        for d in matched:
                            state["leased_ids"].add(d["id"])
                        # Simulate daemon committing lease late then socket timing out / dropping reply.
                        continue
                    for d in matched:
                        state["leased_ids"].add(d["id"])
                    post_delay = float(state.get("delay_after_snapshot_next_receive_s") or 0.0)
                    if post_delay > 0:
                        state["delay_after_snapshot_next_receive_s"] = 0.0
                        time.sleep(post_delay)
                    result = {"cursor": _contiguous_watermark(), "deliveries": matched}
                elif method == "bus.ack":
                    if state["fail_next_ack"]:
                        state["fail_next_ack"] = False
                        error = {"code": -32000, "message": "simulated ack failure"}
                    else:
                        ids = params.get("ids")
                        if not isinstance(ids, list) or not ids:
                            error = {"code": -32602, "message": "provide delivery ids"}
                        elif state["zero_count_next_ack"]:
                            state["zero_count_next_ack"] = False
                            result = {"count": 0, "cursor": _contiguous_watermark()}
                        else:
                            acked = 0
                            for did in ids:
                                if did in state["leased_ids"] and did not in state["settled_ids"]:
                                    state["settled_ids"].add(did)
                                    state["leased_ids"].discard(did)
                                    state["acks"].append(did)
                                    acked += 1
                            result = {"count": acked, "cursor": _contiguous_watermark()}
                elif method == "bus.nack":
                    ids = params.get("ids")
                    if not isinstance(ids, list) or not ids:
                        error = {"code": -32602, "message": "provide delivery ids"}
                    else:
                        nacked = 0
                        for did in ids:
                            if did in state["leased_ids"]:
                                state["leased_ids"].discard(did)
                                state["nacks"].append(did)
                                nacked += 1
                        result = {"count": nacked, "cursor": _contiguous_watermark()}
                else:
                    result = {"ok": True}

                resp = {
                    "version": 1,
                    "requestId": req["requestId"],
                    "result": result,
                    "error": error,
                }
                raw = json.dumps(resp).encode("utf-8")
                conn.sendall(struct.pack(">I", len(raw)) + raw)

    thread = threading.Thread(target=_serve, daemon=True)
    thread.start()
    state["expire_leases"] = lambda: state["leased_ids"].clear()
    state["close"] = lambda: (state.__setitem__("stop", True), thread.join(timeout=2.0), server.close())
    return state


def test_bus_attribution_ids_ack_watermark_malformed_rejection_and_ack_failure_recovery(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    db_path = tmp_path / "ui-cache.sqlite3"
    monkeypatch.setattr(sc, "UI_CACHE_DB_PATH", db_path)
    bus_attribution._SUBSCRIBED_ENDPOINTS.clear()

    item = board_store.create_item(title="Event driven attribution", item_type="ticket", actor="test")
    item_id = item["id"]
    item_ref = item["ref"]
    branch = f"feat/{item_ref.lower()}-bus-attr-researcher"
    wt_path = f"/tmp/{item_ref.lower()}-bus-wt"

    nexus_home = tmp_path / "nexus"
    nexus_home.mkdir()
    sock_path = nexus_home / "daemon-ipc.sock"
    (nexus_home / "daemon-ipc-endpoint.json").write_text(
        json.dumps({"version": 1, "path": str(sock_path), "token": "ipc_tok", "daemonBootId": "boot-1"}),
        encoding="utf-8",
    )

    deliveries: list[dict[str, Any]] = [
        {
            "id": "del_1",
            "sequence": 1,
            "payload": _b64_json(
                {
                    "schemaVersion": 1,
                    "idempotencyKey": "pact-bus:a_s_researcher:c1",
                    "timestampMs": 1_700_000_001_000,
                    "source": "pact.bus",
                    "agentId": "a_s_researcher",
                    "sessionId": "s_researcher",
                    "kind": "cmd.exec",
                    "exitCode": 0,
                    "cwd": "/tmp",
                    "payload": {"command": f"git worktree add -b {branch} {wt_path}"},
                }
            ),
        },
        # Failed git worktree remove (exitCode=1) MUST leave active worktree link intact!
        {
            "id": "del_2",
            "sequence": 2,
            "payload": _b64_json(
                {
                    "schemaVersion": 1,
                    "idempotencyKey": "pact-bus:a_s_researcher:c2",
                    "timestampMs": 1_700_000_002_000,
                    "source": "pact.bus",
                    "agentId": "a_s_researcher",
                    "sessionId": "s_researcher",
                    "kind": "cmd.exec",
                    "exitCode": 1,
                    "cwd": "/tmp",
                    "payload": {"command": f"git worktree remove {wt_path}"},
                }
            ),
        },
        # Forged delivery (wrong source) MUST NOT be acked and MUST NOT advance watermark past seq 2!
        {
            "id": "del_3_forged",
            "sequence": 3,
            "payload": _b64_json(
                {
                    "schemaVersion": 1,
                    "idempotencyKey": "forged:1",
                    "timestampMs": 1_700_000_003_000,
                    "source": "evil.agent",
                    "agentId": "a_s_researcher",
                    "sessionId": "s_researcher",
                    "kind": "cmd.exec",
                    "exitCode": 0,
                    "payload": {"command": f"git worktree remove {wt_path}"},
                }
            ),
        },
        # Malformed base64 MUST NOT be acked!
        {
            "id": "del_4_bad_b64",
            "sequence": 4,
            "payload": "!!!not-base64!!!",
        },
    ]

    srv = _start_fake_lease_bus_server(sock_path, deliveries)
    try:
        res1 = bus_attribution.drain_pact_tool_bus_events(nexus_home=nexus_home)
        assert res1["available"] is True
        assert res1["consumed"] == 2
        assert res1["rejected"] == 2
        assert res1["hadError"] is True
        # Authoritative contiguous watermark stops at 2 (never skips unacked 3 & 4).
        assert res1["cursor"] == 2
        assert srv["acks"] == ["del_1", "del_2"]
        # bus.receive must NOT send ignored input `cursor` on normal channel.
        assert "cursor" not in srv["receive_params"][0]

        # Verify failed git worktree remove left worktree link ACTIVE (not pruned).
        con = sqlite3.connect(str(db_path))
        try:
            wt_state = con.execute(
                "SELECT state FROM board_links WHERE from_id = ? AND to_type = 'worktree' AND to_ref = ?",
                (item_id, wt_path),
            ).fetchone()
        finally:
            con.close()
        assert wt_state == ("active",)

        # Clear malformed entries from queue to test ACK failure + restart recovery on del_5.
        deliveries[:] = [d for d in deliveries if d["id"] in ("del_1", "del_2")]
        deliveries.append(
            {
                "id": "del_5",
                "sequence": 5,
                "payload": _b64_json(
                    {
                        "schemaVersion": 1,
                        "idempotencyKey": "pact-bus:a_s_researcher:c5",
                        "timestampMs": 1_700_000_005_000,
                        "source": "pact.bus",
                        "agentId": "a_s_researcher",
                        "sessionId": "s_researcher",
                        "kind": "cmd.exec",
                        "exitCode": 0,
                        "cwd": "/tmp",
                        "payload": {"command": f"git worktree remove {wt_path}"},
                    }
                ),
            }
        )

        # Simulate bus.ack returning count=0 -> cursor MUST NOT advance, ackFailed=1.
        srv["zero_count_next_ack"] = True
        res_ack_fail = bus_attribution.drain_pact_tool_bus_events(nexus_home=nexus_home)
        assert res_ack_fail["ackFailed"] == 1
        assert res_ack_fail["hadError"] is True
        assert res_ack_fail["cursor"] == 2
        assert "del_5" not in srv["acks"]

        # Lease expires (restart/retry) -> redelivers del_5, idempotent ingest + ack succeeds, cursor -> 5.
        srv["expire_leases"]()
        res_recover = bus_attribution.drain_pact_tool_bus_events(nexus_home=nexus_home)
        assert res_recover["consumed"] == 1
        assert res_recover["ackFailed"] == 0
        assert res_recover["hadError"] is False
        assert res_recover["cursor"] == 5
        assert "del_5" in srv["acks"]

        con = sqlite3.connect(str(db_path))
        try:
            wt_state_after = con.execute(
                "SELECT state FROM board_links WHERE from_id = ? AND to_type = 'worktree' AND to_ref = ?",
                (item_id, wt_path),
            ).fetchone()
        finally:
            con.close()
        assert wt_state_after == ("pruned",)
    finally:
        srv["close"]()


def test_push_wake_watcher_has_zero_idle_ipc_and_wakes_on_datagram(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    db_path = tmp_path / "ui-cache.sqlite3"
    monkeypatch.setattr(sc, "UI_CACHE_DB_PATH", db_path)
    bus_attribution._SUBSCRIBED_ENDPOINTS.clear()

    item = board_store.create_item(title="Push wake test", item_type="ticket", actor="test")
    item_id = item["id"]
    item_ref = item["ref"]
    branch = f"feat/{item_ref.lower()}-push-wake-researcher"
    wt_path = f"/tmp/{item_ref.lower()}-push-wt"

    nexus_home = tmp_path / "nexus"
    nexus_home.mkdir()
    sock_path = nexus_home / "daemon-ipc.sock"
    (nexus_home / "daemon-ipc-endpoint.json").write_text(
        json.dumps({"version": 1, "path": str(sock_path), "token": "ipc_tok", "daemonBootId": "boot-wake"}),
        encoding="utf-8",
    )

    deliveries: list[dict[str, Any]] = []
    srv = _start_fake_lease_bus_server(sock_path, deliveries)
    watcher = bus_attribution.BoardToolBusWatcher(nexus_home=nexus_home, retry_initial_s=0.1, retry_max_s=0.2)
    try:
        watcher.start()
        # Wait for single startup drain to complete.
        deadline = time.monotonic() + 2.0
        while watcher.drain_count < 1 and time.monotonic() < deadline:
            time.sleep(0.02)
        assert watcher.drain_count == 1
        receives_after_startup = len(srv["receive_params"])
        assert receives_after_startup == 1

        # Idle for 300ms -> ZERO additional bus.receive IPC calls!
        time.sleep(0.3)
        assert len(srv["receive_params"]) == receives_after_startup

        # Append a new delivery and push 1-byte wake datagram to pact-tool-events-wake.sock.
        deliveries.append(
            {
                "id": "del_wake_1",
                "sequence": 1,
                "payload": _b64_json(
                    {
                        "schemaVersion": 1,
                        "idempotencyKey": "pact-bus:a_s_researcher:wake1",
                        "timestampMs": 1_700_000_010_000,
                        "source": "pact.bus",
                        "agentId": "a_s_researcher",
                        "sessionId": "s_researcher",
                        "kind": "cmd.exec",
                        "exitCode": 0,
                        "cwd": "/tmp",
                        "payload": {"command": f"git worktree add -b {branch} {wt_path}"},
                    }
                ),
            }
        )
        wake_sock_path = nexus_home / bus_attribution.PACT_TOOL_EVENTS_WAKE_SOCK
        with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as sender:
            sender.sendto(b"w", str(wake_sock_path))

        deadline = time.monotonic() + 2.0
        while "del_wake_1" not in srv["acks"] and time.monotonic() < deadline:
            time.sleep(0.02)
        assert "del_wake_1" in srv["acks"]

        con = sqlite3.connect(str(db_path))
        try:
            wt_state = con.execute(
                "SELECT state FROM board_links WHERE from_id = ? AND to_type = 'worktree' AND to_ref = ?",
                (item_id, wt_path),
            ).fetchone()
        finally:
            con.close()
        assert wt_state == ("active",)
    finally:
        watcher.stop()
        srv["close"]()


def test_scheduler_tick_never_polls_bus_or_scans_pact_files(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    db_path = tmp_path / "ui-cache.sqlite3"
    monkeypatch.setattr(sc, "UI_CACHE_DB_PATH", db_path)

    def _forbidden_pact_scan(*_args: Any, **_kwargs: Any) -> Any:
        raise AssertionError("BoardScheduler.tick must NOT re-read .pact files via scan_pact_git_incremental")

    def _forbidden_bus_poll(*_args: Any, **_kwargs: Any) -> Any:
        raise AssertionError("BoardScheduler.tick must NOT poll bus.receive on periodic ticks")

    monkeypatch.setattr(pact_git_reader, "scan_pact_git_incremental", _forbidden_pact_scan)
    monkeypatch.setattr(bus_attribution, "drain_pact_tool_bus_events", _forbidden_bus_poll)

    scheduler = BoardScheduler(
        sender_factory=lambda: (lambda *_a, **_kw: {"ok": True}),
        runtime_facts_provider=lambda: {},
    )
    out = scheduler.run_once(now_ms=1_700_000_000_000)
    assert out["pactGit"] == {"mode": "event_driven_push", "polled": False}


def test_watcher_recovers_failed_ack_multi_row_lease_without_later_wake(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    db_path = tmp_path / "ui-cache.sqlite3"
    monkeypatch.setattr(sc, "UI_CACHE_DB_PATH", db_path)
    bus_attribution._SUBSCRIBED_ENDPOINTS.clear()

    item = board_store.create_item(title="Lease recovery test", item_type="ticket", actor="test")
    item_ref = item["ref"]
    branch = f"feat/{item_ref.lower()}-lease-rec-researcher"
    wt_path = f"/tmp/{item_ref.lower()}-lease-wt"

    nexus_home = tmp_path / "nexus"
    nexus_home.mkdir()
    sock_path = nexus_home / "daemon-ipc.sock"
    (nexus_home / "daemon-ipc-endpoint.json").write_text(
        json.dumps({"version": 1, "path": str(sock_path), "token": "ipc_tok", "daemonBootId": "boot-lease"}),
        encoding="utf-8",
    )

    lease_ms = 220
    lease_until = int(time.time() * 1000) + lease_ms
    deliveries: list[dict[str, Any]] = [
        {
            "id": "del_l1",
            "sequence": 1,
            "leaseUntil": lease_until,
            "payload": _b64_json(
                {
                    "schemaVersion": 1,
                    "idempotencyKey": "pact-bus:a_s_researcher:l1",
                    "timestampMs": 1_700_000_020_000,
                    "source": "pact.bus",
                    "agentId": "a_s_researcher",
                    "sessionId": "s_researcher",
                    "kind": "cmd.exec",
                    "exitCode": 0,
                    "cwd": "/tmp",
                    "payload": {"command": f"git worktree add -b {branch} {wt_path}"},
                }
            ),
        },
        {
            "id": "del_l2",
            "sequence": 2,
            "leaseUntil": lease_until,
            "payload": _b64_json(
                {
                    "schemaVersion": 1,
                    "idempotencyKey": "pact-bus:a_s_researcher:l2",
                    "timestampMs": 1_700_000_021_000,
                    "source": "pact.bus",
                    "agentId": "a_s_researcher",
                    "sessionId": "s_researcher",
                    "kind": "cmd.exec",
                    "exitCode": 0,
                    "cwd": wt_path,
                    "payload": {"command": "git commit -m 'init'", "stdout": f"[{branch} abc1234] init"},
                }
            ),
        },
    ]

    srv = _start_fake_lease_bus_server(sock_path, deliveries)
    # Fail first ACK and simulate lease remaining held until timer expires (no later wake datagram!).
    srv["fail_next_ack"] = True
    orig_call = bus_attribution._call_daemon_bus_query

    def _drop_first_nack(sp: str, tok: str, method: str, params: dict[str, Any], **kw: Any) -> dict[str, Any] | None:
        if method == "bus.nack":
            return None
        return orig_call(sp, tok, method, params, **kw)

    monkeypatch.setattr(bus_attribution, "_call_daemon_bus_query", _drop_first_nack)

    # Expire leases automatically after lease_ms without sending any wake datagram.
    timer = threading.Timer(lease_ms / 1000.0, srv["expire_leases"])
    timer.start()

    watcher = bus_attribution.BoardToolBusWatcher(
        nexus_home=nexus_home,
        retry_initial_s=0.08,
        retry_max_s=0.15,
    )
    try:
        watcher.start()
        deadline = time.monotonic() + 3.0
        while not ({"del_l1", "del_l2"} <= set(srv["acks"])) and time.monotonic() < deadline:
            time.sleep(0.02)
        assert {"del_l1", "del_l2"} <= set(srv["acks"])
    finally:
        timer.cancel()
        watcher.stop()
        srv["close"]()


def test_watcher_drains_backlog_beyond_max_batches_cap_without_sleeping(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    db_path = tmp_path / "ui-cache.sqlite3"
    monkeypatch.setattr(sc, "UI_CACHE_DB_PATH", db_path)
    bus_attribution._SUBSCRIBED_ENDPOINTS.clear()

    item = board_store.create_item(title="Backlog cap test", item_type="ticket", actor="test")
    item_ref = item["ref"]
    branch = f"feat/{item_ref.lower()}-backlog-researcher"

    nexus_home = tmp_path / "nexus"
    nexus_home.mkdir()
    sock_path = nexus_home / "daemon-ipc.sock"
    (nexus_home / "daemon-ipc-endpoint.json").write_text(
        json.dumps({"version": 1, "path": str(sock_path), "token": "ipc_tok", "daemonBootId": "boot-cap"}),
        encoding="utf-8",
    )

    deliveries = [
        {
            "id": f"del_cap_{i}",
            "sequence": i,
            "payload": _b64_json(
                {
                    "schemaVersion": 1,
                    "idempotencyKey": f"pact-bus:a_s_researcher:cap_{i}",
                    "timestampMs": 1_700_000_030_000 + i * 1000,
                    "source": "pact.bus",
                    "agentId": "a_s_researcher",
                    "sessionId": "s_researcher",
                    "kind": "cmd.exec",
                    "exitCode": 0,
                    "cwd": "/tmp",
                    "payload": {
                        "command": f"git commit -m 'c{i}'",
                        "stdout": f"[{branch} deadbe{i:02d}] c{i}",
                    },
                }
            ),
        }
        for i in range(1, 6)
    ]

    srv = _start_fake_lease_bus_server(sock_path, deliveries)
    # max_batches=1, limit=2 -> requires 3 consecutive drain continuations without any wake!
    watcher = bus_attribution.BoardToolBusWatcher(
        nexus_home=nexus_home,
        limit=2,
        max_batches=1,
    )
    try:
        watcher.start()
        expected = {f"del_cap_{i}" for i in range(1, 6)}
        deadline = time.monotonic() + 3.0
        while (
            not (expected <= set(srv["acks"])) or bus_attribution._load_cursor() < 5
        ) and time.monotonic() < deadline:
            time.sleep(0.02)
        assert expected <= set(srv["acks"])
        assert bus_attribution._load_cursor() == 5
    finally:
        watcher.stop()
        srv["close"]()


def test_bind_wake_socket_preserves_regular_files_and_does_not_unlink_replacement_socket(
    tmp_path: Path,
) -> None:
    wake_path = tmp_path / bus_attribution.PACT_TOOL_EVENTS_WAKE_SOCK
    # 1. Pre-existing regular file MUST NOT be unlinked!
    wake_path.write_text("keep-me-intact", encoding="utf-8")
    sock, inode = bus_attribution._bind_wake_socket(wake_path)
    assert sock is None
    assert inode is None
    assert wake_path.read_text(encoding="utf-8") == "keep-me-intact"
    wake_path.unlink()

    # 2. Bind real socket, replace it with a second listener's socket -> watcher cleanup preserves replacement!
    nexus_home = tmp_path / "nexus_owned"
    nexus_home.mkdir()
    wpath = nexus_home / bus_attribution.PACT_TOOL_EVENTS_WAKE_SOCK
    watcher = bus_attribution.BoardToolBusWatcher(nexus_home=nexus_home)
    watcher.start()
    deadline = time.monotonic() + 2.0
    while not wpath.exists() and time.monotonic() < deadline:
        time.sleep(0.01)
    assert wpath.exists()

    # Externally replace socket with a different listener's socket (new inode).
    wpath.unlink()
    replacement = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)
    try:
        replacement.bind(str(wpath))
        rep_ino = wpath.lstat().st_ino
        watcher.stop()
        # Watcher cleanup MUST NOT unlink the replacement socket!
        assert wpath.exists()
        assert wpath.lstat().st_ino == rep_ino
    finally:
        replacement.close()
        if wpath.exists():
            wpath.unlink()


def test_watcher_one_shot_startup_recovery_and_dropped_receive_reply_recover_without_later_send(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    db_path = tmp_path / "ui-cache.sqlite3"
    monkeypatch.setattr(sc, "UI_CACHE_DB_PATH", db_path)
    bus_attribution._SUBSCRIBED_ENDPOINTS.clear()

    item = board_store.create_item(title="Dropped receive and restart lease test", item_type="ticket", actor="test")
    item_ref = item["ref"]
    branch = f"feat/{item_ref.lower()}-dropped-recv-researcher"

    nexus_home = tmp_path / "nexus"
    nexus_home.mkdir()
    sock_path = nexus_home / "daemon-ipc.sock"
    (nexus_home / "daemon-ipc-endpoint.json").write_text(
        json.dumps({"version": 1, "path": str(sock_path), "token": "ipc_tok", "daemonBootId": "boot-drop"}),
        encoding="utf-8",
    )

    deliveries: list[dict[str, Any]] = [
        {
            "id": "del_crashed_prior",
            "sequence": 1,
            "payload": _b64_json(
                {
                    "schemaVersion": 1,
                    "idempotencyKey": "pact-bus:a_s_researcher:crash1",
                    "timestampMs": 1_700_000_040_000,
                    "source": "pact.bus",
                    "agentId": "a_s_researcher",
                    "sessionId": "s_researcher",
                    "kind": "cmd.exec",
                    "exitCode": 0,
                    "cwd": "/tmp",
                    "payload": {"command": "git commit -m 'c1'", "stdout": f"[{branch} 1111111] c1"},
                }
            ),
        },
    ]

    srv = _start_fake_lease_bus_server(sock_path, deliveries)
    # 1. Simulate prior Lens process dying right after bus.receive leased del_crashed_prior
    #    with NO recovery deadline persisted in board_meta and NO later send!
    srv["leased_ids"].add("del_crashed_prior")
    lease_timer_1 = threading.Timer(0.15, srv["expire_leases"])
    lease_timer_1.start()

    watcher = bus_attribution.BoardToolBusWatcher(
        nexus_home=nexus_home,
        retry_initial_s=0.06,
        retry_max_s=0.12,
        lease_ms=220,
        startup_lease_recovery_s=0.25,
    )
    try:
        watcher.start()
        # Startup drain sees empty page (leased); one-shot startup recovery fires at +250ms and settles it!
        deadline = time.monotonic() + 2.0
        while "del_crashed_prior" not in srv["acks"] and time.monotonic() < deadline:
            time.sleep(0.02)
        assert "del_crashed_prior" in srv["acks"]

        # Once one-shot recovery has fired and queue is empty, idle IPC returns to ZERO!
        time.sleep(0.1)
        receives_at_idle = len(srv["receive_params"])
        time.sleep(0.25)
        assert len(srv["receive_params"]) == receives_at_idle

        # 2. Now simulate bus.receive committing a lease AFTER a 120ms server delay and dropping the reply
        #    (so lease expires AFTER drain_start + lease_ms, only after failure_detected + lease_ms),
        #    with NO subsequent wake datagram -> watcher sends leaseMs, does NOT disarm early,
        #    schedules one wake after lease expiry, and settles the delivery cleanly!
        deliveries.append(
            {
                "id": "del_drop_reply",
                "sequence": 2,
                "payload": _b64_json(
                    {
                        "schemaVersion": 1,
                        "idempotencyKey": "pact-bus:a_s_researcher:drop2",
                        "timestampMs": 1_700_000_041_000,
                        "source": "pact.bus",
                        "agentId": "a_s_researcher",
                        "sessionId": "s_researcher",
                        "kind": "cmd.exec",
                        "exitCode": 0,
                        "cwd": "/tmp",
                        "payload": {"command": "git commit -m 'c2'", "stdout": f"[{branch} 2222222] c2"},
                    }
                ),
            }
        )
        srv["drop_reply_next_receive"] = True
        srv["delay_before_drop_s"] = 0.12
        # Lease committed at t=+120ms and expires at t=+120ms+200ms = +320ms (past drain_start+220ms!).
        lease_timer_2 = threading.Timer(0.32, srv["expire_leases"])
        lease_timer_2.start()
        try:
            # Single initial wake triggers the receive that delays 120ms, leases del_drop_reply, and drops reply.
            watcher.wake()
            deadline = time.monotonic() + 2.5
            while (
                "del_drop_reply" not in srv["acks"] or bus_attribution._load_cursor() < 2
            ) and time.monotonic() < deadline:
                time.sleep(0.02)
            assert "del_drop_reply" in srv["acks"]
            assert bus_attribution._load_cursor() == 2
            assert all(p.get("leaseMs") == 220 for p in srv["receive_params"])
        finally:
            lease_timer_2.cancel()
    finally:
        lease_timer_1.cancel()
        watcher.stop()
        srv["close"]()


def test_watcher_startup_straddle_continues_once_and_returns_to_idle(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """An intervening wake whose empty receive starts BEFORE the startup recovery deadline
    and returns AFTER it must NOT disarm startup recovery prematurely; it must immediately
    run one clean drain starting >= deadline, recover the expired lease, then return to 0 idle IPC."""
    db_path = tmp_path / "ui-cache.sqlite3"
    monkeypatch.setattr(sc, "UI_CACHE_DB_PATH", db_path)
    bus_attribution._SUBSCRIBED_ENDPOINTS.clear()

    item = board_store.create_item(title="Startup straddle test", item_type="ticket", actor="test")
    item_ref = item["ref"]
    branch = f"feat/{item_ref.lower()}-straddle-researcher"

    nexus_home = tmp_path / "nexus"
    nexus_home.mkdir()
    sock_path = nexus_home / "daemon-ipc.sock"
    (nexus_home / "daemon-ipc-endpoint.json").write_text(
        json.dumps({"version": 1, "path": str(sock_path), "token": "ipc_tok", "daemonBootId": "boot-straddle"}),
        encoding="utf-8",
    )

    deliveries: list[dict[str, Any]] = [
        {
            "id": "del_straddle_1",
            "sequence": 1,
            "payload": _b64_json(
                {
                    "schemaVersion": 1,
                    "idempotencyKey": "pact-bus:a_s_researcher:straddle1",
                    "timestampMs": 1_700_000_050_000,
                    "source": "pact.bus",
                    "agentId": "a_s_researcher",
                    "sessionId": "s_researcher",
                    "kind": "cmd.exec",
                    "exitCode": 0,
                    "cwd": "/tmp",
                    "payload": {"command": "git commit -m 's1'", "stdout": f"[{branch} 3333333] s1"},
                }
            ),
        },
    ]

    srv = _start_fake_lease_bus_server(sock_path, deliveries)
    # Prior lease held at startup, expires at +160ms; startup deadline is +190ms.
    srv["leased_ids"].add("del_straddle_1")
    lease_timer = threading.Timer(0.16, srv["expire_leases"])
    lease_timer.start()

    watcher = bus_attribution.BoardToolBusWatcher(
        nexus_home=nexus_home,
        retry_initial_s=0.08,
        retry_max_s=0.15,
        lease_ms=160,
        startup_lease_recovery_s=0.19,
    )
    try:
        watcher.start()
        # Wait for initial empty startup drain to complete.
        deadline = time.monotonic() + 1.0
        while watcher.drain_count < 1 and time.monotonic() < deadline:
            time.sleep(0.01)

        # Intervening wake starts an empty receive BEFORE +190ms (at ~+50ms) and delays 200ms
        # so the empty reply returns at ~+250ms (STRADDLING the +190ms deadline!).
        srv["delay_after_snapshot_next_receive_s"] = 0.20
        watcher.wake()

        # Without any further wake, the watcher must continue immediately once >= deadline and settle del_straddle_1!
        deadline = time.monotonic() + 2.5
        while (
            "del_straddle_1" not in srv["acks"] or bus_attribution._load_cursor() < 1
        ) and time.monotonic() < deadline:
            time.sleep(0.02)
        assert "del_straddle_1" in srv["acks"]
        assert bus_attribution._load_cursor() == 1

        # After settling and disarming startup recovery, idle IPC MUST drop to ZERO.
        time.sleep(0.1)
        receives_at_idle = len(srv["receive_params"])
        time.sleep(0.25)
        assert len(srv["receive_params"]) == receives_at_idle
    finally:
        lease_timer.cancel()
        watcher.stop()
        srv["close"]()
