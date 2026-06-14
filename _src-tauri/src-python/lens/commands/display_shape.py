"""Display-shape broker command registration."""

from __future__ import annotations

from typing import Any

from . import register_command_wrappers

COMMAND_NAMES = [
    "index_display_shape",
    "get_display_window",
    "hydrate_pact_viewport",
    "record_layout_measurements",
]


def register(commands: Any, impls: dict[str, Any]) -> None:
    register_command_wrappers(commands, impls, COMMAND_NAMES)
