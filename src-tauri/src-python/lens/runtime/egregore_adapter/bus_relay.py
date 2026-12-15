"""bus_relay — consume egregore's bus, reshape facts to AG-UI events.

egregore is the authority and PUBLISHES: tasks / control / session emit their own
facts. lens CONSUMES here and reshapes them to AG-UI:

  tool.task.* / control.* / session.* → AG-UI ``CustomEvent`` (name=kind, value=payload)

``scaffold.state.changed`` is NOT relayed here — it rides the separate bus endpoint
(``bus_endpoint.py``) as a raw fact. This module is the AG-UI adapter only.

Egregore is imported lazily; this module lives in ``egregore_adapter`` (R5: never
imports ``lens.domains``). ``project_fact`` is pure (testable without a live bus).
"""

from __future__ import annotations

import logging
from typing import Any, Callable

from lens.protocol import SESSION_AGENT_LANE_FACT_PREFIX

logger = logging.getLogger(__name__)

#: Non-state bus kinds the frontend wants, forwarded as AG-UI CUSTOM events.
_CUSTOM_KIND_PREFIXES = (
    "tool.task.",
    "control.",
    "session.turn.",
    "session.created",
    "session.loaded",
    "session.resumed",
    SESSION_AGENT_LANE_FACT_PREFIX,
    # Pager / memory telemetry — previously dropped as "internal plumbing", so
    # the worker's compaction/fold progress vanished. The pager is just an
    # agent; its memory work rides the same seam (phase-6c §3.2).
    "session.compaction.",
    "session.shell.burst.",
)


def project_fact(
    event: Any,
    get_scaffold_state: Callable[[str, str], Any],
    emit: Callable[[Any], None],
) -> None:
    """Project one egregore bus ``EphemeralEvent`` → AG-UI event(s) via ``emit``."""
    from ag_ui.core import CustomEvent  # lazy

    from lens.json_safety import to_jsonable

    kind = str(getattr(event, "kind", "") or "")
    payload = getattr(event, "payload", None)

    if any(kind.startswith(prefix) for prefix in _CUSTOM_KIND_PREFIXES):
        value = to_jsonable(payload)
        # Carry lane identity so the frontend routes worker vs auxiliary (pager)
        # on one seam — identity differentiates, not a second interface
        # (phase-6c §3.2). The runner stamps agent_id/lane_id into metadata.
        if isinstance(value, dict):
            meta = value.get("metadata")
            if isinstance(meta, dict):
                for key in ("agent_id", "lane_id"):
                    if meta.get(key) is not None:
                        value.setdefault(key, meta.get(key))
        if kind.startswith(SESSION_AGENT_LANE_FACT_PREFIX) and isinstance(value, dict):
            source = getattr(event, "source", None)
            meta = to_jsonable(getattr(event, "meta", None))
            if source is not None:
                value.setdefault("source", str(source))
            if isinstance(meta, dict) and meta:
                value.setdefault("meta", meta)
        emit(CustomEvent(name=kind, value=value))
        return
    # Everything else is internal egregore plumbing, not frontend-facing.


class BusRelay:
    """Subscribes the egregore appspace bus and forwards facts as AG-UI events."""

    def __init__(self) -> None:
        self._unsubscribe: Callable[[], None] | None = None

    def attach(self, app_handle: Any, appspace_name: str | None = None) -> None:
        """Idempotently subscribe the bus and forward facts to the frontend."""
        if self._unsubscribe is not None:
            return
        import lens.appspace as appspace

        appspace.configure_egregore_appspace()
        from egregore.core.appspace.bus import resolve_bus
        from egregore.core.appspace.state import resolve_state_manager

        from lens.runtime.events.emitter import EventEmitter

        name = appspace_name or getattr(appspace, "APPSPACE_NAME", "lens")
        bus = resolve_bus(name)
        state_manager = resolve_state_manager(name)
        emitter = EventEmitter(app_handle)

        def _handler(event: Any) -> None:
            try:
                kind = str(getattr(event, "kind", "") or "")
                if kind in ("control.request", "control.resolved"):
                    from lens.bus.core_events import publish_core
                    from lens.json_safety import to_jsonable

                    raw_payload = to_jsonable(getattr(event, "payload", None))
                    if isinstance(raw_payload, dict):
                        req_id = str(
                            raw_payload.get("requestId")
                            or raw_payload.get("request_id")
                            or raw_payload.get("id")
                            or "control"
                        )[:256]
                        publish_core(
                            "lens.core/controls",
                            kind,
                            {**raw_payload, "requestId": req_id},
                            by="lens.controls",
                        )
                        return
                project_fact(event, state_manager.get_scaffold_state, emitter.emit)
            except Exception:
                logger.debug("[bus_relay] project failed", exc_info=True)

        self._unsubscribe = bus.subscribe(_handler)
        logger.info("[bus_relay] attached to appspace bus %s", name)

    def detach(self) -> None:
        if self._unsubscribe is not None:
            try:
                self._unsubscribe()
            except Exception:
                logger.debug("[bus_relay] detach failed", exc_info=True)
            self._unsubscribe = None


#: Process-wide relay; attached once an app_handle is available (see send_message).
_RELAY = BusRelay()


def attach(app_handle: Any, appspace_name: str | None = None) -> None:
    """Attach the process-wide bus relay (idempotent)."""
    _RELAY.attach(app_handle, appspace_name)
