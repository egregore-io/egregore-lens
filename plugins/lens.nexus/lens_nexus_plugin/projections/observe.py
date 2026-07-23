"""The AG-UI WebSocket observe reader — live session feeds, never polling."""

from __future__ import annotations

import hashlib
import asyncio
import json
import logging
import queue
import threading
import time
import uuid
from collections import deque
from typing import Any
from urllib.parse import urlencode

import aiohttp
import httpx

from lens_nexus_plugin.pact.payload_bounds import (
    MAX_TURN_ROWS,
    TEXT_PREVIEW_CHARS,
    TOOL_FIELD_PREVIEW_CHARS,
    bounded_row,
    bounded_text,
    bounded_turn_rows,
)

logger = logging.getLogger(__name__)

_BUFFER_SIZE = 500
_BACKOFF_BASE_S = 0.75
_BACKOFF_MAX_S = 10.0
_HEARTBEAT_S = 15.0
# A cursor-less reader serves both the visible transcript and the recorder.
# Keep a useful newest window without asking sqld for the old unbounded
# 100-turn default; later reconnects resume strictly after the durable cursor.
_INITIAL_HISTORY_TURNS = 20
_SEEN_EVENT_LIMIT = 8192
_SETTLED_ID_LIMIT = 2048
_SEMANTIC_REPLAY_LIMIT = 2048
_PENDING_INPUT_LIMIT = 128
_PENDING_RECORD_TURN_LIMIT = 16
_QUEUE_COMMAND_LIMIT = 128
_QUEUE_RESULT_LIMIT = 128
_RECEIPT_ID_BYTES = 256


def _receipt_id(value: Any) -> str | None:
    if not isinstance(value, str) or not value:
        return None
    if len(value.encode("utf-8")) > _RECEIPT_ID_BYTES:
        return None
    return value


def canonical_command_receipt(event: Any) -> dict[str, Any] | None:
    """Validate the common envelope before any behavioral receipt handling."""

    if not isinstance(event, dict) or event.get("t") != "command.receipt":
        return None
    required_strings = (
        "commandKind",
        "commandId",
        "clientId",
        "sessionId",
        "callerId",
        "callerKind",
        "callerName",
        "callerSessionId",
    )
    parsed = {key: _receipt_id(event.get(key)) for key in required_strings}
    if any(value is None for value in parsed.values()):
        return None
    state = event.get("state")
    if state not in {"completed", "failed"}:
        return None
    revision = event.get("revision")
    seq = event.get("seq")
    if (
        isinstance(revision, bool)
        or not isinstance(revision, int)
        or revision < 0
        or isinstance(seq, bool)
        or not isinstance(seq, int)
        or seq < 0
    ):
        return None
    receipt: dict[str, Any] = {
        "t": "command.receipt",
        **parsed,
        "state": state,
        "revision": revision,
        "seq": seq,
    }
    for key in ("callerAgentId", "callerPrincipalId"):
        if key not in event:
            continue
        value = _receipt_id(event[key])
        if value is None:
            return None
        receipt[key] = value
    expected_caller_id = receipt.get("callerAgentId", receipt["callerSessionId"])
    if receipt["callerId"] != expected_caller_id:
        return None
    if state == "completed":
        if "error" in event:
            return None
        if "result" in event:
            receipt["result"] = event["result"]
        return receipt
    if "result" in event:
        return None
    if "error" not in event:
        return None
    receipt["error"] = event["error"]
    return receipt


def is_steer_acceptance_timeout(event: dict[str, Any] | None) -> bool:
    """True only for the non-terminal Gateway IPC deadline.

    A steer command can already be durable when the synchronous Gateway wait
    reaches its deadline. Its exact caller-bound command receipt remains the
    authority; other steer errors are terminal rejections.
    """
    if not isinstance(event, dict) or event.get("t") != "steer.err":
        return False
    if event.get("status") != 503:
        return False
    return "daemon ipc request timed out" in str(event.get("error") or "").lower()


def is_completed_steer_receipt(
    event: dict[str, Any] | None,
    client_message_id: str,
) -> bool:
    result = event.get("result") if isinstance(event, dict) else None
    return bool(
        isinstance(event, dict)
        and event.get("t") == "command.receipt"
        and event.get("commandKind") == "harness.steer"
        and event.get("clientId") == client_message_id
        and event.get("state") == "completed"
        and isinstance(result, dict)
        and set(result).issubset({"accepted", "delivery", "turnId"})
        and isinstance(result.get("accepted"), bool)
        and result.get("delivery")
        in {"steered", "fallback_started", "interrupted_and_started"}
        and (
            "turnId" not in result
            or _receipt_id(result.get("turnId")) is not None
        )
    )


class _InputDeque:
    """Small thread-safe deque with explicit front-retry semantics.

    Unlike ``queue.Queue``, this transport queue has no unfinished-task
    accounting: items are complete when dequeued for a socket write, while
    input acknowledgement is tracked separately in ``_pending_inputs``.
    """

    def __init__(self) -> None:
        self._items: deque[dict[str, Any] | None] = deque()
        self._condition = threading.Condition()

    def put(self, item: dict[str, Any] | None) -> None:
        with self._condition:
            self._items.append(item)
            self._condition.notify()

    def put_front(self, item: dict[str, Any]) -> None:
        with self._condition:
            self._items.appendleft(item)
            self._condition.notify()

    def put_front_many(self, items: list[dict[str, Any]]) -> None:
        if not items:
            return
        with self._condition:
            for item in reversed(items):
                self._items.appendleft(item)
            self._condition.notify_all()

    def get_nowait(self) -> dict[str, Any] | None:
        with self._condition:
            if not self._items:
                raise queue.Empty
            return self._items.popleft()

    def remove_input(self, client_message_id: str) -> None:
        with self._condition:
            self._items = deque(
                item
                for item in self._items
                if not (
                    isinstance(item, dict)
                    and item.get("clientMessageId") == client_message_id
                )
            )

    def remove_mutation(self, client_mutation_id: str) -> None:
        with self._condition:
            self._items = deque(
                item
                for item in self._items
                if not (
                    isinstance(item, dict)
                    and item.get("clientMutationId") == client_mutation_id
                )
            )

    def retarget(self, previous: str, current: str) -> None:
        """Rewrite unsent name-addressed frames after stable identity rename."""
        with self._condition:
            for item in self._items:
                if not isinstance(item, dict):
                    continue
                target = item.get("target")
                if target == previous:
                    item["target"] = current
                elif isinstance(target, dict) and target.get("name") == previous:
                    target["name"] = current


class ObserveReader:
    """One reader per target; thread-safe tail reads."""

    def __init__(
        self,
        base_url: str,
        headers: dict[str, str],
        name: str,
        recorder: Any | None = None,
        on_mutation=None,
        expected_session_id: str | None = None,
        expected_agent_id: str | None = None,
        protocols: tuple[str, ...] = (),
    ):
        self._base_url = base_url
        self._headers = headers
        # WS subprotocols (Sec-WebSocket-Protocol). The gateway's cookie-auth
        # write lane requires the CSRF twin echoed as "nexus-csrf.<token>" —
        # browsers can't set custom WS headers, so the subprotocol IS the
        # double-submit proof for every inbound frame on this socket.
        self._protocols: tuple[str, ...] = tuple(protocols)
        self.name = name
        self.expected_session_id = expected_session_id
        self.expected_agent_id = expected_agent_id
        self.observed_session_id: str | None = None
        self._on_mutation = on_mutation
        # PACT recorder (pact_recorder.PactRecorder) — settled rows only,
        # NEVER deltas. Its durable cursor seeds afterId so the first connect
        # replays exactly the gap since the last committed turn. (The reader
        # itself keeps a bounded initial snapshot — the UI transcript is served
        # from this same socket, so the wire must not go tail-only.)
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
        # (Owner screenshot, 2026-07-11; the store was clean).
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
        # Finalized rows wait for the authoritative RUN_FINISHED/RUN_ERROR
        # boundary. Nexus remains the live stream store (including partial
        # redraws); PACT receives one durable transaction per completed turn.
        self._pending_record_rows: dict[str, dict[str, Any]] = {}
        self._pending_record_turns: deque[
            tuple[list[dict[str, Any]], str | None]
        ] = deque()
        self._recording_stalled = False
        # Open text messages by messageId — with #72 token streaming, CONTENT
        # deltas arrive word-by-word; ONE row per message, grown in place
        # (a new row per delta rendered every word as its own turn).
        self._open_messages: dict[str, dict[str, Any]] = {}
        self._open_message_chunks: dict[str, list[str]] = {}
        self._open_message_chars: dict[str, int] = {}
        self._open_tool_arg_chunks: dict[str, list[str]] = {}
        self._open_tool_arg_chars: dict[str, int] = {}
        self._input_queue = _InputDeque()
        # Normal inputs stay pending until their correlated ack/error. A
        # socket drop requeues the SAME envelope/clientMessageId at the head;
        # the gateway can therefore dedupe retries without losing the send.
        self._pending_inputs: dict[str, dict[str, Any]] = {}
        self._queued_input_ids: set[str] = set()
        # Structured command surface (SPEC-ws-full-command-access v1): the
        # last commands.catalog frame, and terminal command replies keyed by
        # clientCommandId (command.done / command.err) for backend waiters.
        self._catalog: dict[str, Any] | None = None
        self._command_results: dict[str, dict[str, Any]] = {}
        # Terminal steer replies keyed by clientMessageId. Codex steer rides
        # this session socket, but remains a distinct operation from normal
        # input so Queue and Steer never collapse in the Lens adapter.
        self._steer_results: dict[str, dict[str, Any]] = {}
        # Terminal interrupt replies (interrupt.ack / interrupt.err) keyed by
        # clientMessageId, and durable caller-bound command.receipt frames
        # keyed by their clientId echo of the same value. The two race after
        # the daemon commits — backend waiters need both stores.
        self._interrupt_results: dict[str, dict[str, Any]] = {}
        self._command_receipts: dict[str, dict[str, Any]] = {}
        # Rejected sends (input.err): the gateway correlates by clientMessageId; dropping
        # these made a denied/failed send silently vanish from the UI (nexus WS contract
        # audit, 2026-07-11). Bounded ring for the backend/UI to surface.
        self._input_errors: deque[dict[str, Any]] = deque(maxlen=32)
        self._input_results: dict[str, dict[str, Any]] = {}
        self._queue_snapshot: dict[str, Any] = {
            "target": name,
            "sessionId": None,
            "turnActive": False,
            "steerCapability": "none",
            "seq": 0,
            "revision": 0,
            "commands": [],
        }
        self._queue_mutation_results: dict[str, dict[str, Any]] = {}
        # Queue mutations are durable, idempotent commands. Keep the original
        # envelope until its correlated ack/error so an ack-loss reconnect
        # retries the SAME clientMutationId instead of inventing a second
        # cancel/edit/reorder/redirect operation.
        self._pending_mutations: dict[str, dict[str, Any]] = {}
        self._queued_mutation_ids: set[str] = set()
        self._lock = threading.Lock()
        self._stop = threading.Event()
        self.live = False
        # Per-socket queue hydration state. queue.err is only socket-fatal
        # before the first queue.snapshot of the current socket (subscribe
        # rejection). After hydration the Gateway reuses queue.err for
        # recoverable snapshot-refresh/event-poll failures (Bravo's review:
        # ws.mjs hydration ~580-603 vs refresh 620-638 / poll 650-718),
        # and the multiplexed session socket must stay up.
        self._queue_hydrated = False
        self._provenance_count = 0
        self._queue_authority_ok = True
        # True when the current degradation came from a typed queue.err
        # (peer advertised phase/fatal). Bravo's correction (via Prism,
        # m_012345671ed1b38cd01f4b1196cc5231): typed degradation is only
        # cleared by explicit queue.restored — never by queue.snapshot.
        # Snapshot-restore remains solely for legacy/untyped peers.
        self._queue_err_typed = False
        # True between RUN_STARTED and RUN_FINISHED/RUN_ERROR — the agent is
        # mid-turn. Drives the composer's Queue/Steer fork (core generic).
        self.turn_active = False
        self._thread = threading.Thread(
            target=self._run, daemon=True, name=f"nexus-observe:{name}",
        )
        self._thread.start()

    def set_on_mutation(self, callback) -> None:
        self._on_mutation = callback

    def _emit_mutation(self, mutation: dict[str, Any]) -> None:
        callback = getattr(self, "_on_mutation", None)
        if callback is None:
            return
        base_url = getattr(self, "_base_url", None)
        expected_agent_id = getattr(self, "expected_agent_id", None)
        expected_session_id = getattr(self, "expected_session_id", None)
        observed_session_id = getattr(self, "observed_session_id", None)
        runtime_session_id = expected_session_id or observed_session_id
        payload = {
            "session": self.name,
            **({"gateway": base_url} if base_url else {}),
            **({"agentId": expected_agent_id} if expected_agent_id else {}),
            **(
                {"runtimeSessionId": runtime_session_id}
                if runtime_session_id
                else {}
            ),
            **mutation,
        }
        try:
            callback(payload)
        except Exception:  # noqa: BLE001 — UI observation must not kill the socket
            logger.exception("nexus stream mutation emit failed for %s", self.name)

    def stop(self) -> None:
        self._stop.set()
        self._input_queue.put(None)

    def tail(self, limit: int = 200) -> list[dict[str, Any]]:
        with self._lock:
            rows: list[dict[str, Any]] = []
            for event in self._events:
                snapshot = _snapshot_row(event)
                row_id = str(event.get("id") or "")
                if row_id in self._open_message_chunks:
                    snapshot["text"] = "".join(
                        self._open_message_chunks[row_id]
                    )
                tool = snapshot.get("tool")
                tool_id = tool.get("id") if isinstance(tool, dict) else None
                if isinstance(tool_id, str) and tool_id in self._open_tool_arg_chunks:
                    tool["args"] = "".join(self._open_tool_arg_chunks[tool_id])
                if snapshot.get("tool") or snapshot.get("text"):
                    rows.append(snapshot)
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
        client_message_id = client_message_id or f"lens:nexus:{uuid.uuid4().hex}"
        payload: dict[str, Any] = {
            "t": "input",
            "text": text,
            "clientMessageId": client_message_id,
        }
        if agent_id:
            payload["agentId"] = agent_id
        with self._lock:
            pending_inputs = getattr(self, "_pending_inputs", None)
            if pending_inputs is None:
                pending_inputs = self._pending_inputs = {}
            if client_message_id in pending_inputs:
                raise RuntimeError(
                    f"input {client_message_id} is already awaiting acknowledgement"
                )
            if len(pending_inputs) >= _PENDING_INPUT_LIMIT:
                raise RuntimeError(
                    "observe websocket pending-input capacity reached; "
                    "no unacknowledged input was dropped"
                )
            pending_inputs[client_message_id] = payload
            queued_ids = getattr(self, "_queued_input_ids", None)
            if queued_ids is None:
                queued_ids = self._queued_input_ids = set()
            queued_ids.add(client_message_id)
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
        target: str | dict[str, str] = self.name
        if agent_id:
            target = {"name": self.name, "agentId": agent_id}
        payload = {
            "t": "steer",
            "target": target,
            "text": text,
            "clientMessageId": client_message_id,
        }
        with self._lock:
            if client_message_id in self._pending_inputs:
                raise RuntimeError(
                    f"redirect {client_message_id} is already awaiting acknowledgement"
                )
            if len(self._pending_inputs) >= _PENDING_INPUT_LIMIT:
                raise RuntimeError(
                    "observe websocket pending-input capacity reached; "
                    "no unacknowledged redirect was dropped"
                )
            self._pending_inputs[client_message_id] = payload
            self._queued_input_ids.add(client_message_id)
        self._input_queue.put(payload)

    def send_interrupt(
        self,
        *,
        client_message_id: str,
        agent_id: str | None = None,
    ) -> None:
        """Stop the active turn — no replacement input. Same pending
        discipline as input/steer so a socket drop requeues the SAME
        unacknowledged frame."""
        if self._stop.is_set():
            raise RuntimeError(f"observe websocket for {self.name} is stopped")
        target: str | dict[str, str] = self.name
        if agent_id:
            target = {"name": self.name, "agentId": agent_id}
        payload = {
            "t": "interrupt",
            "target": target,
            "clientMessageId": client_message_id,
        }
        with self._lock:
            if client_message_id in self._pending_inputs:
                raise RuntimeError(
                    f"interrupt {client_message_id} is already awaiting "
                    "acknowledgement"
                )
            if len(self._pending_inputs) >= _PENDING_INPUT_LIMIT:
                raise RuntimeError(
                    "observe websocket pending-input capacity reached; "
                    "no unacknowledged interrupt was dropped"
                )
            self._pending_inputs[client_message_id] = payload
            self._queued_input_ids.add(client_message_id)
        self._input_queue.put(payload)

    def send_queue_mutation(
        self,
        action: str,
        *,
        client_mutation_id: str,
        agent_id: str | None = None,
        command_id: str | None = None,
        expected_revision: int | None = None,
        text: str | None = None,
        command_ids: list[str] | None = None,
        expected_revisions: list[dict[str, Any]] | None = None,
    ) -> None:
        if self._stop.is_set():
            raise RuntimeError(f"observe websocket for {self.name} is stopped")
        frame = {
            "cancel": "queue.cancel",
            "edit": "queue.edit",
            "reorder": "queue.reorder",
            "redirect_now": "queue.redirect",
        }.get(action)
        if frame is None:
            raise ValueError(f"unknown queue action: {action}")
        payload: dict[str, Any] = {
            "t": frame,
            "clientMutationId": client_mutation_id,
        }
        if agent_id:
            payload["agentId"] = agent_id
        if command_id:
            payload["commandId"] = command_id
        if expected_revision is not None:
            payload["expectedRevision"] = expected_revision
        if text is not None:
            payload["text"] = text
        if command_ids:
            payload["commandIds"] = command_ids
        if expected_revisions:
            payload["expectedRevisions"] = expected_revisions
        with self._lock:
            if client_mutation_id in self._pending_mutations:
                raise RuntimeError(
                    f"queue mutation {client_mutation_id} is already awaiting "
                    "acknowledgement"
                )
            if len(self._pending_mutations) >= _PENDING_INPUT_LIMIT:
                raise RuntimeError(
                    "observe websocket pending-mutation capacity reached; "
                    "no unacknowledged queue mutation was dropped"
                )
            self._pending_mutations[client_mutation_id] = payload
            self._queued_mutation_ids.add(client_mutation_id)
        self._input_queue.put(payload)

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

    def interrupt_result(self, client_message_id: str) -> dict[str, Any] | None:
        with self._lock:
            return self._interrupt_results.get(client_message_id)

    def command_receipt(self, client_id: str) -> dict[str, Any] | None:
        with self._lock:
            return self._command_receipts.get(client_id)

    def input_result(self, client_message_id: str) -> dict[str, Any] | None:
        with self._lock:
            return self._input_results.get(client_message_id)

    def queue_snapshot(self) -> dict[str, Any]:
        with self._lock:
            return {
                **self._queue_snapshot,
                "commands": [
                    dict(command)
                    for command in self._queue_snapshot.get("commands", [])
                ],
            }

    def queue_mutation_result(
        self, client_mutation_id: str
    ) -> dict[str, Any] | None:
        with self._lock:
            return self._queue_mutation_results.get(client_mutation_id)

    def retarget(self, previous: str, current: str) -> None:
        """Keep one runtime socket and its unsent work across a name change."""
        with self._lock:
            self.name = current
            self._queue_snapshot = {**self._queue_snapshot, "target": current}
            for payload in self._pending_inputs.values():
                target = payload.get("target")
                if target == previous:
                    payload["target"] = current
                elif isinstance(target, dict) and target.get("name") == previous:
                    target["name"] = current
        self._input_queue.retarget(previous, current)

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
            async with session.ws_connect(
                url,
                heartbeat=_HEARTBEAT_S,
                protocols=self._protocols,
            ) as ws:
                self.live = True
                # Fresh socket -> fresh subscribe: hydration must be
                # re-proven before queue.err becomes recoverable.
                self._queue_hydrated = False
                # The typed flag is per-socket (Bravo's review,
                # m_012345674fd541af15ecbee76090df37): a stale typed=true
                # from a dropped socket must not suppress snapshot-restore
                # on this fresh peer, which may be a healthy Gateway that
                # never emits queue.restored. Authority stays degraded
                # until the fresh session-matching snapshot restores it.
                self._queue_err_typed = False
                sender = asyncio.create_task(self._send_inputs(ws))
                heartbeat = asyncio.create_task(self._send_heartbeats(ws))
                receiver = asyncio.create_task(self._receive_messages(ws))
                tasks = {sender, heartbeat, receiver}
                try:
                    done, _pending = await asyncio.wait(
                        tasks,
                        return_when=asyncio.FIRST_COMPLETED,
                    )
                    for task in done:
                        if task.cancelled():
                            continue
                        error = task.exception()
                        if error is not None:
                            raise error
                finally:
                    self.live = False
                    for task in tasks:
                        task.cancel()
                    await asyncio.gather(*tasks, return_exceptions=True)
                    self._requeue_pending_inputs()
                    self._requeue_pending_mutations()

    async def _receive_messages(
        self, ws: aiohttp.ClientWebSocketResponse
    ) -> None:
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
                raise RuntimeError(
                    "observe websocket closed "
                    f"(code {getattr(ws, 'close_code', None) or 'unknown'})"
                )
        if not self._stop.is_set():
            raise RuntimeError(
                "observe websocket ended "
                f"(code {getattr(ws, 'close_code', None) or 'unknown'})"
            )

    async def _send_inputs(self, ws: aiohttp.ClientWebSocketResponse) -> None:
        while not self._stop.is_set():
            try:
                payload = self._input_queue.get_nowait()
            except queue.Empty:
                await asyncio.sleep(0.05)
                continue
            if payload is None:
                return
            cid = (
                payload.get("clientMessageId")
                # interrupt rides the same correlated-envelope discipline:
                # without it a sent-then-dropped Stop stayed marked queued
                # and the reconnect requeue skipped it (Bravo m_164db1e8).
                if payload.get("t") in ("input", "steer", "interrupt")
                else None
            )
            mutation_id = (
                payload.get("clientMutationId")
                if str(payload.get("t", "")).startswith("queue.")
                else None
            )
            if isinstance(cid, str):
                with self._lock:
                    getattr(self, "_queued_input_ids", set()).discard(cid)
            if isinstance(mutation_id, str):
                with self._lock:
                    getattr(self, "_queued_mutation_ids", set()).discard(
                        mutation_id
                    )
            try:
                await ws.send_json(payload)
            except BaseException:
                if isinstance(cid, str):
                    self._requeue_input_at_head(payload)
                if isinstance(mutation_id, str):
                    self._requeue_mutation_at_head(payload)
                raise
            if payload.get("t") in ("input", "steer", "interrupt", "command"):
                # Evidence-only send-boundary record (Prism m_647f2264 /
                # m_8d4c1813): the exact outbound envelope with its
                # clientMessageId or clientCommandId, direction=sent.
                # Lab-gated, bounded, swallowed — never read by behavior.
                self._record_provenance(payload, direction="sent")

    def _requeue_input_at_head(self, payload: dict[str, Any]) -> None:
        cid = payload.get("clientMessageId")
        if not isinstance(cid, str) or not cid:
            return
        with self._lock:
            queued_ids = getattr(self, "_queued_input_ids", None)
            if queued_ids is None:
                queued_ids = self._queued_input_ids = set()
            if cid in queued_ids:
                return
            queued_ids.add(cid)
        self._input_queue.put_front(payload)

    def _requeue_pending_inputs(self) -> None:
        with self._lock:
            pending = list(getattr(self, "_pending_inputs", {}).items())
            queued_ids = getattr(self, "_queued_input_ids", None)
            if queued_ids is None:
                queued_ids = self._queued_input_ids = set()
            missing = [payload for cid, payload in pending if cid not in queued_ids]
            queued_ids.update(
                str(payload["clientMessageId"]) for payload in missing
            )
        if not missing:
            return
        self._input_queue.put_front_many(missing)

    def _requeue_mutation_at_head(self, payload: dict[str, Any]) -> None:
        mutation_id = payload.get("clientMutationId")
        if not isinstance(mutation_id, str) or not mutation_id:
            return
        with self._lock:
            queued_ids = getattr(self, "_queued_mutation_ids", None)
            if queued_ids is None:
                queued_ids = self._queued_mutation_ids = set()
            if mutation_id in queued_ids:
                return
            queued_ids.add(mutation_id)
        self._input_queue.put_front(payload)

    def _requeue_pending_mutations(self) -> None:
        with self._lock:
            pending = list(getattr(self, "_pending_mutations", {}).items())
            queued_ids = getattr(self, "_queued_mutation_ids", None)
            if queued_ids is None:
                queued_ids = self._queued_mutation_ids = set()
            missing = [
                payload
                for mutation_id, payload in pending
                if mutation_id not in queued_ids
            ]
            queued_ids.update(
                str(payload["clientMutationId"]) for payload in missing
            )
        if missing:
            self._input_queue.put_front_many(missing)

    async def _send_heartbeats(self, ws: aiohttp.ClientWebSocketResponse) -> None:
        while not self._stop.is_set():
            await asyncio.sleep(_HEARTBEAT_S)
            await ws.send_json({"t": "ping"})

    def _ws_url(self) -> str:
        base = httpx.URL(self._base_url)
        scheme = "wss" if base.scheme == "https" else "ws"
        params: dict[str, str] = {"session": self.name}
        expected_agent_id = getattr(self, "expected_agent_id", None)
        if expected_agent_id:
            params["agentId"] = expected_agent_id
        last_stream_id = getattr(self, "_last_stream_id", None)
        if last_stream_id:
            params["afterId"] = str(last_stream_id)
        else:
            params["historyTurns"] = str(_INITIAL_HISTORY_TURNS)
        return str(
            base.copy_with(
                scheme=scheme,
                path="/api/agui/ws",
                query=urlencode(params).encode("ascii"),
            )
        )

    # Evidence-only observe provenance (Prism m_37224dd4, option B): inside the
    # isolated lab (NEXUS_V015_RUN_ID + NEXUS_LAB_ROOT set) every consumed
    # push frame appends one bounded JSONL record carrying run identity and
    # session/message/cursor correlation plus a receive timestamp, at
    # <NEXUS_LAB_ROOT>/lab/observe-provenance.jsonl. This exists purely so the
    # O3/O4 mechanism gate can correlate backend push frames to renderer
    # paints — it must NEVER drive behavior: every failure is swallowed and
    # nothing in the plugin reads it back.
    _PROVENANCE_MAX_RECORDS = 5000

    def _record_provenance(
        self, event: dict[str, Any], direction: str = "recv"
    ) -> None:
        try:
            import os

            run_id = os.environ.get("NEXUS_V015_RUN_ID")
            lab_root = os.environ.get("NEXUS_LAB_ROOT")
            if not run_id or not lab_root:
                return
            # Prism m_4f5f9c89: a runId without a valid 64-hex readiness
            # ledger binding is unbound traffic — it must neither write nor
            # consume record budget, or LP8-LP12 could claim unbound
            # evidence out of this file.
            readiness = os.environ.get(
                "NEXUS_V015_READINESS_LEDGER_SHA256"
            ) or ""
            if len(readiness) != 64 or any(
                c not in "0123456789abcdef" for c in readiness
            ):
                return
            count = getattr(self, "_provenance_count", 0)
            if count >= self._PROVENANCE_MAX_RECORDS:
                return
            record = {
                "t": event.get("t"),
                "direction": direction,
                "session": getattr(self, "name", None),
                "seq": event.get("seq"),
                "cursor": event.get("cursor"),
                "messageId": event.get("messageId") or event.get("message_id"),
                "clientMessageId": event.get("clientMessageId")
                or event.get("client_message_id"),
                "runId": run_id,
                "readinessSha256": os.environ.get(
                    "NEXUS_V015_READINESS_LEDGER_SHA256"
                ),
                "ts": int(time.time() * 1000),
            }
            if event.get("t") == "command":
                # Sent command envelopes (e.g. the visible Compact) bind by
                # clientCommandId + name (Bravo via Prism m_8d4c1813).
                record["clientCommandId"] = event.get("clientCommandId")
                record["name"] = event.get("name")
            if event.get("t") == "command.receipt":
                # Complete caller-bound completion evidence (Prism
                # m_bacf848f): LP attribution consumes these fields from the
                # JSONL delta — never from renderer CDP, which is
                # structurally blind to this Python-owned socket.
                for key in (
                    "commandKind", "clientId", "sessionId", "state",
                    "callerId", "callerKind", "callerName",
                    "callerSessionId", "callerAgentId", "revision", "seq",
                ):
                    record[key] = event.get(key)
            directory = os.path.join(lab_root, "lab")
            os.makedirs(directory, exist_ok=True)
            with open(
                os.path.join(directory, "observe-provenance.jsonl"),
                "a",
                encoding="utf-8",
            ) as fh:
                fh.write(json.dumps(record) + "\n")
            self._provenance_count = count + 1
        except Exception:  # noqa: BLE001 — evidence must never drive behavior
            pass

    def _consume_message(self, payload: str) -> None:
        try:
            event = json.loads(payload)
        except json.JSONDecodeError:
            return
        if (
            isinstance(event, dict)
            and event.get("t") == "command.receipt"
        ):
            receipt = canonical_command_receipt(event)
            if receipt is None:
                logger.warning(
                    "nexus malformed command.receipt on %s: %s",
                    self.name,
                    event,
                )
                return
            event = receipt
        if isinstance(event, dict):
            self._record_provenance(event)
        if isinstance(event, dict) and isinstance(event.get("t"), str):
            frame_t = event["t"]
            if frame_t == "queue.err":
                # Gateway wire contract (Prism, thread:lens-live-blockers):
                #   {t: "queue.err", error, phase:
                #    "subscribe"|"hydrate"|"refresh"|"events", fatal: bool}
                # fatal=true (initial subscribe / retained-gap hydrate) is
                # socket-fatal even after a prior snapshot: the gateway
                # stops serving this socket's queue lane, so no snapshot
                # will ever restore authority here. Raising fails the
                # receiver task, _run_ws_once tears the socket down, live
                # flips False, and backoff/reconnect takes over (Bravo's
                # "silent subscribe.err" defect stays fixed).
                # fatal=false (refresh / event-page) degrades queue
                # authority only; healthy AG-UI streaming/input/command
                # subscriptions on the multiplexed socket keep flowing.
                # Effective fatality = (not hydrated) or fatal is True:
                # before the first matching queue.snapshot this socket has
                # proven nothing, so ANY queue.err — even one claiming a
                # typed fatal:false — tears it down; a contradictory fatal
                # field cannot be trusted pre-hydration. After hydration the
                # typed field decides, and legacy untyped frames stay
                # recoverable.
                error_text = str(event.get("error") or "unknown error")
                phase = str(event.get("phase") or "")
                typed_frame = isinstance(event.get("fatal"), bool) or phase in (
                    "subscribe",
                    "hydrate",
                    "refresh",
                    "events",
                )
                fatal = (not self._queue_hydrated) or event.get("fatal") is True
                if fatal:
                    if phase == "subscribe" or not self._queue_hydrated:
                        raise RuntimeError(
                            f"observe subscribe rejected for {self.name}: "
                            f"{error_text}"
                        )
                    raise RuntimeError(
                        f"observe queue lane failed for {self.name}"
                        f"{f' ({phase})' if phase else ''}: {error_text}"
                    )
                self._queue_authority_ok = False
                # Once typed, stays typed until explicit restore: a typed
                # peer emitting one legacy-shaped frame must not downgrade
                # the clearing rule mid-outage.
                self._queue_err_typed = self._queue_err_typed or typed_frame
                self._emit_mutation(
                    {
                        "op": "queue_authority",
                        "available": False,
                        "error": error_text,
                        "phase": phase or None,
                    }
                )
                return
            if frame_t == "queue.restored":
                # Explicit recovery frame: all recoverable degraded phases
                # converged gateway-side. Restore queue authority without
                # requiring a fresh queue.snapshot.
                if not self._queue_authority_ok:
                    self._queue_authority_ok = True
                    self._queue_err_typed = False
                    self._emit_mutation(
                        {
                            "op": "queue_authority",
                            "available": True,
                            "seq": _non_negative_int(event.get("seq")),
                        }
                    )
                return
            if frame_t == "queue.snapshot":
                snapshot = _normalize_queue_snapshot(event, self.name)
                expected_session_id = getattr(
                    self, "expected_session_id", None
                )
                if (
                    expected_session_id
                    and snapshot["sessionId"] != expected_session_id
                ):
                    raise RuntimeError(
                        f"runtime session changed for {self.name}: expected "
                        f"{expected_session_id}, received "
                        f"{snapshot['sessionId'] or 'none'}"
                    )
                self.observed_session_id = snapshot["sessionId"]
                # Any session-matching snapshot proves the subscribe
                # hydrated on this socket; later queue.err frames are
                # recoverable. Restore queue authority if it was degraded.
                self._queue_hydrated = True
                # Bravo's correction: in typed mode a snapshot hydrates queue
                # contents but must NOT clear queue-authority degradation —
                # only explicit queue.restored does. Snapshot-restore is
                # reserved for legacy/untyped peers that never advertised
                # typed queue.err phase/fatal.
                if not self._queue_authority_ok and not self._queue_err_typed:
                    self._queue_authority_ok = True
                    self._emit_mutation(
                        {"op": "queue_authority", "available": True}
                    )
                with self._lock:
                    if snapshot["seq"] < _non_negative_int(
                        self._queue_snapshot.get("seq")
                    ):
                        return
                    self._queue_snapshot = snapshot
                    self.turn_active = bool(snapshot["turnActive"])
                self._emit_mutation(
                    {
                        "op": "queue_snapshot",
                        "commands": snapshot["commands"],
                        "queueRevision": snapshot["revision"],
                        "queueSequence": snapshot["seq"],
                        "redirectMode": snapshot["steerCapability"],
                        "turnActive": snapshot["turnActive"],
                        "runtimeSessionId": snapshot["sessionId"],
                    }
                )
                return
            if frame_t == "command.transition":
                with self._lock:
                    commands = list(self._queue_snapshot.get("commands", []))
                    incoming_sequence = _non_negative_int(event.get("seq"))
                    current_sequence = _non_negative_int(
                        self._queue_snapshot.get("seq")
                    )
                    if incoming_sequence and incoming_sequence <= current_sequence:
                        return
                    existing_index = next(
                        (
                            index
                            for index, queued in enumerate(commands)
                            if queued.get("commandId") == event.get("commandId")
                        ),
                        None,
                    )
                    existing = (
                        commands[existing_index]
                        if existing_index is not None
                        else None
                    )
                    command = _normalize_queue_command(event, existing)
                    if command is None:
                        return
                    if existing_index is None:
                        commands.append(command)
                    else:
                        commands[existing_index] = command
                    self._queue_snapshot = {
                        **self._queue_snapshot,
                        "commands": commands[-_QUEUE_COMMAND_LIMIT:],
                        "seq": max(
                            int(self._queue_snapshot.get("seq") or 0),
                            int(command.get("sequence") or 0),
                        ),
                        "revision": max(
                            int(self._queue_snapshot.get("revision") or 0),
                            int(command.get("sequence") or 0),
                        ),
                    }
                    redirect_mode = self._queue_snapshot.get(
                        "steerCapability", "none"
                    )
                    queue_revision = self._queue_snapshot["revision"]
                self._emit_mutation(
                    {
                        "op": "queue_transition",
                        "command": command,
                        "queueRevision": queue_revision,
                        "queueSequence": command.get("sequence", 0),
                        "redirectMode": redirect_mode,
                    }
                )
                return
            if frame_t in ("queue.mutation.ack", "queue.mutation.err"):
                mutation_id = event.get("clientMutationId")
                if isinstance(mutation_id, str) and mutation_id:
                    with self._lock:
                        if len(self._queue_mutation_results) >= _QUEUE_RESULT_LIMIT:
                            oldest = next(iter(self._queue_mutation_results), None)
                            if oldest is not None:
                                self._queue_mutation_results.pop(oldest, None)
                        self._queue_mutation_results[mutation_id] = event
                        self._pending_mutations.pop(mutation_id, None)
                        self._queued_mutation_ids.discard(mutation_id)
                    self._input_queue.remove_mutation(mutation_id)
                else:
                    logger.warning(
                        "nexus queue mutation frame without clientMutationId on %s: %s",
                        self.name,
                        event,
                    )
                return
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
            if frame_t in ("interrupt.ack", "interrupt.err"):
                cid = event.get("clientMessageId")
                if isinstance(cid, str) and cid:
                    with self._lock:
                        if len(self._interrupt_results) >= 128:
                            oldest = next(iter(self._interrupt_results), None)
                            if oldest is not None:
                                self._interrupt_results.pop(oldest, None)
                        self._interrupt_results[cid] = event
                        getattr(self, "_pending_inputs", {}).pop(cid, None)
                        getattr(self, "_queued_input_ids", set()).discard(cid)
                    input_queue = getattr(self, "_input_queue", None)
                    if input_queue is not None:
                        input_queue.remove_input(cid)
                else:
                    logger.warning(
                        "nexus interrupt frame without clientMessageId on %s: %s",
                        self.name, event,
                    )
                return
            if frame_t == "command.receipt":
                # Durable caller-bound completion for command intents (e.g.
                # harness.interrupt). Correlates by clientId — the gateway's
                # echo of the inbound clientMessageId (Bravo m_f4fe3621).
                receipt = event
                client_id = receipt["clientId"]
                settled_steer = False
                with self._lock:
                    if len(self._command_receipts) >= 128:
                        oldest = next(iter(self._command_receipts), None)
                        if oldest is not None:
                            self._command_receipts.pop(oldest, None)
                    self._command_receipts[client_id] = receipt
                    prior_steer_result = getattr(
                        self, "_steer_results", {}
                    ).get(client_id)
                    settled_steer = is_completed_steer_receipt(
                        receipt, client_id
                    ) and is_steer_acceptance_timeout(prior_steer_result)
                    if settled_steer:
                        getattr(self, "_pending_inputs", {}).pop(
                            client_id, None
                        )
                        getattr(self, "_queued_input_ids", set()).discard(
                            client_id
                        )
                mutation = {
                    "op": "command_receipt",
                    **{
                        key: receipt[key]
                        for key in (
                            "commandKind",
                            "commandId",
                            "clientId",
                            "sessionId",
                            "state",
                            "revision",
                            "seq",
                            "callerId",
                            "callerKind",
                            "callerName",
                            "callerSessionId",
                            "callerAgentId",
                            "callerPrincipalId",
                            "result",
                            "error",
                        )
                        if key in receipt
                    },
                }
                self._emit_mutation(mutation)
                if settled_steer:
                    input_queue = getattr(self, "_input_queue", None)
                    if input_queue is not None:
                        input_queue.remove_input(client_id)
                    self._emit_mutation(
                        {
                            "op": "input_ack",
                            "clientMessageId": client_id,
                        }
                    )
                return
            if frame_t in ("steer.ack", "steer.err"):
                cid = event.get("clientMessageId")
                if isinstance(cid, str) and cid:
                    settle_deferred_timeout = False
                    with self._lock:
                        if len(self._steer_results) >= 128:
                            oldest = next(iter(self._steer_results), None)
                            if oldest is not None:
                                self._steer_results.pop(oldest, None)
                        self._steer_results[cid] = event
                        receipt = getattr(self, "_command_receipts", {}).get(cid)
                        defer_timeout = is_steer_acceptance_timeout(event)
                        receipt_completed = is_completed_steer_receipt(
                            receipt, cid
                        )
                        pending_inputs = getattr(self, "_pending_inputs", {})
                        if frame_t == "steer.ack" or not defer_timeout:
                            pending_inputs.pop(cid, None)
                            getattr(self, "_queued_input_ids", set()).discard(cid)
                        elif receipt_completed and cid in pending_inputs:
                            pending_inputs.pop(cid, None)
                            getattr(self, "_queued_input_ids", set()).discard(cid)
                            settle_deferred_timeout = True
                    if defer_timeout:
                        if settle_deferred_timeout:
                            input_queue = getattr(self, "_input_queue", None)
                            if input_queue is not None:
                                input_queue.remove_input(cid)
                            self._emit_mutation(
                                {
                                    "op": "input_ack",
                                    "clientMessageId": cid,
                                }
                            )
                        return
                    input_queue = getattr(self, "_input_queue", None)
                    if input_queue is not None:
                        input_queue.remove_input(cid)
                    self._emit_mutation(
                        {
                            "op": (
                                "input_ack"
                                if frame_t == "steer.ack"
                                else "input_error"
                            ),
                            "clientMessageId": cid,
                            **(
                                {}
                                if frame_t == "steer.ack"
                                else {
                                    "error": str(
                                        event.get("error")
                                        or "redirect was rejected"
                                    )
                                }
                            ),
                        }
                    )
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
                    cid = event.get("clientMessageId")
                    if isinstance(cid, str) and cid:
                        input_results = getattr(self, "_input_results", None)
                        if input_results is None:
                            input_results = self._input_results = {}
                        if len(input_results) >= 128:
                            oldest = next(iter(input_results), None)
                            if oldest is not None:
                                input_results.pop(oldest, None)
                        input_results[cid] = event
                        getattr(self, "_pending_inputs", {}).pop(cid, None)
                        getattr(self, "_queued_input_ids", set()).discard(cid)
                if isinstance(cid, str) and cid:
                    input_queue = getattr(self, "_input_queue", None)
                    if input_queue is not None:
                        input_queue.remove_input(cid)
                self._emit_mutation(
                    {
                        "op": "input_error",
                        "clientMessageId": event.get("clientMessageId"),
                        "error": str(event.get("error") or "input rejected"),
                    }
                )
                return
            if frame_t == "input.ack":
                cid = event.get("clientMessageId")
                pending_payload = None
                if isinstance(cid, str) and cid:
                    with self._lock:
                        input_results = getattr(self, "_input_results", None)
                        if input_results is None:
                            input_results = self._input_results = {}
                        if len(input_results) >= 128:
                            oldest = next(iter(input_results), None)
                            if oldest is not None:
                                input_results.pop(oldest, None)
                        input_results[cid] = event
                        pending_payload = getattr(
                            self, "_pending_inputs", {}
                        ).pop(cid, None)
                        getattr(self, "_queued_input_ids", set()).discard(cid)
                    input_queue = getattr(self, "_input_queue", None)
                    if input_queue is not None:
                        input_queue.remove_input(cid)
                self._emit_mutation(
                    {
                        "op": "input_ack",
                        "clientMessageId": cid,
                    }
                )
                command = _normalize_queue_command(
                    {
                        **event,
                        "text": (
                            pending_payload.get("text", "")
                            if isinstance(pending_payload, dict)
                            else ""
                        ),
                        "mode": "queue",
                        "createdAt": int(time.time() * 1000),
                    },
                    None,
                )
                if command is not None:
                    self._emit_mutation(
                        {
                            "op": "queue_transition",
                            "command": command,
                            "queueRevision": int(event.get("seq") or 0),
                            "queueSequence": int(event.get("seq") or 0),
                        }
                    )
                return
            if frame_t == "pong":
                self._drain_record_turns()
                return
            if frame_t == "command.ack":
                return
        if isinstance(event, dict):
            stream_id = event.get("streamEventId")
            event_key = _event_dedupe_key(event)
            if event_key is not None:
                with self._lock:
                    if event_key in self._seen_event_keys:
                        return
                    _bounded_add(
                        self._seen_event_keys, event_key, _SEEN_EVENT_LIMIT
                    )
                self._last_stream_id = str(stream_id)
            # Control/bracket frames such as RUN_FINISHED and
            # TEXT_MESSAGE_END legitimately omit streamEventId. They do not
            # invalidate the last durable cursor; clearing it here made every
            # reconnect request a full-history replay.
        if isinstance(event, dict) and str(event.get("type", "")).startswith(
            "TEXT_MESSAGE"
        ):
            self._consume_text(event, source_event_id=event_key)
            return
        if isinstance(event, dict) and str(event.get("type", "")).startswith(
            "TOOL_CALL"
        ):
            self._consume_tool(event, source_event_id=event_key)
            return
        event_type = event.get("type") if isinstance(event, dict) else None
        if event_type == "RUN_STARTED":
            self.turn_active = True
            self._emit_mutation({"op": "turn_active", "turnActive": True})
        if event_type in ("RUN_FINISHED", "RUN_ERROR"):
            self.turn_active = False
            self._emit_mutation({"op": "turn_active", "turnActive": False})
            self._settle_terminal_rows(failed=event_type == "RUN_ERROR")
            if event_type == "RUN_FINISHED":
                return
        normalized = _normalize(event)
        if normalized is not None:
            with self._lock:
                self._events.append(normalized)
            self._emit_mutation(
                {
                    "op": "upsert",
                    "row": dict(normalized),
                    "sourceEventId": event_key,
                    "sourceSeq": getattr(self, "_last_stream_id", None),
                }
            )

    def _settle_terminal_rows(self, *, failed: bool) -> None:
        """Finalize the live overlay at a terminal turn boundary.

        A harness can terminate without TEXT_MESSAGE_END/TOOL_CALL_RESULT.
        Preserve its bounded partial text as the terminal redraw and in the
        same canonical PACT turn; a mere socket drop still does neither and is
        repaired by replay after the durable cursor.
        """
        with self._lock:
            for message_id, open_row in self._open_messages.items():
                open_row["text"] = "".join(
                    self._open_message_chunks.get(message_id, [])
                )
            for tool_id, open_row in self._open_tools.items():
                open_row["tool"]["args"] = "".join(
                    self._open_tool_arg_chunks.get(tool_id, [])
                )
            settled = list(self._open_tools.values())
            for open_row in settled:
                if open_row["tool"]["status"] == "running":
                    open_row["tool"]["status"] = "error" if failed else "done"
            _bounded_update(
                self._settled_tools,
                self._open_tools,
                _SETTLED_ID_LIMIT,
            )
            self._open_tools.clear()
            self._open_tool_arg_chunks.clear()
            self._open_tool_arg_chars.clear()
            settled.extend(
                row
                for row in self._open_messages.values()
                if self._accept_settled_text_locked(row)
            )
            _bounded_update(
                self._settled_messages,
                self._open_messages,
                _SETTLED_ID_LIMIT,
            )
            self._open_messages.clear()
            self._open_message_chunks.clear()
            self._open_message_chars.clear()
        self._record_settled(settled)
        self._flush_record_batch()
        for row in settled:
            snapshot = _snapshot_row(row)
            self._emit_mutation({"op": "upsert", "row": snapshot})
            row_id = snapshot.get("id")
            if isinstance(row_id, str) and row_id:
                self._emit_mutation({"op": "settle", "rowId": row_id})

    def _consume_line(self, line: str) -> None:
        if not line.startswith("data:"):
            return
        payload = line[len("data:"):].strip()
        if payload:
            self._consume_message(payload)

    def _consume_text(
        self,
        event: dict[str, Any],
        *,
        source_event_id: str | None = None,
    ) -> None:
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
        mutations: list[dict[str, Any]] = []
        with self._lock:
            if message_id in self._settled_messages:
                return  # at-least-once redelivery of an already-settled message
            row = self._open_messages.get(message_id)
            if kind == "TEXT_MESSAGE_END":
                settled = self._open_messages.pop(message_id, None)
                chunks = self._open_message_chunks.pop(message_id, [])
                self._open_message_chars.pop(message_id, None)
                if settled is not None:
                    settled["text"] = "".join(chunks)
                _bounded_add(
                    self._settled_messages,
                    message_id,
                    _SETTLED_ID_LIMIT,
                )
                accepted = (
                    settled is not None
                    and self._accept_settled_text_locked(settled)
                )
                if accepted:
                    self._record_settled([settled])
                # END redraws from the authoritative accumulated snapshot.
                # If a disconnect exposed a partial row, replacement by the
                # stable message id repairs it before the settle marker.
                if accepted:
                    settled["sourceSeq"] = getattr(
                        self, "_last_stream_id", None
                    )
                    mutations.append(
                        {
                            "op": "upsert",
                            "row": _snapshot_row(settled),
                            "sourceEventId": source_event_id,
                            "sourceSeq": getattr(
                                self, "_last_stream_id", None
                            ),
                        }
                    )
                elif settled is not None:
                    # A reconnect can regenerate the fallback messageId for
                    # the same durable stream anchor. START/CONTENT may have
                    # drawn a transient row before its final semantic replay
                    # identity was knowable; remove it explicitly at END.
                    mutations.append(
                        {
                            "op": "remove",
                            "rowId": message_id,
                            "sourceEventId": source_event_id,
                            "sourceSeq": getattr(
                                self, "_last_stream_id", None
                            ),
                        }
                    )
                mutations.append(
                    {
                        "op": "settle",
                        "rowId": message_id,
                        "sourceEventId": source_event_id,
                        "sourceSeq": getattr(self, "_last_stream_id", None),
                    }
                )
            else:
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
                        "sourceSeq": stream_event_id,
                    }
                    if len(self._open_messages) > 64:
                        self._open_messages.clear()
                        self._open_message_chunks.clear()
                        self._open_message_chars.clear()
                    self._open_messages[message_id] = row
                    self._open_message_chunks[message_id] = []
                    self._open_message_chars[message_id] = 0
                    self._events.append(row)
                    mutations.append(
                        {
                            "op": "upsert",
                            "row": dict(row),
                            "sourceEventId": source_event_id,
                            "sourceSeq": stream_event_id,
                        }
                    )
                if kind == "TEXT_MESSAGE_CONTENT":
                    delta = event.get("delta") or event.get("text")
                    if isinstance(delta, str):
                        chunks = self._open_message_chunks.setdefault(
                            message_id, []
                        )
                        projected, total, replaced = _bounded_delta(
                            chunks,
                            delta,
                            self._open_message_chars.get(message_id, 0),
                            TEXT_PREVIEW_CHARS,
                        )
                        self._open_message_chars[message_id] = total
                        if projected:
                            if replaced:
                                chunks[:] = [projected]
                            else:
                                chunks.append(projected)
                        row["sourceSeq"] = getattr(
                            self, "_last_stream_id", None
                        )
                        if projected and replaced:
                            snapshot = dict(row)
                            snapshot["text"] = "".join(chunks)
                            mutations.append(
                                {
                                    "op": "upsert",
                                    "row": snapshot,
                                    "sourceEventId": source_event_id,
                                    "sourceSeq": getattr(
                                        self, "_last_stream_id", None
                                    ),
                                }
                            )
                        elif projected:
                            mutations.append(
                                {
                                    "op": "append_text",
                                    "rowId": message_id,
                                    "delta": projected,
                                    "sourceEventId": source_event_id,
                                    "sourceSeq": getattr(
                                        self, "_last_stream_id", None
                                    ),
                                }
                            )
        for mutation in mutations:
            self._emit_mutation(mutation)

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
            _bounded_add(settled_keys, key, _SEMANTIC_REPLAY_LIMIT)
            return True
        self._events = deque(
            (event for event in self._events if event is not row),
            maxlen=self._events.maxlen,
        )
        return False

    def _consume_tool(
        self,
        event: dict[str, Any],
        *,
        source_event_id: str | None = None,
    ) -> None:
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
        mutations: list[dict[str, Any]] = []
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
                        mutations.append(
                            {
                                "op": "upsert",
                                "row": _snapshot_row(row),
                                "sourceEventId": source_event_id,
                                "sourceSeq": getattr(
                                    self, "_last_stream_id", None
                                ),
                            }
                        )
                    # Duplicate placeholder START carries no new projection.
                else:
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
                        "sourceSeq": stream_event_id,
                    }
                    if len(self._open_tools) > 256:
                        self._open_tools.clear()
                        self._open_tool_arg_chunks.clear()
                        self._open_tool_arg_chars.clear()
                    self._open_tools[tool_id] = row
                    self._open_tool_arg_chunks[tool_id] = []
                    self._open_tool_arg_chars[tool_id] = 0
                    self._events.append(row)
                    mutations.append(
                        {
                            "op": "upsert",
                            "row": _snapshot_row(row),
                            "sourceEventId": source_event_id,
                            "sourceSeq": stream_event_id,
                        }
                    )
            elif row is None:
                return
            elif kind == "TOOL_CALL_ARGS":
                delta = event.get("delta")
                if isinstance(delta, str):
                    chunks = self._open_tool_arg_chunks.setdefault(tool_id, [])
                    projected, total, replaced = _bounded_delta(
                        chunks,
                        delta,
                        self._open_tool_arg_chars.get(tool_id, 0),
                        TOOL_FIELD_PREVIEW_CHARS,
                    )
                    self._open_tool_arg_chars[tool_id] = total
                    if projected:
                        if replaced:
                            chunks[:] = [projected]
                        else:
                            chunks.append(projected)
                    row["sourceSeq"] = getattr(self, "_last_stream_id", None)
                    if projected and replaced:
                        snapshot = _snapshot_row(row)
                        tool = snapshot.get("tool")
                        if isinstance(tool, dict):
                            tool["args"] = "".join(chunks)
                        mutations.append(
                            {
                                "op": "upsert",
                                "row": snapshot,
                                "sourceEventId": source_event_id,
                                "sourceSeq": getattr(
                                    self, "_last_stream_id", None
                                ),
                            }
                        )
                    elif projected:
                        mutations.append(
                            {
                                "op": "append_tool_args",
                                "rowId": f"tool:{tool_id}",
                                "delta": projected,
                                "sourceEventId": source_event_id,
                                "sourceSeq": getattr(
                                    self, "_last_stream_id", None
                                ),
                            }
                        )
            elif kind in ("TOOL_CALL_END", "TOOL_CALL_RESULT"):
                status = str(event.get("status", ""))
                row["tool"]["status"] = (
                    "error" if status in ("error", "failed") else "done"
                )
                content = event.get("content")
                if isinstance(content, str):
                    row["tool"]["result"] = bounded_text(
                        content, TOOL_FIELD_PREVIEW_CHARS
                    )
                row["tool"]["args"] = "".join(
                    self._open_tool_arg_chunks.get(tool_id, [])
                )
                row["sourceSeq"] = getattr(self, "_last_stream_id", None)
                # Keep the id mapped until RUN_FINISHED: the claude harness
                # sometimes emits its placeholder START ("tool") AFTER the
                # RESULT — popping here let that late START mint a phantom
                # second chip.
                self._record_settled([row])
                mutations.append(
                    {
                        "op": "upsert",
                        "row": _snapshot_row(row),
                        "sourceEventId": source_event_id,
                        "sourceSeq": getattr(self, "_last_stream_id", None),
                    }
                )
        for mutation in mutations:
            self._emit_mutation(mutation)

    def _record_settled(self, rows: list[dict[str, Any]]) -> None:
        """Stage FINALIZED rows for the next PACT turn boundary.

        Snapshots isolate the durable batch from later in-place redraws. Rows
        with the same stable id replace their earlier snapshot (for example a
        tool RESULT followed by RUN_FINISHED force-settle) without changing
        order or creating a duplicate PACT node.
        """
        if self._recorder is None or self._recording_stalled or not rows:
            return
        pending = getattr(self, "_pending_record_rows", None)
        if pending is None:
            pending = self._pending_record_rows = {}
        for row in rows:
            snapshot = bounded_row(row)
            row_id = str(snapshot.get("id") or "")
            if row_id:
                if row_id not in pending and len(pending) >= MAX_TURN_ROWS:
                    self._recording_stalled = True
                    pending.clear()
                    logger.error(
                        "pact recorder turn overflow for %s; cursor held for replay",
                        self.name,
                    )
                    return
                pending[row_id] = snapshot

    def _flush_record_batch(self) -> None:
        recorder = self._recorder
        pending = getattr(self, "_pending_record_rows", None)
        if recorder is None:
            return
        turns = self._pending_record_turns
        if pending:
            if self._recording_stalled:
                pending.clear()
                return
            if len(turns) >= _PENDING_RECORD_TURN_LIMIT:
                self._recording_stalled = True
                pending.clear()
                turns.clear()
                logger.error(
                    "pact recorder retry backlog overflow for %s; "
                    "durable cursor held for reconnect replay",
                    self.name,
                )
                return
            try:
                rows = bounded_turn_rows(list(pending.values()))
            except ValueError:
                self._recording_stalled = True
                pending.clear()
                logger.exception(
                    "pact recorder rejected completed turn for %s", self.name
                )
                return
            turns.append((rows, getattr(self, "_last_stream_id", None)))
            pending.clear()
        self._drain_record_turns()

    def _drain_record_turns(self) -> None:
        recorder = self._recorder
        turns = self._pending_record_turns
        if recorder is None or self._recording_stalled:
            return
        while turns:
            rows, cursor = turns[0]
            try:
                record_batch = getattr(recorder, "record_batch", None)
                if callable(record_batch):
                    record_batch(self.name, rows, cursor=cursor)
                else:  # Compatibility for older host/fakes during rolling deploys.
                    for row in rows:
                        recorder.record(self.name, row, cursor=cursor)
            except Exception:  # noqa: BLE001 — feed remains live; pong retries
                logger.exception("pact recorder batch emit failed for %s", self.name)
                return
            turns.popleft()


def _non_negative_int(value: Any, default: int = 0) -> int:
    try:
        parsed = int(value)
    except (TypeError, ValueError):
        return default
    return parsed if parsed >= 0 else default


def _normalize_queue_command(
    value: dict[str, Any], fallback: dict[str, Any] | None
) -> dict[str, Any] | None:
    command_id = value.get("commandId")
    state = value.get("state")
    if not isinstance(command_id, str) or not command_id:
        return None
    if state not in (
        "queued",
        "claimed",
        "started",
        "completed",
        "failed",
        "cancelled",
    ):
        return None
    previous = fallback or {}
    text = value.get("text")
    if not isinstance(text, str):
        text = previous.get("text") if isinstance(previous.get("text"), str) else ""
    client_message_id = value.get("clientMessageId")
    if not isinstance(client_message_id, str):
        client_message_id = previous.get("clientMessageId")
    session_id = value.get("sessionId")
    if not isinstance(session_id, str):
        session_id = previous.get("sessionId")
    error = value.get("error")
    if not isinstance(error, str):
        error = previous.get("error")
    sequence = _non_negative_int(
        value.get("seq", value.get("sequence")),
        _non_negative_int(previous.get("sequence")),
    )
    return {
        "commandId": bounded_text(command_id, 4096),
        **(
            {"clientMessageId": bounded_text(client_message_id, 4096)}
            if isinstance(client_message_id, str) and client_message_id
            else {}
        ),
        **(
            {"sessionId": bounded_text(session_id, 4096)}
            if isinstance(session_id, str) and session_id
            else {}
        ),
        "text": bounded_text(text, TEXT_PREVIEW_CHARS),
        "state": state,
        "mode": str(value.get("mode") or previous.get("mode") or "queue"),
        "createdAt": _non_negative_int(
            value.get("createdAt"),
            _non_negative_int(previous.get("createdAt")),
        ),
        "revision": _non_negative_int(
            value.get("revision"),
            _non_negative_int(previous.get("revision")),
        ),
        "sequence": sequence,
        **(
            {"error": bounded_text(error, TOOL_FIELD_PREVIEW_CHARS)}
            if isinstance(error, str) and error
            else {}
        ),
    }


def _normalize_queue_snapshot(
    value: dict[str, Any], target: str
) -> dict[str, Any]:
    commands: list[dict[str, Any]] = []
    raw_commands = value.get("commands")
    if isinstance(raw_commands, list):
        for raw in raw_commands[:_QUEUE_COMMAND_LIMIT]:
            if not isinstance(raw, dict):
                continue
            command = _normalize_queue_command(raw, None)
            if command is not None:
                commands.append(command)
    capability = value.get("steerCapability")
    if capability not in ("native_steer", "interrupt_and_send", "none"):
        capability = "none"
    return {
        "target": str(value.get("target") or target),
        "sessionId": (
            value.get("sessionId")
            if isinstance(value.get("sessionId"), str)
            else None
        ),
        "turnActive": value.get("turnActive") is True,
        "steerCapability": capability,
        "seq": _non_negative_int(value.get("seq")),
        "revision": _non_negative_int(value.get("revision")),
        "commands": commands,
    }


def _bounded_delta(
    chunks: list[str], delta: str, current: int, limit: int
) -> tuple[str, int, bool]:
    """Bound a streamed preview, replacing once to preserve its marker."""
    if current >= limit:
        return "", current, False
    remaining = limit - current
    if len(delta) <= remaining:
        return delta, current + len(delta), False
    marker = "\n… [Lens preview truncated; full payload remains in Nexus]"
    if len(marker) > limit:
        marker = "… [truncated]"[:limit]
    keep = max(0, limit - len(marker))
    # This one-time replacement is bounded by `limit`; never concatenate the
    # full incoming delta merely to discover its prefix.
    existing = "".join(chunks)
    prefix = (existing[:keep] + delta[: max(0, keep - len(existing))])[:keep]
    return prefix + marker, limit, True


def _event_dedupe_key(event: dict[str, Any]) -> str | None:
    stream_id = event.get("streamEventId")
    if not isinstance(stream_id, (int, str)) or not str(stream_id):
        return None
    digest = hashlib.sha1()
    try:
        # iterencode feeds the digest incrementally; constructing one giant
        # JSON string doubled every large tool-result frame in memory.
        chunks = json.JSONEncoder(
            sort_keys=True, separators=(",", ":"), default=str
        ).iterencode(event)
        for chunk in chunks:
            digest.update(chunk.encode("utf-8"))
    except (TypeError, ValueError):
        return None
    return digest.hexdigest()


def _bounded_add(values: set[str], value: str, limit: int) -> None:
    """Bound long-lived reader dedupe memory with an explicit clear policy."""
    if len(values) >= limit:
        values.clear()
    values.add(value)


def _bounded_update(values: set[str], additions, limit: int) -> None:
    for value in additions:
        _bounded_add(values, str(value), limit)


def _snapshot_row(row: dict[str, Any]) -> dict[str, Any]:
    """Bounded transport snapshot of one projection row, never the tail."""
    return bounded_row(row)


def _normalize(event: Any) -> dict[str, Any] | None:
    """AG-UI event → row: operator-injected input vs agent output text.
    Defensive: anything with readable text survives as an opaque row."""
    if not isinstance(event, dict):
        return None
    event_key = _event_dedupe_key(event)
    if event_key is None:
        # Live reducer rows require a stable redraw identity. Frames without a
        # durable stream id remain control/opaque input, not projected rows.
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
        "id": f"event:{event_key}",
        "messageId": None,
        "streamEventId": event.get("streamEventId"),
        "role": role,
        "from": event.get("from"),
        "when": int(when),
        "text": text,
    }


class ObserveRegistry:
    """Readers keyed by exact runtime lane; display names are mutable labels."""

    def __init__(self, recorder: Any | None = None) -> None:
        self._readers: dict[tuple[str, str, str, str], ObserveReader] = {}
        self._recorder = recorder
        self._on_mutation = None
        self._lock = threading.Lock()

    @staticmethod
    def _reader_key(
        base_url: str,
        name: str,
        expected_session_id: str | None,
        expected_agent_id: str | None,
    ) -> tuple[str, str, str, str]:
        if expected_agent_id and expected_session_id:
            return ("exact", base_url, expected_agent_id, expected_session_id)
        return (
            "legacy",
            base_url,
            expected_agent_id or "",
            f"{expected_session_id or ''}\x1f{name}",
        )

    @classmethod
    def _key_for_reader(
        cls, reader: ObserveReader
    ) -> tuple[str, str, str, str]:
        return cls._reader_key(
            getattr(reader, "_base_url", ""),
            reader.name,
            getattr(reader, "expected_session_id", None),
            getattr(reader, "expected_agent_id", None),
        )

    @staticmethod
    def _matches_request(
        reader: ObserveReader,
        *,
        base_url: str,
        headers: dict[str, str],
        name: str,
        protocols: tuple[str, ...],
        expected_session_id: str | None,
        expected_agent_id: str | None,
        match_name: bool = True,
    ) -> bool:
        return (
            getattr(reader, "_base_url", None) == base_url
            and getattr(reader, "_headers", None) == headers
            and getattr(reader, "_protocols", ()) == tuple(protocols)
            and (not match_name or reader.name == name)
            and (
                expected_session_id is None
                or getattr(reader, "expected_session_id", None)
                == expected_session_id
            )
            and (
                expected_agent_id is None
                or getattr(reader, "expected_agent_id", None)
                == expected_agent_id
            )
        )

    def set_on_mutation(self, callback) -> None:
        with self._lock:
            self._on_mutation = callback
            readers = list(self._readers.values())
        for reader in readers:
            reader.set_on_mutation(callback)

    def ensure(
        self,
        base_url: str,
        headers: dict[str, str],
        name: str,
        expected_session_id: str | None = None,
        protocols: tuple[str, ...] = (),
        expected_agent_id: str | None = None,
    ) -> ObserveReader:
        with self._lock:
            exact = bool(expected_agent_id and expected_session_id)
            key = self._reader_key(
                base_url, name, expected_session_id, expected_agent_id
            )
            reader = self._readers.get(key) if exact else None
            if reader is not None:
                if self._matches_request(
                    reader,
                    base_url=base_url,
                    headers=headers,
                    name=name,
                    protocols=protocols,
                    expected_session_id=expected_session_id,
                    expected_agent_id=expected_agent_id,
                    match_name=False,
                ):
                    return reader
                reader.stop()
                self._readers.pop(key, None)
            if not exact:
                matches = [
                    candidate
                    for candidate in self._readers.values()
                    if self._matches_request(
                        candidate,
                        base_url=base_url,
                        headers=headers,
                        name=name,
                        protocols=protocols,
                        expected_session_id=expected_session_id,
                        expected_agent_id=expected_agent_id,
                    )
                ]
                if len(matches) == 1:
                    return matches[0]
                if len(matches) > 1:
                    raise RuntimeError(
                        f"ambiguous observed session for {name}; "
                        "stable agentId and sessionId are required"
                    )
            reader = ObserveReader(
                base_url,
                headers,
                name,
                recorder=self._recorder,
                on_mutation=self._on_mutation,
                expected_session_id=expected_session_id,
                expected_agent_id=expected_agent_id,
                protocols=tuple(protocols),
            )
            self._readers[key] = reader
            return reader

    def stop(
        self,
        name: str,
        expected_session_id: str | None = None,
        expected_agent_id: str | None = None,
        base_url: str | None = None,
    ) -> None:
        with self._lock:
            matches = [
                (key, reader)
                for key, reader in self._readers.items()
                if (
                    (
                        expected_agent_id is not None
                        and expected_session_id is not None
                    )
                    or reader.name == name
                )
                and (
                    expected_session_id is None
                    or getattr(reader, "expected_session_id", None)
                    == expected_session_id
                )
                and (
                    expected_agent_id is None
                    or getattr(reader, "expected_agent_id", None)
                    == expected_agent_id
                )
                and (
                    base_url is None
                    or getattr(reader, "_base_url", None) == base_url
                )
            ]
            if not matches:
                return
            if len(matches) > 1:
                raise RuntimeError(
                    f"ambiguous observed session for {name}; "
                    "stable agentId and sessionId are required"
                )
            key, reader = matches[0]
            self._readers.pop(key, None)
        if reader is not None:
            reader.stop()

    def rename(
        self,
        previous: str,
        current: str,
        expected_agent_id: str | None = None,
    ) -> None:
        """Re-key one live observer after daemon-owned identity rename.

        The connected socket remains the same runtime lane. Updating the
        target makes subsequent mutations and completed-turn PACT commits use
        the daemon-returned name, while preventing a second reader from being
        created for the renamed roster row.
        """
        if previous == current:
            return
        with self._lock:
            matches = [
                (key, reader)
                for key, reader in self._readers.items()
                if reader.name == previous
                and (
                    expected_agent_id is None
                    or getattr(reader, "expected_agent_id", None)
                    == expected_agent_id
                )
            ]
            if not matches:
                return
            if expected_agent_id is None and len(matches) > 1:
                raise RuntimeError(
                    f"ambiguous observed session for {previous}; "
                    "stable agentId is required for rename"
                )
            for key, reader in matches:
                self._readers.pop(key, None)
                reader.retarget(previous, current)
                next_key = self._key_for_reader(reader)
                displaced = self._readers.get(next_key)
                if displaced is not None and displaced is not reader:
                    raise RuntimeError(
                        f"observer rename collision for {current}"
                    )
                self._readers[next_key] = reader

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

    This is the plugin's half of the generic event bus (Owner, 2026-07-10:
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
                        raise RuntimeError(
                            "topic event websocket closed "
                            f"(code {getattr(ws, 'close_code', None) or 'unknown'})"
                        )
                if not self._stop.is_set():
                    raise RuntimeError(
                        "topic event websocket ended "
                        f"(code {getattr(ws, 'close_code', None) or 'unknown'})"
                    )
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
