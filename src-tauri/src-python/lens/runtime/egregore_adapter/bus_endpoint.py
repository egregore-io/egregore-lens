"""App bus endpoint — re-emit allowlisted egregore bus facts to the frontend.

The PUSH counterpart to the `get_scaffold_state` PULL command, and a SIBLING of
`bus_relay` (which is the AG-UI adapter). This forwards raw `{kind, payload}`
facts on a per-subscriber `bus:<channel_id>` event so the app can listen to the
bus directly. By-reference: facts carry their own payload (e.g. scaffold.state.changed
carries scaffold_key/changed_fields, not the state); consumers re-pull as needed.
"""
from __future__ import annotations

import logging
import sys
from typing import TYPE_CHECKING, Any, Callable

from pydantic import BaseModel

from lens.json_safety import to_jsonable
from lens.protocol import SESSION_AGENT_LANE_FACTS
from lens.runtime.command import CommandService, register_command

if TYPE_CHECKING:
    from pytauri import AppHandle

logger = logging.getLogger(__name__)

#: Frontend event-name prefix; the per-subscriber channel is f"{PREFIX}{channel_id}".
#: MUST match `BUS_CHANNEL_PREFIX` in src/lib/protocol.ts.
BUS_CHANNEL_PREFIX = "bus:"

#: Kinds the endpoint forwards. Data, not code — grow the feed by adding a kind.
#: `scaffold.op.complete` is the reliable per-op terminal fact (fires after every
#: scaffold operation; carries scaffold_type + session_id). `scaffold.state.changed`
#: is the finer diff-only fact (carries scaffold_key) emitted for tracked-field
#: changes. Either signals "this scaffold changed — re-pull it" to the UI.
BUS_FACT_ALLOWLIST: frozenset[str] = frozenset(
    {"scaffold.op.complete", "scaffold.state.changed"}
) | SESSION_AGENT_LANE_FACTS

#: channel_id -> unsubscribe callable from egregore's bus.subscribe.
_subs: dict[str, Callable[[], None]] = {}
#: channel_id -> (app_handle, handler) awaiting lazy egregore boot.
_pending_subs: dict[str, tuple[Any, Callable[[Any], None]]] = {}


def _attach_to_egregore_bus(channel_id: str, handler: Callable[[Any], None]) -> None:
    import lens.appspace as appspace_mod
    from egregore.core.appspace.bus import resolve_bus

    name = getattr(appspace_mod, "APPSPACE_NAME", "lens")
    bus = resolve_bus(name)
    _subs[channel_id] = bus.subscribe(handler)


def _attach_pending_subs() -> None:
    pending = list(_pending_subs.items())
    _pending_subs.clear()
    for channel_id, (_app_handle, handler) in pending:
        if channel_id not in _subs:
            continue
        try:
            _attach_to_egregore_bus(channel_id, handler)
        except Exception:
            logger.debug("[bus_endpoint] deferred attach failed for %s", channel_id, exc_info=True)


def _make_handler(
    channel_id: str, app_handle: Any, allowlist: frozenset[str]
) -> Callable[[Any], None]:
    channel = f"{BUS_CHANNEL_PREFIX}{channel_id}"

    def _handler(event: Any) -> None:
        kind = str(getattr(event, "kind", "") or "")
        if kind not in allowlist:
            return
        payload = to_jsonable(getattr(event, "payload", None))
        frame: dict[str, Any] = {"kind": kind, "payload": payload}
        source = getattr(event, "source", None)
        meta = to_jsonable(getattr(event, "meta", None))
        if source is not None:
            frame["source"] = str(source)
        if isinstance(meta, dict) and meta:
            frame["meta"] = meta
        try:
            app_handle.emit(channel, frame)
        except Exception:
            logger.debug("[bus_endpoint] emit failed for %s", channel, exc_info=True)

    return _handler


class SubscribeBusArgs(BaseModel):
    channel_id: str


class BusService(CommandService):
    """The app's bus-listen endpoint. wire: bus.subscribe / bus.unsubscribe."""

    name = "bus"

    @register_command
    def subscribe(self, body: SubscribeBusArgs, app_handle: AppHandle) -> dict[str, Any]:
        """Start streaming allowlisted bus facts to bus:<channel_id>. Idempotent."""
        channel_id = body.channel_id
        channel = f"{BUS_CHANNEL_PREFIX}{channel_id}"
        if channel_id in _subs:
            return {"ok": True, "channel": channel}
        # Subscribe the SAME named appspace bus bus_relay uses — resolve_bus(APPSPACE_NAME)
        # (APPSPACE_NAME == "egregore-lens") — NOT egregore.core.bus.subscribe, which binds
        # appspace.current.bus (a contextvar that does NOT resolve to the agent-turn bus at
        # command-dispatch time; live verification caught the resulting zero-facts bug).
        # If egregore has not been imported yet, defer binding until it boots so a
        # Nexus/Board-only Lens session does not eagerly load the 140+ MiB egregore stack.
        handler = _make_handler(channel_id, app_handle, BUS_FACT_ALLOWLIST)
        if "egregore.core.appspace.bus" in sys.modules:
            _attach_to_egregore_bus(channel_id, handler)
            return {"ok": True, "channel": channel}

        import lens.appspace as appspace_mod

        if appspace_mod.is_egregore_configured():
            _attach_to_egregore_bus(channel_id, handler)
            return {"ok": True, "channel": channel}

        _pending_subs[channel_id] = (app_handle, handler)
        _subs[channel_id] = lambda cid=channel_id: _pending_subs.pop(cid, None)
        appspace_mod.register_on_egregore_configured(_attach_pending_subs)
        return {"ok": True, "channel": channel}

    @register_command
    def unsubscribe(self, body: SubscribeBusArgs) -> dict[str, Any]:
        """Stop the bus:<channel_id> feed."""
        _pending_subs.pop(body.channel_id, None)
        unsub = _subs.pop(body.channel_id, None)
        if unsub is not None:
            try:
                unsub()
            except Exception:
                logger.debug("[bus_endpoint] unsubscribe failed", exc_info=True)
        return {"ok": True}
