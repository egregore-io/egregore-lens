"""Scaffold/provider command registration."""

from __future__ import annotations

from typing import Any

from . import register_command_wrappers

COMMAND_NAMES = [
    "list_scaffolds",
    "list_providers",
    "get_scaffold_state",
    "list_scaffold_states",
    "list_session_tools",
    "invoke_scaffold",
    "get_scaffold_schemas",
    "get_scaffold_configs",
    "list_scaffold_profiles",
    "get_active_scaffold_profile",
    "get_scaffold_profile",
    "save_scaffold_profile_bundle",
    "save_current_scaffold_profile_bundle",
    "apply_scaffold_profile",
    "delete_scaffold_profile",
    "update_scaffold_configs",
    "get_instructions",
    "update_instructions",
    "get_agent_settings",
    "update_agent_settings",
]


def register(commands: Any, impls: dict[str, Any]) -> None:
    register_command_wrappers(commands, impls, COMMAND_NAMES)
