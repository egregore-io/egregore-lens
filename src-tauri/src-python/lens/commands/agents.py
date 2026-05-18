"""Saved agent command registration."""

from __future__ import annotations

from typing import Any

from . import register_command_wrappers

COMMAND_NAMES = [
    "list_agents",
    "get_agent",
    "save_agent",
    "delete_agent",
    "resolve_agent",
    "start_agent_test_run",
]


def register(commands: Any, impls: dict[str, Any]) -> None:
    register_command_wrappers(commands, impls, COMMAND_NAMES)
