"""Read-only canonical runtime snapshots on the existing Gateway socket.

No conversation attach, native reader, replay cursor or counter aggregation.
The owner must invalidate this reader when its captured authentication changes.
"""
from __future__ import annotations

import asyncio
import json
import logging
import uuid
from collections.abc import Callable
from contextlib import suppress
from typing import Any

import aiohttp
import httpx

from ..config import NexusAuth, normalize_gateway_url
from ..models.runtime_snapshot import parse_runtime_snapshot
from ..models.runtime_telemetry import bounded_identity
from .observability import emit_transport_event

logger = logging.getLogger(__name__)


def _emit_runtime_stream_event(event: str, summary: str, *, agent: str, data: dict | None = None) -> None:
    emit_transport_event(
        event=event,
        level="warn",
        component="lens.nexus.stream",
        outcome="retry",
        agent=agent,
        summary=summary,
        data=data,
    )


class RuntimeSnapshotStream:
    def __init__(self, gateway: str, agent_id: str, *, auth: NexusAuth | None = None):
        self.gateway = normalize_gateway_url(gateway)
        self.agent_id = bounded_identity(agent_id)
        self._auth = (auth or NexusAuth()).bound_to(self.gateway)
        if not self._auth.applies_to(self.gateway):
            raise ValueError("runtime snapshot authentication belongs to another Gateway")
        self._headers = self._auth.headers_for(self.gateway)
        self._headers.pop("x-nexus-csrf", None)
        self._protocols = ((f"nexus-csrf.{self._auth.csrf_token}",)
                           if self._auth.human_cookie and self._auth.csrf_token else ())
        base = httpx.URL(self.gateway)
        self._url = str(base.copy_with(scheme="wss" if base.scheme == "https" else "ws", path="/api/agui/ws", query=None))
        self._closed = False
        self._task: asyncio.Task | None = None
        self._loop: asyncio.AbstractEventLoop | None = None

    def invalidate(self) -> None:
        """Revoke callbacks synchronously; request cancellation on the owning loop."""
        self._closed = True
        if self._task is not None and self._loop is not None and not self._loop.is_closed():
            self._loop.call_soon_threadsafe(self._task.cancel)

    async def run(self, on_event: Callable[[dict[str, Any]], None]) -> None:
        if self._task is not None:
            raise RuntimeError("runtime snapshot reader already has an owner")
        self._task, self._loop = asyncio.current_task(), asyncio.get_running_loop()
        generation = 0
        def emit(subscription_id: str, kind: str, **fields: Any) -> None:
            if not self._closed:
                on_event({"kind": kind, "gatewayUrl": self.gateway, "agentId": self.agent_id,
                          "subscriptionId": subscription_id, "connectionGeneration": generation, **fields})
        from ..outbound_guard import (
            OperatorAddressChangedError,
            open_aiohttp_session,
            open_ws_connect,
        )

        try:
            async with open_aiohttp_session(
                self._url, timeout=aiohttp.ClientTimeout(total=None, sock_connect=10)
            ) as session:
                while not self._closed:
                    if generation == 2**53 - 1:
                        return
                    generation += 1
                    subscription_id = uuid.uuid4().hex
                    emit(subscription_id, "connecting")
                    reason = "unavailable"
                    try:
                        async with open_ws_connect(
                            session, self._url, headers=self._headers, protocols=self._protocols, heartbeat=20
                        ) as ws:
                            await ws.send_json({"t": "runtime.subscribe", "subscriptionId": subscription_id, "agentId": self.agent_id})
                            sequence = 0
                            deadline = self._loop.time() + 10
                            try:
                                while not self._closed:
                                    # Bound initial hydration even against an older unsupported Gateway;
                                    # a healthy hydrated idle connection has no arbitrary read deadline.
                                    timeout = max(0.001, deadline - self._loop.time()) if sequence == 0 else None
                                    message = await ws.receive(timeout=timeout)
                                    if message.type in (aiohttp.WSMsgType.CLOSED, aiohttp.WSMsgType.CLOSE, aiohttp.WSMsgType.ERROR):
                                        break
                                    if message.type != aiohttp.WSMsgType.TEXT:
                                        continue
                                    try:
                                        value = json.loads(message.data)
                                        if not isinstance(value, dict):
                                            raise ValueError("invalid frame object")
                                        if value.get("t") == "error":
                                            break
                                        if value.get("t") not in ("runtime.snapshot", "runtime.unavailable"):
                                            continue
                                        if value.get("subscriptionId") != subscription_id:
                                            continue
                                        frame = parse_runtime_snapshot(value)
                                        if frame["agentId"] != self.agent_id:
                                            raise ValueError("foreign agent frame")
                                        if frame["sequence"] <= sequence:
                                            continue
                                        sequence = frame["sequence"]
                                    except (ValueError, TypeError):
                                        reason = "invalidSnapshot"
                                        break
                                    emit(subscription_id, "frame", frame=frame)
                            finally:
                                # Best effort only on an already closing connection. Callback revocation
                                # does not depend on the server receiving this unsubscribe.
                                if not ws.closed:
                                    with suppress(Exception):
                                        await asyncio.wait_for(ws.send_json({"t": "runtime.unsubscribe", "subscriptionId": subscription_id}), 1)
                    except OperatorAddressChangedError:
                        self._closed = True
                        return
                    except (aiohttp.ClientError, OSError, TimeoutError) as exc:
                        err_kind = type(exc).__name__
                        logger.warning(
                            "[stream.runtime_watch.disconnected] agent=%s error_type=%s",
                            self.agent_id,
                            err_kind,
                        )
                        _emit_runtime_stream_event(
                            "stream.runtime_watch.disconnected",
                            f"runtime snapshot stream disconnected ({err_kind})",
                            agent=self.agent_id,
                            data={"error_type": err_kind},
                        )
                    emit(subscription_id, "disconnected", reason=reason)
                    if not self._closed:
                        await asyncio.sleep(1)
        finally:
            self._closed = True
