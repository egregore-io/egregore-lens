"""Agent and auxiliary profile command registration."""

from __future__ import annotations

from typing import Any

from . import register_command_wrappers

COMMAND_NAMES = [
    "get_profile_manager_snapshot",
    "list_profiles",
    "save_profile",
    "save_profile_bundle",
    "save_current_profile_bundle",
    "get_profile",
    "apply_profile",
    "list_overseer_profiles",
    "get_overseer_profile",
    "save_overseer_profile_bundle",
    "apply_overseer_profile",
    "delete_overseer_profile",
    "save_current_overseer_profile_bundle",
    "get_overseer_template_variables",
    "rename_profile",
    "delete_profile",
    "get_active_profile",
]


def register(commands: Any, impls: dict[str, Any]) -> None:
    register_command_wrappers(commands, impls, COMMAND_NAMES)
