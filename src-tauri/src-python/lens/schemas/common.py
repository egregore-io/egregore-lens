"""Shared wire shapes used across multiple Lens domains.

These leaf types are referenced by two or more domain modules (e.g.
``SessionMeta`` by both sessions and projects; the provider/scaffold info
shapes by both profiles and scaffolds). They live here so the domain modules
can import them without forming an import cycle. ``common`` must never import
from a domain module — the dependency only ever flows domain → common.
"""

from __future__ import annotations

from typing import Any

from pydantic import BaseModel


class SessionMeta(BaseModel):
    id: str
    title: str
    provider: str
    scaffolds: list[str]
    created_at: int
    updated_at: int
    current_cycle: int | None = None
    parent_id: str | None = None
    branch_id: str | None = None
    parent_branch_id: str | None = None
    branch_kind: str | None = None
    auxiliary_kind: str | None = None
    target_branch_id: str | None = None
    fork_ref: dict[str, Any] | None = None
    auxiliary_events: list[dict[str, Any]] = []
    project_id: str | None = None
    is_current: bool = False
    is_running: bool = False
    active_task_id: str | None = None
    hydration_state: str | None = None
    archived_at: int | None = None
    total_input_tokens: int | None = None
    total_output_tokens: int | None = None
    total_tokens: int | None = None
    last_input_tokens: int | None = None
    last_output_tokens: int | None = None
    last_total_tokens: int | None = None
    provider_request_count: int = 0
    provider_request_counts_by_turn: dict[str, int] = {}
    outbound_ai_request_count: int = 0
    outbound_ai_request_counts_by_turn: dict[str, int] = {}
    awaiting_assistant: bool = False
    terminal_chat_kind: str | None = None
    terminal_chat_role: str | None = None
    terminal_tool_status: str | None = None
    profile_id: str | None = None
    profile_name: str | None = None
    agent_id: str | None = None
    agent_name: str | None = None
    runtime_source: str | None = None
    chat_head: dict[str, Any] | None = None


class ProviderModel(BaseModel):
    id: str       # "openai:gpt-4o"
    label: str    # "GPT 4O"
    model: str    # "gpt-4o"
    attachment: bool = False  # accepts non-text input (image / file) — gates the attach affordance
    reasoning: bool = False
    tool_call: bool = False


class ProviderGroup(BaseModel):
    provider: str         # "openai"
    available: bool       # API key present?
    models: list[ProviderModel]


class ProviderListResult(BaseModel):
    groups: list[ProviderGroup]


class ScaffoldInfo(BaseModel):
    id: str         # "shell" | "internal_notes" | "file_manager"
    label: str      # display name for the dropdown
    description: str


class ScaffoldListResult(BaseModel):
    scaffolds: list[ScaffoldInfo]
