"""JSON-line stdio bridge for the Electron Lens shell — TRANSPORT ONLY.

The Tauri build dispatches commands through pytauri (Rust IPC, ``lens.runtime.app``).
Electron talks to this Python subprocess over stdio: ``{type:"invoke", id, command,
args}`` and ``{type:"cancelRead", id}`` lines in, ``{type:"response"|"event", ...}`` lines out.

Dispatch and frontend-name resolution are the CANONICAL command surface
(``lens.runtime.command.dispatch`` / ``resolve_wire``), shared with every other
python-side transport. This module is only the Electron-specific bits: the stdio
loop, an ``app_handle`` whose ``emit`` writes event lines, and the UI-payload size
bounding that keeps multi-megabyte blobs out of Electron's V8 heap.
"""

from __future__ import annotations

import asyncio
import ctypes
import gc
import json
import logging
import os
import sys
import threading
import time
import traceback
import uuid
from collections import deque
from collections.abc import Awaitable, Callable
from typing import Any

from pydantic import BaseModel

from lens.json_safety import JsonReadyDict, to_jsonable, transport_truncation_marker
from lens.runtime.event_loop import (
    EventLoopSelection,
    install_preferred_event_loop,
    log_active_event_loop,
)
from lens.trace_context import (
    emit_lens_nexus_event,
    new_trace_id,
    reset_trace_id,
    sanitize_trace_id,
    set_bridge_log_mode,
    set_trace_id,
)

logger = logging.getLogger(__name__)
SLOW_INVOKE_THRESHOLD_MS = int(os.getenv("LENS_BRIDGE_SLOW_INVOKE_MS", "500"))
_EVENT_LOOP_SELECTION: EventLoopSelection | None = None


def _dispatch_write_line(payload: dict[str, Any]) -> None:
    """Call module-global ``write_line`` so thread offloading preserves test monkeypatches."""
    write_line(payload)

MAX_BRIDGE_STRING_CHARS = int(os.getenv("LENS_BRIDGE_MAX_STRING_CHARS", "500000"))
MAX_BRIDGE_LINE_CHARS = int(os.getenv("LENS_BRIDGE_MAX_LINE_CHARS", "12000000"))
MAX_BRIDGE_LIST_ITEMS = int(os.getenv("LENS_BRIDGE_MAX_LIST_ITEMS", "2000"))
MAX_BRIDGE_DEPTH = int(os.getenv("LENS_BRIDGE_MAX_DEPTH", "24"))
# Results that declare ``lens_transport`` (a workspace file read, an edit's
# baseline) carry strings whole up to this many characters: the 2 MiB file
# preview and edit ceiling. Shortening those silently cut a saved file.
MAX_BRIDGE_WHOLE_TEXT_CHARS = int(os.getenv("LENS_BRIDGE_MAX_WHOLE_TEXT_CHARS", str(2 * 1024 * 1024)))
# Private key on a response dict naming its result's transport policy; never sent.
_TRANSPORT_KEY = "__lens_transport__"

# Events can originate on plugin threads while invokes finish on the main
# loop. Large pipe writes release the GIL; serialize the entire JSON line.
_STDOUT_LOCK = threading.Lock()

# Linux glibc retains freed multi-MB transcript/JSON arenas until trimmed.
# Trim after either one large response (>= 512 KiB) or cumulative medium
# responses (>= 4 MiB), throttled to at most once every 30 seconds.
_TRIM_RESPONSE_MIN_CHARS = 512 * 1024
_TRIM_CUMULATIVE_MIN_CHARS = 2 * 1024 * 1024
_ALLOCATOR_TRIM_INTERVAL_S = 30.0
_PERIODIC_MEMORY_HYGIENE_INTERVAL_S = 60.0
_TRIM_LOCK = threading.Lock()
_TRIM_PENDING = False
_CHARS_SINCE_TRIM = 0
_LAST_TRIM_AT: float | None = None
_MALLOC_TRIM_FN: Callable[[int], int] | None = None
_MALLOC_TRIM_LOADED = False


def _load_malloc_trim() -> Callable[[int], int] | None:
    global _MALLOC_TRIM_FN, _MALLOC_TRIM_LOADED
    if _MALLOC_TRIM_LOADED:
        return _MALLOC_TRIM_FN
    _MALLOC_TRIM_LOADED = True
    if sys.platform != "linux":
        return None
    try:
        libc = ctypes.CDLL("libc.so.6")
        fn = libc.malloc_trim
        fn.argtypes = [ctypes.c_size_t]
        fn.restype = ctypes.c_int
        _MALLOC_TRIM_FN = fn
    except (OSError, AttributeError):
        _MALLOC_TRIM_FN = None
    return _MALLOC_TRIM_FN


def _note_large_payload(chars: int) -> None:
    global _TRIM_PENDING, _CHARS_SINCE_TRIM
    if chars <= 0:
        return
    with _TRIM_LOCK:
        _CHARS_SINCE_TRIM += chars
        if chars >= _TRIM_RESPONSE_MIN_CHARS or _CHARS_SINCE_TRIM >= _TRIM_CUMULATIVE_MIN_CHARS:
            _TRIM_PENDING = True


def _maybe_trim_allocator(*, force: bool = False) -> bool:
    """Collect cyclic Python garbage and release freed glibc arena pages back to Linux."""
    global _TRIM_PENDING, _CHARS_SINCE_TRIM, _LAST_TRIM_AT
    now = time.monotonic()
    with _TRIM_LOCK:
        if not force and not _TRIM_PENDING:
            return False
        if (
            not force
            and _LAST_TRIM_AT is not None
            and (now - _LAST_TRIM_AT) < _ALLOCATOR_TRIM_INTERVAL_S
        ):
            return False
        _TRIM_PENDING = False
        _CHARS_SINCE_TRIM = 0
        _LAST_TRIM_AT = now
    gc.collect()
    fn = _load_malloc_trim()
    if fn is None:
        return False
    try:
        fn(0)
        return True
    except Exception:
        return False


def _positive_int_env(name: str, default: int) -> int:
    try:
        return max(1, int(os.getenv(name, str(default))))
    except (TypeError, ValueError):
        return default


def _positive_float_env(name: str, default: float) -> float:
    try:
        return max(0.001, float(os.getenv(name, str(default))))
    except (TypeError, ValueError):
        return default


MAX_INVOKE_CONCURRENCY = _positive_int_env("LENS_BRIDGE_MAX_INVOKE_CONCURRENCY", 16)
MAX_INVOKE_QUEUE = _positive_int_env("LENS_BRIDGE_MAX_INVOKE_QUEUE", 256)
INVOKE_TIMEOUT_SECONDS = _positive_float_env("LENS_BRIDGE_INVOKE_TIMEOUT_SECONDS", 30.0)

_READ_ONLY_DOMAINS = frozenset({
    "analytics",
    "context",
    "context_explorer",
    "display_shape",
    "health",
    "lanes",
    "logs",
    "scaffolds",
    "usage",
})

_EXPLICIT_WRITE_COMMANDS = frozenset({
    "board.backfill_git_work",
    "board.inbox_read",
    "comments.review_note",
    "comments.review_open",
    "comments.review_suggestion_set_status",
    "projects.project_page_mark_read",
    "projects.ticket_review",
})

_EXPLICIT_READ_COMMANDS = frozenset({
    "board.discussion_outcomes",
    "board.discussion_relinks",
    "board.jira_connections",
    "board.jira_disconnect_impact",
    "board.jira_project_links",
    "board.shared_discussions_enabled",
    "comments.design_run_read",
    "comments.design_run_scope",
    "comments.file_observe",
    "comments.latest_entry_id",
    "comments.reply_status",
    "comments.review_content",
    "comments.task_summaries",
    "get_context",
    "get_context_explorer_snapshot",
    "get_display_window",
    "get_profile",
    "hydrate_pact_viewport",
    "index_display_shape",
    "list_profiles",
    "list_providers",
    "list_rewind_snapshots",
    "list_scaffolds",
    "list_themes",
    "projects.command_scope",
    "projects.discover_project_setup",
    "projects.project_git_changes",
    "projects.project_git_status",
    "projects.project_mockups_path",
    "projects.project_page_reads",
    "projects.project_page_state",
    "projects.project_skill_file_version",
    "projects.project_status_digest",
    "projects.read_commit",
    "projects.ref_lookup",
    "projects.repo_branches",
    "projects.resolve_commits",
    "projects.resolve_symbols",
    "projects.search_content",
    "record_layout_measurements",
})

_READ_METHODS = frozenset({
    "cli_context",
    "discover",
    "entries",
    "find",
    "get",
    "health",
    "history",
    "hydrate",
    "index",
    "list",
    "live",
    "members",
    "model_registry",
    "models",
    "overview",
    "ping",
    "providers",
    "read",
    "recipients",
    "rewinds",
    "roster",
    "search",
    "snapshot",
    "status",
    "subscribe",
    "summaries",
    "summary",
    "threads",
    "unsubscribe",
})

_READ_PREFIXES = (
    "check_",
    "discover_",
    "find_",
    "get_",
    "inspect_",
    "list_",
    "read_",
    "search_",
)

_READ_SUFFIXES = (
    "_backlinks",
    "_check",
    "_count",
    "_counts",
    "_coverage",
    "_diff",
    "_discover",
    "_facets",
    "_get",
    "_history",
    "_index",
    "_inventory",
    "_links",
    "_list",
    "_observe",
    "_overview",
    "_people",
    "_probe",
    "_projects",
    "_read",
    "_search",
    "_sources",
    "_statistics",
    "_stats",
    "_status",
    "_statuses",
    "_summaries",
    "_summary",
    "_tail",
    "_transcript",
    "_users",
    "_window",
)

_WRITE_TOKENS = frozenset({
    "abort",
    "ack",
    "add",
    "address",
    "answer",
    "append",
    "apply",
    "archive",
    "assign",
    "backfill",
    "begin",
    "branch",
    "cancel",
    "clear",
    "close",
    "commit",
    "connect",
    "continue",
    "create",
    "delegate",
    "delete",
    "disable",
    "disconnect",
    "dismiss",
    "dm",
    "edit",
    "enable",
    "enroll",
    "ensure",
    "export",
    "flush",
    "grant",
    "import",
    "ingest",
    "initialise",
    "initialize",
    "inject",
    "install",
    "interrupt",
    "keep",
    "kill",
    "label",
    "launch",
    "lift",
    "link",
    "lock",
    "mark",
    "mint",
    "move",
    "new",
    "note",
    "nudge",
    "open",
    "pause",
    "pin",
    "post",
    "prepare",
    "promote",
    "prompt",
    "put",
    "reattribute",
    "rebuild",
    "receipt",
    "record",
    "register",
    "reject",
    "relink",
    "remove",
    "rename",
    "reopen",
    "reorder",
    "reply",
    "request",
    "reset",
    "resolve",
    "restart",
    "restore",
    "resume",
    "revert",
    "review",
    "revoke",
    "save",
    "select",
    "send",
    "set",
    "sign",
    "start",
    "stop",
    "submit",
    "sweep",
    "switch",
    "sync",
    "take",
    "tick",
    "unassign",
    "undo",
    "uninstall",
    "unlink",
    "unlock",
    "unpin",
    "unregister",
    "update",
    "upsert",
    "withdraw",
    "write",
})


def _invoke_lane(message: dict[str, Any]) -> str:
    """Classify an invoke into ``write``, ``read``, or ``telemetry``.

    Write tokens are checked before read prefixes/suffixes so mutations like
    ``comments.review_suggestion_set_status`` and ``projects.project_page_mark_read``
    always get reserved write headroom. Unknown commands fail safe to ``write``.
    """
    if message.get("cancellableRead") is True:
        return "read"
    command = str(message.get("command") or "").strip()
    if not command:
        return "read"
    domain, sep, method = command.partition(".")
    if not sep:
        domain, method = "", command
    if domain == "logs" and method.startswith("append_"):
        return "telemetry"
    if command in _EXPLICIT_WRITE_COMMANDS:
        return "write"
    if domain in _READ_ONLY_DOMAINS or command in _EXPLICIT_READ_COMMANDS:
        return "read"
    if set(method.split("_")) & _WRITE_TOKENS:
        return "write"
    if (
        method in _READ_METHODS
        or method.startswith(_READ_PREFIXES)
        or method.endswith(_READ_SUFFIXES)
    ):
        return "read"
    return "write"


class _PriorityInvokeQueue:
    """Bounded FIFO-per-lane queue giving interactive writes priority and reserved headroom.

    Total queued items never exceed ``maxsize``. When ``maxsize >= 8``, telemetry
    is capped at half capacity and reads leave a 25% reserve (at least 4 slots)
    so cold-boot read or log bursts cannot crowd out interactive saves.
    """

    def __init__(self, maxsize: int) -> None:
        self._maxsize = max(1, int(maxsize))
        self._lanes: dict[str, deque[tuple[dict[str, Any], float]]] = {
            "write": deque(),
            "read": deque(),
            "telemetry": deque(),
        }
        self._getters: deque[asyncio.Future[None]] = deque()
        self._unfinished_tasks = 0
        self._finished: asyncio.Event | None = None

    def qsize(self) -> int:
        return len(self._lanes["write"]) + len(self._lanes["read"]) + len(self._lanes["telemetry"])

    def lane_sizes(self) -> dict[str, int]:
        return {lane: len(items) for lane, items in self._lanes.items()}

    def _wakeup_next(self) -> None:
        while self._getters:
            waiter = self._getters.popleft()
            if not waiter.done():
                waiter.set_result(None)
                return

    def put_nowait(self, item: tuple[dict[str, Any], float]) -> None:
        message, _deadline = item
        lane = _invoke_lane(message)
        total = self.qsize()
        if total >= self._maxsize:
            raise asyncio.QueueFull
        if self._maxsize >= 8:
            write_reserve = max(4, self._maxsize // 4)
            telemetry_cap = self._maxsize // 2
            if lane == "telemetry" and total >= telemetry_cap:
                raise asyncio.QueueFull
            if lane == "read" and total >= self._maxsize - write_reserve:
                raise asyncio.QueueFull
        self._lanes[lane].append(item)
        self._unfinished_tasks += 1
        if self._finished is not None:
            self._finished.clear()
        self._wakeup_next()

    def get_nowait(self) -> tuple[dict[str, Any], float]:
        for lane in ("write", "read", "telemetry"):
            items = self._lanes[lane]
            if items:
                return items.popleft()
        raise asyncio.QueueEmpty

    async def get(self) -> tuple[dict[str, Any], float]:
        while self.qsize() == 0:
            getter = asyncio.get_running_loop().create_future()
            self._getters.append(getter)
            try:
                await getter
            except BaseException:
                getter.cancel()
                try:
                    self._getters.remove(getter)
                except ValueError:
                    pass
                if self.qsize() > 0 and not getter.cancelled():
                    self._wakeup_next()
                raise
        return self.get_nowait()

    def cancel_read(self, request_id: int) -> list[dict[str, Any]]:
        reads = self._lanes["read"]
        if not reads:
            return []
        cancelled: list[dict[str, Any]] = []
        kept: deque[tuple[dict[str, Any], float]] = deque()
        while reads:
            item = reads.popleft()
            message, _deadline = item
            if message.get("id") == request_id and message.get("cancellableRead") is True:
                cancelled.append(message)
                self.task_done()
            else:
                kept.append(item)
        self._lanes["read"] = kept
        return cancelled

    def task_done(self) -> None:
        if self._unfinished_tasks <= 0:
            raise ValueError("task_done() called too many times")
        self._unfinished_tasks -= 1
        if self._unfinished_tasks == 0 and self._finished is not None:
            self._finished.set()

    async def join(self) -> None:
        if self._unfinished_tasks <= 0:
            return
        if self._finished is None:
            self._finished = asyncio.Event()
        await self._finished.wait()


class ElectronAppHandle:
    """Stands in for pytauri's AppHandle: commands call ``app_handle.emit`` and we
    forward the event to the Electron main process as a stdout line."""

    def __init__(self) -> None:
        self._thread_calls: dict[str, asyncio.Future[Any]] = {}
        self._agent_reads: dict[str, asyncio.Future[Any]] = {}
        self._board_notice_calls: dict[str, asyncio.Future[Any]] = {}

    async def agent_list(self) -> dict[str, Any]:
        """Read the local SDK roster through the owning Electron process."""
        key = uuid.uuid4().hex
        response = asyncio.get_running_loop().create_future()
        self._agent_reads[key] = response
        try:
            await asyncio.to_thread(_dispatch_write_line, {"type": "agentList", "id": key})
            return await asyncio.wait_for(response, 20)
        finally:
            self._agent_reads.pop(key, None)

    def agent_list_result(self, message: dict[str, Any]) -> None:
        response = self._agent_reads.get(message.get("id"))
        if response is None or response.done():
            return
        if message.get("ok") is True and isinstance(message.get("result"), dict):
            response.set_result(message["result"])
        else:
            response.set_exception(RuntimeError("Local agent list unavailable"))

    async def board_notice(self, action: str, args: dict[str, Any]) -> dict[str, Any]:
        """Private Action Board delivery request to Electron main. Never chooses a daemon op or identity."""
        key = uuid.uuid4().hex
        response = asyncio.get_running_loop().create_future()
        self._board_notice_calls[key] = response
        try:
            await asyncio.to_thread(_dispatch_write_line, {
                "type": "boardNotice", "id": key, "action": action, "args": args,
            })
            try:
                return await asyncio.wait_for(response, 20)
            except asyncio.TimeoutError as exc:
                raise RuntimeError("Board notice request timed out. Outcome unknown.") from exc
        finally:
            self._board_notice_calls.pop(key, None)

    def board_notice_result(self, message: dict[str, Any]) -> None:
        key = message.get("id")
        response = self._board_notice_calls.get(key) if isinstance(key, str) else None
        if response is None or response.done():
            return
        if message.get("ok") is True and isinstance(message.get("result"), dict):
            response.set_result(message["result"])
        else:
            error = message.get("error")
            if isinstance(error, dict):
                error = error.get("message")
            response.set_exception(RuntimeError(error if isinstance(error, str) and error else "Board notice request failed"))

    async def thread_cli(self, method: str, args: dict[str, Any], agent_id: str | None) -> Any:
        """Private request to the parent process. Never emitted as a window event."""
        key = uuid.uuid4().hex
        response = asyncio.get_running_loop().create_future()
        self._thread_calls[key] = response
        try:
            await asyncio.to_thread(_dispatch_write_line, {
                "type": "threadCli", "id": key, "method": method, "args": args, "agentId": agent_id,
            })
            try:
                return await asyncio.wait_for(response, 20)
            except asyncio.TimeoutError as exc:
                raise RuntimeError("Discussion request timed out. Outcome unknown, not retried.") from exc
        finally:
            self._thread_calls.pop(key, None)

    def thread_cli_result(self, message: dict[str, Any]) -> None:
        key = message.get("id")
        response = self._thread_calls.get(key) if isinstance(key, str) else None
        if response is None or response.done():
            return
        if message.get("ok") is True and isinstance(message.get("result"), dict):
            response.set_result(message["result"])
        else:
            error = message.get("error")
            if isinstance(error, dict):
                error = error.get("message")
            response.set_exception(RuntimeError(error if isinstance(error, str) and error else "Discussion request failed"))

    def emit(self, event: str, payload: Any) -> None:
        write_line({"type": "event", "event": event, "payload": payload})


def _error_response(
    message: dict[str, Any], error: str, code: str | None = None
) -> dict[str, Any]:
    command = str(message.get("command") or "")
    response: dict[str, Any] = {
        "type": "response",
        "id": message.get("id"),
        "ok": False,
        "error": error,
    }
    if command:
        response["command"] = command
    if code:
        response["code"] = code
    return response


def _error_code(exc: BaseException) -> str | None:
    """A machine-readable code declared by the exception's TYPE (for example
    SendNotAdmittedError.lens_error_code). Never derived from its text."""
    code = getattr(type(exc), "lens_error_code", None)
    return code if isinstance(code, str) and code else None


async def _invoke_response(
    message: dict[str, Any], app_handle: ElectronAppHandle
) -> dict[str, Any]:
    from lens.runtime.command import dispatch, mobile_caller

    request_id = message.get("id")
    command = str(message.get("command") or "")
    args = message.get("args") or {}
    trace_id = sanitize_trace_id(message.get("traceId") or message.get("trace_id")) or new_trace_id()
    token = set_trace_id(trace_id)
    caller = mobile_caller.set(message.get("mobile") is True)
    started = time.monotonic()
    try:
        result = await dispatch(command, args, app_handle)
        elapsed_ms = int((time.monotonic() - started) * 1000)
        if not command.startswith("logs."):
            is_slow = elapsed_ms >= SLOW_INVOKE_THRESHOLD_MS
            emit_lens_nexus_event(
                event="lens.bridge.invoke",
                level="warn" if is_slow else "info",
                component="lens.bridge",
                summary=f"{command} ok ({elapsed_ms}ms)",
                outcome="ok",
                trace_id=trace_id,
                duration_ms=elapsed_ms,
                data={"command": command, "slow": is_slow},
            )
            if is_slow:
                logger.warning(
                    "Slow Electron bridge command: %s (%dms trace_id=%s)",
                    command,
                    elapsed_ms,
                    trace_id,
                )
                emit_lens_nexus_event(
                    event="lens.bridge.invoke_slow",
                    level="warn",
                    component="lens.bridge",
                    summary=f"{command} took {elapsed_ms}ms",
                    outcome="ok",
                    trace_id=trace_id,
                    duration_ms=elapsed_ms,
                    data={"command": command},
                )
        response: dict[str, Any] = {
            "type": "response",
            "id": request_id,
            "ok": True,
            "result": serialize(result),
        }
        policy = getattr(type(result), "lens_transport", None) if isinstance(result, BaseModel) else None
        if policy:
            response[_TRANSPORT_KEY] = policy
        return response
    except Exception as exc:
        elapsed_ms = int((time.monotonic() - started) * 1000)
        logger.exception("Electron bridge command failed: %s (trace_id=%s)", command, trace_id)
        if not command.startswith("logs."):
            emit_lens_nexus_event(
                event="lens.bridge.invoke_error",
                level="error",
                component="lens.bridge",
                summary=f"{command} failed: {exc}",
                outcome="fail",
                trace_id=trace_id,
                duration_ms=elapsed_ms,
                error={
                    "kind": type(exc).__name__,
                    "code": _error_code(exc),
                    "message": str(exc) or type(exc).__name__,
                },
                data={"command": command},
            )
        return _error_response(message, str(exc), _error_code(exc))
    finally:
        mobile_caller.reset(caller)
        reset_trace_id(token)


async def invoke(message: dict[str, Any], app_handle: ElectronAppHandle) -> None:
    """Execute one invoke and emit exactly one terminal response.

    Kept as the direct-call facade for tests and diagnostics; the stdio loop
    routes through :class:`InvokeScheduler` so concurrency, queueing, and the
    overall deadline are bounded.
    """
    write_line(await _invoke_response(message, app_handle))


InvokeHandler = Callable[
    [dict[str, Any], ElectronAppHandle], Awaitable[dict[str, Any]]
]


class InvokeScheduler:
    """Bounded worker queue for Electron invokes.

    The deadline starts when a line is accepted, not when a worker eventually
    reaches it. This prevents a saturated queue from turning a 30-second
    command deadline into minutes of invisible waiting.
    """

    def __init__(
        self,
        app_handle: ElectronAppHandle,
        *,
        max_concurrency: int = MAX_INVOKE_CONCURRENCY,
        max_queue: int = MAX_INVOKE_QUEUE,
        timeout_seconds: float = INVOKE_TIMEOUT_SECONDS,
        handler: InvokeHandler = _invoke_response,
    ) -> None:
        self._app_handle = app_handle
        self._max_concurrency = max(1, int(max_concurrency))
        self._queue = _PriorityInvokeQueue(maxsize=max(1, int(max_queue)))
        self._timeout_seconds = max(0.001, float(timeout_seconds))
        self._handler = handler
        self._workers: list[asyncio.Task[None]] = []
        self._reads: dict[int, asyncio.Task[dict[str, Any]]] = {}
        self._closed = False

    def start(self) -> None:
        if self._workers:
            return
        self._workers = [
            asyncio.create_task(self._worker(), name=f"electron-invoke:{index}")
            for index in range(self._max_concurrency)
        ]

    def _deadline_seconds(self, message: dict[str, Any]) -> float:
        # Allow the agent launch HTTP call (100s) to return its own result.
        if message.get("command") == "nexus.agent_launch":
            return max(self._timeout_seconds, 105.0)
        return self._timeout_seconds

    def submit(self, message: dict[str, Any]) -> bool:
        if self._closed:
            write_line(_error_response(message, "Electron bridge is shutting down"))
            return False
        if not self._workers:
            self.start()
        deadline = asyncio.get_running_loop().time() + self._deadline_seconds(message)
        try:
            self._queue.put_nowait((message, deadline))
        except asyncio.QueueFull:
            lane = _invoke_lane(message)
            lanes = self._queue.lane_sizes()
            logger.error(
                "Electron bridge invoke queue full: command=%s lane=%s active=%d queued=%d lanes=%s",
                message.get("command"),
                lane,
                self._max_concurrency,
                self._queue.qsize(),
                lanes,
            )
            emit_lens_nexus_event(
                event="lens.bridge.queue_full",
                level="error",
                component="lens.bridge",
                summary=f"invoke queue full ({self._queue.qsize()}) rejecting {message.get('command')}",
                outcome="fail",
                trace_id=sanitize_trace_id(message.get("traceId") or message.get("trace_id")),
                error={
                    "kind": "QueueFull",
                    "code": "BRIDGE_QUEUE_FULL",
                    "message": f"invoke queue full ({self._queue.qsize()})",
                },
                data={
                    "command": str(message.get("command") or ""),
                    "lane": lane,
                    "active": self._max_concurrency,
                    "queued": self._queue.qsize(),
                    "lanes": lanes,
                },
            )
            write_line(
                _error_response(
                    message,
                    "Electron bridge is busy (invoke queue capacity exceeded)",
                )
            )
            return False
        return True

    def cancel_read(self, request_id: object) -> None:
        """Only Electron can mark a read, never the renderer's command args."""
        if type(request_id) is not int or self._closed:
            return
        task = self._reads.pop(request_id, None)
        if task is not None:
            # The worker still owns its slot and terminal response until exit.
            task.cancel()
            return
        for message in self._queue.cancel_read(request_id):
            write_line(_error_response(message, "Electron bridge invoke was cancelled"))

    async def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        while True:
            try:
                message, _deadline = self._queue.get_nowait()
            except asyncio.QueueEmpty:
                break
            write_line(_error_response(message, "Electron bridge is shutting down"))
            self._queue.task_done()
        workers, self._workers = self._workers, []
        for worker in workers:
            worker.cancel()
        if workers:
            await asyncio.gather(*workers, return_exceptions=True)

    async def _worker(self) -> None:
        while True:
            message, deadline = await self._queue.get()
            read_id = message.get("id") if message.get("cancellableRead") is True else None
            task: asyncio.Task[dict[str, Any]] | None = None
            terminal_sent = False
            try:
                remaining = deadline - asyncio.get_running_loop().time()
                if remaining <= 0:
                    write_line(self._timeout_response(message))
                    terminal_sent = True
                    continue
                task = asyncio.create_task(self._handler(message, self._app_handle))
                if type(read_id) is int:
                    self._reads[read_id] = task
                done, _pending = await asyncio.wait({task}, timeout=remaining)
                if task in done:
                    if task.cancelled():
                        write_line(
                            _error_response(
                                message, "Electron bridge invoke was cancelled"
                            )
                        )
                        terminal_sent = True
                        continue
                    result_payload = task.result()
                    terminal_sent = True
                    await asyncio.to_thread(_dispatch_write_line, result_payload)
                    continue
                task.cancel()
                write_line(self._timeout_response(message))
                terminal_sent = True
                # A handler may suppress CancelledError. Keep this worker slot
                # occupied until that handler really exits so timed-out work
                # cannot escape the configured concurrency bound. Shield only
                # lets scheduler.close() cancel the worker promptly; close then
                # re-cancels/detaches the handler because the process is ending.
                try:
                    await asyncio.shield(task)
                except asyncio.CancelledError:
                    current = asyncio.current_task()
                    if current is not None and current.cancelling():
                        raise
                    # The handler honored cancellation; its cancelled result is
                    # expected after the timeout response already went out.
                except Exception:
                    logger.debug(
                        "Timed-out Electron invoke exited with an error: %s",
                        message.get("command"),
                        exc_info=True,
                    )
            except asyncio.CancelledError:
                if task is not None and not task.done():
                    task.cancel()
                    task.add_done_callback(_consume_task_result)
                if not terminal_sent:
                    write_line(
                        _error_response(message, "Electron bridge is shutting down")
                    )
                raise
            except Exception as exc:
                logger.exception(
                    "Electron bridge invoke worker failed: %s", message.get("command")
                )
                write_line(_error_response(message, str(exc)))
            finally:
                if type(read_id) is int:
                    self._reads.pop(read_id, None)
                task = None
                self._queue.task_done()
                _maybe_trim_allocator()

    def _timeout_response(self, message: dict[str, Any]) -> dict[str, Any]:
        timeout = self._deadline_seconds(message)
        command = str(message.get("command") or "")
        trace_id = sanitize_trace_id(message.get("traceId") or message.get("trace_id"))
        logger.error(
            "Electron bridge invoke timed out after %gs: command=%s queued=%d trace_id=%s",
            timeout,
            command,
            self._queue.qsize(),
            trace_id or "-",
        )
        emit_lens_nexus_event(
            event="lens.bridge.invoke_timeout",
            level="error",
            component="lens.bridge",
            summary=f"{command} timed out after {timeout:g}s",
            outcome="timeout",
            trace_id=trace_id,
            duration_ms=int(timeout * 1000),
            error={
                "kind": "TimeoutError",
                "code": "INVOKE_TIMEOUT",
                "message": f"{command} timed out after {timeout:g}s",
            },
            data={"command": command, "queued": self._queue.qsize()},
        )
        return _error_response(
            message,
            f"Electron bridge invoke timed out after {timeout:g}s",
        )


def _consume_task_result(task: asyncio.Task[Any]) -> None:
    try:
        task.result()
    except asyncio.CancelledError:
        pass
    except Exception as exc:
        logger.error("[bridge.stdin.task_failed] unhandled electron bridge task error: %s", exc, exc_info=True)


async def read_stdin(app_handle: ElectronAppHandle) -> None:
    loop = asyncio.get_running_loop()
    scheduler = InvokeScheduler(app_handle)
    scheduler.start()
    line_queue: asyncio.Queue[str] = asyncio.Queue()

    def _stdin_reader() -> None:
        while True:
            try:
                line = sys.stdin.readline()
            except Exception as exc:
                logger.error("[bridge.stdin.read_failed] electron bridge stdin read failed: %s", exc)
                from lens.trace_context import emit_lens_nexus_event

                emit_lens_nexus_event(
                    event="bridge.stdin.read_failed",
                    level="error",
                    component="lens.electron_bridge",
                    outcome="fail",
                    summary=f"electron bridge stdin read failed: {exc}",
                )
                line = ""
            try:
                loop.call_soon_threadsafe(line_queue.put_nowait, line)
            except RuntimeError:
                return
            if line == "":
                return

    reader_thread = threading.Thread(
        target=_stdin_reader,
        name="electron-bridge-stdin-reader",
        daemon=True,
    )
    reader_thread.start()
    try:
        while True:
            line = await line_queue.get()
            if line == "":
                return
            try:
                message = json.loads(line)
            except Exception:
                # The line can hold a password or a key: say only how long it was.
                logger.error("Bad bridge message (%d characters)", len(line))
                continue
            if message.get("type") == "invoke":
                scheduler.submit(message)
            elif message.get("type") == "agentListResult":
                app_handle.agent_list_result(message)
            elif message.get("type") == "threadCliResult":
                app_handle.thread_cli_result(message)
            elif message.get("type") == "boardDeliveryReady":
                from lens.domains.board.scheduler import default_board_scheduler

                agent_id = message.get("agentId")
                if agent_id is None or isinstance(agent_id, str) and agent_id:
                    default_board_scheduler().delivery_ready(agent_id)
            elif message.get("type") == "boardNoticeResult":
                app_handle.board_notice_result(message)
            elif message.get("type") == "logMode":
                set_bridge_log_mode(message.get("mode"))
            elif message.get("type") == "cancelRead":
                scheduler.cancel_read(message.get("id"))
            else:
                msg_type = message.get("type") if isinstance(message, dict) else type(message).__name__
                logger.warning("[bridge.stdin.unknown_message_type] ignoring unknown bridge message type=%r", msg_type)
                from lens.trace_context import emit_lens_nexus_event

                emit_lens_nexus_event(
                    event="bridge.stdin.unknown_message_type",
                    level="warn",
                    component="lens.electron_bridge",
                    outcome="skip",
                    summary=f"ignored unknown electron bridge message type={msg_type!r}",
                    data={"type": str(msg_type)},
                )
    finally:
        await scheduler.close()


async def _run_memory_hygiene_tick() -> dict[str, Any]:
    """Run one periodic memory hygiene pass and emit structured diagnostics."""
    from lens.runtime.memory_trim import current_rss_bytes, maybe_trim_allocator_if_rss_high
    from lens.trace_context import emit_lens_nexus_event

    evicted = 0
    trimmed = False
    try:
        tsi = sys.modules.get("lens.domains.projects.ticket_search_index")
        if tsi is not None and hasattr(tsi, "evict_idle_ticket_search_caches"):
            evicted = int(await asyncio.to_thread(tsi.evict_idle_ticket_search_caches) or 0)
        trimmed = bool(await asyncio.to_thread(maybe_trim_allocator_if_rss_high))
        rss_bytes = current_rss_bytes()
        rss_mb = round(rss_bytes / (1024 * 1024), 1) if rss_bytes is not None else None
        result = {
            "evicted_ticket_search_caches": evicted,
            "allocator_trimmed": trimmed,
            "rss_mb": rss_mb,
            "interval_s": _PERIODIC_MEMORY_HYGIENE_INTERVAL_S,
        }
        emit_lens_nexus_event(
            event="lens.memory.hygiene_tick",
            summary=(
                f"Periodic memory hygiene tick: evicted={evicted}, "
                f"trimmed={trimmed}, rss_mb={rss_mb}"
            ),
            level="info",
            component="lens.memory",
            outcome="ok",
            data=result,
        )
        return result
    except Exception as exc:  # noqa: BLE001 - log and survive periodic hygiene errors
        logger.warning("[electron-bridge] periodic memory hygiene failed", exc_info=True)
        try:
            emit_lens_nexus_event(
                event="lens.memory.hygiene_tick",
                summary=f"Periodic memory hygiene failed: {type(exc).__name__}: {exc}",
                level="warn",
                component="lens.memory",
                outcome="fail",
                error=f"{type(exc).__name__}: {exc}",
                data={
                    "evicted_ticket_search_caches": evicted,
                    "allocator_trimmed": trimmed,
                    "interval_s": _PERIODIC_MEMORY_HYGIENE_INTERVAL_S,
                },
            )
        except Exception:  # noqa: BLE001
            pass
        return {
            "evicted_ticket_search_caches": evicted,
            "allocator_trimmed": trimmed,
            "error": f"{type(exc).__name__}: {exc}",
        }


async def main() -> None:
    from lens.runtime.app import construct_services_fast
    from lens.runtime.command import _REGISTRY, ensure_domain_loaded

    # Dev forensics: enable faulthandler on fatal native signals (SIGBUS, SIGSEGV,
    # SIGABRT, SIGFPE) so crashes dump every thread's Python stack to stderr
    # (captured as [lens-python] in Electron logs), and keep `kill -USR1 <pid>`
    # for live wedge forensics (bit us and SIGBUS).
    import faulthandler
    import signal
    _enable_crash_faulthandler()
    sigusr1 = getattr(signal, "SIGUSR1", None)
    if sigusr1 is not None and hasattr(faulthandler, "register"):
        faulthandler.register(sigusr1, all_threads=True)

    from lens.domains.board import delivery as board_delivery
    from lens.domains.board import scheduler as board_scheduler

    loop = asyncio.get_running_loop()
    log_active_event_loop(
        loop,
        component="lens.electron_bridge",
        selection=_EVENT_LOOP_SELECTION,
    )
    board_delivery.set_host_async_loop(loop)
    # bridge-first boot — register instant kernel doors + lazy loaders
    # so read_stdin accepts first-paint RPCs immediately, then warm remaining
    # domains and plugins in the background.
    warmup_domains, lazy_plugins = construct_services_fast()
    logger.info(
        "[electron-bridge] ready — %d eager commands registered (%d lazy domains queued)",
        len(_REGISTRY),
        len(warmup_domains),
    )
    app_handle = ElectronAppHandle()
    board_delivery.set_host_app_handle(app_handle)
    # Seed default team-brief.md / team-rules.md before accepting any RPC so
    # an early agent launch or settings read never misses the brief.
    try:
        from lens.domains.projects.role_skills import ensure_default_team_rules

        ensure_default_team_rules()
    except Exception:  # noqa: BLE001 - starter rules seed is best-effort
        logger.warning("[electron-bridge] could not seed default team-rules.md", exc_info=True)
    # Start serving stdin RPCs immediately; run non-blocking
    # background startup chores (domain/plugin warmup, board scheduler,
    # reply door, MCP hub providers) concurrently so first UI paint never
    # waits on unused services or subprocess startup.
    stdin_task = asyncio.create_task(read_stdin(app_handle), name="electron-bridge-stdin")

    async def _deferred_startup() -> None:
        # Give Chromium's renderer a brief quiet window to parse & paint first
        # frame before background Python domain imports & BoardScheduler compete for CPU.
        # Any RPC arriving earlier still loads its own domain on-demand immediately.
        warmup_delay_s = _positive_float_env("LENS_BRIDGE_WARMUP_DELAY_S", 1.2)
        if os.getenv("LENS_BRIDGE_WARMUP_DELAY_S", "").strip() == "0":
            warmup_delay_s = 0.0
        await asyncio.sleep(warmup_delay_s)
        warmup_started = time.monotonic()
        failed_warmup: list[str] = []
        for domain in warmup_domains:
            try:
                await asyncio.to_thread(ensure_domain_loaded, domain)
            except Exception:  # noqa: BLE001 - isolated lazy warmup failure
                logger.warning("[electron-bridge] lazy warmup failed for domain=%s; will retry", domain, exc_info=True)
                failed_warmup.append(domain)
            await asyncio.sleep(0)
        for domain in failed_warmup:
            try:
                await asyncio.to_thread(ensure_domain_loaded, domain)
            except Exception:  # noqa: BLE001
                logger.warning("[electron-bridge] lazy warmup retry failed for domain=%s", domain, exc_info=True)
            await asyncio.sleep(0)
        try:
            await asyncio.to_thread(lazy_plugins.reconcile_once)
        except Exception:  # noqa: BLE001
            logger.warning("[electron-bridge] plugin reconcile failed", exc_info=True)
        try:
            board_scheduler.start_board_scheduler()
        except Exception:  # noqa: BLE001
            logger.warning("[electron-bridge] board scheduler startup failed", exc_info=True)
        try:
            from lens.domains.projects.project_git import ensure_existing_project_repos

            await asyncio.to_thread(ensure_existing_project_repos)
        except Exception:  # noqa: BLE001 - best-effort one-time git init for existing projects
            logger.warning("[electron-bridge] project git initialization sweep failed", exc_info=True)
        await _start_comment_reply_door(app_handle)
        await _start_mcp_hub_providers(app_handle)
        warmup_ms = round((time.monotonic() - warmup_started) * 1000.0, 1)
        try:
            from lens.trace_context import emit_lens_nexus_event

            emit_lens_nexus_event(
                event="lens.bridge.deferred_warmup",
                summary=(
                    f"Deferred bridge warmup complete in {warmup_ms:.0f}ms "
                    f"(delay={warmup_delay_s:.1f}s, domains={len(warmup_domains)}, retries={len(failed_warmup)})"
                ),
                level="info",
                component="lens.electron_bridge",
                outcome="ok",
                duration_ms=warmup_ms,
                data={
                    "delay_s": warmup_delay_s,
                    "domain_count": len(warmup_domains),
                    "retry_count": len(failed_warmup),
                    "duration_ms": warmup_ms,
                },
            )
        except Exception:  # noqa: BLE001
            pass

    startup_task = asyncio.create_task(_deferred_startup(), name="electron-bridge-startup")

    async def _periodic_memory_hygiene() -> None:
        """Periodically evict idle backend caches and return freed glibc arenas to Linux."""
        while True:
            await asyncio.sleep(_PERIODIC_MEMORY_HYGIENE_INTERVAL_S)
            await _run_memory_hygiene_tick()

    hygiene_task = asyncio.create_task(_periodic_memory_hygiene(), name="electron-bridge-memory-hygiene")
    installed_signals: list[int] = []
    for sig in (signal.SIGTERM, signal.SIGINT):
        try:
            loop.add_signal_handler(sig, stdin_task.cancel)
            installed_signals.append(sig)
        except (NotImplementedError, RuntimeError, ValueError):
            pass
    try:
        await stdin_task
    except asyncio.CancelledError:
        logger.info("[electron-bridge] shutdown signal received; draining providers")
    finally:
        # Electron ends this process after a short while: what has to be saved starts before
        # anything else is waited for, and nothing below holds the loop.
        from lens.plugin.host import shut_down_backends

        saving = asyncio.create_task(shut_down_backends())
        for bg_task in (hygiene_task, startup_task):
            if not bg_task.done():
                bg_task.cancel()
                try:
                    await bg_task
                except (asyncio.CancelledError, Exception):
                    pass
        for sig in installed_signals:
            try:
                loop.remove_signal_handler(sig)
            except (NotImplementedError, RuntimeError, ValueError):
                pass
        async def _flush_project_git() -> None:
            try:
                from lens.domains.projects.project_git import flush_all_project_git_commits

                await asyncio.to_thread(flush_all_project_git_commits, timeout=5.0)
            except Exception:  # noqa: BLE001 - best-effort shutdown flush
                logger.debug("[electron-bridge] project git flush failed on shutdown", exc_info=True)

        await asyncio.gather(
            saving,
            _stop_mcp_hub_providers(),
            asyncio.to_thread(board_scheduler.stop_board_scheduler),
            _flush_project_git(),
        )
        board_delivery.set_host_app_handle(None)
        board_delivery.set_host_async_loop(None)


async def _start_comment_reply_door(app_handle: ElectronAppHandle) -> None:
    """The local reply door (C39): agents answer comment threads through it.

    Optional: when it cannot start (another Lens owns this profile, an unsafe
    directory, an unsupported platform) Lens keeps running and sending a
    comment to an agent is refused with that reason."""
    try:
        from lens.domains.comments.reply_ingress import start_reply_ingress

        status = await start_reply_ingress(app_handle)
        logger.info("[electron-bridge] comment reply door: %s %s", status.state, status.reason)
    except Exception:  # noqa: BLE001 - never take the bridge down
        logger.warning("[electron-bridge] comment reply door failed to start", exc_info=True)


async def _start_mcp_hub_providers(app_handle: ElectronAppHandle) -> None:
    """Publish manifest-declared plugin MCP tools to the local Nexus MCP Hub.

    Optional: when the hub is offline or unavailable, Lens keeps running and
    the background supervisor retries cleanly until the hub becomes ready."""
    try:
        from lens.plugin.mcp_hub_provider import start_mcp_hub_providers

        host = await start_mcp_hub_providers(app_handle)
        if host is not None:
            logger.info("[electron-bridge] MCP hub dynamic provider host started")
    except Exception:  # noqa: BLE001 - never take the bridge down
        logger.warning("[electron-bridge] MCP hub provider host failed to start", exc_info=True)


async def _stop_mcp_hub_providers() -> None:
    try:
        from lens.plugin.mcp_hub_provider import stop_mcp_hub_providers

        await stop_mcp_hub_providers()
    except Exception:  # noqa: BLE001 - shutdown best-effort
        logger.warning("[electron-bridge] MCP hub provider host stop failed", exc_info=True)


# ---------------------------------------------------------------------------
# Transport: stdout line encoding + UI-payload bounding (Electron-specific)
# ---------------------------------------------------------------------------

def _fits_whole(value: Any, max_chars: int) -> bool:
    """Every string in ``value`` is at most ``max_chars`` long."""
    if isinstance(value, str):
        return len(value) <= max_chars
    if isinstance(value, dict):
        return all(_fits_whole(item, max_chars) for item in value.values())
    if isinstance(value, (list, tuple)):
        return all(_fits_whole(item, max_chars) for item in value)
    return True


def _marked_incomplete(result: Any) -> Any:
    """A "whole_or_marked" result that will be bounded: ``truncated`` true and no
    ``content_hash``. Only results that declared the policy are marked; another
    payload's ``truncated`` may mean something else (a tree's depth, a list's rows)."""
    if not isinstance(result, dict):
        return result
    marked = {**result, "truncated": True}
    if "content_hash" in marked:
        marked["content_hash"] = None
    return marked


def _encode_whole(payload: dict[str, Any], policy: str) -> str | None:
    """A response whose result must not be shortened silently: its line, whole,
    or None when it cannot be sent whole (the caller applies ``policy``)."""
    result = payload.get("result")
    if not _fits_whole(result, MAX_BRIDGE_WHOLE_TEXT_CHARS):
        return None
    encoded = json.dumps(payload, separators=(",", ":"))
    return encoded if len(encoded) <= MAX_BRIDGE_LINE_CHARS else None


def write_line(payload: dict[str, Any]) -> None:
    policy = payload.get(_TRANSPORT_KEY)
    if policy is not None:
        payload = {key: value for key, value in payload.items() if key != _TRANSPORT_KEY}
    encoded: str | None = None
    if policy is not None and payload.get("type") == "response" and payload.get("ok") is True:
        encoded = _encode_whole(payload, policy)
        if encoded is None and policy == "whole_or_refused":
            logger.error(
                "Electron bridge refusing a result it cannot send whole: id=%s", payload.get("id"),
            )
            encoded = json.dumps({
                "type": "response", "id": payload.get("id"), "ok": False,
                "error": (
                    "Lens could not send the whole file to the editor, so it was not opened. "
                    "Use an external editor for this file."
                ),
            }, separators=(",", ":"))
    if payload.get("type") == "threadCli":
        # The CLI frame is already bounded. Do not apply display truncation
        # to a mutation that must carry the original body exactly.
        encoded = json.dumps(payload, separators=(",", ":"))
        if len(encoded) > MAX_BRIDGE_LINE_CHARS:
            raise ValueError("Discussion command too large")
    if encoded is None:
        if policy == "whole_or_marked" and payload.get("type") == "response":
            # It may now be shortened: it says so itself, and names no revision.
            payload = {**payload, "result": _marked_incomplete(payload.get("result"))}
        encoded = _encode_compacted(payload)
    encoded_len = len(encoded)
    with _STDOUT_LOCK:
        sys.stdout.write(encoded + "\n")
        sys.stdout.flush()
    del encoded
    _note_large_payload(encoded_len)


_STANDARD_OK_RESPONSE_KEYS = frozenset({"type", "id", "ok", "result"})


def _encode_compacted(payload: dict[str, Any]) -> str:
    # Fast path for cached JsonReadyDict responses: memoize the compacted result
    # JSON string keyed on the active bridge limits so warm full-board reads skip
    # both compact_for_bridge and json.dumps.
    result = payload.get("result")
    if (
        type(result) is JsonReadyDict
        and payload.get("type") == "response"
        and payload.get("ok") is True
        and _STANDARD_OK_RESPONSE_KEYS.issuperset(payload.keys())
    ):
        limits_key = (MAX_BRIDGE_STRING_CHARS, MAX_BRIDGE_LIST_ITEMS, MAX_BRIDGE_DEPTH)
        cached_pair = result._bridge_encoded_cache
        cached_json = cached_pair[1] if cached_pair is not None and cached_pair[0] == limits_key else None
        if cached_json is None:
            compacted_result = compact_for_bridge(
                result,
                max_string_chars=MAX_BRIDGE_STRING_CHARS,
                max_list_items=MAX_BRIDGE_LIST_ITEMS,
                depth=1,
            )
            candidate_json = json.dumps(compacted_result, separators=(",", ":"))
            if len(candidate_json) <= MAX_BRIDGE_LINE_CHARS - 256:
                result._bridge_encoded_cache = (limits_key, candidate_json)
                cached_json = candidate_json
        if cached_json is not None:
            encoded_id = json.dumps(
                compact_for_bridge(
                    payload.get("id"),
                    max_string_chars=MAX_BRIDGE_STRING_CHARS,
                    max_list_items=MAX_BRIDGE_LIST_ITEMS,
                    depth=1,
                ),
                separators=(",", ":"),
            )
            line = f'{{"type":"response","id":{encoded_id},"ok":true,"result":{cached_json}}}'
            if len(line) <= MAX_BRIDGE_LINE_CHARS:
                return line

    compacted = compact_for_bridge(payload)
    encoded = json.dumps(compacted, separators=(",", ":"))
    if len(encoded) > MAX_BRIDGE_LINE_CHARS:
        compacted = compact_for_bridge(
            payload,
            max_string_chars=max(20000, MAX_BRIDGE_STRING_CHARS // 10),
            max_list_items=max(100, MAX_BRIDGE_LIST_ITEMS // 10),
        )
        encoded = json.dumps(compacted, separators=(",", ":"))
    if len(encoded) > MAX_BRIDGE_LINE_CHARS:
        logger.error(
            "Electron bridge dropping oversized payload: type=%s event=%s chars=%s",
            payload.get("type"), payload.get("event"), len(encoded),
        )
        if payload.get("type") == "response":
            fallback: dict[str, Any] = {
                "type": "response", "id": payload.get("id"), "ok": False,
                "error": "Electron bridge response exceeded UI transport limit",
            }
        else:
            fallback = {
                "type": payload.get("type"), "event": payload.get("event"),
                "payload": {"lens_truncated": True, "reason": "electron_bridge_payload_too_large"},
            }
        encoded = json.dumps(fallback, separators=(",", ":"))
    return encoded


def compact_for_bridge(
    value: Any,
    *,
    max_string_chars: int = MAX_BRIDGE_STRING_CHARS,
    max_list_items: int = MAX_BRIDGE_LIST_ITEMS,
    depth: int = 0,
) -> Any:
    """Bound UI transport payloads before they enter Electron's V8 heap (display guard
    only — never mutates backend state). File text that must not pass shortened
    declares ``lens_transport`` and is handled by ``write_line`` ."""
    if depth > MAX_BRIDGE_DEPTH:
        return {"lens_truncated": True, "reason": "max_bridge_depth"}
    if value is None or isinstance(value, (bool, int, float)):
        return value
    if isinstance(value, str):
        if len(value) <= max_string_chars:
            return value
        head = value[:max_string_chars]
        return f"{head}{transport_truncation_marker(len(value) - max_string_chars)}"
    if isinstance(value, list):
        truncated_list = len(value) > max_list_items
        limit = max_list_items if truncated_list else len(value)
        changed = truncated_list
        out: list[Any] | None = None
        next_depth = depth + 1
        for idx in range(limit):
            item = value[idx]
            compacted_item = compact_for_bridge(
                item,
                max_string_chars=max_string_chars,
                max_list_items=max_list_items,
                depth=next_depth,
            )
            if not changed and compacted_item is not item:
                changed = True
                out = list(value[:idx])
            if changed:
                if out is None:
                    out = list(value[:idx])
                out.append(compacted_item)
        if not changed:
            return value
        assert out is not None
        if truncated_list:
            out.append({"lens_truncated": True, "reason": "max_bridge_list_items", "remaining_items": len(value) - max_list_items})
        return out
    if isinstance(value, dict):
        changed = False
        out_dict: dict[str, Any] | None = None
        next_depth = depth + 1
        for k, v in value.items():
            sk = k if type(k) is str else str(k)
            compacted_v = compact_for_bridge(
                v,
                max_string_chars=max_string_chars,
                max_list_items=max_list_items,
                depth=next_depth,
            )
            if not changed and (sk is not k or compacted_v is not v):
                changed = True
                out_dict = {}
                for prev_k, prev_v in value.items():
                    if prev_k is k:
                        break
                    out_dict[prev_k] = prev_v
            if changed:
                assert out_dict is not None
                out_dict[sk] = compacted_v
        return out_dict if changed else value
    if isinstance(value, BaseModel):
        return compact_for_bridge(value.model_dump(), max_string_chars=max_string_chars, max_list_items=max_list_items, depth=depth + 1)
    if isinstance(value, (tuple, set)):
        return compact_for_bridge(list(value), max_string_chars=max_string_chars, max_list_items=max_list_items, depth=depth + 1)
    if hasattr(value, "model_dump"):
        try:
            return compact_for_bridge(value.model_dump(), max_string_chars=max_string_chars, max_list_items=max_list_items, depth=depth + 1)
        except Exception:
            return str(value)
    try:
        json.dumps(value)
    except TypeError:
        return str(value)
    return value


def serialize(value: Any) -> Any:
    if value is None or isinstance(value, (bool, int, float, str)):
        return value
    if type(value) is JsonReadyDict:
        return value
    if isinstance(value, BaseModel):
        return to_jsonable(value)
    if isinstance(value, (list, tuple)):
        return [serialize(v) for v in value]
    if isinstance(value, (set, frozenset)):
        return [serialize(v) for v in sorted(value, key=repr)]
    if isinstance(value, dict):
        return {k: serialize(v) for k, v in value.items()}
    if hasattr(value, "model_dump"):
        try:
            return serialize(value.model_dump())
        except Exception:
            return str(value)
    try:
        json.dumps(value)
    except TypeError:
        return str(value)
    return value


def _enable_crash_faulthandler() -> None:
    """Dump all Python thread stacks to stderr on fatal native signals."""
    import faulthandler

    try:
        faulthandler.enable(file=sys.stderr, all_threads=True)
    except Exception:
        # Tests may replace sys.stderr with an in-memory buffer lacking fileno().
        pass


if __name__ == "__main__":
    # Force-exit via os._exit because read_stdin's blocking
    # run_in_executor(sys.stdin.readline) thread would otherwise hang a clean
    # interpreter shutdown. But the exit code must reflect reality: a startup
    # failure (e.g. egregore not importable) has to be LOUD, not masked as a
    # clean "exited (0)" that leaves the Electron shell guessing.
    set_bridge_log_mode(os.environ.get("LENS_BRIDGE_LOG_MODE", "everything"))
    _enable_crash_faulthandler()
    exit_code = 0
    try:
        _EVENT_LOOP_SELECTION = install_preferred_event_loop()
        asyncio.run(main())
    except KeyboardInterrupt:
        pass
    except BaseException:
        traceback.print_exc()
        sys.stderr.flush()
        exit_code = 1
    finally:
        sys.stdout.flush()
        sys.stderr.flush()
        os._exit(exit_code)
