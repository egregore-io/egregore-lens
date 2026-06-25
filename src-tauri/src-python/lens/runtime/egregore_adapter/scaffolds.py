"""``Scaffolds`` sub-object — scaffold lookup, state read, and invoke.

Composition sub-object (reaches shared state via ``self._lens``). Touches the live
egregore session (scaffold instances on ``self._lens.runtime['scaffolds']`` + the
appspace state manager). The ``get_scaffold_state`` / ``invoke_scaffold`` commands
(today in ``session_ops``) re-home onto this sub-object.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from lens.runtime.egregore_adapter.agent import LensAgent


class Scaffolds:
    def __init__(self, lens: "LensAgent") -> None:
        self._lens = lens

    def get(self, scaffold_type: str) -> Any | None:
        """Return the live scaffold instance of ``scaffold_type`` (port direct_agent.py:1348)."""
        for scaffold in self._lens.runtime["scaffolds"]:
            if getattr(scaffold, "type", None) == scaffold_type:
                return scaffold
        return None

    async def invoke(
        self,
        scaffold_type: str,
        operation: str,
        params: dict[str, Any],
    ) -> dict[str, Any]:
        """Call a mounted scaffold operation from the UI (user → scaffold).

        Mutates the same live scaffold objects the agent renders into its next
        provider request. Port of ``direct_agent.invoke_scaffold``:1354.
        """
        scaffold = self.get(scaffold_type)
        if scaffold is None:
            raise ValueError(f"Scaffold {scaffold_type!r} is not mounted")

        # Call the scaffold's OWN operation — egregore mutates the live state and
        # emits `scaffold.state.changed` to the bus, which the bus endpoint
        # (`bus_endpoint.py`) carries to the frontend as a raw fact. Lens does NOT
        # poke `scaffold.state` internals or re-serialize (that was the old
        # internal_notes workaround = antipattern).
        method = getattr(scaffold, operation, None)
        if method is None or not callable(method):
            raise ValueError(f"{scaffold_type!r} has no operation {operation!r}")

        import inspect

        result = method(**params)
        if inspect.iscoroutine(result):
            result = await result
        if hasattr(result, "model_dump"):
            return {"ok": True, "result": result.model_dump(mode="json")}
        return {"ok": True, "result": str(result) if result is not None else None}


# ---------------------------------------------------------------------------
# Module-level consume helper: read the AUTHORITATIVE scaffold state (PULL).
# The PULL counterpart to bus_relay's PUSH — both consume resolve_state_manager;
# lens never re-serializes scaffold internals.
# ---------------------------------------------------------------------------

def read_scaffold_state(
    session_id: str,
    scaffold_key: str,
    *,
    appspace_name: str | None = None,
) -> Any | None:
    """Read one scaffold's live state from egregore's state manager (the authority).

    Returns a JSON-able dict, or ``None`` if no live state exists (e.g. a cold session
    whose scaffolds aren't loaded). Egregore imported lazily.
    """
    import lens.appspace as appspace
    from egregore.core.appspace.state import resolve_state_manager

    from lens.json_safety import to_jsonable

    name = appspace_name or getattr(appspace, "APPSPACE_NAME", "lens")
    state = resolve_state_manager(name).get_scaffold_state(str(session_id), str(scaffold_key))
    if state is None:
        return None
    return state.model_dump(mode="json") if hasattr(state, "model_dump") else to_jsonable(state)
