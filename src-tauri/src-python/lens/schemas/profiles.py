"""Profile wire shapes.

A profile is a reusable bundle of agent boot config: name, provider,
system instructions, scaffold ids + per-scaffold configs, and any
agent params. Apply = parameterized new_session — fresh agent built
from the bundle, conversation starts clean. Profiles persist in
$XDG_DATA_HOME/egregore-lens/profiles/{id}.json.

Also covers overseer profiles and the profile-manager snapshot that
aggregates the whole profiles/agents/scaffolds surface.
"""

from __future__ import annotations

from typing import Any

from pydantic import BaseModel

from lens.schemas.agents import AgentMeta
from lens.schemas.common import ProviderGroup, ScaffoldInfo
from lens.schemas.scaffolds import ScaffoldProfileMeta, ScaffoldSchema


class ProfileMeta(BaseModel):
    id: str
    name: str
    provider: str
    scaffold_profile_id: str | None = None
    scaffolds: list[str]
    created_at: int
    updated_at: int


class ProfileListResult(BaseModel):
    profiles: list[ProfileMeta]


class ProfileBundle(BaseModel):
    """Full profile contents — what gets serialized to disk and applied.

    On disk: each profile is a directory `profiles/<id>/` containing
    `profile.json` (everything except `instructions`) and `instructions.md`
    (the long-form markdown system prompt). The two-file split mirrors how
    the data is shaped — small structured config vs. prose. Wire-shape over
    IPC keeps both halves combined in one ProfileBundle for simplicity.
    """
    id: str
    source_profile_id: str | None = None
    name: str
    provider: str
    scaffold_profile_id: str | None = None
    instructions: str = ""
    scaffolds: list[str] = []
    scaffold_configs: dict[str, dict[str, Any]] = {}
    # Default send mode for sessions booted from this profile. UI-facing
    # values are "call" | "stream"; Egregore aliases "acall" / "astream"
    # are accepted and normalized before dispatch.
    call_mode: str = "call"
    # Agent-level mutable settings — keyed by LensAgent.SETTINGS_FIELDS
    # name (max_tool_hops, tool_retention, etc). Empty dict = use the
    # LensAgent built-in defaults. Persisted into the profile so the
    # full agent config travels with it.
    agent_settings: dict[str, Any] = {}
    # True for the auto-bootstrapped default profile. Frontend treats it
    # as undeletable / unrenameable so the system always has a profile.
    builtin: bool = False
    created_at: int
    updated_at: int


class ActiveProfileResult(BaseModel):
    profile_id: str
    bundle: ProfileBundle
    source_profile_id: str | None = None
    matched_profile_id: str | None = None
    is_saved_match: bool = False


class SaveProfileArgs(BaseModel):
    """Persist the running agent's current config as a named profile.
    Reuses an existing profile_id (overwrite) or mints a new one."""
    name: str
    profile_id: str | None = None


class SaveProfileBundleArgs(BaseModel):
    """Persist a profile from a complete bundle — used by the editor
    modal to save without touching the running agent. id may be omitted
    on create (mints one) or supplied to overwrite an existing profile.
    """
    name: str
    provider: str
    scaffold_profile_id: str | None = None
    instructions: str = ""
    scaffolds: list[str] = []
    scaffold_configs: dict[str, dict[str, Any]] = {}
    call_mode: str = "call"
    agent_settings: dict[str, Any] = {}
    profile_id: str | None = None
    session_id: str | None = None


class GetProfileArgs(BaseModel):
    profile_id: str


class ApplyProfileArgs(BaseModel):
    profile_id: str
    session_id: str | None = None


class RenameProfileArgs(BaseModel):
    profile_id: str
    name: str


class DeleteProfileArgs(BaseModel):
    profile_id: str


class OverseerProfileMeta(BaseModel):
    id: str
    name: str
    provider: str | None = None
    reasoning_effort: str = "auto"
    context_mode: str = "summary"
    overseer_mode: str = "wake"
    concurrency: str = "concurrent"
    first_wake: int = 2
    cadence: int = 5
    max_tool_failures: int | None = None
    consecutive_tool_failures: int | None = None
    overseer_awake: int = 2
    overseer_cadence: int = 5
    overseer_token_threshold: int | None = None
    prompt_path: str | None = None
    private_scaffold_profile_id: str | None = None
    builtin: bool = False
    created_at: int
    updated_at: int


class OverseerProfileListResult(BaseModel):
    profiles: list[OverseerProfileMeta]


class OverseerProfileBundle(BaseModel):
    id: str
    name: str
    provider: str | None = None
    reasoning_effort: str = "auto"
    context_mode: str = "summary"
    overseer_mode: str = "wake"
    concurrency: str = "concurrent"
    first_wake: int = 2
    cadence: int = 5
    max_tool_failures: int | None = None
    consecutive_tool_failures: int | None = None
    overseer_awake: int = 2
    overseer_cadence: int = 5
    overseer_token_threshold: int | None = None
    system_message: str | None = None
    wake_ingress_template: str | None = None
    first_wake_ingress_template: str | None = None
    recurring_wake_ingress_template: str | None = None
    introspection_request_template: str | None = None
    prompt_path: str | None = None
    private_scaffold_profile_id: str | None = None
    builtin: bool = False
    created_at: int
    updated_at: int


class SaveOverseerProfileBundleArgs(BaseModel):
    name: str
    provider: str | None = None
    reasoning_effort: str = "auto"
    context_mode: str = "summary"
    overseer_mode: str = "wake"
    concurrency: str = "concurrent"
    first_wake: int | None = None
    cadence: int | None = None
    max_tool_failures: int | None = None
    consecutive_tool_failures: int | None = None
    overseer_awake: int | None = None
    overseer_cadence: int | None = None
    overseer_token_threshold: int | None = None
    system_message: str | None = None
    wake_ingress_template: str | None = None
    first_wake_ingress_template: str | None = None
    recurring_wake_ingress_template: str | None = None
    introspection_request_template: str | None = None
    prompt_path: str | None = None
    private_scaffold_profile_id: str | None = None
    profile_id: str | None = None
    target_profile_id: str | None = None


class GetOverseerProfileArgs(BaseModel):
    profile_id: str


class ApplyOverseerProfileArgs(BaseModel):
    profile_id: str
    target_profile_id: str | None = None


class OverseerTemplateVariable(BaseModel):
    key: str
    description: str = ""
    value: Any = None
    source: str = "agent.state"
    readonly: bool = True


class OverseerTemplateVariablesResult(BaseModel):
    variables: list[OverseerTemplateVariable]


class ProfileManagerSnapshotResult(BaseModel):
    active: ActiveProfileResult
    profiles: list[ProfileMeta]
    scaffold_profiles: list[ScaffoldProfileMeta]
    overseer_profiles: list[OverseerProfileMeta]
    provider_groups: list[ProviderGroup]
    agents: list[AgentMeta] = []
    scaffolds: list[ScaffoldInfo] = []
    scaffold_schemas: list[ScaffoldSchema] = []
