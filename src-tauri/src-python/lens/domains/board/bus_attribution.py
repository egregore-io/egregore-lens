"""Event-driven board tool attribution consumer over the Nexus bus.

Consumes minimized, terminal-only git tool attribution events published once by
`nexus-pact-recorder` on the restricted `pact.tool_events` channel, settling
only successfully ingested deliveries via `bus.ack` (`ids: [id]`) and persisting
only the daemon's authoritative contiguous watermark in `board_meta`.

Zero periodic polling on idle: `BoardToolBusWatcher` performs a single startup
drain and then blocks on a local 0600 Unix datagram wake socket pushed by the
Nexus daemon whenever `bus.send` delivers to `pact.tool_events`.
"""
from __future__ import annotations

import base64
import errno
import json
import logging
import os
import select
import socket
import stat
import struct
import threading
import time
import uuid
from pathlib import Path
from typing import Any

from lens import program_identity
from lens.domains.board import attribution as board_attribution
from lens.stores.board_schema import ensure_board_schema

logger = logging.getLogger(__name__)

PACT_TOOL_EVENTS_CHANNEL = "pact.tool_events"
BOARD_TOOL_BUS_CONSUMER = "lens-board-attribution"
BOARD_TOOL_BUS_CURSOR_KEY = "board_pact_tool_bus_cursor"
BOARD_TOOL_BUS_RECOVERY_UNTIL_KEY = "board_pact_tool_bus_recovery_until_ms"
PACT_TOOL_EVENTS_WAKE_SOCK = "pact-tool-events-wake.sock"

_IPC_MAX_FRAME_BYTES = 16 * 1024 * 1024
_IPC_TIMEOUT_S = 1.5
_DEFAULT_RECEIVE_LIMIT = 100
_MAX_BATCHES_PER_DRAIN = 10
_DEFAULT_LEASE_MS = 30_000
_RETRY_BACKOFF_INITIAL_S = 0.5
_RETRY_BACKOFF_MAX_S = 15.0

_SUBSCRIBED_LOCK = threading.Lock()
_SUBSCRIBED_ENDPOINTS: set[tuple[str, str]] = set()


def _resolve_nexus_home(nexus_home: Path | None = None) -> Path:
    if nexus_home is not None:
        return nexus_home
    env_home = os.environ.get("NEXUS_HOME", "").strip()
    if env_home:
        return Path(env_home)
    return Path.home() / ".nexus"


def _read_daemon_ipc_endpoint(nexus_home: Path) -> tuple[str, str, str] | None:
    manifest_path = nexus_home / "daemon-ipc-endpoint.json"
    try:
        raw = manifest_path.read_bytes()
        if not raw or len(raw) > 8193:
            return None
        entry = json.loads(raw.decode("utf-8"))
        if not isinstance(entry, dict) or entry.get("version") != 1:
            return None
        sock_path = entry.get("path")
        token = entry.get("token")
        boot_id = entry.get("daemonBootId")
        if not (
            isinstance(sock_path, str)
            and sock_path.strip()
            and isinstance(token, str)
            and token.strip()
            and isinstance(boot_id, str)
            and boot_id.strip()
        ):
            return None
        return sock_path.strip(), token.strip(), boot_id.strip()
    except (OSError, ValueError, UnicodeDecodeError):
        return None


def _recv_exact(sock: socket.socket, n: int) -> bytes:
    buf = bytearray()
    while len(buf) < n:
        chunk = sock.recv(n - len(buf))
        if not chunk:
            raise EOFError("unexpected EOF reading daemon IPC frame")
        buf.extend(chunk)
    return bytes(buf)


def _call_daemon_bus_query(
    sock_path: str,
    ipc_token: str,
    method: str,
    params: dict[str, Any],
    *,
    nexus_home: Path | None = None,
    timeout: float = _IPC_TIMEOUT_S,
) -> dict[str, Any] | None:
    af_unix = getattr(socket, "AF_UNIX", None)
    if af_unix is None:
        return None
    request_id = str(uuid.uuid4())
    try:
        caller = program_identity.ipc_auth(nexus_home)
    except program_identity.ProgramIdentityError:
        return None
    req_payload = {
        "version": 1,
        "requestId": request_id,
        "token": ipc_token,
        "caller": caller,
        "call": {
            "mode": "query",
            "method": method,
            "params": params,
        },
    }
    encoded = json.dumps(req_payload, separators=(",", ":")).encode("utf-8")
    if len(encoded) > _IPC_MAX_FRAME_BYTES:
        return None
    frame = struct.pack(">I", len(encoded)) + encoded
    try:
        with socket.socket(af_unix, socket.SOCK_STREAM) as sock:
            sock.settimeout(timeout)
            sock.connect(sock_path)
            sock.sendall(frame)
            (resp_len,) = struct.unpack(">I", _recv_exact(sock, 4))
            if resp_len <= 0 or resp_len > _IPC_MAX_FRAME_BYTES:
                return None
            resp = json.loads(_recv_exact(sock, resp_len).decode("utf-8"))
    except (OSError, ValueError, EOFError):
        return None

    if (
        not isinstance(resp, dict)
        or resp.get("version") != 1
        or resp.get("requestId") != request_id
        or resp.get("error") is not None
    ):
        return None
    result = resp.get("result")
    return result if isinstance(result, dict) else None


def _load_meta_int(key: str) -> int:
    conn = board_attribution._connect_ui_cache_db()
    try:
        ensure_board_schema(conn)
        row = conn.execute(
            "SELECT value FROM board_meta WHERE key = ? LIMIT 1",
            (key,),
        ).fetchone()
        if row is None:
            return 0
        try:
            return max(0, int(row[0]))
        except (TypeError, ValueError):
            return 0
    finally:
        conn.close()


def _save_meta_int(key: str, value: int) -> None:
    conn = board_attribution._connect_ui_cache_db()
    try:
        ensure_board_schema(conn)
        conn.execute("BEGIN IMMEDIATE")
        conn.execute(
            """
            INSERT INTO board_meta (key, value, updated_at)
            VALUES (?, ?, ?)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
            """,
            (key, str(max(0, int(value))), time.time()),
        )
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def _load_cursor() -> int:
    return _load_meta_int(BOARD_TOOL_BUS_CURSOR_KEY)


def _save_cursor(cursor: int) -> None:
    _save_meta_int(BOARD_TOOL_BUS_CURSOR_KEY, cursor)


def _load_recovery_until_ms() -> int:
    return _load_meta_int(BOARD_TOOL_BUS_RECOVERY_UNTIL_KEY)


def _save_recovery_until_ms(deadline_ms: int) -> None:
    _save_meta_int(BOARD_TOOL_BUS_RECOVERY_UNTIL_KEY, deadline_ms)


def _ensure_subscribed(sock_path: str, ipc_token: str, boot_id: str, home: Path) -> bool:
    key = (sock_path, boot_id)
    with _SUBSCRIBED_LOCK:
        if key in _SUBSCRIBED_ENDPOINTS:
            return True
    reg = _call_daemon_bus_query(
        sock_path,
        ipc_token,
        "bus.register",
        {"name": BOARD_TOOL_BUS_CONSUMER},
        nexus_home=home,
    )
    if reg is None:
        return False
    created = _call_daemon_bus_query(
        sock_path,
        ipc_token,
        "bus.create",
        {"channel": PACT_TOOL_EVENTS_CHANNEL, "channelType": "normal"},
        nexus_home=home,
    )
    if created is None:
        return False
    sub = _call_daemon_bus_query(
        sock_path,
        ipc_token,
        "bus.subscribe",
        {"channel": PACT_TOOL_EVENTS_CHANNEL, "name": BOARD_TOOL_BUS_CONSUMER},
        nexus_home=home,
    )
    if sub is None:
        return False
    with _SUBSCRIBED_LOCK:
        _SUBSCRIBED_ENDPOINTS.add(key)
    return True


def _decode_and_validate_delivery_envelope(delivery: dict[str, Any]) -> dict[str, Any] | None:
    """Decode and strictly validate a `pact.tool_events` delivery envelope.

    Rejects malformed base64/JSON and forged/unexpected schemas so they are
    never ingested or silently acknowledged.
    """
    raw_payload = delivery.get("payload")
    if isinstance(raw_payload, dict):
        env = raw_payload
    elif isinstance(raw_payload, str) and raw_payload.strip():
        try:
            decoded = base64.b64decode(raw_payload.encode("ascii"), validate=True)
            parsed = json.loads(decoded.decode("utf-8"))
        except (ValueError, UnicodeDecodeError):
            return None
        if not isinstance(parsed, dict):
            return None
        env = parsed
    else:
        return None

    if env.get("schemaVersion") != 1:
        return None
    if env.get("source") != "pact.bus":
        return None
    if env.get("kind") != "cmd.exec":
        return None
    for req_key in ("idempotencyKey", "agentId", "sessionId"):
        val = env.get(req_key)
        if not isinstance(val, str) or not val.strip():
            return None
    payload = env.get("payload")
    if not isinstance(payload, dict):
        return None
    cmd = payload.get("command")
    if not isinstance(cmd, str) or not cmd.strip():
        return None
    return env


def _release_unsettled_suffix(
    sock_path: str,
    ipc_token: str,
    unsettled: list[dict[str, Any]],
    fallback_now_ms: int,
    *,
    home: Path,
    lease_ms: int = _DEFAULT_LEASE_MS,
) -> tuple[bool, int]:
    """Attempt to `bus.nack` all unsettled deliveries (current + suffix) so they don't sit
    trapped under a lease. Returns `(all_nacked, max_lease_until_ms)`."""
    ids = [
        str(d.get("id")).strip()
        for d in unsettled
        if isinstance(d, dict) and isinstance(d.get("id"), str) and str(d.get("id")).strip()
    ]
    explicit_max = 0
    for d in unsettled:
        if isinstance(d, dict):
            lu = d.get("leaseUntil")
            if isinstance(lu, int) and lu > explicit_max:
                explicit_max = lu
    max_lease_until = explicit_max if explicit_max > 0 else (fallback_now_ms + max(50, int(lease_ms)))
    if not ids:
        return True, 0
    all_nacked = True
    for i in range(0, len(ids), 100):
        chunk = ids[i : i + 100]
        resp = _call_daemon_bus_query(
            sock_path,
            ipc_token,
            "bus.nack",
            {"ids": chunk, "name": BOARD_TOOL_BUS_CONSUMER},
            nexus_home=home,
        )
        if not isinstance(resp, dict) or int(resp.get("count") or 0) < len(chunk):
            all_nacked = False
    return all_nacked, max_lease_until


def drain_pact_tool_bus_events(
    *,
    nexus_home: Path | None = None,
    limit: int = _DEFAULT_RECEIVE_LIMIT,
    max_batches: int = _MAX_BATCHES_PER_DRAIN,
    now_ms: int | None = None,
    lease_ms: int = _DEFAULT_LEASE_MS,
) -> dict[str, Any]:
    """Consume pending tool attribution events from `pact.tool_events` using lease semantics.

    - Calls `bus.receive` (normal channel leases; does not pass ignored input cursor).
    - Loops across pages (including byte-limited short pages) until an empty page or `max_batches`;
      sets `hasMore=True` whenever the last batch was non-empty so the watcher continues without sleeping.
    - Rejects malformed/forged deliveries without ACKing them or advancing the watermark.
    - Settles ONLY successfully ingested IDs via `bus.ack` (`ids: [delivery_id]`).
    - Verifies `ack.count == 1` and persists ONLY the daemon's authoritative contiguous `cursor`.
    - On ingest or ACK failure, releases the unsettled current + suffix deliveries via `bus.nack`
      and persists a durable recovery deadline across empty pages / restarts if any lease remains held.
    """
    eff_now_ms = int(now_ms) if now_ms is not None else int(time.time() * 1000)
    eff_lease_ms = max(50, int(lease_ms))
    home = _resolve_nexus_home(nexus_home)
    endpoint = _read_daemon_ipc_endpoint(home)
    if endpoint is None:
        return {
            "available": False,
            "consumed": 0,
            "attributed": 0,
            "deduped": 0,
            "rejected": 0,
            "ackFailed": 0,
            "hadError": False,
            "hasMore": False,
            "recoveryUntilMs": _load_recovery_until_ms(),
            "cursor": _load_cursor(),
        }
    sock_path, ipc_token, boot_id = endpoint
    if not _ensure_subscribed(sock_path, ipc_token, boot_id, home):
        return {
            "available": False,
            "consumed": 0,
            "attributed": 0,
            "deduped": 0,
            "rejected": 0,
            "ackFailed": 0,
            "hadError": False,
            "hasMore": False,
            "recoveryUntilMs": _load_recovery_until_ms(),
            "cursor": _load_cursor(),
        }

    cursor = _load_cursor()
    recovery_until_ms = _load_recovery_until_ms()
    consumed = 0
    attributed = 0
    deduped = 0
    rejected = 0
    ack_failed = 0
    had_error = False
    has_more = False
    batch_limit = max(1, int(limit))
    max_b = max(1, int(max_batches))

    last_receive_started_ms = 0
    for batch_idx in range(max_b):
        receive_started_ms = int(time.time() * 1000)
        last_receive_started_ms = receive_started_ms
        page = _call_daemon_bus_query(
            sock_path,
            ipc_token,
            "bus.receive",
            {
                "channel": PACT_TOOL_EVENTS_CHANNEL,
                "name": BOARD_TOOL_BUS_CONSUMER,
                "limit": batch_limit,
                "leaseMs": eff_lease_ms,
            },
            nexus_home=home,
        )
        if page is None:
            # Anchor recovery deadline to failure detection time (AFTER the call returned),
            # never drain start time, because the daemon may have committed a lease right
            # before the reply timed out or dropped.
            detected_ms = int(time.time() * 1000)
            lease_deadline = detected_ms + eff_lease_ms
            if lease_deadline > recovery_until_ms:
                recovery_until_ms = lease_deadline
                try:
                    _save_recovery_until_ms(recovery_until_ms)
                except Exception:  # noqa: BLE001
                    pass
            had_error = True
            break
        deliveries = page.get("deliveries")
        if not isinstance(deliveries, list) or not deliveries:
            # Empty page: clear durable recovery deadline ONLY when this clean empty receive
            # started strictly AFTER the recovery deadline (guaranteeing any prior lease expired).
            if recovery_until_ms > 0 and receive_started_ms > recovery_until_ms:
                recovery_until_ms = 0
                _save_recovery_until_ms(0)
            break

        batch_stopped = False
        for idx, delivery in enumerate(deliveries):
            if not isinstance(delivery, dict):
                rejected += 1
                had_error = True
                continue
            delivery_id = delivery.get("id")
            if not isinstance(delivery_id, str) or not delivery_id.strip():
                rejected += 1
                had_error = True
                continue
            delivery_id = delivery_id.strip()

            env = _decode_and_validate_delivery_envelope(delivery)
            if env is None:
                logger.warning(
                    "[board.bus_attribution.malformed_delivery] rejecting delivery=%s without ack",
                    delivery_id,
                )
                rejected += 1
                had_error = True
                continue

            try:
                res = board_attribution.ingest_event(env)
            except Exception as exc:  # noqa: BLE001
                logger.warning(
                    "[board.bus_attribution.ingest_failed] delivery=%s err=%s",
                    delivery_id,
                    exc,
                )
                all_nacked, max_lease_until = _release_unsettled_suffix(
                    sock_path, ipc_token, deliveries[idx:], int(time.time() * 1000), home=home, lease_ms=eff_lease_ms
                )
                if not all_nacked and max_lease_until > recovery_until_ms:
                    recovery_until_ms = max_lease_until
                    _save_recovery_until_ms(recovery_until_ms)
                had_error = True
                batch_stopped = True
                break

            ack_resp = _call_daemon_bus_query(
                sock_path,
                ipc_token,
                "bus.ack",
                {"ids": [delivery_id], "name": BOARD_TOOL_BUS_CONSUMER},
                nexus_home=home,
            )
            if (
                not isinstance(ack_resp, dict)
                or ack_resp.get("count") != 1
                or not isinstance(ack_resp.get("cursor"), int)
            ):
                logger.warning(
                    "[board.bus_attribution.ack_failed] delivery=%s resp=%r",
                    delivery_id,
                    ack_resp,
                )
                all_nacked, max_lease_until = _release_unsettled_suffix(
                    sock_path, ipc_token, deliveries[idx:], int(time.time() * 1000), home=home, lease_ms=eff_lease_ms
                )
                if not all_nacked and max_lease_until > recovery_until_ms:
                    recovery_until_ms = max_lease_until
                    _save_recovery_until_ms(recovery_until_ms)
                ack_failed += 1
                had_error = True
                batch_stopped = True
                break

            consumed += 1
            if res.get("attributed"):
                attributed += 1
            if res.get("deduped"):
                deduped += 1

            auth_cursor = int(ack_resp["cursor"])
            if auth_cursor > cursor:
                cursor = auth_cursor
                try:
                    _save_cursor(cursor)
                except Exception as exc:  # noqa: BLE001
                    logger.warning(
                        "[board.bus_attribution.cursor_save_failed] delivery=%s err=%s",
                        delivery_id,
                        exc,
                    )
                    all_nacked, max_lease_until = _release_unsettled_suffix(
                        sock_path, ipc_token, deliveries[idx + 1 :], int(time.time() * 1000), home=home, lease_ms=eff_lease_ms
                    )
                    if not all_nacked and max_lease_until > recovery_until_ms:
                        recovery_until_ms = max_lease_until
                    had_error = True
                    batch_stopped = True
                    break

        if batch_stopped:
            break
        # Continue until an empty page is observed (handles byte-limited short pages AND full pages).
        if batch_idx == max_b - 1:
            has_more = True

    return {
        "available": True,
        "consumed": consumed,
        "attributed": attributed,
        "deduped": deduped,
        "rejected": rejected,
        "ackFailed": ack_failed,
        "hadError": had_error,
        "hasMore": has_more,
        "recoveryUntilMs": recovery_until_ms,
        "receiveStartedMs": last_receive_started_ms,
        "cursor": cursor,
    }


def _bind_wake_socket(wake_path: Path) -> tuple[socket.socket | None, tuple[int, int] | None]:
    """Bind a private 0600 Unix datagram wake socket without ever unlinking non-sockets.

    Returns `(sock, (st_dev, st_ino))` on success so cleanup only unlinks the exact socket
    inode created by this listener.
    """
    af_unix = getattr(socket, "AF_UNIX", None)
    if af_unix is None:
        return None, None
    try:
        wake_path.parent.mkdir(parents=True, exist_ok=True)
        try:
            st = os.lstat(wake_path)
            if stat.S_ISLNK(st.st_mode) or not stat.S_ISSOCK(st.st_mode):
                logger.warning(
                    "[board.bus_attribution.wake_path_refused] refusing non-socket path %s",
                    wake_path,
                )
                return None, None
            wake_path.unlink()
        except FileNotFoundError:
            pass
        sock = socket.socket(af_unix, socket.SOCK_DGRAM)
        try:
            sock.bind(str(wake_path))
            os.chmod(wake_path, 0o600)
            sock.setblocking(False)
            bound_st = os.lstat(wake_path)
            if stat.S_ISLNK(bound_st.st_mode) or not stat.S_ISSOCK(bound_st.st_mode):
                sock.close()
                return None, None
            return sock, (bound_st.st_dev, bound_st.st_ino)
        except OSError:
            sock.close()
            raise
    except OSError as exc:
        logger.warning("[board.bus_attribution.wake_bind_failed] %s: %s", wake_path, exc)
        return None, None


class BoardToolBusWatcher:
    """Push-wake + startup/reconnect drain listener for `pact.tool_events`.

    Zero periodic polling when idle: after the initial startup drain, blocks on
    `select.select()` waiting for a Unix datagram push wake from the Nexus daemon
    or an explicit reconnect/stop signal. Continues immediately when `hasMore` is
    set, and retains a durable recovery deadline whenever leases remain unsettled.
    """

    def __init__(
        self,
        *,
        nexus_home: Path | None = None,
        retry_initial_s: float = _RETRY_BACKOFF_INITIAL_S,
        retry_max_s: float = _RETRY_BACKOFF_MAX_S,
        limit: int = _DEFAULT_RECEIVE_LIMIT,
        max_batches: int = _MAX_BATCHES_PER_DRAIN,
        lease_ms: int = _DEFAULT_LEASE_MS,
        startup_lease_recovery_s: float | None = None,
    ) -> None:
        self._nexus_home = nexus_home
        self._retry_initial_s = max(0.05, float(retry_initial_s))
        self._retry_max_s = max(self._retry_initial_s, float(retry_max_s))
        self._limit = max(1, int(limit))
        self._max_batches = max(1, int(max_batches))
        self._lease_ms = max(50, int(lease_ms))
        self._startup_lease_recovery_s = (
            max(0.05, float(startup_lease_recovery_s))
            if startup_lease_recovery_s is not None
            else (self._lease_ms / 1000.0) + 0.5
        )
        self._mu = threading.Lock()
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self._ctrl_r: socket.socket | None = None
        self._ctrl_w: socket.socket | None = None
        self._wake_path: Path | None = None
        self._drain_count = 0
        self._startup_recovery_deadline_mono: float | None = None
        self._in_memory_recovery_until_ms: int = 0

    def start(self) -> bool:
        with self._mu:
            if self._thread is not None and self._thread.is_alive():
                return True
            self._stop.clear()
            ctrl_r, ctrl_w = socket.socketpair()
            ctrl_r.setblocking(False)
            ctrl_w.setblocking(False)
            self._ctrl_r = ctrl_r
            self._ctrl_w = ctrl_w
            home = _resolve_nexus_home(self._nexus_home)
            self._wake_path = home / PACT_TOOL_EVENTS_WAKE_SOCK
            self._thread = threading.Thread(
                target=self._run_loop,
                name="lens-board-tool-bus-watcher",
                daemon=True,
            )
            self._thread.start()
            return True

    def wake(self) -> None:
        """Trigger an immediate drain (e.g. on daemon reconnect / boot change)."""
        with self._mu:
            ctrl_w = self._ctrl_w
        if ctrl_w is not None:
            try:
                ctrl_w.send(b"w")
            except OSError:
                pass

    def stop(self, *, timeout: float = 2.0) -> None:
        with self._mu:
            self._stop.set()
            ctrl_w = self._ctrl_w
            thread = self._thread
        if ctrl_w is not None:
            try:
                ctrl_w.send(b"q")
            except OSError:
                pass
        if thread is not None and thread.is_alive():
            thread.join(timeout=timeout)
        with self._mu:
            for sock in (self._ctrl_r, self._ctrl_w):
                if sock is not None:
                    try:
                        sock.close()
                    except OSError:
                        pass
            self._ctrl_r = None
            self._ctrl_w = None
            self._thread = None

    @property
    def drain_count(self) -> int:
        with self._mu:
            return self._drain_count

    def _run_loop(self) -> None:
        wake_path = self._wake_path
        wake_sock, owned_inode = _bind_wake_socket(wake_path) if wake_path is not None else (None, None)
        ctrl_r = self._ctrl_r
        backoff_s = self._retry_initial_s

        try:
            # Arm a single one-shot post-startup recovery wake after `startup_lease_recovery_s`
            # in case a crashed prior Lens process died immediately after `bus.receive` committed
            # a lease without persisting a recovery deadline. Cleared once fired (0 idle IPC after).
            self._startup_recovery_deadline_mono = time.monotonic() + self._startup_lease_recovery_s

            # 1. Startup drain (continuing immediately while hasMore is set).
            timeout = self._drain_until_idle(backoff_s)

            # 2. Pure event-driven wait: timeout=None when healthy & no recovery deadline (0 idle IPC).
            while not self._stop.is_set():
                rlist = [s for s in (ctrl_r, wake_sock) if s is not None]
                if not rlist:
                    break
                try:
                    ready, _, _ = select.select(rlist, [], [], timeout)
                except (OSError, ValueError):
                    break
                if self._stop.is_set():
                    break

                woken = False
                if ctrl_r is not None and ctrl_r in ready:
                    woken = True
                    while True:
                        try:
                            data = ctrl_r.recv(64)
                            if not data:
                                break
                        except OSError as exc:
                            if exc.errno in (errno.EAGAIN, errno.EWOULDBLOCK):
                                break
                            break
                if wake_sock is not None and wake_sock in ready:
                    woken = True
                    while True:
                        try:
                            wake_sock.recv(64)
                        except OSError as exc:
                            if exc.errno in (errno.EAGAIN, errno.EWOULDBLOCK):
                                break
                            break

                if self._stop.is_set():
                    break

                next_timeout = self._drain_until_idle(backoff_s)
                if next_timeout is None:
                    backoff_s = self._retry_initial_s
                    timeout = None
                else:
                    if not woken:
                        backoff_s = min(self._retry_max_s, backoff_s * 2.0)
                    timeout = next_timeout
        finally:
            if wake_sock is not None:
                try:
                    wake_sock.close()
                except OSError:
                    pass
            if wake_path is not None and owned_inode is not None:
                try:
                    st = os.lstat(wake_path)
                    if (
                        not stat.S_ISLNK(st.st_mode)
                        and stat.S_ISSOCK(st.st_mode)
                        and (st.st_dev, st.st_ino) == owned_inode
                    ):
                        wake_path.unlink()
                except OSError:
                    pass

    def _drain_until_idle(self, backoff_s: float) -> float | None:
        """Drain until backlog is empty or an error occurs. Returns next wait timeout (`None` = sleep until wake)."""
        while not self._stop.is_set():
            drain_started_mono = time.monotonic()
            try:
                res = drain_pact_tool_bus_events(
                    nexus_home=self._nexus_home,
                    limit=self._limit,
                    max_batches=self._max_batches,
                    lease_ms=self._lease_ms,
                )
            except Exception as exc:  # noqa: BLE001
                logger.warning("[board.bus_attribution.drain_failed] %s", exc)
                self._in_memory_recovery_until_ms = max(
                    self._in_memory_recovery_until_ms,
                    int(time.time() * 1000) + self._lease_ms,
                )
                return backoff_s
            with self._mu:
                self._drain_count += 1

            if res.get("hasMore"):
                # Backlog exceeded max_batches: continue draining immediately without sleeping!
                continue
            if (not res.get("available")) or bool(res.get("hadError")):
                rec_ms = int(res.get("recoveryUntilMs") or 0)
                if rec_ms > self._in_memory_recovery_until_ms:
                    self._in_memory_recovery_until_ms = rec_ms
                return backoff_s

            now_ms = int(time.time() * 1000)
            receive_started_ms = int(res.get("receiveStartedMs") or 0)
            recovery_until_ms = max(int(res.get("recoveryUntilMs") or 0), self._in_memory_recovery_until_ms)
            if recovery_until_ms > 0:
                if receive_started_ms <= recovery_until_ms:
                    # Clean empty receive started before/at the lease expiry deadline:
                    # schedule ONE wake directly after lease expiry (no repeated polling).
                    remaining_s = max(0.05, (recovery_until_ms - now_ms) / 1000.0) + 0.05
                    return remaining_s
                self._in_memory_recovery_until_ms = 0

            # One-shot post-startup lease recovery wake: disarm ONLY when a clean empty drain
            # STARTED at/after the deadline; if a drain straddled the deadline, run once immediately.
            if self._startup_recovery_deadline_mono is not None:
                if drain_started_mono >= self._startup_recovery_deadline_mono:
                    self._startup_recovery_deadline_mono = None
                else:
                    remaining_startup = self._startup_recovery_deadline_mono - time.monotonic()
                    if remaining_startup > 0:
                        return remaining_startup
                    continue
            return None
        return None
