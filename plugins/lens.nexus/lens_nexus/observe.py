"""The AG-UI WebSocket observe reader — live session feeds, never polling."""

from __future__ import annotations

import hashlib
import asyncio
import json
import logging
import queue
import threading
import time
from collections import deque
from typing import Any
from urllib.parse import urlencode

import aiohttp
import httpx

logger = logging.getLogger(__name__)

_BUFFER_SIZE = 500
_BACKOFF_BASE_S = 0.75
_BACKOFF_MAX_S = 10.0
_HEARTBEAT_S = 15.0


class ObserveReader:
    """One reader per target; thread-safe tail reads."""

    def __init__(
        self,
        base_url: str,
        headers: dict[str, str],
        name: str,
        recorder: Any | None = None,
    ):
        self._base_url = base_url
        self._headers = headers
        self.name = name
        # PACT recorder (pact_recorder.PactRecorder) — settled rows only,
        # NEVER deltas. Its durable cursor seeds afterId so the first connect
        # replays exactly the gap since the last committed row. (The reader
        # itself keeps the gateway's default snapshot — the UI transcript is
        # served from this same socket, so the wire must not go tail-only.)
        self._recorder = recorder
        if recorder is not None:
            try:
                cursor = recorder.cursor(name)
            except Exception:  # noqa: BLE001 — a broken sidecar must not block observing
                logger.exception("pact recorder cursor read failed for %s", name)
                cursor = None
            if cursor:
                self._last_stream_id = str(cursor)
        self._events: deque[dict[str, Any]] = deque(maxlen=_BUFFER_SIZE)
        # Open tool calls by toolCallId — rows are mutated IN PLACE as
        # ARGS/RESULT events land (the deque holds the same dict objects).
        self._open_tools: dict[str, dict[str, Any]] = {}
        # Ids already settled by RUN_FINISHED: a placeholder START arriving
        # after the turn closed must NOT mint a second row with the same id
        # (dup React keys downstream).
        self._settled_tools: set[str] = set()
        # Same guard for TEXT messages: a reconnect whose afterId lands
        # MID-MESSAGE redelivers tail deltas ("er") and the settled text for
        # an already-rendered messageId — without this, the transcript grew
        # duplicate bubbles and Frankenstein rows like "erHello peter"
        # (Earl screenshot, 2026-07-11; the store was clean).
        self._settled_messages: set[str] = set()
        # A gateway history replay can regenerate a fallback messageId with a
        # different bracket sequence while retaining the same durable stream
        # anchor. Collapse that replay at the reader boundary so it never
        # reaches the transcript or recorder as a second row.
        self._settled_message_keys: set[str] = set()
        # At-least-once redelivery guard. The gateway can reuse streamEventId
        # for START/CONTENT/END in the same turn, so dedupe exact event
        # payloads rather than treating streamEventId as a unique event id.
        self._seen_event_keys: set[str] = set()
        # Open text messages by messageId — with #72 token streaming, CONTENT
        # deltas arrive word-by-word; ONE row per message, grown in place
        # (a new row per delta rendered every word as its own turn).
        self._open_messages: dict[str, dict[str, Any]] = {}
        self._input_queue: queue.Queue[dict[str, Any] | None] = queue.Queue()
        # Structured command surface (SPEC-ws-full-command-access v1): the
        # last commands.catalog frame, and terminal command replies keyed by
        # clientCommandId (command.done / command.err) for backend waiters.
        self._catalog: dict[str, Any] | None = None
        self._command_results: dict[str, dict[str, Any]] = {}
        # Terminal steer replies keyed by clientMessageId. Codex steer rides
        # this session socket, but remains a distinct operation from normal
        # input so Queue and Steer never collapse in the Lens adapter.
        self._steer_results: dict[str, dict[str, Any]] = {}
        # Rejected sends (input.err): the gateway correlates by clientMessageId; dropping
        # these made a denied/failed send silently vanish from the UI (nexus WS contract
        # audit, 2026-07-11). Bounded ring for the backend/UI to surface.
        self._input_errors: deque[dict[str, Any]] = deque(maxlen=32)
        self._lock = threading.Lock()
        self._stop = threading.Event()
        self.live = False
        # True between RUN_STARTED and RUN_FINISHED/RUN_ERROR — the agent is
        # mid-turn. Drives the composer's Queue/Steer fork (core generic).
        self.turn_active = False
        self._thread = threading.Thread(
            target=self._run, daemon=True, name=f"nexus-observe:{name}",
        )
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        self._input_queue.put(None)

    def tail(self, limit: int = 200) -> list[dict[str, Any]]:
        with self._lock:
            rows = [
                event
                for event in self._events
                if event.get("tool") or event.get("text")
            ]
            return rows[-limit:]

    def send_input(
        self,
        text: str,
        *,
        client_message_id: str | None = None,
        agent_id: str | None = None,
    ) -> None:
        if self._stop.is_set():
            raise RuntimeError(f"observe websocket for {self.name} is stopped")
        payload: dict[str, Any] = {"t": "input", "text": text}
        if client_message_id:
            payload["clientMessageId"] = client_message_id
        if agent_id:
            payload["agentId"] = agent_id
        self._input_queue.put(payload)

    def send_steer(
        self,
        text: str,
        *,
        client_message_id: str,
        agent_id: str | None = None,
    ) -> None:
        if self._stop.is_set():
            raise RuntimeError(f"observe websocket for {self.name} is stopped")
        if not self.live:
            raise RuntimeError(f"observe websocket for {self.name} is not connected")
        target: str | dict[str, str] = self.name
        if agent_id:
            target = {"name": self.name, "agentId": agent_id}
        self._input_queue.put(
            {
                "t": "steer",
                "target": target,
                "text": text,
                "clientMessageId": client_message_id,
            }
        )

    def send_commands_list(self) -> None:
        """Ask the gateway for this session's command catalog."""
        if self._stop.is_set():
            raise RuntimeError(f"observe websocket for {self.name} is stopped")
        self._input_queue.put({"t": "commands.list", "target": self.name})

    def send_command(
        self,
        command: str,
        *,
        args: dict[str, Any] | None = None,
        client_command_id: str,
    ) -> None:
        """Send one structured command envelope; the terminal reply lands in
        command_result(client_command_id)."""
        if self._stop.is_set():
            raise RuntimeError(f"observe websocket for {self.name} is stopped")
        payload: dict[str, Any] = {
            "t": "command",
            "name": command,
            "target": self.name,
            "clientCommandId": client_command_id,
        }
        if args:
            payload["args"] = args
        self._input_queue.put(payload)

    def catalog(self) -> dict[str, Any] | None:
        with self._lock:
            return self._catalog

    def command_result(self, client_command_id: str) -> dict[str, Any] | None:
        with self._lock:
            return self._command_results.get(client_command_id)

    def steer_result(self, client_message_id: str) -> dict[str, Any] | None:
        with self._lock:
            return self._steer_results.get(client_message_id)

    def input_errors(self) -> list[dict[str, Any]]:
        """Recent gateway-rejected sends (input.err frames), oldest first."""
        with self._lock:
            return list(self._input_errors)

    # -- internals -----------------------------------------------------------
    def _run(self) -> None:
        backoff = _BACKOFF_BASE_S
        while not self._stop.is_set():
            try:
                asyncio.run(self._run_ws_once())
                backoff = _BACKOFF_BASE_S
            except (aiohttp.ClientError, OSError, RuntimeError) as err:
                self.live = False
                logger.warning(
                    "observe websocket for %s dropped: %s (retry in %.0fs)",
                    self.name, err, backoff,
                )
            self.live = False
            if self._stop.wait(backoff):
                return
            backoff = min(backoff * 2, _BACKOFF_MAX_S)

    async def _run_ws_once(self) -> None:
        url = self._ws_url()
        async with aiohttp.ClientSession(headers=self._headers) as session:
            async with session.ws_connect(url, heartbeat=_HEARTBEAT_S) as ws:
                self.live = True
                sender = asyncio.create_task(self._send_inputs(ws))
                heartbeat = asyncio.create_task(self._send_heartbeats(ws))
                try:
                    async for message in ws:
                        if self._stop.is_set():
                            return
                        if message.type == aiohttp.WSMsgType.TEXT:
                            self._consume_message(message.data)
                        elif message.type in (
                            aiohttp.WSMsgType.CLOSED,
                            aiohttp.WSMsgType.CLOSE,
                            aiohttp.WSMsgType.ERROR,
                        ):
                            break
                finally:
                    self.live = False
                    sender.cancel()
                    heartbeat.cancel()

    async def _send_inputs(self, ws: aiohttp.ClientWebSocketResponse) -> None:
        while not self._stop.is_set():
            try:
                payload = self._input_queue.get_nowait()
            except queue.Empty:
                await asyncio.sleep(0.05)
                continue
            if payload is None:
                return
            await ws.send_json(payload)

    async def _send_heartbeats(self, ws: aiohttp.ClientWebSocketResponse) -> None:
        while not self._stop.is_set():
            await asyncio.sleep(_HEARTBEAT_S)
            await ws.send_json({"t": "ping"})

    def _ws_url(self) -> str:
        base = httpx.URL(self._base_url)
        scheme = "wss" if base.scheme == "https" else "ws"
        params: dict[str, str] = {"session": self.name}
        last_stream_id = getattr(self, "_last_stream_id", None)
        if last_stream_id:
            params["afterId"] = str(last_stream_id)
        return str(
            base.copy_with(
                scheme=scheme,
                path="/api/agui/ws",
                query=urlencode(params).encode("ascii"),
            )
        )

    def _consume_message(self, payload: str) -> None:
        try:
            event = json.loads(payload)
        except json.JSONDecodeError:
            return
        if isinstance(event, dict) and isinstance(event.get("t"), str):
            frame_t = event["t"]
            if frame_t == "commands.catalog":
                with self._lock:
                    self._catalog = event
                return
            if frame_t in ("command.done", "command.err", "commands.err"):
                cid = event.get("clientCommandId")
                if isinstance(cid, str) and cid:
                    with self._lock:
                        if len(self._command_results) >= 128:
                            oldest = next(iter(self._command_results), None)
                            if oldest is not None:
                                self._command_results.pop(oldest, None)
                        self._command_results[cid] = event
                else:
                    logger.warning(
                        "nexus command frame without clientCommandId on %s: %s",
                        self.name, event,
                    )
                return
            if frame_t in ("steer.ack", "steer.err"):
                cid = event.get("clientMessageId")
                if isinstance(cid, str) and cid:
                    with self._lock:
                        if len(self._steer_results) >= 128:
                            oldest = next(iter(self._steer_results), None)
                            if oldest is not None:
                                self._steer_results.pop(oldest, None)
                        self._steer_results[cid] = event
                else:
                    logger.warning(
                        "nexus steer frame without clientMessageId on %s: %s",
                        self.name,
                        event,
                    )
                return
            if frame_t == "input.err":
                logger.warning(
                    "nexus rejected an input on %s (clientMessageId=%s): %s",
                    self.name,
                    event.get("clientMessageId"),
                    event.get("error"),
                )
                with self._lock:
                    self._input_errors.append(event)
                return
            if frame_t in ("pong", "input.ack", "command.ack"):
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
            # Control/bracket frames such as RUN_FINISHED and
            # TEXT_MESSAGE_END legitimately omit streamEventId. They do not
            # invalidate the last durable cursor; clearing it here made every
            # reconnect request a full-history replay.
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
        if isinstance(event, dict) and event.get("type") == "RUN_STARTED":
            self.turn_active = True
        if isinstance(event, dict) and event.get("type") in ("RUN_FINISHED", "RUN_ERROR"):
            self.turn_active = False
        if isinstance(event, dict) and event.get("type") == "RUN_FINISHED":
            # Turn is over: no RESULT is coming for anything still running —
            # settle those rows instead of leaving eternal "running" chips,
            # and drop the id map (ids never repeat across turns). Everything
            # still open is final now, so it all goes to the recorder (rows
            # already recorded at their own settle point dedupe by id there).
            with self._lock:
                settled = list(self._open_tools.values())
                for open_row in settled:
                    if open_row["tool"]["status"] == "running":
                        open_row["tool"]["status"] = "done"
                self._settled_tools.update(self._open_tools)
                self._open_tools.clear()
                settled.extend(
                    row
                    for row in self._open_messages.values()
                    if self._accept_settled_text_locked(row)
                )
                self._settled_messages.update(self._open_messages)
                self._open_messages.clear()
            self._record_settled(settled)
            return
        normalized = _normalize(event)
        if normalized is not None:
            with self._lock:
                self._events.append(normalized)

    def _consume_line(self, line: str) -> None:
        if not line.startswith("data:"):
            return
        payload = line[len("data:"):].strip()
        if payload:
            self._consume_message(payload)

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
            if message_id in self._settled_messages:
                return  # at-least-once redelivery of an already-settled message
            row = self._open_messages.get(message_id)
            if kind == "TEXT_MESSAGE_END":
                settled = self._open_messages.pop(message_id, None)
                self._settled_messages.add(message_id)
                if (
                    settled is not None
                    and self._accept_settled_text_locked(settled)
                ):
                    self._record_settled([settled])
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

    def _accept_settled_text_locked(self, row: dict[str, Any]) -> bool:
        """Return False for a semantic replay of an already-settled row.

        Must run under ``self._lock``. A stream anchor plus role and finalized
        text is the durable identity available when gateway materialization
        regenerates its fallback messageId.
        """
        stream_id = row.get("streamEventId")
        text = row.get("text")
        if stream_id is None or not isinstance(text, str) or not text:
            return True
        normalized = " ".join(text.split())
        encoded = f"{row.get('role')}\0{stream_id}\0{normalized}".encode("utf-8")
        key = hashlib.sha1(encoded).hexdigest()
        settled_keys = self._settled_message_keys
        if key not in settled_keys:
            if len(settled_keys) >= 2048:
                settled_keys.clear()
            settled_keys.add(key)
            return True
        self._events = deque(
            (event for event in self._events if event is not row),
            maxlen=self._events.maxlen,
        )
        return False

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
                self._record_settled([row])

    def _record_settled(self, rows: list[dict[str, Any]]) -> None:
        """Hand FINALIZED rows to the PACT recorder — the commit-once boundary.

        Snapshots isolate the recorder from later in-place row mutation, and
        `record()` only enqueues, so this is safe under `self._lock`.
        """
        if self._recorder is None or not rows:
            return
        cursor = getattr(self, "_last_stream_id", None)
        for row in rows:
            snapshot = dict(row)
            tool = row.get("tool")
            if isinstance(tool, dict):
                snapshot["tool"] = dict(tool)
            try:
                self._recorder.record(self.name, snapshot, cursor=cursor)
            except Exception:  # noqa: BLE001 — recording must never break the feed
                logger.exception("pact recorder emit failed for %s", self.name)


def _event_dedupe_key(event: dict[str, Any]) -> str | None:
    stream_id = event.get("streamEventId")
    if not isinstance(stream_id, (int, str)) or not str(stream_id):
        return None
    encoded = json.dumps(event, sort_keys=True, separators=(",", ":"), default=str)
    return hashlib.sha1(encoded.encode("utf-8")).hexdigest()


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

    def __init__(self, recorder: Any | None = None) -> None:
        self._readers: dict[str, ObserveReader] = {}
        self._recorder = recorder
        self._lock = threading.Lock()

    def ensure(
        self, base_url: str, headers: dict[str, str], name: str
    ) -> ObserveReader:
        with self._lock:
            reader = self._readers.get(name)
            if reader is None:
                reader = ObserveReader(
                    base_url, headers, name, recorder=self._recorder
                )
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


# -- developer-event bus (reserved sys.* topics over the AG-UI socket) --------

FLEET_STATUS_TOPIC = "sys.fleet.status"


def fresh_socket_subscribe_frames(
    after_seq: dict[str, int],
) -> list[dict[str, Any]]:
    """Reset cursors and build the subscribe frames for a FRESH websocket.

    Topic seqs are boot-scoped on the daemon (a restart resets them to 1), so
    resubscribing with a stored cursor from an older boot silently drops every
    event of the new boot — ``seq > afterSeq`` filters on both the gateway and
    the reader, and no gap frame fires for a cursor AHEAD of the ring. A from-0
    subscribe replays the bounded retained ring (idempotent patches), a strict
    superset of gap replay, and survives daemon/gateway restarts. The
    in-connection cursor still dedupes within one socket.
    """
    frames: list[dict[str, Any]] = []
    for topic in after_seq:
        after_seq[topic] = 0
        frames.append({"t": "subscribe", "topic": topic, "afterSeq": 0})
    return frames


def topic_event_from_frame(frame: Any, topics: tuple[str, ...]) -> dict[str, Any] | None:
    """Extract a subscribed developer event from one WS frame, or None.

    The gateway wraps developer events as
    ``{"type": "developer.event", "event": {"kind": ..., "topic": ..., ...}}``;
    everything else on the socket (subscribe.ack, pongs, AG-UI noise) is not a
    bus event. Kind-agnostic on purpose: the UI routes by ``kind`` so new
    topics ride this reader without touching it.
    """
    if not isinstance(frame, dict) or frame.get("type") != "developer.event":
        return None
    event = frame.get("event")
    if not isinstance(event, dict) or event.get("topic") not in topics:
        return None
    return event


class TopicEventReader:
    """One process-wide subscriber for reserved ``sys.*`` developer events.

    This is the plugin's half of the generic event bus (Earl, 2026-07-10:
    "not just fleet — a proper bus; Lens just consumes"). One socket, one
    subscribe frame per topic, every event forwarded to ``emit`` verbatim —
    consumers route by ``kind``. Mirrors ObserveReader's connection
    discipline (thread-owned asyncio loop, exponential backoff, heartbeat
    pings) and resubscribes with per-topic ``afterSeq`` so a reconnect
    replays the gap from the gateway's ring instead of dropping events.
    """

    def __init__(
        self,
        base_url: str,
        headers: dict[str, str],
        topics: tuple[str, ...],
        emit,
    ) -> None:
        self.base_url = base_url
        self.topics = topics
        self._headers = headers
        self._emit = emit
        self._after_seq: dict[str, int] = {topic: 0 for topic in topics}
        self._stop = threading.Event()
        self.live = False
        # True between RUN_STARTED and RUN_FINISHED/RUN_ERROR — the agent is
        # mid-turn. Drives the composer's Queue/Steer fork (core generic).
        self.turn_active = False
        self._thread = threading.Thread(
            target=self._run, daemon=True, name="nexus-topic-events",
        )
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()

    def _run(self) -> None:
        backoff = _BACKOFF_BASE_S
        while not self._stop.is_set():
            try:
                asyncio.run(self._run_ws_once())
                backoff = _BACKOFF_BASE_S
            except (aiohttp.ClientError, OSError, RuntimeError) as err:
                self.live = False
                logger.warning(
                    "topic event websocket dropped: %s (retry in %.0fs)",
                    err, backoff,
                )
            self.live = False
            if self._stop.wait(backoff):
                return
            backoff = min(backoff * 2, _BACKOFF_MAX_S)

    async def _run_ws_once(self) -> None:
        url = self._ws_url()
        async with aiohttp.ClientSession(headers=self._headers) as session:
            async with session.ws_connect(url, heartbeat=_HEARTBEAT_S) as ws:
                # Fresh socket -> subscribe from 0 (see fresh_socket_subscribe_frames:
                # boot-scoped seqs make stored cursors silently drop post-restart events).
                for frame in fresh_socket_subscribe_frames(self._after_seq):
                    await ws.send_json(frame)
                self.live = True
                async for message in ws:
                    if self._stop.is_set():
                        return
                    if message.type == aiohttp.WSMsgType.TEXT:
                        self._consume(message.data)
                    elif message.type in (
                        aiohttp.WSMsgType.CLOSED,
                        aiohttp.WSMsgType.CLOSE,
                        aiohttp.WSMsgType.ERROR,
                    ):
                        break
                self.live = False

    def _consume(self, payload: str) -> None:
        try:
            frame = json.loads(payload)
        except json.JSONDecodeError:
            return
        event = topic_event_from_frame(frame, self.topics)
        if event is None:
            return
        topic = event.get("topic")
        seq = event.get("seq")
        if (
            isinstance(topic, str)
            and isinstance(seq, int)
            and seq > self._after_seq.get(topic, 0)
        ):
            self._after_seq[topic] = seq
        try:
            self._emit(event)
        except Exception:  # noqa: BLE001 — a dead host bridge must not kill the reader
            logger.exception("topic event emit failed")

    def _ws_url(self) -> str:
        base = httpx.URL(self.base_url)
        scheme = "wss" if base.scheme == "https" else "ws"
        return str(
            base.copy_with(
                scheme=scheme,
                path="/api/agui/ws",
                query=urlencode({"topic": self.topics[0]}).encode("ascii"),
            )
        )
