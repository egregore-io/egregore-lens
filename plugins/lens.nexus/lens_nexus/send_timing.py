"""Best-effort send timings. No payloads, caller names, URLs or free-form errors."""
from __future__ import annotations

from contextvars import ContextVar
import hashlib
import json
import logging
import queue
import re
import threading
import time

logger = logging.getLogger(__name__)
_MESSAGE = re.compile(r"m_[0-9a-f]{32}")
_COMMAND = re.compile(r"cmd_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")

# Lens routes INFO to a rotating file and the frontend. Neither sink may
# hold up submission. Under pressure drop diagnostics, never user input.
_events: queue.Queue[dict] = queue.Queue(maxsize=512)
_worker: threading.Thread | None = None
_startup = threading.Lock()


def _write() -> None:
    while True:
        event = _events.get()
        try:
            logger.info("nexus_send %s", json.dumps(event, separators=(",", ":")))
        except Exception:
            pass
        finally:
            _events.task_done()


def _enqueue(event: dict) -> None:
    global _worker
    if _worker is None or not _worker.is_alive():
        with _startup:
            if _worker is None or not _worker.is_alive():
                _worker = threading.Thread(target=_write, name="nexus-send-timing", daemon=True)
                _worker.start()
    _events.put_nowait(event)


class SendTiming:
    """Only the digest crosses the async boundary; the wire is unchanged."""

    def __init__(self, command: str, client_id: str | None):
        self.started = time.monotonic_ns()
        self.fields = {"command": "nexus." + command}
        self.queued: int | None = None
        if isinstance(client_id, str) and 0 < len(client_id) <= 512:
            self.fields["clientHash"] = hashlib.sha256(client_id.encode("utf-8", "replace")).hexdigest()[:16]

    def receipt(self, message_id: object) -> None:
        if isinstance(message_id, str) and _MESSAGE.fullmatch(message_id):
            self.fields["messageId"] = message_id

    def emit(self, stage: str, command_id: object = None) -> None:
        try:
            now = time.monotonic_ns()
            event = dict(self.fields, stage=stage, atMs=time.time_ns() // 1_000_000,
                         elapsedMs=(now - self.started) // 1_000_000)
            if isinstance(command_id, str) and _COMMAND.fullmatch(command_id):
                event["commandId"] = command_id
            if stage == "submit" and self.queued is not None:
                event["queueWaitMs"] = (now - self.queued) // 1_000_000
            _enqueue(event)
        except Exception:
            pass  # Diagnostics never change whether a send is attempted.


current_send: ContextVar[SendTiming | None] = ContextVar("nexus_send", default=None)
