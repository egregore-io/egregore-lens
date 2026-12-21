from __future__ import annotations

from typing import Any

from lens.trace_context import reset_trace_id, set_trace_id
from lens_nexus.transport import http as http_transport
from lens_nexus.transport import observability
from lens_nexus.transport import websocket as ws_transport


def test_transport_observability_defaults_to_noop_when_unconfigured() -> None:
    prev_injector = observability._trace_header_injector
    prev_emitter = observability._event_emitter
    try:
        observability.configure_transport_observability()
        base = {"Accept": "application/json"}
        assert http_transport._inject_trace_header(base) == base
        assert ws_transport._trace_headers(base) == base
        http_transport._emit_http_error(method="GET", path="/api/v1/health", message="boom", status_code=503)
        ws_transport._emit_ws_event("lens.nexus.ws_error", "boom", error=RuntimeError("dropped"))
    finally:
        observability.configure_transport_observability(
            inject_trace_header=prev_injector,
            emit_event=prev_emitter,
        )


def test_transport_observability_invokes_configured_hooks_and_contains_errors() -> None:
    prev_injector = observability._trace_header_injector
    prev_emitter = observability._event_emitter
    emitted: list[dict[str, Any]] = []
    try:
        observability.configure_transport_observability(
            inject_trace_header=lambda headers: {**headers, "X-Nexus-Trace-Id": "tr_demo"},
            emit_event=lambda **kwargs: emitted.append(kwargs),
        )
        assert http_transport._inject_trace_header({"A": "1"}) == {
            "A": "1",
            "X-Nexus-Trace-Id": "tr_demo",
        }
        assert ws_transport._trace_headers({"B": "2"}) == {
            "B": "2",
            "X-Nexus-Trace-Id": "tr_demo",
        }
        http_transport._emit_http_error(
            method="POST",
            path="/api/v1/messages",
            message="bad gateway",
            status_code=502,
            code="upstream",
        )
        ws_transport._emit_ws_event(
            "lens.nexus.ws_closed",
            "socket closed",
            error=RuntimeError("eof"),
        )
        assert [row["event"] for row in emitted] == [
            "lens.nexus.http_error",
            "lens.nexus.ws_closed",
        ]
        assert emitted[0]["level"] == "error"
        assert emitted[1]["error"] == {"kind": "RuntimeError", "message": "eof"}

        def _boom(*_args: Any, **_kwargs: Any) -> Any:
            raise RuntimeError("hook failed")

        observability.configure_transport_observability(
            inject_trace_header=_boom,
            emit_event=_boom,
        )
        assert http_transport._inject_trace_header({"A": "1"}) == {"A": "1"}
        http_transport._emit_http_error(method="GET", path="/x", message="err", status_code=400)
    finally:
        observability.configure_transport_observability(
            inject_trace_header=prev_injector,
            emit_event=prev_emitter,
        )


def test_lens_nexus_plugin_installs_lens_trace_context_hooks() -> None:
    from lens_nexus_plugin import backend as plugin_backend

    plugin_backend._install_transport_observability()
    token = set_trace_id("tr_header_check")
    try:
        assert http_transport._inject_trace_header({}) == {"X-Nexus-Trace-Id": "tr_header_check"}
        assert ws_transport._trace_headers({}) == {"X-Nexus-Trace-Id": "tr_header_check"}
    finally:
        reset_trace_id(token)
