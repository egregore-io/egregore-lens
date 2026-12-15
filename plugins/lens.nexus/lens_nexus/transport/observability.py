"""Optional host observability hooks for portable Nexus wire transports."""

from __future__ import annotations

from collections.abc import Callable
from typing import Any

TraceHeaderInjector = Callable[[dict[str, str]], dict[str, str]]
TransportEventEmitter = Callable[..., Any]

_trace_header_injector: TraceHeaderInjector | None = None
_event_emitter: TransportEventEmitter | None = None


def configure_transport_observability(
    *,
    inject_trace_header: TraceHeaderInjector | None = None,
    emit_event: TransportEventEmitter | None = None,
) -> None:
    """Register or clear host trace-header injection and transport event emission."""
    global _trace_header_injector, _event_emitter
    _trace_header_injector = inject_trace_header
    _event_emitter = emit_event


def inject_transport_trace_header(headers: dict[str, str]) -> dict[str, str]:
    injector = _trace_header_injector
    if injector is None:
        return headers
    try:
        return injector(headers)
    except Exception:
        return headers


def emit_transport_event(**kwargs: Any) -> None:
    emitter = _event_emitter
    if emitter is None:
        return
    try:
        emitter(**kwargs)
    except Exception:
        pass
