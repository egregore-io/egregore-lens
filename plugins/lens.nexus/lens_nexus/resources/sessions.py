from __future__ import annotations

import asyncio
import uuid
import weakref
import unicodedata
from typing import Any, Literal
from urllib.parse import quote

from pydantic import ValidationError

from ..errors import (
    NexusError,
    NexusModelConfigureRefused,
    NexusProtocolError,
    NexusUpstreamError,
)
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
    SwitchSessionModeResult,
)
from ..models.sessions import ConfigureSessionModelResult, NativeConfiguredModel, NativeModelRequest
from ..transport.websocket import SessionStream, SessionTarget
from .base import Resource


def _direct_native_request(
    result: dict[str, Any], model_id: str, effort: str | None, offered_efforts: list[str],
) -> NativeModelRequest | None:
    switch = result.get("modelSwitch")
    raw = switch.get("requested") if isinstance(switch, dict) else None
    if not isinstance(raw, dict) or ("effort" in raw and not isinstance(raw["effort"], str)):
        return None
    try:
        request = NativeModelRequest.model_validate(raw)
    except ValidationError:
        return None
    return request if (
        switch.get("bindingId") == request.binding_id
        and request.model_id == model_id
        and (request.effort == effort or (effort is None and request.effort in offered_efforts))
    ) else None


def _direct_configured_model(result: dict[str, Any], config_id: str, value: str) -> NativeConfiguredModel | None:
    options = result.get("configOptions")
    if not isinstance(options, list):
        return None
    matches = [option for option in options if isinstance(option, dict) and option.get("id") == config_id]
    if len(matches) != 1:
        return None
    option = matches[0]
    if (option.get("type") != "select" or option.get("category") != "model"
            or not isinstance(option.get("name"), str) or option.get("currentValue") != value
            or not isinstance(option.get("options"), list)):
        return None
    offered = []
    for entry in option["options"]:
        if not isinstance(entry, dict):
            return None
        if "group" in entry:
            if (not isinstance(entry["group"], str) or not isinstance(entry.get("name"), str)
                    or not isinstance(entry.get("options"), list)):
                return None
            choices = entry["options"]
        else:
            choices = [entry]
        for choice in choices:
            if (not isinstance(choice, dict) or not isinstance(choice.get("value"), str)
                    or not isinstance(choice.get("name"), str)):
                return None
            offered.append(choice["value"])
    if value not in offered:
        return None
    try:
        return NativeConfiguredModel(configId=option["id"], value=option["currentValue"])
    except ValidationError:
        return None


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

    def retire_for_auth_rotation(
        self, *, new_bearer: str | None = None
    ) -> tuple[SessionStream, ...]:
        """Retire on same-authority bearer rotation while preserving in-flight streams."""
        self._active = False
        surviving: list[SessionStream] = []
        for stream in tuple(self._streams):
            stream.retire_when_settled(new_bearer=new_bearer)
            if not stream.closed:
                surviving.append(stream)
        return tuple(surviving)

    def active_streams(self) -> tuple[SessionStream, ...]:
        return tuple(stream for stream in tuple(self._streams) if not stream.closed)

    def bind(
        self,
        *,
        agent_id: str,
        session_id: str,
        name: str | None = None,
        node: str | None = None,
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
                node=node,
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
        node: str | None = None,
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
        if node:
            params["node"] = node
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
        metadata: dict[str, Any] | None = None,
        retry: bool = False,
        authorship: dict[str, str] | None = None,
        timeout: float = 35.0,
    ) -> PromptOutcome:
        correlation = client_message_id or f"input_{uuid.uuid4().hex}"
        self.stream.enqueue_input(
            text,
            client_message_id=correlation,
            model_selection=model_selection,
            retry=retry,
            **({"authorship": authorship} if authorship is not None else {}),
            **({"metadata": metadata} if metadata is not None else {}),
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
        params = {"agentId": self.target.agent_id}
        if self.target.node:
            params["node"] = self.target.node
        payload = await transport.get(
            f"/api/v1/sessions/{quote(self.target.session_id, safe='')}/models",
            params=params,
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

    async def _session_history_rpc(
        self, method: str, params: dict[str, Any]
    ) -> dict[str, Any]:
        """Issue one exact-bound session history ACP RPC (`session/fork` or `_nexus/session/rewind`)."""
        transport = await self._client._transport()
        if (
            not self._client.sessions._active
            or self._client.configured_gateway != self.target.gateway
        ):
            raise NexusProtocolError("session history source is no longer current")
        request_id = uuid.uuid4().hex
        acp_query = f"agentId={quote(self.target.agent_id, safe='')}"
        if self.target.node:
            acp_query += f"&node={quote(self.target.node, safe='')}"
        response = await transport.post(
            f"/api/v1/sessions/{quote(self.target.session_id, safe='')}/acp?{acp_query}",
            {"jsonrpc": "2.0", "id": request_id, "method": method, "params": params},
        )
        if not isinstance(response, dict) or response.get("jsonrpc") != "2.0":
            raise NexusProtocolError(f"Malformed ACP response for {method}")
        if "error" in response:
            err = response["error"]
            msg = err.get("message") if isinstance(err, dict) else str(err)
            raise NexusProtocolError(msg or f"{method} was rejected")
        result = response.get("result")
        if not isinstance(result, dict):
            raise NexusProtocolError(f"Missing ACP result for {method}")
        return result

    async def fork_session(
        self,
        *,
        message_id: str | None = None,
        message_ordinal: int | None = None,
        native_message_id: str | None = None,
        native_turn_id: str | None = None,
        cwd: str | None = None,
        label: str | None = None,
        mode: str | None = None,
    ) -> dict[str, Any]:
        """Fork this session non-destructively via standard ACP `session/fork`."""
        params: dict[str, Any] = {"sessionId": self.target.session_id}
        if message_id:
            params["messageId"] = message_id
        if message_ordinal is not None:
            params["messageOrdinal"] = message_ordinal
        if native_message_id:
            params["nativeMessageId"] = native_message_id
        if native_turn_id:
            params["nativeTurnId"] = native_turn_id
        if cwd:
            params["cwd"] = cwd
        if label:
            params["label"] = label
        if mode:
            params["mode"] = mode
        return await self._session_history_rpc("session/fork", params)

    async def rewind_session(
        self,
        *,
        message_id: str | None = None,
        message_ordinal: int | None = None,
        native_message_id: str | None = None,
        native_turn_id: str | None = None,
        target_prompt_text: str | None = None,
        steps_from_newest: int | None = None,
        context_only: bool = True,
        reason: str | None = None,
    ) -> dict[str, Any]:
        """Rewind this session via `_nexus/session/rewind` (non-destructive; always forks)."""
        params: dict[str, Any] = {
            "sessionId": self.target.session_id,
            "contextOnly": bool(context_only),
        }
        if message_id:
            params["messageId"] = message_id
        if message_ordinal is not None:
            params["messageOrdinal"] = message_ordinal
        if native_message_id:
            params["nativeMessageId"] = native_message_id
        if native_turn_id:
            params["nativeTurnId"] = native_turn_id
        if target_prompt_text:
            params["targetPromptText"] = target_prompt_text
        if steps_from_newest is not None:
            params["stepsFromNewest"] = steps_from_newest
        if reason:
            params["reason"] = reason
        return await self._session_history_rpc("_nexus/session/rewind", params)

    async def configure_model(
        self, *, runtime_id: str, revision: int, model_id: str,
        config_id: str | None = None, effort: str | None = None,
        native_binding_id: str | None = None,
    ) -> ConfigureSessionModelResult:
        """Validate a fresh native catalog and issue at most one exact-bound RPC.

        The Gateway has no atomic revision-CAS parameter. This read fence rejects
        stale UI choices and a supplied displayed native binding; native dispatch
        remains responsible for current ownership and offered values. An RPC
        acknowledgement is not model-use evidence.
        """
        if (type(revision) is not int or not 0 <= revision <= 9007199254740991
                or not isinstance(runtime_id, str) or not runtime_id):
            raise NexusModelConfigureRefused("invalid native model catalog binding")
        if native_binding_id is not None and (
            not isinstance(native_binding_id, str) or not native_binding_id.strip()
            or len(native_binding_id.encode("utf-8")) > 256
        ):
            raise NexusModelConfigureRefused("invalid native model binding")
        catalog = await self.models()
        if (not isinstance(catalog, NativeConfigSessionModelCatalog)
                or catalog.runtime_id != runtime_id or catalog.revision != revision
                or catalog.availability != "available"):
            raise NexusModelConfigureRefused(
                "native model catalog is stale or unavailable",
                catalog_changed=isinstance(catalog, NativeConfigSessionModelCatalog)
                and catalog.runtime_id == runtime_id and catalog.revision != revision,
            )
        if native_binding_id is not None and (
            catalog.backend != "headed" or not isinstance(catalog.model_switch, dict)
            or catalog.model_switch.get("bindingId") != native_binding_id
        ):
            raise NexusModelConfigureRefused("native model binding changed since the displayed offer")
        if (not self._client.sessions._active
                or self._client.configured_gateway != self.target.gateway):
            raise NexusModelConfigureRefused("native model configuration source is no longer current")
        if (not isinstance(model_id, str) or not model_id
                or len(model_id.encode("utf-8")) > 1024):
            raise NexusModelConfigureRefused("invalid native model choice")
        params: dict[str, Any] = {"sessionId": self.target.session_id}
        if catalog.backend == "headed":
            method = "_nexus/session/queue_model_switch"
            options = catalog.model_catalog.options if catalog.model_catalog else []
            matches = [option for option in options if option.model_id == model_id]
            option = matches[0] if len(matches) == 1 else None
            effective_effort_availability = (
                option.effort_availability
                if option is not None and option.effort_availability in ("unavailable", "unsupported")
                else catalog.model_catalog.effort_availability
                if catalog.model_catalog is not None
                and catalog.model_catalog.effort_availability in ("unavailable", "unsupported")
                else catalog.effort_availability
            )
            if (method not in catalog.methods or config_id is not None or option is None
                    or any(character.isspace() or unicodedata.category(character).startswith("C")
                           for character in model_id)
                    or (effort is not None and (
                        effective_effort_availability in ("unavailable", "unsupported")
                        or effort not in option.efforts
                    ))):
                raise NexusModelConfigureRefused("native model choice is not offered")
            params["modelId"] = model_id
            if effort is not None:
                params["effort"] = effort
        elif catalog.backend == "acp":
            method = "session/set_config_option"
            if method not in catalog.methods or effort is not None:
                raise NexusModelConfigureRefused("native model setter is not offered")
            matches = []
            for selector in catalog.selectors:
                if (selector.get("category") != "model" or selector.get("type") != "select"
                        or not isinstance(selector.get("id"), str) or not selector["id"]
                        or (config_id is not None and selector["id"] != config_id)):
                    continue
                options = selector.get("options")
                if not isinstance(options, list):
                    continue
                values = []
                for option in options:
                    if not isinstance(option, dict):
                        continue
                    grouped = option.get("options") if "group" in option else [option]
                    if isinstance(grouped, list):
                        values.extend(item.get("value") for item in grouped if isinstance(item, dict))
                if model_id in values:
                    matches.append(selector["id"])
            if len(matches) != 1:
                raise NexusModelConfigureRefused("native model choice is absent or ambiguous")
            params.update(configId=matches[0], value=model_id, type="select")
        else:
            raise NexusModelConfigureRefused("native model configuration is unsupported")
        transport = await self._client._transport()
        if (not self._client.sessions._active
                or self._client.configured_gateway != self.target.gateway):
            raise NexusModelConfigureRefused("native model configuration source is no longer current")
        request_id = uuid.uuid4().hex
        acp_query = f"agentId={quote(self.target.agent_id, safe='')}"
        if self.target.node:
            acp_query += f"&node={quote(self.target.node, safe='')}"
        try:
            response = await transport.post(
                f"/api/v1/sessions/{quote(self.target.session_id, safe='')}/acp?{acp_query}",
                {"jsonrpc": "2.0", "id": request_id, "method": method, "params": params},
            )
        except Exception:
            # Dispatch may have happened. No retries, and no raw upstream details.
            return ConfigureSessionModelResult(status="unknown", method=method)
        if (not isinstance(response, dict) or response.get("jsonrpc") != "2.0"
                or response.get("id") != request_id
                or ("result" in response) == ("error" in response)):
            return ConfigureSessionModelResult(status="unknown", method=method)
        error_code = None
        status = "acknowledged"
        if "error" in response:
            error = response["error"]
            if (not isinstance(error, dict) or type(error.get("code")) is not int
                    or abs(error["code"]) > 9007199254740991
                    or not isinstance(error.get("message"), str)):
                return ConfigureSessionModelResult(status="unknown", method=method)
            status, error_code = "rejected", error["code"]
        elif not isinstance(response["result"], dict):
            return ConfigureSessionModelResult(status="unknown", method=method)
        native_request = None
        configured = None
        if status == "acknowledged":
            if method == "_nexus/session/queue_model_switch":
                native_request = _direct_native_request(
                    response["result"], model_id, effort, matches[0].efforts,
                )
                if native_binding_id is not None and (
                    native_request is None or native_request.binding_id != native_binding_id
                ):
                    # The read fence is not an atomic owner CAS. Dispatch may have
                    # crossed a replacement; never adopt that owner's receipt.
                    status, native_request = "unknown", None
            else:
                configured = _direct_configured_model(response["result"], params["configId"], model_id)
        refreshed = None
        try:
            current = await self.models()
            if isinstance(current, NativeConfigSessionModelCatalog) and current.runtime_id == runtime_id:
                refreshed = current
        except Exception:
            pass
        return ConfigureSessionModelResult(
            status=status, method=method, catalog=refreshed, errorCode=error_code,
            nativeRequest=native_request, configured=configured,
        )

    async def configure_option(
        self, *, runtime_id: str, revision: int, config_id: str, value: str,
    ) -> ConfigureSessionModelResult:
        """Set one non-model ACP select option, such as a thought level or mode.

        The same read fence as configure_model: a fresh exact catalog, the
        option and value it offers, and at most one RPC, never retried.
        """
        if (type(revision) is not int or not 0 <= revision <= 9007199254740991
                or not isinstance(runtime_id, str) or not runtime_id):
            raise NexusModelConfigureRefused("invalid native option catalog binding")
        if (not isinstance(config_id, str) or not config_id or len(config_id.encode("utf-8")) > 1024
                or not isinstance(value, str) or not value or len(value.encode("utf-8")) > 1024):
            raise NexusModelConfigureRefused("invalid native option choice")
        catalog = await self.models()
        # Option writability is separate from model writability: the Gateway's
        # model-only gate leaves advertised non-model options writable.
        options_available = catalog.availability == "available" or (
            catalog.availability == "unavailable"
            and catalog.reason == "native_model_configuration_unverified"
        ) if isinstance(catalog, NativeConfigSessionModelCatalog) else False
        if (not isinstance(catalog, NativeConfigSessionModelCatalog)
                or catalog.runtime_id != runtime_id or catalog.revision != revision
                or not options_available):
            raise NexusModelConfigureRefused(
                "native option catalog is stale or unavailable",
                catalog_changed=isinstance(catalog, NativeConfigSessionModelCatalog)
                and catalog.runtime_id == runtime_id and catalog.revision != revision,
            )
        method = "session/set_config_option"
        if catalog.backend != "acp" or method not in catalog.methods:
            raise NexusModelConfigureRefused("native option setter is not offered")
        model_selectors = {
            selector.get("id") for selector in catalog.selectors if isinstance(selector, dict)
        }
        matches = [
            option for option in catalog.config_options
            if isinstance(option, dict) and option.get("id") == config_id
        ]
        if (len(matches) != 1 or matches[0].get("type") != "select"
                or matches[0].get("category") == "model" or config_id in model_selectors):
            raise NexusModelConfigureRefused("native option is absent, ambiguous or a model selector")
        offered = []
        for entry in matches[0].get("options") or []:
            if not isinstance(entry, dict):
                continue
            grouped = entry.get("options") if "group" in entry else [entry]
            if isinstance(grouped, list):
                offered.extend(item.get("value") for item in grouped if isinstance(item, dict))
        if value not in offered:
            raise NexusModelConfigureRefused("native option value is not offered")
        if (not self._client.sessions._active
                or self._client.configured_gateway != self.target.gateway):
            raise NexusModelConfigureRefused("native option source is no longer current")
        params = {"sessionId": self.target.session_id, "configId": config_id, "value": value, "type": "select"}
        transport = await self._client._transport()
        if (not self._client.sessions._active
                or self._client.configured_gateway != self.target.gateway):
            raise NexusModelConfigureRefused("native option source is no longer current")
        request_id = uuid.uuid4().hex
        acp_query = f"agentId={quote(self.target.agent_id, safe='')}"
        if self.target.node:
            acp_query += f"&node={quote(self.target.node, safe='')}"
        try:
            response = await transport.post(
                f"/api/v1/sessions/{quote(self.target.session_id, safe='')}/acp?{acp_query}",
                {"jsonrpc": "2.0", "id": request_id, "method": method, "params": params},
            )
        except Exception:
            return ConfigureSessionModelResult(status="unknown", method=method)
        if (not isinstance(response, dict) or response.get("jsonrpc") != "2.0"
                or response.get("id") != request_id
                or ("result" in response) == ("error" in response)):
            return ConfigureSessionModelResult(status="unknown", method=method)
        error_code = None
        status = "acknowledged"
        if "error" in response:
            error = response["error"]
            if (not isinstance(error, dict) or type(error.get("code")) is not int
                    or abs(error["code"]) > 9007199254740991
                    or not isinstance(error.get("message"), str)):
                return ConfigureSessionModelResult(status="unknown", method=method)
            status, error_code = "rejected", error["code"]
        elif not isinstance(response["result"], dict):
            return ConfigureSessionModelResult(status="unknown", method=method)
        refreshed = None
        try:
            current = await self.models()
            if isinstance(current, NativeConfigSessionModelCatalog) and current.runtime_id == runtime_id:
                refreshed = current
        except Exception:
            pass
        return ConfigureSessionModelResult(
            status=status, method=method, catalog=refreshed, errorCode=error_code,
        )

    async def switch_mode(
        self, mode: Literal["headed", "headless"]
    ) -> SwitchSessionModeResult:
        if mode not in ("headed", "headless"):
            raise NexusError(f"Unsupported session mode: {mode}", kind="user")
        transport = await self._client._transport()
        body: dict[str, Any] = {"mode": mode, "agentId": self.target.agent_id}
        if self.target.node:
            body["node"] = self.target.node
        payload = await transport.post(
            f"/api/v1/sessions/{quote(self.target.session_id, safe='')}/switch-mode",
            body,
        )
        try:
            parsed = SwitchSessionModeResult.model_validate(payload)
        except ValidationError as error:
            raise NexusProtocolError(
                "Nexus Gateway returned an invalid switch-mode response"
            ) from error
        if (
            parsed.ok is not True
            or parsed.session_id != self.target.session_id
            or parsed.agent_id != self.target.agent_id
            or parsed.mode != mode
        ):
            raise NexusProtocolError(
                "Nexus Gateway switch-mode target or mode mismatch"
            )
        return parsed

    async def steer(
        self,
        text: str,
        *,
        client_message_id: str | None = None,
        authorship: dict[str, str] | None = None,
        timeout: float = 35.0,
    ) -> SteerResult:
        correlation = client_message_id or f"redirect_{uuid.uuid4().hex}"
        self.stream.enqueue_steer(
            text,
            client_message_id=correlation,
            **({"authorship": authorship} if authorship is not None else {}),
        )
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
        if (
            ack.get("t") != "interrupt.ack"
            or ack.get("sessionId") != self.target.session_id
            or ack.get("clientMessageId") != correlation
        ):
            raise NexusProtocolError("invalid interrupt acknowledgement")
        if self.target.node:
            return InterruptResult(
                interrupted=bool(ack.get("interrupted", True)),
                commandId=None,
            )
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

    async def _wait(self, getter, key: str, timeout: float) -> dict[str, Any]:
        value = getter(key)
        if value is not None:
            return value
        stream = getattr(self, "stream", None)
        if stream is not None and hasattr(stream, "register_waiter"):
            loop = asyncio.get_running_loop()
            deadline = loop.time() + timeout
            event = asyncio.Event()
            stream.register_waiter(loop, event)
            try:
                while True:
                    value = getter(key)
                    if value is not None:
                        return value
                    if getattr(stream, "closed", False):
                        raise NexusUpstreamError(
                            f"Nexus session stream closed before {key} was acknowledged"
                        )
                    remaining = deadline - loop.time()
                    if remaining <= 0:
                        break
                    event.clear()
                    # Re-check after clear so a concurrent notify cannot be lost.
                    value = getter(key)
                    if value is not None:
                        return value
                    if getattr(stream, "closed", False):
                        raise NexusUpstreamError(
                            f"Nexus session stream closed before {key} was acknowledged"
                        )
                    try:
                        await asyncio.wait_for(event.wait(), timeout=remaining)
                    except asyncio.TimeoutError:
                        break
            finally:
                stream.unregister_waiter(loop, event)
            value = getter(key)
            if value is not None:
                return value
            raise NexusUpstreamError(
                f"Nexus session operation {key} was not acknowledged"
            )
        deadline = asyncio.get_running_loop().time() + timeout
        while asyncio.get_running_loop().time() < deadline:
            value = getter(key)
            if value is not None:
                return value
            await asyncio.sleep(0.01)
        raise NexusUpstreamError(
            f"Nexus session operation {key} was not acknowledged"
        )
