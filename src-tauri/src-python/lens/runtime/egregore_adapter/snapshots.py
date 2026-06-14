"""``Snapshots`` sub-object — context / usage / rewind projections.

Composition sub-object (reaches shared state via ``self._lens``). These are pure
projections over the egregore agent's context (``raw_context(self._lens._agent)``) —
no construction, no mutation — which is why they cluster together (D1).
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from lens.runtime.egregore_adapter.agent import LensAgent


class Snapshots:
    def __init__(self, lens: "LensAgent") -> None:
        self._lens = lens

    # TODO(6a): port direct_agent.py:869-1305 — pure projections over raw_context:
    #   snapshot (:869) · rewinds (:903) · message_turn_first_seen_index (:935) ·
    #   context_explorer (:972) · _context_component_projection (:1109) ·
    #   _context_debug_snapshot (:1155) · usage (:1200) · chat_messages (:1297).
    # Depends on egregore_surface.raw_context + context_serializer.serialize_context (ported).

    def snapshot(self, *, include_file_tree: bool = True) -> dict[str, Any]:
        raise NotImplementedError("Snapshots.snapshot — port projection cluster (6a)")

    def context_explorer(self, selector: int | str = "current") -> dict[str, Any]:
        raise NotImplementedError("Snapshots.context_explorer — port projection cluster (6a)")

    def usage(self, *, include_loaded: bool = True) -> dict[str, Any]:
        raise NotImplementedError("Snapshots.usage — port projection cluster (6a)")
