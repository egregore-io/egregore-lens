"""Raw, reconnecting Nexus agent-session WebSocket transport."""

from __future__ import annotations

import asyncio
import json
from collections import deque
from dataclasses import dataclass
from typing import Any
from urllib.parse import urlencode

import aiohttp
import httpx
from pydantic import ValidationError

from ..config import NexusAuth, normalize_gateway_url
from ..errors import NexusProtocolError
from ..models.sessions import FrozenSessionModelSelection


@dataclass(frozen=True, slots=True)
class SessionTarget:
    gateway: str
    agent_id: str
    session_id: str
    name: str | None = None

    def __post_init__(self) -> None:
        object.__setattr__(self, "gateway", normalize_gateway_url(self.gateway))
        if not self.agent_id:
            raise ValueError("session binding requires a stable agent_id")
        if not self.session_id:
            raise ValueError("session binding requires an expected session_id")
        if self.name is not None and not self.name:
            raise ValueError("session name hint must not be empty")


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
        self._queued_ids: set[str] = set()
        self._input_results: dict[str, dict[str, Any]] = {}
        self._steer_results: dict[str, dict[str, Any]] = {}
        self._interrupt_results: dict[str, dict[str, Any]] = {}
        self._command_receipts: dict[str, dict[str, Any]] = {}
        self._mutation_results: dict[str, dict[str, Any]] = {}
        self._command_results: dict[str, dict[str, Any]] = {}
        self._catalog: dict[str, Any] | None = None
        self._queue_snapshot: dict[str, Any] | None = None
        self._events: deque[dict[str, Any]] = deque(maxlen=500)
        self._closed = False
        self._runner: asyncio.Task[None] | None = None

    @property
    def ws_url(self) -> str:
        base = httpx.URL(self.target.gateway)
        scheme = "wss" if base.scheme == "https" else "ws"
        params: dict[str, str] = {}
        if self.target.name is not None:
            params["session"] = self.target.name
        params["agentId"] = self.target.agent_id
        params["historyTurns"] = "0"
        query = urlencode(params)
        return str(
            base.copy_with(
                scheme=scheme,
                path="/api/agui/ws",
                query=query.encode("ascii"),
            )
        )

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
        self._closed = True
        self._outbound_event.set()
        if self._runner is not None:
            self._runner.cancel()
            await asyncio.gather(self._runner, return_exceptions=True)

    def enqueue_input(
        self,
        text: str,
        *,
        client_message_id: str,
        model_selection: FrozenSessionModelSelection | None = None,
    ) -> dict[str, Any]:
        frame: dict[str, Any] = {
            "t": "input",
            "text": text,
            "clientMessageId": client_message_id,
            "agentId": self.target.agent_id,
        }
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
        return self._enqueue_pending(
            {
                "t": frame,
                "agentId": self.target.agent_id,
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
        frame: dict[str, Any] = {
            "t": "command",
            "name": command,
            "clientCommandId": client_command_id,
        }
        if self.target.name is not None:
            frame["target"] = self.target.name
        if args:
            frame["args"] = args
        self._enqueue(frame)

    def _target_ref(self) -> dict[str, str]:
        target = {"agentId": self.target.agent_id}
        if self.target.name is not None:
            target = {"name": self.target.name, **target}
        return target

    def _enqueue_pending(
        self, frame: dict[str, Any], correlation_id: str
    ) -> dict[str, Any]:
        if correlation_id in self._pending:
            raise RuntimeError(
                f"{correlation_id} is already awaiting acknowledgement"
            )
        self._pending[correlation_id] = frame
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

    def requeue_pending(self) -> None:
        missing = [
            frame
            for correlation_id, frame in self._pending.items()
            if correlation_id not in self._queued_ids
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
        frame_type = frame.get("t")
        if frame_type == "queue.snapshot":
            observed = frame.get("sessionId")
            if observed != self.target.session_id:
                target = self.target.name or self.target.agent_id
                raise NexusProtocolError(
                    f"runtime session changed for {target}: expected "
                    f"{self.target.session_id}, received {observed or 'none'}"
                )
            self._queue_snapshot = frame
            self._binding_ready.set()
            return
        if frame_type in ("input.ack", "input.err"):
            self._require_target_session(
                frame,
                required=frame_type == "input.ack",
            )
            self._store_terminal(
                self._input_results, frame, "clientMessageId"
            )
            return
        if frame_type in ("steer.ack", "steer.err"):
            self._store_terminal(
                self._steer_results,
                frame,
                "clientMessageId",
                settle=not self._is_acceptance_timeout(frame),
            )
            return
        if frame_type in ("interrupt.ack", "interrupt.err"):
            self._store_terminal(
                self._interrupt_results, frame, "clientMessageId"
            )
            return
        if frame_type == "command.receipt":
            self._require_target_session(frame, required=True)
            client_id = frame.get("clientId")
            if isinstance(client_id, str) and client_id:
                self._command_receipts[client_id] = frame
                if frame.get("state") == "completed":
                    self._settle(client_id)
            return
        if frame_type in ("queue.mutation.ack", "queue.mutation.err"):
            self._store_terminal(
                self._mutation_results, frame, "clientMutationId"
            )
            return
        if frame_type == "commands.catalog":
            self._catalog = frame
            return
        if frame_type in ("command.done", "command.err", "commands.err"):
            correlation = frame.get("clientCommandId")
            if isinstance(correlation, str) and correlation:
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
        if observed is None and not required:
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
        destination[correlation] = frame
        if settle:
            self._settle(correlation)

    def _settle(self, correlation_id: str) -> None:
        self._pending.pop(correlation_id, None)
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
            except (aiohttp.ClientError, OSError, RuntimeError):
                self.requeue_pending()
                await asyncio.sleep(backoff)
                backoff = min(backoff * 2, 8.0)

    async def _run_once(self) -> None:
        async with aiohttp.ClientSession(headers=self.headers) as session:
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
                except json.JSONDecodeError:
                    continue
                if isinstance(frame, dict):
                    self.feed_frame(frame)
            elif message.type in (
                aiohttp.WSMsgType.CLOSED,
                aiohttp.WSMsgType.CLOSE,
                aiohttp.WSMsgType.ERROR,
            ):
                raise RuntimeError("session websocket closed")
