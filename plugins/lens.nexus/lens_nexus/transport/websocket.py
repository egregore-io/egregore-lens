"""Raw, reconnecting Nexus agent-session WebSocket transport."""

from __future__ import annotations

import asyncio
import json
import logging
import time
from collections import deque
from dataclasses import dataclass
from typing import Any
from urllib.parse import urlencode

import aiohttp
import httpx
from pydantic import ValidationError

from ..config import NexusAuth, normalize_gateway_url
from ..errors import NexusProtocolError
from ..send_timing import SendTiming, current_send
from ..models.hook_requests import HOOK_FRAMES
from ..models.sessions import FrozenSessionModelSelection, PromptOutcome, QueueCommand, QueueReceipt, QueueSnapshot, TerminalCommandReceipt
from .observability import emit_transport_event, inject_transport_trace_header

logger = logging.getLogger(__name__)


def _trace_headers(base: dict[str, str]) -> dict[str, str]:
    return inject_transport_trace_header(base)


def _emit_ws_event(
    event: str,
    summary: str,
    *,
    level: str = "warn",
    error: Exception | None = None,
) -> None:
    emit_transport_event(
        event=event,
        level=level,
        component="lens.nexus",
        summary=summary,
        outcome="fail" if error else "ok",
        error={"kind": type(error).__name__, "message": str(error)} if error else None,
    )


@dataclass(frozen=True, slots=True)
class SessionTarget:
    gateway: str
    agent_id: str
    session_id: str
    name: str | None = None
    node: str | None = None

    def __post_init__(self) -> None:
        object.__setattr__(self, "gateway", normalize_gateway_url(self.gateway))
        if not isinstance(self.agent_id, str) or not self.agent_id.strip():
            raise ValueError("session binding requires a stable agent_id")
        if not isinstance(self.session_id, str) or not self.session_id.strip():
            raise ValueError("session binding requires an expected session_id")
        if self.name is not None and not self.name:
            raise ValueError("session name hint must not be empty")
        if self.node is not None:
            clean_node = self.node.strip().lower()
            if not clean_node:
                raise ValueError("session node hint must not be empty")
            object.__setattr__(self, "node", clean_node)

    @property
    def ws_url(self) -> str:
        base = httpx.URL(self.gateway)
        scheme = "wss" if base.scheme == "https" else "ws"
        params: dict[str, str] = {}
        if self.name is not None:
            params["session"] = self.name
        params["agentId"] = self.agent_id
        params["expectedSessionId"] = self.session_id
        if self.node is not None:
            params["node"] = self.node
        params["historyTurns"] = "0"
        query = urlencode(params)
        return str(
            base.copy_with(
                scheme=scheme,
                path="/api/agui/ws",
                query=query.encode("ascii"),
            )
        )


def _non_negative_wire_int(value: Any) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        return 0
    return value


def _merge_native_queue(
    previous: dict[str, Any] | None,
    incoming: dict[str, Any] | None,
    *,
    observation: dict[str, Any] | None = None,
) -> dict[str, Any] | None:
    """Merge nativeQueue monotonically per (sessionId, owner), revoking only on positive binding loss."""
    prev = dict(previous) if isinstance(previous, dict) else None
    inc = (
        {key: value for key, value in incoming.items() if key != "t"}
        if isinstance(incoming, dict)
        else None
    )
    obs_owner = (
        observation.get("owner").strip()
        if isinstance(observation, dict)
        and isinstance(observation.get("owner"), str)
        and observation.get("owner").strip()
        else None
    )
    obs_state = (
        observation.get("state")
        if isinstance(observation, dict) and isinstance(observation.get("state"), str)
        else None
    )
    if (
        obs_owner
        and prev is not None
        and isinstance(prev.get("owner"), str)
        and prev.get("owner")
        and prev.get("owner") != obs_owner
    ):
        prev = None
    if (
        obs_owner
        and inc is not None
        and isinstance(inc.get("owner"), str)
        and inc.get("owner")
        and inc.get("owner") != obs_owner
    ):
        inc = None
    if inc is None:
        if obs_state in ("unavailable", "unknown"):
            return None
        return prev
    if prev is None or prev.get("sessionId") != inc.get("sessionId"):
        return inc
    prev_owner = prev.get("owner") if isinstance(prev.get("owner"), str) and prev.get("owner") else None
    inc_owner = inc.get("owner") if isinstance(inc.get("owner"), str) and inc.get("owner") else None
    if prev_owner and not inc_owner:
        return prev
    if prev_owner and inc_owner and prev_owner == inc_owner:
        old_rev = _non_negative_wire_int(prev.get("revision"))
        new_rev = _non_negative_wire_int(inc.get("revision"))
        if new_rev < old_rev:
            return prev
        if (
            new_rev == old_rev
            and prev.get("sending") is True
            and inc.get("sending") is not True
            and _non_negative_wire_int(inc.get("trayCount")) > 0
        ):
            prev_sn = prev.get("lastSendNow") if isinstance(prev.get("lastSendNow"), dict) else None
            inc_sn = inc.get("lastSendNow") if isinstance(inc.get("lastSendNow"), dict) else None
            if (
                prev_sn is not None
                and inc_sn is not None
                and _non_negative_wire_int(prev_sn.get("seq"))
                == _non_negative_wire_int(inc_sn.get("seq"))
            ):
                return {**inc, "sending": True, "sendNowAvailable": False}
    return inc


class SessionStream:
    def __init__(
        self,
        target: SessionTarget,
        *,
        auth: NexusAuth | None = None,
        connect: bool = True,
    ) -> None:
        self.target = target
        self.auth = (auth or NexusAuth()).bound_to(target.gateway)
        headers = self.auth.headers_for(target.gateway)
        headers.pop("x-nexus-csrf", None)
        self.headers = headers
        self.protocols = (
            (f"nexus-csrf.{self.auth.csrf_token}",)
            if self.auth.human_cookie and self.auth.csrf_token
            else ()
        )
        self._connect = connect
        self._outbound: deque[dict[str, Any]] = deque()
        self._outbound_event = asyncio.Event()
        self._binding_ready = asyncio.Event()
        self._pending: dict[str, dict[str, Any]] = {}
        self._send_timings: dict[str, SendTiming] = {}
        self._queued_ids: set[str] = set()
        self._attempted_inputs: set[str] = set()
        self._input_results: dict[str, dict[str, Any]] = {}
        self._steer_results: dict[str, dict[str, Any]] = {}
        self._interrupt_results: dict[str, dict[str, Any]] = {}
        self._command_receipts: dict[str, dict[str, Any]] = {}
        self._known_command_ids: dict[str, str] = {}
        self._mutation_results: dict[str, dict[str, Any]] = {}
        self._command_results: dict[str, dict[str, Any]] = {}
        self._pending_command_ids: set[str] = set()
        self._catalog: dict[str, Any] | None = None
        self._queue_snapshot: dict[str, Any] | None = None
        self._native_queue: dict[str, Any] | None = None
        self._terminal_snapshot_sequence = 0
        self._events: deque[dict[str, Any]] = deque(maxlen=500)
        self._closed = False
        self._runner: asyncio.Task[None] | None = None

    @property
    def ws_url(self) -> str:
        return self.target.ws_url

    @property
    def outbound_size(self) -> int:
        return len(self._outbound)

    @property
    def pending_ids(self) -> tuple[str, ...]:
        return tuple(self._pending)

    def start(self) -> None:
        if not self._connect or self._closed:
            return
        if self._runner is None or self._runner.done():
            self._runner = asyncio.create_task(self._run())

    async def close(self) -> None:
        self.invalidate()
        if self._runner is not None:
            self._runner.cancel()
            await asyncio.gather(self._runner, return_exceptions=True)

    def invalidate(self) -> None:
        """Retain inspectable original facts, but forbid old-auth sends/results."""
        self._closed = True
        self._outbound_event.set()
        if self._runner is not None:
            self._runner.cancel()

    def enqueue_input(
        self,
        text: str,
        *,
        client_message_id: str,
        model_selection: FrozenSessionModelSelection | None = None,
        metadata: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        frame: dict[str, Any] = {
            "t": "input",
            "text": text,
            "clientMessageId": client_message_id,
            "agentId": self.target.agent_id,
            "expectedSessionId": self.target.session_id,
        }
        if metadata is not None:
            frame["metadata"] = metadata
        if model_selection is not None:
            try:
                selection = FrozenSessionModelSelection.model_validate(
                    model_selection
                )
            except ValidationError as error:
                raise NexusProtocolError(
                    "configured prompt carries an invalid model selection"
                ) from error
            if selection.expected_session_id != self.target.session_id:
                raise NexusProtocolError(
                    "configured prompt selection belongs to a different "
                    "runtime session"
                )
            frame["modelSelection"] = selection.model_dump(
                by_alias=True,
                exclude_defaults=True,
            )
        return self._enqueue_pending(
            frame,
            client_message_id,
        )

    def enqueue_steer(
        self, text: str, *, client_message_id: str
    ) -> dict[str, Any]:
        return self._enqueue_pending(
            {
                "t": "steer",
                **self._identity(),
                "target": self._target_ref(),
                "text": text,
                "clientMessageId": client_message_id,
            },
            client_message_id,
        )

    def enqueue_interrupt(self, *, client_message_id: str) -> dict[str, Any]:
        return self._enqueue_pending(
            {
                "t": "interrupt",
                **self._identity(),
                "target": self._target_ref(),
                "clientMessageId": client_message_id,
            },
            client_message_id,
        )

    def enqueue_queue_mutation(
        self,
        frame: str,
        *,
        client_mutation_id: str,
        payload: dict[str, Any],
    ) -> dict[str, Any]:
        envelope_keys = {
            "t", "agentId", "expectedSessionId", "target",
            "clientMutationId", "clientMessageId", "clientCommandId",
        }
        if envelope_keys.intersection(payload):
            raise NexusProtocolError(
                "queue payload cannot override the bound command envelope"
            )
        return self._enqueue_pending(
            {
                "t": frame,
                **self._identity(),
                "clientMutationId": client_mutation_id,
                **payload,
            },
            client_mutation_id,
        )

    def enqueue_commands_list(self) -> None:
        frame: dict[str, Any] = {"t": "commands.list"}
        if self.target.name is not None:
            frame["target"] = self.target.name
        self._enqueue(frame)

    def enqueue_command(
        self,
        command: str,
        *,
        args: dict[str, Any] | None,
        client_command_id: str,
    ) -> None:
        if (
            client_command_id in self._pending_command_ids
            or len(self._pending_command_ids) >= 128
        ):
            raise NexusProtocolError(
                "structured command is already pending or correlation capacity reached"
            )
        frame: dict[str, Any] = {
            "t": "command",
            **self._identity(),
            "name": command,
            "clientCommandId": client_command_id,
        }
        if self.target.name is not None:
            frame["target"] = self.target.name
        if args:
            frame["args"] = args
        self._pending_command_ids.add(client_command_id)
        self._enqueue(frame)

    def _identity(self) -> dict[str, str]:
        return {
            "agentId": self.target.agent_id,
            "expectedSessionId": self.target.session_id,
        }

    def _target_ref(self) -> dict[str, str]:
        target = self._identity()
        if self.target.name is not None:
            target = {"name": self.target.name, **target}
        return target

    def _enqueue_pending(
        self, frame: dict[str, Any], correlation_id: str
    ) -> dict[str, Any]:
        if self._closed:
            raise NexusProtocolError("session stream is closed")
        if correlation_id in self._pending:
            raise RuntimeError(
                f"{correlation_id} is already awaiting acknowledgement"
            )
        self._pending[correlation_id] = frame
        if frame["t"] in ("input", "steer") and (timing := current_send.get()):
            timing.queued = time.monotonic_ns()
            self._send_timings[correlation_id] = timing
        self._queued_ids.add(correlation_id)
        self._enqueue(frame)
        return frame

    def _enqueue(self, frame: dict[str, Any]) -> None:
        self._outbound.append(frame)
        self._outbound_event.set()

    async def next_outbound(self) -> dict[str, Any]:
        while not self._outbound:
            self._outbound_event.clear()
            await self._outbound_event.wait()
        frame = self._outbound.popleft()
        if not self._outbound:
            self._outbound_event.clear()
        return frame

    def mark_sent(self, frame: dict[str, Any]) -> None:
        correlation_id = frame.get("clientMessageId") or frame.get(
            "clientMutationId"
        )
        if isinstance(correlation_id, str):
            self._queued_ids.discard(correlation_id)
            if frame.get("t") in ("input", "steer"):
                self._attempted_inputs.add(correlation_id)

    def requeue_pending(self) -> None:
        missing = [
            frame
            for correlation_id, frame in self._pending.items()
            if correlation_id not in self._queued_ids
            and correlation_id not in self._attempted_inputs
        ]
        for frame in reversed(missing):
            correlation_id = frame.get("clientMessageId") or frame.get(
                "clientMutationId"
            )
            if isinstance(correlation_id, str):
                self._queued_ids.add(correlation_id)
            self._outbound.appendleft(frame)
        if missing:
            self._outbound_event.set()

    def feed_frame(self, frame: dict[str, Any]) -> None:
        if self._closed:
            return
        frame_type = frame.get("t")
        if frame_type in HOOK_FRAMES:
            return  # Sensitive prompts use the dedicated ephemeral hook stream.
        if frame_type == "session.bound":
            self._require_target_session(frame, required=True)
            if frame.get("agentId") != self.target.agent_id:
                raise NexusProtocolError("session binding has a foreign stable agent")
            expected_node = (
                self.target.node.strip().lower()
                if isinstance(self.target.node, str) and self.target.node.strip()
                else None
            )
            frame_node_raw = frame.get("node")
            frame_node = (
                frame_node_raw.strip().lower()
                if isinstance(frame_node_raw, str) and frame_node_raw.strip()
                else None
            )
            if expected_node is None:
                if frame_node is not None or frame.get("remote") is True:
                    raise NexusProtocolError(
                        "local session binding received a remote peer session"
                    )
            elif frame_node != expected_node:
                raise NexusProtocolError(
                    f"remote session binding node mismatch: expected {expected_node}, got {frame_node or 'none'}"
                )
            self._binding_ready.set()
            return
        if frame_type == "queue.snapshot":
            observed = frame.get("sessionId")
            if observed != self.target.session_id:
                target = self.target.name or self.target.agent_id
                raise NexusProtocolError(
                    f"runtime session changed for {target}: expected "
                    f"{self.target.session_id}, received {observed or 'none'}"
                )
            self.reconcile_queue_snapshot(frame)
            prev_snapshot = self._queue_snapshot if isinstance(self._queue_snapshot, dict) else None
            prev_nq = (
                prev_snapshot.get("nativeQueue")
                if prev_snapshot and isinstance(prev_snapshot.get("nativeQueue"), dict)
                else self._native_queue
            )
            merged_nq = _merge_native_queue(
                prev_nq,
                frame.get("nativeQueue") if isinstance(frame.get("nativeQueue"), dict) else None,
                observation=frame.get("observation") if isinstance(frame.get("observation"), dict) else None,
            )
            self._native_queue = merged_nq
            next_snapshot = dict(frame)
            if merged_nq is not None:
                next_snapshot["nativeQueue"] = merged_nq
            else:
                next_snapshot.pop("nativeQueue", None)
            self._queue_snapshot = next_snapshot
            self._binding_ready.set()
            return
        if frame_type in ("queue.state", "queue.send_now"):
            self._require_target_session(frame, required=True)
            if frame_type == "queue.state":
                obs = (
                    self._queue_snapshot.get("observation")
                    if isinstance(self._queue_snapshot, dict)
                    else None
                )
                prev_nq = (
                    self._queue_snapshot.get("nativeQueue")
                    if isinstance(self._queue_snapshot, dict)
                    and isinstance(self._queue_snapshot.get("nativeQueue"), dict)
                    else self._native_queue
                )
                merged_nq = _merge_native_queue(
                    prev_nq,
                    frame,
                    observation=obs if isinstance(obs, dict) else None,
                )
                self._native_queue = merged_nq
                if merged_nq is not None and isinstance(self._queue_snapshot, dict):
                    self._queue_snapshot = {**self._queue_snapshot, "nativeQueue": merged_nq}
            return
        if frame_type in ("input.ack", "input.err"):
            self._require_target_session(
                frame,
                required=frame_type == "input.ack",
            )
            if frame_type == "input.ack":
                self._validate_input_ack(frame)
            self._store_terminal(self._input_results, frame, "clientMessageId", settle=frame_type == "input.ack")
            return
        if frame_type in ("steer.ack", "steer.err"):
            self._require_target_session(frame, required=frame_type == "steer.ack")
            self._store_terminal(
                self._steer_results,
                frame,
                "clientMessageId",
                settle=not self._is_acceptance_timeout(frame),
            )
            return
        if frame_type in ("interrupt.ack", "interrupt.err"):
            self._require_target_session(frame, required=frame_type == "interrupt.ack")
            self._store_terminal(
                self._interrupt_results, frame, "clientMessageId"
            )
            return
        if frame_type == "command.receipt":
            self._require_target_session(frame, required=True)
            try:
                TerminalCommandReceipt.model_validate(frame)
            except (ValueError, TypeError) as error:
                raise NexusProtocolError("invalid terminal receipt envelope") from error
            client_id = frame.get("clientId")
            if isinstance(client_id, str) and client_id:
                pending = self._pending.get(client_id)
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
                    and self._receipt_operation(frame) != original_operation
                    and not (
                        original_operation == "input"
                        and self._receipt_operation(frame) == "steer"
                        and self._known_command_ids.get(client_id) == frame["commandId"]
                    )
                ):
                    raise NexusProtocolError(
                        "receipt operation does not match the pending operation"
                    )
                if (
                    frame.get("commandKind") in {"harness.prompt", "harness.steer"}
                    and not self._associate_command(client_id, frame["commandId"], owned=False)
                ):
                    return
                previous = self._command_receipts.get(client_id)
                if previous is not None:
                    if previous != frame:
                        raise NexusProtocolError("conflicting terminal receipt")
                    return
                if len(self._command_receipts) >= 128:
                    self._command_receipts.pop(next(iter(self._command_receipts)))
                self._command_receipts[client_id] = frame
                self._settle(client_id)
            return
        if frame_type == "command.transition":
            self._require_target_session(frame, required=True)
            try:
                transition = QueueCommand.model_validate(frame)
            except (ValueError, TypeError) as error:
                raise NexusProtocolError("invalid queue transition") from error
            client_id, command_id = frame.get("clientMessageId"), frame.get("commandId")
            pending = self._pending.get(client_id) if isinstance(client_id, str) else None
            if (
                pending and transition.seq > 0 and transition.revision > 0
                and pending.get("t") in {"input", "steer"}
                and frame.get("commandKind") in {"harness.prompt", "harness.steer"}
            ):
                self._associate_command(
                    client_id, command_id, owned=frame.get("correlationOwned") is True
                )
        if frame_type in ("queue.mutation.ack", "queue.mutation.err"):
            self._require_target_session(frame, required=frame_type == "queue.mutation.ack")
            self._store_terminal(
                self._mutation_results, frame, "clientMutationId"
            )
            return
        if frame_type == "commands.catalog":
            self._catalog = frame
            return
        if frame_type in ("command.done", "command.err", "commands.err"):
            self._require_target_session(frame, required=False)
            correlation = frame.get("clientCommandId")
            if isinstance(correlation, str) and correlation in self._pending_command_ids:
                self._pending_command_ids.remove(correlation)
                self._command_results[correlation] = frame
            return
        if isinstance(frame, dict):
            self._events.append(frame)

    def _require_target_session(
        self,
        frame: dict[str, Any],
        *,
        required: bool,
    ) -> None:
        observed = frame.get("sessionId")
        if observed == self.target.session_id:
            return
        if "sessionId" not in frame and not required:
            return
        target = self.target.name or self.target.agent_id
        raise NexusProtocolError(
            f"runtime session changed for {target}: expected "
            f"{self.target.session_id}, received {observed or 'none'}"
        )

    def _store_terminal(
        self,
        destination: dict[str, dict[str, Any]],
        frame: dict[str, Any],
        key: str,
        *,
        settle: bool = True,
    ) -> None:
        correlation = frame.get(key)
        if not isinstance(correlation, str) or not correlation:
            return
        family = str(frame.get("t", "")).rsplit(".", 1)[0]
        pending = self._pending.get(correlation)
        if pending is not None:
            operation = pending.get("t")
            matches = (
                operation in {"queue.cancel", "queue.edit", "queue.reorder", "queue.redirect"}
                if family == "queue.mutation" else operation == family
            )
        else:
            matches = correlation in destination or self._receipt_operation(
                self._command_receipts.get(correlation)
            ) == family
        if not matches:
            raise NexusProtocolError(
                "reply operation does not match the retained command operation"
            )
        previous = destination.get(correlation)
        if correlation in self._command_receipts or (previous and previous.get("queueTerminal")):
            return
        if previous and (previous.get("t") == "input.ack" or previous.get("queueReceipt")) and frame.get("t") == "input.err":
            return
        destination[correlation] = frame
        if settle:
            self._settle(correlation)

    def _associate_command(self, client_id: str, command_id: Any, *, owned: bool) -> bool:
        if not isinstance(command_id, str) or not command_id.strip():
            raise NexusProtocolError("invalid command identity")
        known = self._known_command_ids.get(client_id)
        if known is not None and known != command_id:
            raise NexusProtocolError("command identity conflicts with original operation")
        if any(
            other != client_id and command == command_id
            for other, command in self._known_command_ids.items()
        ):
            raise NexusProtocolError("client identity conflicts with original command")
        if known is None and not owned:
            return False
        if known is None:
            if len(self._known_command_ids) >= 128:
                self._known_command_ids.pop(next(iter(self._known_command_ids)))
            self._known_command_ids[client_id] = command_id
        return True

    def _validate_input_ack(self, frame: dict[str, Any]) -> None:
        original = self._pending.get(frame.get("clientMessageId"))
        if original is not None and original.get("t") != "input":
            raise NexusProtocolError("reply operation does not match original input")
        if original is None and frame.get("clientMessageId") not in self._known_command_ids:
            raise NexusProtocolError("reply operation has no original input")
        try:
            receipt = QueueReceipt.model_validate(frame)
        except (ValueError, TypeError) as error:
            raise NexusProtocolError("invalid queue acknowledgement") from error
        if not receipt.command_id.strip() or any(
            type(frame.get(key)) is not int or frame[key] < 0
            for key in ("revision", "seq")
        ):
            raise NexusProtocolError("invalid queue acknowledgement identity or sequence")
        client_id = receipt.client_message_id
        if not client_id or receipt.session_id != self.target.session_id:
            raise NexusProtocolError("queue acknowledgement identity mismatch")
        pending = self._pending.get(client_id)
        if not pending and client_id not in self._known_command_ids:
            raise NexusProtocolError("reply operation has no original input")
        if pending and pending.get("t") != "input":
            raise NexusProtocolError("reply operation does not match original input")
        self._associate_command(client_id, receipt.command_id, owned=True)

    def prompt_outcome(self, client_id: str) -> PromptOutcome | None:
        terminal = self._command_receipts.get(client_id)
        if terminal and terminal.get("commandKind") in {"harness.prompt", "harness.steer"}:
            uncertain = (
                terminal.get("state") == "failed"
                and terminal.get("error", {}).get("code") == -32011
            )
            return PromptOutcome(
                disposition="terminal_uncertain" if uncertain else "acknowledged",
                sessionId=self.target.session_id,
                clientMessageId=client_id,
                terminal=terminal,
            )
        result = self._input_results.get(client_id)
        if result and (terminal := result.get("queueTerminal")):
            uncertain = (
                terminal.get("state") == "failed"
                and terminal.get("errorCode") == -32011
            )
            return PromptOutcome(
                disposition="terminal_uncertain" if uncertain else "acknowledged",
                sessionId=self.target.session_id,
                clientMessageId=client_id,
                queueTerminal=terminal,
            )
        if result and (result.get("t") == "input.ack" or result.get("queueReceipt")):
            return PromptOutcome(
                disposition="acknowledged", sessionId=self.target.session_id,
                clientMessageId=client_id, receipt=result.get("queueReceipt", result),
            )
        if result:
            return PromptOutcome(
                disposition="ack_pending_uncertain", sessionId=self.target.session_id,
                clientMessageId=client_id,
            )
        return None

    def reconcile_queue_snapshot(self, value: Any) -> None:
        """Recover original input admission from owned durable facts, never resend.

        A queued/claimed/started row proves daemon acceptance only. Preserve its
        actual state rather than synthesizing native receipt or completion. An
        absent row proves nothing; this read does not hydrate the WS stream.
        """
        if self._closed:
            return
        try:
            snapshot = QueueSnapshot.model_validate(value)
            if snapshot.session_id != self.target.session_id:
                raise ValueError("foreign snapshot session")
            identities = dict(self._known_command_ids)
            commands_to_clients = {command_id: cid for cid, command_id in identities.items()}
            seen_commands: set[str] = set()
            for command in snapshot.commands:
                if command.command_id in seen_commands:
                    raise ValueError("duplicate snapshot command")
                seen_commands.add(command.command_id)
                if not command.command_id.strip() or command.session_id != self.target.session_id:
                    raise ValueError("invalid snapshot command identity")
                cid = command.client_message_id
                if cid:
                    known = self._known_command_ids.get(cid) or identities.get(cid)
                    if known and known != command.command_id:
                        raise ValueError("snapshot conflicts with known command identity")
                    if (
                        command.command_id in commands_to_clients
                        and commands_to_clients[command.command_id] != cid
                    ):
                        raise ValueError("snapshot conflicts with known client identity")
                    identities[cid] = command.command_id
                    commands_to_clients[command.command_id] = cid
        except (ValueError, TypeError) as error:
            raise NexusProtocolError("invalid terminal snapshot authority") from error
        # Validation of the whole batch precedes every mutation. This method has
        # no await, so retirement and same-loop deque removal are atomic.
        if (
            snapshot.seq <= 0 or snapshot.revision <= 0
            or snapshot.seq < max(
                self._terminal_snapshot_sequence,
                (self._queue_snapshot or {}).get("seq", 0),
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
            pending = self._pending.get(cid) if cid else None
            if not pending or pending.get("t") not in {"input", "steer"}:
                continue
            terminal = command.state in {"completed", "failed", "cancelled"}
            expected_mode = "queue" if pending["t"] == "input" else "redirect"
            if self._known_command_ids.get(cid) != command.command_id and (
                (not terminal and command.mode != expected_mode)
                or (terminal and command.mode is not None and command.mode != expected_mode)
            ):
                continue
            if not terminal and (
                pending.get("t") != "input"
                or command.state not in {"queued", "claimed", "started"}
                or command.seq <= 0 or command.revision <= 0
                or command.correlation_owned is not True
            ):
                continue
            if not self._associate_command(
                cid, command.command_id, owned=command.correlation_owned is True
            ):
                continue
            destination = self._input_results if pending["t"] == "input" else self._steer_results
            if terminal:
                destination[cid] = {"queueTerminal": command.model_dump(by_alias=True, exclude_none=True)}
            else:
                # Internal result, not a fabricated input.ack wire frame.
                receipt = QueueReceipt(
                    commandId=command.command_id, clientMessageId=cid,
                    sessionId=command.session_id, state=command.state,
                    revision=command.revision, seq=command.seq,
                )
                destination[cid] = {"queueReceipt": receipt.model_dump(by_alias=True)}
            self._settle(cid)

    def _receipt_operation(self, receipt: dict[str, Any] | None) -> str | None:
        if (
            not isinstance(receipt, dict)
            or receipt.get("sessionId") != self.target.session_id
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

    def _settle(self, correlation_id: str) -> None:
        self._pending.pop(correlation_id, None)
        self._send_timings.pop(correlation_id, None)
        self._attempted_inputs.discard(correlation_id)
        self._queued_ids.discard(correlation_id)
        self._outbound = deque(
            frame
            for frame in self._outbound
            if frame.get("clientMessageId") != correlation_id
            and frame.get("clientMutationId") != correlation_id
        )

    @staticmethod
    def _is_acceptance_timeout(frame: dict[str, Any]) -> bool:
        return (
            frame.get("t") == "steer.err"
            and frame.get("status") == 503
            and "timed out" in str(frame.get("error") or "").lower()
        )

    def input_result(self, correlation_id: str) -> dict[str, Any] | None:
        return self._input_results.get(correlation_id)

    def steer_result(self, correlation_id: str) -> dict[str, Any] | None:
        return self._steer_results.get(correlation_id)

    def interrupt_result(self, correlation_id: str) -> dict[str, Any] | None:
        return self._interrupt_results.get(correlation_id)

    def command_receipt(self, correlation_id: str) -> dict[str, Any] | None:
        return self._command_receipts.get(correlation_id)

    def mutation_result(self, correlation_id: str) -> dict[str, Any] | None:
        return self._mutation_results.get(correlation_id)

    def command_result(self, correlation_id: str) -> dict[str, Any] | None:
        return self._command_results.get(correlation_id)

    def catalog(self) -> dict[str, Any] | None:
        return self._catalog

    def queue_snapshot(self) -> dict[str, Any] | None:
        return self._queue_snapshot

    def events(self) -> tuple[dict[str, Any], ...]:
        return tuple(self._events)

    async def _run(self) -> None:
        backoff = 1.0
        while not self._closed:
            try:
                await self._run_once()
                backoff = 1.0
            except asyncio.CancelledError:
                raise
            except (aiohttp.ClientError, OSError, RuntimeError) as err:
                logger.warning(
                    "Nexus session websocket disconnected (%s); reconnecting in %.1fs",
                    err,
                    backoff,
                )
                _emit_ws_event(
                    "lens.nexus.ws_disconnect",
                    f"session websocket disconnected; reconnecting in {backoff:.1f}s",
                    error=err,
                )
                self.requeue_pending()
                await asyncio.sleep(backoff)
                backoff = min(backoff * 2, 8.0)

    async def _run_once(self) -> None:
        ws_headers = _trace_headers(self.headers)
        async with aiohttp.ClientSession(headers=ws_headers) as session:
            async with session.ws_connect(
                self.ws_url,
                heartbeat=15,
                protocols=self.protocols,
            ) as websocket:
                self._binding_ready.clear()
                sender = asyncio.create_task(self._send(websocket))
                receiver = asyncio.create_task(self._receive(websocket))
                try:
                    done, _pending = await asyncio.wait(
                        {sender, receiver}, return_when=asyncio.FIRST_COMPLETED
                    )
                    for task in done:
                        error = task.exception()
                        if error is not None:
                            raise error
                    raise RuntimeError("session websocket ended")
                finally:
                    sender.cancel()
                    receiver.cancel()
                    await asyncio.gather(sender, receiver, return_exceptions=True)
                    self.requeue_pending()

    async def _send(self, websocket: aiohttp.ClientWebSocketResponse) -> None:
        while not self._closed:
            await self._binding_ready.wait()
            frame = await self.next_outbound()
            correlation = frame.get("clientMessageId") or frame.get("clientMutationId")
            if isinstance(correlation, str) and correlation not in self._pending:
                continue
            # A send can reach the Gateway even if its await raises or is
            # canceled. Inspect the original ID afterwards; never replay input.
            if frame.get("t") in ("input", "steer"):
                self.mark_sent(frame)
                if timing := self._send_timings.pop(correlation, None):
                    timing.emit("submit")
            try:
                await websocket.send_json(frame)
            except BaseException:
                correlation = frame.get("clientMessageId") or frame.get(
                    "clientMutationId"
                )
                if isinstance(correlation, str):
                    self._queued_ids.discard(correlation)
                self.requeue_pending()
                raise
            self.mark_sent(frame)

    async def _receive(self, websocket: aiohttp.ClientWebSocketResponse) -> None:
        async for message in websocket:
            if message.type == aiohttp.WSMsgType.TEXT:
                try:
                    frame = json.loads(message.data)
                except json.JSONDecodeError as err:
                    logger.warning("Nexus session websocket received invalid JSON frame: %s", err)
                    continue
                if isinstance(frame, dict):
                    self.feed_frame(frame)
            elif message.type in (
                aiohttp.WSMsgType.CLOSED,
                aiohttp.WSMsgType.CLOSE,
                aiohttp.WSMsgType.ERROR,
            ):
                raise RuntimeError("session websocket closed")
