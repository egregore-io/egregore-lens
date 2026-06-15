"""Lens-side ComponentDTO resolution for the AG-UI chat seam (Phase 6b).

A turn's structured components (notification, system_control, scaffold ops) are
pactree ``XMLComponent``s addressed by pact node id == the AG-UI message's
``component_id``. We resolve them here — select the component by id from the live
agent's context, serialize via pactree's ``component_to_dict`` — and wrap it as a
``lens.component`` CUSTOM event keyed by that id.

This builds the ``resolve_component`` callable injected into egregore's
``RunTranslator`` (symmetric with its ``resolve_result`` hook): the translator
emits the DTO at message-close. The translator stays pure; this closure (which
captures the agent) does the pact access. Plain assistant text resolves to
``None`` — nothing structured to render.
"""

from __future__ import annotations

import logging
from typing import Any, Callable, Optional

logger = logging.getLogger(__name__)

LENS_COMPONENT_EVENT = "lens.component"


def resolve_component_dto(agent: Any, component_id: str) -> Optional[dict[str, Any]]:
    """Select a pact component by id → ComponentDTO; ``None`` for plain text."""
    if not component_id:
        return None
    context = getattr(agent, "context", None)
    select = getattr(context, "select", None)
    if not callable(select):
        return None
    try:
        nodes = select(f"#{component_id}")
    except Exception:
        logger.debug("[component-dto] select failed for %s", component_id, exc_info=True)
        return None

    from pactree.components.serialization import component_to_dict

    for node in nodes or []:
        component = getattr(node, "component", None) or node
        try:
            return component_to_dict(component)
        except Exception:
            logger.debug("[component-dto] serialize failed for %s", component_id, exc_info=True)
            return None
    return None


def component_event(dto: dict[str, Any]) -> Any:
    """Wrap a ComponentDTO as the ``lens.component`` AG-UI CUSTOM event."""
    from ag_ui.core import CustomEvent

    return CustomEvent(name=LENS_COMPONENT_EVENT, value=dto)


def component_resolver(agent: Any) -> Callable[[str], Optional[Any]]:
    """The ``resolve_component`` callable injected into ``RunTranslator``:
    component id → the ``lens.component`` event, or ``None`` for plain text."""

    def resolve(component_id: str) -> Optional[Any]:
        dto = resolve_component_dto(agent, component_id)
        return component_event(dto) if dto is not None else None

    return resolve
