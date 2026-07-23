from __future__ import annotations

import asyncio
import uuid
from typing import Any
from urllib.parse import quote

from pydantic import ValidationError

from ..errors import NexusProtocolError, NexusUpstreamError
from ..models import (
    CommandCatalog,
    FrozenSessionModelSelection,
    InterruptResult,
    Ok,
    QueueMutationResult,
    QueueReceipt,
    QueueSnapshot,
    SessionModelCatalog,
    SteerResult,
)
from ..transport.websocket import SessionStream, SessionTarget
from .base import Resource


class SessionsResource(Resource):
    def bind(
        self,
        *,
        agent_id: str,
        session_id: str,
        name: str | None = None,
    ) -> "BoundSession":
        gateway = self._client.configured_gateway
        if gateway is None:
            raise ValueError(
                "resolve the Nexus gateway before binding a session"
            )
        return BoundSession(
            self._client,
            SessionTarget(
                gateway=gateway,
                name=name,
                agent_id=agent_id,
                session_id=session_id,
            ),
        )

    async def queue_snapshot(
        self, *, name: str, agent_id: str | None = None
    ) -> QueueSnapshot:
        transport = await self._transport()
        params = {"name": name}
        if agent_id:
            params["agentId"] = agent_id
        payload = await transport.get(
            "/api/conversation/prompt",
            params=params,
        )
        try:
            return QueueSnapshot.model_validate(payload)
        except Exception as error:
            raise NexusProtocolError(
                f"Nexus returned an invalid queue snapshot for {name}"
            ) from error


class BoundSession:
    def __init__(self, client, target: SessionTarget) -> None:
        self._client = client
        self.target = target
        self.stream = SessionStream(target, auth=client.auth)

    async def prompt(
        self,
        text: str,
        *,
        client_message_id: str | None = None,
        model_selection: FrozenSessionModelSelection | None = None,
        timeout: float = 35.0,
    ) -> QueueReceipt:
        correlation = client_message_id or f"input_{uuid.uuid4().hex}"
        self.stream.enqueue_input(
            text,
            client_message_id=correlation,
            model_selection=model_selection,
        )
        self.stream.start()
        frame = await self._wait(self.stream.input_result, correlation, timeout)
        if frame.get("t") == "input.err":
            raise NexusProtocolError(str(frame.get("error") or "input rejected"))
        return QueueReceipt.model_validate(frame)

    async def models(self) -> SessionModelCatalog:
        transport = await self._client._transport()
        payload = await transport.get(
            f"/api/v1/sessions/{quote(self.target.session_id, safe='')}/models",
            params={"agentId": self.target.agent_id},
        )
        try:
            catalog = SessionModelCatalog.model_validate(payload)
        except ValidationError as error:
            raise NexusProtocolError(
                "Nexus returned an invalid exact-session model catalog"
            ) from error
        if (
            catalog.agent_id != self.target.agent_id
            or catalog.session_id != self.target.session_id
        ):
            raise NexusProtocolError(
                "Nexus returned a model catalog for a different exact session"
            )
        return catalog

    async def steer(
        self,
        text: str,
        *,
        client_message_id: str | None = None,
        timeout: float = 35.0,
    ) -> SteerResult:
        correlation = client_message_id or f"redirect_{uuid.uuid4().hex}"
        self.stream.enqueue_steer(text, client_message_id=correlation)
        self.stream.start()
        frame = await self._wait(self.stream.steer_result, correlation, timeout)
        if frame.get("t") == "steer.err":
            receipt = self.stream.command_receipt(correlation)
            if receipt and receipt.get("state") == "completed":
                return SteerResult(accepted=True, delivery="durable_receipt")
            raise NexusProtocolError(str(frame.get("error") or "redirect rejected"))
        return SteerResult.model_validate(frame)

    async def interrupt(
        self,
        *,
        client_message_id: str | None = None,
        timeout: float = 35.0,
    ) -> InterruptResult:
        correlation = client_message_id or f"interrupt_{uuid.uuid4().hex}"
        self.stream.enqueue_interrupt(client_message_id=correlation)
        self.stream.start()
        ack = await self._wait(
            self.stream.interrupt_result, correlation, timeout
        )
        if ack.get("t") == "interrupt.err":
            raise NexusProtocolError(str(ack.get("error") or "interrupt rejected"))
        receipt = await self._wait(
            self.stream.command_receipt, correlation, timeout
        )
        if receipt.get("state") != "completed":
            raise NexusProtocolError("interrupt receipt did not complete")
        return InterruptResult(
            interrupted=bool(ack.get("interrupted", True)),
            commandId=receipt.get("commandId"),
        )

    async def commands(self, *, timeout: float = 5.0) -> CommandCatalog:
        existing = self.stream.catalog()
        if existing is None:
            self.stream.enqueue_commands_list()
            self.stream.start()
            existing = await self._wait(
                lambda _key: self.stream.catalog(), "catalog", timeout
            )
        return CommandCatalog.model_validate(existing)

    async def invoke(
        self,
        command: str,
        args: dict[str, Any] | None = None,
        *,
        client_command_id: str | None = None,
        timeout: float = 15.0,
    ) -> Ok:
        correlation = client_command_id or uuid.uuid4().hex
        self.stream.enqueue_command(
            command, args=args, client_command_id=correlation
        )
        self.stream.start()
        frame = await self._wait(
            self.stream.command_result, correlation, timeout
        )
        if frame.get("t") != "command.done" or frame.get("ok") is not True:
            raise NexusProtocolError(str(frame.get("error") or "command failed"))
        return Ok()

    async def mutate_queue(
        self,
        action: str,
        *,
        client_mutation_id: str,
        timeout: float = 35.0,
        **payload: Any,
    ) -> QueueMutationResult:
        frame_type = {
            "cancel": "queue.cancel",
            "edit": "queue.edit",
            "reorder": "queue.reorder",
            "redirect_now": "queue.redirect",
        }.get(action)
        if frame_type is None:
            raise ValueError(f"unknown queue action: {action}")
        self.stream.enqueue_queue_mutation(
            frame_type,
            client_mutation_id=client_mutation_id,
            payload=payload,
        )
        self.stream.start()
        frame = await self._wait(
            self.stream.mutation_result, client_mutation_id, timeout
        )
        if frame.get("t") == "queue.mutation.err":
            raise NexusProtocolError(
                str(frame.get("error") or "queue mutation rejected")
            )
        return QueueMutationResult.model_validate(frame)

    async def close(self) -> None:
        await self.stream.close()

    @staticmethod
    async def _wait(getter, key: str, timeout: float) -> dict[str, Any]:
        deadline = asyncio.get_running_loop().time() + timeout
        while asyncio.get_running_loop().time() < deadline:
            value = getter(key)
            if value is not None:
                return value
            await asyncio.sleep(0.01)
        raise NexusUpstreamError(
            f"Nexus session operation {key} was not acknowledged"
        )
