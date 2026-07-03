"""The AG-UI observe reader — live session/thread feeds, never polling.

One background reader per observed target: streams
``GET /api/agui/observe?session=<name>`` (SSE), normalizes events into a ring
buffer the ``observe_tail`` verb serves. Reconnects with backoff; the buffer
carries a ``live`` flag so surfaces can render stream state honestly.

Wire shape provenance: the webui's observe consumer (Lane B,
``front_end/src/routes/agent.$handle.tsx``) — SSE ``data:`` lines carrying
JSON events. Field mapping is defensive: unknown event shapes are kept as
opaque text rows rather than dropped, and the exact schema is re-pinned when
harbor freezes the deploy snapshot.
"""

from __future__ import annotations

import json
import logging
import threading
import time
from collections import deque
from typing import Any

import httpx

logger = logging.getLogger(__name__)

_BUFFER_SIZE = 500
_BACKOFF_BASE_S = 1.0
_BACKOFF_MAX_S = 30.0


class ObserveReader:
    """One reader per target; thread-safe tail reads."""

    def __init__(self, base_url: str, headers: dict[str, str], name: str):
        self._base_url = base_url
        self._headers = headers
        self.name = name
        self._events: deque[dict[str, Any]] = deque(maxlen=_BUFFER_SIZE)
        self._lock = threading.Lock()
        self._stop = threading.Event()
        self.live = False
        self._thread = threading.Thread(
            target=self._run, daemon=True, name=f"nexus-observe:{name}",
        )
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()

    def tail(self, limit: int = 200) -> list[dict[str, Any]]:
        with self._lock:
            return list(self._events)[-limit:]

    # -- internals -----------------------------------------------------------
    def _run(self) -> None:
        backoff = _BACKOFF_BASE_S
        while not self._stop.is_set():
            try:
                with httpx.Client(
                    base_url=self._base_url,
                    headers=self._headers,
                    timeout=httpx.Timeout(5.0, read=None),
                ) as client:
                    with client.stream(
                        "GET", "/api/agui/observe",
                        params={"session": self.name},
                    ) as response:
                        response.raise_for_status()
                        self.live = True
                        backoff = _BACKOFF_BASE_S
                        for line in response.iter_lines():
                            if self._stop.is_set():
                                return
                            self._consume_line(line)
            except httpx.HTTPError as err:
                self.live = False
                logger.warning(
                    "observe stream for %s dropped: %s (retry in %.0fs)",
                    self.name, err, backoff,
                )
            self.live = False
            if self._stop.wait(backoff):
                return
            backoff = min(backoff * 2, _BACKOFF_MAX_S)

    def _consume_line(self, line: str) -> None:
        if not line.startswith("data:"):
            return
        payload = line[len("data:"):].strip()
        if not payload:
            return
        try:
            event = json.loads(payload)
        except json.JSONDecodeError:
            return
        normalized = _normalize(event)
        if normalized is not None:
            with self._lock:
                self._events.append(normalized)


def _normalize(event: Any) -> dict[str, Any] | None:
    """AG-UI event → row: operator-injected input vs agent output text.
    Defensive: anything with readable text survives as an opaque row."""
    if not isinstance(event, dict):
        return None
    kind = str(event.get("type", ""))
    text = (
        event.get("delta")
        or event.get("text")
        or event.get("content")
        or event.get("message")
    )
    if not isinstance(text, str) or not text:
        return None
    role = "operator" if "input" in kind or event.get("role") == "user" else "agent"
    when = event.get("timestamp") or event.get("when") or int(time.time() * 1000)
    return {
        "role": role,
        "from": event.get("from"),
        "when": int(when),
        "text": text,
    }


class ObserveRegistry:
    """Readers keyed by target; one per observed session/thread."""

    def __init__(self) -> None:
        self._readers: dict[str, ObserveReader] = {}
        self._lock = threading.Lock()

    def ensure(
        self, base_url: str, headers: dict[str, str], name: str
    ) -> ObserveReader:
        with self._lock:
            reader = self._readers.get(name)
            if reader is None:
                reader = ObserveReader(base_url, headers, name)
                self._readers[name] = reader
            return reader

    def stop(self, name: str) -> None:
        with self._lock:
            reader = self._readers.pop(name, None)
        if reader is not None:
            reader.stop()

    def stop_all(self) -> None:
        with self._lock:
            readers = list(self._readers.values())
            self._readers.clear()
        for reader in readers:
            reader.stop()
