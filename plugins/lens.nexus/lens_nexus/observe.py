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

import hashlib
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
# The claude forwarder double-emits assistant text (distinct messageIds,
# same content, seconds apart) until harbor's producer fix lands. Same safe
# key as his store sweep: identical content within a tight window is a dup;
# a real repeat ("Noted." hours later) is far outside it.
_DUP_WINDOW_MS = 10_000
_SUPERSEDED_FRAGMENT_MIN_CHARS = 16
_SUPERSEDED_FRAGMENT_SCAN_LIMIT = 12


class ObserveReader:
    """One reader per target; thread-safe tail reads."""

    def __init__(self, base_url: str, headers: dict[str, str], name: str):
        self._base_url = base_url
        self._headers = headers
        self.name = name
        self._events: deque[dict[str, Any]] = deque(maxlen=_BUFFER_SIZE)
        # Open tool calls by toolCallId — rows are mutated IN PLACE as
        # ARGS/RESULT events land (the deque holds the same dict objects).
        self._open_tools: dict[str, dict[str, Any]] = {}
        # Ids already settled by RUN_FINISHED: a placeholder START arriving
        # after the turn closed must NOT mint a second row with the same id
        # (dup React keys downstream).
        self._settled_tools: set[str] = set()
        # At-least-once redelivery guard. The gateway can reuse streamEventId
        # for START/CONTENT/END in the same turn, so dedupe exact event
        # payloads rather than treating streamEventId as a unique event id.
        self._seen_event_keys: set[str] = set()
        # Open text messages by messageId — with #72 token streaming, CONTENT
        # deltas arrive word-by-word; ONE row per message, grown in place
        # (a new row per delta rendered every word as its own turn).
        self._open_messages: dict[str, dict[str, Any]] = {}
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
            rows = [
                event
                for event in self._events
                if event.get("tool") or event.get("text")
            ]
            return rows[-limit:]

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
                        # The gateway REPLAYS history from scratch on every
                        # connect — start each connection from an empty
                        # buffer or every reconnect (daemon restart, blip)
                        # doubles the whole transcript.
                        with self._lock:
                            self._events.clear()
                            self._open_tools.clear()
                            self._settled_tools.clear()
                            self._seen_event_keys.clear()
                            self._open_messages.clear()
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
        if isinstance(event, dict):
            stream_id = event.get("streamEventId")
            event_key = _event_dedupe_key(event)
            if event_key is not None:
                with self._lock:
                    if event_key in self._seen_event_keys:
                        return
                    self._seen_event_keys.add(event_key)
                self._last_stream_id = str(stream_id)
            else:
                self._last_stream_id = None
        if isinstance(event, dict) and str(event.get("type", "")).startswith(
            "TEXT_MESSAGE"
        ):
            self._consume_text(event)
            return
        if isinstance(event, dict) and str(event.get("type", "")).startswith(
            "TOOL_CALL"
        ):
            self._consume_tool(event)
            return
        if isinstance(event, dict) and event.get("type") == "RUN_FINISHED":
            # Turn is over: no RESULT is coming for anything still running —
            # settle those rows instead of leaving eternal "running" chips,
            # and drop the id map (ids never repeat across turns).
            with self._lock:
                for open_row in self._open_tools.values():
                    if open_row["tool"]["status"] == "running":
                        open_row["tool"]["status"] = "done"
                self._settled_tools.update(self._open_tools)
                self._open_tools.clear()
            return
        normalized = _normalize(event)
        if normalized is not None:
            with self._lock:
                if self._recent_duplicate(
                    normalized["role"], normalized["text"], normalized["when"]
                ) is None:
                    self._events.append(normalized)

    def _recent_duplicate(
        self,
        role: str,
        text: str,
        when_ms: int,
        exclude: dict[str, Any] | None = None,
    ) -> dict[str, Any] | None:
        """The identical text row (same role, same content) already sitting
        within the dup window, or None. Caller holds the lock."""
        if not text:
            return None
        for other in reversed(self._events):
            if other is exclude:
                continue
            if when_ms - int(other.get("when", 0)) > _DUP_WINDOW_MS:
                break
            if other.get("role") == role and other.get("text") == text:
                return other
        return None

    def _consume_text(self, event: dict[str, Any]) -> None:
        """TEXT_MESSAGE_* → one row per messageId, grown in place as #72
        token deltas stream in. START opens (or CONTENT implicitly opens for
        history replays that skip START); END settles."""
        kind = str(event.get("type", ""))
        message_id = event.get("messageId") or event.get("message_id")
        if not isinstance(message_id, str) or not message_id:
            return
        when = event.get("timestamp") or event.get("when")
        when_ms = int(when) if isinstance(when, (int, float)) else int(
            time.time() * 1000
        )
        role = (
            "operator"
            if event.get("role") == "user" or "input" in kind.lower()
            else "agent"
        )
        with self._lock:
            row = self._open_messages.get(message_id)
            if kind == "TEXT_MESSAGE_END":
                settled = self._open_messages.pop(message_id, None)
                # Forwarder double-emit guard: an identical settled row
                # within the window is a duplicate — tombstone it (empty
                # text rows never leave tail()).
                if settled is not None:
                    kept = self._recent_duplicate(
                        settled["role"], settled["text"], settled["when"], settled
                    )
                    if kept is not None:
                        logger.warning(
                            "nexus dup tombstone (#73 forensics): dropped"
                            " mid=%s sid=%s kept mid=%s sid=%s text=%r",
                            settled.get("mid"), settled.get("sid"),
                            kept.get("mid"), kept.get("sid"),
                            settled["text"][:60],
                        )
                        settled["text"] = ""
                    else:
                        self._merge_fragment_continuation(settled)
                return
            if row is None:
                stream_event_id = getattr(self, "_last_stream_id", None)
                row = {
                    "id": message_id,
                    "messageId": message_id,
                    "streamEventId": stream_event_id,
                    "role": role,
                    "from": event.get("from"),
                    "when": when_ms,
                    "text": "",
                    "mid": message_id,
                    "sid": stream_event_id,
                }
                if len(self._open_messages) > 64:
                    self._open_messages.clear()
                self._open_messages[message_id] = row
                self._events.append(row)
            if kind == "TEXT_MESSAGE_CONTENT":
                delta = event.get("delta") or event.get("text")
                if isinstance(delta, str):
                    row["text"] += delta
                    self._drop_superseded_fragments(row)

    def _drop_superseded_fragments(self, row: dict[str, Any]) -> None:
        """The live gateway stream can expose transient assistant chunks as
        separate message rows, while canonical replay later exposes only the
        completed row. If a newly-grown row contains recent same-role fragments
        in order, tombstone those fragments so tail() matches replay."""
        final = _compact_for_supersession(str(row.get("text") or ""))
        if len(final) < _SUPERSEDED_FRAGMENT_MIN_CHARS:
            return
        when = int(row.get("when", 0))
        role = row.get("role")
        candidates: list[dict[str, Any]] = []
        for other in reversed(self._events):
            if other is row:
                continue
            if other.get("tool"):
                if candidates:
                    break
                continue
            text = other.get("text")
            if not isinstance(text, str) or not text:
                continue
            if other.get("role") != role:
                break
            other_when = int(other.get("when", 0))
            if when - other_when > _DUP_WINDOW_MS:
                break
            candidates.append(other)
            if len(candidates) >= _SUPERSEDED_FRAGMENT_SCAN_LIMIT:
                break
        if not candidates:
            return
        candidates.reverse()
        cursor = 0
        combined_len = 0
        fragments = [
            _compact_for_supersession(str(candidate.get("text") or ""))
            for candidate in candidates
        ]
        if len(candidates) == 1:
            fragment = fragments[0]
            if (
                not fragment
                or len(fragment) < _SUPERSEDED_FRAGMENT_MIN_CHARS
                or len(fragment) / len(final) < 0.8
                or final.find(fragment) < 0
            ):
                return
            combined_len = len(fragment)
        else:
            for fragment in fragments:
                if not fragment:
                    continue
                combined_len += len(fragment)
                position = final.find(fragment, cursor)
                if position < 0:
                    return
                cursor = position + len(fragment)
        if combined_len < _SUPERSEDED_FRAGMENT_MIN_CHARS:
            return
        for candidate in candidates:
            candidate["text"] = ""
            for message_id, open_row in list(self._open_messages.items()):
                if open_row is candidate:
                    self._open_messages.pop(message_id, None)

    def _merge_fragment_continuation(self, row: dict[str, Any]) -> None:
        text = row.get("text")
        if not isinstance(text, str) or not text:
            return
        when = int(row.get("when", 0))
        role = row.get("role")
        previous: dict[str, Any] | None = None
        for other in reversed(self._events):
            if other is row:
                continue
            if other.get("tool"):
                break
            other_text = other.get("text")
            if not isinstance(other_text, str) or not other_text:
                continue
            if other.get("role") != role:
                break
            if when - int(other.get("when", 0)) > _DUP_WINDOW_MS:
                break
            previous = other
            break
        if previous is None:
            return
        previous_text = str(previous.get("text") or "")
        if not _looks_like_fragment_continuation(previous_text, text):
            return
        previous["text"] = previous_text + text
        row["text"] = ""
        for message_id, open_row in list(self._open_messages.items()):
            if open_row is row:
                self._open_messages.pop(message_id, None)

    def _consume_tool(self, event: dict[str, Any]) -> None:
        """TOOL_CALL_* → one row per call, appended on START and mutated in
        place as ARGS accumulate and RESULT completes it. Verified live wire
        shape (percy, 2026-07-05): toolCallName carries the literal command
        for shell calls; RESULT (no END on this gateway) carries content."""
        kind = str(event.get("type", ""))
        tool_id = event.get("toolCallId") or event.get("tool_call_id")
        if not isinstance(tool_id, str) or not tool_id:
            return
        when = event.get("timestamp") or event.get("when")
        when_ms = int(when) if isinstance(when, (int, float)) else int(
            time.time() * 1000
        )
        with self._lock:
            row = self._open_tools.get(tool_id)
            if kind == "TOOL_CALL_START":
                if row is None and tool_id in self._settled_tools:
                    # Placeholder START after RUN_FINISHED already settled this
                    # call — a second row here duplicates the id downstream.
                    return
                name = event.get("toolCallName") or event.get("tool_call_name")
                if row is not None:
                    # Duplicate START for an already-open call — the claude
                    # harness emits a second placeholder START ("tool") right
                    # before RESULT. ONE row per call: upgrade the name if the
                    # new one is real, never append a second row (that
                    # orphaned the first as an eternal "running" chip).
                    if (
                        isinstance(name, str)
                        and name
                        and name != "tool"
                        and row["tool"]["name"] in ("tool", "")
                    ):
                        row["tool"]["name"] = name
                    return
                stream_event_id = getattr(self, "_last_stream_id", None)
                row = {
                    "id": f"tool:{tool_id}",
                    "messageId": None,
                    "streamEventId": stream_event_id,
                    "role": "tool",
                    "from": None,
                    "when": when_ms,
                    "text": "",
                    "tool": {
                        "id": tool_id,
                        "name": name if isinstance(name, str) and name else "tool",
                        "status": "running",
                        "args": "",
                        "result": "",
                    },
                }
                if len(self._open_tools) > 256:
                    self._open_tools.clear()
                self._open_tools[tool_id] = row
                self._events.append(row)
                return
            if row is None:
                return
            if kind == "TOOL_CALL_ARGS":
                delta = event.get("delta")
                if isinstance(delta, str):
                    row["tool"]["args"] += delta
                return
            if kind in ("TOOL_CALL_END", "TOOL_CALL_RESULT"):
                status = str(event.get("status", ""))
                row["tool"]["status"] = (
                    "error" if status in ("error", "failed") else "done"
                )
                content = event.get("content")
                if isinstance(content, str):
                    row["tool"]["result"] = content
                # Keep the id mapped until RUN_FINISHED: the claude harness
                # sometimes emits its placeholder START ("tool") AFTER the
                # RESULT — popping here let that late START mint a phantom
                # second chip.


def _event_dedupe_key(event: dict[str, Any]) -> str | None:
    stream_id = event.get("streamEventId")
    if not isinstance(stream_id, (int, str)) or not str(stream_id):
        return None
    encoded = json.dumps(event, sort_keys=True, separators=(",", ":"), default=str)
    return hashlib.sha1(encoded.encode("utf-8")).hexdigest()


def _compact_for_supersession(text: str) -> str:
    return "".join(ch.lower() for ch in text if ch.isalnum())


def _looks_like_fragment_continuation(previous: str, current: str) -> bool:
    previous = previous.rstrip()
    if not previous or not current:
        return False
    stripped = current.lstrip()
    if not stripped:
        return False
    first = stripped[0]
    if current[0].isspace():
        return True
    if first.islower() or first.isdigit():
        return True
    if first in "`'\".,;:!?)]}%-–—/":
        return True
    return not previous.endswith((".", "!", "?", ")", "]", "}", "\"", "'", "`"))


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
