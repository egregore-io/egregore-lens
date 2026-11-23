from __future__ import annotations

import asyncio
import uuid
import weakref
import unicodedata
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
    PromptOutcome,
    QueueSnapshot,
    SessionModelCatalog,
    NativeConfigSessionModelCatalog,
    SteerResult,
)
from ..transport.websocket import SessionStream, SessionTarget
from .base import Resource


class SessionsResource(Resource):
    def __init__(self, client) -> None:
        super().__init__(client)
        self._streams: weakref.WeakSet[SessionStream] = weakref.WeakSet()
        self.source_generation = uuid.uuid4().hex
        self._active = True

    def invalidate(self) -> None:
        self._active = False
        for stream in tuple(self._streams):
            stream.invalidate()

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
        if not self._active:
            raise NexusProtocolError("session authentication source is no longer current")
        bound = BoundSession(
            self._client,
            SessionTarget(
                gateway=gateway,
                name=name,
                agent_id=agent_id,
                session_id=session_id,
            ),
        )
        self._streams.add(bound.stream)
        return bound

    async def prove_prompt_origin(
        self, *, agent_id: str, session_id: str, gateway: str,
        client_message_id: str, command_id: str,
        command_seq: int, command_revision: int,
    ) -> bool:
        """Prove prior prompt admission, never replay or hydrate historical facts.

        The caller must first obtain a current, owned exact-agent/session
        command lookup and recheck its captured source after this await. Global
        events do not carry target agent IDs; their exact session/command/client
        binding and current correlation ownership extend that lookup's proof.
        The caller's existing inspection timeout bounds this entire scan.
        """
        def integer(value: Any, minimum: int = 0) -> bool:
            # Gateway cursors pass through JavaScript numbers. Never coerce
            # booleans, strings, floats or values it cannot represent exactly.
            return type(value) is int and minimum <= value <= 2**53 - 1

        def identity(value: Any) -> bool:
            return (
                isinstance(value, str) and bool(value.strip())
                and not any(unicodedata.category(char) in ("Cc", "Cs") for char in value)
                and len(value.encode("utf-8")) <= 256
            )

        if (
            not all(identity(value) for value in (
                agent_id, session_id, client_message_id, command_id,
            ))
            or not integer(command_seq, 1)
            or not integer(command_revision, 1)
            or not isinstance(gateway, str)
        ):
            return False

        captured_gateway = self._client.configured_gateway
        captured_auth = self._client.auth
        source_generation = self.source_generation
        if (
            not captured_gateway or gateway.rstrip("/") != captured_gateway
            or not captured_auth.write_authenticated_for(captured_gateway)
        ):
            return False

        def source_current() -> bool:
            return (
                self._active and self._client.sessions is self
                and self.source_generation == source_generation
                and self._client.configured_gateway == captured_gateway
                and self._client.auth == captured_auth
            )

        if not source_current():
            return False
        transport = await self._transport()

        def transport_current() -> bool:
            actual_auth = getattr(transport, "auth", getattr(transport, "_auth", None))
            return (
                source_current() and self._client._http is transport
                and transport.gateway == captured_gateway
                and actual_auth == captured_auth
            )

        if not transport_current():
            return False
        cursor = 0
        latest_seen = command_seq
        # The daemon scans at most 500 global rows per page, including rows
        # filtered from the response. Never infer completeness from list length.
        for _ in range(8):
            payload = await transport.get(
                "/api/conversation/prompt", params={"eventsAfter": cursor},
            )
            if not transport_current() or not isinstance(payload, dict):
                return False
            events = payload.get("events")
            next_seq, latest_seq = payload.get("nextSeq"), payload.get("latestSeq")
            gap = payload.get("gap")
            if (
                not isinstance(events, list) or len(events) > 500
                or type(gap) is not bool
                or not integer(next_seq) or not integer(latest_seq)
                or not cursor <= next_seq <= latest_seq
                or latest_seq < latest_seen
            ):
                return False
            latest_seen = latest_seq
            if gap:
                # nextSeq is the FIRST retained row, not the scanned cursor.
                # Resume just before it so retained evidence is not skipped.
                if events or cursor == 0 or not cursor + 1 < next_seq < command_seq:
                    return False
                cursor = next_seq - 1
                continue

            prior_seq = cursor
            found = False
            for event in events:
                if not isinstance(event, dict):
                    return False
                seq, revision = event.get("seq"), event.get("revision")
                if (
                    not integer(seq, 1) or not prior_seq < seq <= next_seq
                    or not integer(revision, 1)
                    or not identity(event.get("sessionId"))
                    or not identity(event.get("commandId"))
                    or (event.get("clientMessageId") is not None
                        and not identity(event["clientMessageId"]))
                    # The global daemon ledger also includes native control
                    # commands; they are valid rows, never prompt-origin proof.
                    or event.get("mode") not in ("queue", "redirect", "interrupt", "compact")
                    or event.get("state") not in (
                        "queued", "claimed", "started", "completed", "failed", "cancelled",
                    )
                ):
                    return False
                prior_seq = seq
                # commandKind is joined from the mutable command row. Only
                # immutable event mode can establish pre-promotion admission.
                if (
                    event.get("sessionId") == session_id
                    and event.get("commandId") == command_id
                    and event.get("clientMessageId") == client_message_id
                    and event.get("correlationOwned") is True
                    and event.get("mode") == "queue"
                    and event.get("state") == "queued"
                    and seq < command_seq and revision < command_revision
                ):
                    found = True
            # Validate the whole page before accepting a matching early row.
            if found:
                return True
            if next_seq <= cursor or next_seq >= command_seq or next_seq >= latest_seq:
                return False
            cursor = next_seq
        return False

    async def queue_snapshot(
        self, *, name: str, agent_id: str | None = None,
        session_id: str | None = None, gateway: str | None = None,
        client_message_id: str | None = None,
    ) -> QueueSnapshot:
        transport = await self._transport()
        captured_auth = self._client.auth
        source_generation = self.source_generation
        if gateway is not None and gateway.rstrip("/") != transport.gateway.rstrip("/"):
            raise NexusProtocolError("queue read gateway scope changed")
        if session_id is not None and (
            not isinstance(session_id, str) or not session_id.strip()
            or not isinstance(agent_id, str) or not agent_id.strip()
        ):
            raise NexusProtocolError("queue read requires a complete exact session pair")
        params = {"name": name}
        if client_message_id is not None:
            if (not isinstance(client_message_id, str) or not client_message_id.strip()
                or len(client_message_id.encode("utf-8")) > 256
                or any(unicodedata.category(char) == "Cc" for char in client_message_id)
                or session_id is None or not agent_id):
                raise NexusProtocolError("submission lookup requires a valid original ID and exact session pair")
            params["clientMessageId"] = client_message_id
        if agent_id:
            params["agentId"] = agent_id
        if session_id is not None:
            params["expectedSessionId"] = session_id
        payload = await transport.get(
            "/api/conversation/prompt",
            params=params,
        )
        try:
            snapshot = QueueSnapshot.model_validate(payload)
            if session_id is not None and snapshot.session_id != session_id:
                raise NexusProtocolError("queue snapshot session binding mismatch")
            if client_message_id is not None and (
                len(snapshot.commands) > 1
                or any(command.client_message_id != client_message_id
                    or command.correlation_owned is not True
                    for command in snapshot.commands)
            ):
                raise NexusProtocolError("submission lookup returned foreign or ambiguous evidence")
            actual_auth = getattr(transport, "auth", getattr(transport, "_auth", None))
            if (
                session_id is not None and self._active
                and source_generation == self.source_generation
                and captured_auth == self._client.auth
                and actual_auth == captured_auth
            ):
                for stream in tuple(self._streams):
                    if (
                        stream.target.gateway == transport.gateway
                        and stream.auth == captured_auth
                        and stream.target.agent_id == agent_id
                        and stream.target.session_id == session_id
                    ):
                        stream.reconcile_queue_snapshot(payload)
            return snapshot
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
    ) -> PromptOutcome:
        correlation = client_message_id or f"input_{uuid.uuid4().hex}"
        self.stream.enqueue_input(
            text,
            client_message_id=correlation,
            model_selection=model_selection,
        )
        try:
            self.stream.start()
            return await self._wait(self.stream.prompt_outcome, correlation, timeout)
        except Exception:
            # Enqueue already captured the original frame. Lack of confirmation
            # cannot prove zero effects, regardless of transport status/text.
            return self.stream.prompt_outcome(correlation) or PromptOutcome(
                disposition="ack_pending_uncertain", sessionId=self.target.session_id,
                clientMessageId=correlation,
            )

    async def models(self) -> SessionModelCatalog | NativeConfigSessionModelCatalog:
        transport = await self._client._transport()
        payload = await transport.get(
            f"/api/v1/sessions/{quote(self.target.session_id, safe='')}/models",
            params={"agentId": self.target.agent_id},
        )
        try:
            catalog_type = (
                NativeConfigSessionModelCatalog
                if isinstance(payload, dict) and "version" in payload
                else SessionModelCatalog
            )
            catalog = catalog_type.model_validate(payload)
        except ValidationError as error:
            issue = error.errors(include_input=False, include_url=False)[0]
            field = ".".join(str(part) for part in issue["loc"]) or "catalog"
            raise NexusProtocolError(
                f"Nexus returned an invalid exact-session model catalog ({field}: {issue['msg']})"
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
