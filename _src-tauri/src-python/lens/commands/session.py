"""Session/chat command registration."""

from __future__ import annotations

from typing import Any

from . import register_command_wrappers

COMMAND_NAMES = [
    "init_agent",
    "send_message",
    "continue_session",
    "set_step_simulator_mode",
    "resolve_step_simulator_choice",
    "stop_send",
    "respond_control",
    "inject_message",
    "rewind_session",
    "append_session_event",
    "list_session_events",
    "list_session_tool_timeline_events",
    "upsert_session_ui_state",
    "upsert_session_surface_state",
    "upsert_session_ui_row",
    "replace_session_ui_rows",
    "get_session_ui_hydration",
    "get_messages",
    "list_sessions",
    "get_session_details",
    "get_lens_ui_projection",
    "get_lens_ui_projection_window",
    "get_pact_stream",
    "list_projects",
    "create_project",
    "get_project",
    "update_project",
    "project_docs_list",
    "project_doc_read",
    "project_doc_write",
    "project_doc_promote",
    "project_doc_index",
    "project_dashboard_layout_read",
    "project_dashboard_layout_write",
    "open_project_workspace",
    "project_git_changes",
    "project_status_digest",
    "ensure_project_concierge_session",
    "plan_comments_get",
    "plan_comments_add",
    "plan_comments_reply",
    "plan_comments_resolve",
    "action_items_list",
    "action_item_create",
    "action_item_update",
    "action_item_delete",
    "add_project_resource",
    "update_project_resource",
    "remove_project_resource",
    "set_session_project",
    "save_session",
    "load_session",
    "clear_current_session",
    "new_session",
    "reserve_branch_session",
    "rename_session",
    "generate_session_title",
    "archive_session",
    "delete_session",
]


def register(commands: Any, impls: dict[str, Any]) -> None:
    register_command_wrappers(commands, impls, COMMAND_NAMES)
