"""Control-op wrapper — the ONE place lens touches ``egregore.core.control`` (R2).

``domains/sessions`` never imports egregore; it calls this thin wrapper, so the
egregore-import rule holds (egregore only inside ``egregore_adapter``).
"""

from __future__ import annotations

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
