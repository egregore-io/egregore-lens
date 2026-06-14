"""``Turns`` sub-object — the per-turn send loop over egregore's AG-UI seam.

Composition sub-object (reaches shared state via ``self._lens``). The body is the
AG-UI cutover: replace ``direct_agent.send``'s callback pipeline with
``async with agent.session(...) as s: async for ev in s.send(...): emit(tr.feed(ev))``
over ``egregore.interfaces.agui.RunTranslator`` + the **public** ``app._run`` (D4).
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any, Callable

if TYPE_CHECKING:
    from lens.runtime.egregore_adapter.agent import LensAgent


class Turns:
    def __init__(self, lens: "LensAgent") -> None:
        self._lens = lens

    async def run(self, content: Any, emit: Callable[[Any], None], **kwargs: Any) -> Any:
        """Drive one turn, emitting AG-UI events via ``emit``.

        TODO(6a): port ``direct_agent.py``:605-865 (``send`` / ``_send_attempts`` /
        ``_count_provider_request``) recast onto the RunTranslator loop; carry the retry
        logic (``_is_retryable_send_error``). Provider/outbound counters update
        ``self._lens.runtime``.
        """
        raise NotImplementedError("Turns.run — port the AG-UI turn loop (6a)")
