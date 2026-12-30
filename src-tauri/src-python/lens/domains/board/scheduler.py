"""Backend-owned periodic scheduler for Action Board revision 2 hooks and inbox digests.

Guarantees:
- Owned strictly by the Lens Python backend process (never renderer windows).
- Single owner across both multiple windows (in-process singleton) and multiple
  processes (non-blocking process lock on ``<ui-cache-dir>/board-scheduler.lock``),
  so ticks never double-fire even if an MCP server or CLI helper loads services.
- Immediate wake on board events (``wake_board_scheduler()``) so immediate
  assignments and urgent HOLDs flush right away, plus periodic polling for the
  5s coalescing window, 10m verified-idle reminders, and 15m inbox digests.
"""
from __future__ import annotations

import asyncio
import logging
import os
import threading
import time
from pathlib import Path
from typing import Any, Callable

from lens.platform_support import lock_file, unlock_file

logger = logging.getLogger(__name__)

DEFAULT_TICK_INTERVAL_SEC = 5.0
MIN_TICK_INTERVAL_SEC = 0.1


def _env_float(name: str, default: float, *, minimum: float = 0.1) -> float:
    raw = os.environ.get(name)
    if raw is None or not raw.strip():
        return default
    try:
        val = float(raw.strip())
        return max(minimum, val)
    except ValueError:
        return default


def _env_int_opt(name: str, *, minimum: int = 1) -> int | None:
    raw = os.environ.get(name)
    if raw is None or not raw.strip():
        return None
    try:
        return max(minimum, int(raw.strip()))
    except ValueError:
        return None


def _resolve_digest_interval_sec() -> int:
    override = _env_int_opt("LENS_BOARD_INBOX_DIGEST_SEC", minimum=1)
    if override is not None:
        return override
    from lens.domains.projects.role_policies import DEFAULT_INBOX_DIGEST_SEC

    return DEFAULT_INBOX_DIGEST_SEC


def _resolve_overflow_max_chars() -> int:
    override = _env_int_opt("LENS_BOARD_OVERFLOW_MAX_CHARS", minimum=64)
    if override is not None:
        return override
    from lens.domains.board.inbox import DEFAULT_OVERFLOW_MAX_CHARS

    return DEFAULT_OVERFLOW_MAX_CHARS


def _resolve_overflow_dir() -> Path | None:
    raw = os.environ.get("LENS_BOARD_OVERFLOW_DIR")
    if raw and raw.strip():
        return Path(raw.strip())
    return None


class BoardScheduler:
    """Single-owner background loop that drives hooks_tick and inbox_tick."""

    def __init__(
        self,
        *,
        interval_sec: float | None = None,
        lock_path: Path | None = None,
        sender_factory: Callable[[], Any] | None = None,
        runtime_facts_provider: Callable[[], dict[str, dict[str, Any]]] | None = None,
        digest_interval_sec: int | None = None,
        overflow_max_chars: int | None = None,
        overflow_dir: Path | None = None,
    ) -> None:
        self._interval_sec = (
            max(MIN_TICK_INTERVAL_SEC, float(interval_sec))
            if interval_sec is not None
            else _env_float("LENS_BOARD_TICK_INTERVAL_SEC", DEFAULT_TICK_INTERVAL_SEC, minimum=MIN_TICK_INTERVAL_SEC)
        )
        self._lock_path = lock_path
        self._sender_factory = sender_factory
        self._runtime_facts_provider = runtime_facts_provider
        self._digest_interval_sec = digest_interval_sec
        self._overflow_max_chars = overflow_max_chars
        self._overflow_dir = overflow_dir

        self._mu = threading.RLock()
        self._stop = threading.Event()
        self._wake = threading.Event()
        # Recover persisted failures once at startup. Thereafter only a
        # subscription or a matching live recipient can reopen a failed send.
        self._retry_targets: set[str] | None = None
        self._waiting_targets: set[str] = set()
        self._delivery_active = False
        self._thread: threading.Thread | None = None
        self._lock_fd: int | None = None
        self._tick_count = 0
        self._last_tick_ms: int | None = None
        self._last_error: str | None = None
        self._is_owner = False
        self._tool_bus_watcher: Any | None = None

    def _effective_lock_path(self) -> Path:
        if self._lock_path is not None:
            return self._lock_path
        from lens.stores import scaffold_cache as sc

        return Path(sc.UI_CACHE_DB_PATH).parent / "board-scheduler.lock"

    def _acquire_process_lock(self) -> bool:
        if self._lock_fd is not None:
            return True
        path = self._effective_lock_path()
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            fd = os.open(str(path), os.O_CREAT | os.O_RDWR, 0o600)
            try:
                lock_file(fd)
            except OSError:
                os.close(fd)
                return False
            try:
                os.ftruncate(fd, 0)
                os.write(fd, f"{os.getpid()}\n".encode("ascii"))
            except OSError:
                pass
            self._lock_fd = fd
            self._is_owner = True
            return True
        except OSError as exc:
            logger.debug("board scheduler lock acquisition failed: %s", exc)
            return False

    def _release_process_lock(self) -> None:
        fd = self._lock_fd
        self._lock_fd = None
        self._is_owner = False
        if fd is None:
            return
        try:
            unlock_file(fd)
        except OSError:
            pass
        try:
            os.close(fd)
        except OSError:
            pass

    def start(self) -> bool:
        """Start the background scheduler if not already running and this process owns the lock.
        Idempotent across multiple calls / windows."""
        if os.environ.get("LENS_BOARD_SCHEDULER_DISABLED") == "1":
            return False
        with self._mu:
            if self._thread is not None and self._thread.is_alive():
                return True
            if not self._acquire_process_lock():
                return False
            self._stop.clear()
            self._wake.clear()
            self._thread = threading.Thread(
                target=self._run_loop,
                name="lens-board-scheduler",
                daemon=True,
            )
            self._thread.start()
            from lens.domains.board.bus_attribution import BoardToolBusWatcher

            if self._tool_bus_watcher is None:
                self._tool_bus_watcher = BoardToolBusWatcher()
            self._tool_bus_watcher.start()
            return True

    def stop(self, *, timeout: float = 2.0) -> None:
        with self._mu:
            thread = self._thread
            watcher = self._tool_bus_watcher
            self._stop.set()
            self._wake.set()
        if watcher is not None:
            watcher.stop(timeout=timeout)
        if thread is not None and thread.is_alive():
            thread.join(timeout=timeout)
        with self._mu:
            self._thread = None
            self._tool_bus_watcher = None
            self._release_process_lock()

    def wake(self) -> None:
        """Wake the loop immediately (e.g. right after a board event is processed)."""
        self._wake.set()

    def delivery_ready(self, agent_id: str | None) -> None:
        with self._mu:
            if agent_id is not None and agent_id not in self._waiting_targets and not self._delivery_active:
                return
            if agent_id is None:
                self._retry_targets = None
            elif self._retry_targets is not None:
                self._retry_targets.add(agent_id)
            if not self._delivery_active or agent_id is None:
                self.wake()

    def status(self) -> dict[str, Any]:
        with self._mu:
            running = self._thread is not None and self._thread.is_alive()
            return {
                "running": running,
                "isOwner": self._is_owner,
                "ownerPid": os.getpid() if self._is_owner else None,
                "intervalSec": self._interval_sec,
                "tickCount": self._tick_count,
                "lastTickMs": self._last_tick_ms,
                "lastError": self._last_error,
            }

    def run_once(self, *, now_ms: int | None = None) -> dict[str, Any]:
        """Execute one complete scheduler pass (flush intents + idle reminders + inbox digests)."""
        from lens.domains.board import delivery as board_delivery
        from lens.domains.board import hooks as board_hooks
        from lens.domains.board import inbox as board_inbox
        from lens.trace_context import emit_lens_nexus_event

        ts_ms = now_ms if now_ms is not None else int(time.time() * 1000)
        gateway_url = os.environ.get("LENS_NEXUS_GATEWAY_URL") or None

        if self._sender_factory is not None:
            sender = self._sender_factory()
        else:
            sender = board_delivery.make_nexus_sender(None, gateway_url=gateway_url)

        if self._runtime_facts_provider is not None:
            facts = self._runtime_facts_provider()
        else:
            try:
                facts = board_delivery.run_async(board_delivery.collect_nexus_runtime_facts_async(None))
            except Exception as exc:  # noqa: BLE001
                logger.warning("[board.runtime_facts.fetch_failed] board scheduler runtime_facts failed closed: %s", exc)
                emit_lens_nexus_event(
                    event="board.runtime_facts.fetch_failed",
                    level="warn",
                    component="lens.board.scheduler",
                    outcome="fail",
                    summary=f"board scheduler runtime_facts failed closed: {exc}",
                )
                facts = {}

        flushed = board_hooks.flush_due_intents(sender=sender, now_ms=ts_ms)
        try:
            from lens.domains.comments import lifecycle as comment_lifecycle

            comment_lifecycle.flush_due_closes(app_handle=None, now=ts_ms / 1000.0)
        except Exception as exc:  # noqa: BLE001
            logger.warning("[board.discussion_closes.flush_failed] deferred discussion close error: %s", exc)
        try:
            from lens.domains.projects import action_decision_outcomes

            source_senders: dict[str, Any] = {}
            if self._sender_factory is not None:
                import inspect

                takes_source = len(inspect.signature(self._sender_factory).parameters) > 0

                def _sender_for_source(source: str) -> Any:
                    if source not in source_senders:
                        source_senders[source] = (
                            self._sender_factory(source) if takes_source else self._sender_factory()
                        )
                    return source_senders[source]
            else:
                def _sender_for_source(source: str) -> Any:
                    if source not in source_senders:
                        source_senders[source] = board_delivery.make_nexus_sender(None, gateway_url=source)
                    return source_senders[source]

            with self._mu:
                retry_targets, self._retry_targets = self._retry_targets, set()
                self._delivery_active = True
            waiting: set[str] = set()
            try:
                action_decision_outcomes.flush_pending_outcomes(
                    sender_for_source=_sender_for_source, retry_targets=retry_targets, waiting=waiting,
                )
            finally:
                with self._mu:
                    self._delivery_active = False
                    self._waiting_targets = waiting
                    # A recipient may have recovered while the send was in flight.
                    if self._retry_targets is not None:
                        self._retry_targets.intersection_update(waiting)
                        if self._retry_targets:
                            self.wake()
        except Exception as exc:  # noqa: BLE001
            logger.warning("[board.decision_outcomes.flush_failed] decision outcome flush error: %s", exc)
        reminders = board_hooks.evaluate_reminders(runtime_facts=facts, sender=sender, now_ms=ts_ms)
        digest_sec = (
            self._digest_interval_sec
            if self._digest_interval_sec is not None
            else _resolve_digest_interval_sec()
        )
        overflow_chars = (
            self._overflow_max_chars
            if self._overflow_max_chars is not None
            else _resolve_overflow_max_chars()
        )
        overflow_dir = self._overflow_dir if self._overflow_dir is not None else _resolve_overflow_dir()
        digests = board_inbox.evaluate_inbox_digests(
            runtime_facts=facts,
            sender=sender,
            now_ms=ts_ms,
            digest_interval_sec=digest_sec,
            overflow_max_chars=overflow_chars,
            overflow_dir=overflow_dir,
        )
        from lens.domains.board import attribution as board_attribution

        spool_res = board_attribution.drain_attribution_spool()
        # Tool attribution on `pact.tool_events` is driven by push-wake via
        # `BoardToolBusWatcher` (startup/reconnect drain + Unix datagram wake),
        # never polled on periodic scheduler ticks.
        pact_git_res = {"mode": "event_driven_push", "polled": False}
        audit_sec = _env_int_opt("LENS_BOARD_AUDIT_INTERVAL_SEC", minimum=1) or 900
        nc_env = os.environ.get("LENS_NERVE_CENTER_ROOT")
        nc_root = Path(nc_env.strip()) if nc_env and nc_env.strip() else None
        audit_res = board_attribution.maybe_run_periodic_audit(
            interval_ms=audit_sec * 1000,
            nerve_center_root=nc_root,
            now_ms=ts_ms,
        )
        from lens.domains.projects import action_dedupe_sweep

        dedupe_sweep_res = action_dedupe_sweep.maybe_run_scheduled_dedupe_sweep(now_ms=ts_ms)
        jira_sync_res: dict[str, Any] = {"pushed": 0, "pulled": 0, "errors": []}
        try:
            from lens.domains.board import jira_sync

            jira_sync_res = jira_sync.scheduler_tick(now_ms=ts_ms)
        except Exception as exc:  # noqa: BLE001
            logger.warning("[board.jira.tick_failed] Jira scheduler tick error: %s", exc)
            jira_sync_res = {"pushed": 0, "pulled": 0, "errors": [str(exc)]}
        ticket_search_res: dict[str, Any] = {"indexed": 0, "embedded": 0, "remaining": 0, "modelId": ""}
        try:
            from lens.domains.projects import ticket_search_index

            ticket_search_res = ticket_search_index.scheduler_tick()
        except Exception as exc:  # noqa: BLE001
            logger.warning("[board.ticket_search.tick_failed] ticket search scheduler tick error: %s", exc)
            ticket_search_res = {"indexed": 0, "embedded": 0, "remaining": 0, "error": str(exc)}
        with self._mu:
            self._tick_count += 1
            self._last_tick_ms = ts_ms
            self._last_error = None
        try:
            from lens.runtime.memory_trim import maybe_trim_allocator_if_rss_high

            maybe_trim_allocator_if_rss_high()
        except Exception:  # noqa: BLE001 - best-effort memory hygiene
            pass
        return {
            "flushed": flushed,
            "reminders": reminders,
            "digests": digests,
            "spool": spool_res,
            "pactGit": pact_git_res,
            "audit": audit_res,
            "dedupeSweep": dedupe_sweep_res,
            "jiraSync": jira_sync_res,
            "ticketSearch": ticket_search_res,
        }

    def _run_loop(self) -> None:
        while not self._stop.is_set():
            self._wake.wait(timeout=self._interval_sec)
            self._wake.clear()
            if self._stop.is_set():
                break
            try:
                self.run_once()
            except Exception as exc:  # noqa: BLE001
                with self._mu:
                    self._last_error = str(exc)
                logger.error("[board.scheduler.tick_failed] board scheduler tick error: %s", exc)
                from lens.trace_context import emit_lens_nexus_event

                emit_lens_nexus_event(
                    event="board.scheduler.tick_failed",
                    level="error",
                    component="lens.board.scheduler",
                    outcome="fail",
                    summary=f"board scheduler tick error: {exc}",
                )


_GLOBAL_LOCK = threading.RLock()
_GLOBAL_SCHEDULER: BoardScheduler | None = None


def default_board_scheduler() -> BoardScheduler:
    global _GLOBAL_SCHEDULER
    with _GLOBAL_LOCK:
        if _GLOBAL_SCHEDULER is None:
            _GLOBAL_SCHEDULER = BoardScheduler()
        return _GLOBAL_SCHEDULER


def start_board_scheduler() -> bool:
    from lens.domains.board import delivery as board_delivery

    if board_delivery.get_host_async_loop() is None:
        try:
            board_delivery.set_host_async_loop(asyncio.get_running_loop())
        except RuntimeError:
            pass
    return default_board_scheduler().start()


def stop_board_scheduler() -> None:
    global _GLOBAL_SCHEDULER
    with _GLOBAL_LOCK:
        sched = _GLOBAL_SCHEDULER
        _GLOBAL_SCHEDULER = None
    if sched is not None:
        sched.stop()


def wake_board_scheduler() -> None:
    with _GLOBAL_LOCK:
        sched = _GLOBAL_SCHEDULER
    if sched is not None:
        sched.wake()
