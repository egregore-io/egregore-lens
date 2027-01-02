"""The AG-UI WebSocket observe reader — live session feeds, never polling."""

from __future__ import annotations

import base64
import hashlib
import asyncio
import json
import logging
import os
import queue
import re
import threading
import time
import uuid
from copy import deepcopy
from collections import OrderedDict, deque
from collections.abc import Callable, Mapping, Sequence
from contextlib import contextmanager
from datetime import datetime, timezone
from typing import Any
from urllib.parse import parse_qs, urlencode, urlsplit

import aiohttp
import httpx
from lens_nexus.outbound_guard import (
    OperatorAddressChangedError,
    OperatorGatewayUnavailableError,
    OperatorToken,
    materialize_ws_refresh_bearer,
    open_aiohttp_session,
    open_ws_connect,
    proof_of,
)
from lens_nexus.models.hook_requests import HOOK_FRAMES
from lens_nexus.send_timing import SendTiming, current_send
from lens_nexus.models.sessions import (
    NativeQueueSendNowEvent,
    NativeQueueState,
    QueueCommand,
    QueueReceipt,
    QueueSnapshot,
    QueueTurnObservation,
    TerminalCommandReceipt,
)
from .occurrence import text_occurrence_id, tool_occurrence_id, generated_message_identity, item_aliases


def _occurrence_source_tuple(
    base_url: str,
    agent_id: str,
    session_id: str,
    expected_node: str | None = None,
) -> tuple[str, str, str]:
    """3-part source identity for occurrence.py: exact local ABI when local, paired node-scoped when remote."""
    if isinstance(expected_node, str) and expected_node.strip():
        return (f"{base_url}#node={expected_node.strip().lower()}", agent_id, session_id)
    return (base_url, agent_id, session_id)
from lens_nexus_plugin.key_text import without_keys
from lens_nexus_plugin.pact.recording_gap import receipt_identity, validate_recording_gap

from lens_nexus_plugin.pact.payload_bounds import (
    MAX_TURN_ROWS,
    TEXT_PREVIEW_CHARS,
    TOOL_FIELD_PREVIEW_CHARS,
    bounded_row,
    bounded_text,
    bounded_turn_rows,
)
from lens_nexus_plugin.stop_diagnostics import emit_stop_diag, stop_id_for

logger = logging.getLogger(__name__)

_BUFFER_SIZE = 300
_MAX_OBSERVE_READERS = max(1, int(os.getenv("LENS_NEXUS_MAX_OBSERVERS", "8")))
_MAX_DEGRADED_QUEUE_LANES = 512
_BACKOFF_BASE_S = 0.75
_BACKOFF_MAX_S = 10.0
_LOCAL_UNAVAILABLE_BACKOFF_MAX_S = 1.0
_HEARTBEAT_S = 15.0
#: audit B7: the Gateway's roster change stream (SSE) and its keys.
MEMBER_EVENTS_PATH = "/api/v1/members/events"
MEMBER_EVENT_KEYS = (
    "fleet-roster",
    "runtimes",
    "peer-links",
    "permissions",
    "mcp-grants",
    "mcp-tools",
)
#: The Gateway sends a keepalive every 20 s; three missed means the stream is dead.
_MEMBER_EVENTS_READ_TIMEOUT_S = 60.0


async def _sse_json_frames(content: Any):
    """Yield each SSE event's JSON ``data`` (comments and keepalives skipped)."""
    data: list[str] = []
    async for raw in content:
        line = raw.decode("utf-8", "replace").rstrip("\r\n")
        if not line:
            if data:
                try:
                    frame = json.loads("\n".join(data))
                except ValueError:
                    frame = None
                data = []
                if isinstance(frame, dict):
                    yield frame
            continue
        if line.startswith(":"):
            continue
        if line.startswith("data:"):
            data.append(line[5:].lstrip(" "))
# A cursor-less reader serves both the visible transcript and the recorder.
# Keep a useful newest window without asking sqld for the old unbounded
# 100-turn default; later reconnects resume strictly after the durable cursor.
_INITIAL_HISTORY_TURNS = 20
_SEEN_EVENT_LIMIT = 2048


class _ResumeCursorRejectedError(RuntimeError):
    """Gateway rejected the persisted resume cursor on this socket."""


class _FatalAuthError(RuntimeError):
    """Fatal WS/queue authentication failure warranting credential refresh."""


#: A server-side observe failure (WS 1011) that repeats on the same resume
#: cursor will repeat forever: the Gateway replays the same frame and throws
#: again. After this many identical closes the reader parks and the chat shows
#: a stream error with a manual Retry. Restart-style closes (1001/1006) and
#: connect errors never count; they keep the normal backoff.
_STREAM_ERROR_CLOSE_CODES = frozenset({1011})
_STREAM_ERROR_STREAK_LIMIT = 3
_STREAM_ERROR_WINDOW_S = 120.0
_CLOSE_REASON_MAX = 200


class _ObserveSocketClosedError(RuntimeError):
    """The observe socket ended; carries the server's close code and reason."""

    def __init__(self, close_code: int | None, close_reason: str | None) -> None:
        self.close_code = close_code
        self.close_reason = close_reason or None
        detail = f"code {close_code or 'unknown'}"
        if self.close_reason:
            detail += f": {self.close_reason}"
        super().__init__(f"observe websocket ended ({detail})")


def _close_reason_text(value: Any) -> str | None:
    if isinstance(value, (bytes, bytearray)):
        value = bytes(value).decode("utf-8", "replace")
    if not isinstance(value, str):
        return None
    text = " ".join(value.split())
    return text[:_CLOSE_REASON_MAX] or None


def _extract_bearer_token(headers: Mapping[str, str] | None) -> str | None:
    if not headers:
        return None
    for key, value in headers.items():
        if isinstance(key, str) and key.lower() == "authorization" and isinstance(value, str):
            parts = value.strip().split(None, 1)
            if len(parts) == 2 and parts[0].lower() == "bearer" and parts[1].strip():
                raw = parts[1].strip()
                proof = proof_of(value)
                if proof is not None and proof.token == raw:
                    return OperatorToken(proof.token, issued_by=proof.issued_by, kind=proof.kind)
                return raw
    return None


def _is_fatal_auth_error_text(error_text: str) -> bool:
    lower = error_text.strip().lower()
    if not lower:
        return False
    return (
        "invalid bearer" in lower
        or ("bearer token" in lower and ("invalid" in lower or "expired" in lower or "revoked" in lower))
        or "unauthorized" in lower
        or "not logged in" in lower
        or "authentication required" in lower
        or "http 401" in lower
        or "status 401" in lower
    )
# Slack for frames of one boot that arrive slightly out of order; a re-emitted
# old input sits hundreds or thousands below what the reader already showed.
_REPLAY_WINDOW = 64
_SETTLED_ID_LIMIT = 1024
_SEMANTIC_REPLAY_LIMIT = 1024
_UNPROJECTABLE_BLOCKED_LIMIT = 256
_PENDING_INPUT_LIMIT = 128
_PENDING_RECORD_TURN_LIMIT = 16
_RECORDING_RETRY_S = 0.05
_QUEUE_COMMAND_LIMIT = 128
_QUEUE_RESULT_LIMIT = 128
_RECEIPT_ID_BYTES = 256
_CHECKPOINT_UNREAD = object()

_COMPACTION_ACTIVE_PHASES = frozenset({"started", "pre"})
_COMPACTION_ENDED_PHASES = frozenset({"ended", "post"})
_COMPACTION_CLEAR_PHASES = frozenset({"cleared", "unknown", "cancelled", "expired", "retired"})
_COMPACTION_TRIGGERS = frozenset({"auto", "manual"})
_COMPACTION_ROW_LIMIT = 64


def _compaction_non_neg_int(value: Any) -> int | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value if value >= 0 else None
    if isinstance(value, float) and value >= 0 and value == value and value != float("inf"):
        return int(value)
    return None


def _parse_nexus_activity_value(value: Any) -> bool | None:
    """Strictly parse a nexus.activity payload; return explicit active boolean or None."""
    if not isinstance(value, dict):
        return None
    has_active = "active" in value
    has_turn_active = "turnActive" in value
    if not (has_active or has_turn_active):
        return None
    if has_active and type(value["active"]) is not bool:
        return None
    if has_turn_active and type(value["turnActive"]) is not bool:
        return None
    if has_active and has_turn_active and value["active"] != value["turnActive"]:
        return None
    return value["active"] if has_active else value["turnActive"]


def _parse_compaction_value(
    value: Any,
    *,
    event_ts: Any = None,
) -> tuple[str, str, dict[str, Any]] | None:
    """Strictly parse a compaction payload; return (canonical_phase, raw_phase, episode) or None."""
    if not isinstance(value, dict):
        return None
    raw_op = value.get("operationId") if "operationId" in value else value.get("operation_id")
    if not isinstance(raw_op, str):
        return None
    op_id = raw_op.strip()
    if not op_id or len(op_id) > 4096:
        return None
    raw_phase = value.get("phase")
    if not isinstance(raw_phase, str):
        return None
    phase_lower = raw_phase.strip().lower()
    if phase_lower in _COMPACTION_ACTIVE_PHASES:
        canonical = "started"
    elif phase_lower in _COMPACTION_ENDED_PHASES:
        canonical = "ended"
    elif phase_lower in _COMPACTION_CLEAR_PHASES:
        canonical = "cleared"
    else:
        return None
    raw_source = value.get("source")
    if raw_source is None:
        source = ""
    elif isinstance(raw_source, str):
        source = raw_source.strip()
        if len(source) > 256:
            return None
    else:
        return None
    raw_trigger = value.get("trigger")
    trigger = (
        raw_trigger.strip().lower()
        if isinstance(raw_trigger, str) and raw_trigger.strip().lower() in _COMPACTION_TRIGGERS
        else None
    )
    raw_vendor = (
        value.get("vendorVersion")
        if "vendorVersion" in value
        else value.get("vendor_version")
    )
    vendor_version = (
        raw_vendor.strip()
        if isinstance(raw_vendor, str) and raw_vendor.strip() and len(raw_vendor.strip()) <= 256
        else None
    )
    raw_client_msg = (
        value.get("clientMessageId")
        if "clientMessageId" in value
        else value.get("client_message_id")
        if "client_message_id" in value
        else value.get("requestId")
        if "requestId" in value
        else value.get("request_id")
    )
    client_message_id = (
        raw_client_msg.strip()
        if isinstance(raw_client_msg, str) and raw_client_msg.strip() and len(raw_client_msg.strip()) <= 256
        else None
    )
    started_at = _compaction_non_neg_int(
        value.get("startedAt") if "startedAt" in value else value.get("started_at")
    )
    ended_at = _compaction_non_neg_int(
        value.get("endedAt") if "endedAt" in value else value.get("ended_at")
    )
    duration_ms = _compaction_non_neg_int(
        value.get("durationMs") if "durationMs" in value else value.get("duration_ms")
    )
    pre_tokens = _compaction_non_neg_int(
        value.get("preTokens") if "preTokens" in value else value.get("pre_tokens")
    )
    post_tokens = _compaction_non_neg_int(
        value.get("postTokens") if "postTokens" in value else value.get("post_tokens")
    )
    fallback_ts = _compaction_non_neg_int(event_ts)
    if canonical == "started" and started_at is None and fallback_ts is not None:
        started_at = fallback_ts
    if canonical == "ended" and ended_at is None and fallback_ts is not None:
        ended_at = fallback_ts
    raw_detail = value.get("detail")
    detail = raw_detail.strip()[:500] if canonical == "cleared" and isinstance(raw_detail, str) else ""
    episode: dict[str, Any] = {
        "operationId": op_id,
        "phase": canonical,
        **({"source": source} if source else {}),
        **({"trigger": trigger} if trigger else {}),
        **({"vendorVersion": vendor_version} if vendor_version else {}),
        **({"clientMessageId": client_message_id} if client_message_id else {}),
        **({"startedAt": started_at} if started_at is not None else {}),
        **({"endedAt": ended_at} if ended_at is not None else {}),
        **({"durationMs": duration_ms} if duration_ms is not None else {}),
        **({"preTokens": pre_tokens} if pre_tokens is not None else {}),
        **({"postTokens": post_tokens} if post_tokens is not None else {}),
        **({"detail": detail} if detail else {}),
    }
    return canonical, phase_lower, episode


def _compaction_row_id(operation_id: str, source: str) -> str:
    return f"compaction:{source}:{operation_id}" if source else f"compaction:{operation_id}"


def _compaction_key(episode: dict[str, Any]) -> tuple[str, str]:
    return episode["operationId"], episode.get("source", "")


def _recording_cursor_identity(value: Any) -> tuple[str, int] | None:
    """Validate the current Gateway cursor envelope without rewriting it."""
    if not isinstance(value, str) or not value or len(value) > 4096:
        return None
    try:
        raw = base64.b64decode(value + "=" * (-len(value) % 4), altchars=b"-_", validate=True)
        decoded = json.loads(raw)
    except (ValueError, UnicodeError, RecursionError):
        return None
    if not isinstance(decoded, dict):
        return None
    version = decoded.get("v")
    epoch = decoded.get("daemonBootId")
    sequence = decoded.get("id")
    if (
        type(version) is not int or version != 1
        or not isinstance(epoch, str) or not epoch
        or type(sequence) is not int or not 0 <= sequence <= 2**53 - 1
    ):
        return None
    return epoch, sequence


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


def is_active_turn_required_rejection(event: dict[str, Any] | None) -> bool:
    """True when Nexus proves the cached busy bit is stale."""
    if not isinstance(event, dict) or event.get("t") != "steer.err":
        return False
    error = str(event.get("error") or "").lower()
    return "active_turn_required" in error or "no active turn" in error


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
        and set(result).issubset({"accepted", "delivery", "turnId", "sessionId"})
        and result.get("accepted") is True
        and (
            "sessionId" not in result
            or (
                _receipt_id(result.get("sessionId")) is not None
                and result["sessionId"] == event.get("sessionId")
            )
        )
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
        self._wake_loop: asyncio.AbstractEventLoop | None = None
        self._wake_event: asyncio.Event | None = None

    def set_asyncio_wake(
        self,
        loop: asyncio.AbstractEventLoop | None,
        event: asyncio.Event | None,
    ) -> None:
        with self._condition:
            self._wake_loop = loop
            self._wake_event = event

    def _notify_asyncio_wake_locked(self) -> None:
        loop = self._wake_loop
        event = self._wake_event
        if loop is None or event is None:
            return
        try:
            loop.call_soon_threadsafe(event.set)
        except RuntimeError:
            pass

    def put(self, item: dict[str, Any] | None) -> None:
        with self._condition:
            self._items.append(item)
            self._condition.notify()
            self._notify_asyncio_wake_locked()

    def put_front(self, item: dict[str, Any]) -> None:
        with self._condition:
            self._items.appendleft(item)
            self._prioritize_interrupts_locked()
            self._condition.notify()
            self._notify_asyncio_wake_locked()

    def put_front_many(self, items: list[dict[str, Any]]) -> None:
        if not items:
            return
        with self._condition:
            for item in reversed(items):
                self._items.appendleft(item)
            self._prioritize_interrupts_locked()
            self._condition.notify_all()
            self._notify_asyncio_wake_locked()

    def _prioritize_interrupts_locked(self) -> None:
        if not self._items:
            return
        interrupts = [
            item
            for item in self._items
            if isinstance(item, dict) and item.get("t") == "interrupt"
        ]
        if not interrupts:
            return
        rest = [
            item
            for item in self._items
            if not (isinstance(item, dict) and item.get("t") == "interrupt")
        ]
        self._items = deque([*interrupts, *rest])

    def prioritize_interrupts(self) -> None:
        """Keep waiting interrupt frames ahead of ordinary inputs and mutations across retries."""
        with self._condition:
            self._prioritize_interrupts_locked()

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

    def remove_command(self, client_command_id: str) -> bool:
        with self._condition:
            before = len(self._items)
            self._items = deque(
                item
                for item in self._items
                if not (
                    isinstance(item, dict)
                    and item.get("t") == "command"
                    and item.get("clientCommandId") == client_command_id
                )
            )
            return len(self._items) != before

    def remove_commands(self, client_command_ids: set[str]) -> None:
        if not client_command_ids:
            return
        with self._condition:
            self._items = deque(
                item
                for item in self._items
                if not (
                    isinstance(item, dict)
                    and item.get("t") == "command"
                    and item.get("clientCommandId") in client_command_ids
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


def _is_preview(event: Any) -> bool:
    return (isinstance(event, dict) and event.get("type") == "CUSTOM"
            and event.get("name") in ("nexus.text_preview", "nexus.text_preview_clear"))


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
        initial_last_stream_id: str | None = None,
        expected_node: str | None = None,
        initial_unfinished_tools: Sequence[dict[str, Any]] | None = None,
        initial_queue_authority_ok: bool = True,
        on_auth_error: Callable[[str | None], None] | None = None,
    ):
        self._base_url = base_url
        self._local_observe_start_ms = (
            int(time.time() * 1000)
            if expected_agent_id and expected_session_id and not expected_node
            and urlsplit(base_url).hostname in ("127.0.0.1", "localhost", "::1")
            else None
        )
        self._headers = headers
        # WS subprotocols (Sec-WebSocket-Protocol). The gateway's cookie-auth
        # write lane requires the CSRF twin echoed as "nexus-csrf.<token>" —
        # browsers can't set custom WS headers, so the subprotocol IS the
        # double-submit proof for every inbound frame on this socket.
        self._protocols: tuple[str, ...] = tuple(protocols)
        self.name = name
        self.expected_session_id = expected_session_id
        self.expected_agent_id = expected_agent_id
        self.expected_node = expected_node.strip().lower() if isinstance(expected_node, str) and expected_node.strip() else None
        self.observed_session_id: str | None = None
        self._preview_progress: tuple[str, int, int] | None = None
        self._on_mutation = on_mutation
        self._on_auth_error = on_auth_error
        self._last_connect_bearer: str | None = None
        # Recording checkpoints and visible high-water are independent.
        # Capture the recorder's confirmed opaque checkpoint for each connect;
        # never seed display dedupe with a legacy, boot-unqualified sidecar ID.
        self._recorder = recorder
        # Production recording has its own read-only intake. Backpressure
        # must never hold up the socket receiving input/steer acknowledgements.
        self._separate_recording = recorder is not None
        self._recording_headers = dict(headers)
        self._recording_protocols = tuple(protocols)
        self._events: deque[dict[str, Any]] = deque(maxlen=_BUFFER_SIZE)
        # Bounded per-session delivery_status ring for reconnect/reopen catch-up.
        # Each ObserveReader instance owns a unique delivery_epoch so a replacement reader
        # never drops events against a retained high cursor from a prior reader.
        self._delivery_epoch: str = f"de_{uuid.uuid4().hex[:12]}"
        self._delivery_events: deque[tuple[int, dict[str, Any]]] = deque(maxlen=128)
        # Why the last turn ended without an answer, until another turn starts or ends well.
        # The Gateway replays a failed turn to a late reader, but not its delivery event.
        self.last_turn_error: str | None = None
        # When it ended, by the same clock as the line that says so in the chat.
        self.last_turn_error_at: int | None = None
        self._delivery_event_seq: int = 0
        # Open tool calls by toolCallId — rows are mutated IN PLACE as
        # ARGS/RESULT events land (the deque holds the same dict objects).
        self._open_tools: dict[str, dict[str, Any]] = {}
        self._open_tool_occurrence_sources: dict[str, tuple[tuple[str, ...], str]] = {}
        self._open_tool_max_cursors: dict[str, tuple[tuple[str, ...], str, int]] = {}
        self._open_tool_open_cursors: dict[str, tuple[str, int] | None] = {}
        self._unfinished_tool_rows: dict[str, dict[str, Any]] = {}
        # Ids already settled by RUN_FINISHED: a placeholder START arriving
        # after the turn closed must NOT mint a second row with the same id
        # (dup React keys downstream).
        self._settled_tools: set[str] = set()
        # Same guard for TEXT messages: a reconnect whose afterId lands
        # MID-MESSAGE redelivers tail deltas ("er") and the settled text for
        # an already-rendered messageId — without this, the transcript grew
        # duplicate bubbles and Frankenstein rows like "erHello peter"
        # (Operator screenshot,; the store was clean).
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
        self._recording_turn = _RecordingTurn()
        self._recording_bound = None
        self._recording_restart = None
        self._recording_reconnect = False
        self._recording_carried_tools: dict[str, dict[str, Any]] = {}
        self._recording_committed_checkpoint: Any = _CHECKPOINT_UNREAD
        self._recording_receipt_dirty = False
        # Open text messages by messageId — with #72 token streaming, CONTENT
        # deltas arrive word-by-word; ONE row per message, grown in place
        # (a new row per delta rendered every word as its own turn).
        self._open_messages: dict[str, dict[str, Any]] = {}
        self._open_message_chunks: dict[str, list[str]] = {}
        self._open_message_chars: dict[str, int] = {}
        self._open_message_open_cursors: dict[str, tuple[str, int] | None] = {}
        # Exact (bound_source, boot, open_seq, max_content_seq) for open text
        # and reasoning rows whose Markdown settlement can be proved at END.
        self._open_markdown_proof: dict[
            str, tuple[tuple[str, str, str], str, int, int]
        ] = {}
        # Exact (bound_source, boot, occurrence_id, source_seq, text_sha256)
        # keyed by id(row) for retained _events rows affirmatively proved by
        # START -> TEXT_MESSAGE_END / REASONING_MESSAGE_END. Evicted with _events.
        self._markdown_settled_rows: dict[
            int, tuple[tuple[str, str, str], str, str, str, bytes]
        ] = {}
        # Active-turn output rows (id(row) -> cursor identity) and rows whose
        # turn closed cleanly on RUN_FINISHED. Evicted with _events.
        self._current_turn_rows: dict[int, tuple[str, int] | None] = {}
        self._turn_ended_rows: set[int] = set()
        self._open_tool_arg_chunks: dict[str, list[str]] = {}
        self._open_tool_arg_chars: dict[str, int] = {}
        self._input_queue = _InputDeque()
        # Normal inputs stay pending until their correlated ack/error. A
        # socket drop requeues the SAME envelope/clientMessageId at the head;
        # the gateway can therefore dedupe retries without losing the send.
        self._pending_inputs: dict[str, dict[str, Any]] = {}
        self._steer_timings: dict[str, SendTiming] = {}
        self._queued_input_ids: set[str] = set()
        # Structured command surface (SPEC-ws-full-command-access revision 1): the
        # last commands.catalog frame, and terminal command replies keyed by
        # clientCommandId (command.done / command.err) for backend waiters.
        self._catalog: dict[str, Any] | None = None
        self._command_acks: dict[str, dict[str, Any]] = {}
        self._command_results: dict[str, dict[str, Any]] = {}
        self._command_dispatched_at: dict[str, float] = {}
        self._command_write_attempted: OrderedDict[str, None] = OrderedDict()
        self._command_attempt_callbacks: OrderedDict[str, Callable[[str], None]] = OrderedDict()
        self._cancelled_command_ids: OrderedDict[str, None] = OrderedDict()
        self._pending_command_ids: set[str] = set()
        self._buffers_released: bool = False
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
        self._known_command_ids: dict[str, str] = {}
        # Rejected sends (input.err): the gateway correlates by clientMessageId; dropping
        # these made a denied/failed send silently vanish from the UI (nexus WS contract
        # audit). Bounded ring for the backend/UI to surface.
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
        self._active_leases = 0
        self._parked = False
        self._mount_epoch = 0
        self._active_clients: set[str] = set()
        self._client_epochs: dict[str, int] = {}
        self._send_grace_until: float = 0.0
        self._pending_stop = False
        self._stop = threading.Event()
        self._interrupt_waiters: dict[
            str, list[tuple[asyncio.AbstractEventLoop, asyncio.Event]]
        ] = {}
        self._ws_input_loop: asyncio.AbstractEventLoop | None = None
        self._ws_input_wake: asyncio.Event | None = None
        self._last_stop_diag: dict[str, Any] | None = None
        self._stop_diags: dict[str, dict[str, Any]] = {}
        self.live = False
        # Per-socket queue hydration state. queue.err is only socket-fatal
        # before the first queue.snapshot of the current socket (subscribe
        # rejection). After hydration the Gateway reuses queue.err for
        # recoverable snapshot-refresh/event-poll failures (the review:
        # ws.mjs hydration ~580-603 vs refresh 620-638 / poll 650-718),
        # and the multiplexed session socket must stay up.
        self._queue_hydrated = False
        self._activity_witnessed_on_socket = False
        self._queue_snapshot_fresh_on_socket = False
        self._accepted_native_observation_owner: str | None = None
        self._native_queue_send_now_seq: tuple[str, str | None, int] | None = None
        self._provenance_count = 0
        self._queue_authority_ok = bool(initial_queue_authority_ok)
        # True when the current degradation came from a typed queue.err
        # (peer advertised phase/fatal). the correction (via Maintainer,
        # direct message): typed degradation is only
        # cleared by explicit queue.restored — never by queue.snapshot.
        # Snapshot-restore remains solely for legacy/untyped peers.
        self._queue_err_typed = False
        # Stamped native observation owns activity; otherwise run brackets do.
        # Text/tool row boundaries never prove that the whole turn is idle.
        self.turn_active = False
        # The run of the open turn, and whether it finished. See _turn_over_locked.
        self._turn_run: tuple[str, bool] | None = None
        self._seen_turn_active_keys: set[str] = set()
        self._active_compaction: dict[str, Any] | None = None
        self._compaction_rows: dict[str, dict[str, Any]] = {}
        self._suppressed_reasoning_ids: set[str] = set()
        self._deferred_reasoning: dict[
            tuple[str, str | None], list[tuple[dict[str, Any], str | None]]
        ] = {}
        self._stream_id_cleared = False
        self._ws_sent_after_id = False
        self._last_stream_id: str | None = None
        self._legacy_stream_tracking = False
        self._committed_legacy_stream_id: str | None = None
        self._last_cursor: str | None = None
        self._pending_item_cursor: str | None = None
        self._completed_prev_cursor: str | None = None
        self._open_item_cursors: dict[tuple[str, str | None], str] = {}
        self._last_closed_item_cursor: str | None = None
        self._committed_resume_cursor: str | None = None
        self._unprojectable_hold_cursor: str | None = None
        self._unprojectable_boot: str | None = None
        self._unprojectable_blocked: set[Any] = set()
        self._unprojectable_overflowed: bool = False
        self._unprojectable_deferred_frontier: tuple[str, int, str] | None = None
        self._fenced_terminal_closure_keys: dict[str, tuple[str, int] | None] = {}
        self._open_side_channel_tools: dict[str, dict[str, Any]] = {}
        self._open_side_channel_open_cursors: dict[str, tuple[str, int] | None] = {}
        self._latest_run_started_cursor: tuple[str, int] | None = None
        seeded_cursor = (
            initial_last_stream_id.strip()
            if isinstance(initial_last_stream_id, str)
            and _recording_cursor_identity(initial_last_stream_id.strip()) is not None
            else None
        )
        # Tentative seed hint for the initial WS handshake only; never exported
        # to SQLite until this reader observes a complete live boundary.
        self._seed_resume_cursor: str | None = seeded_cursor
        self._initial_seed_resume_cursor: str | None = seeded_cursor
        self._saw_opaque_cursor = seeded_cursor is not None
        self._initial_stream_id_unconfirmed = seeded_cursor is not None
        if initial_unfinished_tools:
            self._seed_unfinished_tools_locked(initial_unfinished_tools)
        self._thread = threading.Thread(
            target=self._run, daemon=True, name=f"nexus-observe:{name}",
        )
        self._thread.start()

    def _seed_unfinished_tools_locked(
        self, rows: Sequence[dict[str, Any]] | None
    ) -> None:
        if not rows:
            return
        unfinished = getattr(self, "_unfinished_tool_rows", None)
        if unfinished is None:
            unfinished = self._unfinished_tool_rows = {}
        settled = getattr(self, "_settled_tools", set())
        open_occ_ids = {
            open_row.get("occurrenceId")
            for open_row in getattr(self, "_open_tools", {}).values()
            if isinstance(open_row, dict)
        }
        for raw_row in rows:
            if isinstance(raw_row, dict) and raw_row.get("turnFailed") and not self._events:
                self.last_turn_error, self.last_turn_error_at = raw_row.get("text"), raw_row.get("when")
            if not isinstance(raw_row, dict) or raw_row.get("role") != "tool":
                continue
            occ_id = raw_row.get("occurrenceId")
            tool = raw_row.get("tool")
            if (
                not isinstance(occ_id, str)
                or not occ_id
                or not isinstance(tool, dict)
            ):
                continue
            tool_id = tool.get("id")
            status = tool.get("status")
            if (
                not isinstance(tool_id, str)
                or not tool_id
                or status not in ("running", "unknown")
            ):
                continue
            if occ_id in settled or occ_id in unfinished or occ_id in open_occ_ids:
                continue
            copied = deepcopy(raw_row)
            copied.setdefault("id", occ_id)
            copied_tool = copied.get("tool")
            if isinstance(copied_tool, dict):
                copied_tool.setdefault("args", "")
                copied_tool.setdefault("result", "")
            unfinished[occ_id] = copied
            self._prune_unfinished_tools_locked()

    def _prune_unfinished_tools_locked(self) -> None:
        """Trim _unfinished_tool_rows to _SETTLED_ID_LIMIT without evicting visible tail rows."""
        unfinished = getattr(self, "_unfinished_tool_rows", None)
        if not unfinished or len(unfinished) <= _SETTLED_ID_LIMIT:
            return
        live_event_ids = {id(ev) for ev in getattr(self, "_events", ())}
        for key in list(unfinished.keys()):
            if len(unfinished) <= _SETTLED_ID_LIMIT:
                break
            if id(unfinished[key]) not in live_event_ids:
                unfinished.pop(key, None)

    def seed_unfinished_tools(
        self, rows: Sequence[dict[str, Any]] | None
    ) -> None:
        if not rows:
            return
        lock = getattr(self, "_lock", None)
        if lock is None:
            self._seed_unfinished_tools_locked(rows)
            return
        with lock:
            self._seed_unfinished_tools_locked(rows)

    @property
    def gateway(self) -> str:
        return self._base_url

    def _has_open_items_locked(self) -> bool:
        return bool(
            getattr(self, "_open_messages", None)
            or getattr(self, "_deferred_reasoning", None)
            or any(
                (entry.get("tool") or {}).get("status") == "running"
                for entry in getattr(self, "_open_tools", {}).values()
            )
            or any(
                (entry.get("tool") or {}).get("status") == "running"
                for entry in getattr(self, "_open_side_channel_tools", {}).values()
            )
        )

    def _handshake_resume_cursor_locked(self) -> str | None:
        committed = getattr(self, "_committed_resume_cursor", None)
        if committed:
            return committed
        return getattr(self, "_seed_resume_cursor", None)

    def _handshake_legacy_after_id_locked(self) -> str | None:
        if getattr(self, "_saw_opaque_cursor", False):
            return None
        if self._has_open_items_locked():
            return None
        if getattr(self, "_legacy_stream_tracking", False):
            return getattr(self, "_committed_legacy_stream_id", None)
        return getattr(self, "_last_stream_id", None)

    def _committed_resume_cursor_locked(self) -> str | None:
        return getattr(self, "_committed_resume_cursor", None)

    @property
    def last_stream_id(self) -> str | None:
        lock = getattr(self, "_lock", None)
        if lock is None:
            return self._committed_resume_cursor_locked()
        with lock:
            return self._committed_resume_cursor_locked()

    def _confirm_initial_stream_id(self) -> None:
        if not getattr(self, "_initial_stream_id_unconfirmed", False):
            return
        lock = getattr(self, "_lock", None)
        if lock is None:
            self._initial_stream_id_unconfirmed = False
        else:
            with lock:
                self._initial_stream_id_unconfirmed = False

    def _note_incoming_stream_id_locked(self, stream_id: Any) -> None:
        self._legacy_stream_tracking = True
        self._last_stream_id = str(stream_id)
        self._initial_stream_id_unconfirmed = False

    def _is_unprojectable_fenced_locked(self) -> bool:
        return bool(getattr(self, "_unprojectable_blocked", None)) or bool(
            getattr(self, "_unprojectable_overflowed", False)
        )

    def _clear_unprojectable_fence_locked(self) -> None:
        self._unprojectable_hold_cursor = None
        self._unprojectable_boot = None
        blocked = getattr(self, "_unprojectable_blocked", None)
        if blocked is not None:
            blocked.clear()
        self._unprojectable_overflowed = False
        self._unprojectable_deferred_frontier = None
        closure_keys = getattr(self, "_fenced_terminal_closure_keys", None)
        if closure_keys is not None:
            closure_keys.clear()

    def _record_unprojectable_deferred_frontier_locked(
        self,
        identity: tuple[str, int] | None,
        cursor: str | None,
    ) -> None:
        if identity is None or not cursor:
            return
        unprojectable_boot = getattr(self, "_unprojectable_boot", None)
        if unprojectable_boot is not None and identity[0] != unprojectable_boot:
            return
        current = getattr(self, "_unprojectable_deferred_frontier", None)
        if current is None or current[0] != identity[0] or identity[1] >= current[1]:
            self._unprojectable_deferred_frontier = (identity[0], identity[1], cursor)

    def _max_frontier_cursor_locked(
        self,
        identity: tuple[str, int] | None,
        cursor: str,
    ) -> str:
        frontier = getattr(self, "_unprojectable_deferred_frontier", None)
        if (
            frontier is not None
            and identity is not None
            and frontier[0] == identity[0]
            and frontier[1] > identity[1]
        ):
            return frontier[2]
        return cursor

    def _commit_resume_cursor_locked(
        self,
        committed: str,
        *,
        clear_pending: bool = False,
    ) -> None:
        existing = getattr(self, "_committed_resume_cursor", None)
        existing_id = _recording_cursor_identity(existing)
        committed_id = _recording_cursor_identity(committed)
        if (
            existing_id is not None
            and committed_id is not None
            and existing_id[0] == committed_id[0]
            and committed_id[1] < existing_id[1]
        ):
            committed = existing
            committed_id = existing_id
        self._committed_resume_cursor = committed
        last_id = _recording_cursor_identity(getattr(self, "_last_cursor", None))
        if (
            last_id is None
            or committed_id is None
            or last_id[0] != committed_id[0]
            or committed_id[1] > last_id[1]
        ):
            self._last_cursor = committed
        self._seed_resume_cursor = None
        self._stream_id_cleared = False
        self._unprojectable_deferred_frontier = None
        if clear_pending:
            self._pending_item_cursor = None
            self._completed_prev_cursor = None
        else:
            if committed == getattr(self, "_completed_prev_cursor", None):
                self._completed_prev_cursor = None
            if committed == getattr(self, "_pending_item_cursor", None):
                self._pending_item_cursor = None

    def _mark_socket_activity_witnessed_locked(self) -> None:
        if getattr(self, "live", False) and self._has_verified_captured_binding():
            self._activity_witnessed_on_socket = True

    def _has_accepted_native_observation_locked(self) -> bool:
        if not getattr(self, "_accepted_native_observation_owner", None):
            return False
        if getattr(self, "live", False) and not self._has_verified_captured_binding():
            return False
        return True

    @property
    def activity_live(self) -> bool:
        lock = getattr(self, "_lock", None)
        if lock is None:
            return bool(
                getattr(self, "live", False)
                and self._has_verified_captured_binding()
                and getattr(self, "_activity_witnessed_on_socket", False)
            )
        with lock:
            return bool(
                getattr(self, "live", False)
                and self._has_verified_captured_binding()
                and getattr(self, "_activity_witnessed_on_socket", False)
            )

    @property
    def queue_live(self) -> bool:
        lock = getattr(self, "_lock", None)
        if lock is None:
            return bool(
                getattr(self, "live", False)
                and self._has_verified_captured_binding()
                and getattr(self, "_queue_snapshot_fresh_on_socket", False)
            )
        with lock:
            return bool(
                getattr(self, "live", False)
                and self._has_verified_captured_binding()
                and getattr(self, "_queue_snapshot_fresh_on_socket", False)
            )

    def _note_incoming_cursor_locked(self, cursor: Any) -> str | None:
        identity = _recording_cursor_identity(cursor)
        if identity is None:
            return None
        self._saw_opaque_cursor = True
        self._committed_legacy_stream_id = None
        self._initial_stream_id_unconfirmed = False
        if self._is_unprojectable_fenced_locked():
            unprojectable_boot = getattr(self, "_unprojectable_boot", None)
            if unprojectable_boot is not None and unprojectable_boot != identity[0]:
                self._clear_unprojectable_fence_locked()
            else:
                return None
        prev = getattr(self, "_last_cursor", None)
        if prev is not None and prev != cursor:
            self._completed_prev_cursor = prev
            if not self._has_open_items_locked():
                self._commit_resume_cursor_locked(prev)
                self._completed_prev_cursor = None
        self._last_cursor = cursor
        self._pending_item_cursor = cursor
        return cursor

    def _retire_stream_id(self) -> None:
        lock = getattr(self, "_lock", None)
        if lock is None:
            self._last_stream_id = None
            self._committed_legacy_stream_id = None
            self._seed_resume_cursor = None
            self._initial_seed_resume_cursor = None
            self._committed_resume_cursor = None
            self._last_cursor = None
            self._pending_item_cursor = None
            self._completed_prev_cursor = None
            self._last_closed_item_cursor = None
            self._clear_unprojectable_fence_locked()
            getattr(self, "_open_item_cursors", {}).clear()
            getattr(self, "_open_tool_open_cursors", {}).clear()
            getattr(self, "_open_side_channel_open_cursors", {}).clear()
            getattr(self, "_open_message_open_cursors", {}).clear()
            self._latest_run_started_cursor = None
            getattr(self, "_current_turn_rows", {}).clear()
            getattr(self, "_recording_carried_tools", {}).clear()
            getattr(self, "_settled_messages", set()).clear()
            getattr(self, "_settled_tools", set()).clear()
            getattr(self, "_seen_event_keys", set()).clear()
            self._recording_committed_checkpoint = _CHECKPOINT_UNREAD
            self._recording_receipt_dirty = False
            self._initial_stream_id_unconfirmed = False
            self._stream_id_cleared = True
            return
        with lock:
            self._last_stream_id = None
            self._committed_legacy_stream_id = None
            self._seed_resume_cursor = None
            self._initial_seed_resume_cursor = None
            self._committed_resume_cursor = None
            self._last_cursor = None
            self._pending_item_cursor = None
            self._completed_prev_cursor = None
            self._last_closed_item_cursor = None
            self._clear_unprojectable_fence_locked()
            getattr(self, "_open_item_cursors", {}).clear()
            getattr(self, "_open_tool_open_cursors", {}).clear()
            getattr(self, "_open_side_channel_open_cursors", {}).clear()
            getattr(self, "_open_message_open_cursors", {}).clear()
            self._latest_run_started_cursor = None
            getattr(self, "_current_turn_rows", {}).clear()
            getattr(self, "_recording_carried_tools", {}).clear()
            getattr(self, "_settled_messages", set()).clear()
            getattr(self, "_settled_tools", set()).clear()
            getattr(self, "_seen_event_keys", set()).clear()
            self._recording_committed_checkpoint = _CHECKPOINT_UNREAD
            self._recording_receipt_dirty = False
            self._initial_stream_id_unconfirmed = False
            self._stream_id_cleared = True

    def _clear_unconfirmed_stream_id(self) -> None:
        if not getattr(self, "_initial_stream_id_unconfirmed", False):
            return
        lock = getattr(self, "_lock", None)
        if lock is None:
            if getattr(self, "_initial_stream_id_unconfirmed", False):
                self._last_stream_id = None
                self._committed_legacy_stream_id = None
                self._seed_resume_cursor = None
                self._initial_seed_resume_cursor = None
                self._committed_resume_cursor = None
                self._last_cursor = None
                self._pending_item_cursor = None
                self._completed_prev_cursor = None
                self._last_closed_item_cursor = None
                getattr(self, "_open_item_cursors", {}).clear()
                getattr(self, "_open_tool_open_cursors", {}).clear()
                getattr(self, "_open_side_channel_open_cursors", {}).clear()
                getattr(self, "_open_message_open_cursors", {}).clear()
                getattr(self, "_fenced_terminal_closure_keys", {}).clear()
                self._latest_run_started_cursor = None
                getattr(self, "_current_turn_rows", {}).clear()
                self._initial_stream_id_unconfirmed = False
                self._stream_id_cleared = True
            return
        with lock:
            if getattr(self, "_initial_stream_id_unconfirmed", False):
                self._last_stream_id = None
                self._committed_legacy_stream_id = None
                self._seed_resume_cursor = None
                self._initial_seed_resume_cursor = None
                self._committed_resume_cursor = None
                self._last_cursor = None
                self._pending_item_cursor = None
                self._completed_prev_cursor = None
                self._last_closed_item_cursor = None
                getattr(self, "_open_item_cursors", {}).clear()
                getattr(self, "_open_tool_open_cursors", {}).clear()
                getattr(self, "_open_side_channel_open_cursors", {}).clear()
                getattr(self, "_open_message_open_cursors", {}).clear()
                getattr(self, "_fenced_terminal_closure_keys", {}).clear()
                self._latest_run_started_cursor = None
                getattr(self, "_current_turn_rows", {}).clear()
                self._initial_stream_id_unconfirmed = False
                self._stream_id_cleared = True

    def set_on_mutation(self, callback) -> None:
        self._on_mutation = callback

    def set_on_auth_error(self, callback: Callable[[str | None], None] | None) -> None:
        self._on_auth_error = callback

    def _notify_auth_error(self, rejected_bearer: str | None) -> None:
        callback = getattr(self, "_on_auth_error", None)
        if callback is None:
            return
        try:
            callback(rejected_bearer)
        except Exception:  # noqa: BLE001 — auth recovery hook must not kill reconnect loop
            logger.exception("nexus observe auth-error callback failed for %s", self.name)

    def _emit_chat_stream_log(
        self,
        *,
        event: str,
        summary: str,
        level: str = "info",
        outcome: str | None = None,
        data: dict[str, Any] | None = None,
    ) -> None:
        try:
            from lens.trace_context import LENS_NEXUS_CHAT_COMPONENT, emit_lens_nexus_event
            emit_lens_nexus_event(
                event=event,
                summary=summary,
                level=level,
                component=LENS_NEXUS_CHAT_COMPONENT,
                outcome=outcome,
                agent=self.name,
                session_id=getattr(self, "expected_session_id", None)
                or getattr(self, "observed_session_id", None),
                data=data,
            )
        except Exception:  # noqa: BLE001 — diagnostics must never disrupt observation
            pass

    def _emit_mutation(self, mutation: dict[str, Any]) -> None:
        callback = getattr(self, "_on_mutation", None)
        if callback is None:
            return
        base_url = getattr(self, "_base_url", None)
        expected_agent_id = getattr(self, "expected_agent_id", None)
        expected_session_id = getattr(self, "expected_session_id", None)
        expected_node = getattr(self, "expected_node", None)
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
            **({"node": expected_node} if expected_node else {}),
            **mutation,
        }
        try:
            callback(payload)
        except Exception:  # noqa: BLE001 — UI observation must not kill the socket
            logger.exception("nexus stream mutation emit failed for %s", self.name)

    def _cold_start_set(self) -> set[str]:
        topics = getattr(self, "_cold_start_topics", None)
        if topics is None:
            topics = set()
            self._cold_start_topics = topics
        return topics

    def snapshot_cursors(self) -> tuple[dict[str, int], str | None]:
        """Return a copy of per-topic cursors and stream epoch for seamless topic updates."""
        return dict(self._after_seq), self._stream_epoch

    def update_headers(self, headers: dict[str, str]) -> None:
        """Update WS/HTTP auth headers in place on routine token rotation and push
        in-band `auth.refresh` over an open WS so Gateway's CommandQueueHub rotates
        before the previous bearer expires."""
        updated = dict(headers)
        self._headers = updated
        self._recording_headers = dict(updated)
        new_bearer = _extract_bearer_token(updated)
        if new_bearer and new_bearer != getattr(self, "_last_connect_bearer", None):
            self._pending_auth_refresh_bearer = new_bearer
            self._wake_input_sender()

    def stop(self) -> None:
        active = getattr(self, "_source_active", None)
        if active is not None:
            active.clear()
        self._stop.set()
        self._input_queue.put(None)
        self._wake_input_sender()
        self._notify_interrupt_waiters()
        retry_loop = getattr(self, "_stream_retry_loop", None)
        retry_event = getattr(self, "_stream_retry_event", None)
        if retry_loop is not None and retry_event is not None:
            try:
                retry_loop.call_soon_threadsafe(retry_event.set)
            except RuntimeError:
                pass

    def _wake_input_sender(self) -> None:
        loop = getattr(self, "_ws_input_loop", None)
        wake = getattr(self, "_ws_input_wake", None)
        if loop is None or wake is None:
            return
        try:
            loop.call_soon_threadsafe(wake.set)
        except RuntimeError:
            pass

    def register_interrupt_waiter(
        self,
        client_message_id: str,
        loop: asyncio.AbstractEventLoop,
        event: asyncio.Event,
    ) -> None:
        with self._lock:
            waiters = getattr(self, "_interrupt_waiters", None)
            if waiters is None:
                waiters = self._interrupt_waiters = {}
            waiters.setdefault(client_message_id, []).append((loop, event))
            stopped = bool(getattr(self, "_stop", None) and self._stop.is_set())
        if stopped:
            try:
                loop.call_soon_threadsafe(event.set)
            except RuntimeError:
                pass

    def unregister_interrupt_waiter(
        self,
        client_message_id: str,
        loop: asyncio.AbstractEventLoop,
        event: asyncio.Event,
    ) -> None:
        with self._lock:
            waiters = getattr(self, "_interrupt_waiters", None)
            if not waiters:
                return
            entries = waiters.get(client_message_id)
            if not entries:
                return
            remaining = [
                (waiter_loop, waiter_event)
                for (waiter_loop, waiter_event) in entries
                if not (waiter_loop is loop and waiter_event is event)
            ]
            if remaining:
                waiters[client_message_id] = remaining
            else:
                waiters.pop(client_message_id, None)

    def _notify_interrupt_waiters(self, client_id: str | None = None) -> None:
        with self._lock:
            waiters = getattr(self, "_interrupt_waiters", None)
            if not waiters:
                return
            if client_id is None:
                targets = [
                    entry
                    for entries in waiters.values()
                    for entry in entries
                ]
            else:
                targets = list(waiters.get(client_id, ()))
        for waiter_loop, waiter_event in targets:
            try:
                waiter_loop.call_soon_threadsafe(waiter_event.set)
            except RuntimeError:
                pass

    def acquire_lease(self) -> None:
        lock = getattr(self, "_lock", None)
        if lock is None:
            self._active_leases = getattr(self, "_active_leases", 0) + 1
            return
        with lock:
            self._active_leases = getattr(self, "_active_leases", 0) + 1

    def release_lease(self) -> None:
        should_stop = False
        lock = getattr(self, "_lock", None)
        if lock is None:
            self._active_leases = max(0, getattr(self, "_active_leases", 0) - 1)
            if self._active_leases == 0 and getattr(self, "_pending_stop", False):
                self._pending_stop = False
                should_stop = True
        else:
            with lock:
                self._active_leases = max(0, getattr(self, "_active_leases", 0) - 1)
                if self._active_leases == 0 and getattr(self, "_pending_stop", False):
                    self._pending_stop = False
                    should_stop = True
        if should_stop:
            self.stop()
            self.release_buffers()

    def has_active_lease(self) -> bool:
        lock = getattr(self, "_lock", None)
        if lock is None:
            return getattr(self, "_active_leases", 0) > 0
        with lock:
            return getattr(self, "_active_leases", 0) > 0

    def defer_stop_until_unleased(self) -> bool:
        """If an RPC lease is active, defer stop/buffer-release until the last lease exits."""
        lock = getattr(self, "_lock", None)
        if lock is None:
            if getattr(self, "_active_leases", 0) > 0:
                self._pending_stop = True
                self._parked = True
                return True
            return False
        with lock:
            if getattr(self, "_active_leases", 0) > 0:
                self._pending_stop = True
                self._parked = True
                return True
            return False

    @contextmanager
    def lease(self):
        self.acquire_lease()
        try:
            yield self
        finally:
            self.release_lease()

    def has_pending_work(self) -> bool:
        """Return True if this reader has active leases, unacknowledged writes, or unrecorded turns."""
        lock = getattr(self, "_lock", None)
        if lock is None:
            return getattr(self, "_active_leases", 0) > 0
        with lock:
            return bool(
                getattr(self, "_active_leases", 0) > 0
                or getattr(self, "_pending_inputs", None)
                or getattr(self, "_pending_mutations", None)
                or getattr(self, "_pending_command_ids", None)
                or getattr(self, "_publishing_command_ids", None)
                or getattr(self, "_pending_record_rows", None)
                or getattr(self, "_pending_record_turns", None)
            )

    @property
    def parked(self) -> bool:
        lock = getattr(self, "_lock", None)
        if lock is None:
            return bool(getattr(self, "_parked", False))
        with lock:
            return bool(getattr(self, "_parked", False))

    @staticmethod
    def _normalize_client_id(client_id: str | None) -> str:
        if isinstance(client_id, str):
            trimmed = client_id.strip()
            if trimmed:
                return trimmed
        return "default"

    @property
    def mount_epoch(self) -> int:
        lock = getattr(self, "_lock", None)
        if lock is None:
            return int(getattr(self, "_mount_epoch", 0))
        with lock:
            return int(getattr(self, "_mount_epoch", 0))

    def client_mount_epoch(self, client_id: str | None = None) -> int:
        cid = self._normalize_client_id(client_id)
        lock = getattr(self, "_lock", None)
        if lock is None:
            epochs = getattr(self, "_client_epochs", None)
            if isinstance(epochs, dict) and cid in epochs:
                return int(epochs[cid])
            return int(getattr(self, "_mount_epoch", 0)) if cid == "default" else 0
        with lock:
            epochs = getattr(self, "_client_epochs", None)
            if isinstance(epochs, dict) and cid in epochs:
                return int(epochs[cid])
            return int(getattr(self, "_mount_epoch", 0)) if cid == "default" else 0

    def has_other_active_clients(self, client_id: str | None = None) -> bool:
        cid = self._normalize_client_id(client_id)
        lock = getattr(self, "_lock", None)
        if lock is None:
            active = getattr(self, "_active_clients", None)
            return any(other != cid for other in active) if active else False
        with lock:
            active = getattr(self, "_active_clients", None)
            return any(other != cid for other in active) if active else False

    SEND_ACTIVITY_GRACE_S: float = 15.0

    def note_send_activity(self, *, grace_s: float = SEND_ACTIVITY_GRACE_S) -> None:
        """Keep a reader unparked and non-evictable briefly after prompt/steer so
        another client's park/stop cannot drop delivery confirmations before the
        sending client's observe_tail establishes its host-scoped claim."""
        deadline = time.monotonic() + max(0.0, float(grace_s))
        lock = getattr(self, "_lock", None)
        if lock is None:
            self._parked = False
            self._send_grace_until = max(float(getattr(self, "_send_grace_until", 0.0)), deadline)
            return
        with lock:
            self._parked = False
            self._send_grace_until = max(float(getattr(self, "_send_grace_until", 0.0)), deadline)

    def _in_send_grace_locked(self) -> bool:
        return time.monotonic() < float(getattr(self, "_send_grace_until", 0.0))

    def mark_parked(
        self,
        *,
        expected_mount_epoch: int | None = None,
        client_id: str | None = None,
        forget_client: bool = False,
    ) -> bool:
        cid = self._normalize_client_id(client_id)
        lock = getattr(self, "_lock", None)
        if lock is None:
            epochs = getattr(self, "_client_epochs", None)
            current_epoch = (
                int(epochs[cid])
                if isinstance(epochs, dict) and cid in epochs
                else (int(getattr(self, "_mount_epoch", 0)) if cid == "default" else 0)
            )
            if expected_mount_epoch is not None and current_epoch > expected_mount_epoch:
                return False
            if forget_client and isinstance(epochs, dict):
                epochs.pop(cid, None)
            active = getattr(self, "_active_clients", None)
            if isinstance(active, set):
                active.discard(cid)
                if active:
                    return False
            if self._in_send_grace_locked():
                return False
            self._parked = True
            return True
        with lock:
            epochs = getattr(self, "_client_epochs", None)
            current_epoch = (
                int(epochs[cid])
                if isinstance(epochs, dict) and cid in epochs
                else (int(getattr(self, "_mount_epoch", 0)) if cid == "default" else 0)
            )
            if expected_mount_epoch is not None and current_epoch > expected_mount_epoch:
                return False
            if forget_client and isinstance(epochs, dict):
                epochs.pop(cid, None)
            active = getattr(self, "_active_clients", None)
            if isinstance(active, set):
                active.discard(cid)
                if active:
                    return False
            if self._in_send_grace_locked():
                return False
            self._parked = True
            return True

    def release_client(
        self,
        *,
        expected_mount_epoch: int | None = None,
        client_id: str | None = None,
    ) -> tuple[bool, bool]:
        """Release one client's observer claim; return ``(accepted, can_stop)``."""
        cid = self._normalize_client_id(client_id)
        lock = getattr(self, "_lock", None)
        if lock is None:
            epochs = getattr(self, "_client_epochs", None)
            current_epoch = (
                int(epochs[cid])
                if isinstance(epochs, dict) and cid in epochs
                else (int(getattr(self, "_mount_epoch", 0)) if cid == "default" else 0)
            )
            if expected_mount_epoch is not None and current_epoch > expected_mount_epoch:
                return (False, False)
            active = getattr(self, "_active_clients", None)
            if isinstance(active, set):
                active.discard(cid)
                if active:
                    return (True, False)
            if self._in_send_grace_locked():
                return (True, False)
            return (True, True)
        with lock:
            epochs = getattr(self, "_client_epochs", None)
            current_epoch = (
                int(epochs[cid])
                if isinstance(epochs, dict) and cid in epochs
                else (int(getattr(self, "_mount_epoch", 0)) if cid == "default" else 0)
            )
            if expected_mount_epoch is not None and current_epoch > expected_mount_epoch:
                return (False, False)
            active = getattr(self, "_active_clients", None)
            if isinstance(active, set):
                active.discard(cid)
                if active:
                    return (True, False)
            if self._in_send_grace_locked():
                return (True, False)
            return (True, True)

    def mark_active(
        self,
        *,
        mount_epoch: int | None = None,
        client_id: str | None = None,
    ) -> None:
        explicit_cid = (
            client_id.strip()
            if isinstance(client_id, str) and client_id.strip()
            else None
        )
        cid = explicit_cid or "default"
        lock = getattr(self, "_lock", None)
        if lock is None:
            self._parked = False
            if explicit_cid is not None:
                active = getattr(self, "_active_clients", None)
                if isinstance(active, set):
                    active.add(explicit_cid)
            if mount_epoch is not None:
                epochs = getattr(self, "_client_epochs", None)
                if isinstance(epochs, dict) and mount_epoch > epochs.get(cid, 0):
                    epochs[cid] = mount_epoch
                if cid == "default" and mount_epoch > getattr(self, "_mount_epoch", 0):
                    self._mount_epoch = mount_epoch
            return
        with lock:
            self._parked = False
            if explicit_cid is not None:
                active = getattr(self, "_active_clients", None)
                if isinstance(active, set):
                    active.add(explicit_cid)
            if mount_epoch is not None:
                epochs = getattr(self, "_client_epochs", None)
                if isinstance(epochs, dict) and mount_epoch > epochs.get(cid, 0):
                    epochs[cid] = mount_epoch
                if cid == "default" and mount_epoch > getattr(self, "_mount_epoch", 0):
                    self._mount_epoch = mount_epoch

    def is_evictable(self) -> bool:
        """Only positively parked, idle, unleased readers with no pending work may be evicted."""
        lock = getattr(self, "_lock", None)
        if lock is None:
            has_active_clients = bool(getattr(self, "_active_clients", None))
            in_send_grace = self._in_send_grace_locked()
        else:
            with lock:
                has_active_clients = bool(getattr(self, "_active_clients", None))
                in_send_grace = self._in_send_grace_locked()
        return (
            self.parked
            and not has_active_clients
            and not in_send_grace
            and not getattr(self, "turn_active", False)
            and not self.has_pending_work()
        )

    def release_buffers(self) -> None:
        """Drop retained event/dedupe buffers after eviction or registry shutdown."""
        lock = getattr(self, "_lock", None)
        if lock is None:
            return
        with lock:
            self._buffers_released = True
            # Preserve any terminal command result whose external publish callback
            # is still actively running; _finish_command_result_publish drops it
            # in finally once publication finishes (zero retained leak).
            publishing = getattr(self, "_publishing_command_ids", None)
            preserved_results: dict[str, dict[str, Any]] = {}
            if publishing:
                results = getattr(self, "_command_results", None)
                if isinstance(results, dict):
                    for cid in publishing:
                        if cid in results:
                            preserved_results[cid] = results[cid]
            for attr in (
                "_events",
                "_open_tools",
                "_open_side_channel_tools",
                "_open_messages",
                "_open_message_chunks",
                "_open_message_chars",
                "_open_markdown_proof",
                "_markdown_settled_rows",
                "_current_turn_rows",
                "_turn_ended_rows",
                "_open_tool_arg_chunks",
                "_open_tool_arg_chars",
                "_settled_tools",
                "_settled_messages",
                "_settled_message_keys",
                "_seen_event_keys",
                "_seen_turn_active_keys",
                "_pending_record_rows",
                "_pending_record_turns",
                "_command_acks",
                "_command_results",
                "_command_dispatched_at",
                "_command_write_attempted",
                "_command_attempt_callbacks",
                "_command_result_callbacks",
                "_cancelled_command_ids",
                "_steer_results",
                "_interrupt_results",
                "_command_receipts",
                "_known_command_ids",
                "_input_errors",
                "_input_results",
                "_queue_mutation_results",
                "_compaction_rows",
                "_suppressed_reasoning_ids",
                "_deferred_reasoning",
                "_open_item_cursors",
                "_open_tool_open_cursors",
                "_open_side_channel_open_cursors",
                "_open_message_open_cursors",
                "_fenced_terminal_closure_keys",
                "_open_text_ids",
                "_open_occurrence_sources",
                "_open_tool_occurrence_sources",
                "_open_tool_max_cursors",
                "_unfinished_tool_rows",
                "_closed_text_sources",
                "_closed_tool_sources",
                "_replay_dropped_ids",
                "_replay_high_water",
                "_terminated_compactions",
                "_interrupted_compactions",
                "_recording_admitted_batches",
                "_recording_carried_tools",
            ):
                container = getattr(self, attr, None)
                if container is not None and hasattr(container, "clear"):
                    container.clear()
            self._clear_unprojectable_fence_locked()
            self._latest_run_started_cursor = None
            self._turn_run = None
            self._activity_witnessed_on_socket = False
            self._queue_snapshot_fresh_on_socket = False
            self._accepted_native_observation_owner = None
            self._recording_committed_checkpoint = _CHECKPOINT_UNREAD
            self._recording_receipt_dirty = False
            if preserved_results:
                results = getattr(self, "_command_results", None)
                if isinstance(results, dict):
                    results.update(preserved_results)

    def _snapshot_with_settlement_locked(
        self, event: dict[str, Any]
    ) -> dict[str, Any]:
        snapshot = _snapshot_row(event)
        row_id = str(event.get("id") or "")
        if row_id in self._open_message_chunks:
            snapshot["text"] = "".join(
                self._open_message_chunks[row_id]
            )
        tool = snapshot.get("tool")
        if isinstance(tool, dict):
            arg_key = row_id or str(event.get("occurrenceId") or "")
            if arg_key and arg_key in self._open_tool_arg_chunks:
                tool["args"] = "".join(self._open_tool_arg_chunks[arg_key])
        bound = getattr(self, "_live_source_bound", None)
        proof = getattr(self, "_markdown_settled_rows", {}).get(id(event))
        source_seq = snapshot.get("sourceSeq")
        if (
            proof is not None
            and bound is not None
            and row_id not in getattr(self, "_open_messages", ())
            and row_id not in self._open_message_chunks
            and source_seq is not None
            and proof[0] == bound
            and proof[2] == snapshot.get("occurrenceId")
            and proof[3] == str(source_seq)
            and proof[4] == _markdown_text_digest(snapshot.get("text", ""))
        ):
            snapshot["settled"] = True
        if id(event) in getattr(self, "_turn_ended_rows", ()):
            snapshot["turnEnded"] = True
        return snapshot

    def _tail_locked(self, limit: int = 200) -> list[dict[str, Any]]:
        rows: list[dict[str, Any]] = []
        for event in self._events:
            snapshot = self._snapshot_with_settlement_locked(event)
            if (
                snapshot.get("tool")
                or snapshot.get("text")
                or snapshot.get("channel") == "compaction"
            ):
                rows.append(snapshot)
        return rows[-limit:]

    def tail(self, limit: int = 200) -> list[dict[str, Any]]:
        with self._lock:
            return self._tail_locked(limit)

    def tail_with_stream_id(
        self, limit: int = 200
    ) -> tuple[list[dict[str, Any]], str | None, bool]:
        with self._lock:
            return (
                self._tail_locked(limit),
                self._committed_resume_cursor_locked(),
                bool(getattr(self, "_stream_id_cleared", False)),
            )

    def _command_identity(self, agent_id: str | None = None) -> dict[str, str]:
        agent = self.expected_agent_id
        session = self.expected_session_id
        if (
            not isinstance(agent, str) or not agent.strip()
            or not isinstance(session, str) or not session.strip()
        ):
            raise RuntimeError(
                "session mutation requires a captured stable agent and runtime session"
            )
        if agent_id is not None and agent_id != agent:
            raise RuntimeError("caller agent does not match the captured session binding")
        return {"agentId": agent, "expectedSessionId": session}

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
            **self._command_identity(agent_id),
            "text": text,
            "clientMessageId": client_message_id,
        }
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
        authorship: dict[str, str] | None = None,
    ) -> None:
        if self._stop.is_set():
            raise RuntimeError(f"observe websocket for {self.name} is stopped")
        identity = self._command_identity(agent_id)
        target = {"name": self.name, **identity}
        payload = {
            **(authorship or {}),
            "t": "steer",
            **identity,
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
            if timing := current_send.get():
                timing.queued = time.monotonic_ns()
                self._steer_timings[client_message_id] = timing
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
        identity = self._command_identity(agent_id)
        target = {"name": self.name, **identity}
        payload = {
            "t": "interrupt",
            **identity,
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
            self._record_stop_diag_queued(client_message_id)
        self._input_queue.put_front(payload)

    def _record_stop_diag_queued(self, client_message_id: str) -> None:
        try:
            now_mono = time.monotonic()
            captured_session_id = (
                getattr(self, "expected_session_id", None)
                or getattr(self, "observed_session_id", None)
            )
            slot: dict[str, Any] = {
                "clientMessageId": client_message_id,
                "stopId": stop_id_for(client_message_id),
                "sessionId": captured_session_id,
                "createdMono": now_mono,
                "sentMono": None,
                "sentAtSeq": None,
                "sentObsRev": None,
                "sentObsOwner": None,
                "sentObsState": None,
                "ackInterrupted": None,
                "receiptCompleted": False,
                "rejected": False,
                "settled": False,
            }
            diags = getattr(self, "_stop_diags", None)
            if not isinstance(diags, dict):
                diags = self._stop_diags = {}
            if len(diags) >= 16:
                oldest = next(iter(diags), None)
                if oldest is not None:
                    diags.pop(oldest, None)
            diags[client_message_id] = slot
            self._last_stop_diag = slot
        except Exception:
            pass

    def _stop_diag_slot(self, client_message_id: str) -> dict[str, Any] | None:
        diags = getattr(self, "_stop_diags", None)
        if isinstance(diags, dict) and client_message_id in diags:
            return diags[client_message_id]
        last = getattr(self, "_last_stop_diag", None)
        if isinstance(last, dict) and last.get("clientMessageId") == client_message_id:
            return last
        return None

    def _emit_stop_ws_send_diag(self, client_message_id: str) -> None:
        try:
            now_mono = time.monotonic()
            slot = self._stop_diag_slot(client_message_id)
            snap = getattr(self, "_queue_snapshot", None)
            obs = snap.get("observation") if isinstance(snap, dict) else None
            captured_session_id = (
                getattr(self, "expected_session_id", None)
                or getattr(self, "observed_session_id", None)
            )
            elapsed_ms: float | None = None
            if slot is not None:
                slot["sentMono"] = now_mono
                if not slot.get("sessionId") and captured_session_id:
                    slot["sessionId"] = captured_session_id
                slot["sentAtSeq"] = (
                    _non_negative_int(snap.get("seq")) if isinstance(snap, dict) else 0
                )
                slot["sentObsRev"] = (
                    _non_negative_int(obs.get("revision")) if isinstance(obs, dict) else 0
                )
                slot["sentObsOwner"] = obs.get("owner") if isinstance(obs, dict) else None
                slot["sentObsState"] = obs.get("state") if isinstance(obs, dict) else None
                if not slot.get("rejected"):
                    slot["settled"] = False
                created = slot.get("createdMono")
                if isinstance(created, (int, float)):
                    elapsed_ms = (now_mono - float(created)) * 1000.0
            emit_stop_diag(
                "ws_send",
                client_message_id=client_message_id,
                session_id=captured_session_id,
                node=getattr(self, "expected_node", None),
                elapsed_ms=elapsed_ms,
            )
        except Exception:
            pass

    def _emit_stop_ack_diag(self, event: dict[str, Any], cid: str) -> None:
        try:
            frame_t = event.get("t")
            slot = self._stop_diag_slot(cid)
            now_mono = time.monotonic()
            elapsed_ms: float | None = None
            raw_interrupted = event.get("interrupted")
            ack_interrupted: bool | None = (
                raw_interrupted if isinstance(raw_interrupted, bool) else None
            )
            if slot is not None:
                if frame_t == "interrupt.err":
                    slot["rejected"] = True
                    slot["ackInterrupted"] = False
                elif frame_t == "interrupt.ack":
                    slot["ackInterrupted"] = ack_interrupted
                ref = slot.get("sentMono") or slot.get("createdMono")
                if isinstance(ref, (int, float)):
                    elapsed_ms = (now_mono - float(ref)) * 1000.0
            status = event.get("status")
            emit_stop_diag(
                "ack_receive",
                client_message_id=cid,
                session_id=(
                    event.get("sessionId")
                    or getattr(self, "expected_session_id", None)
                    or getattr(self, "observed_session_id", None)
                ),
                node=getattr(self, "expected_node", None),
                ack_type=frame_t,
                status=(
                    status
                    if frame_t == "interrupt.err"
                    and isinstance(status, int)
                    and not isinstance(status, bool)
                    else None
                ),
                interrupted=(
                    ack_interrupted if frame_t == "interrupt.ack" else False
                ),
                elapsed_ms=elapsed_ms,
            )
        except Exception:
            pass

    def _emit_stop_receipt_diag(self, receipt: dict[str, Any], client_id: str) -> None:
        try:
            slot = self._stop_diag_slot(client_id)
            if slot is None:
                return
            receipt_state = receipt.get("state")
            if receipt_state == "completed":
                slot["receiptCompleted"] = True
            elif receipt_state in ("failed", "cancelled"):
                slot["rejected"] = True
            now_mono = time.monotonic()
            ref = slot.get("sentMono") or slot.get("createdMono")
            elapsed_ms = (
                (now_mono - float(ref)) * 1000.0
                if isinstance(ref, (int, float))
                else None
            )
            emit_stop_diag(
                "receipt_receive",
                client_message_id=client_id,
                session_id=(
                    receipt.get("sessionId")
                    or getattr(self, "expected_session_id", None)
                    or getattr(self, "observed_session_id", None)
                ),
                node=getattr(self, "expected_node", None),
                command_id=receipt.get("commandId"),
                state=receipt_state,
                revision=receipt.get("revision"),
                seq=receipt.get("seq"),
                elapsed_ms=elapsed_ms,
            )
        except Exception:
            pass

    def _emit_stop_verified_idle_diag(
        self,
        snapshot: dict[str, Any],
        accepted: dict[str, Any] | None,
    ) -> None:
        try:
            if accepted is None or accepted.get("state") != "verifiedIdle":
                return
            slot = getattr(self, "_last_stop_diag", None)
            if not isinstance(slot, dict) or slot.get("settled") or slot.get("rejected"):
                return
            # Only attribute after ws.send_json actually succeeded; never use
            # createdMono or consume an unsent Stop's diagnostic slot.
            sent_mono = slot.get("sentMono")
            if not isinstance(sent_mono, (int, float)):
                return
            now_mono = time.monotonic()
            if (now_mono - float(sent_mono)) > 60.0:
                return
            slot_session_id = slot.get("sessionId")
            expected_session_id = getattr(self, "expected_session_id", None)
            snap_session_id = snapshot.get("sessionId") or accepted.get("sessionId")
            if slot_session_id and snap_session_id and snap_session_id != slot_session_id:
                return
            if expected_session_id and snap_session_id and snap_session_id != expected_session_id:
                return
            if slot_session_id and expected_session_id and slot_session_id != expected_session_id:
                return
            snap_seq = _non_negative_int(snapshot.get("seq"))
            sent_at_seq = _non_negative_int(slot.get("sentAtSeq"))
            acc_rev = _non_negative_int(accepted.get("revision"))
            sent_obs_rev = _non_negative_int(slot.get("sentObsRev"))
            sent_obs_owner = slot.get("sentObsOwner")
            if (
                snap_seq <= sent_at_seq
                and accepted.get("owner") == sent_obs_owner
                and acc_rev <= sent_obs_rev
            ):
                return
            if (
                slot.get("sentObsState") == "verifiedIdle"
                and accepted.get("owner") == sent_obs_owner
                and acc_rev <= sent_obs_rev
            ):
                return
            ack_interrupted = slot.get("ackInterrupted")
            attribution = "effect" if ack_interrupted is True else "observation"
            slot["settled"] = True
            emit_stop_diag(
                "verified_idle",
                client_message_id=str(slot.get("clientMessageId") or ""),
                session_id=snap_session_id or slot_session_id or expected_session_id,
                node=getattr(self, "expected_node", None),
                state="verifiedIdle",
                has_owner=bool(accepted.get("owner")),
                attribution=attribution,
                interrupted=(
                    ack_interrupted if isinstance(ack_interrupted, bool) else None
                ),
                revision=accepted.get("revision"),
                seq=snapshot.get("seq"),
                turn_active=False,
                elapsed_ms=(now_mono - float(sent_mono)) * 1000.0,
            )
        except Exception:
            pass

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
            **self._command_identity(agent_id),
            "clientMutationId": client_mutation_id,
        }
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
            **self._command_identity(),
            "name": command,
            "target": self.name,
            "clientCommandId": client_command_id,
        }
        if args:
            payload["args"] = args
        with self._lock:
            if (
                client_command_id in self._pending_command_ids
                or len(self._pending_command_ids) >= 128
            ):
                raise RuntimeError(
                    "structured command is already pending or correlation capacity reached"
                )
            self._pending_command_ids.add(client_command_id)
        self._input_queue.put(payload)

    def catalog(self) -> dict[str, Any] | None:
        with self._lock:
            return self._catalog

    def _record_command_result_locked(self, cid: str, event: dict[str, Any]) -> bool:
        """Record a terminal command reply for a pending clientCommandId under self._lock."""
        if cid not in self._pending_command_ids:
            return False
        self._pending_command_ids.remove(cid)
        acks = getattr(self, "_command_acks", None)
        if acks is not None:
            acks.pop(cid, None)
        dispatched = getattr(self, "_command_dispatched_at", None)
        if dispatched is not None:
            dispatched.pop(cid, None)
        attempt_cbs = getattr(self, "_command_attempt_callbacks", None)
        if attempt_cbs is not None:
            attempt_cbs.pop(cid, None)
        if len(self._command_results) >= 128:
            oldest = next(iter(self._command_results), None)
            if oldest is not None:
                self._command_results.pop(oldest, None)
        self._command_results[cid] = event
        return True

    def _pop_command_result_callback_locked(
        self, cid: str
    ) -> Callable[[str, dict[str, Any]], None] | None:
        callbacks = getattr(self, "_command_result_callbacks", None)
        if callbacks is None:
            return None
        cb = callbacks.pop(cid, None)
        if cb is not None:
            publishing = getattr(self, "_publishing_command_ids", None)
            if publishing is None:
                publishing = self._publishing_command_ids = set()
            publishing.add(cid)
        return cb

    def _finish_command_result_publish(self, cid: str) -> None:
        lock = getattr(self, "_lock", None)
        if lock is None:
            publishing = getattr(self, "_publishing_command_ids", None)
            if publishing is not None:
                publishing.discard(cid)
            if getattr(self, "_buffers_released", False):
                results = getattr(self, "_command_results", None)
                if isinstance(results, dict):
                    results.pop(cid, None)
            return
        with lock:
            publishing = getattr(self, "_publishing_command_ids", None)
            if publishing is not None:
                publishing.discard(cid)
            if getattr(self, "_buffers_released", False):
                results = getattr(self, "_command_results", None)
                if isinstance(results, dict):
                    results.pop(cid, None)

    def _notify_command_result(
        self,
        callback: Callable[[str, dict[str, Any]], None] | None,
        cid: str,
        event: dict[str, Any],
    ) -> None:
        if callback is None:
            return
        try:
            callback(cid, dict(event))
        except Exception:
            logger.exception(
                "nexus command result callback failed on %s for %s",
                getattr(self, "name", "?"),
                cid,
            )
        finally:
            self._finish_command_result_publish(cid)

    def register_command_result_callback(
        self,
        client_command_id: str,
        callback: Callable[[str, dict[str, Any]], None],
    ) -> None:
        """Notify an external disposition store the instant a correlated terminal reply arrives."""
        existing_event: dict[str, Any] | None = None
        lock = getattr(self, "_lock", None)
        if lock is None:
            results = getattr(self, "_command_results", None)
            if results is not None and client_command_id in results:
                existing_event = dict(results[client_command_id])
            else:
                callbacks = getattr(self, "_command_result_callbacks", None)
                if callbacks is None:
                    callbacks = self._command_result_callbacks = OrderedDict()
                if len(callbacks) >= 256:
                    oldest = next(iter(callbacks), None)
                    if oldest is not None:
                        callbacks.pop(oldest, None)
                callbacks[client_command_id] = callback
        else:
            with lock:
                results = getattr(self, "_command_results", None)
                if results is not None and client_command_id in results:
                    existing_event = dict(results[client_command_id])
                else:
                    callbacks = getattr(self, "_command_result_callbacks", None)
                    if callbacks is None:
                        callbacks = self._command_result_callbacks = OrderedDict()
                    if len(callbacks) >= 256:
                        oldest = next(iter(callbacks), None)
                        if oldest is not None:
                            callbacks.pop(oldest, None)
                    callbacks[client_command_id] = callback
        if existing_event is not None:
            self._notify_command_result(callback, client_command_id, existing_event)

    def command_dispatched_at(self, client_command_id: str) -> float | None:
        with self._lock:
            dispatched = getattr(self, "_command_dispatched_at", None)
            return dispatched.get(client_command_id) if dispatched else None

    def register_command_attempt_callback(
        self, client_command_id: str, callback: Callable[[str], None]
    ) -> None:
        """Notify an external disposition store the instant _send_inputs attempts to write."""
        already_attempted = False
        lock = getattr(self, "_lock", None)
        if lock is None:
            attempted = getattr(self, "_command_write_attempted", None)
            dispatched = getattr(self, "_command_dispatched_at", None)
            already_attempted = bool(
                (attempted is not None and client_command_id in attempted)
                or (dispatched is not None and client_command_id in dispatched)
            )
            if not already_attempted:
                callbacks = getattr(self, "_command_attempt_callbacks", None)
                if callbacks is None:
                    callbacks = self._command_attempt_callbacks = OrderedDict()
                if len(callbacks) >= 256:
                    oldest = next(iter(callbacks), None)
                    if oldest is not None:
                        callbacks.pop(oldest, None)
                callbacks[client_command_id] = callback
        else:
            with lock:
                attempted = getattr(self, "_command_write_attempted", None)
                dispatched = getattr(self, "_command_dispatched_at", None)
                already_attempted = bool(
                    (attempted is not None and client_command_id in attempted)
                    or (dispatched is not None and client_command_id in dispatched)
                )
                if not already_attempted:
                    callbacks = getattr(self, "_command_attempt_callbacks", None)
                    if callbacks is None:
                        callbacks = self._command_attempt_callbacks = OrderedDict()
                    if len(callbacks) >= 256:
                        oldest = next(iter(callbacks), None)
                        if oldest is not None:
                            callbacks.pop(oldest, None)
                    callbacks[client_command_id] = callback
        if already_attempted:
            callback(client_command_id)

    def command_write_attempted(self, client_command_id: str) -> bool:
        lock = getattr(self, "_lock", None)
        if lock is None:
            attempted = getattr(self, "_command_write_attempted", None)
            dispatched = getattr(self, "_command_dispatched_at", None)
            return bool(
                (attempted is not None and client_command_id in attempted)
                or (dispatched is not None and client_command_id in dispatched)
            )
        with lock:
            attempted = getattr(self, "_command_write_attempted", None)
            dispatched = getattr(self, "_command_dispatched_at", None)
            return bool(
                (attempted is not None and client_command_id in attempted)
                or (dispatched is not None and client_command_id in dispatched)
            )

    def cancel_pending_command(self, client_command_id: str) -> bool:
        lock = getattr(self, "_lock", None)
        if lock is None:
            return False
        with lock:
            attempted_map = getattr(self, "_command_write_attempted", None)
            dispatched = getattr(self, "_command_dispatched_at", None)
            attempted = bool(
                (attempted_map is not None and client_command_id in attempted_map)
                or (dispatched is not None and client_command_id in dispatched)
            )
            if not attempted:
                cancelled = getattr(self, "_cancelled_command_ids", None)
                if cancelled is None:
                    cancelled = self._cancelled_command_ids = OrderedDict()
                if len(cancelled) >= 256:
                    oldest = next(iter(cancelled), None)
                    if oldest is not None:
                        cancelled.pop(oldest, None)
                cancelled[client_command_id] = None
                callbacks = getattr(self, "_command_attempt_callbacks", None)
                if callbacks is not None:
                    callbacks.pop(client_command_id, None)
                result_cbs = getattr(self, "_command_result_callbacks", None)
                if result_cbs is not None:
                    result_cbs.pop(client_command_id, None)
                input_queue = getattr(self, "_input_queue", None)
                if input_queue is not None and hasattr(input_queue, "remove_command"):
                    input_queue.remove_command(client_command_id)
            pending = getattr(self, "_pending_command_ids", None)
            if pending is not None:
                pending.discard(client_command_id)
            acks = getattr(self, "_command_acks", None)
            if acks is not None:
                acks.pop(client_command_id, None)
            if dispatched is not None:
                dispatched.pop(client_command_id, None)
            return attempted

    def clear_pending_command(self, client_command_id: str) -> None:
        self.cancel_pending_command(client_command_id)

    def command_acked(self, client_command_id: str) -> bool:
        with self._lock:
            acks = getattr(self, "_command_acks", None)
            return bool(acks and client_command_id in acks)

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

    @property
    def delivery_epoch(self) -> str:
        return getattr(self, "_delivery_epoch", "")

    def delivery_events_snapshot(
        self,
        *,
        after_seq: int | None = None,
        after_epoch: str | None = None,
    ) -> list[dict[str, Any]]:
        """Return bounded recent delivery_status events newer than ``after_seq``.

        Sequence filtering only applies when ``after_epoch`` matches this reader's
        ``delivery_epoch``; a replacement reader starts a fresh epoch and replays its
        buffered events so a retained high cursor from an earlier reader never drops them.
        """
        with self._lock:
            buf = getattr(self, "_delivery_events", None)
            if not buf:
                return []
            current_epoch = getattr(self, "_delivery_epoch", "")
            if after_seq is None or not after_epoch or after_epoch != current_epoch:
                return [dict(ev) for _seq, ev in buf]
            return [dict(ev) for seq, ev in buf if seq > after_seq]

    def _native_queue_send_now_handled_locked(
        self, session_id: str, owner: str | None, seq: int
    ) -> bool:
        handled = getattr(self, "_native_queue_send_now_seq", None)
        if not isinstance(handled, tuple) or len(handled) != 3:
            return False
        handled_sid, handled_owner, handled_seq = handled
        if handled_sid != session_id:
            return False
        if handled_owner and owner and handled_owner != owner:
            return False
        return handled_seq >= seq

    def _record_native_queue_send_now_locked(
        self, session_id: str, owner: str | None, seq: int
    ) -> None:
        if seq <= 0:
            return
        handled = getattr(self, "_native_queue_send_now_seq", None)
        if (
            isinstance(handled, tuple)
            and len(handled) == 3
            and handled[0] == session_id
            and (not handled[1] or not owner or handled[1] == owner)
        ):
            next_seq = max(handled[2], seq)
            next_owner = owner or handled[1]
            self._native_queue_send_now_seq = (session_id, next_owner, next_seq)
        else:
            self._native_queue_send_now_seq = (session_id, owner, seq)

    def _note_native_queue_state_locked(self, nq: dict[str, Any] | None) -> None:
        if not isinstance(nq, dict):
            return
        sid = nq.get("sessionId")
        if not isinstance(sid, str) or not sid:
            return
        owner = nq.get("owner") if isinstance(nq.get("owner"), str) and nq.get("owner") else None
        handled = getattr(self, "_native_queue_send_now_seq", None)
        if isinstance(handled, tuple) and len(handled) == 3:
            if handled[0] != sid or (handled[1] and owner and handled[1] != owner):
                self._native_queue_send_now_seq = None
        last_sn = nq.get("lastSendNow")
        if (
            isinstance(last_sn, dict)
            and _non_negative_int(nq.get("trayCount")) == 0
            and nq.get("sending") is not True
        ):
            sn_seq = _non_negative_int(last_sn.get("seq"))
            if sn_seq > 0:
                self._record_native_queue_send_now_locked(sid, owner, sn_seq)

    def revoke_native_queue(self, session_id: str | None = None) -> bool:
        """Revoke cached nativeQueue on a positive binding-loss/unsupported-state witness."""
        revoked_session_id: str | None = None
        with self._lock:
            current_nq = self._queue_snapshot.get("nativeQueue")
            if not isinstance(current_nq, dict):
                return False
            current_sid = current_nq.get("sessionId")
            if session_id and current_sid and current_sid != session_id:
                return False
            self._queue_snapshot = {
                key: value
                for key, value in self._queue_snapshot.items()
                if key != "nativeQueue"
            }
            self._native_queue_send_now_seq = None
            revoked_session_id = (
                session_id
                or (current_sid if isinstance(current_sid, str) and current_sid else None)
                or getattr(self, "expected_session_id", None)
                or getattr(self, "observed_session_id", None)
            )
        self._emit_mutation(
            {
                "op": "native_queue_revoked",
                **({"runtimeSessionId": revoked_session_id} if revoked_session_id else {}),
            }
        )
        return True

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
        asyncio.run(self._run_socket_pair())

    def _note_close_streak(self, err: BaseException) -> int:
        """Count identical server-error closes on one unchanged resume cursor.

        Returns the current streak length (0 when this failure does not count).
        Anything else (another code or reason, a restart close, a connect
        error, a cursor that moved) starts over.
        """
        code = getattr(err, "close_code", None)
        reason = getattr(err, "close_reason", None)
        cursor = getattr(self, "_ws_connect_cursor", None)
        advanced = getattr(self, "_ws_connect_committed", None) != self.last_stream_id
        if code not in _STREAM_ERROR_CLOSE_CODES or advanced:
            self._close_streak = None
            return 0
        key = (code, reason, cursor)
        now = time.monotonic()
        streak = getattr(self, "_close_streak", None)
        if streak is None or streak["key"] != key or now - streak["since"] > _STREAM_ERROR_WINDOW_S:
            streak = {"key": key, "since": now, "count": 0}
        streak["count"] += 1
        self._close_streak = streak
        return streak["count"]

    @property
    def stream_error(self) -> dict[str, Any] | None:
        error = getattr(self, "_stream_error", None)
        return dict(error) if error else None

    def retry_stream(self) -> bool:
        """Manual Retry: leave the parked stream-error state and reconnect once."""
        if getattr(self, "_stream_error", None) is None:
            return False
        self._stream_error = None
        self._close_streak = None
        loop = getattr(self, "_stream_retry_loop", None)
        event = getattr(self, "_stream_retry_event", None)
        if loop is not None and event is not None:
            try:
                loop.call_soon_threadsafe(event.set)
            except RuntimeError:
                pass
        self._emit_mutation({"op": "stream_error", "active": False})
        return True

    async def _park_on_stream_error(self, err: BaseException, count: int) -> None:
        code = getattr(err, "close_code", None)
        reason = getattr(err, "close_reason", None)
        self._stream_error = {"closeCode": code, "closeReason": reason, "count": count}
        self._stream_retry_loop = asyncio.get_running_loop()
        self._stream_retry_event = asyncio.Event()
        logger.error(
            "observe websocket for %s stopped after %d identical closes (code %s): %s",
            self.name, count, code, reason or "no reason",
        )
        self._emit_chat_stream_log(
            event="chat.observe.reattach",
            level="error",
            outcome="held",
            summary=f"observe websocket for {self.name} stopped reconnecting after {count} identical closes",
            data={"reason": "stream_error", "closeCode": code, "closeReason": reason, "count": count},
        )
        self._emit_mutation({
            "op": "stream_error", "active": True,
            "closeCode": code, "closeReason": reason, "count": count,
        })
        try:
            if getattr(self, "_stream_error", None) is not None and not self._stop.is_set():
                await self._stream_retry_event.wait()
        finally:
            self._stream_retry_event = None
            self._stream_retry_loop = None
        if not self._stop.is_set():
            self._emit_chat_stream_log(
                event="chat.observe.reattach",
                level="info",
                outcome="ok",
                summary=f"observe websocket for {self.name} retrying after stream error",
                data={"reason": "stream_error_retry", "closeCode": code, "closeReason": reason},
            )

    async def _run_live_connections(self) -> None:
        backoff = _BACKOFF_BASE_S
        while not self._stop.is_set():
            try:
                await self._run_ws_once()
                backoff = _BACKOFF_BASE_S
                self._close_streak = None
            except _ResumeCursorRejectedError as err:
                self.live = False
                self._close_streak = None
                backoff = _BACKOFF_BASE_S
                logger.info(
                    "observe websocket for %s reattaching without cursor: %s",
                    self.name, err,
                )
                self._emit_chat_stream_log(
                    event="chat.observe.reattach",
                    level="warn",
                    outcome="held",
                    summary=f"observe websocket for {self.name} reattaching without cursor",
                    data={"reason": "cursor_rejected", "detail": str(err)},
                )
                self._emit_mutation({"op": "cursor_reset"})
                continue
            except OperatorAddressChangedError:
                self.live = False
                self.stop()
                return
            except OperatorGatewayUnavailableError as err:
                self.live = False
                self._close_streak = None
                backoff = min(backoff, _LOCAL_UNAVAILABLE_BACKOFF_MAX_S)
                logger.info(
                    "observe websocket for %s waiting for local Gateway restart: %s (retry in %.2fs)",
                    self.name, err, backoff,
                )
                self._emit_chat_stream_log(
                    event="chat.observe.reattach",
                    level="info",
                    outcome="held",
                    summary=f"observe websocket for {self.name} waiting for local Gateway restart",
                    data={"reason": "local_gateway_unavailable", "backoffSec": backoff},
                )
            except aiohttp.WSServerHandshakeError as err:
                self.live = False
                self._close_streak = None
                logger.warning(
                    "observe websocket for %s dropped: %s (retry in %.0fs)",
                    self.name, err, backoff,
                )
                self._emit_chat_stream_log(
                    event="chat.observe.reattach",
                    level="warn",
                    outcome="fail",
                    summary=f"observe websocket handshake failed for {self.name} (HTTP {err.status})",
                    data={"reason": "handshake_error", "status": err.status, "backoffSec": backoff},
                )
                if err.status == 401 and not self._stop.is_set():
                    self._notify_auth_error(getattr(self, "_last_connect_bearer", None))
            except _FatalAuthError as err:
                self.live = False
                self._close_streak = None
                last_bearer = getattr(self, "_last_connect_bearer", None)
                current_bearer = _extract_bearer_token(getattr(self, "_headers", None))
                already_rotated = bool(current_bearer and current_bearer != last_bearer)
                if already_rotated:
                    # a proactive rotation already updated headers while the
                    # previous bearer was failing in flight — reconnect immediately on
                    # the fresh bearer without sleeping or triggering a duplicate refresh.
                    logger.info(
                        "observe websocket for %s rotating immediately onto refreshed bearer after: %s",
                        self.name, err,
                    )
                    self._emit_chat_stream_log(
                        event="chat.observe.reattach",
                        level="info",
                        outcome="ok",
                        summary=f"observe websocket for {self.name} rotating immediately onto refreshed bearer",
                        data={"reason": "bearer_rotated_immediate", "detail": str(err)},
                    )
                    backoff = _BACKOFF_BASE_S
                    continue
                logger.warning(
                    "observe websocket for %s dropped: %s (retry in %.0fs)",
                    self.name, err, backoff,
                )
                self._emit_chat_stream_log(
                    event="chat.observe.reattach",
                    level="warn",
                    outcome="fail",
                    summary=f"observe websocket for {self.name} dropped on auth error",
                    data={"reason": "fatal_auth", "detail": str(err), "backoffSec": backoff},
                )
                if not self._stop.is_set():
                    self._notify_auth_error(last_bearer)
            except (aiohttp.ClientError, OSError, RuntimeError) as err:
                self.live = False
                close_data = (
                    {"closeCode": err.close_code, "closeReason": err.close_reason}
                    if isinstance(err, _ObserveSocketClosedError)
                    else {}
                )
                logger.warning(
                    "observe websocket for %s dropped: %s (retry in %.0fs)",
                    self.name, err, backoff,
                )
                self._emit_chat_stream_log(
                    event="chat.observe.reattach",
                    level="warn",
                    outcome="fail",
                    summary=f"observe websocket for {self.name} dropped; reconnecting",
                    data={"reason": "ws_error", "detail": str(err), "backoffSec": backoff, **close_data},
                )
                count = self._note_close_streak(err)
                if count >= _STREAM_ERROR_STREAK_LIMIT and not self._stop.is_set():
                    await self._park_on_stream_error(err, count)
                    backoff = _BACKOFF_BASE_S
                    continue
            self.live = False
            last_bearer = getattr(self, "_last_connect_bearer", None)
            deadline = time.monotonic() + backoff
            while not self._stop.is_set() and time.monotonic() < deadline:
                cur_bearer = _extract_bearer_token(getattr(self, "_headers", None))
                if cur_bearer and cur_bearer != last_bearer:
                    backoff = _BACKOFF_BASE_S
                    break
                await asyncio.sleep(min(_RECORDING_RETRY_S, max(0, deadline - time.monotonic())))
            else:
                backoff = min(backoff * 2, _BACKOFF_MAX_S)

    async def _wait_until_stopped(self) -> None:
        while not self._stop.is_set():
            await asyncio.sleep(_RECORDING_RETRY_S)

    async def _run_socket_pair(self) -> None:
        """One owner lifecycle, independently reconnecting projection sockets."""
        live = asyncio.create_task(self._run_live_connections())
        stopped = asyncio.create_task(self._wait_until_stopped())
        recording = (
            asyncio.create_task(self._run_recording_subscription())
            if self._recorder is not None and not self._recording_stalled else None
        )
        tasks = [live, stopped] + ([recording] if recording is not None else [])
        try:
            done, _ = await asyncio.wait({live, stopped}, return_when=asyncio.FIRST_COMPLETED)
            for task in done:
                await task
        finally:
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)

    def _has_verified_captured_binding(self) -> bool:
        """True when this socket has positively validated session.bound against
        the captured (agentId, sessionId, node) binding (or has no captured
        binding to enforce)."""
        expected_agent_id = getattr(self, "expected_agent_id", None)
        expected_session_id = getattr(self, "expected_session_id", None)
        if not (expected_agent_id and expected_session_id):
            return True
        expected = _occurrence_source_tuple(
            self._base_url,
            expected_agent_id,
            expected_session_id,
            getattr(self, "expected_node", None),
        )
        return getattr(self, "_live_source_bound", None) == expected

    async def _run_ws_once(self) -> None:
        with self._lock:
            self._live_source_bound = None
            self._activity_witnessed_on_socket = False
            self._queue_snapshot_fresh_on_socket = False
            self._accepted_native_observation_owner = None
        self._ws_binding_ready = asyncio.Event()
        self._ws_input_loop = asyncio.get_running_loop()
        self._ws_input_wake = asyncio.Event()
        input_queue = getattr(self, "_input_queue", None)
        if input_queue is not None and hasattr(input_queue, "set_asyncio_wake"):
            input_queue.set_asyncio_wake(self._ws_input_loop, self._ws_input_wake)
        url = self._display_ws_url()
        query = parse_qs(urlsplit(url).query)
        self._ws_sent_after_id = "after" in query or "afterId" in query
        cursor_values = query.get("after") or query.get("afterId") or [None]
        self._ws_connect_cursor = cursor_values[0]
        self._ws_connect_committed = self.last_stream_id
        try:
            connect_headers = dict(self._headers)
            self._last_connect_bearer = _extract_bearer_token(connect_headers)
            self._pending_auth_refresh_bearer = None
            self._inflight_auth_refresh_bearer = None
            async with open_aiohttp_session(
                url, headers=connect_headers, on_drift=self.stop
            ) as session:
                async with open_ws_connect(
                    session,
                    url,
                    heartbeat=_HEARTBEAT_S,
                    protocols=self._protocols,
                    on_drift=self.stop,
                ) as ws:
                    with self._lock:
                        self.live = True
                        # Fresh socket -> fresh subscribe: hydration must be
                        # re-proven before queue.err becomes recoverable.
                        self._queue_hydrated = False
                        self._activity_witnessed_on_socket = False
                        self._queue_snapshot_fresh_on_socket = False
                        self._accepted_native_observation_owner = None
                        self._last_pushed_transcript_seq = 0
                    # The typed flag is per-socket (the review,
                    # direct message): a stale typed=true
                    # from a dropped socket must not suppress snapshot-restore
                    # on this fresh peer, which may be a healthy Gateway that
                    # never emits queue.restored. Authority stays degraded
                    # until the fresh session-matching snapshot restores it.
                    self._queue_err_typed = False
                    require_binding = bool(
                        self.expected_agent_id and self.expected_session_id
                    )
                    sender = asyncio.create_task(
                        self._send_inputs(ws, require_binding=require_binding)
                    )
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
                        with self._lock:
                            self.live = False
                            self._live_source_bound = None
                            self._activity_witnessed_on_socket = False
                            self._queue_snapshot_fresh_on_socket = False
                            self._accepted_native_observation_owner = None
                        self._clear_preview()
                        self._clear_live_compaction("disconnect")
                        for task in tasks:
                            task.cancel()
                        await asyncio.gather(*tasks, return_exceptions=True)
                        self._requeue_pending_inputs()
                        self._requeue_pending_mutations()
        finally:
            if input_queue is not None and hasattr(input_queue, "set_asyncio_wake"):
                input_queue.set_asyncio_wake(None, None)
            self._ws_input_loop = None
            self._ws_input_wake = None
            self._ws_sent_after_id = False
            self._clear_unconfirmed_stream_id()

    async def _receive_messages(
        self, ws: aiohttp.ClientWebSocketResponse
    ) -> None:
        # Receive explicitly: `async for` stops on the CLOSE frame and drops
        # the server's close reason, which is the only clue to a Gateway-side
        # observe failure (1011 carries the thrown message).
        receive = getattr(ws, "receive", None)
        close_reason: str | None = None
        if callable(receive):
            while True:
                message = await receive()
                if self._stop.is_set():
                    return
                if message.type == aiohttp.WSMsgType.TEXT:
                    self._consume_message(message.data)
                    continue
                if message.type == aiohttp.WSMsgType.CLOSE:
                    close_reason = _close_reason_text(getattr(message, "extra", None))
                    code = message.data if isinstance(message.data, int) else None
                    raise _ObserveSocketClosedError(
                        code or getattr(ws, "close_code", None), close_reason
                    )
                if message.type in (
                    aiohttp.WSMsgType.CLOSING,
                    aiohttp.WSMsgType.CLOSED,
                    aiohttp.WSMsgType.ERROR,
                ):
                    break
        else:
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
        if not self._stop.is_set():
            raise _ObserveSocketClosedError(
                getattr(ws, "close_code", None), close_reason
            )

    async def _run_recording_subscription(self) -> None:
        try:
            await self._run_recording_subscription_loop()
        finally:
            for attribute in ("_recording_receipt_read", "_recording_checkpoint_read"):
                read = getattr(self, attribute, None)
                setattr(self, attribute, None)
                if read is not None:
                    read.cancel()
                    await asyncio.gather(read, return_exceptions=True)

    async def _recording_checkpoint_for_connect(self):
        if getattr(self, "_recording_restart", None) is not None:
            return None
        if not self._bind_recording_source():
            return None
        read = self._recording_checkpoint_read = asyncio.create_task(
            asyncio.to_thread(self._recorder.cursor, self.name))
        try:
            while not self._stop.is_set() and not self._recording_stalled:
                done, _ = await asyncio.wait({read}, timeout=_RECORDING_RETRY_S)
                if done:
                    return read.result()
        except Exception:
            self._stall_recording("PACT recording checkpoint could not be verified")
        finally:
            self._recording_checkpoint_read = None
            if not read.done():
                read.cancel()
            await asyncio.gather(read, return_exceptions=True)
        return None

    async def _run_recording_subscription_loop(self) -> None:
        """Read-only replay on the existing endpoint, with independent retry."""
        backoff = _BACKOFF_BASE_S
        while not self._stop.is_set() and not self._recording_stalled:
            try:
                while (getattr(self, "_recording_restart", None) is not None
                       and self._recording_restart["previous_receipt"] is None
                       and not self._stop.is_set() and not self._recording_stalled):
                    self._recording_progress()
                    await asyncio.sleep(_RECORDING_RETRY_S)
                if self._stop.is_set() or self._recording_stalled:
                    return
                checkpoint = await self._recording_checkpoint_for_connect()
                if self._stop.is_set() or self._recording_stalled:
                    return
                url = self._ws_url(checkpoint=checkpoint)
                if self._recording_stalled:
                    return
                async with open_aiohttp_session(
                    url, headers=self._recording_headers, on_drift=self.stop
                ) as session:
                    async with open_ws_connect(
                        session,
                        # Capacity intentionally pauses receive(), which also
                        # services aiohttp PONGs. No client heartbeat deadline
                        # on this socket; the live/control heartbeat is unchanged.
                        url, protocols=self._recording_protocols, on_drift=self.stop,
                    ) as ws:
                        await self._receive_recording_messages(ws)
                backoff = _BACKOFF_BASE_S
            except OperatorAddressChangedError:
                self._stall_recording("Gateway address changed, sign in anew")
                return
            except OperatorGatewayUnavailableError as error:
                if self._recording_stalled or self._stop.is_set():
                    return
                backoff = min(backoff, _LOCAL_UNAVAILABLE_BACKOFF_MAX_S)
                logger.info(
                    "recording subscription for %s waiting for local Gateway restart: %s",
                    self.name, error,
                )
            except aiohttp.WSServerHandshakeError as error:
                if error.status in (401, 403):
                    self._stall_recording(f"Nexus recording authorization rejected: HTTP {error.status}")
                    return
                logger.warning("recording subscription for %s handshake failed: %s", self.name, error.status)
            except (aiohttp.ClientError, OSError, RuntimeError) as error:
                if self._recording_stalled or self._stop.is_set():
                    return
                logger.warning("recording subscription for %s dropped: %s", self.name, error)
            except Exception:  # noqa: BLE001 — isolate projection failure from controls
                self._stall_recording("PACT recording subscription failed; predecessors retained")
                return
            deadline = time.monotonic() + backoff
            while not self._stop.is_set() and not self._recording_stalled and time.monotonic() < deadline:
                self._recording_progress()
                await asyncio.sleep(min(_RECORDING_RETRY_S, max(0, deadline - time.monotonic())))
            backoff = min(backoff * 2, _BACKOFF_MAX_S)

    def _recording_progress(self) -> None:
        if self._recorder is None or self._recording_stalled:
            return
        error = getattr(self._recorder, "error", None)
        try:
            failure = error(self.name) if callable(error) else None
        except Exception:  # noqa: BLE001 — an unverifiable writer cannot accept successors
            self._stall_recording("PACT recording health could not be verified")
            return
        if failure:
            self._stall_recording(str(failure))
            return
        self._drain_record_turns()
        self._progress_recording_restart()

    def _begin_recording_restart(self, new_boot: Any) -> None:
        """Stop old intake before any drain; never clear a failed recorder."""
        expected = (
            _occurrence_source_tuple(
                self._base_url,
                self.expected_agent_id,
                self.expected_session_id,
                getattr(self, "expected_node", None),
            )
            if self.expected_agent_id and self.expected_session_id
            else (self._base_url, self.expected_agent_id, self.expected_session_id)
        )
        turn = getattr(self, "_recording_turn", None)
        previous_boot = getattr(self, "_recording_epoch", None)
        if (getattr(self, "_recording_restart", None) is not None
                or not getattr(self, "_retained_recording_requested", False)
                or getattr(self, "_recording_bound", None) != expected
                or not isinstance(previous_boot, str) or not previous_boot
                or not isinstance(new_boot, str) or not new_boot.strip()
                or len(new_boot.encode()) > 256 or new_boot == previous_boot
                or self._pending_record_rows
                or getattr(self, "_recording_partial_witness", None) is not None
                or (turn is not None and (turn.rows or turn.started))
                or not callable(getattr(self._recorder, "recording_state", None))):
            self._stall_recording("Nexus recording continuity unavailable: boot_mismatch; unfinished or unverified predecessor")
            return
        self._recording_restart = {"previous_boot": previous_boot, "new_boot": new_boot,
            "previous_receipt": None, "first_observed_cursor": None, "anchor_key": None,
            "anchor_required": False, "batch": None, "admitted": False}
        getattr(self, "_recording_carried_tools", {}).clear()
        self._recording_committed_checkpoint = _CHECKPOINT_UNREAD
        self._recording_receipt_dirty = False
        self._recording_reconnect = True
        self._recording_source_ready = False

    def _progress_recording_restart(self) -> None:
        transition = getattr(self, "_recording_restart", None)
        if transition is None or self._recording_stalled or self._pending_record_turns:
            return
        # Once frozen, do not repeatedly scan history while waiting for data.
        if transition["previous_receipt"] is not None and not transition["admitted"]:
            return
        try:
            try:
                loop = asyncio.get_running_loop()
            except RuntimeError:
                loop = None
            if loop is None:
                state = self._recorder.recording_state(self.name)
            else:
                read = getattr(self, "_recording_receipt_read", None)
                if read is None:
                    # Native indexed I/O must not hold the shared control loop.
                    # Only this owner consumes the result; cancellation discards it.
                    self._recording_receipt_read = loop.create_task(
                        asyncio.to_thread(self._recorder.recording_state, self.name))
                    return
                if not read.done():
                    return
                self._recording_receipt_read = None
                state = read.result()
            if not isinstance(state, dict) or type(state.get("ready")) is not bool:
                raise ValueError("invalid readiness")
            if not state["ready"]:
                return
            native = state["receipt"]
            identity = receipt_identity(native)
            encoded = json.dumps([self._base_url.rstrip("/"), self.expected_agent_id,
                                  self.expected_session_id], separators=(",", ":"))
            if identity["source"] != "lens:" + hashlib.sha256(encoded.encode()).hexdigest():
                raise ValueError("foreign native receipt")
            previous = transition["previous_receipt"]
            if previous is None:
                if _recording_cursor_identity(identity["checkpoint"])[0] != transition["previous_boot"]:
                    raise ValueError("predecessor boot changed")
                transition["previous_receipt"] = identity
                return
            rows, cursor = transition["batch"]
            if (native["batch_id"] != f"cursor:{cursor}" or native["checkpoint"] != cursor
                    or native["row_ids"] != [row["id"] for row in rows]
                    or identity["version"]["file_identity"] != previous["version"]["file_identity"]):
                raise ValueError("gap batch receipt is not the matching native commit")
            # A frozen completed batch pauses intake immediately after its
            # reconnect anchor. That replay-only partial is covered by this
            # exact native commit, not unfinished work after its checkpoint.
            # Anything beyond the anchor violates the intake ownership fence:
            # preserve it and fail rather than discarding a later real turn.
            turn = getattr(self, "_recording_turn", None)
            witness = getattr(self, "_recording_partial_witness", None)
            owned = {transition["anchor_key"]}
            if (self._pending_record_rows
                    or (turn is not None and not turn.evidence.issubset(owned))
                    or (witness is not None and not witness["keys"].issubset(owned))):
                raise ValueError("gap receipt cannot settle unrelated unfinished evidence")
            self._recording_turn = _RecordingTurn()
            self._recording_partial_witness = None
            self._recording_restart = None
            getattr(self, "_recording_carried_tools", {}).clear()
            self._recording_committed_checkpoint = native.get("checkpoint")
            self._recording_receipt_dirty = False
            # Resume from the now-native checkpoint, not an in-flight replay
            # of the just-committed marked batch without its marker.
            self._recording_reconnect = True
            self._recording_source_ready = False
        except Exception:
            self._stall_recording("PACT recording restart predecessor/commit receipt could not be verified")

    def _recording_restart_anchor(self, event: dict[str, Any]) -> bool:
        transition = getattr(self, "_recording_restart", None)
        if transition is None or event.get("type") not in {
            "TEXT_MESSAGE_START", "TEXT_MESSAGE_CONTENT", "TEXT_MESSAGE_END",
            "REASONING_MESSAGE_START", "REASONING_MESSAGE_CONTENT", "REASONING_MESSAGE_END",
            "TOOL_CALL_START", "TOOL_CALL_ARGS", "TOOL_CALL_END", "TOOL_CALL_RESULT",
            "RUN_STARTED", "RUN_FINISHED", "RUN_ERROR",
        }:
            return True
        identity = _recording_cursor_identity(event["cursor"])
        if identity is None or identity[0] != transition["new_boot"]:
            self._stall_recording("Nexus recording restart replay anchor changed boot")
            return False
        key = _recording_frame_key(event)
        anchor = transition["first_observed_cursor"]
        if anchor is None:
            transition["first_observed_cursor"] = event["cursor"]
            transition["anchor_key"] = key
        elif transition["anchor_required"]:
            anchor_id = _recording_cursor_identity(anchor)
            if identity[1] < anchor_id[1]:
                return False  # bounded retained replay before the frozen anchor
            if event["cursor"] != anchor or key != transition["anchor_key"]:
                self._stall_recording("Nexus recording restart replay anchor unavailable or changed")
                return False
            transition["anchor_required"] = False
        return True

    async def _receive_recording_messages(self, ws: aiohttp.ClientWebSocketResponse) -> None:
        """Bounded intake; one pending receive and no application control routing.

        The timed wait also retries admission when upstream has no new frames.
        Only this recording socket pauses at capacity; aiohttp/TCP retain their
        own bounded flow-control buffers, while the live control socket runs.
        """
        iterator = ws.__aiter__()
        receiving = None
        try:
            while not self._stop.is_set() and not self._recording_stalled:
                if getattr(self, "_recording_reconnect", False):
                    return  # close the old socket before touching its FIFO
                self._recording_progress()
                if self._recording_stalled:
                    return
                if getattr(self, "_recording_reconnect", False):
                    return  # context manager closes old intake before reconnect/drain
                transition = getattr(self, "_recording_restart", None)
                if (transition is not None and transition["batch"] is not None
                        and not transition["anchor_required"]):
                    await asyncio.sleep(_RECORDING_RETRY_S)
                    continue
                if len(self._pending_record_turns) >= _PENDING_RECORD_TURN_LIMIT:
                    await asyncio.sleep(_RECORDING_RETRY_S)
                    continue
                if receiving is None:
                    receiving = asyncio.create_task(anext(iterator))
                done, _ = await asyncio.wait({receiving}, timeout=_RECORDING_RETRY_S)
                if not done:
                    continue
                received, receiving = receiving, None
                try:
                    message = received.result()
                except StopAsyncIteration:
                    raise self._recording_socket_closed(ws) from None
                if self._stop.is_set():
                    return
                if message.type == aiohttp.WSMsgType.TEXT:
                    self._consume_recording_message(message.data)
                elif message.type in (aiohttp.WSMsgType.CLOSED, aiohttp.WSMsgType.CLOSE, aiohttp.WSMsgType.ERROR):
                    raise self._recording_socket_closed(ws, message)
        finally:
            if receiving is not None:
                receiving.cancel()
                await asyncio.gather(receiving, return_exceptions=True)

    def _recording_socket_closed(self, ws: Any, message: Any = None) -> RuntimeError:
        code = getattr(ws, "close_code", None)
        if code is None and getattr(message, "type", None) == aiohttp.WSMsgType.CLOSE:
            code = getattr(message, "data", None)
        detail = f"recording websocket closed (code {code or 'unknown'})"
        # Gateway maps failed observe authentication before session.bound to
        # 4401/4403. A policy rejection is not a transient transport outage.
        if code in (4401, 4403, 1008):
            self._stall_recording(detail)
        transition = getattr(self, "_recording_restart", None)
        if transition is not None and transition["anchor_required"]:
            self._stall_recording("Nexus recording restart replay ended without its frozen anchor")
        return RuntimeError(detail)

    def _consume_recording_message(self, payload: str) -> None:
        try:
            event = json.loads(payload)
        except json.JSONDecodeError:
            return
        if not isinstance(event, dict) or self._recording_stalled or _is_preview(event):
            return
        if "t" in event:
            if event.get("t") == "session.bound":
                self._capture_recording_cursor(event)
            return  # Never route receipts, queue snapshots, inputs or commands.
        if event.get("type") == "CUSTOM" and event.get("name") == "nexus.recording.source":
            self._confirm_recording_source(event.get("value"))
            return
        if event.get("type") == "CUSTOM" and event.get("name") == "nexus.session.resync":
            value = event.get("value")
            if any(key in payload and payload[key] != expected
                   for payload in (event, value if isinstance(value, dict) else {})
                   for key, expected in (("agentId", self.expected_agent_id),
                                         ("sessionId", self.expected_session_id))):
                self._stall_recording("Nexus recording resync has foreign session binding")
                return
            reason = value.get("reason") if isinstance(value, dict) else None
            if reason not in {"malformed_cursor", "boot_mismatch", "empty_ring", "stale_cursor", "ahead_cursor", "source_cursor_missing"}:
                reason = "unverified_resync"
            if reason == "boot_mismatch":
                self._begin_recording_restart(value.get("daemonBootId"))
                return
            self._stall_recording(f"Nexus recording continuity unavailable: {reason}")
            return
        if getattr(self, "_retained_recording_requested", False) and not getattr(self, "_recording_source_ready", False):
            self._stall_recording("Nexus Gateway did not confirm retained recording replay")
            return
        self._capture_recording_cursor(event)
        if self._recording_stalled or not self._recording_restart_anchor(event):
            return
        self._consume_recording_event(event)

    def _confirm_recording_source(self, value: Any) -> None:
        """Confirm transport capability, never advance a native checkpoint."""
        expected = (
            _occurrence_source_tuple(
                self._base_url,
                self.expected_agent_id,
                self.expected_session_id,
                getattr(self, "expected_node", None),
            )
            if self.expected_agent_id and self.expected_session_id
            else (self._base_url, self.expected_agent_id, self.expected_session_id)
        )
        if (
            not getattr(self, "_retained_recording_requested", False)
            or getattr(self, "_recording_bound", None) != expected
            or not isinstance(value, dict)
            or type(value.get("version")) is not int or value["version"] != 1
            or value.get("mode") != "retained-agent"
            or value.get("sessionId") != self.expected_session_id
            or not isinstance(value.get("daemonBootId"), str)
            or not value["daemonBootId"].strip()
        ):
            self._stall_recording("Nexus retained recording source is not verified")
            return
        epoch = value["daemonBootId"]
        transition = getattr(self, "_recording_restart", None)
        if transition is not None:
            if epoch != transition["new_boot"] or transition["previous_receipt"] is None:
                self._stall_recording("Nexus recording continuity unavailable: boot_mismatch during restart")
                return
        elif getattr(self, "_recording_epoch", epoch) != epoch:
            self._begin_recording_restart(epoch)
            return
        if getattr(self, "_recording_epoch", None) not in (None, epoch):
            getattr(self, "_recording_carried_tools", {}).clear()
            self._recording_committed_checkpoint = _CHECKPOINT_UNREAD
            self._recording_receipt_dirty = False
        if getattr(self, "_recording_replay_pending", False):
            # Capability confirmation precedes discarding replayable partials;
            # a changed boot above still sees the complete old witness.
            self._recording_turn = _RecordingTurn()
            self._pending_record_rows.clear()
            self._recording_replay_pending = False
        self._recording_epoch = epoch
        self._recording_source_ready = True

    async def _send_inputs(
        self,
        ws: aiohttp.ClientWebSocketResponse,
        *,
        require_binding: bool = False,
    ) -> None:
        loop = asyncio.get_running_loop()
        wake = getattr(self, "_ws_input_wake", None)
        owns_wake = False
        if (
            not isinstance(wake, asyncio.Event)
            or getattr(self, "_ws_input_loop", None) is not loop
        ):
            wake = asyncio.Event()
            self._ws_input_loop = loop
            self._ws_input_wake = wake
            owns_wake = True
        input_queue = getattr(self, "_input_queue", None)
        if input_queue is not None and hasattr(input_queue, "set_asyncio_wake"):
            input_queue.set_asyncio_wake(loop, wake)
        try:
            while not self._stop.is_set():
                refresh_bearer = getattr(self, "_pending_auth_refresh_bearer", None)
                if isinstance(refresh_bearer, str) and refresh_bearer:
                    self._pending_auth_refresh_bearer = None
                    if refresh_bearer != getattr(self, "_last_connect_bearer", None):
                        wire_bearer = materialize_ws_refresh_bearer(
                            self._base_url,
                            refresh_bearer,
                            on_drift=self.stop,
                        )
                        self._inflight_auth_refresh_bearer = refresh_bearer
                        await ws.send_str(
                            json.dumps({"t": "auth.refresh", "bearer": wire_bearer})
                        )
                        continue
                if require_binding and not self._has_verified_captured_binding():
                    ready = getattr(self, "_ws_binding_ready", None)
                    if isinstance(ready, asyncio.Event) and not ready.is_set():
                        try:
                            await asyncio.wait_for(ready.wait(), timeout=0.05)
                        except asyncio.TimeoutError:
                            pass
                    else:
                        await asyncio.sleep(0.01)
                    continue
                wake.clear()
                try:
                    payload = self._input_queue.get_nowait()
                except queue.Empty:
                    if self._stop.is_set():
                        return
                    try:
                        await asyncio.wait_for(wake.wait(), timeout=0.05)
                    except asyncio.TimeoutError:
                        pass
                    continue
                if payload is None:
                    return
                cid = (
                    payload.get("clientMessageId")
                    # interrupt rides the same correlated-envelope discipline:
                    # without it a sent-then-dropped Stop stayed marked queued
                    # and the reconnect requeue skipped it (Reviewer m_164db1e8).
                    if payload.get("t") in ("input", "steer", "interrupt")
                    else None
                )
                mutation_id = (
                    payload.get("clientMutationId")
                    if str(payload.get("t", "")).startswith("queue.")
                    else None
                )
                timing = None
                if isinstance(cid, str):
                    with self._lock:
                        if cid not in getattr(self, "_pending_inputs", {}) or self._stop.is_set():
                            continue
                        getattr(self, "_queued_input_ids", set()).discard(cid)
                        if payload.get("t") == "steer":
                            attempted = getattr(self, "_attempted_steers", None)
                            if attempted is None:
                                attempted = self._attempted_steers = set()
                            # A failed/canceled send can already have reached the
                            # daemon. Recover the original ID through reads only.
                            attempted.add(cid)
                            timing = getattr(self, "_steer_timings", {}).pop(cid, None)
                if isinstance(mutation_id, str):
                    with self._lock:
                        getattr(self, "_queued_mutation_ids", set()).discard(
                            mutation_id
                        )
                if payload.get("t") == "command":
                    cmd_cid = payload.get("clientCommandId")
                    attempt_cb: Callable[[str], None] | None = None
                    with self._lock:
                        cancelled = getattr(self, "_cancelled_command_ids", None)
                        pending_cmds = getattr(self, "_pending_command_ids", None)
                        if (
                            not isinstance(cmd_cid, str)
                            or not cmd_cid
                            or self._stop.is_set()
                            or (cancelled is not None and cmd_cid in cancelled)
                            or (pending_cmds is not None and cmd_cid not in pending_cmds)
                        ):
                            continue
                        attempted = getattr(self, "_command_write_attempted", None)
                        if attempted is None:
                            attempted = self._command_write_attempted = OrderedDict()
                        if len(attempted) >= 256:
                            oldest = next(iter(attempted), None)
                            if oldest is not None:
                                attempted.pop(oldest, None)
                        attempted[cmd_cid] = None
                        callbacks = getattr(self, "_command_attempt_callbacks", None)
                        if callbacks is not None:
                            attempt_cb = callbacks.pop(cmd_cid, None)
                    if callable(attempt_cb):
                        try:
                            attempt_cb(cmd_cid)
                        except Exception:
                            pass
                if timing:
                    timing.emit("submit")
                try:
                    await ws.send_json(payload)
                except BaseException:
                    if isinstance(cid, str):
                        self._requeue_input_at_head(payload)
                    if isinstance(mutation_id, str):
                        self._requeue_mutation_at_head(payload)
                    raise
                if payload.get("t") == "interrupt" and isinstance(cid, str):
                    self._emit_stop_ws_send_diag(cid)
                if payload.get("t") == "command":
                    cmd_cid = payload.get("clientCommandId")
                    if isinstance(cmd_cid, str) and cmd_cid:
                        with self._lock:
                            if cmd_cid in getattr(self, "_pending_command_ids", set()):
                                dispatched = getattr(self, "_command_dispatched_at", None)
                                if dispatched is None:
                                    dispatched = self._command_dispatched_at = {}
                                if len(dispatched) >= 128:
                                    oldest = next(iter(dispatched), None)
                                    if oldest is not None:
                                        dispatched.pop(oldest, None)
                                dispatched[cmd_cid] = time.monotonic()
                if payload.get("t") in ("input", "steer", "interrupt", "command"):
                    # Evidence-only send-boundary record (Maintainer m_647f2264 /
                    # m_8d4c1813): the exact outbound envelope with its
                    # clientMessageId or clientCommandId, direction=sent.
                    # Lab-gated, bounded, swallowed — never read by behavior.
                    self._record_provenance(payload, direction="sent")
        finally:
            if owns_wake:
                if input_queue is not None and hasattr(input_queue, "set_asyncio_wake"):
                    input_queue.set_asyncio_wake(None, None)
                if getattr(self, "_ws_input_wake", None) is wake:
                    self._ws_input_loop = None
                    self._ws_input_wake = None

    def _requeue_input_at_head(self, payload: dict[str, Any]) -> None:
        cid = payload.get("clientMessageId")
        if not isinstance(cid, str) or not cid:
            return
        with self._lock:
            if cid not in getattr(self, "_pending_inputs", {}) or self._stop.is_set():
                return
            if cid in getattr(self, "_attempted_steers", set()):
                return
            queued_ids = getattr(self, "_queued_input_ids", None)
            if queued_ids is None:
                queued_ids = self._queued_input_ids = set()
            if cid in queued_ids:
                return
            queued_ids.add(cid)
            self._input_queue.put_front(payload)
            if payload.get("t") != "interrupt" and hasattr(
                self._input_queue, "prioritize_interrupts"
            ):
                self._input_queue.prioritize_interrupts()

    def _requeue_pending_inputs(self) -> None:
        with self._lock:
            cancelled_commands = getattr(self, "_cancelled_command_ids", None)
            if cancelled_commands:
                input_queue = getattr(self, "_input_queue", None)
                if input_queue is not None and hasattr(input_queue, "remove_commands"):
                    input_queue.remove_commands(set(cancelled_commands))
            pending = list(getattr(self, "_pending_inputs", {}).items())
            queued_ids = getattr(self, "_queued_input_ids", None)
            if queued_ids is None:
                queued_ids = self._queued_input_ids = set()
            missing = [
                payload for cid, payload in pending
                if cid not in queued_ids
                and cid not in getattr(self, "_attempted_steers", set())
            ]
            missing.sort(
                key=lambda payload: 0 if payload.get("t") == "interrupt" else 1
            )
            queued_ids.update(
                str(payload["clientMessageId"]) for payload in missing
            )
            if missing and not self._stop.is_set():
                self._input_queue.put_front_many(missing)
            if (
                not self._stop.is_set()
                and hasattr(self._input_queue, "prioritize_interrupts")
            ):
                self._input_queue.prioritize_interrupts()

    def _associate_command_locked(self, cid: str, command_id: Any, *, owned: bool) -> bool:
        if not isinstance(command_id, str) or not command_id.strip():
            raise RuntimeError("invalid original command identity")
        known_ids = getattr(self, "_known_command_ids", None)
        if known_ids is None:
            known_ids = self._known_command_ids = {}
        known = known_ids.get(cid)
        if known is not None and known != command_id:
            raise RuntimeError("command identity conflicts with original operation")
        if any(
            other != cid and command == command_id
            for other, command in known_ids.items()
        ):
            raise RuntimeError("client identity conflicts with original command")
        if known is None and not owned:
            return False
        if known is None:
            if len(known_ids) >= 128:
                known_ids.pop(next(iter(known_ids)))
            known_ids[cid] = command_id
        return True

    def _retire_input_locked(self, cid: str) -> None:
        getattr(self, "_pending_inputs", {}).pop(cid, None)
        getattr(self, "_steer_timings", {}).pop(cid, None)
        getattr(self, "_queued_input_ids", set()).discard(cid)
        getattr(self, "_attempted_steers", set()).discard(cid)
        input_queue = getattr(self, "_input_queue", None)
        if input_queue is not None:
            input_queue.remove_input(cid)

    def reconcile_queue_snapshot(self, value: Any) -> None:
        """Retire proven terminals or owned steer admission, without native ACKs."""
        expected = getattr(self, "expected_session_id", None)
        if not expected or (getattr(self, "_stop", None) and self._stop.is_set()):
            return
        try:
            snapshot = QueueSnapshot.model_validate(value)
            if snapshot.session_id != expected:
                raise ValueError("foreign exact snapshot")
            with self._lock:
                identities = dict(getattr(self, "_known_command_ids", {}))
                commands_to_clients = {command_id: cid for cid, command_id in identities.items()}
                seen_commands: set[str] = set()
                for command in snapshot.commands:
                    if command.command_id in seen_commands:
                        raise ValueError("duplicate snapshot command")
                    seen_commands.add(command.command_id)
                    if not command.command_id.strip() or command.session_id != expected:
                        raise ValueError("invalid snapshot command identity")
                    cid = command.client_message_id
                    if cid:
                        if cid in identities and identities[cid] != command.command_id:
                            raise ValueError("conflicting snapshot association")
                        if (
                            command.command_id in commands_to_clients
                            and commands_to_clients[command.command_id] != cid
                        ):
                            raise ValueError("conflicting snapshot client association")
                        identities[cid] = command.command_id
                        commands_to_clients[command.command_id] = cid
                if (
                    snapshot.seq <= 0 or snapshot.revision <= 0
                    or snapshot.seq < max(
                        getattr(self, "_terminal_snapshot_sequence", 0),
                        self._queue_snapshot.get("seq", 0),
                    )
                ):
                    return
                if any(
                    command.state in {"completed", "failed", "cancelled"}
                    and (command.seq <= 0 or command.revision <= 0)
                    for command in snapshot.commands
                ):
                    return
                self._terminal_snapshot_sequence = snapshot.seq
                for command in snapshot.commands:
                    cid = command.client_message_id
                    pending = getattr(self, "_pending_inputs", {}).get(cid)
                    if (
                        pending and pending.get("t") == "steer"
                        and command.state in {"queued", "claimed", "started"}
                        and command.correlation_owned is True
                        and command.seq > 0 and command.revision > 0
                        and (command.mode == "redirect" or
                             getattr(self, "_known_command_ids", {}).get(cid) == command.command_id)
                    ):
                        self._associate_command_locked(cid, command.command_id, owned=True)
                        self._retire_input_locked(cid)
                        # Admission does not populate steer_result: native
                        # receipt/completion must still arrive independently.
                        continue
                    if (
                        not pending or pending.get("t") not in {"input", "steer"}
                        or command.state not in {"completed", "failed", "cancelled"}
                    ):
                        continue
                    expected_mode = "queue" if pending["t"] == "input" else "redirect"
                    if (
                        getattr(self, "_known_command_ids", {}).get(cid) != command.command_id
                        and command.mode is not None and command.mode != expected_mode
                    ):
                        continue
                    if not self._associate_command_locked(
                        cid, command.command_id, owned=command.correlation_owned is True
                    ):
                        continue
                    destination = self._input_results if pending["t"] == "input" else self._steer_results
                    destination[cid] = {"queueTerminal": command.model_dump(by_alias=True, exclude_none=True)}
                    self._retire_input_locked(cid)
        except (ValueError, TypeError) as error:
            raise RuntimeError("invalid terminal snapshot authority") from error

    def _requeue_mutation_at_head(self, payload: dict[str, Any]) -> None:
        mutation_id = payload.get("clientMutationId")
        if not isinstance(mutation_id, str) or not mutation_id:
            return
        with self._lock:
            if (
                mutation_id not in getattr(self, "_pending_mutations", {})
                or self._stop.is_set()
            ):
                return
            queued_ids = getattr(self, "_queued_mutation_ids", None)
            if queued_ids is None:
                queued_ids = self._queued_mutation_ids = set()
            if mutation_id in queued_ids:
                return
            queued_ids.add(mutation_id)
            self._input_queue.put_front(payload)
            if hasattr(self._input_queue, "prioritize_interrupts"):
                self._input_queue.prioritize_interrupts()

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
            if missing and not self._stop.is_set():
                self._input_queue.put_front_many(missing)
            if (
                not self._stop.is_set()
                and hasattr(self._input_queue, "prioritize_interrupts")
            ):
                self._input_queue.prioritize_interrupts()

    async def _send_heartbeats(self, ws: aiohttp.ClientWebSocketResponse) -> None:
        while not self._stop.is_set():
            await asyncio.sleep(_HEARTBEAT_S)
            await ws.send_json({"t": "ping"})

    def _display_ws_url(self) -> str:
        if not getattr(self, "_separate_recording", False):
            return self._ws_url(display=True)
        base = httpx.URL(self._base_url)
        params = {"session": self.name}
        if self.expected_agent_id:
            params["agentId"] = self.expected_agent_id
        if self.expected_session_id:
            params["expectedSessionId"] = self.expected_session_id
        expected_node = getattr(self, "expected_node", None)
        if expected_node:
            params["node"] = expected_node
        if self.expected_agent_id and self.expected_session_id and not expected_node:
            params["preview"] = "1"
        resume_cursor = self._handshake_resume_cursor_locked()
        legacy_after_id = self._handshake_legacy_after_id_locked()
        if resume_cursor:
            params["after"] = resume_cursor
        elif legacy_after_id:
            params["afterId"] = str(legacy_after_id)
        else:
            params["historyTurns"] = str(_INITIAL_HISTORY_TURNS)
        return str(base.copy_with(
            scheme="wss" if base.scheme == "https" else "ws",
            path="/api/agui/ws", query=urlencode(params).encode("ascii"),
        ))

    def _ws_url(self, *, checkpoint: Any = _CHECKPOINT_UNREAD, display: bool = False) -> str:
        """Recording replay URL; only its owner may reset recording projection."""
        base = httpx.URL(self._base_url)
        scheme = "wss" if base.scheme == "https" else "ws"
        params: dict[str, str] = {"session": self.name}
        expected_agent_id = getattr(self, "expected_agent_id", None)
        if expected_agent_id:
            params["agentId"] = expected_agent_id
        expected_session_id = getattr(self, "expected_session_id", None)
        if expected_session_id:
            params["expectedSessionId"] = expected_session_id
        expected_node = getattr(self, "expected_node", None)
        if expected_node:
            params["node"] = expected_node
        recorder = getattr(self, "_recorder", None)
        self._retained_recording_requested = bool(recorder is not None and getattr(self, "_separate_recording", False))
        self._recording_source_ready = False
        if self._retained_recording_requested:
            params["replay"] = "retained"
        elif display and expected_agent_id and expected_session_id and not expected_node:
            params["preview"] = "1"
        if recorder is not None and not self._recording_stalled:
            self._bind_recording_source()
        if recorder is not None and not self._recording_stalled:
            # Preserve unfinished evidence until fresh capability confirms boot.
            turn = getattr(self, "_recording_turn", None)
            witness = getattr(self, "_recording_partial_witness", None)
            if (self._retained_recording_requested and turn is not None
                    and (turn.rows or turn.started or self._pending_record_rows)):
                cursor = _recording_cursor_identity(getattr(self, "_recording_stream_cursor", None))
                if witness is None:
                    witness = self._recording_partial_witness = {
                        "keys": set(turn.evidence), "cursor": cursor,
                    }
                elif cursor is not None and witness["cursor"] is not None and (
                        cursor[0] == witness["cursor"][0] and cursor[1] >= witness["cursor"][1]):
                    # Replay may extend the same unfinished turn before it
                    # drops again. Preserve every newly witnessed frame too;
                    # earlier completed replay turns must not become witnesses.
                    keys = witness["keys"] | turn.evidence
                    if len(keys) > _SEEN_EVENT_LIMIT:
                        self._stall_recording("PACT unfinished recording evidence budget exhausted")
                    else:
                        witness["keys"] = keys
                        witness["cursor"] = cursor
            if witness is not None:
                witness["remaining"] = set(witness["keys"])
            self._recording_replay_pending = True
            self._recording_bound = None
            transition = getattr(self, "_recording_restart", None)
            self._recording_reconnect = False
            if transition is not None:
                if transition["previous_receipt"] is None:
                    raise RuntimeError("recording restart still draining predecessor")
                transition["anchor_required"] = transition["first_observed_cursor"] is not None
            try:
                if transition is not None:
                    checkpoint = None
                elif checkpoint is _CHECKPOINT_UNREAD:
                    checkpoint = recorder.cursor(self.name)
            except Exception:  # noqa: BLE001 — observing remains independent
                self._stall_recording("PACT recording checkpoint could not be verified")
            else:
                if checkpoint is not None:
                    identity = _recording_cursor_identity(checkpoint)
                    if identity is None:
                        self._stall_recording("PACT recording checkpoint has no verified boot identity")
                    elif getattr(self, "_recording_epoch", identity[0]) != identity[0]:
                        self._stall_recording("Nexus recording continuity unavailable: boot_mismatch")
                    else:
                        params["after"] = checkpoint
                        self._recording_epoch = identity[0]
                        self._recording_committed_checkpoint = checkpoint
                        self._recording_receipt_dirty = False
                else:
                    self._recording_committed_checkpoint = None
                    self._recording_receipt_dirty = False
        resume_cursor = self._handshake_resume_cursor_locked()
        legacy_after_id = self._handshake_legacy_after_id_locked()
        if "after" in params:
            pass  # Preserve the server-owned opaque value exactly.
        elif resume_cursor and (recorder is None or self._recording_stalled):
            params["after"] = resume_cursor
        elif legacy_after_id and (recorder is None or self._recording_stalled):
            params["afterId"] = str(legacy_after_id)
        else:
            params["historyTurns"] = str(_INITIAL_HISTORY_TURNS)
        return str(
            base.copy_with(
                scheme=scheme,
                path="/api/agui/ws",
                query=urlencode(params).encode("ascii"),
            )
        )

    # Evidence-only observe provenance (Maintainer m_37224dd4, option B): inside the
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
            # Maintainer m_4f5f9c89: a runId without a valid 64-hex readiness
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
                # clientCommandId + name (Reviewer via Maintainer m_8d4c1813).
                record["clientCommandId"] = event.get("clientCommandId")
                record["name"] = event.get("name")
            if event.get("t") == "command.receipt":
                # Complete caller-bound completion evidence (Maintainer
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

    def _receipt_operation(self, receipt: dict[str, Any] | None) -> str | None:
        if (
            not isinstance(receipt, dict)
            or receipt.get("sessionId") != self.expected_session_id
            or not isinstance(receipt.get("clientId"), str)
            or not receipt["clientId"].strip()
            or not isinstance(receipt.get("commandId"), str)
            or not receipt["commandId"].strip()
            or receipt.get("state") not in {"completed", "failed"}
        ):
            return None
        return {
            "harness.prompt": "input",
            "harness.steer": "steer",
            "harness.interrupt": "interrupt",
        }.get(receipt.get("commandKind"))

    def _require_reply_operation_locked(self, event: dict, destination: dict) -> None:
        family = event["t"].rsplit(".", 1)[0]
        mutation = family == "queue.mutation"
        cid = event.get("clientMutationId" if mutation else "clientMessageId")
        inputs = getattr(self, "_pending_inputs", {})
        mutations = self._pending_mutations
        pending = (mutations if mutation else inputs).get(cid)
        if pending is None:
            pending = (inputs if mutation else mutations).get(cid)
        if pending is not None:
            operation = pending.get("t")
            matches = (
                operation in {"queue.cancel", "queue.edit", "queue.reorder", "queue.redirect"}
                if mutation else operation == family
            )
        else:
            matches = cid in destination or self._receipt_operation(
                getattr(self, "_command_receipts", {}).get(cid)
            ) == family
        if not matches:
            raise RuntimeError(
                "reply operation does not match the retained command operation"
            )

    def _clear_preview(self) -> None:
        progress = getattr(self, "_preview_progress", None)
        self._preview_progress = None
        if progress and progress[1] >= 0:
            self._emit_mutation({"op": "text_preview", "preview": None})

    def _consume_preview(self, event: dict[str, Any]) -> None:
        # Never retain text here. Only the mounted display assembles deltas.
        value = event.get("value")
        if (not isinstance(value, dict) or not self.expected_agent_id
                or not self.expected_session_id or getattr(self, "expected_node", None)
                or value.get("agentId") != self.expected_agent_id
                or value.get("sessionId") != self.expected_session_id
                or not self._has_verified_captured_binding()):
            return
        key = value.get("previewId")
        progress = getattr(self, "_preview_progress", None)
        if event["name"] == "nexus.text_preview_clear":
            reason = value.get("reason")
            if not progress or progress[1] < 0 or (key != progress[0] and not (
                    key is None and reason in ("turn_end", "runtime_stopped"))):
                return
            if reason == "canonical_text":
                # A clear is a handoff hint. Only a painted answer can replace text.
                message = value.get("messageId")
                if isinstance(message, str) and message and len(message) <= 1024:
                    self._emit_mutation({"op": "text_preview", "preview": {
                        "id": key, "messageId": message,
                    }})
            elif reason in ("tool_call", "turn_end", "stream_abort", "runtime_stopped"):
                self._clear_preview()
            return
        if not isinstance(key, str) or not key or len(key) > 512:
            return
        if progress and progress[0] != key:
            self._clear_preview()
            progress = None
        offset, seq, delta = value.get("offset"), value.get("seq"), value.get("delta")
        length, last = progress[1:] if progress else (0, -1)
        if length < 0:
            return
        if (type(offset) is not int or offset != length or type(seq) is not int or seq <= last
                or not isinstance(delta, str) or len(delta) > 65536
                or len(delta) + length > TEXT_PREVIEW_CHARS
                or type(value.get("done")) is not bool
                or any(k in source for source in (event, value)
                       for k in ("cursor", "epoch", "streamEventId"))):
            self._clear_preview()
            self._preview_progress = (key, -1, -1)
            return
        self._preview_progress = (key, length + len(delta), seq)
        self._emit_mutation({"op": "text_preview", "preview": {
            "id": key, "offset": length, "delta": delta,
        }})

    def _consume_message(self, payload: str) -> None:
        if getattr(self, "_stop", None) and self._stop.is_set():
            return
        try:
            event = json.loads(payload)
        except json.JSONDecodeError:
            return
        was = getattr(self, "turn_active", None)
        try:
            self._consume_frame(event)
        finally:
            self._log_turn(event, was)

    def _log_turn(self, event: Any, was: Any) -> None:
        """One line for each time this turn opens or ends and what did it, and for what the queue says just after an
        end. Only states, counts and short ids: no text, name or key."""
        if not isinstance(event, dict):
            return
        now, on = time.monotonic(), getattr(self, "turn_active", None)
        kind = event.get("t") or event.get("type")
        if kind in ("RUN_FINISHED", "RUN_ERROR"):
            self._turn_ended_mono = now
        after = now - getattr(self, "_turn_ended_mono", float("-inf"))
        if on == was and not (kind == "queue.snapshot" and after < 5):
            return
        observed = event.get("observation") if isinstance(event.get("observation"), dict) else {}
        said = {
            "session": str(getattr(self, "expected_session_id", None) or "")[-8:],
            "working": on is True, "changed": on != was, "cause": kind,
            "run": str(event.get("runId") or "")[-12:] or None,
            "state": observed.get("state"), "count": observed.get("revision"),
            "afterEndMs": round(after * 1000) if after < 5 else None,
        }
        logger.info("nexus_turn %s", json.dumps({k: v for k, v in said.items() if v is not None}))

    def _consume_frame(self, event: Any) -> None:
        if _is_preview(event):
            self._consume_preview(event)
            return
        if isinstance(event, dict) and event.get("t") in HOOK_FRAMES:
            return  # Never publish ACP request bodies to provenance or recording.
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
        if (
            isinstance(event, dict)
            and event.get("type") == "CUSTOM"
            and event.get("name") == "nexus.session.resync"
        ):
            self._clear_preview()
            value = event.get("value")
            reason = value.get("reason") if isinstance(value, dict) else None
            if reason not in {
                "malformed_cursor", "boot_mismatch", "empty_ring",
                "stale_cursor", "ahead_cursor",
            }:
                reason = "unverified_resync"
            if not getattr(self, "_separate_recording", False):
                self._stall_recording(f"Nexus recording continuity unavailable: {reason}")
            snapshot_compaction = (
                value.get("compaction") or value.get("activeCompaction")
                if isinstance(value, dict)
                else None
            )
            if (
                isinstance(snapshot_compaction, dict)
                and not self._compaction_has_foreign_binding(event, value)
                and not self._compaction_has_foreign_binding(event, snapshot_compaction)
            ):
                parsed_resync = _parse_compaction_value(
                    snapshot_compaction, event_ts=event.get("timestamp")
                )
                if parsed_resync is not None and parsed_resync[0] == "started":
                    self._apply_compaction_parsed(
                        parsed_resync, event, event_key=None, start_observed=False
                    )
                else:
                    self._clear_live_compaction("resync")
            else:
                self._clear_live_compaction("resync")
            self._retire_stream_id()
            if getattr(self, "_ws_sent_after_id", False):
                raise _ResumeCursorRejectedError(
                    "resume cursor rejected by gateway; reattaching without afterId"
                )
            self._emit_mutation({"op": "cursor_reset"})
            return  # A suggested resync cursor is never a durable checkpoint.
        if (
            isinstance(event, dict)
            and event.get("type") == "CUSTOM"
            and event.get("name") == "nexus.delivery_status"
        ):
            value = event.get("value")
            if isinstance(value, dict):
                record = dict(value)
                if isinstance(record.get("reason"), str):
                    record["reason"] = without_keys(record["reason"])
                with self._lock:
                    raw_seq = record.get("deliveredSeq")
                    prev_seq = getattr(self, "_delivery_event_seq", 0)
                    if (
                        isinstance(raw_seq, int)
                        and not isinstance(raw_seq, bool)
                        and raw_seq > prev_seq
                    ):
                        next_seq = raw_seq
                    else:
                        next_seq = prev_seq + 1
                        if raw_seq is not None and raw_seq != next_seq:
                            record["upstreamDeliveredSeq"] = raw_seq
                    self._delivery_event_seq = next_seq
                    # Always stamp the exact buffered sequence and reader generation so
                    # emitted cursors never disagree with delivery_events_snapshot(after_seq=...).
                    record["deliveredSeq"] = next_seq
                    current_epoch = getattr(self, "_delivery_epoch", None)
                    if isinstance(current_epoch, str) and current_epoch:
                        record["deliveryEpoch"] = current_epoch
                    buf = getattr(self, "_delivery_events", None)
                    if buf is not None:
                        buf.append((next_seq, record))
                self._emit_mutation({"op": "delivery_status", "delivery": record})
            return
        if (
            isinstance(event, dict)
            and event.get("type") == "CUSTOM"
            and event.get("name") in ("nexus.compaction", "nexus.activity")
        ):
            value = event.get("value")
            if self._compaction_has_foreign_binding(event, value):
                return
            if event.get("name") == "nexus.activity" and not (
                isinstance(value, dict) and value.get("status") == "compaction"
            ):
                active_val = _parse_nexus_activity_value(value)
                cursor_val = event.get("cursor")
                cursor_ok = True
                if "cursor" in event:
                    cursor_id = _recording_cursor_identity(cursor_val)
                    if cursor_id is None:
                        cursor_ok = False
                    elif "epoch" in event and event.get("epoch") != cursor_id[0]:
                        cursor_ok = False
                elif "epoch" in event:
                    ep = event.get("epoch")
                    if not isinstance(ep, str) or not ep.strip():
                        cursor_ok = False
                if active_val is None or not cursor_ok:
                    return
                with self._lock:
                    if not self._has_verified_captured_binding():
                        return
                    native_owned = self._has_accepted_native_observation_locked()
                    if not native_owned:
                        self._mark_socket_activity_witnessed_locked()
                        self.turn_active = active_val
                if not native_owned:
                    self._emit_mutation(
                        {"op": "turn_active", "turnActive": active_val}
                    )
                return
            stream_id = event.get("streamEventId")
            raw_cursor = event.get("cursor")
            valid_cursor = (
                raw_cursor if _recording_cursor_identity(raw_cursor) is not None else None
            )
            event_key = _event_dedupe_key(event)
            if event_key is not None:
                with self._lock:
                    if event_key in self._seen_event_keys:
                        self._initial_stream_id_unconfirmed = False
                        return
                    _bounded_add(
                        self._seen_event_keys, event_key, _SEEN_EVENT_LIMIT
                    )
                    if stream_id is not None:
                        self._note_incoming_stream_id_locked(stream_id)
                    if valid_cursor is not None:
                        self._note_incoming_cursor_locked(valid_cursor)
            elif stream_id is not None or valid_cursor is not None:
                with self._lock:
                    if stream_id is not None:
                        self._note_incoming_stream_id_locked(stream_id)
                    if valid_cursor is not None:
                        self._note_incoming_cursor_locked(valid_cursor)
            parsed = _parse_compaction_value(value, event_ts=event.get("timestamp"))
            if parsed is not None:
                self._apply_compaction_parsed(parsed, event, event_key=event_key)
            with self._lock:
                if not self._has_open_items_locked():
                    committed = (
                        valid_cursor
                        if valid_cursor is not None
                        else getattr(self, "_pending_item_cursor", None)
                    )
                    committed_id = _recording_cursor_identity(committed)
                    if self._is_unprojectable_fenced_locked():
                        self._record_unprojectable_deferred_frontier_locked(
                            committed_id, committed
                        )
                    else:
                        if committed is not None:
                            recovered = self._max_frontier_cursor_locked(
                                committed_id, committed
                            )
                            self._commit_resume_cursor_locked(
                                recovered,
                                clear_pending=(recovered != committed),
                            )
                        self._pending_item_cursor = None
                self._initial_stream_id_unconfirmed = False
            return
        if isinstance(event, dict) and not getattr(self, "_separate_recording", False):
            self._capture_recording_cursor(event)
        if isinstance(event, dict) and isinstance(event.get("t"), str):
            frame_t = event["t"]
            if frame_t == "session.bound":
                # Read-only observers may have only a name or partial binding.
                # Check captured constraints without adopting mutation authority.
                agent_id = event.get("agentId")
                session_id = event.get("sessionId")
                expected_node = getattr(self, "expected_node", None)
                frame_node_raw = event.get("node")
                frame_node = (
                    frame_node_raw.strip().lower()
                    if isinstance(frame_node_raw, str) and frame_node_raw.strip()
                    else None
                )
                node_mismatch = (
                    (frame_node is not None or event.get("remote") is True)
                    if expected_node is None
                    else (frame_node != expected_node)
                )
                if (
                    not isinstance(agent_id, str)
                    or not agent_id.strip()
                    or not isinstance(session_id, str)
                    or not session_id.strip()
                    or node_mismatch
                    or (
                        self.expected_agent_id is not None
                        and agent_id != self.expected_agent_id
                    )
                    or (
                        self.expected_session_id is not None
                        and session_id != self.expected_session_id
                    )
                ):
                    raise RuntimeError(
                        "session.bound does not match the captured session binding"
                    )
                with self._lock:
                    self._live_source_bound = (
                        _occurrence_source_tuple(
                            self._base_url, agent_id, session_id, expected_node
                        )
                        if self.expected_agent_id and self.expected_session_id else None
                    )
                ready = getattr(self, "_ws_binding_ready", None)
                if isinstance(ready, asyncio.Event) and self._has_verified_captured_binding():
                    ready.set()
                self.observed_agent_id = agent_id
                self.observed_session_id = session_id
                bound_compaction = event.get("compaction") or event.get("activeCompaction")
                if isinstance(bound_compaction, dict):
                    if self._compaction_has_foreign_binding(
                        event,
                        bound_compaction,
                        bound_agent_id=agent_id,
                        bound_session_id=session_id,
                    ):
                        self._clear_live_compaction("reset")
                        return
                    parsed_bound = _parse_compaction_value(
                        bound_compaction, event_ts=event.get("timestamp")
                    )
                    if parsed_bound is not None and parsed_bound[0] == "started":
                        self._apply_compaction_parsed(
                            parsed_bound, event, event_key=None, start_observed=False
                        )
                    else:
                        self._clear_live_compaction("reset")
                elif getattr(self, "_active_compaction", None) is not None:
                    self._clear_live_compaction("reset")
                return
            if frame_t == "session.transcript.updated":
                agent_id = event.get("agentId")
                session_id = event.get("sessionId")
                latest_seq = event.get("latestSeq")
                if (
                    not isinstance(agent_id, str)
                    or not agent_id.strip()
                    or not isinstance(session_id, str)
                    or not session_id.strip()
                    or not isinstance(latest_seq, int)
                    or isinstance(latest_seq, bool)
                    or latest_seq <= 0
                ):
                    return
                expected_agent = getattr(self, "expected_agent_id", None) or getattr(
                    self, "observed_agent_id", None
                )
                expected_session = getattr(self, "expected_session_id", None) or getattr(
                    self, "observed_session_id", None
                )
                if expected_agent is not None and agent_id != expected_agent:
                    return
                if expected_session is not None and session_id != expected_session:
                    return
                last_seq = getattr(self, "_last_pushed_transcript_seq", 0)
                if latest_seq <= last_seq:
                    return
                self._last_pushed_transcript_seq = latest_seq
                self._emit_mutation(
                    {
                        "op": "transcript_updated",
                        "latestSeq": latest_seq,
                        **(
                            {"ts": event["ts"]}
                            if isinstance(event.get("ts"), str)
                            else {}
                        ),
                    }
                )
                return
            if frame_t == "session.model":
                agent_id = event.get("agentId")
                session_id = event.get("sessionId")
                if (
                    not isinstance(agent_id, str)
                    or not agent_id.strip()
                    or not isinstance(session_id, str)
                    or not session_id.strip()
                ):
                    return
                expected_agent = getattr(self, "expected_agent_id", None) or getattr(
                    self, "observed_agent_id", None
                )
                expected_session = getattr(self, "expected_session_id", None) or getattr(
                    self, "observed_session_id", None
                )
                if expected_agent is not None and agent_id != expected_agent:
                    return
                if expected_session is not None and session_id != expected_session:
                    return
                self._emit_mutation(
                    {
                        "op": "session_model",
                        "runtimeId": event.get("runtimeId")
                        if isinstance(event.get("runtimeId"), str)
                        else None,
                        "catalog": dict(event),
                    }
                )
                return
            if frame_t == "agent.lifecycle":
                agent_id = event.get("agentId")
                phase = event.get("phase")
                if (
                    not isinstance(agent_id, str)
                    or not agent_id.strip()
                    or not isinstance(phase, str)
                    or not phase.strip()
                ):
                    return
                expected_agent = getattr(self, "expected_agent_id", None) or getattr(
                    self, "observed_agent_id", None
                )
                expected_session = getattr(self, "expected_session_id", None) or getattr(
                    self, "observed_session_id", None
                )
                if expected_agent is not None and agent_id != expected_agent:
                    return
                frame_session = event.get("sessionId")
                if (
                    isinstance(frame_session, str)
                    and frame_session.strip()
                    and expected_session is not None
                    and frame_session != expected_session
                ):
                    return
                self._emit_mutation(
                    {
                        "op": "agent_lifecycle",
                        "frame": dict(event),
                    }
                )
                return
            if frame_t == "auth.refresh.ack":
                inflight = getattr(self, "_inflight_auth_refresh_bearer", None)
                if isinstance(inflight, str) and inflight:
                    self._last_connect_bearer = inflight
                self._inflight_auth_refresh_bearer = None
                return
            if frame_t == "auth.refresh.err":
                self._inflight_auth_refresh_bearer = None
                return
            if frame_t in (
                "input.ack", "input.err", "steer.ack", "steer.err",
                "interrupt.ack", "interrupt.err", "queue.mutation.ack",
                "queue.mutation.err", "command.done", "command.err",
            ):
                if frame_t.endswith(".ack") or "sessionId" in event:
                    expected = self._command_identity()["expectedSessionId"]
                    if event.get("sessionId") != expected:
                        raise RuntimeError("acknowledgement does not match the captured runtime session")
            if frame_t == "queue.err":
                # Gateway wire contract (Maintainer, thread:lens-live-blockers):
                #   {t: "queue.err", error, phase:
                #    "subscribe"|"hydrate"|"refresh"|"events", fatal: bool}
                # fatal=true (initial subscribe / retained-gap hydrate) is
                # socket-fatal even after a prior snapshot: the gateway
                # stops serving this socket's queue lane, so no snapshot
                # will ever restore authority here. Raising fails the
                # receiver task, _run_ws_once tears the socket down, live
                # flips False, and backoff/reconnect takes over (Reviewer's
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
                    exc_cls = (
                        _FatalAuthError
                        if _is_fatal_auth_error_text(error_text)
                        else RuntimeError
                    )
                    if phase == "subscribe" or not self._queue_hydrated:
                        raise exc_cls(
                            f"observe subscribe rejected for {self.name}: "
                            f"{error_text}"
                        )
                    raise exc_cls(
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
                expected_session_id = getattr(
                    self, "expected_session_id", None
                )
                raw_session_id = (
                    event.get("sessionId")
                    if isinstance(event.get("sessionId"), str)
                    and event.get("sessionId")
                    else None
                )
                if (
                    expected_session_id
                    and raw_session_id != expected_session_id
                ):
                    raise RuntimeError(
                        f"runtime session changed for {self.name}: expected "
                        f"{expected_session_id}, received "
                        f"{raw_session_id or 'none'}"
                    )
                if not _validate_raw_queue_membership(event):
                    return
                snapshot = _normalize_queue_snapshot(event, self.name)
                self.reconcile_queue_snapshot(event)
                self.observed_session_id = snapshot["sessionId"]
                # Any session-matching snapshot proves the subscribe
                # hydrated on this socket; later queue.err frames are
                # recoverable. Restore queue authority if it was degraded.
                self._queue_hydrated = True
                # the correction: in typed mode a snapshot hydrates queue
                # contents but must NOT clear queue-authority degradation —
                # only explicit queue.restored does. Snapshot-restore is
                # reserved for legacy/untyped peers that never advertised
                # typed queue.err phase/fatal.
                if not self._queue_authority_ok and not self._queue_err_typed:
                    self._queue_authority_ok = True
                    self._emit_mutation(
                        {"op": "queue_authority", "available": True}
                    )
                has_valid_session = (
                    isinstance(snapshot.get("sessionId"), str)
                    and bool(snapshot["sessionId"])
                )
                seq_present = _is_valid_nonneg_wire_int(event.get("seq"))
                clear_replayed_start = False
                turn_over = False
                emit_full_snapshot = False
                emit_observation_only = False
                emit_native_queue_revoked = False
                accepted_native_queue: dict[str, Any] | None = None
                native_queue_revoked = False
                with self._lock:
                    incoming = snapshot.get("observation")
                    previous = self._queue_snapshot.get("observation")
                    accepted = _current_observation(previous, incoming)
                    incoming_nq = snapshot.get("nativeQueue")
                    raw_previous_nq = self._queue_snapshot.get("nativeQueue")
                    previous_nq = raw_previous_nq
                    effective_obs_owner = (accepted or previous or {}).get("owner")
                    if (
                        effective_obs_owner
                        and isinstance(previous_nq, dict)
                        and previous_nq.get("owner")
                        and previous_nq.get("owner") != effective_obs_owner
                    ):
                        previous_nq = None
                    if (
                        effective_obs_owner
                        and isinstance(incoming_nq, dict)
                        and incoming_nq.get("owner")
                        and incoming_nq.get("owner") != effective_obs_owner
                    ):
                        incoming_nq = None
                    malformed_obs = (
                        "observation" in event
                        and event["observation"] is not None
                        and incoming is None
                    )
                    accepted_binding_lost = (
                        accepted is not None
                        and accepted.get("state") in ("unavailable", "unknown")
                    )
                    reconnect_binding_lost = (
                        not getattr(self, "_queue_snapshot_fresh_on_socket", False)
                        and has_valid_session
                        and not malformed_obs
                        and isinstance(incoming, dict)
                        and incoming.get("state") in ("unavailable", "unknown")
                    )
                    binding_lost_without_nq = incoming_nq is None and (
                        accepted_binding_lost or reconnect_binding_lost
                    )
                    owner_changed_without_nq = (
                        incoming_nq is None
                        and isinstance(raw_previous_nq, dict)
                        and previous_nq is None
                    )
                    if binding_lost_without_nq:
                        previous_nq = None
                    accepted_native_queue = _current_native_queue(previous_nq, incoming_nq)
                    preserved_nq = (
                        previous_nq
                        if isinstance(previous_nq, dict)
                        and previous_nq.get("sessionId") == snapshot.get("sessionId")
                        else None
                    )
                    next_nq = (
                        accepted_native_queue
                        if accepted_native_queue is not None
                        else preserved_nq
                    )
                    native_queue_revoked = (
                        (binding_lost_without_nq or owner_changed_without_nq)
                        and isinstance(raw_previous_nq, dict)
                        and next_nq is None
                    )
                    seq_ok = snapshot["seq"] >= _non_negative_int(
                        self._queue_snapshot.get("seq")
                    )
                    obs_ok = (
                        (accepted is not None)
                        if previous is not None
                        else (not malformed_obs)
                    )
                    membership_accepted = (
                        has_valid_session
                        and seq_present
                        and not malformed_obs
                        and seq_ok
                        and obs_ok
                    )
                    if not seq_ok:
                        if accepted is None or not has_valid_session or malformed_obs:
                            if native_queue_revoked:
                                self._queue_snapshot.pop("nativeQueue", None)
                                self._native_queue_send_now_seq = None
                                emit_native_queue_revoked = True
                            else:
                                return
                        else:
                            self._queue_snapshot = {
                                **self._queue_snapshot,
                                "observation": accepted,
                                **({"nativeQueue": next_nq} if next_nq is not None else {}),
                            }
                            if next_nq is None:
                                self._queue_snapshot.pop("nativeQueue", None)
                                if native_queue_revoked:
                                    self._native_queue_send_now_seq = None
                            else:
                                self._note_native_queue_state_locked(next_nq)
                            accepted_native_queue = next_nq
                            emit_observation_only = True
                    elif membership_accepted:
                        self._queue_snapshot = {
                            **snapshot,
                            **({"observation": accepted or previous}
                               if accepted or previous else {}),
                            **({"nativeQueue": next_nq} if next_nq is not None else {}),
                        }
                        if next_nq is None:
                            self._queue_snapshot.pop("nativeQueue", None)
                            if native_queue_revoked:
                                self._native_queue_send_now_seq = None
                        else:
                            self._note_native_queue_state_locked(next_nq)
                        accepted_native_queue = next_nq
                        emit_full_snapshot = True
                    elif accepted is not None and has_valid_session and not malformed_obs:
                        self._queue_snapshot = {
                            **self._queue_snapshot,
                            "observation": accepted,
                            **({"nativeQueue": next_nq} if next_nq is not None else {}),
                        }
                        if next_nq is None:
                            self._queue_snapshot.pop("nativeQueue", None)
                            if native_queue_revoked:
                                self._native_queue_send_now_seq = None
                        else:
                            self._note_native_queue_state_locked(next_nq)
                        accepted_native_queue = next_nq
                        emit_observation_only = True
                    elif native_queue_revoked:
                        self._queue_snapshot.pop("nativeQueue", None)
                        self._native_queue_send_now_seq = None
                        emit_native_queue_revoked = True
                    if membership_accepted:
                        if getattr(self, "live", False) and self._has_verified_captured_binding():
                            self._queue_snapshot_fresh_on_socket = True
                    if (
                        has_valid_session
                        and seq_present
                        and not malformed_obs
                        and accepted is not None
                        and accepted.get("owner")
                    ):
                        if accepted["state"] == "verifiedIdle":
                            self.turn_active = False
                            if not getattr(self, "live", False) or self._has_verified_captured_binding():
                                self._accepted_native_observation_owner = str(accepted["owner"])
                            self._mark_socket_activity_witnessed_locked()
                        elif accepted["state"] == "nativeOpen":
                            if (previous or {}).get("state") != "nativeOpen" or any(
                                    (previous or {}).get(key) != accepted.get(key) for key in ("owner", "revision")):
                                # This may be another turn: no run from before may end it.
                                self._turn_run = None
                            if not self._failure_stands_locked():
                                if not self.turn_active:
                                    self.last_turn_error = None
                                self.turn_active = True
                            if not getattr(self, "live", False) or self._has_verified_captured_binding():
                                self._accepted_native_observation_owner = str(accepted["owner"])
                            self._mark_socket_activity_witnessed_locked()
                        elif accepted["state"] in ("unknown", "unavailable"):
                            # A reconnect can retain a bare bracket from the old
                            # socket. Drop that hint before publishing the new
                            # owner, without ending a witnessed native turn.
                            if (
                                membership_accepted and self.turn_active
                                and event.get("turnActive") is False
                                and getattr(self, "_local_observe_start_ms", None) is not None
                                and self.live and self._has_verified_captured_binding()
                                and not self._activity_witnessed_on_socket
                                and not self._accepted_native_observation_owner
                            ):
                                self.turn_active = False
                                clear_replayed_start = True
                            if not getattr(self, "live", False) or self._has_verified_captured_binding():
                                self._accepted_native_observation_owner = str(accepted["owner"])
                            self._activity_witnessed_on_socket = False
                            turn_over = self._turn_over_locked()
                    elif (
                        membership_accepted
                        and not (accepted is not None and accepted.get("owner"))
                        and not getattr(self, "_accepted_native_observation_owner", None)
                        and type(event.get("turnActive")) is bool
                        and getattr(self, "live", False)
                        and self._has_verified_captured_binding()
                    ):
                        self._accepted_native_observation_owner = None
                        self.turn_active = event["turnActive"]
                        self._mark_socket_activity_witnessed_locked()
                if clear_replayed_start:
                    self._emit_mutation({
                        "op": "turn_active", "turnActive": False,
                        "turnEndObserved": False, "liveTurnObserved": False,
                    })
                if emit_full_snapshot:
                    self._emit_mutation(
                        {
                            "op": "queue_snapshot",
                            "commands": snapshot["commands"],
                            "queueRevision": snapshot["revision"],
                            "queueSequence": snapshot["seq"],
                            "redirectMode": snapshot["steerCapability"],
                            "runtimeSessionId": snapshot["sessionId"],
                            **({"observation": accepted} if accepted is not None else {}),
                            **({"nativeQueue": accepted_native_queue} if accepted_native_queue is not None else {}),
                            **({"nativeQueueRevoked": True} if native_queue_revoked else {}),
                        }
                    )
                elif emit_observation_only and accepted is not None:
                    self._emit_mutation(
                        {
                            "op": "queue_snapshot",
                            "runtimeSessionId": snapshot["sessionId"],
                            "observation": accepted,
                            **({"nativeQueue": accepted_native_queue} if accepted_native_queue is not None else {}),
                            **({"nativeQueueRevoked": True} if native_queue_revoked else {}),
                        }
                    )
                elif emit_native_queue_revoked:
                    self._emit_mutation(
                        {
                            "op": "native_queue_revoked",
                            "runtimeSessionId": snapshot["sessionId"],
                        }
                    )
                if turn_over:
                    self._emit_mutation({"op": "turn_active", "turnActive": False, "turnOver": True})
                self._emit_stop_verified_idle_diag(snapshot, accepted)
                return
            if frame_t == "queue.state":
                expected_session_id = getattr(self, "expected_session_id", None)
                raw_session_id = (
                    event.get("sessionId")
                    if isinstance(event.get("sessionId"), str) and event.get("sessionId")
                    else None
                )
                if not raw_session_id or (expected_session_id and raw_session_id != expected_session_id):
                    return
                try:
                    parsed_nq = NativeQueueState.model_validate(event).model_dump(by_alias=True)
                except (ValueError, TypeError):
                    return
                emit_nq: dict[str, Any] | None = None
                with self._lock:
                    known_owner = getattr(self, "_accepted_native_observation_owner", None)
                    incoming_owner = parsed_nq.get("owner")
                    if known_owner and incoming_owner and incoming_owner != known_owner:
                        return
                    accepted_nq = _current_native_queue(
                        self._queue_snapshot.get("nativeQueue"), parsed_nq
                    )
                    if accepted_nq is not None:
                        self._queue_snapshot = {
                            **self._queue_snapshot,
                            "nativeQueue": accepted_nq,
                        }
                        self._note_native_queue_state_locked(accepted_nq)
                        emit_nq = accepted_nq
                if emit_nq is not None:
                    self._emit_mutation(
                        {
                            "op": "native_queue_state",
                            "runtimeSessionId": emit_nq["sessionId"],
                            "nativeQueue": emit_nq,
                        }
                    )
                return
            if frame_t == "queue.send_now":
                expected_session_id = getattr(self, "expected_session_id", None)
                raw_session_id = (
                    event.get("sessionId")
                    if isinstance(event.get("sessionId"), str) and event.get("sessionId")
                    else None
                )
                if not raw_session_id or (expected_session_id and raw_session_id != expected_session_id):
                    return
                raw_event = event.get("event")
                if not isinstance(raw_event, dict):
                    return
                try:
                    parsed_ev = NativeQueueSendNowEvent.model_validate(raw_event).model_dump(by_alias=True)
                except (ValueError, TypeError):
                    return
                raw_owner = event.get("owner")
                owner = raw_owner.strip() if isinstance(raw_owner, str) and raw_owner.strip() else None
                event_seq = _non_negative_int(parsed_ev.get("seq"))
                if event_seq <= 0:
                    return
                with self._lock:
                    known_owner = getattr(self, "_accepted_native_observation_owner", None)
                    if known_owner and owner and owner != known_owner:
                        return
                    prev_nq = self._queue_snapshot.get("nativeQueue")
                    same_binding = (
                        isinstance(prev_nq, dict)
                        and prev_nq.get("sessionId") == raw_session_id
                        and (
                            not prev_nq.get("owner")
                            or not owner
                            or prev_nq.get("owner") == owner
                        )
                    )
                    effective_owner = owner or (
                        prev_nq.get("owner")
                        if same_binding and isinstance(prev_nq, dict)
                        and isinstance(prev_nq.get("owner"), str)
                        and prev_nq.get("owner")
                        else None
                    )
                    if self._native_queue_send_now_handled_locked(
                        raw_session_id, effective_owner, event_seq
                    ):
                        return
                    if (
                        same_binding
                        and isinstance(prev_nq, dict)
                        and _non_negative_int(prev_nq.get("trayCount")) == 0
                        and prev_nq.get("sending") is not True
                        and _non_negative_int((prev_nq.get("lastSendNow") or {}).get("seq")) >= event_seq
                    ):
                        self._record_native_queue_send_now_locked(
                            raw_session_id, effective_owner, event_seq
                        )
                        return
                    self._record_native_queue_send_now_locked(
                        raw_session_id, effective_owner, event_seq
                    )
                    if same_binding and isinstance(prev_nq, dict):
                        updated_nq = {
                            **prev_nq,
                            "sending": True,
                            "sendNowAvailable": False,
                            "lastSendNow": parsed_ev,
                        }
                    else:
                        updated_nq = {
                            "sessionId": raw_session_id,
                            **({"owner": effective_owner} if effective_owner else {}),
                            "revision": 0,
                            "trayObservable": True,
                            "trayCount": _non_negative_int(parsed_ev.get("trayCount")),
                            "trayMessageCount": _non_negative_int(parsed_ev.get("messageCount")),
                            "trayCapacity": 16,
                            "autoSendNowThreshold": 10,
                            "sendNowAvailable": False,
                            "sending": True,
                            "tray": [],
                            "overflowCount": 0,
                            "overflow": [],
                            "lastSendNow": parsed_ev,
                        }
                    self._queue_snapshot = {
                        **self._queue_snapshot,
                        "nativeQueue": updated_nq,
                    }
                self._emit_mutation(
                    {
                        "op": "native_queue_send_now",
                        "runtimeSessionId": raw_session_id,
                        **({"owner": effective_owner} if effective_owner else {}),
                        "sendNowEvent": parsed_ev,
                    }
                )
                return
            if frame_t == "command.transition":
                try:
                    transition = QueueCommand.model_validate(event)
                except (ValueError, TypeError):
                    return
                with self._lock:
                    cid = event.get("clientMessageId")
                    pending = getattr(self, "_pending_inputs", {}).get(cid)
                    if (
                        pending and transition.seq > 0 and transition.revision > 0
                        and pending.get("t") in {"input", "steer"}
                        and event.get("commandKind") in {"harness.prompt", "harness.steer"}
                        and event.get("sessionId") == getattr(self, "expected_session_id", None)
                    ):
                        self._associate_command_locked(
                            cid, event.get("commandId"),
                            owned=event.get("correlationOwned") is True,
                        )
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
                        self._require_reply_operation_locked(event, self._queue_mutation_results)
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
                    result_cb = None
                    with self._lock:
                        if not self._record_command_result_locked(cid, event):
                            return
                        result_cb = self._pop_command_result_callback_locked(cid)
                    self._notify_command_result(result_cb, cid, event)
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
                        self._require_reply_operation_locked(event, self._interrupt_results)
                        if len(self._interrupt_results) >= 128:
                            oldest = next(iter(self._interrupt_results), None)
                            if oldest is not None:
                                self._interrupt_results.pop(oldest, None)
                        self._interrupt_results[cid] = event
                        getattr(self, "_pending_inputs", {}).pop(cid, None)
                        getattr(self, "_queued_input_ids", set()).discard(cid)
                    self._notify_interrupt_waiters(cid)
                    self._emit_stop_ack_diag(event, cid)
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
                # echo of the inbound clientMessageId (Reviewer m_f4fe3621).
                receipt = event
                try:
                    TerminalCommandReceipt.model_validate(receipt)
                except (ValueError, TypeError):
                    return
                client_id = receipt["clientId"]
                settled_steer = False
                with self._lock:
                    pending = getattr(self, "_pending_inputs", {}).get(client_id)
                    if pending is None:
                        pending = self._pending_mutations.get(client_id)
                    original_operation = pending.get("t") if pending else next(
                        (
                            operation for operation, results in (
                                ("input", self._input_results),
                                ("steer", self._steer_results),
                                ("interrupt", self._interrupt_results),
                            ) if client_id in results
                        ),
                        None,
                    )
                    if (
                        original_operation is not None
                        and self._receipt_operation(receipt) != original_operation
                        and not (
                            original_operation == "input"
                            and self._receipt_operation(receipt) == "steer"
                            and self._known_command_ids.get(client_id) == receipt["commandId"]
                        )
                    ):
                        raise RuntimeError(
                            "receipt operation does not match the pending operation"
                        )
                    if (
                        receipt.get("commandKind") in {"harness.prompt", "harness.steer"}
                        and not self._associate_command_locked(client_id, receipt["commandId"], owned=False)
                    ):
                        return
                    previous = self._command_receipts.get(client_id)
                    if previous is not None:
                        if previous != receipt:
                            raise RuntimeError("conflicting terminal receipt")
                        return
                    if len(self._command_receipts) >= 128:
                        oldest = next(iter(self._command_receipts), None)
                        if oldest is not None:
                            self._command_receipts.pop(oldest, None)
                    self._command_receipts[client_id] = receipt
                    if (
                        receipt["state"] == "failed"
                        or receipt.get("commandKind") != "harness.steer"
                        or is_completed_steer_receipt(receipt, client_id)
                    ):
                        self._retire_input_locked(client_id)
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
                self._notify_interrupt_waiters(client_id)
                self._emit_stop_receipt_diag(receipt, client_id)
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
                    settled_inactive_turn = False
                    with self._lock:
                        self._require_reply_operation_locked(event, self._steer_results)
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
                        # This refusal settles its steer, not a newer native
                        # turn. Only ownerless peers need the legacy correction.
                        if (
                            is_active_turn_required_rejection(event)
                            and not (self._queue_snapshot.get("observation") or {}).get("owner")
                        ):
                            self.turn_active = False
                            self._queue_snapshot = {
                                **self._queue_snapshot,
                                "turnActive": False,
                            }
                            settled_inactive_turn = True
                        if frame_t == "steer.ack" or not defer_timeout:
                            pending_inputs.pop(cid, None)
                            getattr(self, "_queued_input_ids", set()).discard(cid)
                        elif receipt_completed and cid in pending_inputs:
                            pending_inputs.pop(cid, None)
                            getattr(self, "_queued_input_ids", set()).discard(cid)
                            settle_deferred_timeout = True
                    if settled_inactive_turn:
                        self._emit_mutation(
                            {
                                "op": "turn_active",
                                "turnActive": False,
                                "turnEndObserved": False,
                            }
                        )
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
                    self._require_reply_operation_locked(event, getattr(self, "_input_results", {}))
                    previous = getattr(self, "_input_results", {}).get(event.get("clientMessageId"), {})
                    if (
                        event.get("clientMessageId") in getattr(self, "_command_receipts", {})
                        or previous.get("queueTerminal") or previous.get("t") == "input.ack"
                    ):
                        return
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
                self._emit_mutation(
                    {
                        "op": "input_uncertain",
                        "disposition": "ack_pending_uncertain",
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
                        self._require_reply_operation_locked(event, getattr(self, "_input_results", {}))
                        try:
                            QueueReceipt.model_validate(event)
                            if any(type(event.get(key)) is not int or event[key] < 0 for key in ("seq", "revision")):
                                raise ValueError("invalid ACK sequence")
                        except (ValueError, TypeError) as error:
                            raise RuntimeError("invalid queue acknowledgement") from error
                        self._associate_command_locked(cid, event.get("commandId"), owned=True)
                        if cid in getattr(self, "_command_receipts", {}) or getattr(self, "_input_results", {}).get(cid, {}).get("queueTerminal"):
                            return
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
                        "correlationOwned": True,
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
                            **(
                                {"terminalReceiptOnly": True}
                                if command.get("state") == "completed"
                                else {}
                            ),
                            "queueRevision": int(event.get("seq") or 0),
                            "queueSequence": int(event.get("seq") or 0),
                        }
                    )
                return
            if frame_t == "pong":
                if not getattr(self, "_separate_recording", False):
                    self._drain_record_turns()
                return
            if frame_t == "command.ack":
                cid = event.get("clientCommandId")
                if isinstance(cid, str) and cid:
                    result_cb = None
                    with self._lock:
                        if cid not in self._pending_command_ids:
                            return
                        err_text = event.get("error")
                        explicit_refusal = event.get("ok") is False or (
                            "ok" not in event
                            and isinstance(err_text, str)
                            and bool(err_text.strip())
                        )
                        if explicit_refusal:
                            if self._record_command_result_locked(cid, event):
                                result_cb = self._pop_command_result_callback_locked(cid)
                        else:
                            acks = getattr(self, "_command_acks", None)
                            if acks is None:
                                acks = {}
                                self._command_acks = acks
                            if len(acks) >= 128:
                                oldest = next(iter(acks), None)
                                if oldest is not None:
                                    acks.pop(oldest, None)
                            acks[cid] = event
                    self._notify_command_result(result_cb, cid, event)
                return
        if isinstance(event, dict) and not getattr(self, "_separate_recording", False):
            self._consume_recording_event(event)
        event_key: str | None = None
        valid_cursor: str | None = None
        valid_cursor_identity: tuple[str, int] | None = None
        cursor_snapshot: tuple[Any, ...] | None = None
        if isinstance(event, dict):
            stream_id = event.get("streamEventId")
            raw_cursor = event.get("cursor")
            valid_cursor_identity = _recording_cursor_identity(raw_cursor)
            valid_cursor = raw_cursor if valid_cursor_identity is not None else None
            event_key = _event_dedupe_key(event)
            if event_key is None and event.get("type") in {"RUN_STARTED", "RUN_FINISHED", "RUN_ERROR"}:
                identity = _recording_cursor_identity(event.get("cursor"))
                if identity is not None and event.get("epoch") == identity[0]:
                    # Canonical brackets lack legacy stream IDs but are still
                    # replayable facts, not instructions to reapply live state.
                    event_key = _event_dedupe_key({**event, "streamEventId": event["cursor"]})
            if event_key is not None:
                owed_settled_snapshots: list[dict[str, Any]] = []
                owed_emit_idle = False
                handled_duplicate = False
                with self._lock:
                    if event_key in self._seen_event_keys:
                        handled_duplicate = True
                        self._initial_stream_id_unconfirmed = False
                        closure_keys = getattr(self, "_fenced_terminal_closure_keys", None)
                        if closure_keys is not None and event_key in closure_keys:
                            term_id = closure_keys.get(event_key)
                            if term_id is None:
                                term_id = valid_cursor_identity
                            latest_run_started = getattr(self, "_latest_run_started_cursor", None)
                            newer_run_started = (
                                term_id is not None
                                and latest_run_started is not None
                                and latest_run_started[0] == term_id[0]
                                and latest_run_started[1] > term_id[1]
                            )
                            owed_settled_rows = self._settle_terminal_rows_locked(
                                failed=(event.get("type") == "RUN_ERROR"),
                                event=event,
                                before_cursor=term_id,
                                mark_turn_end=(
                                    event.get("type") == "RUN_FINISHED"
                                    and not newer_run_started
                                ),
                            )
                            owed_settled_snapshots = [
                                self._snapshot_with_settlement_locked(settled_row)
                                for settled_row in owed_settled_rows
                            ]
                            if not self._is_unprojectable_fenced_locked():
                                closure_keys.pop(event_key, None)
                            native_owned = self._has_accepted_native_observation_locked()
                            if (
                                not native_owned
                                and not self._has_open_items_locked()
                                and not newer_run_started
                            ):
                                self.turn_active = False
                                owed_emit_idle = True
                            if (
                                not self._is_unprojectable_fenced_locked()
                                and not self._has_open_items_locked()
                            ):
                                if valid_cursor is not None:
                                    recovered = self._max_frontier_cursor_locked(
                                        valid_cursor_identity, valid_cursor
                                    )
                                    self._commit_resume_cursor_locked(
                                        recovered, clear_pending=True
                                    )
                                elif not getattr(self, "_saw_opaque_cursor", False):
                                    legacy_id = getattr(self, "_last_stream_id", None)
                                    if legacy_id is not None:
                                        self._committed_legacy_stream_id = legacy_id
                        elif (
                            not self._is_unprojectable_fenced_locked()
                            and not self._has_open_items_locked()
                            and valid_cursor_identity is not None
                        ):
                            frontier = getattr(
                                self, "_unprojectable_deferred_frontier", None
                            )
                            if (
                                frontier is not None
                                and frontier[0] == valid_cursor_identity[0]
                                and valid_cursor_identity[1] <= frontier[1]
                            ):
                                current_id = _recording_cursor_identity(
                                    getattr(self, "_committed_resume_cursor", None)
                                )
                                if (
                                    current_id is None
                                    or current_id[0] != frontier[0]
                                    or frontier[1] > current_id[1]
                                ):
                                    self._commit_resume_cursor_locked(
                                        frontier[2], clear_pending=True
                                    )
                                else:
                                    self._unprojectable_deferred_frontier = None
                    if not handled_duplicate:
                        cursor_snapshot = (
                            getattr(self, "_last_cursor", None),
                            getattr(self, "_pending_item_cursor", None),
                            getattr(self, "_completed_prev_cursor", None),
                            getattr(self, "_committed_resume_cursor", None),
                            getattr(self, "_seed_resume_cursor", None),
                            getattr(self, "_stream_id_cleared", False),
                            getattr(self, "_last_stream_id", None),
                            getattr(self, "_committed_legacy_stream_id", None),
                            getattr(self, "_legacy_stream_tracking", False),
                            getattr(self, "_saw_opaque_cursor", False),
                        )
                        _bounded_add(
                            self._seen_event_keys, event_key, _SEEN_EVENT_LIMIT
                        )
                        if stream_id is not None:
                            self._note_incoming_stream_id_locked(stream_id)
                        if valid_cursor is not None:
                            self._note_incoming_cursor_locked(valid_cursor)
                if handled_duplicate:
                    if owed_emit_idle:
                        self._emit_mutation({"op": "turn_active", "turnActive": False})
                    for snapshot in owed_settled_snapshots:
                        self._emit_mutation({"op": "upsert", "row": snapshot})
                        row_id = snapshot.get("id")
                        if isinstance(row_id, str) and row_id:
                            self._emit_mutation({"op": "settle", "rowId": row_id})
                    return
            elif stream_id is not None or valid_cursor is not None:
                with self._lock:
                    cursor_snapshot = (
                        getattr(self, "_last_cursor", None),
                        getattr(self, "_pending_item_cursor", None),
                        getattr(self, "_completed_prev_cursor", None),
                        getattr(self, "_committed_resume_cursor", None),
                        getattr(self, "_seed_resume_cursor", None),
                        getattr(self, "_stream_id_cleared", False),
                        getattr(self, "_last_stream_id", None),
                        getattr(self, "_committed_legacy_stream_id", None),
                        getattr(self, "_legacy_stream_tracking", False),
                        getattr(self, "_saw_opaque_cursor", False),
                    )
                    if stream_id is not None:
                        self._note_incoming_stream_id_locked(stream_id)
                    if valid_cursor is not None:
                        self._note_incoming_cursor_locked(valid_cursor)
            event_type = event.get("type")
            is_stream_event = stream_id is not None or valid_cursor is not None or (
                isinstance(event_type, str)
                and event_type.startswith(
                    ("TEXT_MESSAGE", "REASONING_MESSAGE", "TOOL_CALL", "RUN_")
                )
            )
            if is_stream_event:
                self._confirm_initial_stream_id()
            # Control/bracket frames such as RUN_FINISHED and
            # TEXT_MESSAGE_END legitimately omit streamEventId/cursor. They do not
            # invalidate the last durable cursor; clearing it here made every
            # reconnect request a full-history replay.
            # The cursor above still advances past a replay, so a reconnect
            # asks for what follows it instead of the same replay again.
            if self._replay_guard(event, event_key):
                if valid_cursor is not None and event_type == "TEXT_MESSAGE_END":
                    with self._lock:
                        if not self._has_open_items_locked():
                            if self._is_unprojectable_fenced_locked():
                                self._record_unprojectable_deferred_frontier_locked(
                                    valid_cursor_identity, valid_cursor
                                )
                            else:
                                recovered = self._max_frontier_cursor_locked(
                                    valid_cursor_identity, valid_cursor
                                )
                                self._commit_resume_cursor_locked(
                                    recovered, clear_pending=True
                                )
                return
        with self._lock:
            self._last_closed_item_cursor = None
        projection_status = self._project_event(event, event_key)
        if isinstance(event, dict) and event_type in ("RUN_FINISHED", "RUN_ERROR"):
            self._clear_preview()
        if projection_status == "unprojectable":
            with self._lock:
                if event_key is not None:
                    self._seen_event_keys.discard(event_key)
                if cursor_snapshot is not None:
                    (
                        self._last_cursor,
                        self._pending_item_cursor,
                        self._completed_prev_cursor,
                        self._committed_resume_cursor,
                        self._seed_resume_cursor,
                        self._stream_id_cleared,
                        self._last_stream_id,
                        self._committed_legacy_stream_id,
                        self._legacy_stream_tracking,
                        self._saw_opaque_cursor,
                    ) = cursor_snapshot
                if valid_cursor_identity is not None:
                    if (
                        self._is_unprojectable_fenced_locked()
                        and getattr(self, "_unprojectable_boot", None) is not None
                        and self._unprojectable_boot != valid_cursor_identity[0]
                    ):
                        self._clear_unprojectable_fence_locked()
                    if not self._is_unprojectable_fenced_locked():
                        self._unprojectable_hold_cursor = getattr(
                            self, "_committed_resume_cursor", None
                        )
                        self._unprojectable_boot = valid_cursor_identity[0]
                    elif getattr(self, "_unprojectable_boot", None) is None:
                        self._unprojectable_boot = valid_cursor_identity[0]
                    blocked = getattr(self, "_unprojectable_blocked", None)
                    if blocked is None:
                        blocked = self._unprojectable_blocked = set()
                    block_key = _unprojectable_block_key(
                        event, valid_cursor_identity, event_key
                    )
                    if block_key not in blocked:
                        if len(blocked) >= _UNPROJECTABLE_BLOCKED_LIMIT:
                            self._unprojectable_overflowed = True
                        else:
                            blocked.add(block_key)
            return
        if isinstance(event, dict):
            projected_type = str(event.get("type", ""))
            with self._lock:
                was_fenced = self._is_unprojectable_fenced_locked()
                just_cleared_fence = False
                if (
                    was_fenced
                    and projection_status != "unprojectable"
                    and valid_cursor_identity is not None
                    and getattr(self, "_unprojectable_boot", None) == valid_cursor_identity[0]
                ):
                    blocked = getattr(self, "_unprojectable_blocked", None)
                    if blocked:
                        block_key = _unprojectable_block_key(
                            event, valid_cursor_identity, event_key
                        )
                        if block_key in blocked:
                            blocked.discard(block_key)
                            if not self._is_unprojectable_fenced_locked():
                                just_cleared_fence = True
                                self._unprojectable_hold_cursor = None
                                self._unprojectable_boot = None
                                if valid_cursor is not None and getattr(self, "_last_cursor", None) != valid_cursor:
                                    self._note_incoming_cursor_locked(valid_cursor)
                fenced = self._is_unprojectable_fenced_locked()
                if (
                    fenced
                    and projected_type in ("RUN_FINISHED", "RUN_ERROR")
                    and event_key is not None
                ):
                    closure_keys = getattr(self, "_fenced_terminal_closure_keys", None)
                    if closure_keys is None:
                        closure_keys = self._fenced_terminal_closure_keys = {}
                    if event_key not in closure_keys:
                        while len(closure_keys) >= _UNPROJECTABLE_BLOCKED_LIMIT:
                            closure_keys.pop(next(iter(closure_keys)))
                    closure_keys[event_key] = valid_cursor_identity
                if not self._has_open_items_locked():
                    committed: str | None = None
                    if projected_type in ("RUN_FINISHED", "RUN_ERROR", "TOOL_CALL_RESULT"):
                        committed = (
                            valid_cursor
                            if valid_cursor is not None
                            else getattr(self, "_pending_item_cursor", None)
                            or getattr(self, "_last_cursor", None)
                        )
                    elif projected_type in ("TEXT_MESSAGE_END", "REASONING_MESSAGE_END"):
                        if valid_cursor is None:
                            committed = getattr(self, "_pending_item_cursor", None) or getattr(
                                self, "_last_cursor", None
                            )
                        else:
                            closed_open_cursor = getattr(
                                self, "_last_closed_item_cursor", None
                            )
                            if closed_open_cursor == valid_cursor:
                                # Single-update complete block (e.g. user_input START->CONTENT->END):
                                # END is the final sibling for this source cursor.
                                committed = valid_cursor
                            elif getattr(self, "_completed_prev_cursor", None) is not None:
                                # endOpenChannel on a channel switch stamps the NEXT event's
                                # cursor on the prior block's END; only the prior cursor is complete.
                                committed = self._completed_prev_cursor
                    elif projected_type == "TOOL_CALL_END":
                        if getattr(self, "_completed_prev_cursor", None) is not None:
                            committed = self._completed_prev_cursor
                    elif (
                        valid_cursor is not None
                        and projected_type != "RUN_STARTED"
                        and not projected_type.startswith(
                            ("TEXT_MESSAGE", "REASONING_MESSAGE", "TOOL_CALL")
                        )
                    ):
                        committed = valid_cursor
                    if fenced:
                        if committed is not None and projection_status != "rejected":
                            committed_id = _recording_cursor_identity(committed)
                            if committed_id is not None:
                                self._record_unprojectable_deferred_frontier_locked(
                                    committed_id, committed
                                )
                    else:
                        if committed is not None:
                            committed_id = _recording_cursor_identity(committed)
                            recovered = self._max_frontier_cursor_locked(
                                committed_id, committed
                            )
                            self._commit_resume_cursor_locked(
                                recovered,
                                clear_pending=(
                                    projected_type in ("RUN_FINISHED", "RUN_ERROR")
                                    or recovered != committed
                                ),
                            )
                        elif (
                            (just_cleared_fence or (not projected_type.startswith("RUN_STARTED") and projection_status != "rejected"))
                            and valid_cursor_identity is not None
                        ):
                            frontier = getattr(
                                self, "_unprojectable_deferred_frontier", None
                            )
                            if (
                                frontier is not None
                                and frontier[0] == valid_cursor_identity[0]
                                and frontier[1] >= valid_cursor_identity[1]
                            ):
                                self._commit_resume_cursor_locked(
                                    frontier[2], clear_pending=True
                                )
                        if (
                            committed is None
                            and not getattr(self, "_saw_opaque_cursor", False)
                        ):
                            if projected_type in ("RUN_FINISHED", "RUN_ERROR", "TOOL_CALL_RESULT") or (
                                projected_type in ("TEXT_MESSAGE_END", "REASONING_MESSAGE_END")
                                and event.get("streamEventId") is None
                            ):
                                legacy_id = getattr(self, "_last_stream_id", None)
                                if legacy_id is not None:
                                    self._committed_legacy_stream_id = legacy_id

    def _replay_guard(self, event: dict[str, Any], event_key: str | None) -> bool:
        """True when ``event`` belongs to a re-emitted old user input: drop it.

        Manager's socket re-sent 2278 of her old user inputs as
        NEW frames (ids 1..2278 in the current boot) while the reader had
        already shown that boot's stream up to ~9700; Lens drew them as live
        rows above the next real turn. Within one daemon boot (a non-empty
        epoch), stream ids only grow, so a NEW input whose id is well below
        an id this reader already accepted in the same boot can only be a
        re-emission: that is positive, never a guess from content or timing.

        Everything else is shown: no epoch, a new boot, a first connection
        that has seen nothing yet, an id near the newest. A real new input is
        never held or dropped (a rare old duplicate beats a lost message).
        The decision is made once per message, at its START, and its CONTENT
        and END frames follow it (END may carry no stream id at all).
        """
        kind = str(event.get("type", ""))
        stream_id = _parse_positive_int_seq(event.get("streamEventId"))
        epoch = event.get("epoch") if isinstance(event.get("epoch"), str) and event.get("epoch") else None
        message_id = event.get("messageId") or event.get("message_id")
        dropped = getattr(self, "_replay_dropped_ids", None)
        if dropped is None:
            dropped = self._replay_dropped_ids = set()
        high = getattr(self, "_replay_high_water", None)
        if high is None:
            high = self._replay_high_water = {}
        if kind.startswith("TEXT_MESSAGE") and isinstance(message_id, str) and message_id in dropped:
            return True
        if (kind == "TEXT_MESSAGE_START" and event.get("role") == "user" and isinstance(message_id, str)
                and stream_id is not None and epoch is not None):
            top = high.get(epoch)
            if top is not None and stream_id < top - _REPLAY_WINDOW:
                _bounded_add(dropped, message_id, _SETTLED_ID_LIMIT)
                return True
        if stream_id is not None and epoch is not None:
            high[epoch] = max(high.get(epoch, 0), stream_id)
            while len(high) > 8:
                high.pop(next(iter(high)))
        return False

    def _failure_stands_locked(self) -> bool:
        """Whether the last turn failed and no other has started since (caller holds _lock). Nexus goes on calling a
        failed turn "open" for a moment, also with a higher count and after an "unknown": that opens nothing."""
        return getattr(self, "last_turn_error", None) is not None and not getattr(self, "_started_after_failure", False)

    @staticmethod
    def _run_name(event: dict[str, Any]) -> tuple[Any, str] | None:
        """A restarted Nexus counts its runs from the start again: the epoch belongs to the name."""
        run = event.get("runId")
        return (event.get("epoch"), run) if isinstance(run, str) and run else None

    def _run_has_ended_locked(self, event: dict[str, Any]) -> bool:
        """Whether this start is told after the end of its own run. Remembers the run of an end (caller holds _lock)."""
        ended = getattr(self, "_ended_runs", None)
        if ended is None:
            ended = self._ended_runs = set()
        run = self._run_name(event)
        if event.get("type") == "RUN_STARTED":
            return run in ended
        if run is not None:
            _bounded_add(ended, run, _SEEN_EVENT_LIMIT)
        return False

    def _note_turn_started(self, event: dict[str, Any]) -> None:
        """A run has started. One not seen before is another turn; its "open" may have come before, or comes yet.
        The Gateway names every run. One without a name counts as another."""
        with self._lock:
            seen = getattr(self, "_seen_runs", None)
            if seen is None:
                seen = self._seen_runs = set()
            run = self._run_name(event)
            if run in seen:
                return
            if run is not None:
                _bounded_add(seen, run, _SEEN_EVENT_LIMIT)
            self._started_after_failure = True
            open_now = (self._queue_snapshot.get("observation") or {}).get("state") == "nativeOpen"
            error = getattr(self, "last_turn_error", None)
        if open_now:
            self._note_turn_failure(None)
        elif error is not None:
            self._emit_mutation({"op": "turn_failure", "turnError": error})

    def _turn_over_locked(self) -> bool:
        """End a turn whose own run finished once its owner no longer vouches for it (caller holds _lock).

        "unknown" alone ends nothing, and neither does the finish of another run: with
        no idle to follow, the two together are the only word that the turn is over.
        """
        run = getattr(self, "_turn_run", None)
        if not getattr(self, "turn_active", False) or run is None or not run[1]:
            return False
        snapshot = getattr(self, "_queue_snapshot", None) or {}
        if (snapshot.get("observation") or {}).get("state") not in ("unknown", "unavailable"):
            return False
        self.turn_active = False
        return True

    def _note_turn_failure(self, error: str | None) -> None:
        """Why a turn Nexus owns failed, or None once that no longer stands.

        The failure ends the turn: no word of idle follows it, only an "unknown".
        """
        with self._lock:
            if error is None and getattr(self, "last_turn_error", None) is None:
                return
            self.last_turn_error = error
            if error is not None:
                self._started_after_failure = False
                self.turn_active = False
            elif (self._queue_snapshot.get("observation") or {}).get("state") == "nativeOpen":
                self.turn_active = True
        self._emit_mutation({"op": "turn_failure", "turnError": error, **({"turnGoesOn": True} if error is not None else {})})

    def _project_event(self, event: Any, event_key: str | None) -> str | None:
        """Project one accepted AG-UI event into rows, turn state and mutations."""
        if isinstance(event, dict) and str(event.get("type", "")).startswith(
            ("TEXT_MESSAGE", "REASONING_MESSAGE")
        ):
            return self._consume_text(event, source_event_id=event_key)
        if isinstance(event, dict) and str(event.get("type", "")).startswith(
            "TOOL_CALL"
        ):
            return self._consume_tool(event, source_event_id=event_key)
        event_type = event.get("type") if isinstance(event, dict) else None
        # Native owner/revision evidence outranks uncorrelated run brackets,
        # including a delayed START arriving after verified idle. Keep row
        # projection/settlement below independent of the lane's working bit.
        mark_turn_end = False
        if event_type in ("RUN_STARTED", "RUN_FINISHED", "RUN_ERROR"):
            next_turn_active = event_type == "RUN_STARTED"
            with self._lock:
                if self._run_has_ended_locked(event):
                    return "projected"
            # Gateway also wraps runtime_revived in RUN_STARTED with no finish.
            # A fresh queue snapshot alone (notably unknown, turnActive=false)
            # is not live activity. Do not publish a speculative working mutation
            # before the first snapshot or let a late bracket resurrect idle.
            started = getattr(self, "_local_observe_start_ms", None)
            if next_turn_active and started is not None:
                created = _agui_event_created_at_ms(event)
                if (created is not None and created < started) or not self.activity_live:
                    # This bracket opens nothing. But where a turn is open, no failure before it stands.
                    self._note_turn_started(event)
                    return "projected"
            replay_id = event_key
            if replay_id is None and isinstance(event, dict):
                raw_id = event.get("sourceEventId")
                if raw_id is None:
                    raw_id = event.get("streamEventId")
                if isinstance(raw_id, (int, str)) and str(raw_id):
                    replay_id = f"{raw_id}:{event_type}"
            should_emit_turn_active = False
            turn_error = (
                without_keys(str(event.get("message") or event.get("error") or ""))[:1000]
                if event_type == "RUN_ERROR"
                else None
            )
            owned_failure = False
            lifted = False
            turn_over = False
            with self._lock:
                advanced_run_started = False
                if event_type == "RUN_STARTED":
                    run_id = _recording_cursor_identity(event.get("cursor"))
                    if run_id is None:
                        advanced_run_started = True
                    elif "epoch" not in event or event.get("epoch") == run_id[0]:
                        prev_run = getattr(self, "_latest_run_started_cursor", None)
                        if (
                            prev_run is None
                            or prev_run[0] != run_id[0]
                            or run_id[1] > prev_run[1]
                        ):
                            self._latest_run_started_cursor = run_id
                            advanced_run_started = True
                native_owned = self._has_accepted_native_observation_locked()
                newer_run_started = False
                if event_type in ("RUN_FINISHED", "RUN_ERROR"):
                    term_run_id = _recording_cursor_identity(event.get("cursor"))
                    latest_run = getattr(self, "_latest_run_started_cursor", None)
                    newer_run_started = (
                        term_run_id is not None
                        and latest_run is not None
                        and latest_run[0] == term_run_id[0]
                        and latest_run[1] > term_run_id[1]
                    )
                seen_turn_keys = getattr(self, "_seen_turn_active_keys", None)
                if seen_turn_keys is None:
                    seen_turn_keys = self._seen_turn_active_keys = set()
                already_seen = replay_id is not None and replay_id in seen_turn_keys
                if replay_id is not None and not already_seen:
                    _bounded_add(seen_turn_keys, replay_id, _SEEN_EVENT_LIMIT)
                if event_type == "RUN_STARTED" and not already_seen and advanced_run_started:
                    getattr(self, "_current_turn_rows", {}).clear()
                if event_type == "RUN_FINISHED" and not newer_run_started and not already_seen:
                    mark_turn_end = True
                run = event.get("runId")
                if not already_seen and isinstance(run, str) and run:
                    if event_type == "RUN_STARTED":
                        if advanced_run_started:
                            self._turn_run = (run, False)
                    elif (getattr(self, "_turn_run", None) or (None,))[0] == run:
                        self._turn_run = (run, True)
                        turn_over = self._turn_over_locked()
                if not newer_run_started and not already_seen:
                    # Who owns the turn decides who says that it runs, not why it failed.
                    if native_owned:
                        owned_failure = True
                    else:
                        lifted = next_turn_active and getattr(self, "last_turn_error", None) is not None
                        self.last_turn_error = turn_error
                        self._started_after_failure = False
                        self.turn_active = next_turn_active
                        should_emit_turn_active = True
            if owned_failure:
                if event_type == "RUN_STARTED":
                    self._note_turn_started(event)
                else:
                    self._note_turn_failure(turn_error)
            if lifted:
                self._emit_mutation({"op": "turn_failure", "turnError": None})
            if turn_over and not should_emit_turn_active:
                self._emit_mutation({"op": "turn_active", "turnActive": False, "turnOver": True})
            if should_emit_turn_active:
                turn_mutation: dict[str, Any] = {
                    "op": "turn_active",
                    "turnActive": next_turn_active,
                    **({"turnOver": True} if turn_over else {}),
                }
                if event_type == "RUN_ERROR":
                    turn_mutation["turnFailed"] = True
                    raw_err = (
                        event.get("message") or event.get("error")
                        if isinstance(event, dict)
                        else None
                    )
                    if isinstance(raw_err, str) and raw_err.strip():
                        turn_mutation["turnError"] = without_keys(raw_err.strip())
                self._emit_mutation(turn_mutation)
        if event_type in ("RUN_FINISHED", "RUN_ERROR"):
            self._settle_terminal_rows(
                failed=event_type == "RUN_ERROR",
                event=event,
                mark_turn_end=mark_turn_end,
            )
            if event_type == "RUN_FINISHED":
                return "projected"
        normalized = _normalize(event)
        if normalized is not None and event_type == "RUN_ERROR":
            normalized.update(text=turn_error, turnFailed=True)
            self.last_turn_error_at = normalized["when"]
        if normalized is not None:
            event_cursor_identity = (
                _recording_cursor_identity(event.get("cursor"))
                if isinstance(event, dict)
                else None
            )
            with self._lock:
                self._append_event_locked(
                    normalized,
                    cursor_identity=event_cursor_identity,
                )
            self._emit_mutation(
                {
                    "op": "upsert",
                    "row": dict(normalized),
                    "sourceEventId": event_key,
                    "sourceSeq": getattr(self, "_last_stream_id", None),
                }
            )
            return "projected"
        if event_type in ("RUN_STARTED", "RUN_ERROR"):
            return "projected"
        return None

    def _settle_terminal_rows_locked(
        self,
        *,
        failed: bool,
        event=None,
        before_cursor: tuple[str, int] | None = None,
        mark_turn_end: bool = False,
    ) -> list[dict[str, Any]]:
        """Finalize the live overlay at a terminal turn boundary (caller holds _lock)."""
        def _within_scope(open_id: tuple[str, int] | None) -> bool:
            if before_cursor is None or open_id is None:
                return True
            return open_id[0] == before_cursor[0] and open_id[1] <= before_cursor[1]

        tool_open_cursors = getattr(self, "_open_tool_open_cursors", {})
        side_open_cursors = getattr(self, "_open_side_channel_open_cursors", {})
        msg_open_cursors = getattr(self, "_open_message_open_cursors", {})

        scoped_tool_ids = [
            tid for tid in list(self._open_tools.keys())
            if _within_scope(tool_open_cursors.get(tid))
        ]
        scoped_msg_ids = [
            mid for mid in list(self._open_messages.keys())
            if _within_scope(msg_open_cursors.get(mid))
        ]

        for message_id in scoped_msg_ids:
            open_row = self._open_messages[message_id]
            open_row["text"] = "".join(
                self._open_message_chunks.get(message_id, [])
            )
        for tool_id in scoped_tool_ids:
            open_row = self._open_tools[tool_id]
            arg_key = _tool_arg_key(open_row, tool_id)
            open_row["tool"]["args"] = "".join(
                self._open_tool_arg_chunks.get(arg_key, [])
            )

        side_open = getattr(self, "_open_side_channel_tools", None)
        live_event_ids = {id(ev) for ev in self._events}
        settled: list[dict[str, Any]] = [self._open_tools[tid] for tid in scoped_tool_ids]
        live_side_rows: list[tuple[str, dict[str, Any]]] = []
        if side_open:
            open_occ_ids = {
                row.get("occurrenceId")
                for row in settled
                if isinstance(row, dict)
            }
            for occ_id, side_row in list(side_open.items()):
                if id(side_row) not in live_event_ids:
                    side_open.pop(occ_id, None)
                    side_open_cursors.pop(occ_id, None)
                    continue
                if not _within_scope(side_open_cursors.get(occ_id)):
                    continue
                tool_id = (side_row.get("tool") or {}).get("id")
                arg_key = _tool_arg_key(side_row, tool_id)
                if arg_key in self._open_tool_arg_chunks:
                    side_row["tool"]["args"] = "".join(
                        self._open_tool_arg_chunks.get(arg_key, [])
                    )
                live_side_rows.append((occ_id, side_row))
                if occ_id not in open_occ_ids:
                    settled.append(side_row)

        for open_row in settled:
            if open_row["tool"]["status"] == "running":
                open_row["tool"]["status"] = "unknown"
        unfinished = getattr(self, "_unfinished_tool_rows", None)
        if unfinished:
            for row in settled:
                if row["tool"]["status"] in ("done", "error", "stopped"):
                    occ_id = row.get("occurrenceId")
                    if isinstance(occ_id, str) and occ_id:
                        unfinished.pop(occ_id, None)
        _bounded_update(
            self._settled_tools,
            [
                self._open_tools[tid].get("occurrenceId") or tid
                for tid in scoped_tool_ids
            ],
            _SETTLED_ID_LIMIT,
        )
        if side_open and live_side_rows:
            _bounded_update(
                self._settled_tools,
                [row.get("occurrenceId") or occ_id for occ_id, row in live_side_rows],
                _SETTLED_ID_LIMIT,
            )
            for occ_id, _ in live_side_rows:
                side_open.pop(occ_id, None)
                side_open_cursors.pop(occ_id, None)
        for tool_id in scoped_tool_ids:
            row = self._open_tools.pop(tool_id)
            tool_open_cursors.pop(tool_id, None)
            arg_key = _tool_arg_key(row, tool_id)
            self._open_tool_arg_chunks.pop(arg_key, None)
            self._open_tool_arg_chars.pop(arg_key, None)
            self._close_tool_occurrence(tool_id, row, event or {})
        if before_cursor is None:
            self._open_tools.clear()
            tool_open_cursors.clear()
            self._open_tool_arg_chunks.clear()
            self._open_tool_arg_chars.clear()

        open_item_cursors = getattr(self, "_open_item_cursors", None)
        open_markdown_proof = getattr(self, "_open_markdown_proof", None)
        settled_msg_keys: list[str] = []
        for message_id in scoped_msg_ids:
            row = self._open_messages.pop(message_id)
            msg_open_cursors.pop(message_id, None)
            self._open_message_chunks.pop(message_id, None)
            self._open_message_chars.pop(message_id, None)
            if isinstance(open_markdown_proof, dict):
                open_markdown_proof.pop(message_id, None)
            if isinstance(open_item_cursors, dict):
                bracket_key = (
                    row.get("messageId") or message_id,
                    "reasoning" if row.get("channel") == "reasoning" else None,
                )
                open_item_cursors.pop(bracket_key, None)
            settled_msg_keys.append(message_id)
            if self._accept_settled_text_locked(row):
                settled.append(row)
            self._close_text_occurrence(row, event or {})
        _bounded_update(
            self._settled_messages,
            settled_msg_keys,
            _SETTLED_ID_LIMIT,
        )
        if before_cursor is None:
            self._open_messages.clear()
            msg_open_cursors.clear()
            if isinstance(open_item_cursors, dict):
                open_item_cursors.clear()
            self._open_message_chunks.clear()
            self._open_message_chars.clear()
            if isinstance(open_markdown_proof, dict):
                open_markdown_proof.clear()
        turn_rows = getattr(self, "_current_turn_rows", None)
        term_id = (
            before_cursor
            if before_cursor is not None
            else (
                _recording_cursor_identity(event.get("cursor"))
                if isinstance(event, dict)
                else None
            )
        )
        valid_term_epoch = (
            term_id is None
            or not isinstance(event, dict)
            or "epoch" not in event
            or event.get("epoch") == term_id[0]
        )
        if failed:
            if turn_rows is not None and valid_term_epoch:
                if term_id is None:
                    turn_rows.clear()
                else:
                    for key, rcur in list(turn_rows.items()):
                        if rcur is None or (
                            rcur[0] == term_id[0] and rcur[1] <= term_id[1]
                        ):
                            turn_rows.pop(key, None)
        elif mark_turn_end and turn_rows and valid_term_epoch:
            end_row: dict[str, Any] | None = None
            for candidate in reversed(self._events):
                cand_id = id(candidate)
                if cand_id not in turn_rows:
                    continue
                if not (candidate.get("tool") or candidate.get("text")):
                    continue
                rcur = turn_rows.get(cand_id)
                if term_id is not None:
                    if rcur is not None and (
                        rcur[0] != term_id[0] or rcur[1] > term_id[1]
                    ):
                        continue
                    if rcur is None:
                        latest_run = getattr(self, "_latest_run_started_cursor", None)
                        if latest_run is not None and latest_run[0] != term_id[0]:
                            continue
                end_row = candidate
                break
            if end_row is not None:
                ended_rows = getattr(self, "_turn_ended_rows", None)
                if ended_rows is None:
                    ended_rows = self._turn_ended_rows = set()
                ended_rows.add(id(end_row))
                if not any(existing is end_row for existing in settled):
                    settled.append(end_row)
            if term_id is None:
                turn_rows.clear()
            else:
                for key, rcur in list(turn_rows.items()):
                    if rcur is None or (
                        rcur[0] == term_id[0] and rcur[1] <= term_id[1]
                    ):
                        turn_rows.pop(key, None)
        return settled

    def _settle_terminal_rows(
        self,
        *,
        failed: bool,
        event=None,
        mark_turn_end: bool = False,
    ) -> None:
        """Finalize the live overlay at a terminal turn boundary.

        A harness can terminate without TEXT_MESSAGE_END/TOOL_CALL_RESULT.
        Preserve its bounded partial text as the terminal redraw and in the
        same canonical PACT turn; a mere socket drop still does neither and is
        repaired by replay after the durable cursor.
        """
        with self._lock:
            settled = self._settle_terminal_rows_locked(
                failed=failed,
                event=event,
                mark_turn_end=mark_turn_end,
            )
            snapshots = [
                self._snapshot_with_settlement_locked(row) for row in settled
            ]
        for snapshot in snapshots:
            self._emit_mutation({"op": "upsert", "row": snapshot})
            row_id = snapshot.get("id")
            if isinstance(row_id, str) and row_id:
                self._emit_mutation({"op": "settle", "rowId": row_id})

    def _append_event_locked(
        self,
        row: dict[str, Any],
        *,
        cursor_identity: tuple[str, int] | None = None,
    ) -> None:
        if (
            self._events.maxlen is not None
            and len(self._events) >= self._events.maxlen
        ):
            evicted = self._events[0]
            getattr(self, "_markdown_settled_rows", {}).pop(id(evicted), None)
            getattr(self, "_turn_ended_rows", set()).discard(id(evicted))
            getattr(self, "_current_turn_rows", {}).pop(id(evicted), None)
            if evicted.get("role") == "tool":
                unfinished = getattr(self, "_unfinished_tool_rows", None)
                if unfinished:
                    stale_keys = [
                        key for key, candidate in unfinished.items()
                        if candidate is evicted
                    ]
                    for key in stale_keys:
                        unfinished.pop(key, None)
                side_open = getattr(self, "_open_side_channel_tools", None)
                if side_open:
                    side_open_cursors = getattr(self, "_open_side_channel_open_cursors", None)
                    stale_side = [
                        key for key, candidate in side_open.items()
                        if candidate is evicted
                    ]
                    for key in stale_side:
                        side_open.pop(key, None)
                        if side_open_cursors is not None:
                            side_open_cursors.pop(key, None)
        self._events.append(row)
        if (
            row.get("role") in ("agent", "tool")
            and not row.get("evidence")
            and row.get("channel") not in ("reasoning", "compaction", "command")
        ):
            turn_rows = getattr(self, "_current_turn_rows", None)
            if turn_rows is None:
                turn_rows = self._current_turn_rows = {}
            turn_rows[id(row)] = cursor_identity

    def _consume_line(self, line: str) -> None:
        if not line.startswith("data:"):
            return
        payload = line[len("data:"):].strip()
        if payload:
            self._consume_message(payload)

    def _compaction_has_foreign_binding(
        self,
        event: dict[str, Any],
        value: Any,
        *,
        bound_agent_id: str | None = None,
        bound_session_id: str | None = None,
    ) -> bool:
        expected_agent = (
            bound_agent_id
            or getattr(self, "expected_agent_id", None)
            or getattr(self, "observed_agent_id", None)
        )
        expected_session = (
            bound_session_id
            or getattr(self, "expected_session_id", None)
            or getattr(self, "observed_session_id", None)
        )
        containers: list[dict[str, Any]] = [event]
        if isinstance(value, dict):
            containers.append(value)
            for nested_key in ("compaction", "activeCompaction"):
                nested = value.get(nested_key)
                if isinstance(nested, dict):
                    containers.append(nested)
        seen_agent: str | None = expected_agent
        seen_session: str | None = expected_session
        for container in containers:
            for key in ("agentId", "agent_id"):
                if key not in container:
                    continue
                raw = container[key]
                if not isinstance(raw, str) or not raw.strip():
                    return True
                val = raw.strip()
                if seen_agent is not None and val != seen_agent:
                    return True
                seen_agent = val
            for key in (
                "sessionId",
                "session_id",
                "runtimeSessionId",
                "runtime_session_id",
                "runtimeId",
                "runtime_id",
            ):
                if key not in container:
                    continue
                raw = container[key]
                if not isinstance(raw, str) or not raw.strip():
                    return True
                val = raw.strip()
                if seen_session is not None and val != seen_session:
                    return True
                seen_session = val
        return False

    def _mark_compaction_terminated_locked(self, op_id: str, source: str) -> None:
        terminated = getattr(self, "_terminated_compactions", None)
        if terminated is None:
            terminated = self._terminated_compactions = set()
        if len(terminated) >= 256:
            terminated.clear()
        terminated.add((op_id, source))

    def _clear_live_compaction(self, reason: str) -> None:
        """Fail-closed clear of live compaction state without verified completion."""
        mutations: list[dict[str, Any]] = []
        with self._lock:
            active = getattr(self, "_active_compaction", None)
            if active is None and reason != "disconnect":
                return
            if active is not None:
                self._active_compaction = None
                key = _compaction_key(active)
                # Across a gap, an exact reader can still correlate a terminal
                # with an episode it saw before retiring the display state.
                if self.expected_agent_id and self.expected_session_id:
                    interrupted = getattr(self, "_interrupted_compactions", None)
                    if interrupted is None:
                        interrupted = self._interrupted_compactions = {}
                    if key not in interrupted and len(interrupted) >= _COMPACTION_ROW_LIMIT:
                        interrupted.pop(next(iter(interrupted)))
                    interrupted[key] = active
                row_id = _compaction_row_id(*key)
                compaction_rows = getattr(self, "_compaction_rows", None)
                existing = compaction_rows.pop(row_id, None) if compaction_rows is not None else None
                if existing is not None:
                    try:
                        self._events.remove(existing)
                    except ValueError:
                        pass
                    mutations.append({"op": "remove", "rowId": row_id})
            mutations.append(
                {
                    "op": "compaction_state",
                    "state": "cleared",
                    "reason": reason,
                }
            )
        for mutation in mutations:
            self._emit_mutation(mutation)

    def _apply_compaction_parsed(
        self,
        parsed: tuple[str, str, dict[str, Any]],
        event: dict[str, Any],
        *,
        event_key: str | None,
        start_observed: bool = True,
    ) -> None:
        canonical, raw_phase, episode = parsed
        key = _compaction_key(episode)
        op_id, source = key
        row_id = _compaction_row_id(op_id, source)
        parsed_when = _agui_event_created_at_ms(event)
        # Unknown source time is explicitly unknown, never receive time.
        when_ms = parsed_when if parsed_when is not None else 0
        stream_event_id = getattr(self, "_last_stream_id", None)
        mutations: list[dict[str, Any]] = []
        with self._lock:
            compaction_rows = getattr(self, "_compaction_rows", None)
            if compaction_rows is None:
                compaction_rows = self._compaction_rows = {}
            active = getattr(self, "_active_compaction", None)
            active_key = _compaction_key(active) if active is not None else None
            if key in getattr(self, "_terminated_compactions", ()):
                return
            if canonical != "started":
                interrupted = getattr(self, "_interrupted_compactions", {})
                known = active if active_key == key else interrupted.get(key)
                if canonical == "cleared":
                    self._mark_compaction_terminated_locked(op_id, source)
                if known is None:
                    return
                interrupted.pop(key, None)
                if active_key == key:
                    self._active_compaction = None
            if canonical == "started":
                # Replace any stale unended active compaction without faking completion.
                if active_key is not None and active_key != key:
                    old_row_id = _compaction_row_id(*active_key)
                    old_row = compaction_rows.pop(old_row_id, None)
                    if old_row is not None:
                        try:
                            self._events.remove(old_row)
                        except ValueError:
                            pass
                        mutations.append({"op": "remove", "rowId": old_row_id})
                self._active_compaction = dict(episode)
                existing_row = compaction_rows.get(row_id)
                if existing_row is not None:
                    existing_row["compaction"] = dict(episode)
                    existing_row["sourceSeq"] = stream_event_id
                    row = existing_row
                else:
                    row = {
                        "id": row_id,
                        "occurrenceId": row_id,
                        "messageId": None,
                        "streamEventId": stream_event_id,
                        "role": "system",
                        "channel": "compaction",
                        "from": None,
                        "when": episode.get("startedAt") or when_ms,
                        "text": "",
                        "compaction": dict(episode),
                        "sourceSeq": stream_event_id,
                    }
                    if len(compaction_rows) >= _COMPACTION_ROW_LIMIT:
                        compaction_rows.pop(next(iter(compaction_rows)), None)
                    _copy_step_marks(row, event)
                    compaction_rows[row_id] = row
                    self._append_event_locked(row)
                mutations.append(
                    {
                        "op": "compaction_state",
                        "state": "active",
                        "compaction": dict(episode),
                        **({"compactionStartObserved": False} if not start_observed else {}),
                        "sourceEventId": event_key,
                        "sourceSeq": stream_event_id,
                    }
                )
                mutations.append(
                    {
                        "op": "upsert",
                        "row": _snapshot_row(row),
                        "sourceEventId": event_key,
                        "sourceSeq": stream_event_id,
                    }
                )
            elif canonical == "ended":
                started_at = episode.get("startedAt")
                if started_at is None:
                    started_at = known.get("startedAt")
                ended_at = episode.get("endedAt")
                duration_ms = episode.get("durationMs")
                if (
                    duration_ms is None
                    and isinstance(started_at, int)
                    and isinstance(ended_at, int)
                    and ended_at >= started_at
                ):
                    duration_ms = ended_at - started_at
                trigger = episode.get("trigger") or known.get("trigger")
                vendor_version = episode.get("vendorVersion") or known.get("vendorVersion")
                client_message_id = episode.get("clientMessageId") or known.get("clientMessageId")
                pre_tokens = episode.get("preTokens") if episode.get("preTokens") is not None else known.get("preTokens")
                post_tokens = episode.get("postTokens") if episode.get("postTokens") is not None else known.get("postTokens")
                completed: dict[str, Any] = {
                    "operationId": op_id,
                    "phase": "ended",
                    **({"source": source} if source else {}),
                    **({"trigger": trigger} if trigger else {}),
                    **({"vendorVersion": vendor_version} if vendor_version else {}),
                    **({"clientMessageId": client_message_id} if client_message_id else {}),
                    **({"startedAt": started_at} if started_at is not None else {}),
                    **({"endedAt": ended_at} if ended_at is not None else {}),
                    **({"durationMs": duration_ms} if duration_ms is not None else {}),
                    **({"preTokens": pre_tokens} if pre_tokens is not None else {}),
                    **({"postTokens": post_tokens} if post_tokens is not None else {}),
                }
                existing_row = compaction_rows.get(row_id)
                if existing_row is not None:
                    existing_row["compaction"] = dict(completed)
                    existing_row["sourceSeq"] = stream_event_id
                    row = existing_row
                else:
                    row = {
                        "id": row_id,
                        "occurrenceId": row_id,
                        "messageId": None,
                        "streamEventId": stream_event_id,
                        "role": "system",
                        "channel": "compaction",
                        "from": None,
                        "when": ended_at or started_at or when_ms,
                        "text": "",
                        "compaction": dict(completed),
                        "sourceSeq": stream_event_id,
                    }
                    if len(compaction_rows) >= _COMPACTION_ROW_LIMIT:
                        compaction_rows.pop(next(iter(compaction_rows)), None)
                    _copy_step_marks(row, event)
                    compaction_rows[row_id] = row
                    self._append_event_locked(row)
                mutations.append(
                    {
                        "op": "compaction_state",
                        "state": "completed",
                        "compaction": dict(completed),
                        "sourceEventId": event_key,
                        "sourceSeq": stream_event_id,
                    }
                )
                mutations.append(
                    {
                        "op": "upsert",
                        "row": _snapshot_row(row),
                        "sourceEventId": event_key,
                        "sourceSeq": stream_event_id,
                    }
                )
            elif canonical == "cleared":
                existing_row = compaction_rows.pop(row_id, None)
                if existing_row is not None:
                    try:
                        self._events.remove(existing_row)
                    except ValueError:
                        pass
                    mutations.append(
                        {
                            "op": "remove",
                            "rowId": row_id,
                            "sourceEventId": event_key,
                            "sourceSeq": stream_event_id,
                        }
                    )
                detail = episode.get("detail")
                mutations.append(
                    {
                        "op": "compaction_state",
                        "state": "cleared",
                        "reason": raw_phase,
                        "compaction": dict(episode),
                        **({"detail": detail} if detail else {}),
                        "sourceEventId": event_key,
                        "sourceSeq": stream_event_id,
                    }
                )
        for mutation in mutations:
            self._emit_mutation(mutation)

    def _consume_text(
        self,
        event: dict[str, Any],
        *,
        source_event_id: str | None = None,
    ) -> str | None:
        raw_kind = str(event.get("type", ""))
        if raw_kind.startswith("REASONING_MESSAGE"):
            native_id = event.get("messageId") or event.get("message_id")
            if not isinstance(native_id, str) or not native_id:
                return "rejected"
            status = event.get("status")
            if status is None and isinstance(event.get("data"), dict):
                status = event["data"].get("status")
            buffered: list[tuple[dict[str, Any], str | None]] | None = None
            with self._lock:
                suppressed = getattr(self, "_suppressed_reasoning_ids", None)
                if suppressed is None:
                    suppressed = self._suppressed_reasoning_ids = set()
                if status == "compaction":
                    if raw_kind == "REASONING_MESSAGE_END":
                        suppressed.discard(native_id)
                    else:
                        _bounded_add(suppressed, native_id, _SETTLED_ID_LIMIT)
                    return None
                if native_id in suppressed:
                    if raw_kind == "REASONING_MESSAGE_END":
                        suppressed.discard(native_id)
                    return None
                active_compaction = getattr(self, "_active_compaction", None)
                deferred = getattr(self, "_deferred_reasoning", None)
                if deferred is None:
                    deferred = self._deferred_reasoning = {}
                bracket_key = (native_id, "reasoning")
                if active_compaction is not None or bracket_key in deferred:
                    open_ids = getattr(self, "_open_text_ids", {})
                    if raw_kind == "REASONING_MESSAGE_START":
                        if bracket_key not in open_ids:
                            if len(deferred) >= 64:
                                deferred.pop(next(iter(deferred)), None)
                            deferred[bracket_key] = [(event, source_event_id)]
                            return None
                    elif raw_kind == "REASONING_MESSAGE_CONTENT":
                        delta = event.get("delta") or event.get("text") or ""
                        if bracket_key in deferred:
                            deferred[bracket_key].append((event, source_event_id))
                            if isinstance(delta, str) and delta.strip():
                                buffered = deferred.pop(bracket_key)
                            else:
                                return None
                        elif not (isinstance(delta, str) and delta.strip()) and bracket_key not in open_ids:
                            return None
                    elif raw_kind == "REASONING_MESSAGE_END":
                        if bracket_key in deferred:
                            deferred.pop(bracket_key, None)
                            return None
                        if bracket_key not in open_ids:
                            return None
            if buffered:
                last_outcome: str | None = None
                for buf_event, buf_event_id in buffered:
                    last_outcome = self._consume_text_inner(
                        buf_event, source_event_id=buf_event_id
                    )
                return last_outcome
        return self._consume_text_inner(event, source_event_id=source_event_id)

    def _consume_text_inner(
        self,
        event: dict[str, Any],
        *,
        source_event_id: str | None = None,
    ) -> str | None:
        """TEXT_MESSAGE_* → one row per messageId, grown in place as #72
        token deltas stream in. START opens (or CONTENT implicitly opens for
        history replays that skip START); END settles."""
        kind = str(event.get("type", ""))
        channel = "reasoning" if kind.startswith("REASONING_MESSAGE") else event.get("channel")
        channel = channel if isinstance(channel, str) else None
        kind = kind.replace("REASONING_MESSAGE", "TEXT_MESSAGE")
        native_id = event.get("messageId") or event.get("message_id")
        if not isinstance(native_id, str) or not native_id:
            return "rejected"
        bracket_key = (native_id, channel)
        parsed_when = _agui_event_created_at_ms(event)
        # Unknown source time is explicitly unknown, never receive time.
        when_ms = parsed_when if parsed_when is not None else 0
        role = (
            "operator"
            if event.get("role") == "user" or "input" in kind.lower()
            else "agent"
        )
        mutations: list[dict[str, Any]] = []
        with self._lock:
            active = getattr(self, "_open_text_ids", None)
            if active is None:
                active = self._open_text_ids = {}
            identity = _recording_cursor_identity(event.get("cursor"))
            if identity is not None and event.get("epoch") != identity[0]:
                identity = None
            message_id = active.get(bracket_key)
            if message_id is None:
                closed = getattr(self, "_closed_text_sources", {}).get(bracket_key)
                if identity is not None and closed is not None and (
                    identity[0] == closed[0] and identity[1] <= closed[1]
                ):
                    return "rejected"
                occurrence = text_occurrence_id(
                    getattr(self, "_live_source_bound", None), native_id, identity,
                    channel=channel, origin_channel="user" if role == "operator" else channel,
                    origin=event.get("nexusMessageOrigin"),
                )
                message_id = occurrence or native_id
            else:
                occurrence = self._open_messages.get(message_id, {}).get("occurrenceId")
                if occurrence is not None and (
                    identity is None or
                    getattr(self, "_open_occurrence_sources", {}).get(bracket_key) !=
                    (getattr(self, "_live_source_bound", None), identity[0])
                ):
                    return "rejected"  # A partial row never adopts a different or unproven boot/source.
            if message_id in self._settled_messages:
                return "duplicate"  # at-least-once redelivery of an already-settled message
            row = self._open_messages.get(message_id)
            if kind == "TEXT_MESSAGE_END":
                settled = self._open_messages.pop(message_id, None)
                getattr(self, "_open_message_open_cursors", {}).pop(message_id, None)
                open_item_cursors = getattr(self, "_open_item_cursors", None)
                if isinstance(open_item_cursors, dict):
                    self._last_closed_item_cursor = open_item_cursors.pop(
                        bracket_key, None
                    )
                chunks = self._open_message_chunks.pop(message_id, [])
                self._open_message_chars.pop(message_id, None)
                open_proof = getattr(self, "_open_markdown_proof", {}).pop(
                    message_id, None
                )
                if settled is not None:
                    settled["text"] = "".join(chunks)
                    self._close_text_occurrence(settled, event)
                _bounded_add(
                    self._settled_messages,
                    message_id,
                    _SETTLED_ID_LIMIT,
                )
                accepted = (
                    settled is not None
                    and self._accept_settled_text_locked(settled)
                )
                # END redraws from the authoritative accumulated snapshot.
                # If a disconnect exposed a partial row, replacement by the
                # stable message id repairs it before the settle marker.
                if accepted:
                    settled["sourceSeq"] = getattr(
                        self, "_last_stream_id", None
                    )
                    snapshot = _snapshot_row(settled)
                    bound = getattr(self, "_live_source_bound", None)
                    displayed_seq = snapshot.get("sourceSeq")
                    displayed_seq_int = _parse_positive_int_seq(displayed_seq)
                    event_stream_id = event.get("streamEventId")
                    version_proved = False
                    if (
                        open_proof is not None
                        and bound is not None
                        and open_proof[0] == bound
                        and identity is not None
                        and identity[0] == open_proof[1]
                        and settled.get("occurrenceId") == message_id
                        and identity[1] >= open_proof[2]
                        and identity[1] >= open_proof[3]
                        and displayed_seq is not None
                        and displayed_seq_int is not None
                    ):
                        if event_stream_id is not None:
                            version_proved = (
                                str(event_stream_id) == str(displayed_seq)
                                and open_proof[3] <= displayed_seq_int <= identity[1]
                            )
                        else:
                            version_proved = (
                                open_proof[3] <= displayed_seq_int <= identity[1]
                            )
                    if version_proved:
                        snapshot["settled"] = True
                        if any(ev is settled for ev in self._events):
                            settled_rows = getattr(
                                self, "_markdown_settled_rows", None
                            )
                            if settled_rows is None:
                                settled_rows = self._markdown_settled_rows = {}
                            settled_rows[id(settled)] = (
                                bound,
                                identity[0],
                                message_id,
                                str(displayed_seq),
                                _markdown_text_digest(snapshot.get("text", "")),
                            )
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
                        "messageId": native_id,
                        "streamEventId": stream_event_id,
                        "role": role,
                        "from": event.get("from"),
                        "when": when_ms,
                        "text": "",
                        "mid": native_id,
                        "sid": stream_event_id,
                        "sourceSeq": stream_event_id,
                    }
                    if occurrence is not None:
                        row["occurrenceId"] = occurrence
                    if aliases := item_aliases(event):
                        row["aliases"] = aliases
                    if channel == "reasoning":
                        row["channel"] = "reasoning"
                    if _event_is_api_error_message(event):
                        row["isApiErrorMessage"] = True
                    _copy_row_origin_marks(row, event)
                    _copy_step_marks(row, event)
                    if len(self._open_messages) > 64:
                        self._open_messages.clear()
                        getattr(self, "_open_message_open_cursors", {}).clear()
                        self._open_message_chunks.clear()
                        self._open_message_chars.clear()
                        active.clear()
                        getattr(self, "_open_occurrence_sources", {}).clear()
                        getattr(self, "_open_markdown_proof", {}).clear()
                    active[bracket_key] = message_id
                    if occurrence is not None:
                        if not hasattr(self, "_open_occurrence_sources"):
                            self._open_occurrence_sources = {}
                        self._open_occurrence_sources[bracket_key] = (
                            self._live_source_bound, identity[0]
                        )
                        bound = getattr(self, "_live_source_bound", None)
                        if (
                            kind == "TEXT_MESSAGE_START"
                            and isinstance(bound, tuple)
                            and len(bound) == 3
                            and all(isinstance(part, str) and part for part in bound)
                            and identity is not None
                        ):
                            open_proofs = getattr(self, "_open_markdown_proof", None)
                            if open_proofs is None:
                                open_proofs = self._open_markdown_proof = {}
                            open_proofs[message_id] = (
                                bound,
                                identity[0],
                                identity[1],
                                identity[1],
                            )
                    self._open_messages[message_id] = row
                    msg_open_cursors = getattr(self, "_open_message_open_cursors", None)
                    if msg_open_cursors is None:
                        msg_open_cursors = self._open_message_open_cursors = {}
                    msg_open_cursors[message_id] = identity
                    open_item_cursors = getattr(self, "_open_item_cursors", None)
                    if open_item_cursors is None:
                        open_item_cursors = self._open_item_cursors = {}
                    opened_cursor = event.get("cursor")
                    if _recording_cursor_identity(opened_cursor) is not None:
                        open_item_cursors[bracket_key] = opened_cursor
                    self._open_message_chunks[message_id] = []
                    self._open_message_chars[message_id] = 0
                    self._append_event_locked(row, cursor_identity=identity)
                    mutations.append(
                        {
                            "op": "upsert",
                            "row": dict(row),
                            "sourceEventId": source_event_id,
                            "sourceSeq": stream_event_id,
                        }
                    )
                if kind == "TEXT_MESSAGE_CONTENT":
                    open_proofs = getattr(self, "_open_markdown_proof", None)
                    if open_proofs is not None and message_id in open_proofs:
                        p_bound, p_boot, p_open_seq, p_max_seq = open_proofs[message_id]
                        if (
                            getattr(self, "_live_source_bound", None) == p_bound
                            and identity is not None
                            and identity[0] == p_boot
                            and identity[1] >= p_open_seq
                        ):
                            open_proofs[message_id] = (
                                p_bound,
                                p_boot,
                                p_open_seq,
                                max(p_max_seq, identity[1]),
                            )
                        else:
                            open_proofs.pop(message_id, None)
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
        return "projected"

    def _close_text_occurrence(self, row, event) -> None:
        native_id = next((native for native, key in getattr(self, "_open_text_ids", {}).items()
                          if key == row.get("id")), row.get("messageId"))
        getattr(self, "_open_text_ids", {}).pop(native_id, None)
        getattr(self, "_open_occurrence_sources", {}).pop(native_id, None)
        identity = _recording_cursor_identity(event.get("cursor"))
        if not row.get("occurrenceId") or identity is None or event.get("epoch") != identity[0]:
            return
        closed = getattr(self, "_closed_text_sources", None)
        if closed is None:
            closed = self._closed_text_sources = {}
        closed.pop(native_id, None)
        closed[native_id] = identity
        while len(closed) > _SETTLED_ID_LIMIT:
            closed.pop(next(iter(closed)))

    def _accept_settled_text_locked(self, row: dict[str, Any]) -> bool:
        """Settled IDs already provide bounded replay dedupe under the lock."""
        return True  # Identity, never equal display text, is replay authority.

    def _note_open_tool_cursor_locked(
        self,
        tool_id: str,
        source: tuple[str, ...] | None,
        identity: tuple[str, int] | None,
    ) -> None:
        if source is None or identity is None:
            return
        max_cursors = getattr(self, "_open_tool_max_cursors", None)
        if max_cursors is None:
            max_cursors = self._open_tool_max_cursors = {}
        prev = max_cursors.get(tool_id)
        if prev is None or prev[:2] != (source, identity[0]) or identity[1] > prev[2]:
            max_cursors[tool_id] = (source, identity[0], identity[1])

    def _reopen_unfinished_tool_locked(
        self,
        tool_id: str,
        existing: dict[str, Any],
        source: tuple[str, ...],
        identity: tuple[str, int],
        *,
        start_identity: tuple[str, int] | None = None,
    ) -> None:
        if len(self._open_tools) > 256:
            self._open_tools.clear()
            self._open_tool_arg_chunks.clear()
            self._open_tool_arg_chars.clear()
            getattr(self, "_open_tool_occurrence_sources", {}).clear()
            getattr(self, "_open_tool_max_cursors", {}).clear()
            getattr(self, "_open_tool_open_cursors", {}).clear()
        self._open_tools[tool_id] = existing
        if not hasattr(self, "_open_tool_occurrence_sources"):
            self._open_tool_occurrence_sources = {}
        self._open_tool_occurrence_sources[tool_id] = (source, identity[0])
        tool_open_cursors = getattr(self, "_open_tool_open_cursors", None)
        if tool_open_cursors is None:
            tool_open_cursors = self._open_tool_open_cursors = {}
        tool_open_cursors[tool_id] = identity
        self._note_open_tool_cursor_locked(tool_id, source, identity)
        occ_id = existing.get("occurrenceId")
        if isinstance(occ_id, str) and occ_id:
            self._settled_tools.discard(occ_id)
        self._settled_tools.discard(tool_id)
        existing_args = (existing.get("tool") or {}).get("args") or ""
        arg_key = _tool_arg_key(existing, tool_id)
        self._open_tool_arg_chunks[arg_key] = [existing_args] if existing_args else []
        self._open_tool_arg_chars[arg_key] = len(existing_args)
        if not any(event is existing for event in self._events):
            self._append_event_locked(existing, cursor_identity=identity)

    def _apply_side_channel_tool_locked(
        self,
        *,
        kind: str,
        tool_id: str,
        target_row: dict[str, Any],
        expected_occ: str,
        event: dict[str, Any],
        unfinished: dict[str, dict[str, Any]] | None,
        mutations: list[dict[str, Any]],
        source_event_id: str | None,
    ) -> str:
        """Update a distinct unfinished/cold-materialized tool row in place without
        disturbing any currently open row in _open_tools[tool_id]."""
        if not any(ev is target_row for ev in self._events):
            self._append_event_locked(
                target_row,
                cursor_identity=_recording_cursor_identity(event.get("cursor")),
            )
        side_open = getattr(self, "_open_side_channel_tools", None)
        if side_open is None:
            side_open = self._open_side_channel_tools = {}
        stream_event_id = getattr(self, "_last_stream_id", None)
        if kind == "TOOL_CALL_START":
            _upgrade_tool_name(target_row, event)
            if _is_newer_stream_seq(stream_event_id, target_row.get("sourceSeq")):
                target_row["sourceSeq"] = stream_event_id
            if _is_newer_stream_seq(stream_event_id, target_row.get("streamEventId")):
                target_row["streamEventId"] = stream_event_id
        elif kind == "TOOL_CALL_ARGS":
            _upgrade_tool_name(target_row, event)
            delta = event.get("delta")
            if isinstance(delta, str):
                prev_args = (target_row.get("tool") or {}).get("args") or ""
                if event.get("append") is False:
                    chunks: list[str] = []
                    cur_chars = 0
                    prev_args = ""
                else:
                    chunks = [prev_args] if prev_args else []
                    cur_chars = len(prev_args)
                projected, _total, replaced = _bounded_delta(
                    chunks,
                    delta,
                    cur_chars,
                    TOOL_FIELD_PREVIEW_CHARS,
                )
                if projected:
                    target_row["tool"]["args"] = projected if replaced else (prev_args + projected)
                elif event.get("append") is False:
                    target_row["tool"]["args"] = ""
            target_row["sourceSeq"] = stream_event_id
        elif kind in ("TOOL_CALL_END", "TOOL_CALL_RESULT"):
            _upgrade_tool_name(target_row, event)
            target_row["tool"]["status"] = _tool_outcome(event, target_row["tool"]["status"])
            content = event.get("content")
            if isinstance(content, str):
                combined = (
                    (target_row["tool"]["result"] if event.get("append") is True else "")
                    + content
                )
                target_row["tool"]["result"] = (
                    ""
                    if target_row["tool"]["status"] == "stopped"
                    and _is_stopped_tool_output(combined)
                    else bounded_text(combined, TOOL_FIELD_PREVIEW_CHARS)
                )
            elif target_row["tool"]["status"] == "stopped" and _is_stopped_tool_output(
                target_row["tool"].get("result")
            ):
                target_row["tool"]["result"] = ""
            target_row["sourceSeq"] = stream_event_id
        else:
            return "rejected"

        status = (target_row.get("tool") or {}).get("status")
        side_open_cursors = getattr(self, "_open_side_channel_open_cursors", None)
        if side_open_cursors is None:
            side_open_cursors = self._open_side_channel_open_cursors = {}
        if status == "running":
            # Retain every visible side-channel row until settled or evicted from _events.
            was_open = expected_occ in side_open
            side_open[expected_occ] = target_row
            if not was_open or expected_occ not in side_open_cursors:
                side_open_cursors[expected_occ] = _recording_cursor_identity(event.get("cursor"))
        elif status in ("done", "error", "stopped"):
            side_open.pop(expected_occ, None)
            side_open_cursors.pop(expected_occ, None)
            if unfinished is not None:
                unfinished.pop(expected_occ, None)
            _bounded_add(self._settled_tools, expected_occ, _SETTLED_ID_LIMIT)
        else:
            side_open.pop(expected_occ, None)
            side_open_cursors.pop(expected_occ, None)
        mutations.append(
            {
                "op": "upsert",
                "row": _snapshot_row(target_row),
                "sourceEventId": source_event_id,
                "sourceSeq": stream_event_id,
            }
        )
        return "projected"

    def _consume_tool(
        self,
        event: dict[str, Any],
        *,
        source_event_id: str | None = None,
    ) -> str:
        """TOOL_CALL_* → one row per call, appended on START and mutated in
        place as ARGS accumulate and RESULT completes it. Verified live wire
        shape (maintainer): toolCallName carries the literal command
        for shell calls; RESULT (no END on this gateway) carries content."""
        kind = str(event.get("type", ""))
        tool_id = event.get("toolCallId") or event.get("tool_call_id")
        if not isinstance(tool_id, str) or not tool_id:
            return "rejected"
        parsed_when = _agui_event_created_at_ms(event)
        # Unknown source time is explicitly unknown, never receive time.
        when_ms = parsed_when if parsed_when is not None else 0
        mutations: list[dict[str, Any]] = []
        cold_materialized = False
        outcome = "projected"
        with self._lock:
            identity = _recording_cursor_identity(event.get("cursor"))
            if identity is not None and event.get("epoch") != identity[0]:
                identity = None
            source = getattr(self, "_live_source_bound", None)
            raw_start_cursor = event.get("toolCallStartCursor")
            unfinished = getattr(self, "_unfinished_tool_rows", None)
            closed = getattr(self, "_closed_tool_sources", {}).get(tool_id)
            row = self._open_tools.get(tool_id)

            if raw_start_cursor is not None:
                start_identity = _recording_cursor_identity(raw_start_cursor)
                if (
                    source is None
                    or identity is None
                    or start_identity is None
                    or start_identity[0] != identity[0]
                ):
                    return "rejected"
                if kind == "TOOL_CALL_START":
                    if start_identity[1] > identity[1]:
                        return "rejected"
                elif kind in ("TOOL_CALL_ARGS", "TOOL_CALL_END", "TOOL_CALL_RESULT"):
                    if start_identity[1] >= identity[1]:
                        return "rejected"
                else:
                    return "rejected"
                expected_occ = tool_occurrence_id(source, tool_id, start_identity)
                if expected_occ is None:
                    return "rejected"
                if row is not None:
                    if row.get("occurrenceId") == expected_occ:
                        if getattr(self, "_open_tool_occurrence_sources", {}).get(tool_id) != (source, identity[0]):
                            return "rejected"
                    else:
                        target_row = unfinished.get(expected_occ) if unfinished is not None else None
                        if not (
                            target_row is not None
                            and (target_row.get("tool") or {}).get("id") == tool_id
                            and (target_row.get("tool") or {}).get("status") in ("running", "unknown")
                        ):
                            target_row = None
                        if (
                            target_row is None
                            and expected_occ not in self._settled_tools
                            and kind in ("TOOL_CALL_ARGS", "TOOL_CALL_END", "TOOL_CALL_RESULT")
                        ):
                            seed_cursor = (
                                getattr(self, "_initial_seed_resume_cursor", None)
                                or getattr(self, "_seed_resume_cursor", None)
                            )
                            seed_id = _recording_cursor_identity(seed_cursor)
                            if (
                                seed_id is not None
                                and seed_id[0] == identity[0]
                                and start_identity[1] <= seed_id[1] < identity[1]
                            ):
                                incoming_name = event.get("toolCallName") or event.get("tool_call_name")
                                stream_event_id = getattr(self, "_last_stream_id", None)
                                target_row = {
                                    "id": expected_occ,
                                    "messageId": None,
                                    "streamEventId": stream_event_id,
                                    "occurrenceId": expected_occ,
                                    "role": "tool",
                                    "from": None,
                                    "when": when_ms,
                                    "text": "",
                                    "tool": {
                                        "id": tool_id,
                                        "name": incoming_name if isinstance(incoming_name, str) and incoming_name else "tool",
                                        "status": "running",
                                        "args": "",
                                        "result": "",
                                    },
                                    "sourceSeq": stream_event_id,
                                }
                                if unfinished is None:
                                    unfinished = self._unfinished_tool_rows = {}
                                _copy_step_marks(target_row, event)
                                unfinished.pop(expected_occ, None)
                                unfinished[expected_occ] = target_row
                                self._prune_unfinished_tools_locked()
                        if target_row is None:
                            return "rejected" if expected_occ in self._settled_tools else "unprojectable"
                        outcome = self._apply_side_channel_tool_locked(
                            kind=kind,
                            tool_id=tool_id,
                            target_row=target_row,
                            expected_occ=expected_occ,
                            event=event,
                            unfinished=unfinished,
                            mutations=mutations,
                            source_event_id=source_event_id,
                        )
                        row = None
                        kind = ""
                occurrence = row.get("occurrenceId") if row is not None else expected_occ
            else:
                occurrence = row.get("occurrenceId") if row is not None else tool_occurrence_id(source, tool_id, identity)
                if row is not None and occurrence is not None and (
                    identity is None or getattr(self, "_open_tool_occurrence_sources", {}).get(tool_id) != (source, identity[0])
                ):
                    return "rejected"

            start_reopen_candidate: dict[str, Any] | None = None
            start_reopen_occ: str | None = None
            if (
                row is None
                and kind == "TOOL_CALL_START"
                and source is not None
                and identity is not None
                and unfinished is not None
            ):
                start_identity = _recording_cursor_identity(raw_start_cursor)
                continuation_occ = (
                    tool_occurrence_id(source, tool_id, start_identity)
                    if (
                        start_identity is not None
                        and start_identity[0] == identity[0]
                        and start_identity[1] <= identity[1]
                    )
                    else None
                )
                if continuation_occ is not None:
                    start_reopen_occ = continuation_occ
                    start_reopen_candidate = unfinished.get(continuation_occ)
                elif raw_start_cursor is None and occurrence is not None:
                    start_reopen_occ = occurrence
                    start_reopen_candidate = unfinished.get(occurrence)
                if not (
                    start_reopen_candidate is not None
                    and (start_reopen_candidate.get("tool") or {}).get("id") == tool_id
                    and (start_reopen_candidate.get("tool") or {}).get("status") in ("running", "unknown")
                ):
                    start_reopen_candidate = None
                    start_reopen_occ = None
            if row is None and kind and identity is not None and closed is not None and (
                closed[:2] == (source, identity[0]) and identity[1] <= closed[2]
            ):
                allow_stamped_reopen = (
                    kind == "TOOL_CALL_START"
                    and start_reopen_candidate is not None
                    and (len(closed) < 4 or closed[3] == start_reopen_occ)
                )
                if not allow_stamped_reopen:
                    return "rejected"
            if (
                row is None
                and kind in ("TOOL_CALL_ARGS", "TOOL_CALL_END", "TOOL_CALL_RESULT")
                and source is not None
                and identity is not None
            ):
                start_identity = _recording_cursor_identity(raw_start_cursor)
                if (
                    start_identity is not None
                    and start_identity[0] == identity[0]
                    and start_identity[1] < identity[1]
                ):
                    expected_occ = tool_occurrence_id(source, tool_id, start_identity)
                    existing = (
                        unfinished.get(expected_occ)
                        if unfinished is not None and expected_occ is not None
                        else None
                    )
                    if (
                        expected_occ is not None
                        and existing is not None
                        and (existing.get("tool") or {}).get("id") == tool_id
                        and (existing.get("tool") or {}).get("status") in ("running", "unknown")
                    ):
                        self._reopen_unfinished_tool_locked(
                            tool_id, existing, source, identity, start_identity=start_identity
                        )
                        row = existing
                    elif expected_occ is not None and expected_occ in self._settled_tools:
                        return "rejected"
                    elif expected_occ is not None:
                        seed_cursor = (
                            getattr(self, "_initial_seed_resume_cursor", None)
                            or getattr(self, "_seed_resume_cursor", None)
                        )
                        seed_id = _recording_cursor_identity(seed_cursor)
                        if (
                            seed_id is not None
                            and seed_id[0] == identity[0]
                            and start_identity[1] <= seed_id[1] < identity[1]
                        ):
                            incoming_name = event.get("toolCallName") or event.get("tool_call_name")
                            stream_event_id = getattr(self, "_last_stream_id", None)
                            row = {
                                "id": expected_occ,
                                "messageId": None,
                                "streamEventId": stream_event_id,
                                "occurrenceId": expected_occ,
                                "role": "tool",
                                "from": None,
                                "when": when_ms,
                                "text": "",
                                "tool": {
                                    "id": tool_id,
                                    "name": incoming_name if isinstance(incoming_name, str) and incoming_name else "tool",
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
                                getattr(self, "_open_tool_occurrence_sources", {}).clear()
                                getattr(self, "_open_tool_max_cursors", {}).clear()
                                getattr(self, "_open_tool_open_cursors", {}).clear()
                            if not hasattr(self, "_open_tool_occurrence_sources"):
                                self._open_tool_occurrence_sources = {}
                            self._open_tool_occurrence_sources[tool_id] = (source, identity[0])
                            if unfinished is None:
                                unfinished = self._unfinished_tool_rows = {}
                            _copy_step_marks(row, event)
                            unfinished.pop(expected_occ, None)
                            unfinished[expected_occ] = row
                            self._prune_unfinished_tools_locked()
                            self._note_open_tool_cursor_locked(tool_id, source, identity)
                            tool_open_cursors = getattr(self, "_open_tool_open_cursors", None)
                            if tool_open_cursors is None:
                                tool_open_cursors = self._open_tool_open_cursors = {}
                            tool_open_cursors[tool_id] = identity
                            self._open_tools[tool_id] = row
                            arg_key = _tool_arg_key(row, tool_id)
                            self._open_tool_arg_chunks[arg_key] = []
                            self._open_tool_arg_chars[arg_key] = 0
                            self._append_event_locked(row, cursor_identity=identity)
                            cold_materialized = True
            if kind == "TOOL_CALL_START":
                if row is not None:
                    # Duplicate START for an already-open call — the claude
                    # harness emits a second placeholder START ("tool") right
                    # before RESULT. ONE row per call: upgrade the name if the
                    # new one is real, never append a second row (that
                    # orphaned the first as an eternal "running" chip).
                    self._note_open_tool_cursor_locked(tool_id, source, identity)
                    if _upgrade_tool_name(row, event):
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
                    if start_reopen_candidate is not None:
                        stream_event_id = getattr(self, "_last_stream_id", None)
                        self._reopen_unfinished_tool_locked(
                            tool_id, start_reopen_candidate, source, identity,
                            start_identity=start_identity if start_identity is not None else identity,
                        )
                        _upgrade_tool_name(start_reopen_candidate, event)
                        start_reopen_candidate["tool"]["status"] = "running"
                        if _is_newer_stream_seq(stream_event_id, start_reopen_candidate.get("sourceSeq")):
                            start_reopen_candidate["sourceSeq"] = stream_event_id
                        if _is_newer_stream_seq(stream_event_id, start_reopen_candidate.get("streamEventId")):
                            start_reopen_candidate["streamEventId"] = stream_event_id
                        mutations.append(
                            {
                                "op": "upsert",
                                "row": _snapshot_row(start_reopen_candidate),
                                "sourceEventId": source_event_id,
                                "sourceSeq": stream_event_id,
                            }
                        )
                    else:
                        if raw_start_cursor is not None and _recording_cursor_identity(raw_start_cursor) != identity:
                            return "rejected"
                        if (occurrence or tool_id) in self._settled_tools:
                            # Placeholder START after RUN_FINISHED already settled this
                            # call — a second row here duplicates the id downstream.
                            return "rejected"
                        name = event.get("toolCallName") or event.get("tool_call_name")
                        stream_event_id = getattr(self, "_last_stream_id", None)
                        row = {
                            "id": occurrence or f"tool:{tool_id}",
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
                        if aliases := item_aliases(event):
                            row["aliases"] = aliases
                        _copy_step_marks(row, event)
                        if len(self._open_tools) > 256:
                            self._open_tools.clear()
                            self._open_tool_arg_chunks.clear()
                            self._open_tool_arg_chars.clear()
                            getattr(self, "_open_tool_occurrence_sources", {}).clear()
                            getattr(self, "_open_tool_max_cursors", {}).clear()
                            getattr(self, "_open_tool_open_cursors", {}).clear()
                        if occurrence is not None:
                            row["occurrenceId"] = occurrence
                            if not hasattr(self, "_open_tool_occurrence_sources"):
                                self._open_tool_occurrence_sources = {}
                            self._open_tool_occurrence_sources[tool_id] = (source, identity[0])
                            if source is not None and identity is not None:
                                if unfinished is None:
                                    unfinished = self._unfinished_tool_rows = {}
                                unfinished.pop(occurrence, None)
                                unfinished[occurrence] = row
                                self._prune_unfinished_tools_locked()
                                self._note_open_tool_cursor_locked(tool_id, source, identity)
                        tool_open_cursors = getattr(self, "_open_tool_open_cursors", None)
                        if tool_open_cursors is None:
                            tool_open_cursors = self._open_tool_open_cursors = {}
                        tool_open_cursors[tool_id] = identity
                        self._open_tools[tool_id] = row
                        arg_key = _tool_arg_key(row, tool_id)
                        self._open_tool_arg_chunks[arg_key] = []
                        self._open_tool_arg_chars[arg_key] = 0
                        self._append_event_locked(row, cursor_identity=identity)
                        mutations.append(
                            {
                                "op": "upsert",
                                "row": _snapshot_row(row),
                                "sourceEventId": source_event_id,
                                "sourceSeq": stream_event_id,
                            }
                        )
            elif kind and row is None:
                if raw_start_cursor is not None:
                    return "unprojectable"
                same_boot_closed = (
                    closed is not None
                    and (identity is None or closed[:2] == (source, identity[0]))
                )
                settled_on_reader = (
                    same_boot_closed
                    or tool_id in self._settled_tools
                    or f"tool:{tool_id}" in self._settled_tools
                )
                return "rejected" if settled_on_reader else "unprojectable"
            elif kind == "TOOL_CALL_ARGS":
                self._note_open_tool_cursor_locked(tool_id, source, identity)
                name_upgraded = _upgrade_tool_name(row, event)
                delta = event.get("delta")
                arg_key = _tool_arg_key(row, tool_id)
                chunks = self._open_tool_arg_chunks.setdefault(arg_key, [])
                snapshot_args = False
                projected = ""
                replaced = False
                if isinstance(delta, str):
                    snapshot_args = event.get("append") is False
                    if snapshot_args:
                        chunks.clear()
                        self._open_tool_arg_chars[arg_key] = 0
                    projected, total, replaced = _bounded_delta(
                        chunks,
                        delta,
                        self._open_tool_arg_chars.get(arg_key, 0),
                        TOOL_FIELD_PREVIEW_CHARS,
                    )
                    self._open_tool_arg_chars[arg_key] = total
                    if projected:
                        if replaced:
                            chunks[:] = [projected]
                        else:
                            chunks.append(projected)
                row["sourceSeq"] = getattr(self, "_last_stream_id", None)
                if cold_materialized or snapshot_args or (projected and replaced) or name_upgraded:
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
                            "rowId": row["id"],
                            "delta": projected,
                            "sourceEventId": source_event_id,
                            "sourceSeq": getattr(
                                self, "_last_stream_id", None
                            ),
                        }
                    )
            elif kind in ("TOOL_CALL_END", "TOOL_CALL_RESULT"):
                self._note_open_tool_cursor_locked(tool_id, source, identity)
                _upgrade_tool_name(row, event)
                prev_status = row["tool"]["status"]
                row["tool"]["status"] = _tool_outcome(event, prev_status)
                if prev_status != "running" and row["tool"]["status"] == "running":
                    tool_open_cursors = getattr(self, "_open_tool_open_cursors", None)
                    if tool_open_cursors is None:
                        tool_open_cursors = self._open_tool_open_cursors = {}
                    tool_open_cursors[tool_id] = identity
                content = event.get("content")
                if isinstance(content, str):
                    row["tool"]["result"] = bounded_text(
                        (row["tool"]["result"] if event.get("append") is True else "") + content, TOOL_FIELD_PREVIEW_CHARS
                    )
                if _is_stopped_tool_output(row["tool"]["result"]):
                    row["tool"]["status"] = "stopped"
                    row["tool"]["result"] = ""
                elif row["tool"]["status"] == "stopped" and _is_stopped_tool_output(row["tool"]["result"], in_stopped_turn=True):
                    row["tool"]["result"] = ""
                arg_key = _tool_arg_key(row, tool_id)
                row["tool"]["args"] = "".join(
                    self._open_tool_arg_chunks.get(arg_key, [])
                )
                row["sourceSeq"] = getattr(self, "_last_stream_id", None)
                if row["tool"]["status"] in ("done", "error", "stopped"):
                    occ_id = row.get("occurrenceId")
                    if unfinished is not None and isinstance(occ_id, str) and occ_id:
                        unfinished.pop(occ_id, None)
                # Keep the id mapped until RUN_FINISHED: the claude harness
                # sometimes emits its placeholder START ("tool") AFTER the
                # RESULT — popping here let that late START mint a phantom
                # second chip.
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
        return outcome

    def _close_tool_occurrence(self, tool_id, row, event) -> None:
        bound = getattr(self, "_open_tool_occurrence_sources", {}).pop(tool_id, None)
        max_cursor = getattr(self, "_open_tool_max_cursors", {}).pop(tool_id, None)
        getattr(self, "_open_tool_open_cursors", {}).pop(tool_id, None)
        raw_cursor = event.get("cursor")
        identity = _recording_cursor_identity(raw_cursor)
        source = getattr(self, "_live_source_bound", None)
        if not row.get("occurrenceId"):
            return
        if raw_cursor is None:
            if (
                max_cursor is None
                or max_cursor[0] != source
                or bound != max_cursor[:2]
            ):
                return
            closed_entry = (*max_cursor, row.get("occurrenceId"))
        else:
            if (
                identity is None
                or event.get("epoch") != identity[0]
                or bound != (source, identity[0])
            ):
                return
            max_seq = (
                max(identity[1], max_cursor[2])
                if max_cursor is not None and max_cursor[:2] == (source, identity[0])
                else identity[1]
            )
            closed_entry = (source, identity[0], max_seq, row.get("occurrenceId"))
        closed = getattr(self, "_closed_tool_sources", None)
        if closed is None:
            closed = self._closed_tool_sources = {}
        closed.pop(tool_id, None)
        closed[tool_id] = closed_entry
        while len(closed) > _SETTLED_ID_LIMIT:
            closed.pop(next(iter(closed)))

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
                    self._stall_recording("PACT recording turn overflow; predecessor retained")
                    return
                pending[row_id] = snapshot

    def _flush_record_batch(self) -> None:
        recorder = self._recorder
        pending = getattr(self, "_pending_record_rows", None)
        if recorder is None or self._recording_stalled:
            return
        turns = self._pending_record_turns
        if pending:
            try:
                rows = bounded_turn_rows(list(pending.values()))
                transition = getattr(self, "_recording_restart", None)
                if transition is not None:
                    marker = validate_recording_gap({"schema": "lens.recording.gap.v1",
                        "reason": "boot_mismatch", "previous_boot": transition["previous_boot"],
                        "new_boot": transition["new_boot"], "previous_receipt": transition["previous_receipt"],
                        "first_observed_cursor": transition["first_observed_cursor"]})
                    rows[0]["recording_gap"] = marker
            except ValueError:
                self._stall_recording("PACT recording rejected completed turn; predecessor retained")
                return
            batch = (rows, getattr(
                self, "_recording_stream_cursor", getattr(self, "_last_stream_id", None)
            ))
            if transition is not None:
                if transition["batch"] is not None and transition["batch"] != batch:
                    self._stall_recording("Nexus recording gap batch changed during replay")
                    return
                transition["batch"] = deepcopy(batch)
            admitted = getattr(self, "_recording_admitted_batches", set())
            if batch not in turns and _recording_batch_key(batch) not in admitted:
                if len(turns) >= _PENDING_RECORD_TURN_LIMIT:
                    self._stall_recording("PACT recording backlog overflow; predecessors retained")
                    return
                turns.append(batch)
            pending.clear()
        self._drain_record_turns()

    def _refresh_recording_committed_checkpoint(self) -> Any:
        recorder = self._recorder
        if recorder is None:
            return None
        checkpoint = getattr(self, "_recording_committed_checkpoint", _CHECKPOINT_UNREAD)
        if checkpoint is not _CHECKPOINT_UNREAD and not getattr(self, "_recording_receipt_dirty", False):
            return checkpoint
        if callable(getattr(recorder, "recording_state", None)):
            state = recorder.recording_state(self.name)
            if isinstance(state, dict) and state.get("ready") is True:
                receipt = state.get("receipt")
                if isinstance(receipt, dict):
                    checkpoint = receipt.get("checkpoint")
                elif receipt is None:
                    checkpoint = None
                self._recording_committed_checkpoint = checkpoint
                self._recording_receipt_dirty = False
                return None if checkpoint is _CHECKPOINT_UNREAD else checkpoint
            return None if checkpoint is _CHECKPOINT_UNREAD else checkpoint
        if callable(getattr(recorder, "cursor", None)):
            checkpoint = recorder.cursor(self.name)
            self._recording_committed_checkpoint = checkpoint
            self._recording_receipt_dirty = False
            return checkpoint
        return None if checkpoint is _CHECKPOINT_UNREAD else checkpoint

    def _update_recording_carried_tools(self, turn: "_RecordingTurn") -> None:
        carried = getattr(self, "_recording_carried_tools", None)
        if carried is None:
            carried = self._recording_carried_tools = {}
        bound_source = getattr(self, "_recording_bound", None)
        for row_id, row in turn.rows.items():
            if row.get("role") != "tool":
                continue
            occ_id = row.get("occurrenceId")
            if not isinstance(occ_id, str) or not occ_id:
                continue
            tool = row.get("tool") or {}
            status = tool.get("status")
            if status in ("done", "error", "stopped"):
                carried.pop(occ_id, None)
            elif status in ("running", "unknown"):
                start_id = turn.tool_start_identities.get(row_id)
                if start_id is None and occ_id in carried:
                    start_id = carried[occ_id].get("start_identity")
                if bound_source is not None and start_id is not None:
                    carried.pop(occ_id, None)
                    carried[occ_id] = {
                        "occurrence_id": occ_id,
                        "tool_id": tool.get("id"),
                        "name": tool.get("name") or "tool",
                        "args": tool.get("args") or "",
                        "result": str(tool.get("result") or ""),
                        "when": row.get("when") or 0,
                        "start_identity": start_id,
                        "source": bound_source,
                    }
                    while len(carried) > _SETTLED_ID_LIMIT:
                        carried.pop(next(iter(carried)))

    def _consume_recording_event(self, event: dict[str, Any]) -> None:
        """Data-only reconstruction, deliberately before all display dedupe."""
        if self._recorder is None or self._recording_stalled or "t" in event:
            return
        turn = getattr(self, "_recording_turn", None)
        if turn is None:
            turn = self._recording_turn = _RecordingTurn()
        try:
            bound_source = getattr(self, "_recording_bound", None)
            carried_tools = getattr(self, "_recording_carried_tools", None)
            receipt_checkpoint = None
            if (
                bound_source is not None
                and event.get("type") in ("TOOL_CALL_ARGS", "TOOL_CALL_END", "TOOL_CALL_RESULT")
                and event.get("toolCallStartCursor") is not None
            ):
                receipt_checkpoint = self._refresh_recording_committed_checkpoint()
            settled, terminal = turn.consume(
                event,
                source=bound_source,
                carried_tools=carried_tools,
                receipt_checkpoint=receipt_checkpoint,
            )
            witness = getattr(self, "_recording_partial_witness", None)
            if witness is not None:
                witness["remaining"].discard(_recording_frame_key(event))
                identity = _recording_cursor_identity(event.get("cursor"))
                if terminal and identity is not None and witness["cursor"] is not None:
                    if identity[0] != witness["cursor"][0]:
                        raise ValueError("partial witness changed boot")
                    if identity[1] >= witness["cursor"][1]:
                        if witness["remaining"]:
                            raise ValueError("terminal replay did not cover the prior partial")
                        self._recording_partial_witness = None
            self._record_settled(settled)
        except (ValueError, TypeError, OverflowError, RuntimeError):
            self._stall_recording("PACT recording projection unavailable; predecessor retained")
            return
        if terminal and not self._recording_stalled:
            # Completion order can differ from source row order (for example,
            # a tool finishes before the surrounding assistant message).
            pending = self._pending_record_rows
            self._pending_record_rows = {
                row["id"]: pending[row["id"]]
                for row in turn.rows.values()
                if row["id"] in pending
            }
            self._flush_record_batch()
            if not self._recording_stalled:
                self._update_recording_carried_tools(turn)
                self._recording_turn = _RecordingTurn()

    def _capture_recording_cursor(self, event: dict[str, Any]) -> None:
        if self._recorder is None or self._recording_stalled:
            return
        legacy = getattr(self, "_recording_legacy_fixture", False)
        if event.get("t") == "session.bound":
            expected = (
                getattr(self, "expected_agent_id", None),
                getattr(self, "expected_session_id", None),
            )
            if not legacy and (
                not all(isinstance(value, str) and value.strip() for value in expected)
                or (event.get("agentId"), event.get("sessionId")) != expected
            ):
                self._stall_recording("Nexus recording requires exact captured session binding")
            else:
                if self._bind_recording_source():
                    self._recording_bound = _occurrence_source_tuple(
                        self._base_url,
                        expected[0],
                        expected[1],
                        getattr(self, "expected_node", None),
                    )
            return
        if event.get("type") not in {
            "TEXT_MESSAGE_START", "TEXT_MESSAGE_CONTENT", "TEXT_MESSAGE_END",
            "REASONING_MESSAGE_START", "REASONING_MESSAGE_CONTENT", "REASONING_MESSAGE_END",
            "TOOL_CALL_START", "TOOL_CALL_ARGS", "TOOL_CALL_END", "TOOL_CALL_RESULT",
            "RUN_STARTED", "RUN_FINISHED", "RUN_ERROR",
        }:
            return
        exp_agent = getattr(self, "expected_agent_id", None)
        exp_session = getattr(self, "expected_session_id", None)
        expected_rec = (
            _occurrence_source_tuple(
                self._base_url,
                exp_agent,
                exp_session,
                getattr(self, "expected_node", None),
            )
            if exp_agent and exp_session
            else (self._base_url, exp_agent, exp_session)
        )
        if not legacy and getattr(self, "_recording_bound", None) != expected_rec:
            self._stall_recording("Nexus recording has no verified socket binding")
            return
        if not legacy and any(
            key in event and event[key] != expected
            for key, expected in (
                ("agentId", self.expected_agent_id),
                ("sessionId", self.expected_session_id),
            )
        ):
            self._stall_recording("Nexus recording frame has foreign session binding")
            return
        epoch = event.get("epoch")
        cursor = event.get("cursor")
        prior_epoch = getattr(self, "_recording_epoch", None)
        if legacy and cursor is None and epoch is None and prior_epoch is None:
            if isinstance(event.get("streamEventId"), (str, int)):
                self._recording_stream_cursor = str(event["streamEventId"])
            return  # Legacy fixture/source path; not cross-boot continuity proof.
        identity = _recording_cursor_identity(cursor)
        if identity is None or epoch != identity[0]:
            self._stall_recording("Nexus recording cursor metadata is incomplete")
            return
        if prior_epoch is not None and epoch != prior_epoch:
            self._stall_recording("Nexus recording continuity unavailable: boot_mismatch")
            return
        self._recording_epoch = epoch
        self._recording_stream_cursor = cursor

    def _bind_recording_source(self) -> bool:
        """Bind recorder storage from captured identity, never a received name."""
        if getattr(self, "_recording_legacy_fixture", False):
            return True
        source = (
            self._base_url,
            getattr(self, "expected_agent_id", None),
            getattr(self, "expected_session_id", None),
        )
        if not all(isinstance(value, str) and value.strip() for value in source):
            self._stall_recording("Nexus recording requires exact captured source identity")
            return False
        bind_source = getattr(self._recorder, "bind_source", None)
        if not callable(bind_source):
            self._stall_recording("PACT recorder lacks exact source binding")
            return False
        try:
            bind_source(self.name, *source)
        except Exception:  # noqa: BLE001 — source conflict never rebinds storage
            self._stall_recording("PACT recorder rejected captured source binding")
            return False
        return True

    def _stall_recording(self, detail: str) -> None:
        if self._recorder is None or self._recording_stalled:
            return
        self._recording_stalled = True
        logger.error("pact recording stopped for %s: %s", self.name, detail)
        report_failure = getattr(self._recorder, "report_failure", None)
        if callable(report_failure):
            try:
                report_failure(self.name, detail)
            except Exception:  # noqa: BLE001 — keep the live lane independent
                logger.error("pact recording failure notification failed for %s", self.name)

    def _drain_record_turns(self) -> None:
        recorder = self._recorder
        turns = self._pending_record_turns
        if recorder is None or self._recording_stalled:
            return
        transition = getattr(self, "_recording_restart", None)
        if (transition is not None and transition["previous_receipt"] is not None
                and (transition["anchor_required"] or not getattr(self, "_recording_source_ready", False))):
            return
        while turns:
            rows, cursor = turns[0]
            try:
                record_batch = getattr(recorder, "record_batch", None)
                if not callable(record_batch):
                    self._stall_recording("PACT recorder lacks completed-batch admission")
                    return
                admitted = record_batch(self.name, rows, cursor=cursor)
                if admitted is False:
                    return  # Unadmitted A stays ahead of every successor.
                if admitted is not True:
                    self._stall_recording("PACT recorder returned unknown batch admission")
                    return  # No blind retry of a possibly accepted handoff.
            except Exception:  # noqa: BLE001 — admission may have happened
                self._stall_recording("PACT recorder batch handoff outcome is unknown")
                return
            # Admission transfers retention responsibility, not durable truth.
            # Only a native receipt may advance the recorder's checkpoint.
            self._recording_receipt_dirty = True
            admitted_batches = getattr(self, "_recording_admitted_batches", None)
            if admitted_batches is None:
                admitted_batches = self._recording_admitted_batches = set()
            _bounded_add(admitted_batches, _recording_batch_key((rows, cursor)), _SEMANTIC_REPLAY_LIMIT)
            transition = getattr(self, "_recording_restart", None)
            if transition is not None and transition["batch"] == (rows, cursor):
                transition["admitted"] = True
            turns.popleft()


class _RecordingTurn:
    """Bounded, replayable row projection with no UI or execution authority."""

    def __init__(self) -> None:
        self.rows: dict[str, dict[str, Any]] = {}
        self.chunks: dict[str, list[str]] = {}
        self.chars: dict[str, int] = {}
        self.settled: set[str] = set()
        self.semantic: set[str] = set()
        self.seen: set[str] = set()
        self.evidence: set[str] = set()
        self.stream_id: str | None = None
        self.open_text: dict[str, str] = {}
        self.closed_text: dict[str, tuple[str, int]] = {}
        self.tool_rows: dict[str, str] = {}
        self.continuation_rows: dict[str, str] = {}
        self.carried_row_ids: set[str] = set()
        self.hot_carried_row_ids: set[str] = set()
        self.row_args_mode: dict[str, str] = {}
        self.row_result_mode: dict[str, str] = {}
        self.tool_start_identities: dict[str, tuple[str, int]] = {}
        self.started = False

    def _settle(self, row_id: str) -> list[dict[str, Any]]:
        row = self.rows[row_id]
        if row.get("role") == "tool":
            # A partial result settles a snapshot, not the native call. Later
            # argument snapshots must be reflected in every subsequent handoff.
            row["tool"]["args"] = "".join(self.chunks[row_id])
            if row_id in self.carried_row_ids:
                row["toolArgsMode"] = self.row_args_mode.get(row_id, "none")
                row["toolResultMode"] = self.row_result_mode.get(row_id, "none")
        if row_id in self.settled:
            return [row] if row.get("role") == "tool" else []
        self.settled.add(row_id)
        if row.get("role") != "tool":
            row["text"] = "".join(self.chunks[row_id])
        return [row]

    def consume(
        self,
        event: dict[str, Any],
        *,
        source=None,
        carried_tools: dict[str, dict[str, Any]] | None = None,
        receipt_checkpoint: str | None = None,
    ) -> tuple[list[dict[str, Any]], bool]:
        kind = event.get("type")
        channel = "reasoning" if str(kind).startswith("REASONING_MESSAGE") else event.get("channel")
        channel = channel if isinstance(channel, str) else None
        kind = str(kind).replace("REASONING_MESSAGE", "TEXT_MESSAGE")
        terminal = kind in ("RUN_FINISHED", "RUN_ERROR")
        text = kind in ("TEXT_MESSAGE_START", "TEXT_MESSAGE_CONTENT", "TEXT_MESSAGE_END")
        tool = kind in ("TOOL_CALL_START", "TOOL_CALL_ARGS", "TOOL_CALL_END", "TOOL_CALL_RESULT")
        if not (text or tool or terminal or kind == "RUN_STARTED"):
            return [], False
        evidence = _recording_frame_key(event)
        if evidence not in self.evidence and len(self.evidence) >= _SEEN_EVENT_LIMIT:
            raise ValueError("recording evidence budget exhausted")
        self.evidence.add(evidence)
        if kind == "RUN_STARTED":
            self.started = True
            return [], False
        event_key = _event_dedupe_key(event)
        if event_key is not None:
            if event_key in self.seen:
                return [], False
            if len(self.seen) >= _SEEN_EVENT_LIMIT:
                raise ValueError("recording event budget exhausted")
            self.seen.add(event_key)
        stream_id = event.get("streamEventId")
        if isinstance(stream_id, (int, str)):
            self.stream_id = str(stream_id)
        if terminal:
            settled = []
            for row_id, row in self.rows.items():
                if row.get("role") == "tool" and row["tool"]["status"] == "running":
                    row["tool"]["status"] = "unknown"
                settled.extend(self._settle(row_id))
            return settled, True
        source_id = (
            event.get("messageId") or event.get("message_id") if text
            else event.get("toolCallId") or event.get("tool_call_id")
        )
        if not isinstance(source_id, str) or not source_id or len(source_id) > 4096:
            raise ValueError("recording row identity missing or oversized")
        identity = _recording_cursor_identity(event.get("cursor"))
        if identity is not None and "epoch" in event and event.get("epoch") != identity[0]:
            raise ValueError("recording frame epoch mismatch")
        occurrence = None
        bracket_key = (source_id, channel)
        is_continuation = False
        start_identity: tuple[str, int] | None = None
        carried_entry: dict[str, Any] | None = None
        if text:
            row_id = self.open_text.get(bracket_key)
            if row_id is None:
                closed = self.closed_text.get(bracket_key)
                if identity is not None and closed is not None and (
                    identity[0] == closed[0] and identity[1] <= closed[1]
                ):
                    return [], False
                occurrence = text_occurrence_id(
                    source, source_id, identity,
                    channel=channel, origin_channel="user" if event.get("role") == "user" else channel,
                    origin=event.get("nexusMessageOrigin"),
                )
                row_id = occurrence or source_id
        else:
            raw_start_cursor = event.get("toolCallStartCursor")
            if raw_start_cursor is not None:
                start_identity = _recording_cursor_identity(raw_start_cursor)
                if source is None or identity is None or start_identity is None:
                    raise ValueError("recording toolCallStartCursor metadata invalid")
                if event.get("epoch") != identity[0] or start_identity[0] != identity[0]:
                    raise ValueError("recording toolCallStartCursor boot mismatch")
                if kind == "TOOL_CALL_START":
                    if start_identity[1] > identity[1]:
                        raise ValueError("recording toolCallStartCursor ahead of START")
                elif start_identity[1] >= identity[1]:
                    raise ValueError("recording toolCallStartCursor not before continuation")
                expected_occ = tool_occurrence_id(source, source_id, start_identity)
                if expected_occ is None:
                    raise ValueError("recording toolCallStartCursor lacks bound occurrence")
                in_turn_row_id = self.tool_rows.get(source_id)
                if (
                    in_turn_row_id is not None
                    and self.rows.get(in_turn_row_id, {}).get("occurrenceId") == expected_occ
                ):
                    row_id = in_turn_row_id
                    occurrence = expected_occ
                elif expected_occ in self.continuation_rows:
                    row_id = self.continuation_rows[expected_occ]
                    occurrence = expected_occ
                    is_continuation = True
                elif kind == "TOOL_CALL_START":
                    row_id = expected_occ
                    occurrence = expected_occ
                else:
                    candidate = (
                        carried_tools.get(expected_occ)
                        if isinstance(carried_tools, dict)
                        else None
                    )
                    carried_ok = (
                        candidate is not None
                        and candidate.get("source") == source
                        and candidate.get("tool_id") == source_id
                        and candidate.get("start_identity") == start_identity
                    )
                    receipt_id = _recording_cursor_identity(receipt_checkpoint)
                    receipt_ok = (
                        receipt_id is not None
                        and receipt_id[0] == identity[0]
                        and start_identity[1] <= receipt_id[1] < identity[1]
                    )
                    if not (carried_ok or receipt_ok):
                        raise ValueError("recording continuation lacks carried or receipt proof")
                    if carried_ok:
                        carried_entry = candidate
                    is_continuation = True
                    occurrence = expected_occ
                    row_id = f"{expected_occ}:cont:{identity[0]}:{identity[1]}"
            else:
                row_id = self.tool_rows.get(source_id)
                if row_id is None:
                    occurrence = tool_occurrence_id(source, source_id, identity)
                    row_id = occurrence or f"tool:{source_id}"
        row = self.rows.get(row_id)
        if row_id in self.settled and text:
            return [], False
        if row is None:
            if not is_continuation and kind in ("TEXT_MESSAGE_END", "TOOL_CALL_ARGS", "TOOL_CALL_END", "TOOL_CALL_RESULT"):
                raise ValueError("recording replay starts inside an incomplete row")
            if len(self.rows) >= MAX_TURN_ROWS:
                raise ValueError("recording row budget exhausted")
            parsed_when = _agui_event_created_at_ms(event)
            # Unknown source time is explicitly unknown, never receive time.
            when_ms = parsed_when if parsed_when is not None else 0
            if is_continuation and carried_entry is not None and carried_entry.get("when"):
                when_ms = int(carried_entry["when"])
            row = {
                "id": row_id, "messageId": source_id if text else None,
                "streamEventId": self.stream_id,
                "role": ("operator" if event.get("role") == "user" else "agent") if text else "tool",
                "from": event.get("from") if text else None,
                "when": when_ms, "text": "", "sourceSeq": self.stream_id,
            }
            if occurrence is not None:
                row["occurrenceId"] = occurrence
            if channel == "reasoning":
                row["channel"] = "reasoning"
            _copy_row_origin_marks(row, event)
            _copy_step_marks(row, event)
            if text:
                row.update(mid=source_id, sid=self.stream_id)
                self.open_text[bracket_key] = row_id
                initial_args = ""
            elif is_continuation:
                initial_name = (
                    event.get("toolCallName")
                    or event.get("tool_call_name")
                    or (carried_entry.get("name") if carried_entry is not None else None)
                    or "tool"
                )
                initial_args = (carried_entry.get("args") or "") if carried_entry is not None else ""
                initial_result = (
                    str(carried_entry.get("result") or "")
                    if carried_entry is not None
                    else ""
                )
                self.continuation_rows[occurrence] = row_id
                self.carried_row_ids.add(row_id)
                if carried_entry is not None:
                    self.hot_carried_row_ids.add(row_id)
                self.row_args_mode[row_id] = "none"
                self.row_result_mode[row_id] = "none"
                if start_identity is not None:
                    self.tool_start_identities[row_id] = start_identity
                row["tool"] = {
                    "id": source_id,
                    "name": initial_name,
                    "status": "running", "args": "", "result": initial_result,
                }
            else:
                self.tool_rows[source_id] = row_id
                if (start_identity or identity) is not None:
                    self.tool_start_identities[row_id] = start_identity or identity
                initial_args = ""
                row["tool"] = {
                    "id": source_id,
                    "name": event.get("toolCallName") or event.get("tool_call_name") or "tool",
                    "status": "running", "args": "", "result": "",
                }
            self.rows[row_id] = row = bounded_row(row)
            self.chunks[row_id] = [initial_args] if initial_args else []
            self.chars[row_id] = len(initial_args)
        if not text:
            _upgrade_tool_name(row, event, max_len=4096)
        if kind in ("TEXT_MESSAGE_CONTENT", "TOOL_CALL_ARGS"):
            delta = event.get("delta", event.get("text") if text else None)
            if isinstance(delta, str):
                chunks = self.chunks[row_id]
                if not text and event.get("append") is False:
                    chunks.clear()
                    self.chars[row_id] = 0
                if not text and row_id in self.carried_row_ids:
                    if event.get("append") is False or row_id in self.hot_carried_row_ids:
                        self.row_args_mode[row_id] = "replace"
                    elif self.row_args_mode.get(row_id, "none") == "none":
                        self.row_args_mode[row_id] = "append"
                projected, total, replaced = _bounded_delta(
                    chunks, delta, self.chars[row_id],
                    TEXT_PREVIEW_CHARS if text else TOOL_FIELD_PREVIEW_CHARS,
                )
                if replaced:
                    chunks[:] = [projected]
                elif projected:
                    chunks.append(projected)
                self.chars[row_id] = total
                row["sourceSeq"] = self.stream_id
        elif kind == "TOOL_CALL_START":
            _upgrade_tool_name(row, event, max_len=4096)
        elif kind in ("TOOL_CALL_RESULT", "TOOL_CALL_END"):
            row["tool"]["status"] = _tool_outcome(event, row["tool"]["status"])
            content = event.get("content")
            if isinstance(content, str):
                if event.get("append") is True:
                    row["tool"]["result"] = bounded_text(
                        row["tool"]["result"] + content, TOOL_FIELD_PREVIEW_CHARS
                    )
                    if row_id in self.carried_row_ids:
                        if row_id in self.hot_carried_row_ids:
                            self.row_result_mode[row_id] = "replace"
                        elif self.row_result_mode.get(row_id, "none") == "none":
                            self.row_result_mode[row_id] = "append"
                else:
                    row["tool"]["result"] = bounded_text(content, TOOL_FIELD_PREVIEW_CHARS)
                    if row_id in self.carried_row_ids:
                        self.row_result_mode[row_id] = "replace"
            if _is_stopped_tool_output(row["tool"]["result"]):
                row["tool"]["status"] = "stopped"
                row["tool"]["result"] = ""
            elif row["tool"]["status"] == "stopped" and _is_stopped_tool_output(row["tool"]["result"], in_stopped_turn=True):
                row["tool"]["result"] = ""
            row["sourceSeq"] = self.stream_id
            settled = self._settle(row_id)
            standalone_terminal = (
                row_id in self.carried_row_ids
                and row["tool"]["status"] in ("done", "error", "stopped")
                and not self.open_text
                and all(rid in self.carried_row_ids for rid in self.rows)
                and not any(
                    other_id != row_id
                    and other_row.get("role") == "tool"
                    and (other_row.get("tool") or {}).get("status") == "running"
                    for other_id, other_row in self.rows.items()
                )
            )
            return settled, standalone_terminal
        elif kind == "TEXT_MESSAGE_END":
            self.open_text.pop(bracket_key, None)
            if identity is not None:
                self.closed_text[bracket_key] = identity
            return self._settle(row_id), False
        return [], False


def _upgrade_tool_name(
    row: dict[str, Any], event: dict[str, Any], *, max_len: int | None = None
) -> bool:
    """Upgrade a generic placeholder tool name when an event provides a real one."""
    name = event.get("toolCallName") or event.get("tool_call_name")
    if (
        isinstance(name, str)
        and name
        and name != "tool"
        and row["tool"].get("name") in ("tool", "")
    ):
        row["tool"]["name"] = bounded_text(name, max_len) if max_len is not None else name
        return True
    return False


def _is_newer_stream_seq(candidate: Any, current: Any) -> bool:
    if candidate is None:
        return False
    if current is None:
        return True
    cand_int = _parse_positive_int_seq(candidate)
    curr_int = _parse_positive_int_seq(current)
    if cand_int is not None and curr_int is not None:
        return cand_int > curr_int
    return False


_CLAUDE_STOPPED_WHILE_RUNNING_RE = re.compile(
    r"^\s*The user doesn't want to proceed with this tool use\b[\s\S]*\bstopped while running\b",
    re.IGNORECASE,
)
_HARNESS_STOPPED_TOOL_RE = re.compile(
    r"^\s*(?:The user doesn't want to proceed with this tool use\b|User rejected tool use\b|Tool use was cancelled\b|Tool execution aborted\b)",
    re.IGNORECASE,
)


def _is_stopped_tool_output(content: Any, *, in_stopped_turn: bool = False) -> bool:
    if not isinstance(content, str):
        return False
    trimmed = content.strip()
    if not trimmed:
        return False
    if _CLAUDE_STOPPED_WHILE_RUNNING_RE.search(trimmed):
        return True
    return in_stopped_turn and bool(_HARNESS_STOPPED_TOOL_RE.search(trimmed))


def _tool_outcome(event: dict[str, Any], previous: str = "running") -> str:
    if _is_stopped_tool_output(event.get("content")):
        return "stopped"
    status = event.get("status")
    if status is not None and not isinstance(status, str):
        return previous if previous in {"done", "error", "stopped"} else "unknown"
    if status in {"stopped", "interrupted"}:
        return "stopped"
    if status in {"error", "failed", "cancelled", "canceled"}:
        return "error"
    if status in {"in_progress", "running", "pending"}:
        return "running"
    if status in {"completed", "done", "success"}:
        return "done"
    if status is None and event.get("type") == "TOOL_CALL_RESULT":
        return "done"  # Legacy result-only contract; END alone is not a result.
    return previous if previous in {"done", "error", "stopped"} else "unknown"


def _recording_batch_key(batch: tuple[list[dict[str, Any]], str | None]) -> str:
    digest = hashlib.sha256()
    for chunk in json.JSONEncoder(sort_keys=True, separators=(",", ":")).iterencode(batch):
        digest.update(chunk.encode("utf-8"))
    return digest.hexdigest()


def _recording_frame_key(event: dict[str, Any]) -> str:
    return hashlib.sha256(json.dumps(event, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def _non_negative_int(value: Any, default: int = 0) -> int:
    try:
        parsed = int(value)
    except (TypeError, ValueError):
        return default
    return parsed if parsed >= 0 else default


def _bounded_error_reason(value: Any) -> bool:
    return (
        isinstance(value, str)
        and 0 < len(value) <= 64
        and value.isascii()
        and value.isprintable()
    )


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
        **({"nativeQueued": True} if state == "completed" and value.get("nativeQueued") is True else {}),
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
        **({"errorCode": value["errorCode"]} if type(value.get("errorCode")) is int and -2147483648 <= value["errorCode"] <= 2147483647 else {}),
        **({"correlationOwned": value["correlationOwned"]} if type(value.get("correlationOwned")) is bool else {}),
        # the structured terminal reason comes only from this frame,
        # never from a remembered command, and is dropped when malformed.
        **(
            {"errorReason": value["errorReason"]}
            if _bounded_error_reason(value.get("errorReason"))
            else {}
        ),
        **(
            {"error": bounded_text(error, TOOL_FIELD_PREVIEW_CHARS)}
            if isinstance(error, str) and error
            else {}
        ),
    }


def _is_valid_nonneg_wire_int(value: Any) -> bool:
    return type(value) is int and 0 <= value <= 9007199254740991


def _validate_raw_queue_command(raw: Any) -> bool:
    if not isinstance(raw, dict):
        return False
    command_id = raw.get("commandId")
    state = raw.get("state")
    if not isinstance(command_id, str) or not command_id:
        return False
    if state not in (
        "queued",
        "claimed",
        "started",
        "completed",
        "failed",
        "cancelled",
    ):
        return False
    for key in ("seq", "sequence", "revision"):
        if key in raw and raw[key] is not None and not _is_valid_nonneg_wire_int(raw[key]):
            return False
    return True


def _validate_raw_queue_membership(value: dict[str, Any]) -> bool:
    if not _is_valid_nonneg_wire_int(value.get("seq")):
        return False
    if "revision" not in value or not _is_valid_nonneg_wire_int(value.get("revision")):
        return False
    raw_commands = value.get("commands")
    if not isinstance(raw_commands, list):
        return False
    return all(_validate_raw_queue_command(item) for item in raw_commands)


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
    observation = None
    try:
        if value.get("observation") is not None:
            candidate = QueueTurnObservation.model_validate(value["observation"])
            if candidate.session_id == value.get("sessionId"):
                observation = candidate.model_dump(by_alias=True)
    except (ValueError, TypeError):
        pass
    native_queue = None
    try:
        if value.get("nativeQueue") is not None:
            candidate_nq = NativeQueueState.model_validate(value["nativeQueue"])
            if candidate_nq.session_id == value.get("sessionId"):
                native_queue = candidate_nq.model_dump(by_alias=True)
    except (ValueError, TypeError):
        pass
    return {
        **({"observation": observation} if observation is not None else {}),
        **({"nativeQueue": native_queue} if native_queue is not None else {}),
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


def _current_native_queue(previous: dict | None, incoming: dict | None) -> dict | None:
    """Native queue revisions are owner-local and monotonic."""
    if incoming is None:
        return None
    if previous is None:
        return incoming
    if previous.get("sessionId") != incoming.get("sessionId"):
        return incoming
    prev_owner = previous.get("owner")
    inc_owner = incoming.get("owner")
    if prev_owner and not inc_owner:
        return None
    if prev_owner and inc_owner and prev_owner == inc_owner:
        old = _non_negative_int(previous.get("revision"))
        new = _non_negative_int(incoming.get("revision"))
        if new < old:
            return None
        if (
            new == old
            and previous.get("sending") is True
            and incoming.get("sending") is not True
            and _non_negative_int(incoming.get("trayCount")) > 0
        ):
            prev_sn = previous.get("lastSendNow") if isinstance(previous.get("lastSendNow"), dict) else None
            inc_sn = incoming.get("lastSendNow") if isinstance(incoming.get("lastSendNow"), dict) else None
            if (
                prev_sn is not None
                and inc_sn is not None
                and _non_negative_int(prev_sn.get("seq"))
                == _non_negative_int(inc_sn.get("seq"))
            ):
                return {**incoming, "sending": True, "sendNowAvailable": False}
    return incoming


def _current_observation(previous: dict | None, incoming: dict | None) -> dict | None:
    """Socket callbacks are ordered; owner IDs are opaque, revisions are owner-local."""
    if incoming is None:
        return None
    if previous is None:
        return incoming
    if previous.get("owner") and not incoming.get("owner"):
        return None
    if previous.get("owner") == incoming.get("owner"):
        old, new = previous.get("revision", 0), incoming.get("revision", 0)
        if new < old or (new == old and incoming != previous):
            return None
    return incoming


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


def _unprojectable_block_key(
    event: dict[str, Any],
    valid_cursor_identity: tuple[str, int],
    event_key: str | None,
) -> tuple[Any, ...]:
    event_type = str(event.get("type", ""))
    tool_call_id = event.get("toolCallId") or event.get("tool_call_id")
    raw_start_cursor = event.get("toolCallStartCursor")
    start_cursor_identity = (
        _recording_cursor_identity(raw_start_cursor)
        if raw_start_cursor is not None
        else None
    )
    occurrence_part: tuple[Any, ...] = (
        event_type,
        tool_call_id if isinstance(tool_call_id, str) else None,
        start_cursor_identity,
    )
    if event_key is not None:
        return (valid_cursor_identity, event_key, occurrence_part)
    message_id = event.get("messageId") or event.get("message_id")
    digest = hashlib.sha1()
    try:
        chunks = json.JSONEncoder(
            sort_keys=True, separators=(",", ":"), default=str
        ).iterencode(
            {
                "type": event_type,
                "toolCallId": tool_call_id,
                "toolCallStartCursor": raw_start_cursor,
                "messageId": message_id,
                "delta": event.get("delta"),
                "content": event.get("content"),
                "text": event.get("text"),
                "status": event.get("status"),
                "role": event.get("role"),
            }
        )
        for chunk in chunks:
            digest.update(chunk.encode("utf-8"))
        frame_digest = digest.hexdigest()
    except (TypeError, ValueError):
        frame_digest = repr((event_type, tool_call_id, raw_start_cursor, message_id))
    return (valid_cursor_identity, None, occurrence_part, frame_digest)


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


def _markdown_text_digest(text: str) -> bytes:
    """Total, deterministic digest over exact str code units (including split surrogates)."""
    return hashlib.sha256(text.encode("utf-8", errors="surrogatepass")).digest()


def _parse_positive_int_seq(value: Any) -> int | None:
    if type(value) is int:
        return value if value > 0 else None
    if isinstance(value, str) and value.isdigit():
        parsed = int(value)
        return parsed if parsed > 0 else None
    return None


def _tool_arg_key(row: dict[str, Any], tool_id: str | None = None) -> str:
    """Exact row/occurrence key for open tool arg chunks (never bare native tool_id)."""
    return str(row.get("id") or row.get("occurrenceId") or tool_id or "")


def _snapshot_row(row: dict[str, Any]) -> dict[str, Any]:
    """Bounded transport snapshot of one projection row, never the tail."""
    return bounded_row(row)


def _event_is_api_error_message(event: Any) -> bool:
    return isinstance(event, dict) and (
        event.get("isApiErrorMessage") is True
        or event.get("is_api_error_message") is True
        or event.get("isAbortedMidStream") is True
    )


def _copy_row_origin_marks(row: dict[str, Any], event: Any) -> None:
    """Pass through Claude's own row origin marks (`turnOrigin`, `isMeta`, `wakeupSource`)."""
    if not isinstance(event, dict):
        return
    turn_origin = event.get("turnOrigin") or event.get("turn_origin")
    if isinstance(turn_origin, str) and turn_origin.strip():
        row["turnOrigin"] = turn_origin.strip()
    if event.get("isMeta") is True or event.get("is_meta") is True:
        row["isMeta"] = True
    wakeup_source = event.get("wakeupSource") or event.get("wakeup_source")
    if isinstance(wakeup_source, str) and wakeup_source.strip():
        row["wakeupSource"] = wakeup_source.strip()


def _copy_step_marks(row: dict[str, Any], event: Any) -> None:
    """Pass through Nexus core step/helper fields verbatim without inventing absent values."""
    if not isinstance(event, dict):
        return
    if "stepNumber" not in row:
        for key in ("stepNumber", "step_number", "step"):
            value = event.get(key)
            if isinstance(value, int) and not isinstance(value, bool):
                row["stepNumber"] = value
                break
    for dst, snake in (
        ("stepId", "step_id"),
        ("turnId", "turn_id"),
        ("helperId", "helper_id"),
        ("parentTurnId", "parent_turn_id"),
    ):
        if dst in row:
            continue
        raw = event.get(dst)
        if not (isinstance(raw, str) and raw.strip()):
            raw = event.get(snake)
        if isinstance(raw, str) and raw.strip():
            row[dst] = raw.strip()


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
    parsed_when = _agui_event_created_at_ms(event)
    # Unknown source time is explicitly unknown, never receive time.
    when_ms = parsed_when if parsed_when is not None else 0
    row: dict[str, Any] = {
        "id": f"event:{event_key}",
        "messageId": None,
        "streamEventId": event.get("streamEventId"),
        "role": role,
        "from": event.get("from"),
        "when": when_ms,
        "text": text,
    }
    if _event_is_api_error_message(event):
        row["isApiErrorMessage"] = True
    _copy_row_origin_marks(row, event)
    _copy_step_marks(row, event)
    return row


class ObserveRegistry:
    """Readers keyed by exact runtime lane; display names are mutable labels."""

    def __init__(
        self,
        recorder: Any | None = None,
        *,
        max_readers: int | None = None,
    ) -> None:
        self._readers: OrderedDict[tuple[str, str, str, str], ObserveReader] = OrderedDict()
        self._max_readers = max(
            1, int(max_readers if max_readers is not None else _MAX_OBSERVE_READERS)
        )
        self._recorder = recorder
        self._on_mutation = None
        self._on_auth_error = None
        self._degraded_queue_lanes: OrderedDict[tuple[str, str, str, str], None] = OrderedDict()
        self._lock = threading.Lock()
        self.source_generation = uuid.uuid4().hex

    def _evict_overflow_locked(self, *, reserve_slot: bool = True) -> list[ObserveReader]:
        """Evict least-recently-used positively parked idle readers to stay within ``self._max_readers``.

        Never evicts mounted/active readers, or readers with an active turn, an
        active RPC/mount lease, pending outbound inputs/mutations/commands, or
        unrecorded turns. If all current readers are active/protected, allow
        temporary overshoot rather than stopping a live lane.
        """
        evicted: list[ObserveReader] = []
        while (
            len(self._readers) >= self._max_readers
            if reserve_slot
            else len(self._readers) > self._max_readers
        ):
            victim_key = None
            for candidate_key, candidate in self._readers.items():
                is_evictable = getattr(candidate, "is_evictable", None)
                if callable(is_evictable):
                    if not is_evictable():
                        continue
                else:
                    if not getattr(candidate, "parked", False):
                        continue
                    has_pending = getattr(candidate, "has_pending_work", None)
                    if (callable(has_pending) and has_pending()) or getattr(candidate, "turn_active", False):
                        continue
                victim_key = candidate_key
                break
            if victim_key is None:
                break
            reader = self._readers.pop(victim_key, None)
            if reader is not None:
                evicted.append(reader)
        return evicted

    def invalidate_source(self, source_generation: str) -> None:
        with self._lock:
            self.source_generation = source_generation
            readers = list(self._readers.values())
            self._readers.clear()
            self._degraded_queue_lanes.clear()
        for reader in readers:
            self._invalidate_reader(reader)
            release = getattr(reader, "release_buffers", None)
            if callable(release):
                release()

    def refresh_headers(self, base_url: str, headers: dict[str, str]) -> None:
        """Update auth headers in place for active readers on the same Gateway."""
        target = base_url.rstrip("/")
        with self._lock:
            matched = [
                reader
                for key, reader in self._readers.items()
                if (
                    getattr(reader, "_base_url", None)
                    or getattr(reader, "base_url", None)
                    or (key[1] if isinstance(key, tuple) and len(key) > 1 and isinstance(key[1], str) else "")
                ).rstrip("/") == target
            ]
        updated = dict(headers)
        for reader in matched:
            updater = getattr(reader, "update_headers", None)
            if callable(updater):
                updater(updated)
            elif hasattr(reader, "_headers"):
                reader._headers = dict(updated)

    @staticmethod
    def _invalidate_reader(reader) -> None:
        active = getattr(reader, "_source_active", None)
        if active is not None:
            active.clear()
        reader.stop()

    def _source_callback(
        self,
        active,
        generation,
        lane_key_box: list[tuple[str, str, str, str]] | None = None,
        owner_box: list[Any] | None = None,
    ):
        def notify(payload):
            with self._lock:
                if not active.is_set() or generation != self.source_generation:
                    return
                if lane_key_box is not None and payload.get("op") == "queue_authority":
                    lane_key = lane_key_box[0]
                    if owner_box is not None and self._readers.get(lane_key) is not owner_box[0]:
                        return
                    available = payload.get("available")
                    if available is False:
                        self._degraded_queue_lanes[lane_key] = None
                        self._degraded_queue_lanes.move_to_end(lane_key)
                        while len(self._degraded_queue_lanes) > _MAX_DEGRADED_QUEUE_LANES:
                            self._degraded_queue_lanes.popitem(last=False)
                    elif available is True:
                        self._degraded_queue_lanes.pop(lane_key, None)
                callback = self._on_mutation
            if callback is not None:
                callback({**payload, "sourceGeneration": generation})
        return notify

    def _source_auth_error_callback(self, active, generation, base_url: str):
        def notify(rejected_bearer: str | None) -> None:
            if not active.is_set() or generation != self.source_generation:
                return
            callback = self._on_auth_error
            if callback is not None:
                callback(base_url, rejected_bearer, generation)
        return notify

    def lookup(
        self,
        base_url: str,
        agent_id: str,
        session_id: str,
        expected_node: str | None = None,
    ):
        with self._lock:
            key = self._reader_key(base_url, "", session_id, agent_id, expected_node)
            reader = self._readers.get(key)
            if reader is None or (getattr(reader, "_stop", None) and reader._stop.is_set()):
                return None
            if hasattr(self._readers, "move_to_end"):
                self._readers.move_to_end(key)
            return reader

    @staticmethod
    def _reader_key(
        base_url: str,
        name: str,
        expected_session_id: str | None,
        expected_agent_id: str | None,
        expected_node: str | None = None,
    ) -> tuple[str, str, str, str]:
        node_tag = f"@{expected_node.strip().lower()}" if isinstance(expected_node, str) and expected_node.strip() else ""
        if expected_agent_id and expected_session_id:
            return ("exact", base_url, f"{expected_agent_id}{node_tag}", expected_session_id)
        return (
            "legacy",
            base_url,
            f"{expected_agent_id or ''}{node_tag}",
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
            getattr(reader, "expected_node", None),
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
        expected_node: str | None = None,
        match_name: bool = True,
    ) -> bool:
        norm_node = expected_node.strip().lower() if isinstance(expected_node, str) and expected_node.strip() else None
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
            and getattr(reader, "expected_node", None) == norm_node
        )

    def set_on_mutation(self, callback) -> None:
        with self._lock:
            self._on_mutation = callback
            reader_items = list(self._readers.items())
        for key, reader in reader_items:
            active = getattr(reader, "_source_active", None)
            if active is not None:
                key_box = getattr(reader, "_registry_lane_key_box", None)
                if key_box is None:
                    key_box = [key]
                    reader._registry_lane_key_box = key_box
                owner_box = getattr(reader, "_registry_owner_box", None)
                if owner_box is None:
                    owner_box = [reader]
                    reader._registry_owner_box = owner_box
                reader.set_on_mutation(
                    self._source_callback(active, reader.source_generation, key_box, owner_box)
                )

    def set_on_auth_error(self, callback) -> None:
        with self._lock:
            self._on_auth_error = callback
            readers = list(self._readers.values())
        for reader in readers:
            active = getattr(reader, "_source_active", None)
            setter = getattr(reader, "set_on_auth_error", None)
            if active is not None and callable(setter):
                setter(
                    self._source_auth_error_callback(
                        active, reader.source_generation, getattr(reader, "_base_url", "")
                    )
                )

    def ensure(
        self,
        base_url: str,
        headers: dict[str, str],
        name: str,
        expected_session_id: str | None = None,
        protocols: tuple[str, ...] = (),
        expected_agent_id: str | None = None,
        initial_last_stream_id: str | None = None,
        *,
        expected_node: str | None = None,
        acquire_active: bool = True,
        mount_epoch: int | None = None,
        initial_unfinished_tools: Sequence[dict[str, Any]] | None = None,
    ) -> ObserveReader:
        evicted: list[ObserveReader] = []
        with self._lock:
            exact = bool(expected_agent_id and expected_session_id)
            key = self._reader_key(
                base_url, name, expected_session_id, expected_agent_id, expected_node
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
                    expected_node=expected_node,
                    match_name=False,
                ):
                    if hasattr(self._readers, "move_to_end"):
                        self._readers.move_to_end(key)
                    if initial_unfinished_tools:
                        seed_fn = getattr(reader, "seed_unfinished_tools", None)
                        if callable(seed_fn):
                            seed_fn(initial_unfinished_tools)
                    if acquire_active:
                        mark_active = getattr(reader, "mark_active", None)
                        if callable(mark_active):
                            mark_active(mount_epoch=mount_epoch)
                    return reader
                self._invalidate_reader(reader)
                self._readers.pop(key, None)
            if not exact:
                matches = [
                    (candidate_key, candidate)
                    for candidate_key, candidate in self._readers.items()
                    if self._matches_request(
                        candidate,
                        base_url=base_url,
                        headers=headers,
                        name=name,
                        protocols=protocols,
                        expected_session_id=expected_session_id,
                        expected_agent_id=expected_agent_id,
                        expected_node=expected_node,
                    )
                ]
                if len(matches) == 1:
                    matched_key, matched_reader = matches[0]
                    if hasattr(self._readers, "move_to_end"):
                        self._readers.move_to_end(matched_key)
                    if initial_unfinished_tools:
                        seed_fn = getattr(matched_reader, "seed_unfinished_tools", None)
                        if callable(seed_fn):
                            seed_fn(initial_unfinished_tools)
                    if acquire_active:
                        mark_active = getattr(matched_reader, "mark_active", None)
                        if callable(mark_active):
                            mark_active(mount_epoch=mount_epoch)
                    return matched_reader
                if len(matches) > 1:
                    raise RuntimeError(
                        f"ambiguous observed session for {name}; "
                        "stable agentId and sessionId are required"
                    )
            evicted = self._evict_overflow_locked()
            # Reserve validity before the constructor starts its receiver thread.
            active = threading.Event()
            active.set()
            generation = self.source_generation
            lane_key_box = [key]
            owner_box: list[Any] = [None]
            reader_kwargs: dict[str, Any] = {
                # Name-only observers remain display/control lanes. They must
                # not latch a recording failure for a later exact-bound lane.
                "recorder": self._recorder if exact else None,
                "on_mutation": self._source_callback(active, generation, lane_key_box, owner_box),
                "expected_session_id": expected_session_id,
                "expected_agent_id": expected_agent_id,
                "protocols": tuple(protocols),
            }
            if key in self._degraded_queue_lanes:
                reader_kwargs["initial_queue_authority_ok"] = False
            if self._on_auth_error is not None:
                reader_kwargs["on_auth_error"] = self._source_auth_error_callback(
                    active, generation, base_url
                )
            if initial_last_stream_id is not None:
                reader_kwargs["initial_last_stream_id"] = initial_last_stream_id
            if expected_node is not None:
                reader_kwargs["expected_node"] = expected_node
            if initial_unfinished_tools:
                reader_kwargs["initial_unfinished_tools"] = initial_unfinished_tools
            reader = ObserveReader(
                base_url,
                headers,
                name,
                **reader_kwargs,
            )
            owner_box[0] = reader
            reader._source_active = active
            reader.source_generation = generation
            reader._registry_lane_key_box = lane_key_box
            reader._registry_owner_box = owner_box
            if acquire_active:
                mark_active = getattr(reader, "mark_active", None)
                if callable(mark_active):
                    mark_active(mount_epoch=mount_epoch)
            else:
                mark_parked = getattr(reader, "mark_parked", None)
                if callable(mark_parked):
                    mark_parked()
                else:
                    setattr(reader, "_parked", True)
            self._readers[key] = reader
        for old_reader in evicted:
            self._invalidate_reader(old_reader)
            release = getattr(old_reader, "release_buffers", None)
            if callable(release):
                release()
        return reader

    def reap_parked(self) -> int:
        """Evict any positively parked idle unleased readers above capacity."""
        with self._lock:
            evicted = self._evict_overflow_locked(reserve_slot=False)
        for old_reader in evicted:
            self._invalidate_reader(old_reader)
            release = getattr(old_reader, "release_buffers", None)
            if callable(release):
                release()
        return len(evicted)

    def park(
        self,
        name: str,
        expected_session_id: str | None = None,
        expected_agent_id: str | None = None,
        base_url: str | None = None,
        *,
        expected_source_generation: str | None = None,
        expected_mount_epoch: int | None = None,
        expected_node: str | None = None,
        client_id: str | None = None,
    ) -> bool:
        """Mark one matching reader as positively parked and reap parked overflow.

        ``expected_node`` selects a peer reader; absent means the local reader.
        """
        norm_node = expected_node.strip().lower() if isinstance(expected_node, str) and expected_node.strip() else None
        evicted: list[ObserveReader] = []
        parked_any = False
        with self._lock:
            if (
                expected_source_generation is not None
                and expected_source_generation != self.source_generation
            ):
                return False
            require_unbound = (
                expected_agent_id is None and expected_session_id is None
            )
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
                    not require_unbound
                    or (
                        getattr(reader, "expected_agent_id", None) is None
                        and getattr(reader, "expected_session_id", None) is None
                    )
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
                and getattr(reader, "expected_node", None) == norm_node
            ]
            if not matches:
                return False
            if len(matches) > 1:
                raise RuntimeError(
                    f"ambiguous observed session for {name}; "
                    "stable agentId and sessionId are required"
                )
            _key, reader = matches[0]
            if (
                expected_source_generation is not None
                and getattr(reader, "source_generation", None) != expected_source_generation
            ):
                return False
            mark_parked = getattr(reader, "mark_parked", None)
            if callable(mark_parked):
                if not mark_parked(
                    expected_mount_epoch=expected_mount_epoch,
                    client_id=client_id,
                ):
                    return False
            else:
                setattr(reader, "_parked", True)
            parked_any = True
            evicted = self._evict_overflow_locked(reserve_slot=False)
        for old_reader in evicted:
            self._invalidate_reader(old_reader)
            release = getattr(old_reader, "release_buffers", None)
            if callable(release):
                release()
        return parked_any

    def release_client(self, client_id: str) -> int:
        """Release one disconnected client's observer claims across all readers.

        Readers still held by another active client stay active; readers whose
        last active client disconnected are positively parked and subject to
        bounded overflow eviction. Also forgets the disconnected client's epoch
        entry so repeated reconnects never grow ``_client_epochs`` unboundedly.
        """
        cid = ObserveReader._normalize_client_id(client_id)
        evicted: list[ObserveReader] = []
        parked_count = 0
        with self._lock:
            for reader in list(self._readers.values()):
                reader_lock = getattr(reader, "_lock", None)
                if reader_lock is not None:
                    with reader_lock:
                        epochs = getattr(reader, "_client_epochs", None)
                        if isinstance(epochs, dict):
                            epochs.pop(cid, None)
                else:
                    epochs = getattr(reader, "_client_epochs", None)
                    if isinstance(epochs, dict):
                        epochs.pop(cid, None)
                mark_parked = getattr(reader, "mark_parked", None)
                if not callable(mark_parked):
                    continue
                active = getattr(reader, "_active_clients", None)
                if not (isinstance(active, set) and cid in active):
                    continue
                if mark_parked(client_id=cid, forget_client=True):
                    parked_count += 1
            if parked_count:
                evicted = self._evict_overflow_locked(reserve_slot=False)
        for old_reader in evicted:
            self._invalidate_reader(old_reader)
            release = getattr(old_reader, "release_buffers", None)
            if callable(release):
                release()
        return parked_count

    def stop(
        self,
        name: str,
        expected_session_id: str | None = None,
        expected_agent_id: str | None = None,
        base_url: str | None = None,
        *,
        expected_node: str | None = None,
        expected_mount_epoch: int | None = None,
        client_id: str | None = None,
    ) -> None:
        norm_node = expected_node.strip().lower() if isinstance(expected_node, str) and expected_node.strip() else None
        with self._lock:
            require_unbound = (
                expected_agent_id is None and expected_session_id is None
            )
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
                    not require_unbound
                    or (
                        getattr(reader, "expected_agent_id", None) is None
                        and getattr(reader, "expected_session_id", None) is None
                    )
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
                and getattr(reader, "expected_node", None) == norm_node
            ]
            if not matches:
                return
            if len(matches) > 1:
                raise RuntimeError(
                    f"ambiguous observed session for {name}; "
                    "stable agentId and sessionId are required"
                )
            key, reader = matches[0]
            release_client = getattr(reader, "release_client", None)
            if callable(release_client):
                accepted, can_stop = release_client(
                    expected_mount_epoch=expected_mount_epoch,
                    client_id=client_id,
                )
                if not accepted or not can_stop:
                    return
            self._readers.pop(key, None)
        if reader is not None:
            defer = getattr(reader, "defer_stop_until_unleased", None)
            if not (callable(defer) and defer()):
                self._invalidate_reader(reader)

    def stop_reader(self, target_reader: ObserveReader) -> bool:
        removed = False
        with self._lock:
            key = self._key_for_reader(target_reader)
            if self._readers.get(key) is target_reader:
                self._readers.pop(key, None)
                removed = True
            else:
                for candidate_key, candidate in list(self._readers.items()):
                    if candidate is target_reader:
                        self._readers.pop(candidate_key, None)
                        removed = True
                        break
        if removed:
            defer = getattr(target_reader, "defer_stop_until_unleased", None)
            if not (callable(defer) and defer()):
                self._invalidate_reader(target_reader)
        return removed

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
                key_box = getattr(reader, "_registry_lane_key_box", None)
                if isinstance(key_box, list) and key_box:
                    key_box[0] = next_key
                if key in self._degraded_queue_lanes:
                    self._degraded_queue_lanes.pop(key, None)
                    self._degraded_queue_lanes[next_key] = None
                    self._degraded_queue_lanes.move_to_end(next_key)

    def stop_all(self) -> None:
        with self._lock:
            readers = list(self._readers.values())
            self._readers.clear()
            self._degraded_queue_lanes.clear()
        for reader in readers:
            self._invalidate_reader(reader)
            release = getattr(reader, "release_buffers", None)
            if callable(release):
                release()


# -- developer-event bus (reserved sys.* topics over the AG-UI socket) --------

FLEET_STATUS_TOPIC = "sys.fleet.status"
AGENT_LIFECYCLE_TOPIC = "sys.agent.lifecycle"


def fresh_socket_subscribe_frames(
    after_seq: dict[str, int],
    *,
    stream_epoch: str | None = None,
) -> list[dict[str, Any]]:
    """Build subscribe frames for a fresh websocket.

    When the Gateway has negotiated a ``stream_epoch`` (boot/instance ID),
    resubscribe from each topic's last received ``afterSeq`` so reconnects
    resume cleanly from the last event received. When no epoch has
    been negotiated (older Gateway with boot-scoped seqs), reset cursors to 0
    so a daemon restart never silently drops post-restart events.
    """
    frames: list[dict[str, Any]] = []
    for topic, seq in list(after_seq.items()):
        if stream_epoch:
            frames.append({
                "t": "subscribe",
                "topic": topic,
                "afterSeq": max(0, int(seq)),
                "streamEpoch": stream_epoch,
            })
        else:
            after_seq[topic] = 0
            frames.append({"t": "subscribe", "topic": topic, "afterSeq": 0})
    return frames


_TOPIC_RESUBSCRIBE_BASE_S = 0.25
_TRANSIENT_SUBSCRIBE_ERR_TOKENS = (
    "sqlite_busy",
    "sqlite_locked",
    "database is locked",
    "database table is locked",
    "temporarily unavailable",
    "try again",
    "timed out",
    "timeout",
    "overloaded",
    "eagain",
    "ebusy",
    "rate limit",
    "1013",
)


_UNSUPPORTED_PUSH_TOPIC_TOKENS = (
    "not a gateway message topic",
    "unavailable on this gateway",
    "unknown topic",
    "unsupported topic",
    "unsupported",
)

_AUTH_SUBSCRIBE_ERR_TOKENS = (
    "access required",
    "unauthorized",
    "forbidden",
    "permission",
    "authentication required",
)


def _is_transient_subscribe_error(error: Any) -> bool:
    """True only for explicitly transient topic subscription errors (e.g. SQLITE_BUSY).

    Permanent topic-local refusals (e.g. 'fleet status push unavailable on this gateway',
    invalid topic, missing ?session, unauthorized) must NOT trigger socket teardown or
    retry loops that starve healthy multiplexed topics on the same WebSocket.
    """
    if not isinstance(error, str):
        return False
    lowered = error.strip().lower()
    if not lowered:
        return False
    return any(token in lowered for token in _TRANSIENT_SUBSCRIBE_ERR_TOKENS)


def _is_unsupported_push_topic_error(error: Any) -> bool:
    """True only when a pre-Gateway permanently rejects a push topic as unsupported.

    Auth/permission denials and transient errors must NOT be misclassified as an
    outdated Gateway.
    """
    if not isinstance(error, str):
        return False
    lowered = error.strip().lower()
    if not lowered or _is_transient_subscribe_error(lowered):
        return False
    if any(token in lowered for token in _AUTH_SUBSCRIBE_ERR_TOKENS):
        return False
    return any(token in lowered for token in _UNSUPPORTED_PUSH_TOPIC_TOKENS)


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


_COLD_START_MESSAGE_STALE_MS = 30_000


def _agui_event_created_at_ms(event: dict[str, Any]) -> int | None:
    """Return the message's own source timestamp (epoch ms) from an AG-UI frame, or None.

    Prefers `createdAt` / `created_at` (emitted by Gateway live frames from daemon hook/transcript
    timestamps) before falling back to `timestamp` / `when`. Never invents `time.time()`.
    """
    for key in ("createdAt", "created_at", "timestamp", "when"):
        raw = event.get(key)
        if isinstance(raw, (int, float)) and not isinstance(raw, bool) and raw > 0:
            return int(raw)
        if isinstance(raw, str) and raw.strip():
            text = raw.strip()
            if text.isdigit():
                val = int(text)
                if val > 0:
                    return val
                continue
            if text.endswith("Z"):
                text = text[:-1] + "+00:00"
            try:
                dt = datetime.fromisoformat(text)
            except ValueError:
                continue
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            ms = int(dt.timestamp() * 1000)
            if ms > 0:
                return ms
    return None


def _event_timestamp_ms(event: dict[str, Any]) -> int | None:
    """Return event timestamp in epoch milliseconds, or None when absent/unparseable."""
    raw_ts = event.get("ts")
    if isinstance(raw_ts, (int, float)) and not isinstance(raw_ts, bool) and raw_ts > 0:
        return int(raw_ts * 1000) if raw_ts < 10_000_000_000 else int(raw_ts)
    for key in ("at", "occurredAt", "createdAt", "created_at"):
        raw = event.get(key)
        if isinstance(raw, (int, float)) and not isinstance(raw, bool) and raw > 0:
            return int(raw * 1000) if raw < 10_000_000_000 else int(raw)
        if isinstance(raw, str) and raw.strip():
            text = raw.strip()
            if text.endswith("Z"):
                text = text[:-1] + "+00:00"
            try:
                dt = datetime.fromisoformat(text)
            except ValueError:
                continue
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            return int(dt.timestamp() * 1000)
    return None


class TopicEventReader:
    """One process-wide subscriber for reserved ``sys.*`` developer events.

    This is the plugin's half of the generic event bus (
    "not just fleet — a proper bus; Lens just consumes"). One socket, one
    subscribe frame per topic, every event forwarded to ``emit`` verbatim —
    consumers route by ``kind``. Mirrors ObserveReader's connection
    discipline (thread-owned asyncio loop, exponential backoff, heartbeat
    pings) and resubscribes with per-topic ``afterSeq`` so a reconnect
    replays the gap from the gateway's ring instead of dropping events.
    A locally generated connection-loss signal asks Lens to confirm status;
    it is transport evidence, not a bus message or availability authority.
    """

    _stream_epoch: str | None = None

    def __init__(
        self,
        base_url: str,
        headers: dict[str, str],
        topics: tuple[str, ...],
        emit,
        *,
        initial_after_seq: dict[str, int] | None = None,
        initial_stream_epoch: str | None = None,
        members_covered: bool = False,
    ) -> None:
        self._members_covered = members_covered
        self._member_task: asyncio.Task | None = None
        self.base_url = base_url
        self.topics = topics
        self._headers = headers
        self._emit = emit
        self._after_seq: dict[str, int] = {
            topic: max(0, int((initial_after_seq or {}).get(topic, 0)))
            for topic in topics
        }
        self._stream_epoch: str | None = initial_stream_epoch
        self._started_at_ms: int = int(time.time() * 1000)
        self._cold_start_topics: set[str] = {
            topic for topic in topics if self._after_seq.get(topic, 0) == 0
        }
        self._cold_start_cutoff_ms: dict[str, int] = {
            topic: self._started_at_ms for topic in self._cold_start_topics
        }
        self._push_unsupported_emitted = False
        self.push_unsupported = False
        self.push_unsupported_error: str | None = None
        self._stop = threading.Event()
        self._reconnect_wake = threading.Event()
        self._had_disconnect = False
        self._loop_lock = threading.Lock()
        self._loop: asyncio.AbstractEventLoop | None = None
        self._stop_async: asyncio.Event | None = None
        self._on_auth_error: Callable[[str | None], None] | None = None
        self._last_connect_bearer: str | None = None
        self.live = False
        # True between RUN_STARTED and RUN_FINISHED/RUN_ERROR — the agent is
        # mid-turn. Drives the composer's Queue/Steer fork (core generic).
        self.turn_active = False
        self._active_compaction: dict[str, Any] | None = None
        self._compaction_rows: dict[str, dict[str, Any]] = {}
        self._suppressed_reasoning_ids: set[str] = set()
        self._deferred_reasoning: dict[
            tuple[str, str | None], list[tuple[dict[str, Any], str | None]]
        ] = {}
        self._thread = threading.Thread(
            target=self._run, daemon=True, name="nexus-topic-events",
        )
        self._member_headers_waiter: tuple[asyncio.AbstractEventLoop, asyncio.Event] | None = None
        self._member_seen_ready = False
        self.member_events_live = False
        self._thread.start()

    def _cold_start_set(self) -> set[str]:
        topics = getattr(self, "_cold_start_topics", None)
        if topics is None:
            topics = set()
            self._cold_start_topics = topics
        return topics

    def _mark_cold_start_topic(self, topic: str, now_ms: int | None = None) -> None:
        cutoff = int(time.time() * 1000) if now_ms is None else now_ms
        self._cold_start_set().add(topic)
        cutoffs = getattr(self, "_cold_start_cutoff_ms", None)
        if not isinstance(cutoffs, dict):
            cutoffs = {}
            self._cold_start_cutoff_ms = cutoffs
        cutoffs[topic] = cutoff

    def add_topics(self, topics: tuple[str, ...] | list[str]) -> tuple[str, ...]:
        """Subscribe additional topics on the live WebSocket without tearing down
        existing topics or resetting their afterSeq cursors."""
        now_ms = int(time.time() * 1000)
        with self._loop_lock:
            existing = set(self.topics)
            added: list[str] = []
            for topic in topics:
                if topic not in existing:
                    existing.add(topic)
                    added.append(topic)
            if not added:
                return ()
            self.topics = (*self.topics, *added)
            for topic in added:
                self._after_seq.setdefault(topic, 0)
                self._mark_cold_start_topic(topic, now_ms)
            loop = self._loop
            ws = getattr(self, "_ws", None)
            stream_epoch = self._stream_epoch
        if loop is not None and ws is not None and not getattr(ws, "closed", False):
            async def _send_added() -> None:
                active_ws = getattr(self, "_ws", None)
                if self._stop.is_set() or active_ws is None or getattr(active_ws, "closed", False):
                    return
                for topic in added:
                    frame: dict[str, Any] = {
                        "t": "subscribe",
                        "topic": topic,
                        "afterSeq": max(0, int(self._after_seq.get(topic, 0))),
                    }
                    active_epoch = self._stream_epoch or stream_epoch
                    if active_epoch:
                        frame["streamEpoch"] = active_epoch
                    try:
                        await active_ws.send_json(frame)
                    except (aiohttp.ClientError, OSError, RuntimeError):
                        logger.debug("incremental subscribe skipped for %s on closing socket", topic)
                        return

            def _schedule() -> None:
                if not self._stop.is_set():
                    asyncio.create_task(_send_added())

            try:
                loop.call_soon_threadsafe(_schedule)
            except RuntimeError:
                pass
        return tuple(added)

    def snapshot_cursors(self) -> tuple[dict[str, int], str | None]:
        """Return a copy of per-topic cursors and stream epoch for seamless topic updates."""
        with self._loop_lock:
            return dict(self._after_seq), self._stream_epoch

    def update_headers(self, headers: dict[str, str]) -> None:
        """Rotate reconnect credentials and wake a refused member stream."""
        with self._loop_lock:
            if self._headers == headers:
                return
            self._headers = dict(headers)
            waiter = self._member_headers_waiter
        wake = getattr(self, "_reconnect_wake", None)
        if wake is not None:
            wake.set()
        if waiter is not None:
            loop, changed = waiter
            try:
                loop.call_soon_threadsafe(changed.set)
            except RuntimeError:  # the old socket loop already finished
                pass

    def set_on_auth_error(self, callback: Callable[[str | None], None] | None) -> None:
        self._on_auth_error = callback

    def _notify_auth_error(self, rejected_bearer: str | None) -> None:
        callback = getattr(self, "_on_auth_error", None)
        if callback is None:
            return
        try:
            callback(rejected_bearer)
        except Exception:  # noqa: BLE001 — auth recovery hook must not kill reconnect loop
            logger.exception("topic event auth-error callback failed")

    def stop(self) -> None:
        self._stop.set()
        with self._loop_lock:
            loop = self._loop
            stop_async = self._stop_async
        if loop is not None and stop_async is not None:
            try:
                loop.call_soon_threadsafe(stop_async.set)
            except RuntimeError:
                pass

    def _run(self) -> None:
        backoff = _BACKOFF_BASE_S
        wake = getattr(self, "_reconnect_wake", None)
        while not self._stop.is_set():
            if wake is not None:
                wake.clear()
            unavailable = False
            try:
                asyncio.run(self._run_ws_once())
                backoff = _BACKOFF_BASE_S
            except OperatorAddressChangedError:
                self.live = False
                self.stop()
                return
            except OperatorGatewayUnavailableError as err:
                self.live = False
                self._had_disconnect = True
                unavailable = True
                if self._stop.is_set():
                    return
                backoff = min(backoff, _LOCAL_UNAVAILABLE_BACKOFF_MAX_S)
                logger.info(
                    "topic event websocket waiting for local Gateway restart: %s (retry in %.2fs)",
                    err, backoff,
                )
            except aiohttp.WSServerHandshakeError as err:
                self.live = False
                self._had_disconnect = True
                if self._stop.is_set():
                    return
                logger.warning(
                    "topic event websocket dropped: %s (retry in %.0fs)",
                    err, backoff,
                )
                if err.status == 401:
                    self._notify_auth_error(getattr(self, "_last_connect_bearer", None))
            except (aiohttp.ClientError, OSError, RuntimeError) as err:
                self.live = False
                self._had_disconnect = True
                if self._stop.is_set():
                    return
                logger.warning(
                    "topic event websocket dropped: %s (retry in %.0fs)",
                    err, backoff,
                )
            self.live = False
            deadline = time.monotonic() + backoff
            woke_for_headers = False
            while not self._stop.is_set():
                if wake is not None and wake.is_set():
                    wake.clear()
                    backoff = _BACKOFF_BASE_S
                    woke_for_headers = True
                    break
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    break
                if self._stop.wait(min(0.1, remaining)):
                    return
            if not woke_for_headers:
                cap = _LOCAL_UNAVAILABLE_BACKOFF_MAX_S if unavailable else _BACKOFF_MAX_S
                backoff = min(backoff * 2, cap)

    def set_member_coverage(self, covered: bool) -> None:
        with self._loop_lock:
            self._members_covered = covered
            loop = self._loop
        if loop is not None:
            try:
                loop.call_soon_threadsafe(self._sync_member_stream)
            except RuntimeError:
                pass  # The next socket starts with the current setting.

    def _sync_member_stream(self) -> None:
        if self._loop is not asyncio.get_running_loop():
            return
        if self._members_covered or self._stop.is_set():
            if self._member_task is not None:
                self._member_task.cancel()
                self._member_task = None
        elif self._member_task is None:
            self._member_task = asyncio.create_task(self._consume_member_events())

    async def _run_ws_once(self) -> None:
        stop_async = asyncio.Event()
        loop = asyncio.get_running_loop()
        with self._loop_lock:
            self._loop = loop
            self._stop_async = stop_async
            if self._stop.is_set():
                stop_async.set()
        runner = asyncio.create_task(self._connect_and_consume())
        stopper = asyncio.create_task(stop_async.wait())
        # Local changes already arrive on the daemon live subscription.
        tasks = [runner, stopper]
        self._sync_member_stream()
        try:
            done, _pending = await asyncio.wait(
                {runner, stopper}, return_when=asyncio.FIRST_COMPLETED
            )
            if runner in done:
                stopper.cancel()
                await asyncio.gather(stopper, return_exceptions=True)
                if not runner.cancelled():
                    exc = runner.exception()
                    if exc is not None:
                        raise exc
            else:
                runner.cancel()
                await asyncio.gather(runner, return_exceptions=True)
        finally:
            with self._loop_lock:
                self._loop = None
                self._stop_async = None
            if self._member_task is not None:
                tasks.append(self._member_task)
                self._member_task = None
            for task in tasks:
                if not task.done():
                    task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
            self.live = False
            if not self._stop.is_set():
                self._had_disconnect = True
                # Transport evidence only: the UI confirms availability through
                # status, never inferring Gateway/write authority from a socket.
                try:
                    await self._emit({"kind": "gateway_connection",
                                      "gatewayUrl": self.base_url,
                                      "state": "disconnected"})
                except Exception:  # noqa: BLE001 — preserve the connection failure
                    logger.exception("topic connection-loss emit failed")

    async def _consume_member_events(self) -> None:
        """Consume roster changes alongside the topic socket, with one lifecycle.

        A ready after any member/WS reconnect requests a fresh read. Unsupported
        endpoints stop; refused credentials wait for rotation without retrying
        the same token or disturbing healthy topic subscriptions.
        """
        url = self.base_url.rstrip("/") + MEMBER_EVENTS_PATH
        backoff = _BACKOFF_BASE_S
        changed = asyncio.Event()
        waiter = (asyncio.get_running_loop(), changed)
        with self._loop_lock:
            self._member_headers_waiter = waiter
        timeout = aiohttp.ClientTimeout(total=None, sock_connect=10, sock_read=_MEMBER_EVENTS_READ_TIMEOUT_S)
        try:
            while True:
                with self._loop_lock:
                    request_headers = dict(self._headers)
                refused_auth = False
                try:
                    async with open_aiohttp_session(
                        url,
                        headers=request_headers,
                        timeout=timeout,
                        on_drift=self.stop,
                    ) as session:
                        async with session.get(url, headers={"Accept": "text/event-stream"}) as resp:
                            if resp.status in (404, 405):
                                logger.info("roster change stream unavailable on %s (HTTP %s); roster reads stay on demand",
                                            self.base_url, resp.status)
                                return
                            if resp.status in (401, 403):
                                refused_auth = True
                                logger.info("roster change stream refused on %s (HTTP %s); waiting for changed credentials",
                                            self.base_url, resp.status)
                            else:
                                resp.raise_for_status()
                                async for frame in _sse_json_frames(resp.content):
                                    kind = frame.get("type")
                                    if kind == "roster.ready":
                                        backoff = _BACKOFF_BASE_S
                                        self.member_events_live = True
                                        if self._member_seen_ready:
                                            await self._emit({"kind": "roster_changed", "keys": list(MEMBER_EVENT_KEYS),
                                                              "gatewayUrl": self.base_url, "resync": True})
                                        else:
                                            # A permission can open between first snapshot and SSE registration.
                                            await self._emit({"kind": "roster_changed", "keys": ["permissions"],
                                                              "gatewayUrl": self.base_url})
                                        self._member_seen_ready = True
                                    elif kind == "roster.changed":
                                        keys = [k for k in frame.get("keys") or [] if isinstance(k, str)]
                                        if keys:
                                            await self._emit({"kind": "roster_changed", "keys": keys,
                                                              "gatewayUrl": self.base_url})
                                    elif kind == "harness.installation":
                                        await self._emit({"kind": kind, "gatewayUrl": self.base_url,
                                                          "job": frame.get("job", frame)})
                                    elif kind == "mcp_hub.changed":
                                        scope = frame.get("scope") if isinstance(frame.get("scope"), str) and frame.get("scope") else "grants"
                                        event_payload: dict[str, Any] = {
                                            "kind": "mcp_hub_changed",
                                            "scope": scope,
                                            "gatewayUrl": self.base_url,
                                        }
                                        if isinstance(frame.get("revision"), int):
                                            event_payload["revision"] = frame["revision"]
                                        if isinstance(frame.get("agentId"), str) and frame["agentId"].strip():
                                            event_payload["agentId"] = frame["agentId"].strip()
                                        if isinstance(frame.get("op"), str) and frame["op"].strip():
                                            event_payload["op"] = frame["op"].strip()
                                        await self._emit(event_payload)
                except OperatorAddressChangedError:
                    self.member_events_live = False
                    self.stop()
                    return
                except OperatorGatewayUnavailableError as err:
                    self.member_events_live = False
                    backoff = min(backoff, _LOCAL_UNAVAILABLE_BACKOFF_MAX_S)
                    logger.info(
                        "roster change stream waiting for local Gateway restart on %s: %s (retry in %.2fs)",
                        self.base_url, err, backoff,
                    )
                except asyncio.CancelledError:
                    self.member_events_live = False
                    raise
                except (aiohttp.ClientError, OSError, asyncio.TimeoutError, ValueError) as err:
                    self.member_events_live = False
                    logger.info("roster change stream dropped on %s: %s (retry in %.1fs)", self.base_url, err, backoff)
                else:
                    self.member_events_live = False
                if refused_auth:
                    # Check and clear under the writer's lock: rotation during
                    # the request or immediately before waiting is not lost.
                    while True:
                        with self._loop_lock:
                            if self._headers != request_headers:
                                break
                            changed.clear()
                        await changed.wait()
                    backoff = _BACKOFF_BASE_S
                    continue
                await asyncio.sleep(backoff)
                backoff = min(backoff * 2, _BACKOFF_MAX_S)
        finally:
            self.member_events_live = False
            with self._loop_lock:
                if self._member_headers_waiter is waiter:
                    self._member_headers_waiter = None

    async def _connect_and_consume(self) -> None:
        url = self._ws_url()
        retry_tasks: dict[str, asyncio.Task[None]] = {}
        retry_backoff: dict[str, float] = {}
        refused_topics: set[str] = set()
        connect_headers = dict(self._headers)
        self._last_connect_bearer = _extract_bearer_token(connect_headers)
        async with open_aiohttp_session(
            url, headers=connect_headers, on_drift=self.stop
        ) as session:
            async with open_ws_connect(
                session, url, heartbeat=_HEARTBEAT_S, on_drift=self.stop
            ) as ws:
                now_ms = int(time.time() * 1000)
                with self._loop_lock:
                    self._ws = ws
                    self._retry_tasks = retry_tasks
                    self._retry_backoff = retry_backoff
                    self._refused_topics = refused_topics
                    frames = fresh_socket_subscribe_frames(
                        self._after_seq, stream_epoch=self._stream_epoch
                    )
                    for frame in frames:
                        if frame.get("afterSeq", 0) == 0 and isinstance(frame.get("topic"), str):
                            self._mark_cold_start_topic(frame["topic"], now_ms)
                try:
                    for frame in frames:
                        await ws.send_json(frame)
                    self.live = True
                    if getattr(self, "_had_disconnect", False):
                        self._had_disconnect = False
                        try:
                            await self._emit({
                                "kind": "gateway_connection",
                                "gatewayUrl": self.base_url,
                                "state": "connected",
                            })
                        except Exception:  # noqa: BLE001
                            logger.exception("topic reconnect emit failed")
                    async for message in ws:
                        if self._stop.is_set():
                            return
                        if message.type == aiohttp.WSMsgType.TEXT:
                            await self._consume(message.data, ws=ws)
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
                finally:
                    with self._loop_lock:
                        self._ws = None
                    for task in retry_tasks.values():
                        if not task.done():
                            task.cancel()
                    if retry_tasks:
                        await asyncio.gather(*retry_tasks.values(), return_exceptions=True)
                    retry_tasks.clear()
                    retry_backoff.clear()
                    refused_topics.clear()

    def _schedule_topic_resubscribe(self, topic: str, error: str) -> bool:
        """Schedule an in-place resubscribe for one transiently failed topic without
        dropping healthy multiplexed topics on the same WebSocket."""
        ws = getattr(self, "_ws", None)
        if ws is None or getattr(ws, "closed", False):
            return False
        retry_tasks = getattr(self, "_retry_tasks", None)
        retry_backoff = getattr(self, "_retry_backoff", None)
        if retry_tasks is None or retry_backoff is None:
            return False
        existing = retry_tasks.get(topic)
        if existing is not None and not existing.done():
            existing.cancel()
        delay = retry_backoff.get(topic, _TOPIC_RESUBSCRIBE_BASE_S)
        retry_backoff[topic] = min(delay * 2, _BACKOFF_MAX_S)
        logger.warning(
            "transient topic subscription error for %s: %s (resubscribing in %.2fs)",
            topic, error, delay,
        )

        async def _resubscribe() -> None:
            try:
                await asyncio.sleep(delay)
                if self._stop.is_set() or getattr(ws, "closed", False):
                    return
                await ws.send_json({
                    "t": "subscribe",
                    "topic": topic,
                    "afterSeq": self._after_seq.get(topic, 0),
                })
            except asyncio.CancelledError:
                return
            except (aiohttp.ClientError, OSError, RuntimeError):
                logger.debug("in-place resubscribe skipped for %s on closing socket", topic)

        retry_tasks[topic] = asyncio.create_task(_resubscribe())
        return True

    def _clear_topic_retry(self, topic: str) -> None:
        retry_tasks = getattr(self, "_retry_tasks", None)
        if retry_tasks is not None:
            task = retry_tasks.pop(topic, None)
            if task is not None and not task.done():
                task.cancel()
        retry_backoff = getattr(self, "_retry_backoff", None)
        if retry_backoff is not None:
            retry_backoff.pop(topic, None)
        refused = getattr(self, "_refused_topics", None)
        if refused is not None:
            refused.discard(topic)

    async def _resubscribe_from_zero(
        self, ws: Any, topics: tuple[str, ...] | list[str]
    ) -> None:
        await self._resubscribe_from(ws, [(topic_key, 0) for topic_key in topics])

    async def _resubscribe_from(
        self, ws: Any, topic_cursors: list[tuple[str, int]] | tuple[tuple[str, int], ...]
    ) -> None:
        if ws is None:
            return
        for topic_key, after_seq in topic_cursors:
            frame: dict[str, Any] = {
                "t": "subscribe",
                "topic": topic_key,
                "afterSeq": max(0, int(after_seq)),
            }
            if self._stream_epoch:
                frame["streamEpoch"] = self._stream_epoch
            await ws.send_json(frame)

    async def _consume(self, payload: str, *, ws: Any = None) -> None:
        try:
            frame = json.loads(payload)
        except json.JSONDecodeError:
            return
        if isinstance(frame, dict):
            frame_type = frame.get("t")
            active_ws = ws if ws is not None else getattr(self, "_ws", None)
            if frame_type in ("subscribe.ack", "subscribe.ok"):
                ack_topic = frame.get("topic")
                if isinstance(ack_topic, str) and ack_topic in self.topics:
                    self._clear_topic_retry(ack_topic)
                    if (
                        ack_topic == AGENT_LIFECYCLE_TOPIC
                        and getattr(self, "_push_unsupported_emitted", False)
                    ):
                        self._push_unsupported_emitted = False
                        self.push_unsupported = False
                        self.push_unsupported_error = None
                        try:
                            await self._emit({
                                "kind": "gateway_push_capability",
                                "gatewayUrl": self.base_url,
                                "topic": AGENT_LIFECYCLE_TOPIC,
                                "supported": True,
                            })
                        except Exception:  # noqa: BLE001
                            logger.exception("gateway push capability clear emit failed")
                epoch = frame.get("streamEpoch") or frame.get("bootId")
                if isinstance(epoch, str) and epoch.strip():
                    next_epoch = epoch.strip()
                    epoch_changed = (
                        self._stream_epoch is not None and self._stream_epoch != next_epoch
                    )
                    self._stream_epoch = next_epoch
                    if epoch_changed:
                        topics_to_reset = list(self._after_seq.keys())
                        had_nonzero = any(seq > 0 for seq in self._after_seq.values())
                        now_ms = int(time.time() * 1000)
                        self._started_at_ms = now_ms
                        for topic_key in topics_to_reset:
                            self._after_seq[topic_key] = 0
                            self._mark_cold_start_topic(topic_key, now_ms)
                        await self._resubscribe_from_zero(active_ws, topics_to_reset)
                        if had_nonzero:
                            for topic_key in topics_to_reset:
                                try:
                                    await self._emit({
                                        "kind": "agent_lifecycle",
                                        "topic": topic_key,
                                        "lifecycle": "resync",
                                        "gatewayUrl": self.base_url,
                                    })
                                except Exception:  # noqa: BLE001
                                    logger.exception("topic epoch resync emit failed")
                return
            if frame_type == "subscribe.gap":
                gap_topic = frame.get("topic")
                if isinstance(gap_topic, str) and gap_topic in self._after_seq:
                    current_seq = frame.get("currentSeq")
                    if isinstance(current_seq, int) and current_seq > 0:
                        # Advance to the server's current head instead of resetting to 0
                        # and replaying the full historical backlog.
                        self._after_seq[gap_topic] = current_seq
                        await self._resubscribe_from(active_ws, ((gap_topic, current_seq),))
                    else:
                        now_ms = int(time.time() * 1000)
                        self._started_at_ms = now_ms
                        self._after_seq[gap_topic] = 0
                        self._mark_cold_start_topic(gap_topic, now_ms)
                        await self._resubscribe_from_zero(active_ws, (gap_topic,))
                    try:
                        await self._emit({
                            "kind": "agent_lifecycle",
                            "topic": gap_topic,
                            "lifecycle": "resync",
                            "gatewayUrl": self.base_url,
                        })
                    except Exception:  # noqa: BLE001
                        logger.exception("topic gap resync emit failed")
                return
            if frame_type == "subscribe.err":
                topic = frame.get("topic")
                error = str(frame.get("error") or "unknown")
                if isinstance(topic, str) and topic not in self.topics:
                    return
                if _is_transient_subscribe_error(error):
                    if isinstance(topic, str) and topic in self.topics:
                        if self._schedule_topic_resubscribe(topic, error):
                            return
                    raise RuntimeError(
                        f"transient topic subscription failed for {topic or 'socket'}: {error}"
                    )
                # Permanent topic-local refusal (e.g. fleet status unavailable on this
                # gateway): record once and keep healthy multiplexed topics live on
                # the same socket without disconnecting or retrying as socket loss.
                if isinstance(topic, str) and topic in self.topics:
                    self._clear_topic_retry(topic)
                    refused = getattr(self, "_refused_topics", None)
                    if refused is None or topic not in refused:
                        if refused is not None:
                            refused.add(topic)
                        logger.warning(
                            "topic subscription permanently refused for %s: %s (keeping remaining topics live)",
                            topic, error,
                        )
                    if (
                        topic == AGENT_LIFECYCLE_TOPIC
                        and _is_unsupported_push_topic_error(error)
                        and not getattr(self, "_push_unsupported_emitted", False)
                    ):
                        self._push_unsupported_emitted = True
                        self.push_unsupported = True
                        self.push_unsupported_error = error
                        try:
                            await self._emit({
                                "kind": "gateway_push_capability",
                                "gatewayUrl": self.base_url,
                                "topic": AGENT_LIFECYCLE_TOPIC,
                                "supported": False,
                                "error": error,
                            })
                        except Exception:  # noqa: BLE001
                            logger.exception("gateway push unsupported emit failed")
                else:
                    logger.warning("topic subscription refused on socket: %s", error)
                return
        event = topic_event_from_frame(frame, self.topics)
        if event is None:
            return
        topic = event.get("topic")
        if isinstance(topic, str) and topic in self.topics:
            self._clear_topic_retry(topic)
            if (
                topic == AGENT_LIFECYCLE_TOPIC
                and getattr(self, "_push_unsupported_emitted", False)
            ):
                self._push_unsupported_emitted = False
                self.push_unsupported = False
                self.push_unsupported_error = None
                try:
                    await self._emit({
                        "kind": "gateway_push_capability",
                        "gatewayUrl": self.base_url,
                        "topic": AGENT_LIFECYCLE_TOPIC,
                        "supported": True,
                    })
                except Exception:  # noqa: BLE001
                    logger.exception("gateway push capability clear emit failed")
        seq = event.get("seq")
        if (
            isinstance(topic, str)
            and isinstance(seq, int)
            and seq > self._after_seq.get(topic, 0)
        ):
            self._after_seq[topic] = seq
        cold_topics = getattr(self, "_cold_start_topics", None)
        if (
            isinstance(topic, str)
            and cold_topics is not None
            and topic in cold_topics
            and (
                event.get("kind") == "message"
                or (
                    event.get("kind") == "agent_lifecycle"
                    and topic == FLEET_STATUS_TOPIC
                )
            )
        ):
            cutoffs = getattr(self, "_cold_start_cutoff_ms", None)
            if event.get("kind") == "agent_lifecycle" and event.get("lifecycle") == "resync":
                cold_topics.discard(topic)
                if isinstance(cutoffs, dict):
                    cutoffs.pop(topic, None)
            else:
                event_ts = _event_timestamp_ms(event)
                started_at_ms = (
                    cutoffs.get(topic, getattr(self, "_started_at_ms", 0))
                    if isinstance(cutoffs, dict)
                    else getattr(self, "_started_at_ms", 0)
                )
                if event_ts is not None and started_at_ms and event_ts < (started_at_ms - _COLD_START_MESSAGE_STALE_MS):
                    # advance cursor past historical afterSeq=0 backlog without
                    # flooding lens.nexus/messages or lens.nexus/fleet with stale notices.
                    return
                cold_topics.discard(topic)
                if isinstance(cutoffs, dict):
                    cutoffs.pop(topic, None)
        try:
            await self._emit(event)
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
