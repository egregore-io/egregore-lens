"""Control-op wrapper — the ONE place lens touches ``egregore.core.control`` (R2).

``domains/sessions`` never imports egregore; it calls this thin wrapper, so the
egregore-import rule holds (egregore only inside ``egregore_adapter``).
"""

from __future__ import annotations

from collections.abc import Iterable
from typing import Any


def respond_control(
    lens_agent: Any,
    request_id: str,
    action: str,
    *,
    args: dict[str, Any] | None = None,
    reason: str | None = None,
) -> dict[str, Any]:
    """Answer a ``system_control`` request — consume ``egregore.core.control.respond_control``.

    Provenance is detected ring-wide (the hook registered at agent build), never passed.
    If the model already resolved the request, egregore returns ``success=False`` — surfaced as-is.
    """
    from egregore.core.control import respond_control as _respond  # lazy

    result = _respond(lens_agent._agent, request_id, action, args=args, reason=reason)
    if hasattr(result, "model_dump"):
        data = result.model_dump(mode="json")
        return {"ok": True, "success": bool(data.get("success", True)), **data}
    return {"ok": True, "success": True, "result": str(result) if result is not None else None}


def open_controls(agents: Iterable[tuple[str | None, Any]]) -> list[dict[str, Any]]:
    """Every request that still waits for an answer, in the shape its ``control.request`` fact has.

    For a window that missed facts: the live agents hold the truth, the facts only announce it.
    """
    from lens.json_safety import to_jsonable

    found: list[dict[str, Any]] = []
    for session_id, lens_agent in agents:
        scaffolds = getattr(lens_agent._agent, "scaffolds", None) or ()
        control = next((item for item in scaffolds if getattr(item, "type", None) == "system_control"), None)
        if control is None:
            continue
        for request in list(control.state.active_requests.values()):
            if request.is_expired():
                continue
            found.append(to_jsonable({
                "purpose": request.purpose,
                "request_id": request.request_id,
                "target_id": request.target_id,
                "audience": request.audience,
                "status": request.status,
                "session_id": session_id,
                "metadata": dict(request.metadata or {}),
                "allowed_actions": list(request.allowed_actions),
                "instructions": request.instructions,
            }))
    return found
