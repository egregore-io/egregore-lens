"""Official MCP server for Lens.

Exposes a LensAgent's lifecycle and introspection so external clients can
interact with Lens programmatically. Same code path the Tauri app uses, just
without the desktop UI.
"""

from __future__ import annotations

import sys
from types import ModuleType

from . import agent_commands as _agent_commands
from . import tool_dispatch as _tool_dispatch
from .agent_commands import (
    _resolve_projection_session_id,
    _session_id,
    _sessions_root,
    lens_context_explorer_snapshot,
    lens_context_projection,
    lens_context_projection_window,
    lens_dev_state,
    lens_init_agent,
    lens_inject,
    lens_inspect,
    lens_localstorage,
    lens_log_tail,
    lens_profiles_list,
    lens_profile_get,
    lens_send,
    lens_session_meta,
    lens_shutdown,
    lens_switch_provider,
    lens_window_running,
)
from .tool_dispatch import (
    handle_call_tool,
    handle_list_tools,
    lens_profile_apply,
    lens_profile_delete,
    lens_profile_save,
    main,
    server,
)

__all__ = [
    "handle_call_tool",
    "handle_list_tools",
    "_resolve_projection_session_id",
    "_session_id",
    "_sessions_root",
    "lens_context_explorer_snapshot",
    "lens_context_projection",
    "lens_context_projection_window",
    "lens_dev_state",
    "lens_init_agent",
    "lens_inject",
    "lens_inspect",
    "lens_localstorage",
    "lens_log_tail",
    "lens_profiles_list",
    "lens_profile_apply",
    "lens_profile_delete",
    "lens_profile_get",
    "lens_profile_save",
    "lens_send",
    "lens_session_meta",
    "lens_shutdown",
    "lens_switch_provider",
    "lens_window_running",
    "main",
    "server",
]


class _ServerModule(ModuleType):
    """Preserve package-level monkeypatches for legacy MCP tests."""

    def __setattr__(self, name: str, value: object) -> None:
        super().__setattr__(name, value)
        for module in (_agent_commands, _tool_dispatch):
            if hasattr(module, name):
                setattr(module, name, value)


sys.modules[__name__].__class__ = _ServerModule
