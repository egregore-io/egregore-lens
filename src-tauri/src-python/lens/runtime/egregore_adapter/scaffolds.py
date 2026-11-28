"""``Scaffolds`` sub-object — scaffold lookup, state read, and invoke.

Composition sub-object (reaches shared state via ``self._lens``). Touches the live
egregore session (scaffold instances on ``self._lens.runtime['scaffolds']`` + the
appspace state manager). The ``get_scaffold_state`` / ``invoke_scaffold`` commands
(today in ``session_ops``) re-home onto this sub-object.
"""

from __future__ import annotations

import inspect
import os
import uuid
from typing import TYPE_CHECKING, Any

from lens.json_safety import count_transport_truncation_markers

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
        *,
        action_id: str | None = None,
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

        session = self._lens._agent.session()
        filesystem_action = getattr(session, "filesystem_action", None)
        affects_filesystem = scaffold_type == "file_manager" and operation in {
            "write",
            "edit",
            "edit_exact",
            "create",
            "delete",
            "rename",
        }
        if affects_filesystem:
            _refuse_shortened_text(operation, params)
            if not callable(filesystem_action):
                raise RuntimeError(
                    "filesystem mutation requires the session PACT action seam"
                )
            operation_id = str(action_id or uuid.uuid4().hex)
            state_snapshot = _snapshot_scaffold_state(scaffold)
            try:
                async with filesystem_action(
                    operation_id,
                    scaffold_key=scaffold_type,
                ) as lease:
                    if getattr(lease, "execute", True):
                        result = await _invoke(method, params)
                        _raise_failed_result(result)
                    else:
                        result = {"replayed": True, "action_id": operation_id}
            except BaseException:
                try:
                    _restore_scaffold_state(scaffold, state_snapshot)
                except BaseException as restore_error:
                    raise RuntimeError(
                        "filesystem action failed and scaffold state could not be restored"
                    ) from restore_error
                raise
        else:
            result = await _invoke(method, params)
            _raise_failed_result(result)
        if hasattr(result, "model_dump"):
            return {"ok": True, "result": result.model_dump(mode="json")}
        if isinstance(result, dict):
            return {"ok": True, "result": result}
        return {"ok": True, "result": str(result) if result is not None else None}


# A UI write is refused when its text carries more Electron transport truncation
# notes than the file it replaces (T-517): that text is a shortened preview, and
# writing it would cut the file's tail. A file Lens cannot read counts as none.
_SHORTENED_TEXT_CEILING = 16 * 1024 * 1024


def _refuse_shortened_text(operation: str, params: dict[str, Any]) -> None:
    if operation not in {"write", "create", "edit", "edit_exact"}:
        return
    text = params.get("content")
    if not isinstance(text, str):
        return
    added = count_transport_truncation_markers(text)
    if not added:
        return
    current = ""
    path = params.get("path")
    if isinstance(path, str) and os.path.isabs(path):
        try:
            if os.path.isfile(path) and os.path.getsize(path) <= _SHORTENED_TEXT_CEILING:
                with open(path, encoding="utf-8", errors="replace") as stream:
                    current = stream.read()
        except OSError:
            current = ""
    if added > count_transport_truncation_markers(current):
        raise RuntimeError(
            "This text is a shortened preview, not the whole file, so it was not saved."
        )


async def _invoke(method: Any, params: dict[str, Any]) -> Any:
    result = method(**params)
    if inspect.isawaitable(result):
        return await result
    return result


def _raise_failed_result(result: Any) -> None:
    if getattr(result, "success", None) is not False:
        return
    message = str(getattr(result, "message", "") or "Scaffold operation failed")
    raise RuntimeError(message)


def _snapshot_scaffold_state(scaffold: Any) -> dict[str, Any]:
    serializer = getattr(scaffold, "_serialize_state_for_persistence", None)
    if not callable(serializer):
        raise RuntimeError("filesystem scaffold state cannot be snapshotted")
    return dict(serializer(scaffold.state))


def _restore_scaffold_state(scaffold: Any, snapshot: dict[str, Any]) -> None:
    restore = getattr(scaffold, "_restore_state_from_persistence", None)
    if not callable(restore):
        raise RuntimeError("filesystem scaffold state cannot be restored")
    restore(snapshot)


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
