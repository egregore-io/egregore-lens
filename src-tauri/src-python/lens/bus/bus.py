"""The Lens event bus: Nexus-backed delivery behind the Lens lane protocol.

* Plugin manifests, publish/subscribe API, event types, required subscribers,
  tombstones and alarms stay unchanged.
* An ``event`` lane writes its envelope into the owning SQLite store's local
  outbox (``lens_bus_queue``) in the same transaction as the data change so
  data and event stay atomic. A forwarder sends outbox rows to Nexus's
  consumer bus (``bus.send`` with ``idempotencyKey = env.id``); if Nexus is
  down, events stay durably queued locally until Nexus returns.
* Each Lens lane maps to a Nexus channel (``normal`` for ``event`` lanes,
  ``ephemeral`` for ``now`` lanes); each required subscriber maps to its own
  durable Nexus consumer (``lens.req:<plugin>:<lane>``) and each node's live
  subscribers pull from ``lens.live:<device>`` with isolated per-subscriber
  delivery workers so a subscriber blocked for 30 s affects nothing else.
* A live subscriber gets this computer's own events straight from the outbox,
  with or without Nexus. Nexus only adds the events of other computers.
* Refusals take no lock and emit both a warning log and a structured
  ``lens.bus.refused`` event.
"""

from __future__ import annotations

import base64
from collections import deque
import itertools
import json
import logging
import os
import socket
import sqlite3
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

from lens.bus import queue as q
from lens.bus.declarations import HOST_WRITTEN, LaneDecl, LaneUse
from lens.bus.envelope import Envelope, Hlc, new_event_id, utc_now_iso, uuid7_hex
from lens.bus.nexus_transport import (
    DEFAULT_LEASE_MS,
    NexusBusTransport,
    NexusTransportError,
    NexusTransportNotFound,
    NexusTransportUnavailable,
    resolve_nexus_bus_transport,
)
from lens.bus.registry import CORE_PLUGIN_ID, BusRefused, LaneRegistry
from lens.plugin.interop_schema import validate_value
from lens import trace_context as _trace_context
from lens.trace_context import emit_lens_nexus_event

_DEFAULT_EMIT_LENS_NEXUS_EVENT = emit_lens_nexus_event

logger = logging.getLogger("lens.bus")

MiB = 1024 * 1024
CAP_BYTES = 64 * MiB
ALARM_BYTES = 16 * MiB
ALARM_LAG_MS = 5 * 60 * 1000
REQUIRED_WAIT_MS = 24 * 60 * 60 * 1000
TOMBSTONE_KEEP_MS = 30 * 24 * 60 * 60 * 1000
LIVE_BUFFER_BYTES = 4 * MiB
LIVE_CONSUMER_TTL_MS = 5 * 60 * 1000
NOW_EPHEMERAL_TTL_MS = 24 * 60 * 60 * 1000
MAINTENANCE_INTERVAL_S = 30.0
LIMIT_ENFORCE_INTERVAL_S = 5.0
FORWARD_POLL_INTERVAL_S = 0.25
CONSUMER_IDLE_MIN_S = 0.25
CONSUMER_IDLE_MAX_S = 5.0
CONSUMER_IDLE_BACKOFF_FACTOR = 2.0
CONSUMER_POLL_INTERVAL_S = CONSUMER_IDLE_MIN_S
NACK_BACKOFF_INITIAL_S = 0.05
NACK_BACKOFF_MAX_S = 5.0
NEXUS_UNAVAILABLE_LOG_INTERVAL_S = 10.0
# The same reason once more in the log only after this time.
NEXUS_SAME_REASON_LOG_INTERVAL_S = 600.0
# So long a refused identity may still settle by itself, for example while Nexus starts.
IDENTITY_REFUSED_GRACE_S = 60.0

EventHandler = Callable[[Envelope], None]
GapHandler = Callable[[str], None]


def _now_ms() -> int:
    return int(time.time() * 1000)


def _emit_bus_log(
    *,
    event: str,
    summary: str,
    level: str = "warn",
    outcome: str | None = None,
    duration_ms: int | None = None,
    data: dict[str, Any] | None = None,
) -> None:
    try:
        emitter = (
            _trace_context.emit_lens_nexus_event
            if emit_lens_nexus_event is _DEFAULT_EMIT_LENS_NEXUS_EVENT
            else emit_lens_nexus_event
        )
        emitter(
            event=event,
            summary=summary,
            level=level,
            component="lens.bus",
            outcome=outcome,
            duration_ms=duration_ms,
            data=data,
        )
    except Exception:
        logger.debug("bus structured log emit failed for %s", event, exc_info=True)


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
    # The last own event handed to this subscriber. ``cursor`` follows once it is handled.
    queued: int = 0
    alive: bool = True
    device_cursors: dict[str, int] = field(default_factory=dict)
    inbox: deque[tuple[Envelope, int]] = field(default_factory=deque)
    inbox_bytes: int = 0
    inbox_lock: threading.Lock = field(default_factory=threading.Lock)
    inbox_wake: threading.Event = field(default_factory=threading.Event)
    thread: threading.Thread | None = None


@dataclass
class _RequiredSub:
    plugin_id: str
    lane: str
    handler: EventHandler
    on_gap: GapHandler | None
    expired: bool = False
    resync_seq: int = 0
    consecutive_failures: int = 0
    next_retry_at: float = 0.0
    wake: threading.Event = field(default_factory=threading.Event)
    thread: threading.Thread | None = None


@dataclass
class _NowLane:
    epoch: str
    seq: int = 0
    values: dict[str, dict[str, Any]] = field(default_factory=dict)
    nexus_cursor: int = 0


@dataclass
class _LaneGate:
    """Short-lived per-lane synchronization primitives (never held across callbacks)."""

    lane: str
    # Serializes forwarding of one lane's local outbox so events enter Nexus in seq order.
    forward_lock: threading.Lock = field(default_factory=threading.Lock)
    # Pairs live-subscriber head-seq snapshot + registration with sync delivery snapshot.
    sub_gate: threading.Lock = field(default_factory=threading.Lock)
    # Hands the outbox to live subscribers in seq order, whichever thread does it.
    local_lock: threading.Lock = field(default_factory=threading.Lock)


class LaneBus:
    def __init__(
        self,
        data_root: Path,
        *,
        registry: LaneRegistry | None = None,
        clock: Callable[[], int] = _now_ms,
        deliver: str = "sync",
        transport: NexusBusTransport | None = None,
        lease_ms: int = DEFAULT_LEASE_MS,
        on_identity: Callable[[str | None], None] | None = None,
    ) -> None:
        """``deliver``: ``"thread"`` in the app (after :meth:`start`), off the
        write path; ``"none"`` in other processes (CLI, MCP): keep events in the
        local outbox and nudge the app; ``"sync"`` right after commit (tests).
        ``on_identity`` hears once why Nexus lastingly refuses Lens, and None
        as soon as it takes Lens again."""
        if deliver not in ("sync", "thread", "none"):
            raise ValueError(f"deliver must be sync, thread or none, not {deliver!r}")
        self._delivery = deliver
        self.data_root = Path(data_root)
        self.registry = registry or LaneRegistry()
        self._clock = clock
        self.device = device_id(self.data_root)
        self.hlc = Hlc(self.device)
        self._lease_ms = max(100, int(lease_ms))
        self._owns_transport = transport is None
        self._transport: NexusBusTransport = (
            transport
            if transport is not None
            else resolve_nexus_bus_transport(self.data_root, clock=self._clock)
        )
        # Leaf metadata locks ONLY — NEVER held across subscriber callbacks or
        # Nexus network/IPC calls.
        self._lock = threading.RLock()
        self._stores_lock = threading.RLock()
        self._workers_lock = threading.Lock()
        self._stores: dict[Path, q.Store] = {}
        self._lane_store: dict[str, Path] = {}
        self._explicit_stores: set[str] = set()
        self._lane_gates: dict[str, _LaneGate] = {}
        self._live: dict[str, list[_LiveSub]] = {}
        self._required: dict[tuple[str, str], _RequiredSub] = {}
        self._now: dict[str, _NowLane] = {}
        self._alarm_reason: str | None = None
        # Refusal counters update lock-free inside _refuse.
        self._refusal_counters: dict[str, itertools.count[int]] = {}
        self._refusals: dict[str, int] = {}
        # Nexus registration caches keyed by transport boot_id so a Nexus restart
        # seamlessly re-ensures channels and subscriptions.
        self._ensured_boot: str = ""
        self._ensured_channels: set[str] = set()
        self._ensured_consumers: set[str] = set()
        self._ensured_subs: set[tuple[str, str]] = set()
        self._nexus_connected: bool = True
        self._last_nexus_warn_at: float = 0.0
        self._last_nexus_warning: str = ""
        self._on_identity = on_identity
        self._identity_told: str | None = "unknown"
        self._identity_refused_at: float | None = None
        self._last_unsub_warn_at: float = 0.0
        self._last_limits_at: float = 0.0
        self._started: bool = False
        self._run_gen: int = 0
        self._close_pending: bool = False
        self._stop = threading.Event()
        self._forward_wake = threading.Event()
        self._live_wake = threading.Event()
        self._local_wake = threading.Event()
        self._threads: list[threading.Thread] = []
        from lens.bus.core_lanes import core_lane_declarations

        self.registry.register(CORE_PLUGIN_ID, core_lane_declarations(), [])

    # -------------------------------------------------------------- transport
    @property
    def transport(self) -> NexusBusTransport:
        return self._transport

    def _req_consumer_name(self, plugin_id: str, lane: str) -> str:
        return f"lens.req:{plugin_id}:{lane}"

    def _live_consumer_name(self) -> str:
        return f"lens.live:{self.device}"

    def _get_lane_gate(self, lane: str) -> _LaneGate:
        with self._workers_lock:
            gate = self._lane_gates.get(lane)
            if gate is None:
                gate = _LaneGate(lane=lane)
                self._lane_gates[lane] = gate
            return gate

    def _reset_ensure_cache_if_rebooted(self) -> str:
        boot = self._transport.boot_id()
        prev_boot = ""
        rebooted = False
        with self._lock:
            if boot != self._ensured_boot:
                prev_boot = self._ensured_boot
                self._ensured_boot = boot
                self._ensured_channels.clear()
                self._ensured_consumers.clear()
                self._ensured_subs.clear()
                rebooted = bool(prev_boot)
        if rebooted:
            logger.info(
                "bus detected Nexus boot change (%s -> %s); re-ensuring channels and subscriptions",
                prev_boot,
                boot,
            )
            _emit_bus_log(
                event="lens.bus.nexus.boot_changed",
                level="info",
                outcome="ok",
                summary=f"Nexus boot id changed ({prev_boot} -> {boot}); invalidated channel/subscription cache",
                data={"previousBootId": prev_boot, "bootId": boot, "transport": self._transport.kind},
            )
        return boot

    def _invalidate_ensure_cache(self, reason: str) -> None:
        with self._lock:
            self._ensured_channels.clear()
            self._ensured_consumers.clear()
            self._ensured_subs.clear()
        invalidate = getattr(self._transport, "invalidate_cached_state", None)
        if callable(invalidate):
            invalidate()
        logger.info("bus invalidated Nexus ensure cache (%s)", reason)
        _emit_bus_log(
            event="lens.bus.nexus.reensure_triggered",
            level="info",
            outcome="retry",
            summary=f"Invalidated Nexus channel/subscription cache ({reason})",
            data={"reason": reason, "transport": self._transport.kind},
        )

    def _has_live_subscribers(self, lane: str) -> bool:
        with self._lock:
            return any(s.alive for s in self._live.get(lane, ()))

    def _active_live_lanes(self, lane: str | None = None) -> list[str]:
        with self._lock:
            if lane is not None:
                if any(s.alive for s in self._live.get(lane, ())):
                    decl = self.registry.lane(lane)
                    if decl is not None and decl.kind == "event":
                        return [lane]
                return []
            out: list[str] = []
            for l_name, subs in self._live.items():
                if not any(s.alive for s in subs):
                    continue
                decl = self.registry.lane(l_name)
                if decl is not None and decl.kind == "event":
                    out.append(l_name)
            return out

    def _ensure_channel(self, lane: str, channel_type: str = "normal") -> None:
        self._reset_ensure_cache_if_rebooted()
        with self._lock:
            if lane in self._ensured_channels:
                return
        self._transport.create_channel(lane, channel_type)
        with self._lock:
            self._ensured_channels.add(lane)

    def _ensure_consumer_subscribed(self, consumer: str, lane: str, *, ttl_ms: int) -> None:
        self._reset_ensure_cache_if_rebooted()
        with self._lock:
            need_reg = consumer not in self._ensured_consumers
            need_sub = (consumer, lane) not in self._ensured_subs
        if need_reg:
            self._transport.register_consumer(consumer, ttl_ms=ttl_ms)
            with self._lock:
                self._ensured_consumers.add(consumer)
        if need_sub:
            self._transport.subscribe_channel(consumer, lane)
            with self._lock:
                self._ensured_subs.add((consumer, lane))

    def _note_nexus_unavailable(self, context: str, err: BaseException) -> None:
        now = time.monotonic()
        should_log = False
        with self._lock:
            self._nexus_connected = False
            pause = (
                NEXUS_SAME_REASON_LOG_INTERVAL_S
                if str(err) == self._last_nexus_warning
                else NEXUS_UNAVAILABLE_LOG_INTERVAL_S
            )
            if not self._last_nexus_warning or (now - self._last_nexus_warn_at) >= pause:
                self._last_nexus_warn_at = now
                self._last_nexus_warning = str(err)
                should_log = True
        self._note_identity(getattr(err, "identity_reason", ""), now)
        if should_log:
            logger.warning("bus Nexus transport unavailable during %s (queuing locally): %s", context, err)
            _emit_bus_log(
                event="lens.bus.nexus_unavailable",
                level="warn",
                outcome="retry",
                summary=f"Nexus bus transport unavailable during {context}; events queued in local outbox",
                data={"context": context, "transport": self._transport.kind},
            )

    def _note_identity(self, reason: str | None, now: float) -> None:
        """``reason``: why Nexus refuses Lens, empty when it cannot be reached, None when it takes Lens."""
        if self._on_identity is None or self._delivery != "thread" or reason == "":
            return
        with self._lock:
            if reason is None:
                self._identity_refused_at = None
            else:
                since = self._identity_refused_at
                if since is None:
                    since = self._identity_refused_at = now
                if reason not in ("sdk_missing", "unsupported") and now - since < IDENTITY_REFUSED_GRACE_S:
                    return
            if self._identity_told == reason:
                return
            told, self._identity_told = self._identity_told, reason
        try:
            self._on_identity(reason)
        except Exception:
            logger.exception("the notice about the identity of Lens could not be written")
            with self._lock:
                self._identity_told = told

    def _note_nexus_connected(self) -> None:
        self._note_identity(None, time.monotonic())
        reconnected = False
        with self._lock:
            if not self._nexus_connected:
                self._nexus_connected = True
                self._last_nexus_warning = ""
                reconnected = True
        if reconnected:
            logger.info("bus Nexus transport connected (%s); draining local outbox", self._transport.kind)
            _emit_bus_log(
                event="lens.bus.nexus_connected",
                level="info",
                outcome="ok",
                summary=f"Nexus bus transport connected ({self._transport.kind})",
                data={"transport": self._transport.kind},
            )

    # ------------------------------------------------------------------ stores
    def default_store_path(self, plugin_id: str) -> Path:
        return self.data_root / "bus" / "stores" / f"{plugin_id}.sqlite3"

    def bind_store(self, lane: str, path: Path) -> None:
        """Bind an event lane to the SQLite file that holds its data (so the
        event commits with the data). One lane, one file."""
        path = Path(path).resolve()
        upgraded_from: Path | None = None
        first_explicit = False
        with self._stores_lock:
            bound = self._lane_store.get(lane)
            if bound is not None and bound != path:
                is_explicit = lane in self._explicit_stores
                existing_store = self._stores.get(bound)
                existing_seq = existing_store.head(lane)[1] if existing_store is not None else 0
                if not is_explicit and existing_seq == 0:
                    upgraded_from = bound
                    self._lane_store[lane] = path
                    self._explicit_stores.add(lane)
                else:
                    _emit_bus_log(
                        event="lens.bus.store_rebind_refused",
                        summary=f"Refused store rebind on {lane}: already bound to {bound.name}",
                        level="warn",
                        outcome="fail",
                        data={
                            "lane": lane,
                            "bound_path": str(bound),
                            "requested_path": str(path),
                            "explicit": is_explicit,
                            "existing_head_seq": existing_seq,
                        },
                    )
                    raise BusRefused("store_rebind", f"{lane} is already bound to {bound}")
            else:
                first_explicit = lane not in self._explicit_stores
                self._lane_store[lane] = path
                self._explicit_stores.add(lane)
            store = self._store_for_locked(self.registry.require_lane(lane))
        if upgraded_from is not None:
            _new_epoch, new_head = store.head(lane)
            gap_callbacks: list[GapHandler] = []
            with self._lock:
                for sub in list(self._live.get(lane, [])):
                    sub.cursor = new_head
                    if new_head > 0 and sub.on_gap is not None:
                        gap_callbacks.append(sub.on_gap)
            for on_gap in gap_callbacks:
                try:
                    on_gap("store_bound")
                except Exception:  # noqa: BLE001
                    logger.warning("bus store_bound gap callback failed on %s", lane, exc_info=True)
            logger.info(
                "bus upgraded implicit default store on %s (%s -> %s, head_seq=%d)",
                lane,
                upgraded_from.name,
                path.name,
                new_head,
            )
            _emit_bus_log(
                event="lens.bus.store_bind_upgraded",
                summary=f"Upgraded implicit default store on {lane} to {path.name}",
                level="info",
                outcome="ok",
                data={
                    "lane": lane,
                    "from_path": str(upgraded_from),
                    "to_path": str(path),
                    "head_seq": new_head,
                    "notified_subscribers": len(gap_callbacks),
                },
            )
        elif first_explicit:
            _emit_bus_log(
                event="lens.bus.store_bound",
                summary=f"Bound lane {lane} to explicit store {path.name}",
                level="info",
                outcome="ok",
                data={"lane": lane, "path": str(path)},
            )

    def bound_store(self, lane: str) -> Path | None:
        """The file a lane is bound to, if any (no lock: a dict read)."""
        return self._lane_store.get(lane)

    def _store_for_locked(self, decl: LaneDecl) -> q.Store:
        path = self._lane_store.get(decl.full_name)
        if path is None:
            path = self.default_store_path(decl.plugin_id).resolve()
            self._lane_store[decl.full_name] = path
        store = self._stores.get(path)
        if store is None:
            store = q.Store(path)
            self._stores[path] = store
        return store

    def _store_for(self, decl: LaneDecl) -> q.Store:
        with self._stores_lock:
            return self._store_for_locked(decl)

    # ----------------------------------------------------------------- refuse
    def _refuse(self, actor: str, lane: str, event_type: str | None, err: BusRefused) -> BusRefused:
        # a refused or undeclared event is only a log line, takes no
        # bus lock, and blocks nothing (never calls _set_core_bus or acquires
        # self._lock while a caller may hold a SQLite write lock).
        counter = self._refusal_counters.get(err.reason)
        if counter is None:
            counter = self._refusal_counters.setdefault(err.reason, itertools.count(1))
        self._refusals[err.reason] = next(counter)
        logger.warning(
            "bus refused lane=%s type=%s by=%s reason=%s detail=%s",
            lane,
            event_type or "-",
            actor,
            err.reason,
            err.detail,
        )
        _emit_bus_log(
            event="lens.bus.refused",
            level="warn",
            outcome="refused",
            summary=f"bus refused {lane} type={event_type or '-'} reason={err.reason}",
            data={
                "lane": lane,
                "eventType": event_type or "-",
                "actor": actor,
                "reason": err.reason,
                "detail": err.detail,
            },
        )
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
        """Queue one declared change on an event lane's transactional outbox.

        Without ``conn`` the bus opens its own write transaction and forwards to
        Nexus right after commit. With ``conn`` (the plugin's own data
        transaction, on the lane's bound store) the outbox row commits with the
        caller's data; the caller calls :meth:`committed` after COMMIT."""
        try:
            decl = self.registry.check_publish(
                publisher, lane, event_type, via_user=via_user, host_write=host_write
            )
            if decl.kind != "event":
                raise BusRefused("wrong_kind", f"{lane} is a now lane; use set_now")
            self._check_payload(decl, event_type, payload)
        except BusRefused as err:
            raise self._refuse(publisher, lane, event_type, err) from None
        if key is None and decl.key and isinstance(payload, dict) and payload.get(decl.key) is not None:
            key = str(payload[decl.key])
        origin_actor = actor or {"kind": "plugin", "id": publisher}
        if conn is None:
            # Keep store lookup + empty-store write atomic with bind_store.
            with self._stores_lock:
                store = self._store_for_locked(decl)
                with store.write() as c:
                    env = self._append(c, decl, publisher, event_type, payload, key, cause, corr, origin_actor, src)
                    if tombstone:
                        self._tombstone(c, env)
            self._log(env, "queued")
            self._after_write(lane)
            return env
        store = self._store_for(decl)
        self._check_conn(store, conn, lane)
        env = self._append(conn, decl, publisher, event_type, payload, key, cause, corr, origin_actor, src)
        if tombstone:
            self._tombstone(conn, env)
        self._log(env, "queued")
        return env

    def _tombstone(self, conn: Any, env: Envelope) -> None:
        if not env.key:
            raise self._refuse(
                env.origin.get("plugin", "-"),
                env.lane,
                env.type,
                BusRefused("tombstone_without_key", "a deletion needs the record's key"),
            )
        q.record_tombstone(conn, env.lane, env.key, env.seq, self._clock())

    def tombstones_since(self, lane: str, after_seq: int) -> dict[str, Any]:
        """Deletions after ``after_seq`` for resume from the tables (plan §7)."""
        decl = self.registry.require_lane(lane)
        store = self._store_for(decl)
        floor, items = store.tombstones_since(lane, after_seq)
        return {
            "fullReload": after_seq < floor,
            "floorSeq": floor,
            "items": [{"key": k, "lastSeq": seq, "deletedAt": at} for (k, seq, at) in items],
        }

    def committed(self, lane: str | None = None) -> None:
        """Forward and deliver after the caller's own transaction committed."""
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
            self._local_wake.set()
            self._forward_wake.set()
        else:
            nudge(self.data_root)

    def _check_conn(self, store: q.Store, conn: Any, lane: str) -> None:
        rows = conn.execute("PRAGMA database_list").fetchall()
        main = next((r[2] for r in rows if r[1] == "main"), "")
        if not main or Path(main).resolve() != store.path:
            raise self._refuse(
                "-",
                lane,
                None,
                BusRefused("wrong_store", f"{lane} is bound to {store.path}, not {main or 'memory'}"),
            )

    def _check_payload(self, decl: LaneDecl, event_type: str, payload: Any) -> None:
        schema = decl.types[event_type]
        try:
            size = len(json.dumps(payload, separators=(",", ":"), ensure_ascii=False).encode("utf-8"))
        except (TypeError, ValueError) as err:
            raise BusRefused("payload_invalid", f"payload is not plain JSON ({err})") from err
        if size > decl.max_payload:
            raise BusRefused(
                "payload_too_large",
                f"{size} bytes > {decl.max_payload} on {decl.full_name}; store a blob and carry a reference",
            )
        if schema != HOST_WRITTEN:
            try:
                validate_value(schema, payload)
            except (ValueError, TypeError) as err:
                raise BusRefused("payload_invalid", f"{event_type} payload does not match its schema ({err})") from err

    def _append(
        self,
        conn: Any,
        decl: LaneDecl,
        publisher: str,
        event_type: str,
        payload: Any,
        key: str | None,
        cause: str | None,
        corr: str | None,
        actor: dict[str, str],
        src: dict[str, Any] | None,
    ) -> Envelope:
        _epoch, seq = q.next_seq(conn, decl.full_name)
        env = Envelope(
            id=new_event_id(),
            lane=decl.full_name,
            type=event_type,
            seq=seq,
            origin={"device": self.device, "seq": seq, "plugin": publisher, "actor": actor},
            hlc=self.hlc.now(),
            at=utc_now_iso(),
            payload=payload,
            cause=cause,
            corr=corr,
            key=key,
            src=src,
        )
        q.insert(conn, env, self._clock())
        return env

    # -------------------------------------------------------------- now lanes
    def set_now(
        self,
        publisher: str,
        lane: str,
        event_type: str,
        key: str,
        value: Any,
        *,
        actor: dict[str, str] | None = None,
        cause: str | None = None,
        corr: str | None = None,
    ) -> Envelope:
        try:
            decl = self.registry.check_publish(publisher, lane, event_type)
            if decl.kind != "now":
                raise BusRefused("wrong_kind", f"{lane} is an event lane; use publish")
            self._check_payload(decl, event_type, value)
        except BusRefused as err:
            raise self._refuse(publisher, lane, event_type, err) from None
        return self._set_now_unchecked(decl, publisher, event_type, key, value, actor, cause, corr)

    def _set_now_unchecked(
        self,
        decl: LaneDecl,
        publisher: str,
        event_type: str,
        key: str,
        value: Any,
        actor: dict[str, str] | None = None,
        cause: str | None = None,
        corr: str | None = None,
    ) -> Envelope:
        with self._lock:
            lane_state = self._now.setdefault(decl.full_name, _NowLane(epoch="ep_" + uuid7_hex()))
            lane_state.seq += 1
            env = Envelope(
                id=new_event_id(),
                lane=decl.full_name,
                type=event_type,
                seq=lane_state.seq,
                origin={
                    "device": self.device,
                    "seq": lane_state.seq,
                    "plugin": publisher,
                    "actor": actor or {"kind": "plugin", "id": publisher},
                },
                hlc=self.hlc.now(),
                at=utc_now_iso(),
                payload=value,
                cause=cause,
                corr=corr,
                key=key,
            )
            wire = env.to_wire()
            lane_state.values[key] = wire
            subs = [s for s in self._live.get(decl.full_name, []) if s.alive]
        if decl.full_name != f"{CORE_PLUGIN_ID}/bus":
            self._log(env, "now")
            self._relay_now_to_nexus(decl.full_name, key, wire)
        for sub in subs:
            self._dispatch_live_sub(sub, [(env, len(json.dumps(wire, separators=(",", ":")).encode("utf-8")))])
        return env

    def _relay_now_to_nexus(self, lane: str, key: str, wire: dict[str, Any]) -> None:
        """Relay latest-value ``now`` lane updates onto Nexus's ephemeral channel (best-effort)."""
        body = json.dumps(wire, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
        payload_b64 = base64.b64encode(body).decode("ascii")
        for attempt in range(2):
            try:
                self._ensure_channel(lane, "ephemeral")
                self._transport.send(
                    lane,
                    payload_b64=payload_b64,
                    key=key,
                    headers={"lane": lane, "type": wire.get("type", ""), "originDevice": self.device},
                    ttl_ms=NOW_EPHEMERAL_TTL_MS,
                )
                self._note_nexus_connected()
                return
            except NexusTransportNotFound as err:
                if attempt == 0:
                    self._invalidate_ensure_cache(f"set_now_not_found({lane}): {err}")
                    continue
                logger.debug("bus ephemeral now relay failed after re-ensure on %s", lane, exc_info=True)
                return
            except NexusTransportUnavailable as err:
                self._note_nexus_unavailable(f"set_now({lane})", err)
                return
            except NexusTransportError:
                logger.debug("bus ephemeral now relay failed on %s", lane, exc_info=True)
                return

    def sync_now(self, lane: str) -> list[Envelope]:
        """Pull remote latest-value updates for a ``now`` lane from Nexus's ephemeral channel."""
        decl = self.registry.lane(lane)
        if decl is None or decl.kind != "now":
            return []
        with self._lock:
            state = self._now.setdefault(lane, _NowLane(epoch="ep_" + uuid7_hex()))
            cursor = state.nexus_cursor
        resp: dict[str, Any] | None = None
        for attempt in range(2):
            try:
                self._ensure_channel(lane, "ephemeral")
                resp = self._transport.receive(channel=lane, cursor=cursor, limit=100)
                self._note_nexus_connected()
                break
            except NexusTransportNotFound as err:
                if attempt == 0:
                    self._invalidate_ensure_cache(f"sync_now_not_found({lane}): {err}")
                    continue
                return []
            except (NexusTransportUnavailable, NexusTransportError):
                return []
        if resp is None:
            return []
        deliveries = resp.get("deliveries") or []
        new_cursor = int(resp.get("cursor") or cursor)
        received: list[Envelope] = []
        subs: list[_LiveSub] = []
        with self._lock:
            state = self._now.setdefault(lane, _NowLane(epoch="ep_" + uuid7_hex()))
            state.nexus_cursor = max(state.nexus_cursor, new_cursor)
            for item in deliveries:
                env = self._decode_delivery_envelope(item)
                if env is None:
                    continue
                if env.origin.get("device") == self.device:
                    continue
                key = env.key or str(item.get("key") or "")
                state.seq += 1
                state.values[key] = env.to_wire()
                received.append(env)
            subs = [s for s in self._live.get(lane, []) if s.alive]
        if received and subs:
            sized = [(e, len(json.dumps(e.to_wire(), separators=(",", ":")).encode("utf-8"))) for e in received]
            for sub in subs:
                self._dispatch_live_sub(sub, sized)
        return received

    def now_snapshot(self, lane: str) -> dict[str, Any]:
        with self._lock:
            state = self._now.get(lane)
            if state is None:
                return {"epoch": None, "seq": 0, "items": []}
            return {"epoch": state.epoch, "seq": state.seq, "items": list(state.values.values())}

    def _set_core_bus(self, event_type: str, key: str, value: Any) -> None:
        decl = self.registry.lane(f"{CORE_PLUGIN_ID}/bus")
        if decl is not None:
            self._set_now_unchecked(
                decl, CORE_PLUGIN_ID, event_type, key, value, {"kind": "system", "id": "lens.bus"}
            )

    # ------------------------------------------------------------- subscribe
    def subscribe(
        self,
        plugin_id: str,
        lane: str,
        handler: EventHandler,
        *,
        on_gap: GapHandler | None = None,
        after_seq: int | None = None,
        epoch: str | None = None,
        live_only: bool = False,
    ) -> tuple[Callable[[], None], dict[str, Any]]:
        """Attach a plugin's handler. Delivery mode comes from its ``laneUses``."""
        try:
            use: LaneUse | None = self.registry.check_subscribe(plugin_id, lane)
        except BusRefused as err:
            raise self._refuse(plugin_id, lane, None, err) from None
        decl = self.registry.require_lane(lane)
        delivery = "live" if live_only or use is None else use.delivery
        if decl.kind == "now":
            return self._subscribe_live(plugin_id, decl, handler, on_gap, after_seq, epoch)
        if delivery == "required":
            return self._subscribe_required(plugin_id, decl, handler, on_gap)
        return self._subscribe_live(plugin_id, decl, handler, on_gap, after_seq, epoch)

    def _subscribe_live(
        self,
        owner: str,
        decl: LaneDecl,
        handler: EventHandler,
        on_gap: GapHandler | None,
        after_seq: int | None,
        epoch: str | None,
    ) -> tuple[Callable[[], None], dict[str, Any]]:
        snap: dict[str, Any] | None = None
        if decl.kind == "now":
            with self._lock:
                snap = self.now_snapshot(decl.full_name)
                head_epoch, head_seq = snap["epoch"], snap["seq"]
                sub = _LiveSub(
                    owner=owner,
                    lane=decl.full_name,
                    handler=handler,
                    on_gap=on_gap,
                    cursor=head_seq,
                    queued=head_seq,
                )
                sub.device_cursors[self.device] = head_seq
                self._live.setdefault(decl.full_name, []).append(sub)
        else:
            store = self._store_for(decl)
            gate = self._get_lane_gate(decl.full_name)
            # Pair head read and subscriber registration under the lane's short-lived
            # sub_gate so a concurrent publish/forward cannot skip a brand-new subscriber.
            with gate.sub_gate:
                head_epoch, head_seq = store.head(decl.full_name)
                sub = _LiveSub(
                    owner=owner,
                    lane=decl.full_name,
                    handler=handler,
                    on_gap=on_gap,
                    cursor=head_seq,
                    queued=head_seq,
                )
                sub.device_cursors[self.device] = head_seq
                with self._lock:
                    self._live.setdefault(decl.full_name, []).append(sub)
            if self._delivery == "thread" and self._started:
                # The puller signs this node up with Nexus. A window never waits for that:
                # its own computer's events do not need it.
                self._spawn_live_sub_thread(sub)
                self._live_wake.set()
            else:
                try:
                    self._ensure_channel(decl.full_name, "normal")
                    self._ensure_consumer_subscribed(
                        self._live_consumer_name(), decl.full_name, ttl_ms=LIVE_CONSUMER_TTL_MS
                    )
                except (NexusTransportUnavailable, NexusTransportError):
                    pass
        resync = after_seq is not None and (
            after_seq != head_seq or (epoch is not None and epoch != head_epoch)
        )

        def _unsubscribe() -> None:
            sub.alive = False
            sub.inbox_wake.set()
            last_live_removed = False
            with self._lock:
                subs = self._live.get(decl.full_name, [])
                if sub in subs:
                    subs.remove(sub)
                if decl.kind == "event" and not any(s.alive for s in subs):
                    last_live_removed = True
            if last_live_removed:
                self._drain_nexus_consumer(self._live_consumer_name(), decl.full_name)

        ack: dict[str, Any] = {
            "lane": decl.full_name,
            "kind": decl.kind,
            "epoch": head_epoch,
            "headSeq": head_seq,
            "resync": resync,
            "delivery": "live",
        }
        if decl.kind == "now" and snap is not None:
            ack["snapshot"] = snap["items"]
        return _unsubscribe, ack

    def _subscribe_required(
        self,
        plugin_id: str,
        decl: LaneDecl,
        handler: EventHandler,
        on_gap: GapHandler | None,
    ) -> tuple[Callable[[], None], dict[str, Any]]:
        store = self._store_for(decl)
        lane = decl.full_name
        resync = False
        self._ensure_ack_row(store, lane, plugin_id)
        acked, state = store.ack_row(lane, plugin_id) or (0, "active")
        if state == "expired":
            _epoch, head_seq = store.head(lane)
            store.set_ack(lane, plugin_id, head_seq, "active", None)
            resync = True
            self._drain_nexus_consumer(self._req_consumer_name(plugin_id, lane), lane)
        sub = _RequiredSub(
            plugin_id=plugin_id,
            lane=lane,
            handler=handler,
            on_gap=on_gap,
            resync_seq=store.head(lane)[1] if resync else 0,
        )
        with self._lock:
            previous = self._required.get((lane, plugin_id))
            self._required[(lane, plugin_id)] = sub
        if previous is not None:
            previous.expired = True
            previous.wake.set()
        try:
            self._ensure_channel(lane, "normal")
            self._ensure_consumer_subscribed(
                self._req_consumer_name(plugin_id, lane), lane, ttl_ms=REQUIRED_WAIT_MS
            )
        except (NexusTransportUnavailable, NexusTransportError):
            pass
        head_epoch, head_seq = store.head(lane)
        if resync:
            logger.warning("bus subscriber %s on %s was expired; it resyncs from the tables", plugin_id, lane)
            if on_gap is not None:
                on_gap("expired")

        def _unsubscribe() -> None:
            sub.expired = True
            sub.wake.set()
            with self._lock:
                if self._required.get((lane, plugin_id)) is sub:
                    del self._required[(lane, plugin_id)]

        if self._delivery == "thread":
            if self._started:
                self._spawn_required_sub_thread(sub)
            self._forward_wake.set()
            sub.wake.set()
        elif self._delivery == "sync":
            self.pump(lane)
        return _unsubscribe, {
            "lane": lane,
            "kind": "event",
            "epoch": head_epoch,
            "headSeq": head_seq,
            "resync": resync,
            "delivery": "required",
        }

    def _ensure_ack_row(self, store: q.Store, lane: str, plugin_id: str) -> None:
        if store.ack_row(lane, plugin_id) is None:
            oldest = store.min_seq(lane)
            _epoch, head_seq = store.head(lane)
            store.init_ack_if_missing(lane, plugin_id, (oldest - 1) if oldest is not None else head_seq)

    # -------------------------------------------------------- Nexus forwarding
    def _decode_delivery_envelope(self, item: dict[str, Any]) -> Envelope | None:
        raw_b64 = item.get("payload")
        if not isinstance(raw_b64, str) or not raw_b64:
            return None
        try:
            raw = base64.b64decode(raw_b64.encode("ascii"))
            wire = json.loads(raw.decode("utf-8"))
            if not isinstance(wire, dict):
                return None
            return Envelope.from_wire(wire)
        except Exception:
            logger.warning("bus could not decode Nexus delivery envelope", exc_info=True)
            return None

    def _forward_lane_outbox(self, decl: LaneDecl) -> int:
        """Forward all unforwarded outbox rows for ``decl`` to Nexus in seq order."""
        store = self._store_for(decl)
        lane = decl.full_name
        gate = self._get_lane_gate(lane)
        forwarded_count = 0
        with gate.forward_lock:
            # Ensure required subscribers' local ack rows exist and undeclared ones are released.
            required = self.registry.required_subscribers(lane)
            self._release_undeclared(store, lane, required)
            for plugin_id in required:
                self._ensure_ack_row(store, lane, plugin_id)
            while True:
                rows = store.unforwarded_rows(lane, limit=256)
                if not rows:
                    break
                # Wait briefly on sub_gate so a concurrent subscribe() that already read
                # head() finishes attaching before we fan out on Nexus (H3 invariant).
                with gate.sub_gate:
                    pass
                # After the rows were read: none of them can come back from Nexus, or be
                # pruned, before the window has it.
                if self._delivery == "thread":
                    self._deliver_local(lane)
                failed_outbox = False
                for attempt in range(2):
                    try:
                        self._ensure_channel(lane, "normal")
                        if self._has_live_subscribers(lane):
                            self._ensure_consumer_subscribed(
                                self._live_consumer_name(), lane, ttl_ms=LIVE_CONSUMER_TTL_MS
                            )
                        for plugin_id in required:
                            self._ensure_consumer_subscribed(
                                self._req_consumer_name(plugin_id, lane),
                                lane,
                                ttl_ms=REQUIRED_WAIT_MS,
                            )
                        for seq, body_json, _size, _created_ms in rows:
                            env = Envelope.from_wire(json.loads(body_json))
                            payload_b64 = base64.b64encode(body_json.encode("utf-8")).decode("ascii")
                            self._transport.send(
                                lane,
                                payload_b64=payload_b64,
                                idempotency_key=env.id,
                                headers={
                                    "lane": lane,
                                    "type": env.type,
                                    "seq": env.seq,
                                    "originDevice": self.device,
                                },
                                ttl_ms=REQUIRED_WAIT_MS,
                            )
                            store.advance_forwarded_seq(lane, seq)
                            forwarded_count += 1
                        self._note_nexus_connected()
                        break
                    except NexusTransportNotFound as err:
                        if attempt == 0:
                            self._invalidate_ensure_cache(f"forward_not_found({lane}): {err}")
                            # Re-read only remaining unforwarded rows before retrying once.
                            rows = store.unforwarded_rows(lane, limit=256)
                            if not rows:
                                break
                            continue
                        logger.exception("bus Nexus send failed after re-ensure on %s", lane)
                        failed_outbox = True
                        break
                    except NexusTransportUnavailable as err:
                        self._note_nexus_unavailable(f"forward({lane})", err)
                        failed_outbox = True
                        break
                    except NexusTransportError:
                        logger.exception("bus Nexus send failed on %s", lane)
                        failed_outbox = True
                        break
                if failed_outbox:
                    break
        return forwarded_count

    def _drain_nexus_consumer(self, consumer: str, lane: str) -> None:
        """Unsubscribe a consumer from ``lane`` on Nexus; fall back to draining if core lacks bus.unsubscribe."""
        try:
            unsub = getattr(self._transport, "unsubscribe_channel", None)
            if callable(unsub):
                res = unsub(consumer, lane) or {}
                with self._lock:
                    self._ensured_subs.discard((consumer, lane))
                if not res.get("unsupported"):
                    return
                now_mono = time.monotonic()
                should_warn = False
                with self._lock:
                    if (now_mono - self._last_unsub_warn_at) >= NEXUS_UNAVAILABLE_LOG_INTERVAL_S:
                        self._last_unsub_warn_at = now_mono
                        should_warn = True
                if should_warn:
                    logger.warning(
                        "Nexus core does not support bus.unsubscribe yet (%s on %s); draining queued obligations",
                        consumer,
                        lane,
                    )
                    _emit_bus_log(
                        event="lens.bus.nexus.unsubscribe_unsupported",
                        level="warn",
                        outcome="fallback",
                        summary=f"bus.unsubscribe unsupported by Nexus core; falling back to drain for {consumer} on {lane}",
                        data={"consumer": consumer, "lane": lane, "transport": self._transport.kind},
                    )
            for _ in range(32):
                resp = self._transport.receive(name=consumer, channel=lane, limit=100, lease_ms=5_000)
                items = resp.get("deliveries") or []
                if not items:
                    break
                ids = [str(it.get("deliveryId") or it.get("id")) for it in items if it.get("deliveryId") or it.get("id")]
                if ids:
                    self._transport.ack(consumer, ids)
        except (NexusTransportUnavailable, NexusTransportError):
            pass

    def dlq(
        self,
        lane: str,
        subscriber: str | None = None,
        *,
        action: str = "list",
        ids: list[str] | None = None,
        all_entries: bool = False,
        cursor: int = 0,
        limit: int = 32,
    ) -> dict[str, Any]:
        """Inspect or act on dead-lettered deliveries for a lane consumer via Nexus ``bus.dlq``."""
        if action not in ("list", "peek", "requeue", "discard", "expire"):
            raise ValueError(f"invalid DLQ action: {action!r}")
        consumer = (
            self._req_consumer_name(subscriber, lane)
            if subscriber
            else self._live_consumer_name()
        )
        ttl_ms = REQUIRED_WAIT_MS if subscriber else LIVE_CONSUMER_TTL_MS
        res: dict[str, Any] | None = None
        for attempt in range(2):
            try:
                self._ensure_channel(lane, "normal")
                self._ensure_consumer_subscribed(consumer, lane, ttl_ms=ttl_ms)
                res = self._transport.dlq(
                    consumer,
                    action=action,
                    ids=ids,
                    all_entries=all_entries,
                    cursor=cursor,
                    limit=limit,
                )
                self._note_nexus_connected()
                break
            except NexusTransportNotFound as err:
                if attempt == 0:
                    self._invalidate_ensure_cache(f"dlq_not_found({consumer}): {err}")
                    continue
                raise
        assert res is not None
        if action == "requeue" and int(res.get("count") or 0) > 0:
            if subscriber:
                with self._lock:
                    sub = self._required.get((lane, subscriber))
                if sub is not None:
                    sub.consecutive_failures = 0
                    sub.next_retry_at = 0.0
                    sub.wake.set()
            else:
                self._live_wake.set()
        _emit_bus_log(
            event="lens.bus.dlq",
            level="info",
            outcome="ok",
            summary=f"bus.dlq action={action} consumer={consumer}",
            data={
                "lane": lane,
                "consumer": consumer,
                "action": action,
                "count": int(res.get("count") or len(res.get("entries") or [])),
            },
        )
        return res

    def _release_undeclared(self, store: q.Store, lane: str, required: list[str]) -> None:
        """A disabled/uninstalled plugin holds nothing; mark it expired so a
        re-enabled plugin learns (resync) that it missed events."""
        for subscriber, state in store.list_acks(lane):
            if subscriber not in required and state == "active":
                _epoch, head_seq = store.head(lane)
                store.set_ack(lane, subscriber, head_seq, "expired", self._clock())
                with self._lock:
                    old = self._required.pop((lane, subscriber), None)
                if old is not None:
                    old.expired = True
                    old.wake.set()
                self._drain_nexus_consumer(self._req_consumer_name(subscriber, lane), lane)

    def _prune_lane_outbox(self, store: q.Store, lane: str) -> None:
        """Delete local outbox rows once durably forwarded to Nexus AND acked by
        every active required subscriber (or expired/none)."""
        forwarded = store.forwarded_seq(lane)
        if forwarded <= 0:
            return
        required = self.registry.required_subscribers(lane)
        active_acks = [
            row[0]
            for row in (store.ack_row(lane, p) for p in required)
            if row is not None and row[1] == "active"
        ]
        through = min([forwarded, *active_acks]) if active_acks else forwarded
        if through > 0:
            self._safe_maint_delete(store, lane, through)

    # --------------------------------------------------------- Nexus consumers
    def _deliver_local(self, lane: str) -> None:
        """Hand this computer's own new events to the live subscribers of ``lane``, with or without Nexus."""
        decl = self.registry.lane(lane)
        if decl is None or decl.kind != "event" or not self._has_live_subscribers(lane):
            return
        store = self._store_for(decl)
        gate = self._get_lane_gate(lane)
        # With threads a dispatch only fills an inbox and keeps its order under the lock.
        # Without them it runs the handlers, and those never run under a lock.
        threaded = self._delivery == "thread" and self._started
        while True:
            handed: list[tuple[_LiveSub, list[tuple[Envelope, int]]]] = []
            with gate.local_lock:
                with gate.sub_gate, self._lock:
                    subs = [s for s in self._live.get(lane, ()) if s.alive]
                rows = store.rows_after(lane, min(s.queued for s in subs), limit=256) if subs else []
                if not rows:
                    return
                events = [(Envelope.from_wire(json.loads(body)), size) for _seq, body, size, _ms in rows]
                for sub in subs:
                    fresh = [(env, size) for env, size in events if env.seq > sub.queued]
                    sub.queued = max(sub.queued, rows[-1][0])
                    if fresh and threaded:
                        self._dispatch_live_sub(sub, fresh)
                    elif fresh:
                        handed.append((sub, fresh))
            for sub, fresh in handed:
                self._dispatch_live_sub(sub, fresh)

    def _pull_live_once(self, lane: str | None = None) -> int:
        """Pull live deliveries from this node's Nexus consumer ONLY when live subscribers exist."""
        active_lanes = self._active_live_lanes(lane)
        if not active_lanes:
            return 0
        consumer = self._live_consumer_name()
        resp: dict[str, Any] | None = None
        for attempt in range(2):
            try:
                for name in active_lanes:
                    self._ensure_channel(name, "normal")
                    self._ensure_consumer_subscribed(consumer, name, ttl_ms=LIVE_CONSUMER_TTL_MS)
                resp = self._transport.receive(
                    name=consumer,
                    channel=lane,
                    limit=64,
                    lease_ms=self._lease_ms,
                )
                self._note_nexus_connected()
                break
            except NexusTransportNotFound as err:
                if attempt == 0:
                    self._invalidate_ensure_cache(f"pull_live_not_found({lane}): {err}")
                    continue
                logger.debug("bus live receive skipped after re-ensure", exc_info=True)
                return 0
            except NexusTransportUnavailable as err:
                self._note_nexus_unavailable("pull_live", err)
                return 0
            except NexusTransportError:
                logger.debug("bus live receive skipped (consumer not yet registered)", exc_info=True)
                return 0
        if resp is None:
            return 0
        deliveries = resp.get("deliveries") or []
        if not deliveries:
            return 0
        ack_ids = [
            str(it.get("deliveryId") or it.get("id"))
            for it in deliveries
            if it.get("deliveryId") or it.get("id")
        ]
        if ack_ids:
            try:
                self._transport.ack(consumer, ack_ids)
            except (NexusTransportUnavailable, NexusTransportError):
                pass
        by_lane: dict[str, list[tuple[Envelope, int]]] = {}
        for item in deliveries:
            env = self._decode_delivery_envelope(item)
            if env is None:
                continue
            raw_b64 = item.get("payload") or ""
            size = (len(raw_b64) * 3) // 4
            by_lane.setdefault(env.lane, []).append((env, size))
        delivered_total = 0
        for ev_lane, batch in by_lane.items():
            gate = self._get_lane_gate(ev_lane)
            with gate.sub_gate:
                with self._lock:
                    subs = [s for s in self._live.get(ev_lane, []) if s.alive]
            for sub in subs:
                fresh = [
                    (e, sz)
                    for (e, sz) in batch
                    if self._is_fresh_for_live(sub, e) and not self._came_from_outbox(sub, e)
                ]
                if fresh:
                    self._dispatch_live_sub(sub, fresh)
                    delivered_total += len(fresh)
        return delivered_total

    def _came_from_outbox(self, sub: _LiveSub, env: Envelope) -> bool:
        origin_dev = str(env.origin.get("device") or self.device)
        return origin_dev == self.device and env.seq <= sub.queued

    def _is_fresh_for_live(self, sub: _LiveSub, env: Envelope) -> bool:
        origin_dev = str(env.origin.get("device") or self.device)
        if origin_dev == self.device:
            return env.seq > sub.cursor
        return env.seq > sub.device_cursors.get(origin_dev, 0)

    def _advance_live_cursor(self, sub: _LiveSub, env: Envelope) -> None:
        origin_dev = str(env.origin.get("device") or self.device)
        if origin_dev == self.device:
            sub.cursor = max(sub.cursor, env.seq)
        sub.device_cursors[origin_dev] = max(sub.device_cursors.get(origin_dev, 0), env.seq)

    def _dispatch_live_sub(self, sub: _LiveSub, batch: list[tuple[Envelope, int]]) -> None:
        if not sub.alive:
            return
        if self._delivery == "thread" and self._started:
            self._spawn_live_sub_thread(sub)
            evict_seq: int | None = None
            evict_why = ""
            with sub.inbox_lock:
                for env, size in batch:
                    sub.inbox.append((env, size))
                    sub.inbox_bytes += size
                if sub.inbox_bytes > LIVE_BUFFER_BYTES:
                    evict_seq = sub.inbox[-1][0].seq
                    evict_why = f"{sub.inbox_bytes} bytes pending > live buffer"
                    sub.inbox.clear()
                    sub.inbox_bytes = 0
            if evict_seq is not None:
                self._evict(sub, evict_seq, evict_why)
            else:
                sub.inbox_wake.set()
            return
        self._deliver_live_sized(sub, batch)

    def _deliver_live_sized(self, sub: _LiveSub, envs: list[tuple[Envelope, int]]) -> None:
        if not sub.alive:
            return
        batch = sum(size for _e, size in envs)
        if batch > LIVE_BUFFER_BYTES:
            self._evict(sub, envs[-1][0].seq, f"{batch} bytes pending > live buffer")
            return
        for env, _size in envs:
            if not sub.alive or not self._is_fresh_for_live(sub, env):
                continue
            try:
                sub.handler(env)
            except Exception:
                logger.exception("bus live subscriber %s failed on %s", sub.owner, sub.lane)
                self._evict(sub, env.seq, "handler failed")
                return
            self._advance_live_cursor(sub, env)

    def _evict(self, sub: _LiveSub, through: int, why: str) -> None:
        sub.cursor = max(sub.cursor, through)
        logger.warning(
            "bus evicted live subscriber %s on %s (%s); it catches up from the tables",
            sub.owner,
            sub.lane,
            why,
        )
        if sub.on_gap is not None:
            try:
                sub.on_gap("evicted")
            except Exception:
                logger.exception("bus on_gap failed for %s", sub.owner)

    def _pull_required_once(
        self, lane: str, plugin_id: str, *, ignore_backoff: bool = False
    ) -> int:
        """Pull and deliver one batch from Nexus for a single required subscriber."""
        decl = self.registry.lane(lane)
        if decl is None or decl.kind != "event":
            return 0
        with self._lock:
            sub = self._required.get((lane, plugin_id))
        if sub is None or sub.expired:
            return 0
        if not ignore_backoff and sub.next_retry_at > time.monotonic():
            return 0
        store = self._store_for(decl)
        row = store.ack_row(lane, plugin_id)
        if row is None:
            store.init_ack_if_missing(lane, plugin_id, 0)
            row = store.ack_row(lane, plugin_id) or (0, "active")
        acked, state = row
        if state != "active":
            return 0
        consumer = self._req_consumer_name(plugin_id, lane)
        resp: dict[str, Any] | None = None
        for attempt in range(2):
            try:
                self._ensure_channel(lane, "normal")
                self._ensure_consumer_subscribed(consumer, lane, ttl_ms=REQUIRED_WAIT_MS)
                resp = self._transport.receive(
                    name=consumer,
                    channel=lane,
                    limit=32,
                    lease_ms=self._lease_ms,
                )
                self._note_nexus_connected()
                break
            except NexusTransportNotFound as err:
                if attempt == 0:
                    self._invalidate_ensure_cache(f"pull_required_not_found({plugin_id},{lane}): {err}")
                    continue
                logger.debug("bus required receive skipped after re-ensure for %s on %s", plugin_id, lane, exc_info=True)
                return 0
            except NexusTransportUnavailable as err:
                self._note_nexus_unavailable(f"pull_required({plugin_id},{lane})", err)
                return 0
            except NexusTransportError:
                logger.debug("bus required receive skipped for %s on %s", plugin_id, lane, exc_info=True)
                return 0
        if resp is None:
            return 0
        deliveries = resp.get("deliveries") or []
        if not deliveries:
            return 0
        handled = 0
        for idx, item in enumerate(deliveries):
            did = str(item.get("deliveryId") or item.get("id") or "")
            env = self._decode_delivery_envelope(item)
            if env is None:
                if did:
                    try:
                        self._transport.ack(consumer, [did])
                    except (NexusTransportUnavailable, NexusTransportError):
                        pass
                continue
            with self._lock:
                still_active = (not sub.expired) and (self._required.get((lane, plugin_id)) is sub)
                resync_floor = sub.resync_seq
            if not still_active:
                # Expired or detached concurrently: release remaining leases cleanly.
                rem_ids = [
                    str(it.get("deliveryId") or it.get("id"))
                    for it in deliveries[idx:]
                    if it.get("deliveryId") or it.get("id")
                ]
                if rem_ids:
                    try:
                        self._transport.nack(consumer, rem_ids)
                    except (NexusTransportUnavailable, NexusTransportError):
                        pass
                return handled
            origin_dev = str(env.origin.get("device") or self.device)
            if origin_dev == self.device and (env.seq <= acked or env.seq <= resync_floor):
                if did:
                    try:
                        self._transport.ack(consumer, [did])
                    except (NexusTransportUnavailable, NexusTransportError):
                        pass
                continue
            try:
                # Subscriber callback runs completely outside every bus, transport, and SQLite lock.
                sub.handler(env)
            except Exception:
                sub.consecutive_failures += 1
                delay_s = min(
                    NACK_BACKOFF_MAX_S,
                    NACK_BACKOFF_INITIAL_S * (2 ** (sub.consecutive_failures - 1)),
                )
                sub.next_retry_at = time.monotonic() + delay_s
                logger.exception(
                    "bus required subscriber %s failed on %s seq=%s (attempt=%d, backoff=%.3fs); nacking lease for retry",
                    plugin_id,
                    lane,
                    env.seq,
                    sub.consecutive_failures,
                    delay_s,
                )
                _emit_bus_log(
                    event="lens.bus.required.nack_backoff",
                    level="warn",
                    outcome="retry",
                    summary=f"Required subscriber {plugin_id} failed on {lane}; backing off {int(delay_s * 1000)}ms",
                    data={
                        "lane": lane,
                        "plugin": plugin_id,
                        "seq": env.seq,
                        "consecutiveFailures": sub.consecutive_failures,
                        "backoffMs": int(delay_s * 1000),
                    },
                )
                rem_ids = [
                    str(it.get("deliveryId") or it.get("id"))
                    for it in deliveries[idx:]
                    if it.get("deliveryId") or it.get("id")
                ]
                if rem_ids:
                    try:
                        self._transport.nack(consumer, rem_ids)
                    except (NexusTransportUnavailable, NexusTransportError):
                        pass
                return handled
            sub.consecutive_failures = 0
            sub.next_retry_at = 0.0
            if did:
                try:
                    self._transport.ack(consumer, [did])
                except (NexusTransportUnavailable, NexusTransportError):
                    pass
            if origin_dev == self.device:
                if not store.advance_active_ack(lane, plugin_id, env.seq):
                    # Concurrently expired/resynced; stop without resurrecting or rolling back.
                    return handled
                acked = env.seq
            self._log(env, f"acked by={plugin_id}")
            handled += 1
        self._prune_lane_outbox(store, lane)
        return handled

    # ------------------------------------------------------------------ pump
    def pump(self, lane: str | None = None) -> None:
        """Forward local outbox rows to Nexus, deliver from Nexus consumers to
        attached subscribers, prune delivered outbox rows, and enforce limits."""
        lanes = [lane] if lane else [d.full_name for d in self.registry.lanes() if d.kind == "event"]
        for name in lanes:
            decl = self.registry.lane(name)
            if decl is None or decl.kind != "event":
                continue
            self._deliver_local(name)
            self._forward_lane_outbox(decl)
            self._pull_live_once(name)
            for plugin_id in self.registry.required_subscribers(name):
                while self._pull_required_once(name, plugin_id, ignore_backoff=True) > 0:
                    pass
            store = self._store_for(decl)
            self._prune_lane_outbox(store, name)
        run_limits = False
        now_mono = time.monotonic()
        with self._lock:
            if (
                lane is None
                or self._delivery != "thread"
                or (now_mono - self._last_limits_at) >= LIMIT_ENFORCE_INTERVAL_S
            ):
                self._last_limits_at = now_mono
                run_limits = True
        if run_limits:
            self._enforce_limits_unlocked()

    def pump_all(self) -> None:
        self.pump(None)

    def _safe_maint_delete(self, store: q.Store, lane: str, through: int) -> None:
        try:
            store.delete_through(lane, through, use_maint=True)
        except sqlite3.OperationalError as err:
            if "locked" in str(err).lower() or "busy" in str(err).lower():
                logger.warning("bus maintenance delete deferred for %s (sqlite busy): %s", lane, err)
                return
            raise

    # -------------------------------------------------------- limits / alarm
    def _enforce_limits_unlocked(self) -> None:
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
        self._enforce_limits(prune=False)

    def _enforce_limits(self, *, prune: bool = True) -> None:
        now = self._clock()
        with self._stores_lock:
            stores = list(self._stores.values())
            lane_store_map = dict(self._lane_store)
            stores_by_path = dict(self._stores)
        if prune:
            for store in stores:
                store.prune_tombstones_maint(now - TOMBSTONE_KEEP_MS)
        held: list[tuple[int, str, str, q.Store]] = []
        lag_reason = None
        for decl in self.registry.lanes():
            if decl.kind != "event":
                continue
            store = stores_by_path.get(lane_store_map.get(decl.full_name, Path()))
            if store is None:
                continue
            required = self.registry.required_subscribers(decl.full_name)
            self._release_undeclared(store, decl.full_name, required)
            for plugin_id in required:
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
                with self._lock:
                    attached = (decl.full_name, plugin_id) in self._required
                if age > ALARM_LAG_MS and attached:
                    lag_reason = f"{plugin_id} is {age // 1000}s behind on {decl.full_name}"
                bytes_held = store.bytes_after(decl.full_name, row[0])
                held.append((bytes_held, decl.full_name, plugin_id, store))
            self._prune_lane_outbox(store, decl.full_name)
        total = sum(s.total_bytes() for s in stores)
        for bytes_held, lane, plugin_id, store in sorted(held, reverse=True):
            if total <= CAP_BYTES:
                break
            self._expire(store, lane, plugin_id, f"queue over the {CAP_BYTES // MiB} MB cap")
            self._prune_lane_outbox(store, lane)
            total = sum(s.total_bytes() for s in stores)
        reason = None
        if total > ALARM_BYTES:
            reason = f"{total // MiB} MB undelivered (alarm at {ALARM_BYTES // MiB} MB)"
        elif lag_reason:
            reason = lag_reason
        self._set_alarm(reason, total)

    def _expire(self, store: q.Store, lane: str, plugin_id: str, why: str) -> None:
        _epoch, head_seq = store.head(lane)
        with self._lock:
            sub = self._required.get((lane, plugin_id))
            if sub is not None:
                sub.expired = True
                sub.resync_seq = max(sub.resync_seq, head_seq)
        store.set_ack(lane, plugin_id, head_seq, "expired", self._clock())
        self._drain_nexus_consumer(self._req_consumer_name(plugin_id, lane), lane)
        logger.warning(
            "bus ALARM expired subscriber=%s lane=%s (%s); it resyncs from the tables",
            plugin_id,
            lane,
            why,
        )
        self._set_core_bus(
            "bus.expired",
            f"expired:{lane}:{plugin_id}",
            {"lane": lane, "subscriber": plugin_id, "why": why},
        )
        if sub is None:
            return
        if sub.on_gap is not None:
            try:
                sub.on_gap("expired")
            except Exception:
                logger.exception(
                    "bus on_gap failed for %s; it stays expired until it subscribes again",
                    plugin_id,
                )
            else:
                with self._lock:
                    if self._required.get((lane, plugin_id)) is sub:
                        sub.resync_seq = max(sub.resync_seq, head_seq)
                        sub.expired = False
                store.set_ack(lane, plugin_id, head_seq, "active", None)
                return
        logger.warning("bus detached expired subscriber %s on %s until it subscribes again", plugin_id, lane)
        with self._lock:
            if self._required.get((lane, plugin_id)) is sub:
                del self._required[(lane, plugin_id)]

    def _set_alarm(self, reason: str | None, total: int) -> None:
        with self._lock:
            if reason == self._alarm_reason:
                return
            previous, self._alarm_reason = self._alarm_reason, reason
        if reason:
            logger.warning("bus ALARM %s", reason)
        elif previous:
            logger.info("bus alarm cleared (%d bytes undelivered)", total)
        self._set_core_bus(
            "bus.alarm",
            "alarm",
            {"on": bool(reason), "reason": reason, "undeliveredBytes": total},
        )

    # ---------------------------------------------------------------- status
    def status(self) -> dict[str, Any]:
        now = self._clock()
        lanes = []
        for decl in self.registry.lanes():
            with self._lock:
                live_count = len([s for s in self._live.get(decl.full_name, []) if s.alive])
                snap = self._now.get(decl.full_name) if decl.kind == "now" else None
                snap_seq = snap.seq if snap else 0
                snap_keys = len(snap.values) if snap else 0
            entry: dict[str, Any] = {
                "lane": decl.full_name,
                "kind": decl.kind,
                "owner": decl.plugin_id,
                "live": live_count,
            }
            if decl.kind == "now":
                entry.update({"headSeq": snap_seq, "keys": snap_keys})
            else:
                store = self._store_for(decl)
                _epoch, head_seq = store.head(decl.full_name)
                stats = {s[0]: s for s in store.lane_stats()}.get(decl.full_name)
                subs = []
                for plugin_id in self.registry.required_subscribers(decl.full_name):
                    row = store.ack_row(decl.full_name, plugin_id)
                    pending = store.rows_after(decl.full_name, row[0], limit=1) if row else []
                    with self._lock:
                        attached = (decl.full_name, plugin_id) in self._required
                    subs.append(
                        {
                            "subscriber": plugin_id,
                            "ackedSeq": row[0] if row else None,
                            "state": row[1] if row else "new",
                            "attached": attached,
                            "oldestUnackedMs": (now - pending[0][3]) if pending else 0,
                        }
                    )
                entry.update(
                    {
                        "headSeq": head_seq,
                        "forwardedSeq": store.forwarded_seq(decl.full_name),
                        "depth": stats[1] if stats else 0,
                        "bytes": stats[2] if stats else 0,
                        "required": subs,
                    }
                )
            lanes.append(entry)
        with self._stores_lock:
            stores = list(self._stores.values())
        total = sum(s.total_bytes() for s in stores)
        outbox_pending = sum(s.outbox_pending_count() for s in stores)
        with self._lock:
            alarm = self._alarm_reason
            connected = self._nexus_connected
        return {
            "device": self.device,
            "undeliveredBytes": total,
            "capBytes": CAP_BYTES,
            "alarm": alarm,
            "refusals": dict(self._refusals),
            "transport": {
                "kind": self._transport.kind,
                "connected": connected,
                "outboxPending": outbox_pending,
            },
            "lanes": lanes,
        }

    # ----------------------------------------------------------------- log
    def _log(self, env: Envelope, outcome: str) -> None:
        logger.info("bus event %s outcome=%s", env.log_fields(), outcome)

    # ------------------------------------------------------- background workers
    @property
    def nudge_path(self) -> Path:
        return self.data_root / "bus" / "nudge.sock"

    def _spawn_required_sub_thread(self, sub: _RequiredSub) -> None:
        with self._workers_lock:
            if not self._started or self._stop.is_set():
                return
            if sub.thread is not None and sub.thread.is_alive():
                return
            run_gen = self._run_gen
            thread = threading.Thread(
                target=self._required_sub_loop,
                args=(sub, run_gen),
                name=f"lens-bus-req:{sub.plugin_id}:{sub.lane}",
                daemon=True,
            )
            sub.thread = thread
            thread.start()

    def _spawn_live_sub_thread(self, sub: _LiveSub) -> None:
        with self._workers_lock:
            if not self._started or self._stop.is_set():
                return
            if sub.thread is not None and sub.thread.is_alive():
                return
            run_gen = self._run_gen
            thread = threading.Thread(
                target=self._live_sub_loop,
                args=(sub, run_gen),
                name=f"lens-bus-live-sub:{sub.owner}:{sub.lane}",
                daemon=True,
            )
            sub.thread = thread
            thread.start()

    def start(self) -> None:
        """App process: start outbox forwarder, Nexus live consumer puller,
        per-subscriber workers, cross-process nudge listener, and maintenance."""
        with self._workers_lock:
            if self._started:
                return
            self._close_pending = False
            self._stop.clear()
            self._run_gen += 1
            run_gen = self._run_gen
            self._started = True
            self._delivery = "thread"
            alive = {t.name: t for t in self._threads if t.is_alive()}
            specs = [
                ("lens-bus-local", self._local_loop),
                ("lens-bus-forwarder", self._forwarder_loop),
                ("lens-bus-live-pull", self._live_pull_loop),
                ("lens-bus-nudge", self._listen),
                ("lens-bus-maintain", self._maintain),
            ]
            new_threads: list[threading.Thread] = []
            managed: list[threading.Thread] = []
            for tname, target in specs:
                existing = alive.get(tname)
                if existing is not None:
                    managed.append(existing)
                else:
                    t = threading.Thread(target=target, args=(run_gen,), name=tname, daemon=True)
                    managed.append(t)
                    new_threads.append(t)
            self._threads = managed
        for thread in new_threads:
            thread.start()
        with self._lock:
            req_subs = list(self._required.values())
            live_subs = [s for lst in self._live.values() for s in lst if s.alive]
        for sub in req_subs:
            self._spawn_required_sub_thread(sub)
        for sub in live_subs:
            self._spawn_live_sub_thread(sub)
        # Immediately drain any outbox rows written before startup / across crash.
        self._local_wake.set()
        self._forward_wake.set()
        self._live_wake.set()

    def stop(self, *, timeout: float = 2.0) -> None:
        with self._workers_lock:
            self._stop.set()
            self._started = False
            self._delivery = "none"
            shared = list(self._threads)
        self._local_wake.set()
        self._forward_wake.set()
        self._live_wake.set()
        with self._lock:
            req_subs = list(self._required.values())
            live_subs = [s for lst in self._live.values() for s in lst]
        for sub in req_subs:
            sub.wake.set()
        for sub in live_subs:
            sub.inbox_wake.set()
        try:
            nudge(self.data_root)
        except OSError:
            pass
        for thread in shared:
            thread.join(timeout=timeout)
        for sub in req_subs:
            t = sub.thread
            if t is not None:
                t.join(timeout=timeout)
                if not t.is_alive() and sub.thread is t:
                    sub.thread = None
        for sub in live_subs:
            t = sub.thread
            if t is not None:
                t.join(timeout=timeout)
                if not t.is_alive() and sub.thread is t:
                    sub.thread = None
        with self._workers_lock:
            self._threads = [t for t in shared if t.is_alive()]

    def _local_loop(self, run_gen: int) -> None:
        """Woken by each write. A thread of its own: a slow or missing Nexus holds up the forwarder."""
        while not self._stop.is_set() and self._run_gen == run_gen:
            self._local_wake.wait()
            self._local_wake.clear()
            if self._stop.is_set() or self._run_gen != run_gen:
                break
            for lane in self._active_live_lanes():
                try:
                    self._deliver_local(lane)
                except Exception:
                    logger.exception("bus local delivery failed on %s", lane)

    def _forwarder_loop(self, run_gen: int) -> None:
        backoff = FORWARD_POLL_INTERVAL_S
        while not self._stop.is_set() and self._run_gen == run_gen:
            self._forward_wake.wait(backoff)
            if self._stop.is_set() or self._run_gen != run_gen:
                break
            self._forward_wake.clear()
            any_forwarded = False
            nexus_down = False
            for decl in self.registry.lanes():
                if decl.kind != "event":
                    continue
                try:
                    sent = self._forward_lane_outbox(decl)
                    if sent > 0:
                        any_forwarded = True
                        if self._has_live_subscribers(decl.full_name):
                            self._live_wake.set()
                        with self._lock:
                            for (l, _p), sub in self._required.items():
                                if l == decl.full_name:
                                    sub.wake.set()
                    store = self._store_for(decl)
                    if store.outbox_pending_count(decl.full_name) > 0:
                        nexus_down = True
                    else:
                        self._prune_lane_outbox(store, decl.full_name)
                except Exception:
                    logger.exception("bus outbox forward pass failed on %s", decl.full_name)
            if nexus_down:
                backoff = min(2.0, max(FORWARD_POLL_INTERVAL_S, backoff * 1.5))
            else:
                backoff = FORWARD_POLL_INTERVAL_S
            if any_forwarded and self._active_live_lanes():
                self._live_wake.set()

    def _live_pull_loop(self, run_gen: int) -> None:
        idle_wait = CONSUMER_IDLE_MIN_S
        while not self._stop.is_set() and self._run_gen == run_gen:
            if not self._active_live_lanes():
                # No live subscribers attached: do not call bus.receive while idle.
                self._live_wake.wait(CONSUMER_IDLE_MAX_S)
                if self._stop.is_set() or self._run_gen != run_gen:
                    break
                self._live_wake.clear()
                idle_wait = CONSUMER_IDLE_MIN_S
                continue
            woke = self._live_wake.wait(idle_wait)
            if self._stop.is_set() or self._run_gen != run_gen:
                break
            self._live_wake.clear()
            if woke:
                idle_wait = CONSUMER_IDLE_MIN_S
            try:
                pulled_any = False
                while not self._stop.is_set() and self._run_gen == run_gen:
                    if self._pull_live_once(None) == 0:
                        break
                    pulled_any = True
                if pulled_any:
                    idle_wait = CONSUMER_IDLE_MIN_S
                else:
                    idle_wait = min(CONSUMER_IDLE_MAX_S, idle_wait * CONSUMER_IDLE_BACKOFF_FACTOR)
            except Exception:
                logger.exception("bus live pull pass failed")
                idle_wait = min(CONSUMER_IDLE_MAX_S, idle_wait * CONSUMER_IDLE_BACKOFF_FACTOR)

    def _maybe_finish_deferred_close(self, exiting: threading.Thread) -> None:
        should_close = False
        with self._workers_lock:
            if not self._close_pending:
                return
            any_shared = any(t is not exiting and t.is_alive() for t in self._threads)
        if any_shared:
            return
        with self._lock:
            any_req = any(
                s.thread is not None and s.thread is not exiting and s.thread.is_alive()
                for s in self._required.values()
            )
            any_live = any(
                s.thread is not None and s.thread is not exiting and s.thread.is_alive()
                for lst in self._live.values()
                for s in lst
            )
        if any_req or any_live:
            return
        with self._workers_lock:
            if self._close_pending:
                self._close_pending = False
                should_close = True
        if should_close:
            self._close_stores_now()

    def _live_sub_loop(self, sub: _LiveSub, run_gen: int) -> None:
        try:
            while not self._stop.is_set() and self._run_gen == run_gen and sub.alive:
                sub.inbox_wake.wait(0.25)
                if self._stop.is_set() or self._run_gen != run_gen or not sub.alive:
                    break
                sub.inbox_wake.clear()
                while sub.alive and not self._stop.is_set() and self._run_gen == run_gen:
                    with sub.inbox_lock:
                        if not sub.inbox:
                            break
                        env, size = sub.inbox.popleft()
                        sub.inbox_bytes = max(0, sub.inbox_bytes - size)
                    if not self._is_fresh_for_live(sub, env):
                        continue
                    try:
                        sub.handler(env)
                    except Exception:
                        logger.exception("bus live subscriber %s failed on %s", sub.owner, sub.lane)
                        self._evict(sub, env.seq, "handler failed")
                        break
                    self._advance_live_cursor(sub, env)
        finally:
            current = threading.current_thread()
            if sub.thread is current:
                sub.thread = None
            self._maybe_finish_deferred_close(current)

    def _required_sub_loop(self, sub: _RequiredSub, run_gen: int) -> None:
        idle_wait = CONSUMER_IDLE_MIN_S
        try:
            while not self._stop.is_set() and self._run_gen == run_gen and not sub.expired:
                now_mono = time.monotonic()
                if sub.next_retry_at > now_mono:
                    # Honor exponential nack backoff even if nudged early.
                    self._stop.wait(sub.next_retry_at - now_mono)
                    if self._stop.is_set() or self._run_gen != run_gen or sub.expired:
                        break
                    sub.wake.clear()
                else:
                    woke = sub.wake.wait(idle_wait)
                    if self._stop.is_set() or self._run_gen != run_gen or sub.expired:
                        break
                    sub.wake.clear()
                    if woke:
                        idle_wait = CONSUMER_IDLE_MIN_S
                try:
                    pulled_any = False
                    while not self._stop.is_set() and self._run_gen == run_gen and not sub.expired:
                        if self._pull_required_once(sub.lane, sub.plugin_id) == 0:
                            break
                        pulled_any = True
                    if pulled_any:
                        idle_wait = CONSUMER_IDLE_MIN_S
                    else:
                        idle_wait = min(CONSUMER_IDLE_MAX_S, idle_wait * CONSUMER_IDLE_BACKOFF_FACTOR)
                except Exception:
                    logger.exception("bus required subscriber loop failed for %s on %s", sub.plugin_id, sub.lane)
                    idle_wait = min(CONSUMER_IDLE_MAX_S, idle_wait * CONSUMER_IDLE_BACKOFF_FACTOR)
        finally:
            current = threading.current_thread()
            if sub.thread is current:
                sub.thread = None
            self._maybe_finish_deferred_close(current)

    def _listen(self, run_gen: int | None = None) -> None:
        af_unix = getattr(socket, "AF_UNIX", None)
        if af_unix is None:
            return
        path = self.nudge_path
        path.parent.mkdir(parents=True, exist_ok=True)
        try:
            path.unlink()
        except FileNotFoundError:
            pass
        sock = socket.socket(af_unix, socket.SOCK_DGRAM)
        try:
            sock.bind(str(path))
            os.chmod(path, 0o600)
            sock.settimeout(1.0)
            while not self._stop.is_set() and (run_gen is None or self._run_gen == run_gen):
                try:
                    sock.recv(64)
                except socket.timeout:
                    continue
                if self._stop.is_set() or (run_gen is not None and self._run_gen != run_gen):
                    break
                self._local_wake.set()
                self._forward_wake.set()
                if self._active_live_lanes():
                    self._live_wake.set()
                with self._lock:
                    req_subs = list(self._required.values())
                for req_sub in req_subs:
                    req_sub.wake.set()
        except OSError as exc:
            logger.error("[bus.nudge.listener_failed] bus nudge listener failed on %s: %s", path, exc)
        finally:
            sock.close()
            try:
                path.unlink()
            except OSError:
                pass

    def _maintain(self, run_gen: int | None = None) -> None:
        while not self._stop.wait(MAINTENANCE_INTERVAL_S):
            if run_gen is not None and self._run_gen != run_gen:
                break
            try:
                self._local_wake.set()
                self._forward_wake.set()
                self._enforce_limits_unlocked()
            except Exception:
                logger.exception("bus maintenance pass failed")
            try:
                self.log_lane_state()
            except Exception:
                logger.exception("bus lane state log failed")

    def log_lane_state(self) -> None:
        """Lane state at a glance, as one ordinary log line (ids and counts only)."""
        status = self.status()
        parts = []
        for entry in status["lanes"]:
            if entry["kind"] == "event":
                lag = max((s["oldestUnackedMs"] for s in entry.get("required", [])), default=0)
                parts.append(
                    f"{entry['lane']} head={entry['headSeq']} depth={entry['depth']} "
                    f"lagMs={lag} live={entry['live']}"
                )
            else:
                parts.append(
                    f"{entry['lane']} head={entry['headSeq']} keys={entry['keys']} live={entry['live']}"
                )
        line = (
            f"undelivered={status['undeliveredBytes']}B alarm={status['alarm'] or '-'} "
            f"refusals={sum(status['refusals'].values())} | " + "; ".join(parts)
        )
        if line == getattr(self, "_last_lane_state", None):
            return
        self._last_lane_state = line
        logger.info("bus lanes %s", line)

    def _close_stores_now(self) -> None:
        with self._stores_lock:
            stores = list(self._stores.values())
            self._stores.clear()
            self._lane_store.clear()
            self._explicit_stores.clear()
        for store in stores:
            store.close()
        if self._owns_transport:
            self._transport.close()

    def close(self, *, stop_timeout: float = 2.0) -> None:
        self.stop(timeout=stop_timeout)
        with self._workers_lock:
            any_alive = any(t.is_alive() for t in self._threads)
        with self._lock:
            if not any_alive:
                any_alive = any(
                    s.thread is not None and s.thread.is_alive() for s in self._required.values()
                ) or any(
                    s.thread is not None and s.thread.is_alive()
                    for lst in self._live.values()
                    for s in lst
                )
        if any_alive:
            self._close_pending = True
            logger.warning("bus close deferring store shutdown while subscriber thread(s) unwind")
            return
        self._close_stores_now()


from lens.bus.nudge import nudge  # noqa: F401 — re-exported for callers
