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

    # TODO(6a): port direct_agent.py:1354-1446 (invoke_scaffold) + :1064-1107
    # (_expose_runtime_scaffold_state) + session_ops.get_scaffold_state/list_scaffold_states.
    async def invoke(self, scaffold_type: str, **kwargs: Any) -> dict[str, Any]:
        raise NotImplementedError("Scaffolds.invoke — port invoke + state (6a)")
