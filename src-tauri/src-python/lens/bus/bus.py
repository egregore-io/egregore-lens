"""The Lens event bus (T-1170): a transient delivery queue with lanes.

* An ``event`` lane's event is written into its store's queue in the same
  transaction as the data change, delivered to every subscriber, and deleted as
  soon as every ``required`` subscriber has acknowledged it. Nothing is kept.
* A ``now`` lane keeps only the latest value per key, in memory.
* ``live`` subscribers (windows, views) never hold the queue; after a break
  they catch up from the owning plugin's tables. ``required`` subscribers hold
  events up to 24 h, then are marked expired and resync from the tables.
* The undelivered total is capped at 64 MB; 16 MB or a required subscriber
  5 min behind raises an alarm. Writes never wait on delivery.
* Every event is one log line through Lens's existing logger (ids and state,
  never the payload). The log is never read back as data.
"""

from __future__ import annotations

import json
import logging
import os
import socket
import sqlite3
import threading
import time
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

from lens.bus import queue as q
from lens.bus.declarations import HOST_WRITTEN, LaneDecl, LaneUse
from lens.bus.envelope import Envelope, Hlc, new_event_id, utc_now_iso, uuid7_hex
from lens.bus.registry import CORE_PLUGIN_ID, BusRefused, LaneRegistry
from lens.plugin.interop_schema import validate_value

logger = logging.getLogger("lens.bus")

MiB = 1024 * 1024
CAP_BYTES = 64 * MiB
ALARM_BYTES = 16 * MiB
ALARM_LAG_MS = 5 * 60 * 1000
REQUIRED_WAIT_MS = 24 * 60 * 60 * 1000
TOMBSTONE_KEEP_MS = 30 * 24 * 60 * 60 * 1000
LIVE_BUFFER_BYTES = 4 * MiB
MAINTENANCE_INTERVAL_S = 30.0
LIMIT_ENFORCE_INTERVAL_S = 5.0

EventHandler = Callable[[Envelope], None]
GapHandler = Callable[[str], None]


def _now_ms() -> int:
    return int(time.time() * 1000)


def device_id(data_root: Path) -> str:
    path = data_root / "bus" / "device-id"
    try:
        value = path.read_text().strip()
        if value:
            return value
    except OSError:
        pass
    path.parent.mkdir(parents=True, exist_ok=True)
    value = "dev_" + uuid7_hex()[-12:]
    tmp = path.with_suffix(".tmp")
    tmp.write_text(value)
    os.replace(tmp, path)
    return value


@dataclass
class _LiveSub:
    owner: str
    lane: str
    handler: EventHandler
    on_gap: GapHandler | None
    cursor: int
    alive: bool = True


@dataclass
class _RequiredSub:
    plugin_id: str
    lane: str
    handler: EventHandler
    on_gap: GapHandler | None


@dataclass
class _NowLane:
    epoch: str
    seq: int = 0
    values: dict[str, dict[str, Any]] = field(default_factory=dict)


class LaneBus:
    def __init__(self, data_root: Path, *, registry: LaneRegistry | None = None, clock: Callable[[], int] = _now_ms,
                 deliver: str = "sync") -> None:
        """``deliver``: ``"thread"`` in the app (after :meth:`start`), off the
        write path; ``"none"`` in other processes (CLI, MCP): keep events and
        nudge the app; ``"sync"`` right after commit (tests, embedded use)."""
        if deliver not in ("sync", "thread", "none"):
            raise ValueError(f"deliver must be sync, thread or none, not {deliver!r}")
        self._delivery = deliver
        self._pending: set[str | None] = set()
        self._wake = threading.Event()
        self.data_root = Path(data_root)
        self.registry = registry or LaneRegistry()
        self._clock = clock
        self.device = device_id(self.data_root)
        self.hlc = Hlc(self.device)
        self._lock = threading.RLock()
        # Lane -> store binding has its own lock: a writer that holds its SQLite
        # write lock reaches the store map (publish with conn) but must never
        # wait on self._lock, which a delivery pass holds across store writes.
        self._stores_lock = threading.RLock()
        self._stores: dict[Path, q.Store] = {}
        self._lane_store: dict[str, Path] = {}
        self._live: dict[str, list[_LiveSub]] = {}
        self._required: dict[tuple[str, str], _RequiredSub] = {}
        self._now: dict[str, _NowLane] = {}
        self._alarm_reason: str | None = None
        self._refusals: dict[str, int] = {}
        self._last_limits_at: float = 0.0
        self._stop = threading.Event()
        self._threads: list[threading.Thread] = []
        from lens.bus.core_lanes import core_lane_declarations

        self.registry.register(CORE_PLUGIN_ID, core_lane_declarations(), [])

    # ------------------------------------------------------------------ stores
    def default_store_path(self, plugin_id: str) -> Path:
        return self.data_root / "bus" / "stores" / f"{plugin_id}.sqlite3"

    def bind_store(self, lane: str, path: Path) -> None:
        """Bind an event lane to the SQLite file that holds its data (so the
        event commits with the data). One lane, one file."""
        path = Path(path).resolve()
        with self._stores_lock:
            bound = self._lane_store.get(lane)
            if bound is not None and bound != path:
                raise BusRefused("store_rebind", f"{lane} is already bound to {bound}")
            self._lane_store[lane] = path
        # Open it now: the bus tables must exist before the owner's own
        # connection writes data and events in one transaction.
        self._store_for(self.registry.require_lane(lane))

    def bound_store(self, lane: str) -> Path | None:
        """The file a lane is bound to, if any (no lock: a dict read)."""
        return self._lane_store.get(lane)

    def _store_for(self, decl: LaneDecl) -> q.Store:
        with self._stores_lock:
            path = self._lane_store.get(decl.full_name)
            if path is None:
                path = self.default_store_path(decl.plugin_id).resolve()
                self._lane_store[decl.full_name] = path
            store = self._stores.get(path)
            if store is None:
                store = q.Store(path)
                self._stores[path] = store
            return store

    # ----------------------------------------------------------------- refuse
    def _refuse(self, actor: str, lane: str, event_type: str | None, err: BusRefused) -> BusRefused:
        with self._lock:
            self._refusals[err.reason] = self._refusals.get(err.reason, 0) + 1
        logger.warning("bus refused lane=%s type=%s by=%s reason=%s detail=%s", lane, event_type or "-", actor, err.reason, err.detail)
        if lane != f"{CORE_PLUGIN_ID}/bus":
            self._set_core_bus("bus.refusals", "refusals", {"counts": dict(self._refusals), "last": {"lane": lane, "type": event_type, "by": actor, "reason": err.reason}})
        return err

    # ---------------------------------------------------------------- publish
    def publish(
        self,
        publisher: str,
        lane: str,
        event_type: str,
        payload: Any,
        *,
        key: str | None = None,
        cause: str | None = None,
        corr: str | None = None,
        actor: dict[str, str] | None = None,
        src: dict[str, Any] | None = None,
        conn: Any = None,
        via_user: bool = False,
        host_write: bool = False,
        tombstone: bool = False,
    ) -> Envelope:
        """Queue one declared change on an event lane.

        Without ``conn`` the bus opens its own write transaction and delivers
        right after commit. With ``conn`` (the plugin's own data transaction,
        on the lane's bound store) the event commits with the caller's data;
        the caller calls :meth:`committed` after COMMIT."""
        try:
            decl = self.registry.check_publish(publisher, lane, event_type, via_user=via_user, host_write=host_write)
            if decl.kind != "event":
                raise BusRefused("wrong_kind", f"{lane} is a now lane; use set_now")
            self._check_payload(decl, event_type, payload)
        except BusRefused as err:
            raise self._refuse(publisher, lane, event_type, err) from None
        if key is None and decl.key and isinstance(payload, dict) and payload.get(decl.key) is not None:
            key = str(payload[decl.key])
        store = self._store_for(decl)
        origin_actor = actor or {"kind": "plugin", "id": publisher}
        if conn is None:
            with self._lock:
                with store.write() as c:
                    env = self._append(c, decl, publisher, event_type, payload, key, cause, corr, origin_actor, src)
                    if tombstone:
                        self._tombstone(c, env)
            self._log(env, "queued")
            self._after_write(lane)
            return env
        self._check_conn(store, conn, lane)
        env = self._append(conn, decl, publisher, event_type, payload, key, cause, corr, origin_actor, src)
        if tombstone:
            self._tombstone(conn, env)
        self._log(env, "queued")
        return env

    def _tombstone(self, conn: Any, env: Envelope) -> None:
        if not env.key:
            raise self._refuse(env.origin.get("plugin", "-"), env.lane, env.type,
                               BusRefused("tombstone_without_key", "a deletion needs the record's key"))
        q.record_tombstone(conn, env.lane, env.key, env.seq, self._clock())

    def tombstones_since(self, lane: str, after_seq: int) -> dict[str, Any]:
        """Deletions after ``after_seq`` for resume from the tables (plan §7).
        ``fullReload`` is True when the cursor predates the 30-day horizon."""
        decl = self.registry.require_lane(lane)
        with self._lock:
            store = self._store_for(decl)
            floor = q.tombstone_floor(store.conn, lane)
            items = q.tombstones_after(store.conn, lane, after_seq)
        return {"fullReload": after_seq < floor, "floorSeq": floor,
                "items": [{"key": k, "lastSeq": seq, "deletedAt": at} for (k, seq, at) in items]}

    def committed(self, lane: str | None = None) -> None:
        """Deliver after the caller's own transaction committed."""
        self._after_write(lane)

    def set_delivery(self, deliver: str) -> None:
        if deliver not in ("sync", "thread", "none"):
            raise ValueError(f"deliver must be sync, thread or none, not {deliver!r}")
        self._delivery = deliver

    def _after_write(self, lane: str | None) -> None:
        """Writes never wait on delivery (plan §6.2)."""
        if self._delivery == "sync":
            self.pump(lane)
        elif self._delivery == "thread":
            with self._lock:
                self._pending.add(lane)
            self._wake.set()
        else:
            nudge(self.data_root)    # another process (the app) delivers

    def _check_conn(self, store: q.Store, conn: Any, lane: str) -> None:
        rows = conn.execute("PRAGMA database_list").fetchall()
        main = next((r[2] for r in rows if r[1] == "main"), "")
        if not main or Path(main).resolve() != store.path:
            raise self._refuse("-", lane, None, BusRefused("wrong_store", f"{lane} is bound to {store.path}, not {main or 'memory'}"))

    def _check_payload(self, decl: LaneDecl, event_type: str, payload: Any) -> None:
        schema = decl.types[event_type]
        try:
            size = len(json.dumps(payload, separators=(",", ":"), ensure_ascii=False).encode("utf-8"))
        except (TypeError, ValueError) as err:
            raise BusRefused("payload_invalid", f"payload is not plain JSON ({err})") from err
        if size > decl.max_payload:
            raise BusRefused("payload_too_large", f"{size} bytes > {decl.max_payload} on {decl.full_name}; store a blob and carry a reference")
        if schema != HOST_WRITTEN:
            try:
                validate_value(schema, payload)
            except (ValueError, TypeError) as err:
                raise BusRefused("payload_invalid", f"{event_type} payload does not match its schema ({err})") from err

    def _append(self, conn: Any, decl: LaneDecl, publisher: str, event_type: str, payload: Any,
                key: str | None, cause: str | None, corr: str | None, actor: dict[str, str],
                src: dict[str, Any] | None) -> Envelope:
        _epoch, seq = q.next_seq(conn, decl.full_name)
        env = Envelope(
            id=new_event_id(), lane=decl.full_name, type=event_type, seq=seq,
            origin={"device": self.device, "seq": seq, "plugin": publisher, "actor": actor},
            hlc=self.hlc.now(), at=utc_now_iso(), payload=payload,
            cause=cause, corr=corr, key=key, src=src,
        )
        q.insert(conn, env, self._clock())
        return env

    # -------------------------------------------------------------- now lanes
    def set_now(self, publisher: str, lane: str, event_type: str, key: str, value: Any, *,
                actor: dict[str, str] | None = None, cause: str | None = None, corr: str | None = None) -> Envelope:
        try:
            decl = self.registry.check_publish(publisher, lane, event_type)
            if decl.kind != "now":
                raise BusRefused("wrong_kind", f"{lane} is an event lane; use publish")
            self._check_payload(decl, event_type, value)
        except BusRefused as err:
            raise self._refuse(publisher, lane, event_type, err) from None
        return self._set_now_unchecked(decl, publisher, event_type, key, value, actor, cause, corr)

    def _set_now_unchecked(self, decl: LaneDecl, publisher: str, event_type: str, key: str, value: Any,
                           actor: dict[str, str] | None = None, cause: str | None = None, corr: str | None = None) -> Envelope:
        with self._lock:
            lane = self._now.setdefault(decl.full_name, _NowLane(epoch="ep_" + uuid7_hex()))
            lane.seq += 1
            env = Envelope(
                id=new_event_id(), lane=decl.full_name, type=event_type, seq=lane.seq,
                origin={"device": self.device, "seq": lane.seq, "plugin": publisher, "actor": actor or {"kind": "plugin", "id": publisher}},
                hlc=self.hlc.now(), at=utc_now_iso(), payload=value, cause=cause, corr=corr, key=key,
            )
            lane.values[key] = env.to_wire()
            subs = list(self._live.get(decl.full_name, []))
        if decl.full_name != f"{CORE_PLUGIN_ID}/bus":
            self._log(env, "now")
        for sub in subs:
            self._deliver_live(sub, [env])
        return env

    def now_snapshot(self, lane: str) -> dict[str, Any]:
        with self._lock:
            state = self._now.get(lane)
            if state is None:
                return {"epoch": None, "seq": 0, "items": []}
            return {"epoch": state.epoch, "seq": state.seq, "items": list(state.values.values())}

    def _set_core_bus(self, event_type: str, key: str, value: Any) -> None:
        decl = self.registry.lane(f"{CORE_PLUGIN_ID}/bus")
        if decl is not None:
            self._set_now_unchecked(decl, CORE_PLUGIN_ID, event_type, key, value, {"kind": "system", "id": "lens.bus"})

    # ------------------------------------------------------------- subscribe
    def subscribe(self, plugin_id: str, lane: str, handler: EventHandler, *, on_gap: GapHandler | None = None,
                  after_seq: int | None = None, epoch: str | None = None,
                  live_only: bool = False) -> tuple[Callable[[], None], dict[str, Any]]:
        """Attach a plugin's handler. Delivery mode comes from its ``laneUses``.

        Returns ``(unsubscribe, ack)``. ``ack['resync']`` is True when the
        caller's cursor cannot be continued from the bus (events already
        delivered and deleted): it reloads from the owner's tables."""
        try:
            use: LaneUse | None = self.registry.check_subscribe(plugin_id, lane)
        except BusRefused as err:
            raise self._refuse(plugin_id, lane, None, err) from None
        decl = self.registry.require_lane(lane)
        # Windows and views (live_only) never hold events, whatever the plugin's
        # backend declared (plan §6.3).
        delivery = "live" if live_only or use is None else use.delivery
        if decl.kind == "now":
            return self._subscribe_live(plugin_id, decl, handler, on_gap, after_seq, epoch)
        if delivery == "required":
            return self._subscribe_required(plugin_id, decl, handler, on_gap)
        return self._subscribe_live(plugin_id, decl, handler, on_gap, after_seq, epoch)

    def _subscribe_live(self, owner: str, decl: LaneDecl, handler: EventHandler, on_gap: GapHandler | None,
                        after_seq: int | None, epoch: str | None) -> tuple[Callable[[], None], dict[str, Any]]:
        # Read the head and register in one critical section: a publish cannot
        # land between them and be delivered-and-deleted unseen.
        with self._lock:
            if decl.kind == "now":
                snap = self.now_snapshot(decl.full_name)
                head_epoch, head_seq = snap["epoch"], snap["seq"]
            else:
                head_epoch, head_seq = self._store_for(decl).head(decl.full_name)
            sub = _LiveSub(owner=owner, lane=decl.full_name, handler=handler, on_gap=on_gap, cursor=head_seq)
            self._live.setdefault(decl.full_name, []).append(sub)
        resync = after_seq is not None and (after_seq != head_seq or (epoch is not None and epoch != head_epoch))

        def _unsubscribe() -> None:
            sub.alive = False
            with self._lock:
                subs = self._live.get(decl.full_name, [])
                if sub in subs:
                    subs.remove(sub)

        ack: dict[str, Any] = {"lane": decl.full_name, "kind": decl.kind, "epoch": head_epoch, "headSeq": head_seq, "resync": resync, "delivery": "live"}
        if decl.kind == "now":
            ack["snapshot"] = snap["items"]
        return _unsubscribe, ack

    def _subscribe_required(self, plugin_id: str, decl: LaneDecl, handler: EventHandler,
                            on_gap: GapHandler | None) -> tuple[Callable[[], None], dict[str, Any]]:
        store = self._store_for(decl)
        lane = decl.full_name
        resync = False
        with self._lock:
            self._ensure_ack_row(store, lane, plugin_id)
            acked, state = store.ack_row(lane, plugin_id) or (0, "active")
            if state == "expired":
                _epoch, head_seq = store.head(lane)
                store.set_ack(lane, plugin_id, head_seq, "active", None)
                resync = True
            sub = _RequiredSub(plugin_id=plugin_id, lane=lane, handler=handler, on_gap=on_gap)
            self._required[(lane, plugin_id)] = sub
            head_epoch, head_seq = store.head(lane)
        if resync:
            logger.warning("bus subscriber %s on %s was expired; it resyncs from the tables", plugin_id, lane)
            if on_gap is not None:
                on_gap("expired")

        def _unsubscribe() -> None:
            with self._lock:
                if self._required.get((lane, plugin_id)) is sub:
                    del self._required[(lane, plugin_id)]

        self.pump(lane)
        return _unsubscribe, {"lane": lane, "kind": "event", "epoch": head_epoch, "headSeq": head_seq, "resync": resync, "delivery": "required"}

    def _ensure_ack_row(self, store: q.Store, lane: str, plugin_id: str) -> None:
        if store.ack_row(lane, plugin_id) is None:
            oldest = store.min_seq(lane)
            _epoch, head_seq = store.head(lane)
            # Hold whatever is still queued (e.g. written while Lens was closed).
            store.set_ack(lane, plugin_id, (oldest - 1) if oldest is not None else head_seq)

    # ------------------------------------------------------------------ pump
    def pump(self, lane: str | None = None) -> None:
        """Deliver queued events, record acks, delete what every required
        subscriber has, then enforce the wait limit, the cap and the alarm."""
        lanes = [lane] if lane else [d.full_name for d in self.registry.lanes() if d.kind == "event"]
        pending_deletes: list[tuple[q.Store, str, int]] = []
        run_limits = False
        with self._lock:
            for name in lanes:
                decl = self.registry.lane(name)
                if decl is None or decl.kind != "event":
                    continue
                delete_target = self._pump_lane(decl)
                if delete_target is not None:
                    pending_deletes.append(delete_target)
            now_mono = time.monotonic()
            # In thread delivery mode, throttle cross-lane limit enforcement on
            # single-lane wakes so bursts never hammer SQLite on every event (T-1519).
            if (
                lane is None
                or self._delivery != "thread"
                or (now_mono - self._last_limits_at) >= LIMIT_ENFORCE_INTERVAL_S
            ):
                self._last_limits_at = now_mono
                run_limits = True
        for store, del_lane, through in pending_deletes:
            self._safe_maint_delete(store, del_lane, through)
        if run_limits:
            self._enforce_limits_unlocked()

    def _safe_maint_delete(self, store: q.Store, lane: str, through: int) -> None:
        try:
            store.delete_through(lane, through, use_maint=True)
        except sqlite3.OperationalError as err:
            if "locked" in str(err).lower() or "busy" in str(err).lower():
                logger.warning("bus maintenance delete deferred for %s (sqlite busy): %s", lane, err)
                return
            raise

    def pump_all(self) -> None:
        self.pump(None)

    def _pump_lane(self, decl: LaneDecl) -> tuple[q.Store, str, int] | None:
        store = self._store_for(decl)
        lane = decl.full_name
        required = self.registry.required_subscribers(lane)
        self._release_undeclared(store, lane, required)
        for plugin_id in required:
            self._ensure_ack_row(store, lane, plugin_id)
        active = [row[0] for row in (store.ack_row(lane, p) for p in required) if row is not None and row[1] == "active"]
        floor = min(active) if active else None
        live = [s for s in self._live.get(lane, []) if s.alive]
        start = min([s.cursor for s in live] + ([floor] if floor is not None else []), default=None)
        if start is None:
            min_seq = store.min_seq(lane)
            start = (min_seq - 1) if min_seq is not None else 0
        delivered_through = start
        while True:
            rows = store.rows_after(lane, delivered_through)
            if not rows:
                break
            envs = [(Envelope.from_wire(json.loads(body)), size) for (_seq, body, size, _ms) in rows]
            for sub in live:
                fresh = [(e, s) for (e, s) in envs if e.seq > sub.cursor]
                if fresh:
                    self._deliver_live_sized(sub, fresh)
            for plugin_id in required:
                self._deliver_required(store, lane, plugin_id, envs)
            delivered_through = envs[-1][0].seq
        # Delete: through the lowest active required ack, or everything read when nobody requires.
        # Expired subscribers no longer hold anything; they resync from the tables.
        acks = [row[0] for row in (store.ack_row(lane, p) for p in required) if row is not None and row[1] == "active"]
        through = min(acks) if acks else delivered_through
        if through > 0:
            return (store, lane, through)
        return None

    def _release_undeclared(self, store: q.Store, lane: str, required: list[str]) -> None:
        """A disabled/uninstalled plugin holds nothing; mark it expired so a
        re-enabled plugin learns (resync) that it missed events."""
        for subscriber, state in store.conn.execute(
            "SELECT subscriber, state FROM lens_bus_sub_acks WHERE lane = ?", (lane,)
        ).fetchall():
            if subscriber not in required and state == "active":
                _epoch, head_seq = store.head(lane)
                store.set_ack(lane, subscriber, head_seq, "expired", self._clock())
                self._required.pop((lane, subscriber), None)

    def _deliver_required(self, store: q.Store, lane: str, plugin_id: str, envs: list[tuple[Envelope, int]]) -> None:
        acked, state = store.ack_row(lane, plugin_id) or (0, "active")
        if state != "active":
            return
        sub = self._required.get((lane, plugin_id))
        if sub is None:
            return  # declared but not running: its events wait (up to the wait limit)
        for env, _size in envs:
            if env.seq <= acked:
                continue
            try:
                sub.handler(env)
            except Exception:
                logger.exception("bus required subscriber %s failed on %s seq=%s; will retry", plugin_id, lane, env.seq)
                return
            acked = env.seq
            store.set_ack(lane, plugin_id, acked)
            self._log(env, f"acked by={plugin_id}")

    def _deliver_live(self, sub: _LiveSub, envs: list[Envelope]) -> None:
        self._deliver_live_sized(sub, [(e, 0) for e in envs])

    def _deliver_live_sized(self, sub: _LiveSub, envs: list[tuple[Envelope, int]]) -> None:
        if not sub.alive:
            return
        batch = sum(size for _e, size in envs)
        if batch > LIVE_BUFFER_BYTES:
            self._evict(sub, envs[-1][0].seq, f"{batch} bytes pending > live buffer")
            return
        for env, _size in envs:
            if env.seq <= sub.cursor:
                continue
            try:
                sub.handler(env)
            except Exception:
                logger.exception("bus live subscriber %s failed on %s", sub.owner, sub.lane)
                self._evict(sub, env.seq, "handler failed")
                return
            sub.cursor = env.seq

    def _evict(self, sub: _LiveSub, through: int, why: str) -> None:
        sub.cursor = through
        logger.warning("bus evicted live subscriber %s on %s (%s); it catches up from the tables", sub.owner, sub.lane, why)
        if sub.on_gap is not None:
            try:
                sub.on_gap("evicted")
            except Exception:
                logger.exception("bus on_gap failed for %s", sub.owner)

    # -------------------------------------------------------- limits / alarm
    def _enforce_limits_unlocked(self) -> None:
        """Run tombstone pruning on the maintenance connection outside self._lock,
        then check limits/expiries and run batched queue deletes outside self._lock."""
        now = self._clock()
        with self._stores_lock:
            stores = list(self._stores.values())
        for store in stores:
            try:
                store.prune_tombstones_maint(now - TOMBSTONE_KEEP_MS)
            except sqlite3.OperationalError as err:
                if "locked" in str(err).lower() or "busy" in str(err).lower():
                    logger.warning("bus tombstone prune deferred (sqlite busy): %s", err)
                else:
                    raise
        with self._lock:
            self._enforce_limits(prune=False)

    def _enforce_limits(self, *, prune: bool = True) -> None:
        now = self._clock()
        if prune:
            for store in list(self._stores.values()):
                store.prune_tombstones_maint(now - TOMBSTONE_KEEP_MS)
        held: list[tuple[int, str, str, q.Store]] = []    # (bytes held, lane, plugin, store)
        lag_reason = None
        for decl in self.registry.lanes():
            if decl.kind != "event":
                continue
            store = self._stores.get(self._lane_store.get(decl.full_name, Path()))
            if store is None:
                continue
            for plugin_id in self.registry.required_subscribers(decl.full_name):
                row = store.ack_row(decl.full_name, plugin_id)
                if row is None or row[1] != "active":
                    continue
                pending = store.rows_after(decl.full_name, row[0], limit=1)
                if not pending:
                    continue
                age = now - pending[0][3]
                if age > REQUIRED_WAIT_MS:
                    self._expire(store, decl.full_name, plugin_id, "waited longer than 24 h")
                    continue
                if age > ALARM_LAG_MS and (decl.full_name, plugin_id) in self._required:
                    lag_reason = f"{plugin_id} is {age // 1000}s behind on {decl.full_name}"
                bytes_held = int(store.conn.execute(
                    "SELECT COALESCE(SUM(bytes),0) FROM lens_bus_queue WHERE lane = ? AND seq > ?",
                    (decl.full_name, row[0])).fetchone()[0])
                held.append((bytes_held, decl.full_name, plugin_id, store))
            self._pump_delete_only(store, decl.full_name)
        total = sum(s.total_bytes() for s in self._stores.values())
        for bytes_held, lane, plugin_id, store in sorted(held, reverse=True):
            if total <= CAP_BYTES:
                break
            self._expire(store, lane, plugin_id, f"queue over the {CAP_BYTES // MiB} MB cap")
            self._pump_delete_only(store, lane)
            total = sum(s.total_bytes() for s in self._stores.values())
        reason = None
        if total > ALARM_BYTES:
            reason = f"{total // MiB} MB undelivered (alarm at {ALARM_BYTES // MiB} MB)"
        elif lag_reason:
            reason = lag_reason
        self._set_alarm(reason, total)

    def _pump_delete_only(self, store: q.Store, lane: str) -> None:
        required = self.registry.required_subscribers(lane)
        if not required:
            return
        rows = [store.ack_row(lane, p) for p in required]
        acks = [row[0] for row in rows if row is not None and row[1] == "active"]
        if acks:
            if min(acks) > 0:
                self._safe_maint_delete(store, lane, min(acks))
        else:
            # Live subscribers were already pumped and never hold the disk queue.
            _epoch, head_seq = store.head(lane)
            self._safe_maint_delete(store, lane, head_seq)

    def _expire(self, store: q.Store, lane: str, plugin_id: str, why: str) -> None:
        _epoch, head_seq = store.head(lane)
        store.set_ack(lane, plugin_id, head_seq, "expired", self._clock())
        logger.warning("bus ALARM expired subscriber=%s lane=%s (%s); it resyncs from the tables", plugin_id, lane, why)
        self._set_core_bus("bus.expired", f"expired:{lane}:{plugin_id}", {"lane": lane, "subscriber": plugin_id, "why": why})
        sub = self._required.get((lane, plugin_id))
        if sub is None:
            return
        if sub.on_gap is not None:
            try:
                sub.on_gap("expired")
            except Exception:
                logger.exception("bus on_gap failed for %s; it stays expired until it subscribes again", plugin_id)
            else:
                store.set_ack(lane, plugin_id, head_seq, "active", None)   # it resynced; carry on live
                return
        # No way to tell it: detach, keep it expired; its next subscribe gets resync.
        logger.warning("bus detached expired subscriber %s on %s until it subscribes again", plugin_id, lane)
        del self._required[(lane, plugin_id)]

    def _set_alarm(self, reason: str | None, total: int) -> None:
        if reason == self._alarm_reason:
            return
        previous, self._alarm_reason = self._alarm_reason, reason
        if reason:
            logger.warning("bus ALARM %s", reason)
        elif previous:
            logger.info("bus alarm cleared (%d bytes undelivered)", total)
        self._set_core_bus("bus.alarm", "alarm", {"on": bool(reason), "reason": reason, "undeliveredBytes": total})

    # ---------------------------------------------------------------- status
    def status(self) -> dict[str, Any]:
        with self._lock:
            now = self._clock()
            lanes = []
            for decl in self.registry.lanes():
                entry: dict[str, Any] = {"lane": decl.full_name, "kind": decl.kind, "owner": decl.plugin_id,
                                         "live": len([s for s in self._live.get(decl.full_name, []) if s.alive])}
                if decl.kind == "now":
                    snap = self._now.get(decl.full_name)
                    entry.update({"headSeq": snap.seq if snap else 0, "keys": len(snap.values) if snap else 0})
                else:
                    store = self._store_for(decl)
                    _epoch, head_seq = store.head(decl.full_name)
                    stats = {s[0]: s for s in store.lane_stats()}.get(decl.full_name)
                    subs = []
                    for plugin_id in self.registry.required_subscribers(decl.full_name):
                        row = store.ack_row(decl.full_name, plugin_id)
                        pending = store.rows_after(decl.full_name, row[0], limit=1) if row else []
                        subs.append({"subscriber": plugin_id, "ackedSeq": row[0] if row else None,
                                     "state": row[1] if row else "new", "attached": (decl.full_name, plugin_id) in self._required,
                                     "oldestUnackedMs": (now - pending[0][3]) if pending else 0})
                    entry.update({"headSeq": head_seq, "depth": stats[1] if stats else 0,
                                  "bytes": stats[2] if stats else 0, "required": subs})
                lanes.append(entry)
            total = sum(s.total_bytes() for s in self._stores.values())
            return {"device": self.device, "undeliveredBytes": total, "capBytes": CAP_BYTES,
                    "alarm": self._alarm_reason, "refusals": dict(self._refusals), "lanes": lanes}

    # ----------------------------------------------------------------- log
    def _log(self, env: Envelope, outcome: str) -> None:
        logger.info("bus event %s outcome=%s", env.log_fields(), outcome)

    # ------------------------------------------------------- nudge/maintenance
    @property
    def nudge_path(self) -> Path:
        return self.data_root / "bus" / "nudge.sock"

    def start(self) -> None:
        """App process: listen for cross-process nudges and run maintenance."""
        if self._threads:
            return
        self._stop.clear()
        self._delivery = "thread"
        listener = threading.Thread(target=self._listen, name="lens-bus-nudge", daemon=True)
        ticker = threading.Thread(target=self._maintain, name="lens-bus-maintain", daemon=True)
        deliverer = threading.Thread(target=self._deliver_loop, name="lens-bus-deliver", daemon=True)
        self._threads = [listener, ticker, deliverer]
        for thread in self._threads:
            thread.start()

    def stop(self) -> None:
        self._stop.set()
        self._wake.set()
        try:
            nudge(self.data_root)
        except OSError:
            pass
        for thread in self._threads:
            thread.join(timeout=2)
        self._threads = []
        self._delivery = "none"

    def _listen(self) -> None:
        path = self.nudge_path
        path.parent.mkdir(parents=True, exist_ok=True)
        try:
            path.unlink()
        except FileNotFoundError:
            pass
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)
        try:
            sock.bind(str(path))
            os.chmod(path, 0o600)
            sock.settimeout(1.0)
            while not self._stop.is_set():
                try:
                    sock.recv(64)
                except socket.timeout:
                    continue
                if self._stop.is_set():
                    break
                try:
                    self.pump_all()
                except Exception:
                    logger.exception("bus pump after nudge failed")
        except OSError as exc:
            logger.error("[bus.nudge.listener_failed] bus nudge listener failed on %s: %s", path, exc)
        finally:
            sock.close()
            try:
                path.unlink()
            except OSError:
                pass

    def _deliver_loop(self) -> None:
        while not self._stop.is_set():
            self._wake.wait(1.0)
            self._wake.clear()
            with self._lock:
                pending, self._pending = self._pending, set()
            if not pending:
                continue
            try:
                if None in pending:
                    self.pump_all()
                else:
                    for lane in pending:
                        self.pump(lane)
            except Exception:
                logger.exception("bus delivery pass failed")

    def _maintain(self) -> None:
        while not self._stop.wait(MAINTENANCE_INTERVAL_S):
            try:
                self.pump_all()
            except Exception:
                logger.exception("bus maintenance pump failed")
            try:
                self.log_lane_state()
            except Exception:
                logger.exception("bus lane state log failed")

    def log_lane_state(self) -> None:
        """Lane state at a glance, as one ordinary log line (Owner: the bus uses
        Lens's logs, no separate view). Ids and counts only; written only when
        it changed since the last line."""
        status = self.status()
        parts = []
        for entry in status["lanes"]:
            if entry["kind"] == "event":
                lag = max((s["oldestUnackedMs"] for s in entry.get("required", [])), default=0)
                parts.append(f"{entry['lane']} head={entry['headSeq']} depth={entry['depth']} "
                             f"lagMs={lag} live={entry['live']}")
            else:
                parts.append(f"{entry['lane']} head={entry['headSeq']} keys={entry['keys']} live={entry['live']}")
        line = (f"undelivered={status['undeliveredBytes']}B alarm={status['alarm'] or '-'} "
                f"refusals={sum(status['refusals'].values())} | " + "; ".join(parts))
        if line == getattr(self, "_last_lane_state", None):
            return
        self._last_lane_state = line
        logger.info("bus lanes %s", line)

    def close(self) -> None:
        self.stop()
        with self._lock:
            for store in self._stores.values():
                store.close()
            self._stores.clear()


from lens.bus.nudge import nudge  # noqa: F401 — re-exported for callers
