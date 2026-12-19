"""Kernel commands for the Lens event bus (T-1170): ``lanes.*``.

The renderer subscribes per lane; frames arrive on ``lanes:<channelId>``:
``{"t": "event", "event": <envelope>}`` and ``{"t": "gap", "reason": ...}``.
A ``resync`` ack or a gap means: reload that lane's state from its owner's
tables, then carry on from the returned ``headSeq``.
"""

from __future__ import annotations

import asyncio
import logging
import threading
from typing import Any, Callable

from pydantic import BaseModel

from lens.bus import default_bus
from lens.bus.registry import BusRefused
from lens.runtime.command import CommandService, ensure_domain_loaded, register_command

logger = logging.getLogger(__name__)

LANES_CHANNEL_PREFIX = "lanes:"

_channels: dict[str, Callable[[], None]] = {}
_channels_lock = threading.Lock()


class SubscribeLaneArgs(BaseModel):
    channel_id: str
    lane: str
    plugin_id: str
    after_seq: int | None = None
    epoch: str | None = None


class UnsubscribeLaneArgs(BaseModel):
    channel_id: str


class StatusArgs(BaseModel):
    pass


class LanesService(CommandService):
    """wire: lanes.subscribe / lanes.unsubscribe / lanes.status"""

    name = "lanes"

    @register_command
    async def subscribe(self, body: SubscribeLaneArgs, app_handle: Any) -> dict[str, Any]:
        # T-1876: If the lane belongs to a lazily loaded plugin, wait for that
        # plugin's backend registration (including lanes.bind_store) off the
        # event loop before subscribing so a fast renderer never binds the lane
        # to the bus default store mid-load and never blocks the bridge loop.
        owner_plugin = body.lane.split("/", 1)[0] if "/" in body.lane else ""
        owner_ns = owner_plugin.rsplit(".", 1)[-1] if "." in owner_plugin else owner_plugin
        if owner_ns and owner_ns != "core":
            if await asyncio.to_thread(ensure_domain_loaded, owner_ns):
                try:
                    from lens.trace_context import emit_lens_nexus_event

                    emit_lens_nexus_event(
                        event="lens.bus.lane_subscribe_loaded_owner",
                        summary=f"Loaded lazy plugin namespace {owner_ns!r} before subscribing to {body.lane}",
                        level="info",
                        component="lens.bus",
                        outcome="ok",
                        data={"lane": body.lane, "owner_namespace": owner_ns, "subscriber": body.plugin_id},
                    )
                except Exception:  # noqa: BLE001
                    pass
        bus = default_bus()
        channel = f"{LANES_CHANNEL_PREFIX}{body.channel_id}"

        from ag_ui.core import CustomEvent

        from lens.runtime.events.emitter import EventEmitter

        emitter = EventEmitter(app_handle, channel)

        def _emit(frame: dict[str, Any]) -> None:
            # Through the one AG-UI output seam: a typed CustomEvent named "lane".
            emitter.emit(CustomEvent(name="lane", value=frame))

        try:
            unsubscribe, ack = bus.subscribe(
                body.plugin_id, body.lane,
                lambda env: _emit({"t": "event", "event": env.to_wire()}),
                on_gap=lambda reason: _emit({"t": "gap", "reason": reason}),
                after_seq=body.after_seq, epoch=body.epoch, live_only=True,
            )
        except BusRefused as err:
            return {"ok": False, "refused": err.reason, "detail": err.detail}
        with _channels_lock:
            previous = _channels.pop(body.channel_id, None)
            _channels[body.channel_id] = unsubscribe
        if previous is not None:
            previous()
        return {"ok": True, "channel": channel, **ack}

    @register_command
    def unsubscribe(self, body: UnsubscribeLaneArgs) -> dict[str, Any]:
        with _channels_lock:
            unsubscribe = _channels.pop(body.channel_id, None)
        if unsubscribe is not None:
            unsubscribe()
        return {"ok": True}

    @register_command
    def status(self, body: StatusArgs) -> dict[str, Any]:
        return default_bus().status()
