"""Bridge egregore's session stream tap into per-agent AG-UI channels."""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Callable
from dataclasses import replace
from typing import Any, Protocol

from ag_ui.core import BaseEvent

from egregore.core.agent.events import agent as agent_events
from egregore.core.agent.events import stream as stream_events
from egregore.core.appspace.stream_tap import TurnStreamEvent
from egregore.interfaces.agui.tap_runs import TapRunAdapter
from egregore.providers.core.delta import StreamChunk

from lens.runtime.events.emitter import EventEmitter, agui_channel

logger = logging.getLogger(__name__)


class _RuntimeSession(Protocol):
    session_id: str

    def stream_tap(
        self,
        callback: Callable[[TurnStreamEvent], None],
    ) -> Callable[[], None]: ...


class _LensAgent(Protocol):
    _agent: Any


_BRIDGES: dict[str, "SessionStreamBridge"] = {}


class SessionStreamBridge:
    """Async-buffered consumer of the synchronous egregore stream tap."""

    def __init__(
        self,
        session_id: str,
        session: _RuntimeSession,
        app_handle: Any,
        *,
        queue_size: int = 1000,
        resolve_result: Callable[[str], str | None] | None = None,
        resolve_component: Callable[[str], Any] | None = None,
    ) -> None:
        self.session_id = str(session_id)
        self._session = session
        self._app_handle = app_handle
        self._queue: asyncio.Queue[TurnStreamEvent] = asyncio.Queue(maxsize=queue_size)
        self._loop = asyncio.get_running_loop()
        self._emitters: dict[str | None, EventEmitter] = {}
        self._streamed_text_keys: set[tuple[str, str]] = set()
        self._adapter = TapRunAdapter(
            self.session_id,
            self._emit_agui_events,
            resolve_result=resolve_result,
            resolve_component=resolve_component,
        )
        self._closed = False
        self._unsubscribe = self._session.stream_tap(self._on_tap_event)
        self._task = asyncio.create_task(
            self._drain(),
            name=f"agui-stream-bridge:{self.session_id}",
        )

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        try:
            self._unsubscribe()
        except Exception:
            logger.debug("[stream-bridge] unsubscribe failed", exc_info=True)
        self._adapter.close()
        self._task.cancel()
        if _BRIDGES.get(self.session_id) is self:
            _BRIDGES.pop(self.session_id, None)

    def emit_error(
        self,
        *,
        agent_id: str,
        lane_role: str,
        turn_id: str | None,
        message: str,
    ) -> None:
        from egregore.core.agent.events.agent import Error

        event = TurnStreamEvent(
            session_id=self.session_id,
            agent_id=agent_id,
            lane_role=lane_role,
            turn_id=turn_id,
            queue_source="lens",
            event=Error(message=message),
        )
        self._on_tap_event(event)

    def _on_tap_event(self, event: TurnStreamEvent) -> None:
        if self._closed:
            return
        try:
            self._loop.call_soon_threadsafe(self._enqueue, event)
        except RuntimeError:
            logger.debug("[stream-bridge] event loop closed; dropping tap event")

    def _enqueue(self, event: TurnStreamEvent) -> None:
        if self._closed:
            return
        if self._queue.full():
            try:
                dropped = self._queue.get_nowait()
                self._queue.task_done()
                logger.warning(
                    "[runtime.stream_bridge.event_dropped] queue full; evicted oldest tap event (agent=%s)",
                    getattr(dropped, "agent_id", None),
                )
            except asyncio.QueueEmpty:
                pass
        self._queue.put_nowait(event)

    async def _drain(self) -> None:
        try:
            while True:
                event = await self._queue.get()
                try:
                    adapted = self._adapt_tap_event(event)
                    if adapted is not None:
                        self._adapter.feed(adapted)
                except Exception as exc:
                    logger.error(
                        "[runtime.stream_bridge.translate_failed] tap event translation failed: %s",
                        exc,
                        exc_info=True,
                    )
                finally:
                    self._queue.task_done()
        except asyncio.CancelledError:
            raise

    def _emit_agui_events(
        self,
        agent_id: str,
        lane_role: str,
        events: list[BaseEvent],
    ) -> None:
        channel_agent_id = None if lane_role == "main" else agent_id
        emitter = self._emitters.get(channel_agent_id)
        if emitter is None:
            emitter = EventEmitter(
                self._app_handle,
                channel=agui_channel(self.session_id, channel_agent_id),
            )
            self._emitters[channel_agent_id] = emitter
        for event in events:
            emitter.emit(event)

    def _adapt_tap_event(self, event: TurnStreamEvent) -> TurnStreamEvent | None:
        key = (event.agent_id, event.turn_id or "")
        raw = event.event
        if isinstance(raw, StreamChunk):
            if raw.channel in {"text", "reasoning"} and raw.delta:
                self._streamed_text_keys.add(key)
            return event
        if isinstance(raw, stream_events.ContentChunk):
            if key in self._streamed_text_keys:
                return None
            return replace(event, event=_content_chunk_as_stream_chunk(raw))
        if isinstance(raw, (agent_events.Done, agent_events.Error)):
            self._streamed_text_keys.discard(key)
        return event


def attach_stream_bridge(
    session_id: str,
    session: _RuntimeSession,
    app_handle: Any,
    *,
    resolve_result: Callable[[str], str | None] | None = None,
    resolve_component: Callable[[str], Any] | None = None,
) -> SessionStreamBridge:
    existing = _BRIDGES.get(str(session_id))
    if existing is not None and not existing._closed:
        if existing._session is session and existing._app_handle is app_handle:
            return existing
        existing.close()
    bridge = SessionStreamBridge(
        str(session_id),
        session,
        app_handle,
        resolve_result=resolve_result,
        resolve_component=resolve_component,
    )
    _BRIDGES[str(session_id)] = bridge
    return bridge


def attach_agent_stream_bridge(
    lens_agent: _LensAgent,
    session_id: str | None,
    app_handle: Any,
) -> SessionStreamBridge:
    from egregore.core.appspace.sessions import resolve_sessions
    from lens import appspace as lens_appspace
    from lens.runtime.egregore_adapter.component_dto import component_resolver
    from lens.runtime.egregore_adapter.turns import _result_resolver

    egregore_agent = lens_agent._agent
    if session_id is None:
        session = getattr(egregore_agent, "_session")
    else:
        sessions = resolve_sessions(getattr(lens_appspace, "APPSPACE_NAME", "lens"))
        session = sessions.get_or_create(
            session_id=str(session_id),
            agent=egregore_agent,
            storage_root=getattr(lens_appspace, "SESSIONS_ROOT", None),
        )
    return attach_stream_bridge(
        str(getattr(session, "session_id")),
        session,
        app_handle,
        resolve_result=_result_resolver(egregore_agent),
        resolve_component=component_resolver(egregore_agent),
    )


def reset_stream_bridges() -> None:
    for bridge in list(_BRIDGES.values()):
        bridge.close()
    _BRIDGES.clear()


def close_stream_bridge(session_id: str | None) -> None:
    if session_id is None:
        return
    bridge = _BRIDGES.get(str(session_id))
    if bridge is not None:
        bridge.close()


def _content_chunk_as_stream_chunk(chunk: stream_events.ContentChunk) -> StreamChunk:
    metadata = chunk.metadata or {}
    return StreamChunk(
        component_id=chunk.chunk_msg_id,
        channel="reasoning" if metadata.get("channel") == "reasoning" else "text",
        delta=chunk.text,
        done=True,
    )
