"""Session-bound, receive-only ACP hook stream. Every reconnect starts at a snapshot."""
from __future__ import annotations

import asyncio
import json
import logging
import time
from dataclasses import dataclass
from urllib.parse import quote

import aiohttp
import httpx

from ..config import NexusAuth
from ..errors import NexusProtocolError
from ..models.hook_requests import HOOK_FRAMES, PERMISSION, SNAPSHOT, UNAVAILABLE, HookReceipt, HookSnapshot, parse_frame, parse_snapshot
from .observability import emit_transport_event
from .websocket import SessionTarget

logger = logging.getLogger(__name__)


def _emit_stream_event(event: str, summary: str, *, level: str = "warn", agent: str | None = None, session_id: str | None = None, data: dict | None = None) -> None:
    emit_transport_event(
        event=event,
        level=level,
        component="lens.nexus.stream",
        outcome="retry" if level == "warn" else "fail",
        agent=agent,
        session_id=session_id,
        summary=summary,
        data=data,
    )


class HookResponseRefused(NexusProtocolError):
    """Explicit Gateway refusal before a response was applied."""


@dataclass(frozen=True)
class HookReplyEvidence:
    receipt: HookReceipt
    first_winner: bool


async def _read_hook_response(client, scope, reply):
    path = f"/api/v1/sessions/{quote(scope.session_id, safe='')}/acp-requests"
    node = getattr(scope, "node", None)
    params = {"agentId": scope.agent_id, "node": node} if node else None
    method, options = "GET", ({"params": params} if params else {})
    if reply is not None:
        path += f"/{quote(reply.request_id, safe='')}/respond"
        method = "POST"
        options = {"json": reply.payload(), **({"params": params} if params else {})}
    try:
        async with client.stream(method, path, follow_redirects=False, **options) as response:
            status = response.status_code
            if status in (400, 401, 403, 404, 422):
                raise HookResponseRefused(f"Gateway refused the hook request ({status})")
            if status != 200 and not (reply is not None and status in (409, 503)):
                raise NexusProtocolError(f"Gateway refused the hook request ({status})")
            raw = bytearray()
            async for chunk in response.aiter_bytes(chunk_size=65536):
                if len(raw) + len(chunk) > 2**21:
                    raise ValueError("oversized hook response")
                raw.extend(chunk)
            value = json.loads(raw)
            if reply is None:
                return HookSnapshot.model_validate(parse_snapshot(value, agent_id=scope.agent_id, session_id=scope.session_id))
            if status == 503:
                error_code = value.get("error") if isinstance(value, dict) else None
                if error_code not in ("persistence_failed", "request_detached"):
                    raise NexusProtocolError(f"Gateway refused the hook request ({status})")
                raw_ts = value.get("settledAtMs")
                settled_at_ms = (
                    raw_ts
                    if isinstance(raw_ts, int) and not isinstance(raw_ts, bool) and raw_ts >= 0
                    else int(time.time() * 1000)
                )
                receipt = HookReceipt(
                    request_id=reply.request_id,
                    state="delivery_unknown",
                    resolved_by="lens",
                    settled_at_ms=settled_at_ms,
                    error=error_code,
                )
                return HookReplyEvidence(receipt, first_winner=False)
            if status == 409:
                if not isinstance(value, dict) or value.get("error") != "already_settled":
                    raise ValueError("unrecognized hook receipt")
                receipt = HookReceipt.model_validate({k: v for k, v in value.items() if k != "error"})
                if receipt.request_id != reply.request_id:
                    raise ValueError("unrecognized hook receipt")
                return HookReplyEvidence(receipt, first_winner=False)
            receipt = HookReceipt.model_validate(value)
            is_cancel = (
                (reply.method == PERMISSION and reply.outcome.outcome == "cancelled")
                or (reply.method != PERMISSION and reply.action == "cancel")
            )
            allowed_resolvers = ("lens", "cancelled") if is_cancel else ("lens",)
            if receipt.request_id != reply.request_id or receipt.resolved_by not in allowed_resolvers:
                raise ValueError("unrecognized hook receipt")
            return HookReplyEvidence(receipt, first_winner=True)
    except (httpx.HTTPError, ValueError, TypeError, RecursionError):
        raise NexusProtocolError("Could not confirm the Gateway hook response") from None


async def send_hook_reply(client, reply) -> HookReplyEvidence:
    return await _read_hook_response(client, reply, reply)


async def read_hook_response(client, scope, reply=None):
    if reply is not None:
        return (await send_hook_reply(client, reply)).receipt
    return await _read_hook_response(client, scope, None)


async def _reject_redirect(_session, _context, _params):
    raise ValueError("hook watch Gateway redirected")


class HookStream:
    def __init__(self, target: SessionTarget, auth: NexusAuth):
        if not auth.write_authenticated_for(target.gateway):
            raise ValueError("hook requests require a signed-in Gateway")
        self.target = target
        self.auth = auth
        self._owner = None
        self._closed = False

    def invalidate(self):
        self._closed = True
        if self._owner is not None:
            loop = self._owner.get_loop()
            if not loop.is_closed():
                loop.call_soon_threadsafe(self._owner.cancel)

    async def run(self, emit):
        self._owner = asyncio.current_task()
        headers = self.auth.headers_for(self.target.gateway)
        headers.pop("x-nexus-csrf", None)
        protocols = ((f"nexus-csrf.{self.auth.csrf_token}",)
                     if self.auth.human_cookie and self.auth.csrf_token else ())
        timeout = aiohttp.ClientTimeout(total=None, sock_connect=10)
        trace = aiohttp.TraceConfig()
        trace.on_request_redirect.append(_reject_redirect)
        from ..outbound_guard import (
            OperatorAddressChangedError,
            open_aiohttp_session,
            open_ws_connect,
        )

        async with open_aiohttp_session(
            self.target.ws_url, timeout=timeout, trace_configs=[trace]
        ) as client:
            while not self._closed:
                try:
                    async with open_ws_connect(
                        client, self.target.ws_url, headers=headers, protocols=protocols,
                        heartbeat=20, max_msg_size=2**21,
                    ) as ws:
                        await self._read(ws, emit)
                except OperatorAddressChangedError:
                    self._closed = True
                    return
                except (aiohttp.ClientError, OSError, TimeoutError, ValueError, TypeError, RecursionError) as exc:
                    # No upstream exception or request body is published to stream listeners.
                    err_kind = type(exc).__name__
                    logger.warning(
                        "[stream.hook_watch.disconnected] agent=%s session=%s error_type=%s",
                        self.target.agent_id,
                        self.target.session_id,
                        err_kind,
                    )
                    _emit_stream_event(
                        "stream.hook_watch.disconnected",
                        f"hook watch disconnected ({err_kind})",
                        agent=self.target.agent_id,
                        session_id=self.target.session_id,
                        data={"error_type": err_kind},
                    )
                if not self._closed:
                    emit({"kind": "disconnected"})
                    await asyncio.sleep(1)

    async def _read(self, ws, emit):
        target = self.target
        bound = False
        bound_runtime = None
        incarnation, runtime, seq = None, None, -1
        hydrate_by = asyncio.get_running_loop().time() + 10
        while not self._closed:
            timeout = max(0.001, hydrate_by - asyncio.get_running_loop().time()) if seq < 0 else None
            message = await ws.receive(timeout=timeout)
            if message.type != aiohttp.WSMsgType.TEXT:
                if message.type in (aiohttp.WSMsgType.CLOSED, aiohttp.WSMsgType.CLOSE, aiohttp.WSMsgType.ERROR):
                    return
                continue
            value = json.loads(message.data)
            if not isinstance(value, dict):
                return
            kind = value.get("t")
            if kind in ("error", UNAVAILABLE):
                return  # As a lost connection: what was asked stays shown, and the next one starts at a snapshot.
            if kind == "session.bound":
                if bound or (value.get("agentId"), value.get("sessionId")) != (target.agent_id, target.session_id):
                    return
                bound, bound_runtime = True, value.get("runtimeId")
                continue
            if value.get("type") == "CUSTOM" and value.get("name") == "nexus.session.resync":
                return
            if kind not in HOOK_FRAMES:
                continue
            if not bound:
                return
            frame = parse_frame(value, target.agent_id, target.session_id)
            if bound_runtime is not None and frame["runtimeId"] != bound_runtime:
                return
            if kind == SNAPSHOT:
                if frame["seq"] != 0 or frame["streamIncarnation"] == incarnation:
                    return
                incarnation, runtime = frame["streamIncarnation"], frame["runtimeId"]
            elif (frame["streamIncarnation"], frame["runtimeId"], frame["seq"]) != (incarnation, runtime, seq + 1):
                return
            seq = frame["seq"]
            emit({"kind": "frame", "frame": frame})
