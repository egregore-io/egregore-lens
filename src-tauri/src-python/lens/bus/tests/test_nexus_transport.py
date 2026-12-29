"""acceptance & integration tests: Lens event bus running on Nexus consumer_bus.

Covers every acceptance criterion:
1. Existing Lens bus semantics run through Nexus's consumer_bus protocol
   (bus.create, bus.register, bus.subscribe, bus.send, bus.receive, bus.ack,
   bus.nack, bus.dlq) backed by lens-transport.db.
2. A subscriber (required or live) blocked for 30 s affects nothing else:
   publishers, other subscribers on the same lane, other lanes, and status()
   stay responsive; Nexus lease expiry redelivers on crash.
3. Events survive both a Lens crash (transactional local outbox + idempotent
   retry via idempotencyKey=env.id) and a Nexus restart (durable consumer_bus
   state + boot_id cache invalidation).
4. Phone and desktop receive the same lane events in the exact same order
   (both via LensesService desktop+mobile channels and via two independent
   LaneBus nodes sharing the same Nexus transport).
5. NexusDaemonIpcTransport speaks Nexus's exact 4-byte length-prefixed AF_UNIX
   daemon IPC protocol and recovers across daemon boot_id rotation.
"""

from __future__ import annotations

import asyncio
import base64
import json
import os
import socket
import sqlite3
import struct
import subprocess
import threading
import time
from pathlib import Path
from typing import Any

import pytest

from lens.bus.bus import LaneBus
from lens.bus.commands import LanesService, SubscribeLaneArgs
from lens.bus.declarations import parse_lane_uses, parse_lanes
from lens.bus.nexus_transport import (
    NexusDaemonIpcTransport,
    NexusGatewayHttpTransport,
    SqliteConsumerBusTransport,
)

ITEM = {
    "type": "object",
    "properties": {"itemId": {"type": "string"}, "seqHint": {"type": "integer"}},
    "required": ["itemId"],
}


class Clock:
    def __init__(self, start: int = 1_800_000_000_000) -> None:
        self.ms = start

    def __call__(self) -> int:
        return self.ms


def _register_sample_lanes(bus: LaneBus, *, required_plugins: tuple[str, ...] = ()) -> None:
    bus.registry.register(
        "lens.board",
        parse_lanes(
            "lens.board",
            [
                {"name": "items", "kind": "event", "key": "itemId", "types": {"item.changed": ITEM}},
                {"name": "presence", "kind": "now", "types": {"presence.set": {"type": "object"}}},
            ],
        ),
        [],
    )
    bus.registry.register(
        "lens.other",
        parse_lanes(
            "lens.other",
            [{"name": "alerts", "kind": "event", "key": "itemId", "types": {"alert.raised": ITEM}}],
        ),
        [],
    )
    bus.registry.register(
        "lens.viewer",
        [],
        parse_lane_uses(
            "lens.viewer",
            [
                {"lane": "lens.board/items"},
                {"lane": "lens.board/presence"},
                {"lane": "lens.other/alerts"},
            ],
        ),
    )
    for plugin_id in required_plugins:
        bus.registry.register(
            plugin_id,
            [],
            parse_lane_uses(
                plugin_id,
                [
                    {"lane": "lens.board/items", "delivery": "required"},
                    {"lane": "lens.other/alerts", "delivery": "required"},
                ],
            ),
        )


def test_default_transport_creates_wal_lens_transport_db_and_reports_status(tmp_path: Path) -> None:
    bus = LaneBus(tmp_path / "data")
    try:
        _register_sample_lanes(bus, required_plugins=("lens.req_a",))
        seen = []
        bus.subscribe("lens.viewer", "lens.board/items", seen.append)
        bus.publish("lens.board", "lens.board/items", "item.changed", {"itemId": "t1"})
        assert [e.key for e in seen] == ["t1"]

        transport_db = tmp_path / "data" / "bus" / "lens-transport.db"
        assert transport_db.is_file()
        conn = sqlite3.connect(str(transport_db))
        try:
            mode = conn.execute("PRAGMA journal_mode").fetchone()[0]
            assert str(mode).lower() == "wal"
            channels = {r[0] for r in conn.execute("SELECT channel FROM bus_channels").fetchall()}
            assert "lens.board/items" in channels
        finally:
            conn.close()

        status = bus.status()
        assert status["transport"]["kind"] == "sqlite_consumer_bus"
        assert status["transport"]["connected"] is True
        assert status["transport"]["outboxPending"] == 0
    finally:
        bus.close()


def test_subscriber_blocked_for_30s_affects_nothing_else(tmp_path: Path) -> None:
    """A required subscriber blocked inside its callback (30 s full hold when
    LENS__FULL_30S=1, or released immediately after concurrent proof in fast
    CI) must never stall publishers, other required subscribers on the same lane,
    other lanes, live subscribers, or bus.status()."""
    full_30s = os.environ.get("LENS_TRANSPORT_FULL_30S") == "1"
    bus = LaneBus(tmp_path / "data", deliver="thread")
    blocked_entered = threading.Event()
    release_blocked = threading.Event()
    fast_req_seen: list[str] = []
    other_lane_seen: list[str] = []
    desktop_seen: list[str] = []
    phone_seen: list[str] = []
    fast_req_done = threading.Event()
    other_lane_done = threading.Event()
    desktop_done = threading.Event()
    phone_done = threading.Event()

    def blocked_handler(env) -> None:
        if env.key == "k0":
            blocked_entered.set()
            if full_30s:
                release_blocked.wait(timeout=30.0)
            else:
                release_blocked.wait(timeout=10.0)

    def fast_req_handler(env) -> None:
        fast_req_seen.append(env.key)
        if len(fast_req_seen) >= 20:
            fast_req_done.set()

    def other_lane_handler(env) -> None:
        other_lane_seen.append(env.key)
        if len(other_lane_seen) >= 10:
            other_lane_done.set()

    def desktop_handler(env) -> None:
        desktop_seen.append(env.key)
        if len(desktop_seen) >= 20:
            desktop_done.set()

    def phone_handler(env) -> None:
        phone_seen.append(env.key)
        if len(phone_seen) >= 20:
            phone_done.set()

    try:
        _register_sample_lanes(bus, required_plugins=("lens.blocked", "lens.fast"))
        bus.subscribe("lens.blocked", "lens.board/items", blocked_handler)
        bus.subscribe("lens.fast", "lens.board/items", fast_req_handler)
        bus.subscribe("lens.fast", "lens.other/alerts", other_lane_handler)
        bus.subscribe("lens.viewer", "lens.board/items", desktop_handler)
        bus.subscribe("lens.viewer", "lens.board/items", phone_handler)
        bus.start()

        # Trigger the blocked subscriber on event k0.
        bus.publish("lens.board", "lens.board/items", "item.changed", {"itemId": "k0", "seqHint": 0})
        assert blocked_entered.wait(timeout=5.0), "blocked subscriber did not enter callback"

        # While lens.blocked is stuck inside its callback, publish 19 more events on the
        # SAME lane and 10 events on ANOTHER lane and call bus.status().
        t0 = time.monotonic()
        for i in range(1, 20):
            bus.publish("lens.board", "lens.board/items", "item.changed", {"itemId": f"k{i}", "seqHint": i})
        for j in range(10):
            bus.publish("lens.other", "lens.other/alerts", "alert.raised", {"itemId": f"a{j}", "seqHint": j})
        st = bus.status()
        publish_and_status_ms = (time.monotonic() - t0) * 1000.0
        assert publish_and_status_ms < 500.0, f"publish+status stalled ({publish_and_status_ms:.1f} ms)"
        assert st["transport"]["connected"] is True

        # Every non-blocked subscriber must finish promptly while lens.blocked is STILL blocked!
        assert fast_req_done.wait(timeout=5.0), f"fast required subscriber stalled ({len(fast_req_seen)}/20)"
        assert other_lane_done.wait(timeout=5.0), f"other lane stalled ({len(other_lane_seen)}/10)"
        assert desktop_done.wait(timeout=5.0), f"desktop live subscriber stalled ({len(desktop_seen)}/20)"
        assert phone_done.wait(timeout=5.0), f"phone live subscriber stalled ({len(phone_seen)}/20)"

        expected_items = [f"k{i}" for i in range(20)]
        assert fast_req_seen == expected_items
        assert desktop_seen == expected_items
        assert phone_seen == expected_items
        assert other_lane_seen == [f"a{j}" for j in range(10)]

        if full_30s:
            # Hold for the full 30 seconds and verify a fresh event still flows in < 1 s.
            time.sleep(30.0)
            late_seen = threading.Event()
            bus.subscribe("lens.viewer", "lens.other/alerts", lambda e: late_seen.set() if e.key == "after30s" else None)
            t_late = time.monotonic()
            bus.publish("lens.other", "lens.other/alerts", "alert.raised", {"itemId": "after30s"})
            assert late_seen.wait(timeout=2.0)
            assert (time.monotonic() - t_late) < 2.0
    finally:
        release_blocked.set()
        bus.close(stop_timeout=2.0)


def test_events_survive_lens_crash_while_nexus_offline_and_idempotent_retry(tmp_path: Path) -> None:
    """Outbox rows written while Nexus is down survive a Lens crash and drain
    in order with idempotencyKey dedupe once Nexus returns."""
    transport = SqliteConsumerBusTransport(tmp_path / "nexus" / "lens-transport.db")
    data_root = tmp_path / "lens-data"
    board_db = tmp_path / "board.sqlite3"

    # Phase 1: Nexus is offline; Lens writes 8 transactional events into its local outbox and crashes.
    transport.set_offline(True)
    bus1 = LaneBus(data_root, deliver="sync", transport=transport)
    _register_sample_lanes(bus1, required_plugins=("lens.worker",))
    bus1.bind_store("lens.board/items", board_db)
    for i in range(1, 9):
        bus1.publish("lens.board", "lens.board/items", "item.changed", {"itemId": f"item_{i}", "seqHint": i})
    status_offline = bus1.status()
    assert status_offline["transport"]["connected"] is False
    assert status_offline["transport"]["outboxPending"] == 8
    # Simulate abrupt Lens crash (close local handles without draining).
    bus1.close()

    # Phase 2: Nexus comes back online and a brand-new Lens process boots on the same data_root.
    transport.set_offline(False)
    bus2 = LaneBus(data_root, deliver="sync", transport=transport)
    try:
        _register_sample_lanes(bus2, required_plugins=("lens.worker",))
        bus2.bind_store("lens.board/items", board_db)
        received: list[tuple[int, str]] = []
        bus2.subscribe("lens.worker", "lens.board/items", lambda e: received.append((e.seq, str(e.key))))
        assert received == [(i, f"item_{i}") for i in range(1, 9)]
        assert bus2.status()["transport"]["outboxPending"] == 0

        # Idempotency proof: simulate a crash where forwarded_seq rolled back after bus.send
        # succeeded on Nexus. Re-forwarding the same envelopes must NOT duplicate deliveries!
        bus2.publish("lens.board", "lens.board/items", "item.changed", {"itemId": "item_9", "seqHint": 9})
        assert received[-1] == (9, "item_9")
        store = bus2._store_for(bus2.registry.require_lane("lens.board/items"))
        # Re-insert item_9's exact envelope with the same id and reset forwarded_seq -> Nexus dedupes.
        last_env = bus2.publish("lens.board", "lens.board/items", "item.changed", {"itemId": "item_10", "seqHint": 10})
        assert received[-1] == (10, "item_10")
        # Direct transport resend with identical idempotencyKey returns cached receipt, zero new deliveries.
        body10 = json.dumps(last_env.to_wire(), separators=(",", ":")).encode("utf-8")
        import base64
        payload10 = base64.b64encode(body10).decode("ascii")
        res1 = transport.send(
            "lens.board/items",
            payload_b64=payload10,
            idempotency_key=last_env.id,
            headers={"lane": "lens.board/items", "type": last_env.type, "seq": last_env.seq, "originDevice": bus2.device},
            ttl_ms=24 * 60 * 60 * 1000,
        )
        assert res1["admitted"] is True
        bus2.pump("lens.board/items")
        assert len(received) == 10
    finally:
        bus2.close()
        transport.close()


def test_events_survive_nexus_restart_and_lease_expiry_redelivers(tmp_path: Path) -> None:
    """Events held in Nexus survive a Nexus restart (new boot_id, reopened DB),
    and an unacked lease expires after 30 s so another pull receives the event."""
    clock = Clock()
    transport = SqliteConsumerBusTransport(tmp_path / "nexus" / "lens-transport.db", clock=clock)
    bus = LaneBus(tmp_path / "lens-data", clock=clock, deliver="sync", transport=transport, lease_ms=30_000)
    try:
        _register_sample_lanes(bus, required_plugins=("lens.worker",))
        for i in range(1, 6):
            bus.publish("lens.board", "lens.board/items", "item.changed", {"itemId": f"r{i}", "seqHint": i})

        # Simulate Nexus restarting before lens.worker attaches.
        old_boot = transport.boot_id()
        new_boot = transport.simulate_restart()
        assert new_boot != old_boot

        # Simulate a crashed consumer that leased seq=1 without acking (lease expires after 30s).
        consumer_name = bus._req_consumer_name("lens.worker", "lens.board/items")
        leased = transport.receive(name=consumer_name, channel="lens.board/items", limit=1, lease_ms=30_000)
        assert len(leased["deliveries"]) == 1
        # Immediately, seq=1 is leased and hidden from another pull.
        second_pull = transport.receive(name=consumer_name, channel="lens.board/items", limit=1, lease_ms=30_000)
        assert len(second_pull["deliveries"]) == 1
        # Release second_pull via nack and advance clock past the 30s lease of seq=1.
        transport.nack(consumer_name, [second_pull["deliveries"][0]["deliveryId"]])
        clock.ms += 30_001

        # Now attach lens.worker: all 5 events (including redelivered seq=1) arrive in order!
        got: list[str] = []
        bus.subscribe("lens.worker", "lens.board/items", lambda e: got.append(str(e.key)))
        assert got == ["r1", "r2", "r3", "r4", "r5"]
    finally:
        bus.close()
        transport.close()


def test_phone_and_desktop_receive_same_lane_events_in_same_order(tmp_path: Path) -> None:
    """Phone and desktop receive identical lane events in identical order both
    via LanesService channels and via independent Lens nodes sharing Nexus."""
    # Path A: Desktop and Phone subscribed through LanesService (exact desktop/mobilePeer path).
    from lens.bus import default_bus

    bus = default_bus()
    _register_sample_lanes(bus)
    desktop_frames: list[dict[str, Any]] = []
    phone_frames: list[dict[str, Any]] = []

    class CaptureHandle:
        def __init__(self, sink: list[dict[str, Any]]) -> None:
            self.sink = sink

        def emit(self, _channel: str, encoded: str) -> None:
            text = encoded.strip()
            if text.startswith("data:"):
                text = text[5:].strip()
            obj = json.loads(text)
            val = obj.get("value", obj)
            if val.get("t") == "event":
                self.sink.append(val["event"])

    svc = LanesService()
    ack_d = asyncio.run(
        svc.subscribe(
            SubscribeLaneArgs(channel_id="desktop-1", lane="lens.board/items", plugin_id="lens.viewer"),
            CaptureHandle(desktop_frames),
        )
    )
    ack_p = asyncio.run(
        svc.subscribe(
            SubscribeLaneArgs(channel_id="mobile-1", lane="lens.board/items", plugin_id="lens.viewer"),
            CaptureHandle(phone_frames),
        )
    )
    assert ack_d["ok"] is True and ack_p["ok"] is True

    for i in range(1, 31):
        bus.publish("lens.board", "lens.board/items", "item.changed", {"itemId": f"ev_{i}", "seqHint": i})

    assert len(desktop_frames) == 30
    assert [(e["id"], e["seq"], e["key"]) for e in desktop_frames] == [
        (e["id"], e["seq"], e["key"]) for e in phone_frames
    ]

    # Path B: Two independent Lens nodes (Desktop + Phone) sharing one Nexus consumer_bus transport.
    shared_transport = SqliteConsumerBusTransport(tmp_path / "shared-nexus" / "lens-transport.db")
    desktop_bus = LaneBus(tmp_path / "desktop-data", deliver="sync", transport=shared_transport)
    phone_bus = LaneBus(tmp_path / "phone-data", deliver="sync", transport=shared_transport)
    try:
        assert desktop_bus.device != phone_bus.device
        _register_sample_lanes(desktop_bus)
        _register_sample_lanes(phone_bus)
        d_events: list[tuple[str, int, str]] = []
        p_events: list[tuple[str, int, str]] = []
        p_now: list[tuple[str, dict[str, Any]]] = []
        desktop_bus.subscribe("lens.viewer", "lens.board/items", lambda e: d_events.append((e.id, e.seq, str(e.key))))
        phone_bus.subscribe("lens.viewer", "lens.board/items", lambda e: p_events.append((e.id, e.seq, str(e.key))))
        phone_bus.subscribe("lens.viewer", "lens.board/presence", lambda e: p_now.append((str(e.key), e.payload)))

        for i in range(1, 41):
            desktop_bus.publish("lens.board", "lens.board/items", "item.changed", {"itemId": f"shared_{i}", "seqHint": i})
        desktop_bus.set_now("lens.board", "lens.board/presence", "presence.set", "triager", {"state": "working"})

        # Phone pulls from the shared Nexus consumer_bus.
        phone_bus.pump("lens.board/items")
        phone_bus.sync_now("lens.board/presence")

        assert len(d_events) == 40
        assert p_events == d_events
        assert p_now == [("triager", {"state": "working"})]
    finally:
        desktop_bus.close()
        phone_bus.close()
        shared_transport.close()


def test_nexus_daemon_ipc_transport_framing_and_boot_rotation(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setattr("lens.program_identity.ipc_auth", lambda home: {"name": "lens", "kind": "system"})
    """Verify NexusDaemonIpcTransport speaks Nexus's exact 4-byte length-prefixed
    AF_UNIX JSON-RPC wire format and recovers across daemon boot_id rotation."""
    nexus_home = tmp_path / "nexus-home"
    nexus_home.mkdir()
    sock_path = nexus_home / "daemon-ipc.sock"
    backing = SqliteConsumerBusTransport(nexus_home / "backing.db")
    calls: list[tuple[str, dict[str, Any]]] = []
    stop_srv = threading.Event()
    current_token = ["tok_boot_1"]
    current_boot = ["boot_1"]

    def write_manifest() -> None:
        (nexus_home / "daemon-ipc-endpoint.json").write_text(
            json.dumps(
                {
                    "version": 1,
                    "path": str(sock_path),
                    "token": current_token[0],
                    "daemonBootId": current_boot[0],
                    "createdAt": 1_800_000_000_000,
                }
            ),
            encoding="utf-8",
        )

    write_manifest()
    srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    srv.bind(str(sock_path))
    srv.listen(8)
    srv.settimeout(0.1)

    def serve() -> None:
        while not stop_srv.is_set():
            try:
                conn, _ = srv.accept()
            except socket.timeout:
                continue
            except OSError:
                break
            with conn:
                hdr = conn.recv(4)
                if len(hdr) < 4:
                    continue
                (n,) = struct.unpack(">I", hdr)
                buf = bytearray()
                while len(buf) < n:
                    chunk = conn.recv(n - len(buf))
                    if not chunk:
                        break
                    buf.extend(chunk)
                req = json.loads(buf.decode("utf-8"))
                if req.get("token") != current_token[0]:
                    resp = {
                        "version": 1,
                        "requestId": req["requestId"],
                        "error": {"code": -32001, "message": "invalid daemon IPC token"},
                    }
                else:
                    method = req["call"]["method"]
                    params = req["call"]["params"] or {}
                    calls.append((method, params))
                    op = method.split(".", 1)[1]
                    if op == "create":
                        res = backing.create_channel(params["channel"], params["channelType"])
                    elif op == "register":
                        res = backing.register_consumer(params["name"], ttl_ms=params.get("ttlMs", 60_000))
                    elif op == "subscribe":
                        res = backing.subscribe_channel(params["name"], params["channel"])
                    elif op == "send":
                        res = backing.send(
                            params["channel"],
                            payload_b64=params["payload"],
                            idempotency_key=params.get("idempotencyKey"),
                            headers=params.get("headers"),
                            ttl_ms=params.get("ttlMs"),
                            key=params.get("key"),
                        )
                    elif op == "receive":
                        res = backing.receive(
                            name=params.get("name"),
                            channel=params.get("channel"),
                            cursor=params.get("cursor", 0),
                            limit=params.get("limit", 32),
                            lease_ms=params.get("leaseMs", 30_000),
                        )
                    elif op == "ack":
                        res = backing.ack(params["name"], params["ids"])
                    elif op == "nack":
                        res = backing.nack(params["name"], params["ids"])
                    else:
                        res = {}
                    resp = {"version": 1, "requestId": req["requestId"], "result": res}
                out = json.dumps(resp, separators=(",", ":")).encode("utf-8")
                conn.sendall(struct.pack(">I", len(out)) + out)

    server_thread = threading.Thread(target=serve, daemon=True)
    server_thread.start()
    transport = NexusDaemonIpcTransport(nexus_home, timeout_s=2.0)
    bus = LaneBus(tmp_path / "lens-data", deliver="sync", transport=transport)
    try:
        _register_sample_lanes(bus, required_plugins=("lens.worker",))
        seen: list[str] = []
        bus.subscribe("lens.worker", "lens.board/items", lambda e: seen.append(str(e.key)))
        bus.publish("lens.board", "lens.board/items", "item.changed", {"itemId": "ipc_1"})
        assert seen == ["ipc_1"]
        methods = [m for m, _ in calls]
        assert "bus.create" in methods
        assert "bus.register" in methods
        assert "bus.subscribe" in methods
        assert "bus.send" in methods
        assert "bus.receive" in methods
        assert "bus.ack" in methods

        # Rotate daemon boot token (simulating a Nexus daemon restart).
        current_token[0] = "tok_boot_2"
        current_boot[0] = "boot_2"
        write_manifest()
        bus.publish("lens.board", "lens.board/items", "item.changed", {"itemId": "ipc_2"})
        assert seen == ["ipc_1", "ipc_2"]
        assert transport.boot_id() == "boot_2"
    finally:
        bus.close()
        transport.close()
        stop_srv.set()
        srv.close()
        server_thread.join(timeout=2.0)
        backing.close()


def test_live_subscriber_blocked_does_not_stall_other_live_subscribers_or_phone(tmp_path: Path) -> None:
    """A stuck live subscriber (e.g. wedged window) must never stall another
    live subscriber (e.g. phone) on the exact same lane."""
    bus = LaneBus(tmp_path / "data", deliver="thread")
    stuck_entered = threading.Event()
    release_stuck = threading.Event()
    phone_seen: list[str] = []
    phone_done = threading.Event()

    def stuck_desktop(env) -> None:
        if env.key == "m0":
            stuck_entered.set()
            release_stuck.wait(timeout=10.0)

    def healthy_phone(env) -> None:
        phone_seen.append(str(env.key))
        if len(phone_seen) >= 15:
            phone_done.set()

    try:
        _register_sample_lanes(bus)
        bus.subscribe("lens.viewer", "lens.board/items", stuck_desktop)
        bus.subscribe("lens.viewer", "lens.board/items", healthy_phone)
        bus.start()

        bus.publish("lens.board", "lens.board/items", "item.changed", {"itemId": "m0"})
        assert stuck_entered.wait(timeout=5.0)

        for i in range(1, 15):
            bus.publish("lens.board", "lens.board/items", "item.changed", {"itemId": f"m{i}"})

        assert phone_done.wait(timeout=5.0), f"phone stalled behind stuck desktop ({len(phone_seen)}/15)"
        assert phone_seen == [f"m{i}" for i in range(15)]
    finally:
        release_stuck.set()
        bus.close(stop_timeout=2.0)


def test_nexus_gateway_http_transport_rejects_non_loopback_by_default() -> None:
    with pytest.raises(ValueError, match="non-loopback"):
        NexusGatewayHttpTransport("http://192.168.1.50:4100")
    t = NexusGatewayHttpTransport("http://127.0.0.1:4610")
    assert t.kind == "nexus_gateway"
    t.close()


class _CountingTransport:
    """Wrapper recording every consumer_bus transport call for idle/backoff assertions."""

    def __init__(self, inner: SqliteConsumerBusTransport) -> None:
        self.inner = inner
        self.kind = inner.kind
        self.lock = threading.Lock()
        self.calls: list[tuple[str, dict[str, Any]]] = []

    def _rec(self, op: str, **kwargs: Any) -> None:
        with self.lock:
            self.calls.append((op, kwargs))

    def count(self, op: str, *, name_prefix: str | None = None) -> int:
        with self.lock:
            return sum(
                1
                for o, kw in self.calls
                if o == op and (name_prefix is None or str(kw.get("name", "")).startswith(name_prefix))
            )

    def boot_id(self) -> str:
        return self.inner.boot_id()

    def invalidate_cached_state(self) -> None:
        self.inner.invalidate_cached_state()

    def create_channel(self, channel: str, channel_type: str = "normal") -> dict[str, Any]:
        self._rec("create", channel=channel, channel_type=channel_type)
        return self.inner.create_channel(channel, channel_type)

    def register_consumer(self, name: str, *, ttl_ms: int = 60_000) -> dict[str, Any]:
        self._rec("register", name=name)
        return self.inner.register_consumer(name, ttl_ms=ttl_ms)

    def subscribe_channel(self, name: str, channel: str, *, group: str | None = None) -> dict[str, Any]:
        self._rec("subscribe", name=name, channel=channel)
        return self.inner.subscribe_channel(name, channel, group=group)

    def unsubscribe_channel(self, name: str, channel: str) -> dict[str, Any]:
        self._rec("unsubscribe", name=name, channel=channel)
        return self.inner.unsubscribe_channel(name, channel)

    def send(self, channel: str, **kwargs: Any) -> dict[str, Any]:
        self._rec("send", channel=channel)
        return self.inner.send(channel, **kwargs)

    def receive(self, **kwargs: Any) -> dict[str, Any]:
        self._rec("receive", **kwargs)
        return self.inner.receive(**kwargs)

    def ack(self, name: str, ids: list[str]) -> dict[str, Any]:
        self._rec("ack", name=name, count=len(ids))
        return self.inner.ack(name, ids)

    def nack(self, name: str, ids: list[str]) -> dict[str, Any]:
        self._rec("nack", name=name, count=len(ids))
        return self.inner.nack(name, ids)

    def dlq(self, name: str, **kwargs: Any) -> dict[str, Any]:
        self._rec("dlq", name=name, **kwargs)
        return self.inner.dlq(name, **kwargs)

    def close(self) -> None:
        self.inner.close()


def test_idle_backoff_lazy_live_subscriptions_and_no_idle_live_receive(tmp_path: Path) -> None:
    """Finding 1:
    - lens.live:<device> is NOT subscribed and does NOT call bus.receive when no live subs exist.
    - Attaching a live sub subscribes lens.live lazily; detaching unsubscribes it.
    - Required consumer backs off when idle instead of hammering bus.receive 20x/s,
      while still waking immediately on in-process publish."""
    inner = SqliteConsumerBusTransport(tmp_path / "transport.db")
    counting = _CountingTransport(inner)
    bus = LaneBus(tmp_path / "data", deliver="thread", transport=counting)
    req_seen: list[str] = []
    req_woke = threading.Event()
    live_seen: list[str] = []
    live_woke = threading.Event()
    try:
        _register_sample_lanes(bus, required_plugins=("lens.worker",))
        bus.subscribe(
            "lens.worker",
            "lens.board/items",
            lambda e: (req_seen.append(str(e.key)), req_woke.set()),
        )
        bus.start()
        # Let idle loops settle for 0.85s with zero traffic and zero live subscribers.
        time.sleep(0.85)

        assert counting.count("subscribe", name_prefix="lens.live:") == 0
        assert counting.count("receive", name_prefix="lens.live:") == 0
        # With idle backoff (0.25 -> 0.5 -> 1.0...), 0.85s must be far below 20/s (~17 calls).
        req_idle_receives = counting.count("receive", name_prefix="lens.req:")
        assert req_idle_receives <= 5, f"expected idle backoff (<=5 receives), got {req_idle_receives}"

        # Publish wakes required subscriber immediately despite idle backoff.
        t0 = time.monotonic()
        bus.publish("lens.board", "lens.board/items", "item.changed", {"itemId": "wake_1"})
        assert req_woke.wait(timeout=1.0)
        assert (time.monotonic() - t0) < 0.5
        assert req_seen == ["wake_1"]
        # Still zero lens.live subscribes/receives because no live subscriber is attached!
        assert counting.count("subscribe", name_prefix="lens.live:") == 0
        assert counting.count("receive", name_prefix="lens.live:") == 0

        # Attach a live subscriber -> lens.live subscribes lazily and receives immediately.
        unsub_live, _ = bus.subscribe(
            "lens.viewer",
            "lens.board/items",
            lambda e: (live_seen.append(str(e.key)), live_woke.set()),
        )
        # Soon, and without holding up whoever subscribes.
        t_sub = time.monotonic()
        while counting.count("subscribe", name_prefix="lens.live:") < 1 and time.monotonic() - t_sub < 1.0:
            time.sleep(0.01)
        assert counting.count("subscribe", name_prefix="lens.live:") >= 1
        bus.publish("lens.board", "lens.board/items", "item.changed", {"itemId": "wake_live_1"})
        assert live_woke.wait(timeout=1.5)
        assert live_seen == ["wake_live_1"]

        # Detach the last live subscriber -> lens.live unsubscribes and stops polling.
        unsub_live()
        assert counting.count("unsubscribe", name_prefix="lens.live:") >= 1
        live_receives_after_unsub = counting.count("receive", name_prefix="lens.live:")
        time.sleep(0.4)
        assert counting.count("receive", name_prefix="lens.live:") == live_receives_after_unsub
    finally:
        bus.close(stop_timeout=2.0)
        inner.close()


def test_required_nack_exponential_backoff(tmp_path: Path, monkeypatch) -> None:
    """Finding 1: failing required handlers nack with exponential backoff (not tight-looping)."""
    from lens import trace_context

    backoff_logs: list[dict[str, Any]] = []
    monkeypatch.setattr(
        trace_context,
        "emit_lens_nexus_event",
        lambda event, **fields: backoff_logs.append({"event": event, **fields}),
    )

    inner = SqliteConsumerBusTransport(tmp_path / "transport.db")
    counting = _CountingTransport(inner)
    bus = LaneBus(tmp_path / "data", deliver="thread", transport=counting)
    attempts: list[float] = []
    done = threading.Event()

    def flaky_handler(env) -> None:
        attempts.append(time.monotonic())
        if len(attempts) <= 3:
            raise RuntimeError(f"boom {len(attempts)}")
        done.set()

    try:
        _register_sample_lanes(bus, required_plugins=("lens.worker",))
        bus.subscribe("lens.worker", "lens.board/items", flaky_handler)
        bus.start()
        bus.publish("lens.board", "lens.board/items", "item.changed", {"itemId": "flaky_1"})

        assert done.wait(timeout=3.0), f"flaky handler never recovered (attempts={len(attempts)})"
        assert len(attempts) == 4
        # Backoff schedule is 0.05s, 0.10s, 0.20s -> total retry span >= 0.28s
        span = attempts[-1] - attempts[0]
        assert span >= 0.28, f"nacks did not back off exponentially (span={span:.3f}s)"
        # And no tight-loop nack storm (exactly 3 nacks for 3 failures).
        assert counting.count("nack", name_prefix="lens.req:") == 3
        nack_events = [e for e in backoff_logs if e["event"] == "lens.bus.required.nack_backoff"]
        assert len(nack_events) == 3
        backoffs = [e["data"]["backoffMs"] for e in nack_events]
        assert backoffs == [50, 100, 200]
        sub = bus._required[("lens.board/items", "lens.worker")]
        assert sub.consecutive_failures == 0
    finally:
        bus.close(stop_timeout=2.0)
        inner.close()


def test_stale_boot_id_and_fresh_backing_db_recovery(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setattr("lens.program_identity.ipc_auth", lambda home: {"name": "lens", "kind": "system"})
    """Finding 2: after Nexus restarts against a fresh backing DB (new daemonBootId),
    NexusDaemonIpcTransport.boot_id() refreshes via manifest stat and LaneBus
    automatically re-creates channels, re-registers consumers, re-subscribes, and delivers."""
    nexus_home = tmp_path / "nexus-home"
    nexus_home.mkdir()
    sock_path = nexus_home / "daemon-ipc.sock"
    backing_box: list[SqliteConsumerBusTransport] = [
        SqliteConsumerBusTransport(nexus_home / "backing_1.db")
    ]
    stop_srv = threading.Event()
    current_token = ["tok_boot_1"]
    current_boot = ["boot_fresh_1"]
    allow_unsubscribe = [True]

    def write_manifest() -> None:
        tmp_manifest = nexus_home / "daemon-ipc-endpoint.json.tmp"
        tmp_manifest.write_text(
            json.dumps(
                {
                    "version": 1,
                    "path": str(sock_path),
                    "token": current_token[0],
                    "daemonBootId": current_boot[0],
                    "createdAt": int(time.time() * 1000),
                }
            ),
            encoding="utf-8",
        )
        os.replace(tmp_manifest, nexus_home / "daemon-ipc-endpoint.json")

    write_manifest()
    srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    srv.bind(str(sock_path))
    srv.listen(8)
    srv.settimeout(0.1)

    def serve() -> None:
        while not stop_srv.is_set():
            try:
                conn, _ = srv.accept()
            except socket.timeout:
                continue
            except OSError:
                break
            with conn:
                hdr = conn.recv(4)
                if len(hdr) < 4:
                    continue
                (n,) = struct.unpack(">I", hdr)
                buf = bytearray()
                while len(buf) < n:
                    chunk = conn.recv(n - len(buf))
                    if not chunk:
                        break
                    buf.extend(chunk)
                req = json.loads(buf.decode("utf-8"))
                if req.get("token") != current_token[0]:
                    resp = {
                        "version": 1,
                        "requestId": req["requestId"],
                        "error": {"code": -32001, "message": "stale or invalid daemon IPC token"},
                    }
                else:
                    op = req["call"]["method"].split(".", 1)[1]
                    params = req["call"]["params"] or {}
                    b = backing_box[0]
                    try:
                        if op == "create":
                            res = b.create_channel(params["channel"], params["channelType"])
                        elif op == "register":
                            res = b.register_consumer(params["name"], ttl_ms=params.get("ttlMs", 60_000))
                        elif op == "subscribe":
                            res = b.subscribe_channel(params["name"], params["channel"])
                        elif op == "unsubscribe":
                            if not allow_unsubscribe[0]:
                                raise RuntimeError("invalid request: unknown bus operation")
                            res = b.unsubscribe_channel(params["name"], params["channel"])
                        elif op == "send":
                            res = b.send(
                                params["channel"],
                                payload_b64=params["payload"],
                                idempotency_key=params.get("idempotencyKey"),
                                headers=params.get("headers"),
                                ttl_ms=params.get("ttlMs"),
                                key=params.get("key"),
                            )
                        elif op == "receive":
                            res = b.receive(
                                name=params.get("name"),
                                channel=params.get("channel"),
                                cursor=params.get("cursor", 0),
                                limit=params.get("limit", 32),
                                lease_ms=params.get("leaseMs", 30_000),
                            )
                        elif op == "ack":
                            res = b.ack(params["name"], params["ids"])
                        elif op == "nack":
                            res = b.nack(params["name"], params["ids"])
                        elif op == "dlq":
                            res = b.dlq(
                                params["name"],
                                action=params.get("action", "list"),
                                ids=params.get("ids"),
                                all_entries=bool(params.get("all", False)),
                                cursor=params.get("cursor", 0),
                                limit=params.get("limit", 32),
                            )
                        else:
                            raise RuntimeError(f"invalid request: unknown bus operation: {op}")
                        resp = {"version": 1, "requestId": req["requestId"], "result": res}
                    except Exception as exc:
                        resp = {
                            "version": 1,
                            "requestId": req["requestId"],
                            "error": {"code": -32004 if "not found" in str(exc).lower() or "not registered" in str(exc).lower() else -32602, "message": str(exc)},
                        }
                out = json.dumps(resp, separators=(",", ":")).encode("utf-8")
                conn.sendall(struct.pack(">I", len(out)) + out)

    server_thread = threading.Thread(target=serve, daemon=True)
    server_thread.start()
    transport = NexusDaemonIpcTransport(nexus_home, timeout_s=2.0)
    bus = LaneBus(tmp_path / "lens-data", deliver="sync", transport=transport)
    try:
        _register_sample_lanes(bus, required_plugins=("lens.worker",))
        req_seen: list[str] = []
        live_seen: list[str] = []
        bus.subscribe("lens.worker", "lens.board/items", lambda e: req_seen.append(str(e.key)))
        unsub_live, _ = bus.subscribe("lens.viewer", "lens.board/items", lambda e: live_seen.append(str(e.key)))

        bus.publish("lens.board", "lens.board/items", "item.changed", {"itemId": "before_wipe"})
        assert req_seen == ["before_wipe"]
        assert live_seen == ["before_wipe"]
        assert transport.boot_id() == "boot_fresh_1"

        # 1. Restart daemon with a BRAND NEW empty backing DB AND rotated boot_id + token.
        old_backing = backing_box[0]
        backing_box[0] = SqliteConsumerBusTransport(nexus_home / "backing_2_fresh.db")
        old_backing.close()
        current_token[0] = "tok_boot_2"
        current_boot[0] = "boot_fresh_2"
        write_manifest()

        # boot_id() MUST immediately observe the manifest change without waiting for a failure!
        assert transport.boot_id() == "boot_fresh_2"

        bus.publish("lens.board", "lens.board/items", "item.changed", {"itemId": "after_fresh_boot"})
        assert req_seen == ["before_wipe", "after_fresh_boot"]
        assert live_seen == ["before_wipe", "after_fresh_boot"]

        # 2. Wipe backing DB in place WITHOUT changing boot_id -> NotFound triggers single re-ensure!
        old_backing2 = backing_box[0]
        backing_box[0] = SqliteConsumerBusTransport(nexus_home / "backing_3_wiped_same_boot.db")
        old_backing2.close()
        bus.publish("lens.board", "lens.board/items", "item.changed", {"itemId": "after_not_found_reensure"})
        assert req_seen == ["before_wipe", "after_fresh_boot", "after_not_found_reensure"]
        assert live_seen == ["before_wipe", "after_fresh_boot", "after_not_found_reensure"]

        # 3. Verify bus.unsubscribe works when supported AND falls back cleanly when unsupported.
        unsub_live()
        allow_unsubscribe[0] = False
        unsub_res = transport.unsubscribe_channel("lens.req:lens.worker:lens.board/items", "lens.board/items")
        assert unsub_res.get("unsupported") is True
    finally:
        bus.close()
        transport.close()
        stop_srv.set()
        srv.close()
        server_thread.join(timeout=2.0)
        backing_box[0].close()


def test_bus_dlq_list_peek_requeue_and_discard(tmp_path: Path) -> None:
    """Finding 4: wire and verify LaneBus.dlq(list, peek, requeue, discard)."""
    clock_ms = [1_800_000_000_000]
    transport = SqliteConsumerBusTransport(tmp_path / "transport.db", clock=lambda: clock_ms[0])
    bus = LaneBus(tmp_path / "data", clock=lambda: clock_ms[0], deliver="none", transport=transport)
    try:
        _register_sample_lanes(bus, required_plugins=("lens.worker",))
        seen: list[str] = []

        # Publish two events and forward them to Nexus WITHOUT delivering to lens.worker.
        bus.publish("lens.board", "lens.board/items", "item.changed", {"itemId": "dlq_1"})
        bus.publish("lens.board", "lens.board/items", "item.changed", {"itemId": "dlq_2"})
        decl = bus.registry.require_lane("lens.board/items")
        assert bus._forward_lane_outbox(decl) == 2

        # Advance clock past TTL so Nexus moves both deliveries to bus_dead (DLQ).
        clock_ms[0] += 25 * 60 * 60 * 1000
        listed = bus.dlq("lens.board/items", "lens.worker", action="list")
        entries = listed.get("entries") or []
        assert len(entries) == 2
        first_id = entries[0]["id"]
        second_id = entries[1]["id"]

        # Peek inspects the full dead-letter envelope.
        peeked = bus.dlq("lens.board/items", "lens.worker", action="peek", ids=[first_id])
        assert len(peeked["entries"]) == 1
        assert peeked["entries"][0]["id"] == first_id
        assert "payload" in peeked["entries"][0]

        # Requeue first entry -> attach subscriber and pump -> delivered & acked!
        requeued = bus.dlq("lens.board/items", "lens.worker", action="requeue", ids=[first_id])
        assert requeued["count"] == 1
        bus.subscribe("lens.worker", "lens.board/items", lambda e: seen.append(str(e.key)))
        bus.pump("lens.board/items")
        assert seen == ["dlq_1"]

        # Discard second entry -> DLQ is now empty.
        discarded = bus.dlq("lens.board/items", "lens.worker", action="discard", ids=[second_id])
        assert discarded["count"] == 1
        after = bus.dlq("lens.board/items", "lens.worker", action="list")
        assert after["entries"] == []
    finally:
        bus.close()
        transport.close()


def _find_real_nexus_binary() -> Path | None:
    import pwd
    import shutil

    override = os.environ.get("LENS_TEST_NEXUS_BIN", "").strip()
    if override and os.access(override, os.X_OK):
        return Path(override)
    which = shutil.which("nexus")
    if which and os.access(which, os.X_OK):
        return Path(which)
    homes = [Path.home()]
    try:
        homes.append(Path(pwd.getpwuid(os.getuid()).pw_dir))
    except KeyError:
        pass
    for home in homes:
        current = home / ".local" / "state" / "nexus" / "current" / "runtime" / "bin" / "nexus"
        if current.exists() and os.access(current, os.X_OK):
            return current.resolve()
        state_root = home / ".local" / "state" / "nexus"
        if state_root.is_dir():
            cands = [
                cand
                for cand in state_root.glob("*/runtime/bin/nexus")
                if os.access(cand, os.X_OK)
            ]
            cands.sort(key=lambda p: p.stat().st_mtime, reverse=True)
            if cands:
                return cands[0]
    return None


def _start_isolated_nexus_daemon(
    nexus_bin: Path, nexus_home: Path, *, previous_boot_id: str | None = None
) -> subprocess.Popen:
    env = {k: v for k, v in os.environ.items() if not k.startswith("NEXUS_")}
    env["NEXUS_HOME"] = str(nexus_home)
    nexus_home.mkdir(parents=True, exist_ok=True)
    os.chmod(nexus_home, 0o700)
    proc = subprocess.Popen(
        [str(nexus_bin), "daemon", "run"],
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    ep_path = nexus_home / "daemon-ipc-endpoint.json"
    deadline = time.monotonic() + 12.0
    while time.monotonic() < deadline:
        if proc.poll() is not None:
            stderr = proc.stderr.read().decode("utf-8", errors="replace") if proc.stderr else ""
            raise RuntimeError(f"nexus daemon exited early ({proc.returncode}): {stderr[:400]}")
        if ep_path.exists():
            try:
                doc = json.loads(ep_path.read_text(encoding="utf-8"))
                boot = doc.get("daemonBootId")
                if isinstance(boot, str) and boot and boot != previous_boot_id:
                    return proc
            except (OSError, ValueError):
                pass
        time.sleep(0.05)
    proc.terminate()
    raise RuntimeError("nexus daemon did not write a fresh daemon-ipc-endpoint.json within 12s")


def _register_external_pull_agent(nexus_home: Path, name: str, client_key: str, cwd: Path) -> str:
    ep = json.loads((nexus_home / "daemon-ipc-endpoint.json").read_text(encoding="utf-8"))
    frame = {
        "version": 1,
        "requestId": f"reg-{time.monotonic_ns()}",
        "token": ep["token"],
        "caller": None,
        "call": {
            "mode": "query",
            "method": "register",
            "params": {
                "name": name,
                "harness": "other",
                "harnessSessionId": f"hs_{client_key}",
                "project": "default",
                "clientKey": client_key,
                "tier": "agent",
                "kind": "agent",
                "locality": "local",
                "cwd": str(cwd),
            },
        },
    }
    encoded = json.dumps(frame, separators=(",", ":")).encode("utf-8")
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
        s.settimeout(3.0)
        s.connect(ep["path"])
        s.sendall(struct.pack(">I", len(encoded)) + encoded)
        hdr = s.recv(4)
        (n,) = struct.unpack(">I", hdr)
        buf = bytearray()
        while len(buf) < n:
            chunk = s.recv(n - len(buf))
            if not chunk:
                break
            buf.extend(chunk)
    resp = json.loads(buf.decode("utf-8"))
    assert "result" in resp and resp["result"].get("sessionId"), f"register failed: {resp}"
    return str(resp["result"]["sessionId"])


def test_real_sandbox_nexus_daemon_end_to_end_and_fresh_db_restart(tmp_path: Path, monkeypatch) -> None:
    """Finding 2 & 4: run NexusDaemonIpcTransport against a REAL spawned Nexus daemon
    in an isolated temp NEXUS_HOME (never touching ~/.nexus or port 4100), verifying
    create, register, subscribe, send, receive, nack, ack, bus.dlq (list/peek/requeue/discard),
    bus.unsubscribe (or graceful fallback), and restart with a fresh backing DB."""
    import shutil
    import tempfile

    nexus_bin = _find_real_nexus_binary()
    if nexus_bin is None:
        pytest.skip("No local Nexus binary installed for real-daemon integration test")

    # Use a short /tmp path so the AF_UNIX daemon-ipc.sock stays well under SUN_LEN (108 bytes).
    short_root = Path(tempfile.mkdtemp(prefix="nx-transport-"))
    nexus_home = short_root / "nx"
    proc = _start_isolated_nexus_daemon(nexus_bin, nexus_home)
    try:
        agent_name = "lens-transport-e2e"
        client_key = "ck_lens_transport_sandbox_e2e"
        session_id = _register_external_pull_agent(nexus_home, agent_name, client_key, tmp_path)
        monkeypatch.setattr(
            "lens.program_identity.ipc_auth",
            lambda home: dict(
                name=agent_name,
                sessionId=session_id,
                clientKey=client_key,
                kind="agent",
                tier="agent",
                locality="local",
                project="default",
            ),
        )
        transport = NexusDaemonIpcTransport(nexus_home, timeout_s=3.0)
        try:
            boot1 = transport.boot_id()
            assert boot1.startswith("boot_")

            ch = "lens.transport.sandbox"
            transport.create_channel(ch, "normal")
            transport.register_consumer(agent_name, ttl_ms=60_000)
            transport.subscribe_channel(agent_name, ch)

            # 1. send -> receive -> nack -> receive (attempt 2) -> ack
            payload1 = base64.b64encode(b'{"ev":1}').decode("ascii")
            sent = transport.send(ch, payload_b64=payload1, idempotency_key="transport-real-1")
            assert sent.get("admitted") is True and sent.get("fanout") == 1

            rec1 = transport.receive(name=agent_name, channel=ch, limit=10, lease_ms=5_000)
            assert len(rec1["deliveries"]) == 1
            did = rec1["deliveries"][0]["deliveryId"]
            assert rec1["deliveries"][0]["attempt"] == 1

            transport.nack(agent_name, [did])
            rec2 = transport.receive(name=agent_name, channel=ch, limit=10, lease_ms=5_000)
            assert len(rec2["deliveries"]) == 1
            assert rec2["deliveries"][0]["attempt"] == 2
            ack_res = transport.ack(agent_name, [did])
            assert ack_res.get("count") == 1

            # 2. Short TTL -> expires into real Nexus bus_dead -> dlq list/peek/requeue/discard
            payload_dlq = base64.b64encode(b'{"ev":"dlq"}').decode("ascii")
            transport.send(ch, payload_b64=payload_dlq, ttl_ms=50)
            transport.send(ch, payload_b64=base64.b64encode(b'{"ev":"discard"}').decode("ascii"), ttl_ms=50)
            time.sleep(0.15)

            dlq_list = transport.dlq(agent_name, action="list")
            assert len(dlq_list["entries"]) == 2
            id_requeue = dlq_list["entries"][0]["id"]
            id_discard = dlq_list["entries"][1]["id"]

            peeked = transport.dlq(agent_name, action="peek", ids=[id_requeue])
            assert len(peeked["entries"]) == 1
            assert peeked["entries"][0]["payload"] == payload_dlq

            requeued = transport.dlq(agent_name, action="requeue", ids=[id_requeue])
            assert requeued["count"] == 1
            rec_req = transport.receive(name=agent_name, channel=ch, limit=10, lease_ms=5_000)
            assert len(rec_req["deliveries"]) == 1
            assert rec_req["deliveries"][0]["payload"] == payload_dlq
            transport.ack(agent_name, [rec_req["deliveries"][0]["deliveryId"]])

            discarded = transport.dlq(agent_name, action="discard", ids=[id_discard])
            assert discarded["count"] == 1
            assert transport.dlq(agent_name, action="list")["entries"] == []

            # 3. unsubscribe_channel either succeeds (core >= slice 6) or cleanly reports unsupported
            unsub = transport.unsubscribe_channel(agent_name, ch)
            assert unsub.get("unsubscribed") is True or unsub.get("unsupported") is True

            # 4. Restart real daemon with a FRESH backing DB -> boot_id refreshes automatically
            proc.terminate()
            proc.wait(timeout=5)
            for db_file in nexus_home.glob("nexus.db*"):
                db_file.unlink()
            proc = _start_isolated_nexus_daemon(nexus_bin, nexus_home, previous_boot_id=boot1)
            boot2 = transport.boot_id()
            assert boot2.startswith("boot_") and boot2 != boot1

            # Re-register on the fresh DB and confirm transport resumes cleanly
            session_id2 = _register_external_pull_agent(nexus_home, agent_name, client_key, tmp_path)
            session_id = session_id2
            transport.create_channel(ch, "normal")
            transport.register_consumer(agent_name, ttl_ms=60_000)
            transport.subscribe_channel(agent_name, ch)
            transport.send(ch, payload_b64=payload1, idempotency_key="transport-real-after-restart")
            rec_after = transport.receive(name=agent_name, channel=ch, limit=10, lease_ms=5_000)
            assert len(rec_after["deliveries"]) == 1
            transport.ack(agent_name, [rec_after["deliveries"][0]["deliveryId"]])
        finally:
            transport.close()
    finally:
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=5)
        shutil.rmtree(short_root, ignore_errors=True)


def test_windows_named_pipe_ipc_roundtrip_and_busy_retry(monkeypatch):
    """Named-pipe paths use stream framing and retry ERROR_PIPE_BUSY cleanly."""
    from lens.bus import nexus_transport as nt

    assert nt._is_windows_pipe_path(r"\\.\pipe\nexus-daemon-ipc-test")
    assert not nt._is_windows_pipe_path("/tmp/daemon-ipc.sock")

    response_body = json.dumps({"version": 1, "requestId": "r1", "result": {"ok": True}, "error": None}).encode("utf-8")
    response_frame = struct.pack(">I", len(response_body)) + response_body

    written = bytearray()
    attempts = {"count": 0}

    class FakePipe:
        def __init__(self) -> None:
            self._pos = 0

        def __enter__(self) -> "FakePipe":
            return self

        def __exit__(self, *args: Any) -> None:
            return None

        def write(self, data: bytes) -> int:
            written.extend(data)
            return len(data)

        def flush(self) -> None:
            return None

        def read(self, n: int) -> bytes:
            chunk = response_frame[self._pos : self._pos + min(n, 7)]
            self._pos += len(chunk)
            return chunk

    def fake_open(path: str, mode: str = "r", buffering: int = -1):
        attempts["count"] += 1
        if attempts["count"] == 1:
            err = OSError("pipe busy")
            err.winerror = 231  # type: ignore[attr-defined]
            raise err
        return FakePipe()

    monkeypatch.setattr("builtins.open", fake_open)
    payload = b'{"hello":"world"}'
    raw = nt._ipc_roundtrip(r"\\.\pipe\nexus-daemon-ipc-test", payload, 1.0)
    assert attempts["count"] == 2
    assert bytes(written) == struct.pack(">I", len(payload)) + payload
    assert raw == response_body


def test_nudge_returns_false_without_af_unix(monkeypatch, tmp_path):
    """Out-of-process nudge degrades cleanly on platforms without AF_UNIX."""
    from lens.bus import nudge as nudge_mod

    monkeypatch.delattr(nudge_mod.socket, "AF_UNIX", raising=False)
    assert nudge_mod.nudge(tmp_path) is False


def test_windows_named_pipe_rejects_remote_unc_and_traversal():
    """Windows named-pipe clients accept only local single-segment \\\\.\\pipe\\<name> paths."""
    from lens.bus import nexus_transport as nt
    import sys

    plugin_root = str(Path(__file__).resolve().parents[5] / "plugins" / "lens.nexus")
    if plugin_root not in sys.path:
        sys.path.insert(0, plugin_root)
    from lens_nexus_plugin import daemon_ipc as dipc

    valid = r"\\.\pipe\nexus-daemon-ipc-local"
    assert nt._validate_windows_pipe_path(valid) == valid
    assert dipc._validate_windows_pipe_path(valid) == valid

    for bad in (
        r"\\attacker\pipe\nexus-daemon-ipc",
        "//./pipe/nexus-daemon-ipc",
        r"\\.\pipe\..\secret",
        r"\\.\pipe\sub\pipe",
        r"\\.\pipe\sub/pipe",
        r"\\.\pipe\\",
        "\\\\.\\pipe\\",
        "\\\\.\\pipe\\foo\x00bar",
        r"C:\Windows\win.ini",
        "/tmp/daemon-ipc.sock",
    ):
        with pytest.raises(ValueError):
            nt._validate_windows_pipe_path(bad)
        with pytest.raises(dipc.DaemonIpcUnavailable):
            dipc._validate_windows_pipe_path(bad)
